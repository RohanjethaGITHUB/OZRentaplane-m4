import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import PortalPageHero from '@/components/PortalPageHero'
import { formatDateFromISO } from '@/lib/formatDateTime'
import { createBlockTimeOveragePaymentSession, cancelPendingBlockTimePurchase } from '@/app/actions/payment'
import { PAYMENT_CONFIG } from '@/lib/payments/config'
import BlockTimeTopupCard from '../pricing/BlockTimeTopupCard'

export const metadata = { title: 'Purchase History | OZRentAPlane' }

type PackageRow = {
  id: string
  name: string
  hours: number
  rate_per_hour: number
  total_price: number
  validity_days: number
}

type PurchaseRow = {
  id: string
  status: string
  hours_purchased: number
  hours_remaining: number
  bonus_hours?: number | null
  rate_per_hour: number
  amount_paid: number
  purchased_at: string
  activated_at: string | null
  expires_at: string
  queue_position: number | null
  refund_amount: number | null
  refunded_at: string | null
  package: PackageJoin | PackageJoin[] | null
}

type PackageJoin = { name: string; validity_days: number }

type UsageRow = {
  id: string
  booking_id: string
  hours_deducted: number
  overflow_hours: number
  overflow_amount: number
  hours_after: number
  deducted_at: string
  invoice: InvoiceJoin | InvoiceJoin[] | null
  booking: BookingJoin | BookingJoin[] | null
}

type InvoiceJoin = { id: string; invoice_number: string; total: number; pdf_url: string | null }
type BookingJoin = {
  id: string
  booking_reference: string | null
  scheduled_start: string | null
  scheduled_end: string | null
  status: string
  aircraft: { registration: string } | { registration: string }[] | null
}

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

function formatAud(value: number): string {
  return value.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2 })
}

import { ONLINE_PAYMENTS_ENABLED } from '@/lib/payments/online-payments'
import { pendingPurchaseDisplay } from '@/lib/payments/block-time-purchase-status'

function packageName(purchase: PurchaseRow): string {
  return one(purchase.package)?.name ?? 'Block Time'
}

const PURCHASE_STATUS_PILL: Record<string, { label: string; className: string; dot: string }> = {
  active: { label: 'Active', className: 'text-emerald-700 bg-emerald-50 border-emerald-200', dot: 'bg-emerald-500' },
  pending: { label: 'Pending payment', className: 'text-amber-700 bg-amber-50 border-amber-200', dot: 'bg-amber-400' },
  exhausted: { label: 'Used up', className: 'text-slate-600 bg-slate-50 border-slate-200', dot: 'bg-slate-400' },
  expired: { label: 'Expired', className: 'text-slate-600 bg-slate-50 border-slate-200', dot: 'bg-slate-400' },
  refunded: { label: 'Refunded', className: 'text-red-700 bg-red-50 border-red-200', dot: 'bg-red-400' },
}

function StatusPill({ status, receiptStatus }: { status: string; receiptStatus?: string | null }) {
  const pending = status === 'pending' ? pendingPurchaseDisplay(receiptStatus) : null
  const cfg = pending
    ? { label: pending.label, className: pending.pillClass, dot: pending.dotClass }
    : PURCHASE_STATUS_PILL[status] ?? {
    label: status.replace(/_/g, ' '),
    className: 'text-slate-600 bg-slate-50 border-slate-200',
    dot: 'bg-slate-400',
  }

  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${cfg.className}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${cfg.dot}`} />
      {cfg.label}
    </span>
  )
}

function SectionHeading({ icon, label }: { icon: string; label: string }) {
  return (
    <div className="mb-4 flex items-center gap-2">
      <span className="material-symbols-outlined text-[18px] text-[#1a4fd6]">{icon}</span>
      <span className="text-[13px] font-semibold uppercase tracking-[0.05em] text-[#152d5a]">{label}</span>
    </div>
  )
}

export default async function PurchaseHistoryPage({
  searchParams,
}: {
  searchParams?: { [key: string]: string | string[] | undefined }
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  if (searchParams?.block_time_purchase === 'cancelled' || searchParams?.block_time_topup === 'cancelled') {
    const admin = createAdminClient()
    await admin
      .from('pilot_block_time_purchases')
      .delete()
      .eq('user_id', user.id)
      .eq('status', 'pending')
  }

  const [
    { data: profile },
    { data: packageRows },
    { data: purchaseRows },
    { data: usageRows },
    { data: overageRows },
    { data: landingInvoiceRows },
    { data: topupRows },
    { data: packageInvoiceRows },
  ] = await Promise.all([
    supabase
      .from('profiles')
      .select('pilot_clearance_status')
      .eq('id', user.id)
      .single(),
    supabase
      .from('block_time_packages')
      .select('id, name, hours, rate_per_hour, total_price, validity_days')
      .eq('is_active', true)
      .order('display_order', { ascending: true }),
    supabase
      .from('pilot_block_time_purchases')
      .select(`
        id,
        status,
        hours_purchased,
        hours_remaining,
        bonus_hours,
        rate_per_hour,
        amount_paid,
        purchased_at,
        activated_at,
        expires_at,
        queue_position,
        refund_amount,
        refunded_at,
        package:block_time_packages ( name, validity_days )
      `)
      .eq('user_id', user.id)
      .order('purchased_at', { ascending: false }),
    supabase
      .from('pilot_block_time_usage')
      .select(`
        id,
        booking_id,
        hours_deducted,
        overflow_hours,
        overflow_amount,
        hours_after,
        deducted_at,
        invoice:invoices ( id, invoice_number, total, pdf_url ),
        booking:bookings ( id, booking_reference, scheduled_start, scheduled_end, status, aircraft ( registration ) )
      `)
      .eq('user_id', user.id)
      .order('deducted_at', { ascending: false }),
    supabase
      .from('invoices')
      .select('id, invoice_number, total, created_at, pdf_url, booking_id, status')
      .eq('user_id', user.id)
      .eq('is_block_time_overage', true)
      .in('status', ['awaiting', 'bank_transfer_pending_review'])
      .order('created_at', { ascending: true }),
    // Unpaid landing fee invoices — block time flight invoices that are not
    // overage invoices. Paid via Stripe or bank transfer (admin confirms).
    supabase
      .from('invoices')
      .select('id, invoice_number, total, created_at, pdf_url, payment_method, booking_id')
      .eq('user_id', user.id)
      .eq('billing_mode', 'block_time')
      .eq('type', 'flight')
      .eq('is_block_time_overage', false)
      .eq('status', 'awaiting')
      .order('created_at', { ascending: true }),
    createAdminClient()
      .from('block_time_topups')
      .select(`
        id,
        purchase_id,
        hours_added,
        rate_per_hour,
        amount_paid,
        validity_extension_days,
        invoice_id,
        created_at,
        purchase:pilot_block_time_purchases(
          id,
          package:block_time_packages(name)
        ),
        invoice:invoices(id, invoice_number, pdf_url, status)
      `)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false }),
    supabase
      .from('invoices')
      .select('id, invoice_number, total, created_at, pdf_url, block_time_purchase_id')
      .eq('user_id', user.id)
      .eq('type', 'block_time_purchase'),
  ])

  const isCleared = profile?.pilot_clearance_status === 'cleared_to_fly'
  const packages = (packageRows ?? []) as PackageRow[]
  const purchases = (purchaseRows ?? []) as unknown as PurchaseRow[]
  const usage = (usageRows ?? []) as unknown as UsageRow[]
  const topupOutcomeRaw = searchParams?.block_time_topup
  const topupOutcome = Array.isArray(topupOutcomeRaw) ? topupOutcomeRaw[0] : topupOutcomeRaw ?? null
  const overageOutcomeRaw = searchParams?.overage_payment
  const overageOutcome = Array.isArray(overageOutcomeRaw) ? overageOutcomeRaw[0] : overageOutcomeRaw ?? null
  const outstandingOverages = (overageRows ?? []) as {
    id: string
    invoice_number: string
    total: number
    created_at: string
    pdf_url: string | null
    status?: string | null
  }[]
  const outstandingLandingInvoices = (landingInvoiceRows ?? []) as {
    id: string
    invoice_number: string
    total: number
    created_at: string
    pdf_url: string | null
    payment_method: string | null
    booking_id: string | null
  }[]
  const bankDetails =
    PAYMENT_CONFIG.BANK_ACCOUNT_NAME && PAYMENT_CONFIG.BANK_BSB && PAYMENT_CONFIG.BANK_ACCOUNT_NUMBER
      ? {
          accountName: PAYMENT_CONFIG.BANK_ACCOUNT_NAME,
          bsb: PAYMENT_CONFIG.BANK_BSB,
          accountNumber: PAYMENT_CONFIG.BANK_ACCOUNT_NUMBER,
        }
      : null

  const packageInvoicesByPurchaseId = new Map<string, { id: string; invoice_number: string; pdf_url: string | null }>()
  for (const inv of (packageInvoiceRows ?? []) as any[]) {
    if (inv.block_time_purchase_id) {
      packageInvoicesByPurchaseId.set(inv.block_time_purchase_id, inv)
    }
  }

  const topups = (topupRows ?? []) as any[]

  const activePurchases = purchases
    .filter((p) => p.status === 'active')
    .sort((a, b) => {
      const qa = a.queue_position ?? Number.MAX_SAFE_INTEGER
      const qb = b.queue_position ?? Number.MAX_SAFE_INTEGER
      if (qa !== qb) return qa - qb
      return new Date(a.activated_at ?? a.purchased_at).getTime() - new Date(b.activated_at ?? b.purchased_at).getTime()
    })

  const pendingPurchases = purchases.filter((p) => p.status === 'pending')
  const latestReceiptStatusByPurchase = new Map<string, string>()
  if (pendingPurchases.length > 0) {
    const { data: receiptRows } = await createAdminClient()
      .from('block_time_bank_transfer_submissions')
      .select('purchase_id, status, submitted_at')
      .eq('customer_id', user.id)
      .in('purchase_id', pendingPurchases.map((p) => p.id))
      .order('submitted_at', { ascending: false })
    for (const row of receiptRows ?? []) {
      if (!latestReceiptStatusByPurchase.has(row.purchase_id)) {
        latestReceiptStatusByPurchase.set(row.purchase_id, row.status)
      }
    }
  }
  const completedPurchases = purchases.filter((p) => p.status !== 'pending')
  const hasActivePackage = activePurchases.length > 0
  const topupEligiblePurchase =
    activePurchases[0] ??
    purchases.find(
      (p) => (p.status === 'active' || p.status === 'exhausted') && new Date(p.expires_at).getTime() > Date.now()
    ) ?? null

  const latestExpiredPurchase = purchases.find((p) => p.status === 'expired') ?? null
  const expiredHoursRemaining = Number(latestExpiredPurchase?.hours_remaining ?? 0)

  const totalHoursRemaining = activePurchases.reduce((sum, p) => sum + Number(p.hours_remaining || 0), 0)
  const earliestExpiry = activePurchases
    .map((p) => p.expires_at)
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0] ?? null

  return (
    <>
      <PortalPageHero
        eyebrow="Dashboard"
        title="Purchase History"
        subtitle="Review pending purchases, manage your active block time, and see every flight billed to your package."
        backgroundImage="/optimized/pricing-hero-1400.jpg"
        backgroundPosition="center"
        backHref="/dashboard"
        backLabel="Back to dashboard"
        statusPill={
          activePurchases.length > 0
            ? { label: `${totalHoursRemaining.toFixed(1)}h remaining`, color: 'green', pulse: true }
            : latestExpiredPurchase && expiredHoursRemaining > 0
            ? { label: `${expiredHoursRemaining.toFixed(1)}h remaining (expired)`, color: 'slate' }
            : { label: purchases.length > 0 ? 'Purchase history' : 'No active package', color: 'slate' }
        }
      />

      <div className="mx-auto max-w-[1320px] space-y-6 sm:space-y-8 pb-24 sm:pb-16 pt-2">
        {topupOutcome === 'success' ? (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 sm:px-5 py-3.5 sm:py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <p className="text-[14px] font-semibold text-emerald-800">Top-up payment received</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-emerald-700">
                Your hours have been added — your new balance and extended expiry are reflected below. A tax invoice has also been generated.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Link
                href="/dashboard/billing"
                className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3.5 py-2 text-[12px] font-bold text-white transition-colors hover:bg-emerald-700 shadow-sm"
              >
                <span className="material-symbols-outlined text-[16px]">receipt_long</span>
                View Tax Invoices
              </Link>
            </div>
          </div>
        ) : topupOutcome === 'cancelled' ? (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 sm:px-5 py-3.5 sm:py-4">
            <p className="text-[14px] font-semibold text-amber-900">Top-up cancelled</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-amber-800">
              No payment was taken. Your package is unchanged — you can start a new top-up whenever you are ready.
            </p>
          </div>
        ) : null}

      {overageOutcome === 'success' ? (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 sm:px-5 py-3.5 sm:py-4">
          <p className="text-[14px] font-semibold text-emerald-800">Overage payment received</p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-emerald-700">
            Thank you — your overage invoice is being marked paid now. Bookings, block time purchases, and top-ups will be
            available again within a minute or two of Stripe confirming the payment.
          </p>
        </div>
      ) : overageOutcome === 'cancelled' ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 sm:px-5 py-3.5 sm:py-4">
          <p className="text-[14px] font-semibold text-amber-900">Overage payment cancelled</p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-amber-800">
            No payment was taken. The overage invoice remains outstanding — new bookings and block time purchases stay
            unavailable until it is paid.
          </p>
        </div>
      ) : null}

      {outstandingOverages.length > 0 && (
        <section className="rounded-2xl border border-rose-200 bg-rose-50 px-4 sm:px-6 py-4 sm:py-5">
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-rose-600">Action required</p>
              <h2 className="mt-1 text-[18px] font-semibold text-rose-900">Outstanding block time overage</h2>
              <p className="mt-1.5 max-w-xl text-[13px] leading-relaxed text-rose-800">
                A recent flight exceeded your block time balance. The extra hours were billed at your locked package rate on
                the {outstandingOverages.length === 1 ? 'invoice' : 'invoices'} below. New bookings, package purchases, and
                top-ups are unavailable until {outstandingOverages.length === 1 ? 'it is' : 'they are'} paid.
              </p>
            </div>
          </div>
          <div className="mt-4 space-y-3">
            {outstandingOverages.map((invoice) => (
              <div
                key={invoice.id}
                className="flex flex-col gap-3 rounded-xl border border-rose-200 bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <p className="text-[13px] font-semibold text-[#152d5a]">
                    Invoice {invoice.invoice_number} — ${Number(invoice.total).toFixed(2)}
                  </p>
                  <p className="text-[12px] text-[#4b6390]">
                    Issued {new Date(invoice.created_at).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney' })}
                    {invoice.pdf_url && (
                      <>
                        {' · '}
                        <a
                          href={invoice.pdf_url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[#1a4fd6] underline underline-offset-2"
                        >
                          View PDF
                        </a>
                      </>
                    )}
                  </p>
                </div>
                {invoice.status === 'bank_transfer_pending_review' ? (
                  <span className="inline-flex items-center justify-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-4 py-2 text-[12px] font-semibold text-amber-800">
                    <span className="material-symbols-outlined text-[16px]">hourglass_top</span>
                    Bank transfer receipt under review
                  </span>
                ) : ONLINE_PAYMENTS_ENABLED ? (
                  <form action={createBlockTimeOveragePaymentSession.bind(null, invoice.id)}>
                    <button
                      type="submit"
                      className="inline-flex items-center justify-center rounded-full bg-rose-600 px-5 py-2.5 text-[12px] font-bold uppercase tracking-widest text-white transition-colors hover:bg-rose-500 w-full sm:w-auto"
                    >
                      Pay ${Number(invoice.total).toFixed(2)} now
                    </button>
                  </form>
                ) : (
                  <div className="flex flex-col items-stretch gap-1.5 sm:items-end">
                    <span className="text-center text-[11px] font-semibold text-rose-800/80">
                      Pay online: temporarily unavailable
                    </span>
                    <Link
                      href={(invoice as any).booking_id ? `/dashboard/bookings/${(invoice as any).booking_id}#payment` : '/dashboard/bookings'}
                      className="inline-flex items-center justify-center gap-1.5 rounded-full bg-rose-600 px-5 py-2.5 text-[12px] font-bold uppercase tracking-widest text-white transition-colors hover:bg-rose-500"
                    >
                      Pay ${Number(invoice.total).toFixed(2)} by bank transfer
                    </Link>
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {outstandingLandingInvoices.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50 px-4 sm:px-6 py-4 sm:py-5">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-amber-700">Payment required</p>
            <h2 className="mt-1 text-[18px] font-semibold text-amber-900">Landing fee {outstandingLandingInvoices.length === 1 ? 'invoice' : 'invoices'}</h2>
            <p className="mt-1.5 max-w-xl text-[13px] leading-relaxed text-amber-800">
              Landing fees are invoiced separately from your block time hours.
            </p>
          </div>
          <div className="mt-4 space-y-3">
            {outstandingLandingInvoices.map((invoice) => (
              <div
                key={invoice.id}
                className="flex flex-col gap-3 rounded-xl border border-amber-200 bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <p className="text-[13px] font-semibold text-[#152d5a]">
                    Invoice {invoice.invoice_number} — ${Number(invoice.total).toFixed(2)}
                  </p>
                  <p className="text-[12px] text-[#4b6390]">
                    Issued {new Date(invoice.created_at).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney' })}
                    {invoice.pdf_url && (
                      <>
                        {' · '}
                        <a
                          href={invoice.pdf_url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[#1a4fd6] underline underline-offset-2"
                        >
                          View PDF
                        </a>
                      </>
                    )}
                  </p>
                  {invoice.payment_method === 'bank_transfer' && (
                    <p className="mt-1.5 text-[12px] leading-relaxed text-[#4b6390]">
                      Pay by bank transfer using <span className="font-semibold text-[#152d5a]">{invoice.invoice_number}</span> as
                      the reference{bankDetails ? (
                        <>
                          {': '}
                          <span className="font-semibold text-[#152d5a]">{bankDetails.accountName}</span>
                          {' · BSB '}
                          <span className="font-mono text-[#152d5a]">{bankDetails.bsb}</span>
                          {' · Acc '}
                          <span className="font-mono text-[#152d5a]">{bankDetails.accountNumber}</span>
                        </>
                      ) : null}. The team will mark it settled once the transfer arrives.
                    </p>
                  )}
                </div>
                {invoice.payment_method !== 'bank_transfer' && (
                  invoice.booking_id ? (
                    <Link
                      href={`/dashboard/bookings/${invoice.booking_id}#payment`}
                      className="inline-flex items-center justify-center rounded-full bg-[#1a4fd6] px-5 py-2.5 text-[12px] font-bold uppercase tracking-widest text-white transition-colors hover:bg-[#1540a8] w-full sm:w-auto"
                    >
                      Pay ${Number(invoice.total).toFixed(2)} now
                    </Link>
                  ) : (
                    ONLINE_PAYMENTS_ENABLED ? (
                      <form action={createBlockTimeOveragePaymentSession.bind(null, invoice.id)}>
                        <button
                          type="submit"
                          className="inline-flex items-center justify-center rounded-full bg-[#1a4fd6] px-5 py-2.5 text-[12px] font-bold uppercase tracking-widest text-white transition-colors hover:bg-[#1540a8] w-full sm:w-auto"
                        >
                          Pay ${Number(invoice.total).toFixed(2)} now
                        </button>
                      </form>
                    ) : (
                      <span className="text-center text-[11px] font-semibold text-amber-800/80">
                        Pay online: temporarily unavailable
                      </span>
                    )
                  )
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      <section
        id="top-up"
        className="rounded-2xl border border-[#152d5a]/10 bg-white p-4 sm:p-6 md:p-8"
        style={{ boxShadow: '0 4px 40px rgba(2,10,22,0.08)' }}
      >
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-start">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#1a4fd6]">Current balance</p>
            <h2
              className="mt-2 text-[32px] font-normal leading-tight text-[#152d5a] md:text-[38px]"
              style={{ fontFamily: 'Newsreader, Georgia, serif' }}
            >
              {hasActivePackage ? (
                `${totalHoursRemaining.toFixed(1)} hours remaining`
              ) : latestExpiredPurchase && expiredHoursRemaining > 0 ? (
                <>
                  {expiredHoursRemaining.toFixed(1)} hours left
                  <span className="ml-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-sans font-semibold text-slate-600 bg-slate-100 border border-slate-300 align-middle">
                    <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                    Expired
                  </span>
                </>
              ) : (
                `${totalHoursRemaining.toFixed(1)} hours remaining`
              )}
            </h2>
            <p className="mt-1.5 text-[14px] text-[#4b6390]">
              {hasActivePackage ? (
                <>
                  Across{' '}
                  <span className="font-semibold text-[#152d5a]">
                    {activePurchases.length} active {activePurchases.length === 1 ? 'package' : 'packages'}
                  </span>
                  {earliestExpiry ? <> · earliest expiry {formatDateFromISO(earliestExpiry)}</> : null}
                </>
              ) : latestExpiredPurchase && expiredHoursRemaining > 0 ? (
                <>
                  You have {expiredHoursRemaining.toFixed(1)} hours unspent from your{' '}
                  <span className="font-semibold text-[#152d5a]">{packageName(latestExpiredPurchase)}</span>, which expired on {formatDateFromISO(latestExpiredPurchase.expires_at)}. To reactivate block-time savings, purchase a new package.
                </>
              ) : (
                'You have no active block time package. Purchase one below to lock in a lower hourly rate.'
              )}
            </p>
          </div>
          {topupEligiblePurchase ? (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href="#top-up"
                className="inline-flex items-center gap-1 self-start rounded-full border border-[#1a4fd6]/10 bg-[#f0f6ff] px-3.5 py-1.5 text-[12px] font-bold text-[#1a4fd6] transition-colors hover:bg-[#e0eeff] hover:text-[#153eb2]"
              >
                Top up {packageName(topupEligiblePurchase)}
                <span className="material-symbols-outlined text-[14px]">add</span>
              </Link>
              <Link
                href="/dashboard/pricing"
                className="inline-flex items-center gap-1 self-start rounded-full border border-[#152d5a]/10 bg-white px-3.5 py-1.5 text-[12px] font-bold text-[#4b6390] transition-colors hover:text-[#152d5a]"
              >
                Browse packages
                <span className="material-symbols-outlined text-[14px]">sell</span>
              </Link>
            </div>
          ) : (
            <Link
              href="/dashboard/pricing"
              className="inline-flex items-center gap-1 self-start rounded-full border border-[#1a4fd6]/10 bg-[#f0f6ff] px-3.5 py-1.5 text-[12px] font-bold text-[#1a4fd6] transition-colors hover:bg-[#e0eeff] hover:text-[#153eb2]"
            >
              Browse packages
              <span className="material-symbols-outlined text-[14px]">sell</span>
            </Link>
          )}
        </div>

        {hasActivePackage ? (
          <div className="mt-6 flex flex-col gap-3">
            {activePurchases.map((purchase, index) => {
              const bonus = Number(purchase.bonus_hours ?? 0)
              const totalHours = Number(purchase.hours_purchased) + bonus
              const used = totalHours - Number(purchase.hours_remaining)
              const pct = Math.min(100, Math.max(0, (Number(purchase.hours_remaining) / totalHours) * 100))

              return (
                <div
                  key={purchase.id}
                  className="rounded-xl border border-[#e2e8f0]/80 bg-[#f8fbff]/70 p-4 transition-colors hover:bg-[#f8fbff]"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[16px] font-semibold text-[#152d5a]">{packageName(purchase)}</h3>
                        {activePurchases.length > 1 ? (
                          <span className="rounded-full border border-[#1a4fd6]/15 bg-[#f0f6ff] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#1a4fd6]">
                            {index === 0 ? 'Used first' : `Queue #${index + 1}`}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[12px] text-[#4b6390]">
                        ${Number(purchase.rate_per_hour).toFixed(0)}/hr · expires {formatDateFromISO(purchase.expires_at)}
                      </p>
                    </div>
                    <p className="text-[14px] font-semibold text-[#152d5a]">
                      {Number(purchase.hours_remaining).toFixed(1)}h
                      <span className="font-normal text-[#4b6390]"> of {totalHours % 1 === 0 ? totalHours.toFixed(0) : totalHours.toFixed(1)}h left</span>
                      {bonus > 0 ? (
                        <span className="ml-1.5 rounded-full bg-amber-50 px-2 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide text-amber-700">
                          incl. {bonus} bonus
                        </span>
                      ) : null}
                    </p>
                  </div>
                  <div className="mt-3 h-2 overflow-hidden rounded-full bg-[#e2e8f0]">
                    <div className="h-full rounded-full bg-[#1a4fd6]" style={{ width: `${pct}%` }} />
                  </div>
                  {used > 0 ? <p className="mt-1.5 text-[11px] text-[#4b6390]">{used.toFixed(1)}h flown so far</p> : null}
                </div>
              )
            })}
          </div>
        ) : latestExpiredPurchase && expiredHoursRemaining > 0 ? (
          <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[16px] font-semibold text-[#152d5a]">{packageName(latestExpiredPurchase)}</h3>
                  <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-600">
                    Expired
                  </span>
                </div>
                <p className="mt-0.5 text-[12px] text-[#4b6390]">
                  ${Number(latestExpiredPurchase.rate_per_hour).toFixed(0)}/hr · expired {formatDateFromISO(latestExpiredPurchase.expires_at)}
                </p>
              </div>
              <p className="text-[14px] font-semibold text-slate-700">
                {expiredHoursRemaining.toFixed(1)}h
                <span className="font-normal text-[#4b6390]"> of {(Number(latestExpiredPurchase.hours_purchased) + Number(latestExpiredPurchase.bonus_hours ?? 0)).toFixed(0)}h left</span>
              </p>
            </div>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full rounded-full bg-slate-400"
                style={{ width: `${Math.min(100, (expiredHoursRemaining / (Number(latestExpiredPurchase.hours_purchased) + Number(latestExpiredPurchase.bonus_hours ?? 0))) * 100)}%` }}
              />
            </div>
            {Number(latestExpiredPurchase.hours_purchased) + Number(latestExpiredPurchase.bonus_hours ?? 0) - expiredHoursRemaining > 0 ? (
              <p className="mt-1.5 text-[11px] text-[#4b6390]">
                {(Number(latestExpiredPurchase.hours_purchased) + Number(latestExpiredPurchase.bonus_hours ?? 0) - expiredHoursRemaining).toFixed(1)}h flown so far · {expiredHoursRemaining.toFixed(1)}h expired
              </p>
            ) : null}
          </div>
        ) : null}

        {topupEligiblePurchase ? (
          <BlockTimeTopupCard
            purchaseId={topupEligiblePurchase.id}
            packageName={packageName(topupEligiblePurchase)}
            hoursPurchased={Number(topupEligiblePurchase.hours_purchased)}
            hoursRemaining={Number(topupEligiblePurchase.hours_remaining)}
            ratePerHour={Number(topupEligiblePurchase.rate_per_hour)}
            expiresAt={topupEligiblePurchase.expires_at}
            validityDays={Number(one(topupEligiblePurchase.package)?.validity_days ?? 0)}
          />
        ) : null}
      </section>

      {pendingPurchases.length > 0 ? (
        <section id="pending-purchases" className="scroll-mt-24">
          <SectionHeading icon="hourglass_top" label="Pending purchases" />
          <div className="flex flex-col gap-3">
            {pendingPurchases.map((purchase) => (
              <div
                key={purchase.id}
                className="flex flex-col gap-3 rounded-2xl border border-amber-200 bg-amber-50/60 p-5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[15px] font-semibold text-[#152d5a]">{packageName(purchase)}</h3>
                    <StatusPill status="pending" receiptStatus={latestReceiptStatusByPurchase.get(purchase.id)} />
                  </div>
                  <p className="mt-1 text-[12px] text-[#4b6390]">
                    {Number(purchase.hours_purchased).toFixed(0)} hours · {formatAud(Number(purchase.amount_paid))} · started{' '}
                    {formatDateFromISO(purchase.purchased_at)}
                  </p>
                </div>
                {(() => {
                  const receiptStatus = latestReceiptStatusByPurchase.get(purchase.id)
                  const underReview = receiptStatus === 'pending_review'
                  const message = underReview
                    ? 'Bank transfer receipt received — awaiting admin review.'
                    : receiptStatus === 'resubmission_requested'
                      ? 'We need a clearer receipt for this transfer. Please upload a new one.'
                      : receiptStatus === 'rejected'
                        ? 'Your transfer could not be verified. See the note and upload a new receipt.'
                        : 'Waiting for your bank transfer receipt.'
                  return (
                    <div className="flex flex-col items-start gap-2 sm:items-end">
                      <p className="max-w-[420px] text-[12px] leading-relaxed text-amber-800">{message}</p>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/dashboard/purchases/${purchase.id}/bank-transfer`}
                          className="inline-flex items-center justify-center rounded-full bg-[#152d5a] px-3.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#1a3a6e]"
                        >
                          {underReview ? 'View status' : 'Complete payment'}
                        </Link>
                        {underReview ? null : (
                          <form
                            action={async () => {
                              'use server'
                              await cancelPendingBlockTimePurchase(purchase.id)
                            }}
                          >
                            <button
                              type="submit"
                              className="inline-flex items-center justify-center rounded-full border border-amber-300 bg-white px-3 py-1 text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-100"
                            >
                              Discard reservation
                            </button>
                          </form>
                        )}
                      </div>
                    </div>
                  )
                })()}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {(completedPurchases.length > 0 || topups.length > 0) ? (
        <section>
          <SectionHeading icon="receipt_long" label="Purchase history" />
          <div className="overflow-hidden rounded-2xl border border-[#152d5a]/10 bg-white">
            {completedPurchases.map((purchase, idx) => {
              const inv = packageInvoicesByPurchaseId.get(purchase.id)
              const invoiceUrl = `/dashboard/purchases/${inv?.invoice_number || purchase.id}/invoice`

              return (
                <div
                  key={purchase.id}
                  className={`flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between ${
                    idx > 0 ? 'border-t border-[#152d5a]/[0.07]' : ''
                  }`}
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[14px] font-semibold text-[#152d5a]">{packageName(purchase)}</p>
                      <StatusPill status={purchase.status} />
                    </div>
                    <p className="mt-0.5 text-[12px] text-[#4b6390]">
                      {Number(purchase.hours_remaining) > 0 ? (
                        <span className="font-semibold text-[#152d5a]">{Number(purchase.hours_remaining).toFixed(1)}h remaining of </span>
                      ) : null}
                      {Number(purchase.hours_purchased).toFixed(0)} hours at ${Number(purchase.rate_per_hour).toFixed(0)}/hr
                      {Number(purchase.bonus_hours ?? 0) > 0 ? ` + ${Number(purchase.bonus_hours)} bonus` : ''} ·
                      purchased {formatDateFromISO(purchase.purchased_at)}
                      {purchase.status === 'active' ? (
                        <> · expires {formatDateFromISO(purchase.expires_at)}</>
                      ) : purchase.status === 'expired' ? (
                        <> · expired {formatDateFromISO(purchase.expires_at)}</>
                      ) : null}
                    </p>
                    {purchase.status === 'refunded' && purchase.refunded_at ? (
                      <p className="mt-0.5 text-[12px] font-medium text-red-600">
                        Refunded {formatAud(Number(purchase.refund_amount ?? purchase.amount_paid))} on{' '}
                        {formatDateFromISO(purchase.refunded_at)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 sm:text-right">
                    <p className="text-[14px] font-semibold text-[#152d5a]">{formatAud(Number(purchase.amount_paid))}</p>
                    <a
                      href={invoiceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-xl border border-[#152d5a]/15 bg-white px-3 py-1.5 text-[11px] font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff] hover:text-[#1a4fd6]"
                    >
                      <span className="material-symbols-outlined text-[15px]">download</span>
                      Download Invoice
                    </a>
                  </div>
                </div>
              )
            })}

            {topups.map((topup, idx) => {
              const pkg = one(topup.purchase?.package)
              const pkgName = pkg?.name || 'Block Time'
              const inv = one(topup.invoice)
              const invoiceUrl = `/dashboard/purchases/${inv?.invoice_number || topup.id}/invoice`

              return (
                <div
                  key={topup.id}
                  className={`flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between ${
                    (completedPurchases.length > 0 || idx > 0) ? 'border-t border-[#152d5a]/[0.07]' : ''
                  }`}
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[14px] font-semibold text-[#152d5a]">
                        {pkgName} (+{Number(topup.hours_added)}h Top-up)
                      </p>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        Top-up added
                      </span>
                    </div>
                    <p className="mt-0.5 text-[12px] text-[#4b6390]">
                      +{Number(topup.hours_added)} hours at ${Number(topup.rate_per_hour).toFixed(0)}/hr ·
                      added {formatDateFromISO(topup.created_at)} · extended validity by {topup.validity_extension_days} days
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 sm:text-right">
                    <p className="text-[14px] font-semibold text-[#152d5a]">{formatAud(Number(topup.amount_paid))}</p>
                    <a
                      href={invoiceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-xl border border-[#152d5a]/15 bg-white px-3 py-1.5 text-[11px] font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff] hover:text-[#1a4fd6]"
                    >
                      <span className="material-symbols-outlined text-[15px]">download</span>
                      Download Invoice
                    </a>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      <section>
        <SectionHeading icon="flight_land" label="Flights billed to block time" />
        {usage.length > 0 ? (
          <div className="overflow-hidden rounded-2xl border border-[#152d5a]/10 bg-white">
            {usage.map((row, idx) => {
              const booking = one(row.booking)
              const invoice = one(row.invoice)
              const aircraft = one(booking?.aircraft ?? null)

              return (
                <div
                  key={row.id}
                  className={`flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between ${
                    idx > 0 ? 'border-t border-[#152d5a]/[0.07]' : ''
                  }`}
                >
                  <div>
                    <p className="text-[14px] font-semibold text-[#152d5a]">
                      {booking?.scheduled_start
                        ? new Date(booking.scheduled_start).toLocaleDateString('en-AU', {
                            day: 'numeric',
                            month: 'short',
                            year: 'numeric',
                          })
                        : formatDateFromISO(row.deducted_at)}
                      {aircraft?.registration ? <span className="font-normal text-[#4b6390]"> · {aircraft.registration}</span> : null}
                      {booking?.booking_reference ? (
                        <span className="font-normal text-[#4b6390]"> · {booking.booking_reference}</span>
                      ) : null}
                    </p>
                    <p className="mt-0.5 text-[12px] text-[#4b6390]">
                      {Number(row.hours_deducted).toFixed(1)}h deducted
                      {Number(row.overflow_hours) > 0 ? (
                        <> · {Number(row.overflow_hours).toFixed(1)}h overflow ({formatAud(Number(row.overflow_amount))})</>
                      ) : null}
                      {' · '}balance after: {Number(row.hours_after).toFixed(1)}h
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {invoice?.pdf_url ? (
                      <a
                        href={invoice.pdf_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center justify-center whitespace-nowrap rounded-xl border border-[#152d5a]/20 px-4 py-2 text-[11px] font-bold uppercase tracking-[0.08em] text-[#152d5a] transition-colors hover:bg-[#f0f6ff]"
                      >
                        Invoice {invoice.invoice_number}
                      </a>
                    ) : null}
                    {booking ? (
                      <Link
                        href={`/dashboard/bookings/${booking.id}`}
                        className="flex items-center justify-between whitespace-nowrap rounded-xl bg-[#152d5a] px-4 py-2 text-[11px] font-bold uppercase tracking-[0.08em] text-white transition-colors hover:bg-[#1a3a6e]"
                      >
                        View booking
                        <span className="material-symbols-outlined ml-2 text-[14px]">chevron_right</span>
                      </Link>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-4 rounded-2xl border border-[#152d5a]/10 bg-white p-8 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#f0f6ff]">
              <span className="material-symbols-outlined text-[28px] text-[#1a4fd6]">flight_land</span>
            </div>
            <div>
              <p className="text-[16px] font-semibold text-[#152d5a]">No block time flights yet</p>
              <p className="mt-1 max-w-[360px] text-[13px] text-[#4b6390]">
                Flights billed against your block time balance will appear here after each post-flight review.
              </p>
            </div>
          </div>
        )}
      </section>
      </div>
    </>
  )
}
