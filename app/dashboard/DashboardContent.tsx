'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import ModalPortal from '@/components/ModalPortal'
import { useRouter } from 'next/navigation'
import type { User } from '@supabase/supabase-js'
import type { BlockTimePackage, Profile, UserDocument, VerificationEvent } from '@/lib/supabase/types'
import type { BookingReadinessDecision } from '@/lib/booking-readiness'
import { evaluateBookingDocumentsReadiness } from '@/lib/booking-readiness'
import { getDocumentProgressSnapshot } from '@/lib/document-progress'
import {
  getJourneyStepIndex,
  type DashboardActionState,
  type DashboardFlightSnapshot,
  type DashboardJourneyStep,
  type DashboardTone,
} from '@/lib/dashboard/dashboard-action-state'
import { formatDashboardDate, formatDashboardTimestamp, formatDateFromISO, formatDateFromISOShort } from '@/lib/formatDateTime'
import { formatSydTime } from '@/lib/utils/sydney-time'
import DashboardNextActionPanel from '@/components/customer/dashboard/DashboardNextActionPanel'
import SuccessModal from '@/components/ui/SuccessModal'
import BlockTimeTopupCard from './pricing/BlockTimeTopupCard'
import { pendingPurchaseDisplay } from '@/lib/payments/block-time-purchase-status'
import { createBlockTimePurchaseIntent } from '@/app/actions/payment'
import CampaignOfferNote from '@/components/CampaignOfferNote'
import type { CampaignOffers } from '@/lib/promotions'
import { createBlockTimeBankTransferPurchase } from '@/app/actions/block-time-bank-transfer'
import { ONLINE_PAYMENTS_ENABLED } from '@/lib/payments/online-payments'

// ── Exported types ────────────────────────────────────────────────────────────

export type CheckoutInvoiceData = {
  invoiceId: string
  invoiceStatus?: string | null
  subtotalCents: number
  advanceAppliedCents: number
  totalPaidCents: number
  currentCreditCents: number
  displayAmountDueCents: number
  checkoutOutcome: string | null
  checkoutDurationHours: number | null
  landingSubtotalCents: number
  bankTransferStatus?: string | null
  bankTransferNote?: string | null
  landingCharges: {
    airportIcao: string
    airportName: string
    landingCount: number
    unitAmountCents: number
    totalAmountCents: number
  }[]
}

export type BlockTimeSummary = {
  totalActiveHoursRemaining: number
  activePurchaseCount: number
  pendingPurchaseCount: number
  earliestExpiry: string | null
  latestPurchase: {
    id: string
    packageId?: string
    packageName: string
    hoursPurchased: number
    hoursRemaining?: number
    ratePerHour?: number
    expiresAt?: string
    validityDays?: number
    purchasedAt: string
    status: 'pending' | 'active' | 'exhausted' | 'expired' | 'refunded'
    receiptStatus?: string | null
    bonusHours?: number
    isPromotion?: boolean
    campaignName?: string | null
    freeCheckoutIncluded?: boolean
    canTopup?: boolean
  } | null
}

// ── Props ─────────────────────────────────────────────────────────────────────

type Props = {
  user: User
  profile: Profile | null
  documents: UserDocument[]
  events: VerificationEvent[]
  isFirstLogin: boolean
  mustChangePassword?: boolean
  passwordUpdated?: boolean
  checkoutBookingId?: string | null
  checkoutInvoice?: CheckoutInvoiceData | null
  activeBooking?: { id: string; status: string } | null
  dashboardActionState: DashboardActionState
  flightSnapshotBooking?: DashboardFlightSnapshot | null
  bookingReadiness?: BookingReadinessDecision | null
  blockTimeSummary?: BlockTimeSummary | null
  allBlockTimePackages?: BlockTimePackage[]
  /** Live sale offers per package, if a campaign is running. */
  campaign?: CampaignOffers | null
  initialPackageSlug?: string | null
  flashNotice?: { kind: 'success'; title: string; message: string; actionLabel?: string; actionUrl?: string } | null
  newlyPurchasedInvoicePdfUrl?: string | null
}

function heroPillStyle(tone: DashboardTone): React.CSSProperties {
  if (tone === 'danger') return { background: 'rgba(239,68,68,0.15)', borderColor: 'rgba(248,113,113,0.40)', color: '#fecaca' }
  if (tone === 'warning') return { background: 'rgba(245,158,11,0.15)', borderColor: 'rgba(245,158,11,0.35)', color: '#fcd34d' }
  if (tone === 'success') return { background: 'rgba(52,211,153,0.16)', borderColor: 'rgba(52,211,153,0.40)', color: '#bbf7d0' }
  if (tone === 'info') return { background: 'rgba(59,130,246,0.16)', borderColor: 'rgba(96,165,250,0.38)', color: '#bfdbfe' }
  return { background: 'rgba(148,163,184,0.16)', borderColor: 'rgba(148,163,184,0.38)', color: '#e2e8f0' }
}

function heroButtonStyle(tone: DashboardTone): string {
  if (tone === 'danger') return 'bg-red-600 hover:bg-red-700 text-white'
  if (tone === 'warning') return 'bg-[#f59e0b] hover:bg-[#e08c00] text-white'
  if (tone === 'success') return 'bg-emerald-600 hover:bg-emerald-700 text-white'
  if (tone === 'info') return 'bg-[#1a4fd6] hover:bg-[#1847be] text-white'
  return 'bg-white/15 hover:bg-white/25 text-white'
}

function heroIcon(tone: DashboardTone): string {
  if (tone === 'danger') return 'warning'
  if (tone === 'success') return 'check_circle'
  if (tone === 'info') return 'info'
  return 'flight_takeoff'
}

function getSnapshotStatusDisplay(
  snapshot: DashboardFlightSnapshot,
  actionState: DashboardActionState,
): { label: string; textColor: string; dotColor: string } {
  if (actionState.statusKey === 'post_flight_records_due') {
    return { label: 'Post-Flight Records Due', textColor: 'text-amber-300', dotColor: '#fbbf24' }
  }
  if (actionState.statusKey === 'post_flight_under_review') {
    return { label: 'Under Review', textColor: 'text-blue-300', dotColor: '#60a5fa' }
  }
  if (actionState.statusKey === 'post_flight_clarification_required') {
    return { label: 'Clarification Needed', textColor: 'text-orange-300', dotColor: '#fdba74' }
  }
  if (actionState.statusKey === 'booking_payment_required') {
    return { label: 'Payment Required', textColor: 'text-orange-300', dotColor: '#fb923c' }
  }
  if (actionState.statusKey === 'block_time_landing_fee_required') {
    return { label: 'Landing Fee Pending', textColor: 'text-orange-300', dotColor: '#fb923c' }
  }
  if (actionState.statusKey === 'booking_payment_proof_under_review') {
    return { label: 'Payment Proof Under Review', textColor: 'text-blue-300', dotColor: '#60a5fa' }
  }
  if (actionState.statusKey === 'checkout_payment_required') {
    return { label: 'Payment Required', textColor: 'text-orange-300', dotColor: '#fb923c' }
  }
  if (actionState.statusKey === 'checkout_payment_proof_under_review') {
    return { label: 'Payment Proof Under Review', textColor: 'text-blue-300', dotColor: '#60a5fa' }
  }
  if (actionState.statusKey === 'checkout_reschedule_requested') {
    return { label: 'Reschedule Under Review', textColor: 'text-amber-300', dotColor: '#fbbf24' }
  }
  if (actionState.statusKey === 'upcoming_booking_confirmed') {
    return { label: 'Confirmed', textColor: 'text-emerald-300', dotColor: '#34d399' }
  }
  if (snapshot.bookingType === 'checkout') {
    if (snapshot.status === 'checkout_requested') return { label: 'Awaiting Review', textColor: 'text-blue-300', dotColor: '#60a5fa' }
    if (snapshot.status === 'checkout_confirmed') return { label: 'Confirmed', textColor: 'text-emerald-300', dotColor: '#34d399' }
    if (snapshot.status === 'checkout_completed_under_review') return { label: 'Awaiting Outcome', textColor: 'text-amber-300', dotColor: '#fbbf24' }
    if (snapshot.status === 'checkout_payment_required') return { label: 'Payment Required', textColor: 'text-orange-300', dotColor: '#fb923c' }
    return { label: 'Checkout Flight', textColor: 'text-blue-300', dotColor: '#60a5fa' }
  }
  if (['confirmed', 'ready_for_dispatch', 'dispatched'].includes(snapshot.status)) return { label: 'Confirmed', textColor: 'text-emerald-300', dotColor: '#34d399' }
  if (['awaiting_flight_record', 'flight_record_overdue'].includes(snapshot.status)) return { label: 'Awaiting Record', textColor: 'text-amber-300', dotColor: '#fbbf24' }
  if (['pending_post_flight_review', 'needs_clarification'].includes(snapshot.status)) return { label: 'Under Review', textColor: 'text-blue-300', dotColor: '#60a5fa' }
  if (snapshot.status === 'post_flight_approved') return { label: 'Flight Approved', textColor: 'text-emerald-300', dotColor: '#34d399' }
  return { label: snapshot.status.replace(/_/g, ' '), textColor: 'text-slate-300', dotColor: '#94a3b8' }
}

function getStepState(stepId: DashboardJourneyStep, currentStep: DashboardJourneyStep): 'completed' | 'current' | 'upcoming' | 'locked' {
  const currentIndex = getJourneyStepIndex(currentStep)
  const stepIndex = getJourneyStepIndex(stepId)

  if (stepIndex < currentIndex) return 'completed'
  if (stepIndex === currentIndex) return 'current'
  if (stepId === 'ready') return 'locked'
  return 'upcoming'
}

function PilotJourneyStrip({ currentStep }: { currentStep: DashboardJourneyStep }) {
  const steps = [
    {
      id: 'account',
      label: 'Account Created',
      sublabel: getStepState('account', currentStep) === 'completed' ? 'Completed' : 'Upcoming',
      icon: 'person',
      state: getStepState('account', currentStep),
    },
    {
      id: 'documents',
      label: 'Documents',
      sublabel:
        getStepState('documents', currentStep) === 'current'
          ? 'In Progress'
          : getStepState('documents', currentStep) === 'completed'
            ? 'Completed'
            : 'Upcoming',
      icon: 'description',
      state: getStepState('documents', currentStep),
    },
    {
      id: 'checkout',
      label: 'Checkout',
      sublabel:
        getStepState('checkout', currentStep) === 'current'
          ? 'Required'
          : getStepState('checkout', currentStep) === 'completed'
            ? 'Completed'
            : 'Upcoming',
      icon: 'flight_takeoff',
      state: getStepState('checkout', currentStep),
    },
    {
      id: 'approved',
      label: 'Approved',
      sublabel:
        getStepState('approved', currentStep) === 'current'
          ? 'Pending'
          : getStepState('approved', currentStep) === 'completed'
            ? 'Completed'
            : 'Upcoming',
      icon: 'verified',
      state: getStepState('approved', currentStep),
    },
    {
      id: 'ready',
      label: 'Ready to Fly',
      sublabel: getStepState('ready', currentStep) === 'completed' ? 'Unlocked' : 'Locked',
      icon: 'local_airport',
      state: getStepState('ready', currentStep),
    },
  ] as const

  return (
    <section className="relative bg-[#eef4ff] border border-[#dbeafe] rounded-2xl p-6 md:p-8" style={{ boxShadow: '0 4px 40px rgba(2,10,22,0.08)' }}>
      <div className="flex flex-col md:flex-row md:items-center gap-5 md:gap-8">
        <div className="flex flex-col gap-1 md:min-w-[160px]">
          <div className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#1a4fd6]">
            PILOT JOURNEY
          </div>
          <div className="text-[22px] font-semibold leading-snug text-[#152d5a]" style={{ fontFamily: 'Newsreader, Georgia, serif' }}>
            Your path to<br />flying solo
          </div>
        </div>

        <div className="flex items-start flex-1 overflow-x-auto scrollbar-none">
          {steps.map((step, index) => (
            <div key={step.id} className="flex items-start flex-1 min-w-0">
              <div className="flex flex-col items-center gap-1.5 flex-shrink-0">
                <div
                  className={`w-8 h-8 md:w-10 md:h-10 rounded-full flex items-center justify-center flex-shrink-0 ${
                    step.state === 'completed'
                      ? 'bg-[#1a4fd6] text-white'
                      : step.state === 'current'
                        ? 'bg-white border-2 border-[#f59e0b] text-[#f59e0b]'
                        : step.state === 'upcoming'
                          ? 'bg-[#f0f6ff] border border-[#152d5a]/15 text-[#94a3b8]'
                          : 'bg-[#f0f6ff] border border-[#152d5a]/10 text-[#c4c6ce]'
                  }`}
                >
                  <span className="material-symbols-outlined text-[14px] md:text-[16px]">{step.icon}</span>
                </div>
                <div className="text-center">
                  <div
                    className={`hidden md:block text-[11px] font-semibold leading-tight ${
                      step.state === 'completed' || step.state === 'current' ? 'text-[#152d5a]' : 'text-[#94a3b8]'
                    }`}
                  >
                    {step.label}
                  </div>
                  <div
                    className={`hidden text-[10px] leading-tight mt-0.5 ${
                      step.state === 'current' ? 'text-[#f59e0b] font-medium' : 'text-[#94a3b8]'
                    }`}
                  >
                    {step.sublabel}
                  </div>
                </div>
              </div>
              {index < steps.length - 1 && (
                <div className={`h-[2px] w-4 md:w-8 flex-shrink-0 mt-4 mx-1 rounded-full ${step.state === 'completed' ? 'bg-[#1a4fd6]' : 'bg-[#e2e8f0]'}`} />
              )}
            </div>
          ))}
          {/* Control tower — end of runway */}
          <div className="hidden md:block flex-shrink-0 flex items-center pl-0 ml-1">
            <img
              src="/CustomerDashboard/CustomerDashboard-tower.png"
              alt=""
              aria-hidden="true"
              className="w-auto object-contain"
              style={{
                height: '80px',
                filter: 'invert(45%) sepia(60%) saturate(300%) hue-rotate(190deg) brightness(1.1) opacity(0.45)',
              }}
            />
          </div>
        </div>
        {/* Mobile scroll hint — fade right edge */}
        <div className="md:hidden absolute right-0 top-0 bottom-0 w-8 bg-gradient-to-l from-[#eef4ff] to-transparent pointer-events-none" />
      </div>
    </section>
  )
}

// ── Recent activity strip ────────────────────────────────────────────────────

function formatActivityTimestamp(iso: string): string {
  return formatDashboardTimestamp(iso)
}

function getActivityChip(event: VerificationEvent): { label: string; tone: string; icon: string } {
  if (event.event_type === 'message') return { label: 'Message', tone: 'text-blue-700 bg-blue-50 border-blue-200', icon: 'chat_bubble' }
  if (event.event_type === 'on_hold') return { label: 'Action needed', tone: 'text-amber-700 bg-amber-50 border-amber-200', icon: 'schedule' }
  if (event.event_type === 'approved') return { label: 'Approved', tone: 'text-emerald-700 bg-emerald-50 border-emerald-200', icon: 'check_circle' }
  if (event.event_type === 'rejected') return { label: 'Rejected', tone: 'text-rose-700 bg-rose-50 border-rose-200', icon: 'cancel' }
  if (event.event_type === 'resubmitted') return { label: 'Resubmitted', tone: 'text-violet-700 bg-violet-50 border-violet-200', icon: 'refresh' }
  return { label: 'Update', tone: 'text-slate-700 bg-slate-50 border-slate-200', icon: 'notifications' }
}

function RecentActivityStrip({ events }: { events: VerificationEvent[] }) {
  const visibleEvents = events.slice(0, 4)

  return (
    <section className="rounded-2xl border border-[#152d5a]/10 bg-white p-5 md:p-6" style={{ boxShadow: '0 4px 40px rgba(2,10,22,0.08)' }}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold tracking-[0.18em] uppercase text-[#4b6390]">Recent Activity</p>
          <p className="mt-1 text-sm text-[#4b6390]">Latest updates from your pilot file and booking history.</p>
        </div>
      </div>

      {visibleEvents.length > 0 ? (
        <div className="mt-4 overflow-x-auto pb-1">
          <div className="flex min-w-max gap-3">
            {visibleEvents.map((event) => {
              const chip = getActivityChip(event)
              return (
                <article key={event.id} className="min-w-[260px] rounded-2xl border border-[#152d5a]/10 bg-[#f8fbff] p-4 flex-1">
                  <div className="flex items-start justify-between gap-3">
                    <div className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] ${chip.tone}`}>
                      <span className="material-symbols-outlined text-[13px]" style={{ fontVariationSettings: "'FILL' 1" }}>
                        {chip.icon}
                      </span>
                      {chip.label}
                    </div>
                    <span className="text-[11px] text-[#64748b]">{formatActivityTimestamp(event.created_at)}</span>
                  </div>
                  <h3 className="mt-3 text-[15px] font-semibold text-[#152d5a]">{event.title}</h3>
                  {event.body ? <p className="mt-1.5 text-sm leading-relaxed text-[#4b6390]">{event.body}</p> : null}
                </article>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="mt-4 rounded-2xl border border-dashed border-[#152d5a]/15 bg-[#f8fafc] p-5 text-sm text-[#4b6390]">
          No recent activity yet. Updates will appear here as your pilot file changes.
        </div>
      )}
    </section>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SnapshotRow({ icon, label, children }: { icon: string; label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2.5 border-b border-[#152d5a]/10 last:border-0">
      <span
        className="material-symbols-outlined text-[15px] flex-shrink-0 mt-0.5"
        style={{ color: 'rgba(75,99,144,0.75)', fontVariationSettings: "'wght' 300" }}
      >
        {icon}
      </span>
      <span className="text-[11px] uppercase tracking-[0.08em] text-[#64748b] w-24 flex-shrink-0 pt-0.5">{label}</span>
      <span className="text-[13px] text-[#152d5a] font-medium leading-snug">{children}</span>
    </div>
  )
}

function readinessTone(state: 'complete' | 'missing' | 'needs_review' | 'expired') {
  if (state === 'complete') {
    return { icon: 'check_circle', iconClassName: 'text-emerald-500', labelClassName: 'text-emerald-700', label: 'COMPLETE' }
  }
  if (state === 'expired') {
    return { icon: 'error', iconClassName: 'text-red-600', labelClassName: 'text-red-600', label: 'EXPIRED' }
  }
  if (state === 'needs_review') {
    return { icon: 'pending', iconClassName: 'text-blue-500', labelClassName: 'text-blue-700', label: 'NEEDS REVIEW' }
  }
  return { icon: 'radio_button_unchecked', iconClassName: 'text-slate-300', labelClassName: 'text-slate-500', label: 'MISSING' }
}

function progressStatusTone(status: 'not_started' | 'in_progress' | 'complete') {
  if (status === 'complete') {
    return { icon: 'check_circle', iconClassName: 'text-emerald-500', label: 'Complete', labelClassName: 'text-emerald-700' }
  }
  if (status === 'in_progress') {
    return { icon: 'pending', iconClassName: 'text-blue-500', label: 'In Progress', labelClassName: 'text-blue-700' }
  }
  return { icon: 'radio_button_unchecked', iconClassName: 'text-slate-300', label: 'Not Started', labelClassName: 'text-slate-500' }
}

// ── Main component ────────────────────────────────────────────────────────────

export default function DashboardContent({
  user,
  profile,
  documents,
  events,
  isFirstLogin: _isFirstLogin,
  mustChangePassword = false,
  passwordUpdated = false,
  checkoutBookingId,
  checkoutInvoice: _checkoutInvoice,
  activeBooking: _activeBooking,
  dashboardActionState,
  flightSnapshotBooking,
  bookingReadiness,
  blockTimeSummary,
  allBlockTimePackages = [],
  campaign = null,
  initialPackageSlug,
  flashNotice,
  newlyPurchasedInvoicePdfUrl,
}: Props) {
  const router = useRouter()
  const [successModalOpen, setSuccessModalOpen] = useState(Boolean(flashNotice) || passwordUpdated)
  const [showPackageModal, setShowPackageModal] = useState(Boolean(initialPackageSlug))
  const [showTopupModal, setShowTopupModal] = useState(false)
  const [selectedPackage, setSelectedPackage] = useState<BlockTimePackage | null>(() => {
    if (!initialPackageSlug) return null
    return (
      allBlockTimePackages.find(
        (p) => p.name.toLowerCase().replace(/\s+/g, '-') === initialPackageSlug.toLowerCase()
      ) ?? null
    )
  })
  const [purchasing, setPurchasing] = useState(false)
  const [purchaseError, setPurchaseError] = useState('')
  const toastNotice =
    flashNotice ??
    (passwordUpdated
      ? {
          kind: 'success' as const,
          title: 'Password updated successfully',
          message: 'Welcome to OZ Rent A Plane.',
          actionLabel: undefined,
          actionUrl: undefined,
        }
      : null)
  const toastEyebrow = flashNotice
    ? 'Block time purchase'
    : passwordUpdated
    ? 'Security'
    : undefined

  // Re-open only when a *different* notice arrives — toastNotice is rebuilt on
  // every render, so depending on the object would re-open it after closing.
  const toastKey = toastNotice ? `${toastNotice.title}|${toastNotice.message}` : ''
  useEffect(() => {
    if (!toastKey) return
    setSuccessModalOpen(true)
  }, [toastKey])

  // Automatically open the invoice PDF in a new tab upon successful purchase
  useEffect(() => {
    if (newlyPurchasedInvoicePdfUrl) {
      try {
        window.open(newlyPurchasedInvoicePdfUrl, '_blank')
      } catch (err) {
        console.error("Popup blocker prevented automatic PDF launch:", err)
      }
    }
  }, [newlyPurchasedInvoicePdfUrl])

  const displayName = profile?.full_name ?? user.email?.split('@')[0] ?? 'Pilot'
  const firstNameFromProfile = (profile?.first_name ?? '').trim()
  const firstName = firstNameFromProfile || displayName.split(' ')[0] || ''

  const actionState = dashboardActionState
  const heroAction = actionState.primaryAction ?? actionState.secondaryAction ?? null
  const snapshotStatus = flightSnapshotBooking ? getSnapshotStatusDisplay(flightSnapshotBooking, actionState) : null
  const latestDocsByType = documents.reduce((map, doc) => {
    const existing = map.get(doc.document_type)
    if (!existing || new Date(doc.updated_at).getTime() > new Date(existing.updated_at).getTime()) {
      map.set(doc.document_type, doc)
    }
    return map
  }, new Map<string, UserDocument>())
  const pilotLicenceDocument = latestDocsByType.get('pilot_licence') ?? null
  const documentReadinessItems = evaluateBookingDocumentsReadiness({
    documents,
    hasNightVfrRating: profile?.has_night_vfr_rating ?? null,
  })
  const documentProgress = getDocumentProgressSnapshot({
    documentReadinessItems,
    pilotLicenceDocument,
    lastFlightDate: profile?.last_flight_date ?? null,
    hasNightVfrRating: profile?.has_night_vfr_rating ?? null,
    termsAccepted: bookingReadiness?.currentTermsAccepted ?? false,
  })

  const hasPendingReviewDocuments = documentReadinessItems.some(
    (item) => item.state === 'needs_review',
  )
  const hasRejectedDocuments =
    documentProgress.bannerState === 'rejected' ||
    documentReadinessItems.some(
      (item) => item.state === 'needs_review' && item.detail.toLowerCase().startsWith('rejected'),
    )
  const hasExpiredDocuments = documentReadinessItems.some((item) => item.state === 'expired')
  const hasMissingDocuments =
    documentReadinessItems.some((item) => item.state === 'missing') ||
    documentProgress.statuses.some((status) => status !== 'complete')

  const allDocumentsApproved =
    documentProgress.allApproved &&
    documentProgress.bannerState === 'unlocked' &&
    documentReadinessItems.every((item) => item.state === 'complete')

  const isDocumentReadinessComplete =
    documentProgress.percent === 100 &&
    allDocumentsApproved &&
    !hasPendingReviewDocuments &&
    !hasRejectedDocuments &&
    !hasExpiredDocuments &&
    !hasMissingDocuments

  const showDocumentReadiness = !isDocumentReadinessComplete

  const isClearedToFly =
    profile?.pilot_clearance_status === 'cleared_to_fly' ||
    bookingReadiness?.clearanceStatus === 'cleared_to_fly'

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-5">
      {mustChangePassword && !passwordUpdated ? (
        <section className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p>Your account is using a temporary password. Please update it when you get a chance.</p>
            <Link href="/change-password" className="font-semibold text-amber-900 hover:text-amber-950">
              Update now →
            </Link>
          </div>
        </section>
      ) : null}

      {/* ─── SECTION 1: HERO CARD ────────────────────────────────────────────── */}
      <section
        data-hero="dashboard"
        className="relative overflow-hidden -mt-6"
        style={{
          minHeight: '380px',
          marginLeft: 'calc(-50vw + 50%)',
          marginRight: 'calc(-50vw + 50%)',
          width: '100vw',
          backgroundImage: 'url(/CustomerDashboard/CustomerDashboard-hero.png)',
          backgroundSize: 'cover',
          backgroundPosition: 'center right',
          boxShadow: '0 8px 64px rgba(2,10,22,0.18)',
        }}
      >
        <div
          className="absolute inset-0"
          style={{
            background: 'linear-gradient(90deg, rgba(8,20,50,0.82) 0%, rgba(8,20,50,0.65) 45%, rgba(8,20,50,0.15) 100%)',
          }}
        />

        <div className="relative z-10 max-w-[1440px] mx-auto px-3 md:px-4 lg:px-6 py-12 md:py-16">
          <div className="text-[11px] font-semibold tracking-[0.18em] uppercase text-[#f59e0b] mb-3 font-sans">
            DASHBOARD
          </div>
          <h1
            className="text-5xl md:text-6xl font-bold text-white leading-tight mb-4"
            style={{ fontFamily: 'Newsreader, Georgia, serif' }}
          >
            Welcome back,<br />
            Captain {firstName}
          </h1>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <div
              className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full border text-[13px] font-semibold"
              style={heroPillStyle(actionState.tone)}
            >
              <span className="material-symbols-outlined text-[14px]">{heroIcon(actionState.tone)}</span>
              {actionState.heroLabel}
            </div>
            {actionState.promoBadge ? (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-[#ffcf5c]/60 bg-[#ffcf5c]/15 px-3.5 py-1.5 text-[12.5px] font-semibold text-[#ffcf5c]">
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">sell</span>
                {actionState.promoBadge}
              </div>
            ) : null}

            {/* Tablet/Medium screen: Beside booking confirmed pill — Temporarily commented out
            <Link
              href="/dashboard/instructor"
              className="hidden sm:inline-flex xl:hidden items-center gap-1.5 px-3.5 py-1.5 rounded-full text-[12.5px] font-semibold font-sans transition-all duration-200 hover:brightness-110 shadow-xs"
              style={{
                backgroundColor: 'rgba(14, 165, 233, 0.15)',
                color: '#38BDF8',
                border: '1px solid #0EA5E9',
              }}
            >
              <span className="material-symbols-outlined text-[16px]">school</span>
              <span>Become an Instructor</span>
            </Link>
            */}
          </div>
          <p className="text-[15px] text-white/80 leading-relaxed mb-6 max-w-xl">
            {actionState.heroMessage}
          </p>
          {heroAction ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
              <button
                onClick={() => router.push(heroAction.href)}
                className={`inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl px-6 py-3 font-semibold transition-colors sm:w-auto ${heroButtonStyle(actionState.tone)}`}
              >
                <span
                  className="material-symbols-outlined text-[15px] leading-none"
                  style={{ fontVariationSettings: "'FILL' 1" }}
                >
                  {heroIcon(actionState.tone)}
                </span>
                {heroAction.label}
              </button>
              {actionState.secondaryAction && actionState.primaryAction && actionState.secondaryAction.label !== heroAction.label && (
                <button
                  onClick={() => router.push(actionState.secondaryAction!.href)}
                  className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl border border-white/30 bg-white/10 px-6 py-3 font-semibold text-white transition-colors hover:bg-white/20 sm:w-auto"
                >
                  {actionState.secondaryAction.label}
                </button>
              )}
              {/* Mobile screen: Below View Booking button — Temporarily commented out
              <Link
                href="/dashboard/instructor"
                className="sm:hidden inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl px-6 py-3 font-semibold transition-all duration-200 shadow-sm hover:brightness-110 text-center"
                style={{
                  backgroundColor: 'rgba(14, 165, 233, 0.15)',
                  color: '#38BDF8',
                  border: '1px solid #0EA5E9',
                }}
              >
                <span className="material-symbols-outlined text-[18px]">school</span>
                <span>Become an Instructor</span>
              </Link>
              */}
            </div>
          ) : null}
        </div>
        <div
          className="absolute bottom-0 left-0 right-0 h-8 pointer-events-none"
          style={{ background: 'linear-gradient(to bottom, transparent, rgba(13,27,62,0.3))' }}
        />
      </section>

      <DashboardNextActionPanel state={actionState} flightSnapshotBooking={flightSnapshotBooking ?? null} />

      {/* ─── SECTION 2: PILOT JOURNEY CARD (Only visible while un-cleared) ────── */}
      {!isClearedToFly && (
        <PilotJourneyStrip currentStep={actionState.journeyStep} />
      )}

      {/* ─── SECTION 2.5: BLOCK TIME BALANCE BANNER ──────────────────────────── */}
      {blockTimeSummary && (
        <section
          className="bg-white border border-[#152d5a]/10 rounded-2xl p-6 md:p-8 transition-all hover:shadow-[0_8px_30px_rgba(2,10,22,0.06)]"
          style={{ boxShadow: '0 4px 40px rgba(2,10,22,0.08)' }}
        >
          <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
            <div>
              <p className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#1a4fd6] font-sans">
                BLOCK TIME BALANCE
              </p>
              <h2
                className="text-[32px] md:text-[38px] font-normal leading-tight text-[#152d5a] mt-2"
                style={{ fontFamily: 'Newsreader, Georgia, serif' }}
              >
                {blockTimeSummary.activePurchaseCount > 0 ? (
                  `${blockTimeSummary.totalActiveHoursRemaining.toFixed(1)} hours remaining`
                ) : blockTimeSummary.latestPurchase?.status === 'expired' && (blockTimeSummary.latestPurchase.hoursRemaining ?? 0) > 0 ? (
                  <>
                    {(blockTimeSummary.latestPurchase.hoursRemaining ?? 0).toFixed(1)} hours left
                    <span className="ml-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-sans font-semibold text-slate-600 bg-slate-100 border border-slate-300 align-middle">
                      <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                      Expired
                    </span>
                  </>
                ) : (
                  `${blockTimeSummary.totalActiveHoursRemaining.toFixed(1)} hours remaining`
                )}
              </h2>
              <p className="text-[14px] text-[#4b6390] mt-1.5 font-sans">
                {blockTimeSummary.activePurchaseCount > 0 ? (
                  <>
                    You have {blockTimeSummary.totalActiveHoursRemaining.toFixed(1)} hours available across{' '}
                    <span className="font-semibold text-[#152d5a]">
                      {blockTimeSummary.activePurchaseCount} active{' '}
                      {blockTimeSummary.activePurchaseCount === 1 ? 'package' : 'packages'}
                    </span>
                    .
                  </>
                ) : blockTimeSummary.latestPurchase?.status === 'expired' ? (
                  <>
                    You had {(blockTimeSummary.latestPurchase.hoursRemaining ?? 0).toFixed(1)} hours remaining on{' '}
                    <span className="font-semibold text-[#152d5a]">{blockTimeSummary.latestPurchase.packageName}</span>, which expired on {formatDateFromISO(blockTimeSummary.latestPurchase.expiresAt)}.
                  </>
                ) : (
                  <>
                    You have 0.0 hours available across 0 active packages.
                  </>
                )}
              </p>
            </div>

            {/* Badges and Buy More CTA */}
            <div className="flex flex-wrap items-center gap-2 md:mt-2 font-sans">
              {blockTimeSummary.activePurchaseCount > 0 ? (
                <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-100 shadow-sm">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  {blockTimeSummary.activePurchaseCount} active
                </span>
              ) : blockTimeSummary.latestPurchase?.status === 'expired' ? (
                <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold text-slate-600 bg-slate-100 border border-slate-200 shadow-sm">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                  Expired
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold text-slate-600 bg-slate-100 border border-slate-200 shadow-sm">
                  0 active
                </span>
              )}

              {blockTimeSummary.activePurchaseCount > 0 && blockTimeSummary.earliestExpiry ? (
                <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold text-[#4b6390] bg-[#f8fafc] border border-[#152d5a]/10 shadow-sm">
                  <span className="material-symbols-outlined text-[13px]">event</span>
                  Earliest expiry {formatDateFromISO(blockTimeSummary.earliestExpiry)}
                </span>
              ) : blockTimeSummary.latestPurchase?.status === 'expired' && blockTimeSummary.latestPurchase.expiresAt ? (
                <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold text-slate-600 bg-[#f8fafc] border border-[#152d5a]/10 shadow-sm">
                  <span className="material-symbols-outlined text-[13px]">event_busy</span>
                  Expired {formatDateFromISO(blockTimeSummary.latestPurchase.expiresAt)}
                </span>
              ) : null}

              {/* Add Hours to Existing Package CTA */}
              {blockTimeSummary.latestPurchase?.canTopup && (
                <button
                  type="button"
                  onClick={() => setShowTopupModal(true)}
                  className="inline-flex items-center gap-1 text-[12px] font-bold text-white bg-[#1a4fd6] hover:bg-[#153eb2] px-3.5 py-1.5 rounded-full shadow-sm transition-colors"
                >
                  Add Hours to {blockTimeSummary.latestPurchase.packageName}
                  <span className="material-symbols-outlined text-[14px]">add</span>
                </button>
              )}

              {/* Buy New Package CTA */}
              <button
                type="button"
                onClick={() => {
                  setSelectedPackage(null)
                  setPurchaseError('')
                  setShowPackageModal(true)
                }}
                className={`inline-flex items-center gap-1 text-[12px] font-bold px-3.5 py-1.5 rounded-full border transition-colors ${
                  blockTimeSummary.latestPurchase?.canTopup
                    ? 'text-[#1a4fd6] bg-[#f0f6ff] hover:bg-[#e0eeff] border-[#1a4fd6]/15'
                    : 'text-white bg-[#1a4fd6] hover:bg-[#153eb2] border-transparent shadow-sm'
                }`}
              >
                {blockTimeSummary.latestPurchase ? 'Buy Another Package' : 'Get Started with Block Time'}
                <span className="material-symbols-outlined text-[14px]">sell</span>
              </button>

              <Link
                href="/dashboard/purchases"
                className="inline-flex items-center gap-1 text-[12px] font-bold text-[#4b6390] hover:text-[#152d5a] px-3.5 py-1.5 bg-white/70 hover:bg-white rounded-full border border-[#152d5a]/10 transition-colors"
              >
                View purchase history
                <span className="material-symbols-outlined text-[14px]">chevron_right</span>
              </Link>
            </div>
          </div>

          {/* Inner Card: Latest Purchase details */}
          {blockTimeSummary.latestPurchase && (
            <div className="mt-6 border border-[#e2e8f0]/80 rounded-xl p-4 bg-[#f8fbff]/70 hover:bg-[#f8fbff] transition-colors flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
              <div className="font-sans">
                <p className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#1a4fd6]">
                  LATEST PURCHASE
                </p>
                <h3 className="text-[17px] font-semibold text-[#152d5a] mt-1">
                  {blockTimeSummary.latestPurchase.packageName}
                </h3>
                <p className="text-[12px] text-[#4b6390] mt-0.5">
                  {blockTimeSummary.latestPurchase.status === 'expired'
                    ? `${(blockTimeSummary.latestPurchase.hoursRemaining ?? 0).toFixed(1)}h remaining of ${blockTimeSummary.latestPurchase.hoursPurchased}h · Expired ${formatDateFromISO(blockTimeSummary.latestPurchase.expiresAt)}`
                    : `${blockTimeSummary.latestPurchase.hoursPurchased} hours bought on ${formatDateFromISO(blockTimeSummary.latestPurchase.purchasedAt)}.`}
                </p>
                {(() => {
                  const lp = blockTimeSummary.latestPurchase!
                  const bonus = lp.bonusHours ?? 0
                  if (!lp.isPromotion && bonus <= 0 && !lp.freeCheckoutIncluded) return null
                  return (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {lp.isPromotion ? (
                        <span className="rounded-full bg-[#0a1424] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#ffcf5c]">
                          {lp.campaignName ?? 'Sale'} package
                        </span>
                      ) : null}
                      {bonus > 0 ? (
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                          +{bonus} bonus {bonus === 1 ? 'hour' : 'hours'} · {lp.hoursPurchased + bonus} hours total
                        </span>
                      ) : null}
                      {lp.freeCheckoutIncluded ? (
                        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                          Free checkout flight included
                        </span>
                      ) : null}
                    </div>
                  )
                })()}
              </div>

              {/* Status Box */}
              {(() => {
                const lp = blockTimeSummary.latestPurchase!
                const pending = lp.status === 'pending' ? pendingPurchaseDisplay(lp.receiptStatus) : null
                return (
                  <div className="border border-[#e2e8f0] rounded-xl p-3 bg-white text-center min-w-[120px] max-w-full sm:max-w-[220px] shadow-sm flex flex-col items-center justify-center font-sans">
                    <p className="text-[9px] font-semibold tracking-[0.14em] uppercase text-[#64748b]">
                      STATUS
                    </p>
                    <div className="flex items-center gap-1.5 mt-1.5">
                      <span
                        className={`w-2 h-2 shrink-0 rounded-full ${
                          lp.status === 'active' ? 'bg-emerald-500' : pending ? pending.dotClass : 'bg-slate-400'
                        }`}
                      />
                      <span className="text-[13px] font-bold text-[#152d5a] capitalize leading-tight">
                        {pending ? pending.label : lp.status}
                      </span>
                    </div>
                    {pending ? (
                      <Link
                        href={`/dashboard/purchases/${lp.id}/bank-transfer`}
                        className="mt-2 text-[11px] font-semibold text-[#1a4fd6] hover:underline"
                      >
                        View payment status
                      </Link>
                    ) : null}
                  </div>
                )
              })()}
            </div>
          )}
        </section>
      )}

      {/* ─── MODAL: TOP UP CURRENT PACKAGE ──────────────────────────────────── */}
      {showTopupModal && blockTimeSummary?.latestPurchase && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-2 sm:p-4 md:p-6"
            onClick={() => setShowTopupModal(false)}
          >
            <div
              className="relative flex flex-col w-full max-w-xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[90vh] rounded-2xl sm:rounded-3xl border border-[#152d5a]/10 bg-white shadow-[0_24px_90px_rgba(2,10,22,0.32)] overflow-hidden"
              onClick={(event) => event.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between gap-3 px-4 py-3 sm:px-7 sm:py-5 border-b border-[#152d5a]/10 bg-white shrink-0">
                <div className="min-w-0 pr-1">
                  <p className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#1a4fd6] font-sans">
                    TOP UP PACKAGE
                  </p>
                  <h2
                    className="mt-0.5 text-[18px] sm:text-[23px] font-normal leading-tight text-[#152d5a] truncate sm:whitespace-normal"
                    style={{ fontFamily: 'Newsreader, Georgia, serif' }}
                  >
                    Add Hours to {blockTimeSummary.latestPurchase.packageName}
                  </h2>
                  <p className="mt-0.5 text-[11px] sm:text-[13px] text-[#4b6390] font-sans">
                    Locked-in rate: ${blockTimeSummary.latestPurchase.ratePerHour?.toFixed(0) ?? 320}/hr · Fuel & GST included
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowTopupModal(false)}
                  className="inline-flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-full border border-[#152d5a]/10 bg-[#f8fafc] text-[#4b6390] transition-colors hover:bg-[#eef4fb] hover:text-[#152d5a] shrink-0"
                  aria-label="Close"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
              </div>

              {/* Scrollable Body with isModal={true} */}
              <div className="flex-1 overflow-y-auto px-4 py-3.5 sm:px-7 sm:py-5">
                <BlockTimeTopupCard
                  purchaseId={blockTimeSummary.latestPurchase.id}
                  packageName={blockTimeSummary.latestPurchase.packageName}
                  hoursPurchased={blockTimeSummary.latestPurchase.hoursPurchased}
                  hoursRemaining={blockTimeSummary.latestPurchase.hoursRemaining ?? 0}
                  ratePerHour={blockTimeSummary.latestPurchase.ratePerHour ?? 320}
                  expiresAt={blockTimeSummary.latestPurchase.expiresAt ?? new Date().toISOString()}
                  validityDays={blockTimeSummary.latestPurchase.validityDays ?? 30}
                  isModal={true}
                />
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* ─── MODAL: BLOCK TIME PACKAGES (SELECT & CHECKOUT) ───────────────────── */}
      {showPackageModal ? (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 sm:p-4 md:p-6"
            onClick={() => {
              setShowPackageModal(false)
              setSelectedPackage(null)
            }}
          >
            <div
              className="relative flex flex-col w-full max-w-5xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[90vh] rounded-2xl sm:rounded-3xl border border-[#152d5a]/10 bg-white shadow-[0_24px_90px_rgba(2,10,22,0.32)] overflow-hidden"
              onClick={(event) => event.stopPropagation()}
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between gap-4 px-5 py-4 sm:px-7 sm:py-5 border-b border-[#152d5a]/10 bg-white shrink-0">
                <div>
                  <p className="text-[10px] font-semibold tracking-[0.18em] uppercase text-[#1a4fd6] font-sans">
                    BLOCK TIME
                  </p>
                  <h2
                    className="mt-0.5 text-[22px] sm:text-[26px] font-normal leading-tight text-[#152d5a]"
                    style={{ fontFamily: 'Newsreader, Georgia, serif' }}
                  >
                    {selectedPackage ? selectedPackage.name : 'Block Time Packages'}
                  </h2>
                  <p className="mt-0.5 text-[12px] sm:text-[13px] text-[#4b6390] font-sans">
                    {selectedPackage
                      ? 'Review package details and proceed to Stripe checkout.'
                      : 'Lock in your hourly rate and save on every flight. Fuel & GST included.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowPackageModal(false)
                    setSelectedPackage(null)
                  }}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-[#152d5a]/10 bg-[#f8fafc] text-[#4b6390] transition-colors hover:bg-[#eef4fb] hover:text-[#152d5a] shrink-0"
                  aria-label="Close"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
              </div>

              {/* Modal Scrollable Body */}
              <div className="flex-1 overflow-y-auto px-5 py-4 sm:px-7 sm:py-5">
                {selectedPackage ? (
                  /* Subview: Confirmation & Stripe checkout */
                  <div className="max-w-2xl mx-auto py-1">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedPackage(null)
                        setPurchaseError('')
                      }}
                      className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1a4fd6] hover:text-[#153eb2] mb-3"
                    >
                      <span className="material-symbols-outlined text-[16px]">arrow_back</span>
                      Choose a different package
                    </button>

                    <div className="rounded-2xl border border-[#1a4fd6]/15 bg-[#f8fbff] p-5 sm:p-6 shadow-xs">
                      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3 border-b border-[#152d5a]/10">
                        <div>
                          <h3
                            className="text-[24px] sm:text-[28px] font-normal text-[#152d5a]"
                            style={{ fontFamily: 'Newsreader, Georgia, serif' }}
                          >
                            {selectedPackage.name}
                          </h3>
                          <p className="text-[13px] text-[#4b6390] mt-0.5">
                            {selectedPackage.hours} flight hours package
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-[26px] font-bold text-[#1a4fd6]">
                            ${Number(selectedPackage.total_price).toLocaleString('en-AU')}
                          </p>
                          <p className="text-[11px] text-[#64748b]">Total (GST included)</p>
                        </div>
                      </div>

                      <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3 text-left font-sans">
                        <div className="rounded-xl border border-[#152d5a]/10 bg-white p-3">
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-[#4b6390]">Hourly Rate</p>
                          <p className="mt-1 text-[18px] font-bold text-[#152d5a]">${Number(selectedPackage.rate_per_hour).toFixed(0)}/hr</p>
                        </div>
                        <div className="rounded-xl border border-[#152d5a]/10 bg-white p-3">
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-[#4b6390]">Validity Period</p>
                          <p className="mt-1 text-[14px] font-semibold text-[#152d5a]">
                            {Math.round(selectedPackage.validity_days / 30) === 1
                              ? '1 month'
                              : `${Math.round(selectedPackage.validity_days / 30)} months`}
                          </p>
                        </div>
                        <div className="rounded-xl border border-[#152d5a]/10 bg-white p-3 col-span-2 sm:col-span-1">
                          <p className="text-[10px] font-semibold uppercase tracking-wider text-[#4b6390]">Savings vs $330/hr</p>
                          <p className="mt-1 text-[14px] font-bold text-emerald-600">
                            {330 - Number(selectedPackage.rate_per_hour) > 0
                              ? `Save $${(330 - Number(selectedPackage.rate_per_hour)).toFixed(0)}/hr`
                              : 'Standard Rate'}
                          </p>
                        </div>
                      </div>

                      {campaign ? <CampaignOfferNote name={campaign.name} offer={campaign.packages[selectedPackage.id]} /> : null}

                      <p className="mt-3 text-[12px] text-[#4b6390] font-sans">
                        All packages include fuel and GST. Landing fees are billed separately.
                      </p>
                    </div>

                    {purchaseError && (
                      <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3 text-[13px] text-red-700">
                        {purchaseError}
                      </div>
                    )}

                    <div className="mt-5 flex flex-col gap-2.5 font-sans">
                      {/* Block time can be bought before checkout clearance (lib/promotions.ts
                          canPurchaseBlockTime); only blocked/archived accounts are refused, server-side. */}
                      {profile?.account_status !== 'blocked' && profile?.account_status !== 'archived' ? (
                        <>
                          {/* Bank transfer is always available; it reserves the package and
                              opens the bank transfer page (reference + receipt upload). */}
                          <button
                            type="button"
                            disabled={purchasing}
                            onClick={async () => {
                              try {
                                setPurchasing(true)
                                setPurchaseError('')
                                await createBlockTimeBankTransferPurchase(selectedPackage.id)
                              } catch (err: any) {
                                setPurchasing(false)
                                setPurchaseError((err?.message || 'Failed to start the purchase.').replace(/^OVERAGE_UNPAID:\s*/, ''))
                              }
                            }}
                            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-[#f59e0b] px-6 py-3.5 text-[13px] font-bold uppercase tracking-[0.14em] text-white shadow-sm transition-all hover:bg-[#e08c00] disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {purchasing ? (
                              <>
                                <span className="material-symbols-outlined text-[18px] animate-spin">progress_activity</span>
                                <span>Starting...</span>
                              </>
                            ) : (
                              <>
                                <span className="material-symbols-outlined text-[18px]">account_balance</span>
                                <span>Pay by Bank Transfer (${Number(selectedPackage.total_price).toLocaleString('en-AU')})</span>
                              </>
                            )}
                          </button>
                          {ONLINE_PAYMENTS_ENABLED ? (
                            <button
                              type="button"
                              disabled={purchasing}
                              onClick={async () => {
                                try {
                                  setPurchasing(true)
                                  setPurchaseError('')
                                  await createBlockTimePurchaseIntent(selectedPackage.id)
                                } catch (err: any) {
                                  setPurchasing(false)
                                  setPurchaseError((err?.message || 'Failed to start Stripe checkout.').replace(/^OVERAGE_UNPAID:\s*/, ''))
                                }
                              }}
                              className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-[#152d5a]/15 bg-white px-6 py-3 text-[12px] font-bold uppercase tracking-[0.14em] text-[#152d5a] transition-all hover:bg-[#f8fafc] disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <span className="material-symbols-outlined text-[18px]">credit_card</span>
                              <span>Pay by Card (Stripe)</span>
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
                          <p className="font-semibold text-[13px]">Purchases unavailable</p>
                          <p className="text-[12px] mt-1 leading-relaxed">
                            Your account cannot purchase block time right now. Please contact OZ Rent A Plane.
                          </p>
                        </div>
                      )}
                      <p className="text-center text-[12px] text-[#64748b]">
                        {ONLINE_PAYMENTS_ENABLED
                          ? 'Bank transfer: you will get the account details and a payment reference on the next page. Card payments go through Stripe checkout.'
                          : 'You will get the account details and a payment reference on the next page. Online card payment is temporarily unavailable.'}
                      </p>
                    </div>
                  </div>
                ) : (
                  /* Subview: 4-Column on Desktop, 2-Column on Tablet, 1-Column on Mobile */
                  <div>
                    {allBlockTimePackages.length > 0 ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                        {allBlockTimePackages.map((pkg) => {
                          const savings = 330 - Number(pkg.rate_per_hour)
                          const validityText =
                            Math.round(pkg.validity_days / 30) === 1
                              ? '1 month validity'
                              : `${Math.round(pkg.validity_days / 30)} months validity`

                          return (
                            <div
                              key={pkg.id}
                              className="flex flex-col justify-between rounded-xl sm:rounded-2xl border border-[#152d5a]/10 bg-[#f8fbff] p-4 sm:p-5 shadow-[0_2px_12px_rgba(2,10,22,0.04)] hover:border-[#1a4fd6]/40 hover:shadow-[0_4px_20px_rgba(26,79,214,0.1)] transition-all group"
                            >
                              <div>
                                <div className="flex items-center justify-between gap-1.5">
                                  <h3
                                    className="text-[19px] sm:text-[21px] font-normal text-[#152d5a] group-hover:text-[#1a4fd6] transition-colors"
                                    style={{ fontFamily: 'Newsreader, Georgia, serif' }}
                                  >
                                    {pkg.name}
                                  </h3>
                                  <span className="inline-flex rounded-full bg-[#1a4fd6]/10 px-2 py-0.5 text-[10px] font-bold text-[#1a4fd6]">
                                    {pkg.hours}h
                                  </span>
                                </div>

                                <div className="mt-2.5 flex items-baseline gap-1">
                                  <span className="text-[26px] font-bold text-[#152d5a]">
                                    ${Number(pkg.rate_per_hour).toFixed(0)}
                                  </span>
                                  <span className="text-[12px] font-medium text-[#64748b]">/hr</span>
                                </div>

                                <p className="mt-0.5 text-[13px] font-semibold text-[#1a4fd6]">
                                  ${Number(pkg.total_price).toLocaleString('en-AU')} total
                                </p>

                                {campaign ? <CampaignOfferNote name={campaign.name} offer={campaign.packages[pkg.id]} /> : null}

                                <div className="mt-3 pt-3 border-t border-[#152d5a]/10 space-y-1.5 text-[11px] sm:text-[12px]">
                                  <p className="text-[#4b6390] flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-[14px] text-[#1a4fd6]">schedule</span>
                                    {validityText}
                                  </p>
                                  {savings > 0 ? (
                                    <p className="font-semibold text-emerald-600 flex items-center gap-1.5">
                                      <span className="material-symbols-outlined text-[14px]">trending_down</span>
                                      Save ${savings}/hr
                                    </p>
                                  ) : (
                                    <p className="text-[#64748b] flex items-center gap-1.5">
                                      <span className="material-symbols-outlined text-[14px]">check</span>
                                      Standard rate
                                    </p>
                                  )}
                                </div>
                              </div>

                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedPackage(pkg)
                                  setPurchaseError('')
                                }}
                                className="mt-4 w-full rounded-xl bg-[#f59e0b] px-3.5 py-2.5 text-[12px] sm:text-[13px] font-bold uppercase tracking-wider text-white transition-colors hover:bg-[#e08c00] shadow-sm flex items-center justify-center gap-1.5"
                              >
                                <span>Select</span>
                                <span className="material-symbols-outlined text-[14px]">arrow_forward</span>
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <div className="rounded-2xl border border-dashed border-[#152d5a]/15 bg-[#f8fbff] px-5 py-8 text-center">
                        <p className="text-[14px] font-medium text-[#152d5a] font-sans">
                          No block time packages are available right now.
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Modal Fixed Footer */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-5 py-3 sm:px-7 sm:py-3.5 border-t border-[#152d5a]/10 bg-[#f8fafc] shrink-0 text-[12px] text-[#4b6390] font-sans">
                <p>All packages include GST and fuel. Landing fees charged separately.</p>
                <button
                  type="button"
                  onClick={() => {
                    setShowPackageModal(false)
                    setSelectedPackage(null)
                  }}
                  className="inline-flex items-center justify-center rounded-xl border border-[#152d5a]/10 bg-white px-3.5 py-1.5 text-[12px] font-semibold text-[#152d5a] transition-colors hover:bg-[#f1f5f9] self-start sm:self-auto"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      ) : null}

      {/* ─── SECTION 3: UPCOMING BOOKING + DOCUMENT READINESS ───────────────── */}
      <div className={showDocumentReadiness ? "grid grid-cols-1 gap-5 lg:grid-cols-2" : "grid grid-cols-1 gap-5"}>
        <div
          className="relative rounded-2xl overflow-hidden bg-white border border-[#152d5a]/10"
          style={{
            boxShadow: '0 4px 40px rgba(2,10,22,0.08)',
            minHeight: '320px',
          }}
        >
          <div className="absolute top-0 inset-x-0 z-20 h-[3px]" style={{ background: 'linear-gradient(90deg, rgba(96,165,250,0.55) 0%, rgba(96,165,250,0.04) 100%)' }} />

          <div className="relative z-20 p-5">
            <div className="flex items-center gap-2 mb-4">
              <span className="material-symbols-outlined text-[16px] text-[#1a4fd6]">calendar_month</span>
              <span className="text-[16px] font-semibold text-[#4b6390]">Upcoming Booking</span>
            </div>

            {flightSnapshotBooking ? (
              <div className="relative flex flex-col gap-3 flex-1">
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none select-none">
                  <img
                    src="/CustomerDashboard/CustomerDashboard-plane.png"
                    alt=""
                    aria-hidden="true"
                    style={{ width: '320px', height: 'auto', opacity: 0.18 }}
                    className="object-contain"
                  />
                </div>
                <div className="relative z-10 mb-6">
                  <SnapshotRow icon="flight_takeoff" label="Starts">
                    {formatDashboardDate(flightSnapshotBooking.scheduledStart)} · {formatSydTime(flightSnapshotBooking.scheduledStart)}
                  </SnapshotRow>
                  {flightSnapshotBooking.scheduledEnd && (
                    <SnapshotRow icon="flight_land" label="Ends">
                      {formatDashboardDate(flightSnapshotBooking.scheduledEnd)} · {formatSydTime(flightSnapshotBooking.scheduledEnd)}
                    </SnapshotRow>
                  )}
                  <SnapshotRow icon="flight" label="Aircraft">
                    {flightSnapshotBooking.aircraftRegistration
                      ? `Cessna 172 (${flightSnapshotBooking.aircraftRegistration})`
                      : 'Cessna 172'}
                  </SnapshotRow>
                  <SnapshotRow icon="label" label="Type">
                    {flightSnapshotBooking.bookingType === 'checkout' ? 'Checkout Flight' : 'Aircraft Booking'}
                  </SnapshotRow>
                  <SnapshotRow icon="verified" label="Status">
                    <span className={`inline-flex items-center gap-1.5 text-[12px] font-semibold ${snapshotStatus?.textColor ?? 'text-slate-300'}`}>
                      <span
                        className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                        style={{ background: snapshotStatus?.dotColor ?? '#94a3b8' }}
                      />
                      {snapshotStatus?.label ?? '—'}
                    </span>
                  </SnapshotRow>
                </div>
                <button
                  onClick={() => router.push(`/dashboard/bookings/${flightSnapshotBooking.id}`)}
                  className="relative z-10 inline-flex items-center gap-1.5 text-[11px] uppercase tracking-[0.12em] font-bold text-blue-400 hover:text-blue-300 transition-colors"
                >
                  View Booking Details
                  <span className="material-symbols-outlined text-[14px] leading-none">arrow_forward</span>
                </button>
              </div>
            ) : (() => {
              const bookingCardAction =
                actionState.primaryAction?.href === '/dashboard/bookings/new'
                  ? actionState.primaryAction
                  : actionState.primaryAction ?? actionState.secondaryAction ?? null

              return (
                <div>
                  <div className="relative flex justify-center items-center" style={{ height: '180px' }}>
                    <div
                      className="absolute rounded-full"
                      style={{
                        width: '160px',
                        height: '160px',
                        bottom: '0px',
                        left: '50%',
                        transform: 'translateX(-50%)',
                        background: 'rgba(219,234,254,0.55)',
                      }}
                    />
                    <img
                      src="/CustomerDashboard/CustomerDashboard-plane.png"
                      alt=""
                      aria-hidden="true"
                      className="relative z-10 object-contain"
                      style={{ width: '240px', height: 'auto', position: 'absolute', bottom: '20px', left: '50%', transform: 'translateX(-50%)' }}
                    />
                  </div>
                  <p className="text-[20px] font-semibold text-[#152d5a] text-center mb-2">
                    {actionState.statusKey === 'cleared_ready_to_book' ? 'No upcoming bookings' : 'No active booking yet'}
                  </p>
                  <p className="text-[12px] text-[#4b6390] text-center leading-relaxed mt-2 mb-5">
                    {actionState.statusKey === 'cleared_ready_to_book'
                      ? 'You are cleared to fly and ready to make your next aircraft booking.'
                      : actionState.actionDescription}
                  </p>
                  {bookingCardAction ? (
                    <div className="flex justify-center">
                      <Link
                        href={bookingCardAction.href}
                        className="border border-[#1a4fd6] text-[#1a4fd6] rounded-xl py-2.5 px-6 text-[13px] font-semibold hover:bg-[#f0f6ff] transition-colors"
                      >
                        {bookingCardAction.label}
                      </Link>
                    </div>
                  ) : (
                    <div className="text-center text-[12px] text-[#64748b]">
                      Your next available update will appear here automatically.
                    </div>
                  )}
                </div>
              )
            })()}
          </div>
        </div>

        {showDocumentReadiness && (
          <div
            className="bg-white border border-[#152d5a]/10 rounded-2xl p-5 flex flex-col"
            style={{
              boxShadow: '0 4px 40px rgba(2,10,22,0.08)',
            }}
          >
            <div className="flex items-center gap-2 mb-4">
              <span className="material-symbols-outlined text-[16px] text-[#1a4fd6]">description</span>
              <span className="text-[16px] font-semibold text-[#4b6390]">Document Readiness</span>
            </div>

            <div className="flex items-start gap-4 mb-5">
              <div className="flex-shrink-0">
                <svg viewBox="0 0 100 100" className="w-28 h-28 flex-shrink-0">
                  <circle cx="50" cy="50" r="40" fill="none" stroke="#e2e8f0" strokeWidth="14" />
                  <circle
                    cx="50"
                    cy="50"
                    r="40"
                    fill="none"
                    stroke="#1a4fd6"
                    strokeWidth="14"
                    strokeLinecap="round"
                    strokeDasharray={`${(documentProgress.percent / 100) * 251.2} 251.2`}
                    transform="rotate(-90 50 50)"
                  />
                  <text x="50" y="46" textAnchor="middle" fontWeight="800" fontSize="18" fill="#152d5a">
                    {documentProgress.percent}%
                  </text>
                  <text x="50" y="62" textAnchor="middle" fontSize="12" fill="#4b6390">
                    Ready
                  </text>
                </svg>
              </div>
              <div className="flex-1 min-w-0 pt-1">
                <p className="text-[19px] font-semibold text-[#152d5a] leading-snug">{documentProgress.bannerHeading}</p>
                <p className="mt-2 text-[12px] text-[#4b6390] leading-relaxed">{documentProgress.bannerBody}</p>
              </div>
            </div>

            <div className="space-y-3 mb-5">
              {documentReadinessItems.map((item) => {
                const isRejected = item.state === 'needs_review' && item.detail.toLowerCase().startsWith('rejected')
                const tone = isRejected
                  ? { icon: 'error', iconClassName: 'text-rose-600', labelClassName: 'text-rose-600 font-bold', label: 'REJECTED' }
                  : readinessTone(item.state)
                const isExpired = item.state === 'expired'
                return (
                  <div
                    key={item.key}
                    className={`flex items-start gap-3 rounded-xl border px-3 py-3 ${
                      isRejected
                        ? 'border-rose-200 bg-rose-50'
                        : isExpired
                          ? 'border-red-200 bg-red-50'
                          : 'border-[#152d5a]/8 bg-[#f8fbff]'
                    }`}
                  >
                    <span className={`material-symbols-outlined text-[18px] ${tone.iconClassName}`}>{tone.icon}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className={`text-[12px] font-semibold ${isRejected ? 'text-rose-800' : isExpired ? 'text-red-800' : 'text-[#152d5a]'}`}>
                          {item.label}
                        </span>
                        <span className={`text-[10px] font-semibold uppercase tracking-[0.12em] ${tone.labelClassName}`}>
                          {tone.label}
                        </span>
                      </div>
                      <p className={`mt-1 text-[11px] leading-relaxed ${isRejected ? 'font-medium text-rose-700' : isExpired ? 'font-medium text-red-700' : 'text-[#4b6390]'}`}>
                        {item.detail}
                      </p>
                    </div>
                  </div>
                )
              })}

              {[
                {
                  key: 'flight_review',
                  label: 'Flight review and red card',
                  detail:
                    profile?.last_flight_date?.trim() && pilotLicenceDocument?.red_card_expiry_month && pilotLicenceDocument?.red_card_expiry_year
                      ? 'Flight review recorded and red card details are on file.'
                      : profile?.last_flight_date?.trim()
                        ? 'Flight review date is saved. Add red card details to complete this step.'
                        : 'Add your last flight review date and red card details.',
                  status: documentProgress.statuses[1],
                },
                {
                  key: 'night_vfr',
                  label: 'Night VFR requirement',
                  detail:
                    profile?.has_night_vfr_rating === true
                      ? documentReadinessItems.some((item) => item.key === 'night_vfr_evidence')
                        ? 'Night VFR evidence is being tracked in your required documents.'
                        : 'Night VFR is enabled but supporting evidence is still needed.'
                      : profile?.has_night_vfr_rating === false
                        ? 'No Night VFR evidence is required for your current profile.'
                        : 'Answer the Night VFR question so the correct evidence requirement can be applied.',
                  status: documentProgress.statuses[2],
                },
                {
                  key: 'terms',
                  label: 'Current booking terms',
                  detail: bookingReadiness?.currentTermsAccepted
                    ? 'The latest terms have been accepted.'
                    : 'Accept the latest booking terms to complete your readiness.',
                  status: documentProgress.statuses[3],
                },
              ].map((item) => {
                const tone = progressStatusTone(item.status)
                return (
                  <div key={item.key} className="flex items-start gap-3 rounded-xl border border-[#152d5a]/8 bg-white px-3 py-3">
                    <span className={`material-symbols-outlined text-[18px] ${tone.iconClassName}`}>{tone.icon}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[12px] font-semibold text-[#152d5a]">{item.label}</span>
                        <span className={`text-[10px] font-semibold uppercase tracking-[0.12em] ${tone.labelClassName}`}>
                          {tone.label}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[#4b6390]">{item.detail}</p>
                    </div>
                  </div>
                )
              })}
            </div>

            <Link href="/dashboard/documents" className="flex items-center gap-1 text-[15px] font-semibold text-[#1a4fd6] hover:underline mt-auto">
              {documentProgress.ctaLabel}
              <span className="material-symbols-outlined text-[15px]">chevron_right</span>
            </Link>
          </div>
        )}
      </div>

      <div className="bg-white border border-[#152d5a]/10 rounded-2xl px-4 sm:px-6 py-5 min-w-0 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-4">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px] text-[#1a4fd6]">show_chart</span>
            <span className="text-[15px] font-semibold text-[#152d5a]">Recent Activity</span>
          </div>
          <Link href="/dashboard/bookings" className="text-[12px] text-[#1a4fd6] hover:underline font-medium">
            View All Activity →
          </Link>
        </div>

        <div className="flex flex-col md:flex-row items-stretch gap-2 md:gap-0">
          {(events && events.length > 0 ? events.slice(0, 3) : [
            { label: 'Account created', time: 'Today', icon: 'person', color: 'blue' },
            { label: 'Complete your documents', time: 'Action required', icon: 'description', color: 'amber' },
          ]).map((item: any, i: number, arr: any[]) => {
            const isEvent = 'event_type' in item
            const label = isEvent ? (item.title ?? item.event_type ?? 'Activity update') : item.label
            const time = isEvent
              ? (item.created_at ? formatDateFromISOShort(item.created_at) : 'Recently')
              : item.time
            const isPositive = isEvent
              ? (item.event_type?.includes('approved') || item.event_type?.includes('verified'))
              : item.color === 'blue'

            return (
              <div key={i} className="flex items-center w-full min-w-0 md:flex-1">
                <div className="flex items-center gap-3 bg-[#f0f6ff] border border-[#152d5a]/08 rounded-xl px-3.5 sm:px-4 py-3 flex-1 min-w-0">
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${isPositive ? 'bg-green-100' : 'bg-amber-50'}`}>
                    <span className={`material-symbols-outlined text-[15px] ${isPositive ? 'text-green-600' : 'text-[#f59e0b]'}`}>
                      {isEvent ? (isPositive ? 'check_circle' : 'schedule') : (item.icon ?? 'info')}
                    </span>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[12px] font-semibold text-[#152d5a] break-words line-clamp-2 md:line-clamp-1" title={String(label)}>{label}</div>
                    <div className="text-[11px] text-[#4b6390]">{time}</div>
                  </div>
                </div>
                {i < arr.length - 1 && (
                  <div className="hidden md:flex items-center justify-center w-8 flex-shrink-0">
                    <span className="text-[#94a3b8] text-[18px]">→</span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {toastNotice && (
        <SuccessModal
          open={successModalOpen}
          eyebrow={toastEyebrow}
          title={toastNotice.title}
          message={toastNotice.message}
          actionLabel={toastNotice.actionLabel}
          actionUrl={toastNotice.actionUrl}
          onClose={() => {
            setSuccessModalOpen(false)
            if (typeof window !== 'undefined' && window.location.search.includes('block_time_purchase')) {
              router.replace('/dashboard', { scroll: false })
            }
          }}
        />
      )}
    </div>
  )
}
