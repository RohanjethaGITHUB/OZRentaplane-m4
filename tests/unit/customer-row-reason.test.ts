import test from 'node:test'
import assert from 'node:assert/strict'
import { rowReasonForView, unpaidCheckoutReason } from '../../app/admin/customers/row-reason'

const both = { lifecycleStatus: 'payment_required' as const, needsAttention: true }

test('Payment Required tab shows only the payment', () => {
  assert.deepEqual(rowReasonForView(both, 'payment_required'), { showReview: false, reviewBelow: false })
})
test('Needs Review tab shows the review', () => {
  assert.deepEqual(rowReasonForView(both, 'needs_attention'), { showReview: true, reviewBelow: false })
})
test('All shows the payment with the review below', () => {
  assert.deepEqual(rowReasonForView(both, 'all'), { showReview: false, reviewBelow: true })
})
test('a review on a customer who owes nothing is always shown', () => {
  const row = { lifecycleStatus: 'cleared_to_fly' as const, needsAttention: true }
  for (const view of ['all', 'cleared_to_fly', 'needs_attention'] as const) {
    assert.deepEqual(rowReasonForView(row, view), { showReview: true, reviewBelow: false })
  }
})
test('unpaid reason names the amount and what it is for', () => {
  assert.equal(
    unpaidCheckoutReason({ stripe_amount_due_cents: 5790, subtotal_cents: 5790, checkout_landing_subtotal_cents: 5790 }),
    '$57.90 unpaid: landing fees from the checkout flight.',
  )
  assert.equal(
    unpaidCheckoutReason({ stripe_amount_due_cents: 53790, subtotal_cents: 53790, checkout_landing_subtotal_cents: 5790 }),
    '$537.90 unpaid: checkout flight invoice.',
  )
  assert.equal(unpaidCheckoutReason(undefined), null)
})
