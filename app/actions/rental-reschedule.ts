'use server'

// Late-notice reschedule requests for rental bookings, and the admin side of
// them. Every action returns { ok, error } instead of throwing, because Next.js
// hides thrown server-action messages from the browser in production.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  applyRentalReschedule,
  assertRentalCanBeRescheduled,
  assertRentalSlotFree,
  assertRescheduleWindow,
  closePendingRentalRescheduleRequest,
  formatRentalWindow,
  hasFlightRecord,
  needsRescheduleApproval,
  RescheduleError,
  resolveRescheduleWindow,
  type RentalRescheduleActionResult,
  type ReschedulableBooking,
  type RescheduleTimeInput,
} from '@/lib/booking/rental-reschedule'
import { sendEmail } from '@/lib/email/send-email'
import {
  adminRentalRescheduleRequestEmail,
  rentalRescheduleApprovedEmail,
  rentalRescheduledByAdminEmail,
  rentalRescheduleRejectedEmail,
  rentalRescheduleRequestReceivedEmail,
  type RentalRescheduleEmailData,
} from '@/lib/email/templates/rental-reschedule'
import { emitBookingChanged, emitChatMessage, emitOpsChanged } from '@/lib/realtime/emit'

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'info@ozrentaplane.com'
const MAX_NOTE_LENGTH = 1000

const BOOKING_COLUMNS =
  'id, status, booking_type, aircraft_id, scheduled_start, scheduled_end, estimated_hours, estimated_amount, booking_reference, booking_owner_user_id'

type AdminClient = ReturnType<typeof createAdminClient>
type RentalBooking = ReschedulableBooking & {
  booking_reference: string | null
  booking_owner_user_id: string
}

async function requireUser(role: 'customer' | 'admin'): Promise<string> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throw new RescheduleError('Please sign in again.')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, account_status')
    .eq('id', user.id)
    .single()
  if (profile?.role !== role) throw new RescheduleError('You do not have permission to do this.')
  if (role === 'customer' && profile.account_status === 'blocked') {
    throw new RescheduleError('Your account has been blocked. Please contact support.')
  }
  return user.id
}

async function runAction(name: string, work: () => Promise<void>): Promise<RentalRescheduleActionResult> {
  try {
    await work()
    return { ok: true }
  } catch (error) {
    if (error instanceof RescheduleError) return { ok: false, error: error.message }
    console.error(`[${name}] failed:`, error)
    return { ok: false, error: 'Something went wrong. Please refresh the page and try again.' }
  }
}

function cleanNote(value: string | null | undefined): string | null {
  return value?.trim().slice(0, MAX_NOTE_LENGTH) || null
}

function referenceOf(booking: RentalBooking): string {
  return booking.booking_reference ?? booking.id.slice(0, 8).toUpperCase()
}

async function loadEmailData(
  admin: AdminClient,
  booking: RentalBooking,
  times: { previousTime: string; newTime: string },
): Promise<RentalRescheduleEmailData | null> {
  const [{ data: profile }, { data: aircraft }] = await Promise.all([
    admin
      .from('profiles')
      .select('full_name, email, phone_country_code, phone_number')
      .eq('id', booking.booking_owner_user_id)
      .single(),
    admin.from('aircraft').select('registration').eq('id', booking.aircraft_id).single(),
  ])
  if (!profile?.email) {
    console.error('[rental-reschedule] customer has no email address', { bookingId: booking.id })
    return null
  }
  return {
    bookingId: booking.id,
    bookingReference: referenceOf(booking),
    customerName: profile.full_name?.trim() || 'Pilot',
    customerEmail: profile.email,
    customerPhone: profile.phone_number
      ? `${profile.phone_country_code ?? ''} ${profile.phone_number}`.trim()
      : null,
    aircraft: aircraft?.registration ?? 'Aircraft',
    ...times,
  }
}

/**
 * Sent directly rather than through the email outbox: these flights can be
 * hours away, so nothing may wait for a cron run.
 */
async function sendRescheduleEmail(opts: {
  to: string
  email: { subject: string; html: string }
  eventType: string
  bookingId: string
  /** Makes each request or move its own email, so a second one is not skipped as a duplicate. */
  uniqueKey: string
}): Promise<void> {
  try {
    const result = await sendEmail({
      to: opts.to,
      subject: opts.email.subject,
      html: opts.email.html,
      eventType: opts.eventType,
      entityType: 'booking',
      entityId: opts.bookingId,
      entityIdText: `${opts.bookingId}:${opts.uniqueKey}`,
    })
    if (result.status === 'failed') console.error(`[rental-reschedule] ${opts.eventType} email was not delivered`)
  } catch (error) {
    console.error(`[rental-reschedule] ${opts.eventType} email failed:`, error)
  }
}

async function postAdminChatMessage(
  admin: AdminClient,
  booking: RentalBooking,
  adminId: string,
  title: string,
  body: string,
): Promise<void> {
  const { error } = await admin.from('verification_events').insert({
    user_id: booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'message',
    from_status: null,
    to_status: null,
    title,
    body,
    email_status: 'sent',
    admin_read_at: new Date().toISOString(),
  })
  if (error) console.error('[rental-reschedule] chat message failed:', error.message)
}

function refreshBookingViews(booking: RentalBooking): void {
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${booking.id}`)
  revalidatePath('/dashboard/messages')
  revalidatePath('/admin')
  revalidatePath('/admin/bookings')
  revalidatePath('/admin/bookings/flights')
  revalidatePath(`/admin/bookings/requests/${booking.id}`)
  revalidatePath('/admin/calendar')
  revalidatePath('/admin/messages')

  void emitBookingChanged({ bookingId: booking.id, userId: booking.booking_owner_user_id })
  void emitChatMessage(booking.booking_owner_user_id)
  void emitOpsChanged()
}

/** Customer: ask for a new time when departure is less than 12 hours away. */
export async function requestRentalReschedule(
  bookingId: string,
  input: RescheduleTimeInput & { reason?: string | null },
): Promise<RentalRescheduleActionResult> {
  return runAction('requestRentalReschedule', async () => {
    const userId = await requireUser('customer')
    const admin = createAdminClient()

    const { data } = await admin
      .from('bookings')
      .select(BOOKING_COLUMNS)
      .eq('id', bookingId)
      .eq('booking_owner_user_id', userId)
      .maybeSingle()
    const booking = data as RentalBooking | null
    if (!booking) throw new RescheduleError('Flight booking not found.')
    assertRentalCanBeRescheduled(booking)

    if (!needsRescheduleApproval(booking.scheduled_start)) {
      throw new RescheduleError('This flight is more than 12 hours away, so no approval is needed. Please refresh the page and reschedule it directly.')
    }
    if (new Date(booking.scheduled_end) <= new Date()) {
      throw new RescheduleError('This flight time has already passed. Please contact OZ Rent A Plane.')
    }

    const { start, end } = resolveRescheduleWindow(input, booking)
    await assertRentalSlotFree(admin, booking, start, end)

    const reason = cleanNote(input.reason)
    const { data: request, error: insertErr } = await admin
      .from('checkout_change_requests')
      .insert({
        checkout_request_id: booking.id,
        customer_id: userId,
        request_type: 'reschedule',
        status: 'pending',
        original_scheduled_start: booking.scheduled_start,
        original_scheduled_end: booking.scheduled_end,
        requested_scheduled_start: start.toISOString(),
        requested_scheduled_end: end.toISOString(),
        customer_note: reason,
      })
      .select('id')
      .single()
    // One pending request per booking is enforced by a unique index.
    if (insertErr?.code === '23505') {
      throw new RescheduleError('You already have a reschedule request waiting for approval.')
    }
    if (insertErr || !request) throw new Error(`Request insert failed: ${insertErr?.message}`)

    const previousTime = formatRentalWindow(booking.scheduled_start, booking.scheduled_end)
    const newTime = formatRentalWindow(start.toISOString(), end.toISOString())

    const [{ error: historyErr }, { error: auditErr }, { error: chatErr }] = await Promise.all([
      admin.from('booking_status_history').insert({
        booking_id: booking.id,
        old_status: booking.status,
        new_status: booking.status,
        changed_by_user_id: userId,
        note: `Customer requested a new flight time: ${newTime}. Waiting for admin approval.`,
      }),
      admin.from('booking_audit_events').insert({
        booking_id: booking.id,
        aircraft_id: booking.aircraft_id,
        actor_user_id: userId,
        actor_role: 'customer',
        event_type: 'booking_reschedule_requested',
        event_summary: 'Customer requested a reschedule less than 12 hours before departure.',
        old_value: { scheduled_start: booking.scheduled_start, scheduled_end: booking.scheduled_end },
        new_value: { scheduled_start: start.toISOString(), scheduled_end: end.toISOString(), reason },
      }),
      admin.from('verification_events').insert({
        user_id: userId,
        actor_user_id: userId,
        actor_role: 'customer',
        event_type: 'message',
        request_kind: 'general_update',
        title: 'Flight Reschedule Request',
        body: [
          `Reschedule request for booking ${referenceOf(booking)}`,
          `Previous time: ${previousTime}`,
          `New time requested: ${newTime}`,
          `Reason: ${reason ?? 'Not given'}`,
        ].join('\n'),
        is_read: false,
        email_status: 'skipped',
      }),
    ])
    for (const error of [historyErr, auditErr, chatErr]) {
      if (error) console.error('[requestRentalReschedule] log insert failed:', error.message)
    }

    const emailData = await loadEmailData(admin, booking, { previousTime, newTime })
    if (emailData) {
      emailData.reason = reason
      await Promise.all([
        sendRescheduleEmail({
          to: ADMIN_EMAIL,
          email: adminRentalRescheduleRequestEmail(emailData),
          eventType: 'admin_booking_reschedule_requested',
          bookingId: booking.id,
          uniqueKey: request.id,
        }),
        sendRescheduleEmail({
          to: emailData.customerEmail,
          email: rentalRescheduleRequestReceivedEmail(emailData),
          eventType: 'booking_reschedule_requested',
          bookingId: booking.id,
          uniqueKey: request.id,
        }),
      ])
    }

    refreshBookingViews(booking)
  })
}

/**
 * Marks a pending request as decided, so that two admins (or a double click)
 * cannot both act on it.
 */
async function claimRentalRequest(
  admin: AdminClient,
  requestId: string,
  adminId: string,
  decision: 'approved' | 'rejected',
  adminNote: string | null = null,
) {
  const { data: row } = await admin
    .from('checkout_change_requests')
    .select(`id, status, request_type, requested_scheduled_start, requested_scheduled_end, bookings:checkout_request_id ( ${BOOKING_COLUMNS} )`)
    .eq('id', requestId)
    .maybeSingle()
  const joined = row?.bookings as unknown as RentalBooking | RentalBooking[] | null | undefined
  const booking = Array.isArray(joined) ? joined[0] : joined
  if (!row || !booking || row.request_type !== 'reschedule' || booking.booking_type !== 'standard') {
    throw new RescheduleError('Reschedule request not found.')
  }

  const now = new Date().toISOString()
  const { data: claimed, error } = await admin
    .from('checkout_change_requests')
    .update({ status: decision, admin_note: adminNote, reviewed_by: adminId, reviewed_at: now, updated_at: now })
    .eq('id', requestId)
    .eq('status', 'pending')
    .select('id')
  if (error) throw new Error(`Request update failed: ${error.message}`)
  if (!claimed || claimed.length === 0) {
    throw new RescheduleError('This request has already been answered or withdrawn. Please refresh the page.')
  }

  return {
    booking,
    start: new Date(row.requested_scheduled_start as string),
    end: new Date(row.requested_scheduled_end as string),
  }
}

/** Admin: approve a customer's request and move the flight. */
export async function approveRentalReschedule(requestId: string): Promise<RentalRescheduleActionResult> {
  return runAction('approveRentalReschedule', async () => {
    const adminId = await requireUser('admin')
    const admin = createAdminClient()
    const { booking, start, end } = await claimRentalRequest(admin, requestId, adminId, 'approved')

    try {
      assertRescheduleWindow(start, end, booking)
      await applyRentalReschedule(admin, {
        booking,
        start,
        end,
        actorId: adminId,
        actorRole: 'admin',
        summary: "Admin approved the customer's reschedule request.",
      })
    } catch (error) {
      // The flight did not move, so put the request back in the queue.
      const { error: undoErr } = await admin
        .from('checkout_change_requests')
        .update({ status: 'pending', reviewed_by: null, reviewed_at: null, updated_at: new Date().toISOString() })
        .eq('id', requestId)
      if (undoErr) console.error('[approveRentalReschedule] could not reopen the request:', undoErr.message)
      if (error instanceof RescheduleError) {
        throw new RescheduleError(`Could not approve: ${error.message} You can reject this request or reschedule the flight yourself.`)
      }
      throw error
    }

    const previousTime = formatRentalWindow(booking.scheduled_start, booking.scheduled_end)
    const newTime = formatRentalWindow(start.toISOString(), end.toISOString())
    await postAdminChatMessage(
      admin,
      booking,
      adminId,
      'Reschedule Approved',
      `Your reschedule request for booking ${referenceOf(booking)} has been approved.\nConfirmed time: ${newTime}`,
    )

    const emailData = await loadEmailData(admin, booking, { previousTime, newTime })
    if (emailData) {
      await sendRescheduleEmail({
        to: emailData.customerEmail,
        email: rentalRescheduleApprovedEmail(emailData),
        eventType: 'booking_reschedule_approved',
        bookingId: booking.id,
        uniqueKey: requestId,
      })
    }
    refreshBookingViews(booking)
  })
}

/** Admin: turn down a customer's request. The original time does not change. */
export async function rejectRentalReschedule(
  requestId: string,
  note?: string | null,
): Promise<RentalRescheduleActionResult> {
  return runAction('rejectRentalReschedule', async () => {
    const adminId = await requireUser('admin')
    const admin = createAdminClient()
    const adminNote = cleanNote(note)
    const { booking, start, end } = await claimRentalRequest(admin, requestId, adminId, 'rejected', adminNote)

    const previousTime = formatRentalWindow(booking.scheduled_start, booking.scheduled_end)
    const newTime = formatRentalWindow(start.toISOString(), end.toISOString())

    const [{ error: historyErr }, { error: auditErr }] = await Promise.all([
      admin.from('booking_status_history').insert({
        booking_id: booking.id,
        old_status: booking.status,
        new_status: booking.status,
        changed_by_user_id: adminId,
        note: 'Admin did not approve the reschedule request. The original flight time is unchanged.',
      }),
      admin.from('booking_audit_events').insert({
        booking_id: booking.id,
        aircraft_id: booking.aircraft_id,
        actor_user_id: adminId,
        actor_role: 'admin',
        event_type: 'booking_reschedule_rejected',
        event_summary: "Admin rejected the customer's reschedule request.",
        new_value: { requested_start: start.toISOString(), requested_end: end.toISOString(), admin_note: adminNote },
      }),
    ])
    for (const error of [historyErr, auditErr]) {
      if (error) console.error('[rejectRentalReschedule] log insert failed:', error.message)
    }

    await postAdminChatMessage(
      admin,
      booking,
      adminId,
      'Reschedule Not Approved',
      [
        `Your reschedule request for booking ${referenceOf(booking)} was not approved.`,
        `Your flight time is still: ${previousTime}`,
        ...(adminNote ? [`Message from our team: ${adminNote}`] : []),
      ].join('\n'),
    )

    const emailData = await loadEmailData(admin, booking, { previousTime, newTime })
    if (emailData) {
      emailData.adminNote = adminNote
      await sendRescheduleEmail({
        to: emailData.customerEmail,
        email: rentalRescheduleRejectedEmail(emailData),
        eventType: 'booking_reschedule_rejected',
        bookingId: booking.id,
        uniqueKey: requestId,
      })
    }
    refreshBookingViews(booking)
  })
}

/** Admin: move a rental directly, at any time, without a customer request. */
export async function adminRescheduleRentalBooking(
  bookingId: string,
  input: RescheduleTimeInput,
): Promise<RentalRescheduleActionResult> {
  return runAction('adminRescheduleRentalBooking', async () => {
    const adminId = await requireUser('admin')
    const admin = createAdminClient()

    const { data } = await admin.from('bookings').select(BOOKING_COLUMNS).eq('id', bookingId).maybeSingle()
    const booking = data as RentalBooking | null
    if (!booking) throw new RescheduleError('Flight booking not found.')

    if (await hasFlightRecord(admin, booking.id)) {
      throw new RescheduleError('Flight readings have been submitted for this booking, so its time can no longer be changed.')
    }

    const { start, end } = resolveRescheduleWindow(input, booking)
    await applyRentalReschedule(admin, {
      booking,
      start,
      end,
      actorId: adminId,
      actorRole: 'admin',
      summary: 'Admin rescheduled the flight.',
    })
    await closePendingRentalRescheduleRequest(admin, booking.id, adminId)

    const previousTime = formatRentalWindow(booking.scheduled_start, booking.scheduled_end)
    const newTime = formatRentalWindow(start.toISOString(), end.toISOString())
    await postAdminChatMessage(
      admin,
      booking,
      adminId,
      'Flight Rescheduled',
      `Your flight ${referenceOf(booking)} has been rescheduled by our team.\nPrevious time: ${previousTime}\nConfirmed time: ${newTime}`,
    )

    const emailData = await loadEmailData(admin, booking, { previousTime, newTime })
    if (emailData) {
      await sendRescheduleEmail({
        to: emailData.customerEmail,
        email: rentalRescheduledByAdminEmail(emailData),
        eventType: 'booking_rescheduled_by_admin',
        bookingId: booking.id,
        uniqueKey: String(Date.now()),
      })
    }
    refreshBookingViews(booking)
  })
}
