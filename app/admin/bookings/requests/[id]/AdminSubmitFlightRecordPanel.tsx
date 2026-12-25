'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { adminSubmitFlightRecord } from '@/app/actions/admin-booking'
import TotalOnlyReadingsForm from '@/components/aircraft/TotalOnlyReadingsForm'
import { PAYF_RATE_PER_HOUR } from '@/lib/pricing-constants'
import {
  resolveStandardBookingBillingBranch,
  resolveMinimumVdoBilling,
  resolveMinimumVdoBillingDisplay,
  type ManualSettlementMethod,
  type MinimumVdoDecision,
  type StandardBookingSubmissionMode,
} from '@/lib/booking/standard-booking-billing'
import {
  type AircraftContinuityBaseline,
  type TotalOnlyFormValues,
  validateTotalOnlyReadings,
} from '@/lib/aircraft-readings'
import { LoadingButtonContent } from '@/components/ui/Spinner'
import AirportSelect from '@/components/ui/AirportSelect'
import StandardDiscountField, { parseDiscountInput } from './StandardDiscountField'
import {
  airportDefaultFeeCents,
  formatLandingFeeInput,
  parseLandingFeeInput,
} from '@/lib/booking/landing-fee'

type Airport = {
  id: string
  icao_code: string
  name: string
  default_landing_fee_cents: number
}

type LandingChargeRow = {
  id: number
  airportId: string
  landingCount: string
  /** Fee per landing in dollars, pre-filled from the airport, editable. */
  unitPrice: string
}

type BlockTimeSummary = {
  hoursRemaining: number
  ratePerHour: number
  expiresAt: string
  packageName?: string
  hoursPurchased?: number
  bonusHours?: number
  /** Campaign the package was bought under, if any. */
  saleName?: string | null
}

type Props = {
  bookingId: string
  airports: Airport[]
  scheduledStart: string           // ISO — used to default the flight date
  scheduledEnd?: string            // ISO — used for multi-day calendar day calculation
  startSuggestions: AircraftContinuityBaseline
  activeBlockTime: BlockTimeSummary | null
  bookingSlotHours: number
  successRedirectHref?: string
}

let rowIdCounter = 0

function getInitialAirportId(airports: Airport[]) {
  return airports.find(
    (airport) => airport.icao_code === 'YSBK' || airport.name.toLowerCase().includes('bankstown'),
  )?.id ?? ''
}

function getNum(value: string): number | null {
  if (!value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function sydneyDateKey(iso: string): string {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
}

export default function AdminSubmitFlightRecordPanel({
  bookingId,
  airports,
  scheduledStart,
  scheduledEnd,
  startSuggestions,
  activeBlockTime,
  bookingSlotHours,
  successRedirectHref,
}: Props) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [flightDate, setFlightDate] = useState(sydneyDateKey(scheduledStart))
  const [hourlyRate, setHourlyRate] = useState(
    String(activeBlockTime?.ratePerHour ?? PAYF_RATE_PER_HOUR),
  )
  const [submissionMode, setSubmissionMode] = useState<StandardBookingSubmissionMode>('send_invoice')
  const [manualPaymentMethod, setManualPaymentMethod] = useState<ManualSettlementMethod>('cash')
  const [waiverReason, setWaiverReason] = useState('')
  const [minimumVdoDecision, setMinimumVdoDecision] = useState<MinimumVdoDecision | ''>('')
  const [discountInput, setDiscountInput] = useState('')
  const [discountReason, setDiscountReason] = useState('')
  const [adminNotes, setAdminNotes] = useState('')
  const [landings, setLandings] = useState('')
  const [readings, setReadings] = useState<TotalOnlyFormValues>({
    vdo_total:        '',
    air_switch_total: '',
  })
  const [landingRows, setLandingRows] = useState<LandingChargeRow[]>(() => [
    { id: ++rowIdCounter, airportId: getInitialAirportId(airports), landingCount: '1', unitPrice: formatLandingFeeInput(airportDefaultFeeCents(airports, getInitialAirportId(airports))) },
  ])

  function addLandingRow() {
    setLandingRows((current) => [...current, { id: ++rowIdCounter, airportId: '', landingCount: '1', unitPrice: formatLandingFeeInput(airportDefaultFeeCents(airports, '')) }])
  }

  function removeLandingRow(id: number) {
    setLandingRows((current) => current.length > 1 ? current.filter((row) => row.id !== id) : current)
  }

  function handleLandingChange(id: number, field: 'airportId' | 'landingCount' | 'unitPrice', value: string) {
    setLandingRows((current) => current.map((row) => {
      if (row.id !== id) return row
      // Picking a different airport re-fills that airport's default fee.
      if (field === 'airportId') {
        return { ...row, airportId: value, unitPrice: formatLandingFeeInput(airportDefaultFeeCents(airports, value)) }
      }
      return { ...row, [field]: value }
    }))
  }

  const hourlyRateNum = Number(hourlyRate)
  const validHourlyRate = Number.isFinite(hourlyRateNum) && hourlyRateNum > 0
  const landingsNum = landings.trim() === '' ? null : Number(landings)

  const normalisedReadings = {
    vdo_total:        getNum(readings.vdo_total) ?? 0,
    air_switch_total: getNum(readings.air_switch_total) ?? 0,
    landings:         landingsNum,
    notes:            adminNotes.trim() || null,
  }

  let readingsError: string | null = null
  try {
    validateTotalOnlyReadings({
      ...normalisedReadings,
      landings: landingsNum,
      notes: adminNotes.trim() || null,
    })
  } catch (validationError) {
    readingsError = validationError instanceof Error
      ? validationError.message.replace(/^VALIDATION: /, '')
      : 'Invalid readings.'
  }

  const vdoReading = readingsError ? null : normalisedReadings.vdo_total

  const landingRowErrors = landingRows.map((row) => {
    const count      = Number(row.landingCount)
    const hasAirport = !!row.airportId
    const hasCount   = Number.isInteger(count) && count > 0
    if (!hasAirport && !row.landingCount.trim()) return null
    if (!hasAirport) return 'Airport is required.'
    if (!hasCount)   return 'Landing count must be at least 1.'
    if (parseLandingFeeInput(row.unitPrice) == null) return 'Enter a landing fee between $0 and $1,000.'
    return null
  })
  const hasIncompleteLandingRows = landingRowErrors.some(Boolean)

  const validLandingCharges = landingRows
    .filter((row) =>
      row.airportId &&
      Number.isInteger(Number(row.landingCount)) && Number(row.landingCount) > 0 &&
      parseLandingFeeInput(row.unitPrice) != null,
    )
    .map((row) => ({
      airportId: row.airportId,
      landingCount: Number(row.landingCount),
      unitAmountCents: parseLandingFeeInput(row.unitPrice)!,
    }))

  const landingSubtotalCents = validLandingCharges.reduce(
    (sum, row) => sum + row.unitAmountCents * row.landingCount,
    0,
  )

  const effectiveRate = activeBlockTime ? activeBlockTime.ratePerHour : hourlyRateNum
  const billingBranch = resolveStandardBookingBillingBranch({ submissionMode })
  const totals = readingsError ? null : normalisedReadings
  const minimumVdoBilling = resolveMinimumVdoBilling({
    bookingSlotHours,
    scheduledStart,
    scheduledEnd,
    actualVdoHours: vdoReading,
    decision: minimumVdoDecision || null,
  })
  const minimumDecisionRequired = minimumVdoBilling.requiresDecision
  const { billedVdoHours, billedVdoSummary, billedVdoConfirmation } = resolveMinimumVdoBillingDisplay(minimumVdoBilling)
  const billedVdoInput = billedVdoHours ?? vdoReading ?? 0
  const blockTimeCoveredHours = activeBlockTime && billedVdoInput > 0
    ? Math.min(billedVdoInput, activeBlockTime.hoursRemaining)
    : 0
  const blockTimeOverageHours = activeBlockTime && billedVdoInput > 0
    ? Math.max(billedVdoInput - activeBlockTime.hoursRemaining, 0)
    : 0
  // What the customer pays before any discount: block time → overage +
  // landing fees; PAYF → hire + landing fees.
  const flightChargeCents = activeBlockTime
    ? Math.round(blockTimeOverageHours * Math.round(activeBlockTime.ratePerHour * 100))
    : (validHourlyRate ? Math.round(billedVdoInput * Math.round(effectiveRate * 100)) : 0)
  const payableBeforeDiscountCents = flightChargeCents + landingSubtotalCents
  const discountWaived = billingBranch.kind === 'waived'
  const discountParse = discountWaived
    ? { cents: 0, error: null }
    : parseDiscountInput(discountInput, payableBeforeDiscountCents)
  const discountError = discountParse.error
  const discountCents = discountParse.cents
  const payableAfterDiscountCents = payableBeforeDiscountCents - discountCents

  function handleSubmit() {
    if (readingsError) {
      setError(readingsError)
      return
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(flightDate)) {
      setError('Flight date is required.')
      return
    }
    if (!validHourlyRate) {
      setError('Hourly rate must be a positive number.')
      return
    }
    if (landingsNum != null && (!Number.isInteger(landingsNum) || landingsNum < 0)) {
      setError('Landings must be a non-negative whole number.')
      return
    }
    if (vdoReading == null || vdoReading <= 0) {
      setError('Calculated VDO total must be greater than 0.')
      return
    }
    if (hasIncompleteLandingRows) {
      setError('Complete or remove incomplete landing rows before submitting.')
      return
    }
    if (minimumDecisionRequired) {
      setError('Choose whether to bill the minimum or the actual hours before finalising.')
      return
    }
    if (discountError) {
      setError(discountError)
      return
    }

    setError(null)
    startTransition(async () => {
      try {
        await adminSubmitFlightRecord({
          bookingId,
          date:           flightDate,
          ratePerHour:    hourlyRateNum,
          landingCharges: validLandingCharges.length > 0 ? validLandingCharges : undefined,
          adminNotes:     adminNotes.trim() || undefined,
          readings:       normalisedReadings,
          submissionMode,
          manualPaymentMethod: submissionMode === 'mark_paid' ? manualPaymentMethod : undefined,
          waiverReason:    billingBranch.kind === 'waived' ? waiverReason.trim() || undefined : undefined,
          minimumVdoDecision: minimumVdoDecision || undefined,
          discountCents:  discountCents > 0 ? discountCents : undefined,
          discountReason: discountCents > 0 ? (discountReason.trim() || undefined) : undefined,
        })
        if (successRedirectHref) {
          router.push(successRedirectHref)
        } else {
          router.refresh()
        }
      } catch (actionError) {
        const message = actionError instanceof Error ? actionError.message : 'Action failed. Please try again.'
        setError(message.replace(/^VALIDATION: /, ''))
      }
    })
  }

  return (
    <div className="rounded-2xl border border-[var(--admin-border)] bg-white p-3.5 sm:p-6 md:p-8 space-y-6 sm:space-y-8 shadow-[var(--admin-shadow-panel)]">
      <div>
        <h2 className="text-base font-semibold text-[var(--admin-text)] mb-1">Submit Post-Flight Record</h2>
        <p className="text-sm text-[var(--admin-text-muted)] leading-relaxed">
          Enter the post-flight aircraft readings on the customer&apos;s behalf. The record is
          submitted, approved, and billed in one step — the customer receives the same
          confirmation emails as a self-submitted record.
        </p>
      </div>

      {activeBlockTime ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-emerald-900">{activeBlockTime.packageName ?? 'Block time'}</p>
            {activeBlockTime.saleName ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-400 px-2.5 py-0.5 text-[11px] font-bold text-[#0f2747]">
                <span className="material-symbols-outlined text-[13px]">sell</span>
                {activeBlockTime.saleName}
              </span>
            ) : (
              <span className="rounded-full border border-emerald-300 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">Normal package</span>
            )}
            {(activeBlockTime.bonusHours ?? 0) > 0 ? (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                Includes +{activeBlockTime.bonusHours} bonus hr
              </span>
            ) : null}
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: 'Package hours', value: (activeBlockTime.bonusHours ?? 0) > 0 ? `${activeBlockTime.hoursPurchased} + ${activeBlockTime.bonusHours} h` : `${activeBlockTime.hoursPurchased ?? 0} h` },
              { label: 'Balance now', value: `${activeBlockTime.hoursRemaining.toFixed(1)} h` },
              { label: 'After this flight', value: billedVdoInput > 0 ? `${(activeBlockTime.hoursRemaining - blockTimeCoveredHours).toFixed(1)} h` : '—' },
              { label: 'Locked rate', value: `$${activeBlockTime.ratePerHour.toFixed(2)}/hr` },
            ].map((item) => (
              <div key={item.label} className="rounded-lg bg-white/70 px-3 py-2">
                <dt className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700">{item.label}</dt>
                <dd className="text-sm font-bold tabular-nums text-[#0f2747]">{item.value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2.5 text-xs text-emerald-800">
            Flight hours come from this package{new Date(activeBlockTime.expiresAt).getTime() ? `, valid until ${new Date(activeBlockTime.expiresAt).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', year: 'numeric' })}` : ''}.
            {blockTimeOverageHours > 0 && (
              <span className="font-semibold text-amber-800"> This flight exceeds the balance: {blockTimeOverageHours.toFixed(2)}h will be invoiced as overage at the locked rate.</span>
            )}
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--admin-border)] bg-[#f7f9fc] px-4 py-3">
          <p className="text-sm text-[var(--admin-text)]">
            Pay As You Fly customer — flight hours are invoiced at the hourly rate below.
          </p>
        </div>
      )}

      <section className="space-y-4">
        <SectionHeading>A. Flight Date &amp; Aircraft Readings</SectionHeading>
        <div className="max-w-xs">
          <label className="block text-sm font-medium text-[var(--admin-text)] mb-2">
            Flight date
          </label>
          <input
            type="date"
            value={flightDate}
            onChange={(e) => setFlightDate(e.target.value)}
            disabled={isPending}
            className="w-full bg-white border border-[var(--admin-border)] rounded-lg px-3 py-2.5 text-sm text-[var(--admin-text)] focus:outline-none focus:border-[rgba(26,79,214,0.35)] min-h-[40px]"
          />
        </div>
        <TotalOnlyReadingsForm
          values={readings}
          onChange={(field, value) => setReadings((current) => ({ ...current, [field]: value }))}
          notes={adminNotes}
          onNotesChange={setAdminNotes}
          continuityBaseline={startSuggestions}
          showContinuityWarnings
          showBillingCaption={true}
          disabled={isPending}
        />
        {readingsError && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {readingsError}
          </div>
        )}
        {minimumVdoBilling.bookingDays >= 2 && !minimumVdoBilling.isBelowMinimum && (
          <div className="rounded-xl border border-blue-100 bg-blue-50/50 px-3.5 py-2.5 flex items-center justify-between text-xs text-[#152d5a]">
            <span className="font-medium">Multi-Day Booking ({minimumVdoBilling.bookingDays} days · 4h/day minimum)</span>
            <span className="font-semibold text-emerald-700">Minimum satisfied ({minimumVdoBilling.actualVdoHours?.toFixed(1) ?? '—'}h flown &ge; {minimumVdoBilling.minimumVdoHours.toFixed(1)}h)</span>
          </div>
        )}
        {minimumVdoBilling.isBelowMinimum && minimumVdoBilling.minimumVdoHours > 0 && minimumVdoBilling.actualVdoHours != null && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-amber-700">policy</span>
                <p className="text-sm font-semibold text-amber-800">
                  Multi-Day Rental Minimum Billing Policy (4h/day minimum)
                </p>
              </div>
              <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold tracking-wider uppercase bg-amber-200/80 text-amber-900">
                {minimumVdoBilling.bookingDays} Days · {minimumVdoBilling.minimumVdoHours.toFixed(1)}h Minimum
              </span>
            </div>
            <p className="text-xs sm:text-sm text-amber-700 leading-relaxed">
              This booking spans {minimumVdoBilling.bookingDays} days ({bookingSlotHours.toFixed(0)}h scheduled). The standard policy requires a minimum of 4.0 VDO flight hours per day (<span className="font-semibold">{minimumVdoBilling.minimumVdoHours.toFixed(1)} hrs total minimum</span>).
              <br />
              VDO hours recorded: <span className="font-mono tabular-nums font-semibold">{minimumVdoBilling.actualVdoHours.toFixed(1)} h</span>
            </p>
            <label className="block">
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-amber-800 block mb-1">
                Billing decision
              </span>
              <select
                value={minimumVdoDecision}
                onChange={(e) => setMinimumVdoDecision(e.target.value as MinimumVdoDecision | '')}
                disabled={isPending}
                className="w-full max-w-lg rounded-lg border border-amber-200 bg-white px-3 py-2.5 text-sm text-[var(--admin-text)] focus:outline-none focus:border-[rgba(26,79,214,0.35)]"
              >
                <option value="">Choose billing option…</option>
                <option value="enforce_minimum">
                  Enforce minimum billing ({minimumVdoBilling.minimumVdoHours.toFixed(1)} h)
                </option>
                <option value="bill_actual">
                  Bill actual hours ({minimumVdoBilling.actualVdoHours.toFixed(1)} h)
                </option>
              </select>
            </label>
            <p className="text-xs font-semibold text-amber-800 leading-relaxed">
              {billedVdoConfirmation}
            </p>
            <p className="text-xs text-amber-700/90 leading-relaxed">
              Finalisation will stay blocked until you choose whether to bill the minimum or the actual submitted hours.
            </p>
          </div>
        )}
      </section>

      <section className="space-y-5">
        <SectionHeading>B. Billing Rate &amp; Landing Charges</SectionHeading>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {activeBlockTime ? (
          <div>
            <p className="mb-2 text-sm font-medium text-[var(--admin-text)]">Landing fees</p>
            <div role="radiogroup" aria-label="Landing fees" className="grid max-w-md grid-cols-1 gap-2 sm:grid-cols-2">
              {[
                { waive: false, title: 'Charge landing fees', body: 'Edit each fee on the right if needed.', amount: `$${(landingSubtotalCents / 100).toFixed(2)}` },
                { waive: true, title: 'Waive landing fees', body: 'Customer pays nothing for landings.', amount: '$0.00' },
              ].map((option) => {
                const selected = (submissionMode === 'waived') === option.waive
                return (
                  <button
                    key={option.title}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isPending}
                    onClick={() => setSubmissionMode(option.waive ? 'waived' : 'send_invoice')}
                    className={`rounded-xl border px-3 py-2.5 text-left transition-colors ${selected ? 'border-[#152d5a] bg-white shadow-sm ring-1 ring-[#152d5a]' : 'border-[var(--admin-border)] bg-[#f7f9fc] hover:bg-white'}`}
                  >
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="text-sm font-semibold text-[#152d5a]">{option.title}</span>
                      <span className="text-sm font-semibold tabular-nums text-[#152d5a]">{option.amount}</span>
                    </span>
                    <span className="mt-0.5 block text-xs text-[var(--admin-text-muted)]">{option.body}</span>
                  </button>
                )
              })}
            </div>
          </div>
          ) : (
          <div>
            <label className="block text-sm font-medium text-[var(--admin-text)] mb-2">
              Hourly rate
              <span className="ml-1.5 text-[10px] text-[var(--admin-text-muted)] font-normal">
                (Pay As You Fly — no active block time package)
              </span>
            </label>
            <div className="relative max-w-xs">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-[var(--admin-text-muted)]">$</span>
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={hourlyRate}
                onChange={(e) => setHourlyRate(e.target.value)}
                disabled={isPending}
                className="w-full bg-white border border-[var(--admin-border)] rounded-lg pl-7 pr-3 py-2.5 text-sm text-[var(--admin-text)] focus:outline-none focus:border-[rgba(26,79,214,0.35)] min-h-[40px]"
              />
            </div>
          </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-sm font-medium text-[var(--admin-text)]">
                Airport landings
                <span className="ml-1.5 text-[10px] text-[var(--admin-text-muted)] font-normal">(optional)</span>
              </label>
              <button
                type="button"
                onClick={addLandingRow}
                disabled={isPending || airports.length === 0}
                className="flex items-center gap-1 text-[11px] text-[#1a4fd6] hover:text-[#152d5a] transition-colors disabled:opacity-40"
              >
                <span className="material-symbols-outlined text-[14px]">add_circle</span>
                Add Airport
              </button>
            </div>

            <div className="space-y-2.5">
              {landingRows.map((row, index) => {
                const rowError = landingRowErrors[index]
                const count = Number(row.landingCount)
                const unitCents = parseLandingFeeInput(row.unitPrice)
                const rowTotal = row.airportId && Number.isInteger(count) && count > 0 && unitCents != null
                  ? unitCents * count
                  : 0

                return (
                  <div key={row.id} className="space-y-1 rounded-xl border border-slate-200/70 bg-slate-50/60 p-2 sm:border-0 sm:bg-transparent sm:p-0">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2">
                      <div className="min-w-0 flex-1">
                        <AirportSelect
                          value={row.airportId}
                          onChange={(newId) => handleLandingChange(row.id, 'airportId', newId)}
                          options={airports}
                          disabled={isPending}
                          placeholder="Select airport…"
                          className="w-full"
                        />
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 sm:flex-nowrap sm:justify-end sm:shrink-0">
                        <label className="flex min-w-[120px] flex-1 items-center gap-1.5 sm:flex-none" title="Fee per landing (pre-filled from the airport, editable)">
                          <span className="text-[11px] text-[var(--admin-text-muted)] sm:hidden font-medium">Fee:</span>
                          <span className="flex min-w-0 flex-1 items-center bg-white border border-[var(--admin-border)] rounded-lg px-2 min-h-[38px] focus-within:border-[rgba(26,79,214,0.35)] sm:flex-none">
                            <span className="text-xs text-[var(--admin-text-muted)]">$</span>
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0"
                              max="1000"
                              step="0.01"
                              value={row.unitPrice}
                              onChange={(e) => handleLandingChange(row.id, 'unitPrice', e.target.value)}
                              disabled={isPending}
                              aria-label="Fee per landing"
                              className="w-full min-w-0 border-0 bg-transparent px-1 py-2 text-right text-sm text-[var(--admin-text)] focus:outline-none sm:w-16"
                            />
                          </span>
                        </label>
                        <span className="hidden text-xs text-[var(--admin-text-muted)] sm:inline">×</span>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="text-[11px] text-[var(--admin-text-muted)] sm:hidden font-medium">Qty:</span>
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={row.landingCount}
                            onChange={(e) => handleLandingChange(row.id, 'landingCount', e.target.value)}
                            disabled={isPending}
                            className="w-14 sm:w-16 bg-white border border-[var(--admin-border)] rounded-lg px-2 py-2 text-sm text-[var(--admin-text)] text-center focus:outline-none focus:border-[rgba(26,79,214,0.35)] min-h-[38px]"
                          />
                        </div>
                        <div className="ml-auto flex shrink-0 items-center gap-2">
                        <div className="text-right text-xs sm:text-sm font-mono text-[var(--admin-text-muted)] min-w-[55px]">
                          {rowTotal > 0 ? `$${(rowTotal / 100).toFixed(2)}` : '—'}
                        </div>
                        <button
                          type="button"
                          onClick={() => removeLandingRow(row.id)}
                          disabled={isPending || landingRows.length <= 1}
                          className="p-1.5 text-[var(--admin-text-muted)] hover:text-rose-500 transition-colors disabled:opacity-30 rounded-lg hover:bg-rose-50 shrink-0"
                          title="Remove landing"
                        >
                          <span className="material-symbols-outlined text-[18px]">remove_circle</span>
                        </button>
                        </div>
                      </div>
                    </div>
                    {rowError && (
                      <p className="text-xs text-rose-500/80 pl-1">{rowError}</p>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-4">
          <SectionHeading>Payment Options</SectionHeading>
          {activeBlockTime && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-800 leading-relaxed">
              Flight hours come from the package, so these options apply to the <span className="font-semibold">landing fee invoice</span> only.
              Any overage is invoiced separately and cannot be waived here.
            </div>
          )}
          <div className="flex flex-col gap-4">
            {!(activeBlockTime && submissionMode === 'waived') && (
            <div className="rounded-xl border border-[var(--admin-border)] bg-[#f7f9fc] p-4 space-y-4">
              <p className="text-sm font-medium text-[var(--admin-text)]">Submission mode</p>
              <div className={`grid grid-cols-1 gap-3 ${activeBlockTime ? 'sm:grid-cols-2' : 'sm:grid-cols-3'}`}>
                {[
                  { value: 'send_invoice' as const, label: 'Send Invoice to Customer' },
                  { value: 'mark_paid' as const, label: 'Mark paid' },
                  // Block time waives from the "Landing fees" choice above.
                  ...(activeBlockTime ? [] : [{ value: 'waived' as const, label: 'Waived' }]),
                ].map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setSubmissionMode(option.value)}
                    disabled={isPending}
                    className={`rounded-xl border px-3 py-3 text-sm font-medium transition-all ${
                      submissionMode === option.value
                        ? 'border-[#1a4fd6] bg-white text-[#1a4fd6] shadow-sm ring-1 ring-[#1a4fd6]/20'
                        : 'border-[var(--admin-border)] bg-white/70 text-[var(--admin-text-muted)] hover:border-[var(--admin-border)] hover:bg-white hover:text-[var(--admin-text)]'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            )}

            {totals && validHourlyRate && (
              <StandardDiscountField
                value={discountInput}
                reason={discountReason}
                onValueChange={setDiscountInput}
                onReasonChange={setDiscountReason}
                disabled={isPending}
                waived={discountWaived}
                error={discountError}
                discountCents={discountCents}
                payableBeforeCents={payableBeforeDiscountCents}
                payableAfterCents={payableAfterDiscountCents}
                helperText={activeBlockTime
                  ? 'Taken off what the customer pays — landing fees first, then any overage. Block time hours are not changed. Shown on their invoice.'
                  : 'Taken off the invoice total. Shown to the customer on their invoice and booking page.'}
              />
            )}

            {totals && validHourlyRate && (
              <div className="space-y-3">
                {activeBlockTime && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 leading-relaxed">
                    Billing preview: {billedVdoConfirmation}
                  </div>
                )}
                <div className="rounded-xl border border-[var(--admin-border)] bg-[#f7f9fc] p-3 sm:px-5 sm:py-4 space-y-3">
                  <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                    <span className="text-xs sm:text-sm text-[var(--admin-text-muted)]">Calculated VDO total</span>
                    <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                    <span className="text-xs sm:text-sm font-mono tabular-nums text-[var(--admin-text)] font-semibold sm:font-normal">
                      {billedVdoSummary}
                    </span>
                  </div>
                  {activeBlockTime ? (
                    <>
                      {blockTimeCoveredHours > 0 && (
                        <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                          <span className="text-xs sm:text-sm text-[var(--admin-text-muted)]">Deducted from block time</span>
                          <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                          <span className="text-xs sm:text-sm font-mono tabular-nums text-emerald-700 font-semibold sm:font-normal">
                            {blockTimeCoveredHours.toFixed(2)} h
                          </span>
                        </div>
                      )}
                      {blockTimeOverageHours > 0 && (
                        <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                          <span className="text-xs sm:text-sm font-semibold text-amber-700">Overage (invoiced at locked rate)</span>
                          <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                          <span className="text-xs sm:text-sm font-mono tabular-nums text-amber-700 font-semibold sm:font-normal">
                            {blockTimeOverageHours.toFixed(2)} h · ${(blockTimeOverageHours * activeBlockTime.ratePerHour).toFixed(2)}
                          </span>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                      <span className="text-xs sm:text-sm text-[var(--admin-text-muted)]">Aircraft hire</span>
                      <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                      <span className="text-xs sm:text-sm font-mono tabular-nums text-[var(--admin-text)] font-semibold sm:font-normal">
                        ${(billedVdoInput * effectiveRate).toFixed(2)}
                      </span>
                    </div>
                  )}
                  {landingSubtotalCents > 0 && (
                    <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                      <span className="text-xs sm:text-sm text-[var(--admin-text-muted)]">{!activeBlockTime ? 'Landing charges' : discountWaived ? 'Landing charges (waived)' : 'Landing charges (invoiced separately)'}</span>
                      <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                      <span className="text-xs sm:text-sm font-mono tabular-nums text-[var(--admin-text)] font-semibold sm:font-normal">
                        <span className={activeBlockTime && discountWaived ? 'line-through opacity-60' : ''}>${(landingSubtotalCents / 100).toFixed(2)}</span>
                      </span>
                    </div>
                  )}
                  {discountCents > 0 && (
                    <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                      <span className="text-xs sm:text-sm text-emerald-700">Discount{discountReason.trim() ? ` (${discountReason.trim()})` : ''}</span>
                      <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                      <span className="text-xs sm:text-sm font-mono tabular-nums text-emerald-700 font-semibold sm:font-normal">
                        −${(discountCents / 100).toFixed(2)}
                      </span>
                    </div>
                  )}
                  <div className="border-t border-[var(--admin-border)] pt-3 flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-1">
                    <span className="text-xs sm:text-sm font-semibold text-[var(--admin-text)]">{activeBlockTime ? 'Customer pays' : discountWaived ? 'Total (waived)' : 'Total'}</span>
                    <span className="hidden sm:inline flex-1 mx-2 border-b border-dotted border-[var(--admin-border)] translate-y-[-2px]" />
                    <span className="text-sm sm:text-base font-bold font-mono tabular-nums text-[#152d5a]">
                      ${((!activeBlockTime && discountWaived ? 0 : payableAfterDiscountCents - (discountWaived ? landingSubtotalCents : 0)) / 100).toFixed(2)}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {billingBranch.kind === 'waived' ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 space-y-3">
              <p className="text-sm font-semibold text-amber-800">{activeBlockTime ? 'Landing fees waived' : 'Payment waived'}</p>
              <textarea
                value={waiverReason}
                onChange={(e) => setWaiverReason(e.target.value)}
                rows={3}
                placeholder="Reason for waiving payment (optional)…"
                disabled={isPending}
                className="w-full rounded-lg border border-amber-200 bg-white px-3 py-2 text-sm text-[var(--admin-text)] focus:outline-none focus:border-[rgba(26,79,214,0.35)]"
              />
            </div>
          ) : submissionMode === 'mark_paid' ? (
            <div className="rounded-xl border border-[var(--admin-border)] bg-[#f7f9fc] px-4 py-3 space-y-3">
              <p className="text-sm text-[var(--admin-text-muted)]">
                {activeBlockTime
                  ? 'This will record the landing fee invoice as settled.'
                  : 'This will record the invoice as settled.'}
              </p>
              <label className="block md:max-w-xs">
                <span className="mb-1.5 block text-[11px] text-[var(--admin-text-muted)]">Payment method received</span>
                <select
                  value={manualPaymentMethod}
                  onChange={(e) => setManualPaymentMethod(e.target.value as ManualSettlementMethod)}
                  disabled={isPending}
                  className="w-full rounded-lg border border-[var(--admin-border)] bg-white px-3 py-2 text-sm text-[var(--admin-text)] focus:outline-none focus:border-[rgba(26,79,214,0.35)]"
                >
                  <option value="cash">Cash</option>
                  <option value="card_in_person">Card (in person)</option>
                  <option value="bank_transfer">Bank transfer</option>
                </select>
              </label>
            </div>
          ) : (
            <div className="rounded-xl border border-[var(--admin-border)] bg-[#f7f9fc] px-4 py-3 text-sm text-[var(--admin-text-muted)]">
              {activeBlockTime
                ? 'This will issue a landing fee invoice. The customer will choose how to pay from their Purchases page.'
                : 'This will issue an invoice. The customer will choose how to pay from their booking page.'}
            </div>
          )}
        </section>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </div>
      )}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={isPending || minimumDecisionRequired}
        aria-busy={isPending || undefined}
        className="w-full rounded-xl bg-[#1a4fd6] hover:bg-[#1540a8] text-white px-4 py-3.5 text-sm font-semibold transition-colors disabled:opacity-50 shadow-sm flex items-center justify-center gap-2"
      >
        <LoadingButtonContent loading={isPending} loadingLabel="Submitting…">
          Submit Post-Flight Record
        </LoadingButtonContent>
      </button>
    </div>
  )
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <p className="text-[11px] font-bold uppercase tracking-widest text-[#4b6390] whitespace-nowrap">
        {children}
      </p>
      <div className="flex-1 h-px bg-[rgba(12,35,64,0.08)]" />
    </div>
  )
}
