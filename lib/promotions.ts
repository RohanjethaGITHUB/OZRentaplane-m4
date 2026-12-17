import type { SupabaseClient } from '@supabase/supabase-js'

// ─── Block time campaigns (table: promotions) ────────────────────────────────
// Single source of truth for "is a sale live right now", what it is called and
// "what does this package get". Used by the marketing banner, the sale page, the
// customer Block Time page, the purchase actions and the admin Campaigns pages.

export type PromotionRow = {
  id: string
  slug: string
  name: string
  title?: string | null
  page_description?: string | null
  offer_terms?: string | null
  is_enabled: boolean
  starts_at: string
  ends_at: string
  allow_uncleared_purchase: boolean
  headline: string | null
  marquee_text: string | null
  updated_at?: string
}

export type PromotionRuleRow = {
  id: string
  promotion_id: string
  package_id: string
  bonus_hours: number
  includes_free_checkout: boolean
}

export type PromotionStatus = 'disabled' | 'scheduled' | 'live' | 'ended'

export type PackagePromo = {
  promotionId: string
  bonusHours: number
  freeCheckout: boolean
}

export type LivePromotion = PromotionRow & {
  rules: PromotionRuleRow[]
}

/** Sale name customers see, e.g. "End of Year Sale". */
export function campaignTitle(promo: Pick<PromotionRow, 'name' | 'title'>): string {
  return promo.title?.trim() || promo.name
}

/** Title of one campaign (live or past), for invoices and notifications. */
export async function getCampaignTitle(supabase: SupabaseClient, promotionId: string | null | undefined): Promise<string | null> {
  if (!promotionId) return null
  try {
    const { data } = await supabase.from('promotions').select('*').eq('id', promotionId).maybeSingle()
    return data ? campaignTitle(data as PromotionRow) : null
  } catch {
    return null
  }
}

export function getPromotionStatus(promo: Pick<PromotionRow, 'is_enabled' | 'starts_at' | 'ends_at'>, now = new Date()): PromotionStatus {
  if (!promo.is_enabled) return 'disabled'
  const t = now.getTime()
  if (t < new Date(promo.starts_at).getTime()) return 'scheduled'
  if (t > new Date(promo.ends_at).getTime()) return 'ended'
  return 'live'
}

export function isPromotionLive(promo: Pick<PromotionRow, 'is_enabled' | 'starts_at' | 'ends_at'> | null | undefined, now = new Date()): boolean {
  return Boolean(promo) && getPromotionStatus(promo!, now) === 'live'
}

/**
 * Returns the currently live promotion with its package rules, or null.
 * Works with an anon, session or service-role client (promotions are public).
 * Never throws — a promotion lookup failure must not break the page.
 */
export async function getLivePromotion(supabase: SupabaseClient, now = new Date()): Promise<LivePromotion | null> {
  try {
    const nowIso = now.toISOString()
    const { data: promo, error } = await supabase
      .from('promotions')
      .select('*')
      .eq('is_enabled', true)
      .lte('starts_at', nowIso)
      .gte('ends_at', nowIso)
      .order('starts_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (error || !promo) return null

    const { data: rules } = await supabase
      .from('promotion_package_rules')
      .select('id, promotion_id, package_id, bonus_hours, includes_free_checkout')
      .eq('promotion_id', promo.id)

    return {
      ...(promo as PromotionRow),
      rules: ((rules ?? []) as PromotionRuleRow[]).map((r) => ({ ...r, bonus_hours: Number(r.bonus_hours) })),
    }
  } catch {
    return null
  }
}

export function getPackagePromo(promotion: LivePromotion | null, packageId: string): PackagePromo | null {
  if (!promotion) return null
  const rule = promotion.rules.find((r) => r.package_id === packageId)
  if (!rule) return null
  if (rule.bonus_hours <= 0 && !rule.includes_free_checkout) return null
  return {
    promotionId: promotion.id,
    bonusHours: Number(rule.bonus_hours),
    freeCheckout: rule.includes_free_checkout,
  }
}

/**
 * Block time purchase eligibility.
 * Any pilot with an active account can buy, whether or not their checkout is
 * cleared yet (the hours can be used for the checkout flight itself, and for
 * aircraft bookings once cleared). Blocked or archived accounts never can.
 *
 * Booking an aircraft still requires cleared_to_fly — buying hours does not
 * clear the pilot. `pilotClearanceStatus` and `promotion` are kept in the
 * signature so callers don't change; the promotion's allow_uncleared_purchase
 * switch no longer restricts purchases.
 */
export function canPurchaseBlockTime(input: {
  accountStatus: string | null | undefined
  pilotClearanceStatus: string | null | undefined
  promotion: Pick<PromotionRow, 'is_enabled' | 'starts_at' | 'ends_at' | 'allow_uncleared_purchase'> | null
}): boolean {
  if (input.accountStatus && input.accountStatus !== 'active') return false
  return true
}

export function formatBonusHours(hours: number): string {
  const n = Number(hours)
  const label = Number.isInteger(n) ? String(n) : n.toFixed(1)
  return `+${label} bonus flight ${n === 1 ? 'hour' : 'hours'}`
}

/** Sydney-time label, e.g. "Mon 30 Nov, 11:59 pm". */
export function formatPromotionDate(iso: string): string {
  return new Date(iso).toLocaleString('en-AU', {
    timeZone: 'Australia/Sydney',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/** What the live campaign adds to each package, for showing on package cards. */
export type CampaignOffers = {
  name: string
  endsAt: string
  /** Keyed by package id and by lower-case package name. */
  packages: Record<string, { bonusHours: number; freeCheckout: boolean }>
}

export async function getCampaignOffers(supabase: SupabaseClient): Promise<CampaignOffers | null> {
  const live = await getLivePromotion(supabase)
  if (!live) return null
  const { data } = await supabase.from('block_time_packages').select('id, name').eq('is_active', true)
  const packages: CampaignOffers['packages'] = {}
  for (const pkg of data ?? []) {
    const promo = getPackagePromo(live, pkg.id)
    if (!promo) continue
    const offer = { bonusHours: promo.bonusHours, freeCheckout: promo.freeCheckout }
    packages[pkg.id] = offer
    packages[String(pkg.name).toLowerCase()] = offer
  }
  return { name: campaignTitle(live), endsAt: live.ends_at, packages }
}
