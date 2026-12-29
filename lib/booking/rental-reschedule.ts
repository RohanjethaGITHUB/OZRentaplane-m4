// lib/booking/rental-reschedule.ts
// Shared rules for moving a rental ('standard') booking to a new time.
//
// Used by the customer's instant reschedule, the admin approval of a
// late-notice request, and the admin's own direct reschedule, so all three
// check the aircraft and move the reserved slot in exactly the same way.
//
// Late-notice requests are stored in checkout_change_requests (migration 067).
// Despite its name, that table accepts any booking. Its customer RLS policies
// only cover checkouts, so rental rows must go through the service-role client
// after the caller has verified ownership.

import type { SupabaseClient } from '@supabase/supabase-js'
import { checkAircraftAvailability } from '@/lib/booking/availability'
import { formatDateFromISO, formatTime12hFromISO } from '@/lib/formatDateTime'
import { isSameSydneyCalendarDay, sydneyInputToUTC } from '@/lib/utils/sydney-time'

/** Closer to departure than this, a customer needs admin approval to reschedule. */
export const SELF_RESCHEDULE_CUTOFF_HOURS = 12

export const RESCHEDULABLE_RENTAL_STATUSES = ['confirmed', 'pending_confirmation', 'ready_for_dispatch']

/** Past their time with no flight record yet, often because the flight never happened. */
export const AWAITING_RECORD_RENTAL_STATUSES = ['awaiting_flight_record', 'flight_record_overdue']

/** Admins can also move or cancel flights that are only waiting for a flight record. */
export const ADMIN_CHANGEABLE_RENTAL_STATUSES = [...RESCHEDULABLE_RENTAL_STATUSES, ...AWAITING_RECORD_RENTAL_STATUSES]

/** Once readings exist the flight was flown, so its time must not change. */
export async function hasFlightRecord(admin: SupabaseClient, bookingId: string): Promise<boolean> {
  const { data, error } = await admin.from('flight_records').select('id').eq('booking_id', bookingId).limit(1)
  if (error) throw new Error(`Flight record lookup failed: ${error.message}`)
  return (data ?? []).length > 0
}

export type RescheduleTimeInput = {
  startDate: string
  startTime: string
  returnDate?: string
  returnTime?: string
}

export type RentalRescheduleActionResult = { ok: true } | { ok: false; error: string }

export type ReschedulableBooking = {
  id: string
  status: string
  booking_type: string | null
  aircraft_id: string
  scheduled_start: string
  scheduled_end: string
  estimated_hours?: number | string | null
  estimated_amount?: number | string | null
}

/** An expected problem whose message is safe to show to the person using the form. */
export class RescheduleError extends Error {}

export function needsRescheduleApproval(scheduledStart: string, now: Date = new Date()): boolean {
  return new Date(scheduledStart).getTime() - now.getTime() < SELF_RESCHEDULE_CUTOFF_HOURS * 60 * 60 * 1000
}

export function assertRentalCanBeRescheduled(
  booking: Pick<ReschedulableBooking, 'booking_type' | 'status'>,
  allowedStatuses: string[] = RESCHEDULABLE_RENTAL_STATUSES,
): void {
  if (booking.booking_type !== 'standard') {
    throw new RescheduleError('Only rental bookings can be rescheduled here.')
  }
  if (!allowedStatuses.includes(booking.status)) {
    throw new RescheduleError(`This booking can no longer be rescheduled (status: ${booking.status.replace(/_/g, ' ')}).`)
  }
}

/**
 * The new departure must be in the future. The one exception is keeping the
 * same departure and changing only the return, so a flight that has already
 * left can still be extended.
 */
export function assertRescheduleWindow(
  start: Date,
  end: Date,
  booking: Pick<ReschedulableBooking, 'scheduled_start' | 'scheduled_end'>,
  now: Date = new Date(),
): void {
  if (end <= start) throw new RescheduleError('Return time must be after departure time.')

  const sameStart = start.getTime() === new Date(booking.scheduled_start).getTime()
  const sameEnd = end.getTime() === new Date(booking.scheduled_end).getTime()
  if (sameStart && sameEnd) {
    throw new RescheduleError('The new time is the same as the current booking time.')
  }
  if (start <= now && !(sameStart && end > now)) {
    throw new RescheduleError('The new flight time must be in the future.')
  }
}

/** Turns the form's Sydney dates and times into a validated UTC window. */
export function resolveRescheduleWindow(
  input: RescheduleTimeInput,
  booking: Pick<ReschedulableBooking, 'scheduled_start' | 'scheduled_end'>,
  now: Date = new Date(),
): { start: Date; end: Date } {
  const startUtc = sydneyInputToUTC(`${input.startDate}T${input.startTime}`)
  const endUtc = sydneyInputToUTC(`${input.returnDate || input.startDate}T${input.returnTime ?? ''}`)
  if (!startUtc || !endUtc) throw new RescheduleError('Please choose a valid date and time.')

  const start = new Date(startUtc)
  const end = new Date(endUtc)
  assertRescheduleWindow(start, end, booking, now)
  return { start, end }
}

/** e.g. "29 Dec 2026, 8:00 am – 10:00 am (Sydney time)" */
export function formatRentalWindow(startISO: string, endISO: string): string {
  const start = `${formatDateFromISO(startISO)}, ${formatTime12hFromISO(startISO)}`
  const end = isSameSydneyCalendarDay(startISO, endISO)
    ? formatTime12hFromISO(endISO)
    : `${formatDateFromISO(endISO)}, ${formatTime12hFromISO(endISO)}`
  return `${start} – ${end} (Sydney time)`
}

async function getBufferedWindow(admin: SupabaseClient, aircraftId: string, start: Date, end: Date) {
  const { data: aircraft, error } = await admin
    .from('aircraft')
    .select('default_preflight_buffer_minutes, default_postflight_buffer_minutes')
    .eq('id', aircraftId)
    .single()
  if (error || !aircraft) throw new Error(`Aircraft lookup failed: ${error?.message ?? 'not found'}`)

  return {
    bufferedStart: new Date(start.getTime() - (aircraft.default_preflight_buffer_minutes ?? 0) * 60_000),
    bufferedEnd: new Date(end.getTime() + (aircraft.default_postflight_buffer_minutes ?? 0) * 60_000),
  }
}

/** Throws unless the aircraft is free for the new window, including its buffers. */
export async function assertRentalSlotFree(
  admin: SupabaseClient,
  booking: Pick<ReschedulableBooking, 'id' | 'aircraft_id'>,
  start: Date,
  end: Date,
): Promise<{ bufferedStart: Date; bufferedEnd: Date }> {
  const window = await getBufferedWindow(admin, booking.aircraft_id, start, end)
  const availability = await checkAircraftAvailability(
    admin,
    booking.aircraft_id,
    window.bufferedStart,
    window.bufferedEnd,
    { excludeBookingId: booking.id },
  )
  if (!availability.available) {
    throw new RescheduleError('The aircraft is not available for this time. Please choose another time.')
  }
  return window
}

/**
 * Moves the booking and its reserved aircraft time.
 *
 * The new slot is reserved before the old one is released, and any failure puts
 * everything back, so the customer never ends up without a slot.
 */
export async function applyRentalReschedule(
  admin: SupabaseClient,
  opts: {
    booking: ReschedulableBooking
    start: Date
    end: Date
    actorId: string
    actorRole: 'customer' | 'admin'
    summary: string
  },
): Promise<void> {
  const { booking, start, end, actorId, actorRole, summary } = opts
  const allowedStatuses = actorRole === 'admin' ? ADMIN_CHANGEABLE_RENTAL_STATUSES : RESCHEDULABLE_RENTAL_STATUSES
  assertRentalCanBeRescheduled(booking, allowedStatuses)
  // An overdue flight that gets a new time is an ordinary upcoming flight again.
  const newStatus = AWAITING_RECORD_RENTAL_STATUSES.includes(booking.status) ? 'confirmed' : booking.status
  const { bufferedStart, bufferedEnd } = await assertRentalSlotFree(admin, booking, start, end)

  const startISO = start.toISOString()
  const endISO = end.toISOString()

  const { data: oldBlocks, error: oldBlocksErr } = await admin
    .from('schedule_blocks')
    .select('id')
    .eq('related_booking_id', booking.id)
    .eq('status', 'active')
  if (oldBlocksErr) throw new Error(`Could not read the current slot: ${oldBlocksErr.message}`)
  const oldBlockIds = (oldBlocks ?? []).map((block) => block.id as string)

  const blockBase = {
    aircraft_id: booking.aircraft_id,
    related_booking_id: booking.id,
    created_by_user_id: actorId,
    created_by_role: actorRole,
    status: 'active',
  }
  const newBlocks: Array<Record<string, unknown>> = [
    {
      ...blockBase,
      block_type: 'customer_booking',
      start_time: startISO,
      end_time: endISO,
      public_label: isSameSydneyCalendarDay(startISO, endISO) ? 'Flight Booking' : 'Multi-day Flight Booking',
      internal_reason: null,
      is_public_visible: true,
    },
  ]
  // Zero-length buffers violate schedule_blocks_time_order_check.
  if (bufferedStart < start) {
    newBlocks.push({
      ...blockBase,
      block_type: 'buffer',
      start_time: bufferedStart.toISOString(),
      end_time: startISO,
      public_label: null,
      internal_reason: 'Pre-flight buffer (reschedule)',
      is_public_visible: false,
    })
  }
  if (bufferedEnd > end) {
    newBlocks.push({
      ...blockBase,
      block_type: 'buffer',
      start_time: endISO,
      end_time: bufferedEnd.toISOString(),
      public_label: null,
      internal_reason: 'Post-flight buffer (reschedule)',
      is_public_visible: false,
    })
  }

  const { data: inserted, error: insertErr } = await admin.from('schedule_blocks').insert(newBlocks).select('id')
  if (insertErr) throw new Error(`Could not reserve the new slot: ${insertErr.message}`)
  const newBlockIds = (inserted ?? []).map((block) => block.id as string)

  try {
    // Someone else may have booked this time between the check and the insert.
    await assertRentalSlotFree(admin, booking, start, end)

    if (oldBlockIds.length > 0) {
      const { error } = await admin.from('schedule_blocks').update({ status: 'cancelled' }).in('id', oldBlockIds)
      if (error) throw new Error(`Could not release the old slot: ${error.message}`)
    }

    const newHours = Math.round(((end.getTime() - start.getTime()) / 3_600_000) * 100) / 100
    const oldHours = Number(booking.estimated_hours ?? 0)
    const oldAmount = Number(booking.estimated_amount ?? 0)
    const { data: updated, error: updateErr } = await admin
      .from('bookings')
      .update({
        ...(newStatus !== booking.status ? { status: newStatus } : {}),
        scheduled_start: startISO,
        scheduled_end: endISO,
        estimated_hours: newHours,
        // Keep the same hourly rate the booking was estimated at.
        ...(oldHours > 0 && oldAmount > 0
          ? { estimated_amount: Math.round((oldAmount / oldHours) * newHours * 100) / 100 }
          : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', booking.id)
      .eq('scheduled_start', booking.scheduled_start)
      .eq('scheduled_end', booking.scheduled_end)
      .in('status', allowedStatuses)
      .select('id')
    if (updateErr) throw new Error(`Could not update the booking: ${updateErr.message}`)
    if (!updated || updated.length === 0) {
      throw new RescheduleError('This booking was changed by someone else. Please refresh the page and try again.')
    }
  } catch (error) {
    if (newBlockIds.length > 0) {
      const { error: undoNewErr } = await admin.from('schedule_blocks').update({ status: 'cancelled' }).in('id', newBlockIds)
      if (undoNewErr) console.error('[applyRentalReschedule] could not release the new slot:', undoNewErr.message)
    }
    // Only take the old slot back while the booking is still live: it may have
    // been cancelled or moved by someone else in the meantime.
    if (oldBlockIds.length > 0) {
      const { data: current } = await admin
        .from('bookings')
        .select('status, scheduled_start, scheduled_end')
        .eq('id', booking.id)
        .maybeSingle()
      const unchanged =
        !!current &&
        current.status !== 'cancelled' &&
        new Date(current.scheduled_start).getTime() === new Date(booking.scheduled_start).getTime() &&
        new Date(current.scheduled_end).getTime() === new Date(booking.scheduled_end).getTime()
      if (unchanged) {
        const { error: undoOldErr } = await admin.from('schedule_blocks').update({ status: 'active' }).in('id', oldBlockIds)
        if (undoOldErr) console.error('[applyRentalReschedule] could not restore the old slot:', undoOldErr.message)
      }
    }
    throw error
  }

  const { error: historyErr } = await admin.from('booking_status_history').insert({
    booking_id: booking.id,
    old_status: booking.status,
    new_status: newStatus,
    changed_by_user_id: actorId,
    note: `${summary} New time: ${formatRentalWindow(startISO, endISO)}.`,
  })
  if (historyErr) console.error('[applyRentalReschedule] history insert failed:', historyErr.message)

  const { error: auditErr } = await admin.from('booking_audit_events').insert({
    booking_id: booking.id,
    aircraft_id: booking.aircraft_id,
    actor_user_id: actorId,
    actor_role: actorRole,
    event_type: 'booking_rescheduled',
    event_summary: summary,
    old_value: { scheduled_start: booking.scheduled_start, scheduled_end: booking.scheduled_end },
    new_value: { scheduled_start: startISO, scheduled_end: endISO },
  })
  if (auditErr) console.error('[applyRentalReschedule] audit insert failed:', auditErr.message)
}

/** Closes a waiting request that no longer applies (booking cancelled or moved). */
export async function closePendingRentalRescheduleRequest(
  admin: SupabaseClient,
  bookingId: string,
  reviewedBy: string | null = null,
): Promise<void> {
  const now = new Date().toISOString()
  const { error } = await admin
    .from('checkout_change_requests')
    .update({ status: 'cancelled', updated_at: now, ...(reviewedBy ? { reviewed_by: reviewedBy, reviewed_at: now } : {}) })
    .eq('checkout_request_id', bookingId)
    .eq('request_type', 'reschedule')
    .eq('status', 'pending')
  if (error) console.error('[closePendingRentalRescheduleRequest] failed:', error.message)
}
