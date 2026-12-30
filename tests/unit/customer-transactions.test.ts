import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCustomerTransactions,
  summariseCustomerTransactions,
  type CustomerTransactionSources,
} from '../../lib/admin/customer-transactions'

const empty: CustomerTransactionSources = {
  bookings: [], bookingInvoices: [], checkoutInvoices: [], flightInvoices: [], submissions: [],
  ledger: [], blockPurchases: [], blockTopups: [], blockSubmissions: [],
}
const build = (src: Partial<CustomerTransactionSources>) => {
  const rows = buildCustomerTransactions({ ...empty, ...src })
  return { rows, summary: summariseCustomerTransactions(rows) }
}

test('a paid invoice and its ledger payment are one transaction', () => {
  const { rows, summary } = build({
    bookings: [{ id: 'b1', booking_reference: 'OZ-1', booking_type: 'standard', status: 'completed' }],
    bookingInvoices: [{ id: 'i1', booking_id: 'b1', status: 'paid', subtotal_cents: 32595, total_paid_cents: 32595, paid_at: '2026-09-09' }],
    ledger: [{ id: 'l1', booking_id: 'b1', invoice_id: 'i1', entry_type: 'stripe_payment', payment_method: 'card', amount_cents: 32595 }],
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].method, 'card')
  assert.equal(summary.paidCents, 32595)
})

test('a bank transfer awaiting review is listed but not counted as paid', () => {
  const { rows, summary } = build({
    bookingInvoices: [{ id: 'i1', booking_id: 'b1', status: 'bank_transfer_pending_review', subtotal_cents: 35895, total_paid_cents: 0 }],
    submissions: [{ invoice_id: 'i1', booking_id: 'b1', status: 'pending_review', submitted_at: '2026-12-28' }],
  })
  assert.equal(rows[0].status, 'review')
  assert.deepEqual([summary.paidCents, summary.reviewCents, summary.reviewCount], [0, 35895, 1])
})

test('refunds reduce the total once, from the ledger or from the invoice', () => {
  const inv = {
    id: 'i1', booking_id: 'b1', status: 'paid', subtotal_cents: 10000,
    admin_notes: JSON.stringify({ actual_hours_refund_request: { status: 'accepted', refund_amount_cents: 3000 } }),
  }
  assert.equal(build({ bookingInvoices: [inv] }).summary.paidCents, 7000)
  const both = build({
    bookingInvoices: [inv],
    ledger: [{ id: 'l1', booking_id: 'b1', invoice_id: 'i1', entry_type: 'refund', amount_cents: 3000 }],
  })
  assert.equal(both.summary.paidCents, 7000)
  assert.equal(both.rows.length, 2)
})

test('credit movements are listed without double counting the invoice they pay', () => {
  const { rows, summary } = build({
    checkoutInvoices: [{ id: 'c1', booking_id: 'b1', status: 'paid', subtotal_cents: 29000, advance_applied_cents: 29000 }],
    ledger: [
      { id: 'l1', entry_type: 'advance_credit', amount_cents: 29000 },
      { id: 'l2', booking_id: 'b1', invoice_id: 'c1', entry_type: 'advance_applied', amount_cents: -29000 },
    ],
  })
  assert.equal(rows.length, 3)
  assert.equal(summary.paidCents, 29000)
})

test('abandoned checkouts are hidden, real unpaid invoices are shown', () => {
  const inv = { id: 'i1', booking_id: 'b1', status: 'payment_required', subtotal_cents: 5000, total_paid_cents: 0 }
  const booking = { id: 'b1', booking_type: 'standard', status: 'confirmed' }
  assert.equal(build({ bookings: [booking], bookingInvoices: [inv] }).rows.length, 0)
  const unpaid = build({ bookings: [{ ...booking, status: 'payment_pending' }], bookingInvoices: [inv] })
  assert.equal(unpaid.summary.unpaidCents, 5000)
  assert.equal(build({ blockPurchases: [{ id: 'p1', status: 'pending', amount_paid: 100 }] }).rows.length, 0)
})

test('block time purchase, refund and pending top-up', () => {
  const { rows, summary } = build({
    blockPurchases: [{ id: 'p1', status: 'refunded', amount_paid: 3000, refund_amount: 3000, refunded_at: '2026-10-02', purchased_at: '2026-10-01' }],
    blockSubmissions: [{ id: 's1', purchase_id: 'p1', kind: 'topup', topup_hours: 5, topup_amount: 1500, status: 'pending_review', submitted_at: '2026-10-03' }],
  })
  assert.deepEqual(rows.map((r) => r.status), ['review', 'refund', 'paid'])
  assert.deepEqual([summary.paidCents, summary.reviewCents], [0, 150000])
})

test('an invoice closed for less than its total counts only the money received', () => {
  const { rows, summary } = build({
    checkoutInvoices: [{ id: 'c1', booking_id: 'b1', status: 'paid', subtotal_cents: 5795, total_paid_cents: 2895 }],
    ledger: [{ id: 'l1', booking_id: 'b1', invoice_id: 'c1', entry_type: 'bank_transfer', payment_method: 'cash', amount_cents: 2895 }],
  })
  assert.equal(rows.length, 1)
  assert.equal(summary.paidCents, 2895)
  assert.match(rows[0].note ?? '', /28\.95 received/)
})

test('seeded test purchases are not counted as money', () => {
  const { rows } = build({
    blockPurchases: [{ id: 'p1', status: 'expired', amount_paid: 3200, stripe_payment_intent_id: 'pi_test_abc' }],
  })
  assert.equal(rows.length, 0)
})
