import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import type { AdminCampaignRule } from './CampaignForm'

export async function requireAdminPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const { data: me } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (me?.role !== 'admin') redirect('/dashboard')
  return supabase
}

/** One row per active package, pre-filled from a campaign's rules when given. */
export async function loadCampaignRules(
  supabase: Awaited<ReturnType<typeof createClient>>,
  campaignId: string | null,
): Promise<AdminCampaignRule[]> {
  const [{ data: packages }, { data: rules }] = await Promise.all([
    supabase
      .from('block_time_packages')
      .select('id, name, hours, total_price, display_order')
      .eq('is_active', true)
      .order('display_order', { ascending: true }),
    campaignId
      ? supabase.from('promotion_package_rules').select('package_id, bonus_hours, includes_free_checkout').eq('promotion_id', campaignId)
      : Promise.resolve({ data: [] as { package_id: string; bonus_hours: number; includes_free_checkout: boolean }[] }),
  ])
  return (packages ?? []).map((pkg) => {
    const rule = (rules ?? []).find((r) => r.package_id === pkg.id)
    return {
      packageId: pkg.id,
      packageName: pkg.name,
      packageHours: Number(pkg.hours),
      totalPrice: Number(pkg.total_price),
      displayOrder: Number(pkg.display_order ?? 0),
      bonusHours: Number(rule?.bonus_hours ?? 0),
      // A new campaign starts with free checkout ticked; a package the campaign never had stays off.
      includesFreeCheckout: rule ? Boolean(rule.includes_free_checkout) : campaignId === null,
    }
  })
}

/** ISO → "YYYY-MM-DDTHH:mm" in Sydney time, the date picker's value format. */
export function toSydneyInput(iso: string | Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

export function sydneyDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short' })
}

/** Other switched-on campaigns that have not ended, to warn about date clashes. */
export async function loadScheduledWindows(
  supabase: Awaited<ReturnType<typeof createClient>>,
  excludeId: string | null,
): Promise<{ title: string; startsAt: string; endsAt: string }[]> {
  const { data } = await supabase
    .from('promotions')
    .select('*')
    .eq('is_enabled', true)
    .gte('ends_at', new Date().toISOString())
  return (data ?? [])
    .filter((p) => p.id !== excludeId)
    .map((p) => ({ title: p.title || p.name, startsAt: toSydneyInput(p.starts_at), endsAt: toSydneyInput(p.ends_at) }))
}
