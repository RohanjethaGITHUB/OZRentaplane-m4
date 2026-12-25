import Link from 'next/link'
import { redirect } from 'next/navigation'
import AdminPortalHero from '@/components/AdminPortalHero'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/email/app-url'
import { isXeroConfigured, xeroRedirectUri, xeroWebhookKey } from '@/lib/xero/config'
import { adminPathForLink, type XeroSourceType } from '@/lib/xero/payables'
import { campaignTitle, type PromotionRow } from '@/lib/promotions'
import { ConnectionButtons, CopyField, LinkActions, SettingsForm } from './XeroControls'

export const metadata = { title: 'Xero | Admin' }
export const dynamic = 'force-dynamic'

type LinkRow = {
  id: string
  source_type: XeroSourceType
  source_id: string
  booking_id: string | null
  purchase_id: string | null
  customer_id: string | null
  reference: string
  description: string
  amount_cents: number
  xero_invoice_number: string | null
  sync_status: string
  xero_status: string | null
  xero_amount_paid_cents: number | null
  approval_state: string
  review_reason: string | null
  last_error: string | null
  created_at: string
}

const CONNECT_ERRORS: Record<string, string> = {
  not_configured: 'Add XERO_CLIENT_ID and XERO_CLIENT_SECRET to the environment first.',
  state_mismatch: 'The Xero sign-in expired or came from another tab. Please try again.',
  missing_code: 'Xero did not return a sign-in code. Please try again.',
  access_denied: 'The connection was cancelled in Xero.',
  no_organisation: 'No Xero organisation was selected.',
  multiple_organisations: 'Select only ONE organisation on the Xero screen, then try again.',
}

const SOURCE_LABEL: Record<XeroSourceType, string> = {
  bt_purchase: 'Block time package',
  bt_topup: 'Block time top-up',
  checkout: 'Checkout flight',
  booking: 'Flight',
  bt_flight: 'Flight charges',
}

const STATE_BADGE: Record<string, { label: string; className: string }> = {
  waiting: { label: 'Waiting for payment', className: 'bg-slate-50 text-slate-700 border-slate-200' },
  auto_approved: { label: 'Auto-approved', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  manual_approved: { label: 'Approved by admin', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  needs_review: { label: 'Needs review', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  closed: { label: 'Closed', className: 'bg-slate-100 text-slate-500 border-slate-200' },
}

const aud = (cents: number) => `$${(cents / 100).toFixed(2)}`
const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short' }) : '—'

export default async function XeroSettingsPage({ searchParams }: { searchParams: Record<string, string | undefined> }) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (profile?.role !== 'admin') redirect('/dashboard')

  const admin = createAdminClient()
  const [{ data: conn, error: connErr }, { data: settings }, { data: linkRows }] = await Promise.all([
    admin
      .from('xero_connection')
      .select('status, tenant_name, connected_at, last_error, last_error_at, last_sync_at')
      .eq('id', 1)
      .maybeSingle(),
    admin.from('xero_settings').select('*').eq('id', 1).maybeSingle(),
    admin
      .from('xero_payment_links')
      .select(
        'id, source_type, source_id, booking_id, purchase_id, customer_id, reference, description, amount_cents, xero_invoice_number, sync_status, xero_status, xero_amount_paid_cents, approval_state, review_reason, last_error, created_at',
      )
      .order('created_at', { ascending: false })
      .limit(100),
  ])

  const migrationMissing = Boolean(connErr)
  const links = (linkRows ?? []) as LinkRow[]
  const customerIds = Array.from(new Set(links.map((l) => l.customer_id).filter(Boolean))) as string[]
  const { data: customers } = customerIds.length
    ? await admin.from('profiles').select('id, full_name, email').in('id', customerIds)
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] }
  const nameOf = new Map((customers ?? []).map((c) => [c.id, c.full_name || c.email || 'Customer']))

  // Block-time rows: name the sale the customer bought under (e.g. "End of
  // Year Sale package"); no sale = "Block time package". The sale is locked on
  // the receipt when it is submitted.
  const purchaseIds = Array.from(
    new Set(links.filter((l) => l.source_type === 'bt_purchase' || l.source_type === 'bt_topup').map((l) => l.purchase_id).filter(Boolean)),
  ) as string[]
  const { data: btSubs } = purchaseIds.length
    ? await admin
        .from('block_time_bank_transfer_submissions')
        .select('id, purchase_id, kind, promotion_id, submitted_at')
        .in('purchase_id', purchaseIds)
        .order('submitted_at', { ascending: false })
    : { data: [] as { id: string; purchase_id: string; kind: string; promotion_id: string | null; submitted_at: string }[] }
  const promoIds = Array.from(new Set((btSubs ?? []).map((r) => r.promotion_id).filter(Boolean))) as string[]
  const { data: promos } = promoIds.length
    ? await admin.from('promotions').select('*').in('id', promoIds)
    : { data: [] as PromotionRow[] }
  const saleName = new Map(((promos ?? []) as PromotionRow[]).map((p) => [p.id, campaignTitle(p)]))
  const saleForLink = (l: LinkRow): string | null => {
    if (l.source_type === 'bt_topup') {
      const sub = (btSubs ?? []).find((r) => r.id === l.source_id)
      return sub?.promotion_id ? saleName.get(sub.promotion_id) ?? null : null
    }
    if (l.source_type === 'bt_purchase') {
      const sub = (btSubs ?? []).find((r) => r.purchase_id === l.purchase_id && r.kind === 'purchase')
      return sub?.promotion_id ? saleName.get(sub.promotion_id) ?? null : null
    }
    return null
  }
  const labelFor = (l: LinkRow): string => {
    const sale = saleForLink(l)
    if (sale && l.source_type === 'bt_purchase') return `${sale} package`
    if (sale && l.source_type === 'bt_topup') return `${sale} top-up`
    return SOURCE_LABEL[l.source_type]
  }

  const connected = conn?.status === 'connected'
  const configured = isXeroConfigured()
  const appUrl = getAppUrl().replace(/\/+$/, '')
  const needsReview = links.filter((l) => l.approval_state === 'needs_review')
  const problems = links.filter((l) => l.sync_status === 'error')
  const connectError = searchParams.error ? CONNECT_ERRORS[searchParams.error] ?? searchParams.error : null

  return (
    <>
      <AdminPortalHero
        eyebrow="Platform Configuration"
        title="Xero bank transfer auto-approval"
        subtitle="Bank transfers are matched in Xero, then approved here automatically. Manual approval always keeps working."
      />

      <div className="max-w-[1400px] mx-auto px-6 md:px-10 py-10 space-y-10 pb-24">
        <Link href="/admin/settings" className="text-sm text-[#1a4fd6] hover:underline">
          ← Back to settings
        </Link>

        {migrationMissing && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            The Xero tables are missing. Run migration <code>132_xero_integration.sql</code> in Supabase first.
          </div>
        )}
        {searchParams.connected && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
            Xero connected to <strong>{conn?.tenant_name ?? 'your organisation'}</strong>. Check the name, then switch the
            integration on below.
          </div>
        )}
        {connectError && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">Xero connection failed: {connectError}</div>
        )}

        {/* 1. Connection */}
        <section className="space-y-4">
          <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">1. Connection</h3>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">Status</p>
                <p className={`text-sm font-semibold ${connected ? 'text-emerald-700' : conn?.status === 'error' ? 'text-red-700' : 'text-slate-600'}`}>
                  {connected ? 'Connected' : conn?.status === 'error' ? 'Needs reconnecting' : 'Not connected'}
                </p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">Organisation</p>
                <p className="text-sm font-semibold text-[#0C2340]">{conn?.tenant_name ?? '—'}</p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">Connected</p>
                <p className="text-sm text-[#0C2340]">{when(conn?.connected_at)}</p>
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">Last sync</p>
                <p className="text-sm text-[#0C2340]">{when(conn?.last_sync_at)}</p>
              </div>
            </div>
            {conn?.last_error && (
              <p className="text-sm text-red-700">
                Last error ({when(conn.last_error_at)}): {conn.last_error}
              </p>
            )}
            <ConnectionButtons connected={connected} configured={configured} />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 border-t border-slate-100 pt-6">
              <CopyField label="Redirect URI (paste in the Xero app)" value={xeroRedirectUri()} />
              <CopyField label="Webhook URL (paste in the Xero app)" value={`${appUrl}/api/xero/webhook`} />
            </div>
            {!xeroWebhookKey() && (
              <p className="text-sm text-amber-700">
                XERO_WEBHOOK_KEY is not set, so Xero cannot notify the website instantly. Payments are still picked up
                by the scheduled sync.
              </p>
            )}
          </div>
        </section>

        {/* 2. Settings */}
        <section className="space-y-4">
          <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">2. Settings</h3>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
            <SettingsForm
              connected={connected}
              initial={{
                enabled: settings?.enabled ?? false,
                autoApprove: settings?.auto_approve ?? true,
                accountCode: settings?.account_code ?? '200',
                taxType: settings?.tax_type ?? 'OUTPUT',
                invoiceDueDays: settings?.invoice_due_days ?? 7,
                unpaidAlertBusinessDays: settings?.unpaid_alert_business_days ?? 3,
                alertEmail: settings?.alert_email ?? '',
              }}
            />
          </div>
        </section>

        {/* 3. Payments */}
        <section className="space-y-4">
          <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">3. Bank transfers sent to Xero</h3>
          <div className="flex flex-wrap gap-3 text-sm">
            <span className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-amber-800">
              Needs review: <strong>{needsReview.length}</strong>
            </span>
            <span className="rounded-full border border-red-200 bg-red-50 px-3 py-1 text-red-800">
              Not sent to Xero yet: <strong>{problems.length}</strong>
            </span>
            <span className="rounded-full border border-slate-200 bg-white px-3 py-1 text-slate-700">
              Showing latest <strong>{links.length}</strong>
            </span>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-[#3d5a80]">
                <tr>
                  <th className="px-4 py-3">Created</th>
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">For</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Xero</th>
                  <th className="px-4 py-3">Website</th>
                  <th className="px-4 py-3">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {links.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                      Nothing yet. Invoices appear here once the integration is on and a customer uploads a receipt.
                    </td>
                  </tr>
                )}
                {links.map((l) => {
                  // Paid in Xero but held for the admin (readings review, auto-approve
                  // off, or no receipt yet): the money is in, a person acts next.
                  const badge =
                    l.approval_state === 'waiting' && l.xero_status === 'PAID'
                      ? { label: 'Paid — needs admin', className: 'bg-amber-50 text-amber-800 border-amber-200' }
                      : STATE_BADGE[l.approval_state] ?? STATE_BADGE.waiting
                  const paidCents = Number(l.xero_amount_paid_cents ?? 0)
                  const showPart = l.xero_status === 'AUTHORISED' && paidCents > 0
                  const xeroLabel =
                    l.sync_status === 'error'
                      ? 'Not sent (retrying)'
                      : l.sync_status === 'pending'
                        ? 'Sending…'
                        : l.sync_status === 'cancelled'
                          ? 'Not needed'
                          : l.xero_status === 'PAID'
                            ? 'Paid'
                            : l.xero_status === 'VOIDED'
                              ? 'Voided'
                              : l.xero_status === 'AUTHORISED' && paidCents > 0
                                ? 'Part-paid'
                                : l.xero_status === 'AUTHORISED'
                                ? 'Awaiting payment'
                                : l.xero_status ?? '—'
                  return (
                    <tr key={l.id} className="align-top">
                      <td className="px-4 py-3 whitespace-nowrap text-slate-600">{when(l.created_at)}</td>
                      <td className="px-4 py-3 text-[#0C2340]">{(l.customer_id && nameOf.get(l.customer_id)) || '—'}</td>
                      <td className="px-4 py-3">
                        <Link href={adminPathForLink(l)} className="text-[#1a4fd6] hover:underline">
                          {labelFor(l)}
                        </Link>
                        <p className="text-xs text-slate-500">{l.description}</p>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-[#0C2340] whitespace-nowrap">{aud(l.amount_cents)}</td>
                      <td className="px-4 py-3 font-mono text-xs text-[#0C2340]">{l.reference}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={showPart ? 'font-semibold text-amber-800' : 'text-[#0C2340]'}>{xeroLabel}</span>
                        {showPart && (
                          <p className="text-xs text-amber-800">
                            {aud(paidCents)} paid · {aud(Math.max(l.amount_cents - paidCents, 0))} owing
                          </p>
                        )}
                        {showPart && (l.approval_state === 'manual_approved' || l.approval_state === 'auto_approved') && (
                          <p className="mt-1 max-w-[200px] whitespace-normal text-xs text-slate-500">
                            Approved on the website. Collect the balance or clear it in Xero with a credit note.
                          </p>
                        )}
                        {l.xero_invoice_number && <p className="text-xs text-slate-500">{l.xero_invoice_number}</p>}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 max-w-[340px] space-y-1">
                        {l.review_reason && <p className="text-xs text-[#3d5a80]">{l.review_reason}</p>}
                        {l.last_error && <p className="text-xs text-red-700">{l.last_error}</p>}
                        <LinkActions
                          linkId={l.id}
                          canRetry={l.sync_status === 'error' || l.sync_status === 'pending' || l.approval_state === 'needs_review'}
                          canDismiss={l.approval_state === 'needs_review'}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  )
}
