'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { recordManualPayment, adminSettleBlockTimeInvoice } from '@/app/actions/payment'
import { settleCheckoutInvoiceManually } from '@/lib/payments/settle-checkout-invoice'
import type {
  CreateAdminBlockInput,
  CreateAdminBlockResult,
  ApproveFlightRecordInput,
  MeterType,
} from '@/lib/supabase/booking-types'
import {
  notifyBookingConfirmed,
  notifyBookingCancelled,
  notifyPostFlightClarificationRequested,
} from '@/lib/booking/notifications'
import {
  enqueueCheckoutConfirmedEmail,
  enqueueCheckoutRejectedEmails,
  enqueueCustomerCheckoutTimeProposedEmail,
  enqueueCheckoutCancelledByAdminEmail,
} from '@/lib/email/outbox'
import { sendEmail } from '@/lib/email/send-email'
import { checkoutOutcomeEmail, checkoutPaymentRequiredEmail } from '@/lib/email/templates/checkout'
import {
  landingFeeInvoiceReadyEmail,
  paymentConfirmedEmail,
  standardBookingInvoicePaymentRequiredEmail,
  flightPaymentSettledEmail,
  flightPaymentWaivedEmail,
  bankTransferProofRejectedEmail,
} from '@/lib/email/templates/payment'
import { generateInvoicePdf } from '@/lib/invoices/pdf'
import { storeInvoicePdf } from '@/lib/invoices/pdf-storage'
import { generateStandardBookingInvoicePdf } from '@/lib/invoices/standard-booking-pdf'
import { generateCheckoutBookingInvoicePdf } from '@/lib/invoices/checkout-booking-pdf'
import {
  type AircraftReadings,
  type TotalOnlyReadings,
  calculateAircraftReadingsTotals,
  hasMaterialAircraftReadingChanges,
  validateAircraftReadings,
  validateTotalOnlyReadings,
} from '@/lib/aircraft-readings'
import {
  getAircraftFlightLogByRelatedBooking,
  getAircraftFlightLogStartSuggestions,
  getLastFinalizedLogStop,
  buildReadingsFromTotals,
  upsertAircraftFlightLogRecord,
} from '@/lib/aircraft-flight-log'
import {
  resolveStandardBookingBillingBranch,
  resolveBlockTimeLandingSettlement,
  resolveMinimumVdoBilling,
  resolveMaximumVdoHours,
  type ManualSettlementMethod,
  type MinimumVdoDecision,
} from '@/lib/booking/standard-booking-billing'
import {
  FLIGHT_RECORD_REVIEW_STATUSES,
  FLIGHT_RECORD_APPROVAL_STATUSES,
} from '@/lib/booking/status-constants'
import { createFlightRecordForBooking } from '@/lib/booking/flight-record-submission'
import { calculatePostFlightCharges } from '@/lib/booking/live-booking-calculator'
import { sydneyInputToUTC, todaySydneyDateKey } from '@/lib/utils/sydney-time'
import { PAYF_RATE_PER_HOUR } from '@/lib/pricing-constants'
import { gstPartsForTotal } from '@/lib/payments/block-time-bank-transfer'
import { toLandingChargesJson, validateLandingUnitCents, type AdminLandingCharge } from '@/lib/booking/landing-fee'
import { createPerfLogger } from '@/lib/perf/timing'
import { CHECKOUT_BLOCKING_DOCUMENT_TYPES } from '@/lib/checkout-document-gate'
import {
  emitBookingChanged,
  emitOpsChanged,
  emitPaymentUpdated,
  emitClearanceUpdated,
  emitFlightRecordUpdated,
  emitBlockTimeUpdated,
  emitChatMessage,
} from '@/lib/realtime/emit'

// ─── Admin guard ──────────────────────────────────────────────────────────────
// Mirrors requireAdmin() in app/actions/admin.ts.

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .single()

  if (!profile || profile.role !== 'admin') throw new Error('Forbidden')
  return { supabase, adminId: user.id }
}

// ─── Create admin schedule block ──────────────────────────────────────────────
// Admin blocks aircraft time for maintenance, owner use, inspection, etc.
//
// Conflict behaviour:
//   - If conflicts exist and force_override = false → returns { created: false, conflicts }
//     so the UI can present a warning before asking for confirmation.
//   - If force_override = true, a non-empty internal_reason is required, then the
//     block is created regardless of conflicts and the override is audited.
//
// Admin blocks do NOT apply aircraft buffer expansion — the admin knows the schedule.
// The check still catches any raw overlap with existing blocks.

export async function createAdminScheduleBlock(
  input: CreateAdminBlockInput,
): Promise<CreateAdminBlockResult> {
  const { supabase, adminId } = await requireAdmin()

  const start = new Date(input.start_time)
  const end   = new Date(input.end_time)

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new Error('VALIDATION: Invalid start or end time.')
  }
  if (end <= start) {
    throw new Error('VALIDATION: End time must be after start time.')
  }

  // Delegate to atomic RPC check
  const { data, error } = await supabase.rpc('create_admin_schedule_block_atomic', {
    p_aircraft_id:        input.aircraft_id,
    p_related_booking_id: input.related_booking_id ?? null,
    p_block_type:         input.block_type,
    p_start_time:         input.start_time,
    p_end_time:           input.end_time,
    p_public_label:       input.public_label    ?? null,
    p_internal_reason:    input.internal_reason ?? null,
    p_is_public_visible:  input.is_public_visible ?? false,
    p_expires_at:         input.expires_at ?? null,
    p_exclude_booking_id: input.exclude_booking_id ?? null,
    p_force_override:     input.force_override ?? false,
  })

  if (error) {
    console.error('[createAdminScheduleBlock] RPC failed:', error)
    throw new Error(error.message || 'Failed to create schedule block.')
  }

  const result = data as any
  if (!result.created) {
    return { created: false, conflicts: result.conflicts }
  }

  revalidatePath('/admin/calendar')

  void emitOpsChanged()

  return { created: true, blockId: result.blockId }
}

// ─── Remove admin schedule block ──────────────────────────────────────────────
// Releases an admin-created block (maintenance, inspection, grounded, etc.) once it
// is no longer needed so customers can book that period again.
//
// The row is soft-cancelled (status = 'cancelled') rather than deleted: every
// availability query, RPC and the admin calendar only count status = 'active'
// blocks, and keeping the row preserves history / FK references.
//
// Booking-owned blocks (customer_booking, buffer) are refused — those are released
// through the booking cancel / complete flows.

const ADMIN_REMOVABLE_BLOCK_TYPES = [
  'maintenance', 'admin_unavailable', 'owner_use', 'inspection', 'cleaning',
  'weather_hold', 'grounded', 'ferry', 'training_check', 'temporary_hold', 'other',
] as const

export async function removeAdminScheduleBlock(blockId: string): Promise<void> {
  const { supabase } = await requireAdmin()

  if (!blockId) throw new Error('VALIDATION: Missing block id.')

  const { data: block, error: fetchErr } = await supabase
    .from('schedule_blocks')
    .select('id, aircraft_id, block_type, status')
    .eq('id', blockId)
    .maybeSingle()

  if (fetchErr) throw new Error(fetchErr.message)
  if (!block) throw new Error('This block no longer exists.')
  if (block.status !== 'active') return // already released — idempotent

  if (!(ADMIN_REMOVABLE_BLOCK_TYPES as readonly string[]).includes(block.block_type)) {
    throw new Error('This event belongs to a booking. Cancel the booking instead of removing the block.')
  }

  const { data: updated, error: updateErr } = await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', blockId)
    .eq('status', 'active')
    .select('id')

  if (updateErr) {
    console.error('[removeAdminScheduleBlock] update failed:', updateErr)
    throw new Error(updateErr.message || 'Failed to remove block.')
  }
  if (!updated?.length) throw new Error('Failed to remove block (no permission or already changed).')

  revalidatePath('/admin/calendar')
  revalidatePath('/admin/aircraft')
  revalidatePath('/admin/aircraft/availability')
  revalidatePath('/dashboard/bookings')

  void emitOpsChanged()
}

// ─── Approve post-flight review ───────────────────────────────────────────────
// Admin approves a submitted flight record after the post-flight review.
//
// This is the ONLY path that writes official aircraft_meter_history.
// Customer-submitted readings are never committed to official history directly.
//
// Steps:
//   1. Fetch and validate flight record and booking.
//   2. Approve flight record (status → approved or approved_with_correction).
//   3. Update booking (status → post_flight_approved, final_amount set).
//   4. Write aircraft_meter_history for each non-null meter reading.
//   5. Write audit event.
//
// final_amount is a placeholder calculation:
//   billed_hours (from aircraft.billing_meter_type reading) × default_hourly_rate.
// Stripe / Xero integration is NOT included in Milestone 1.

export async function approvePostFlightReview(
  input: ApproveFlightRecordInput,
): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const adminSupabase = createAdminClient()
  const now = new Date().toISOString()

  // Fetch flight record with its meter readings (support lookup by record ID or booking ID)
  let { data: flightRecord, error: frError } = await adminSupabase
    .from('flight_records')
    .select(`
      id, booking_id, aircraft_id, submitted_by_user_id, status,
      tacho_start, tacho_stop, tacho_total,
      vdo_start, vdo_stop, vdo_total,
      air_switch_start, air_switch_stop, air_switch_total,
      add_to_mr
    `)
    .eq('id', input.flight_record_id)
    .maybeSingle()

  if (!flightRecord) {
    const { data: frByBooking } = await adminSupabase
      .from('flight_records')
      .select(`
        id, booking_id, aircraft_id, submitted_by_user_id, status,
        tacho_start, tacho_stop, tacho_total,
        vdo_start, vdo_stop, vdo_total,
        air_switch_start, air_switch_stop, air_switch_total,
        add_to_mr
      `)
      .eq('booking_id', input.flight_record_id)
      .order('submitted_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (frByBooking) {
      flightRecord = frByBooking
      frError = null
    }
  }

  if (frError || !flightRecord) {
    throw new Error('Flight record not found.')
  }

  // Approval is permitted from review-ready statuses, or if admin explicitly overrides
  const allowedForApproval: readonly string[] = FLIGHT_RECORD_APPROVAL_STATUSES
  if (!allowedForApproval.includes(flightRecord.status)) {
    if (flightRecord.status === 'needs_clarification' && (input.allow_override || input.with_correction)) {
      // Allowed: admin explicitly overrides clarification status to complete the booking immediately
    } else {
      const reason = flightRecord.status === 'needs_clarification'
        ? 'This flight record is awaiting customer clarification. You can use Override & Settle to finalize it, or wait for customer resubmission.'
        : `Cannot approve a flight record with status "${flightRecord.status}".`
      throw new Error(`VALIDATION: ${reason}`)
    }
  }

  if (!flightRecord.booking_id) {
    throw new Error('Flight record has no associated booking.')
  }

  // If admin provided updated readings, apply them to the record
  if (input.vdo_total != null || input.air_switch_total != null || input.landing_rows != null) {
    const { suggestedStarts } = await getAircraftFlightLogStartSuggestions(flightRecord.aircraft_id)
    const effectiveVdoTotal = input.vdo_total != null ? Number(input.vdo_total) : (flightRecord.vdo_total != null ? Number(flightRecord.vdo_total) : null)
    const effectiveAirSwitchTotal = input.air_switch_total != null ? Number(input.air_switch_total) : (flightRecord.air_switch_total != null ? Number(flightRecord.air_switch_total) : null)

    const vdoStart = suggestedStarts.vdo_start != null ? Number(suggestedStarts.vdo_start) : (flightRecord.vdo_start != null ? Number(flightRecord.vdo_start) : null)
    const vdoStop = vdoStart != null && effectiveVdoTotal != null ? Number((vdoStart + effectiveVdoTotal).toFixed(1)) : null

    const airSwitchStart = suggestedStarts.air_switch_start != null ? Number(suggestedStarts.air_switch_start) : (flightRecord.air_switch_start != null ? Number(flightRecord.air_switch_start) : null)
    const airSwitchStop = airSwitchStart != null && effectiveAirSwitchTotal != null ? Number((airSwitchStart + effectiveAirSwitchTotal).toFixed(1)) : null

    const recordUpdates: Record<string, any> = { updated_at: now }
    if (effectiveVdoTotal != null) {
      if (vdoStart != null) recordUpdates.vdo_start = vdoStart
      if (vdoStop != null) recordUpdates.vdo_stop = vdoStop
      flightRecord.vdo_total = effectiveVdoTotal
      flightRecord.vdo_start = vdoStart
      flightRecord.vdo_stop = vdoStop
    }
    if (effectiveAirSwitchTotal != null) {
      if (airSwitchStart != null) recordUpdates.air_switch_start = airSwitchStart
      if (airSwitchStop != null) recordUpdates.air_switch_stop = airSwitchStop
      flightRecord.air_switch_total = effectiveAirSwitchTotal
      flightRecord.air_switch_start = airSwitchStart
      flightRecord.air_switch_stop = airSwitchStop
    }

    await supabase.from('flight_records').update(recordUpdates).eq('id', flightRecord.id)

    if (input.landing_rows != null) {
      await supabase.from('flight_record_landings').delete().eq('flight_record_id', flightRecord.id)
      const validLandings = input.landing_rows
        .map(r => ({ airport_id: r.airport_id, landing_count: Number(r.landing_count) || 0 }))
        .filter(r => r.airport_id && r.landing_count > 0)

      if (validLandings.length > 0) {
        await supabase.from('flight_record_landings').insert(
          validLandings.map(vl => ({
            flight_record_id: flightRecord.id,
            airport_id: vl.airport_id,
            landing_count: vl.landing_count,
          }))
        )
      }
    }
  }

  // Fetch aircraft for billing settings
  const { data: aircraft, error: aircraftError } = await supabase
    .from('aircraft')
    .select('billing_meter_type, default_hourly_rate')
    .eq('id', flightRecord.aircraft_id)
    .single()

  if (aircraftError || !aircraft) {
    throw new Error('Aircraft not found.')
  }

  const effectiveRate = aircraft.default_hourly_rate && Number(aircraft.default_hourly_rate) >= 290
    ? Number(aircraft.default_hourly_rate)
    : PAYF_RATE_PER_HOUR

  // Fetch existing booking invoice early to inspect block time & billing details
  const { data: bookingInvoice, error: invFetchErr } = await supabase
    .from('booking_invoices')
    .select('*')
    .eq('booking_id', flightRecord.booking_id)
    .maybeSingle()

  if (invFetchErr) {
    console.error('[approvePostFlightReview] Error fetching booking invoice:', invFetchErr)
  }

  // Detect if this booking drew down from a Block Time package
  let isBlockTimeBooking = false
  let blockInfo: {
    package_id?: string
    package_name?: string
    hours_before?: number
    hours_deducted?: number
    hours_remaining?: number
    overage_hours?: number
    overage_amount_cents?: number
  } | null = null

  if (bookingInvoice?.admin_notes) {
    try {
      const parsedNotes = typeof bookingInvoice.admin_notes === 'string'
        ? JSON.parse(bookingInvoice.admin_notes)
        : bookingInvoice.admin_notes
      if (parsedNotes?.block_time) {
        isBlockTimeBooking = true
        blockInfo = parsedNotes.block_time
      }
    } catch {}
  }

  if (!isBlockTimeBooking) {
    const { data: usageRow } = await supabase
      .from('pilot_block_time_usage')
      .select('purchase_id, hours_deducted, overflow_hours, overflow_amount, hours_before, hours_after')
      .eq('booking_id', flightRecord.booking_id)
      .limit(1)
      .maybeSingle()

    if (usageRow) {
      isBlockTimeBooking = true
      blockInfo = {
        package_id: usageRow.purchase_id,
        hours_before: Number(usageRow.hours_before ?? 0),
        hours_deducted: Number(usageRow.hours_deducted ?? 0),
        hours_remaining: Number(usageRow.hours_after ?? 0),
        overage_hours: Number(usageRow.overflow_hours ?? 0),
        overage_amount_cents: Math.round(Number(usageRow.overflow_amount ?? 0) * 100),
      }
    }
  }

  // Fetch package rate if this is a block time booking
  let packageRate: number | null = null
  if (isBlockTimeBooking && blockInfo?.package_id) {
    const { data: purchaseRow } = await supabase
      .from('pilot_block_time_purchases')
      .select('rate_per_hour, hours_remaining, hours_purchased')
      .eq('id', blockInfo.package_id)
      .maybeSingle()
    if (purchaseRow?.rate_per_hour) {
      packageRate = Number(purchaseRow.rate_per_hour)
    }
  }

  // Meter billing calculation:
  // In OZRentaplane, flight records and verification console manage VDO flight hours.
  // Prioritize verified input.vdo_total if provided by admin, then flightRecord.vdo_total.
  let billedHours: number | null = null
  if (input.vdo_total != null && Number(input.vdo_total) >= 0) {
    billedHours = Number(input.vdo_total)
  } else if (flightRecord.vdo_total != null && Number(flightRecord.vdo_total) > 0) {
    billedHours = Number(flightRecord.vdo_total)
  } else {
    const meterType = aircraft.billing_meter_type as MeterType
    if (meterType === 'tacho' && flightRecord.tacho_total != null && Number(flightRecord.tacho_total) > 0) {
      billedHours = Number(flightRecord.tacho_total)
    } else if (meterType === 'air_switch' && flightRecord.air_switch_total != null && Number(flightRecord.air_switch_total) > 0) {
      billedHours = Number(flightRecord.air_switch_total)
    } else if (meterType === 'add_to_mr' && flightRecord.add_to_mr != null && Number(flightRecord.add_to_mr) > 0) {
      billedHours = Number(flightRecord.add_to_mr)
    } else {
      billedHours = Number(flightRecord.vdo_total ?? flightRecord.tacho_total ?? 0)
    }
  }

  // Fetch landing charges for booking
  const { data: currentLandings } = await supabase
    .from('booking_landing_charges')
    .select('total_amount_cents')
    .eq('booking_id', flightRecord.booking_id)

  const landingSubtotalCents = currentLandings && currentLandings.length > 0
    ? currentLandings.reduce((sum, l) => sum + (l.total_amount_cents || 0), 0)
    : (bookingInvoice?.landing_subtotal_cents ?? 0)

  let finalAmount: number | null = null
  let subtotalCents = 0
  let newHoursDeducted = 0
  let newHoursRemaining = 0
  let newOverageHours = 0
  let newOverageCents = 0
  let flightBaseCents = 0
  let initialAvailableHours = 0

  if (isBlockTimeBooking) {
    const hoursFlown = billedHours ?? 0
    // Available hours come from the package's CURRENT balance plus what this
    // booking already took — never from the "hours before" snapshot saved at
    // submission, which is stale if the pilot topped up or flew since.
    initialAvailableHours = 0
    if (blockInfo?.package_id) {
      const [{ data: pRow }, { data: priorUsage }] = await Promise.all([
        adminSupabase
          .from('pilot_block_time_purchases')
          .select('hours_remaining, rate_per_hour')
          .eq('id', blockInfo.package_id)
          .maybeSingle(),
        adminSupabase
          .from('pilot_block_time_usage')
          .select('hours_deducted')
          .eq('booking_id', flightRecord.booking_id)
          .eq('purchase_id', blockInfo.package_id)
          .is('invoice_id', null),
      ])
      const prevDeducted = (priorUsage ?? []).reduce((sum, row) => sum + Number(row.hours_deducted || 0), 0)
      initialAvailableHours = Math.max(0, Math.round((Number(pRow?.hours_remaining || 0) + prevDeducted) * 100) / 100)
      if (!packageRate && pRow?.rate_per_hour) {
        packageRate = Number(pRow.rate_per_hour)
      }
    }

    newHoursDeducted = Math.round(Math.min(hoursFlown, initialAvailableHours) * 100) / 100
    newHoursRemaining = Math.max(0, Math.round((initialAvailableHours - newHoursDeducted) * 100) / 100)
    newOverageHours = Math.max(0, Math.round((hoursFlown - newHoursDeducted) * 100) / 100)
    newOverageCents = Math.round(newOverageHours * effectiveRate * 100)
    flightBaseCents = newOverageCents

    subtotalCents = flightBaseCents + landingSubtotalCents - (bookingInvoice?.advance_applied_cents || 0)
    finalAmount = Math.round(subtotalCents) / 100
  } else {
    flightBaseCents = billedHours != null ? Math.round(billedHours * effectiveRate * 100) : 0
    subtotalCents = flightBaseCents + landingSubtotalCents - (bookingInvoice?.advance_applied_cents || 0)
    finalAmount = Math.round(subtotalCents) / 100
  }

  // 1. Approve flight record
  const newFlightStatus = (input.with_correction || input.allow_override) ? 'approved_with_correction' : 'approved'

  // Block time first: if the hours cannot be deducted, stop before anything
  // is marked approved/paid. Idempotent per booking (migration 125): the
  // booking's earlier deduction is given back, then the approved hours are
  // deducted under a row lock.
  if (isBlockTimeBooking && blockInfo?.package_id) {
    const { data: deductionRows, error: deductionErr } = await adminSupabase.rpc('set_booking_block_time_deduction', {
      p_booking_id: flightRecord.booking_id,
      p_purchase_id: blockInfo.package_id,
      p_hours: newHoursDeducted,
      p_overage_hours: newOverageHours,
      p_overage_amount: newOverageCents / 100,
    })
    if (deductionErr) {
      console.error('[approvePostFlightReview] block time deduction failed:', deductionErr)
      throw new Error(`Block time hours could not be updated: ${deductionErr.message.replace(/^BLOCK_TIME:\s*/, '')}`)
    }
    const deduction = (Array.isArray(deductionRows) ? deductionRows[0] : deductionRows) as
      { out_hours_after: number | null } | null
    if (deduction?.out_hours_after != null) {
      newHoursRemaining = Number(deduction.out_hours_after)
    }
    const blockTimeUserId = bookingInvoice?.customer_id
    if (blockTimeUserId) void emitBlockTimeUpdated(blockTimeUserId)
  }

  // flightRecord.id, not input.flight_record_id: the record may have been
  // looked up by booking id above.
  const { error: frUpdateError } = await supabase
    .from('flight_records')
    .update({
      status:              newFlightStatus,
      approved_by_user_id: adminId,
      approved_at:         now,
      admin_notes:         input.admin_notes         ?? null,
      correction_reason:   input.correction_reason   ?? null,
    })
    .eq('id', flightRecord.id)

  if (frUpdateError) {
    console.error('[approvePostFlightReview] Flight record update failed:', frUpdateError)
    throw new Error('Failed to approve flight record.')
  }

  // 2. Update booking & apply credit atomically / mark completed
  try {
    await supabase.rpc('apply_credit_to_standard_booking_atomic', {
      p_booking_id: flightRecord.booking_id,
      p_subtotal_cents: subtotalCents,
      p_final_amount: finalAmount,
      p_new_status: 'completed',
      p_admin_notes: input.admin_booking_notes ?? null
    })
  } catch (rpcErr) {
    console.warn('[approvePostFlightReview] apply_credit_to_standard_booking_atomic note:', rpcErr)
  }

  // Ensure booking status is completed and payment_status is paid
  await supabase
    .from('bookings')
    .update({
      status: 'completed',
      payment_status: 'paid',
      admin_notes: input.admin_booking_notes ?? null,
      updated_at: now,
    })
    .eq('id', flightRecord.booking_id)

  let finalPdfResult: any = null
  const paidAmountCents = bookingInvoice?.total_paid_cents && bookingInvoice.total_paid_cents > 0
    ? bookingInvoice.total_paid_cents
    : subtotalCents

  if (bookingInvoice) {
    let parsedNotes = typeof bookingInvoice.admin_notes === 'string'
      ? (() => { try { return JSON.parse(bookingInvoice.admin_notes) } catch { return {} } })()
      : (bookingInvoice.admin_notes || {})

    if (isBlockTimeBooking && blockInfo) {
      parsedNotes.block_time = {
        ...blockInfo,
        hours_deducted: newHoursDeducted,
        hours_remaining: newHoursRemaining,
        overage_hours: newOverageHours,
        overage_amount_cents: newOverageCents,
      }
    }

    if (input.actual_hours_refund_review) {
      const existingRefundReq = parsedNotes.actual_hours_refund_request || {}
      parsedNotes.actual_hours_refund_request = {
        ...existingRefundReq,
        status: input.actual_hours_refund_review.status,
        refund_amount_cents: input.actual_hours_refund_review.refund_amount_cents ?? existingRefundReq.difference_amount_cents ?? 0,
        refund_reference: input.actual_hours_refund_review.refund_reference ?? null,
        refund_receipt_path: input.actual_hours_refund_review.refund_receipt_path ?? existingRefundReq.refund_receipt_path ?? null,
        admin_notes: input.actual_hours_refund_review.admin_notes ?? null,
        reviewed_at: now,
        reviewed_by_user_id: adminId,
      }
    }

    const invUpdates: Record<string, any> = {
      status: 'paid',
      paid_at: bookingInvoice.paid_at || now,
      total_paid_cents: paidAmountCents,
      finalised_at: now,
      finalised_by: adminId,
      updated_at: now,
      admin_notes: typeof parsedNotes === 'object' ? JSON.stringify(parsedNotes) : parsedNotes,
    }

    if (isBlockTimeBooking) {
      invUpdates.vdo_reading = billedHours
      invUpdates.base_amount_cents = flightBaseCents
      invUpdates.landing_subtotal_cents = landingSubtotalCents
      invUpdates.subtotal_cents = subtotalCents
      invUpdates.total_paid_cents = subtotalCents
      if (packageRate && packageRate > 0) {
        invUpdates.rate_cents_per_hour = Math.round(packageRate * 100)
      }
    }

    const { error: invUpdateErr } = await supabase
      .from('booking_invoices')
      .update(invUpdates)
      .eq('id', bookingInvoice.id)

    if (invUpdateErr) {
      console.error('[approvePostFlightReview] Failed to update booking invoice to paid:', invUpdateErr)
    }

    // Ensure customer_payment_ledger has a completed payment entry
    const { data: existingLedger } = await supabase
      .from('customer_payment_ledger')
      .select('id')
      .eq('booking_id', flightRecord.booking_id)
      .maybeSingle()

    if (!existingLedger && bookingInvoice.customer_id) {
      const { error: ledgerInsertErr } = await supabase.from('customer_payment_ledger').insert({
        customer_id: bookingInvoice.customer_id,
        booking_id: flightRecord.booking_id,
        invoice_id: bookingInvoice.id,
        invoice_source_type: 'booking',
        amount_cents: paidAmountCents,
        entry_type: 'bank_transfer',
        payment_method: 'bank_transfer',
        note: input.allow_override
          ? 'Direct settlement & override approved by admin'
          : 'Post-flight payment approved and settled by admin',
        created_by: adminId,
      })
      if (ledgerInsertErr) {
        console.warn('[approvePostFlightReview] ledger insert note:', ledgerInsertErr)
      }
    }

    if (input.actual_hours_refund_review) {
      await supabase.from('booking_audit_events').insert({
        booking_id: flightRecord.booking_id,
        aircraft_id: flightRecord.aircraft_id,
        actor_user_id: adminId,
        actor_role: 'admin',
        event_type: 'actual_hours_refund_reviewed',
        event_summary: input.actual_hours_refund_review.status === 'accepted'
          ? `Admin accepted actual hours refund request ($${(((input.actual_hours_refund_review.refund_amount_cents ?? 0) / 100).toFixed(2))}, Ref: ${input.actual_hours_refund_review.refund_reference || 'N/A'}).`
          : 'Admin declined actual hours refund request. Minimum policy enforced.',
        new_value: input.actual_hours_refund_review as any,
      })
    }

    // Generate updated PAID tax invoice / receipt PDF
    try {
      finalPdfResult = await generateStandardBookingInvoicePdf({
        supabase,
        invoiceId: bookingInvoice.id,
      })
    } catch (pdfErr) {
      console.error('[approvePostFlightReview] failed to generate paid PDF:', pdfErr)
    }
  }

  // Approve any pending bank transfer submissions for this booking
  await supabase
    .from('booking_bank_transfer_submissions')
    .update({
      status: 'approved',
      reviewed_by: adminId,
      reviewed_at: now,
      updated_at: now,
    })
    .eq('booking_id', flightRecord.booking_id)
    .in('status', ['pending_review', 'pending'])

  // Release any active schedule blocks
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', flightRecord.booking_id)
    .eq('status', 'active')

  await supabase.from('booking_status_history').insert({
    booking_id:         flightRecord.booking_id,
    old_status:         'pending_post_flight_review',
    new_status:         'completed',
    changed_by_user_id: adminId,
    note: input.with_correction
      ? `Admin approved post-flight review with correction. ${input.correction_reason ?? ''}`
      : 'Admin approved post-flight review and verified payment.',
  })

  // 3. Write official aircraft_meter_history
  // Meter entries are only created for non-null readings.
  // add_to_mr is stored with start_reading = 0, stop_reading = value, total = value.
  type MeterEntry = {
    aircraft_id: string
    source_type: string
    source_record_id: string
    booking_id: string
    flight_record_id: string
    meter_type: string
    start_reading: number
    stop_reading: number
    total: number
    is_official: boolean
    is_correction: boolean
    correction_reason: string | null
    entered_by_user_id: string
    approved_by_user_id: string
    approved_at: string
  }

  const meterEntries: MeterEntry[] = []
  const baseEntry = {
    aircraft_id:         flightRecord.aircraft_id,
    source_type:         'customer_booking',
    source_record_id:    flightRecord.id,
    booking_id:          flightRecord.booking_id,
    flight_record_id:    flightRecord.id,
    is_official:         true,
    is_correction:       input.with_correction ?? false,
    correction_reason:   input.correction_reason ?? null,
    entered_by_user_id:  adminId,
    approved_by_user_id: adminId,
    approved_at:         now,
  }

  if (
    flightRecord.tacho_start != null &&
    flightRecord.tacho_stop  != null &&
    flightRecord.tacho_total != null
  ) {
    meterEntries.push({
      ...baseEntry,
      meter_type:    'tacho',
      start_reading: Number(flightRecord.tacho_start),
      stop_reading:  Number(flightRecord.tacho_stop),
      total:         Number(flightRecord.tacho_total),
    })
  }

  if (
    flightRecord.vdo_start != null &&
    flightRecord.vdo_stop  != null &&
    flightRecord.vdo_total != null
  ) {
    meterEntries.push({
      ...baseEntry,
      meter_type:    'vdo',
      start_reading: Number(flightRecord.vdo_start),
      stop_reading:  Number(flightRecord.vdo_stop),
      total:         Number(flightRecord.vdo_total),
    })
  }

  if (
    flightRecord.air_switch_start != null &&
    flightRecord.air_switch_stop  != null &&
    flightRecord.air_switch_total != null
  ) {
    meterEntries.push({
      ...baseEntry,
      meter_type:    'air_switch',
      start_reading: Number(flightRecord.air_switch_start),
      stop_reading:  Number(flightRecord.air_switch_stop),
      total:         Number(flightRecord.air_switch_total),
    })
  }

  if (flightRecord.add_to_mr != null) {
    meterEntries.push({
      ...baseEntry,
      meter_type:    'add_to_mr',
      start_reading: 0,
      stop_reading:  Number(flightRecord.add_to_mr),
      total:         Number(flightRecord.add_to_mr),
    })
  }

  if (meterEntries.length > 0) {
    const { error: meterError } = await supabase
      .from('aircraft_meter_history')
      .insert(meterEntries)

    if (meterError) {
      // Flight record and booking already updated — log and continue.
      // Admin can manually reconcile meter history via admin_correction source_type.
      console.error('[approvePostFlightReview] Meter history insert failed:', meterError)
    }
  }

  // 4. Audit event
  await supabase
    .from('booking_audit_events')
    .insert({
      booking_id:          flightRecord.booking_id,
      aircraft_id:         flightRecord.aircraft_id,
      related_record_type: 'flight_record',
      related_record_id:   flightRecord.id,
      actor_user_id:       adminId,
      actor_role:          'admin',
      event_type:          'post_flight_approved',
      event_summary:       `Admin approved post-flight review. ${meterEntries.length} meter record(s) committed. Final amount: ${finalAmount != null ? `$${finalAmount.toFixed(2)}` : 'not calculated'}.`,
      new_value: {
        flight_record_status:   newFlightStatus,
        booking_status:         'completed',
        billed_hours:           billedHours,
        final_amount:           finalAmount,
        meter_entries_created:  meterEntries.length,
        with_correction:        input.with_correction ?? false,
      },
    })

  // 5. Send Paid Tax Invoice & Settlement Email to Customer
  const { data: bookingOwner } = await supabase
    .from('bookings')
    .select('booking_owner_user_id, booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)')
    .eq('id', flightRecord.booking_id)
    .single()

  const targetUserId = bookingInvoice?.customer_id || bookingOwner?.booking_owner_user_id
  if (targetUserId) {
    const { data: customerProfile } = await supabase
      .from('profiles')
      .select('email, full_name')
      .eq('id', targetUserId)
      .single()

    if (customerProfile?.email) {
      const aircraftData = Array.isArray(bookingOwner?.aircraft)
        ? bookingOwner.aircraft[0]
        : bookingOwner?.aircraft
      const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N'
      const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
      const aircraftLabel = aircraftData?.registration
        ? `${cleanType} (${aircraftData.registration})`
        : 'Cessna 172N (VH-KZG)'

      const flightDateFormatted = bookingOwner?.scheduled_start
        ? new Date(bookingOwner.scheduled_start).toLocaleDateString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'full',
          })
        : null

      const amountFormatted = bookingInvoice?.subtotal_cents
        ? `$${(bookingInvoice.subtotal_cents / 100).toFixed(2)} AUD`
        : finalAmount != null
        ? `$${finalAmount.toFixed(2)} AUD`
        : 'Settled'

      const template = flightPaymentSettledEmail({
        bookingId: flightRecord.booking_id,
        bookingReference: bookingOwner?.booking_reference ?? null,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountPaid: amountFormatted,
        paymentMethod: 'bank_transfer',
        invoiceNumber: bookingInvoice?.invoice_number ?? null,
        pdfUrl: finalPdfResult?.pdfUrl ?? bookingInvoice?.pdf_url ?? null,
        message: input.allow_override
          ? 'Your post-flight flight record and payment settlement have been approved and confirmed by our operations team. Your booking is complete and your paid tax invoice receipt is attached.'
          : 'Your post-flight meter readings and payment have been verified and approved by our operations team. Your booking is complete and your paid tax invoice receipt is attached.',
      })

      void sendEmail({
        to: customerProfile.email,
        subject: template.subject,
        html: template.html,
        eventType: 'post_flight_payment_received',
        entityType: 'booking',
        entityId: flightRecord.booking_id,
        attachments: finalPdfResult?.attachment ? [finalPdfResult.attachment] : undefined,
      }).catch((emailErr) => {
        console.error('[approvePostFlightReview] Settlement email dispatch failed:', emailErr)
      })
    }
  }

  revalidatePath(`/admin/bookings/requests/${flightRecord.booking_id}`)
  revalidatePath(`/dashboard/bookings/${flightRecord.booking_id}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard/billing')
  revalidatePath('/admin/customers/ledger')
  revalidatePath('/admin/bookings')
  revalidatePath(`/admin/bookings/post-flight/${flightRecord.booking_id}`)

  if (targetUserId) {
    void emitBookingChanged({ bookingId: flightRecord.booking_id, userId: targetUserId })
    void emitFlightRecordUpdated({ bookingId: flightRecord.booking_id, userId: targetUserId })
  }
  void emitOpsChanged()
}

// ─── Confirm booking request ───────────────────────────────────────────────────
export async function confirmBookingRequest(bookingId: string) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, aircraft_id, scheduled_start, scheduled_end')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.status !== 'pending_confirmation') {
    throw new Error(`VALIDATION: Cannot confirm booking with status '${booking.status}'.`)
  }

  // ── Guard 1: own blocks must still be active ────────────────────────────────
  // Blocks are created atomically at submission. If they're gone it means a
  // direct DB edit occurred outside the normal workflow.
  const { data: ownBlocks, error: ownBlocksErr } = await supabase
    .from('schedule_blocks')
    .select('id, block_type, start_time, end_time')
    .eq('related_booking_id', bookingId)
    .eq('status', 'active')
    .order('start_time')

  if (ownBlocksErr) {
    console.error('[confirmBookingRequest] own blocks query error:', ownBlocksErr)
    throw new Error('Failed to verify slot reservation.')
  }

  if (!ownBlocks || ownBlocks.length === 0) {
    throw new Error(
      'CONFLICT: This booking has no active slot reservation. ' +
      'The schedule blocks may have been removed outside the normal workflow. ' +
      'Cannot confirm without a held slot.'
    )
  }

  // ── Guard 2: no external active conflicts in the held window ─────────────────
  // Derive the true held window from the booking's own blocks.
  // This includes buffer blocks, which extend beyond scheduled_start/scheduled_end.
  // Uses the same overlap rule as the submission RPC:
  //   block.start_time < window_end AND block.end_time > window_start
  const windowStart = ownBlocks.reduce(
    (min, b) => (b.start_time < min ? b.start_time : min),
    ownBlocks[0].start_time,
  )
  const windowEnd = ownBlocks.reduce(
    (max, b) => (b.end_time > max ? b.end_time : max),
    ownBlocks[0].end_time,
  )

  // Fetch all active blocks for this aircraft that overlap the held window.
  // We pull expires_at so we can filter expired temporary holds the same way
  // the submission RPC does.
  const { data: overlapping, error: overlapErr } = await supabase
    .from('schedule_blocks')
    .select('id, block_type, start_time, end_time, expires_at, related_booking_id')
    .eq('aircraft_id', booking.aircraft_id)
    .eq('status', 'active')
    .lt('start_time', windowEnd)
    .gt('end_time', windowStart)

  if (overlapErr) {
    console.error('[confirmBookingRequest] overlap check error:', overlapErr)
    throw new Error('Failed to verify scheduling conflicts.')
  }

  const checkTime = new Date()
  const externalConflicts = (overlapping ?? []).filter(b => {
    // This booking's own blocks are not conflicts.
    if (b.related_booking_id === bookingId) return false
    // Expired temporary holds are not blocking (same rule as submission RPC).
    if (
      b.block_type === 'temporary_hold' &&
      b.expires_at != null &&
      new Date(b.expires_at) <= checkTime
    ) return false
    return true
  })

  if (externalConflicts.length > 0) {
    const fmt = (iso: string) =>
      new Date(iso).toLocaleTimeString('en-AU', {
        timeZone: 'Australia/Sydney',
        hour:     '2-digit',
        minute:   '2-digit',
        hour12:   false,
      })
    const descriptions = externalConflicts
      .map(b => `${b.block_type.replace(/_/g, ' ')} (${fmt(b.start_time)}–${fmt(b.end_time)} AEST)`)
      .join('; ')
    throw new Error(
      `CONFLICT: Cannot confirm — ${externalConflicts.length} external block(s) overlap this booking's held window: ${descriptions}. ` +
      'Remove or reschedule the conflicting block(s) before confirming.'
    )
  }

  const { error: updateErr } = await supabase
    .from('bookings')
    .update({ status: 'confirmed', updated_at: now })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to confirm booking.')

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         'pending_confirmation',
    new_status:         'confirmed',
    changed_by_user_id: adminId,
    note:               'Admin confirmed booking request.',
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'booking_updated',
    event_summary: 'Admin confirmed pending booking request.',
    new_value:     { status: 'confirmed' },
  })

  // Notify customer — fire-and-forget, failures never block the confirm
  const { data: notifyData } = await supabase
    .from('bookings')
    .select(`
      booking_reference,
      scheduled_start,
      scheduled_end,
      booking_owner_user_id,
      profiles:booking_owner_user_id ( full_name, email ),
      aircraft ( registration )
    `)
    .eq('id', bookingId)
    .single()

  if (notifyData) {
    const prof = Array.isArray(notifyData.profiles) ? notifyData.profiles[0] : notifyData.profiles
    const acft = Array.isArray(notifyData.aircraft)  ? notifyData.aircraft[0]  : notifyData.aircraft
    const email = (prof as { email?: string | null } | null)?.email
    if (email) {
      await notifyBookingConfirmed({
        customerEmail: email,
        customerName:  (prof as { full_name?: string | null } | null)?.full_name ?? 'Pilot',
        ref:           notifyData.booking_reference ?? bookingId.slice(0, 8).toUpperCase(),
        aircraft:      (acft as { registration?: string } | null)?.registration ?? 'aircraft',
        start:         new Date(notifyData.scheduled_start).toLocaleString('en-AU', { timeZone: 'Australia/Sydney' }),
        end:           new Date(notifyData.scheduled_end).toLocaleString('en-AU', { timeZone: 'Australia/Sydney' }),
        bookingId,
      }).catch(e => console.error('[confirmBookingRequest] notification error:', e))
    }
  }

  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/dashboard/bookings/${bookingId}`)

  if (notifyData?.booking_owner_user_id) {
    void emitBookingChanged({ bookingId, userId: notifyData.booking_owner_user_id })
  }
  void emitOpsChanged()
}

// ─── Cancel booking request ────────────────────────────────────────────────────
export async function cancelBookingRequest(bookingId: string, reason: string) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()
  
  if (!reason || !reason.trim()) {
     throw new Error('VALIDATION: A cancellation reason is required.')
  }

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, aircraft_id')
    .eq('id', bookingId)
    .single()
    
  if (fetchErr || !booking) throw new Error('Booking not found.')

  const cancelableStatuses = ['pending_confirmation', 'confirmed', 'needs_clarification']
  if (!cancelableStatuses.includes(booking.status)) {
    throw new Error(`VALIDATION: Cannot cancel booking with status '${booking.status}'.`)
  }

  const { error: updateErr } = await supabase
    .from('bookings')
    .update({ status: 'cancelled', admin_notes: reason, checkout_lifecycle_status: 'cancelled_by_admin', updated_at: now })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to cancel booking.')

  const { error: blockErr } = await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)

  if (blockErr) console.error('[cancelBookingRequest] block cancel error:', blockErr)

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         booking.status,
    new_status:         'cancelled',
    changed_by_user_id: adminId,
    note:               `Admin cancelled booking. Reason: ${reason}`,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'booking_cancelled',
    event_summary: `Admin cancelled booking. Reason: ${reason}`,
    new_value:     { status: 'cancelled', reason },
  })

  // Notify customer and admin
  const [{ data: cancelNotifyData }, { data: aircraft }] = await Promise.all([
    supabase
      .from('bookings')
      .select('scheduled_start, scheduled_end, booking_reference, booking_owner_user_id, profiles:booking_owner_user_id ( full_name, email, phone_number, phone_country_code )')
      .eq('id', bookingId)
      .single(),
    supabase
      .from('aircraft')
      .select('registration')
      .eq('id', booking.aircraft_id)
      .single(),
  ])

  if (cancelNotifyData) {
    const prof  = Array.isArray(cancelNotifyData.profiles) ? cancelNotifyData.profiles[0] : cancelNotifyData.profiles
    const email = (prof as { email?: string | null } | null)?.email
    if (email) {
      const scheduledTimeStr = cancelNotifyData.scheduled_start
        ? new Date(cancelNotifyData.scheduled_start).toLocaleString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : null
      const customerPhone = (prof as { phone_number?: string | null; phone_country_code?: string | null } | null)?.phone_number
        ? `${(prof as { phone_country_code?: string | null }).phone_country_code || ''} ${(prof as { phone_number?: string | null }).phone_number}`.trim()
        : null

      await notifyBookingCancelled({
        customerEmail: email,
        customerName:  (prof as { full_name?: string | null } | null)?.full_name ?? 'Pilot',
        customerPhone,
        ref:           cancelNotifyData.booking_reference ?? bookingId.slice(0, 8).toUpperCase(),
        aircraft:      aircraft?.registration ?? 'Aircraft',
        scheduledTime: scheduledTimeStr,
        cancelledBy:   'Admin',
        reason,
        bookingId,
      }).catch((e: unknown) => console.error('[cancelBookingRequest] notification error:', e))
    }
  }

  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/dashboard/bookings/${bookingId}`)

  if (cancelNotifyData?.booking_owner_user_id) {
    void emitBookingChanged({ bookingId, userId: cancelNotifyData.booking_owner_user_id })
  }
  void emitOpsChanged()
}

// ─── Request clarification ─────────────────────────────────────────────────────
// Admin moves the booking to `needs_clarification` and stores the question
// in booking_status_history.note — customer-readable per existing RLS.
// The held slot is NOT released; blocks stay active while awaiting the response.
// ─── Operational dispatch actions ─────────────────────────────────────────────
// These advance a booking through the post-confirmation operational stages.
// Slot-blocking model is unchanged — blocks remain active through the flight.
// Each action validates the required prior status and writes booking_status_history.

async function adminTransition(
  bookingId: string,
  fromStatus: string | string[],
  toStatus: string,
  historyNote: string,
  auditSummary: string,
) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()
  const allowed = Array.isArray(fromStatus) ? fromStatus : [fromStatus]

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, aircraft_id, booking_owner_user_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (!allowed.includes(booking.status)) {
    throw new Error(
      `VALIDATION: Cannot transition to '${toStatus}' from status '${booking.status}'. ` +
      `Required: ${allowed.join(' or ')}.`
    )
  }

  const { error: updateErr } = await supabase
    .from('bookings')
    .update({ status: toStatus, updated_at: now })
    .eq('id', bookingId)

  if (updateErr) throw new Error(`Failed to update booking status to '${toStatus}'.`)

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         booking.status,
    new_status:         toStatus,
    changed_by_user_id: adminId,
    note:               historyNote,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'booking_updated',
    event_summary: auditSummary,
    new_value:     { status: toStatus },
  })

  revalidatePath('/admin')
  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/admin/bookings/checkout/${bookingId}`)
  revalidatePath('/dashboard')

  if (booking.booking_owner_user_id) {
    void emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id })
  }
  void emitOpsChanged()
}

// confirmed → ready_for_dispatch
// Pre-flight checks are done, aircraft prepared, customer cleared to arrive.
export async function adminMarkReadyForDispatch(bookingId: string) {
  return adminTransition(
    bookingId,
    'confirmed',
    'ready_for_dispatch',
    'Admin marked booking as ready for dispatch.',
    'Booking marked ready for dispatch.',
  )
}

// confirmed / ready_for_dispatch / dispatched → awaiting_flight_record
// Aircraft returned after scheduled_end. Customer must now submit their flight record.
// The manual "Mark Dispatched" step has been removed from the admin flow, so this
// transition now accepts any operational prior state ('dispatched' remains valid
// for legacy bookings that were dispatched before the step was removed).
export async function adminMarkAircraftReturned(bookingId: string) {
  const { supabase } = await requireAdmin()
  const { data: booking, error } = await supabase
    .from('bookings')
    .select('scheduled_end')
    .eq('id', bookingId)
    .single()

  if (error || !booking) throw new Error('Booking not found.')
  if (new Date(booking.scheduled_end).getTime() > Date.now()) {
    throw new Error('VALIDATION: Aircraft can only be marked returned after the scheduled end time has passed.')
  }

  return adminTransition(
    bookingId,
    ['confirmed', 'ready_for_dispatch', 'dispatched'],
    'awaiting_flight_record',
    'Admin marked aircraft as returned. Flight record required from customer.',
    'Aircraft returned. Awaiting customer flight record.',
  )
}

// post_flight_approved → completed
// All records approved, booking fully closed.
export async function adminMarkCompleted(bookingId: string) {
  await adminTransition(
    bookingId,
    'post_flight_approved',
    'completed',
    'Admin marked booking as completed.',
    'Booking closed as completed.',
  )

  // Completed bookings must not keep active schedule holds (same as checkout / mark-paid).
  const { supabase } = await requireAdmin()
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)
    .eq('status', 'active')
}

// ─── Request post-flight clarification ───────────────────────────────────────
// Admin needs more information before approving a flight record.
//
// Rules:
//   • booking.status stays 'pending_post_flight_review' — no change.
//   • flight_record.status moves to 'needs_clarification'.
//   • Valid from: 'pending_review' | 'resubmitted'
//   • Stores category + message in flight_record_clarifications.
//   • Posts a message to verification_events so it surfaces in
//     the customer's /dashboard/messages inbox.
//   • Sends an email notification to the customer.
//
// distinct from Open Conversation (navigation-only, no DB write).

export async function requestPostFlightClarification(input: {
  flightRecordId: string
  bookingId:      string
  customerId:     string
  category?:      string | null
  message?:       string | null
  vdo_total?:     number | null
  air_switch_total?: number | null
  landing_rows?:  Array<{ airport_id: string; landing_count: number | string }>
  preserve_actual_meters?: boolean
}): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const adminSupabase = createAdminClient()

  const category = input.category?.trim() || 'General Clarification'
  const message  = input.message?.trim()  || 'Please review your post-flight record and update any necessary details.'

  // Verify flight record state (support lookup by record ID or booking ID)
  let { data: fr, error: frErr } = await adminSupabase
    .from('flight_records')
    .select('id, status, booking_id, aircraft_id, vdo_total, vdo_start, vdo_stop, air_switch_total, air_switch_start, air_switch_stop')
    .eq('id', input.flightRecordId)
    .maybeSingle()

  if (!fr) {
    const { data: frByBooking } = await adminSupabase
      .from('flight_records')
      .select('id, status, booking_id, aircraft_id, vdo_total, vdo_start, vdo_stop, air_switch_total, air_switch_start, air_switch_stop')
      .eq('booking_id', input.flightRecordId)
      .order('submitted_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (frByBooking) {
      fr = frByBooking
      frErr = null
    }
  }

  if (frErr || !fr) throw new Error('Flight record not found.')
  if (fr.booking_id !== input.bookingId) throw new Error('Flight record does not belong to this booking.')

  const allowedFromStatuses = ['pending_review', 'resubmitted', 'needs_clarification']
  if (!allowedFromStatuses.includes(fr.status)) {
    throw new Error(
      `VALIDATION: Clarification can only be requested when status is pending_review, resubmitted, or needs_clarification. Current: '${fr.status}'.`,
    )
  }

  // Verify booking is in post-flight review
  const { data: booking, error: bookingErr } = await adminSupabase
    .from('bookings')
    .select('status, booking_reference, scheduled_start, scheduled_end')
    .eq('id', input.bookingId)
    .single()

  if (bookingErr || !booking) throw new Error('Booking not found.')
  if (booking.status !== 'pending_post_flight_review') {
    throw new Error(
      `VALIDATION: Expected booking status 'pending_post_flight_review'. Current: '${booking.status}'.`,
    )
  }

  const now = new Date().toISOString()

  // 1. If admin adjusted meters or landings, compute readings & recalculate invoice
  let updatedAmountPayableCents: number | null = null
  let effectiveVdoHours: number | null = fr.vdo_total != null ? Number(fr.vdo_total) : null
  const previousVdo = fr.vdo_total != null ? Number(fr.vdo_total) : null
  const isVdoAdjusted = input.vdo_total != null && previousVdo != null && Math.abs(Number(input.vdo_total) - previousVdo) > 0.05
  let meterAdjustment: { previous_vdo: number; adjusted_vdo: number; difference: number } | null = null
  if (isVdoAdjusted && input.vdo_total != null && previousVdo != null) {
    meterAdjustment = {
      previous_vdo: previousVdo,
      adjusted_vdo: Number(input.vdo_total),
      difference: Number((Number(input.vdo_total) - previousVdo).toFixed(1)),
    }
  }

  if (input.vdo_total != null || input.air_switch_total != null || input.landing_rows != null) {
    const { suggestedStarts } = await getAircraftFlightLogStartSuggestions(fr.aircraft_id)
    const effectiveVdoTotal = input.vdo_total != null ? Number(input.vdo_total) : (fr.vdo_total != null ? Number(fr.vdo_total) : null)
    const effectiveAirSwitchTotal = input.air_switch_total != null ? Number(input.air_switch_total) : (fr.air_switch_total != null ? Number(fr.air_switch_total) : null)
    effectiveVdoHours = effectiveVdoTotal

    const vdoStart = suggestedStarts.vdo_start != null ? Number(suggestedStarts.vdo_start) : (fr.vdo_start != null ? Number(fr.vdo_start) : null)
    const vdoStop = vdoStart != null && effectiveVdoTotal != null ? Number((vdoStart + effectiveVdoTotal).toFixed(1)) : null

    const airSwitchStart = suggestedStarts.air_switch_start != null ? Number(suggestedStarts.air_switch_start) : (fr.air_switch_start != null ? Number(fr.air_switch_start) : null)
    const airSwitchStop = airSwitchStart != null && effectiveAirSwitchTotal != null ? Number((airSwitchStart + effectiveAirSwitchTotal).toFixed(1)) : null

    const recordUpdates: Record<string, any> = {
      status: 'needs_clarification',
      admin_notes: message,
      correction_reason: category,
      updated_at: now,
    }
    // Note: vdo_total and air_switch_total are GENERATED ALWAYS STORED columns in Postgres.
    // When enforcing minimum billing policy, preserve the physical meter readings on flight_records.
    if (!input.preserve_actual_meters) {
      if (effectiveVdoTotal != null) {
        if (vdoStart != null) recordUpdates.vdo_start = vdoStart
        if (vdoStop != null) recordUpdates.vdo_stop = vdoStop
      }
      if (effectiveAirSwitchTotal != null) {
        if (airSwitchStart != null) recordUpdates.air_switch_start = airSwitchStart
        if (airSwitchStop != null) recordUpdates.air_switch_stop = airSwitchStop
      }
    }

    const { error: frUpdateErr } = await adminSupabase
      .from('flight_records')
      .update(recordUpdates)
      .eq('id', input.flightRecordId)

    if (frUpdateErr) {
      console.error('[requestPostFlightClarification] frUpdateErr:', frUpdateErr)
      throw new Error(`Failed to update flight record status and readings: ${frUpdateErr.message}`)
    }

    if (input.landing_rows != null) {
      await adminSupabase.from('flight_record_landings').delete().eq('flight_record_id', input.flightRecordId)
      const validLandings = input.landing_rows
        .map(r => ({ airport_id: r.airport_id, landing_count: Number(r.landing_count) || 0 }))
        .filter(r => r.airport_id && r.landing_count > 0)

      if (validLandings.length > 0) {
        await adminSupabase.from('flight_record_landings').insert(
          validLandings.map(vl => ({
            flight_record_id: input.flightRecordId,
            airport_id: vl.airport_id,
            landing_count: vl.landing_count,
          }))
        )
      }
    }

    // Recalculate invoice charges
    const scheduledStart = new Date(booking.scheduled_start)
    const scheduledEnd = new Date(booking.scheduled_end)
    const bookingSlotHours = Math.max(0, (scheduledEnd.getTime() - scheduledStart.getTime()) / (1000 * 60 * 60))

    const [{ data: airportRows }, { data: creditRow }, { data: activeBlockTimeRow }, { data: inv }] = await Promise.all([
      supabase.from('airports').select('id, icao_code, name, default_landing_fee_cents').eq('is_active', true),
      supabase.from('customer_credit_balances').select('balance_cents').eq('customer_id', input.customerId).maybeSingle(),
      supabase.from('pilot_block_time_purchases')
        .select('id, hours_remaining, rate_per_hour, expires_at')
        .eq('user_id', input.customerId)
        .eq('status', 'active')
        .gt('expires_at', new Date().toISOString())
        .gt('hours_remaining', 0)
        .order('activated_at', { ascending: true })
        .limit(1)
        .maybeSingle(),
      supabase.from('booking_invoices')
        .select('id, total_paid_cents, admin_notes')
        .eq('booking_id', input.bookingId)
        .maybeSingle(),
    ])

    let blockNotes: any = null
    if (inv?.admin_notes) {
      try {
        const parsed = typeof inv.admin_notes === 'string' ? JSON.parse(inv.admin_notes) : inv.admin_notes
        if (parsed?.block_time) blockNotes = parsed.block_time
      } catch {}
    }

    let effectiveBlockTime: any = activeBlockTimeRow
    if (blockNotes) {
      const hoursBefore = Number(blockNotes.hours_before ?? 0)
      const hoursDeducted = Number(blockNotes.hours_deducted ?? 0)
      const restoredHours = hoursBefore > 0 ? hoursBefore : ((activeBlockTimeRow?.hours_remaining ?? 0) + hoursDeducted)
      effectiveBlockTime = {
        id: blockNotes.package_id || activeBlockTimeRow?.id || '',
        hours_remaining: restoredHours,
        rate_per_hour: activeBlockTimeRow?.rate_per_hour ?? 320,
        expires_at: activeBlockTimeRow?.expires_at ?? new Date(Date.now() + 86400000000).toISOString(),
        package_name: blockNotes.package_name,
      }
    }

    const calc = calculatePostFlightCharges({
      vdoTotal: effectiveVdoTotal,
      bookingSlotHours,
      scheduledStart: booking.scheduled_start,
      scheduledEnd: booking.scheduled_end,
      defaultHourlyRate: PAYF_RATE_PER_HOUR,
      airports: (airportRows ?? []) as any[],
      landingRows: input.landing_rows ?? [],
      activeBlockTime: effectiveBlockTime ?? null,
      customerCreditCents: creditRow?.balance_cents ?? 0,
    })

    updatedAmountPayableCents = calc.stripeGrossAmountCents

    if (inv) {
      const upfrontPaid = inv.total_paid_cents || 0
      const remainingDue = Math.max(0, calc.subtotalCents - calc.creditAppliedCents - upfrontPaid)

      let updatedAdminNotes = inv.admin_notes
      if (calc.isBlockTime && calc.blockPackageId) {
        let parsed = typeof inv.admin_notes === 'string'
          ? (() => { try { return JSON.parse(inv.admin_notes) } catch { return {} } })()
          : (inv.admin_notes || {})
        const matchHrs = (calc.blockPackageName || parsed.block_time?.package_name)?.match(/(\d+(?:\.\d+)?)\s*(?:hrs?|hours?)/i)
        const hrsPurchased = matchHrs ? Number(matchHrs[1]) : (parsed.block_time?.hours_purchased || undefined)
        let finalPkgName = calc.blockPackageName || parsed.block_time?.package_name || 'Starter Block'
        if (hrsPurchased && !finalPkgName.toLowerCase().includes('hr')) {
          finalPkgName = `${finalPkgName} (${hrsPurchased}hr package)`
        }
        parsed.block_time = {
          package_id: calc.blockPackageId,
          package_name: finalPkgName,
          hours_purchased: hrsPurchased,
          hours_before: calc.blockHoursBefore ?? 0,
          hours_deducted: calc.blockHoursDeducted,
          hours_remaining: calc.blockHoursRemainingAfter ?? 0,
          overage_hours: calc.blockOverageHours,
          overage_amount_cents: calc.blockOverageAmountCents,
        }
        if (meterAdjustment) {
          parsed.meter_adjustment = meterAdjustment
        }
        updatedAdminNotes = JSON.stringify(parsed)
      } else if (meterAdjustment) {
        let parsed = typeof inv.admin_notes === 'string'
          ? (() => { try { return JSON.parse(inv.admin_notes) } catch { return {} } })()
          : (inv.admin_notes || {})
        parsed.meter_adjustment = meterAdjustment
        updatedAdminNotes = JSON.stringify(parsed)
      }

      await supabase
        .from('booking_invoices')
        .update({
          vdo_reading: effectiveVdoTotal,
          rate_cents_per_hour: Math.round(calc.hourlyRate * 100),
          base_amount_cents: calc.flightBaseCents,
          landing_subtotal_cents: calc.landingSubtotalCents,
          subtotal_cents: calc.subtotalCents,
          advance_applied_cents: calc.creditAppliedCents,
          stripe_amount_due_cents: remainingDue,
          total_amount_cents: calc.stripeGrossAmountCents,
          status: 'payment_verification_required',
          admin_notes: updatedAdminNotes,
          updated_at: now,
        })
        .eq('id', inv.id)

      await supabase.from('booking_landing_charges').delete().eq('booking_invoice_id', inv.id)
      if (calc.landingItems.length > 0) {
        await supabase.from('booking_landing_charges').insert(
          calc.landingItems.map(item => ({
            booking_invoice_id: inv.id,
            booking_id: input.bookingId,
            airport_id: item.airportId,
            landing_count: item.landingCount,
            unit_amount_cents: item.unitAmountCents,
            total_amount_cents: item.totalAmountCents,
          }))
        )
      }
    }
  } else {
    // Just update status to needs_clarification
    const { error: frUpdateErr } = await adminSupabase
      .from('flight_records')
      .update({
        status: 'needs_clarification',
        admin_notes: message,
        correction_reason: category,
        updated_at: now,
      })
      .eq('id', input.flightRecordId)

    if (frUpdateErr) {
      console.error('[requestPostFlightClarification] fallback frUpdateErr:', frUpdateErr)
      throw new Error(`Failed to update flight record status: ${frUpdateErr.message}`)
    }
  }

  // 2. Insert structured clarification record if table exists
  try {
    const { error: clarErr } = await supabase
      .from('flight_record_clarifications')
      .insert({
        flight_record_id: input.flightRecordId,
        booking_id:       input.bookingId,
        requested_by:     adminId,
        category:         category,
        message:          message,
        is_resolved:      false,
      })

    if (clarErr) {
      // If table does not exist in schema cache, note it without failing since flight_records.admin_notes is authoritative
      if (clarErr.code !== 'PGRST205') {
        console.warn('[requestPostFlightClarification] Clarification table note:', clarErr.message)
      }
    }
  } catch (err: unknown) {
    // Non-fatal: flight_records.admin_notes holds authoritative clarification text
  }

  // 3. Post to verification_events so it appears in customer's message inbox
  let noteBody = `[${category}] ${message}`
  if (meterAdjustment) {
    noteBody += `\n\n(Meter Reading Adjusted: Previously submitted ${meterAdjustment.previous_vdo} hrs VDO → Operations adjusted to ${meterAdjustment.adjusted_vdo} hrs VDO)`
  }

  await supabase.from('verification_events').insert({
    user_id:       input.customerId,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'message',
    request_kind:  'clarification_request',
    title:         'Post-flight clarification needed',
    body:          noteBody,
    is_read:       false,
  })

  // 4. Booking audit event
  await supabase.from('booking_audit_events').insert({
    booking_id:          input.bookingId,
    aircraft_id:         fr.aircraft_id,
    related_record_type: 'flight_record',
    related_record_id:   input.flightRecordId,
    actor_user_id:       adminId,
    actor_role:          'admin',
    event_type:          'post_flight_clarification_requested',
    event_summary:       `Admin requested post-flight clarification. Category: ${category}`,
    new_value: {
      flight_record_status: 'needs_clarification',
      category:             category,
      message:              message,
      updated_amount_cents: updatedAmountPayableCents,
    },
  })

  // 5. Email customer — fire-and-forget
  const { data: prof } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', input.customerId)
    .single()

  if (prof?.email) {
    await notifyPostFlightClarificationRequested({
      customerEmail: prof.email,
      customerName:  prof.full_name ?? 'Pilot',
      ref:           booking.booking_reference ?? input.bookingId.slice(0, 8).toUpperCase(),
      category:      category,
      message:       message,
      bookingId:     input.bookingId,
      updatedAmountPayableCents,
      vdoHours:      effectiveVdoHours,
    }).catch(e => console.error('[requestPostFlightClarification] email error:', e))
  }

  revalidatePath('/admin/bookings/post-flight')
  revalidatePath(`/admin/bookings/post-flight/${input.flightRecordId}`)
  revalidatePath('/dashboard')
  revalidatePath(`/dashboard/bookings/${input.bookingId}`)

  void emitBookingChanged({ bookingId: input.bookingId, userId: input.customerId })
  void emitFlightRecordUpdated({ bookingId: input.bookingId, userId: input.customerId })
  void emitChatMessage(input.customerId)
  void emitOpsChanged()
}

export async function confirmCheckoutBooking(
  bookingId: string,
  options?: { overrideUnapprovedDocs?: boolean },
): Promise<void> {
  const perf = createPerfLogger({ route: 'server_action:confirmCheckoutBooking', role: 'admin' })
  const markTotal = perf.start('checkout_approval', 'checkout_approval_total')
  const { supabase, adminId } = await perf.time('checkout_approval', 'checkout_approval_auth', () => requireAdmin())
  perf.timeSync('checkout_approval', 'checkout_approval_authorization', () => null)
  const now = new Date().toISOString()

  const { data: booking, error: fetchErr } = await perf.time('checkout_approval', 'checkout_approval_booking_read', () => supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id, booking_reference, scheduled_start, scheduled_end')
    .eq('id', bookingId)
    .single(),
    (result) => ({ rowCount: result.data ? 1 : 0 }),
  )

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }
  // Older document-triggered holds may still contain checkout requests. Treat
  // those as reviewable checkout requests so the stale hold cannot block admin.
  if (!['checkout_requested', 'on_hold_pending_documents'].includes(booking.status)) {
    throw new Error(`VALIDATION: Cannot confirm checkout booking with status '${booking.status}'.`)
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('has_night_vfr_rating')
    .eq('id', booking.booking_owner_user_id)
    .single()

  const { data: docs } = await supabase
    .from('user_documents')
    .select('document_type, status, expiry_date')
    .eq('user_id', booking.booking_owner_user_id)
    .in('document_type', ['pilot_licence', 'medical_certificate', 'photo_id', 'night_vfr_evidence'])

  const todayIso = new Date().toISOString().slice(0, 10)
  const hasNightVfrEvidence = (docs ?? []).some((d) => d.document_type === 'night_vfr_evidence')
  const requiredTypes = [
    ...CHECKOUT_BLOCKING_DOCUMENT_TYPES,
    ...(profile?.has_night_vfr_rating || hasNightVfrEvidence ? ['night_vfr_evidence' as const] : []),
  ]

  if (!options?.overrideUnapprovedDocs) {
    for (const type of requiredTypes) {
      const candidates = (docs ?? []).filter((d) => d.document_type === type)
      const approved = candidates.find((d) => d.status === 'approved')
      if (!approved) {
        throw new Error('VALIDATION: All required documents must be approved before confirming checkout.')
      }
      if (
        type !== 'pilot_licence' &&
        approved.expiry_date &&
        approved.expiry_date < todayIso
      ) {
        throw new Error(`VALIDATION: A required document (${type.replace(/_/g, ' ')}) has expired. Ask the customer to upload a replacement before confirming.`)
      }
    }
  }

  const actionNote = options?.overrideUnapprovedDocs
    ? 'Approved instructor confirmed checkout booking (with pending/rejected documents acknowledged by admin).'
    : 'Approved instructor confirmed checkout booking.'

  const { bookingUpdate, historyInsert, auditInsert, profileUpdate } = await perf.time('checkout_approval', 'checkout_approval_primary_write', async () => {
    const bookingUpdate = await supabase
      .from('bookings')
      .update({ status: 'checkout_confirmed', updated_at: now })
      .eq('id', bookingId)

    if (bookingUpdate.error) {
      return { bookingUpdate, historyInsert: null, auditInsert: null, profileUpdate: null }
    }

    const [historyInsert, auditInsert, profileUpdate] = await Promise.all([
      supabase.from('booking_status_history').insert({
        booking_id:         bookingId,
        old_status:         booking.status,
        new_status:         'checkout_confirmed',
        changed_by_user_id: adminId,
        note:               actionNote,
      }),
      supabase.from('booking_audit_events').insert({
        booking_id:    bookingId,
        aircraft_id:   booking.aircraft_id,
        actor_user_id: adminId,
        actor_role:    'admin',
        event_type:    'checkout_confirmed',
        event_summary: actionNote,
        new_value:     { status: 'checkout_confirmed', override_unapproved_docs: !!options?.overrideUnapprovedDocs },
      }),
      supabase
        .from('profiles')
        .update({ pilot_clearance_status: 'checkout_confirmed', updated_at: now })
        .eq('id', booking.booking_owner_user_id),
    ])

    return { bookingUpdate, historyInsert, auditInsert, profileUpdate }
  })

  if (bookingUpdate.error) throw new Error('Failed to confirm checkout booking.')
  if (historyInsert?.error) console.error('[confirmCheckoutBooking] history insert failed:', historyInsert.error.message)
  if (auditInsert?.error) console.error('[confirmCheckoutBooking] audit insert failed:', auditInsert.error.message)
  if (profileUpdate?.error) {
    console.error('[confirmCheckoutBooking] profile update failed:', profileUpdate.error.message)
  }

  // Notify customer — non-fatal
  const fmtStart = new Date(booking.scheduled_start).toLocaleString('en-AU', {
    timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short',
  })
  const { error: notifErr } = await perf.time('checkout_approval', 'checkout_approval_notification_write', () => supabase.from('verification_events').insert({
    user_id:       booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'approved',
    request_kind:  'booking_update',
    request_id:    bookingId,
    title:         'Checkout flight confirmed',
    body:          `Your checkout flight has been confirmed for ${fmtStart} (Sydney time).`,
    is_read:       false,
    email_status:  'skipped',
  }))
  if (notifErr) console.error('[confirmCheckoutBooking] notification failed:', notifErr.message)

  const [customerProfileRes, aircraftRes] = await Promise.all([
    supabase
      .from('profiles')
      .select('email, full_name')
      .eq('id', booking.booking_owner_user_id)
      .single(),
    supabase
      .from('aircraft')
      .select('registration, aircraft_type, model')
      .eq('id', booking.aircraft_id)
      .single(),
  ])
  const customerProfile = customerProfileRes.data
  const aircraft = aircraftRes.data
  if (customerProfile?.email) {
    const rawType = aircraft?.aircraft_type || aircraft?.model || 'Cessna 172N'
    const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
    const aircraftLabel = aircraft?.registration
      ? `${cleanType} (${aircraft.registration})`
      : 'Cessna 172N (VH-KZG)'

    await perf.time('checkout_approval', 'checkout_approval_email_enqueue', () => enqueueCheckoutConfirmedEmail({
      customerName: customerProfile.full_name ?? 'Pilot',
      customerEmail: customerProfile.email,
      bookingId,
      time: fmtStart,
      aircraft: aircraftLabel,
    }))
  }

  perf.timeSync('checkout_approval', 'checkout_approval_revalidation', () => {
    revalidatePath(`/admin/bookings/requests/${bookingId}`)
    revalidatePath('/admin/bookings/checkout')
    revalidatePath('/admin')
    revalidatePath(`/dashboard/bookings/${bookingId}`)
    revalidatePath('/dashboard/bookings')
    revalidatePath('/dashboard')
  })

  await Promise.all([
    emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id }),
    emitClearanceUpdated(booking.booking_owner_user_id),
    emitOpsChanged(),
  ])

  perf.timeSync('checkout_approval', 'checkout_approval_response_ready', () => null)
  markTotal()
}

// ─── Mark checkout flight completed ───────────────────────────────────────────
// Called after the physical checkout flight has occurred.
// Transitions: checkout_confirmed → checkout_completed_under_review
// Also sets pilot_clearance_status → checkout_completed_under_review
// Admin then separately records the outcome via markCheckoutOutcome.

export async function markCheckoutFlightCompleted(bookingId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }
  if (booking.status !== 'checkout_confirmed') {
    throw new Error(`VALIDATION: Checkout flight can only be marked complete from 'checkout_confirmed'. Current: '${booking.status}'.`)
  }

  const { error: bookingErr } = await supabase
    .from('bookings')
    .update({ status: 'checkout_completed_under_review', updated_at: now })
    .eq('id', bookingId)

  if (bookingErr) throw new Error('Failed to update checkout booking.')

  await supabase.from('profiles')
    .update({ pilot_clearance_status: 'checkout_completed_under_review', updated_at: now })
    .eq('id', booking.booking_owner_user_id)

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         'checkout_confirmed',
    new_status:         'checkout_completed_under_review',
    changed_by_user_id: adminId,
    note:               'Checkout flight marked as completed. Awaiting outcome decision.',
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_flight_completed',
    event_summary: 'Checkout flight completed. Awaiting outcome decision.',
    new_value:     { status: 'checkout_completed_under_review' },
  })

  revalidatePath('/admin')
  revalidatePath('/dashboard')

  void emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id })
  void emitClearanceUpdated(booking.booking_owner_user_id)
  void emitOpsChanged()
}

// ─── Mark checkout outcome ─────────────────────────────────────────────────────
// Called after the checkout flight has been completed (status = checkout_completed_under_review).
// Routes ALL 4 outcomes through complete_checkout_outcome_atomic, which:
//   - creates a checkout invoice for every outcome
//   - applies existing customer credit
//   - moves booking → checkout_payment_required (or completed if credit covers all)
//   - stores checkout_outcome on the invoice for post-payment clearance promotion
//
// Billing source of truth: VDO reading from the aircraft paper sheet.
//   Final amount = vdoReading × rate + landing fees.
//   The RPC calculates everything server-side; the client only previews.
//
export async function markCheckoutOutcome(input: {
  bookingId:            string
  outcome:              'cleared_to_fly' | 'additional_checkout_required' | 'checkout_reschedule_required' | 'not_currently_eligible'
  adminNote?:           string
  readings:             TotalOnlyReadings
  checkoutRatePerHour?: number   // admin-entered hourly rate in dollars (default 290)
  landingCharges?:      AdminLandingCharge[]
  // Waiver path (non-cleared outcomes only)
  paymentWaived?:       boolean
  waiverReason?:        string
  suppressPaymentRequestEmail?: boolean
  // Promotion: when the pilot holds a free checkout credit (campaign block
  // time purchase) it is applied automatically. true = charge normally instead.
  skipPromoCredit?: boolean
  // Promotion free checkout: true = aircraft hire free but landing fees still
  // charged (invoice reduced to the landing subtotal). false/omitted = all free.
  promoChargeLandingFees?: boolean
  // Take the checkout VDO hours out of the pilot's active block time package
  // (migration 124). The invoice then charges landing fees only, plus any
  // hours the package could not cover at checkoutRatePerHour. Not allowed with
  // paymentWaived; replaces the promotion free checkout for this booking.
  deductBlockTime?: boolean
  // How many of the VDO hours come from the package (migration 128). The rest
  // is invoiced at checkoutRatePerHour. Omitted = as many as the package covers.
  blockTimeHours?: number
  // Discount in cents taken off the invoice total (hire + landing fees)
  // before account credit (migration 129). Not with paymentWaived; using it
  // keeps the promotion free checkout credit for later.
  discountCents?: number
  discountReason?: string
  // Mark-paid path: settle the checkout invoice in the same action so the
  // outcome and the settlement cannot be split by a client-side failure.
  manualPayment?: {
    paymentMethod: 'cash' | 'card_in_person' | 'bank_transfer'
    amountCents:   number
    note?:         string
  }
}): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  // ── Manual payment validation — fail fast BEFORE the outcome is recorded ──
  if (input.manualPayment) {
    if (input.paymentWaived) {
      throw new Error('VALIDATION: A manual payment cannot be recorded when payment is waived.')
    }
    if (!Number.isInteger(input.manualPayment.amountCents) || input.manualPayment.amountCents <= 0) {
      throw new Error('VALIDATION: Manual payment amount must be a positive whole number of cents.')
    }
  }

  // ── Waiver validation (duplicated in RPC for defence-in-depth) ───────────
  if (input.paymentWaived) {
    if (input.outcome === 'cleared_to_fly') {
      throw new Error('VALIDATION: Payment cannot be waived for the cleared_to_fly outcome.')
    }
    if (input.deductBlockTime) {
      throw new Error('VALIDATION: Block time hours cannot be deducted when payment is waived.')
    }
  }
  const deductBlockTime = input.deductBlockTime === true
  let blockTimeHours: number | null = null
  if (input.blockTimeHours != null) {
    if (!deductBlockTime) {
      throw new Error('VALIDATION: Block time hours were given but "Use block time hours" is not ticked.')
    }
    const hours = Math.round(Number(input.blockTimeHours) * 100) / 100
    if (!Number.isFinite(hours) || hours <= 0) {
      throw new Error('VALIDATION: Block time hours must be more than 0.')
    }
    if (input.readings?.vdo_total != null && hours > Number(input.readings.vdo_total) + 1e-9) {
      throw new Error(`VALIDATION: Block time hours (${hours}h) cannot be more than the VDO total (${input.readings.vdo_total}h).`)
    }
    // The package balance is checked inside the RPC under a row lock.
    blockTimeHours = hours
  }

  let discountCents = 0
  if (input.discountCents != null && input.discountCents !== 0) {
    if (!Number.isInteger(input.discountCents) || input.discountCents < 0) {
      throw new Error('VALIDATION: Discount must be a positive amount in dollars and cents.')
    }
    if (input.paymentWaived) {
      throw new Error('VALIDATION: A discount cannot be given when payment is waived.')
    }
    // "Not more than the invoice total" is checked in the RPC, which knows the
    // final hire + landing amount.
    discountCents = input.discountCents
  }
  const discountReason = discountCents > 0 ? (input.discountReason?.trim() || null) : null

  // ── Hourly rate validation — always required (waiver path also stores the rate for audit) ──
  const ratePerHour = input.checkoutRatePerHour ?? 290
  if (!isFinite(ratePerHour) || ratePerHour <= 0) {
    throw new Error('VALIDATION: Hourly rate must be a positive number.')
  }

  validateTotalOnlyReadings(input.readings)
  const vdoReading = input.readings.vdo_total
  if (!input.paymentWaived) {
    if (vdoReading == null || isNaN(vdoReading)) {
      throw new Error('VALIDATION: VDO total is required.')
    }
    if (vdoReading <= 0) {
      throw new Error('VALIDATION: VDO total must be greater than 0.')
    }
    if (vdoReading < 0.1) {
      throw new Error(`VALIDATION: VDO total (${vdoReading}h) is below minimum of 0.1h. Check the readings.`)
    }
    if (vdoReading > 5.0) {
      throw new Error(`VALIDATION: VDO total (${vdoReading}h) exceeds maximum of 5.0h. Check the readings.`)
    }
  }

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id, booking_reference, scheduled_start')
    .eq('id', input.bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }
  if (booking.status !== 'checkout_completed_under_review') {
    throw new Error(`VALIDATION: Outcome can only be recorded from 'checkout_completed_under_review'. Current: '${booking.status}'.`)
  }

  // ── Landing charge validation (Required for ALL outcomes) ─────────────────
  // Enforce: airport required when count > 0; count must be positive integer.
  // Silently ignore rows that are entirely empty (no airport, no count).
  // Reject rows that are half-filled to avoid silent data loss.
  // Enforce minimum 1 landing row.
  let validCount = 0
  for (const row of input.landingCharges ?? []) {
    const count = row.landingCount
    const hasAirport = !!row.airportId?.trim()
    const hasCount   = Number.isFinite(count) && count > 0
    
    if (hasAirport && hasCount) {
      validCount++
    }
    
    if (hasCount && !hasAirport) {
      throw new Error('VALIDATION: Airport is required for each landing row with a count greater than 0.')
    }
    if (hasAirport && !hasCount) {
      throw new Error('VALIDATION: Landing count must be at least 1 when an airport is selected.')
    }
    if (hasCount && !Number.isInteger(count)) {
      throw new Error('VALIDATION: Landing count must be a whole number.')
    }
    if (hasCount && count < 0) {
      throw new Error('VALIDATION: Landing count cannot be negative.')
    }
  }
  
  if (validCount === 0) {
    throw new Error('VALIDATION: At least one landing airport is required for all checkouts.')
  }

  // ── Build landing charges JSON ────────────────────────────────────────────
  // After the above validation, the only rows reaching this filter are
  // fully valid (both airport and count present) or fully empty (both absent).
  const landingChargesJson = toLandingChargesJson(input.landingCharges ?? [])

  // ── Single atomic RPC ─────────────────────────────────────────────────────
  // VDO reading is passed to the RPC; all billing is calculated server-side.
  // Waiver path passes null for vdo_reading — the RPC skips VDO validation.
  // Convert admin-entered dollars to integer cents for the RPC.
  const checkoutRateCents = Math.round(ratePerHour * 100)

  const rpcPayload = {
    p_booking_id:                   input.bookingId,
    p_customer_id:                  booking.booking_owner_user_id,
    p_vdo_reading:                  input.paymentWaived ? null : vdoReading,
    p_checkout_outcome:             input.outcome,
    p_landing_charges:              landingChargesJson.length > 0 ? landingChargesJson : null,
    p_admin_notes:                  input.adminNote ?? null,
    p_payment_waived:               input.paymentWaived ?? false,
    p_waiver_reason:                input.paymentWaived ? (input.waiverReason?.trim() || 'Payment waived by administrator') : null,
    p_checkout_rate_cents_per_hour: checkoutRateCents,
    // Only sent when used, so the normal path also works before migration 124.
    ...(deductBlockTime ? { p_deduct_block_time: true } : {}),
    // Only sent when the admin chose a split (needs migration 128).
    ...(deductBlockTime && blockTimeHours != null ? { p_block_time_hours: blockTimeHours } : {}),
    // Only sent when a discount is given (needs migration 129).
    ...(discountCents > 0 ? { p_discount_cents: discountCents, p_discount_reason: discountReason } : {}),
  }

  console.log('[markCheckoutOutcome] calling RPC complete_checkout_outcome_atomic', rpcPayload)

  const { data: rpcRows, error: rpcErr } = await supabase.rpc(
    'complete_checkout_outcome_atomic',
    rpcPayload,
  )

  if (rpcErr || !rpcRows?.[0]) {
    console.error('[markCheckoutOutcome] RPC failed', {
      message: rpcErr?.message,
      code:    rpcErr?.code,
      details: rpcErr?.details,
      hint:    rpcErr?.hint,
      rpcRows,
    })
    const diagParts: string[] = []
    if (rpcErr?.code)    diagParts.push(`code=${rpcErr.code}`)
    if (rpcErr?.message) diagParts.push(rpcErr.message)
    if (rpcErr?.details) diagParts.push(rpcErr.details)
    if (rpcErr?.hint)    diagParts.push(`hint: ${rpcErr.hint}`)
    if (!rpcErr && !rpcRows?.[0]) diagParts.push('RPC returned no rows — run migration 040 first')
    throw new Error(
      diagParts.length ? diagParts.join(' | ') : 'complete_checkout_outcome_atomic: unknown failure'
    )
  }

  let finalBookingStatus   = rpcRows[0].out_final_booking_status   as string
  let finalClearanceStatus = rpcRows[0].out_pilot_clearance_status as string

  // Block time deduction result (written by the RPC on the checkout invoice).
  let blockTimeDeduction: { deducted: number; after: number } | null = null
  if (deductBlockTime && rpcRows[0].out_invoice_id) {
    const { data: deductionRow } = await supabase
      .from('checkout_invoices')
      .select('block_time_hours_deducted, block_time_hours_after')
      .eq('id', rpcRows[0].out_invoice_id)
      .maybeSingle()
    if (deductionRow?.block_time_hours_deducted != null) {
      blockTimeDeduction = {
        deducted: Number(deductionRow.block_time_hours_deducted),
        after: Number(deductionRow.block_time_hours_after ?? 0),
      }
    }
  }

  // ── Promotion free checkout credit ─────────────────────────────────────────
  // Covers the invoice at $0 (restoring any account credit it consumed),
  // completes the booking and promotes clearance — in one DB transaction.
  let coveredByPromotion = false
  // Landing fees still owed after the free checkout (charge-landing-fees option).
  let promoAmountDueCents = 0
  // A checkout paid from block time hours keeps the free checkout credit for later.
  // A discounted checkout also keeps the free checkout credit for later.
  if (!input.paymentWaived && !input.skipPromoCredit && !deductBlockTime && discountCents === 0) {
    // p_charge_landing_fees is only sent when used, so the "all free" path also
    // works before migration 121 is applied.
    const { data: creditRows, error: creditErr } = await createAdminClient().rpc(
      'apply_checkout_credit_to_booking',
      input.promoChargeLandingFees
        ? { p_booking_id: input.bookingId, p_charge_landing_fees: true }
        : { p_booking_id: input.bookingId },
    )
    if (creditErr) {
      console.error('[markCheckoutOutcome] apply_checkout_credit_to_booking failed (invoice left as issued)', creditErr)
      if (input.promoChargeLandingFees) {
        throw new Error(
          'The checkout outcome was recorded, but the free checkout offer could not be applied ' +
          `(${creditErr.message}). Run migration 121_free_checkout_landing_fee_option.sql, then refresh this page.`,
        )
      }
    } else {
      const applied = (Array.isArray(creditRows) ? creditRows[0] : creditRows) as
        { out_credit_id?: string | null; out_amount_due_cents?: number | null } | null
      if (applied?.out_credit_id) {
        coveredByPromotion = true
        promoAmountDueCents = Number(applied.out_amount_due_cents ?? 0)
        if (promoAmountDueCents === 0) {
          finalBookingStatus = 'completed'
          finalClearanceStatus = input.outcome
        }
      }
    }
  }

  // True for credit-settled payment path AND for waiver path (both return 'completed')
  const isSettledByCredit    = finalBookingStatus === 'completed' && !input.paymentWaived

  // ── Status history ─────────────────────────────────────────────────────────
  const invoicedFlightHours = blockTimeDeduction && vdoReading != null
    ? Math.max(0, Math.round((Number(vdoReading) - blockTimeDeduction.deducted) * 100) / 100)
    : 0
  const blockTimeSummary = blockTimeDeduction
    ? `${blockTimeDeduction.deducted.toFixed(1)}h deducted from block time package, ${blockTimeDeduction.after.toFixed(1)}h remaining.` +
      (invoicedFlightHours > 0 ? ` ${invoicedFlightHours.toFixed(1)}h invoiced at $${ratePerHour.toFixed(2)}/h.` : '')
    : null
  const discountSummary = discountCents > 0
    ? `Discount of $${(discountCents / 100).toFixed(2)} given${discountReason ? ` (${discountReason})` : ''}.`
    : null
  const historyNoteBase = input.paymentWaived
    ? `Checkout outcome: ${input.outcome}. Payment waived. Reason: ${input.waiverReason ?? ''}`.trim()
    : coveredByPromotion
    ? `Checkout outcome: ${input.outcome}. Covered by free checkout credit${input.promoChargeLandingFees ? ' (landing fees charged)' : ''}. ${input.adminNote ?? ''}`.trim()
    : blockTimeSummary
    ? `Checkout outcome: ${input.outcome}. ${blockTimeSummary} ${input.adminNote ?? ''}`.trim()
    : `Checkout outcome: ${input.outcome}. ${input.adminNote ?? ''}`.trim()
  const historyNote = discountSummary ? `${historyNoteBase} ${discountSummary}` : historyNoteBase

  await supabase.from('booking_status_history').insert({
    booking_id:         input.bookingId,
    old_status:         'checkout_completed_under_review',
    new_status:         finalBookingStatus,
    changed_by_user_id: adminId,
    note:               historyNote,
  })

  // ── Audit event ───────────────────────────────────────────────────────────
  await supabase.from('booking_audit_events').insert({
    booking_id:    input.bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_outcome_recorded',
    event_summary: input.paymentWaived
      ? `Checkout outcome recorded: ${input.outcome}. Payment waived. Final status: ${finalBookingStatus}.`
      : `Checkout outcome recorded: ${input.outcome}. Final status: ${finalBookingStatus}.`,
    new_value: input.paymentWaived
      ? {
          outcome:                input.outcome,
          pilot_clearance_status: finalClearanceStatus,
          booking_status:         finalBookingStatus,
          payment_waived:         true,
          waiver_reason:          input.waiverReason,
        }
      : {
          outcome:                input.outcome,
          pilot_clearance_status: finalClearanceStatus,
          booking_status:         finalBookingStatus,
          vdo_reading:            vdoReading ?? null,
          landing_charges:        landingChargesJson,
          payment_waived:         false,
          block_time_hours_deducted: blockTimeDeduction?.deducted ?? null,
          block_time_hours_after:    blockTimeDeduction?.after ?? null,
          discount_cents:            discountCents,
          discount_reason:           discountReason,
        },
  })

  const { data: customerProfile } = await supabase
    .from('profiles')
    .select('full_name, pilot_arn')
    .eq('id', booking.booking_owner_user_id)
    .single()

  // Compute full start/stop readings from last finalized log + submitted totals
  const checkoutBaseline = await getLastFinalizedLogStop(booking.aircraft_id)
  const checkoutReadings = buildReadingsFromTotals(
    {
      ...input.readings,
      notes:    input.readings.notes    ?? input.adminNote ?? null,
      landings: input.readings.landings ?? landingChargesJson.reduce((sum, row) => sum + row.landing_count, 0),
    },
    checkoutBaseline,
  )

  await upsertAircraftFlightLogRecord({
    aircraft_id: booking.aircraft_id,
    flight_date: new Date(booking.scheduled_start).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
    pic_user_id: booking.booking_owner_user_id,
    pic_name: customerProfile?.full_name || 'Pilot',
    pic_arn: customerProfile?.pilot_arn || null,
    readings: checkoutReadings,
    related_booking_id: input.bookingId,
    source: 'checkout_completion',
    review_status: 'admin_confirmed',
    created_by: adminId,
    updated_by: adminId,
  })

  // Defensive cleanup: once checkout outcome is recorded, any active slot
  // blocks for this checkout should be released.
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', input.bookingId)
    .eq('status', 'active')

  // ── Customer notification ──────────────────────────────────────────────────
  let notifTitle: string
  let notifBody: string

  if (input.outcome === 'cleared_to_fly') {
    // cleared_to_fly is always payment path — no waiver branch needed here
    notifTitle = isSettledByCredit
      ? 'Checkout approved — invoice settled'
      : 'Checkout approved — payment required'
    notifBody = isSettledByCredit
      ? 'Your checkout flight has been approved and your invoice settled using account credit. Aircraft bookings are now available.'
      : 'Your checkout flight has been approved. Please pay your checkout invoice before aircraft bookings become available.'
  } else if (input.outcome === 'additional_checkout_required') {
    if (input.paymentWaived) {
      notifTitle = 'Checkout complete — additional checkout required'
      notifBody  = 'Your checkout has been recorded. An additional checkout session is required before you can be cleared to fly. You can book another checkout flight when you are ready.'
    } else {
      notifTitle = isSettledByCredit
        ? 'Checkout invoice settled — additional checkout required'
        : 'Checkout invoice issued — additional checkout required'
      notifBody = isSettledByCredit
        ? 'Your checkout invoice has been settled using account credit. An additional checkout session is required before you can be cleared to fly. You can book another checkout flight when you are ready.'
        : 'A checkout invoice has been issued. Please pay the invoice — you will then be able to book another checkout session to continue your progress.'
    }
  } else if (input.outcome === 'checkout_reschedule_required') {
    if (input.paymentWaived) {
      notifTitle = 'Checkout complete — reschedule required'
      notifBody  = 'Your checkout has been recorded. Your checkout could not be fully assessed this time. You can book another checkout session when you are ready.'
    } else {
      notifTitle = isSettledByCredit
        ? 'Checkout invoice settled — reschedule required'
        : 'Checkout invoice issued — reschedule required'
      notifBody = isSettledByCredit
        ? 'Your checkout invoice has been settled using account credit. Your checkout could not be fully assessed this time. You can book another checkout session when you are ready.'
        : 'A checkout invoice has been issued. Please pay the invoice — you will then be able to book another checkout session.'
    }
  } else {
    // not_currently_eligible
    if (input.paymentWaived) {
      notifTitle = 'Checkout complete — further training required'
      notifBody  = 'Your checkout has been recorded. Based on your assessment, further training with a qualified instructor is required before you can continue with aircraft hire. Please contact us when you are ready to try again.'
    } else {
      notifTitle = isSettledByCredit ? 'Checkout invoice settled' : 'Checkout invoice issued'
      notifBody = isSettledByCredit
        ? 'Your checkout invoice has been settled using account credit. Based on your assessment, further training is required before you can continue with aircraft hire. Please arrange further training with a qualified instructor and contact us when you are ready to try again.'
        : 'A checkout invoice has been issued for your checkout flight. Please pay the invoice. Based on your assessment, further training with a qualified instructor is required before you can continue with aircraft hire.'
    }
  }

  if (coveredByPromotion) {
    notifTitle = input.outcome === 'cleared_to_fly'
      ? 'Checkout approved — free with your block time package'
      : 'Checkout recorded — free with your block time package'
    const promoNextStep: Record<typeof input.outcome, string> = {
      cleared_to_fly:               'Aircraft bookings are now available.',
      additional_checkout_required: 'An additional checkout session is required before you can be cleared to fly. You can book another checkout flight when you are ready.',
      checkout_reschedule_required: 'Your checkout could not be fully assessed this time. You can book another checkout session when you are ready.',
      not_currently_eligible:       'Based on your assessment, further training with a qualified instructor is required before you can continue with aircraft hire.',
    }
    notifBody = `Your checkout flight was covered by the free checkout included with your block time package — nothing to pay. ${promoNextStep[input.outcome]}`
    if (promoAmountDueCents > 0) {
      notifTitle = 'Checkout recorded — landing fees to pay'
      notifBody =
        `Your checkout flight is free with your block time package. Only the landing fees of $${(promoAmountDueCents / 100).toFixed(2)} are left to pay. ` +
        `Please pay them from your booking page. ${input.outcome === 'cleared_to_fly' ? 'Aircraft bookings open as soon as they are paid.' : promoNextStep[input.outcome]}`
    }
  }

  if (discountSummary) {
    notifBody = `${notifBody} A discount of $${(discountCents / 100).toFixed(2)} has been applied to your invoice.`
  }

  if (blockTimeSummary) {
    // The payment wording above refers to the landing fees only now.
    notifBody = `Your checkout flight time was paid from your block time package: ${blockTimeSummary} ${notifBody}`
  }

  await supabase.from('verification_events').insert({
    user_id:       booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'approved',
    title:         notifTitle,
    body:          notifBody,
    is_read:       false,
    email_status:  'skipped',
  })

  const { data: profileForEmail } = await supabase
    .from('profiles')
    .select('email')
    .eq('id', booking.booking_owner_user_id)
    .single()

  if (profileForEmail?.email) {
    let emailEventType = 'checkout_payment_required'

    const [{ data: aircraftRecord }, { data: invoiceRecord }] = await Promise.all([
      booking.aircraft_id
        ? supabase.from('aircraft').select('registration, model, aircraft_type').eq('id', booking.aircraft_id).maybeSingle()
        : Promise.resolve({ data: null }),
      // Checkout invoices live in checkout_invoices (the `invoices` table is block time only).
      rpcRows?.[0]?.out_invoice_id
        ? supabase.from('checkout_invoices').select('invoice_number, stripe_amount_due_cents').eq('id', rpcRows[0].out_invoice_id).maybeSingle()
        : supabase.from('checkout_invoices').select('invoice_number, stripe_amount_due_cents').eq('booking_id', input.bookingId).eq('invoice_type', 'checkout').maybeSingle(),
    ])

    const rawType = aircraftRecord?.aircraft_type || aircraftRecord?.model || 'Cessna 172N'
    const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
    const aircraftLabel = aircraftRecord?.registration
      ? `${cleanType} (${aircraftRecord.registration})`
      : 'Cessna 172N (VH-KZG)'

    const amountDueCents = coveredByPromotion
      ? promoAmountDueCents
      : rpcRows?.[0]?.out_amount_due_now_cents ?? Number(invoiceRecord?.stripe_amount_due_cents ?? 0)
    const amountFormatted = `$${(amountDueCents / 100).toFixed(2)} AUD`
    const flightDateFormatted = booking.scheduled_start
      ? new Date(booking.scheduled_start).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'full' })
      : null

    let template = checkoutPaymentRequiredEmail({
      bookingId: input.bookingId,
      bookingReference: booking.booking_reference,
      customerName: customerProfile?.full_name || 'Pilot',
      flightDate: flightDateFormatted,
      aircraft: aircraftLabel,
      amountDue: amountFormatted,
      invoiceNumber: invoiceRecord?.invoice_number || null,
      blockTimeDeduction,
      discountCents,
      discountReason,
    })

    if (input.outcome === 'cleared_to_fly' && finalBookingStatus === 'completed') {
      emailEventType = 'cleared_to_fly'
      template = checkoutOutcomeEmail(
        'You are cleared to fly',
        'You are cleared to fly',
        'You are now cleared to book aircraft hire through the platform.',
        'Book Aircraft',
      )
    } else if (input.outcome === 'additional_checkout_required' && finalBookingStatus === 'completed') {
      emailEventType = 'additional_checkout_required'
      template = checkoutOutcomeEmail(
        'Additional checkout time required',
        'Additional checkout time required',
        'The OZ Rent A Plane team requires additional checkout time before solo hire can be approved.',
        'View Checkout Status',
      )
    } else if (input.outcome === 'checkout_reschedule_required' && finalBookingStatus === 'completed') {
      emailEventType = 'checkout_reschedule_required'
      template = checkoutOutcomeEmail(
        'Checkout reschedule required',
        'Checkout reschedule required',
        'Your checkout needs to be rescheduled. Please return to the portal to choose a new time.',
        'Reschedule Checkout',
      )
    } else if (input.outcome === 'not_currently_eligible' && finalBookingStatus === 'completed') {
      emailEventType = 'not_currently_eligible'
      template = checkoutOutcomeEmail(
        'Checkout outcome update',
        'Checkout outcome update',
        'You are not currently eligible for aircraft hire. Please contact the OZ Rent A Plane team if you have questions.',
        'Contact Team',
      )
    }

    const skipPaymentRequestEmail =
      (input.suppressPaymentRequestEmail === true || input.manualPayment != null) &&
      emailEventType === 'checkout_payment_required'

    // Pre-generate and store the checkout invoice PDF immediately so it's in storage and attachable to email
    let checkoutPdfResult: Awaited<ReturnType<typeof generateCheckoutBookingInvoicePdf>> = null
    try {
      checkoutPdfResult = await generateCheckoutBookingInvoicePdf({
        supabase,
        bookingId: input.bookingId,
        invoiceId: rpcRows?.[0]?.out_invoice_id ?? null,
      })
      if (checkoutPdfResult) {
        console.log('[markCheckoutOutcome] checkout invoice PDF generated and stored immediately:', checkoutPdfResult.pdfUrl)
      }
    } catch (pdfErr) {
      console.error('[markCheckoutOutcome] immediate checkout PDF generation failed (will generate on demand):', pdfErr)
    }

    if (!skipPaymentRequestEmail) {
      await sendEmail({
        to: profileForEmail.email,
        subject: template.subject,
        html: template.html,
        eventType: emailEventType,
        entityType: 'checkout',
        entityId: input.bookingId,
        metadata: { outcome: input.outcome, finalBookingStatus, finalClearanceStatus },
        attachments:
          emailEventType === 'checkout_payment_required'
            ? undefined
            : (checkoutPdfResult?.attachment ? [checkoutPdfResult.attachment] : undefined),
      }).catch((error) => console.error('[markCheckoutOutcome] email failed:', error))
    }
  }

  if (input.outcome === 'checkout_reschedule_required' && process.env.ADMIN_EMAIL) {
    const adminTemplate = checkoutOutcomeEmail(
      'Checkout reschedule required',
      'Checkout reschedule required',
      `The checkout outcome for booking ${input.bookingId} requires the customer to choose a new time.`,
      'Review Checkout',
    )
    void sendEmail({
      to: process.env.ADMIN_EMAIL,
      subject: adminTemplate.subject,
      html: adminTemplate.html,
      eventType: 'checkout_reschedule_required_admin',
      entityType: 'checkout',
      entityId: input.bookingId,
      metadata: { outcome: input.outcome },
    }).catch((error) => console.error('[markCheckoutOutcome] admin reschedule email failed:', error))
  }

  // ── Mark-paid settlement — same action, so a failure here is always visible ──
  // Skipped when account credit already settled the invoice (booking is
  // already 'completed'; there is nothing left to pay).
  if (input.manualPayment && finalBookingStatus !== 'completed') {
    try {
      // requireAdmin() (upstream) authorizes via the session client; the
      // settlement itself runs on the service-role client because
      // mark_checkout_invoice_paid_atomic is locked to service_role.
      await settleCheckoutInvoiceManually(createAdminClient(), adminId, {
        bookingId:     input.bookingId,
        customerId:    booking.booking_owner_user_id,
        paymentMethod: input.manualPayment.paymentMethod,
        amountCents:   input.manualPayment.amountCents,
        note:          input.manualPayment.note,
      })
    } catch (settleError) {
      const message = settleError instanceof Error ? settleError.message : String(settleError)
      console.error('[markCheckoutOutcome] manual settlement failed', { bookingId: input.bookingId, message })
      throw new Error(
        `The checkout outcome was recorded and an invoice was created, but marking it paid failed: ${message} ` +
        'The booking is now awaiting payment — refresh this page and record the manual payment from the payment panel.'
      )
    }
  }

  revalidatePath('/admin')
  revalidatePath('/admin/bookings')
  revalidatePath('/admin/bookings/checkout')
  revalidatePath('/admin/bookings/requests')
  revalidatePath(`/admin/bookings/requests/${input.bookingId}`)
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/billing')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${input.bookingId}`)

  if (blockTimeDeduction) {
    revalidatePath('/dashboard/purchases')
    revalidatePath('/dashboard/pricing')
    revalidatePath(`/admin/users/${booking.booking_owner_user_id}`)
    void emitBlockTimeUpdated(booking.booking_owner_user_id)
  }

  void emitBookingChanged({ bookingId: input.bookingId, userId: booking.booking_owner_user_id })
  void emitClearanceUpdated(booking.booking_owner_user_id)
  if (!input.paymentWaived) {
    void emitPaymentUpdated({ userId: booking.booking_owner_user_id, bookingId: input.bookingId })
  }
  void emitOpsChanged()
}

// ─── Cancel checkout booking ───────────────────────────────────────────────────
// Cancels a checkout booking from checkout_requested or checkout_confirmed.
// Releases schedule blocks and resets pilot_clearance_status to checkout_required
// so the pilot can submit a new checkout request.

export async function cancelCheckoutBooking(bookingId: string, reason: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  if (!reason?.trim()) throw new Error('VALIDATION: A reason is required.')

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id, booking_reference')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }

  const cancelable = ['checkout_requested', 'checkout_confirmed']
  if (!cancelable.includes(booking.status)) {
    throw new Error(`VALIDATION: Cannot cancel checkout booking with status '${booking.status}'.`)
  }

  const { error: updateErr } = await supabase
    .from('bookings')
    .update({ status: 'cancelled', checkout_lifecycle_status: 'cancelled_by_admin', admin_notes: reason, updated_at: now })
    .eq('id', bookingId)

  if (updateErr) throw new Error('Failed to cancel checkout booking.')

  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)

  // Reset clearance so the pilot can submit a new checkout request
  await supabase.from('profiles')
    .update({ pilot_clearance_status: 'checkout_required', updated_at: now })
    .eq('id', booking.booking_owner_user_id)

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         booking.status,
    new_status:         'cancelled',
    changed_by_user_id: adminId,
    note:               `Checkout booking cancelled. Reason: ${reason}`,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_cancelled',
    event_summary: `Checkout booking cancelled. Reason: ${reason}`,
    new_value:     { status: 'cancelled', checkout_lifecycle_status: 'cancelled_by_admin', reason, pilot_clearance_status: 'checkout_required' },
  })

  const [{ data: customerProfile }, { data: aircraft }] = await Promise.all([
    supabase
      .from('profiles')
      .select('email, full_name')
      .eq('id', booking.booking_owner_user_id)
      .single(),
    supabase
      .from('aircraft')
      .select('registration')
      .eq('id', booking.aircraft_id)
      .single(),
  ])

  if (customerProfile?.email) {
    try {
      await enqueueCheckoutCancelledByAdminEmail({
        bookingId,
        customerId: booking.booking_owner_user_id,
        customerName: customerProfile.full_name ?? 'Pilot',
        customerEmail: customerProfile.email,
        bookingReference: booking.booking_reference,
        reason: reason.trim(),
      })
    } catch (emailError) {
      console.error('[cancelCheckoutBooking] cancellation email enqueue failed:', emailError)
    }
  }



  revalidatePath('/admin')
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/admin/bookings/requests/${bookingId}`)

  await Promise.all([
    emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id }),
    emitClearanceUpdated(booking.booking_owner_user_id),
    emitOpsChanged(),
  ])
}

export async function markCheckoutNoShow(bookingId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id')
    .eq('id', bookingId)
    .single()
  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') throw new Error('VALIDATION: This booking is not a checkout booking.')
  if (booking.status !== 'checkout_confirmed') {
    throw new Error(`VALIDATION: No-show can only be recorded from 'checkout_confirmed'. Current: '${booking.status}'.`)
  }

  const { error: bookingErr } = await supabase
    .from('bookings')
    .update({ status: 'no_show', checkout_lifecycle_status: 'completed', updated_at: now })
    .eq('id', bookingId)
  if (bookingErr) throw new Error('Failed to mark booking as no-show.')

  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', bookingId)
    .eq('status', 'active')

  await supabase
    .from('profiles')
    .update({
      account_status: 'blocked',
      account_lock_reason: 'checkout_no_show',
      account_locked_at: now,
      account_locked_by_admin_id: adminId,
      account_unlocked_at: null,
      account_unlocked_by_admin_id: null,
      updated_at: now,
    })
    .eq('id', booking.booking_owner_user_id)

  await supabase.from('booking_status_history').insert({
    booking_id: bookingId,
    old_status: booking.status,
    new_status: 'no_show',
    changed_by_user_id: adminId,
    note: 'Admin marked checkout booking as no-show. Customer account locked.',
  })

  await supabase.from('booking_audit_events').insert({
    booking_id: bookingId,
    aircraft_id: booking.aircraft_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'checkout_no_show',
    event_summary: 'Admin marked checkout booking as no-show and locked customer account.',
    new_value: { status: 'no_show', account_status: 'blocked', account_lock_reason: 'checkout_no_show' },
  })

  revalidatePath('/admin')
  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/dashboard')

  void emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id })
  void emitClearanceUpdated(booking.booking_owner_user_id)
  void emitOpsChanged()
}

export async function unlockCheckoutNoShowLock(customerId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: profile, error: fetchErr } = await supabase
    .from('profiles')
    .select('id, account_status, account_lock_reason')
    .eq('id', customerId)
    .single()
  if (fetchErr || !profile) throw new Error('Customer profile not found.')
  if (profile.account_lock_reason !== 'checkout_no_show') {
    throw new Error('VALIDATION: Customer is not locked for checkout no-show.')
  }

  await supabase
    .from('profiles')
    .update({
      account_status: 'active',
      account_lock_reason: null,
      account_unlocked_at: now,
      account_unlocked_by_admin_id: adminId,
      updated_at: now,
    })
    .eq('id', customerId)

  revalidatePath('/admin')
  revalidatePath('/admin/customers')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/dashboard')

  void emitClearanceUpdated(customerId)
  void emitOpsChanged()
}

// ─── Admin update checkout time ────────────────────────────────────────────────
// Admin can adjust the checkout slot before confirming.
// Duration is always fixed at exactly 1 hour — only start time is accepted.
//
// Steps:
//   1. Validate booking is checkout_requested.
//   2. Check aircraft availability for new window (1h + buffers), excluding
//      this booking's own blocks.
//   3. Cancel existing schedule blocks for this booking.
//   4. Create new blocks for the updated window.
//   5. Update bookings.scheduled_start / scheduled_end.
//   6. Insert a status_history entry recording the time change.
//
// Safe ordering: availability is checked BEFORE old blocks are cancelled so
// the slot cannot be stolen between the check and the swap.

export async function adminProposeCheckoutTime(
  bookingId:         string,
  newScheduledStart: string,   // ISO 8601 UTC
  selectedDate?:     string,   // YYYY-MM-DD in Sydney
  selectedTime?:     string,   // HH:MM in Sydney
): Promise<{ proposedStart: string; proposedEnd: string }> {
  const { supabase, adminId } = await requireAdmin()
  const nowIso = new Date().toISOString()
  const CHECKOUT_DURATION_MINUTES = 120

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, scheduled_start, scheduled_end, booking_owner_user_id, booking_reference')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') throw new Error('VALIDATION: This booking is not a checkout booking.')
  if (!['checkout_requested', 'checkout_confirmed'].includes(booking.status)) {
    throw new Error(`VALIDATION: Time proposals can only be made while status is requested or confirmed. Current: '${booking.status}'.`)
  }

  const normalizedTime = selectedTime?.trim()
  const safeSelectedTime = normalizedTime && /^\d{1,2}:\d{2}$/.test(normalizedTime)
    ? `${normalizedTime.padStart(5, '0')}`
    : normalizedTime
  const derivedStartISO = selectedDate && safeSelectedTime
    ? sydneyInputToUTC(`${selectedDate}T${safeSelectedTime}`)
    : null

  const effectiveStartISO = derivedStartISO ?? newScheduledStart
  const newStart = new Date(effectiveStartISO)
  if (isNaN(newStart.getTime())) throw new Error('VALIDATION: Invalid start time.')

  const now = new Date()
  const fmtYmd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
  const fmtHm = (d: Date) =>
    `${d.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', hour12: false }).slice(-2)}:${d.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', minute: '2-digit' }).padStart(2, '0')}`
  const selectedSydDate = fmtYmd(newStart)
  const nowSydDate = todaySydneyDateKey()
  const selectedSydTime = fmtHm(newStart)
  const nowSydTime = fmtHm(now)

  if (selectedSydDate < nowSydDate) {
    throw new Error('VALIDATION: Checkout date/time must be now or in the future.')
  }
  if (selectedSydDate === nowSydDate && selectedSydTime < nowSydTime) {
    throw new Error('VALIDATION: For today, checkout time must be now or in the future.')
  }

  const newEnd       = new Date(newStart.getTime() + CHECKOUT_DURATION_MINUTES * 60 * 1000)
  const newStartISO  = newStart.toISOString()
  const newEndISO    = newEnd.toISOString()

  const { data: aircraft } = await supabase
    .from('aircraft')
    .select('registration, default_preflight_buffer_minutes, default_postflight_buffer_minutes')
    .eq('id', booking.aircraft_id)
    .single()

  const preBufMs  = (aircraft?.default_preflight_buffer_minutes  ?? 0) * 60_000
  const postBufMs = (aircraft?.default_postflight_buffer_minutes ?? 0) * 60_000
  const expandedStart = new Date(newStart.getTime() - preBufMs).toISOString()
  const expandedEnd   = new Date(newEnd.getTime()   + postBufMs).toISOString()

  const { data: overlapping } = await supabase
    .from('schedule_blocks')
    .select('id, block_type, expires_at, related_booking_id')
    .eq('aircraft_id', booking.aircraft_id)
    .eq('status', 'active')
    .lt('start_time', expandedEnd)
    .gt('end_time', expandedStart)

  const checkTime = new Date()
  const conflicts = (overlapping ?? []).filter(b => {
    if (b.related_booking_id === bookingId) return false
    if (b.block_type === 'temporary_hold' && b.expires_at != null && new Date(b.expires_at) <= checkTime) return false
    return true
  })

  if (conflicts.length > 0) {
    throw new Error(`AVAILABILITY: The proposed time overlaps with ${conflicts.length} existing block(s). Please choose a different time.`)
  }

  // Cancel any existing pending reschedule requests for this checkout
  await supabase
    .from('checkout_change_requests')
    .update({ status: 'cancelled', updated_at: nowIso })
    .eq('checkout_request_id', bookingId)
    .eq('status', 'pending')

  // Insert proposal in checkout_change_requests as admin_proposed
  const { error: proposalErr } = await supabase
    .from('checkout_change_requests')
    .insert({
      checkout_request_id:       bookingId,
      customer_id:               booking.booking_owner_user_id,
      request_type:              'reschedule',
      status:                    'pending',
      original_scheduled_start:  booking.scheduled_start,
      original_scheduled_end:    booking.scheduled_end,
      requested_scheduled_start: newStartISO,
      requested_scheduled_end:   newEndISO,
      admin_note:                'admin_proposed',
      reviewed_by:               adminId,
      created_at:                nowIso,
      updated_at:                nowIso,
    })

  if (proposalErr) {
    console.error('[adminProposeCheckoutTime] Failed to record change request:', proposalErr)
    throw new Error('Failed to record proposed checkout time.')
  }

  const fmtNew = newStart.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'short', timeStyle: 'short' })
  const fmtEnd = newEnd.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', timeStyle: 'short' })

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_time_proposed',
    event_summary: `Admin proposed a new checkout flight time: ${fmtNew} – ${fmtEnd} (Sydney time). Awaiting customer response.`,
    old_value:     { scheduled_start: booking.scheduled_start, scheduled_end: booking.scheduled_end },
    new_value:     { requested_scheduled_start: newStartISO, requested_scheduled_end: newEndISO },
  })

  // Post proposal message in verification_events (customer & admin chat)
  const { error: notifErr } = await supabase.from('verification_events').insert({
    user_id:       booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'message',
    request_kind:  'general_update',
    title:         'Checkout flight time proposed',
    body:          `OZRentAPlane has proposed a new checkout flight time: ${fmtNew} – ${fmtEnd} (Sydney time).\nPlease accept or decline this new time.`,
    is_read:       false,
    email_status:  'skipped',
  })
  if (notifErr) console.error('[adminProposeCheckoutTime] notification failed:', notifErr.message)

  const { data: customerProfile } = await supabase
    .from('profiles')
    .select('email, full_name, first_name, last_name')
    .eq('id', booking.booking_owner_user_id)
    .single()

  if (customerProfile?.email) {
    const custName =
      customerProfile.full_name?.trim() ||
      `${customerProfile.first_name || ''} ${customerProfile.last_name || ''}`.trim() ||
      'Pilot'

    void enqueueCustomerCheckoutTimeProposedEmail({
      bookingId,
      customerId: booking.booking_owner_user_id,
      customerName: custName,
      customerEmail: customerProfile.email,
      bookingReference: booking.booking_reference,
      originalTime: booking.scheduled_start
        ? new Date(booking.scheduled_start).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'short', timeStyle: 'short' })
        : null,
      proposedTime: `${fmtNew} – ${fmtEnd} (Sydney time)`,
      aircraft: aircraft?.registration ?? null,
    }).catch((err) => console.error('[adminProposeCheckoutTime] email failed:', err))
  }

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/checkout/${bookingId}`)
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/messages')

  await Promise.all([
    emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id }),
    emitChatMessage(booking.booking_owner_user_id),
    emitOpsChanged(),
  ])

  return { proposedStart: newStartISO, proposedEnd: newEndISO }
}

export async function adminWithdrawProposedCheckoutTime(
  bookingId: string,
): Promise<{ success: boolean }> {
  const { supabase, adminId } = await requireAdmin()
  const nowIso = new Date().toISOString()

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, scheduled_start, scheduled_end, booking_owner_user_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')

  const { error: cancelErr } = await supabase
    .from('checkout_change_requests')
    .update({ status: 'cancelled', updated_at: nowIso })
    .eq('checkout_request_id', bookingId)
    .eq('status', 'pending')
    .eq('admin_note', 'admin_proposed')

  if (cancelErr) throw new Error('Failed to withdraw time proposal.')

  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_time_proposal_withdrawn',
    event_summary: 'Admin withdrew the pending checkout time proposal.',
  })

  await supabase.from('verification_events').insert({
    user_id:       booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'message',
    request_kind:  'general_update',
    title:         'Time proposal withdrawn',
    body:          'OZRentAPlane has withdrawn the proposed checkout flight time. Your original flight time remains active.',
    is_read:       false,
    email_status:  'skipped',
  })

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/checkout/${bookingId}`)
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/messages')

  await Promise.all([
    emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id }),
    emitChatMessage(booking.booking_owner_user_id),
    emitOpsChanged(),
  ])

  return { success: true }
}

export async function adminDirectlyUpdateCheckoutTime(
  bookingId:         string,
  newScheduledStart: string,   // ISO 8601 UTC
  selectedDate?:     string,   // YYYY-MM-DD in Sydney
  selectedTime?:     string,   // HH:MM in Sydney
): Promise<{ newStart: string; newEnd: string }> {
  const { supabase, adminId } = await requireAdmin()
  const nowIso = new Date().toISOString()

  // 1. Fetch booking
  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('id, status, booking_type, aircraft_id, scheduled_start, scheduled_end, booking_owner_user_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') throw new Error('Only checkout bookings can be rescheduled here.')
  if (['completed', 'cancelled'].includes(booking.status)) {
    throw new Error('Cannot change time for a completed or cancelled checkout.')
  }

  // 2. Validate start and 2-hour checkout end
  const newStart = new Date(newScheduledStart)
  if (isNaN(newStart.getTime())) throw new Error('Invalid scheduled start time.')
  const newEnd = new Date(newStart.getTime() + 2 * 60 * 60 * 1000)
  const newStartISO = newStart.toISOString()
  const newEndISO = newEnd.toISOString()
  // 3. Availability check
  const { data: aircraft } = await supabase
    .from('aircraft')
    .select('default_preflight_buffer_minutes, default_postflight_buffer_minutes')
    .eq('id', booking.aircraft_id)
    .single()

  const preBufMs  = (aircraft?.default_preflight_buffer_minutes  ?? 0) * 60_000
  const postBufMs = (aircraft?.default_postflight_buffer_minutes ?? 0) * 60_000
  const expandedStart = new Date(newStart.getTime() - preBufMs).toISOString()
  const expandedEnd   = new Date(newEnd.getTime()   + postBufMs).toISOString()

  const { data: overlapping } = await supabase
    .from('schedule_blocks')
    .select('id, block_type, expires_at, related_booking_id')
    .eq('aircraft_id', booking.aircraft_id)
    .eq('status', 'active')
    .lt('start_time', expandedEnd)
    .gt('end_time', expandedStart)

  const checkTime = new Date()
  const conflicts = (overlapping ?? []).filter(b => {
    if (b.related_booking_id === bookingId) return false
    if (b.block_type === 'temporary_hold' && b.expires_at != null && new Date(b.expires_at) <= checkTime) return false
    return true
  })

  if (conflicts.length > 0) {
    throw new Error(`AVAILABILITY: The selected time overlaps with ${conflicts.length} existing schedule block(s). Please choose a different time.`)
  }

  // 4. Update bookings row directly
  const { error: updateErr } = await supabase
    .from('bookings')
    .update({
      scheduled_start: newStartISO,
      scheduled_end:   newEndISO,
      updated_at:      nowIso,
    })
    .eq('id', bookingId)

  if (updateErr) {
    console.error('[adminDirectlyUpdateCheckoutTime] bookings update failed:', updateErr)
    throw new Error('Failed to update checkout time.')
  }

  // 5. Replace schedule block
  const { error: blockDelErr } = await supabase
    .from('schedule_blocks')
    .delete()
    .eq('booking_id', bookingId)
    .eq('block_type', 'booking')

  if (blockDelErr) {
    console.error('[adminDirectlyUpdateCheckoutTime] block delete failed:', blockDelErr)
  }

  const { error: blockInsErr } = await supabase
    .from('schedule_blocks')
    .insert({
      aircraft_id:   booking.aircraft_id,
      booking_id:    bookingId,
      user_id:       booking.booking_owner_user_id,
      block_type:    'booking',
      start_time:    newStartISO,
      end_time:      newEndISO,
      activity_type: 'checkout',
      label:         'Checkout Booking',
      status:        'active',
    })

  if (blockInsErr) {
    console.error('[adminDirectlyUpdateCheckoutTime] block insert failed:', blockInsErr)
  }

  // 6. If there was a pending proposal or reschedule request, mark it approved
  await supabase
    .from('checkout_change_requests')
    .update({
      status: 'approved',
      admin_note: 'direct_admin_update',
      reviewed_by: adminId,
      updated_at: nowIso,
    })
    .eq('checkout_request_id', bookingId)
    .eq('status', 'pending')

  const fmtNew = newStart.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'short', timeStyle: 'short' })
  const fmtEnd = newEnd.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', timeStyle: 'short' })

  // 7. Audit log
  await supabase.from('booking_audit_events').insert({
    booking_id:    bookingId,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'checkout_time_updated_directly_by_admin',
    event_summary: `Admin directly updated checkout flight time to ${fmtNew} – ${fmtEnd} (Sydney time) after agreeing with customer.`,
    old_value:     { scheduled_start: booking.scheduled_start, scheduled_end: booking.scheduled_end },
    new_value:     { scheduled_start: newStartISO, scheduled_end: newEndISO },
  })

  // 8. Notification message in chat
  await supabase.from('verification_events').insert({
    user_id:       booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'message',
    request_kind:  'general_update',
    title:         'Checkout flight time updated',
    body:          `Your checkout flight time has been updated to: ${fmtNew} – ${fmtEnd} (Sydney time).`,
    is_read:       false,
    email_status:  'skipped',
  })

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/checkout/${bookingId}`)
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/messages')

  await Promise.all([
    emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id }),
    emitChatMessage(booking.booking_owner_user_id),
    emitOpsChanged(),
  ])

  return { newStart: newStartISO, newEnd: newEndISO }
}

export async function adminUpdateCheckoutTime(
  bookingId:         string,
  newScheduledStart: string,   // ISO 8601 UTC
  selectedDate?:     string,   // YYYY-MM-DD in Sydney
  selectedTime?:     string,   // HH:MM in Sydney
): Promise<{ newStart: string; newEnd: string }> {
  // Alias to adminProposeCheckoutTime
  const res = await adminProposeCheckoutTime(bookingId, newScheduledStart, selectedDate, selectedTime)
  return { newStart: res.proposedStart, newEnd: res.proposedEnd }
}

type ManualCheckoutLogMode = 'skip' | 'existing' | 'create_new'

type ManualCheckoutCompletionInput = {
  bookingId: string
  completionDate: string
  outcome: 'cleared_to_fly'
  logMode: ManualCheckoutLogMode
  existingLogId?: string
  newLog?: {
    picName: string
    picArn?: string | null
    readings: AircraftReadings
    notes?: string | null
  }
  adminNote?: string | null
}

export async function manuallyCompleteCheckout(input: ManualCheckoutCompletionInput): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  if (!input.bookingId) throw new Error('VALIDATION: Checkout booking is required.')
  if (!input.completionDate?.trim()) throw new Error('VALIDATION: Manual completion date is required.')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.completionDate)) throw new Error('VALIDATION: Completion date must be a valid date.')
  if (input.outcome !== 'cleared_to_fly') throw new Error('VALIDATION: Manual completion outcome must be cleared_to_fly.')
  if (!['skip', 'existing', 'create_new'].includes(input.logMode)) throw new Error('VALIDATION: Invalid aircraft log option.')

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('id, status, booking_type, aircraft_id, booking_owner_user_id, scheduled_start, scheduled_end')
    .eq('id', input.bookingId)
    .single()
  if (fetchErr || !booking) throw new Error('Checkout booking not found.')
  if (booking.booking_type !== 'checkout') throw new Error('VALIDATION: This booking is not a checkout booking.')

  const allowedStatuses = ['checkout_requested', 'checkout_confirmed', 'checkout_completed_under_review']
  if (!allowedStatuses.includes(booking.status)) {
    throw new Error(`VALIDATION: Manual completion is not allowed from status '${booking.status}'.`)
  }

  let linkedLogId: string | null = null
  let createdNewLog = false

  if (input.logMode === 'existing') {
    if (!input.existingLogId) throw new Error('VALIDATION: Existing aircraft log is required.')
    const { data: existingLog, error: existingErr } = await supabase
      .from('aircraft_flight_logs')
      .select('id, aircraft_id')
      .eq('id', input.existingLogId)
      .maybeSingle()
    if (existingErr || !existingLog) throw new Error('VALIDATION: Selected aircraft log was not found.')
    if (existingLog.aircraft_id !== booking.aircraft_id) {
      throw new Error('VALIDATION: Selected aircraft log belongs to a different aircraft.')
    }
    linkedLogId = existingLog.id
  }

  if (input.logMode === 'create_new') {
    if (!input.newLog) throw new Error('VALIDATION: New aircraft log details are required.')
    if (!input.newLog.picName?.trim()) throw new Error('VALIDATION: PIC name is required.')
    validateAircraftReadings(input.newLog.readings)

    const created = await upsertAircraftFlightLogRecord({
      aircraft_id: booking.aircraft_id,
      flight_date: input.completionDate,
      pic_user_id: booking.booking_owner_user_id,
      pic_name: input.newLog.picName.trim(),
      pic_arn: input.newLog.picArn?.trim() || null,
      readings: {
        ...input.newLog.readings,
        notes: input.newLog.notes?.trim() || input.newLog.readings.notes || null,
      },
      related_booking_id: booking.id,
      source: 'checkout_completion',
      review_status: 'admin_confirmed',
      created_by: adminId,
      updated_by: adminId,
    })
    linkedLogId = created.row.id
    createdNewLog = true
  }

  if (input.logMode === 'existing' && linkedLogId) {
    const { error: linkErr } = await supabase
      .from('aircraft_flight_logs')
      .update({ related_booking_id: booking.id, updated_by: adminId, updated_at: now })
      .eq('id', linkedLogId)
    if (linkErr) throw new Error(`Failed to link existing aircraft log. ${linkErr.message}`)
  }

  const { error: bookingUpdateErr } = await supabase
    .from('bookings')
    .update({
      status: 'completed',
      checkout_lifecycle_status: 'completed',
      scheduled_start: `${input.completionDate}T00:00:00.000Z`,
      scheduled_end: `${input.completionDate}T01:00:00.000Z`,
      updated_at: now,
      admin_notes: input.adminNote?.trim() || null,
    })
    .eq('id', booking.id)
  if (bookingUpdateErr) throw new Error('Failed to manually complete checkout booking.')

  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', booking.id)
    .eq('status', 'active')

  const { error: profileErr } = await supabase
    .from('profiles')
    .update({ pilot_clearance_status: 'cleared_to_fly', updated_at: now })
    .eq('id', booking.booking_owner_user_id)
  if (profileErr) throw new Error('Failed to update customer clearance status.')

  const modeSummary =
    input.logMode === 'skip'
      ? 'skipped aircraft log creation'
      : input.logMode === 'existing'
      ? `linked existing aircraft log ${linkedLogId}`
      : `created and linked new aircraft log ${linkedLogId}`

  await supabase.from('booking_status_history').insert({
    booking_id: booking.id,
    old_status: booking.status,
    new_status: 'completed',
    changed_by_user_id: adminId,
    note: `Manual checkout completion submitted. completion_date=${input.completionDate}; outcome=cleared_to_fly; log_mode=${input.logMode}; ${modeSummary}.`,
  })

  await supabase.from('booking_audit_events').insert([
    {
      booking_id: booking.id,
      aircraft_id: booking.aircraft_id,
      actor_user_id: adminId,
      actor_role: 'admin',
      event_type: 'checkout_manual_completion_started',
      event_summary: `Admin initiated manual checkout completion (${input.logMode}).`,
      new_value: {
        completion_date: input.completionDate,
        outcome: 'cleared_to_fly',
        log_mode: input.logMode,
      },
    },
    {
      booking_id: booking.id,
      aircraft_id: booking.aircraft_id,
      actor_user_id: adminId,
      actor_role: 'admin',
      event_type: 'checkout_manual_completion_submitted',
      event_summary: `Checkout manually completed by admin: cleared_to_fly; ${modeSummary}.`,
      new_value: {
        completion_date: input.completionDate,
        outcome: 'cleared_to_fly',
        pilot_clearance_status: 'cleared_to_fly',
        booking_status: 'completed',
        log_mode: input.logMode,
        linked_aircraft_log_id: linkedLogId,
        created_new_log: createdNewLog,
        invoice_created: false,
        payment_required: false,
      },
    },
  ])

  await supabase.from('verification_events').insert({
    user_id: booking.booking_owner_user_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'approved',
    request_kind: 'booking_update',
    request_id: booking.id,
    title: 'Checkout manually completed',
    body: 'Your checkout has been manually completed and you are now clear to fly.',
    is_read: false,
    email_status: 'skipped',
  })

  revalidatePath('/admin/bookings/checkout')
  revalidatePath(`/admin/bookings/requests/${booking.id}`)
  revalidatePath(`/dashboard/bookings/${booking.id}`)

  void emitBookingChanged({ bookingId: booking.id, userId: booking.booking_owner_user_id })
  void emitClearanceUpdated(booking.booking_owner_user_id)
  void emitOpsChanged()
}

// ─── Cancellation request review ──────────────────────────────────────────────

type CancellationRequestRow = {
  id:                 string
  booking_id:         string
  user_id:            string
  booking_start_time: string
  is_within_24_hours: boolean
  customer_message:   string | null
  status:             string
  bookings: {
    status:             string
    booking_type:       string
    aircraft_id:        string
    booking_reference:  string | null
    estimated_amount:   number | null
    estimated_hours:    number | null
    booking_owner_user_id: string
  } | null
}

/**
 * Admin approves a late cancellation and waives the cancellation charge.
 * Booking → cancelled, schedule blocks released, request → approved_waived.
 */
export async function adminApproveCancellationWaived(
  cancellationRequestId: string,
  adminNote: string | null,
): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  // Fetch request + joined booking
  const { data: req, error: fetchErr } = await supabase
    .from('booking_cancellation_requests')
    .select(`
      id, booking_id, user_id, booking_start_time, is_within_24_hours, customer_message, status,
      bookings ( status, booking_type, aircraft_id, booking_reference, estimated_amount, estimated_hours, booking_owner_user_id )
    `)
    .eq('id', cancellationRequestId)
    .single()

  if (fetchErr || !req) throw new Error('Cancellation request not found.')
  const r = req as unknown as CancellationRequestRow
  if (r.status !== 'pending') {
    throw new Error(`VALIDATION: Request is already resolved (status: ${r.status}).`)
  }
  const booking = r.bookings
  if (!booking) throw new Error('Booking data missing from cancellation request.')

  const oldBookingStatus = booking.status
  const isCheckout = booking.booking_type === 'checkout'

  // Cancel the booking
  const { error: bookingErr } = await supabase
    .from('bookings')
    .update({
      status:                'cancelled',
      cancellation_category: 'customer',
      ...(isCheckout
        ? {
            checkout_lifecycle_status: 'cancelled_by_customer',
            cancellation_reason: 'Late checkout cancellation approved — charge waived.',
          }
        : {}),
      updated_at:            now,
    })
    .eq('id', r.booking_id)

  if (bookingErr) throw new Error('Failed to cancel booking.')

  // Release schedule blocks
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', r.booking_id)

  if (isCheckout) {
    await supabase
      .from('checkout_change_requests')
      .update({
        status: 'approved',
        admin_note: adminNote?.trim() || 'Late cancel approved — charge waived.',
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('checkout_request_id', r.booking_id)
      .eq('request_type', 'cancel')
      .eq('status', 'pending')

    await supabase
      .from('checkout_change_requests')
      .update({
        status: 'cancelled',
        admin_note: 'Superseded by approved late cancellation.',
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('checkout_request_id', r.booking_id)
      .eq('request_type', 'reschedule')
      .eq('status', 'pending')

    await supabase
      .from('profiles')
      .update({ pilot_clearance_status: 'checkout_required', updated_at: now })
      .eq('id', booking.booking_owner_user_id)
  }

  // Update the cancellation request
  await supabase
    .from('booking_cancellation_requests')
    .update({
      status:      'approved_waived',
      admin_note:  adminNote?.trim() || null,
      decided_by:  adminId,
      decided_at:  now,
      updated_at:  now,
    })
    .eq('id', cancellationRequestId)

  const historyNote = adminNote?.trim()
    ? `Booking cancelled. Cancellation charge waived. Admin note: ${adminNote.trim()}`
    : 'Booking cancelled. Cancellation charge waived by admin.'

  await supabase.from('booking_status_history').insert({
    booking_id:         r.booking_id,
    old_status:         oldBookingStatus,
    new_status:         'cancelled',
    changed_by_user_id: adminId,
    note:               historyNote,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    r.booking_id,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'cancellation_approved_waived',
    event_summary: 'Admin approved cancellation and waived charge.',
    new_value:     { status: 'cancelled', charge: 'waived', admin_note: adminNote },
  })

  // Notify customer
  const { data: notifyData } = await supabase
    .from('bookings')
    .select('booking_reference, profiles:booking_owner_user_id ( full_name, email )')
    .eq('id', r.booking_id)
    .single()

  if (notifyData) {
    const prof  = Array.isArray(notifyData.profiles) ? notifyData.profiles[0] : notifyData.profiles
    const email = (prof as { email?: string | null } | null)?.email
    if (email) {
      notifyBookingCancelled({
        customerEmail: email,
        customerName:  (prof as { full_name?: string | null } | null)?.full_name ?? 'Pilot',
        ref:           notifyData.booking_reference ?? r.booking_id.slice(0, 8).toUpperCase(),
        reason:        'Your cancellation request has been approved. No cancellation charge applies.',
        bookingId:     r.booking_id,
      }).catch(e => console.error('[adminApproveCancellationWaived] notification error:', e))
    }
  }

  revalidatePath('/admin')
  revalidatePath('/admin/bookings/cancellations')
  revalidatePath(`/admin/bookings/requests/${r.booking_id}`)
  revalidatePath(`/dashboard/bookings/${r.booking_id}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard/checkout')
  revalidatePath('/admin/checkouts/cancelled')

  void emitBookingChanged({ bookingId: r.booking_id, userId: booking.booking_owner_user_id })
  if (isCheckout) void emitClearanceUpdated(booking.booking_owner_user_id)
  void emitOpsChanged()
}

function isMissingReviewedByColumnError(error: { message?: string; code?: string; details?: string } | null): boolean {
  const text = `${error?.message ?? ''} ${error?.details ?? ''}`.toLowerCase()
  return text.includes('reviewed_by') && text.includes('does not exist')
}

/** Fallback when DB is missing booking_bank_transfer_submissions.reviewed_by (migration 112). */
async function approveStandardBankTransferWithoutReviewedBy(
  adminId: string,
  submissionId: string,
  bookingId: string,
): Promise<void> {
  const admin = createAdminClient()
  const now = new Date().toISOString()

  const { data: sub, error: subErr } = await admin
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, booking_id, customer_id, status, submitted_at, created_at')
    .eq('id', submissionId)
    .single()

  if (subErr || !sub) throw new Error(subErr?.message || 'Submission not found.')
  if (sub.booking_id !== bookingId) throw new Error('Submission does not belong to this booking.')
  if (sub.status !== 'pending_review') throw new Error(`Submission is not pending review: ${sub.status}`)

  const { data: invoice, error: invErr } = await admin
    .from('booking_invoices')
    .select('id, status, subtotal_cents, advance_applied_cents')
    .eq('id', sub.invoice_id)
    .single()

  if (invErr || !invoice) throw new Error(invErr?.message || 'Invoice not found.')
  if (!['payment_required', 'bank_transfer_pending_review'].includes(invoice.status)) {
    throw new Error(`Invoice is not awaiting payment review: ${invoice.status}`)
  }

  const amountCents = (invoice.subtotal_cents ?? 0) - (invoice.advance_applied_cents ?? 0)

  const { error: subUpdateErr } = await admin
    .from('booking_bank_transfer_submissions')
    .update({ status: 'approved', reviewed_at: now, updated_at: now })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
  if (subUpdateErr) throw new Error(subUpdateErr.message)

  const { error: invUpdateErr } = await admin
    .from('booking_invoices')
    .update({
      status: 'paid',
      payment_method: 'bank_transfer',
      total_paid_cents: amountCents,
      paid_at: now,
      updated_at: now,
    })
    .eq('id', sub.invoice_id)
  if (invUpdateErr) throw new Error(invUpdateErr.message)

  const { error: ledgerErr } = await admin.from('customer_payment_ledger').insert({
    customer_id: sub.customer_id,
    booking_id: sub.booking_id,
    invoice_id: sub.invoice_id,
    invoice_source_type: 'booking',
    amount_cents: amountCents,
    entry_type: 'bank_transfer',
    payment_method: 'bank_transfer',
    note: 'Bank transfer approved by admin',
    created_by: adminId,
  })
  if (ledgerErr) throw new Error(ledgerErr.message)

  const { error: bookingErr } = await admin
    .from('bookings')
    .update({ status: 'completed', updated_at: now })
    .eq('id', sub.booking_id)
  if (bookingErr) throw new Error(bookingErr.message)

  await admin
    .from('schedule_blocks')
    .update({ status: 'cancelled', updated_at: now })
    .eq('related_booking_id', sub.booking_id)
    .eq('status', 'active')
}

async function rejectStandardBankTransferWithoutReviewedBy(
  submissionId: string,
  bookingId: string,
  adminNote: string,
): Promise<void> {
  const admin = createAdminClient()
  const now = new Date().toISOString()

  const { data: sub, error: subErr } = await admin
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, booking_id, status')
    .eq('id', submissionId)
    .single()

  if (subErr || !sub) throw new Error(subErr?.message || 'Submission not found.')
  if (sub.booking_id !== bookingId) throw new Error('Submission does not belong to this booking.')
  if (sub.status !== 'pending_review') {
    throw new Error(`Submission not found or not in pending_review state: ${submissionId}`)
  }

  const { error: subUpdateErr } = await admin
    .from('booking_bank_transfer_submissions')
    .update({
      status: 'rejected',
      admin_note: adminNote,
      reviewed_at: now,
      updated_at: now,
    })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
  if (subUpdateErr) throw new Error(subUpdateErr.message)

  const { error: invUpdateErr } = await admin
    .from('booking_invoices')
    .update({
      status: 'payment_required',
      paid_at: null,
      updated_at: now,
    })
    .eq('id', sub.invoice_id)
    .in('status', ['payment_required', 'bank_transfer_pending_review'])
  if (invUpdateErr) throw new Error(invUpdateErr.message)

  // Also update block-time flight invoices if applicable
  await admin
    .from('invoices')
    .update({
      status: 'awaiting',
      payment_method: null,
      updated_at: now,
    })
    .eq('booking_id', bookingId)
    .eq('billing_mode', 'block_time')
    .in('status', ['bank_transfer_pending_review'])
}

// ─── Confirm standard bank transfer ───────────────────────────────────────────
export async function adminConfirmStandardBankTransfer(submissionId: string, bookingId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  const { data: subData } = await supabase
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, customer_id, booking_id')
    .eq('id', submissionId)
    .single()

  const { data: blockTimeInvoice } = subData?.invoice_id
    ? await supabase
        .from('invoices')
        .select('id, total, status, invoice_number, is_block_time_overage')
        .eq('id', subData.invoice_id)
        .maybeSingle()
    : { data: null }

  if (blockTimeInvoice) {
    const now = new Date().toISOString()
    const { error: subErr } = await supabase
      .from('booking_bank_transfer_submissions')
      .update({
        status: 'approved',
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('id', submissionId)

    if (subErr) {
      // Fallback if reviewed_by column missing
      await supabase
        .from('booking_bank_transfer_submissions')
        .update({
          status: 'approved',
          reviewed_at: now,
          updated_at: now,
        })
        .eq('id', submissionId)
    }

    // Settle ALL pending block-time invoices (both overage and landing fee) for this booking
    const { data: btInvoicesToPay } = await supabase
      .from('invoices')
      .select('id, total, is_block_time_overage')
      .eq('booking_id', bookingId)
      .eq('billing_mode', 'block_time')
      .in('status', ['awaiting', 'bank_transfer_pending_review'])

    const invoicesToSettle = btInvoicesToPay && btInvoicesToPay.length > 0 ? btInvoicesToPay : [blockTimeInvoice]

    for (const inv of invoicesToSettle) {
      await supabase
        .from('invoices')
        .update({
          status: 'paid',
          payment_method: 'bank_transfer',
          paid_at: now,
        })
        .eq('id', inv.id)

      const amountCents = Math.round(Number(inv.total) * 100)
      await supabase
        .from('customer_payment_ledger')
        .insert({
          customer_id: subData!.customer_id,
          booking_id: bookingId,
          invoice_id: inv.id,
          invoice_source_type: 'block_time',
          amount_cents: amountCents,
          entry_type: 'bank_transfer',
          payment_method: 'bank_transfer',
          note: `Bank transfer approved by admin (${inv.is_block_time_overage ? 'overage' : 'landing fee'})`,
          created_by: adminId,
        })
    }

    const { data: remainingAwaiting } = await supabase
      .from('invoices')
      .select('id')
      .eq('booking_id', bookingId)
      .in('status', ['awaiting', 'bank_transfer_pending_review'])

    if (!remainingAwaiting || remainingAwaiting.length === 0) {
      await supabase
        .from('bookings')
        .update({ status: 'completed', updated_at: now })
        .eq('id', bookingId)

      await supabase
        .from('schedule_blocks')
        .update({ status: 'cancelled' })
        .eq('related_booking_id', bookingId)
        .eq('status', 'active')
    }
  } else {
    const { error } = await supabase.rpc('approve_standard_bank_transfer_atomic', {
      p_submission_id: submissionId,
    })
    if (error) {
      if (isMissingReviewedByColumnError(error)) {
        console.warn(
          '[adminConfirmStandardBankTransfer] reviewed_by column missing — using fallback. Apply fix-reviewed-by-column.sql / migration 112.',
          { message: error.message, code: error.code },
        )
        try {
          await approveStandardBankTransferWithoutReviewedBy(adminId, submissionId, bookingId)
        } catch (fallbackError: any) {
          console.error('[adminConfirmStandardBankTransfer] fallback failed:', fallbackError)
          throw new Error(fallbackError?.message || 'Failed to confirm payment.')
        }
      } else {
        console.error('[adminConfirmStandardBankTransfer] RPC failed:', error)
        throw new Error(error.message || 'Failed to confirm payment.')
      }
    }
  }

  let pdfResult: any = null
  if (!blockTimeInvoice && subData?.invoice_id) {
    try {
      pdfResult = await generateStandardBookingInvoicePdf({ supabase, invoiceId: subData.invoice_id })
    } catch (pdfErr) {
      console.error('[adminConfirmStandardBankTransfer] standard invoice PDF generation failed:', pdfErr)
    }
  } else if (blockTimeInvoice) {
    try {
      const { data: invRow } = await supabase
        .from('invoices')
        .select('id, invoice_number, user_id, booking_id, total, subtotal, gst_amount, paid_at, created_at, billing_mode, is_block_time_overage')
        .eq('id', blockTimeInvoice.id)
        .single()
      const { data: lineItems } = await supabase
        .from('invoice_line_items')
        .select('description, quantity, unit_price, amount')
        .eq('invoice_id', blockTimeInvoice.id)
        .order('display_order', { ascending: true })
      const { data: bRow } = await supabase
        .from('bookings')
        .select('booking_reference, scheduled_start, aircraft(registration, aircraft_type)')
        .eq('id', bookingId)
        .maybeSingle()
      const { data: pilotProf } = await supabase
        .from('profiles')
        .select('full_name, email, phone_country_code, phone_number')
        .eq('id', subData!.customer_id)
        .maybeSingle()

      if (invRow) {
        const { generateInvoicePdf } = await import('@/lib/invoices/pdf')
        const { storeInvoicePdf } = await import('@/lib/invoices/pdf-storage')
        const aircraftData = Array.isArray(bRow?.aircraft) ? bRow.aircraft[0] : bRow?.aircraft
        const pdfBuffer = await generateInvoicePdf({
          invoiceNumber: invRow.invoice_number,
          documentKind: 'tax_invoice',
          statusLabel: 'PAID',
          createdAt: invRow.created_at,
          dueAt: invRow.paid_at || new Date().toISOString(),
          paidAt: invRow.paid_at || new Date().toISOString(),
          paymentMethodLabel: 'Direct Deposit (Bank Transfer)',
          billingModeLabel: 'Block Time',
          bookingRefLabel: bRow?.booking_reference,
          flightDate: bRow?.scheduled_start ?? null,
          billToName: pilotProf?.full_name || 'Pilot',
          billToEmail: pilotProf?.email || '—',
          billToPhone: pilotProf?.phone_number || null,
          lineItems: (lineItems ?? []).map(li => ({
            description: li.description,
            quantity: Number(li.quantity),
            unitPrice: Number(li.unit_price),
            amount: Number(li.amount),
          })),
          subtotal: Number(invRow.subtotal),
          gstAmount: Number(invRow.gst_amount),
          total: Number(invRow.total),
          amountPaid: Number(invRow.total),
          footerNote: 'All prices include GST. Payment confirmed. Flight hours deducted from block time package.',
          flightMetrics: {
            aircraftRegistration: aircraftData?.registration || 'VH-KZG',
            aircraftModel: aircraftData?.aircraft_type || 'Cessna 172N',
          },
        })
        pdfResult = await storeInvoicePdf({
          supabase,
          table: 'invoices',
          rowId: invRow.id,
          userId: invRow.user_id,
          invoiceNumber: invRow.invoice_number,
          pdfBuffer,
        })
      }
    } catch (pdfErr) {
      console.error('[adminConfirmStandardBankTransfer] block time PDF regeneration failed:', pdfErr)
    }
  }

  const { data: sub } = await supabase
    .from('booking_bank_transfer_submissions')
    .select('customer_id')
    .eq('id', submissionId)
    .single()

  if (sub) {
    await supabase.from('verification_events').insert({
      user_id:      sub.customer_id,
      actor_role:   'admin',
      event_type:   'approved',
      title:        'Bank transfer confirmed — booking complete',
      body:         'Your bank transfer payment has been confirmed. Your booking is now complete.',
      is_read:      false,
      email_status: 'pending',
    })

    const [{ data: profileForPaymentEmail }, { data: bookingRecord }, { data: stdInvoiceRecord }] = await Promise.all([
      supabase
        .from('profiles')
        .select('email, full_name')
        .eq('id', sub.customer_id)
        .single(),
      supabase
        .from('bookings')
        .select('booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)')
        .eq('id', bookingId)
        .maybeSingle(),
      subData?.invoice_id && !blockTimeInvoice
        ? supabase
            .from('booking_invoices')
            .select('invoice_number, subtotal_cents, total_paid_cents, pdf_url')
            .eq('id', subData.invoice_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    if (profileForPaymentEmail?.email) {
      const aircraftData = Array.isArray(bookingRecord?.aircraft)
        ? bookingRecord.aircraft[0]
        : bookingRecord?.aircraft
      const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N'
      const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
      const aircraftLabel = aircraftData?.registration
        ? `${cleanType} (${aircraftData.registration})`
        : 'Cessna 172N (VH-KZG)'

      const flightDateFormatted = bookingRecord?.scheduled_start
        ? new Date(bookingRecord.scheduled_start).toLocaleDateString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'full',
          })
        : null

      const amountFormatted = blockTimeInvoice
        ? `$${Number(blockTimeInvoice.total).toFixed(2)} AUD`
        : stdInvoiceRecord?.total_paid_cents
        ? `$${(stdInvoiceRecord.total_paid_cents / 100).toFixed(2)} AUD`
        : stdInvoiceRecord?.subtotal_cents
        ? `$${(stdInvoiceRecord.subtotal_cents / 100).toFixed(2)} AUD`
        : 'Confirmed'

      const invoiceNum = blockTimeInvoice?.invoice_number ?? stdInvoiceRecord?.invoice_number ?? null
      const pdfUrl = pdfResult?.pdfUrl ?? stdInvoiceRecord?.pdf_url ?? null

      const template = flightPaymentSettledEmail({
        bookingId,
        bookingReference: bookingRecord?.booking_reference ?? null,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountPaid: amountFormatted,
        paymentMethod: 'bank_transfer',
        invoiceNumber: invoiceNum,
        pdfUrl: pdfUrl,
        message: 'Your bank transfer payment has been confirmed by our operations team. Your flight booking is now complete.',
      })

      // The billing write is the source of truth; email delivery can continue
      // in the background so the admin does not sit on the spinner waiting for
      // an external API round-trip.
      void sendEmail({
        to: profileForPaymentEmail.email,
        subject: template.subject,
        html: template.html,
        eventType: 'post_flight_payment_received',
        entityType: 'booking',
        entityId: bookingId,
        attachments: pdfResult ? [pdfResult.attachment] : undefined,
      }).catch((emailError) => console.error('[adminConfirmStandardBankTransfer] email failed:', emailError))
    }
  }

  await supabase.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         'payment_pending',
    new_status:         'completed',
    changed_by_user_id: adminId,
    note:               'Admin confirmed bank transfer payment. Booking completed.',
  })

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/admin/bookings/payments')

  if (sub) {
    void emitPaymentUpdated({ userId: sub.customer_id, bookingId })
    void emitBookingChanged({ bookingId, userId: sub.customer_id })
  }
  void emitOpsChanged()
}

// ─── Reject standard bank transfer ────────────────────────────────────────────
export async function adminRejectStandardBankTransfer(
  submissionId: string,
  bookingId: string,
  adminNote: string,
): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  if (!adminNote?.trim()) throw new Error('A rejection note is required.')

  const { data: subData } = await supabase
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, customer_id, booking_id')
    .eq('id', submissionId)
    .single()

  const { data: blockTimeInvoice } = subData?.invoice_id
    ? await supabase
        .from('invoices')
        .select('id, total, status, invoice_number')
        .eq('id', subData.invoice_id)
        .maybeSingle()
    : { data: null }

  if (blockTimeInvoice) {
    const now = new Date().toISOString()
    const { error: subErr } = await supabase
      .from('booking_bank_transfer_submissions')
      .update({
        status: 'rejected',
        admin_note: adminNote.trim(),
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('id', submissionId)

    if (subErr) {
      await supabase
        .from('booking_bank_transfer_submissions')
        .update({
          status: 'rejected',
          admin_note: adminNote.trim(),
          reviewed_at: now,
          updated_at: now,
        })
        .eq('id', submissionId)
    }
  } else {
    const { error } = await supabase.rpc('reject_standard_bank_transfer_atomic', {
      p_submission_id: submissionId,
      p_admin_note:    adminNote,
    })
    if (error) {
      if (isMissingReviewedByColumnError(error)) {
        console.warn(
          '[adminRejectStandardBankTransfer] reviewed_by column missing — using fallback. Apply fix-reviewed-by-column.sql / migration 112.',
          { message: error.message, code: error.code },
        )
        try {
          await rejectStandardBankTransferWithoutReviewedBy(submissionId, bookingId, adminNote.trim())
        } catch (fallbackError: any) {
          console.error('[adminRejectStandardBankTransfer] fallback failed:', fallbackError)
          throw new Error(fallbackError?.message || 'Failed to reject payment.')
        }
      } else {
        console.error('[adminRejectStandardBankTransfer] RPC failed:', error)
        throw new Error(error.message || 'Failed to reject payment.')
      }
    }
  }

  const { data: sub } = await supabase
    .from('booking_bank_transfer_submissions')
    .select('customer_id')
    .eq('id', submissionId)
    .single()

  if (sub) {
    await supabase.from('verification_events').insert({
      user_id:      sub.customer_id,
      actor_role:   'admin',
      event_type:   'document_rejected',
      title:        'Bank transfer proof rejected',
      body:         `Your bank transfer proof was rejected. Note: ${adminNote}. Please upload a new receipt or contact support.`,
      is_read:      false,
      email_status: 'pending',
    })

    const [{ data: profile }, { data: bookingRecord }, { data: stdInvoiceRecord }] = await Promise.all([
      supabase
        .from('profiles')
        .select('email, full_name')
        .eq('id', sub.customer_id)
        .single(),
      supabase
        .from('bookings')
        .select('booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)')
        .eq('id', bookingId)
        .maybeSingle(),
      subData?.invoice_id && !blockTimeInvoice
        ? supabase
            .from('booking_invoices')
            .select('invoice_number')
            .eq('id', subData.invoice_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    if (profile?.email) {
      const aircraftData = Array.isArray(bookingRecord?.aircraft)
        ? bookingRecord.aircraft[0]
        : bookingRecord?.aircraft
      const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N'
      const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
      const aircraftLabel = aircraftData?.registration
        ? `${cleanType} (${aircraftData.registration})`
        : 'Cessna 172N (VH-KZG)'

      const flightDateFormatted = bookingRecord?.scheduled_start
        ? new Date(bookingRecord.scheduled_start).toLocaleDateString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'full',
          })
        : null

      const template = bankTransferProofRejectedEmail({
        bookingId,
        bookingReference: bookingRecord?.booking_reference ?? null,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        invoiceNumber: blockTimeInvoice?.invoice_number ?? stdInvoiceRecord?.invoice_number ?? null,
        rejectionReason: adminNote.trim(),
      })

      await sendEmail({
        to: profile.email,
        subject: template.subject,
        html: template.html,
        eventType: 'bank_transfer_rejected',
        entityType: 'payment',
        entityId: bookingId,
      }).catch((error) => console.error('[adminRejectStandardBankTransfer] email failed:', error))
    }
  }

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/admin/bookings/payments')

  if (sub) {
    void emitPaymentUpdated({ userId: sub.customer_id, bookingId })
    void emitBookingChanged({ bookingId, userId: sub.customer_id })
  }
  void emitOpsChanged()
}

// ─── Finalise standard booking invoice ────────────────────────────────────────
export async function finaliseStandardBookingInvoice(input: {
  bookingId: string
  ratePerHour: number
  landingCharges?: AdminLandingCharge[]
  adminNotes?: string
  readings: TotalOnlyReadings
  submissionMode?: 'send_invoice' | 'mark_paid' | 'waived'
  // How the money was received when submissionMode is 'mark_paid' (ledger
  // reconciliation only — never credit-bearing). Ignored for other modes.
  manualPaymentMethod?: ManualSettlementMethod
  waiverReason?: string
  minimumVdoDecision?: MinimumVdoDecision
  // Dollar discount (in cents) the admin gives off what the customer pays.
  // PAYF: off the booking invoice. Block time: off the landing fee invoice
  // first, then any overage invoice. Not allowed with submissionMode 'waived'.
  discountCents?: number
  discountReason?: string
}): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  let discountCents = 0
  if (input.discountCents != null && input.discountCents !== 0) {
    if (!Number.isInteger(input.discountCents) || input.discountCents < 0) {
      throw new Error('VALIDATION: Discount must be a positive amount in dollars and cents.')
    }
    if (input.submissionMode === 'waived') {
      throw new Error('VALIDATION: A discount cannot be given when payment is waived.')
    }
    discountCents = input.discountCents
  }
  const discountReason = discountCents > 0 ? (input.discountReason?.trim() || null) : null
  const discountLabel = `$${(discountCents / 100).toFixed(2)}`
  const discountSentence = discountCents > 0
    ? `A discount of ${discountLabel} has been applied${discountReason ? ` (${discountReason})` : ''}.`
    : null

  validateTotalOnlyReadings(input.readings)
  const vdoReading = input.readings.vdo_total
  if (vdoReading == null || isNaN(vdoReading) || vdoReading <= 0) {
    throw new Error('VALIDATION: VDO total must be greater than 0.')
  }
  if (vdoReading < 0.1) {
    throw new Error(`VALIDATION: VDO total (${vdoReading}h) is below minimum of 0.1h.`)
  }
  if (!isFinite(input.ratePerHour) || input.ratePerHour <= 0) {
    throw new Error('VALIDATION: Hourly rate must be a positive number.')
  }

  const submissionMode = input.submissionMode ?? 'send_invoice'
  const billingBranch = resolveStandardBookingBillingBranch({ submissionMode })

  for (const row of input.landingCharges ?? []) {
    const hasAirport = !!row.airportId?.trim()
    const hasCount   = Number.isFinite(row.landingCount) && row.landingCount > 0
    if (hasCount && !hasAirport) throw new Error('VALIDATION: Airport is required for each landing row with a count.')
    if (hasAirport && !hasCount) throw new Error('VALIDATION: Landing count must be at least 1 when an airport is selected.')
  }

  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, aircraft_id, booking_owner_user_id, booking_reference, scheduled_start, scheduled_end, pic_name, pic_arn')
    .eq('id', input.bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'standard') {
    throw new Error('VALIDATION: This booking is not a standard booking.')
  }
  if (booking.status !== 'pending_post_flight_review') {
    throw new Error(`VALIDATION: Can only finalise billing from pending_post_flight_review. Current: '${booking.status}'.`)
  }

  // A flight the customer submitted through the post-flight form is already
  // invoiced (booking_invoices) and its block time hours already deducted.
  // Billing it again here would deduct the hours a second time — it must be
  // approved from the Post-flight review page instead. Also stops a retry
  // after a partially-failed finalisation from drawing hours down twice.
  {
    const guardDb = createAdminClient()
    const [{ data: existingBookingInvoice }, { data: existingUsage }, { data: existingBtInvoice }] = await Promise.all([
      guardDb.from('booking_invoices').select('id').eq('booking_id', input.bookingId).limit(1).maybeSingle(),
      guardDb.from('pilot_block_time_usage').select('id').eq('booking_id', input.bookingId).limit(1).maybeSingle(),
      guardDb.from('invoices').select('id').eq('booking_id', input.bookingId).eq('type', 'flight').limit(1).maybeSingle(),
    ])
    if (existingBookingInvoice || existingUsage) {
      throw new Error(
        'VALIDATION: This flight was already submitted and billed by the customer (block time hours already deducted). ' +
        'Approve it from the Post-flight review page instead.',
      )
    }
    if (existingBtInvoice) {
      throw new Error(
        'VALIDATION: Block time invoices already exist for this booking, so it has already been billed. Refresh the page.',
      )
    }
  }

  const scheduledStart = new Date(booking.scheduled_start)
  const scheduledEnd = new Date(booking.scheduled_end)
  const bookingSlotHours = (scheduledEnd.getTime() - scheduledStart.getTime()) / (1000 * 60 * 60)
  const minimumVdoBilling = resolveMinimumVdoBilling({
    bookingSlotHours,
    scheduledStart: booking.scheduled_start,
    scheduledEnd: booking.scheduled_end,
    actualVdoHours: vdoReading,
    decision: input.minimumVdoDecision ?? null,
  })
  if (minimumVdoBilling.requiresDecision || minimumVdoBilling.billedVdoHours == null) {
    throw new Error(
      `VALIDATION: VDO total (${vdoReading}h) is below the minimum ${minimumVdoBilling.minimumVdoHours}h for this booking. Choose whether to bill the minimum or the actual hours before finalising.`,
    )
  }

  const maximumVdoHours = resolveMaximumVdoHours(minimumVdoBilling.bookingDays)
  if (vdoReading > maximumVdoHours) {
    throw new Error(`VALIDATION: VDO total (${vdoReading}h) exceeds maximum of ${maximumVdoHours.toFixed(1)}h.`)
  }

  const effectiveVdoHours = minimumVdoBilling.billedVdoHours
  const effectiveVdoHoursRounded = Math.round(effectiveVdoHours * 100) / 100
  const minimumVdoContext = minimumVdoBilling.bookingDays > 0
    ? `${minimumVdoBilling.bookingDays} day${minimumVdoBilling.bookingDays === 1 ? '' : 's'} booked × 4h/day`
    : null
  const minimumVdoOutcomeMessage = minimumVdoBilling.isBelowMinimum
    ? minimumVdoBilling.appliedDecision === 'enforce_minimum'
      ? `Submitted VDO hours (${vdoReading}h) were below the minimum ${minimumVdoBilling.minimumVdoHours}h for ${minimumVdoContext ?? 'this booking'}, so the minimum was billed.`
      : `Submitted VDO hours (${vdoReading}h) were below the minimum ${minimumVdoBilling.minimumVdoHours}h for ${minimumVdoContext ?? 'this booking'}, and operations approved billing the actual ${vdoReading}h instead.`
    : null

  if (minimumVdoBilling.isBelowMinimum) {
    console.log('[finaliseStandardBookingInvoice] minimum VDO decision applied', {
      submitted: vdoReading,
      minimum: minimumVdoBilling.minimumVdoHours,
      decision: minimumVdoBilling.appliedDecision,
      billed: effectiveVdoHoursRounded,
      bookingSlotHours,
    })
  }

  const { data: flightRecord, error: flightRecordErr } = await supabase
    .from('flight_records')
    .select('*')
    .eq('booking_id', input.bookingId)
    .order('submitted_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (flightRecordErr || !flightRecord) {
    throw new Error('Flight record not found for this booking.')
  }

  const billingBaseline = await getLastFinalizedLogStop(booking.aircraft_id)
  const fullReadings = buildReadingsFromTotals(input.readings, billingBaseline)
  const fullReadingsTotals = calculateAircraftReadingsTotals(fullReadings)

  const existingReadings = {
    vdo_start: flightRecord.vdo_start ?? null,
    vdo_stop: flightRecord.vdo_stop ?? null,
    tacho_start: flightRecord.tacho_start ?? null,
    tacho_stop: flightRecord.tacho_stop ?? null,
    air_switch_start: flightRecord.air_switch_start ?? null,
    air_switch_stop: flightRecord.air_switch_stop ?? null,
    mr_start: flightRecord.mr_start ?? null,
    mr_stop: flightRecord.mr_stop ?? null,
    oil_added: flightRecord.oil_added ?? null,
    oil_total: flightRecord.oil_total ?? null,
    fuel_added: flightRecord.fuel_added ?? null,
    fuel_returned: flightRecord.fuel_returned ?? null,
    landings: flightRecord.landings ?? null,
    notes: flightRecord.customer_notes ?? null,
  }
  const hasReadingChanges = hasMaterialAircraftReadingChanges(existingReadings, fullReadings)

  const { data: pilotProfile, error: pilotProfileErr } = await supabase
    .from('profiles')
    .select('id, full_name, email, pilot_arn')
    .eq('id', booking.booking_owner_user_id)
    .single()
  if (pilotProfileErr) {
    throw new Error('Failed to load pilot billing profile.')
  }
  const snapshotProfile = pilotProfile

  const { data: activePackage, error: activePackageErr } = await supabase
    .from('pilot_block_time_purchases')
    .select('id, hours_remaining, rate_per_hour, expires_at, status')
    .eq('user_id', booking.booking_owner_user_id)
    .eq('status', 'active')
    .gt('expires_at', new Date().toISOString())
    .order('queue_position', { ascending: true, nullsFirst: false })
    .order('activated_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (activePackageErr) {
    throw new Error('Failed to determine block time billing mode.')
  }

  const billingMode = activePackage ? 'block_time' : 'pay_as_you_fly'
  const minimumVdoAuditValue = {
    actual_vdo_hours: vdoReading,
    booking_days: minimumVdoBilling.bookingDays,
    booking_slot_hours: Math.round(bookingSlotHours * 100) / 100,
    minimum_vdo_applied: minimumVdoBilling.isBelowMinimum,
    minimum_vdo_decision: minimumVdoBilling.appliedDecision,
    minimum_vdo_hours: minimumVdoBilling.minimumVdoHours,
    billed_vdo_hours: effectiveVdoHoursRounded,
  }

  if (billingMode === 'block_time') {
    let landingFeesTotal = 0
    // One invoice line per airport (the drawdown RPC writes a single combined
    // "Landing Fee" line; it is split after the drawdown below).
    const landingLineRows: { label: string; count: number; unitCents: number }[] = []
    const landingCharges = input.landingCharges ?? []
    // Array (not a JSON string): the fallback RPC reads it as a jsonb array.
    const landingChargesJson = landingCharges.length ? toLandingChargesJson(landingCharges) : null
    if (landingCharges.length > 0) {
      const airportIds = Array.from(new Set(landingCharges.map((row) => row.airportId)))
      const { data: airports, error: airportsErr } = await supabase
        .from('airports')
        .select('id, is_active, default_landing_fee_cents, icao_code, name')
        .in('id', airportIds)
      if (airportsErr) {
        throw new Error('Failed to calculate landing fees for block time billing.')
      }

      const airportsById = new Map(
        (airports ?? []).map((airport) => [airport.id, airport] as const),
      )

      for (const row of landingCharges) {
        const airport = airportsById.get(row.airportId)
        if (!airport) {
          throw new Error(`Airport not found: ${row.airportId}`)
        }
        if (!airport.is_active) {
          throw new Error(`Airport is not active: ${row.airportId}`)
        }
        // Admin-entered fee per landing, else the airport default.
        const unitAmountCents = validateLandingUnitCents(row.unitAmountCents) ?? Number(airport.default_landing_fee_cents)
        if (!Number.isFinite(unitAmountCents)) {
          throw new Error(`Invalid landing fee for airport: ${row.airportId}`)
        }
        landingFeesTotal += (unitAmountCents * row.landingCount) / 100
        const airportInfo = airport as { icao_code?: string | null; name?: string | null }
        landingLineRows.push({
          label: [airportInfo.icao_code, airportInfo.name].filter(Boolean).join(' · ') || 'Airport',
          count: row.landingCount,
          unitCents: unitAmountCents,
        })
      }

      landingFeesTotal = Math.round(landingFeesTotal * 100) / 100
    }

    // The discount comes off what the customer actually pays: landing fees
    // plus any overage. Check it before any hours are deducted.
    if (discountCents > 0) {
      const expectedOverageHours = Math.max(effectiveVdoHoursRounded - Number(activePackage!.hours_remaining ?? 0), 0)
      const expectedOverageCents = Math.round(expectedOverageHours * Number(activePackage!.rate_per_hour ?? 0) * 100)
      const payableCents = Math.round(landingFeesTotal * 100) + expectedOverageCents
      if (payableCents <= 0) {
        throw new Error('VALIDATION: Nothing to discount — the hours come from block time and there are no landing fees or overage to pay.')
      }
      if (discountCents > payableCents) {
        throw new Error(`VALIDATION: Discount (${discountLabel}) cannot be more than the amount the customer pays ($${(payableCents / 100).toFixed(2)}).`)
      }
    }

    const { data: drawdownRows, error: drawdownErr } = await supabase.rpc(
      'process_block_time_flight',
      {
        p_user_id: booking.booking_owner_user_id,
        p_booking_id: input.bookingId,
        p_vdo_hours: effectiveVdoHoursRounded,
        p_landing_fees: landingFeesTotal,
      },
    )

    if (drawdownErr) {
      // Fall back to PAYF ONLY for the specific "package gone" exception the
      // RPC raises when the package expired/exhausted between the pre-check
      // and the drawdown. Any other error — including the migration-108
      // 'Unauthorized' admin guard, which shares Postgres error code P0001
      // with RAISE EXCEPTION — must surface to the admin instead of silently
      // billing the pilot at the PAYF rate.
      const isNoPackageError =
        drawdownErr.message?.toLowerCase().includes('no active block time package') ?? false

      if (isNoPackageError) {
        console.warn(
          '[finaliseStandardBookingInvoice] Block time package expired or exhausted.',
          'Falling back to PAYF billing at $330/hr.',
          { userId: booking.booking_owner_user_id, bookingId: input.bookingId },
        )

        const fallbackFlightTotal = Math.round(effectiveVdoHoursRounded * PAYF_RATE_PER_HOUR * 100) / 100
        const fallbackGrandTotal = Math.round((fallbackFlightTotal + landingFeesTotal) * 100) / 100
        const fallbackSubtotal = Math.round((fallbackGrandTotal / 1.1) * 100) / 100
        const fallbackGst = Math.round((fallbackGrandTotal - fallbackSubtotal) * 100) / 100

        const { data: fallbackRows, error: fallbackErr } = await supabase.rpc(
          'finalise_standard_booking_invoice_atomic',
          {
            p_booking_id: input.bookingId,
            p_customer_id: booking.booking_owner_user_id,
            p_vdo_reading: effectiveVdoHoursRounded,
            p_rate_cents_per_hour: PAYF_RATE_PER_HOUR * 100,
            p_landing_charges: landingChargesJson ?? null,
            p_admin_notes: `[AUTO FALLBACK] Pilot block time package expired or exhausted. Billed at Pay As You Fly rate ($${PAYF_RATE_PER_HOUR}/hr). Original admin note: ${input.adminNotes ?? 'none'}`,
            ...(discountCents > 0 ? { p_discount_cents: discountCents, p_discount_reason: discountReason } : {}),
          },
        )

        if (fallbackErr || !fallbackRows?.[0]) {
          throw new Error(
            `Block time package expired and PAYF fallback also failed: ${fallbackErr?.message ?? 'unknown error'}`,
          )
        }

        await supabase
          .from('verification_events')
          .insert({
            user_id: booking.booking_owner_user_id,
            actor_role: 'system',
            event_type: 'message',
            title: 'Block time package expired -- billed at Pay As You Fly rate',
            body: `Pilot's block time package had expired or was exhausted at the time of finalisation. Flight of ${effectiveVdoHoursRounded}h was billed at the standard Pay As You Fly rate of $${PAYF_RATE_PER_HOUR}/hr instead. Please review with the pilot.`,
            is_read: false,
            email_status: 'pending',
          })
          .then(({ error: notifErr }) => {
            if (notifErr) console.warn('[finaliseStandardBookingInvoice] fallback notif failed', notifErr.message)
          })

        revalidatePath('/admin/bookings')
        revalidatePath(`/admin/bookings/requests/${input.bookingId}`)
        revalidatePath(`/dashboard/bookings/${input.bookingId}`)
        revalidatePath('/dashboard')

        void emitBookingChanged({ bookingId: input.bookingId, userId: booking.booking_owner_user_id })
        void emitPaymentUpdated({ userId: booking.booking_owner_user_id, bookingId: input.bookingId })
        void emitOpsChanged()

        return {
          success: true,
          invoiceNumber: (fallbackRows[0] as { v_invoice_number?: string | null }).v_invoice_number ?? null,
          billingMode: 'pay_as_you_fly_fallback',
          message: 'Block time package expired. Billed at Pay As You Fly rate.',
        } as any
      }

      console.error('[finaliseStandardBookingInvoice] block time drawdown failed (no fallback taken)', {
        code: drawdownErr.code,
        message: drawdownErr.message,
        bookingId: input.bookingId,
        userId: booking.booking_owner_user_id,
      })
      throw new Error(
        `Block time drawdown failed and NO billing was performed: ${drawdownErr.message ?? 'unknown error'}. ` +
        `The booking is still in post-flight review — resolve the error and finalise again. ` +
        `(The pilot was NOT billed at the Pay As You Fly rate; that fallback only applies when their package expired or was exhausted.)`,
      )
    }

    if (!drawdownRows?.[0]) {
      throw new Error('Block time drawdown returned no result.')
    }

    const drawdown = drawdownRows[0] as {
      out_usage_invoice_id: string
      out_usage_invoice_number: string
      out_overage_invoice_id: string | null
      out_overage_invoice_number: string | null
      out_landing_invoice_id: string | null
      out_landing_invoice_number: string | null
      out_overflow_hours: number
      out_overflow_amount: number
      out_hours_after: number
      out_purchase_id: string
      out_rate_per_hour: number
    }
    const hasOverage = drawdown.out_overage_invoice_id != null && Number(drawdown.out_overflow_hours) > 0

    // ── Discount: taken off the landing fee invoice first, then the overage
    // invoice. Totals are GST-inclusive, so the GST split is recomputed. An
    // invoice discounted to $0 is closed as paid (nothing left to collect).
    const landingGrossCents = drawdown.out_landing_invoice_id ? Math.round(landingFeesTotal * 100) : 0
    const overageGrossCents = hasOverage ? Math.round(Number(drawdown.out_overflow_amount) * 100) : 0
    let landingDiscountCents = 0
    let overageDiscountCents = 0
    let discountApplyError: string | null = null
    if (discountCents > 0) {
      landingDiscountCents = Math.min(discountCents, landingGrossCents)
      overageDiscountCents = Math.min(discountCents - landingDiscountCents, overageGrossCents)
      const discountDb = createAdminClient()
      const applyDiscount = async (invoiceId: string, grossCents: number, cutCents: number) => {
        if (cutCents <= 0) return
        const parts = gstPartsForTotal((grossCents - cutCents) / 100)
        const fullyCovered = grossCents - cutCents <= 0
        const { data: rows, error } = await discountDb
          .from('invoices')
          .update({
            subtotal: parts.subtotal,
            gst_amount: parts.gstAmount,
            total: parts.total,
            discount_amount: cutCents / 100,
            discount_reason: discountReason,
            ...(fullyCovered ? { status: 'paid', paid_at: new Date().toISOString() } : {}),
          })
          .eq('id', invoiceId)
          .eq('status', 'awaiting')
          .select('id')
        if (error) throw new Error(error.message)
        if (!rows || rows.length === 0) throw new Error('Invoice was not in an awaiting state.')
      }
      try {
        if (drawdown.out_landing_invoice_id) {
          await applyDiscount(drawdown.out_landing_invoice_id, landingGrossCents, landingDiscountCents)
        }
        if (hasOverage && drawdown.out_overage_invoice_id) {
          await applyDiscount(drawdown.out_overage_invoice_id, overageGrossCents, overageDiscountCents)
        }
      } catch (error: unknown) {
        // Hours are already deducted, so finalisation continues at full price
        // and the admin is told at the end.
        discountApplyError = error instanceof Error ? error.message : 'Unknown error.'
        landingDiscountCents = 0
        overageDiscountCents = 0
        console.error('[finaliseStandardBookingInvoice] discount could not be applied:', error)
      }
    }
    const appliedDiscountCents = landingDiscountCents + overageDiscountCents
    const landingPayable = (landingGrossCents - landingDiscountCents) / 100
    const overagePayable = (overageGrossCents - overageDiscountCents) / 100
    const overageOutstanding = hasOverage && overagePayable > 0
    const discountByInvoiceId = new Map<string, number>()
    if (drawdown.out_landing_invoice_id && landingDiscountCents > 0) {
      discountByInvoiceId.set(drawdown.out_landing_invoice_id, landingDiscountCents / 100)
    }
    if (drawdown.out_overage_invoice_id && overageDiscountCents > 0) {
      discountByInvoiceId.set(drawdown.out_overage_invoice_id, overageDiscountCents / 100)
    }

    // ── Overage: no automatic card charge. The overage invoice stays
    // 'awaiting' and gates new bookings/purchases/top-ups until paid.
    // Flag it clearly to the admin (and to the customer's inbox).
    if (overageOutstanding) {
      try {
        await supabase
          .from('verification_events')
          .insert({
            user_id: booking.booking_owner_user_id,
            actor_role: 'system',
            event_type: 'message',
            title: 'BLOCK TIME OVERAGE — unpaid overage invoice issued',
            body: `Flight for booking ${input.bookingId} exceeded the pilot's block time balance. Overage of ${drawdown.out_overflow_hours}h at the locked rate of $${Number(drawdown.out_rate_per_hour).toFixed(2)}/hr = $${Number(drawdown.out_overflow_amount).toFixed(2)} has been invoiced (invoice ${drawdown.out_overage_invoice_number})${overageDiscountCents > 0 ? `, less a discount of $${(overageDiscountCents / 100).toFixed(2)} — $${overagePayable.toFixed(2)} to pay` : ''}. The invoice is unpaid: the pilot cannot make new bookings, buy block time, or top up until it is settled. They can pay it from their Block Time page.`,
            is_read: false,
            email_status: 'pending',
          })
      } catch (notifErr: unknown) {
        console.warn('[finaliseStandardBookingInvoice] overage alert insert failed', notifErr)
      }
    }

    // ── Landing fees: routed through the same payment-path chooser as PAYF
    // (send invoice / mark paid / waived). No automatic card charge — the
    // invoice is created 'awaiting' with no payment method (migration 106)
    // and the admin's choice decides what happens next.
    const landingSettlement = resolveBlockTimeLandingSettlement({ submissionMode })
    let landingOutcome:
      | 'awaiting'
      | 'settled_manual'
      | 'waived'
      | 'discounted'
      | null = null
    let landingSettlementError: string | null = null
    if (drawdown.out_landing_invoice_id && landingFeesTotal > 0 && landingPayable <= 0) {
      // Fully covered by the discount — already closed above.
      landingOutcome = 'discounted'
    } else if (drawdown.out_landing_invoice_id && landingFeesTotal > 0) {
      try {
        if (landingSettlement.action === 'waive') {
          const { data: waivedRows, error: waiveErr } = await supabase
            .from('invoices')
            .update({ status: 'waived' })
            .eq('id', drawdown.out_landing_invoice_id)
            .eq('status', 'awaiting')
            .select('id')
          if (waiveErr) throw new Error(waiveErr.message)
          if (!waivedRows || waivedRows.length === 0) {
            throw new Error('Landing fee invoice was not in an awaiting state.')
          }
          landingOutcome = 'waived'
        } else if (landingSettlement.action === 'settle_manual') {
          await adminSettleBlockTimeInvoice({
            invoiceId: drawdown.out_landing_invoice_id,
            paymentMethod: input.manualPaymentMethod ?? null,
            note: input.adminNotes?.trim() || undefined,
          })
          landingOutcome = 'settled_manual'
        } else {
          landingOutcome = 'awaiting'
        }
      } catch (error: unknown) {
        // The drawdown is already committed, so the finalisation continues;
        // the failure is re-thrown at the end of this branch so the admin
        // sees it in the panel instead of it being swallowed.
        landingSettlementError = error instanceof Error ? error.message : 'Unknown error.'
        console.error('[finaliseStandardBookingInvoice] landing fee settlement failed:', error)
      }
    }

    const isPaymentPending = (landingOutcome === 'awaiting') || overageOutstanding
    const blockTimeBookingStatus = isPaymentPending ? 'payment_pending' : 'completed'

    const { error: bookingStatusErr } = await supabase
      .from('bookings')
      .update({
        status: blockTimeBookingStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', input.bookingId)

    if (bookingStatusErr) {
      console.error('[finaliseStandardBookingInvoice] booking status update failed', {
        message: bookingStatusErr.message,
      })
      throw new Error('Failed to update booking status after block time finalisation.')
    }

    // Release schedule holds if booking is fully completed
    if (blockTimeBookingStatus === 'completed') {
      await supabase
        .from('schedule_blocks')
        .update({ status: 'cancelled' })
        .eq('related_booking_id', input.bookingId)
        .eq('status', 'active')
    }

    try {
      const { data: authData } = await supabase.auth.getUser()
      const blockTimeHistoryNote = isPaymentPending
        ? (overageOutstanding
            ? `Block time flight finalised. Overage invoice ${drawdown.out_overage_invoice_number} awaiting payment.`
            : `Block time flight finalised. Landing fee invoice ${drawdown.out_landing_invoice_number} awaiting payment.`)
        : (minimumVdoOutcomeMessage
            ? `Block time flight finalised. ${minimumVdoOutcomeMessage}`
            : 'Block time flight finalised. Hours deducted from balance.')
      await supabase
        .from('booking_status_history')
        .insert({
          booking_id: input.bookingId,
          old_status: 'pending_post_flight_review',
          new_status: blockTimeBookingStatus,
          note: blockTimeHistoryNote,
          changed_by_user_id: authData.user?.id ?? null,
        })
    } catch (historyErr: any) {
      console.warn('[finaliseStandardBookingInvoice] booking_status_history insert failed (non-fatal)', {
        message: historyErr?.message,
      })
    }

    const deductedHours = Math.round((effectiveVdoHoursRounded - Number(drawdown.out_overflow_hours)) * 100) / 100

    // Consolidate block time flight invoicing into ONE invoice per booking:
    // If a landing fee invoice exists, merge the package deduction line item into it,
    // point pilot_block_time_usage to it, and remove the duplicate separate usage invoice.
    let consolidatedFlightInvoiceId = drawdown.out_landing_invoice_id || drawdown.out_usage_invoice_id
    if (drawdown.out_landing_invoice_id && drawdown.out_usage_invoice_id) {
      try {
        const adminDb = createAdminClient()
        await adminDb
          .from('pilot_block_time_usage')
          .update({ invoice_id: drawdown.out_landing_invoice_id })
          .eq('booking_id', input.bookingId)

        if (deductedHours > 0) {
          await adminDb
            .from('invoice_line_items')
            .insert({
              invoice_id: drawdown.out_landing_invoice_id,
              type: 'flight_hours',
              description: `Aircraft Hire — Block Time deduction (${deductedHours.toFixed(1)} hrs deducted · $0.00 flight charge)`,
              quantity: deductedHours,
              unit_price: 0,
              amount: 0,
              display_order: 1,
            })
        }

        await adminDb
          .from('invoice_line_items')
          .update({ display_order: 2 })
          .eq('invoice_id', drawdown.out_landing_invoice_id)
          .eq('type', 'landing_fee')

        await adminDb.from('invoice_line_items').delete().eq('invoice_id', drawdown.out_usage_invoice_id)
        await adminDb.from('invoices').delete().eq('id', drawdown.out_usage_invoice_id)
      } catch (mergeErr) {
        console.warn('[finaliseStandardBookingInvoice] Failed to merge usage into landing invoice:', mergeErr)
      }
    } else if (!drawdown.out_landing_invoice_id && drawdown.out_usage_invoice_id) {
      // If no landing fees, the flight invoice is the usage invoice with $0 billed
      try {
        const adminDb = createAdminClient()
        await adminDb
          .from('invoices')
          .update({ total: 0, subtotal: 0, gst_amount: 0 })
          .eq('id', drawdown.out_usage_invoice_id)
        await adminDb
          .from('invoice_line_items')
          .update({ unit_price: 0, amount: 0, description: `Aircraft Hire — Block Time deduction (${deductedHours.toFixed(1)} hrs deducted · $0.00 flight charge)` })
          .eq('invoice_id', drawdown.out_usage_invoice_id)
          .eq('type', 'flight_hours')
      } catch (zeroErr) {
        console.warn('[finaliseStandardBookingInvoice] Failed to zero out zero-fee usage invoice:', zeroErr)
      }
    }

    // Split the RPC's single combined landing line into one line per airport
    // (e.g. YSBK 1 × $28.95 and YSCN 1 × $20.95 instead of 1 × $49.90).
    // New lines are inserted before the old one is removed, so a failure never
    // leaves the invoice without landing lines. Totals are unchanged.
    if (drawdown.out_landing_invoice_id && landingLineRows.length > 0) {
      const splitSumCents = landingLineRows.reduce((sum, r) => sum + r.unitCents * r.count, 0)
      if (splitSumCents === Math.round(landingFeesTotal * 100)) {
        try {
          const adminDb = createAdminClient()
          const { data: oldLandingLines, error: oldLinesErr } = await adminDb
            .from('invoice_line_items')
            .select('id')
            .eq('invoice_id', drawdown.out_landing_invoice_id)
            .eq('type', 'landing_fee')
          if (oldLinesErr) throw new Error(oldLinesErr.message)
          const { error: insertErr } = await adminDb
            .from('invoice_line_items')
            .insert(landingLineRows.map((r, index) => ({
              invoice_id: drawdown.out_landing_invoice_id,
              type: 'landing_fee',
              description: `Landing Fee — ${r.label}`,
              quantity: r.count,
              unit_price: r.unitCents / 100,
              amount: (r.unitCents * r.count) / 100,
              display_order: 2 + index,
            })))
          if (insertErr) throw new Error(insertErr.message)
          const oldIds = (oldLandingLines ?? []).map((line: { id: string }) => line.id)
          if (oldIds.length > 0) {
            await adminDb.from('invoice_line_items').delete().in('id', oldIds)
          }
        } catch (splitErr) {
          console.warn('[finaliseStandardBookingInvoice] Failed to split landing fee lines per airport:', splitErr)
        }
      }
    }

    // Generate + upload a PDF for the consolidated flight invoice (and overage if separate)
    const pdfUrls = new Map<string, string>()
    const invoiceIdsForPdf = [
      {
        id: consolidatedFlightInvoiceId,
        footer: 'All prices include GST. Block time usage is deducted from your package balance.',
      },
      ...(drawdown.out_overage_invoice_id && drawdown.out_overage_invoice_id !== consolidatedFlightInvoiceId
        ? [{
            id: drawdown.out_overage_invoice_id,
            footer: 'All prices include GST. BLOCK TIME OVERAGE: these hours exceeded your package balance and are billed at your locked package rate. Payment is required before new bookings or block time purchases.',
          }]
        : []),
    ].filter((entry): entry is { id: string; footer: string } => entry.id != null)

    for (const entry of invoiceIdsForPdf) {
      try {
        const { data: invoice, error: invoiceErr } = await supabase
          .from('invoices')
          .select('id, invoice_number, type, user_id, booking_id, block_time_purchase_id, billing_mode, subtotal, gst_amount, total, status, created_at, paid_at, is_block_time_overage')
          .eq('id', entry.id)
          .single()

        if (invoiceErr || !invoice) {
          throw new Error(invoiceErr?.message ?? 'Invoice not found for PDF generation.')
        }

        const { data: lineItems, error: lineItemsErr } = await supabase
          .from('invoice_line_items')
          .select('description, quantity, unit_price, amount')
          .eq('invoice_id', invoice.id)
          .order('display_order', { ascending: true })

        if (lineItemsErr) {
          throw new Error(lineItemsErr.message)
        }

        const pdfBuffer = await generateInvoicePdf({
          invoiceNumber: invoice.invoice_number,
          documentKind: 'tax_invoice',
          statusLabel: String(invoice.status).toUpperCase(),
          createdAt: invoice.created_at,
          dueAt: invoice.paid_at ?? invoice.created_at,
          billingModeLabel: invoice.is_block_time_overage ? 'Block Time — OVERAGE' : 'Block Time',
          bookingRefLabel: booking.booking_reference,
          flightDate: booking.scheduled_start ?? null,
          billToName: pilotProfile?.full_name?.trim() || snapshotProfile?.full_name?.trim() || 'Pilot',
          billToEmail: pilotProfile?.email?.trim() || '—',
          billToPhone: (pilotProfile as any)?.phone_number || null,
          lineItems: [
            ...(lineItems ?? []).map((lineItem) => ({
              description: lineItem.description,
              quantity: Number(lineItem.quantity),
              unitPrice: Number(lineItem.unit_price),
              amount: Number(lineItem.amount),
            })),
            // Shown on the PDF only — invoice_line_items amounts must be >= 0.
            ...(discountByInvoiceId.has(invoice.id)
              ? [{
                  description: `Discount${discountReason ? ` — ${discountReason}` : ''}`,
                  quantity: 1,
                  unitPrice: -discountByInvoiceId.get(invoice.id)!,
                  amount: -discountByInvoiceId.get(invoice.id)!,
                }]
              : []),
          ],
          subtotal: Number(invoice.subtotal),
          gstAmount: Number(invoice.gst_amount),
          total: Number(invoice.total),
          amountPaid: invoice.status === 'paid' ? Number(invoice.total) : undefined,
          footerNote: entry.footer,
          flightMetrics: {
            aircraftRegistration: (Array.isArray((booking as any)?.aircraft) ? (booking as any).aircraft[0] : (booking as any)?.aircraft)?.registration || 'VH-KZG',
            aircraftModel: (Array.isArray((booking as any)?.aircraft) ? (booking as any).aircraft[0] : (booking as any)?.aircraft)?.aircraft_type || 'Cessna 172N',
            vdoHours: effectiveVdoHoursRounded,
          },
        })
        const storedPdf = await storeInvoicePdf({
          supabase,
          table: 'invoices',
          rowId: invoice.id,
          userId: booking.booking_owner_user_id,
          invoiceNumber: invoice.invoice_number,
          pdfBuffer,
        })

        pdfUrls.set(entry.id, storedPdf.pdfUrl)
      } catch (error) {
        console.error('[finaliseStandardBookingInvoice] block time PDF generation failed:', error)
      }
    }
    const usagePdfUrl = pdfUrls.get(consolidatedFlightInvoiceId) ?? null
    const landingPdfUrl = drawdown.out_landing_invoice_id
      ? pdfUrls.get(drawdown.out_landing_invoice_id) ?? null
      : null
    const hasAwaitingLandingInvoice =
      landingOutcome === 'awaiting' &&
      Boolean(drawdown.out_landing_invoice_id) &&
      landingFeesTotal > 0

    const blockTimeMessageParts = [
      ...(minimumVdoOutcomeMessage ? [minimumVdoOutcomeMessage] : []),
      `Your flight of ${vdoReading}h has been recorded and ${deductedHours}h deducted from your Block Time balance. Remaining balance: ${drawdown.out_hours_after}h.`,
    ]
    if (overageOutstanding) {
      blockTimeMessageParts.push(
        `Your flight exceeded your remaining balance: ${drawdown.out_overflow_hours}h has been invoiced separately as Block Time Overage at your locked rate of $${Number(drawdown.out_rate_per_hour).toFixed(2)}/hr (invoice ${drawdown.out_overage_invoice_number}, $${overagePayable.toFixed(2)}${overageDiscountCents > 0 ? ` after a $${(overageDiscountCents / 100).toFixed(2)} discount` : ''}). Please pay this invoice from your Block Time page — new bookings and block time purchases are unavailable until it is settled.`,
      )
    } else if (hasOverage) {
      blockTimeMessageParts.push(
        `Your flight exceeded your remaining balance by ${drawdown.out_overflow_hours}h. The overage (invoice ${drawdown.out_overage_invoice_number}) was fully covered by your discount, so there is nothing to pay.`,
      )
    }
    if (appliedDiscountCents > 0) {
      blockTimeMessageParts.push(
        `A discount of $${(appliedDiscountCents / 100).toFixed(2)} has been applied${discountReason ? ` (${discountReason})` : ''}.`,
      )
    }
    if (drawdown.out_landing_invoice_id) {
      const landingAmountLabel = landingDiscountCents > 0
        ? `$${landingPayable.toFixed(2)} (after a $${(landingDiscountCents / 100).toFixed(2)} discount)`
        : `$${landingFeesTotal.toFixed(2)}`
      if (landingOutcome === 'discounted') {
        blockTimeMessageParts.push(
          `Landing fees of $${landingFeesTotal.toFixed(2)} (invoice ${drawdown.out_landing_invoice_number}) were fully covered by your discount — nothing to pay.`,
        )
      } else if (landingOutcome === 'settled_manual') {
        blockTimeMessageParts.push(
          `Landing fees of ${landingAmountLabel} (invoice ${drawdown.out_landing_invoice_number}) have been recorded as paid.`,
        )
      } else if (landingOutcome === 'waived') {
        blockTimeMessageParts.push(
          `Landing fees of ${landingAmountLabel} (invoice ${drawdown.out_landing_invoice_number}) have been waived.`,
        )
      } else {
        blockTimeMessageParts.push(
          `Landing fees of ${landingAmountLabel} have been invoiced separately (invoice ${drawdown.out_landing_invoice_number}). Please pay it from your Purchases page.`,
        )
      }
    }
    const blockTimeMessage = blockTimeMessageParts.join(' ')

    const now = new Date().toISOString()

    const { error: flightRecordUpdateErr } = await supabase
      .from('flight_records')
      .update({
        tacho_start: fullReadings.tacho_start,
        tacho_stop: fullReadings.tacho_stop,
        vdo_start: fullReadings.vdo_start,
        vdo_stop: fullReadings.vdo_stop,
        air_switch_start: fullReadings.air_switch_start,
        air_switch_stop: fullReadings.air_switch_stop,
        mr_start: fullReadings.mr_start,
        mr_stop: fullReadings.mr_stop,
        oil_added: fullReadings.oil_added,
        oil_total: fullReadings.oil_total,
        fuel_added: fullReadings.fuel_added,
        fuel_returned: fullReadings.fuel_returned,
        landings: fullReadings.landings,
        customer_notes: fullReadings.notes,
        status: hasReadingChanges ? 'approved_with_correction' : 'approved',
        approved_by_user_id: adminId,
        approved_at: now,
        admin_notes: input.adminNotes ?? null,
        correction_reason: hasReadingChanges ? 'Admin adjusted aircraft readings during billing finalisation.' : null,
        updated_at: now,
      })
      .eq('id', flightRecord.id)

    if (flightRecordUpdateErr) {
      throw new Error('Failed to update the flight record with reviewed readings.')
    }

    const approvalBaseline = billingBaseline
    const refreshedReadings = buildReadingsFromTotals(
      {
        vdo_total:        fullReadingsTotals.vdo_total ?? 0,
        tacho_total:      fullReadingsTotals.tacho_total ?? 0,
        air_switch_total: fullReadingsTotals.air_switch_total ?? 0,
        mr_total:         fullReadingsTotals.mr_total ?? 0,
        oil_added:        fullReadings.oil_added,
        oil_total:        fullReadings.oil_total,
        fuel_added:       fullReadings.fuel_added,
        fuel_returned:    fullReadings.fuel_returned,
        landings:         fullReadings.landings,
        notes:            fullReadings.notes,
      },
      approvalBaseline,
    )

    await upsertAircraftFlightLogRecord({
      aircraft_id: booking.aircraft_id,
      flight_date: new Date(booking.scheduled_start).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
      pic_user_id: booking.booking_owner_user_id,
      pic_name: booking.pic_name || snapshotProfile?.full_name || 'Pilot',
      pic_arn: booking.pic_arn || snapshotProfile?.pilot_arn || null,
      readings: refreshedReadings,
      related_booking_id: input.bookingId,
      source: 'booking_customer_post_flight',
      review_status: hasReadingChanges ? 'admin_adjusted' : 'admin_confirmed',
      updated_by: adminId,
    })

    await supabase.from('booking_status_history').insert({
      booking_id:         input.bookingId,
      old_status:         'pending_post_flight_review',
      new_status:         'completed',
      changed_by_user_id: adminId,
      note: 'Flight record finalised using Block Time balance. Booking completed.',
    })

    await supabase.from('booking_audit_events').insert({
      booking_id:    input.bookingId,
      aircraft_id:   booking.aircraft_id,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'booking_invoice_finalised',
      event_summary: `${minimumVdoOutcomeMessage ? `${minimumVdoOutcomeMessage} ` : ''}Admin finalised block time flight record. VDO: ${vdoReading}h @ $${input.ratePerHour}/hr. Final status: completed.`,
      new_value: {
        vdo_reading:     vdoReading,
        rate_per_hour:   input.ratePerHour,
        landing_charges: landingCharges,
        booking_status:  'completed',
        review_status:   hasReadingChanges ? 'admin_adjusted' : 'admin_confirmed',
        billing_mode:    'block_time',
        ...minimumVdoAuditValue,
        invoice_id:      drawdown.out_usage_invoice_id,
        overage_invoice_id: drawdown.out_overage_invoice_id,
        landing_invoice_id: drawdown.out_landing_invoice_id,
        overflow_hours:  drawdown.out_overflow_hours,
        payment_method:  submissionMode === 'mark_paid' ? input.manualPaymentMethod ?? null : null,
        submission_mode: submissionMode,
        landing_settlement: landingOutcome,
        landing_waiver_reason: landingOutcome === 'waived' ? input.waiverReason?.trim() ?? null : null,
        discount_amount: appliedDiscountCents / 100,
        discount_landing_amount: landingDiscountCents / 100,
        discount_overage_amount: overageDiscountCents / 100,
        discount_reason: appliedDiscountCents > 0 ? discountReason : null,
      },
    })

    const verificationBodyParts = [
      ...(minimumVdoOutcomeMessage ? [minimumVdoOutcomeMessage] : []),
      overageOutstanding
        ? `${deductedHours}h deducted from your Block Time balance. Remaining balance: ${drawdown.out_hours_after}h. Your flight exceeded your balance — ${drawdown.out_overflow_hours}h has been invoiced as overage at your locked rate of $${Number(drawdown.out_rate_per_hour).toFixed(2)}/hr. Please pay invoice ${drawdown.out_overage_invoice_number} from your Block Time page to keep booking.`
        : `${deductedHours}h deducted from your Block Time balance. Remaining balance: ${drawdown.out_hours_after}h.`,
      ...(appliedDiscountCents > 0
        ? [`A discount of $${(appliedDiscountCents / 100).toFixed(2)} has been applied${discountReason ? ` (${discountReason})` : ''}.`]
        : []),
    ]
    if (hasAwaitingLandingInvoice) {
      verificationBodyParts.push(
        `Landing fees of $${landingPayable.toFixed(2)} (invoice ${drawdown.out_landing_invoice_number}) require payment — open Purchases to pay.`,
      )
    }

    await supabase.from('verification_events').insert({
      user_id:       booking.booking_owner_user_id,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'approved',
      title:         hasAwaitingLandingInvoice
        ? 'Landing fee invoice ready — payment required'
        : 'Flight record approved',
      body:          verificationBodyParts.join(' '),
      is_read:       false,
      email_status:  'skipped',
    })

    if (pilotProfile?.email) {
      const emailPdfUrl = hasAwaitingLandingInvoice
        ? (landingPdfUrl ?? usagePdfUrl)
        : usagePdfUrl
      const template = hasAwaitingLandingInvoice
        ? landingFeeInvoiceReadyEmail(blockTimeMessage, emailPdfUrl ?? undefined)
        : paymentConfirmedEmail(blockTimeMessage, emailPdfUrl ?? undefined)
      const emailText = emailPdfUrl
        ? `${blockTimeMessage}\n\nInvoice PDF: ${emailPdfUrl}`
        : blockTimeMessage
      // The billing write is the source of truth; email delivery can continue
      // in the background so the admin does not sit on the spinner waiting for
      // an external API round-trip.
      void sendEmail({
        to: pilotProfile.email,
        subject: template.subject,
        html: template.html,
        text: emailText,
        eventType: hasAwaitingLandingInvoice
          ? 'block_time_landing_fee_invoice'
          : 'block_time_flight_record',
        entityType: 'booking',
        entityId: input.bookingId,
        metadata: {
          billingMode: 'block_time',
          invoiceId: drawdown.out_usage_invoice_id,
          overageInvoiceId: drawdown.out_overage_invoice_id,
          landingInvoiceId: drawdown.out_landing_invoice_id,
          overflowHours: drawdown.out_overflow_hours,
          hoursAfter: drawdown.out_hours_after,
          pdfUrl: emailPdfUrl ?? null,
          landingSettlement: landingOutcome,
        },
      }).catch((error) => console.error('[finaliseStandardBookingInvoice] block time email failed:', error))
    }

    revalidatePath(`/admin/bookings/requests/${input.bookingId}`)
    revalidatePath(`/dashboard/bookings/${input.bookingId}`)
    revalidatePath('/dashboard/bookings')
    revalidatePath('/dashboard/purchases')
    revalidatePath('/dashboard')

    void emitBookingChanged({ bookingId: input.bookingId, userId: booking.booking_owner_user_id })
    void emitPaymentUpdated({ userId: booking.booking_owner_user_id, bookingId: input.bookingId })
    void emitBlockTimeUpdated(booking.booking_owner_user_id)
    void emitOpsChanged()

    // Surface a landing-fee settlement failure to the admin. Everything else
    // (drawdown, flight record, booking status) has completed successfully;
    // the landing invoice is still 'awaiting' with no payment method and can
    // be settled from the customer's profile (Block time flight invoices).
    if (discountApplyError) {
      throw new Error(
        `Flight record finalised, but the ${discountLabel} discount could not be applied: ${discountApplyError} ` +
        `The invoices were issued at the full amount — adjust them from the customer's profile.`,
      )
    }
    if (landingSettlementError) {
      throw new Error(
        `Flight record finalised, but the landing fee invoice ${drawdown.out_landing_invoice_number ?? ''} could not be routed to the chosen payment path: ${landingSettlementError} ` +
        `The invoice is still awaiting payment — settle or re-route it from the customer's profile (Block time flight invoices section).`,
      )
    }
  } else {

  const rateCents = Math.round(input.ratePerHour * 100)
  const landingChargesJson = toLandingChargesJson(input.landingCharges ?? [])

  const { data: rpcRows, error: rpcErr } = await supabase.rpc(
    'finalise_standard_booking_invoice_atomic',
    {
      p_booking_id:          input.bookingId,
      p_customer_id:         booking.booking_owner_user_id,
      p_vdo_reading:         effectiveVdoHoursRounded,
      p_rate_cents_per_hour: rateCents,
      p_landing_charges:     landingChargesJson.length > 0 ? landingChargesJson : null,
      p_admin_notes:         input.adminNotes ?? null,
      // Only sent when used, so this works before migration 130 is applied.
      ...(discountCents > 0 ? { p_discount_cents: discountCents, p_discount_reason: discountReason } : {}),
    },
  )

  if (rpcErr || !rpcRows?.[0]) {
    console.error('[finaliseStandardBookingInvoice] RPC failed', rpcErr)
    throw new Error(rpcErr?.message ?? 'Failed to finalise invoice. Please try again.')
  }

  const invoiceId = rpcRows[0].out_invoice_id as string
  const amountDueNowCents = Number(rpcRows[0].out_amount_due_now_cents ?? 0)
  const rpcFinalBookingStatus = rpcRows[0].out_final_booking_status as string
  const finalBookingStatus = billingBranch.kind === 'waived'
    ? 'completed'
    : rpcFinalBookingStatus

  const now = new Date().toISOString()

  const { error: flightRecordUpdateErr } = await supabase
    .from('flight_records')
    .update({
      tacho_start: fullReadings.tacho_start,
      tacho_stop: fullReadings.tacho_stop,
      vdo_start: fullReadings.vdo_start,
      vdo_stop: fullReadings.vdo_stop,
      air_switch_start: fullReadings.air_switch_start,
      air_switch_stop: fullReadings.air_switch_stop,
      mr_start: fullReadings.mr_start,
      mr_stop: fullReadings.mr_stop,
      oil_added: fullReadings.oil_added,
      oil_total: fullReadings.oil_total,
      fuel_added: fullReadings.fuel_added,
      fuel_returned: fullReadings.fuel_returned,
      landings: fullReadings.landings,
      customer_notes: fullReadings.notes,
      status: hasReadingChanges ? 'approved_with_correction' : 'approved',
      approved_by_user_id: adminId,
      approved_at: now,
      admin_notes: input.adminNotes ?? null,
      correction_reason: hasReadingChanges ? 'Admin adjusted aircraft readings during billing finalisation.' : null,
      updated_at: now,
    })
    .eq('id', flightRecord.id)

  if (flightRecordUpdateErr) {
    throw new Error('Failed to update the flight record with reviewed readings.')
  }

  // The aircraft-log chain anchor (start) comes from the FINALIZED baseline
  // fetched at the top of this finalisation; nothing in this request finalises
  // another log before this point, so the value is still current.
  // The admin-confirmed totals (stop - start from the form) are preserved exactly;
  // only the chain anchor (start) is refreshed. flight_records keeps the
  // hidden full readings that were reconstructed from the submitted totals.
  // as the admin review audit document.
  const approvalBaseline = billingBaseline
  const refreshedReadings = buildReadingsFromTotals(
    {
      vdo_total:        fullReadingsTotals.vdo_total ?? 0,
      tacho_total:      fullReadingsTotals.tacho_total ?? 0,
      air_switch_total: fullReadingsTotals.air_switch_total ?? 0,
      mr_total:         fullReadingsTotals.mr_total ?? 0,
      oil_added:        fullReadings.oil_added,
      oil_total:        fullReadings.oil_total,
      fuel_added:       fullReadings.fuel_added,
      fuel_returned:    fullReadings.fuel_returned,
      landings:         fullReadings.landings,
      notes:            fullReadings.notes,
    },
    approvalBaseline,
  )

  await upsertAircraftFlightLogRecord({
    aircraft_id: booking.aircraft_id,
    flight_date: new Date(booking.scheduled_start).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
    pic_user_id: booking.booking_owner_user_id,
    pic_name: booking.pic_name || snapshotProfile?.full_name || 'Pilot',
    pic_arn: booking.pic_arn || snapshotProfile?.pilot_arn || null,
    readings: refreshedReadings,
    related_booking_id: input.bookingId,
    source: 'booking_customer_post_flight',
    review_status: hasReadingChanges ? 'admin_adjusted' : 'admin_confirmed',
    updated_by: adminId,
  })

  const shouldGenerateStandardPdfNow =
    billingBranch.kind !== 'waived' &&
    !(billingBranch.kind === 'invoice' && input.submissionMode === 'mark_paid' && amountDueNowCents > 0)

  let standardPdfResult: any = null

  if (billingBranch.kind === 'waived') {
    const { error: waivedInvoiceErr } = await supabase
      .from('booking_invoices')
      .update({
        status: 'waived',
        total_paid_cents: 0,
        paid_at: now,
        updated_at: now,
      })
      .eq('id', invoiceId)
    if (waivedInvoiceErr) {
      throw new Error(`Failed to mark the booking invoice as waived: ${waivedInvoiceErr.message}`)
    }

    await supabase
      .from('bookings')
      .update({
        status: 'completed',
        updated_at: now,
      })
      .eq('id', input.bookingId)

    try {
      standardPdfResult = await generateStandardBookingInvoicePdf({ supabase, invoiceId })
      if (standardPdfResult) {
        console.log('[finaliseStandardBookingInvoice] standard booking waived invoice generated', {
          invoiceId,
          pdfUrl: standardPdfResult.pdfUrl,
        })
      }
    } catch (error) {
      console.error('[finaliseStandardBookingInvoice] standard booking waived invoice generation failed:', error)
    }
  } else if (billingBranch.kind === 'invoice' && input.submissionMode === 'mark_paid' && amountDueNowCents > 0) {
    await recordManualPayment({
      bookingId: input.bookingId,
      amountCents: amountDueNowCents,
      paymentMethod: input.manualPaymentMethod ?? null,
      note: input.adminNotes?.trim() || undefined,
      suppressEmail: true,
    })

    try {
      standardPdfResult = await generateStandardBookingInvoicePdf({ supabase, invoiceId })
      if (standardPdfResult) {
        console.log('[finaliseStandardBookingInvoice] standard booking receipt generated', {
          invoiceId,
          pdfUrl: standardPdfResult.pdfUrl,
        })
      }
    } catch (error) {
      console.error('[finaliseStandardBookingInvoice] standard booking receipt generation failed:', error)
    }
  }

  if (shouldGenerateStandardPdfNow) {
    try {
      standardPdfResult = await generateStandardBookingInvoicePdf({ supabase, invoiceId })
      if (standardPdfResult) {
        console.log('[finaliseStandardBookingInvoice] standard booking PDF generated', {
          invoiceId,
          pdfUrl: standardPdfResult.pdfUrl,
        })
      }
    } catch (error) {
      console.error('[finaliseStandardBookingInvoice] standard booking PDF generation failed:', error)
    }
  }

  await supabase.from('booking_status_history').insert({
    booking_id:         input.bookingId,
    old_status:         'pending_post_flight_review',
    new_status:         finalBookingStatus,
    changed_by_user_id: adminId,
    note: billingBranch.kind === 'waived'
      ? 'Admin waived the standard booking invoice. Booking completed.'
      : finalBookingStatus === 'completed'
        ? (billingBranch.kind === 'invoice' && input.submissionMode === 'mark_paid'
            ? 'Invoice settled by manual payment. Booking completed.'
            : discountCents > 0
              ? 'Nothing left to pay after the discount (and any account credit). Booking completed.'
              : 'Invoice settled by customer credit. Booking completed.')
        : 'Admin finalised flight billing. Payment request sent to customer.',
  })

    await supabase.from('booking_audit_events').insert({
      booking_id:    input.bookingId,
      aircraft_id:   booking.aircraft_id,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'booking_invoice_finalised',
      event_summary: `${minimumVdoOutcomeMessage ? `${minimumVdoOutcomeMessage} ` : ''}Admin finalised standard booking invoice. VDO: ${vdoReading}h @ $${input.ratePerHour}/hr.${discountSentence ? ` ${discountSentence}` : ''} Final status: ${finalBookingStatus}.`,
      new_value: {
        vdo_reading:     vdoReading,
        rate_per_hour:   input.ratePerHour,
        landing_charges: landingChargesJson,
        booking_status:  finalBookingStatus,
        review_status:   hasReadingChanges ? 'admin_adjusted' : 'admin_confirmed',
        billing_branch:  billingBranch.kind,
        ...minimumVdoAuditValue,
        payment_method:  submissionMode === 'mark_paid' ? input.manualPaymentMethod ?? null : null,
        submission_mode: submissionMode,
        payment_waived:  billingBranch.kind === 'waived',
        discount_cents:  discountCents,
        discount_reason: discountReason,
      },
    })

  const wasManuallySettled = billingBranch.kind === 'invoice' && input.submissionMode === 'mark_paid'
  const wasWaived = billingBranch.kind === 'waived'
  const isSettledByCredit = finalBookingStatus === 'completed' && !wasManuallySettled && !wasWaived
  if (!wasManuallySettled) {
    await supabase.from('verification_events').insert({
      user_id:       booking.booking_owner_user_id,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'approved',
      title: wasWaived
        ? 'Flight invoice waived'
        : isSettledByCredit
          ? (discountCents > 0 ? 'Flight invoice — nothing to pay' : 'Flight invoice settled by credit')
          : 'Flight invoice ready — payment required',
      body: `${minimumVdoOutcomeMessage ? `${minimumVdoOutcomeMessage} ` : ''}${wasWaived
        ? 'Your flight invoice has been waived by the admin team. Your booking is now complete.'
        : isSettledByCredit
          ? (discountCents > 0
              ? 'Nothing is left to pay on your flight invoice after the discount. Your booking is now complete.'
              : 'Your flight invoice has been settled using your account credit. Your booking is now complete.')
          : 'Your flight invoice has been issued. Please pay the invoice to close your booking.'}${discountSentence ? ` ${discountSentence}` : ''}`,
      is_read:      false,
      email_status: 'skipped',
    })
  }

  const { data: profileForInvoiceEmail } = await supabase
    .from('profiles')
    .select('email, full_name')
    .eq('id', booking.booking_owner_user_id)
    .single()
  if (profileForInvoiceEmail?.email) {
    const invoiceEmailPrefix = [minimumVdoOutcomeMessage, discountSentence].filter(Boolean).map((part) => `${part} `).join('')

    const [{ data: aircraftRecord }, { data: invoiceRecord }] = await Promise.all([
      booking.aircraft_id
        ? supabase.from('aircraft').select('registration, model, aircraft_type').eq('id', booking.aircraft_id).maybeSingle()
        : Promise.resolve({ data: null }),
      invoiceId
        ? supabase.from('booking_invoices').select('invoice_number, subtotal_cents, total_paid_cents, pdf_url').eq('id', invoiceId).maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    const rawType = aircraftRecord?.aircraft_type || aircraftRecord?.model || 'Cessna 172N'
    const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
    const aircraftLabel = aircraftRecord?.registration
      ? `${cleanType} (${aircraftRecord.registration})`
      : 'Cessna 172N (VH-KZG)'

    const amountFormatted = `$${((amountDueNowCents || (invoiceRecord?.subtotal_cents ?? 0)) / 100).toFixed(2)} AUD`
    const flightDateFormatted = booking.scheduled_start
      ? new Date(booking.scheduled_start).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'full' })
      : null

    const pdfUrl = standardPdfResult?.pdfUrl || invoiceRecord?.pdf_url || null

    let template
    let eventType = 'post_flight_payment_required'

    if (wasWaived) {
      eventType = 'flight_invoice_waived'
      template = flightPaymentWaivedEmail({
        bookingId: input.bookingId,
        bookingReference: booking.booking_reference,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        waiverReason: input.adminNotes || null,
        invoiceNumber: invoiceRecord?.invoice_number || null,
        message: `${invoiceEmailPrefix}Your flight invoice has been waived by the admin team. Your booking is now complete.`.trim(),
      })
    } else if (wasManuallySettled) {
      eventType = 'flight_payment_settled_manual'
      template = flightPaymentSettledEmail({
        bookingId: input.bookingId,
        bookingReference: booking.booking_reference,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountPaid: amountFormatted,
        paymentMethod: input.manualPaymentMethod ?? null,
        invoiceNumber: invoiceRecord?.invoice_number || null,
        pdfUrl: pdfUrl,
        message: `${invoiceEmailPrefix}Payment has been recorded for your flight. Your booking is now complete.`.trim(),
      })
    } else if (isSettledByCredit) {
      eventType = 'post_flight_payment_received'
      template = flightPaymentSettledEmail({
        bookingId: input.bookingId,
        bookingReference: booking.booking_reference,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountPaid: amountFormatted,
        paymentMethod: 'credit',
        invoiceNumber: invoiceRecord?.invoice_number || null,
        pdfUrl: pdfUrl,
        message: (discountCents > 0
          ? `${invoiceEmailPrefix}Nothing is left to pay on your flight invoice. Your booking is now complete.`
          : `${invoiceEmailPrefix}Your flight invoice has been settled using your account credit. Your booking is now complete.`).trim(),
      })
    } else {
      eventType = 'post_flight_payment_required'
      template = standardBookingInvoicePaymentRequiredEmail({
        bookingId: input.bookingId,
        bookingReference: booking.booking_reference,
        customerName: profileForInvoiceEmail.full_name || 'Pilot',
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountDue: amountFormatted,
        invoiceNumber: invoiceRecord?.invoice_number || null,
        pdfUrl: pdfUrl,
        customMessage: invoiceEmailPrefix ? `${invoiceEmailPrefix}Your post-flight invoice is ready. Please complete payment from your dashboard.` : undefined,
      })
    }

    // The billing write is the source of truth; email delivery can continue
    // in the background so the admin does not sit on the spinner waiting for
    // an external API round-trip.
    void sendEmail({
      to: profileForInvoiceEmail.email,
      subject: template.subject,
      html: template.html,
      eventType,
      entityType: 'booking',
      entityId: input.bookingId,
      attachments:
        eventType === 'post_flight_payment_required'
          ? undefined
          : (standardPdfResult ? [standardPdfResult.attachment] : undefined),
    }).catch((error) => console.error('[finaliseStandardBookingInvoice] email failed:', error))
  }

  // When billing closes the booking (waived / credit / mark-paid), release any
  // leftover active schedule holds. payment_pending keeps the hold until paid.
  if (finalBookingStatus === 'completed') {
    await supabase
      .from('schedule_blocks')
      .update({ status: 'cancelled' })
      .eq('related_booking_id', input.bookingId)
      .eq('status', 'active')
  }

  revalidatePath(`/admin/bookings/requests/${input.bookingId}`)
  revalidatePath(`/dashboard/bookings/${input.bookingId}`)

  void emitBookingChanged({ bookingId: input.bookingId, userId: booking.booking_owner_user_id })
  if (!wasWaived) {
    void emitPaymentUpdated({ userId: booking.booking_owner_user_id, bookingId: input.bookingId })
  }
  void emitOpsChanged()
  }
}

// ─── Admin-initiated flight record submission ─────────────────────────────────
// Admin submits post-flight readings on the customer's behalf, from any
// operational booking status and at any time (before/on/after the scheduled
// date). Creates the flight record via the same shared submission core as the
// customer path (same confirmation email fires for the customer), then
// immediately runs the same billing finalisation used for customer-submitted
// records — the readings entered here are admin-entered, so no separate review
// pass is needed. Billing branches on the customer's block time status exactly
// as it does for self-submitted records.

export async function adminSubmitFlightRecord(input: {
  bookingId: string
  date: string                     // YYYY-MM-DD flight date
  ratePerHour: number
  landingCharges?: AdminLandingCharge[]
  adminNotes?: string
  readings: TotalOnlyReadings
  submissionMode?: 'send_invoice' | 'mark_paid' | 'waived'
  manualPaymentMethod?: ManualSettlementMethod
  waiverReason?: string
  minimumVdoDecision?: MinimumVdoDecision
  discountCents?: number
  discountReason?: string
}): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new Error('VALIDATION: Flight date must be a valid date (YYYY-MM-DD).')
  }

  validateTotalOnlyReadings(input.readings)
  if (input.readings.vdo_total == null || input.readings.vdo_total <= 0) {
    throw new Error('VALIDATION: VDO total must be greater than 0.')
  }

  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .select('id, booking_type, booking_reference, aircraft_id, booking_owner_user_id, scheduled_start, scheduled_end, status, pic_name, pic_arn')
    .eq('id', input.bookingId)
    .single()

  if (bookingErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'standard') {
    throw new Error('VALIDATION: Post-flight records can only be submitted for standard bookings.')
  }

  // Refuse when a record is already in the post-flight pipeline.
  const { data: existingRecords } = await supabase
    .from('flight_records')
    .select('status, submitted_at')
    .eq('booking_id', input.bookingId)
  const hasSubmittedRecord = (existingRecords ?? []).some((record) => {
    const status = (record as { status?: string | null }).status ?? null
    if (!status) return Boolean((record as { submitted_at?: string | null }).submitted_at)
    return !['draft', 'rejected'].includes(status)
  })
  if (hasSubmittedRecord) {
    throw new Error('VALIDATION: A flight record has already been submitted for this booking.')
  }

  const scheduledStart = new Date(booking.scheduled_start)
  const scheduledEnd = new Date(booking.scheduled_end)
  const bookingSlotHours = (scheduledEnd.getTime() - scheduledStart.getTime()) / (1000 * 60 * 60)
  const minimumVdoBilling = resolveMinimumVdoBilling({
    bookingSlotHours,
    scheduledStart: booking.scheduled_start,
    scheduledEnd: booking.scheduled_end,
    actualVdoHours: input.readings.vdo_total,
    decision: input.minimumVdoDecision ?? null,
  })
  if (minimumVdoBilling.requiresDecision || minimumVdoBilling.billedVdoHours == null) {
    throw new Error(
      `VALIDATION: VDO total (${input.readings.vdo_total}h) is below the minimum ${minimumVdoBilling.minimumVdoHours}h for this booking. Choose whether to bill the minimum or the actual hours before finalising.`,
    )
  }

  const landingCharges = (input.landingCharges ?? []).filter(
    (row) => row.airportId?.trim() && Number.isInteger(row.landingCount) && row.landingCount > 0,
  )

  // The form has no separate landings total: take it from the airport rows.
  const readings = {
    ...input.readings,
    landings: input.readings.landings ?? (landingCharges.reduce((sum, row) => sum + row.landingCount, 0) || null),
  }

  await createFlightRecordForBooking(
    supabase,
    booking,
    {
      booking_id:       input.bookingId,
      date:             input.date,
      pic_name:         booking.pic_name,
      pic_arn:          booking.pic_arn,
      vdo_total:        input.readings.vdo_total,
      tacho_total:      input.readings.tacho_total,
      air_switch_total: input.readings.air_switch_total,
      mr_total:         input.readings.mr_total,
      oil_added:        input.readings.oil_added,
      oil_total:        input.readings.oil_total,
      fuel_added:       input.readings.fuel_added,
      fuel_returned:    input.readings.fuel_returned,
      landings:         readings.landings,
      landing_rows:     landingCharges.map((row) => ({
        airport_id:    row.airportId,
        landing_count: row.landingCount,
      })),
      customer_notes:   null,
    },
    { userId: adminId, role: 'admin' },
  )

  // Booking is now pending_post_flight_review — run the shared billing
  // finalisation (block time drawdown / PAYF invoice branching lives there).
  try {
    await finaliseStandardBookingInvoice({
      bookingId:      input.bookingId,
      ratePerHour:    input.ratePerHour,
      landingCharges: landingCharges.length > 0 ? landingCharges : undefined,
      adminNotes:     input.adminNotes,
      readings,
      submissionMode:  input.submissionMode,
      manualPaymentMethod: input.manualPaymentMethod,
      waiverReason:    input.waiverReason,
      minimumVdoDecision: input.minimumVdoDecision,
      discountCents:   input.discountCents,
      discountReason:  input.discountReason,
    })
  } catch (finaliseErr) {
    // Only roll back when no billing was written. If the drawdown / invoice
    // already happened (e.g. the landing-fee settlement step failed at the
    // end), rolling the booking back would leave the hours deducted on a
    // booking that looks unflown — and a retry would deduct them again.
    const rollbackDb = createAdminClient()
    const [{ data: currentBooking }, { data: usageRow }, { data: btInvoice }, { data: bookingInvoice }] = await Promise.all([
      rollbackDb.from('bookings').select('status').eq('id', input.bookingId).maybeSingle(),
      rollbackDb.from('pilot_block_time_usage').select('id').eq('booking_id', input.bookingId).limit(1).maybeSingle(),
      rollbackDb.from('invoices').select('id').eq('booking_id', input.bookingId).eq('type', 'flight').limit(1).maybeSingle(),
      rollbackDb.from('booking_invoices').select('id').eq('booking_id', input.bookingId).limit(1).maybeSingle(),
    ])
    const billingWritten =
      Boolean(usageRow || btInvoice || bookingInvoice) ||
      (currentBooking?.status != null && currentBooking.status !== 'pending_post_flight_review')

    if (billingWritten) {
      console.error('[adminSubmitFlightRecord] finalisation reported an error after billing was written — not rolling back:', finaliseErr)
      throw finaliseErr
    }

    console.error('[adminSubmitFlightRecord] finaliseStandardBookingInvoice failed before billing, rolling back created record:', finaliseErr)
    await supabase
      .from('flight_records')
      .delete()
      .eq('booking_id', input.bookingId)
      .eq('status', 'pending_review')
    await supabase
      .from('bookings')
      .update({ status: booking.status })
      .eq('id', input.bookingId)
    throw finaliseErr
  }

  // After post-flight finalisation the aircraft is free — release any leftover
  // active schedule holds (including early-finish remaining window).
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', input.bookingId)
    .eq('status', 'active')
}

/**
 * Admin approves a late cancellation and applies a cancellation charge.
 * Booking → cancelled, schedule blocks released, request → approved_charged.
 * Prefer an explicit admin-entered amount; fall back to booking.estimated_amount.
 */
export async function adminApproveCancellationCharged(
  cancellationRequestId: string,
  adminNote: string | null,
  chargeAmountDollars?: number | null,
): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: req, error: fetchErr } = await supabase
    .from('booking_cancellation_requests')
    .select(`
      id, booking_id, user_id, booking_start_time, is_within_24_hours, customer_message, status,
      bookings ( status, booking_type, aircraft_id, booking_reference, estimated_amount, estimated_hours, booking_owner_user_id )
    `)
    .eq('id', cancellationRequestId)
    .single()

  if (fetchErr || !req) throw new Error('Cancellation request not found.')
  const r = req as unknown as CancellationRequestRow
  if (r.status !== 'pending') {
    throw new Error(`VALIDATION: Request is already resolved (status: ${r.status}).`)
  }
  const booking = r.bookings
  if (!booking) throw new Error('Booking data missing from cancellation request.')

  let chargeCents = 0
  if (chargeAmountDollars != null && Number.isFinite(chargeAmountDollars)) {
    if (chargeAmountDollars <= 0) {
      throw new Error('VALIDATION: Charge amount must be greater than zero.')
    }
    chargeCents = Math.round(chargeAmountDollars * 100)
  } else if (booking.estimated_amount && booking.estimated_amount > 0) {
    chargeCents = Math.round(booking.estimated_amount * 100)
  } else {
    throw new Error('VALIDATION: Enter a charge amount greater than zero.')
  }

  const oldBookingStatus = booking.status
  const isCheckout = booking.booking_type === 'checkout'
  const lateWindowLabel = isCheckout ? '12-hour' : '24-hour'

  // Cancel the booking and set payment_status to indicate a charge is due
  const { error: bookingErr } = await supabase
    .from('bookings')
    .update({
      status:                'cancelled',
      cancellation_category: 'customer',
      payment_status:        chargeCents > 0 ? 'invoice_generated' : 'not_required',
      ...(isCheckout
        ? {
            checkout_lifecycle_status: 'cancelled_by_customer',
            cancellation_reason: `Late checkout cancellation approved — charge of $${(chargeCents / 100).toFixed(2)} applies.`,
          }
        : {}),
      updated_at:            now,
    })
    .eq('id', r.booking_id)

  if (bookingErr) throw new Error('Failed to cancel booking.')

  // Release schedule blocks
  await supabase
    .from('schedule_blocks')
    .update({ status: 'cancelled' })
    .eq('related_booking_id', r.booking_id)

  if (isCheckout) {
    await supabase
      .from('checkout_change_requests')
      .update({
        status: 'approved',
        admin_note: adminNote?.trim() || `Late cancel approved — charge applied (${chargeCents} cents).`,
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('checkout_request_id', r.booking_id)
      .eq('request_type', 'cancel')
      .eq('status', 'pending')

    await supabase
      .from('checkout_change_requests')
      .update({
        status: 'cancelled',
        admin_note: 'Superseded by approved late cancellation.',
        reviewed_by: adminId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('checkout_request_id', r.booking_id)
      .eq('request_type', 'reschedule')
      .eq('status', 'pending')

    await supabase
      .from('profiles')
      .update({ pilot_clearance_status: 'checkout_required', updated_at: now })
      .eq('id', booking.booking_owner_user_id)
  }

  // Update cancellation request
  await supabase
    .from('booking_cancellation_requests')
    .update({
      status:             'approved_charged',
      admin_note:         adminNote?.trim() || null,
      decided_by:         adminId,
      decided_at:         now,
      charge_amount_cents: chargeCents,
      updated_at:         now,
    })
    .eq('id', cancellationRequestId)

  const chargeDisplay = chargeCents > 0 ? `$${(chargeCents / 100).toFixed(2)}` : 'to be determined'
  const historyNote = adminNote?.trim()
    ? `Booking cancelled inside ${lateWindowLabel} window. Cancellation charge of ${chargeDisplay} applies. Admin note: ${adminNote.trim()}`
    : `Booking cancelled inside ${lateWindowLabel} window. Cancellation charge of ${chargeDisplay} applies. Please contact operations to arrange payment.`

  await supabase.from('booking_status_history').insert({
    booking_id:         r.booking_id,
    old_status:         oldBookingStatus,
    new_status:         'cancelled',
    changed_by_user_id: adminId,
    note:               historyNote,
  })

  await supabase.from('booking_audit_events').insert({
    booking_id:    r.booking_id,
    aircraft_id:   booking.aircraft_id,
    actor_user_id: adminId,
    actor_role:    'admin',
    event_type:    'cancellation_approved_charged',
    event_summary: `Admin approved cancellation with charge (${chargeDisplay}).`,
    new_value:     { status: 'cancelled', charge: 'applied', charge_cents: chargeCents, admin_note: adminNote },
  })

  // Notify customer
  const { data: notifyData } = await supabase
    .from('bookings')
    .select('booking_reference, profiles:booking_owner_user_id ( full_name, email )')
    .eq('id', r.booking_id)
    .single()

  if (notifyData) {
    const prof  = Array.isArray(notifyData.profiles) ? notifyData.profiles[0] : notifyData.profiles
    const email = (prof as { email?: string | null } | null)?.email
    if (email) {
      notifyBookingCancelled({
        customerEmail: email,
        customerName:  (prof as { full_name?: string | null } | null)?.full_name ?? 'Pilot',
        ref:           notifyData.booking_reference ?? r.booking_id.slice(0, 8).toUpperCase(),
        reason: chargeCents > 0
          ? `Your cancellation request has been approved. As the booking was cancelled inside the ${lateWindowLabel} window, a cancellation charge of ${chargeDisplay} applies. Please contact operations to arrange payment.`
          : 'Your cancellation request has been approved. A cancellation charge may apply — please contact operations.',
        bookingId: r.booking_id,
      }).catch(e => console.error('[adminApproveCancellationCharged] notification error:', e))
    }
  }

  revalidatePath('/admin')
  revalidatePath('/admin/bookings/cancellations')
  revalidatePath(`/admin/bookings/requests/${r.booking_id}`)
  revalidatePath(`/dashboard/bookings/${r.booking_id}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard/checkout')
  revalidatePath('/admin/checkouts/cancelled')

  void emitBookingChanged({ bookingId: r.booking_id, userId: booking.booking_owner_user_id })
  if (isCheckout) void emitClearanceUpdated(booking.booking_owner_user_id)
  void emitPaymentUpdated({ userId: booking.booking_owner_user_id, bookingId: r.booking_id })
  void emitOpsChanged()
}

export async function assignInstructor(bookingId: string, instructorId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  // 1. Load booking and guard state
  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, booking_owner_user_id, aircraft_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }
  if (booking.status !== 'checkout_requested') {
    throw new Error(`VALIDATION: Cannot assign instructor for checkout booking with status '${booking.status}'.`)
  }
  if (instructorId === booking.booking_owner_user_id) {
    throw new Error('VALIDATION: A pilot cannot be assigned as their own instructor.')
  }

  // 2. Grant instructor role idempotently
  const { error: roleErr } = await supabase
    .from('user_roles')
    .upsert({
      user_id: instructorId,
      role: 'instructor',
      granted_by: adminId,
    }, { onConflict: 'user_id, role' })

  if (roleErr) throw new Error(`Failed to grant instructor role: ${roleErr.message}`)

  // 3. Flip any existing active assignment to inactive
  const { error: deactivateErr } = await supabase
    .from('checkout_instructor_assignments')
    .update({ is_active: false })
    .eq('checkout_id', bookingId)
    .eq('is_active', true)

  if (deactivateErr) throw new Error(`Failed to deactivate prior assignment: ${deactivateErr.message}`)

  // 4. Insert the new active assignment row
  const { data: assignment, error: assignErr } = await supabase
    .from('checkout_instructor_assignments')
    .insert({
      checkout_id: bookingId,
      instructor_id: instructorId,
      assigned_by: adminId,
      status: 'pending',
      is_active: true,
    })
    .select('id')
    .single()

  if (assignErr || !assignment) throw new Error(`Failed to insert assignment: ${assignErr?.message}`)

  // 5. Audit event
  const { data: instructorProfile } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', instructorId)
    .single()
  
  const instructorName = instructorProfile?.full_name || instructorProfile?.email || instructorId

  await supabase.from('booking_audit_events').insert({
    booking_id: bookingId,
    aircraft_id: booking.aircraft_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'instructor_assigned',
    event_summary: `Admin assigned ${instructorName} as instructor.`,
    new_value: { assignment_id: assignment.id, instructor_id: instructorId },
  })

  revalidatePath(`/admin/bookings/requests/${bookingId}`)

  void emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id })
  void emitOpsChanged()
}

export async function assignSelfAsInstructor(bookingId: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  // 1. Load booking and guard state
  const { data: booking, error: fetchErr } = await supabase
    .from('bookings')
    .select('status, booking_type, booking_owner_user_id, aircraft_id')
    .eq('id', bookingId)
    .single()

  if (fetchErr || !booking) throw new Error('Booking not found.')
  if (booking.booking_type !== 'checkout') {
    throw new Error('VALIDATION: This booking is not a checkout booking.')
  }
  if (booking.status !== 'checkout_requested') {
    throw new Error(`VALIDATION: Cannot assign instructor for checkout booking with status '${booking.status}'.`)
  }
  if (adminId === booking.booking_owner_user_id) {
    throw new Error('VALIDATION: A pilot cannot be assigned as their own instructor.')
  }

  // 2. Grant instructor role idempotently (to adminId)
  const { error: roleErr } = await supabase
    .from('user_roles')
    .upsert({
      user_id: adminId,
      role: 'instructor',
      granted_by: adminId,
    }, { onConflict: 'user_id, role' })

  if (roleErr) throw new Error(`Failed to grant instructor role: ${roleErr.message}`)

  // 3. Flip any existing active assignment to inactive
  const { error: deactivateErr } = await supabase
    .from('checkout_instructor_assignments')
    .update({ is_active: false })
    .eq('checkout_id', bookingId)
    .eq('is_active', true)

  if (deactivateErr) throw new Error(`Failed to deactivate prior assignment: ${deactivateErr.message}`)

  // 4. Insert the new active assignment row (accepted)
  const { data: assignment, error: assignErr } = await supabase
    .from('checkout_instructor_assignments')
    .insert({
      checkout_id: bookingId,
      instructor_id: adminId,
      assigned_by: adminId,
      status: 'accepted',
      is_active: true,
      responded_at: now,
    })
    .select('id')
    .single()

  if (assignErr || !assignment) throw new Error(`Failed to insert assignment: ${assignErr?.message}`)

  // 5. Audit event
  await supabase.from('booking_audit_events').insert({
    booking_id: bookingId,
    aircraft_id: booking.aircraft_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'instructor_self_assigned',
    event_summary: `Admin self-assigned as instructor.`,
    new_value: { assignment_id: assignment.id, instructor_id: adminId },
  })

  revalidatePath(`/admin/bookings/requests/${bookingId}`)

  void emitBookingChanged({ bookingId, userId: booking.booking_owner_user_id })
  void emitOpsChanged()
}

export async function uploadAdminRefundReceipt(
  formData: FormData,
): Promise<{ storagePath: string }> {
  const { adminId } = await requireAdmin()
  const file = formData.get('file') as File | null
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

  const fileExt = file.name.split('.').pop() || 'png'
  const filePath = `refunds/${bookingId}/${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`
  const adminSupabase = createAdminClient()

  let uploadError = (await adminSupabase.storage
    .from('bank_transfer_receipts')
    .upload(filePath, file, { contentType: file.type, upsert: false })).error

  if (uploadError) {
    const fallbackRes = await adminSupabase.storage
      .from('flight_record_evidence')
      .upload(filePath, file, { contentType: file.type, upsert: false })
    uploadError = fallbackRes.error
  }

  if (uploadError) {
    console.error('[uploadAdminRefundReceipt] upload error:', uploadError)
    throw new Error('Failed to upload refund payment receipt. Please try again.')
  }

  return { storagePath: filePath }
}

export async function saveActualHoursRefundDecision(input: {
  booking_id: string
  flight_record_id: string
  review: {
    status: 'accepted' | 'declined'
    refund_amount_cents?: number | null
    refund_reference?: string | null
    refund_receipt_path?: string | null
    admin_notes?: string | null
  }
}): Promise<void> {
  const { adminId } = await requireAdmin()
  const supabase = createAdminClient()
  const now = new Date().toISOString()

  // Fetch the invoice for this booking
  const { data: bookingInvoice, error: invFetchErr } = await supabase
    .from('booking_invoices')
    .select('id, admin_notes, customer_id, booking_id')
    .eq('booking_id', input.booking_id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (invFetchErr || !bookingInvoice) {
    console.error('[saveActualHoursRefundDecision] Error fetching booking invoice:', invFetchErr)
    throw new Error('Could not find booking invoice to record refund decision.')
  }

  let parsedNotes: Record<string, any> = {}
  try {
    if (typeof bookingInvoice.admin_notes === 'string') {
      parsedNotes = JSON.parse(bookingInvoice.admin_notes)
    } else if (bookingInvoice.admin_notes && typeof bookingInvoice.admin_notes === 'object') {
      parsedNotes = { ...bookingInvoice.admin_notes }
    }
  } catch {
    parsedNotes = {}
  }

  const existingRefundReq = parsedNotes.actual_hours_refund_request || {}
  parsedNotes.actual_hours_refund_request = {
    ...existingRefundReq,
    status: input.review.status,
    refund_amount_cents: input.review.refund_amount_cents ?? existingRefundReq.difference_amount_cents ?? 0,
    refund_reference: input.review.refund_reference ?? null,
    refund_receipt_path: input.review.refund_receipt_path ?? existingRefundReq.refund_receipt_path ?? null,
    admin_notes: input.review.admin_notes ?? null,
    reviewed_at: now,
    reviewed_by_user_id: adminId,
  }

  const { error: invUpdateErr } = await supabase
    .from('booking_invoices')
    .update({
      admin_notes: JSON.stringify(parsedNotes),
      updated_at: now,
    })
    .eq('id', bookingInvoice.id)

  if (invUpdateErr) {
    console.error('[saveActualHoursRefundDecision] Failed to update booking invoice admin_notes:', invUpdateErr)
    throw new Error('Failed to save refund decision to invoice.')
  }

  // Also record in booking_audit_events
  await supabase.from('booking_audit_events').insert({
    booking_id: input.booking_id,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'actual_hours_refund_reviewed',
    event_summary: input.review.status === 'accepted'
      ? `Admin accepted actual hours refund request ($${(((input.review.refund_amount_cents ?? 0) / 100).toFixed(2))}, Ref: ${input.review.refund_reference || 'N/A'}).`
      : 'Admin declined actual hours refund request. Minimum policy enforced.',
    new_value: input.review as any,
  })

  // If refund is accepted, record in customer_payment_ledger as a refund entry
  if (input.review.status === 'accepted' && (input.review.refund_amount_cents ?? 0) > 0 && bookingInvoice.customer_id) {
    try {
      await supabase.from('customer_payment_ledger').insert({
        customer_id: bookingInvoice.customer_id,
        booking_id: input.booking_id,
        invoice_id: bookingInvoice.id,
        invoice_source_type: 'booking',
        amount_cents: input.review.refund_amount_cents,
        entry_type: 'refund',
        payment_method: 'bank_transfer',
        note: `Actual hours refund ($${(((input.review.refund_amount_cents ?? 0) / 100).toFixed(2))}) - Ref: ${input.review.refund_reference || 'N/A'}`,
        created_by: adminId,
      })
    } catch (ledgerErr) {
      console.warn('[saveActualHoursRefundDecision] ledger insert note:', ledgerErr)
    }
  }

  revalidatePath(`/admin/bookings/post-flight/${input.booking_id}`)
  revalidatePath(`/admin/bookings/post-flight/${input.flight_record_id}`)
  revalidatePath('/admin/bookings')
  revalidatePath('/dashboard/billing')
}

