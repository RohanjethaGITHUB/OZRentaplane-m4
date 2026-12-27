import type { ReactNode } from 'react'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/email/app-url'
import { isXeroConfigured, xeroRedirectUri, xeroWebhookKey } from '@/lib/xero/config'
import { adminPathForLink, type XeroSourceType } from '@/lib/xero/payables'
import { campaignTitle, type PromotionRow } from '@/lib/promotions'
import { ConnectionButtons, CopyField, LinkActions, SettingsForm } from './xero/XeroControls'

export const metadata = { title: 'Xero Settings | Admin' }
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
  tenant_id: string | null
}

const CONNECT_ERRORS: Record<string, string> = {
  not_configured: 'Xero sign-in is not available right now. Please contact the developer.',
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
  auto_approved: { label: 'Confirmed automatically', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  manual_approved: { label: 'Approved by admin', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  needs_review: { label: 'Needs review', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  closed: { label: 'Closed', className: 'bg-slate-100 text-slate-500 border-slate-200' },
}

const aud = (cents: number) => `$${(cents / 100).toFixed(2)}`
const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short' }) : '—'

function CardHeader({ icon, title, subtitle, right }: { icon: string; title: string; subtitle: string; right?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 border-b border-slate-100 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-5">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#e8f7fd] text-[#0b8cc0]">
          <span className="material-symbols-outlined text-[22px]">{icon}</span>
        </span>
        <div>
          <h3 className="text-lg font-semibold text-[#0C2340]">{title}</h3>
          <p className="text-sm text-[#3d5a80]">{subtitle}</p>
        </div>
      </div>
      {right}
    </div>
  )
}

export default async function AdminSettingsPage({ searchParams }: { searchParams: Record<string, string | undefined> }) {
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
      .select('status, tenant_id, tenant_name, connected_at, last_error, last_error_at, last_sync_at')
      .eq('id', 1)
      .maybeSingle(),
    admin.from('xero_settings').select('*').eq('id', 1).maybeSingle(),
    admin
      .from('xero_payment_links')
      .select(
        'id, source_type, source_id, booking_id, purchase_id, customer_id, reference, description, amount_cents, xero_invoice_number, sync_status, xero_status, xero_amount_paid_cents, approval_state, review_reason, last_error, created_at, tenant_id',
      )
      .order('created_at', { ascending: false })
      .limit(100),
  ])

  const migrationMissing = Boolean(connErr)
  // Only rows for the Xero organisation connected now. Rows from an earlier
  // organisation (e.g. the Demo Company used for testing) are closed and kept
  // in the database for history, but not listed.
  const currentTenantId = (conn as { tenant_id?: string | null } | null)?.tenant_id ?? null
  const links = ((linkRows ?? []) as LinkRow[]).filter((l) => !currentTenantId || l.tenant_id === currentTenantId)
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
  const needsReconnect = conn?.status === 'error'
  const configured = isXeroConfigured()
  const appUrl = getAppUrl().replace(/\/+$/, '')
  const needsReview = links.filter((l) => l.approval_state === 'needs_review')
  const problems = links.filter((l) => l.sync_status === 'error')
  const connectError = searchParams.error ? CONNECT_ERRORS[searchParams.error] ?? searchParams.error : null

  const statusPill = connected
    ? { text: 'Connected', dot: 'bg-emerald-500', cls: 'border-emerald-200 bg-emerald-50 text-emerald-800' }
    : needsReconnect
      ? { text: 'Needs reconnecting', dot: 'bg-red-500', cls: 'border-red-200 bg-red-50 text-red-800' }
      : { text: 'Not connected', dot: 'bg-slate-400', cls: 'border-slate-200 bg-slate-50 text-slate-700' }

  return (
    <>
      <div className="max-w-[1400px] mx-auto space-y-6 px-4 py-6 pb-24 sm:px-6 md:space-y-8 md:px-10 md:py-10">
        <header className="relative overflow-hidden rounded-2xl border border-slate-200 bg-white px-5 py-6 shadow-sm sm:px-6 md:px-8 md:py-7">
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: 'radial-gradient(ellipse at 100% 0%, rgba(19,181,234,0.10) 0%, transparent 55%)' }}
          />
          <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-4">
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#13B5EA] text-white shadow-sm">
                <span className="material-symbols-outlined text-[26px]">payments</span>
              </span>
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#0b8cc0]">Admin settings</p>
                <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-[#0C2340] md:text-[28px]">Xero settings</h1>
                <p className="mt-1 max-w-2xl text-sm text-[#3d5a80]">
                  Bank transfer payments are matched in Xero and confirmed here. Admins can always approve payments by hand.
                </p>
              </div>
            </div>
            <span className={`inline-flex items-center gap-2 self-start rounded-full border px-3 py-1 text-sm font-semibold sm:self-center ${statusPill.cls}`}>
              <span className={`h-2 w-2 rounded-full ${statusPill.dot}`} />
              {statusPill.text}
            </span>
          </div>
        </header>

        {migrationMissing && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            The Xero tables are missing. Run migration <code>132_xero_integration.sql</code> in Supabase first.
          </div>
        )}
        {searchParams.connected && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
            Xero connected to <strong>{conn?.tenant_name ?? 'your organisation'}</strong>. Check the name is right, then
            turn on &quot;Create Xero invoices for bank transfers&quot; below.
          </div>
        )}
        {connectError && (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">Xero connection failed: {connectError}</div>
        )}

        {/* Xero connection */}
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <CardHeader
            icon="link"
            title="Xero connection"
            subtitle="The Xero organisation that bank transfer invoices go to."
          />
          <div className="space-y-5 px-4 py-5 sm:px-6">
            <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-100 bg-slate-100 sm:grid-cols-3">
              <div className="bg-slate-50/60 px-4 py-3">
                <p className="text-xs font-medium text-[#3d5a80]">Organisation</p>
                <p className="mt-0.5 text-base font-semibold text-[#0C2340]">{conn?.tenant_name ?? '—'}</p>
              </div>
              <div className="bg-slate-50/60 px-4 py-3">
                <p className="text-xs font-medium text-[#3d5a80]">Connected since</p>
                <p className="mt-0.5 text-sm font-medium text-[#0C2340]">{when(conn?.connected_at)}</p>
              </div>
              <div className="bg-slate-50/60 px-4 py-3">
                <p className="text-xs font-medium text-[#3d5a80]">Last checked for payments</p>
                <p className="mt-0.5 text-sm font-medium text-[#0C2340]">{when(conn?.last_sync_at)}</p>
              </div>
            </div>
            {conn?.last_error && (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                Last problem ({when(conn.last_error_at)}): {conn.last_error}
              </p>
            )}
            <ConnectionButtons connected={connected} configured={configured} />
            {connected && !xeroWebhookKey() && (
              <p className="text-sm text-amber-700">
                Payments are picked up by the daily check, or straight away when you click &quot;Check Xero now&quot;.
              </p>
            )}
            <details className="border-t border-slate-100 pt-4">
              <summary className="cursor-pointer text-xs font-semibold text-slate-500 hover:text-[#0C2340]">
                Technical setup (developer only)
              </summary>
              <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                <CopyField label="Redirect URI (Xero developer app)" value={xeroRedirectUri()} />
                <CopyField label="Webhook URL (Xero developer app)" value={`${appUrl}/api/xero/webhook`} />
              </div>
            </details>
          </div>
        </section>

        {/* Payment settings */}
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <CardHeader
            icon="tune"
            title="Payment settings"
            subtitle="How bank transfers are handled. Click the i next to a setting to see what it does."
          />
          <div className="px-4 py-5 sm:px-6">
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

        {/* Bank transfers */}
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <CardHeader
            icon="receipt_long"
            title="Bank transfers sent to Xero"
            subtitle="Each receipt a customer uploaded, what Xero says about it, and what happened on the website."
            right={
              <div className="flex flex-wrap gap-2 text-xs">
                <span className={`rounded-full border px-3 py-1 font-semibold ${needsReview.length ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-slate-200 bg-white text-slate-600'}`}>
                  Needs review: {needsReview.length}
                </span>
                <span className={`rounded-full border px-3 py-1 font-semibold ${problems.length ? 'border-red-200 bg-red-50 text-red-800' : 'border-slate-200 bg-white text-slate-600'}`}>
                  Couldn&apos;t send: {problems.length}
                </span>
                <span className="rounded-full border border-slate-200 bg-white px-3 py-1 font-semibold text-slate-600">Total: {links.length}</span>
              </div>
            }
          />
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-[#3d5a80]">
                <tr>
                  <th className="px-6 py-3">Created</th>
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
                    <td colSpan={8} className="px-6 py-12 text-center">
                      <span className="material-symbols-outlined text-[32px] text-slate-300">inbox</span>
                      <p className="mt-1 text-sm font-medium text-slate-600">No bank transfers yet</p>
                      <p className="text-xs text-slate-500">A row appears here when a customer uploads a bank transfer receipt.</p>
                    </td>
                  </tr>
                )}
                {links.map((l) => {
                  // Paid in Xero but held for the admin (readings review, auto-approve
                  // off, or no receipt yet): the money is in, a person acts next.
                  const badge =
                    l.approval_state === 'waiting' && l.xero_status === 'PAID'
                      ? { label: 'Paid, needs admin', className: 'bg-amber-50 text-amber-800 border-amber-200' }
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
                      <td className="px-6 py-3 whitespace-nowrap text-slate-600">{when(l.created_at)}</td>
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

/*
  ─── Hidden sections (kept for later) ──────────────────────────────────────
  The aircraft details and the placeholder sections below used to sit on this
  page. They are hidden: the placeholders were hardcoded (not read from or
  saved to the database), and the aircraft details are not needed here now.
  To bring one back, move it into the page's JSX and restore its data fetch.

  // Read-only view of every active aircraft (values come from the aircraft table)
  const { data: fleet } = await supabase
    .from('aircraft')
    .select('id, registration, aircraft_type, status, default_hourly_rate, billing_meter_type, maintenance_meter_type, default_preflight_buffer_minutes, default_postflight_buffer_minutes')
    .neq('status', 'inactive')
    .order('registration', { ascending: true })
  const aircraftList = fleet ?? []

  const meterLabel = (v: string | null | undefined) =>
    v ? ({ vdo: 'VDO', tacho: 'Tacho', air_switch: 'Air switch' } as Record<string, string>)[v] ?? v.replace(/_/g, ' ') : 'None'
  const bufferLabel = (mins: number | null | undefined) => {
    const m = Number(mins ?? 0)
    if (!m) return 'None'
    return m % 60 === 0 ? `${m / 60} hr${m === 60 ? '' : 's'}` : `${m} min`
  }

      <section className="space-y-6">
        <h3 className="flex items-center text-xl font-semibold text-[#0C2340] tracking-tight">
          Aircraft
          <InfoTip title="Aircraft">
            <span className="block">The live details used for bookings and billing for each active aircraft.</span>
            <span className="block">This section is for viewing only.</span>
          </InfoTip>
        </h3>
        {aircraftList.length === 0 ? (
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-8">
            <p className="text-sm text-[#3d5a80]">No active aircraft.</p>
          </div>
        ) : (
          aircraftList.map((aircraft) => {
            const fields: Array<{ label: string; value: ReactNode; info: string }> = [
              { label: 'Registration', value: aircraft.registration, info: 'The aircraft’s registration, shown to customers when they book.' },
              { label: 'Aircraft type', value: aircraft.aircraft_type || '—', info: 'The make and model shown on the website.' },
              {
                label: 'Status',
                value: (
                  <span className="px-2 py-0.5 rounded border border-[rgba(12,35,64,0.15)] text-[10px] font-bold uppercase tracking-wider bg-[#f6f9fc] text-[#0C2340]">
                    {aircraft.status}
                  </span>
                ),
                info: 'Available means customers can book it. Other statuses (for example maintenance or grounded) stop new bookings.',
              },
              {
                label: 'Hourly rate',
                value: `$${Number(aircraft.default_hourly_rate ?? 0).toFixed(2)}`,
                info: 'The standard price per flying hour (GST included). Sales and block time packages can change what a customer pays.',
              },
              {
                label: 'Billing meter',
                value: meterLabel(aircraft.billing_meter_type),
                info: 'The meter reading used to work out how many hours to charge the customer after a flight.',
              },
              {
                label: 'Maintenance meter',
                value: meterLabel(aircraft.maintenance_meter_type),
                info: 'The meter reading used to track hours until the next service.',
              },
              {
                label: 'Gap before each booking',
                value: bufferLabel(aircraft.default_preflight_buffer_minutes),
                info: 'Time kept free before each booking (for example for preparation). Customers cannot book in this gap.',
              },
              {
                label: 'Gap after each booking',
                value: bufferLabel(aircraft.default_postflight_buffer_minutes),
                info: 'Time kept free after each booking (for example for refuelling). Customers cannot book in this gap.',
              },
            ]
            return (
              <div key={aircraft.id} className="bg-white rounded-xl border border-slate-200 shadow-sm p-8">
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                  {fields.map((f) => (
                    <div key={f.label}>
                      <p className="flex items-center text-xs font-semibold uppercase tracking-wide text-[#3d5a80] mb-1">
                        {f.label}
                        <InfoTip title={f.label}>{f.info}</InfoTip>
                      </p>
                      <div className="text-sm text-[#0C2340] font-medium">{f.value}</div>
                    </div>
                  ))}
                </div>
              </div>
            )
          })
        )}
      </section>

      <section className="space-y-6">
        <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">2. Booking Rules</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 pointer-events-none">
            <h4 className="text-sm font-semibold text-[#0C2340] mb-2">Admin Approval Requirement</h4>
            <p className="text-xs text-[#3d5a80] mb-4">Dictates if flights need manual PIC checkout verification.</p>
            <div className="w-12 h-6 bg-[#dbe8f5] rounded-full relative border border-[rgba(12,35,64,0.18)]">
              <div className="w-4 h-4 bg-[#1a4a7a] rounded-full absolute top-1 right-1" />
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 pointer-events-none">
            <h4 className="text-sm font-semibold text-[#0C2340] mb-2">Cancellation Windows</h4>
            <p className="text-xs text-[#3d5a80] mb-4">Hours required before a booking cancellation charges a penalty.</p>
            <input type="text" disabled placeholder="e.g. 24 hours" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340] placeholder:text-[#3d5a80]" />
          </div>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 pointer-events-none">
            <h4 className="text-sm font-semibold text-[#0C2340] mb-2">Maximum Booking Duration</h4>
            <input type="text" disabled placeholder="e.g. 7 days" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340] placeholder:text-[#3d5a80]" />
          </div>
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 pointer-events-none">
            <h4 className="text-sm font-semibold text-[#0C2340] mb-2">Minimum Booking Duration</h4>
            <input type="text" disabled placeholder="e.g. 1 hour" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340] placeholder:text-[#3d5a80]" />
          </div>
        </div>
      </section>

      <section className="space-y-6">
        <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">3. Post-Flight Requirements</h3>
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-8">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="space-y-4 pointer-events-none">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Meters Enforced</h4>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Tacho Requirement</span></label>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">VDO Requirement</span></label>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Air Switch</span></label>
            </div>
            <div className="space-y-4 pointer-events-none">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Consumables Enforced</h4>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Oil Tracking</span></label>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Fuel Total</span></label>
            </div>
            <div className="space-y-4 pointer-events-none">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Data & Compliance</h4>
              <label className="flex items-center gap-3"><input type="checkbox" disabled checked className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Total Landings</span></label>
              <label className="flex items-center gap-3"><input type="checkbox" disabled className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Panel Photo Evidence</span><span className="text-[10px] text-amber-700 ml-auto border border-amber-300/30 px-1 rounded bg-amber-50">Soon</span></label>
              <label className="flex items-center gap-3"><input type="checkbox" disabled className="w-4 h-4 accent-[#1a4a7a]" /><span className="text-sm text-[#0C2340]">Digital Signature</span><span className="text-[10px] text-amber-700 ml-auto border border-amber-300/30 px-1 rounded bg-amber-50">Soon</span></label>
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-6">
        <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">4. Notifications & Alerts</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
          {['Booking Requests', 'Post-Flight Reviews', 'Overdue Flight Logs', 'Grounded Aircraft'].map((item) => (
            <div key={item} className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 flex items-center justify-between pointer-events-none">
              <span className="text-sm text-[#0C2340]">{item}</span>
              <div className="w-8 h-4 bg-[#dbe8f5] rounded-full relative border border-[rgba(12,35,64,0.18)]">
                <div className="w-3 h-3 bg-[#1a4a7a] rounded-full absolute top-0.5 right-0.5" />
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-6 pb-12">
        <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">5. Legal Documents</h3>
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6 flex flex-col md:flex-row gap-6">
          <div className="flex-1 space-y-2 pointer-events-none">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Terms & Conditions</h4>
            <input type="text" disabled value="v1.4 (Active)" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340]" />
          </div>
          <div className="flex-1 space-y-2 pointer-events-none">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Risk Acknowledgement</h4>
            <input type="text" disabled value="v2.0 (Active)" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340]" />
          </div>
          <div className="flex-1 space-y-2 pointer-events-none">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Privacy Policy</h4>
            <input type="text" disabled value="v1.0 (Active)" className="w-full bg-white border border-[rgba(12,35,64,0.2)] rounded-lg px-3 py-2 text-sm text-[#0C2340]" />
          </div>
        </div>
      </section>
*/
