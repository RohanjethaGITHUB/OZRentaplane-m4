import 'server-only'

import Link from 'next/link'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Read-only strip for admin pages: what Xero currently shows for this
 * booking's bank transfer (paid, part-paid, nothing yet), so an admin who
 * approves by hand can see the money first. Renders nothing when there is no
 * open Xero invoice or the Xero tables are not there. Never throws.
 */

const aud = (cents: number) => `$${(cents / 100).toFixed(2)}`

export default async function XeroPaymentNote({ bookingId }: { bookingId: string }) {
  let link: {
    xero_invoice_number: string | null
    xero_status: string | null
    xero_amount_paid_cents: number | null
    amount_cents: number
    approval_state: string
    review_reason: string | null
  } | null = null

  try {
    const { data } = await createAdminClient()
      .from('xero_payment_links')
      .select('xero_invoice_number, xero_status, xero_amount_paid_cents, amount_cents, approval_state, review_reason')
      .eq('booking_id', bookingId)
      .eq('sync_status', 'created')
      .neq('approval_state', 'closed')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    link = data
  } catch {
    return null
  }
  if (!link || !link.xero_status) return null

  const paid = Number(link.xero_amount_paid_cents ?? 0)
  const owing = Math.max(link.amount_cents - paid, 0)
  const invoice = link.xero_invoice_number ? ` (${link.xero_invoice_number})` : ''

  let tone = 'border-slate-200 bg-slate-50 text-slate-700'
  let text = `Xero${invoice}: no payment received yet for ${aud(link.amount_cents)}.`
  if (link.xero_status === 'PAID') {
    tone = 'border-emerald-200 bg-emerald-50 text-emerald-800'
    text = `Xero${invoice}: paid in full, ${aud(paid || link.amount_cents)} received.`
  } else if (paid > 0) {
    tone = 'border-amber-300 bg-amber-50 text-amber-900'
    text = `Xero${invoice}: part-paid. ${aud(paid)} of ${aud(link.amount_cents)} received, ${aud(owing)} still owing. Check this before you confirm the payment.`
  } else if (link.xero_status === 'VOIDED') {
    tone = 'border-slate-200 bg-slate-50 text-slate-700'
    text = `Xero${invoice}: invoice voided.`
  }

  return (
    <div className={`mb-3 rounded-xl border px-4 py-3 text-sm ${tone}`}>
      <p className="font-medium">{text}</p>
      {link.approval_state === 'needs_review' && link.review_reason && !(paid > 0 && link.xero_status !== 'PAID') && (
        <p className="mt-1 text-xs">{link.review_reason}</p>
      )}
      <Link href="/admin/settings/xero" className="mt-1 inline-block text-xs underline">
        Open Xero settings
      </Link>
    </div>
  )
}
