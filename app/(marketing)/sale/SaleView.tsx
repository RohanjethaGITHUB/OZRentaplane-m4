import Link from 'next/link'
import AtmoClouds from '@/components/AtmoClouds'
import { FadeUp } from '@/components/MotionPresets'
import { campaignTitle, formatPromotionDate, type PromotionRow } from '@/lib/promotions'
import SaleCountdown from './SaleCountdown'

export type SaleTier = {
  id: string
  name: string
  hours: number
  rate_per_hour: number
  bonus: number
  freeCheckout: boolean
  totalHours: number
  price: number
  effectiveRate: number
  slug: string
}

function aud(n: number, digits = 0) {
  return n.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function Icon({ name, className = '' }: { name: string; className?: string }) {
  return <span className={`material-symbols-outlined ${className}`} aria-hidden="true">{name}</span>
}

// Same button and heading styles as the other marketing pages.
const BUTTON = 'inline-flex items-center justify-center rounded-md px-8 py-4 font-sans text-[0.79rem] font-bold uppercase tracking-[0.15em] transition-colors'

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-white/25 bg-white/10 px-3.5 py-1.5 font-sans text-[10px] font-bold uppercase tracking-[0.14em] text-white backdrop-blur-sm">
      <span className="h-1.5 w-1.5 rounded-full bg-runway-amber" aria-hidden="true" />
      {children}
    </span>
  )
}

function Heading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <div className="text-center">
      <p className="font-sans text-xs font-bold uppercase tracking-[0.18em] text-runway-amber">{eyebrow}</p>
      <h2 className="mt-3 font-serif text-3xl font-normal leading-tight text-oz-deep md:text-4xl">{title}</h2>
    </div>
  )
}

function Perk({ on, children }: { on: boolean; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2.5">
      <Icon name={on ? 'check_circle' : 'remove'} className={`!text-[18px] ${on ? 'text-runway-amber' : 'text-slate-300'}`} />
      <span className={on ? 'text-oz-deep' : 'text-slate-400'}>{children}</span>
    </li>
  )
}

/** Presentational sale page for any campaign (data is loaded by page.tsx). */
export default function SaleView({
  promo,
  isPreview,
  tiers,
  isLoggedIn,
}: {
  promo: PromotionRow
  isPreview: boolean
  tiers: SaleTier[]
  isLoggedIn: boolean
}) {
  const maxBonus = tiers.reduce((m, t) => Math.max(m, t.bonus), 0)
  const hasFreeCheckout = tiers.some((t) => t.freeCheckout)
  const title = campaignTitle(promo)
  const description =
    promo.page_description?.trim() ||
    `You pay the normal block time price and get more flying${hasFreeCheckout ? ': your checkout flight is included' : ''}${maxBonus > 0 ? `${hasFreeCheckout ? ', and bigger blocks earn' : ': earn'} up to ${maxBonus} bonus flight hours` : ''}.`
  const customTerms = (promo.offer_terms ?? '').split('\n').map((t) => t.trim()).filter(Boolean)
  const terms = customTerms.length > 0 ? customTerms : [
    'Applies to block time packages bought online during the sale.',
    ...(hasFreeCheckout ? ['One free checkout flight per package.'] : []),
    ...(maxBonus > 0 ? ['Bonus hours are added at purchase and used under the same package terms.'] : []),
    'Normal checkout requirements (licence, medical, photo ID and flight review) still apply.',
    'Landing fees on block time flights are charged per flight as usual.',
  ]

  const buyHref = (slug?: string) => {
    const target = slug ? `/dashboard/pricing?package=${slug}` : '/dashboard/pricing'
    return isLoggedIn ? target : `/login?next=${encodeURIComponent(target)}`
  }

  return (
    <main className="relative overflow-x-hidden bg-mkt-main text-oz-deep">
      {/* ── HERO ──────────────────────────────────────────────────────────── */}
      <section className="hero-fade-to-main relative flex min-h-[620px] items-center overflow-hidden px-6 pb-20 pt-32 md:min-h-[760px] md:px-12 lg:px-20">
        <div className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: 'url("/optimized/pricing-hero-1400.jpg")' }} />
        <div className="absolute inset-0 bg-[linear-gradient(90deg,rgba(6,18,40,0.92)_0%,rgba(6,18,40,0.68)_45%,rgba(6,18,40,0.3)_100%)]" />

        <div className="relative z-10 mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-10 lg:grid-cols-[1fr_420px]">
          <FadeUp duration={1}>
            <div className="mb-6 flex flex-wrap gap-2.5">
              <Chip>{isPreview ? 'Admin preview' : 'Sale on now'}</Chip>
              {hasFreeCheckout ? <Chip>Free checkout flight</Chip> : null}
              {maxBonus > 0 ? <Chip>Up to +{maxBonus} bonus hours</Chip> : null}
            </div>
            <h1 className="mb-5 max-w-2xl font-serif text-5xl font-normal leading-[1.02] tracking-tight text-white md:text-7xl">{title}</h1>
            {promo.headline ? <p className="mb-4 max-w-xl font-serif text-xl italic leading-snug text-runway-amber-hot md:text-2xl">{promo.headline}</p> : null}
            <p className="mb-7 max-w-lg whitespace-pre-line font-sans text-base leading-relaxed text-white/80">{description}</p>
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
              <Link href={buyHref()} className={`${BUTTON} bg-runway-amber text-oz-deep hover:bg-runway-amber-hot`}>
                Claim your flight block
              </Link>
              <a href="#packages" className={`${BUTTON} border border-white/35 text-white hover:bg-white/10`}>
                View packages
              </a>
            </div>
          </FadeUp>

          <FadeUp delay={0.15} duration={1}>
            <div className="rounded-2xl border border-white/20 bg-[#061228]/70 p-5 shadow-[0_30px_70px_rgba(2,10,24,0.45)] backdrop-blur-md">
              <SaleCountdown target={promo.ends_at} label="Sale ends in" />
              <p className="mt-3 font-sans text-xs text-white/70">Ends {formatPromotionDate(promo.ends_at)} (Sydney time)</p>
              <ul className="mt-4 divide-y divide-white/10 border-t border-white/15">
                {tiers.map((t) => (
                  <li key={t.id}>
                    <Link href={buyHref(t.slug)} className="group flex items-center justify-between gap-3 py-3 font-sans">
                      <span className="whitespace-nowrap font-serif text-xl text-white">{t.hours} hours</span>
                      <span className="ml-auto text-right text-xs font-semibold text-runway-amber-hot">
                        {[t.bonus > 0 ? `+${t.bonus} bonus` : '', t.freeCheckout ? 'Free checkout' : ''].filter(Boolean).join(' · ')}
                      </span>
                      <Icon name="arrow_forward" className="!text-[18px] text-white/50 transition group-hover:translate-x-1 group-hover:text-white" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </FadeUp>
        </div>
      </section>

      {/* ── PACKAGES ──────────────────────────────────────────────────────── */}
      <section id="packages" className="relative scroll-mt-24 overflow-hidden bg-white px-6 py-20 md:px-12 lg:px-20">
        <AtmoClouds shapes={['A', 'C']} extraDarkCloud />
        <div className="relative z-10 mx-auto max-w-7xl">
          <Heading eyebrow="Pick your block" title={maxBonus > 0 ? 'More hours, same price' : 'Choose your flight block'} />
          <p className="mx-auto mt-4 max-w-xl text-center font-sans text-sm leading-relaxed text-[#3a4d70]">
            Wet hire in the Cessna 172N VH-KZG from Bankstown. Fuel and GST included; landing fees are charged per flight as usual.
          </p>

          <div className="mt-12 grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-4">
            {tiers.map((t) => {
              const top = t.bonus > 0 && t.bonus === maxBonus
              return (
                <article
                  key={t.id}
                  className={`relative flex flex-col rounded-2xl border bg-white p-6 transition-all duration-300 hover:-translate-y-1 ${
                    top ? 'border-runway-amber shadow-[0_24px_60px_rgba(245,158,11,0.2)]' : 'border-mkt-subtle shadow-[0_18px_55px_rgba(16,38,74,0.1)]'
                  }`}
                >
                  {top ? (
                    <span className="absolute -top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-runway-amber px-3.5 py-1 font-sans text-[10px] font-bold uppercase tracking-[0.16em] text-oz-deep">
                      Best value
                    </span>
                  ) : null}

                  <p className="font-sans text-xs font-bold uppercase tracking-[0.16em] text-[#3a4d70]">{t.name}</p>
                  <p className="mt-3 font-serif text-5xl leading-none text-oz-deep">
                    {t.hours}
                    <span className="ml-2 text-xl text-[#3a4d70]">hours</span>
                  </p>
                  <p className="mt-3 font-sans text-2xl font-bold text-oz-deep">{aud(t.price)}</p>
                  <p className="mt-1 font-sans text-sm text-[#3a4d70]">
                    {t.bonus > 0 ? (
                      <>
                        <span className="font-semibold text-oz-deep">{aud(t.effectiveRate, 2)}/hr</span>{' '}
                        <span className="line-through opacity-60">{aud(Number(t.rate_per_hour))}/hr</span>
                      </>
                    ) : (
                      `${aud(Number(t.rate_per_hour))}/hr`
                    )}
                  </p>

                  <ul className="mb-6 mt-5 space-y-3 border-t border-mkt-subtle pt-5 font-sans text-sm">
                    <Perk on={t.freeCheckout}>Free checkout flight</Perk>
                    <Perk on={t.bonus > 0}>{t.bonus > 0 ? `+${t.bonus} bonus flight ${t.bonus === 1 ? 'hour' : 'hours'}` : 'No bonus hours'}</Perk>
                    <Perk on>You fly {t.totalHours} hours in total</Perk>
                  </ul>

                  <Link
                    href={buyHref(t.slug)}
                    className={`mt-auto ${BUTTON} !px-4 !py-3.5 ${top ? 'bg-runway-amber text-oz-deep hover:bg-runway-amber-hot' : 'bg-[#07224E] text-white hover:bg-[#0d3270]'}`}
                  >
                    Get {t.totalHours} hours
                  </Link>
                </article>
              )
            })}
          </div>
        </div>
      </section>

      {/* ── HOW IT WORKS ──────────────────────────────────────────────────── */}
      <section id="how-it-works" className="relative overflow-hidden bg-mkt-alt px-6 py-20 md:px-12 lg:px-20">
        <FadeUp className="relative z-10 mx-auto max-w-7xl" duration={1.05} viewportMargin="-80px">
          <Heading eyebrow="How it works" title="From checkout to solo hire" />
          <ol className="mt-12 grid grid-cols-1 gap-5 md:grid-cols-3">
            {[
              { icon: 'shopping_bag', title: 'Choose your block', body: 'Pick the block that suits you and pay securely. New to OZ Rent A Plane? You can buy before your checkout.' },
              { icon: 'flight_takeoff', title: hasFreeCheckout ? 'Fly your free checkout' : 'Fly your checkout', body: `Upload your licence, medical and photo ID, then book your checkout flight with our instructor.${hasFreeCheckout ? ' Where your package includes it, you won’t be charged for it.' : ''}` },
              { icon: 'schedule', title: 'Fly your hours', body: 'Once you’re cleared, book VH-KZG any time. Your hours, including any bonus, come off your package automatically.' },
            ].map((step, i) => (
              <li key={step.title} className="rounded-2xl border border-mkt-subtle bg-white p-7 text-center shadow-[0_18px_55px_rgba(16,38,74,0.1)]">
                <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-[#f3d08b] bg-[#fdf0d5] text-runway-amber">
                  <Icon name={step.icon} className="!text-[22px]" />
                </span>
                <p className="mt-4 font-sans text-xs font-bold uppercase tracking-[0.18em] text-runway-amber">Step {i + 1}</p>
                <h3 className="mt-2 font-serif text-xl font-normal text-oz-deep">{step.title}</h3>
                <p className="mt-2 font-sans text-sm leading-relaxed text-[#3a4d70]">{step.body}</p>
              </li>
            ))}
          </ol>
        </FadeUp>
      </section>

      {/* ── CLOSING CTA ───────────────────────────────────────────────────── */}
      <section className="relative overflow-hidden px-6 py-20 text-center md:px-12" style={{ backgroundColor: '#07224E' }}>
        <FadeUp className="mx-auto max-w-2xl" duration={1.05} viewportMargin="-80px">
          <p className="font-sans text-xs font-bold uppercase tracking-[0.18em] text-runway-amber">Limited time</p>
          <h2 className="mt-3 font-serif text-3xl font-normal leading-tight text-white md:text-4xl">Lock in your block before the sale ends</h2>
          <p className="mt-4 font-sans text-sm text-white/75">
            Every dollar still buys flying. {maxBonus > 0 ? 'You just get more of it.' : 'Your hours, at your locked-in rate.'}
          </p>
          <Link href={buyHref()} className={`mt-8 ${BUTTON} bg-runway-amber text-oz-deep hover:bg-runway-amber-hot`}>
            Claim your flight block
          </Link>
        </FadeUp>
      </section>

      {/* ── OFFER TERMS ───────────────────────────────────────────────────── */}
      <section className="bg-white px-6 py-16 md:px-12 lg:px-20">
        <div className="mx-auto max-w-4xl">
          <Heading eyebrow="The fine print" title="Offer terms" />
          <ul className="mt-8 space-y-3 rounded-2xl border border-mkt-subtle bg-white p-6 font-sans text-sm leading-relaxed text-[#3a4d70] shadow-[0_18px_55px_rgba(16,38,74,0.08)] md:p-8">
            {[`Offer runs ${formatPromotionDate(promo.starts_at)} to ${formatPromotionDate(promo.ends_at)} (Sydney time).`, ...terms].map((term) => (
              <li key={term} className="flex gap-3">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-runway-amber" aria-hidden="true" />
                <span>{term}</span>
              </li>
            ))}
          </ul>
          <p className="mt-6 text-center font-sans text-sm text-[#3a4d70]">
            See our{' '}
            <Link href="/terms-and-conditions" className="font-semibold text-[#1a4fd6] underline-offset-4 hover:underline">terms and conditions</Link>{' '}
            or{' '}
            <Link href="/contact-us" className="font-semibold text-[#1a4fd6] underline-offset-4 hover:underline">contact us</Link>{' '}
            with any questions.
          </p>
        </div>
      </section>
    </main>
  )
}
