import { createAdminClient } from '@/lib/supabase/admin'
import {
  buildCustomerTransactions,
  summariseCustomerTransactions,
  type CustomerTransaction,
  type CustomerTransactionSources,
  type CustomerTransactionSummary,
} from './customer-transactions'

type Row = Record<string, any>

/**
 * Loads the raw rows for one customer, or for everyone when no id is given.
 * Uses the service role, so callers must have verified that the current user is an admin.
 * Returns null when any source fails to load, so partial data is never shown as complete.
 */
async function loadSources(customerId?: string) {
  const db = createAdminClient()
  const newest = { ascending: false }
  const scope = (query: any, column: string) => (customerId ? query.eq(column, customerId) : query)

  const results: { data: Row[] | null; error: unknown }[] = await Promise.all([
    scope(db.from('bookings').select('id, booking_owner_user_id, booking_reference, booking_type, status, scheduled_start'), 'booking_owner_user_id'),
    scope(db.from('booking_invoices').select('id, customer_id, booking_id, invoice_number, status, payment_method, subtotal_cents, stripe_amount_due_cents, advance_applied_cents, total_paid_cents, admin_notes, paid_at, created_at, updated_at'), 'customer_id'),
    scope(db.from('checkout_invoices').select('id, customer_id, booking_id, invoice_number, status, payment_method, subtotal_cents, stripe_amount_due_cents, advance_applied_cents, total_paid_cents, checkout_outcome, paid_at, created_at'), 'customer_id'),
    scope(db.from('invoices').select('id, user_id, booking_id, invoice_number, status, payment_method, total, is_block_time_overage, paid_at, created_at, pdf_url, invoice_line_items ( type )').eq('type', 'flight'), 'user_id'),
    scope(db.from('booking_bank_transfer_submissions').select('customer_id, invoice_id, booking_id, status, submitted_at'), 'customer_id').order('submitted_at', newest),
    scope(db.from('checkout_bank_transfer_submissions').select('customer_id, invoice_id, booking_id, status, submitted_at'), 'customer_id').order('submitted_at', newest),
    scope(db.from('customer_payment_ledger').select('id, customer_id, booking_id, invoice_id, amount_cents, entry_type, payment_method, note, created_at'), 'customer_id'),
    scope(db.from('pilot_block_time_purchases').select('id, user_id, status, amount_paid, payment_method, payment_reference, stripe_payment_intent_id, purchased_at, activated_at, refund_amount, refunded_at, package:block_time_packages ( name )'), 'user_id'),
    scope(db.from('block_time_topups').select('id, user_id, purchase_id, hours_added, amount_paid, stripe_payment_intent_id, created_at'), 'user_id'),
    scope(db.from('block_time_bank_transfer_submissions').select('id, customer_id, purchase_id, kind, topup_hours, topup_amount, reference, status, submitted_at'), 'customer_id').order('submitted_at', newest),
  ])

  const failed = results.filter((r) => r.error)
  if (failed.length > 0) {
    console.error('[customer-transactions] Failed to load:', failed.map((r) => r.error))
    return null
  }

  const [bookings, bookingInvoices, checkoutInvoices, flightInvoices, bookingSubs, checkoutSubs, ledger, blockPurchases, blockTopups, blockSubmissions] =
    results.map((r) => r.data ?? [])
  return {
    bookings,
    bookingInvoices,
    checkoutInvoices,
    flightInvoices,
    submissions: [...bookingSubs, ...checkoutSubs],
    ledger,
    blockPurchases,
    blockTopups,
    blockSubmissions,
  } satisfies CustomerTransactionSources
}

/** Every transaction for one customer, newest first. Admin only. */
export async function getCustomerTransactions(customerId: string): Promise<CustomerTransaction[] | null> {
  const sources = await loadSources(customerId)
  return sources && buildCustomerTransactions(sources)
}

export type CustomerBillingOverview = CustomerTransactionSummary & {
  /** The checkout was passed, but its invoice is still unpaid. */
  passedCheckoutUnpaid: boolean
}

/** Billing totals for every customer that has any records, keyed by customer id. Admin only. */
export async function getAllCustomerBillingOverviews(): Promise<Map<string, CustomerBillingOverview> | null> {
  const sources = await loadSources()
  if (!sources) return null

  const byCustomer = new Map<string, CustomerTransactionSources>()
  for (const key of Object.keys(sources) as (keyof CustomerTransactionSources)[]) {
    for (const row of sources[key] as Row[]) {
      const customerId = row.customer_id ?? row.user_id ?? row.booking_owner_user_id
      if (!customerId) continue
      let own = byCustomer.get(customerId)
      if (!own) {
        own = {
          bookings: [], bookingInvoices: [], checkoutInvoices: [], flightInvoices: [], submissions: [],
          ledger: [], blockPurchases: [], blockTopups: [], blockSubmissions: [],
        }
        byCustomer.set(customerId, own)
      }
      own[key].push(row)
    }
  }

  const overviews = new Map<string, CustomerBillingOverview>()
  byCustomer.forEach((own, customerId) => {
    overviews.set(customerId, {
      ...summariseCustomerTransactions(buildCustomerTransactions(own)),
      passedCheckoutUnpaid: own.checkoutInvoices.some(
        (inv) => inv.status === 'payment_required' && inv.checkout_outcome === 'cleared_to_fly',
      ),
    })
  })
  return overviews
}
