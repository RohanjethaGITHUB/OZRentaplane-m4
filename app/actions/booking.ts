'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { ONLINE_PAYMENTS_ENABLED } from '@/lib/payments/online-payments'
import { validateFlightReviewDate } from '@/lib/utils/flight-review'
import { generateReviewFlags } from '@/lib/booking/review-flags'
import { isNoShowLockedProfile } from '@/lib/checkout-policy'
import {
  getLastFinalizedLogStop,
  buildReadingsFromTotals,
  upsertAircraftFlightLogRecord,
} from '@/lib/aircraft-flight-log'
import { createFlightRecordForBooking } from '@/lib/booking/flight-record-submission'
import { getOutstandingOverageInvoices, overageGateMessage } from '@/lib/payments/block-time-overage'
import { validateTotalOnlyReadings } from '@/lib/aircraft-readings'
import { calculatePostFlightCharges } from '@/lib/booking/live-booking-calculator'
import Stripe from 'stripe'
import { normalizeActiveCheckoutTerms } from '@/lib/checkout-terms'
import { createAdminClient } from '@/lib/supabase/admin'
import { evaluateBookingDocumentsReadiness, hasAcceptedCurrentTerms } from '@/lib/booking-readiness'
import { hasManualCheckoutClearance } from '@/lib/checkout-clearance'
import {
  notifyBookingCancelled,
  notifyCancellationRequested,
  notifyAdminCancellationReviewRequired,
  notifyClarificationResponseReceived,
  notifyFlightRecordSubmitted,
  notifyFlightRecordResubmitted,
} from '@/lib/booking/notifications'
import {
  enqueueBookingConfirmedEmails,
  enqueueRentalBookingConfirmedEmails,
  enqueueRentalBookingRescheduledEmails,
  enqueueRentalBookingCancelledEmails,
} from '@/lib/email/outbox'
import { createPerfLogger } from '@/lib/perf/timing'
import { checkAircraftAvailability } from '@/lib/booking/availability'
import { sydneyInputToUTC } from '@/lib/utils/sydney-time'
import {
  emitBookingChanged,
  emitOpsChanged,
  emitFlightRecordUpdated,
  emitBlockTimeUpdated,
} from '@/lib/realtime/emit'
import { requestPdfGeneration } from '@/lib/invoices/request-pdf'
import { registerXeroInvoiceForSubmission } from '@/lib/xero/hooks'
import type {
  CreateBookingInput,
  SubmitFlightRecordInput,
  ResubmitFlightRecordInput,
  ReviewFlag,
} from '@/lib/supabase/booking-types'
import type { UserDocument } from '@/lib/supabase/types'

// ─── Auth guards ──────────────────────────────────────────────────────────────
// Customers must be cleared for solo hire before creating standard bookings.
// Returns supabase client and the authenticated user id.

async function requireCustomer() {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role, account_status, account_lock_reason, full_name, email')
    .eq('id', user.id)
    .single()

  if (!profile) throw new Error('Profile not found')
  if (profile.role !== 'customer') throw new Error('Not a customer account')
  if (profile.account_status === 'blocked') {
    throw new Error('ACCOUNT_BLOCKED: Your account has been blocked. Please contact support.')
  }

  return { supabase, userId: user.id, userEmail: profile.email, userFullName: profile.full_name }
}

async function requireClearedCustomer(perf?: ReturnType<typeof createPerfLogger>) {
  const authCtx = await (perf
    ? perf.time('create_booking', 'create_booking_auth', async () => {
        const supabase = await createClient()
        const { data: { user }, error: authError } = await supabase.auth.getUser()
        return { supabase, user, authError }
      })
    : (async () => {
        const supabase = await createClient()
        const { data: { user }, error: authError } = await supabase.auth.getUser()
        return { supabase, user, authError }
      })())
  const { supabase, user, authError } = authCtx
  if (authError || !user) throw new Error('Unauthorized')

  const authorize = async () => {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role, account_status, pilot_clearance_status, account_lock_reason, has_night_vfr_rating, full_name, email, phone_number, phone_country_code, pilot_arn')
      .eq('id', user.id)
      .single()

    if (!profile) throw new Error('Profile not found')
    if (profile.role !== 'customer') throw new Error('Not a customer account')
    if (isNoShowLockedProfile(profile)) {
      throw new Error('ACCOUNT_BLOCKED: Your account is locked due to a checkout no-show. Please contact OZ Rent A Plane.')
    }
    if (profile.account_status === 'blocked') {
      throw new Error('ACCOUNT_BLOCKED: Your account has been blocked. Please contact support.')
    }
    if (profile.pilot_clearance_status !== 'cleared_to_fly') {
      throw new Error('CLEARANCE_REQUIRED: Solo hire bookings are only available to pilots cleared for solo flight.')
    }

  const [{ data: paidInvoice }, { data: historicalClearance }, { data: documents }, termsPrimary, { data: latestTermsAcceptance }] = await Promise.all([
    supabase
      .from('checkout_invoices')
      .select('id')
      .eq('customer_id', user.id)
      .eq('status', 'paid')
      .limit(1)
      .maybeSingle(),
    supabase
      .from('historical_checkout_completions')
      .select('id')
      .eq('customer_id', user.id)
      .eq('checkout_outcome', 'cleared_to_fly')
      .eq('is_active', true)
      .order('recorded_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from('user_documents')
      .select('*')
      .eq('user_id', user.id),
    supabase
      .from('terms_documents')
      .select('id, version, public_url, content_hash, is_active, created_at, effective_from')
      .eq('is_active', true)
      .order('effective_from', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from('booking_terms_acceptances')
      .select('terms_document_id, terms_version, terms_content_hash, accepted_at')
      .eq('user_id', user.id)
      .order('accepted_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  const admin = createAdminClient()
  const authoritativeHistorical = historicalClearance?.id
    ? historicalClearance
    : (await admin
        .from('historical_checkout_completions')
        .select('id')
        .eq('customer_id', user.id)
        .eq('checkout_outcome', 'cleared_to_fly')
        .eq('is_active', true)
        .order('recorded_at', { ascending: false })
        .limit(1)
        .maybeSingle()).data

  const authoritativePaidInvoice = paidInvoice?.id
    ? paidInvoice
    : (await admin
        .from('checkout_invoices')
        .select('id')
        .eq('customer_id', user.id)
        .eq('status', 'paid')
        .limit(1)
        .maybeSingle()).data

  const authoritativeTermsAcceptance = latestTermsAcceptance?.accepted_at
    ? latestTermsAcceptance
    : (await admin
        .from('booking_terms_acceptances')
        .select('terms_document_id, terms_version, terms_content_hash, accepted_at')
        .eq('user_id', user.id)
        .order('accepted_at', { ascending: false })
        .limit(1)
        .maybeSingle()).data

  const hasClearancePath = Boolean(authoritativePaidInvoice?.id || authoritativeHistorical?.id)
  const hasManualClearance = await hasManualCheckoutClearance(user.id)
  const effectiveClearancePath = hasClearancePath || hasManualClearance
  if (!effectiveClearancePath) {
    throw new Error('READINESS_REQUIRED: Valid checkout clearance evidence is missing.')
  }

    if (hasManualClearance) {
      return { profile }
    }

    const docItems = evaluateBookingDocumentsReadiness({
      documents: (documents ?? []) as UserDocument[],
      hasNightVfrRating: profile.has_night_vfr_rating ?? null,
    })
    if (docItems.some((item) => item.state !== 'complete')) {
      throw new Error('READINESS_REQUIRED: Required pilot file documents are incomplete.')
    }

    const authoritativeActiveTermsRow = termsPrimary.data ?? (await admin
    .from('terms_documents')
    .select('id, version, public_url, content_hash, is_active, created_at, effective_from')
    .eq('is_active', true)
    .order('effective_from', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()).data
    let activeTerms = normalizeActiveCheckoutTerms((authoritativeActiveTermsRow as Record<string, unknown> | null) ?? null)
    if (!activeTerms) {
      const fallback = await admin
        .from('terms_documents')
        .select('id, version, public_url, content_hash, is_active, created_at, effective_from')
        .eq('is_active', true)
        .order('effective_from', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      activeTerms = normalizeActiveCheckoutTerms((fallback.data as Record<string, unknown> | null) ?? null)
    }
    const termsAccepted = hasAcceptedCurrentTerms(
      activeTerms ? { id: activeTerms.id, version: activeTerms.version, content_hash: activeTerms.content_hash } : null,
      (authoritativeTermsAcceptance as { terms_document_id: string | null; terms_version: string | null; terms_content_hash: string | null; accepted_at: string | null } | null),
    )
    if (!termsAccepted) {
      throw new Error('READINESS_REQUIRED: Current booking terms must be accepted before creating a booking.')
    }

    return { profile }
  }

  const { profile } = await (perf
    ? perf.time('create_booking', 'create_booking_authorization', authorize)
    : authorize())

  return { supabase, userId: user.id, userEmail: profile.email, userFullName: profile.full_name, profile }
}


// ─── Create booking ───────────────────────────────────────────────────────────
// Delegates to create_aircraft_booking_atomic() Postgres RPC, which performs
// all inserts (booking + schedule blocks + audit event) in one transaction.
// If any step fails the entire operation rolls back — no orphaned bookings.
//
// TypeScript-side date validation runs before the RPC call for fast failure.
// The RPC re-validates server-side for defence in depth.

export async function createBooking(
  input: CreateBookingInput,
): Promise<{ bookingId: string; bookingReference: string; bookingStatus: string }> {
  const perf = createPerfLogger({ route: 'server_action:createBooking', role: 'customer' })
  const markTotal = perf.start('create_booking', 'create_booking_total')
  const { supabase, userId, userEmail, userFullName, profile } = await requireClearedCustomer(perf)

  // Overage gate — an unpaid block time overage invoice blocks new bookings.
  const outstandingOverage = await perf.time(
    'create_booking',
    'create_booking_availability_pricing_reads',
    () => getOutstandingOverageInvoices(supabase, userId),
    (result) => ({ rowCount: result.length }),
  )
  if (outstandingOverage.length > 0) {
    throw new Error(overageGateMessage(outstandingOverage))
  }

  const { acceptedIp, userAgent } = await perf.time('create_booking', 'create_booking_validation', async () => {
    // Flight review date — required and must be within the last 2 years
    const flightReviewErr = validateFlightReviewDate(input.last_flight_date ?? '')
    if (flightReviewErr) throw new Error(`VALIDATION: ${flightReviewErr}`)

    const start = new Date(input.scheduled_start)
    const end   = new Date(input.scheduled_end)

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new Error('VALIDATION: Invalid start or end time.')
    }
    if (end <= start) {
      throw new Error('VALIDATION: End time must be after start time.')
    }
    if (start <= new Date()) {
      throw new Error('VALIDATION: Booking start time must be in the future.')
    }
    const h = await headers()
    const forwardedFor = h.get('x-forwarded-for')
    return {
      acceptedIp:
        forwardedFor?.split(',')[0]?.trim() ||
        h.get('x-real-ip')?.trim() ||
        h.get('cf-connecting-ip')?.trim() ||
        null,
      userAgent: h.get('user-agent') ?? null,
    }
  })

  const { data, error } = await perf.time('create_booking', 'create_booking_rpc_write', () => supabase.rpc('create_aircraft_booking_atomic', {
    p_aircraft_id:                   input.aircraft_id,
    p_pic_user_id:                   input.pic_user_id                   ?? null,
    p_pic_name:                      input.pic_name                      ?? null,
    p_pic_arn:                       input.pic_arn                       ?? null,
    p_scheduled_start:               input.scheduled_start,
    p_scheduled_end:                 input.scheduled_end,
    p_customer_notes:                input.customer_notes                ?? null,
    p_terms_accepted:                false,
    p_terms_acceptance_text:         null,
    p_terms_acceptance_confirmed:    false,
    p_accepted_ip:                   acceptedIp,
    p_user_agent:                    userAgent,
    p_risk_acknowledgement_accepted: input.risk_acknowledgement_accepted ?? false,
  }), (result) => ({ rowCount: result.data ? 1 : 0 }))

  if (error) {
    // Preserve VALIDATION: / AVAILABILITY: / UNAUTHORIZED: prefixes so callers
    // can distinguish user-facing errors from internal failures.
    console.error('[createBooking] RPC failed:', error)
    throw new Error(error.message)
  }

  const result = data as {
    booking_id:        string
    booking_reference: string
    status:            string
    estimated_hours:   number
    estimated_amount:  number
  }

  // Save flight review date to the customer's profile so it pre-fills on future bookings.
  // Non-throwing — booking is already created; a sync failure here is not critical.
  await perf.time(
    'create_booking',
    'create_booking_profile_update',
    () => supabase
      .from('profiles')
      .update({ last_flight_date: input.last_flight_date })
      .eq('id', userId),
  )

  perf.timeSync('create_booking', 'create_booking_post_write_identity_reads', () => null, { rowCount: 0 })
  perf.timeSync('create_booking', 'create_booking_notification_write', () => null, { rowCount: 0 })

  if (userEmail) {
    const { data: aircraftRow } = await supabase
      .from('aircraft')
      .select('registration, model, aircraft_type')
      .eq('id', input.aircraft_id)
      .single()

    const rawType = aircraftRow?.aircraft_type || aircraftRow?.model || 'Cessna 172N'
    const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
    const aircraftLabel = aircraftRow?.registration
      ? `${cleanType} (${aircraftRow.registration})`
      : 'Cessna 172N (VH-KZG)'

    const startObj = new Date(input.scheduled_start)
    const endObj = new Date(input.scheduled_end)

    const startDateStr = startObj.toLocaleDateString('en-AU', {
      timeZone: 'Australia/Sydney',
      dateStyle: 'medium',
    })
    const endDateStr = endObj.toLocaleDateString('en-AU', {
      timeZone: 'Australia/Sydney',
      dateStyle: 'medium',
    })

    const startTimeStr = startObj.toLocaleTimeString('en-AU', {
      timeZone: 'Australia/Sydney',
      timeStyle: 'short',
    })
    const endTimeStr = endObj.toLocaleTimeString('en-AU', {
      timeZone: 'Australia/Sydney',
      timeStyle: 'short',
    })

    const isMultiDay = startDateStr !== endDateStr
    const daysCount = isMultiDay
      ? Math.max(2, Math.round((endObj.getTime() - startObj.getTime()) / (1000 * 60 * 60 * 24)) + 1)
      : 1

    const dateStr = isMultiDay ? `${startDateStr} – ${endDateStr}` : startDateStr
    const timeStr = isMultiDay ? `${startDateStr}, ${startTimeStr} – ${endDateStr}, ${endTimeStr}` : `${startTimeStr} – ${endTimeStr}`

    const customerPhone = profile?.phone_number
      ? `${profile.phone_country_code || ''} ${profile.phone_number}`.trim()
      : null

    await perf.time(
      'create_booking',
      'create_booking_email_enqueue',
      () =>
        enqueueRentalBookingConfirmedEmails({
          bookingId: result.booking_id,
          customerId: userId,
          customerName: userFullName ?? 'Pilot',
          customerEmail: userEmail,
          customerPhone,
          pilotArn: profile?.pilot_arn ?? input.pic_arn ?? null,
          bookingReference: result.booking_reference,
          aircraft: aircraftLabel,
          date: dateStr,
          time: timeStr,
          isMultiDay,
          startDate: startDateStr,
          endDate: endDateStr,
          startTime: startTimeStr,
          endTime: endTimeStr,
          daysCount,
        }),
    )
  }

  perf.timeSync('create_booking', 'create_booking_revalidation', () => {
    revalidatePath('/dashboard')
    revalidatePath('/admin')
  })

  void emitBookingChanged({ bookingId: result.booking_id, userId })
  void emitOpsChanged()

  perf.timeSync('create_booking', 'create_booking_response_ready', () => null)
  markTotal()
  return { bookingId: result.booking_id, bookingReference: result.booking_reference, bookingStatus: result.status }
}

// ─── Mark flight returned ─────────────────────────────────────────────────────
// Customer signals that they have landed and are back.
// Transitions the booking from confirmed / ready_for_dispatch / dispatched
// → awaiting_flight_record after scheduled_end has passed, so the flight
// record form becomes available only post-flight.
// Standard bookings only; checkout bookings use a separate flow.

export async function markFlightReturned(bookingId: string): Promise<void> {
  const { supabase, userId } = await requireCustomer()

  const { data: booking } = await supabase
    .from('bookings')
    .select('id, status, booking_type, aircraft_id, booking_reference, booking_owner_user_id, scheduled_end')
    .eq('id', bookingId)
    .eq('booking_owner_user_id', userId)
    .single()

  if (!booking) throw new Error('Booking not found or access denied.')
  if (booking.booking_type !== 'standard') {
    throw new Error('VALIDATION: Flight Returned is only available for standard aircraft bookings.')
  }

  if (booking.status === 'awaiting_flight_record') return

  const allowed = ['confirmed', 'ready_for_dispatch', 'dispatched']
  if (!allowed.includes(booking.status)) {
    throw new Error(`VALIDATION: Cannot mark flight returned for a booking with status "${booking.status}".`)
  }
  const now = new Date().toISOString()

  const { error: updateError } = await supabase
    .from('bookings')
    .update({ status: 'awaiting_flight_record', updated_at: now })
    .eq('id', bookingId)

  if (updateError) {
    console.error('[markFlightReturned] update failed:', updateError)
    throw new Error('Failed to update booking status.')
  }

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         booking.status,
    new_status:         'awaiting_flight_record',
    changed_by_user_id: userId,
    note:               'Customer confirmed flight has returned.',
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: userId,
    actor_role:    'customer',
    event_type:    'booking_updated',
    event_summary: 'Customer marked flight as returned.',
    new_value:     { status: 'awaiting_flight_record' },
  })

  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')

  void emitBookingChanged({ bookingId, userId })
  void emitOpsChanged()
}

// ─── Submit flight record ─────────────────────────────────────────────────────
// Customer submits post-flight readings after a flight.
//
// - Booking must be in dispatched / awaiting_flight_record / flight_record_overdue.
// - Generates review_flags for admin review.
// - Does NOT update official aircraft_meter_history — that requires admin approval.
// - Moves booking → pending_post_flight_review.
// - Moves flight record → pending_review.

export async function submitFlightRecord(
  input: SubmitFlightRecordInput,
): Promise<{ flightRecordId: string }> {
  const { supabase, userId } = await requireCustomer()

  // Verify booking ownership and status
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id, booking_reference, aircraft_id, booking_owner_user_id, scheduled_start, scheduled_end, status, pic_name, pic_arn')
    .eq('id', input.booking_id)
    .eq('booking_owner_user_id', userId)
    .single()

  if (bookingError || !booking) {
    throw new Error('Booking not found or access denied.')
  }

  const allowedStatuses = [
    'confirmed',
    'ready_for_dispatch',
    'dispatched',
    'awaiting_flight_record',
    'flight_record_overdue',
  ]
  if (!allowedStatuses.includes(booking.status)) {
    throw new Error(
      `VALIDATION: Cannot submit flight record for a booking with status "${booking.status}".`
    )
  }

  // Refuse when an active flight record has already been submitted
  const { data: existingRecords } = await supabase
    .from('flight_records')
    .select('status, submitted_at')
    .eq('booking_id', input.booking_id)
  const hasSubmittedRecord = (existingRecords ?? []).some((record) => {
    const status = (record as { status?: string | null }).status ?? null
    if (!status) return Boolean((record as { submitted_at?: string | null }).submitted_at)
    return !['draft', 'rejected'].includes(status)
  })
  if (hasSubmittedRecord) {
    throw new Error('VALIDATION: A flight record has already been submitted for this booking.')
  }

  return createFlightRecordForBooking(
    supabase,
    booking,
    input,
    { userId, role: 'customer' },
  )
}

export type SubmitAndPayPostFlightInput = SubmitFlightRecordInput & {
  payment_method: 'stripe' | 'bank_transfer' | 'credit_or_block_time' | 'previous_payment'
  bank_transfer_reference?: string | null
  bank_transfer_receipt_path?: string | null
}

export async function submitAndPayPostFlight(
  input: SubmitAndPayPostFlightInput,
): Promise<{
  flightRecordId: string
  invoiceId: string
  invoiceNumber: string
  stripeCheckoutUrl?: string | null
  amountDueCents: number
  settledImmediately: boolean
}> {
  const { supabase, userId } = await requireCustomer()

  // 1. Verify booking ownership and status
  const { data: booking, error: bookingError } = await supabase
    .from('bookings')
    .select('id, booking_reference, aircraft_id, booking_owner_user_id, scheduled_start, scheduled_end, status, pic_name, pic_arn, aircraft:aircraft_id(id, registration, default_hourly_rate)')
    .eq('id', input.booking_id)
    .eq('booking_owner_user_id', userId)
    .single()

  if (bookingError || !booking) {
    throw new Error('Booking not found or access denied.')
  }

  const allowedStatuses = [
    'confirmed',
    'ready_for_dispatch',
    'dispatched',
    'awaiting_flight_record',
    'flight_record_overdue',
    'pending_post_flight_review',
  ]
  if (!allowedStatuses.includes(booking.status)) {
    throw new Error(
      `VALIDATION: Cannot submit flight record for a booking with status "${booking.status}".`
    )
  }

  // 1. Fetch pricing data & calculate charges upfront
  const scheduledStart = new Date(booking.scheduled_start)
  const scheduledEnd = new Date(booking.scheduled_end)
  const bookingSlotHours = Math.max(0, (scheduledEnd.getTime() - scheduledStart.getTime()) / (1000 * 60 * 60))

  const aircraftData = Array.isArray(booking.aircraft) ? booking.aircraft[0] : booking.aircraft
  const rawHourlyRate = aircraftData?.default_hourly_rate ? Number(aircraftData.default_hourly_rate) : 330
  const defaultHourlyRate = rawHourlyRate >= 290 ? rawHourlyRate : 330

  const [{ data: airportRows }, { data: creditRow }, { data: primaryBlockTime }] = await Promise.all([
    supabase.from('airports').select('id, icao_code, name, default_landing_fee_cents').eq('is_active', true),
    supabase.from('customer_credit_balances').select('balance_cents').eq('customer_id', userId).maybeSingle(),
    supabase.from('pilot_block_time_purchases')
      .select('id, hours_remaining, rate_per_hour, expires_at, hours_purchased, status, package:block_time_packages(name)')
      .eq('user_id', userId)
      .eq('status', 'active')
      .gt('hours_remaining', 0)
      // Same order as process_block_time_flight, so the preview names the
      // package the hours will actually be drawn from (queued promo packages).
      .order('queue_position', { ascending: true, nullsFirst: false })
      .order('activated_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])

  // Hours this booking already took on an earlier submission (re-submit /
  // clarification). They are given back before the new deduction
  // (set_booking_block_time_deduction), so the preview must count them as
  // available, and the same package must be used again.
  const adminForUsage = createAdminClient()
  const { data: priorUsageRows } = await adminForUsage
    .from('pilot_block_time_usage')
    .select('purchase_id, hours_deducted, invoice_id')
    .eq('booking_id', input.booking_id)
  if ((priorUsageRows ?? []).some((row) => row.invoice_id != null)) {
    throw new Error('VALIDATION: This flight has already been billed by the operations team. Please contact OZ Rent A Plane to change it.')
  }
  const priorDeducted = (priorUsageRows ?? []).reduce((sum, row) => sum + Number(row.hours_deducted || 0), 0)
  const priorPurchaseId = priorUsageRows?.[0]?.purchase_id ?? null

  let activeBlockTimeRow = primaryBlockTime
  if (priorPurchaseId) {
    const { data: priorPurchase } = await adminForUsage
      .from('pilot_block_time_purchases')
      .select('id, hours_remaining, rate_per_hour, expires_at, hours_purchased, status, package:block_time_packages(name)')
      .eq('id', priorPurchaseId)
      .eq('user_id', userId)
      .maybeSingle()
    if (priorPurchase) {
      activeBlockTimeRow = {
        ...priorPurchase,
        hours_remaining: Math.round((Number(priorPurchase.hours_remaining) + priorDeducted) * 100) / 100,
      } as typeof priorPurchase
    }
  }
  if (!activeBlockTimeRow) {
    const { data: fallbackBlockTime } = await supabase
      .from('pilot_block_time_purchases')
      .select('id, hours_remaining, rate_per_hour, expires_at, hours_purchased, status, package:block_time_packages(name)')
      .eq('user_id', userId)
      .in('status', ['active', 'expired'])
      .gte('expires_at', booking.scheduled_start)
      .gt('hours_remaining', 0)
      .order('activated_at', { ascending: true })
      .limit(1)
      .maybeSingle()
    activeBlockTimeRow = fallbackBlockTime
  }

  // Also check for exhausted or 0-hour unexpired packages
  if (!activeBlockTimeRow) {
    const { data: candidatePurchases } = await supabase
      .from('pilot_block_time_purchases')
      .select('id, hours_remaining, rate_per_hour, expires_at, hours_purchased, status, package:block_time_packages(name)')
      .eq('user_id', userId)
      .in('status', ['active', 'exhausted'])
      .order('activated_at', { ascending: false })
      .limit(10)

    const validCandidate = candidatePurchases?.find((p) => {
      if (!p.expires_at) return true
      const expiry = new Date(p.expires_at).getTime()
      return expiry >= Date.now() || (booking.scheduled_start && expiry >= new Date(booking.scheduled_start).getTime())
    })
    if (validCandidate) {
      activeBlockTimeRow = validCandidate
    }
  }

  const activeBlockTimeSummary = activeBlockTimeRow ? {
    id: activeBlockTimeRow.id,
    hours_remaining: Number(activeBlockTimeRow.hours_remaining),
    rate_per_hour: Number(activeBlockTimeRow.rate_per_hour),
    expires_at: activeBlockTimeRow.expires_at,
    status: (activeBlockTimeRow as any).status ?? 'active',
    package_name: (Array.isArray((activeBlockTimeRow as any).package)
      ? (activeBlockTimeRow as any).package[0]?.name
      : (activeBlockTimeRow as any).package?.name) ?? `${(activeBlockTimeRow as any).hours_purchased ?? ''}h Block Time Package`,
    hours_purchased: Number((activeBlockTimeRow as any).hours_purchased ?? 0),
  } : null

  const calc = calculatePostFlightCharges({
    vdoTotal: input.vdo_total,
    bookingSlotHours,
    scheduledStart: booking.scheduled_start,
    scheduledEnd: booking.scheduled_end,
    defaultHourlyRate,
    airports: (airportRows ?? []) as any[],
    landingRows: input.landing_rows ?? [],
    activeBlockTime: activeBlockTimeSummary,
    customerCreditCents: creditRow?.balance_cents ?? 0,
    minimumVdoDecision: input.minimum_vdo_decision,
  })

  if (calc.validationError) {
    throw new Error(`VALIDATION: ${calc.validationError}`)
  }

  const rateCents = Math.round(calc.hourlyRate * 100)
  const adminSupabase = createAdminClient()

  // Fetch any existing invoice to check previous upfront payments on file
  const { data: existingInvoice } = await adminSupabase
    .from('booking_invoices')
    .select('id, invoice_number, status, payment_method, total_paid_cents, subtotal_cents, stripe_payment_intent_id')
    .eq('booking_id', input.booking_id)
    .maybeSingle()

  const upfrontPaidCents = (existingInvoice?.total_paid_cents && existingInvoice.total_paid_cents > 0)
    ? existingInvoice.total_paid_cents
    : 0

  const grossSettlementCents = Math.max(0, calc.subtotalCents - calc.creditAppliedCents)
  const netPayableDueCents = Math.max(0, grossSettlementCents - upfrontPaidCents)

  const isOnlineStripePaymentPending = input.payment_method === 'stripe' && netPayableDueCents > 0
  if (isOnlineStripePaymentPending && !ONLINE_PAYMENTS_ENABLED) {
    throw new Error('Online payment is temporarily unavailable. Please pay by bank transfer instead.')
  }

  // Check if active flight record already exists
  const { data: existingRecords } = await supabase
    .from('flight_records')
    .select('id, status, submitted_at')
    .eq('booking_id', input.booking_id)
  
  let flightRecordId: string
  const existingActiveRecord = (existingRecords ?? []).find(r => r.status !== 'rejected')
  
  if (existingActiveRecord) {
    flightRecordId = existingActiveRecord.id
    const adminSupabase = createAdminClient()

    const scheduledHours =
      (new Date(booking.scheduled_end).getTime() - new Date(booking.scheduled_start).getTime()) /
      (1000 * 60 * 60)

    // Validate total-only input
    validateTotalOnlyReadings({
      vdo_total: input.vdo_total,
      tacho_total: input.tacho_total,
      air_switch_total: input.air_switch_total,
      mr_total: input.mr_total,
      oil_added: input.oil_added ?? null,
      oil_total: input.oil_total ?? null,
      fuel_added: input.fuel_added ?? null,
      fuel_returned: input.fuel_returned ?? null,
      landings: input.landings ?? null,
      notes: input.customer_notes ?? null,
    })

    // Compute start/stop from last finalized aircraft log
    const baseline = await getLastFinalizedLogStop(booking.aircraft_id)
    const readings = buildReadingsFromTotals(
      {
        vdo_total: input.vdo_total,
        tacho_total: input.tacho_total,
        air_switch_total: input.air_switch_total,
        mr_total: input.mr_total,
        oil_added: input.oil_added ?? null,
        oil_total: input.oil_total ?? null,
        fuel_added: input.fuel_added ?? null,
        fuel_returned: input.fuel_returned ?? null,
        landings: input.landings ?? null,
        notes: input.customer_notes ?? null,
      },
      baseline,
    )

    const flags: ReviewFlag[] = generateReviewFlags({
      tacho_start: readings.tacho_start,
      tacho_stop: readings.tacho_stop,
      vdo_start: readings.vdo_start,
      vdo_stop: readings.vdo_stop,
      air_switch_start: readings.air_switch_start,
      air_switch_stop: readings.air_switch_stop,
      oil_added: input.oil_added,
      fuel_added: input.fuel_added,
      landings: input.landings,
      scheduled_hours: scheduledHours,
    })

    const now = new Date().toISOString()

    const isClarificationFlow =
      existingActiveRecord.status === 'needs_clarification' ||
      existingActiveRecord.status === 'resubmitted'

    const targetFrStatus = isOnlineStripePaymentPending
      ? (isClarificationFlow ? 'needs_clarification' : 'draft')
      : (isClarificationFlow ? 'resubmitted' : 'pending_review')

    const { error: frUpdateErr } = await adminSupabase
      .from('flight_records')
      .update({
        date: input.date,
        pic_name: input.pic_name ?? null,
        pic_arn: input.pic_arn ?? null,
        tacho_start: readings.tacho_start,
        tacho_stop: readings.tacho_stop,
        vdo_start: readings.vdo_start,
        vdo_stop: readings.vdo_stop,
        air_switch_start: readings.air_switch_start,
        air_switch_stop: readings.air_switch_stop,
        mr_start: readings.mr_start,
        mr_stop: readings.mr_stop,
        oil_added: input.oil_added ?? null,
        oil_total: input.oil_total ?? null,
        fuel_added: input.fuel_added ?? null,
        fuel_returned: input.fuel_returned ?? null,
        landings: input.landings ?? null,
        customer_notes: input.customer_notes ?? null,
        declaration_accepted_at: input.declaration_accepted ? now : null,
        signature_type: input.signature_type ?? 'none',
        signature_value: input.signature_value ?? null,
        submitted_at: targetFrStatus === 'draft' ? null : (existingActiveRecord.submitted_at || now),
        status: targetFrStatus,
        review_flags: flags.length > 0 ? flags : null,
        updated_at: now,
      })
      .eq('id', flightRecordId)

    if (frUpdateErr) {
      console.error('[submitAndPayPostFlight] flight_records update failed:', frUpdateErr)
      throw new Error(`Failed to update flight record: ${frUpdateErr.message}`)
    }

    // If clarification was resolved, mark clarification resolved
    if (isClarificationFlow && targetFrStatus === 'resubmitted') {
      await adminSupabase
        .from('flight_record_clarifications')
        .update({ is_resolved: true, resolved_at: now })
        .or(`flight_record_id.eq.${flightRecordId},booking_id.eq.${input.booking_id}`)
    }

    const { data: snapshotProfile } = await supabase
      .from('profiles')
      .select('full_name, pilot_arn')
      .eq('id', booking.booking_owner_user_id)
      .single()

    const ledgerPicName =
      input.pic_name?.trim() ||
      booking.pic_name ||
      snapshotProfile?.full_name ||
      'Pilot'
    const ledgerPicArn =
      input.pic_arn?.trim() ||
      booking.pic_arn ||
      snapshotProfile?.pilot_arn ||
      null

    await upsertAircraftFlightLogRecord({
      aircraft_id: booking.aircraft_id,
      flight_date: input.date,
      pic_user_id: booking.booking_owner_user_id,
      pic_name: ledgerPicName,
      pic_arn: ledgerPicArn,
      readings,
      related_booking_id: input.booking_id,
      source: 'booking_customer_post_flight',
      review_status: 'pending_admin_review',
      created_by: userId,
      updated_by: userId,
    })

    // Mark any active clarification as resolved only if payment is not pending
    if (!isOnlineStripePaymentPending) {
      await adminSupabase
        .from('flight_record_clarifications')
        .update({ is_resolved: true, resolved_at: now })
        .or(`flight_record_id.eq.${flightRecordId},booking_id.eq.${input.booking_id}`)
    }

    // Sync flight_record_landings
    if (input.landing_rows && input.landing_rows.length > 0) {
      await adminSupabase.from('flight_record_landings').delete().eq('flight_record_id', flightRecordId)
      const frlPayload = input.landing_rows
        .filter(r => r.airport_id && Number(r.landing_count) > 0)
        .map(r => ({
          flight_record_id: flightRecordId,
          airport_id: r.airport_id,
          landing_count: Number(r.landing_count),
        }))
      if (frlPayload.length > 0) {
        await adminSupabase.from('flight_record_landings').insert(frlPayload)
      }
    }

    // Update booking status
    const targetBookingStatus = isOnlineStripePaymentPending ? booking.status : 'pending_post_flight_review'
    await adminSupabase
      .from('bookings')
      .update({
        status: targetBookingStatus,
        payment_status: isOnlineStripePaymentPending ? 'final_pending' : undefined,
        updated_at: now,
      })
      .eq('id', input.booking_id)

    // Audit log
    await supabase
      .from('booking_audit_events')
      .insert({
        booking_id: input.booking_id,
        aircraft_id: booking.aircraft_id,
        related_record_type: 'flight_record',
        related_record_id: flightRecordId,
        actor_user_id: userId,
        actor_role: 'customer',
        event_type: isOnlineStripePaymentPending
          ? 'flight_record_drafted'
          : (isClarificationFlow ? 'flight_record_resubmitted' : 'flight_record_submitted'),
        event_summary: isOnlineStripePaymentPending
          ? 'Customer updated flight record draft pending online payment completion.'
          : (isClarificationFlow
              ? `Customer resubmitted updated flight record following clarification request. ${flags.length} review flag(s) generated.`
              : `Customer submitted post-flight record. ${flags.length} review flag(s) generated.`),
        new_value: {
          flight_record_id: flightRecordId,
          booking_status: targetBookingStatus,
          review_flag_count: flags.length,
          has_errors: flags.some(f => f.severity === 'error'),
          is_online_payment_pending: isOnlineStripePaymentPending,
        },
      })

    // Submission / Resubmission notification to operations (only if payment is not pending)
    if (!isOnlineStripePaymentPending) {
      const [{ data: ownerProfile }, { data: aircraft }] = await Promise.all([
        supabase.from('profiles').select('full_name, email').eq('id', booking.booking_owner_user_id).single(),
        supabase.from('aircraft').select('registration, model').eq('id', booking.aircraft_id).single(),
      ])

      const aircraftData = aircraft as { registration?: string; model?: string } | null
      const aircraftLabel = aircraftData?.registration
        ? `${aircraftData.registration}${aircraftData.model ? ` (${aircraftData.model})` : ''}`
        : 'Aircraft'

      const bookingRecordWithRef = booking as { booking_reference?: string | null; scheduled_start: string }

      if (isClarificationFlow) {
        await notifyFlightRecordResubmitted({
          bookingId: input.booking_id,
          bookingReference: bookingRecordWithRef.booking_reference ?? input.booking_id.slice(0, 8).toUpperCase(),
          customerEmail: ownerProfile?.email ?? '',
          customerName: ownerProfile?.full_name ?? 'Pilot',
          aircraft: aircraftLabel,
          bookingDate: new Date(booking.scheduled_start).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'full' }),
        }).catch((error) => console.error('[submitAndPayPostFlight] resubmission notification failed:', error))
      } else {
        await notifyFlightRecordSubmitted({
          bookingId: input.booking_id,
          bookingReference: bookingRecordWithRef.booking_reference ?? input.booking_id.slice(0, 8).toUpperCase(),
          customerEmail: ownerProfile?.email ?? '',
          customerName: ownerProfile?.full_name ?? 'Pilot',
          aircraft: aircraftLabel,
          bookingDate: new Date(booking.scheduled_start).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'full' }),
        }).catch((error) => console.error('[submitAndPayPostFlight] submission notification failed:', error))
      }
    }
  } else {
    const submissionResult = await createFlightRecordForBooking(
      supabase,
      booking,
      input,
      { userId, role: 'customer' },
      { isDraft: isOnlineStripePaymentPending },
    )
    flightRecordId = submissionResult.flightRecordId
  }

  const now = new Date().toISOString()

  // 3. Handle specific payment methods and invoice creation
  let invoiceId = ''
  let invoiceNumber = ''
  let stripeCheckoutUrl: string | null = null

  if (isOnlineStripePaymentPending) {
    // For pending online Stripe payments, do NOT create a premature payment_required invoice in the database.
    // The authoritative invoice will be generated and finalized upon successful payment in the Stripe webhook.
    const remainingPayableCents = netPayableDueCents
    const surchargeCents = Math.round(remainingPayableCents * 0.0175 + 30)
    const stripeUnitAmount = remainingPayableCents + surchargeCents

    const stripeKey = process.env.STRIPE_SECRET_KEY
    if (stripeKey && remainingPayableCents > 0) {
      const stripe = new Stripe(stripeKey, { apiVersion: '2023-10-16' as any })
      const appUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
      const { data: userProfile } = await supabase.from('profiles').select('email, full_name').eq('id', userId).single()
      const displayRef = booking.booking_reference ?? input.booking_id.slice(0, 8).toUpperCase()

      const compactLandingItems = (calc.landingItems ?? []).map((item) => ({
        id: item.airportId,
        c: item.landingCount,
        u: item.unitAmountCents,
        t: item.totalAmountCents,
      }))
      const serializedLandings = JSON.stringify(compactLandingItems)

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        mode: 'payment',
        customer_email: userProfile?.email ?? undefined,
        line_items: [
          {
            price_data: {
              currency: 'aud',
              product_data: { name: `OZ Rent A Plane Flight (${displayRef})` },
              unit_amount: stripeUnitAmount,
            },
            quantity: 1,
          },
        ],
        metadata: {
          booking_id: input.booking_id,
          customer_id: userId,
          flight_record_id: flightRecordId,
          invoice_type: 'standard',
          flow: 'post_flight',
          is_post_flight: 'true',
          base_amount_paid_cents: String(remainingPayableCents),
          upfront_paid_cents: String(upfrontPaidCents),
          billed_vdo_hours: String(calc.billedVdoHours),
          rate_cents_per_hour: String(rateCents),
          flight_base_cents: String(calc.flightBaseCents),
          landing_subtotal_cents: String(calc.landingSubtotalCents),
          subtotal_cents: String(calc.subtotalCents),
          credit_applied_cents: String(calc.creditAppliedCents),
          amount_due_cents: String(remainingPayableCents),
          surcharge_cents: String(surchargeCents),
          total_card_charge_cents: String(stripeUnitAmount),
          customer_notes: (input.customer_notes ?? '').slice(0, 480),
          landing_items: serializedLandings.length <= 480 ? serializedLandings : '',
          is_block_time: calc.isBlockTime ? 'true' : 'false',
          block_package_id: calc.blockPackageId ?? '',
          block_package_name: (calc.blockPackageName ?? '').slice(0, 100),
          block_hours_before: calc.blockHoursBefore != null ? String(calc.blockHoursBefore) : '',
          block_hours_deducted: String(calc.blockHoursDeducted),
          block_hours_remaining_after: calc.blockHoursRemainingAfter != null ? String(calc.blockHoursRemainingAfter) : '',
          block_overage_hours: String(calc.blockOverageHours),
          block_overage_amount_cents: String(calc.blockOverageAmountCents),
          actual_hours_refund_request: input.actual_hours_refund_request
            ? JSON.stringify(input.actual_hours_refund_request).slice(0, 480)
            : '',
        },
        success_url: `${appUrl}/dashboard/bookings/${input.booking_id}?payment=success`,
        cancel_url: `${appUrl}/dashboard/bookings/${input.booking_id}?payment=cancelled`,
      })

      stripeCheckoutUrl = session.url
    }
  } else {
    // 3a. Block time hours — deducted once per booking. The RPC gives back any
    // hours an earlier submission of this booking took, then deducts the new
    // amount under a row lock, so a re-submit can never take the hours twice
    // and a top-up / another flight in between is never overwritten.
    const deductFromPackage = calc.isBlockTime && calc.blockPackageId && calc.blockHoursDeducted > 0
    if (deductFromPackage || priorDeducted > 0) {
      const { data: deductionRows, error: deductionErr } = await adminSupabase.rpc('set_booking_block_time_deduction', {
        p_booking_id: input.booking_id,
        p_purchase_id: deductFromPackage ? calc.blockPackageId : null,
        p_hours: deductFromPackage ? calc.blockHoursDeducted : 0,
        p_overage_hours: deductFromPackage ? calc.blockOverageHours : 0,
        p_overage_amount: deductFromPackage ? calc.blockOverageAmountCents / 100 : 0,
      })
      if (deductionErr) {
        console.error('[submitAndPayPostFlight] block time deduction failed:', deductionErr)
        throw new Error(
          deductionErr.message?.startsWith('BLOCK_TIME:')
            ? `VALIDATION: ${deductionErr.message.replace(/^BLOCK_TIME:\s*/, '')}`
            : 'Failed to deduct your block time hours. Please try again.',
        )
      }
      const deduction = (Array.isArray(deductionRows) ? deductionRows[0] : deductionRows) as
        { out_hours_before: number | null; out_hours_after: number | null } | null
      if (deductFromPackage && deduction?.out_hours_after != null) {
        calc.blockHoursRemainingAfter = Number(deduction.out_hours_after)
      }
      void emitBlockTimeUpdated(userId)
    }

    // 3b. Find or create booking invoice for completed payments / bank transfers
    const { data: existingInvoice } = await adminSupabase
      .from('booking_invoices')
      .select('id, invoice_number, status, payment_method, total_paid_cents, subtotal_cents')
      .eq('booking_id', input.booking_id)
      .maybeSingle()

    invoiceId = existingInvoice?.id || ''
    invoiceNumber = existingInvoice?.invoice_number || ''

    const isZeroBalance = netPayableDueCents === 0
    const invoiceStatus = input.payment_method === 'previous_payment'
      ? (existingInvoice?.status ?? 'bank_transfer_pending_review')
      : input.payment_method === 'bank_transfer'
      ? 'bank_transfer_pending_review'
      : (isZeroBalance ? 'paid' : 'payment_verification_required')

    const dbPaymentMethod = input.payment_method === 'previous_payment'
      ? (existingInvoice?.payment_method ?? 'card')
      : input.payment_method === 'stripe'
      ? 'card'
      : ((input.payment_method === 'credit_or_block_time' || isZeroBalance) ? 'account_credit' : input.payment_method)

    const matchHrs = calc.blockPackageName?.match(/(\d+(?:\.\d+)?)\s*(?:hrs?|hours?)/i)
    const blockTimeSnapshot = calc.isBlockTime ? {
      package_id: calc.blockPackageId,
      package_name: calc.blockPackageName,
      hours_purchased: matchHrs ? Number(matchHrs[1]) : undefined,
      hours_before: calc.blockHoursBefore,
      hours_deducted: calc.blockHoursDeducted,
      hours_remaining: calc.blockHoursRemainingAfter,
      overage_hours: calc.blockOverageHours,
      overage_amount_cents: calc.blockOverageAmountCents,
    } : null

    const combinedNotesObj: Record<string, any> = {}
    if (blockTimeSnapshot) combinedNotesObj.block_time = blockTimeSnapshot
    if (input.customer_notes) combinedNotesObj.customer_notes = input.customer_notes
    if (input.actual_hours_refund_request) combinedNotesObj.actual_hours_refund_request = input.actual_hours_refund_request

    const adminNotesPayload = Object.keys(combinedNotesObj).length > 0
      ? JSON.stringify(combinedNotesObj)
      : (input.customer_notes ?? null)

    if (!invoiceId) {
      invoiceNumber = `BKINV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}-${input.booking_id.slice(0, 6).toUpperCase()}`

      const { data: newInvoice, error: invInsertErr } = await adminSupabase
        .from('booking_invoices')
        .insert({
          booking_id: input.booking_id,
          customer_id: userId,
          invoice_number: invoiceNumber,
          status: invoiceStatus,
          currency: 'aud',
          vdo_reading: calc.billedVdoHours,
          rate_cents_per_hour: rateCents,
          base_amount_cents: calc.flightBaseCents,
          landing_subtotal_cents: calc.landingSubtotalCents,
          subtotal_cents: calc.subtotalCents,
          advance_applied_cents: calc.creditAppliedCents,
          stripe_amount_due_cents: netPayableDueCents,
          total_paid_cents: isZeroBalance ? calc.subtotalCents : 0,
          payment_method: dbPaymentMethod,
          paid_at: isZeroBalance ? now : null,
          finalised_by: userId,
          finalised_at: now,
          admin_notes: adminNotesPayload,
        })
        .select('id, invoice_number')
        .single()

      if (invInsertErr || !newInvoice) {
        console.error('[submitAndPayPostFlight] Invoice creation failed with status', invoiceStatus, invInsertErr)
        throw new Error('Failed to create booking invoice.')
      }
      invoiceId = newInvoice.id
      invoiceNumber = newInvoice.invoice_number

      // Insert landing charges
      if (calc.landingItems.length > 0 && invoiceId) {
        await adminSupabase.from('booking_landing_charges').delete().eq('booking_invoice_id', invoiceId)
        await adminSupabase.from('booking_landing_charges').insert(
          calc.landingItems.map(item => ({
            booking_invoice_id: invoiceId,
            booking_id: input.booking_id,
            airport_id: item.airportId,
            landing_count: item.landingCount,
            unit_amount_cents: item.unitAmountCents,
            total_amount_cents: item.totalAmountCents,
          }))
        )
      }
    } else {
      // Update existing invoice
      const updatePayload: Record<string, any> = {
        vdo_reading: calc.billedVdoHours,
        rate_cents_per_hour: rateCents,
        base_amount_cents: calc.flightBaseCents,
        landing_subtotal_cents: calc.landingSubtotalCents,
        subtotal_cents: calc.subtotalCents,
        advance_applied_cents: calc.creditAppliedCents,
        stripe_amount_due_cents: netPayableDueCents,
        admin_notes: adminNotesPayload,
        updated_at: now,
      }
      if (input.payment_method !== 'previous_payment') {
        updatePayload.payment_method = dbPaymentMethod
        updatePayload.status = invoiceStatus
      }
      if (isZeroBalance) {
        updatePayload.total_paid_cents = calc.subtotalCents
        updatePayload.paid_at = now
      }
      await adminSupabase.from('booking_invoices').update(updatePayload).eq('id', invoiceId)

      if (invoiceId) {
        await adminSupabase.from('booking_landing_charges').delete().eq('booking_invoice_id', invoiceId)
        if (calc.landingItems.length > 0) {
          await adminSupabase.from('booking_landing_charges').insert(
            calc.landingItems.map(item => ({
              booking_invoice_id: invoiceId,
              booking_id: input.booking_id,
              airport_id: item.airportId,
              landing_count: item.landingCount,
              unit_amount_cents: item.unitAmountCents,
              total_amount_cents: item.totalAmountCents,
            }))
          )
        }
      }
    }

    if (invoiceId) {
      void requestPdfGeneration({
        type: 'standard_booking',
        invoiceId,
      })
    }

    if (input.payment_method === 'bank_transfer' && input.bank_transfer_receipt_path && invoiceId) {
      const { data: insertedSubmission } = await adminSupabase
        .from('booking_bank_transfer_submissions')
        .insert({
          invoice_id: invoiceId,
          booking_id: input.booking_id,
          customer_id: userId,
          reference: input.bank_transfer_reference?.trim() || invoiceNumber,
          receipt_storage_path: input.bank_transfer_receipt_path,
          status: 'pending_review',
        })
        .select('id')
        .single()

      // Matching Xero invoice (carries the reference the customer used). It is
      // never auto-approved while the flight readings await the admin's review.
      if (insertedSubmission?.id) {
        await registerXeroInvoiceForSubmission({ table: 'booking_bank_transfer_submissions', submissionId: insertedSubmission.id })
      }
    }
  }

  // Audit actual hours refund request if requested by pilot
  if (input.actual_hours_refund_request?.requested) {
    await adminSupabase.from('booking_audit_events').insert({
      booking_id: input.booking_id,
      aircraft_id: booking.aircraft_id,
      actor_user_id: userId,
      actor_role: 'customer',
      event_type: 'actual_hours_refund_requested',
      event_summary: `Customer requested actual hours refund (${input.actual_hours_refund_request.actual_vdo_hours}h flown vs ${input.actual_hours_refund_request.enforced_minimum_hours}h minimum, difference $${(input.actual_hours_refund_request.difference_amount_cents / 100).toFixed(2)}).`,
      new_value: input.actual_hours_refund_request as any,
    })
  }

  // 5. Send notification email to admin and customer (only if online payment is NOT pending)
  if (!isOnlineStripePaymentPending) {
    const { data: userProfile } = await supabase.from('profiles').select('email, full_name').eq('id', userId).maybeSingle()
    const bookingRef = booking.booking_reference ?? booking.id.slice(0, 8).toUpperCase()
    const reg = aircraftData?.registration ?? 'Aircraft'
    const bookingDateStr = new Date(booking.scheduled_start).toLocaleDateString('en-CA')

    if (existingActiveRecord) {
      void notifyFlightRecordResubmitted({
        bookingId: input.booking_id,
        bookingReference: bookingRef,
        customerEmail: userProfile?.email ?? '',
        customerName: userProfile?.full_name ?? booking.pic_name ?? 'Customer',
        aircraft: reg,
        bookingDate: bookingDateStr,
        vdoHours: calc.billedVdoHours,
        totalAmountCents: calc.subtotalCents,
      })
    } else {
      void notifyFlightRecordSubmitted({
        bookingId: input.booking_id,
        bookingReference: bookingRef,
        customerEmail: userProfile?.email ?? '',
        customerName: userProfile?.full_name ?? booking.pic_name ?? 'Customer',
        aircraft: reg,
        bookingDate: bookingDateStr,
      })
    }
  }

  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/bookings/${input.booking_id}`)
  revalidatePath('/dashboard/billing')
  revalidatePath('/admin')
  revalidatePath('/admin/bookings/post-flight')

  void emitFlightRecordUpdated({ bookingId: input.booking_id, userId })
  void emitBookingChanged({ bookingId: input.booking_id, userId })
  void emitOpsChanged()

  return {
    flightRecordId,
    invoiceId,
    invoiceNumber: invoiceNumber!,
    stripeCheckoutUrl,
    amountDueCents: calc.amountDueCents,
    settledImmediately: calc.amountDueCents === 0 || input.payment_method === 'bank_transfer' || input.payment_method === 'previous_payment',
  }
}


// ─── Submit clarification response ────────────────────────────────────────────
// Customer responds to an admin clarification request.
// Status moves back to pending_confirmation so the admin can re-review.
// The held slot is NOT released — blocks remain active throughout.
export async function submitClarificationResponse(
  bookingId: string,
  response:  string,
): Promise<void> {
  const { supabase, userId } = await requireCustomer()

  if (!response.trim()) throw new Error('VALIDATION: A response is required.')

  // Ownership + status gate
  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, aircraft_id, booking_reference, booking_owner_user_id')
    .eq('id', bookingId)
    .eq('booking_owner_user_id', userId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found or access denied.')
  if (booking.status !== 'needs_clarification') {
    throw new Error('VALIDATION: This booking is not awaiting clarification.')
  }

  const now = new Date().toISOString()

  const { error: updateErr } = await supabase
    .from('bookings')
    .update({ status: 'pending_confirmation', updated_at: now })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to submit response.')

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         'needs_clarification',
    new_status:         'pending_confirmation',
    changed_by_user_id: userId,
    note:               response,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: userId,
    actor_role:    'customer',
    event_type:    'booking_updated',
    event_summary: 'Customer submitted clarification response.',
    new_value:     { status: 'pending_confirmation', response },
  })

  // Notify admin — fire-and-forget
  const { data: prof } = await supabase
    .from('profiles')
    .select('full_name')
    .eq('id', userId)
    .single()

  await notifyClarificationResponseReceived({
    ref:          booking.booking_reference ?? bookingId.slice(0, 8).toUpperCase(),
    customerName: prof?.full_name ?? 'Customer',
    response,
    bookingId,
  }).catch(e => console.error('[submitClarificationResponse] notification error:', e))

  revalidatePath('/dashboard')
  revalidatePath('/admin')

  void emitBookingChanged({ bookingId, userId })
  void emitOpsChanged()
}

// ─── Resubmit flight record ───────────────────────────────────────────────────
// Customer formally updates and resubmits a flight record that is in
// 'needs_clarification' state after an admin review request.
//
// Rules:
//   • booking.status stays 'pending_post_flight_review' — no change.
//   • flight_record.status moves to 'resubmitted'.
//   • Valid from: 'needs_clarification' only.
//   • Re-runs review flag generation on the updated readings.
//   • Marks the open flight_record_clarifications row as resolved.
//   • A message alone does NOT trigger this — only this explicit action.

export async function resubmitFlightRecord(
  input: ResubmitFlightRecordInput,
): Promise<void> {
  const { supabase, userId } = await requireCustomer()

  // Ownership + status gate
  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .select('id, aircraft_id, booking_owner_user_id, scheduled_start, scheduled_end, status, booking_reference, pic_name, pic_arn')
    .eq('id', input.booking_id)
    .eq('booking_owner_user_id', userId)
    .single()

  if (bookingErr || !booking) throw new Error('Booking not found or access denied.')
  if (booking.status !== 'pending_post_flight_review') {
    throw new Error(
      `VALIDATION: Expected booking status 'pending_post_flight_review'. Current: '${booking.status}'.`,
    )
  }

  // Verify flight record ownership and state
  const { data: fr, error: frErr } = await supabase
    .from('flight_records')
    .select('id, status, booking_id, aircraft_id')
    .eq('id', input.flight_record_id)
    .eq('booking_id', input.booking_id)
    .single()

  if (frErr || !fr) throw new Error('Flight record not found or access denied.')
  if (fr.status !== 'needs_clarification') {
    throw new Error(
      `VALIDATION: Resubmission is only allowed when flight record status is 'needs_clarification'. Current: '${fr.status}'.`,
    )
  }

  // Validate total-only input
  validateTotalOnlyReadings({
    vdo_total:        input.vdo_total,
    tacho_total:      input.tacho_total,
    air_switch_total: input.air_switch_total,
    mr_total:         input.mr_total,
    oil_added:        input.oil_added ?? null,
    oil_total:        input.oil_total ?? null,
    fuel_added:       input.fuel_added ?? null,
    fuel_returned:    input.fuel_returned ?? null,
    landings:         input.landings ?? null,
    notes:            input.customer_notes ?? null,
  })

  // Recompute start/stop from last finalized log
  const baseline = await getLastFinalizedLogStop(booking.aircraft_id)
  const readings = buildReadingsFromTotals(
    {
      vdo_total:        input.vdo_total,
      tacho_total:      input.tacho_total,
      air_switch_total: input.air_switch_total,
      mr_total:         input.mr_total,
      oil_added:        input.oil_added ?? null,
      oil_total:        input.oil_total ?? null,
      fuel_added:       input.fuel_added ?? null,
      fuel_returned:    input.fuel_returned ?? null,
      landings:         input.landings ?? null,
      notes:            input.customer_notes ?? null,
    },
    baseline,
  )

  // Re-generate review flags on the recalculated readings
  const scheduledHours =
    (new Date(booking.scheduled_end).getTime() - new Date(booking.scheduled_start).getTime()) /
    (1000 * 60 * 60)

  const flags: ReviewFlag[] = generateReviewFlags({
    tacho_start:      readings.tacho_start,
    tacho_stop:       readings.tacho_stop,
    vdo_start:        readings.vdo_start,
    vdo_stop:         readings.vdo_stop,
    air_switch_start: readings.air_switch_start,
    air_switch_stop:  readings.air_switch_stop,
    oil_added:        input.oil_added,
    fuel_added:       input.fuel_added,
    landings:         input.landings,
    scheduled_hours:  scheduledHours,
  })

  const now = new Date().toISOString()

  const { error: updateErr } = await supabase
    .from('flight_records')
    .update({
      tacho_start:      readings.tacho_start,
      tacho_stop:       readings.tacho_stop,
      vdo_start:        readings.vdo_start,
      vdo_stop:         readings.vdo_stop,
      air_switch_start: readings.air_switch_start,
      air_switch_stop:  readings.air_switch_stop,
      mr_start:         readings.mr_start,
      mr_stop:          readings.mr_stop,
      oil_added:        input.oil_added    ?? null,
      oil_total:        input.oil_total    ?? null,
      fuel_added:       input.fuel_added   ?? null,
      fuel_returned:    input.fuel_returned ?? null,
      landings:         input.landings     ?? null,
      customer_notes:   input.customer_notes ?? null,
      status:           'resubmitted',
      review_flags:     flags.length > 0 ? flags : null,
      updated_at:       now,
    })
    .eq('id', input.flight_record_id)

  if (updateErr) throw new Error('Failed to update flight record.')

  const { data: snapshotProfile } = await supabase
    .from('profiles')
    .select('full_name, pilot_arn')
    .eq('id', userId)
    .single()

  await upsertAircraftFlightLogRecord({
    aircraft_id: booking.aircraft_id,
    flight_date: new Date(booking.scheduled_start).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
    pic_user_id: userId,
    pic_name: booking.pic_name || snapshotProfile?.full_name || 'Pilot',
    pic_arn: booking.pic_arn || snapshotProfile?.pilot_arn || null,
    readings,
    related_booking_id: input.booking_id,
    source: 'booking_customer_post_flight',
    review_status: 'pending_admin_review',
    updated_by: userId,
  })

  // Mark the open clarification as resolved
  await supabase
    .from('flight_record_clarifications')
    .update({ is_resolved: true, resolved_at: now })
    .eq('flight_record_id', input.flight_record_id)
    .eq('is_resolved', false)

  // Audit event
  await supabase.from('booking_audit_events').insert({
    booking_id:          input.booking_id,
    aircraft_id:         booking.aircraft_id,
    related_record_type: 'flight_record',
    related_record_id:   input.flight_record_id,
    actor_user_id:       userId,
    actor_role:          'customer',
    event_type:          'flight_record_resubmitted',
    event_summary:       `Customer resubmitted flight record. ${flags.length} review flag(s) generated.`,
    new_value: {
      flight_record_status: 'resubmitted',
      review_flag_count:    flags.length,
    },
  })

  // Notify admin — fire-and-forget
  const [{ data: prof }, { data: aircraft }] = await Promise.all([
    supabase.from('profiles').select('full_name').eq('id', userId).single(),
    supabase.from('aircraft').select('registration').eq('id', booking.aircraft_id).single(),
  ])

  await notifyFlightRecordResubmitted({
    ref:          booking.booking_reference ?? input.booking_id.slice(0, 8).toUpperCase(),
    customerName: prof?.full_name ?? 'Customer',
    aircraftReg:  (aircraft as { registration?: string } | null)?.registration ?? 'Unknown',
    bookingId:    input.booking_id,
  }).catch(e => console.error('[resubmitFlightRecord] notification error:', e))

  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/bookings/${input.booking_id}`)
  revalidatePath('/admin/bookings/post-flight')

  void emitFlightRecordUpdated({ bookingId: input.booking_id, userId })
  void emitOpsChanged()
}

// ─── Upload flight record evidence ────────────────────────────────────────────
// Uploads a single evidence file to the flight_record_evidence storage bucket
// and records metadata in flight_record_attachments.
//
// Called from the client after submitFlightRecord() or resubmitFlightRecord()
// returns the flight_record_id.  One call per file.
//
// Storage path: {bookingId}/{flightRecordId}/{timestamp}-{random}.{ext}
// Bucket:       flight_record_evidence  (private, 10 MB limit, JPEG/PNG only)
//
// Allowed flight record statuses for upload:
//   pending_review  — just submitted (initial flow)
//   resubmitted     — just resubmitted (clarification flow)
//
// needs_clarification is intentionally excluded: the customer must trigger a
// formal resubmit (changing status to resubmitted) before new evidence is
// accepted.  This keeps the evidence timeline clean.

export async function uploadFlightRecordEvidence(
  formData: FormData,
): Promise<{ storagePath: string; attachmentId: string }> {
  const { supabase, userId } = await requireCustomer()

  const file           = formData.get('file')           as File   | null
  const flightRecordId = formData.get('flightRecordId') as string | null
  const bookingId      = formData.get('bookingId')      as string | null

  if (!file || !flightRecordId || !bookingId) {
    throw new Error('VALIDATION: Missing required upload fields.')
  }

  // Type + size validated server-side (defence in depth; client already validates)
  const ALLOWED = new Set(['image/jpeg', 'image/png'])
  const MAX_BYTES = 10 * 1024 * 1024

  if (!ALLOWED.has(file.type)) {
    throw new Error('VALIDATION: Only JPEG and PNG files are allowed.')
  }
  if (file.size > MAX_BYTES) {
    throw new Error(
      `VALIDATION: File too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Max 10 MB per file.`,
    )
  }

  // Verify booking ownership
  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .select('id')
    .eq('id', bookingId)
    .eq('booking_owner_user_id', userId)
    .single()

  if (bookingErr || !booking) throw new Error('Booking not found or access denied.')

  // Verify flight record belongs to booking and is in an upload-permitted state
  const { data: fr, error: frErr } = await supabase
    .from('flight_records')
    .select('id, status, aircraft_id')
    .eq('id', flightRecordId)
    .eq('booking_id', bookingId)
    .single()

  if (frErr || !fr) throw new Error('Flight record not found.')

  const uploadableStatuses = ['draft', 'pending_review', 'resubmitted', 'needs_clarification']
  if (!uploadableStatuses.includes(fr.status)) {
    throw new Error(
      `VALIDATION: Evidence cannot be uploaded for a flight record with status "${fr.status}".`,
    )
  }

  // Build a unique, collision-safe storage path
  const ext     = file.name.split('.').pop()?.toLowerCase() ?? 'jpg'
  const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'pdf'].includes(ext) ? ext : 'jpg'
  const unique  = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  const storagePath = `${bookingId}/${flightRecordId}/${unique}.${safeExt}`
  const adminSupabase = createAdminClient()

  // Upload to bucket with fallback
  let uploadErr = (await adminSupabase.storage
    .from('flight_record_evidence')
    .upload(storagePath, file, { contentType: file.type, upsert: false })).error

  if (uploadErr) {
    const fallbackRes = await adminSupabase.storage
      .from('bank_transfer_receipts')
      .upload(storagePath, file, { contentType: file.type, upsert: false })
    uploadErr = fallbackRes.error
  }

  if (uploadErr) throw new Error(`Upload failed: ${uploadErr.message}`)

  // Record metadata — atomic: if this fails, remove the orphaned file
  const { data: attachment, error: dbErr } = await adminSupabase
    .from('flight_record_attachments')
    .insert({
      flight_record_id:    flightRecordId,
      booking_id:          bookingId,
      aircraft_id:         fr.aircraft_id,
      uploaded_by_user_id: userId,
      attachment_type:     'other',
      storage_path:        storagePath,
      file_name:           file.name,
      mime_type:           file.type,
      file_size:           file.size,
    })
    .select('id')
    .single()

  if (dbErr || !attachment) {
    // Best-effort cleanup of the already-uploaded file
    await adminSupabase.storage.from('flight_record_evidence').remove([storagePath])
    throw new Error('Failed to record attachment metadata. The file was not saved.')
  }

  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath(`/admin/bookings/post-flight/${flightRecordId}`)

  void emitFlightRecordUpdated({ bookingId, userId })

  return { storagePath, attachmentId: attachment.id }
}

export async function uploadPostFlightBankTransferReceipt(
  formData: FormData,
): Promise<{ storagePath: string }> {
  const { supabase, userId } = await requireCustomer()

  const file = formData.get('receipt') as File | null
  const bookingId = formData.get('bookingId') as string | null

  if (!file || !bookingId) {
    throw new Error('VALIDATION: Missing receipt file or booking ID.')
  }

  const validTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
  if (!validTypes.includes(file.type)) {
    throw new Error('VALIDATION: Invalid file type. Please upload JPEG, PNG, WebP, or PDF.')
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error('VALIDATION: File is too large. Maximum size is 10MB.')
  }

  const fileExt = file.name.split('.').pop()
  const filePath = `receipts/${userId}/${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`
  const adminSupabase = createAdminClient()

  let uploadError = (await adminSupabase.storage
    .from('bank_transfer_receipts')
    .upload(filePath, file, { contentType: file.type, upsert: false })).error

  if (uploadError) {
    console.warn('[uploadPostFlightBankTransferReceipt] primary bucket failed, trying flight_record_evidence:', uploadError)
    const fallbackRes = await adminSupabase.storage
      .from('flight_record_evidence')
      .upload(filePath, file, { contentType: file.type, upsert: false })
    uploadError = fallbackRes.error
  }

  if (uploadError) {
    console.error('[uploadPostFlightBankTransferReceipt] upload error:', uploadError)
    throw new Error('Failed to upload bank transfer receipt. Please try again.')
  }

  return { storagePath: filePath }
}


// ─── Customer cancellation ────────────────────────────────────────────────────

const CUSTOMER_CANCELLABLE_STATUSES = [
  'confirmed',
  'pending_confirmation',
  'ready_for_dispatch',
  'dispatched',
] as const

// Helper: load & verify booking ownership + cancellable status
async function loadCancellableBooking(bookingId: string) {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('id, status, booking_type, scheduled_start, aircraft_id, booking_reference, estimated_amount')
    .eq('id', bookingId)
    .eq('booking_owner_user_id', user.id)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'standard') {
    throw new Error('VALIDATION: Only standard bookings can be cancelled by the customer.')
  }
  if (!CUSTOMER_CANCELLABLE_STATUSES.includes(booking.status as typeof CUSTOMER_CANCELLABLE_STATUSES[number])) {
    throw new Error(`VALIDATION: Booking cannot be cancelled from status "${booking.status}".`)
  }

  return { supabase, userId: user.id, booking }
}

/**
 * Immediately cancel a booking when departure is more than 24 hours away.
 * Releases all related schedule blocks and records status history.
 */
export async function cancelBookingNow(bookingId: string): Promise<void> {
  const { supabase, userId, booking } = await loadCancellableBooking(bookingId)
  const now = new Date()

  // Server-side 24h guard — must be more than 24h before departure
  const hoursUntilDeparture =
    (new Date(booking.scheduled_start).getTime() - now.getTime()) / (1000 * 60 * 60)

  if (hoursUntilDeparture <= 24) {
    throw new Error(
      'VALIDATION: Departure is within 24 hours. Use requestLateCancellation for late cancellations.',
    )
  }

  const oldStatus = booking.status
  const admin = createAdminClient()

  // Cancel the booking
  const { error: updateErr } = await admin
    .from('bookings')
    .update({
      status:                  'cancelled',
      cancellation_category:   'customer',
      updated_at:              now.toISOString(),
    })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to cancel booking.')

  // Release all linked schedule blocks
  await admin
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)

  // Status history — customer-facing
  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         oldStatus,
    new_status:         'cancelled',
    changed_by_user_id: userId,
    note:               'Booking cancelled by customer more than 24 hours before departure.',
  })

  // Audit event
  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: userId,
    actor_role:    'customer',
    event_type:    'booking_cancelled',
    event_summary: 'Customer cancelled booking (>24 h before departure).',
    new_value:     { status: 'cancelled', trigger: 'customer_immediate' },
  })

  // Record in cancellation_requests table for audit trail (immediate path)
  await supabase.from('booking_cancellation_requests').insert({
    booking_id:         bookingId,
    user_id:            userId,
    booking_start_time: booking.scheduled_start,
    is_within_24_hours: false,
    status:             'cancelled_without_charge',
  })

  // Notify customer and admin (fire-and-forget)
  const [{ data: notifyData }, { data: aircraft }] = await Promise.all([
    supabase
      .from('bookings')
      .select('booking_reference, profiles:booking_owner_user_id ( full_name, email, phone_number, phone_country_code )')
      .eq('id', bookingId)
      .single(),
    supabase
      .from('aircraft')
      .select('registration')
      .eq('id', booking.aircraft_id)
      .single(),
  ])

  if (notifyData) {
    const prof  = Array.isArray(notifyData.profiles) ? notifyData.profiles[0] : notifyData.profiles
    const email = (prof as { email?: string | null } | null)?.email
    if (email) {
      const scheduledTimeStr = booking.scheduled_start
        ? new Date(booking.scheduled_start).toLocaleString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : null
      const customerPhone = (prof as { phone_number?: string | null; phone_country_code?: string | null } | null)?.phone_number
        ? `${(prof as { phone_country_code?: string | null }).phone_country_code || ''} ${(prof as { phone_number?: string | null }).phone_number}`.trim()
        : null

      notifyBookingCancelled({
        customerEmail: email,
        customerName:  (prof as { full_name?: string | null } | null)?.full_name ?? 'Pilot',
        customerPhone,
        ref:           notifyData.booking_reference ?? bookingId.slice(0, 8).toUpperCase(),
        aircraft:      aircraft?.registration ?? 'Aircraft',
        scheduledTime: scheduledTimeStr,
        cancelledBy:   'Customer',
        reason:        'You cancelled this booking (>24 hours before departure).',
        bookingId,
      }).catch((e: unknown) => console.error('[cancelBookingNow] notification error:', e))
    }
  }

  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard')
  revalidatePath('/admin')
  revalidatePath('/admin/bookings/flights')
  revalidatePath('/admin/bookings/cancellations')
  revalidatePath('/admin/calendar')

  void emitBookingChanged({ bookingId, userId })
  void emitOpsChanged()
}

/**
 * Submit a cancellation request when departure is 24 hours or less away.
 * Moves the booking to 'cancellation_requested' and records a review entry
 * for the admin. Schedule blocks are NOT released until admin decides.
 */
export async function requestLateCancellation(
  bookingId: string,
  customerMessage: string | null,
): Promise<void> {
  const { supabase, userId, booking } = await loadCancellableBooking(bookingId)
  const now = new Date()

  // Server-side 24h guard — must be within 24h of departure
  const hoursUntilDeparture =
    (new Date(booking.scheduled_start).getTime() - now.getTime()) / (1000 * 60 * 60)

  if (hoursUntilDeparture > 24) {
    throw new Error(
      'VALIDATION: Departure is more than 24 hours away. Use cancelBookingNow instead.',
    )
  }

  // Prevent duplicate requests
  const { data: existingRequest } = await supabase
    .from('booking_cancellation_requests')
    .select('id')
    .eq('booking_id', bookingId)
    .eq('status', 'pending')
    .maybeSingle()

  if (existingRequest) {
    throw new Error('VALIDATION: A cancellation request is already pending for this booking.')
  }

  const oldStatus = booking.status

  // Move booking to cancellation_requested (blocks are held, not released)
  const { error: updateErr } = await supabase
    .from('bookings')
    .update({
      status:     'cancellation_requested',
      updated_at: now.toISOString(),
    })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to submit cancellation request.')

  // Create the pending review record
  await supabase.from('booking_cancellation_requests').insert({
    booking_id:         bookingId,
    user_id:            userId,
    booking_start_time: booking.scheduled_start,
    is_within_24_hours: true,
    customer_message:   customerMessage?.trim() || null,
    status:             'pending',
  })

  // Status history — visible to customer and admin
  const note = customerMessage?.trim()
    ? `Customer requested cancellation less than 24 hours before departure. Message: "${customerMessage.trim()}"`
    : 'Customer requested cancellation less than 24 hours before departure. Admin review required.'

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         oldStatus,
    new_status:         'cancellation_requested',
    changed_by_user_id: userId,
    note,
  })

  // Audit event
  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: userId,
    actor_role:    'customer',
    event_type:    'cancellation_requested',
    event_summary: 'Customer requested late cancellation (<24 h). Pending admin review.',
    new_value:     { status: 'cancellation_requested', customer_message: customerMessage },
  })

  const { data: profile } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', userId)
    .single()
  if (profile?.email) {
    await notifyCancellationRequested({
      customerEmail: profile.email,
      bookingId,
    }).catch((error) => console.error('[requestLateCancellation] customer email failed:', error))

    await notifyAdminCancellationReviewRequired({
      bookingId,
      customerName: profile.full_name ?? 'Customer',
      customerEmail: profile.email,
      reason: customerMessage ?? null,
    }).catch((error) => console.error('[requestLateCancellation] admin email failed:', error))
  }

  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard')
  revalidatePath('/admin')
  revalidatePath('/admin/bookings/cancellations')

  void emitBookingChanged({ bookingId, userId })
  void emitOpsChanged()
}

export type RescheduleFlightInput = {
  startDate: string
  startTime: string
  returnDate?: string
  endDate?: string
  returnTime?: string
  endTime?: string
}

/**
 * Reschedule a standard flight booking.
 * If departure is >= 12 hours away, customer can self-reschedule without admin confirmation.
 * If departure is < 12 hours away, manual admin approval is required.
 */
export async function rescheduleFlightBooking(
  bookingId: string,
  param1: string | RescheduleFlightInput,
  param2?: string,
  param3?: string,
  param4?: string,
): Promise<{ ok: boolean; message?: string }> {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  let startDate: string
  let startTime: string
  let endDate: string
  let endTime: string

  if (typeof param1 === 'object' && param1 !== null) {
    startDate = param1.startDate
    startTime = param1.startTime
    endDate = param1.returnDate ?? param1.endDate ?? param1.startDate
    endTime = param1.returnTime ?? param1.endTime ?? ''
  } else {
    startDate = param1
    startTime = param2 ?? ''
    endDate = param4 ? (param3 ?? param1) : param1
    endTime = param4 ?? param3 ?? ''
  }

  const requestedStartUtc = sydneyInputToUTC(`${startDate}T${startTime}`)
  if (!requestedStartUtc) throw new Error('VALIDATION: Invalid requested flight date/time.')
  const requestedStart = new Date(requestedStartUtc)
  if (requestedStart <= new Date()) throw new Error('VALIDATION: Flight time must be in the future.')

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('id, status, booking_type, scheduled_start, scheduled_end, aircraft_id, booking_reference')
    .eq('id', bookingId)
    .eq('booking_owner_user_id', user.id)
    .single()

  if (fetchErr || !booking) throw new Error('Flight booking not found.')
  if (booking.booking_type !== 'standard') throw new Error('VALIDATION: Only standard bookings can be rescheduled here.')

  const origDurationMs = booking.scheduled_end && booking.scheduled_start
    ? Math.max(30 * 60 * 1000, new Date(booking.scheduled_end).getTime() - new Date(booking.scheduled_start).getTime())
    : 2 * 60 * 60 * 1000

  let requestedEndUtc: string
  if (endTime) {
    const endUtc = sydneyInputToUTC(`${endDate}T${endTime}`)
    if (!endUtc || new Date(endUtc) <= requestedStart) {
      requestedEndUtc = new Date(requestedStart.getTime() + origDurationMs).toISOString()
    } else {
      requestedEndUtc = endUtc
    }
  } else {
    requestedEndUtc = new Date(requestedStart.getTime() + origDurationMs).toISOString()
  }
  const requestedEnd = new Date(requestedEndUtc)

  if (requestedEnd <= requestedStart) {
    throw new Error('VALIDATION: Return time must be after departure time.')
  }

  // 12-hour rule check
  const now = new Date()
  const msUntilCurrent = new Date(booking.scheduled_start).getTime() - now.getTime()
  if (msUntilCurrent < 12 * 60 * 60 * 1000) {
    throw new Error('VALIDATION: Rescheduling within 12 hours of departure requires admin approval. Please contact OZ Rent A Plane.')
  }

  // Check aircraft availability
  const { data: aircraft } = await supabase
    .from('aircraft')
    .select('registration, default_preflight_buffer_minutes, default_postflight_buffer_minutes')
    .eq('id', booking.aircraft_id)
    .single()

  const preBufMs = (aircraft?.default_preflight_buffer_minutes ?? 0) * 60_000
  const postBufMs = (aircraft?.default_postflight_buffer_minutes ?? 0) * 60_000
  const expandedStart = new Date(requestedStart.getTime() - preBufMs)
  const expandedEnd = new Date(requestedEnd.getTime() + postBufMs)

  const availability = await checkAircraftAvailability(
    supabase,
    booking.aircraft_id,
    expandedStart,
    expandedEnd,
    { excludeBookingId: bookingId },
  )
  if (!availability.available) {
    throw new Error('AVAILABILITY: The requested flight slot is no longer available.')
  }

  const admin = createAdminClient()

  // Cancel old schedule blocks for this booking
  await admin
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)
    .eq('status', 'active')

  const isMultiDay = startDate !== endDate

  // Insert new schedule blocks
  const newBlocks: any[] = [
    {
      aircraft_id: booking.aircraft_id,
      related_booking_id: booking.id,
      block_type: 'customer_booking',
      start_time: requestedStart.toISOString(),
      end_time: requestedEnd.toISOString(),
      public_label: isMultiDay ? 'Multi-day Flight Booking' : 'Flight Booking',
      internal_reason: null,
      created_by_user_id: user.id,
      created_by_role: 'customer',
      is_public_visible: true,
      status: 'active',
    },
  ]
  if (preBufMs > 0) {
    newBlocks.push({
      aircraft_id: booking.aircraft_id,
      related_booking_id: booking.id,
      block_type: 'buffer',
      start_time: expandedStart.toISOString(),
      end_time: requestedStart.toISOString(),
      public_label: null,
      internal_reason: 'Pre-flight buffer (reschedule)',
      created_by_user_id: user.id,
      created_by_role: 'customer',
      is_public_visible: false,
      status: 'active',
    })
  }
  if (postBufMs > 0) {
    newBlocks.push({
      aircraft_id: booking.aircraft_id,
      related_booking_id: booking.id,
      block_type: 'buffer',
      start_time: requestedEnd.toISOString(),
      end_time: expandedEnd.toISOString(),
      public_label: null,
      internal_reason: 'Post-flight buffer (reschedule)',
      created_by_user_id: user.id,
      created_by_role: 'customer',
      is_public_visible: false,
      status: 'active',
    })
  }

  const { error: insertBlockErr } = await admin.from('schedule_blocks').insert(newBlocks)
  if (insertBlockErr) {
    throw new Error(`Failed to reserve the new schedule block: ${insertBlockErr.message}`)
  }

  // Update booking
  const { error: updateBookingErr } = await admin
    .from('bookings')
    .update({
      scheduled_start: requestedStart.toISOString(),
      scheduled_end: requestedEnd.toISOString(),
      updated_at: now.toISOString(),
    })
    .eq('id', bookingId)

  if (updateBookingErr) {
    throw new Error(`Failed to update flight booking schedule: ${updateBookingErr.message}`)
  }

  const displaySummary = isMultiDay
    ? `${startDate} ${startTime} to ${endDate} ${endTime}`
    : `${startDate} ${startTime} - ${endTime}`

  await supabase.from('booking_status_history').insert({
    booking_id: bookingId,
    old_status: booking.status,
    new_status: booking.status,
    changed_by_user_id: user.id,
    note: `Customer rescheduled flight to ${displaySummary} (Australia/Sydney).`,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id: bookingId,
    aircraft_id: booking.aircraft_id,
    actor_user_id: user.id,
    actor_role: 'customer',
    event_type: 'booking_rescheduled',
    event_summary: 'Customer rescheduled flight booking.',
    new_value: {
      scheduled_start: requestedStart.toISOString(),
      scheduled_end: requestedEnd.toISOString(),
    },
  })

  const { data: profile } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', user.id)
    .single()

  if (profile?.email) {
    const origTimeStr = booking.scheduled_start
      ? new Date(booking.scheduled_start).toLocaleString('en-AU', {
          timeZone: 'Australia/Sydney',
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : 'Previous schedule'

    void enqueueRentalBookingRescheduledEmails({
      bookingId,
      customerId: user.id,
      customerName: profile.full_name?.trim() || 'Pilot',
      customerEmail: profile.email,
      bookingReference: booking.booking_reference ?? bookingId.slice(0, 8).toUpperCase(),
      aircraft: aircraft?.registration ?? 'Aircraft',
      originalTime: origTimeStr,
      newTime: `${displaySummary} (Sydney time)`,
      rescheduledBy: 'Customer',
    }).catch((err: unknown) => console.error('[rescheduleFlightBooking] email failed:', err))
  }

  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard')
  revalidatePath('/admin')
  revalidatePath('/admin/bookings/flights')
  revalidatePath('/admin/calendar')

  void emitBookingChanged({ bookingId, userId: user.id })
  void emitOpsChanged()

  return { ok: true }
}

