/**
 * Builds the transaction list shown on an admin customer profile (Billing tab).
 *
 * Money is recorded in several tables: rental and checkout invoices, block time
 * purchases / top-ups, and customer_payment_ledger (payments, credits, refunds).
 * Each invoice becomes one row; ledger payments that belong to a listed invoice
 * are skipped so nothing is counted twice.
 */

export type CustomerTransactionStatus =
  | 'paid'
  | 'review'
  | 'unpaid'
  | 'waived'
  | 'failed'
  | 'cancelled'
  | 'refund'
  | 'credit'

export type CustomerTransaction = {
  id: string
  /** Paid / submitted / issued date, whichever is most relevant for the status. */
  date: string | null
  title: string
  reference: string | null
  invoiceNumber: string | null
  flightDate: string | null
  method: string | null
  status: CustomerTransactionStatus
  /** Signed: refunds and used credit are negative. */
  amountCents: number
  /** Amount of an unpaid / in-review row that is still to be received. */
  outstandingCents: number
  /** Net effect on "total paid". Credit movements are 0 (the invoice they pay is counted). */
  paidCents: number
  note: string | null
  href: string | null
  invoiceUrl: string | null
}

export type CustomerTransactionSummary = {
  paidCents: number
  reviewCents: number
  reviewCount: number
  unpaidCents: number
  unpaidCount: number
}

type Row = Record<string, any>

export type CustomerTransactionSources = {
  bookings: Row[]
  bookingInvoices: Row[]
  checkoutInvoices: Row[]
  /** `invoices` rows of type 'flight' (block time overage / landing fees). */
  flightInvoices: Row[]
  /** Booking and checkout bank transfer submissions, newest first. */
  submissions: Row[]
  ledger: Row[]
  blockPurchases: Row[]
  blockTopups: Row[]
  /** Block time bank transfer submissions, newest first. */
  blockSubmissions: Row[]
}

const LEDGER_PAYMENT_TYPES = ['stripe_payment', 'bank_transfer']
const CREDIT_TITLES: Record<string, string> = {
  advance_credit: 'Credit added',
  advance_applied: 'Credit used',
  manual_adjustment: 'Credit adjustment',
  credit_reversed: 'Credit reversed',
  credit_refunded: 'Credit refunded',
}
const CANCELLED_BOOKING_STATUSES = ['cancelled', 'rejected', 'expired', 'no_show']
/** An unpaid invoice on these bookings is left over from an abandoned card checkout. */
const ABANDONED_INVOICE_BOOKING_STATUSES = [
  'confirmed',
  'ready_for_dispatch',
  'dispatched',
  'awaiting_flight_record',
  'flight_record_overdue',
]

const toCents = (dollars: unknown) => Math.round(Number(dollars ?? 0) * 100)

function one<T>(value: T | T[] | null | undefined): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null
}

function parseRefundRequest(adminNotes: unknown): Row | null {
  try {
    const parsed = typeof adminNotes === 'string' ? JSON.parse(adminNotes) : adminNotes
    return (parsed as Row | null)?.actual_hours_refund_request ?? null
  } catch {
    return null
  }
}

export function buildCustomerTransactions(src: CustomerTransactionSources): CustomerTransaction[] {
  const rows: CustomerTransaction[] = []
  const bookingsById = new Map(src.bookings.map((b) => [b.id as string, b]))
  const coveredInvoiceIds = new Set<string>()
  const coveredBookingIds = new Set<string>()

  const bookingLink = (bookingId: string | null | undefined) =>
    bookingId ? `/admin/bookings/requests/${bookingId}` : null

  const ledgerMethodFor = (invoiceId: string) =>
    src.ledger.find(
      (l) => l.invoice_id === invoiceId && LEDGER_PAYMENT_TYPES.includes(l.entry_type) && l.payment_method,
    )?.payment_method ?? null

  const addInvoice = (inv: Row, title: string) => {
    const booking = inv.booking_id ? bookingsById.get(inv.booking_id) : null
    const submission = src.submissions.find(
      (s) => s.invoice_id === inv.id || (inv.booking_id && s.booking_id === inv.booking_id),
    )
    const inReview = inv.status === 'bank_transfer_pending_review' || submission?.status === 'pending_review'
    const receivedCents = Math.max(Number(inv.total_paid_cents ?? 0), Number(inv.advance_applied_cents ?? 0))

    coveredInvoiceIds.add(inv.id)
    if (inv.booking_id) coveredBookingIds.add(inv.booking_id)

    if (inv.status === 'draft') return
    if (
      inv.status === 'payment_required' &&
      receivedCents === 0 &&
      !submission &&
      booking?.booking_type === 'standard' &&
      ABANDONED_INVOICE_BOOKING_STATUSES.includes(booking.status)
    ) {
      return
    }

    let status: CustomerTransactionStatus
    if (inv.status === 'paid') status = 'paid'
    else if (inv.status === 'waived') status = 'waived'
    else if (inv.status === 'void' || CANCELLED_BOOKING_STATUSES.includes(booking?.status)) status = 'cancelled'
    else if (inReview) status = 'review'
    else if (inv.status === 'failed') status = 'failed'
    else status = 'unpaid'

    const amountCents = Number(inv.subtotal_cents ?? inv.stripe_amount_due_cents ?? 0)
    const isOpen = status === 'review' || status === 'unpaid'
    // An admin can close an invoice for less than its total, so count what was actually received.
    const collectedCents = Number(inv.total_paid_cents ?? 0) + Number(inv.advance_applied_cents ?? 0)
    const settledCents = collectedCents > 0 ? Math.min(amountCents, collectedCents) : amountCents
    const method =
      status === 'paid'
        ? ledgerMethodFor(inv.id) ?? inv.payment_method
        : status === 'review'
          ? 'bank_transfer'
          : null

    rows.push({
      id: inv.id,
      date:
        status === 'paid'
          ? inv.paid_at ?? inv.created_at
          : status === 'review'
            ? submission?.submitted_at ?? inv.created_at
            : inv.created_at,
      title,
      reference: booking?.booking_reference ?? null,
      invoiceNumber: inv.invoice_number ?? null,
      flightDate: booking?.scheduled_start ?? null,
      method: amountCents === 0 ? null : method ?? null,
      status,
      amountCents,
      outstandingCents: isOpen ? Math.max(0, amountCents - receivedCents) : 0,
      paidCents: status === 'paid' ? settledCents : isOpen ? receivedCents : 0,
      note:
        isOpen && receivedCents > 0
          ? `$${(receivedCents / 100).toFixed(2)} already paid`
          : status === 'paid' && settledCents < amountCents
            ? `Marked paid with $${(settledCents / 100).toFixed(2)} received`
            : null,
      href: bookingLink(inv.booking_id),
      invoiceUrl: inv.booking_id ? `/dashboard/bookings/${inv.booking_id}/invoice` : null,
    })
  }

  src.bookingInvoices.forEach((inv) => addInvoice(inv, 'Aircraft rental'))
  src.checkoutInvoices.forEach((inv) => addInvoice(inv, 'Checkout flight'))

  for (const inv of src.flightInvoices) {
    if (inv.booking_id && coveredBookingIds.has(inv.booking_id)) continue
    const lineTypes: string[] = (inv.invoice_line_items ?? []).map((item: Row) => item.type)
    const isLandingOnly = lineTypes.length > 0 && lineTypes.every((t) => t === 'landing_fee')
    // Hours drawn from a package are not a payment; they are listed in the block time section.
    if (!inv.is_block_time_overage && !isLandingOnly) continue
    if (inv.status === 'draft') continue

    coveredInvoiceIds.add(inv.id)
    const booking = inv.booking_id ? bookingsById.get(inv.booking_id) : null
    const status: CustomerTransactionStatus =
      inv.status === 'paid' ? 'paid' : inv.status === 'awaiting' ? 'unpaid' : 'cancelled'
    const amountCents = toCents(inv.total)
    rows.push({
      id: inv.id,
      date: status === 'paid' ? inv.paid_at ?? inv.created_at : inv.created_at,
      title: inv.is_block_time_overage ? 'Block time overage' : 'Landing fees',
      reference: booking?.booking_reference ?? null,
      invoiceNumber: inv.invoice_number ?? null,
      flightDate: booking?.scheduled_start ?? null,
      method: status === 'paid' ? inv.payment_method ?? null : null,
      status,
      amountCents,
      outstandingCents: status === 'unpaid' ? amountCents : 0,
      paidCents: status === 'paid' ? amountCents : 0,
      note: null,
      href: bookingLink(inv.booking_id),
      invoiceUrl: inv.pdf_url ?? null,
    })
  }

  const blockRow = (values: Partial<CustomerTransaction> & Pick<CustomerTransaction, 'id' | 'title' | 'status'>) =>
    rows.push({
      date: null,
      reference: null,
      invoiceNumber: null,
      flightDate: null,
      method: null,
      amountCents: 0,
      outstandingCents: 0,
      paidCents: 0,
      note: null,
      href: null,
      invoiceUrl: null,
      ...values,
    })

  for (const p of src.blockPurchases) {
    // Seeded test purchases: no money was received (real Stripe ids never start like this).
    if (String(p.stripe_payment_intent_id ?? '').startsWith('pi_test_')) continue
    const name = one<Row>(p.package)?.name ?? 'Block Time'
    const amountCents = toCents(p.amount_paid)
    const href = `/admin/block-time-purchases/${p.id}`
    const base = { title: `Block time: ${name}`, reference: p.payment_reference ?? null, amountCents, href }

    if (p.status === 'pending') {
      const submission = src.blockSubmissions.find((s) => s.purchase_id === p.id && s.kind !== 'topup')
      // Pending without a receipt is an abandoned checkout, not a transaction.
      if (submission?.status === 'pending_review' || submission?.status === 'resubmission_requested') {
        blockRow({
          ...base,
          id: p.id,
          date: submission.submitted_at,
          method: 'bank_transfer',
          status: submission.status === 'pending_review' ? 'review' : 'unpaid',
          outstandingCents: amountCents,
        })
      }
      continue
    }

    blockRow({
      ...base,
      id: p.id,
      date: p.activated_at ?? p.purchased_at,
      method: p.payment_method ?? 'card',
      status: 'paid',
      paidCents: amountCents,
    })
    const refundCents = toCents(p.refund_amount)
    if (p.refunded_at && refundCents > 0) {
      blockRow({
        ...base,
        id: `${p.id}-refund`,
        title: `Refund: ${name}`,
        date: p.refunded_at,
        method: p.payment_method ?? 'card',
        status: 'refund',
        amountCents: -refundCents,
        paidCents: -refundCents,
      })
    }
  }

  for (const t of src.blockTopups) {
    const amountCents = toCents(t.amount_paid)
    blockRow({
      id: t.id,
      title: `Block time top-up (${Number(t.hours_added)}h)`,
      date: t.created_at,
      method: String(t.stripe_payment_intent_id ?? '').startsWith('bank_transfer:') ? 'bank_transfer' : 'card',
      status: 'paid',
      amountCents,
      paidCents: amountCents,
      href: `/admin/block-time-purchases/${t.purchase_id}`,
    })
  }

  for (const s of src.blockSubmissions) {
    if (s.kind !== 'topup' || s.status !== 'pending_review') continue
    const amountCents = toCents(s.topup_amount)
    blockRow({
      id: s.id,
      title: `Block time top-up (${Number(s.topup_hours)}h)`,
      date: s.submitted_at,
      reference: s.reference ?? null,
      method: 'bank_transfer',
      status: 'review',
      amountCents,
      outstandingCents: amountCents,
      href: `/admin/block-time-purchases/${s.purchase_id}`,
    })
  }

  for (const entry of src.ledger) {
    const booking = entry.booking_id ? bookingsById.get(entry.booking_id) : null
    const base = {
      id: entry.id,
      date: entry.created_at,
      reference: booking?.booking_reference ?? null,
      method: entry.payment_method ?? null,
      note: entry.note ?? null,
      href: bookingLink(entry.booking_id),
    }

    if (LEDGER_PAYMENT_TYPES.includes(entry.entry_type)) {
      if (entry.invoice_id && coveredInvoiceIds.has(entry.invoice_id)) continue
      if (entry.booking_id && coveredBookingIds.has(entry.booking_id)) continue
      blockRow({
        ...base,
        title: 'Payment received',
        status: 'paid',
        amountCents: entry.amount_cents,
        paidCents: entry.amount_cents,
      })
    } else if (entry.entry_type === 'refund') {
      const refundCents = Math.abs(entry.amount_cents)
      blockRow({ ...base, title: 'Refund', status: 'refund', amountCents: -refundCents, paidCents: -refundCents })
    } else {
      blockRow({
        ...base,
        title: CREDIT_TITLES[entry.entry_type] ?? 'Account entry',
        status: 'credit',
        amountCents: entry.amount_cents,
      })
    }
  }

  // Accepted actual-hours refunds are saved on the invoice; the ledger copy is best-effort.
  for (const inv of src.bookingInvoices) {
    const refund = parseRefundRequest(inv.admin_notes)
    const refundCents = Number(refund?.refund_amount_cents ?? 0)
    if (refund?.status !== 'accepted' || refundCents <= 0) continue
    const inLedger = src.ledger.some(
      (l) => l.entry_type === 'refund' && (l.invoice_id === inv.id || (l.booking_id && l.booking_id === inv.booking_id)),
    )
    if (inLedger) continue
    blockRow({
      id: `${inv.id}-refund`,
      title: 'Refund',
      date: refund.reviewed_at ?? inv.updated_at ?? inv.created_at,
      reference: bookingsById.get(inv.booking_id)?.booking_reference ?? null,
      method: 'bank_transfer',
      status: 'refund',
      amountCents: -refundCents,
      paidCents: -refundCents,
      note: refund.refund_reference ? `Ref: ${refund.refund_reference}` : null,
      href: bookingLink(inv.booking_id),
    })
  }

  const time = (r: CustomerTransaction) => (r.date ? new Date(r.date).getTime() : 0)
  return rows.sort((a, b) => time(b) - time(a))
}

export function summariseCustomerTransactions(rows: CustomerTransaction[]): CustomerTransactionSummary {
  const summary = { paidCents: 0, reviewCents: 0, reviewCount: 0, unpaidCents: 0, unpaidCount: 0 }
  for (const row of rows) {
    summary.paidCents += row.paidCents
    if (row.status === 'review') {
      summary.reviewCents += row.outstandingCents
      summary.reviewCount += 1
    } else if (row.status === 'unpaid') {
      summary.unpaidCents += row.outstandingCents
      summary.unpaidCount += 1
    }
  }
  return summary
}
