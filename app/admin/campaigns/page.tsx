import Link from 'next/link'
import { campaignTitle, getPromotionStatus, type PromotionRow, type PromotionStatus } from '@/lib/promotions'
import { sydneyDateKey, todaySydneyDateKey } from '@/lib/utils/sydney-time'
import CampaignHero from './CampaignHero'
import CampaignSurface from './CampaignSurface'
import CloseSaleButton from './CloseSaleButton'
import DeleteCampaignButton from './DeleteCampaignButton'
import IconTile from './IconTile'
import { requireAdminPage, sydneyDate } from './data'
import { CAMPAIGN_TEMPLATES, templateWindow } from './templates'

export const metadata = { title: 'Campaigns | Admin' }
export const dynamic = 'force-dynamic'

const CREDIT_PILL: Record<string, string> = {
  available: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  used:      'bg-blue-50 text-blue-700 border-blue-200',
  cancelled: 'bg-slate-50 text-slate-500 border-slate-200',
}

const STATUS: Record<PromotionStatus, { label: string; className: string }> = {
  live:      { label: 'Live now',  className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  scheduled: { label: 'Scheduled', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  disabled:  { label: 'Draft',     className: 'bg-amber-50 text-amber-800 border-amber-200' },
  ended:     { label: 'Ended',     className: 'bg-slate-100 text-slate-600 border-slate-200' },
}
const GROUPS: { status: PromotionStatus; heading: string }[] = [
  { status: 'scheduled', heading: 'Scheduled' },
  { status: 'disabled', heading: 'Drafts and switched off' },
  { status: 'ended', heading: 'Closed sales' },
]
const DAY_MS = 24 * 60 * 60 * 1000

/** "2026-12-18" → "18 Dec". */
function dayLabel(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

/** A campaign takes the colour and icon of the template with the same name. */
function lookOf(title: string) {
  const match = CAMPAIGN_TEMPLATES.find((t) => t.title.toLowerCase() === title.toLowerCase())
  return { gradient: match?.gradient ?? 'from-[#1e3a8a] to-[#4f46e5]', icon: match?.icon ?? 'campaign' }
}

function one<T>(v: T | T[] | null | undefined): T | null {
  return Array.isArray(v) ? v[0] ?? null : v ?? null
}

export default async function CampaignsPage() {
  const supabase = await requireAdminPage()
  const [promotionsRes, rulesRes, purchasesRes, creditsRes, grantsRes] = await Promise.all([
    supabase.from('promotions').select('*').order('starts_at', { ascending: false }),
    supabase.from('promotion_package_rules').select('promotion_id, bonus_hours, includes_free_checkout, package:block_time_packages ( hours )'),
    supabase.from('pilot_block_time_purchases').select('promotion_id, amount_paid, status').not('promotion_id', 'is', null).neq('status', 'pending'),
    supabase
      .from('checkout_credits')
      .select('id, user_id, status, created_at, used_at, used_on_booking_id, cancelled_reason, promotion_id')
      .order('created_at', { ascending: false })
      .limit(200),
    supabase
      .from('block_time_bonus_grants')
      .select('id, user_id, hours, source, reason, created_at, granted_by')
      .eq('source', 'manual')
      .order('created_at', { ascending: false })
      .limit(200),
  ])

  const campaigns = ((promotionsRes.data ?? []) as PromotionRow[]).map((promo) => ({ promo, status: getPromotionStatus(promo) }))
  const purchases = purchasesRes.data ?? []
  const sold = (id: string) => purchases.filter((p) => p.promotion_id === id).length
  const revenue = (id: string) =>
    purchases.filter((p) => p.promotion_id === id && p.status !== 'refunded').reduce((sum, p) => sum + Number(p.amount_paid || 0), 0)
  const offersOf = (id: string) =>
    ((rulesRes.data ?? []) as any[])
      .filter((r) => r.promotion_id === id)
      .map((r) => ({ hours: Number(one<any>(r.package)?.hours ?? 0), bonus: Number(r.bonus_hours), free: Boolean(r.includes_free_checkout) }))
      .filter((o) => o.hours > 0 && (o.bonus > 0 || o.free))
      .sort((a, b) => a.hours - b.hours)

  const live = campaigns.find((c) => c.status === 'live')?.promo
  const next = campaigns
    .filter((c) => c.status === 'scheduled')
    .sort((a, b) => a.promo.starts_at.localeCompare(b.promo.starts_at))[0]?.promo
  const closed = campaigns.filter((c) => c.status === 'ended').length
  const now = Date.now()
  const today = todaySydneyDateKey()
  // Soonest first, so the templates read like the year ahead.
  const templates = [...CAMPAIGN_TEMPLATES].sort((a, b) => templateWindow(a, today).startDay.localeCompare(templateWindow(b, today).startDay))

  const credits = (creditsRes.data ?? []) as any[]
  const grants = (grantsRes.data ?? []) as any[]
  const userIds = Array.from(new Set([
    ...credits.map((c) => c.user_id),
    ...grants.flatMap((g) => [g.user_id, g.granted_by]),
  ].filter(Boolean)))
  const { data: people } = userIds.length
    ? await supabase.from('profiles').select('id, full_name, email').in('id', userIds)
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] }
  const nameOf = (id: string) => {
    const p = (people ?? []).find((x) => x.id === id)
    return p?.full_name || p?.email || 'Customer'
  }

  const stats = [
    { label: 'Running now', value: live ? campaignTitle(live) : 'No sale', icon: 'bolt', tone: 'bg-emerald-100 text-emerald-700', href: '#running' },
    { label: 'Up next', value: next ? `${campaignTitle(next)} · ${dayLabel(sydneyDateKey(next.starts_at))}` : 'Nothing scheduled', icon: 'event_upcoming', tone: 'bg-blue-100 text-blue-700', href: '#scheduled' },
    { label: 'Closed sales', value: closed ? `${closed} finished` : 'None yet', icon: 'event_available', tone: 'bg-slate-200 text-slate-700', href: '#ended' },
    { label: 'Templates', value: `${CAMPAIGN_TEMPLATES.length} ready to use`, icon: 'dashboard_customize', tone: 'bg-violet-100 text-violet-700', href: '#templates' },
  ]

  return (
    <CampaignSurface>
      <CampaignHero title="Campaigns" subtitle="Create a sale, start it now or schedule it ahead, and see what each one has sold.">
        <Link href="/admin/campaigns/new" className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-[#2563eb] to-[#4f46e5] px-5 py-3 text-sm font-bold text-white shadow-md shadow-blue-500/25 transition hover:-translate-y-0.5 hover:brightness-110">
          <span className="material-symbols-outlined text-[20px]">add</span>
          Create campaign
        </Link>
      </CampaignHero>

      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 md:px-10 py-8 space-y-10 pb-16">
        {promotionsRes.error ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-amber-900">Campaigns could not be loaded: {promotionsRes.error.message}</div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {stats.map((s) => (
            <a key={s.label} href={s.href} className="flex items-center gap-3.5 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md">
              <IconTile icon={s.icon} className={`h-11 w-11 rounded-xl ${s.tone}`} />
              <span className="min-w-0">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-[#7a8aa5]">{s.label}</span>
                <span className="block truncate text-base font-bold text-[#0C2340]">{s.value}</span>
              </span>
            </a>
          ))}
        </div>

        {/* The running sale gets the big card */}
        <section id="running" className="scroll-mt-6">
          {campaigns.filter((c) => c.status === 'live').map(({ promo }) => {
            const title = campaignTitle(promo)
            const look = lookOf(title)
            const start = new Date(promo.starts_at).getTime()
            const end = new Date(promo.ends_at).getTime()
            const elapsed = Math.min(100, Math.max(0, Math.round(((now - start) / (end - start)) * 100)))
            const daysLeft = Math.max(1, Math.ceil((end - now) / DAY_MS))
            return (
              <article key={promo.id} className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-md shadow-slate-900/5">
                <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 bg-gradient-to-r ${look.gradient} px-5 py-3 text-white`}>
                  <span className="inline-flex items-center gap-2 rounded-full bg-white/20 px-3 py-1 text-[11px] font-bold uppercase tracking-widest">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-300" />
                    Live now
                  </span>
                  <h3 className="text-lg font-bold tracking-tight">{title}</h3>
                  <p className="text-sm text-white/80">{sydneyDate(promo.starts_at)} to {sydneyDate(promo.ends_at)} (Sydney)</p>
                  <div className="ml-auto flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-white/80">
                    <p><strong className="text-lg font-black text-white">{sold(promo.id)}</strong> sold</p>
                    <p><strong className="text-lg font-black text-white">{revenue(promo.id).toLocaleString('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 })}</strong> revenue</p>
                    <p><strong className="text-lg font-black text-white">{daysLeft}</strong> {daysLeft === 1 ? 'day left' : 'days left'}</p>
                  </div>
                </div>
                <div className="h-1 bg-slate-100" title={`${elapsed}% of the sale has passed`}>
                  <div className="h-full bg-emerald-500" style={{ width: `${elapsed}%` }} />
                </div>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-3 px-5 py-3">
                  <div className="flex flex-wrap gap-1.5">
                    {offersOf(promo.id).map((o) => (
                      <span key={o.hours} className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900">
                        {o.hours} hr{o.bonus > 0 ? ` +${o.bonus} bonus` : ''}{o.free ? ' · free checkout' : ''}
                      </span>
                    ))}
                  </div>
                  <div className="ml-auto flex flex-wrap gap-2">
                    <a href={`/sale?preview=${promo.id}`} target="_blank" rel="noreferrer" className="flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-[#0C2340] hover:bg-slate-50">
                      <span className="material-symbols-outlined text-[18px]">visibility</span>
                      View page
                    </a>
                    <Link href={`/admin/campaigns/${promo.id}`} className="flex h-9 items-center gap-1.5 rounded-lg bg-[#0C2340] px-3 text-sm font-semibold text-white hover:bg-[#152d5a]">
                      <span className="material-symbols-outlined text-[18px]">edit</span>
                      Edit
                    </Link>
                    <CloseSaleButton id={promo.id} title={title} />
                  </div>
                </div>
              </article>
            )
          })}
          {!live ? (
            <div className="flex flex-col items-center gap-2 rounded-3xl border-2 border-dashed border-slate-300 bg-white/60 px-6 py-10 text-center">
              <span className="material-symbols-outlined text-[34px] text-[#4f46e5]">rocket_launch</span>
              <p className="font-semibold text-[#0C2340]">No sale is running</p>
              <p className="text-sm text-[#5b6b86]">Create a campaign or pick a template below.</p>
            </div>
          ) : null}
        </section>

        {GROUPS.map(({ status, heading }) => {
          const items = campaigns.filter((c) => c.status === status)
          if (items.length === 0) return null
          return (
            <section key={status} id={status} className="scroll-mt-6 space-y-4">
              <h3 className="text-lg font-bold text-[#0C2340] tracking-tight">{heading}</h3>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {items.map(({ promo }) => {
                  const title = campaignTitle(promo)
                  const look = lookOf(title)
                  return (
                    <div key={promo.id} className="flex items-center gap-4 rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm transition hover:shadow-md">
                      <Link href={`/admin/campaigns/${promo.id}`} className="group flex min-w-0 flex-1 items-center gap-4">
                        <IconTile icon={look.icon} iconClass="text-[28px]" className={`h-14 w-14 rounded-2xl bg-gradient-to-br ${look.gradient} text-white`} />
                        <span className="min-w-0">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-[#0C2340] group-hover:underline">{title}</span>
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${STATUS[status].className}`}>{STATUS[status].label}</span>
                          </span>
                          <span className="mt-1 block text-xs text-[#5b6b86]">{sydneyDate(promo.starts_at)} to {sydneyDate(promo.ends_at)}</span>
                          <span className="mt-0.5 block text-xs font-medium text-[#0C2340]">{sold(promo.id)} {sold(promo.id) === 1 ? 'package' : 'packages'} sold</span>
                        </span>
                      </Link>
                      <DeleteCampaignButton id={promo.id} title={title} />
                    </div>
                  )
                })}
              </div>
            </section>
          )
        })}

        <section id="templates" className="scroll-mt-6 space-y-4">
          <div>
            <h3 className="text-lg font-bold text-[#0C2340] tracking-tight">Start from a template</h3>
            <p className="mt-1 text-sm text-[#5b6b86]">Australian sale dates in Sydney time, with text and package offers filled in. Nothing is saved until you confirm.</p>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {templates.map((t) => {
              const w = templateWindow(t, today)
              return (
                <Link key={t.id} href={`/admin/campaigns/new?template=${t.id}`} className={`group rounded-2xl border bg-gradient-to-br ${t.tint} p-5 shadow-sm transition hover:-translate-y-1 hover:shadow-lg`}>
                  <div className="flex items-start justify-between gap-3">
                    <IconTile icon={t.icon} className={`h-12 w-12 rounded-2xl bg-gradient-to-br ${t.gradient} text-white shadow-md transition group-hover:scale-110`} />
                    <span className="rounded-full bg-white/80 px-3 py-1 text-xs font-semibold text-[#3d5a80]">{dayLabel(w.startDay)} – {dayLabel(w.endDay)} {w.endDay.slice(0, 4)}</span>
                  </div>
                  <p className="mt-4 font-bold text-[#0C2340]">{t.title}</p>
                  <p className="text-sm text-[#5b6b86]">{t.tagline}</p>
                  <p className="mt-3 inline-flex items-center gap-1 text-sm font-semibold text-[#2563eb]">
                    Use template
                    <span className="material-symbols-outlined text-[17px] transition group-hover:translate-x-1">arrow_forward</span>
                  </p>
                </Link>
              )
            })}
          </div>
        </section>

        <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <div className="space-y-4">
            <h3 className="text-lg font-bold text-[#0C2340] tracking-tight">Free checkout credits</h3>
            <div className="rounded-xl border border-slate-200 bg-white shadow-sm divide-y divide-slate-100">
              {credits.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-[#3d5a80]">
                  <IconTile icon="redeem" className="h-11 w-11 rounded-full bg-emerald-50 text-emerald-600" />
                  No credits issued yet.
                </div>
              ) : credits.map((c) => (
                <div key={c.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                  <div>
                    <Link href={`/admin/users/${c.user_id}`} className="font-medium text-[#0C2340] hover:underline">{nameOf(c.user_id)}</Link>
                    <p className="text-xs text-[#3d5a80]">
                      Issued {sydneyDate(c.created_at)}
                      {c.used_at ? ` · used ${sydneyDate(c.used_at)}` : ''}
                      {c.cancelled_reason ? ` · ${c.cancelled_reason}` : ''}
                      {!c.promotion_id ? ' · manual' : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    {c.used_on_booking_id ? (
                      <Link href={`/admin/bookings/requests/${c.used_on_booking_id}`} className="text-xs font-medium text-[#1a4fd6] hover:underline">Checkout</Link>
                    ) : null}
                    <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold capitalize ${CREDIT_PILL[c.status] ?? CREDIT_PILL.cancelled}`}>{c.status}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-4">
            <h3 className="text-lg font-bold text-[#0C2340] tracking-tight">Case-by-case bonus hours</h3>
            <div className="rounded-xl border border-slate-200 bg-white shadow-sm divide-y divide-slate-100">
              {grants.length === 0 ? (
                <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-[#3d5a80]">
                  <IconTile icon="more_time" className="h-11 w-11 rounded-full bg-amber-50 text-amber-600" />
                  <p>None yet. Add them from a customer&apos;s profile → Billing → Bonus hours &amp; free checkout.</p>
                </div>
              ) : grants.map((g) => (
                <div key={g.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                  <div>
                    <Link href={`/admin/users/${g.user_id}`} className="font-medium text-[#0C2340] hover:underline">{nameOf(g.user_id)}</Link>
                    <p className="text-xs text-[#3d5a80]">{g.reason} · {sydneyDate(g.created_at)} · by {nameOf(g.granted_by)}</p>
                  </div>
                  <span className="font-semibold text-amber-700 tabular-nums">+{Number(g.hours)} h</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </CampaignSurface>
  )
}
