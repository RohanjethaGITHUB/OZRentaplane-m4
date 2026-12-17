'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import ConfirmModal from '@/components/ui/ConfirmModal'
import { deleteCampaign, endPromotionNow, saveCampaign } from '@/app/actions/promotions'
import type { PromotionStatus } from '@/lib/promotions'
import SydneyDateTimeField, { formatDateLabel, formatTimeLabel, parseLocal, sydneyNowValue, sydneyZoneLabel } from './SydneyDateTimeField'

export type AdminCampaignRule = {
  packageId: string
  packageName: string
  packageHours: number
  totalPrice: number
  displayOrder: number
  bonusHours: number
  includesFreeCheckout: boolean
}

export type CampaignFormValues = {
  /** null while creating. */
  id: string | null
  title: string
  isEnabled: boolean
  /** Sydney local time, "YYYY-MM-DDTHH:mm". */
  startsAt: string
  endsAt: string
  headline: string
  marqueeText: string
  pageDescription: string
  offerTerms: string
  rules: AdminCampaignRule[]
}

const STATUS_STYLE: Record<PromotionStatus, { label: string; className: string; hint: string }> = {
  live:      { label: 'Live now',  className: 'bg-emerald-50 text-emerald-700 border-emerald-200', hint: 'Customers can see the banner and buy at sale terms.' },
  scheduled: { label: 'Scheduled', className: 'bg-blue-50 text-blue-700 border-blue-200',          hint: 'Switched on — it goes live automatically at the start time.' },
  ended:     { label: 'Ended',     className: 'bg-slate-50 text-slate-600 border-slate-200',       hint: 'The end time has passed. Move the end date to extend the sale.' },
  disabled:  { label: 'Off',       className: 'bg-amber-50 text-amber-800 border-amber-200',       hint: 'Switched off — customers cannot see this campaign.' },
}

const inputClass =
  'w-full rounded-lg border border-[#0C2340]/15 bg-white px-3 py-2.5 text-sm text-[#0C2340] focus:border-[#1a4fd6] focus:outline-none focus:ring-2 focus:ring-[#1a4fd6]/15'
const labelClass = 'mb-1.5 block text-xs font-semibold uppercase tracking-wide text-[#3d5a80]'

const chipClass =
  'inline-flex items-center gap-1.5 rounded-full border border-[#0C2340]/15 bg-white px-3 py-1.5 text-xs font-semibold text-[#0C2340] transition-colors hover:border-[#1a4fd6]/40 hover:bg-[#eef4ff]'

const headerButtonClass =
  'inline-flex items-center gap-1.5 rounded-lg border border-[#0C2340]/15 bg-white px-3 py-2 text-sm font-medium text-[#0C2340] hover:bg-slate-50'
const dangerButtonClass =
  'rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60'

function Section({ icon, title, subtitle, first, children }: { icon: string; title: string; subtitle?: string; first?: boolean; children: React.ReactNode }) {
  return (
    <div className={`px-4 py-5 sm:px-6 ${first ? '' : 'border-t border-slate-100'}`}>
      <div className="mb-3 flex items-start gap-2.5">
        <span className="material-symbols-outlined mt-px text-[18px] text-[#1a4fd6]">{icon}</span>
        <div>
          <h4 className="text-sm font-bold text-[#0C2340]">{title}</h4>
          {subtitle ? <p className="mt-0.5 text-xs text-[#3d5a80]">{subtitle}</p> : null}
        </div>
      </div>
      {children}
    </div>
  )
}

/** "Runs Fri 27 Nov 2026, 12:00 AM → Mon 30 Nov 2026, 11:59 PM (AEDT) · 4 days". */
function WindowSummary({ startsAt, endsAt }: { startsAt: string; endsAt: string }) {
  const s = parseLocal(startsAt)
  const e = parseLocal(endsAt)
  if (!s || !e) return null
  const ms = Date.UTC(e.y, e.m - 1, e.d, e.h, e.min) - Date.UTC(s.y, s.m - 1, s.d, s.h, s.min)
  if (ms <= 0) {
    return (
      <div className="mt-4 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
        <span className="material-symbols-outlined text-[18px]">error</span>
        The end must be after the start.
      </div>
    )
  }
  const hours = Math.round(ms / 3_600_000)
  const length = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`
  const zone = sydneyZoneLabel(s) === sydneyZoneLabel(e) ? sydneyZoneLabel(s) : `${sydneyZoneLabel(s)}/${sydneyZoneLabel(e)}`
  return (
    <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-[#1a4fd6]/15 bg-[#f5f9ff] px-3.5 py-3 text-sm text-[#0C2340]">
      <span className="material-symbols-outlined mt-px text-[18px] text-[#1a4fd6]">date_range</span>
      <p className="leading-relaxed">
        Runs <strong>{formatDateLabel(s)}, {formatTimeLabel(s)}</strong> to{' '}
        <strong>{formatDateLabel(e)}, {formatTimeLabel(e)}</strong>{' '}
        <span className="text-[#3d5a80]">Sydney time ({zone}) · {length}</span>
      </p>
    </div>
  )
}

type LaunchMode = 'now' | 'schedule' | 'draft'

const LAUNCH_OPTIONS: { mode: LaunchMode; icon: string; label: string; description: string }[] = [
  { mode: 'now', icon: 'rocket_launch', label: 'Start now', description: 'Customers see it as soon as you save.' },
  { mode: 'schedule', icon: 'event_upcoming', label: 'Schedule', description: 'Goes live by itself on the start date.' },
  { mode: 'draft', icon: 'edit_note', label: 'Draft / off', description: 'Saved, but hidden from customers.' },
]

export default function CampaignForm({
  initial,
  status,
  otherWindows,
}: {
  initial: CampaignFormValues
  status: PromotionStatus | null
  /** Other switched-on campaigns, to warn about overlapping dates. */
  otherWindows: { title: string; startsAt: string; endsAt: string }[]
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [confirm, setConfirm] = useState<'end' | 'delete' | 'launch' | null>(null)

  const [title, setTitle] = useState(initial.title)
  const [mode, setMode] = useState<LaunchMode>(!initial.isEnabled ? 'draft' : status === 'live' ? 'now' : 'schedule')
  const [startsAt, setStartsAt] = useState(initial.startsAt)
  const [endsAt, setEndsAt] = useState(initial.endsAt)
  const [headline, setHeadline] = useState(initial.headline)
  const [marquee, setMarquee] = useState(initial.marqueeText)
  const [description, setDescription] = useState(initial.pageDescription)
  const [terms, setTerms] = useState(initial.offerTerms)
  const [rules, setRules] = useState(initial.rules)

  const isNew = initial.id === null
  const statusStyle = status ? STATUS_STYLE[status] : null
  const isLive = status === 'live'
  // "Start now" begins at the moment of saving; a sale already running keeps its start.
  const startsNow = mode === 'now' && !isLive
  const effectiveStart = startsNow ? sydneyNowValue() : startsAt
  const clash = mode === 'draft' ? undefined : otherWindows.find((w) => effectiveStart <= w.endsAt && endsAt >= w.startsAt)

  function chooseMode(next: LaunchMode) {
    setMode(next)
    // A scheduled sale needs a start in the future.
    if (next === 'schedule' && !isLive && startsAt <= sydneyNowValue()) {
      const d = new Date(`${sydneyNowValue().slice(0, 10)}T00:00:00Z`)
      d.setUTCDate(d.getUTCDate() + 1)
      setStartsAt(`${d.toISOString().slice(0, 10)}T00:00`)
    }
  }

  function submit() {
    setMessage(null)
    const now = sydneyNowValue()
    if (!title.trim()) return setMessage({ tone: 'error', text: 'Enter the sale name.' })
    if (mode !== 'draft' && endsAt <= now && status !== 'ended') return setMessage({ tone: 'error', text: 'The end date is in the past.' })
    if (mode === 'schedule' && !isLive && status !== 'ended' && startsAt <= now) {
      return setMessage({ tone: 'error', text: 'Pick a start in the future, or choose “Start now”.' })
    }
    if (mode === 'now' && endsAt <= now) return setMessage({ tone: 'error', text: 'Move the end date into the future first.' })
    if (startsNow) return setConfirm('launch')
    save()
  }

  function save() {
    setMessage(null)
    startTransition(async () => {
      const res = await saveCampaign({
        campaignId: initial.id,
        title,
        isEnabled: mode !== 'draft',
        startsAtSydney: startsNow ? sydneyNowValue() : startsAt,
        endsAtSydney: endsAt,
        headline,
        marqueeText: marquee,
        pageDescription: description,
        offerTerms: terms,
        rules: rules.map((r) => ({ packageId: r.packageId, bonusHours: r.bonusHours, includesFreeCheckout: r.includesFreeCheckout })),
      })
      if (!res.ok) return setMessage({ tone: 'error', text: res.error })
      if (isNew) return router.push(`/admin/campaigns/${res.id}`)
      // Reload so the status and start time shown here match what was saved.
      if (startsNow) return window.location.reload()
      setMessage({ tone: 'ok', text: 'Saved. The website and customer portal now use these settings.' })
      router.refresh()
    })
  }

  function runConfirmed() {
    const action = confirm
    setConfirm(null)
    setMessage(null)
    if (action === 'launch') return save()
    if (!initial.id || !action) return
    const id = initial.id
    startTransition(async () => {
      const res = action === 'end' ? await endPromotionNow(id) : await deleteCampaign(id)
      if (!res.ok) return setMessage({ tone: 'error', text: res.error })
      if (action === 'delete') return router.push('/admin/campaigns')
      // Reload so the form shows the new end time and a later save cannot undo it.
      window.location.reload()
    })
  }

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          {statusStyle ? (
            <span className={`rounded-full border px-3 py-1 text-xs font-bold uppercase tracking-wide ${statusStyle.className}`}>
              {status === 'live' ? <span className="mr-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500 align-middle" /> : null}
              {statusStyle.label}
            </span>
          ) : null}
        </div>
        {!isNew ? (
          <div className="flex flex-wrap items-center gap-2">
            <a href={`/sale?preview=${initial.id}`} target="_blank" rel="noreferrer" className={headerButtonClass}>
              <span className="material-symbols-outlined text-[18px]">open_in_new</span>
              Preview sale page
            </a>
            <a href={`/admin/campaigns/new?from=${initial.id}`} className={headerButtonClass}>
              <span className="material-symbols-outlined text-[18px]">content_copy</span>
              Duplicate
            </a>
            {status === 'live' ? (
              <button type="button" onClick={() => setConfirm('end')} disabled={isPending} className={dangerButtonClass}>End sale now</button>
            ) : null}
            {status !== 'live' ? (
              <button type="button" onClick={() => setConfirm('delete')} disabled={isPending} className={dangerButtonClass}>Delete</button>
            ) : null}
          </div>
        ) : null}
      </div>
      {statusStyle ? <p className="-mt-3 text-sm text-[#3d5a80]">{statusStyle.hint}</p> : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        {/* Settings */}
        <div className="lg:col-span-3 rounded-xl border border-slate-200 bg-white shadow-sm">
          <Section icon="sell" title="Sale name" first>
            <input aria-label="Sale name" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="End of Year Sale" className={inputClass} />
            <p className="mt-1 text-xs text-[#3d5a80]">Shown in the website menu, the banner, the sale page heading and customer invoices.</p>
          </Section>

          <Section icon="rocket_launch" title="When should it go live?">
            <div role="radiogroup" aria-label="Launch option" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {LAUNCH_OPTIONS.map((o) => {
                const active = mode === o.mode
                return (
                  <button
                    key={o.mode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => chooseMode(o.mode)}
                    className={`rounded-xl border-2 p-4 text-left transition hover:-translate-y-0.5 ${active ? 'border-[#1a4fd6] bg-[#eef4ff] shadow-sm' : 'border-[#0C2340]/10 bg-white hover:border-[#1a4fd6]/40'}`}
                  >
                    <span className={`material-symbols-outlined text-[24px] ${active ? 'text-[#1a4fd6]' : 'text-[#3d5a80]'}`}>{o.icon}</span>
                    <span className="mt-1 block text-sm font-semibold text-[#0C2340]">{o.mode === 'now' && isLive ? 'Running now' : o.label}</span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-[#3d5a80]">{o.description}</span>
                  </button>
                )
              })}
            </div>
          </Section>

          <Section icon="schedule" title="Sale window" subtitle="All times are Sydney time, the same as bookings on the website.">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {startsNow ? (
                <div>
                  <p className={labelClass}>Starts</p>
                  <p className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3.5 text-sm font-semibold text-emerald-800">Immediately, when you save</p>
                </div>
              ) : (
                <SydneyDateTimeField id="promo-start" label="Starts" value={startsAt} onChange={setStartsAt} />
              )}
              <SydneyDateTimeField
                id="promo-end"
                label="Ends"
                value={endsAt}
                onChange={setEndsAt}
                minValue={effectiveStart}
                hint="Change this any time to extend or shorten the sale."
              />
            </div>
            <WindowSummary startsAt={effectiveStart} endsAt={endsAt} />
            {clash ? (
              <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900">
                These dates overlap <strong>{clash.title}</strong>. Only one sale can run at a time, so change the dates or save this as a draft.
              </p>
            ) : null}
          </Section>

        </div>

        {/* Package rules */}
        <div className="lg:col-span-2 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6">
          <h4 className="text-sm font-bold uppercase tracking-wide text-[#0C2340]">What each package gets</h4>
          <p className="mt-1 text-xs text-[#3d5a80]">Customers pay the normal package price. Changes apply to new purchases only.</p>
          <div className="mt-4 divide-y divide-slate-100">
            {rules.length === 0 ? (
              <p className="py-6 text-center text-sm text-[#3d5a80]">No package rules. Check that block time packages exist.</p>
            ) : rules.map((rule, i) => (
              <div key={rule.packageId} className="py-4 first:pt-0 last:pb-0">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-semibold text-[#0C2340]">{rule.packageHours} hr · {rule.packageName}</p>
                  <p className="text-xs text-[#3d5a80] tabular-nums">
                    {rule.totalPrice.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 })}
                  </p>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-sm text-[#0C2340]">
                    <span className="text-xs font-semibold uppercase tracking-wide text-[#3d5a80]">Bonus</span>
                    <input
                      type="number"
                      min={0}
                      max={50}
                      step={0.5}
                      value={rule.bonusHours}
                      onChange={(e) => {
                        const v = Number(e.target.value)
                        setRules((rs) => rs.map((r, j) => (j === i ? { ...r, bonusHours: Number.isFinite(v) ? v : 0 } : r)))
                      }}
                      className="w-14 rounded-lg border border-[#0C2340]/15 px-2 py-1.5 text-sm tabular-nums sm:w-20"
                    />
                    <span className="text-xs text-[#3d5a80]">hrs</span>
                  </label>
                  <label className="flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-[#0C2340] sm:gap-2 sm:text-sm sm:font-normal">
                    <input
                      type="checkbox"
                      checked={rule.includesFreeCheckout}
                      onChange={(e) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, includesFreeCheckout: e.target.checked } : r)))}
                      className="h-4 w-4 rounded border-slate-300 text-[#1a4fd6]"
                    />
                    Free checkout
                  </label>
                </div>
                <p className="mt-1.5 text-xs text-[#3d5a80]">
                  Customer gets <strong className="text-[#0C2340]">{rule.packageHours + rule.bonusHours} hours</strong>
                  {rule.includesFreeCheckout ? ' + a free checkout flight' : ''}
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* Text sits full width under both columns, so neither side leaves a blank gap */}
        <div className="rounded-xl border border-slate-200 bg-white shadow-sm lg:col-span-5">
          <Section icon="campaign" title="Customer-facing text" first>
            <div className="grid grid-cols-1 gap-x-6 gap-y-4 md:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor="promo-headline">Headline</label>
                <input id="promo-headline" value={headline} onChange={(e) => setHeadline(e.target.value)} placeholder="Free checkout flight with every flight block" className={inputClass} />
                <p className="mt-1 text-xs text-[#3d5a80]">Shown on the sale page and the customer Block Time page.</p>
              </div>
              <div>
                <label className={labelClass} htmlFor="promo-marquee">Scrolling banner text</label>
                <textarea id="promo-marquee" value={marquee} onChange={(e) => setMarquee(e.target.value)} rows={3} className={inputClass} />
                <p className="mt-1 text-xs text-[#3d5a80]">Scrolls across the top of the website and customer portal while the sale is live. Separate items with “·”. Leave empty for no banner.</p>
              </div>
              <div>
                <label className={labelClass} htmlFor="promo-description">Sale page introduction</label>
                <textarea id="promo-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} className={inputClass} />
                <p className="mt-1 text-xs text-[#3d5a80]">Leave empty to write it automatically from the package offers.</p>
              </div>
              <div>
                <label className={labelClass} htmlFor="promo-terms">Offer terms (one per line)</label>
                <textarea id="promo-terms" value={terms} onChange={(e) => setTerms(e.target.value)} rows={5} className={inputClass} />
                <p className="mt-1 text-xs text-[#3d5a80]">Leave empty to use the standard terms. The sale dates are always added.</p>
              </div>
            </div>
          </Section>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={submit}
          disabled={isPending}
          className="w-full rounded-xl sm:w-auto bg-gradient-to-r from-[#2563eb] to-[#4f46e5] px-6 py-3 text-sm font-bold text-white shadow-md shadow-blue-500/25 hover:brightness-110 disabled:opacity-60"
        >
          {isPending ? 'Saving…' : startsNow ? 'Start sale now' : !isNew ? 'Save changes' : mode === 'schedule' ? 'Schedule campaign' : 'Save draft'}
        </button>
        {message ? (
          <p className={`text-sm ${message.tone === 'ok' ? 'text-emerald-700' : 'text-red-700'}`} role="status">{message.text}</p>
        ) : null}
      </div>

      <ConfirmModal
        open={confirm !== null}
        variant={confirm === 'launch' ? 'primary' : 'danger'}
        isPending={isPending}
        title={confirm === 'launch' ? 'Start this sale now?' : confirm === 'delete' ? 'Delete this campaign?' : 'End the sale now?'}
        description={confirm === 'launch'
          ? 'The banner, sale page and offers become visible to customers straight away.'
          : confirm === 'delete'
          ? 'It will be removed permanently.'
          : 'The banner, sale page and bonus offers disappear straight away. Customers who already bought keep their bonus hours and free checkout.'}
        confirmLabel={confirm === 'launch' ? 'Start now' : confirm === 'delete' ? 'Delete' : 'End sale'}
        onConfirm={runConfirmed}
        onCancel={() => setConfirm(null)}
      />
    </section>
  )
}
