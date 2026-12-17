import { campaignTitle, type PromotionRow } from '@/lib/promotions'
import { todaySydneyDateKey } from '@/lib/utils/sydney-time'
import CampaignForm, { type CampaignFormValues } from '../CampaignForm'
import CampaignHero from '../CampaignHero'
import CampaignSurface from '../CampaignSurface'
import { loadCampaignRules, loadScheduledWindows, requireAdminPage } from '../data'
import { CAMPAIGN_TEMPLATES, DEFAULT_BONUS_BY_HOURS, DEFAULT_TERMS, addDays, nextTemplate, templateWindow } from '../templates'

export const metadata = { title: 'New campaign | Admin' }
export const dynamic = 'force-dynamic'

/**
 * ?template=<id> starts from a ready-made campaign, ?from=<id> copies an
 * existing one. With neither, the template in season is used.
 */
export default async function NewCampaignPage({ searchParams }: { searchParams?: { from?: string; template?: string } }) {
  const supabase = await requireAdminPage()
  const { data } = searchParams?.from
    ? await supabase.from('promotions').select('*').eq('id', searchParams.from).maybeSingle()
    : { data: null }
  const source = data as PromotionRow | null

  const today = todaySydneyDateKey()
  const tomorrow = addDays(today, 1)
  const template = CAMPAIGN_TEMPLATES.find((t) => t.id === searchParams?.template) ?? nextTemplate(today)
  const window = templateWindow(template, today)
  // Scheduled from tomorrow at the earliest, so nothing goes public by accident.
  const startDay = window.startDay > tomorrow ? window.startDay : tomorrow
  const endDay = window.endDay > startDay ? window.endDay : startDay

  const rules = await loadCampaignRules(supabase, source?.id ?? null)

  const initial: CampaignFormValues = {
    id: null,
    title: source ? campaignTitle(source) : template.title,
    isEnabled: true,
    startsAt: `${startDay}T00:00`,
    endsAt: `${endDay}T23:59`,
    headline: source ? source.headline ?? '' : template.headline,
    marqueeText: source ? source.marquee_text ?? '' : template.marqueeText,
    pageDescription: source ? source.page_description || template.pageDescription : template.pageDescription,
    offerTerms: source?.offer_terms || DEFAULT_TERMS,
    rules: source ? rules : rules.map((r) => ({ ...r, bonusHours: DEFAULT_BONUS_BY_HOURS[r.packageHours] ?? 0 })),
  }

  return (
    <CampaignSurface>
      <CampaignHero back title="Create campaign" subtitle="Everything is filled in for you. Change what you like, then start it now, schedule it or save it as a draft." />
      <div className="max-w-[1400px] mx-auto px-4 sm:px-6 md:px-10 py-8 pb-24">
        <CampaignForm initial={initial} status={null} otherWindows={await loadScheduledWindows(supabase, null)} />
      </div>
    </CampaignSurface>
  )
}
