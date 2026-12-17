import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { campaignTitle, getLivePromotion, type PromotionRow, type PromotionRuleRow } from '@/lib/promotions'
import SaleView from './SaleView'

// The one public sale page: it shows whichever campaign is live right now.
// Admins can look at any other campaign with ?preview=<campaign id>.

export const revalidate = 60

type Props = { searchParams?: { preview?: string } }
type PackageRow = { id: string; name: string; hours: number; rate_per_hour: number; total_price: number; validity_days: number; display_order: number }

export async function generateMetadata(): Promise<Metadata> {
  const live = await getLivePromotion(await createClient())
  if (!live) return { title: 'Sale | OZ Rent A Plane' }
  return {
    title: `${campaignTitle(live)} | OZ Rent A Plane`,
    description: live.page_description?.trim() || live.headline || undefined,
  }
}

export default async function SalePage({ searchParams }: Props) {
  const supabase = await createClient()
  const { data: userData } = await supabase.auth.getUser().catch(() => ({ data: { user: null } }))
  const user = userData?.user ?? null

  let promo: PromotionRow | null = null
  let rules: PromotionRuleRow[] = []
  let isPreview = false

  if (searchParams?.preview && user) {
    const { data: me } = await supabase.from('profiles').select('role').eq('id', user.id).single()
    if (me?.role === 'admin') {
      const { data } = await supabase.from('promotions').select('*').eq('id', searchParams.preview).maybeSingle()
      if (data) {
        promo = data as PromotionRow
        isPreview = true
        const res = await supabase.from('promotion_package_rules').select('id, promotion_id, package_id, bonus_hours, includes_free_checkout').eq('promotion_id', promo.id)
        rules = (res.data ?? []) as PromotionRuleRow[]
      }
    }
  }

  if (!promo) {
    const live = await getLivePromotion(supabase)
    // No sale running: the page must not show.
    if (!live) redirect('/shop')
    promo = live
    rules = live.rules
  }

  const { data: packageRows } = await supabase
    .from('block_time_packages')
    .select('id, name, hours, rate_per_hour, total_price, validity_days, display_order')
    .eq('is_active', true)
    .order('display_order', { ascending: true })

  const tiers = ((packageRows ?? []) as PackageRow[]).map((pkg) => {
    const rule = rules.find((r) => r.package_id === pkg.id)
    const bonus = Number(rule?.bonus_hours ?? 0)
    const total = Number(pkg.hours) + bonus
    const price = Number(pkg.total_price)
    return {
      ...pkg,
      bonus,
      freeCheckout: Boolean(rule?.includes_free_checkout),
      totalHours: total,
      price,
      effectiveRate: total > 0 ? price / total : Number(pkg.rate_per_hour),
      slug: pkg.name.toLowerCase().replace(/\s+/g, '-'),
    }
  })

  return <SaleView promo={promo} isPreview={isPreview} tiers={tiers} isLoggedIn={Boolean(user)} />
}
