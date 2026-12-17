'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  cancelCheckoutBooking,
  markCheckoutFlightCompleted,
  markCheckoutOutcome,
  markCheckoutNoShow,
  unlockCheckoutNoShowLock,
} from '@/app/actions/admin-booking'
import {
  type TotalOnlyFormValues,
  validateTotalOnlyReadings,
} from '@/lib/aircraft-readings'
import { CHECKOUT_RATE_PER_HOUR } from '@/lib/pricing-constants'
import ConfirmModal from '@/components/ui/ConfirmModal'
import { LoadingButtonContent } from '@/components/ui/Spinner'
import AirportSelect from '@/components/ui/AirportSelect'
import {
  airportDefaultFeeCents,
  formatLandingFeeInput,
  parseLandingFeeInput,
} from '@/lib/booking/landing-fee'

type CheckoutStatus =
  | 'checkout_confirmed'
  | 'checkout_completed_under_review'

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

type Props = {
  bookingId: string
  status: CheckoutStatus
  airports: Airport[]
  customerCreditCents: number
  customerId: string
  scheduledStart: string
  noShowLocked: boolean
  /** Pilot holds an unused promotion free checkout credit (campaign offer). */
  hasFreeCheckoutCredit?: boolean
  /** Pilot's active block time package (hours > 0), if any. */
  blockTimePackage?: { hoursRemaining: number; packageName: string; expiresAt: string } | null
}

type OutcomeKey =
  | 'cleared_to_fly'
  | 'additional_checkout_required'
  | 'checkout_reschedule_required'
  | 'not_currently_eligible'

type ManualPaymentMethod = 'cash' | 'card_in_person' | 'bank_transfer'
type SubmissionConfirmation = 'send_invoice' | 'mark_paid' | 'promo_free' | null
type SubmitMode = 'send_invoice' | 'mark_paid' | 'promo_free'
/** free checkout offer: are landing fees also free, or still charged? */
type PromoLandingMode = 'free' | 'charge'

const OUTCOMES: {
  key: OutcomeKey
  label: string
  body: string
  color: string
  border: string
  textColor: string
  icon: string
  cardTint: string
  cardBorder: string
  cardHover: string
  cardActive: string
}[] = [
  {
    key: 'cleared_to_fly',
    label: 'Cleared to Fly',
    body: 'Pilot has passed checkout and can make standard aircraft bookings after payment is settled.',
    color: 'bg-emerald-600 hover:bg-emerald-500',
    border: 'border-emerald-500/30',
    textColor: 'text-emerald-400',
    icon: 'verified',
    cardTint: 'bg-emerald-50',
    cardBorder: 'border-emerald-400',
    cardHover: 'hover:border-emerald-500/60',
    cardActive: 'active:border-emerald-600 active:bg-emerald-100',
  },
  {
    key: 'additional_checkout_required',
    label: 'Additional Checkout Required',
    body: 'Pilot is close but needs another checkout session before being cleared. They can book another checkout flight after payment is settled.',
    color: 'bg-amber-600 hover:bg-amber-500',
    border: 'border-amber-500/30',
    textColor: 'text-amber-400',
    icon: 'schedule',
    cardTint: 'bg-amber-50',
    cardBorder: 'border-amber-400',
    cardHover: 'hover:border-amber-500/60',
    cardActive: 'active:border-amber-600 active:bg-amber-100',
  },
  {
    key: 'not_currently_eligible',
    label: 'Not Currently Eligible',
    body: 'Pilot is not ready to continue with aircraft hire and further training is required.',
    color: 'bg-rose-700 hover:bg-rose-600',
    border: 'border-rose-500/30',
    textColor: 'text-rose-400',
    icon: 'block',
    cardTint: 'bg-rose-50',
    cardBorder: 'border-rose-400',
    cardHover: 'hover:border-rose-500/60',
    cardActive: 'active:border-rose-600 active:bg-rose-100',
  },
]

let rowIdCounter = 0

function getNum(value: string): number | null {
  if (!value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function createInitialReadings(): TotalOnlyFormValues {
  return {
    vdo_total:        '',
    air_switch_total: '',
  }
}

export default function AdminCheckoutActions({
  bookingId,
  status,
  airports,
  customerCreditCents,
  customerId,
  scheduledStart,
  noShowLocked,
  hasFreeCheckoutCredit = false,
  blockTimePackage = null,
}: Props) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [isCancelling, setIsCancelling] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [confirmingOutcome, setConfirmingOutcome] = useState<OutcomeKey | null>(null)
  const [paymentWaived, setPaymentWaived] = useState(false)
  const [chargeDespiteCredit, setChargeDespiteCredit] = useState(false)
  const [promoLandingMode, setPromoLandingMode] = useState<PromoLandingMode>('free')
  const [deductBlockTime, setDeductBlockTime] = useState(false)
  // Hours taken from the package. Follows the max (VDO, capped by the
  // balance) until the admin edits it; the rest of the VDO is invoiced.
  const [blockHoursInput, setBlockHoursInput] = useState('')
  const [blockHoursEdited, setBlockHoursEdited] = useState(false)
  // Discount in dollars taken off the invoice total (migration 129).
  const [discountInput, setDiscountInput] = useState('')
  const [discountReason, setDiscountReason] = useState('')
  const [waiverReason, setWaiverReason] = useState('')
  const [hourlyRate, setHourlyRate] = useState(String(CHECKOUT_RATE_PER_HOUR))
  const [adminNote, setAdminNote] = useState('')
  const [landingRows, setLandingRows] = useState<LandingChargeRow[]>([])
  const [readings, setReadings] = useState<TotalOnlyFormValues>(createInitialReadings)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [showManualPaymentFields, setShowManualPaymentFields] = useState(false)
  const [manualPaymentMethod, setManualPaymentMethod] = useState<ManualPaymentMethod>('cash')
  const [manualAmount, setManualAmount] = useState('')
  const [manualPaymentNote, setManualPaymentNote] = useState('')
  const [submissionConfirmation, setSubmissionConfirmation] = useState<SubmissionConfirmation>(null)
  const [noShowConfirmOpen, setNoShowConfirmOpen] = useState(false)
  const [unlockNoShowConfirmOpen, setUnlockNoShowConfirmOpen] = useState(false)

  function run(fn: () => Promise<void>) {
    setError(null)
    startTransition(async () => {
      try {
        await fn()
        router.refresh()
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message.replace(/^VALIDATION: /, '') : 'Operation failed.')
      }
    })
  }

  function addLandingRow() {
    setLandingRows(prev => [...prev, newLandingRow(defaultAirportId)])
  }

  function removeLandingRow(id: number) {
    setLandingRows(prev => prev.filter(row => row.id !== id))
  }

  function newLandingRow(airportId: string): LandingChargeRow {
    return {
      id: Date.now() + Math.random(),
      airportId,
      landingCount: '1',
      unitPrice: formatLandingFeeInput(airportDefaultFeeCents(airports, airportId)),
    }
  }

  function handleLandingChange(id: number, field: 'airportId' | 'landingCount' | 'unitPrice', value: string) {
    setLandingRows(prev => prev.map(row => {
      if (row.id !== id) return row
      // Picking a different airport re-fills that airport's default fee.
      if (field === 'airportId') {
        return { ...row, airportId: value, unitPrice: formatLandingFeeInput(airportDefaultFeeCents(airports, value)) }
      }
      return { ...row, [field]: value }
    }))
    // amounts change — drop any half-filled manual payment amount
    setManualAmount('')
  }

  const defaultAirportId = (() => {
    const bankstown = airports.find(
      a => a.icao_code === 'YSBK' || a.name.toLowerCase().includes('bankstown')
    )
    return bankstown?.id || airports[0]?.id || ''
  })()

  function handleOutcomeSelect(outcome: OutcomeKey) {
    setConfirmingOutcome(outcome)
    setPaymentWaived(outcome === 'checkout_reschedule_required')
    setWaiverReason('')
    setHourlyRate(String(CHECKOUT_RATE_PER_HOUR))
    setAdminNote('')
    setReadings(createInitialReadings())
    setSubmitAttempted(false)
    setShowManualPaymentFields(false)
    setManualPaymentMethod('cash')
    setManualAmount('')
    setManualPaymentNote('')
    setChargeDespiteCredit(false)
    setPromoLandingMode('free')
    setDeductBlockTime(false)
    setBlockHoursInput('')
    setBlockHoursEdited(false)
    setDiscountInput('')
    setDiscountReason('')
    setError(null)
    setLandingRows([newLandingRow(defaultAirportId)])
  }

  function resetOutcomeForm() {
    setConfirmingOutcome(null)
    setPaymentWaived(false)
    setWaiverReason('')
    setHourlyRate(String(CHECKOUT_RATE_PER_HOUR))
    setAdminNote('')
    setReadings(createInitialReadings())
    setLandingRows([])
    setShowManualPaymentFields(false)
    setManualPaymentMethod('cash')
    setManualAmount('')
    setManualPaymentNote('')
    setSubmissionConfirmation(null)
    setSubmitAttempted(false)
    setDeductBlockTime(false)
    setBlockHoursInput('')
    setBlockHoursEdited(false)
    setDiscountInput('')
    setDiscountReason('')
    setError(null)
  }

  const hourlyRateNum = Number(hourlyRate)
  const validHourlyRate = Number.isFinite(hourlyRateNum) && hourlyRateNum > 0

  const landingRowErrors = landingRows.map(row => {
    const hasAirport = Boolean(row.airportId)
    const count = Number(row.landingCount)
    const hasCount = Number.isInteger(count) && count > 0
    if (!hasAirport && !hasCount) return 'Select an airport and enter a valid landing count (≥ 1).'
    if (!hasAirport) return 'Airport is required.'
    if (!hasCount)   return 'Landing count must be at least 1.'
    if (parseLandingFeeInput(row.unitPrice) == null) return 'Enter a landing fee between $0 and $1,000.'
    return null
  })
  const hasIncompleteLandingRows = landingRowErrors.some(Boolean)
  const validLandingCharges = landingRows
    .filter(row =>
      row.airportId &&
      Number.isInteger(Number(row.landingCount)) && Number(row.landingCount) > 0 &&
      parseLandingFeeInput(row.unitPrice) != null,
    )
    .map(row => ({
      airportId: row.airportId,
      landingCount: Number(row.landingCount),
      unitAmountCents: parseLandingFeeInput(row.unitPrice)!,
    }))
  const hasValidLandingRow = validLandingCharges.length > 0

  const vdoTotal   = getNum(readings.vdo_total)
  const vdoReading = vdoTotal

  let readingsError: string | null = null
  try {
    validateTotalOnlyReadings({
      vdo_total:        vdoTotal        ?? 0,
      air_switch_total: getNum(readings.air_switch_total) ?? 0,
      landings:         null,
      notes:            null,
    })
    if (!paymentWaived && (vdoReading == null || vdoReading <= 0)) {
      readingsError = 'VDO total must be greater than 0.'
    }
  } catch (validationError) {
    readingsError = validationError instanceof Error ? validationError.message.replace(/^VALIDATION: /, '') : 'Invalid readings.'
  }

  // Block time: flight hours come out of the package; only hours the package
  // cannot cover are charged at the hourly rate (mirrors migration 124).
  // Block time is offered only when it matters: a free checkout already covers the
  // flight, so paid hours must not be spent unless the admin charges normally.
  const blockTimeOffered    = Boolean(blockTimePackage) && !paymentWaived && (!hasFreeCheckoutCredit || chargeDespiteCredit)
  const deductActive        = blockTimeOffered && deductBlockTime
  const packageHoursBefore  = blockTimePackage?.hoursRemaining ?? 0
  const maxBlockHours       = vdoReading != null && vdoReading > 0
    ? Math.round(Math.min(vdoReading, packageHoursBefore) * 100) / 100
    : 0
  const typedBlockHours     = blockHoursEdited && blockHoursInput.trim() !== '' ? Number(blockHoursInput) : null
  let blockHoursError: string | null = null
  if (deductActive && blockHoursEdited) {
    if (blockHoursInput.trim() === '' || typedBlockHours == null || !Number.isFinite(typedBlockHours)) {
      blockHoursError = 'Enter how many hours to take from block time.'
    } else if (typedBlockHours <= 0) {
      blockHoursError = 'Block time hours must be more than 0. Untick the box to invoice all hours.'
    } else if (vdoReading != null && typedBlockHours > vdoReading + 1e-9) {
      blockHoursError = `Cannot be more than the VDO total (${vdoReading}h).`
    } else if (typedBlockHours > packageHoursBefore + 1e-9) {
      blockHoursError = `Only ${packageHoursBefore.toFixed(1)}h left in the package.`
    }
  }
  const hoursFromPackage    = deductActive && vdoReading != null && vdoReading > 0
    ? (blockHoursEdited && typedBlockHours != null && !blockHoursError
        ? Math.round(typedBlockHours * 100) / 100
        : maxBlockHours)
    : 0
  // Admin picked a split (send it to the server); otherwise the server uses the max.
  const customBlockHours    = deductActive && blockHoursEdited && !blockHoursError && hoursFromPackage !== maxBlockHours
    ? hoursFromPackage
    : null
  const packageHoursAfter   = Math.max(0, Math.round((packageHoursBefore - hoursFromPackage) * 100) / 100)
  const billableHours       = vdoReading != null ? Math.max(0, Math.round((vdoReading - hoursFromPackage) * 100) / 100) : null
  // Flight hours invoiced at the hourly rate when block time is used.
  const shortfallHours      = deductActive ? (billableHours ?? 0) : 0
  const vdoBaseCents        = !paymentWaived && validHourlyRate && billableHours != null ? Math.round(billableHours * Math.round(hourlyRateNum * 100)) : 0
  const landingSubtotalCents = validLandingCharges.reduce((sum, row) => sum + row.unitAmountCents * row.landingCount, 0)
  // free checkout offer applies (pilot has a credit, admin did not waive
  // or choose to charge normally). Hire is always free; landing fees per admin.
  // Not used when the flight time is paid from block time instead.
  const promoActive         = hasFreeCheckoutCredit && !paymentWaived && !chargeDespiteCredit && !deductActive
  const promoChargesLanding = promoActive && promoLandingMode === 'charge'
  const landingOnlyInvoice  = promoChargesLanding || (deductActive && shortfallHours === 0)
  const promoDiscountCents  = promoActive ? vdoBaseCents + (promoChargesLanding ? 0 : landingSubtotalCents) : 0
  const totalBeforeDiscount = paymentWaived ? 0 : vdoBaseCents + landingSubtotalCents - promoDiscountCents
  // Discount: not with payment waived or the free checkout (use "Charge normally").
  const discountAllowed     = !paymentWaived && !promoActive
  const discountTyped       = discountInput.trim()
  let discountError: string | null = null
  let discountCents = 0
  if (discountAllowed && discountTyped !== '') {
    const amount = Number(discountTyped)
    if (!Number.isFinite(amount) || amount < 0) {
      discountError = 'Enter a discount amount in dollars, e.g. 9 or 1.50.'
    } else if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
      discountError = 'Discount can only have 2 decimal places (cents).'
    } else {
      discountCents = Math.round(amount * 100)
      if (discountCents > totalBeforeDiscount) {
        discountError = `Discount cannot be more than the invoice total (${'$'}${(totalBeforeDiscount / 100).toFixed(2)}).`
        discountCents = 0
      }
    }
  }
  const finalAmountCents    = totalBeforeDiscount - discountCents
  const creditApplicable    = Math.min(customerCreditCents, finalAmountCents)
  const estimatedAmountDue  = Math.max(finalAmountCents - creditApplicable, 0)
  const outcomeSupportsWaiver = confirmingOutcome !== null && confirmingOutcome !== 'cleared_to_fly'
  const money = (cents: number) => `$${(cents / 100).toFixed(2)}`

  function runSubmit(mode: SubmitMode) {
    setSubmitAttempted(true)

    if (readingsError) { setError(readingsError); return }
    if (blockHoursError) { setError(blockHoursError); return }
    if (discountError) { setError(discountError); return }
    if (!validHourlyRate) { setError('Hourly rate must be a positive number.'); return }
    if (!hasValidLandingRow || hasIncompleteLandingRows) { setError('Add at least one complete landing row before submitting.'); return }
    if (!paymentWaived && mode === 'mark_paid') {
      const parsed = Number(manualAmount || (estimatedAmountDue / 100).toFixed(2))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setError('Manual payment amount must be greater than zero.')
        return
      }
    }
    if (!confirmingOutcome) return

    const totalReadings = {
      vdo_total:        getNum(readings.vdo_total)        ?? 0,
      air_switch_total: getNum(readings.air_switch_total) ?? 0,
      landings:         validLandingCharges.reduce((sum, r) => sum + r.landingCount, 0) || null,
      notes:            adminNote.trim() || null,
    }

    const parsedAmount = Number(manualAmount || (estimatedAmountDue / 100).toFixed(2))
    run(() => markCheckoutOutcome({
      bookingId,
      outcome:             confirmingOutcome,
      adminNote:           adminNote.trim() || undefined,
      checkoutRatePerHour: hourlyRateNum,
      landingCharges:      validLandingCharges,
      paymentWaived,
      waiverReason:        paymentWaived ? waiverReason.trim() : undefined,
      readings:            totalReadings,
      suppressPaymentRequestEmail: !paymentWaived && mode === 'mark_paid',
      skipPromoCredit:     hasFreeCheckoutCredit ? chargeDespiteCredit : undefined,
      promoChargeLandingFees: promoChargesLanding || undefined,
      deductBlockTime:     deductActive || undefined,
      blockTimeHours:      customBlockHours ?? undefined,
      discountCents:       discountCents > 0 ? discountCents : undefined,
      discountReason:      discountCents > 0 ? (discountReason.trim() || undefined) : undefined,
      manualPayment: !paymentWaived && mode === 'mark_paid'
        ? {
            paymentMethod: manualPaymentMethod,
            amountCents:   Math.round(parsedAmount * 100),
            note:          manualPaymentNote.trim() || undefined,
          }
        : undefined,
    }))
  }

  function executeSaveAndSendInvoice() {
    setSubmissionConfirmation(null)
    if (showManualPaymentFields) setShowManualPaymentFields(false)
    runSubmit('send_invoice')
  }

  function executeMarkPaidAction() {
    setSubmissionConfirmation(null)
    runSubmit('mark_paid')
  }

  function executePromoFree() {
    setSubmissionConfirmation(null)
    setShowManualPaymentFields(false)
    runSubmit('promo_free')
  }

  function handleSaveAndSendInvoice() {
    setSubmissionConfirmation('send_invoice')
  }

  function handleMarkPaidAction() {
    if (paymentWaived) return
    if (!showManualPaymentFields) {
      setShowManualPaymentFields(true)
      if (!manualAmount) setManualAmount((estimatedAmountDue / 100).toFixed(2))
    }
    setSubmissionConfirmation('mark_paid')
  }

  if (isCancelling) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-slate-50/80 p-4 shadow-sm">
        <div className="mb-3">
          <h4 className="text-sm font-semibold text-slate-900">Cancel checkout</h4>
          <p className="mt-1 text-sm text-slate-600">Provide a clear reason so the cancellation is recorded neatly in the audit trail.</p>
        </div>

        <label htmlFor="cancel-checkout-reason" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-600">
          Reason for cancellation
        </label>
        <textarea
          id="cancel-checkout-reason"
          value={cancelReason}
          onChange={e => setCancelReason(e.target.value)}
          rows={5}
          placeholder="Enter the reason for cancelling this checkout…"
          className="w-full resize-none rounded-xl border border-slate-300 bg-white px-3 py-3 text-sm text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
          disabled={isPending}
        />

        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            onClick={() => { setIsCancelling(false); setError(null) }}
            disabled={isPending}
            className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-slate-700 shadow-sm transition hover:bg-slate-100 hover:border-slate-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Go back
          </button>
          <button
            type="button"
            disabled={isPending || !cancelReason.trim()}
            onClick={() => run(() => cancelCheckoutBooking(bookingId, cancelReason))}
            className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-rose-600 px-3 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <LoadingButtonContent loading={isPending} loadingLabel="Cancelling…">Cancel booking</LoadingButtonContent>
          </button>
        </div>

        {error && <p className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      </div>
    )
  }

  if (status === 'checkout_confirmed') {
    const startPassed = new Date(scheduledStart).getTime() <= Date.now()
    const noShowDescription = startPassed
      ? 'Mark this checkout as no-show and lock the customer account.'
      : 'This checkout start time has not passed yet. Mark it as no-show anyway and lock the customer account.'
    return (
      <>
        <div className="space-y-3">
        <button onClick={() => run(() => markCheckoutFlightCompleted(bookingId))} disabled={isPending} className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-500 text-white px-4 py-3 rounded-xl text-sm font-medium transition-colors disabled:opacity-50">
          <LoadingButtonContent loading={isPending} loadingLabel="Updating…">
            <span className="material-symbols-outlined text-[18px]">flight_land</span>
            Mark Checkout Completed
          </LoadingButtonContent>
        </button>
        <p className="text-[9px] text-slate-600 leading-relaxed text-center">Click after the checkout flight has physically occurred. You will then record the full aircraft readings and checkout outcome.</p>
        <button onClick={() => setIsCancelling(true)} disabled={isPending} className="w-full flex items-center justify-center gap-2 bg-transparent border border-rose-500/30 text-rose-400 hover:bg-rose-500/10 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-50">
          <span className="material-symbols-outlined text-[16px]">cancel</span>
          Cancel Checkout
        </button>
        <button
          onClick={() => setNoShowConfirmOpen(true)}
          disabled={isPending}
          className="w-full flex items-center justify-center gap-2 bg-transparent border border-amber-500/30 text-amber-300 hover:bg-amber-500/10 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-[16px]">person_off</span>
          Mark No-Show
        </button>
        {noShowLocked && (
          <button
            onClick={() => setUnlockNoShowConfirmOpen(true)}
            disabled={isPending}
            className="w-full flex items-center justify-center gap-2 bg-transparent border border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/10 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[16px]">lock_open</span>
            Unlock No-Show Lock
          </button>
        )}
        {error && <p className="text-[10px] text-rose-400 leading-tight text-center">{error}</p>}
        </div>

      <ConfirmModal
        open={noShowConfirmOpen}
        title="Mark this checkout as no-show?"
        description={noShowDescription}
        confirmLabel={isPending ? 'Saving…' : 'Yes, mark no-show'}
        cancelLabel="Back"
        variant="danger"
        isPending={isPending}
        onCancel={() => setNoShowConfirmOpen(false)}
        onConfirm={() => {
          setNoShowConfirmOpen(false)
          run(() => markCheckoutNoShow(bookingId))
        }}
      />

      <ConfirmModal
        open={unlockNoShowConfirmOpen}
        title="Unlock no-show lock?"
        description="This will restore the customer's ability to proceed with checkout bookings."
        confirmLabel={isPending ? 'Unlocking…' : 'Yes, unlock'}
        cancelLabel="Back"
        variant="primary"
        isPending={isPending}
        onCancel={() => setUnlockNoShowConfirmOpen(false)}
        onConfirm={() => {
          setUnlockNoShowConfirmOpen(false)
          run(() => unlockCheckoutNoShowLock(customerId))
        }}
      />
      </>
    )
  }

  if (!confirmingOutcome) {
    return (
      <div className="rounded-2xl border border-[#152d5a]/10 bg-open-ceiling p-3 sm:p-5">
        <div className="space-y-3">
          <div className="mb-2">
            <p className="text-[9px] uppercase tracking-widest font-bold text-[#152d5a]">RECORD CHECKOUT OUTCOME</p>
            <p className="mt-1 text-sm text-gray-500">Select the outcome of this checkout flight to proceed.</p>
          </div>
          {OUTCOMES.map(outcome => (
            <button
              key={outcome.key}
              onClick={() => handleOutcomeSelect(outcome.key)}
              disabled={isPending}
              className={`w-full rounded-xl border border-[#152d5a]/15 border-l-[3px] ${outcome.cardBorder} ${outcome.cardTint} p-4 sm:p-6 text-left transition-all ${outcome.cardHover} ${outcome.cardActive} hover:shadow-sm disabled:opacity-50 flex items-start gap-3 sm:gap-4`}
            >
              <span className={`material-symbols-outlined text-[22px] sm:text-[26px] flex-shrink-0 mt-0.5 ${outcome.textColor}`} style={{ fontVariationSettings: "'wght' 350" }}>{outcome.icon}</span>
              <div className="min-w-0 flex-1">
                <p className={`text-sm sm:text-base font-semibold ${outcome.textColor}`}>{outcome.label}</p>
                <p className="mt-1 text-xs sm:text-sm leading-relaxed text-gray-600">{outcome.body}</p>
              </div>
            </button>
          ))}
          {error && <p className="text-[10px] text-rose-500 leading-tight">{error}</p>}
        </div>
      </div>
    )
  }

  const outcome = OUTCOMES.find(item => item.key === confirmingOutcome)!

  return (
    <div className="space-y-5 rounded-2xl bg-open-ceiling p-0.5 sm:p-1">
      <div className="rounded-2xl border border-[#152d5a]/10 bg-white p-3.5 sm:p-5">
        <div className="flex items-start justify-between gap-3 mb-4">
          <div>
            <h3 className="text-base font-semibold text-[#152d5a]">Record Checkout Outcome</h3>
            <p className="text-sm text-[#4b6390] mt-1">Aircraft totals entered here become the official aircraft flight log row for this checkout.</p>
          </div>
          <button type="button" onClick={resetOutcomeForm} className="text-sm text-[#4b6390] hover:text-[#152d5a]">← Back</button>
        </div>

        <div className="rounded-xl border border-[#152d5a]/10 bg-[#f7f9fc] p-3.5 sm:p-4">
          <p className={`text-sm font-semibold ${outcome.textColor} mb-1`}>{outcome.label}</p>
          <p className="text-sm text-[#4b6390] leading-relaxed">{outcome.body}</p>
        </div>

        {blockTimePackage && blockTimeOffered && (
          <p className="mt-4 flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-3 text-sm leading-relaxed text-[#152d5a]">
            <span className="material-symbols-outlined text-[18px] text-sky-700">schedule</span>
            <span>
              This pilot has <span className="font-semibold">{packageHoursBefore.toFixed(1)}h of block time</span>{' '}
              ({blockTimePackage.packageName}). You can use it for this flight in{' '}
              <span className="font-semibold">Finalise charges</span> below.
            </span>
          </p>
        )}

        {hasFreeCheckoutCredit && !paymentWaived && !deductActive && (
          <div className={`mt-4 rounded-xl border p-3.5 sm:p-4 ${chargeDespiteCredit ? 'border-[#152d5a]/10 bg-[#f7f9fc]' : 'border-amber-300 bg-amber-50'}`}>
            <div className="flex items-start gap-2.5">
              <span className="material-symbols-outlined text-[20px] text-amber-600">redeem</span>
              <div className="flex-1">
                <p className="text-sm font-semibold text-[#152d5a]">Covered by free checkout offer</p>
                <p className="mt-0.5 text-sm leading-relaxed text-[#4b6390]">
                  This pilot holds a free checkout credit, so the checkout flight (aircraft hire) is free.
                  Enter the readings and landings as normal, then choose how to handle the landing fees.
                </p>

                {!chargeDespiteCredit && (
                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Landing fees">
                    {([
                      {
                        key: 'free' as const,
                        title: 'Landing fees free too',
                        body: 'Settle everything. Invoice $0, nothing to pay.',
                        amount: '$0.00',
                      },
                      {
                        key: 'charge' as const,
                        title: 'Charge landing fees only',
                        body: 'Flight is free; the pilot pays the landing fees.',
                        amount: money(landingSubtotalCents),
                      },
                    ]).map((opt) => {
                      const selected = promoLandingMode === opt.key
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => {
                            setPromoLandingMode(opt.key)
                            // amounts change — drop any half-filled manual payment
                            setShowManualPaymentFields(false)
                            setManualAmount('')
                            setSubmissionConfirmation(null)
                          }}
                          disabled={isPending}
                          className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                            selected ? 'border-[#152d5a] bg-white shadow-sm ring-1 ring-[#152d5a]' : 'border-amber-200 bg-white/60 hover:border-amber-400'
                          }`}
                        >
                          <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${selected ? 'border-[#152d5a]' : 'border-slate-300'}`}>
                            {selected ? <span className="h-2 w-2 rounded-full bg-[#152d5a]" /> : null}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline justify-between gap-2">
                              <span className="text-sm font-semibold text-[#152d5a]">{opt.title}</span>
                              <span className="text-sm font-semibold tabular-nums text-[#152d5a]">{opt.amount}</span>
                            </span>
                            <span className="mt-0.5 block text-xs leading-relaxed text-[#4b6390]">{opt.body}</span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}

                <label className="mt-3 flex items-center gap-2 text-sm text-[#152d5a]">
                  <input
                    type="checkbox"
                    checked={chargeDespiteCredit}
                    onChange={(e) => setChargeDespiteCredit(e.target.checked)}
                    disabled={isPending}
                    className="h-4 w-4 rounded border-slate-300"
                  />
                  {blockTimePackage ? 'Charge normally or use block time instead (keeps the free checkout for later)' : 'Charge normally instead (keep the free checkout for later)'}
                </label>
              </div>
            </div>
          </div>
        )}

        {outcomeSupportsWaiver && (
          <div className="mt-4 rounded-xl border border-[#152d5a]/10 bg-[#f7f9fc] p-3.5 sm:p-4">
            <p className="text-sm font-medium text-[#152d5a] mb-3">Charge customer for this checkout?</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <button type="button" onClick={() => setPaymentWaived(false)} disabled={isPending} className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${!paymentWaived ? 'bg-[#152d5a] border border-[#152d5a] text-white' : 'bg-white border border-[#152d5a]/15 text-[#4b6390] hover:border-[#152d5a]/30'}`}>Yes, create payment request</button>
              <button type="button" onClick={() => setPaymentWaived(true)}  disabled={isPending} className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${paymentWaived  ? 'bg-amber-100 border border-amber-300 text-amber-800' : 'bg-white border border-[#152d5a]/15 text-[#4b6390] hover:border-[#152d5a]/30'}`}>No, waive payment</button>
            </div>
          </div>
        )}

        {paymentWaived && (
          <div className="mt-4 space-y-3">
            <div className="rounded-lg bg-amber-500/[0.06] border border-amber-500/20 px-3 py-3">
              <p className="text-sm text-amber-800 leading-relaxed">Payment will be waived. The checkout outcome will still write the complete aircraft readings into the aircraft ledger.</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-[#152d5a] mb-1.5">Waiver reason (optional)</label>
              <textarea
                value={waiverReason}
                onChange={e => setWaiverReason(e.target.value)}
                rows={3}
                placeholder="Optional — e.g. weather cancellation, aircraft unavailable, customer did not fly…"
                className="w-full bg-white border border-[#152d5a]/15 rounded-lg px-3 py-2.5 text-sm text-[#152d5a] placeholder:text-[#4b6390]/60 focus:outline-none focus:border-[#152d5a]/40 resize-none"
                disabled={isPending}
              />
            </div>
          </div>
        )}

        <div className="mt-5 space-y-4">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-widest text-[#4b6390] mb-3">Aircraft Readings</p>
            <div className="rounded-xl border border-[#152d5a]/10 bg-[#f7f9fc] p-3.5 sm:p-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {[
                  { field: 'vdo_total', label: 'VDO total' },
                  { field: 'air_switch_total', label: 'Airswitch total' },
                ].map(({ field, label }) => {
                  const value = readings[field as keyof TotalOnlyFormValues] ?? ''
                  const parsed = value.trim() ? Number(value) : null
                  const isInvalid = submitAttempted && (value.trim() === '' || parsed == null || Number.isNaN(parsed) || parsed < 0)
                  return (
                    <label key={field} className="block">
                      <span className="text-[11px] text-[#4b6390] block mb-1">{label}</span>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        value={value}
                        onChange={(e) => setReadings(prev => ({ ...prev, [field]: e.target.value }))}
                        className={`w-full bg-white border rounded-lg px-3 py-2.5 text-sm text-[#152d5a] placeholder:text-[#4b6390]/60 focus:outline-none ${
                          isInvalid ? 'border-rose-300 focus:border-rose-400' : 'border-[#152d5a]/15 focus:border-[#152d5a]/40'
                        }`}
                        disabled={isPending}
                      />
                    </label>
                  )
                })}
              </div>

              <label className="block">
                <span className="text-[11px] text-[#4b6390] block mb-1">Notes</span>
                <textarea
                  rows={3}
                  value={adminNote}
                  onChange={(e) => setAdminNote(e.target.value)}
                  className="w-full bg-white border border-[#152d5a]/15 rounded-lg px-3 py-2.5 text-sm text-[#152d5a] placeholder:text-[#4b6390]/60 focus:outline-none focus:border-[#152d5a]/40"
                  disabled={isPending}
                />
              </label>
            </div>
            {submitAttempted && readingsError && (
              <p className="mt-2 text-xs text-rose-700">{readingsError}</p>
            )}
          </div>

          <div className="mt-2 border-t border-gray-200 pt-4">
            <div className="rounded-xl border border-gray-200 bg-white">
              <div className="rounded-t-xl border-b border-gray-200 bg-gray-50 px-4 py-3.5 sm:px-5 sm:py-4">
                <p className="text-sm font-semibold text-gray-900">Finalise charges</p>
                <p className="mt-0.5 text-xs text-gray-500">Review and confirm billing before finalising the checkout.</p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2">
                <div className="relative z-10 px-3.5 py-4 sm:px-5 sm:py-5 md:border-r md:border-gray-200">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-gray-500">Hourly rate</label>
                    <div className="flex items-center rounded-lg border border-gray-200 bg-white px-3 py-2.5">
                      <span className="mr-1 text-sm text-gray-400">$</span>
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={hourlyRate}
                        onChange={e => setHourlyRate(e.target.value)}
                        className="w-full border-0 bg-transparent p-0 text-sm text-gray-900 focus:outline-none"
                        disabled={isPending}
                      />
                    </div>
                    <p className="mt-1.5 text-xs text-gray-400">
                      {deductActive
                        ? 'Only used if the block time runs out'
                        : 'Applied to VDO duration for hire cost'}
                    </p>
                  </div>

                  <div className="mt-5">
                    <div className="mb-1 flex items-center justify-between">
                      <p className="text-xs font-medium text-gray-900">Airport landings <span className="text-rose-500">*</span></p>
                      <button type="button" onClick={addLandingRow} disabled={isPending || airports.length === 0} className="inline-flex items-center gap-1 text-xs text-blue-600 disabled:opacity-40">
                        <span className="material-symbols-outlined text-[12px]">add</span>
                        Add airport
                      </button>
                    </div>
                    <p className="mb-2.5 text-xs text-gray-400">Fee per landing is pre-filled from the airport — change it if needed. Add each airport visited.</p>
                    <div>
                      {landingRows.map((row, index) => {
                        const rowError = landingRowErrors[index]
                        const count    = Number(row.landingCount)
                        const unitCents = parseLandingFeeInput(row.unitPrice)
                        const rowTotal = row.airportId && Number.isInteger(count) && count > 0 && unitCents != null ? unitCents * count : 0
                        return (
                          <div key={row.id} className="mb-2.5 rounded-lg border border-gray-100 bg-gray-50/70 p-2 sm:border-0 sm:bg-transparent sm:p-0 sm:mb-2">
                            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
                              <div className="min-w-0 flex-1">
                                <AirportSelect
                                  value={row.airportId}
                                  onChange={newId => handleLandingChange(row.id, 'airportId', newId)}
                                  options={airports}
                                  disabled={isPending}
                                  placeholder="Select airport..."
                                  className="w-full"
                                />
                              </div>
                              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 sm:flex-nowrap sm:justify-end">
                                <label className="flex min-w-[120px] flex-1 items-center gap-1 sm:flex-none" title="Fee per landing (pre-filled from the airport, editable)">
                                  <span className="text-[11px] text-gray-500 sm:hidden">Fee:</span>
                                  <span className="flex min-w-0 flex-1 items-center rounded-lg border border-gray-200 bg-white px-1.5 focus-within:border-[#152d5a]/40 sm:flex-none">
                                    <span className="text-xs text-gray-400">$</span>
                                    <input
                                      type="number"
                                      inputMode="decimal"
                                      min="0"
                                      max="1000"
                                      step="0.01"
                                      value={row.unitPrice}
                                      onChange={e => handleLandingChange(row.id, 'unitPrice', e.target.value)}
                                      disabled={isPending}
                                      aria-label="Fee per landing"
                                      className="w-full min-w-0 border-0 bg-transparent px-1 py-1.5 text-right text-xs sm:w-16 sm:text-sm text-gray-900 focus:outline-none"
                                    />
                                  </span>
                                </label>
                                <span className="hidden text-xs text-gray-400 sm:inline">×</span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <span className="text-[11px] text-gray-500 sm:hidden">Qty:</span>
                                  <input
                                    type="number"
                                    min="1"
                                    step="1"
                                    value={row.landingCount}
                                    onChange={e => handleLandingChange(row.id, 'landingCount', e.target.value)}
                                    disabled={isPending}
                                    className="w-12 rounded-lg border border-gray-200 bg-white px-1.5 py-1.5 text-center text-xs sm:text-sm text-gray-900 focus:outline-none focus:border-[#152d5a]/40"
                                  />
                                </div>
                                <div className="ml-auto flex shrink-0 items-center gap-2">
                                <div className="text-right text-xs sm:text-sm font-medium text-gray-700 tabular-nums min-w-[50px]">
                                  {rowTotal > 0 ? `$${(rowTotal / 100).toFixed(2)}` : '—'}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => removeLandingRow(row.id)}
                                  disabled={isPending || landingRows.length <= 1}
                                  className="flex h-7 w-7 sm:h-8 sm:w-8 flex-shrink-0 items-center justify-center rounded-full border border-gray-200 text-gray-400 hover:text-rose-600 hover:border-rose-300 disabled:opacity-40"
                                  title="Remove airport"
                                >
                                  <span className="material-symbols-outlined text-[13px] sm:text-[14px]">remove</span>
                                </button>
                                </div>
                              </div>
                            </div>
                            {rowError && <p className="mt-1 text-xs text-rose-700">{rowError}</p>}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                </div>

                <div className="bg-white px-3.5 py-4 sm:px-5 sm:py-5 md:sticky md:top-4">
                  <p className="mb-3 border-b border-gray-200 pb-2.5 text-[10px] font-semibold uppercase tracking-widest text-gray-400">Billing estimate</p>
                  <div className="flex items-baseline justify-between gap-2 py-1.5">
                    <span className="text-xs sm:text-sm text-gray-500">VDO total</span>
                    <span className="text-xs sm:text-sm font-medium text-gray-900 tabular-nums flex-shrink-0">{vdoReading != null ? `${vdoReading.toFixed(1)} h` : '—'}</span>
                  </div>
                  {deductActive && (
                    <div className="flex items-baseline justify-between gap-2 py-1.5">
                      <span className="text-xs sm:text-sm text-sky-700">Block time hours used</span>
                      <span className="text-xs sm:text-sm font-medium text-sky-700 tabular-nums flex-shrink-0">{vdoReading != null ? `${hoursFromPackage.toFixed(1)} h` : '—'}</span>
                    </div>
                  )}
                  <div className="flex items-baseline justify-between gap-2 py-1.5">
                    <span className="text-xs sm:text-sm text-gray-500">
                      Aircraft hire{deductActive && shortfallHours > 0 ? ` (${shortfallHours.toFixed(1)} h)` : ''}
                    </span>
                    <span className="text-xs sm:text-sm font-medium text-gray-900 tabular-nums flex-shrink-0">{validHourlyRate && vdoReading != null ? `$${(vdoBaseCents / 100).toFixed(2)}` : '—'}</span>
                  </div>
                  <div className="flex items-baseline justify-between gap-2 py-1.5">
                    <span className="text-xs sm:text-sm text-gray-500">Landing charges</span>
                    <span className="text-xs sm:text-sm font-medium text-gray-900 tabular-nums flex-shrink-0">${(landingSubtotalCents / 100).toFixed(2)}</span>
                  </div>
                  {discountCents > 0 && (
                    <div className="flex items-baseline justify-between gap-2 py-1.5">
                      <span className="text-xs sm:text-sm text-emerald-700">Discount{discountReason.trim() ? ` (${discountReason.trim()})` : ''}</span>
                      <span className="text-xs sm:text-sm font-medium text-emerald-700 tabular-nums flex-shrink-0">−{money(discountCents)}</span>
                    </div>
                  )}
                  {promoActive && (
                    <div className="flex items-baseline justify-between gap-2 py-1.5">
                      <span className="text-xs sm:text-sm text-amber-700">
                        free checkout offer{promoChargesLanding ? ' (flight)' : ' (flight + landings)'}
                      </span>
                      <span className="text-xs sm:text-sm font-medium text-amber-700 tabular-nums flex-shrink-0">−{money(promoDiscountCents)}</span>
                    </div>
                  )}
                  {customerCreditCents > 0 && creditApplicable > 0 && (
                    <div className="flex items-baseline justify-between gap-2 py-1.5">
                      <span className="text-xs sm:text-sm text-gray-500">Customer credit applied</span>
                      <span className="text-xs sm:text-sm font-medium text-emerald-700 tabular-nums flex-shrink-0">${(creditApplicable / 100).toFixed(2)}</span>
                    </div>
                  )}
                  <div className="my-2 border-t border-gray-200" />
                  <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg bg-blue-50 px-3 py-2.5">
                    <span className="text-xs sm:text-sm font-semibold text-blue-800">Estimated amount due</span>
                    <span className="text-sm sm:text-base font-semibold text-blue-800 tabular-nums flex-shrink-0">{!paymentWaived && validHourlyRate && vdoReading != null ? `$${(estimatedAmountDue / 100).toFixed(2)}` : '—'}</span>
                  </div>
                  <p className="mt-2 text-right text-[11px] text-gray-400">Final amount may vary based on airport selection.</p>
                </div>
              </div>

              {/* ── Pay flight time from block time (next to the billing, no scrolling) ── */}
              {blockTimePackage && blockTimeOffered && (
                <div className="border-t border-gray-200 px-3.5 py-4 sm:px-5">
                  <label className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 transition-colors ${deductBlockTime ? 'border-sky-400 bg-sky-50' : 'border-gray-200 bg-white hover:border-sky-300'}`}>
                    <input
                      type="checkbox"
                      checked={deductBlockTime}
                      onChange={(e) => {
                        setDeductBlockTime(e.target.checked)
                        // amounts change — drop any half-filled manual payment
                        setShowManualPaymentFields(false)
                        setManualAmount('')
                        setSubmissionConfirmation(null)
                      }}
                      disabled={isPending}
                      className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-[#152d5a]">
                        Use block time hours for this flight
                      </span>
                      <span className="mt-0.5 block text-sm leading-relaxed text-[#4b6390]">
                        {deductActive && vdoReading != null && vdoReading > 0
                          ? `${hoursFromPackage.toFixed(1)}h from ${blockTimePackage.packageName} (${packageHoursBefore.toFixed(1)}h → ${packageHoursAfter.toFixed(1)}h)` +
                            (shortfallHours > 0
                              ? ` · ${shortfallHours.toFixed(1)}h invoiced at the hourly rate, plus landing fees.`
                              : '. The customer only pays the landing fees.')
                          : vdoReading != null && vdoReading > 0
                          ? vdoReading > packageHoursBefore
                            ? `All ${packageHoursBefore.toFixed(1)}h left in ${blockTimePackage.packageName} will be used. The other ${(vdoReading - packageHoursBefore).toFixed(1)}h is charged at the hourly rate.`
                            : `${Math.min(vdoReading, packageHoursBefore).toFixed(1)}h will be taken from ${blockTimePackage.packageName} (${packageHoursBefore.toFixed(1)}h → ${Math.max(0, packageHoursBefore - vdoReading).toFixed(1)}h). The customer only pays the landing fees.`
                          : `The VDO hours will be taken from ${blockTimePackage.packageName} (${packageHoursBefore.toFixed(1)}h left). The customer only pays the landing fees.`}
                      </span>
                      {deductBlockTime && hasFreeCheckoutCredit ? (
                        <span className="mt-1 block text-xs leading-relaxed text-[#4b6390]">
                          The pilot&apos;s free checkout offer is not used and stays available for a later checkout.
                        </span>
                      ) : null}
                    </span>
                  </label>

                  {/* Split: how many hours from block time, the rest invoiced */}
                  {deductActive && vdoReading != null && vdoReading > 0 && (
                    <div className="mt-3 rounded-xl border border-sky-200 bg-white p-3.5">
                      <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
                        <label className="block">
                          <span className="text-[11px] font-semibold uppercase tracking-wide text-[#4b6390]">Hours from block time</span>
                          <span className="mt-0.5 block text-xs leading-snug text-emerald-700">
                            Deducted from the pilot&apos;s block time — the customer does not pay for these hours.
                          </span>
                          <span className={`mt-1 flex items-center rounded-lg border bg-white px-3 ${blockHoursError ? 'border-rose-300' : 'border-gray-200 focus-within:border-[#152d5a]/40'}`}>
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0.1"
                              max={maxBlockHours}
                              step="0.1"
                              value={blockHoursEdited ? blockHoursInput : String(maxBlockHours)}
                              onChange={(e) => {
                                setBlockHoursEdited(true)
                                setBlockHoursInput(e.target.value)
                                setShowManualPaymentFields(false)
                                setManualAmount('')
                                setSubmissionConfirmation(null)
                              }}
                              disabled={isPending}
                              aria-label="Hours from block time"
                              className="w-full min-w-0 border-0 bg-transparent py-2 text-sm font-semibold text-gray-900 focus:outline-none"
                            />
                            <span className="text-xs text-gray-400">h</span>
                          </span>
                          <span className="mt-1 block text-[11px] text-gray-500">
                            Up to {maxBlockHours.toFixed(1)}h ({vdoReading > packageHoursBefore ? 'package balance' : 'VDO total'})
                          </span>
                        </label>
                        <div>
                          <span className="text-[11px] font-semibold uppercase tracking-wide text-[#4b6390]">Hours invoiced</span>
                          <span className="mt-0.5 block text-xs leading-snug text-amber-700">
                            Added to the invoice at the hourly rate — the customer pays for these hours.
                          </span>
                          <p className="mt-1 rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-sm font-semibold tabular-nums text-gray-900">
                            {shortfallHours.toFixed(1)}h
                            {shortfallHours > 0 && validHourlyRate
                              ? <span className="font-normal text-gray-500"> × {money(Math.round(hourlyRateNum * 100))}/h = {money(vdoBaseCents)}</span>
                              : null}
                          </p>
                          <span className="mt-1 block text-[11px] text-gray-500">
                            {vdoReading.toFixed(1)}h flown − {hoursFromPackage.toFixed(1)}h block time
                          </span>
                        </div>
                      </div>
                      {blockHoursError ? (
                        <p className="mt-2 text-xs font-medium text-rose-700">{blockHoursError}</p>
                      ) : null}
                      {blockHoursEdited && hoursFromPackage !== maxBlockHours ? (
                        <button
                          type="button"
                          onClick={() => { setBlockHoursEdited(false); setBlockHoursInput(''); setManualAmount('') }}
                          disabled={isPending}
                          className="mt-2 text-xs font-semibold text-[#1a4fd6] hover:underline"
                        >
                          Use the maximum ({maxBlockHours.toFixed(1)}h) instead
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              )}

              {/* ── Discount (optional) — its own block, under the block time hours ── */}
              {validHourlyRate && vdoReading != null && (
                <div className="border-t border-gray-200 px-3.5 py-4 sm:px-5">
                  <div className={`rounded-xl border p-3.5 sm:p-4 ${discountCents > 0 ? 'border-emerald-300 bg-emerald-50/60' : 'border-gray-200 bg-white'}`}>
                    <p className="text-sm font-semibold text-[#152d5a]">
                      Discount <span className="font-normal text-gray-400">(optional)</span>
                    </p>
                    {discountAllowed ? (
                      <>
                        <p className="mb-2.5 mt-0.5 text-xs text-gray-500">
                          Taken off the invoice total. Shown to the customer on their invoice and booking page.
                        </p>
                        <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-[180px_minmax(0,1fr)]">
                          <label className={`flex items-center rounded-lg border bg-white px-3 ${discountError ? 'border-rose-300' : 'border-gray-200 focus-within:border-[#152d5a]/40'}`}>
                            <span className="shrink-0 whitespace-nowrap text-sm text-gray-400">−$</span>
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0"
                              step="0.01"
                              placeholder="0.00"
                              value={discountInput}
                              onChange={(e) => {
                                setDiscountInput(e.target.value)
                                // amounts change — drop any half-filled manual payment
                                setShowManualPaymentFields(false)
                                setManualAmount('')
                                setSubmissionConfirmation(null)
                              }}
                              disabled={isPending}
                              aria-label="Discount amount in dollars"
                              className="w-full min-w-0 border-0 bg-transparent px-1.5 py-2.5 text-sm text-gray-900 focus:outline-none"
                            />
                          </label>
                          <input
                            type="text"
                            maxLength={120}
                            placeholder="Reason (optional), e.g. loyalty discount"
                            value={discountReason}
                            onChange={(e) => setDiscountReason(e.target.value)}
                            disabled={isPending || discountCents === 0}
                            aria-label="Discount reason"
                            className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-[#152d5a]/40 focus:outline-none disabled:bg-gray-50"
                          />
                        </div>
                        {discountError ? (
                          <p className="mt-2 text-xs font-medium text-rose-700">{discountError}</p>
                        ) : discountCents > 0 ? (
                          <p className="mt-2 text-sm text-emerald-800">
                            Customer pays <span className="font-semibold tabular-nums">{money(Math.max(finalAmountCents - creditApplicable, 0))}</span> instead of{' '}
                            <span className="tabular-nums line-through decoration-emerald-800/50">
                              {money(Math.max(totalBeforeDiscount - Math.min(customerCreditCents, totalBeforeDiscount), 0))}
                            </span>.
                          </p>
                        ) : null}
                        {hasFreeCheckoutCredit && discountCents > 0 ? (
                          <p className="mt-1 text-xs text-gray-500">The pilot&apos;s free checkout offer stays available for a later checkout.</p>
                        ) : null}
                      </>
                    ) : (
                      <p className="mt-0.5 text-xs text-gray-500">
                        {paymentWaived
                          ? 'Not needed — payment is waived.'
                          : 'Not available with the free checkout offer. Tick the "Charge normally" box above to give a discount.'}
                      </p>
                    )}
                  </div>
                </div>
              )}

              {/* ── What happens when you submit ── */}
              {validHourlyRate && vdoReading != null && hasValidLandingRow && !hasIncompleteLandingRows && (
                <div className="border-t border-gray-200 px-3.5 py-4 sm:px-5">
                  <div className="rounded-xl border border-[#152d5a]/15 bg-[#f7f9fc] p-3.5 sm:p-4">
                    <p className="text-[11px] font-bold uppercase tracking-widest text-[#4b6390]">What happens when you submit</p>
                    <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-[#152d5a]">
                      {paymentWaived ? (
                        <li>• Payment is waived — no invoice is charged and the outcome takes effect straight away.</li>
                      ) : (
                        <>
                          {deductActive ? (
                            <li>
                              • <span className="font-semibold">{hoursFromPackage.toFixed(1)}h</span> of block time used from {blockTimePackage?.packageName ?? 'the package'}{' '}
                              (<span className="tabular-nums">{packageHoursBefore.toFixed(1)}h → {packageHoursAfter.toFixed(1)}h left</span>). No aircraft hire for these hours.
                            </li>
                          ) : promoActive ? (
                            <li>• The checkout flight is covered by the free checkout offer.</li>
                          ) : (
                            <li>
                              • Aircraft hire: {vdoReading.toFixed(1)}h × {money(Math.round(hourlyRateNum * 100))}/h ={' '}
                              <span className="font-semibold tabular-nums">{money(vdoBaseCents)}</span>
                            </li>
                          )}
                          {deductActive && shortfallHours > 0 ? (
                            <li>
                              • <span className="font-semibold">{shortfallHours.toFixed(1)}h</span> invoiced as aircraft hire:{' '}
                              {shortfallHours.toFixed(1)}h × {money(Math.round(hourlyRateNum * 100))}/h ={' '}
                              <span className="font-semibold tabular-nums">{money(vdoBaseCents)}</span>
                            </li>
                          ) : null}
                          <li>
                            • Landing fees{promoActive && !promoChargesLanding ? ' (covered by the free checkout)' : ''}:{' '}
                            {validLandingCharges
                              .map((row) => {
                                const ap = airports.find((a) => a.id === row.airportId)
                                return `${ap?.icao_code ?? 'Airport'} ${row.landingCount} × ${money(row.unitAmountCents)}`
                              })
                              .join(' + ')}{' '}
                            = <span className="font-semibold tabular-nums">{money(landingSubtotalCents)}</span>
                          </li>
                          {discountCents > 0 ? (
                            <li className="text-emerald-800">
                              • Discount: <span className="font-semibold tabular-nums">−{money(discountCents)}</span>
                              {discountReason.trim() ? ` (${discountReason.trim()})` : ''} — shown on the customer&apos;s invoice.
                            </li>
                          ) : null}
                          {creditApplicable > 0 ? (
                            <li>• {money(creditApplicable)} of the customer&apos;s account credit is used.</li>
                          ) : null}
                          <li className="pt-1 font-semibold">
                            {estimatedAmountDue > 0
                              ? `• Invoice sent to the customer: ${money(estimatedAmountDue)}${landingOnlyInvoice ? ' (landing fees only)' : ''}. Use "Already Paid" below if they have paid in person.`
                              : '• Nothing left to pay — the checkout completes and the outcome takes effect straight away.'}
                          </li>
                        </>
                      )}
                    </ul>
                  </div>
                </div>
              )}

              {!paymentWaived && showManualPaymentFields && (
                <div className="mt-4 rounded-xl border border-[#152d5a]/10 bg-white p-4 space-y-3">
                  <p className="text-base font-semibold text-[#152d5a]">Payment</p>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <label className="block">
                      <span className="mb-1.5 block text-[11px] text-[#4b6390]">Payment method</span>
                      <select
                        value={manualPaymentMethod}
                        onChange={(e) => setManualPaymentMethod(e.target.value as ManualPaymentMethod)}
                        className="w-full bg-white border border-[#152d5a]/15 rounded-lg px-3 py-2.5 text-sm text-[#152d5a] focus:outline-none focus:border-[#152d5a]/40"
                      >
                        <option value="cash">Cash</option>
                        <option value="card_in_person">Card (in person)</option>
                        <option value="bank_transfer">Bank transfer</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="mb-1.5 block text-[11px] text-[#4b6390]">Amount</span>
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={manualAmount || (estimatedAmountDue / 100).toFixed(2)}
                        onChange={(e) => setManualAmount(e.target.value)}
                        className="w-full bg-white border border-[#152d5a]/15 rounded-lg px-3 py-2.5 text-sm text-[#152d5a] focus:outline-none focus:border-[#152d5a]/40"
                      />
                    </label>
                    <label className="block md:col-span-1">
                      <span className="mb-1.5 block text-[11px] text-[#4b6390]">Note (optional)</span>
                      <input
                        type="text"
                        value={manualPaymentNote}
                        onChange={(e) => setManualPaymentNote(e.target.value)}
                        className="w-full bg-white border border-[#152d5a]/15 rounded-lg px-3 py-2.5 text-sm text-[#152d5a] focus:outline-none focus:border-[#152d5a]/40"
                      />
                    </label>
                  </div>
                </div>
              )}

              {error && (
                <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>
              )}

              <div className="rounded-b-xl border-t border-gray-200 bg-white px-3.5 py-3 sm:px-5 sm:py-4">
                {submissionConfirmation ? (
                  <div className="rounded-xl border border-[#152d5a]/10 bg-[#f7f9fc] p-3.5 sm:p-4">
                    <p className="text-sm font-semibold text-[#152d5a]">
                      {submissionConfirmation === 'promo_free'
                        ? 'Settle this checkout with the free checkout offer?'
                        : submissionConfirmation === 'send_invoice'
                        ? (landingOnlyInvoice ? 'Send landing fee invoice to customer?' : 'Send invoice to customer?')
                        : (landingOnlyInvoice ? 'Mark landing fees as already paid?' : 'Mark payment as already received?')}
                    </p>
                    <p className="mt-1 text-xs sm:text-sm text-[#4b6390] leading-relaxed">
                      {submissionConfirmation === 'promo_free'
                        ? 'The checkout flight and landing fees are covered by the pilot’s free checkout offer. The invoice is created at $0, the booking is completed and the outcome takes effect straight away. Nothing is charged and any account credit is left untouched.'
                        : deductActive
                        ? `${hoursFromPackage.toFixed(1)}h will be deducted from the pilot’s block-time package (${packageHoursBefore.toFixed(1)}h → ${packageHoursAfter.toFixed(1)}h). This cannot be undone from this screen. ` +
                          (estimatedAmountDue === 0
                            ? 'Nothing is left to pay, so the checkout is completed straight away.'
                            : submissionConfirmation === 'send_invoice'
                            ? `The customer is asked to pay ${money(estimatedAmountDue)} from their booking page.`
                            : `${money(estimatedAmountDue)} is recorded as already received. No invoice email is sent.`)
                        : submissionConfirmation === 'send_invoice'
                        ? (promoChargesLanding
                          ? `The checkout flight is free (free checkout offer). The customer is asked to pay only the landing fees of ${money(estimatedAmountDue)} from their booking page.`
                          : 'This will finalise the checkout outcome and send a payment request to the customer. The booking will move to awaiting payment. Customer will need to log in and pay before their booking is confirmed.')
                        : (promoChargesLanding
                          ? `The checkout flight is free (free checkout offer) and the landing fees of ${money(estimatedAmountDue)} are recorded as already received. No invoice email is sent.`
                          : 'This will finalise the checkout outcome and mark the booking as fully paid. No invoice will be sent to the customer. Use this only if payment was already received (cash, bank transfer, or in person).')}
                    </p>
                    <div className="mt-4 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 sm:gap-3">
                      <button
                        type="button"
                        onClick={() => { setSubmissionConfirmation(null); setShowManualPaymentFields(false) }}
                        disabled={isPending}
                        className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-medium text-[#4b6390] hover:bg-gray-50 hover:text-[#152d5a] disabled:opacity-50 text-center"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={
                          submissionConfirmation === 'promo_free'
                            ? executePromoFree
                            : submissionConfirmation === 'send_invoice'
                            ? executeSaveAndSendInvoice
                            : executeMarkPaidAction
                        }
                        disabled={isPending}
                        className={`rounded-xl px-4 py-2.5 sm:py-3 text-sm font-medium transition-colors disabled:opacity-50 text-center ${
                          submissionConfirmation === 'promo_free'
                            ? 'bg-[#ffcf5c] text-[#0f2547] hover:bg-[#ffc23a] font-semibold'
                            : submissionConfirmation === 'send_invoice'
                            ? 'bg-blue-600 hover:bg-blue-700 text-white'
                            : 'bg-green-600 hover:bg-green-700 text-white'
                        }`}
                      >
                        <LoadingButtonContent loading={isPending} loadingLabel="Saving…">
                          {submissionConfirmation === 'promo_free'
                            ? 'Yes, settle with free checkout ($0)'
                            : submissionConfirmation === 'send_invoice'
                            ? 'Yes, send invoice — customer will pay'
                            : 'Yes, mark as paid — no invoice'}
                        </LoadingButtonContent>
                      </button>
                    </div>
                  </div>
                ) : promoActive && !promoChargesLanding ? (
                  <button
                    type="button"
                    onClick={() => setSubmissionConfirmation('promo_free')}
                    disabled={isPending}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#ffcf5c] px-4 py-3 text-sm font-semibold text-[#0f2547] transition-colors hover:bg-[#ffc23a] disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[18px]">redeem</span>
                    <LoadingButtonContent loading={isPending} loadingLabel="Saving…">
                      Settle with free checkout offer ($0)
                    </LoadingButtonContent>
                  </button>
                ) : (promoChargesLanding || deductActive || discountCents > 0) && validHourlyRate && vdoReading != null && estimatedAmountDue === 0 ? (
                  // Block time / discount / account credit cover everything — nothing left to collect.
                  <button
                    type="button"
                    onClick={handleSaveAndSendInvoice}
                    disabled={isPending}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#152d5a] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#102243] disabled:opacity-50"
                  >
                    <LoadingButtonContent loading={isPending} loadingLabel="Saving…">
                      {deductActive || discountCents > 0
                        ? 'Complete checkout (nothing left to pay)'
                        : 'Complete checkout (landing fees paid from account credit)'}
                    </LoadingButtonContent>
                  </button>
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={handleSaveAndSendInvoice}
                      disabled={isPending}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                    >
                      <LoadingButtonContent loading={isPending} loadingLabel="Saving…">
                        {landingOnlyInvoice
                          ? `Send Landing Fee Invoice (${money(estimatedAmountDue)})`
                          : deductActive
                          ? `Send Invoice (${money(estimatedAmountDue)})`
                          : 'Send Invoice (customer pays later)'}
                      </LoadingButtonContent>
                    </button>
                    <button
                      type="button"
                      onClick={handleMarkPaidAction}
                      disabled={isPending || paymentWaived}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-green-700 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-green-800 disabled:opacity-50"
                    >
                      <LoadingButtonContent loading={isPending} loadingLabel="Saving…">
                        {showManualPaymentFields
                          ? 'Confirm and Complete'
                          : landingOnlyInvoice
                          ? 'Landing Fees Already Paid (settle now)'
                          : 'Mark as Already Paid (settle now)'}
                      </LoadingButtonContent>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
