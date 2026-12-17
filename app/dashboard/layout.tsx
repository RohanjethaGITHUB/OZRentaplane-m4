import { redirect } from 'next/navigation'
import dynamic from 'next/dynamic'
import { createClient, getCachedProfile, getCachedUser } from '@/lib/supabase/server'
import CustomerPortalNav from '@/components/customer/CustomerPortalNav'
import CustomerDashboardBackgroundOverlay from './CustomerDashboardBackgroundOverlay'
import { RealtimeProvider } from '@/components/realtime/RealtimeProvider'
import { DashboardRealtimeListener } from '@/components/realtime/DashboardRealtimeListener'
import { createPerfLogger } from '@/lib/perf/timing'
import PromoMarquee from '@/components/marketing/PromoMarquee'
import { campaignTitle, getLivePromotion } from '@/lib/promotions'

// Decorative clouds are client-only — keep them off the critical server path.
const AtmoClouds = dynamic(() => import('@/components/AtmoClouds'), { ssr: false })

export default async function CustomerPortalLayout({ children }: { children: React.ReactNode }) {
  const perf = createPerfLogger({ route: '/dashboard/layout', role: 'customer' })
  const markTotal = perf.start('customer_dashboard_layout', 'total_layout_preparation')
  const supabase = await createClient()
  const { data: { user } } = await perf.time(
    'customer_dashboard_layout',
    'authenticated_user_lookup',
    () => getCachedUser(),
  )
  if (!user) redirect('/login')

  // Profile + lightweight unread head-count + document issue check.
  // Do NOT load full verification_events history here — that blocked every /dashboard/* nav.
  const [{ data: profile }, { count: unreadMessageCount }, { data: userDocs }, livePromotion] = await perf.time(
    'customer_dashboard_layout',
    'profile_unread_badge_group',
    () => Promise.all([
      getCachedProfile(user.id, 'dashboard'),
      supabase
        .from('verification_events')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id)
        .eq('actor_role', 'admin')
        .in('event_type', ['message', 'on_hold'])
        .eq('is_read', false)
        .not('body', 'is', null),
      supabase
        .from('user_documents')
        .select('id, document_type, status, expiry_date, red_card_expiry_month, red_card_expiry_year')
        .eq('user_id', user.id),
      // Live campaign → scrolling strip under the portal navbar.
      getLivePromotion(supabase),
    ]),
    (result) => ({
      rowCount: (result[0].data ? 1 : 0) + (result[1].count ?? 0) + (result[2].data?.length ?? 0),
    }),
  )

  if (profile?.role === 'admin') redirect('/admin')
  const firstName = (profile as any)?.first_name ?? user.email?.split('@')[0] ?? 'Pilot'
  const email = user.email ?? ''
  
  const todayStr = new Date().toISOString().slice(0, 10)
  const now = new Date()
  const currentYear = now.getFullYear()
  const currentMonth = now.getMonth() + 1

  const hasDocumentIssue = (userDocs ?? []).some((doc) => {
    if (doc.status === 'rejected') return true
    if (doc.expiry_date && doc.expiry_date < todayStr) return true
    if (doc.document_type === 'pilot_licence' && doc.red_card_expiry_month && doc.red_card_expiry_year) {
      if (
        doc.red_card_expiry_year < currentYear ||
        (doc.red_card_expiry_year === currentYear && doc.red_card_expiry_month < currentMonth)
      ) {
        return true
      }
    }
    return false
  })

  const promoMarqueeText = livePromotion?.marquee_text?.trim() || null

  markTotal()

  return (
    <RealtimeProvider>
      <DashboardRealtimeListener />
      <CustomerPortalNav
        firstName={firstName}
        email={email}
        hideCheckout={true}
        unreadMessageCount={unreadMessageCount ?? 0}
        hasDocumentIssue={hasDocumentIssue}
      />
      <div
        className="relative min-h-screen pt-[64px] text-deep-ink dashboard-theme overflow-x-hidden"
        style={{
          background: 'linear-gradient(180deg, #cfe3f5 0%, #daeaf8 60%, #e4f0fb 100%)',
        }}
      >
        {/* Atmospheric clouds — gutter decoration, behind all content */}
        <div className="fixed inset-0 pointer-events-none z-0" aria-hidden="true">
          <AtmoClouds direction="ltr" density="light" />
          <AtmoClouds direction="rtl" density="light" />
        </div>
        <div
          className="pointer-events-none fixed inset-0 z-0"
          style={{
            backgroundImage: 'radial-gradient(circle, rgba(21,45,90,0.08) 1px, transparent 1px)',
            backgroundSize: '22px 22px',
          }}
          aria-hidden="true"
        />
        <div className="pointer-events-none fixed top-[64px] left-0 right-0 z-40 h-[2px] bg-gradient-to-r from-transparent via-[#f59e0b]/30 to-transparent" />
        <CustomerDashboardBackgroundOverlay />

        {promoMarqueeText ? (
          <PromoMarquee
            text={promoMarqueeText}
            label={campaignTitle(livePromotion!)}
            href="/dashboard/pricing"
            ctaLabel="View packages"
            placement="inline"
          />
        ) : null}

        <main className="relative z-10 mx-auto w-full max-w-[1440px] px-3 md:px-4 lg:px-6 pb-24 pt-4 md:pb-14 md:pt-4">
          <div className="relative">
            <div className="space-y-6">
              {children}
            </div>
          </div>
        </main>
      </div>
    </RealtimeProvider>
  )
}
