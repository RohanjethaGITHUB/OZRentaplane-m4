import type { CustomerFilterKey, CustomerLifecycleStatus } from './customer-status'

/**
 * A customer can owe a payment and need a review at the same time (e.g. an
 * unpaid invoice and a medical certificate about to expire). Each tab shows
 * its own reason; "All" shows the payment first with the review below it.
 */
export function rowReasonForView(
  row: { lifecycleStatus: CustomerLifecycleStatus; needsAttention: boolean },
  view: CustomerFilterKey,
): { showReview: boolean; reviewBelow: boolean } {
  const paymentFirst = row.lifecycleStatus === 'payment_required' && view !== 'needs_attention'
  return {
    showReview: row.needsAttention && !paymentFirst,
    reviewBelow: row.needsAttention && paymentFirst && view !== 'payment_required',
  }
}

export type UnpaidCheckoutInvoice = {
  stripe_amount_due_cents: number | null
  subtotal_cents: number | null
  checkout_landing_subtotal_cents: number | null
}

/** e.g. "$57.90 unpaid: landing fees from the checkout flight." Null when there is nothing to name. */
export function unpaidCheckoutReason(invoice: UnpaidCheckoutInvoice | undefined): string | null {
  const due = Number(invoice?.stripe_amount_due_cents ?? 0)
  if (!invoice || due <= 0) return null
  const landing = Number(invoice.checkout_landing_subtotal_cents ?? 0)
  const landingOnly = landing > 0 && landing === Number(invoice.subtotal_cents ?? 0)
  const amount = (due / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `$${amount} unpaid: ${landingOnly ? 'landing fees from the checkout flight' : 'checkout flight invoice'}.`
}
