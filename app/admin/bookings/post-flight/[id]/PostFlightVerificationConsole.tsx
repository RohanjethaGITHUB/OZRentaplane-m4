'use client'

import { useState, useRef, useEffect } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Mail, Phone, Plus, Trash2, CheckCircle2 } from 'lucide-react'
import DocumentViewerModal, { type DocumentFile } from '@/components/ui/DocumentViewerModal'
import { LoadingButtonContent } from '@/components/ui/Spinner'
import { formatDateTime } from '@/lib/formatDateTime'
import { approvePostFlightReview, requestPostFlightClarification, uploadAdminRefundReceipt, saveActualHoursRefundDecision } from '@/app/actions/admin-booking'
import { CLARIFICATION_CATEGORY_LABELS, type ClarificationCategory, type ActualHoursRefundRequestPayload } from '@/lib/supabase/booking-types'
import { calculateBookingDays } from '@/lib/booking/standard-booking-billing'
import AirportSelect from '@/components/ui/AirportSelect'

const CATEGORY_ICONS: Record<string, string> = {
  missing_evidence: 'photo_camera',
  unreadable_image: 'image_not_supported',
  meter_reading_mismatch: 'speed',
  missing_field_values: 'edit_note',
  fuel_or_oil_detail_unclear: 'local_gas_station',
  landings_unclear: 'flight_land',
  other: 'help_outline',
}

export type EvidenceAttachment = {
  id: string
  file_name: string
  signedUrl: string
  file_size?: number | null
  created_at?: string
}

export type LandingRowItem = {
  airportId: string
  airportName?: string
  icaoCode?: string
  landingCount: number
  rateCents: number
  totalCents: number
}

export type AvailableAirport = {
  id: string
  icao_code: string
  name: string
  default_landing_fee_cents?: number
}

export type BlockTimeBookingDetails = {
  packageId: string
  packageName: string
  hoursBefore: number
  hoursDeducted: number
  hoursRemaining: number
  overageHours: number
  overageAmountCents: number
  hoursPurchased?: number
  /** Promotion extras on the purchase (from a campaign). */
  bonusHours?: number
  promotionName?: string | null
  freeCheckoutIncluded?: boolean
}

type Props = {
  flightRecordId: string
  bookingId: string
  customerId: string
  bookingRef: string
  customerName: string
  customerEmail: string
  customerPhone: string
  picArn?: string | null
  flightDate: string
  scheduledStartStr: string
  scheduledEndStr: string
  scheduledStartISO?: string | null
  scheduledEndISO?: string | null
  customerNotes?: string | null
  aircraftReg: string
  aircraftType: string
  currentStatus: string
  // Meters
  vdoStart?: number | null
  vdoStop?: number | null
  vdoTotal?: number | null
  vdoBaseline?: number | null
  airSwitchStart?: number | null
  airSwitchStop?: number | null
  airSwitchTotal?: number | null
  airSwitchBaseline?: number | null
  hourlyRate: number
  standardHourlyRate?: number
  // Landings & Airports
  availableAirports?: AvailableAirport[]
  landingItems: LandingRowItem[]
  // Invoices & Charges
  flightChargeCents: number
  landingSubtotalCents: number
  creditAppliedCents: number
  subtotalCents: number
  gstCents: number
  totalAmountCents: number
  invoiceNumber?: string | null
  // Payment Proof
  paymentMethod: string
  stripePaymentIntentId?: string | null
  bankReference?: string | null
  bankReceiptSignedUrl?: string | null
  bankReceiptFilename?: string | null
  bankSubmittedAt?: string | null
  // Attachments
  evidenceAttachments: EvidenceAttachment[]
  // Clarification
  clarificationCategory?: string | null
  clarificationMessage?: string | null
  // Multi-day & Upfront Paid
  bookingSlotHours?: number
  upfrontPaidCents?: number
  hasBankTransfer?: boolean
  hasStripePayment?: boolean
  isSplitPayment?: boolean
  bankTransferPaidCents?: number
  cardPaidCents?: number
  stripeGrossChargedCents?: number
  // Block Time
  blockTimeDetails?: BlockTimeBookingDetails | null
  // Actual Hours Refund Request
  actualHoursRefundRequest?: ActualHoursRefundRequestPayload | null
}

const CATEGORIES = Object.entries(CLARIFICATION_CATEGORY_LABELS) as [ClarificationCategory, string][]

export default function PostFlightVerificationConsole({
  flightRecordId,
  bookingId,
  customerId,
  bookingRef,
  customerName,
  customerEmail,
  customerPhone,
  picArn,
  flightDate,
  scheduledStartStr,
  scheduledEndStr,
  scheduledStartISO,
  scheduledEndISO,
  bookingSlotHours,
  upfrontPaidCents,
  hasBankTransfer = false,
  hasStripePayment = false,
  isSplitPayment = false,
  bankTransferPaidCents = 0,
  cardPaidCents = 0,
  stripeGrossChargedCents = 0,
  customerNotes,
  aircraftReg,
  aircraftType,
  currentStatus,
  vdoStart,
  vdoStop,
  vdoTotal,
  vdoBaseline,
  airSwitchStart,
  airSwitchStop,
  airSwitchTotal,
  airSwitchBaseline,
  hourlyRate,
  standardHourlyRate,
  availableAirports = [],
  landingItems,
  creditAppliedCents,
  invoiceNumber,
  paymentMethod,
  stripePaymentIntentId,
  bankReference,
  bankReceiptSignedUrl,
  bankReceiptFilename,
  bankSubmittedAt,
  evidenceAttachments,
  clarificationCategory,
  clarificationMessage,
  blockTimeDetails = null,
  actualHoursRefundRequest = null,
}: Props) {
  const router = useRouter()
  const [evidenceViewerOpen, setEvidenceViewerOpen] = useState(false)
  const [bankReceiptViewerOpen, setBankReceiptViewerOpen] = useState(false)
  const [bankReceiptPreviewFailed, setBankReceiptPreviewFailed] = useState(false)
  const [activeDecision, setActiveDecision] = useState<'approve' | 'clarify'>('approve')
  const [approvalMode, setApprovalMode] = useState<'standard' | 'correction'>('standard')
  const [correctionReason, setCorrectionReason] = useState('')
  const [overrideConfirmed, setOverrideConfirmed] = useState(false)

  // Multi-day booking minimum policy calculations (computed early for default state)
  const bookingDays = calculateBookingDays({
    scheduledStart: scheduledStartISO || scheduledStartStr,
    scheduledEnd: scheduledEndISO || scheduledEndStr,
    bookingSlotHours,
  })
  const minimumVdoHours = bookingDays * 4
  const isMultiDayBooking = bookingDays > 0

  // Interactive Meter & Landing Editing state (Always directly editable)
  // Per business rule, on multi-day rentals where flight hours are below policy minimum,
  // enforce minimum hours (e.g. 12.0h) is selected by default on load.
  const [editedVdoTotal, setEditedVdoTotal] = useState<string>(() => {
    if (vdoTotal != null && isMultiDayBooking && Number(vdoTotal) < minimumVdoHours) {
      return minimumVdoHours.toFixed(1)
    }
    return vdoTotal != null ? String(vdoTotal) : ''
  })
  const [editedAirSwitchTotal, setEditedAirSwitchTotal] = useState<string>(
    airSwitchTotal != null ? String(airSwitchTotal) : ''
  )
  const [editedLandings, setEditedLandings] = useState<
    Array<{ airportId: string; landingCount: string | number }>
  >(
    landingItems.length > 0
      ? landingItems.map((item) => ({
          airportId: item.airportId,
          landingCount: item.landingCount,
        }))
      : availableAirports.length > 0
      ? [{ airportId: availableAirports[0].id, landingCount: 1 }]
      : []
  )

  // Actual Hours Refund Review state
  const [refundDecision, setRefundDecision] = useState<'accepted' | 'declined' | null>(() => {
    if (actualHoursRefundRequest?.status === 'accepted') return 'accepted'
    if (actualHoursRefundRequest?.status === 'declined') return 'declined'
    return null
  })
  const [refundAmount, setRefundAmount] = useState<string>(() => {
    if (actualHoursRefundRequest?.refund_amount_cents != null) {
      return (actualHoursRefundRequest.refund_amount_cents / 100).toFixed(2)
    }
    if (actualHoursRefundRequest?.difference_amount_cents != null) {
      return (actualHoursRefundRequest.difference_amount_cents / 100).toFixed(2)
    }
    return ''
  })
  const [refundReference, setRefundReference] = useState<string>(
    actualHoursRefundRequest?.refund_reference || ''
  )
  const [refundAdminNotes, setRefundAdminNotes] = useState<string>(
    actualHoursRefundRequest?.admin_notes || ''
  )

  // Optional Refund Payment Receipt Upload
  const [refundReceiptFile, setRefundReceiptFile] = useState<File | null>(null)
  const [refundReceiptPreview, setRefundReceiptPreview] = useState<string | null>(null)
  const refundReceiptInputRef = useRef<HTMLInputElement>(null)
  const [deferRefundDecision, setDeferRefundDecision] = useState(false)
  const [isSavingRefundOnly, setIsSavingRefundOnly] = useState(false)

  // Collapse toggle for Admin Review Decision Card
  const [isReviewDecisionCollapsed, setIsReviewDecisionCollapsed] = useState(false)

  // Collapse toggle for Customer Refund Request Card
  const [isRefundRequestCollapsed, setIsRefundRequestCollapsed] = useState(false)

  // Clarification form state
  const [clarifyCategory, setClarifyCategory] = useState<ClarificationCategory | ''>('')
  const [clarifyMessage, setClarifyMessage] = useState('')
  const [categoryDropdownOpen, setCategoryDropdownOpen] = useState(false)
  const categoryDropdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(event.target as Node)) {
        setCategoryDropdownOpen(false)
      }
    }
    if (categoryDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [categoryDropdownOpen])

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  const isAwaitingCustomer = currentStatus === 'needs_clarification'
  const isSettled = currentStatus === 'approved' || currentStatus === 'approved_with_correction'

  // Live calculation based on current editable values
  const currentVdoNum = editedVdoTotal ? Number(editedVdoTotal) : (vdoTotal ?? 0)
  const currentAirSwitchNum = editedAirSwitchTotal ? Number(editedAirSwitchTotal) : (airSwitchTotal ?? null)

  const isBelowMinimum = isMultiDayBooking && currentVdoNum < minimumVdoHours
  const effectiveUpfrontPaidCents = upfrontPaidCents ?? 0

  const calculatedLandings = editedLandings
    .map((el) => {
      const apt = availableAirports.find((a) => a.id === el.airportId)
      const existing = landingItems.find((l) => l.airportId === el.airportId)
      const count = Number(el.landingCount) || 0
      const rateCents = apt?.default_landing_fee_cents ?? existing?.rateCents ?? 2895
      return {
        airportId: el.airportId,
        icaoCode: apt?.icao_code ?? existing?.icaoCode ?? 'YSBK',
        airportName: apt?.name ?? existing?.airportName ?? 'Airport',
        landingCount: count,
        rateCents,
        totalCents: count * rateCents,
      }
    })
    .filter((cl) => cl.landingCount > 0)

  const isBlockTime = Boolean(blockTimeDetails)
  const initialPackageHours = blockTimeDetails
    ? (blockTimeDetails.hoursBefore > 0
        ? blockTimeDetails.hoursBefore
        : (blockTimeDetails.hoursDeducted + blockTimeDetails.hoursRemaining))
    : 0

  const effectiveStandardRate = standardHourlyRate && standardHourlyRate >= 290 ? standardHourlyRate : 330
  const formattedStandardHourlyRate = `$${effectiveStandardRate.toFixed(2)} AUD/hr`

  const blockHoursDeducted = isBlockTime
    ? Math.min(currentVdoNum, initialPackageHours)
    : 0
  const blockHoursRemainingAfter = isBlockTime
    ? Math.max(0, Math.round((initialPackageHours - blockHoursDeducted) * 10) / 10)
    : 0
  const blockOverageHours = isBlockTime
    ? Math.max(0, Math.round((currentVdoNum - initialPackageHours) * 10) / 10)
    : 0
  const blockOverageAmountCents = isBlockTime
    ? Math.round(blockOverageHours * effectiveStandardRate * 100)
    : 0

  const currentFlightChargeCents = isBlockTime
    ? blockOverageAmountCents
    : Math.round(currentVdoNum * hourlyRate * 100)
  const currentLandingSubtotalCents = calculatedLandings.reduce((sum, item) => sum + item.totalCents, 0)
  const currentSubtotalCents = currentFlightChargeCents + currentLandingSubtotalCents - creditAppliedCents
  const currentTotalAmountCents = Math.max(0, currentSubtotalCents)

  const remainingBalanceCents = Math.max(0, currentTotalAmountCents - effectiveUpfrontPaidCents)
  const formattedDifference = (remainingBalanceCents / 100).toLocaleString('en-AU', {
    style: 'currency',
    currency: 'AUD',
  })

  const isModifiedFromInitial =
    (vdoTotal != null && Number(editedVdoTotal) !== vdoTotal) ||
    (airSwitchTotal != null && Number(editedAirSwitchTotal) !== airSwitchTotal) ||
    editedLandings.length !== landingItems.length

  const evidenceFiles: DocumentFile[] = evidenceAttachments.map((att) => ({
    url: att.signedUrl,
    name: att.file_name,
  }))

  const receiptFiles: DocumentFile[] = bankReceiptSignedUrl
    ? [
        {
          url: bankReceiptSignedUrl,
          name: bankReceiptFilename || 'Bank_Transfer_Receipt',
        },
      ]
    : []

  // Receipts can be PDFs, which cannot be shown in an <img>, so those get an icon instead.
  const isBankReceiptPdf = /\.pdf(?:[?#]|$)/i.test(bankReceiptSignedUrl ?? '')
  const bankReceiptThumbnail = bankReceiptSignedUrl ? (
    <div>
      <p className="text-[10px] uppercase font-bold text-slate-400 mb-2">Bank Transfer Receipt</p>
      <button
        type="button"
        onClick={() => setBankReceiptViewerOpen(true)}
        className="group relative flex max-w-full items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50/60 hover:border-blue-300 p-2 text-left transition-all"
      >
        <div className="h-10 w-10 overflow-hidden rounded-lg bg-slate-200 flex-shrink-0 flex items-center justify-center">
          {isBankReceiptPdf || bankReceiptPreviewFailed ? (
            <span className="material-symbols-outlined text-xl text-slate-500">
              {isBankReceiptPdf ? 'picture_as_pdf' : 'description'}
            </span>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={bankReceiptSignedUrl}
              alt="Bank transfer receipt"
              onError={() => setBankReceiptPreviewFailed(true)}
              className="h-full w-full object-cover group-hover:scale-105 transition-transform"
            />
          )}
        </div>
        <div className="min-w-0 pr-2">
          <p className="text-xs font-semibold text-slate-800 truncate max-w-[180px]">
            {bankReceiptFilename || 'Transfer receipt'}
          </p>
          <p className="text-[10px] text-slate-400">
            {isBankReceiptPdf ? 'Click to open PDF' : 'Click to enlarge'}
          </p>
        </div>
      </button>
    </div>
  ) : null

  const formattedHourlyRate = hourlyRate.toLocaleString('en-AU', {
    style: 'currency',
    currency: 'AUD',
  })

  const formattedTotal = (currentTotalAmountCents / 100).toLocaleString('en-AU', {
    style: 'currency',
    currency: 'AUD',
  })

  function handleAddLandingRow() {
    const defaultApt = availableAirports[0]?.id || ''
    setEditedLandings((prev) => [...prev, { airportId: defaultApt, landingCount: 1 }])
  }

  function handleRemoveLandingRow(idx: number) {
    setEditedLandings((prev) => prev.filter((_, i) => i !== idx))
  }

  function handleUpdateLandingAirport(idx: number, airportId: string) {
    setEditedLandings((prev) => {
      const copy = [...prev]
      copy[idx] = { ...copy[idx], airportId }
      return copy
    })
  }

  function handleUpdateLandingCount(idx: number, landingCount: string) {
    setEditedLandings((prev) => {
      const copy = [...prev]
      copy[idx] = { ...copy[idx], landingCount }
      return copy
    })
  }

  async function handleApprove(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setSuccess(null)

    // User requirement: If customer submitted a refund request, admin must choose an option (Yes or No) or check defer box before settling
    if (actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision) {
      setError('Please choose whether to accept or decline the customer refund request, or check the box to settle now and decide on refund later.')
      setLoading(false)
      return
    }

    const isCorrection = approvalMode === 'correction' || isModifiedFromInitial || isAwaitingCustomer || overrideConfirmed

    if (isCorrection && approvalMode === 'correction' && !correctionReason.trim() && !isAwaitingCustomer && !overrideConfirmed) {
      setError('A correction reason is required when approving with correction override.')
      setLoading(false)
      return
    }

    try {
      let uploadedReceiptPath: string | null = actualHoursRefundRequest?.refund_receipt_path || null

      if (refundDecision === 'accepted' && refundReceiptFile) {
        try {
          const fd = new FormData()
          fd.append('file', refundReceiptFile)
          fd.append('bookingId', bookingId)
          const res = await uploadAdminRefundReceipt(fd)
          uploadedReceiptPath = res.storagePath
        } catch (uploadErr) {
          console.error('[handleApprove] uploadAdminRefundReceipt failed:', uploadErr)
          setError(uploadErr instanceof Error ? uploadErr.message : 'Failed to upload refund payment receipt.')
          setLoading(false)
          return
        }
      }

      const refundReviewPayload = (refundDecision !== null)
        ? {
            status: refundDecision,
            refund_amount_cents: refundDecision === 'accepted' ? Math.round(Number(refundAmount || 0) * 100) : 0,
            refund_reference: refundDecision === 'accepted' ? refundReference.trim() || null : null,
            refund_receipt_path: uploadedReceiptPath,
            admin_notes: refundAdminNotes.trim() || null,
          }
        : null

      await approvePostFlightReview({
        flight_record_id: flightRecordId,
        with_correction: isCorrection,
        correction_reason:
          correctionReason.trim() ||
          (overrideConfirmed
            ? 'Admin override settlement (settled immediately with verified payment).'
            : isModifiedFromInitial
            ? 'Admin verified and adjusted flight meter / landing values.'
            : isAwaitingCustomer
            ? 'Admin override settlement (customer settled via direct transfer or phone).'
            : null),
        allow_override: isAwaitingCustomer || overrideConfirmed,
        vdo_total: currentVdoNum,
        air_switch_total: currentAirSwitchNum ?? undefined,
        landing_rows: editedLandings.map((l) => ({ airport_id: l.airportId, landing_count: l.landingCount })),
        actual_hours_refund_review: refundReviewPayload,
      })
      setSuccess('Post-flight readings, invoice settlement, and payment verified successfully.')
      setLoading(false)
      router.refresh()
    } catch (err: unknown) {
      console.error(err)
      setError(err instanceof Error ? err.message.replace(/^VALIDATION: /, '') : 'Failed to approve review.')
      setLoading(false)
    }
  }

  async function handleSaveRefundDecisionOnly() {
    if (refundDecision === null) {
      setError('Please select whether to accept or decline the customer refund request.')
      return
    }
    setIsSavingRefundOnly(true)
    setError(null)
    setSuccess(null)

    try {
      let uploadedReceiptPath: string | null = actualHoursRefundRequest?.refund_receipt_path || null

      if (refundDecision === 'accepted' && refundReceiptFile) {
        try {
          const fd = new FormData()
          fd.append('file', refundReceiptFile)
          fd.append('bookingId', bookingId)
          const res = await uploadAdminRefundReceipt(fd)
          uploadedReceiptPath = res.storagePath
        } catch (uploadErr) {
          console.error('[handleSaveRefundDecisionOnly] uploadAdminRefundReceipt failed:', uploadErr)
          setError(uploadErr instanceof Error ? uploadErr.message : 'Failed to upload refund payment receipt.')
          setIsSavingRefundOnly(false)
          return
        }
      }

      const refundReviewPayload = {
        status: refundDecision,
        refund_amount_cents: refundDecision === 'accepted' ? Math.round(Number(refundAmount || 0) * 100) : 0,
        refund_reference: refundDecision === 'accepted' ? refundReference.trim() || null : null,
        refund_receipt_path: uploadedReceiptPath,
        admin_notes: refundAdminNotes.trim() || null,
      }

      await saveActualHoursRefundDecision({
        booking_id: bookingId,
        flight_record_id: flightRecordId,
        review: refundReviewPayload,
      })

      setSuccess(
        refundDecision === 'accepted'
          ? `Customer refund of $${refundAmount} recorded successfully.`
          : 'Refund request declined. Multi-day rental minimum policy maintained.'
      )
      setIsSavingRefundOnly(false)
      router.refresh()
    } catch (err: unknown) {
      console.error(err)
      setError(err instanceof Error ? err.message.replace(/^VALIDATION: /, '') : 'Failed to save refund decision.')
      setIsSavingRefundOnly(false)
    }
  }

  async function handleEnforceAndRequestPayment(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setSuccess(null)

    const defaultMsg =
      isMultiDayBooking && currentVdoNum === minimumVdoHours
        ? `Under our multi-day booking policy (4h/day minimum), this ${bookingDays}-day rental requires a minimum of ${minimumVdoHours.toFixed(
            1
          )} VDO flight hours. Your flight record has been updated to ${minimumVdoHours.toFixed(
            1
          )} hours (${formattedTotal}). As $${(effectiveUpfrontPaidCents / 100).toFixed(
            2
          )} was paid upfront, the remaining balance of ${formattedDifference} is now due. Please settle via the pilot portal or direct bank transfer.`
        : `Your flight record has been updated to ${currentVdoNum.toFixed(1)} VDO flight hours (${formattedTotal}). As $${(effectiveUpfrontPaidCents / 100).toFixed(
            2
          )} was paid upfront, the remaining balance of ${formattedDifference} is now due. Please settle via the pilot portal or direct bank transfer.`

    const finalMsg = correctionReason.trim()
      ? `${defaultMsg}\n\nAdditional Admin Note: ${correctionReason.trim()}`
      : defaultMsg

    try {
      await requestPostFlightClarification({
        flightRecordId,
        bookingId,
        customerId,
        category: isMultiDayBooking && currentVdoNum === minimumVdoHours
          ? 'Multi-Day Rental Minimum Billing Policy'
          : CLARIFICATION_CATEGORY_LABELS['meter_reading_mismatch'],
        message: finalMsg,
        vdo_total: currentVdoNum,
        preserve_actual_meters: isMultiDayBooking && currentVdoNum === minimumVdoHours,
        air_switch_total: currentAirSwitchNum ?? undefined,
        landing_rows: editedLandings.map((l) => ({ airport_id: l.airportId, landing_count: l.landingCount })),
      })
      setSuccess('Clarification request with updated billing and email notification sent to customer.')
      setLoading(false)
      router.refresh()
    } catch (err: unknown) {
      console.error(err)
      setError(err instanceof Error ? err.message.replace(/^VALIDATION: /, '') : 'Failed to request payment clarification.')
      setLoading(false)
    }
  }

  async function handleClarify(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setSuccess(null)

    try {
      const resolvedCategory = clarifyCategory ? CLARIFICATION_CATEGORY_LABELS[clarifyCategory] : 'General Clarification'
      const resolvedMessage = clarifyMessage.trim() || 'Please review your post-flight record and update any necessary details.'

      await requestPostFlightClarification({
        flightRecordId,
        bookingId,
        customerId,
        category: resolvedCategory,
        message: resolvedMessage,
        vdo_total: currentVdoNum,
        air_switch_total: currentAirSwitchNum ?? undefined,
        landing_rows: editedLandings.map((l) => ({ airport_id: l.airportId, landing_count: l.landingCount })),
      })
      setSuccess('Clarification request, updated invoice calculations, and email notification sent to customer.')
      setLoading(false)
      router.refresh()
    } catch (err: unknown) {
      console.error(err)
      setError(err instanceof Error ? err.message.replace(/^VALIDATION: /, '') : 'Failed to request clarification.')
      setLoading(false)
    }
  }

  return (
    <div className="max-w-[1320px] mx-auto p-3 sm:p-6 lg:p-8 pt-3 sm:pt-6 lg:pt-8 space-y-4 sm:space-y-6">
      {/* ── Top Hero matching customer billing dark navy aesthetic ────────────── */}
      <section
        className="relative overflow-hidden rounded-2xl md:rounded-3xl bg-[#0d1b3e] p-4 sm:p-6 md:p-8 text-white shadow-xl border border-blue-900/40"
        style={{
          backgroundImage: 'url(/optimized/pricing-hero-1400.jpg)',
          backgroundSize: 'cover',
          backgroundPosition: 'center 40%',
        }}
      >
        {/* Subtle dark gradient overlay to keep text ultra-sharp */}
        <div className="absolute inset-0 bg-gradient-to-r from-[#0a1633]/95 via-[#0d1b3e]/85 to-[#152d5a]/90" />

        <div className="relative z-10 space-y-4 sm:space-y-5">
          {/* Top navigation row */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
            <Link
              href="/admin/bookings"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white/80 hover:text-white text-xs font-medium transition-colors border border-white/15"
            >
              <span className="material-symbols-outlined text-[16px]">arrow_back</span>
              Back to Bookings
            </Link>

            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs font-semibold text-blue-200 bg-white/10 px-2.5 sm:px-3 py-1.5 rounded-xl border border-white/15">
                Ref: {bookingRef}
              </span>
              {customerId && (
                <Link
                  href={`/admin/users/${customerId}`}
                  className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold transition-colors border border-white/15"
                >
                  <span className="material-symbols-outlined text-[14px]">person</span>
                  Customer Profile
                </Link>
              )}
            </div>
          </div>

          {/* Main Hero Title & Status Row */}
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4 pt-1">
            <div className="space-y-1">
              <div className="text-[11px] font-semibold tracking-[0.2em] uppercase font-sans text-blue-300">
                Post-Flight Review &amp; Verification
              </div>
              <h1
                className="text-xl sm:text-2xl md:text-3xl lg:text-4xl font-bold text-white tracking-tight break-words"
                style={{ fontFamily: 'Newsreader, Georgia, serif' }}
              >
                Flight &amp; Payment Review &mdash; {aircraftReg}
              </h1>
              <p className="text-xs sm:text-sm text-white/80 max-w-2xl leading-relaxed">
                Verify submitted flight meters, evidence photos, airport landings, and upfront payment to settle this booking.
              </p>
            </div>

            {/* Status Pill */}
            <div className="flex-shrink-0 self-start md:self-auto">
              {isSettled ? (
                <div className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-1.5 sm:py-2 rounded-full border border-emerald-400/50 bg-emerald-400/20 text-emerald-200 text-xs font-bold uppercase tracking-wider shadow-sm">
                  <span className="h-2 w-2 rounded-full bg-emerald-400" />
                  Approved &amp; Settled
                </div>
              ) : isAwaitingCustomer ? (
                <div className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-1.5 sm:py-2 rounded-full border border-amber-400/50 bg-amber-400/20 text-amber-200 text-xs font-bold uppercase tracking-wider shadow-sm">
                  <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
                  Clarification Requested
                </div>
              ) : currentStatus === 'resubmitted' ? (
                <div className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-1.5 sm:py-2 rounded-full border border-emerald-400/50 bg-emerald-400/20 text-emerald-200 text-xs font-bold uppercase tracking-wider shadow-sm">
                  <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                  Resubmitted &mdash; Under Review
                </div>
              ) : (
                <div className="inline-flex items-center gap-2 px-3.5 sm:px-4 py-1.5 sm:py-2 rounded-full border border-amber-400/50 bg-amber-400/20 text-amber-200 text-xs font-bold uppercase tracking-wider shadow-sm">
                  <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse" />
                  Payment Verification Required
                </div>
              )}
            </div>
          </div>

          {/* Quick Metrics Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3 pt-3 border-t border-white/10 text-xs">
            <div>
              <span className="text-[10px] text-blue-200 uppercase font-semibold block">Aircraft</span>
              <span className="font-bold text-white text-xs sm:text-sm break-words">
                {aircraftReg} ({aircraftType})
              </span>
            </div>
            <div>
              <span className="text-[10px] text-blue-200 uppercase font-semibold block">Pilot in Command</span>
              <span className="font-bold text-white text-xs sm:text-sm break-words">{customerName}</span>
            </div>
            <div>
              <span className="text-[10px] text-blue-200 uppercase font-semibold block">Flight Hours</span>
              <span className="font-bold text-white text-xs sm:text-sm">
                {currentVdoNum ? `${currentVdoNum.toFixed(1)} hrs` : '0.0 hrs'}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-blue-200 uppercase font-semibold block">Total Settlement</span>
              <span className="font-bold text-emerald-300 text-xs sm:text-sm">{formattedTotal}</span>
            </div>
          </div>
        </div>
      </section>

      {/* ── Clarification Banner (if awaiting customer) ─────────────────────── */}
      {isAwaitingCustomer && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 shadow-sm flex items-start gap-3.5">
          <span className="material-symbols-outlined text-amber-600 text-2xl flex-shrink-0 mt-0.5">
            hourglass_empty
          </span>
          <div className="flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-amber-900">
                Clarification Requested &mdash; Awaiting Customer Response
              </h3>
              {clarificationCategory && (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-amber-200/70 text-amber-900 border border-amber-300">
                  {clarificationCategory}
                </span>
              )}
            </div>
            {clarificationMessage && (
              <div className="p-3.5 bg-white rounded-xl border border-amber-200/80 text-xs text-slate-800 font-medium leading-relaxed shadow-sm">
                <span className="text-[10px] uppercase font-bold text-amber-800 tracking-wider block mb-1">
                  Clarification Note Sent to Customer:
                </span>
                &ldquo;{clarificationMessage}&rdquo;
              </div>
            )}
            <p className="text-xs text-amber-700 leading-relaxed">
              Customer can log into their portal to update records and pay any difference. As admin, you can also check the{' '}
              <strong>Override &amp; Settle</strong> checkbox below if the customer settled directly via phone or bank transfer.
            </p>
          </div>
        </div>
      )}

      {/* Global Alerts */}
      {error && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-semibold text-rose-800 flex items-center gap-2.5 shadow-sm">
          <span className="material-symbols-outlined text-rose-600 text-base">error</span>
          <span>{error}</span>
        </div>
      )}
      {success && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs font-semibold text-emerald-800 flex items-center gap-2.5 shadow-sm">
          <span className="material-symbols-outlined shrink-0 text-emerald-600 text-base">check_circle</span>
          <span>{success}</span>
        </div>
      )}

      {/* ── Section 1: Flight & Pilot Overview ──────────────────────────────── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4 sm:space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-[#1a4fd6]">
              <span className="material-symbols-outlined text-lg">flight_takeoff</span>
            </span>
            <h2 className="text-base font-bold text-slate-900">Flight &amp; Pilot Overview</h2>
          </div>
          <span className="text-xs font-mono font-medium text-slate-500 bg-slate-50 px-3 py-1 rounded-lg border border-slate-200/80 self-start sm:self-auto">
            Flight Date: {flightDate}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 sm:gap-5 text-xs">
          <div>
            <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400 mb-1">Pilot in Command</p>
            <p className="font-bold text-slate-900 text-sm break-words">{customerName}</p>
            {picArn && <p className="text-[11px] font-mono text-slate-500 mt-0.5">ARN: {picArn}</p>}
          </div>

          <div>
            <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400 mb-1">Customer Contact</p>
            <div className="space-y-1 mt-0.5">
              {customerEmail && customerEmail !== '—' ? (
                <div>
                  <a
                    href={`mailto:${customerEmail}`}
                    title={`Email ${customerName} (${customerEmail})`}
                    aria-label={`Email ${customerName} at ${customerEmail}`}
                    className="group/email inline-flex max-w-full items-center gap-1.5 text-xs text-slate-700 transition-colors hover:text-[#1a4fd6] break-all"
                  >
                    <Mail className="h-3.5 w-3.5 shrink-0 text-[#D97706] transition-colors group-hover/email:text-[#b45309]" />
                    <span className="truncate underline decoration-slate-300 underline-offset-2 group-hover/email:decoration-current font-medium">
                      {customerEmail}
                    </span>
                  </a>
                </div>
              ) : (
                <p className="text-slate-400 text-xs">No email</p>
              )}
              {customerPhone && customerPhone !== '—' ? (
                <div>
                  <a
                    href={`tel:${customerPhone.replace(/[^\d+]/g, '')}`}
                    title={`Call ${customerName} (${customerPhone})`}
                    aria-label={`Call ${customerName} at ${customerPhone}`}
                    className="group/call inline-flex max-w-full items-center gap-1.5 text-xs text-slate-700 transition-colors hover:text-[#1a4fd6]"
                  >
                    <Phone className="h-3.5 w-3.5 shrink-0 text-[#0284C7] transition-colors group-hover/call:text-[#0369a1]" />
                    <span className="break-words underline decoration-slate-300 underline-offset-2 group-hover/call:decoration-current font-medium">
                      {customerPhone}
                    </span>
                  </a>
                </div>
              ) : (
                <p className="text-slate-400 text-xs">No phone</p>
              )}
            </div>
          </div>

          <div>
            <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400 mb-1">Aircraft &amp; Rate</p>
            <p className="font-bold text-slate-900 text-sm break-words">{aircraftReg}</p>
            <p className="text-slate-500 mt-0.5">
              {aircraftType} &middot; {formattedHourlyRate}/hr
            </p>
          </div>

          <div>
            <p className="text-[10px] uppercase tracking-wider font-bold text-slate-400 mb-1">Scheduled Window</p>
            <p className="font-medium text-slate-900 font-mono text-[11px] sm:text-xs break-words">{scheduledStartStr}</p>
            <p className="text-slate-500 font-mono text-[11px] sm:text-xs break-words mt-0.5">to {scheduledEndStr}</p>
          </div>
        </div>

        {customerNotes && (
          <div className="rounded-xl bg-slate-50 p-3.5 sm:p-4 border border-slate-200/70">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">Pilot Remarks</p>
            <p className="text-xs text-slate-800 italic">&ldquo;{customerNotes}&rdquo;</p>
          </div>
        )}
      </div>

      {/* ── Section 2: Interactive Flight Meter Readings (Always Editable) ──────── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4 sm:space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-[#1a4fd6]">
              <span className="material-symbols-outlined text-lg">speed</span>
            </span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Flight Meter Readings</h2>
              <p className="text-[11px] text-slate-500">
                Meter values are directly editable to verify, correct, or update billing
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[#1a4fd6] bg-blue-50 px-3 py-1.5 rounded-xl border border-blue-200">
              Rate: {formattedHourlyRate}/hr
            </span>

            {/* Evidence Photos Button */}
            {evidenceAttachments.length > 0 ? (
              <button
                type="button"
                onClick={() => setEvidenceViewerOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#1a4fd6] hover:bg-[#152d5a] px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-all"
              >
                <span className="material-symbols-outlined text-base">photo_camera</span>
                View Evidence ({evidenceAttachments.length})
              </button>
            ) : (
              <span className="text-xs text-slate-400 bg-slate-100 px-3 py-1.5 rounded-xl">
                No Evidence Photos
              </span>
            )}
          </div>
        </div>

        {/* ── Multi-Day Rental Minimum Billing Decision ──────────────────────── */}
        {isMultiDayBooking && (
          <div
            className={`rounded-2xl border p-3.5 sm:p-5 transition-all ${
              isBelowMinimum
                ? 'border-amber-300 bg-amber-50/80 text-amber-950'
                : 'border-blue-200 bg-blue-50/50 text-blue-950'
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div className="flex items-start gap-3">
                <span
                  className={`material-symbols-outlined text-2xl flex-shrink-0 mt-0.5 ${
                    isBelowMinimum ? 'text-amber-600' : 'text-blue-600'
                  }`}
                >
                  {isBelowMinimum ? 'schedule' : 'verified'}
                </span>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-bold">
                      Multi-Day Rental Minimum Billing Policy (4h/day minimum)
                    </h3>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase tracking-wider ${
                        isBelowMinimum
                          ? 'bg-amber-200 text-amber-900 border border-amber-300'
                          : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                      }`}
                    >
                      {bookingDays} Day{bookingDays > 1 ? 's' : ''} &middot; {minimumVdoHours.toFixed(1)}h Minimum
                    </span>
                  </div>
                  <p className="text-xs opacity-90 leading-relaxed">
                    This booking spans {bookingDays} day{bookingDays > 1 ? 's' : ''}{' '}
                    {bookingSlotHours ? `(${bookingSlotHours.toFixed(0)}h scheduled)` : ''}. The standard policy
                    requires a minimum of 4.0 VDO flight hours per day (
                    <strong>{minimumVdoHours.toFixed(1)} hrs total minimum</strong>).
                  </p>
                  <p className="text-xs font-medium">
                    Customer submitted:{' '}
                    <strong>
                      {vdoTotal != null ? Number(vdoTotal).toFixed(1) : currentVdoNum.toFixed(1)} hrs
                    </strong>
                    {vdoTotal != null && Number(vdoTotal) < minimumVdoHours && (
                      <span className="text-amber-700 ml-1.5 font-bold">
                        ({(minimumVdoHours - Number(vdoTotal)).toFixed(1)}h below 4h/day minimum)
                      </span>
                    )}
                  </p>
                </div>
              </div>

              {/* Action Buttons for Admin Decision */}
              <div className="flex flex-col sm:flex-col gap-2 shrink-0 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setEditedVdoTotal(minimumVdoHours.toFixed(1))}
                  className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all shadow-sm ${
                    Number(editedVdoTotal) === minimumVdoHours
                      ? 'bg-[#1a4fd6] text-white ring-2 ring-blue-400'
                      : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <span className="material-symbols-outlined text-sm">balance</span>
                  Enforce Minimum ({minimumVdoHours.toFixed(1)} hrs)
                </button>

                <button
                  type="button"
                  onClick={() => setEditedVdoTotal(vdoTotal != null ? String(vdoTotal) : String(currentVdoNum))}
                  className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all shadow-sm ${
                    Number(editedVdoTotal) === (vdoTotal ?? 0) && (vdoTotal ?? 0) !== minimumVdoHours
                      ? 'bg-[#1a4fd6] text-white ring-2 ring-blue-400'
                      : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <span className="material-symbols-outlined text-sm">speed</span>
                  <span>Bill Actual Flown ({vdoTotal != null ? Number(vdoTotal).toFixed(1) : currentVdoNum.toFixed(1)} hrs)</span>
                </button>
              </div>
            </div>

            {/* If minimum enforced and difference exists */}
            {Number(editedVdoTotal) === minimumVdoHours && isBelowMinimum && remainingBalanceCents > 0 && (
              <div className="mt-3 pt-3 border-t border-amber-200/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 text-xs">
                <div className="text-amber-900">
                  <span>
                    Minimum {minimumVdoHours.toFixed(1)}h enforced: Total is{' '}
                    <strong>{formattedTotal}</strong>. Customer upfront payment on file is{' '}
                    <strong>
                      {(effectiveUpfrontPaidCents / 100).toLocaleString('en-AU', {
                        style: 'currency',
                        currency: 'AUD',
                      })}
                    </strong>
                    . Remaining payment required: <strong>{formattedDifference}</strong>.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveDecision('clarify')
                    setClarifyCategory('meter_reading_mismatch')
                    setClarifyMessage(
                      `Under our multi-day booking policy (4h/day minimum), this ${bookingDays}-day rental requires a minimum of ${minimumVdoHours.toFixed(
                        1
                      )} VDO flight hours. Your flight record has been updated to ${minimumVdoHours.toFixed(
                        1
                      )} hours (${formattedTotal}). As $${(effectiveUpfrontPaidCents / 100).toFixed(
                        2
                      )} was paid upfront, the remaining balance of ${formattedDifference} is now due. Please settle via the pilot portal or direct bank transfer.`
                    )
                  }}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs shrink-0 shadow-sm w-full sm:w-auto"
                >
                  <span className="material-symbols-outlined text-sm">forward_to_inbox</span>
                  Request Remaining Payment ({formattedDifference}) via Clarification
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── Customer Actual Hours Waiver & Refund Request Card ──────────────── */}
        {(actualHoursRefundRequest?.requested || (isMultiDayBooking && isBelowMinimum)) && (
          <div className={`relative rounded-2xl border-2 border-indigo-200 bg-white p-4 sm:p-6 shadow-md transition-all ${
            isRefundRequestCollapsed ? '' : 'space-y-4'
          }`}>
            {/* Top-right corner collapse toggle arrow */}
            <button
              type="button"
              onClick={() => setIsRefundRequestCollapsed((prev) => !prev)}
              className="absolute top-3.5 right-3.5 sm:top-5 sm:right-5 w-8 h-8 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-700 hover:bg-indigo-50 transition-colors z-10"
              title={isRefundRequestCollapsed ? 'Expand Customer Refund Request' : 'Hide / Collapse Customer Refund Request'}
              aria-label={isRefundRequestCollapsed ? 'Expand Customer Refund Request' : 'Hide / Collapse Customer Refund Request'}
            >
              <span
                className={`material-symbols-outlined text-2xl transition-transform duration-200 text-slate-500 ${
                  isRefundRequestCollapsed ? 'rotate-180' : ''
                }`}
              >
                keyboard_arrow_down
              </span>
            </button>

            <div className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pr-9 sm:pr-11 ${
              isRefundRequestCollapsed ? '' : 'pb-3 border-b border-slate-100'
            }`}>
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-indigo-700 shrink-0">
                  <span className="material-symbols-outlined text-xl">account_balance</span>
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 flex flex-wrap items-center gap-2">
                    <span>Customer Refund Request for Actual Hours Flown</span>
                  </h3>
                  <p className="text-xs text-slate-500">
                    Customer paid full {minimumVdoHours.toFixed(1)}h minimum invoice upfront and is requesting refund for actual flown hours
                  </p>
                </div>
              </div>

              {/* Status Badge */}
              <div className="shrink-0">
                {refundDecision === 'accepted' ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                    <span className="material-symbols-outlined text-sm">check_circle</span>
                    Request Accepted (Refund Recorded)
                  </span>
                ) : refundDecision === 'declined' ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-rose-100 text-rose-800 border border-rose-300">
                    <span className="material-symbols-outlined text-sm">cancel</span>
                    Request Declined (Minimum Enforced)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-300">
                    <span className="material-symbols-outlined text-sm">hourglass_top</span>
                    Pending Admin Decision
                  </span>
                )}
              </div>
            </div>

            {!isRefundRequestCollapsed && (
              <>
                {/* Flight Hours & Value Comparison Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
                    <span className="text-[10px] uppercase font-bold text-slate-500 block mb-0.5">Actual Flown</span>
                    <span className="text-sm font-bold text-slate-900 tabular-nums">
                      {(actualHoursRefundRequest?.actual_vdo_hours ?? (vdoTotal ?? currentVdoNum)).toFixed(1)} hrs
                    </span>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
                    <span className="text-[10px] uppercase font-bold text-slate-500 block mb-0.5">Policy Minimum</span>
                    <span className="text-sm font-bold text-slate-900 tabular-nums">
                      {(actualHoursRefundRequest?.enforced_minimum_hours ?? minimumVdoHours).toFixed(1)} hrs
                    </span>
                  </div>
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
                    <span className="text-[10px] uppercase font-bold text-amber-800 block mb-0.5">Difference Hours</span>
                    <span className="text-sm font-bold text-amber-700 tabular-nums">
                      {(actualHoursRefundRequest?.difference_hours ?? Math.max(0, Math.round((minimumVdoHours - currentVdoNum) * 10) / 10)).toFixed(1)} hrs
                    </span>
                  </div>
                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3">
                    <span className="text-[10px] uppercase font-bold text-emerald-800 block mb-0.5">Refundable Difference</span>
                    <span className="text-sm font-bold text-emerald-700 tabular-nums">
                      ${((actualHoursRefundRequest?.difference_amount_cents ?? Math.round(Math.max(0, Math.round((minimumVdoHours - currentVdoNum) * 10) / 10) * hourlyRate * 100)) / 100).toFixed(2)} AUD
                    </span>
                  </div>
                </div>

                {/* Clear Request Message / Summary Banner (Image 2) */}
                <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-3.5 text-xs space-y-2">
                  <div className="flex items-center gap-1.5 font-bold text-[#152d5a]">
                    <span className="material-symbols-outlined text-sm text-[#1a4fd6]">info</span>
                    <span>Customer Refund Request Message</span>
                  </div>
                  <p className="text-slate-700 leading-relaxed">
                    Customer paid full <strong>{(actualHoursRefundRequest?.enforced_minimum_hours ?? minimumVdoHours).toFixed(1)}h</strong> minimum policy upfront and logged <strong>{(actualHoursRefundRequest?.actual_vdo_hours ?? (vdoTotal ?? currentVdoNum)).toFixed(1)}h</strong> actual flight time. Customer has formally requested a refund of the <strong>{(actualHoursRefundRequest?.difference_hours ?? Math.max(0, Math.round((minimumVdoHours - currentVdoNum) * 10) / 10)).toFixed(1)}h</strong> difference ({`$${((actualHoursRefundRequest?.difference_amount_cents ?? Math.round(Math.max(0, Math.round((minimumVdoHours - currentVdoNum) * 10) / 10) * hourlyRate * 100)) / 100).toFixed(2)} AUD`}).
                  </p>
                  {actualHoursRefundRequest?.reason && (
                    <div className="pt-2 border-t border-blue-200/60">
                      <span className="font-semibold text-blue-950 block mb-0.5">Pilot Stated Reason:</span>
                      <p className="text-slate-800 italic bg-white/80 p-2.5 rounded-lg border border-blue-100">
                        &ldquo;{actualHoursRefundRequest.reason}&rdquo;
                      </p>
                    </div>
                  )}
                </div>

                {/* Customer Bank Account Details */}
                {actualHoursRefundRequest?.bsb ? (
                  <div className="bg-amber-50/50 border border-amber-200 rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-amber-950">
                      <span className="material-symbols-outlined text-sm text-amber-700">account_balance</span>
                      Customer Submitted Bank Account for Refund
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-500 block">Account Name</span>
                        <span className="font-semibold text-slate-900">{actualHoursRefundRequest.account_name}</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-500 block">BSB</span>
                        <span className="font-mono font-semibold text-slate-900">{actualHoursRefundRequest.bsb}</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-500 block">Account Number</span>
                        <span className="font-mono font-semibold text-slate-900">{actualHoursRefundRequest.account_number}</span>
                      </div>
                      <div>
                        <span className="text-[10px] uppercase font-bold text-slate-500 block">Bank Name</span>
                        <span className="font-semibold text-slate-900">{actualHoursRefundRequest.bank_name || '—'}</span>
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* Admin Decision: Yes or No */}
                <div className="space-y-3 pt-2">
                  <label className="block text-xs font-bold text-slate-800">
                    Accept customer request and refund the actual hours difference?
                  </label>

                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setRefundDecision('accepted')
                        if (!refundAmount) {
                          const diffCents = actualHoursRefundRequest?.difference_amount_cents ?? Math.round(Math.max(0, Math.round((minimumVdoHours - currentVdoNum) * 10) / 10) * hourlyRate * 100)
                          setRefundAmount((diffCents / 100).toFixed(2))
                        }
                      }}
                      className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition-all shadow-sm ${
                        refundDecision === 'accepted'
                          ? 'bg-emerald-600 text-white ring-2 ring-emerald-400'
                          : 'bg-white text-slate-700 border border-slate-300 hover:bg-emerald-50 hover:text-emerald-700'
                      }`}
                    >
                      <span className="material-symbols-outlined text-base">check</span>
                      Yes, Accept Request &amp; Refund
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setRefundDecision('declined')
                        setEditedVdoTotal(minimumVdoHours.toFixed(1))
                      }}
                      className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition-all shadow-sm ${
                        refundDecision === 'declined'
                          ? 'bg-rose-600 text-white ring-2 ring-rose-400'
                          : 'bg-white text-slate-700 border border-slate-300 hover:bg-rose-50 hover:text-rose-700'
                      }`}
                    >
                      <span className="material-symbols-outlined text-base">close</span>
                      No, Decline (Keep Minimum Policy)
                    </button>
                  </div>

                  {/* If Accepted: Show Refund recording inputs (Image 4) */}
                  {refundDecision === 'accepted' && (
                    <div className="mt-3 p-4 rounded-xl border border-emerald-300 bg-emerald-50/50 space-y-3">
                      <div className="text-xs text-emerald-950 font-medium">
                        Please transfer the refund money to the customer&apos;s bank account above. Once transferred, enter the refund details below so we can keep track in the system:
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">
                            Amount Refunded ($ AUD) <span className="text-rose-500">*</span>
                          </label>
                          <div className="relative">
                            <span className="absolute left-3 top-2 text-xs font-bold text-slate-500">$</span>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={refundAmount}
                              onChange={(e) => setRefundAmount(e.target.value)}
                              placeholder="0.00"
                              className="w-full pl-7 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-900 focus:border-emerald-500 focus:outline-none"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">
                            Refund Reference / Transaction ID <span className="text-slate-400 font-normal">(Optional)</span>
                          </label>
                          <input
                            type="text"
                            value={refundReference}
                            onChange={(e) => setRefundReference(e.target.value)}
                            placeholder="e.g. EFT-982137 or Bank Ref (optional)"
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-900 font-mono focus:border-emerald-500 focus:outline-none"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-slate-700 mb-1">
                            Admin Note / Memo (Optional)
                          </label>
                          <input
                            type="text"
                            value={refundAdminNotes}
                            onChange={(e) => setRefundAdminNotes(e.target.value)}
                            placeholder="e.g. Refunded difference via CBA online"
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
                          />
                        </div>
                      </div>

                      {/* Screenshot / Proof of Refunded Payment (Optional) */}
                      <div className="pt-2 border-t border-emerald-200/60">
                        <label className="block text-[11px] font-bold text-slate-700 mb-1.5">
                          Screenshot of Refunded Payment <span className="text-slate-400 font-normal">(Optional)</span>
                        </label>
                        <input
                          type="file"
                          ref={refundReceiptInputRef}
                          accept="image/*,application/pdf"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0]
                            if (file) {
                              setRefundReceiptFile(file)
                              if (file.type.startsWith('image/')) {
                                const reader = new FileReader()
                                reader.onload = () => setRefundReceiptPreview(reader.result as string)
                                reader.readAsDataURL(file)
                              } else {
                                setRefundReceiptPreview(null)
                              }
                            }
                          }}
                        />

                        {!refundReceiptFile ? (
                          <button
                            type="button"
                            onClick={() => refundReceiptInputRef.current?.click()}
                            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-dashed border-emerald-400 bg-white hover:bg-emerald-100/40 text-xs font-semibold text-emerald-800 transition-colors shadow-2xs"
                          >
                            <span className="material-symbols-outlined text-base text-emerald-600">add_photo_alternate</span>
                            <span>Upload Screenshot / Receipt of Refund (Optional)</span>
                          </button>
                        ) : (
                          <div className="flex items-center justify-between p-2.5 rounded-xl border border-emerald-300 bg-white text-xs shadow-2xs">
                            <div className="flex items-center gap-2.5 min-w-0">
                              {refundReceiptPreview ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={refundReceiptPreview}
                                  alt="Refund Receipt Preview"
                                  className="h-10 w-10 object-cover rounded-lg border border-emerald-200 shrink-0"
                                />
                              ) : (
                                <div className="h-10 w-10 rounded-lg bg-emerald-100 flex items-center justify-center text-emerald-800 font-bold text-[10px] shrink-0">
                                  PDF
                                </div>
                              )}
                              <div className="min-w-0">
                                <p className="font-bold text-slate-800 truncate max-w-[200px] sm:max-w-xs">{refundReceiptFile.name}</p>
                                <p className="text-[10px] text-slate-400">{(refundReceiptFile.size / 1024).toFixed(0)} KB &middot; Ready to attach upon approval</p>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setRefundReceiptFile(null)
                                setRefundReceiptPreview(null)
                                if (refundReceiptInputRef.current) refundReceiptInputRef.current.value = ''
                              }}
                              className="text-slate-400 hover:text-rose-600 p-1.5 rounded-lg transition-colors"
                              title="Remove file"
                            >
                              <span className="material-symbols-outlined text-base">close</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* If Declined: Show notes */}
                  {refundDecision === 'declined' && (
                    <div className="mt-3 p-3.5 rounded-xl border border-rose-200 bg-rose-50/50 space-y-2 text-xs">
                      <div className="font-bold text-rose-900">
                        The 4h/day multi-day rental minimum policy ({minimumVdoHours.toFixed(1)}h total) remains enforced.
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                          Decline Reason / Internal Note (Optional)
                        </label>
                        <input
                          type="text"
                          value={refundAdminNotes}
                          onChange={(e) => setRefundAdminNotes(e.target.value)}
                          placeholder="e.g. Flight hours did not meet waiver criteria"
                          className="w-full px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:border-rose-500 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}

                  {/* When booking is already settled, allow saving / updating refund decision directly */}
                  {isSettled && (
                    <div className="pt-3.5 border-t border-slate-200/80 flex flex-col sm:flex-row items-center justify-between gap-3">
                      <p className="text-[11px] text-slate-500">
                        This booking has already been settled. You can record or modify the refund decision here at any time.
                      </p>
                      <button
                        type="button"
                        onClick={handleSaveRefundDecisionOnly}
                        disabled={isSavingRefundOnly || refundDecision === null}
                        className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#1a4fd6] hover:bg-[#153eb5] text-white text-xs font-bold transition-all shadow-sm disabled:opacity-50 cursor-pointer"
                      >
                        <LoadingButtonContent loading={isSavingRefundOnly} loadingLabel="Saving Decision...">
                          <span className="material-symbols-outlined text-base">save</span>
                          {refundDecision === 'accepted' ? 'Save & Record Refund' : 'Confirm Keep Minimum Policy'}
                        </LoadingButtonContent>
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* Meter Cards Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* VDO Card */}
          <div className="rounded-2xl border border-blue-200 bg-blue-50/30 p-4 sm:p-5 flex flex-col justify-between space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-bold text-slate-900">VDO (Engine / Billing Meter)</span>
                <span className="text-[10px] bg-blue-100 text-blue-800 px-2 py-0.5 rounded font-bold uppercase tracking-wider">
                  Billed
                </span>
              </div>
            </div>

            <div className="space-y-1.5 pt-1">
              <label className="text-[11px] font-bold text-slate-600 block">VDO Total Hours:</label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="100"
                  value={editedVdoTotal}
                  onChange={(e) => setEditedVdoTotal(e.target.value)}
                  className="w-full rounded-xl border border-blue-300 bg-white p-2.5 text-sm font-bold text-slate-900 focus:border-[#1a4fd6] focus:outline-none"
                  placeholder="e.g. 3.5"
                />
                <span className="text-xs font-bold text-slate-600">hrs</span>
              </div>
            </div>
          </div>

          {/* Air Switch Card */}
          <div className="rounded-2xl border border-slate-200 bg-slate-50/50 p-4 sm:p-5 flex flex-col justify-between space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-bold text-slate-900">Air Switch (Flight Meter / Log Count)</span>
                <span className="text-[10px] bg-slate-200 text-slate-700 px-2 py-0.5 rounded font-bold uppercase tracking-wider">
                  Flight Log
                </span>
              </div>
            </div>

            <div className="space-y-1.5 pt-1">
              <label className="text-[11px] font-bold text-slate-600 block">Air Switch Count:</label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="100"
                  value={editedAirSwitchTotal}
                  onChange={(e) => setEditedAirSwitchTotal(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-sm font-bold text-slate-900 focus:border-[#1a4fd6] focus:outline-none"
                  placeholder="e.g. 3"
                />
                <span className="text-xs font-bold text-slate-600">count</span>
              </div>
            </div>
          </div>
        </div>

        {/* Evidence Photos Thumbnail Bar */}
        {evidenceAttachments.length > 0 && (
          <div className="pt-2">
            <p className="text-[10px] uppercase font-bold text-slate-400 mb-2">Submitted Evidence Photos</p>
            <div className="flex flex-wrap gap-3">
              {evidenceAttachments.map((att, idx) => (
                <button
                  key={att.id || idx}
                  type="button"
                  onClick={() => setEvidenceViewerOpen(true)}
                  className="group relative flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-blue-50/60 hover:border-blue-300 p-2 text-left transition-all"
                >
                  <div className="h-10 w-10 overflow-hidden rounded-lg bg-slate-200 flex-shrink-0 flex items-center justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={att.signedUrl}
                      alt={att.file_name}
                      className="h-full w-full object-cover group-hover:scale-105 transition-transform"
                    />
                  </div>
                  <div className="min-w-0 pr-2">
                    <p className="text-xs font-semibold text-slate-800 truncate max-w-[140px]">{att.file_name}</p>
                    <p className="text-[10px] text-slate-400">Click to enlarge</p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── Section 3: Declared Airport Landings (Always Editable & Parallel) ───── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-[#1a4fd6]">
              <span className="material-symbols-outlined text-lg">connecting_airports</span>
            </span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Declared Airport Landings</h2>
              <p className="text-[11px] text-slate-500">Airports and landing counts declared by renter</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2 w-full sm:w-auto">
            <button
              type="button"
              onClick={handleAddLandingRow}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-[#1a4fd6] text-xs font-bold transition-all border border-blue-200"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Airport
            </button>
            <span className="text-xs font-bold text-slate-700 bg-slate-100 px-3 py-1 rounded-full">
              Subtotal: ${(currentLandingSubtotalCents / 100).toFixed(2)}
            </span>
          </div>
        </div>

        <div className="space-y-3">
          {editedLandings.length > 0 ? (
            editedLandings.map((row, idx) => (
              <div
                key={idx}
                className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3 rounded-xl bg-slate-50 p-3 sm:p-3.5 border border-slate-200 text-xs"
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-100 text-blue-800 text-[11px] font-bold flex-shrink-0">
                    {idx + 1}
                  </span>

                  <div className="flex-1 min-w-0">
                    <AirportSelect
                      value={row.airportId}
                      onChange={(val) => handleUpdateLandingAirport(idx, val)}
                      options={availableAirports}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between sm:justify-start gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-200/60 sm:border-transparent pl-8 sm:pl-0">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="1"
                      max="50"
                      value={row.landingCount}
                      onChange={(e) => handleUpdateLandingCount(idx, e.target.value)}
                      className="w-16 sm:w-20 rounded-xl border border-slate-300 bg-white p-2 sm:p-2.5 text-xs font-bold text-slate-900 text-center focus:border-[#1a4fd6] focus:outline-none"
                    />
                    <span className="text-slate-500 text-xs">landings</span>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleRemoveLandingRow(idx)}
                    className="p-2 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition-colors ml-auto sm:ml-0"
                    title="Remove Airport Landing Row"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))
          ) : (
            <p className="text-xs text-slate-500 italic p-3">No airport landings declared for this flight.</p>
          )}
        </div>
      </div>

      {/* ── Section 4: Payment Verification Proof ──────────────────────────── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4 sm:space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-700">
              <span className="material-symbols-outlined text-lg">receipt_long</span>
            </span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Payment Verification Proof</h2>
              <p className="text-[11px] text-slate-500">Upfront payment details and transaction proof</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isSettled ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50 px-3.5 py-1 text-xs font-bold text-emerald-800 self-start sm:self-auto">
                <span className="material-symbols-outlined text-sm text-emerald-600">check_circle</span>
                Payment Verified &amp; Settled
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3.5 py-1 text-xs font-bold text-amber-800 self-start sm:self-auto">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                Payment Verification Required
              </span>
            )}

            {/* Bank Receipt Button */}
            {bankReceiptSignedUrl && (
              <button
                type="button"
                onClick={() => setBankReceiptViewerOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#1a4fd6] hover:bg-[#152d5a] px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-all"
              >
                <span className="material-symbols-outlined text-base">receipt_long</span>
                View Evidence ({receiptFiles.length})
              </button>
            )}
          </div>
        </div>

        {isSplitPayment ? (
          <div className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between p-3.5 rounded-xl bg-slate-50 border border-slate-200 gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-[#1a4fd6]">
                  <span className="material-symbols-outlined text-sm">call_split</span>
                </span>
                <span className="font-bold text-slate-800 text-xs">
                  Split Payment Settlement (2 Separate Transactions Verified)
                </span>
              </div>
              <span className="text-xs font-semibold text-slate-600">
                Total Covered: <strong className="text-emerald-700 font-bold">${((bankTransferPaidCents + cardPaidCents) / 100).toFixed(2)} AUD</strong>
              </span>
            </div>

            {/* Transaction 1: Stripe Online Card Payment (Initial Upfront) */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between rounded-2xl bg-emerald-50/60 p-4 border border-emerald-200 gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shrink-0">
                  <span className="material-symbols-outlined text-xl">credit_card</span>
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs font-bold text-slate-900">1. Stripe Online Card Payment</p>
                    <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-md">
                      Initial Upfront Payment
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 font-medium">
                    Online Card Payment (Stripe Verified)
                  </p>
                </div>
              </div>
              <div className="text-left sm:text-right pt-2 sm:pt-0 border-t sm:border-t-0 border-emerald-200/60 sm:border-transparent">
                <p className="text-base font-bold text-emerald-800 tabular-nums">
                  ${(cardPaidCents / 100).toFixed(2)}
                </p>
                <p className="text-[10px] uppercase font-bold text-emerald-700">Online Paid via Stripe</p>
              </div>
            </div>

            {/* Transaction 2: NAB Direct Bank Transfer (Remaining Balance) */}
            <div className="space-y-3 rounded-2xl bg-blue-50/50 p-4 border border-blue-200/80">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1a4fd6] text-white shrink-0">
                    <span className="material-symbols-outlined text-xl">account_balance</span>
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-bold text-slate-900">2. NAB Direct Bank Transfer</p>
                      <span className="text-[10px] font-bold text-blue-700 bg-blue-100/90 px-2 py-0.5 rounded-md">
                        Remaining Balance Settlement
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-600 font-mono break-all sm:break-normal">
                      BSB: 085-005 &middot; Acc: 388004197 (JAM Aviation PTY LTD)
                    </p>
                  </div>
                </div>

                <div className="text-left sm:text-right pt-2 sm:pt-0 border-t sm:border-t-0 border-blue-200/60 sm:border-transparent">
                  <p className="text-base font-bold text-[#1a4fd6] tabular-nums">
                    ${(bankTransferPaidCents / 100).toFixed(2)}
                  </p>
                  <p className="text-[10px] uppercase font-bold text-blue-700">
                    {isSettled ? 'Verified & Settled' : 'Proof Uploaded (Pending Admin Verification)'}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl border border-slate-200/80 bg-white p-3">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-0.5">Payment Reference</span>
                  <span className="font-mono font-bold text-slate-900 text-sm break-all">{bankReference || '—'}</span>
                </div>
                <div className="rounded-xl border border-slate-200/80 bg-white p-3">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-0.5">
                    Submitted Timestamp
                  </span>
                  <span className="font-medium text-slate-800 break-words">
                    {bankSubmittedAt ? formatDateTime(bankSubmittedAt) : '—'}
                  </span>
                </div>
              </div>

              {bankReceiptThumbnail ?? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800">
                  No bank transfer receipt image file was attached.
                </div>
              )}
            </div>
          </div>
        ) : (hasBankTransfer || paymentMethod === 'bank_transfer') ? (
          <div className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between rounded-2xl bg-blue-50/60 p-4 border border-blue-200/80 gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1a4fd6] text-white shrink-0">
                  <span className="material-symbols-outlined text-xl">account_balance</span>
                </div>
                <div>
                  <p className="text-xs font-bold text-slate-900">NAB Direct Bank Transfer</p>
                  <p className="text-[11px] text-slate-600 font-mono break-all sm:break-normal">
                    BSB: 085-005 &middot; Acc: 388004197 (JAM Aviation PTY LTD)
                  </p>
                </div>
              </div>

              <div className="text-left sm:text-right pt-2 sm:pt-0 border-t sm:border-t-0 border-blue-200/60 sm:border-transparent">
                <p className="text-base font-bold text-[#1a4fd6] tabular-nums">
                  ${((bankTransferPaidCents > 0 ? bankTransferPaidCents : effectiveUpfrontPaidCents) / 100).toFixed(2)}
                </p>
                <p className="text-[10px] uppercase font-bold text-blue-700">Proof Uploaded</p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="rounded-xl border border-slate-200/80 bg-slate-50 p-3.5">
                <span className="text-[10px] uppercase font-bold text-slate-400 block mb-0.5">Bank Reference</span>
                <span className="font-mono font-bold text-slate-900 text-sm break-all">{bankReference || '—'}</span>
              </div>
              <div className="rounded-xl border border-slate-200/80 bg-slate-50 p-3.5">
                <span className="text-[10px] uppercase font-bold text-slate-400 block mb-0.5">
                  Submitted Timestamp
                </span>
                <span className="font-medium text-slate-800 break-words">
                  {bankSubmittedAt ? formatDateTime(bankSubmittedAt) : '—'}
                </span>
              </div>
            </div>

            {bankReceiptThumbnail ?? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800">
                No bank transfer receipt image file was attached.
              </div>
            )}
          </div>
        ) : (hasStripePayment || (cardPaidCents > 0) || (effectiveUpfrontPaidCents > 0)) ? (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between rounded-2xl bg-emerald-50/60 p-4 border border-emerald-200 gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shrink-0">
                <span className="material-symbols-outlined text-xl">credit_card</span>
              </div>
              <div>
                <p className="text-xs font-bold text-slate-900">Stripe Online Card Payment</p>
                <p className="text-[11px] text-slate-500 font-medium">
                  Online Card Payment (Stripe Verified)
                </p>
                {stripeGrossChargedCents > 0 && stripeGrossChargedCents > (cardPaidCents > 0 ? cardPaidCents : effectiveUpfrontPaidCents) && (
                  <p className="text-[10px] text-slate-500 font-medium mt-0.5">
                    Gross Charged: ${(stripeGrossChargedCents / 100).toFixed(2)} (includes ${((stripeGrossChargedCents - (cardPaidCents > 0 ? cardPaidCents : effectiveUpfrontPaidCents)) / 100).toFixed(2)} operational fee)
                  </p>
                )}
              </div>
            </div>
            <div className="text-left sm:text-right pt-2 sm:pt-0 border-t sm:border-t-0 border-emerald-200/60 sm:border-transparent">
              <p className="text-base font-bold text-emerald-800 tabular-nums">
                ${((cardPaidCents > 0 ? cardPaidCents : effectiveUpfrontPaidCents) / 100).toFixed(2)}
              </p>
              <p className="text-[10px] uppercase font-bold text-emerald-700">Online Paid</p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between rounded-2xl bg-amber-50/60 p-4 border border-amber-200 gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500 text-white shrink-0">
                <span className="material-symbols-outlined text-xl">pending</span>
              </div>
              <div>
                <p className="text-xs font-bold text-slate-900">Awaiting Customer Payment</p>
                <p className="text-[11px] text-amber-700">
                  Customer selected online payment but checkout has not been completed.
                </p>
              </div>
            </div>
            <div className="text-left sm:text-right pt-2 sm:pt-0 border-t sm:border-t-0 border-amber-200/60 sm:border-transparent">
              <p className="text-base font-bold text-amber-800 tabular-nums">$0.00</p>
              <p className="text-[10px] uppercase font-bold text-amber-700">Payment Pending</p>
            </div>
          </div>
        )}
      </div>

      {/* ── Section 5: Itemized Invoice Breakdown ──────────────────────────── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-[#1a4fd6]">
              <span className="material-symbols-outlined text-lg">calculate</span>
            </span>
            <div>
              <h2 className="text-base font-bold text-slate-900">Itemized Invoice Calculation</h2>
              <p className="text-[11px] text-slate-500 font-mono">{invoiceNumber || 'INV-PENDING'}</p>
            </div>
          </div>
          <span className="text-xs font-bold text-slate-700 bg-slate-100 px-3 py-1 rounded-full self-start sm:self-auto">
            AUD Currency
          </span>
        </div>

        <div className="space-y-3 text-xs">
          {isBlockTime ? (
            <div className="space-y-2">
              {blockHoursDeducted > 0 && (
                <div className="flex justify-between gap-3 items-center text-slate-700 bg-blue-50/70 p-3 rounded-xl border border-blue-100">
                  <div className="space-y-0.5">
                    <span className="font-bold text-slate-900 flex items-center gap-1.5 text-xs">
                      <span className="material-symbols-outlined shrink-0 text-sm text-[#1a4fd6]">inventory_2</span>
                      Block Time Drawdown &mdash; {blockTimeDetails?.packageName || 'Starter Block'}
                    </span>
                    <span className="text-[11px] text-slate-600 block">
                      {blockHoursDeducted.toFixed(1)}h deducted &middot; Balance: {blockHoursRemainingAfter.toFixed(1)}h remaining
                    </span>
                    {(blockTimeDetails?.bonusHours ?? 0) > 0 || blockTimeDetails?.freeCheckoutIncluded || blockTimeDetails?.promotionName ? (
                      <span className="flex flex-wrap items-center gap-1.5 pt-1">
                        {blockTimeDetails?.promotionName ? (
                          <span className="rounded-full bg-[#0a1424] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#ffcf5c]">
                            {blockTimeDetails.promotionName}
                          </span>
                        ) : null}
                        {(blockTimeDetails?.bonusHours ?? 0) > 0 ? (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                            +{blockTimeDetails!.bonusHours}h bonus &middot; {(blockTimeDetails?.hoursPurchased ?? 0) + (blockTimeDetails!.bonusHours ?? 0)}h total credited
                          </span>
                        ) : null}
                        {blockTimeDetails?.freeCheckoutIncluded ? (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                            Free checkout flight included
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-bold text-slate-900 tabular-nums text-xs">
                    $0.00 AUD
                  </span>
                </div>
              )}

              {blockOverageHours > 0 && (
                <div className="flex justify-between gap-3 items-center text-amber-950 bg-amber-50/80 p-3 rounded-xl border border-amber-200">
                  <div className="space-y-0.5">
                    <span className="font-bold flex items-center gap-1.5 text-xs text-amber-900">
                      <span className="material-symbols-outlined shrink-0 text-sm text-amber-600">warning</span>
                      Flight Time Overage ({blockOverageHours.toFixed(1)} hrs &times; {formattedStandardHourlyRate})
                    </span>
                    <span className="text-[11px] text-amber-700 block">
                      Flown hours exceeding package balance billed at standard rate
                    </span>
                  </div>
                  <span className="shrink-0 font-bold tabular-nums text-xs text-amber-900">
                    ${(blockOverageAmountCents / 100).toFixed(2)} AUD
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex justify-between gap-3 text-slate-700">
              <span>
                Flight Time ({currentVdoNum ? currentVdoNum.toFixed(1) : 0} hrs &times; {formattedHourlyRate}):
              </span>
              <span className="shrink-0 font-semibold text-slate-900 tabular-nums">
                ${(currentFlightChargeCents / 100).toFixed(2)}
              </span>
            </div>
          )}

          {currentLandingSubtotalCents > 0 && calculatedLandings.map((cl, i) => (
            <div key={i} className="flex justify-between gap-3 text-slate-700">
              <span>
                Landing Fee &ndash; {cl.icaoCode} &middot; {cl.airportName} ({cl.landingCount} &times; ${(cl.rateCents / 100).toFixed(2)}):
              </span>
              <span className="shrink-0 font-semibold text-slate-900 tabular-nums">
                ${(cl.totalCents / 100).toFixed(2)}
              </span>
            </div>
          ))}

          {creditAppliedCents > 0 && (
            <div className="flex justify-between gap-3 text-emerald-700 font-medium">
              <span>Advance / Customer Credit Applied:</span>
              <span className="shrink-0 tabular-nums">-${(creditAppliedCents / 100).toFixed(2)}</span>
            </div>
          )}

          <div className="pt-3 border-t-2 border-slate-900 flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1.5 sm:gap-2 text-sm font-bold text-slate-900">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span>Calculated Total Settlement:</span>
              <span className="text-[11px] text-slate-500 font-normal">(Included all GST)</span>
            </div>
            <span className="shrink-0 text-xl sm:text-lg text-[#1a4fd6] tabular-nums">{formattedTotal}</span>
          </div>

          {refundDecision === 'accepted' && Number(refundAmount || 0) > 0 && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3 space-y-1.5">
              <div className="flex justify-between gap-3 items-center text-xs font-semibold text-emerald-800">
                <span className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined shrink-0 text-sm text-emerald-600">currency_exchange</span>
                  Actual Hours Refund Approved:
                </span>
                <span className="shrink-0 font-bold tabular-nums text-emerald-700">
                  -${Number(refundAmount).toFixed(2)} AUD
                </span>
              </div>
              <div className="flex justify-between gap-3 items-center text-xs font-bold text-slate-900 pt-1 border-t border-emerald-200/60">
                <span>Net Actual Paid (After Refund):</span>
                <span className="shrink-0 text-sm font-extrabold text-[#152d5a] tabular-nums">
                  ${Math.max(0, (currentTotalAmountCents - Math.round(Number(refundAmount) * 100)) / 100).toFixed(2)} AUD
                </span>
              </div>
            </div>
          )}

          {isSplitPayment ? (
            <div className="mt-3 space-y-2.5 rounded-xl bg-slate-50/90 p-3.5 sm:p-4 border border-slate-200 text-xs">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 block">
                Payments Received on File Breakdown
              </span>
              <div className="flex justify-between gap-3 items-center text-slate-700 font-medium">
                <span className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined shrink-0 text-sm text-[#1a4fd6]">account_balance</span>
                  1. Initial NAB Direct Bank Transfer:
                </span>
                <span className="shrink-0 font-bold text-blue-700 tabular-nums">
                  ${(bankTransferPaidCents / 100).toFixed(2)} AUD
                </span>
              </div>
              <div className="flex justify-between gap-3 items-center text-slate-700 font-medium">
                <span className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined shrink-0 text-sm text-emerald-600">credit_card</span>
                  2. Stripe Online Card Top-Up:
                </span>
                <span className="shrink-0 font-bold text-emerald-700 tabular-nums">
                  ${(cardPaidCents / 100).toFixed(2)} AUD
                </span>
              </div>
              <div className="pt-2 border-t border-slate-200 flex justify-between items-center text-slate-900 font-bold">
                <span>Total Upfront &amp; Online Payments:</span>
                <span className="shrink-0 text-emerald-800 tabular-nums font-bold">
                  ${(effectiveUpfrontPaidCents / 100).toFixed(2)} AUD
                </span>
              </div>
            </div>
          ) : effectiveUpfrontPaidCents > 0 ? (
            <div className="flex justify-between gap-3 items-center text-slate-600 font-medium pt-1">
              <span>Customer Payment on File ({hasBankTransfer || paymentMethod === 'bank_transfer' ? 'NAB Bank Transfer' : 'Stripe Card'}):</span>
              <span className="shrink-0 tabular-nums text-emerald-700 font-bold">
                ${(effectiveUpfrontPaidCents / 100).toFixed(2)}
              </span>
            </div>
          ) : null}

          {effectiveUpfrontPaidCents > 0 && remainingBalanceCents === 0 && (
            <div className="p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/80 flex flex-col items-start sm:flex-row sm:items-center sm:justify-between gap-1.5 sm:gap-3 text-emerald-950 font-medium">
              <span className="flex items-start sm:items-center gap-2 text-xs">
                <span className="material-symbols-outlined shrink-0 text-emerald-600 text-base">check_circle</span>
                <span>Payment Settled in Full &mdash; No outstanding balance required</span>
              </span>
              <span className="pl-[30px] sm:pl-0 text-xs font-bold text-emerald-700 uppercase tracking-wider">Settled</span>
            </div>
          )}

          {effectiveUpfrontPaidCents > 0 && remainingBalanceCents > 0 && (
            <div className="p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 font-bold transition-all bg-amber-50/90 border-amber-300 text-amber-950">
              <div>
                <span className="text-xs uppercase tracking-wider block font-extrabold">
                  Remaining Balance Required
                </span>
                <span className="text-[11px] font-normal opacity-90">
                  Admin can request this difference via clarification or override &amp; settle if received
                </span>
              </div>
              <span className="shrink-0 text-base sm:text-base font-extrabold tabular-nums text-amber-800 self-start sm:self-auto">
                {formattedDifference}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Section 6: Admin Review Decision Console ────────────────────────── */}
      <div className="rounded-2xl md:rounded-3xl border border-[var(--admin-border)] bg-white p-4 sm:p-6 md:p-7 shadow-[0_2px_12px_rgba(0,0,0,0.03)] space-y-4 sm:space-y-6">
        {isSettled ? (
          <div className="space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-100 pb-4">
              <div>
                <h2 className="text-base font-bold text-slate-900">Post-Flight Record Verified &amp; Settled</h2>
                <p className="text-xs text-slate-500">Official meter readings committed and invoice paid in full</p>
              </div>
              <span className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-100 border border-emerald-300 text-emerald-800 text-xs font-bold self-start sm:self-auto">
                <span className="material-symbols-outlined text-sm">check_circle</span>
                {currentStatus === 'approved_with_correction' ? 'Approved with Correction' : 'Approved as Submitted'}
              </span>
            </div>

            <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 sm:p-5 space-y-3">
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm flex-shrink-0 mt-0.5">
                  <span className="material-symbols-outlined text-xl">verified</span>
                </span>
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-emerald-950">Review &amp; Settlement Complete</h3>
                  <p className="text-xs text-emerald-800/90 leading-relaxed">
                    This post-flight record has been officially verified and settled. The submitted meters are committed to the aircraft flight log history, the customer invoice has been marked as <strong>Paid</strong>, and schedule locks have been released.
                  </p>
                  {refundDecision === 'accepted' && Number(refundAmount || 0) > 0 && (
                    <div className="mt-2.5 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-emerald-100 border border-emerald-300 text-xs font-bold text-emerald-900">
                      <span className="material-symbols-outlined text-sm text-emerald-700">currency_exchange</span>
                      Refund Approved &amp; Recorded: ${Number(refundAmount).toFixed(2)} AUD &middot; Net Paid: ${Math.max(0, (currentTotalAmountCents - Math.round(Number(refundAmount) * 100)) / 100).toFixed(2)} AUD
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 pt-2">
              <Link
                href="/admin/bookings"
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 px-4 py-2.5 text-xs font-bold text-white transition-all shadow-sm"
              >
                <span className="material-symbols-outlined text-base">list_alt</span>
                Go to Booking Directory
              </Link>
              <a
                href={`/dashboard/bookings/${bookingId}/invoice`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-white hover:bg-emerald-50 px-4 py-2.5 text-xs font-bold text-emerald-800 transition-all shadow-2xs"
              >
                <span className="material-symbols-outlined text-base text-emerald-600">receipt_long</span>
                View Paid Invoice / Receipt
              </a>
              {customerId && (
                <Link
                  href={`/admin/users/${customerId}`}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-4 py-2.5 text-xs font-bold text-slate-800 transition-all"
                >
                  <span className="material-symbols-outlined text-base">person</span>
                  View Customer Profile
                </Link>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-slate-100 pb-4">
              <div className="flex-1 pr-10 lg:pr-0">
                <h2 className="text-base font-bold text-slate-900">Admin Review Decision</h2>
                <p className="text-xs text-slate-500">
                  Verify flight meters and payment to finalize this booking or request corrections
                </p>
              </div>

              <div className="flex items-center gap-2 w-full lg:w-auto justify-between lg:justify-end">
                {/* Decision Mode Toggle */}
                <div className="grid grid-cols-1 min-[480px]:grid-cols-2 sm:flex sm:flex-row sm:items-center gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200 flex-1 sm:flex-none">
                  <button
                    type="button"
                    onClick={() => setActiveDecision('approve')}
                    className={`flex items-center justify-center gap-1.5 px-3.5 sm:px-4 py-2 rounded-lg text-xs font-bold transition-all text-center flex-1 sm:flex-none ${
                      activeDecision === 'approve'
                        ? !isAwaitingCustomer && remainingBalanceCents > 0
                          ? 'bg-amber-600 text-white shadow-sm'
                          : 'bg-emerald-600 text-white shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span className="material-symbols-outlined text-base">
                      {isAwaitingCustomer
                        ? 'bolt'
                        : remainingBalanceCents > 0
                        ? 'forward_to_inbox'
                        : 'check_circle'}
                    </span>
                    <span>
                      {isAwaitingCustomer
                        ? 'Override & Settle'
                        : remainingBalanceCents > 0
                        ? 'Enforce & Request Payment'
                        : 'Approve Flight'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setActiveDecision('clarify')}
                    className={`flex items-center justify-center gap-1.5 px-3.5 sm:px-4 py-2 rounded-lg text-xs font-bold transition-all text-center flex-1 sm:flex-none ${
                      activeDecision === 'clarify'
                        ? 'bg-amber-500 text-white shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span className="material-symbols-outlined text-base">edit_note</span>
                    <span>Decline / Request Fix</span>
                  </button>
                </div>

                {/* Dropdown toggle arrow to hide/collapse Admin Review Decision — styled like Customer Refund Request arrow */}
                <button
                  type="button"
                  onClick={() => setIsReviewDecisionCollapsed((prev) => !prev)}
                  className="absolute -top-1 right-0 lg:static w-8 h-8 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors shrink-0"
                  title={isReviewDecisionCollapsed ? 'Expand Admin Review Decision' : 'Hide / Collapse Admin Review Decision'}
                  aria-label={isReviewDecisionCollapsed ? 'Expand Admin Review Decision' : 'Hide / Collapse Admin Review Decision'}
                >
                  <span
                    className={`material-symbols-outlined text-2xl transition-transform duration-200 text-slate-500 block ${
                      isReviewDecisionCollapsed ? 'rotate-180' : ''
                    }`}
                  >
                    keyboard_arrow_down
                  </span>
                </button>
              </div>
            </div>

            {!isReviewDecisionCollapsed && (
              <>
                {/* ── Approve / Enforce Settlement View ─────────────────────────────────────────── */}
                {activeDecision === 'approve' && (
                  <form
                    onSubmit={
                      isAwaitingCustomer
                        ? handleApprove
                        : remainingBalanceCents > 0
                        ? handleEnforceAndRequestPayment
                        : handleApprove
                    }
                    className="space-y-6"
                  >
                    {/* CASE 1: Currently Awaiting Customer Clarification */}
                    {isAwaitingCustomer ? (
                      <div className="space-y-4">
                        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-950 space-y-1">
                          <p className="font-bold flex items-center gap-1.5">
                            <span className="material-symbols-outlined text-base text-amber-600">hourglass_empty</span>
                            Record is currently awaiting pilot response
                          </p>
                          <p className="text-[11px] leading-relaxed text-amber-900">
                            A clarification request has already been sent to the pilot. If the customer has now settled the remaining balance directly (via phone or direct bank transfer) or operations approves waiving this difference, check the box below to override and approve immediately.
                          </p>
                        </div>

                        {/* Override Checkbox: ONLY visible in this clarification flow */}
                        <label className={`flex items-start gap-3 p-4 rounded-xl border-2 cursor-pointer transition-all ${
                          overrideConfirmed
                            ? 'border-emerald-500 bg-emerald-50 text-emerald-950 shadow-sm'
                            : 'border-slate-200 bg-slate-50 hover:bg-slate-100/70 text-slate-700'
                        }`}>
                          <input
                            type="checkbox"
                            checked={overrideConfirmed}
                            onChange={(e) => setOverrideConfirmed(e.target.checked)}
                            className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600 accent-emerald-600 focus:ring-emerald-500"
                          />
                          <div className="text-xs">
                            <span className="font-bold block">Override &amp; Settle Immediately</span>
                            <span className="text-[11px] leading-relaxed opacity-90">
                              Check this box to override and approve all readings and settle the booking immediately (customer settled via phone/bank transfer or difference waived).
                            </span>
                          </div>
                        </label>

                        {/* Optional defer refund decision when overriding settlement */}
                        {actualHoursRefundRequest?.requested && refundDecision === null && (
                          <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3.5 sm:p-4 text-xs">
                            <label className="flex items-start gap-2.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={deferRefundDecision}
                                onChange={(e) => setDeferRefundDecision(e.target.checked)}
                                className="mt-0.5 h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-500 accent-amber-600"
                              />
                              <div className="space-y-0.5">
                                <span className="font-bold text-amber-950 block">
                                  Settle booking now and review/process refund request later
                                </span>
                                <span className="text-amber-800 leading-relaxed block text-[11px]">
                                  Customer requested a refund for actual flown hours. You can settle the booking immediately now; the refund request will remain marked as <strong>Pending for Refund</strong> so you can review and process it later.
                                </span>
                              </div>
                            </label>
                          </div>
                        )}

                        {/* Submit Button */}
                        <button
                          type="submit"
                          disabled={loading || !overrideConfirmed || Boolean(actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision)}
                          className={`w-full flex items-center justify-center gap-2 rounded-xl px-4 sm:px-6 py-3.5 sm:py-4 text-sm font-bold text-white shadow-md transition-all disabled:opacity-50 ${
                            overrideConfirmed && !(actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision)
                              ? 'bg-emerald-700 hover:bg-emerald-800 ring-2 ring-emerald-400'
                              : 'bg-slate-400 cursor-not-allowed'
                          }`}
                        >
                          <LoadingButtonContent
                            loading={loading}
                            loadingLabel="Overriding & Settling..."
                          >
                            <span className="material-symbols-outlined text-lg">bolt</span>
                            {actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision
                              ? 'Choose Refund Decision (Above) or Check Settle Later'
                              : overrideConfirmed
                              ? `Override, Approve & Settle (${formattedTotal})`
                              : 'Check Override Box Above to Settle'}
                          </LoadingButtonContent>
                        </button>
                      </div>
                    ) : remainingBalanceCents > 0 ? (
                      /* CASE 2: Enforce Minimum Billing / Outstanding Balance Required (Not yet asked clarification) */
                      <div className="space-y-4">
                        <div className="rounded-xl border border-amber-300 bg-amber-50/90 p-5 text-xs text-amber-950 space-y-3">
                          <div className="flex items-center gap-2 font-bold text-amber-900 text-sm">
                            <span className="material-symbols-outlined text-xl text-amber-600">payments</span>
                            <span>Remaining Balance Required: {formattedDifference}</span>
                          </div>
                          <p className="text-xs leading-relaxed opacity-95">
                            You have selected <strong>{currentVdoNum.toFixed(1)} hrs</strong>{' '}
                            {isMultiDayBooking && currentVdoNum === minimumVdoHours ? '(4h/day minimum policy enforced)' : ''}. The recalculated total settlement is{' '}
                            <strong>{formattedTotal}</strong>. The customer paid{' '}
                            <strong>{(effectiveUpfrontPaidCents / 100).toLocaleString('en-AU', { style: 'currency', currency: 'AUD' })}</strong> upfront.
                          </p>
                          <p className="text-[11px] text-amber-900 leading-relaxed font-semibold">
                            Clicking the button below will change the record status to <strong>Needs Clarification</strong>, update the invoice to <strong>{formattedTotal}</strong>, and automatically email the customer with payment details for the remaining <strong>{formattedDifference}</strong>.
                          </p>
                          <div className="pt-1">
                            <label className="text-[11px] font-bold text-amber-900 block mb-1">
                              Additional Instructions for Pilot (Optional):
                            </label>
                            <textarea
                              value={correctionReason}
                              onChange={(e) => setCorrectionReason(e.target.value)}
                              rows={2}
                              placeholder="Optional extra message to append to the customer notification..."
                              className="w-full rounded-lg border border-amber-300 bg-white p-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none"
                            />
                          </div>
                        </div>

                        {/* Submit Button for Requesting Remaining Payment */}
                        <button
                          type="submit"
                          disabled={loading}
                          className="w-full flex items-center justify-center gap-2 rounded-xl bg-amber-600 hover:bg-amber-700 px-4 sm:px-6 py-3.5 sm:py-4 text-sm font-bold text-white shadow-md transition-all disabled:opacity-50"
                        >
                          <LoadingButtonContent
                            loading={loading}
                            loadingLabel="Requesting Payment & Notifying Customer..."
                          >
                            <span className="material-symbols-outlined text-lg">forward_to_inbox</span>
                            {isMultiDayBooking && currentVdoNum === minimumVdoHours
                              ? `Enforce Minimum & Request Payment (${formattedDifference})`
                              : `Request Remaining Payment (${formattedDifference})`}
                          </LoadingButtonContent>
                        </button>

                        {vdoTotal != null && Number(vdoTotal) !== currentVdoNum && (
                          <div className="text-center pt-1">
                            <button
                              type="button"
                              onClick={() => setEditedVdoTotal(String(vdoTotal))}
                              className="text-xs text-slate-500 hover:text-slate-800 underline font-medium"
                            >
                              Prefer to bill actual hours ({Number(vdoTotal).toFixed(1)} hrs) and approve directly?
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      /* CASE 3: Fully Paid / Bill Actual Flown (remainingBalanceCents === 0) */
                      <div className="space-y-6">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <label
                            className={`flex items-center gap-3 p-4 rounded-xl border-2 cursor-pointer transition-all ${
                              approvalMode === 'standard'
                                ? 'border-emerald-500 bg-emerald-50/40 text-emerald-950'
                                : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                            }`}
                          >
                            <input
                              type="radio"
                              name="approvalMode"
                              value="standard"
                              checked={approvalMode === 'standard'}
                              onChange={() => setApprovalMode('standard')}
                              className="accent-emerald-600"
                            />
                            <div>
                              <p className="text-xs font-bold">Approve as Submitted</p>
                              <p className="text-[11px] text-slate-500">
                                Readings are correct. Approve the flight and mark the invoice as paid
                              </p>
                            </div>
                          </label>

                          <label
                            className={`flex items-center gap-3 p-4 rounded-xl border-2 cursor-pointer transition-all ${
                              approvalMode === 'correction'
                                ? 'border-amber-500 bg-amber-50/40 text-amber-950'
                                : 'border-slate-200 bg-white hover:border-slate-300 text-slate-700'
                            }`}
                          >
                            <input
                              type="radio"
                              name="approvalMode"
                              value="correction"
                              checked={approvalMode === 'correction'}
                              onChange={() => setApprovalMode('correction')}
                              className="accent-amber-600"
                            />
                            <div>
                              <p className="text-xs font-bold">Approve with Correction</p>
                              <p className="text-[11px] text-slate-500">
                                Readings were changed. Approve with a note explaining the correction
                              </p>
                            </div>
                          </label>
                        </div>

                        {/* Correction Reason: ONLY displayed when "Approve with Correction" is chosen (Image 3) */}
                        {approvalMode === 'correction' && (
                          <div className="space-y-2 p-4 rounded-xl border border-amber-200 bg-amber-50/60">
                            <label className="text-xs font-bold text-amber-900 block">
                              Correction Reason <span className="text-rose-500">*</span>
                            </label>
                            <textarea
                              value={correctionReason}
                              onChange={(e) => setCorrectionReason(e.target.value)}
                              rows={2}
                              placeholder="Explain why an admin correction was made to the flight readings or landings..."
                              className="w-full rounded-lg border border-amber-300 bg-white p-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none"
                            />
                          </div>
                        )}

                        {/* Settle Now & Decide Refund Later Checkbox (Image 1) */}
                        {actualHoursRefundRequest?.requested && refundDecision === null && (
                          <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3.5 sm:p-4 text-xs">
                            <label className="flex items-start gap-2.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={deferRefundDecision}
                                onChange={(e) => setDeferRefundDecision(e.target.checked)}
                                className="mt-0.5 h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-500 accent-amber-600"
                              />
                              <div className="space-y-0.5">
                                <span className="font-bold text-amber-950 block">
                                  Settle booking now and review/process refund request later
                                </span>
                                <span className="text-amber-800 leading-relaxed block text-[11px]">
                                  Customer requested a refund for actual flown hours. You can settle the booking immediately now; the refund request will remain marked as <strong>Pending for Refund</strong> so you can review and process it later.
                                </span>
                              </div>
                            </label>
                          </div>
                        )}

                        {/* Submit Button for Standard Approval */}
                        <button
                          type="submit"
                          disabled={loading || Boolean(actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision)}
                          className="w-full flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 sm:px-6 py-3.5 sm:py-4 text-sm font-bold text-white shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                        >
                          <LoadingButtonContent
                            loading={loading}
                            loadingLabel="Approving Flight..."
                          >
                            <span className="material-symbols-outlined text-lg">verified</span>
                            {actualHoursRefundRequest?.requested && refundDecision === null && !deferRefundDecision
                              ? 'Choose Refund Decision (Above) or Check Settle Later'
                              : `Approve Flight & Mark as Paid (${formattedTotal})`}
                          </LoadingButtonContent>
                        </button>
                      </div>
                    )}
                  </form>
                )}

                {/* ── Decline / Request Fix View ────────────────────────────────────── */}
                {activeDecision === 'clarify' && (
                  <form onSubmit={handleClarify} className="space-y-6">
                    {/* Pre-fill Quick Button for Multi-Day Minimum Difference */}
                    {isMultiDayBooking && remainingBalanceCents > 0 && (
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 p-3.5 rounded-xl bg-amber-100/80 border border-amber-300 text-xs text-amber-950">
                        <div className="flex items-center gap-2 font-bold">
                          <span className="material-symbols-outlined text-base text-amber-700">auto_fix_high</span>
                          <span>Multi-Day Minimum Difference: {formattedDifference}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setClarifyCategory('meter_reading_mismatch')
                            setClarifyMessage(
                              `Under our multi-day booking policy (4h/day minimum), this ${bookingDays}-day rental requires a minimum of ${minimumVdoHours.toFixed(
                                1
                              )} VDO flight hours. Your flight record has been updated to ${minimumVdoHours.toFixed(
                                1
                              )} hours (${formattedTotal}). As $${(effectiveUpfrontPaidCents / 100).toFixed(
                                2
                              )} was paid upfront, the remaining balance of ${formattedDifference} is now due. Please settle via the pilot portal or direct bank transfer.`
                            )
                          }}
                          className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] shadow-sm transition-all w-full sm:w-auto text-center"
                        >
                          Insert Pre-Filled Minimum Payment Message
                        </button>
                      </div>
                    )}

                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-bold text-slate-700 block">
                          Reason / Category <span className="text-[11px] font-normal text-slate-500">(Optional)</span>
                        </label>
                        {clarifyCategory && (
                          <button
                            type="button"
                            onClick={() => setClarifyCategory('')}
                            className="text-[11px] text-amber-700 hover:text-amber-900 font-semibold"
                          >
                            Clear
                          </button>
                        )}
                      </div>

                      <div className="relative" ref={categoryDropdownRef}>
                        <button
                          type="button"
                          onClick={() => setCategoryDropdownOpen((prev) => !prev)}
                          className={`w-full flex items-center justify-between rounded-xl border bg-white p-3 text-xs text-left transition-all ${
                            categoryDropdownOpen
                              ? 'border-amber-500 ring-2 ring-amber-500/20 shadow-sm'
                              : 'border-slate-200 hover:border-slate-300 shadow-sm'
                          }`}
                        >
                          {clarifyCategory ? (
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="material-symbols-outlined text-amber-600 text-base shrink-0">
                                {CATEGORY_ICONS[clarifyCategory] || 'help_outline'}
                              </span>
                              <span className="font-semibold text-slate-900 truncate">
                                {CLARIFICATION_CATEGORY_LABELS[clarifyCategory]}
                              </span>
                            </div>
                          ) : (
                            <span className="text-slate-400">Select reason category (optional)...</span>
                          )}
                          <span className={`material-symbols-outlined text-slate-400 transition-transform duration-200 ${categoryDropdownOpen ? 'rotate-180 text-amber-600' : ''}`}>
                            keyboard_arrow_down
                          </span>
                        </button>

                        {categoryDropdownOpen && (
                          <div className="absolute z-30 left-0 right-0 mt-1.5 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl space-y-0.5 max-h-60 overflow-y-auto">
                            {CATEGORIES.map(([key, label]) => {
                              const isSelected = clarifyCategory === key
                              const icon = CATEGORY_ICONS[key] || 'help_outline'
                              return (
                                <button
                                  key={key}
                                  type="button"
                                  onClick={() => {
                                    setClarifyCategory(key)
                                    setCategoryDropdownOpen(false)
                                  }}
                                  className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-xs transition-colors text-left ${
                                    isSelected
                                      ? 'bg-amber-50 font-bold text-amber-950 border border-amber-200/80'
                                      : 'text-slate-700 hover:bg-slate-50 hover:text-slate-900'
                                  }`}
                                >
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <span className={`material-symbols-outlined text-base ${isSelected ? 'text-amber-700' : 'text-slate-400'}`}>
                                      {icon}
                                    </span>
                                    <span className="truncate">{label}</span>
                                  </div>
                                  {isSelected && (
                                    <span className="material-symbols-outlined text-amber-600 text-sm shrink-0">check</span>
                                  )}
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>

                      {/* Quick Select Chips */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span className="text-[11px] text-slate-400 font-medium mr-0.5">Quick select:</span>
                        {CATEGORIES.map(([key, label]) => {
                          const isSelected = clarifyCategory === key
                          return (
                            <button
                              key={key}
                              type="button"
                              onClick={() => setClarifyCategory(isSelected ? '' : key)}
                              className={`px-2.5 py-1 rounded-lg text-[11px] transition-all ${
                                isSelected
                                  ? 'bg-amber-100 text-amber-950 border border-amber-300 font-bold shadow-xs'
                                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 border border-slate-200'
                              }`}
                            >
                              {label}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="text-xs font-bold text-slate-700 block">
                        Instructions for Pilot <span className="text-[11px] font-normal text-slate-500">(Optional)</span>
                      </label>
                      <textarea
                        value={clarifyMessage}
                        onChange={(e) => setClarifyMessage(e.target.value)}
                        rows={3}
                        placeholder="Explain clearly what needs correction (e.g. Please check landing count, flight meter hours, or settle outstanding payment)..."
                        className="w-full rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20 focus:outline-none shadow-sm"
                      />
                    </div>

                    {isModifiedFromInitial && (
                      <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs text-blue-900 space-y-1">
                        <p className="font-bold flex items-center gap-1.5">
                          <span className="material-symbols-outlined text-base text-blue-600">tune</span>
                          Adjusted Readings will be Saved
                        </p>
                        <p className="text-[11px] text-blue-800 leading-relaxed">
                          Your updated meter readings and recalculated total ({formattedTotal}) will be saved to the invoice and notified to the customer in their email and pilot portal.
                        </p>
                      </div>
                    )}

                    <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-xs text-amber-800 space-y-1">
                      <p className="font-bold flex items-center gap-1.5">
                        <span className="material-symbols-outlined text-base">info</span>
                        Customer Clarification Notice
                      </p>
                      <p className="text-[11px] leading-relaxed">
                        Sending this request will update the record status to <strong>Needs Clarification</strong>, dispatch an immediate email with your notes and updated invoice amount ({formattedTotal}) to <strong>{customerEmail}</strong>, and unlock the pilot portal for resubmission or remaining payment.
                      </p>
                    </div>

                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full flex items-center justify-center gap-2 rounded-xl bg-amber-500 hover:bg-amber-600 px-4 sm:px-6 py-3.5 sm:py-4 text-sm font-bold text-white shadow-md transition-all disabled:opacity-50"
                    >
                      <LoadingButtonContent loading={loading} loadingLabel="Sending Clarification Request...">
                        <span className="material-symbols-outlined text-lg">forward_to_inbox</span>
                        Send Clarification Request / Decline ({formattedTotal})
                      </LoadingButtonContent>
                    </button>
                  </form>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* ── Document Viewer Modals ───────────────────────────────────────────── */}
      {evidenceViewerOpen && evidenceFiles.length > 0 && (
        <DocumentViewerModal
          isOpen={evidenceViewerOpen}
          onClose={() => setEvidenceViewerOpen(false)}
          files={evidenceFiles}
          initialIndex={0}
          title="Flight Record Meter &amp; Evidence Photos"
        />
      )}

      {bankReceiptViewerOpen && receiptFiles.length > 0 && (
        <DocumentViewerModal
          isOpen={bankReceiptViewerOpen}
          onClose={() => setBankReceiptViewerOpen(false)}
          files={receiptFiles}
          initialIndex={0}
          title="Uploaded Bank Transfer Receipt Proof"
        />
      )}
    </div>
  )
}
