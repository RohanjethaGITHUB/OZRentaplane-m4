import { notFound } from 'next/navigation'
import Link from 'next/link'
import { campaignTitle, getPromotionStatus, type PromotionRow } from '@/lib/promotions'
import CampaignForm, { type CampaignFormValues } from '../CampaignForm'
import CampaignHero from '../CampaignHero'
import CampaignSurface from '../CampaignSurface'
import { loadCampaignRules, loadScheduledWindows, requireAdminPage, sydneyDate, toSydneyInput } from '../data'

export const metadata = { title: 'Campaign | Admin' }
export const dynamic = 'force-dynamic'

function one<T>(v: T | T[] | null | undefined): T | null {
  return Array.isArray(v) ? v[0] ?? null : v ?? null
}

function aud(n: number): string {
  return n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD' })
}

export default async function CampaignPage({ params }: { params: { id: string } }) {
  const supabase = await requireAdminPage()
  const { data } = await supabase.from('promotions').select('*').eq('id', params.id).maybeSingle()
  if (!data) notFound()
  const promo = data as PromotionRow

  const [rules, purchasesRes, creditsRes] = await Promise.all([
    loadCampaignRules(supabase, promo.id),
    supabase
      .from('pilot_block_time_purchases')
      .select('id, user_id, status, hours_purchased, bonus_hours, hours_remaining, amount_paid, purchased_at, package:block_time_packages ( name )')
      .eq('promotion_id', promo.id)
      .neq('status', 'pending')
      .order('purchased_at', { ascending: false }),
    supabase.from('checkout_credits').select('id, status').eq('promotion_id', promo.id),
  ])
  const otherWindows = await loadScheduledWindows(supabase, promo.id)
  const purchases = (purchasesRes.data ?? []) as any[]
  const credits = creditsRes.data ?? []

  const userIds = Array.from(new Set(purchases.map((p) => p.user_id)))
  const { data: people } = userIds.length
    ? await supabase.from('profiles').select('id, full_name, email').in('id', userIds)
    : { data: [] as { id: string; full_name: string | null; email: string | null }[] }
  const personOf = (id: string) => (people ?? []).find((x) => x.id === id) ?? null
  const nameOf = (id: string) => personOf(id)?.full_name || personOf(id)?.email || 'Customer'

  const revenue = purchases.filter((p) => p.status !== 'refunded').reduce((s, p) => s + Number(p.amount_paid || 0), 0)
  const bonusGiven = purchases.reduce((s, p) => s + Number(p.bonus_hours || 0), 0)
  const creditsAvailable = credits.filter((c) => c.status === 'available').length
  const creditsUsed = credits.filter((c) => c.status === 'used').length

  const csvRows = [
    ['Customer', 'Email', 'Package', 'Paid hours', 'Bonus hours', 'Hours remaining', 'Amount paid', 'Status', 'Purchased (Sydney)'],
    ...purchases.map((p) => [nameOf(p.user_id), personOf(p.user_id)?.email ?? '', one<any>(p.package)?.name ?? '', p.hours_purchased, p.bonus_hours, p.hours_remaining, p.amount_paid, p.status, sydneyDate(p.purchased_at)]),
  ]
  const csvHref = `data:text/csv;charset=utf-8,${encodeURIComponent(csvRows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n'))}`

  const initial: CampaignFormValues = {
    id: promo.id,
    title: campaignTitle(promo),
    isEnabled: promo.is_enabled,
    startsAt: toSydneyInput(promo.starts_at),
    endsAt: toSydneyInput(promo.ends_at),
    headline: promo.headline ?? '',
    marqueeText: promo.marquee_text ?? '',
    pageDescription: promo.page_description ?? '',
    offerTerms: promo.offer_terms ?? '',
    rules,
  }

  return (
    <CampaignSurface>
      <CampaignHero back title={campaignTitle(promo)} subtitle="Edit this campaign and see what it has sold." />

      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 md:px-10 py-10 space-y-10 pb-24">
        <CampaignForm key={promo.id} initial={initial} status={getPromotionStatus(promo)} otherWindows={otherWindows} />

        {/* Summary */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            { label: 'Packages sold', value: String(purchases.length) },
            { label: 'Revenue (incl. GST)', value: aud(revenue) },
            { label: 'Bonus hours given', value: `${bonusGiven.toFixed(1)} h` },
            { label: 'Free checkouts', value: `${creditsUsed} used · ${creditsAvailable} waiting` },
          ].map((s) => (
            <div key={s.label} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">{s.label}</p>
              <p className="mt-2 text-2xl font-semibold text-[#0C2340] tabular-nums">{s.value}</p>
            </div>
          ))}
        </section>

        {/* Purchases */}
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <h3 className="text-xl font-semibold text-[#0C2340] tracking-tight">Sale purchases</h3>
            {purchases.length > 0 ? (
              <a href={csvHref} download={`${promo.slug}-purchases.csv`} className="inline-flex items-center gap-1.5 rounded-lg border border-[#0C2340]/15 bg-white px-3 py-2 text-sm font-medium text-[#0C2340] hover:bg-slate-50">
                <span className="material-symbols-outlined text-[18px]">download</span>
                Export CSV
              </a>
            ) : null}
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="min-w-full text-sm">
              <thead className="bg-[#f6f9fc] text-left text-xs uppercase tracking-wide text-[#3d5a80]">
                <tr>
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">Package</th>
                  <th className="px-4 py-3 text-right">Paid h</th>
                  <th className="px-4 py-3 text-right">Bonus h</th>
                  <th className="px-4 py-3 text-right">Remaining</th>
                  <th className="px-4 py-3 text-right">Paid</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Purchased</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {purchases.length === 0 ? (
                  <tr><td colSpan={8} className="px-4 py-8 text-center text-[#3d5a80]">No sale purchases yet.</td></tr>
                ) : purchases.map((p) => {
                  const c = personOf(p.user_id)
                  return (
                    <tr key={p.id} className="text-[#0C2340]">
                      <td className="px-4 py-3">
                        <Link href={`/admin/users/${p.user_id}`} className="font-medium hover:underline">{c?.full_name || nameOf(p.user_id)}</Link>
                        <p className="text-xs text-[#3d5a80]">{c?.email}</p>
                      </td>
                      <td className="px-4 py-3">{one<any>(p.package)?.name}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{Number(p.hours_purchased)}</td>
                      <td className="px-4 py-3 text-right tabular-nums text-amber-700 font-semibold">+{Number(p.bonus_hours)}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{Number(p.hours_remaining).toFixed(1)}</td>
                      <td className="px-4 py-3 text-right tabular-nums">{aud(Number(p.amount_paid))}</td>
                      <td className="px-4 py-3 capitalize">{p.status}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{sydneyDate(p.purchased_at)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>

      </div>
    </CampaignSurface>
  )
}
