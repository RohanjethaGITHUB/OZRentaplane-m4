import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { getCampaignTitle } from '@/lib/promotions'
import { approveBlockTimeBankTransfer, approveBlockTimeTopupBankTransfer } from '@/lib/payments/block-time-bank-transfer'
import { approveCheckoutBankTransferCore, confirmStandardBankTransferCore } from '@/lib/payments/bank-transfer-approval'

/**
 * A "payable" is what the customer is paying for by bank transfer. This file
 * is the only place that knows how each of the four flows stores it.
 *
 *   bt_purchase – pilot_block_time_purchases.id
 *   bt_topup    – block_time_bank_transfer_submissions.id (kind 'topup')
 *   checkout    – checkout_invoices.id
 *   booking     – booking_invoices.id (pay-as-you-fly)
 *   bt_flight   – bookings.id (block-time landing / extra-hours invoices)
 */
export type XeroSourceType = 'bt_purchase' | 'bt_topup' | 'checkout' | 'booking' | 'bt_flight'

export type SubmissionTable =
  | 'block_time_bank_transfer_submissions'
  | 'checkout_bank_transfer_submissions'
  | 'booking_bank_transfer_submissions'

export type XeroSource = {
  sourceType: XeroSourceType
  sourceId: string
  customerId: string | null
  bookingId: string | null
  purchaseId: string | null
}

/**
 *   open      – still to be paid (a receipt may or may not be waiting)
 *   paid      – settled on the website (approved by an admin, or by Xero)
 *   cancelled – nothing to collect any more: rejected, refunded, waived,
 *               cancelled or deleted
 */
export type PayableStatus = 'open' | 'paid' | 'cancelled'

export type PayableState = {
  status: PayableStatus
  expectedCents: number
  /** Latest receipt still 'pending_review' — what an approval would act on. */
  pendingSubmissionId: string | null
  latestSubmissionStatus: string | null
  reference: string | null
  description: string
  customerId: string | null
  bookingId: string | null
  purchaseId: string | null
  /**
   * Set when the website itself must not be approved automatically yet, even
   * if Xero shows it paid (e.g. the flight readings still need an admin).
   */
  holdReason?: string | null
}

/**
 * A flight record submitted together with its payment is approved by the
 * admin's post-flight review, which also writes the meter history. Auto-
 * approving the payment first would complete the booking without that review.
 */
async function postFlightReviewHold(admin: SupabaseClient, bookingId: string | null): Promise<string | null> {
  if (!bookingId) return null
  const { data: booking } = await admin.from('bookings').select('status').eq('id', bookingId).maybeSingle()
  return booking?.status === 'pending_post_flight_review'
    ? 'Paid in Xero — approve the flight readings to complete this booking.'
    : null
}

function one<T>(value: T | T[] | null | undefined): T | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null
}

const cancelled = (description: string, extra: Partial<PayableState> = {}): PayableState => ({
  status: 'cancelled',
  expectedCents: 0,
  pendingSubmissionId: null,
  latestSubmissionStatus: null,
  reference: null,
  description,
  customerId: null,
  bookingId: null,
  purchaseId: null,
  ...extra,
})

/** A rejected latest receipt means nothing is expected until a new one arrives. */
/**
 * What the Xero invoice line says for a block-time package, e.g.
 * "Regular Block package · End of Year Sale (25 hrs + 1 bonus hr)", or
 * "Starter Block package (10 hrs)" when no sale applied.
 */
function blockTimeLine(opts: { packageName: string; kind: 'package' | 'top-up'; hours: number; bonusHours: number; saleName: string | null }): string {
  const base = /\bblock$/i.test(opts.packageName.trim())
    ? `${opts.packageName.trim()} ${opts.kind}`
    : `${opts.packageName.trim()} block time ${opts.kind}`
  const sale = opts.saleName ? ` · ${opts.saleName}` : ''
  const bonus = opts.bonusHours > 0 ? ` + ${opts.bonusHours} bonus hr${opts.bonusHours === 1 ? '' : 's'}` : ''
  return `${base}${sale} (${opts.hours} hrs${bonus})`
}

function openOrRejected(latestStatus: string | null): PayableStatus {
  return latestStatus === 'rejected' ? 'cancelled' : 'open'
}

// ─── Submission → payable ────────────────────────────────────────────────────

export async function resolveSourceFromSubmission(
  admin: SupabaseClient,
  table: SubmissionTable,
  submissionId: string,
): Promise<XeroSource | null> {
  if (table === 'block_time_bank_transfer_submissions') {
    const { data: sub } = await admin
      .from(table)
      .select('id, purchase_id, customer_id, kind')
      .eq('id', submissionId)
      .maybeSingle()
    if (!sub) return null
    return sub.kind === 'topup'
      ? { sourceType: 'bt_topup', sourceId: sub.id, customerId: sub.customer_id, bookingId: null, purchaseId: sub.purchase_id }
      : { sourceType: 'bt_purchase', sourceId: sub.purchase_id, customerId: sub.customer_id, bookingId: null, purchaseId: sub.purchase_id }
  }

  if (table === 'checkout_bank_transfer_submissions') {
    const { data: sub } = await admin
      .from(table)
      .select('id, invoice_id, booking_id, customer_id')
      .eq('id', submissionId)
      .maybeSingle()
    if (!sub) return null
    return { sourceType: 'checkout', sourceId: sub.invoice_id, customerId: sub.customer_id, bookingId: sub.booking_id, purchaseId: null }
  }

  const { data: sub } = await admin
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, booking_id, customer_id')
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub) return null

  const { data: bookingInvoice } = await admin.from('booking_invoices').select('id').eq('id', sub.invoice_id).maybeSingle()
  if (bookingInvoice) {
    return { sourceType: 'booking', sourceId: sub.invoice_id, customerId: sub.customer_id, bookingId: sub.booking_id, purchaseId: null }
  }
  return { sourceType: 'bt_flight', sourceId: sub.booking_id, customerId: sub.customer_id, bookingId: sub.booking_id, purchaseId: null }
}

// ─── Current state of a payable ──────────────────────────────────────────────

export async function getPayableState(
  admin: SupabaseClient,
  sourceType: XeroSourceType,
  sourceId: string,
): Promise<PayableState> {
  switch (sourceType) {
    case 'bt_purchase': {
      const { data: purchase } = await admin
        .from('pilot_block_time_purchases')
        .select('id, user_id, status, amount_paid, hours_purchased, bonus_hours, promotion_id, package:block_time_packages ( name )')
        .eq('id', sourceId)
        .maybeSingle()
      if (!purchase) return cancelled('Block time package (reservation removed)', { purchaseId: sourceId })

      const { data: latest } = await admin
        .from('block_time_bank_transfer_submissions')
        .select('id, status, reference, promotion_id, promo_bonus_hours')
        .eq('purchase_id', sourceId)
        .eq('kind', 'purchase')
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      const name = (one(purchase.package as any) as { name?: string } | null)?.name ?? 'Block Time'
      const status: PayableStatus =
        purchase.status === 'pending'
          ? openOrRejected(latest?.status ?? null)
          : ['active', 'exhausted', 'expired'].includes(purchase.status)
            ? 'paid'
            : 'cancelled'
      return {
        status,
        expectedCents: Math.round(Number(purchase.amount_paid) * 100),
        pendingSubmissionId: latest?.status === 'pending_review' ? latest.id : null,
        latestSubmissionStatus: latest?.status ?? null,
        reference: latest?.reference ?? null,
        description: blockTimeLine({
          packageName: name,
          kind: 'package',
          hours: Number(purchase.hours_purchased),
          // Sale terms are locked on the receipt when it is submitted; the
          // purchase only gets them once it is approved.
          bonusHours: Number(latest?.promo_bonus_hours ?? (purchase as { bonus_hours?: number | null }).bonus_hours ?? 0),
          saleName: await getCampaignTitle(
            admin,
            latest?.promotion_id ?? (purchase as { promotion_id?: string | null }).promotion_id,
          ),
        }),
        customerId: purchase.user_id,
        bookingId: null,
        purchaseId: purchase.id,
      }
    }

    case 'bt_topup': {
      const { data: sub } = await admin
        .from('block_time_bank_transfer_submissions')
        .select('id, purchase_id, customer_id, status, reference, topup_hours, topup_amount, promotion_id, promo_bonus_hours, purchase:pilot_block_time_purchases ( package:block_time_packages ( name ) )')
        .eq('id', sourceId)
        .eq('kind', 'topup')
        .maybeSingle()
      if (!sub) return cancelled('Block time top-up (receipt removed)')

      const name =
        (one((one(sub.purchase as any) as { package?: unknown } | null)?.package as any) as { name?: string } | null)?.name ??
        'Block Time'
      const status: PayableStatus =
        sub.status === 'approved' ? 'paid' : sub.status === 'rejected' ? 'cancelled' : 'open'
      return {
        status,
        expectedCents: Math.round(Number(sub.topup_amount ?? 0) * 100),
        pendingSubmissionId: sub.status === 'pending_review' ? sub.id : null,
        latestSubmissionStatus: sub.status,
        reference: sub.reference ?? null,
        description: blockTimeLine({
          packageName: name,
          kind: 'top-up',
          hours: Number(sub.topup_hours ?? 0),
          bonusHours: Number((sub as { promo_bonus_hours?: number | null }).promo_bonus_hours ?? 0),
          saleName: await getCampaignTitle(admin, (sub as { promotion_id?: string | null }).promotion_id),
        }),
        customerId: sub.customer_id,
        bookingId: null,
        purchaseId: sub.purchase_id,
      }
    }

    case 'checkout': {
      const { data: inv } = await admin
        .from('checkout_invoices')
        .select('id, status, booking_id, customer_id, invoice_number, subtotal_cents, advance_applied_cents, total_paid_cents')
        .eq('id', sourceId)
        .maybeSingle()
      if (!inv) return cancelled('Checkout flight (invoice removed)')

      const { data: latest } = await admin
        .from('checkout_bank_transfer_submissions')
        .select('id, status, reference')
        .eq('invoice_id', sourceId)
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      const status: PayableStatus =
        inv.status === 'payment_required' ? openOrRejected(latest?.status ?? null) : inv.status === 'paid' ? 'paid' : 'cancelled'
      // Same amount approve_bank_transfer_atomic records.
      const due = Math.max(
        Number(inv.subtotal_cents ?? 0) - Number(inv.advance_applied_cents ?? 0) - Number(inv.total_paid_cents ?? 0),
        0,
      )
      return {
        status,
        expectedCents: status === 'paid' ? Number(inv.total_paid_cents ?? 0) : due,
        pendingSubmissionId: latest?.status === 'pending_review' ? latest.id : null,
        latestSubmissionStatus: latest?.status ?? null,
        reference: latest?.reference || inv.invoice_number || null,
        description: `Checkout flight ${inv.invoice_number ?? ''}`.trim(),
        customerId: inv.customer_id,
        bookingId: inv.booking_id,
        purchaseId: null,
      }
    }

    case 'booking': {
      const { data: inv } = await admin
        .from('booking_invoices')
        .select('id, status, booking_id, customer_id, invoice_number, subtotal_cents, advance_applied_cents')
        .eq('id', sourceId)
        .maybeSingle()
      if (!inv) return cancelled('Flight (invoice removed)')

      const { data: latest } = await admin
        .from('booking_bank_transfer_submissions')
        .select('id, status, reference')
        .eq('invoice_id', sourceId)
        .order('submitted_at', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      const status: PayableStatus = ['payment_required', 'bank_transfer_pending_review'].includes(inv.status)
        ? openOrRejected(latest?.status ?? null)
        : inv.status === 'paid'
          ? 'paid'
          : 'cancelled'
      return {
        status,
        // Same amount approve_standard_bank_transfer_atomic records.
        expectedCents: Math.max(Number(inv.subtotal_cents ?? 0) - Number(inv.advance_applied_cents ?? 0), 0),
        pendingSubmissionId: latest?.status === 'pending_review' ? latest.id : null,
        latestSubmissionStatus: latest?.status ?? null,
        reference: latest?.reference || inv.invoice_number || null,
        description: `Flight ${inv.invoice_number ?? ''}`.trim(),
        customerId: inv.customer_id,
        bookingId: inv.booking_id,
        purchaseId: null,
        holdReason: status === 'open' ? await postFlightReviewHold(admin, inv.booking_id) : null,
      }
    }

    case 'bt_flight': {
      const { data: invoices } = await admin
        .from('invoices')
        .select('id, status, total, user_id, invoice_number, created_at')
        .eq('booking_id', sourceId)
        .eq('billing_mode', 'block_time')
        .order('created_at', { ascending: true })
      const rows = invoices ?? []
      if (rows.length === 0) return cancelled('Block time flight charges (invoices removed)', { bookingId: sourceId })

      const openRows = rows.filter((r) => ['awaiting', 'bank_transfer_pending_review'].includes(r.status))
      const { data: latest } = await admin
        .from('booking_bank_transfer_submissions')
        .select('id, status, reference')
        .eq('booking_id', sourceId)
        .in('invoice_id', rows.map((r) => r.id))
        .order('submitted_at', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      const status: PayableStatus =
        openRows.length > 0
          ? openOrRejected(latest?.status ?? null)
          : rows.some((r) => r.status === 'paid')
            ? 'paid'
            : 'cancelled'
      const sumCents = (list: typeof rows) => list.reduce((acc, r) => acc + Math.round(Number(r.total ?? 0) * 100), 0)
      return {
        status,
        // Same invoices confirmStandardBankTransferCore settles together.
        expectedCents: openRows.length > 0 ? sumCents(openRows) : sumCents(rows.filter((r) => r.status === 'paid')),
        pendingSubmissionId: latest?.status === 'pending_review' ? latest.id : null,
        latestSubmissionStatus: latest?.status ?? null,
        reference: latest?.reference || openRows[0]?.invoice_number || rows[0]?.invoice_number || null,
        description: `Flight charges ${openRows.map((r) => r.invoice_number).filter(Boolean).join(', ') || ''}`.trim(),
        customerId: rows[0]?.user_id ?? null,
        bookingId: sourceId,
        purchaseId: null,
        holdReason: status === 'open' ? await postFlightReviewHold(admin, sourceId) : null,
      }
    }
  }
}

// ─── Approve exactly like the admin button, with no admin user ───────────────

export async function approvePayableViaXero(
  admin: SupabaseClient,
  link: { source_type: XeroSourceType; source_id: string; booking_id: string | null; purchase_id: string | null },
  submissionId: string,
): Promise<void> {
  switch (link.source_type) {
    case 'bt_purchase': {
      const result = await approveBlockTimeBankTransfer(admin, submissionId, null)
      revalidateBlockTime(result.purchaseId, result.userId)
      return
    }
    case 'bt_topup': {
      const result = await approveBlockTimeTopupBankTransfer(admin, submissionId, null)
      revalidateBlockTime(result.purchaseId, result.userId)
      return
    }
    case 'checkout': {
      if (!link.booking_id) throw new Error('Checkout payment has no booking.')
      await approveCheckoutBankTransferCore(admin, submissionId, link.booking_id, null)
      return
    }
    case 'booking':
    case 'bt_flight': {
      if (!link.booking_id) throw new Error('Flight payment has no booking.')
      await confirmStandardBankTransferCore(admin, submissionId, link.booking_id, null)
      return
    }
  }
}

function revalidateBlockTime(purchaseId: string, userId: string) {
  try {
    revalidatePath('/dashboard')
    revalidatePath('/dashboard/pricing')
    revalidatePath('/dashboard/purchases')
    revalidatePath(`/dashboard/purchases/${purchaseId}/bank-transfer`)
    revalidatePath('/admin')
    revalidatePath('/admin/block-time-purchases')
    revalidatePath(`/admin/block-time-purchases/${purchaseId}`)
    revalidatePath(`/admin/users/${userId}`)
  } catch {
    // revalidatePath is unavailable outside a request (e.g. a script) — harmless.
  }
}

/** Where an admin reviews this payable on the website. */
export function adminPathForLink(link: { source_type: XeroSourceType; booking_id: string | null; purchase_id: string | null }): string {
  if ((link.source_type === 'bt_purchase' || link.source_type === 'bt_topup') && link.purchase_id) {
    return `/admin/block-time-purchases/${link.purchase_id}`
  }
  if (link.booking_id) return `/admin/bookings/requests/${link.booking_id}`
  return '/admin/settings/xero'
}
