import { createClient } from '@/lib/supabase/server'
import { getCampaignOffers } from '@/lib/promotions'
import PricingView from './PricingView'

// Re-rendered at least every minute so sale offers appear and disappear on time.
export const revalidate = 60

export default async function PricingPage() {
  return <PricingView campaign={await getCampaignOffers(await createClient())} />
}
