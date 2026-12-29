import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient, getCachedProfile, getCachedUser } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { RESCHEDULABLE_RENTAL_STATUSES } from '@/lib/booking/rental-reschedule'
import PortalPageHero from '@/components/PortalPageHero'
import BookingsViewedTracker from './BookingsViewedTracker'
import UpcomingBookingActions from './UpcomingBookingActions'
import AdminCancelNote from './AdminCancelNote'
import type { Profile, PilotClearanceStatus } from '@/lib/supabase/types'
import { formatDateFromISO, formatTime12hFromISO } from '@/lib/formatDateTime'
import { formatSydTime } from '@/lib/utils/sydney-time'
import { getCheckoutPaymentDisplayState } from '@/lib/checkout-payment-state'
import { deriveBookingStatusForFlightRecord } from '@/lib/booking/flight-record-status'
import {
  CHECKOUT_OUTCOME_AUDIT_EVENT_TYPES,
  outcomeFromAuditNewValue,
} from '@/lib/checkout-outcome'
import {
  ADMIN_CONTACT_PHONE_DISPLAY,
  ADMIN_CONTACT_PHONE_TEL,
  ADMIN_CONTACT_EMAIL,
} from '@/lib/contact'

export const metadata = { title: 'My Bookings | OZRentAPlane' }
export const dynamic = 'force-dynamic'

// ── Status config ─────────────────────────────────────────────────────────────

const STATUS_CFG: Record<string, {
  label:     string
  sublabel?: string
  color:     string
  bg:        string
  border:    string
  icon:      string
}> = {
  pending_confirmation:       { label: 'Request Pending',                       sublabel: 'Not yet confirmed',         color: 'text-amber-700',  bg: 'bg-amber-50',  border: 'border-amber-200',  icon: 'pending'            },
  confirmed:                  { label: 'Confirmed',                             sublabel: 'Booking approved',          color: 'text-blue-700',   bg: 'bg-blue-50',   border: 'border-blue-200',   icon: 'check_circle'       },
  ready_for_dispatch:         { label: 'Ready to Fly',                          sublabel: 'Pre-flight checks done',    color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200',  icon: 'flight_takeoff'     },
  dispatched:                 { label: 'Airborne',                              sublabel: 'Flight in progress',        color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200',  icon: 'flight'             },
  awaiting_flight_record:     { label: 'Awaiting Record',                       sublabel: 'Please submit flight log',  color: 'text-amber-700',  bg: 'bg-amber-50',  border: 'border-amber-200',  icon: 'assignment'         },
  flight_record_overdue:      { label: 'Record Overdue',                        sublabel: 'Flight log required',       color: 'text-red-700',    bg: 'bg-red-50',    border: 'border-red-200',    icon: 'assignment_late'    },
  pending_post_flight_review: { label: 'Payment Verification Required',         sublabel: 'Flight log & payment under review', color: 'text-amber-800',  bg: 'bg-amber-50',  border: 'border-amber-300',  icon: 'verified_user'      },
  needs_clarification:        { label: 'Clarification Needed',                  sublabel: 'Team has a question',       color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'help'               },
  post_flight_approved:       { label: 'Flight Approved',                       sublabel: 'Records accepted',          color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200',  icon: 'verified'           },
  completed:                  { label: 'Completed',                             sublabel: 'Booking closed',            color: 'text-slate-600',  bg: 'bg-slate-50',  border: 'border-slate-200',  icon: 'done_all'           },
  cancelled:                  { label: 'Cancelled',                             sublabel: 'Will not proceed',          color: 'text-red-700',    bg: 'bg-red-50',    border: 'border-red-200',    icon: 'cancel'             },
  no_show:                    { label: 'No Show',                               sublabel: 'Marked absent',             color: 'text-red-700',    bg: 'bg-red-50',    border: 'border-red-200',    icon: 'person_off'         },
  cancellation_requested:     { label: 'Cancel Under Review',                   sublabel: 'Awaiting ops decision',     color: 'text-amber-700',  bg: 'bg-amber-50',  border: 'border-amber-200',  icon: 'pending_actions'    },
  checkout_requested:         { label: 'Awaiting Review',                       sublabel: 'Awaiting team review',      color: 'text-blue-700',   bg: 'bg-blue-50',   border: 'border-blue-200',   icon: 'pending_actions'    },
  checkout_confirmed:         { label: 'Checkout Confirmed',                    sublabel: 'Confirmed by our team',     color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200',  icon: 'event_available'    },
  checkout_completed_under_review: { label: 'Checkout Under Review',            sublabel: 'Result pending',            color: 'text-purple-700', bg: 'bg-purple-50', border: 'border-purple-200', icon: 'rate_review'        },
  checkout_payment_required:  { label: 'Payment Required',                      sublabel: 'Complete checkout invoice', color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'payment'            },
  payment_pending:                 { label: 'Payment Required',                 sublabel: 'Pay to close booking',      color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'payments'           },
}

const ACTIVE_STATUSES = [
  'pending_confirmation', 'confirmed', 'ready_for_dispatch',
  'dispatched', 'awaiting_flight_record', 'flight_record_overdue',
  'pending_post_flight_review', 'needs_clarification', 'post_flight_approved',
  'checkout_requested', 'checkout_confirmed', 'checkout_completed_under_review', 'checkout_payment_required',
]

const CHECKOUT_OUTCOME_BADGE: Record<string, { label: string; color: string; bg: string; border: string; icon: string }> = {
  cleared_to_fly:               { label: 'Cleared to Fly',               color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200', icon: 'verified'    },
  additional_checkout_required: { label: 'Additional Checkout Required', color: 'text-amber-700',  bg: 'bg-amber-50',  border: 'border-amber-200',  icon: 'schedule'    },
  checkout_required:            { label: 'Checkout Required',            color: 'text-amber-700',  bg: 'bg-amber-50',  border: 'border-amber-200',  icon: 'how_to_reg'  },
  checkout_reschedule_required: { label: 'Reschedule Required',          color: 'text-blue-700',   bg: 'bg-blue-50',   border: 'border-blue-200',   icon: 'event_repeat'},
  not_currently_eligible:       { label: 'Not Currently Eligible',       color: 'text-red-700',    bg: 'bg-red-50',    border: 'border-red-200',    icon: 'block'       },
}

// ── Stat icon map ─────────────────────────────────────────────────────────────

const STAT_ICONS: Record<string, string> = {
  'Upcoming Bookings':          'calendar_month',
  'Awaiting Confirmation':      'hourglass_top',
  'Completed Flights':          'check_circle',
  'Total Booked Hours':         'schedule',
  'Checkout Request':           'how_to_reg',
  'Awaiting Review':            'hourglass_top',
  'Upcoming Aircraft Bookings': 'calendar_month',
}

function StatusBadge({ status, bookingType, checkoutOutcome, isAwaitingManualPayment, pendingReschedule, hasBlockTimePayInvoice, blockTimePayInvoiceKind, flightRecordStatus }: {
  status: string; bookingType?: string; checkoutOutcome?: string | null; isAwaitingManualPayment?: boolean; pendingReschedule?: boolean; hasBlockTimePayInvoice?: boolean; blockTimePayInvoiceKind?: 'landing_fee' | 'overage' | null; flightRecordStatus?: string | null
}) {
  let cfg: { label: string; color: string; bg: string; border: string; icon?: string } = STATUS_CFG[status] ?? {
    label:  status.replace(/_/g, ' '),
    color:  'text-slate-600',
    bg:     'bg-slate-50',
    border: 'border-slate-200',
  }
  if (pendingReschedule) {
    cfg = { label: 'Reschedule Under Review', color: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-200', icon: 'event_repeat' }
  } else if (bookingType === 'checkout' && status === 'completed' && checkoutOutcome) {
    cfg = CHECKOUT_OUTCOME_BADGE[checkoutOutcome] ?? { label: 'Checkout Complete', color: 'text-slate-600', bg: 'bg-slate-50', border: 'border-slate-200' }
  } else if (status === 'checkout_payment_required' && isAwaitingManualPayment) {
    cfg = { label: 'Payment Verification Pending', color: 'text-blue-700', bg: 'bg-blue-50', border: 'border-blue-200', icon: 'hourglass_empty' }
  } else if (status === 'payment_pending' && isAwaitingManualPayment) {
    cfg = { label: 'Payment Verification Pending', color: 'text-blue-700', bg: 'bg-blue-50', border: 'border-blue-200', icon: 'hourglass_empty' }
  } else if (status === 'pending_post_flight_review' && flightRecordStatus === 'needs_clarification') {
    cfg = { label: 'Clarification Requested', color: 'text-amber-800', bg: 'bg-amber-50', border: 'border-amber-300', icon: 'warning' }
  } else if (status === 'pending_post_flight_review' && flightRecordStatus === 'resubmitted') {
    cfg = { label: 'Resubmitted — Under Review', color: 'text-emerald-800', bg: 'bg-emerald-50', border: 'border-emerald-300', icon: 'refresh' }
  } else if (status === 'payment_pending' && blockTimePayInvoiceKind === 'landing_fee') {
    cfg = { label: 'Landing Fee Pending', color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'payments' }
  } else if (hasBlockTimePayInvoice && (status === 'completed' || status === 'post_flight_approved')) {
    cfg = { label: blockTimePayInvoiceKind === 'landing_fee' ? 'Landing Fee Pending' : 'Payment Required', color: 'text-orange-700', bg: 'bg-orange-50', border: 'border-orange-200', icon: 'payments' }
  }

  // Special confirmed pill style matching reference
  const isConfirmed = cfg.label === 'Confirmed'
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider border ${cfg.color} ${cfg.bg} ${cfg.border}`}>
      {isConfirmed && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 flex-shrink-0" />}
      {bookingType === 'checkout' && !isConfirmed && (
        <span className="material-symbols-outlined text-[11px]" style={{ fontVariationSettings: "'wght' 400" }}>
          {pendingReschedule ? 'event_repeat' : 'how_to_reg'}
        </span>
      )}
      {cfg.label}
    </span>
  )
}

type BookingRow = {
  id:                string
  booking_reference: string | null
  status:            string
  booking_type:      string
  aircraft_id?:      string | null
  checkout_lifecycle_status?: string | null
  admin_notes?:      string | null
  scheduled_start:   string
  scheduled_end:     string
  estimated_hours:   number | null
  estimated_amount:  number | null
  pic_name:          string | null
  created_at:        string
  updated_at?:       string | null
  aircraft_name?:    string | null
  aircraft_registration?: string | null
  aircraft:          { registration: string } | null
  flight_records?:   { status: string | null; submitted_at: string | null }[] | null
  bookingInvoice?:   { status: string; pdf_url: string | null; invoice_number: string } | null
  /** Unpaid block-time landing (or overage) invoice for this booking — pay via Purchases. */
  blockTimePayInvoice?: { id: string; invoice_number: string; total: number; kind: 'landing_fee' | 'overage' } | null
}

type RescheduleRequestLite = {
  id: string
  status: string
  checkout_request_id: string
  requested_scheduled_start: string | null
  requested_scheduled_end: string | null
  admin_note?: string | null
  customer_note?: string | null
}

function isMultiDayBooking(startISO: string | null | undefined, endISO: string | null | undefined): boolean {
  if (!startISO || !endISO) return false
  return new Date(startISO).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }) !==
    new Date(endISO).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
}

// ── Clearance gate banners ────────────────────────────────────────────────────

type GateBannerProps = {
  clearanceStatus:        PilotClearanceStatus
  checkoutBooking:        BookingRow | null
  isAwaitingManualPayment?: boolean
  hasPendingReschedule?: boolean
  latestRescheduleStatus?: string | null
}

function ClearanceGateBanner({
  clearanceStatus,
  checkoutBooking,
  isAwaitingManualPayment,
  hasPendingReschedule,
  latestRescheduleStatus,
}: GateBannerProps) {
  if (clearanceStatus === 'checkout_required') {
    return (
      <div className="border rounded-2xl p-8 text-center bg-white border-[#152d5a]/10 mb-8">
        <span className="material-symbols-outlined text-4xl mb-4 block text-[#1a4fd6]" style={{ fontVariationSettings: "'wght' 200" }}>
          how_to_reg
        </span>
        <h2 className="text-xl font-serif text-[#152d5a] mb-3">Checkout Required</h2>
        <p className="text-[#4b6390] text-sm leading-relaxed mb-6 max-w-md mx-auto">
          Before booking solo flights, you must complete a one-time checkout flight with our team. Documents are uploaded as part of the checkout process.
        </p>
        <Link href="/dashboard/checkout" className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#1a4fd6] hover:bg-[#1847be] text-white rounded-full text-xs font-bold uppercase tracking-widest transition-colors">
          <span className="material-symbols-outlined text-sm">flight_takeoff</span>
          Book Checkout Flight
        </Link>
      </div>
    )
  }
  if (clearanceStatus === 'checkout_requested') {
    if (hasPendingReschedule) {
      return (
        <div className="border rounded-2xl p-8 bg-amber-50/80 border-amber-200 mb-8">
          <div className="flex items-start gap-4">
            <span className="material-symbols-outlined text-2xl text-amber-600 flex-shrink-0 mt-0.5 animate-pulse" style={{ fontVariationSettings: "'wght' 200" }}>event_repeat</span>
            <div>
              <p className="text-[10px] font-bold tracking-[0.15em] uppercase text-amber-700 mb-1">Reschedule Under Review</p>
              <h2 className="text-lg font-serif text-[#152d5a] mb-2">Your new time is waiting for approval</h2>
              <p className="text-[#4b6390] text-base leading-relaxed">
                Our team is reviewing your reschedule request. Your current checkout time stays active until a decision is made.
              </p>
              {checkoutBooking && (
                <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl">
                  <div className="bg-white border border-[#152d5a]/10 rounded-lg px-4 py-3 text-[11px] text-[#4b6390]">
                    <p className="text-[9px] uppercase tracking-widest text-[#4b6390] mb-1">Current time</p>
                    <p className="font-semibold text-[#152d5a]">{formatDateFromISO(checkoutBooking.scheduled_start)}</p>
                    <p className="tabular-nums">{formatTime12hFromISO(checkoutBooking.scheduled_start)} – {formatTime12hFromISO(checkoutBooking.scheduled_end)}</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-[#1a4fd6] flex-shrink-0 mt-0.5 animate-pulse" style={{ fontVariationSettings: "'wght' 200" }}>pending_actions</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">No action needed right now</h2>
            <p className="text-[#4b6390] text-base leading-relaxed">
              Our team is reviewing your checkout request. We will contact you once it is confirmed or if another time is needed.
            </p>
            {latestRescheduleStatus === 'approved' && (
              <p className="text-emerald-700 text-sm mt-3">
                Your checkout flight has been rescheduled — the new time is now confirmed.
              </p>
            )}
            {latestRescheduleStatus === 'rejected' && (
              <p className="text-amber-700 text-sm mt-3">
                Your reschedule request was not approved. Your original checkout time remains active. You can request a different time if needed.
              </p>
            )}
            {checkoutBooking && (
              <div className="mt-4 bg-[#f0f6ff] border border-[#152d5a]/10 rounded-lg px-4 py-3 inline-flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#4b6390]">
                <span className="font-mono font-medium text-[#152d5a]">{checkoutBooking.booking_reference}</span>
                <span>{formatDateFromISO(checkoutBooking.scheduled_start)}</span>
                <span className="tabular-nums">{formatTime12hFromISO(checkoutBooking.scheduled_start)} – {formatTime12hFromISO(checkoutBooking.scheduled_end)}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }
  if (clearanceStatus === 'checkout_confirmed') {
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-emerald-600 flex-shrink-0 mt-0.5" style={{ fontVariationSettings: "'FILL' 1" }}>event_available</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Checkout Flight Confirmed</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed">
              Your checkout flight has been confirmed by our team. Once your checkout flight is approved, you will unlock bookings.
            </p>
            {checkoutBooking && (
              <div className="mt-4 bg-[#f0f6ff] border border-[#152d5a]/10 rounded-lg px-4 py-3 inline-flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#4b6390]">
                <span className="font-mono font-medium text-[#152d5a]">{checkoutBooking.booking_reference}</span>
                <span>{formatDateFromISO(checkoutBooking.scheduled_start)}</span>
                <span className="tabular-nums">{formatTime12hFromISO(checkoutBooking.scheduled_start)} – {formatTime12hFromISO(checkoutBooking.scheduled_end)}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }
  if (checkoutBooking?.status === 'checkout_payment_required') {
    if (isAwaitingManualPayment) {
      return (
        <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
            <span className="material-symbols-outlined text-2xl text-[#1a4fd6] flex-shrink-0 mt-0.5 animate-pulse" style={{ fontVariationSettings: "'wght' 200" }}>account_balance</span>
            <div>
              <h2 className="text-lg font-serif text-[#152d5a] mb-2">Awaiting Payment Confirmation</h2>
              <p className="text-[#4b6390] text-sm leading-relaxed">
                Your bank transfer details have been submitted. Our team will verify the payment before your checkout result is finalised. No further action is required from you right now.
              </p>
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-orange-600 flex-shrink-0 mt-0.5" style={{ fontVariationSettings: "'wght' 200" }}>payments</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Checkout Payment Required</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed mb-4">
              Your checkout flight has been completed. Please pay your checkout invoice before aircraft bookings become available.
            </p>
            <Link href={`/dashboard/bookings/${checkoutBooking.id}#payment`} className="inline-flex items-center gap-2 px-5 py-2.5 bg-orange-50 border border-orange-200 text-orange-700 hover:bg-orange-100 rounded-full text-[10px] font-bold uppercase tracking-[0.15em] transition-all">
              Pay Checkout Invoice
            </Link>
          </div>
        </div>
      </div>
    )
  }
  if (clearanceStatus === 'checkout_completed_under_review') {
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-amber-600 flex-shrink-0 mt-0.5 animate-pulse" style={{ fontVariationSettings: "'wght' 200" }}>hourglass_top</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Awaiting Checkout Outcome</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed">
              Your checkout flight has been completed and is awaiting review by the flight operations team. Once your checkout flight is approved, you will unlock bookings.
            </p>
          </div>
        </div>
      </div>
    )
  }
  if (clearanceStatus === 'additional_checkout_required') {
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-amber-600 flex-shrink-0 mt-0.5" style={{ fontVariationSettings: "'wght' 200" }}>schedule</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Additional Checkout Required</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed mb-4">
              Following your checkout, our team has determined that an additional checkout session is required before you can be cleared to fly.
            </p>
            <Link href="/dashboard/checkout" className="inline-flex items-center gap-2 px-5 py-2.5 bg-amber-50 border border-amber-200 text-amber-700 hover:bg-amber-100 rounded-full text-[10px] font-bold uppercase tracking-[0.15em] transition-all">
              Book Another Checkout
            </Link>
          </div>
        </div>
      </div>
    )
  }
  if (clearanceStatus === 'checkout_reschedule_required') {
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-amber-600 flex-shrink-0 mt-0.5" style={{ fontVariationSettings: "'wght' 200" }}>event_repeat</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Checkout Reschedule Required</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed mb-4">
              Your checkout could not be fully assessed this time. Book another checkout session when you are ready to try again.
            </p>
            <Link href="/dashboard/checkout" className="inline-flex items-center gap-2 px-5 py-2.5 bg-amber-50 border border-amber-200 text-amber-700 hover:bg-amber-100 rounded-full text-[10px] font-bold uppercase tracking-[0.15em] transition-all">
              Book Another Checkout
            </Link>
          </div>
        </div>
      </div>
    )
  }
  if (clearanceStatus === 'not_currently_eligible') {
    return (
      <div className="border rounded-2xl p-8 bg-white border-[#152d5a]/10 mb-8">
        <div className="flex items-start gap-4">
          <span className="material-symbols-outlined text-2xl text-red-600 flex-shrink-0 mt-0.5" style={{ fontVariationSettings: "'wght' 200" }}>block</span>
          <div>
            <h2 className="text-lg font-serif text-[#152d5a] mb-2">Not Currently Eligible</h2>
            <p className="text-[#4b6390] text-sm leading-relaxed">
              Based on your checkout assessment, further training is required before you can continue with aircraft hire. Please contact us when you are ready to try again.
            </p>
          </div>
        </div>
      </div>
    )
  }
  return null
}

export default async function CustomerBookingsPage() {
  const supabase = await createClient()
  const { data: { user } } = await getCachedUser()
  if (!user) redirect('/login')

  const [profileResult, bookingsResult] = await Promise.all([
    getCachedProfile(user.id, 'dashboard'),
    supabase
      .from('bookings')
      .select(`
        id, booking_reference, status, booking_type, aircraft_id,
        checkout_lifecycle_status, admin_notes, cancellation_category, cancellation_reason,
        scheduled_start, scheduled_end,
        estimated_hours, estimated_amount, pic_name, created_at,
        aircraft ( registration ),
        flight_records ( status, submitted_at )
      `)
      .eq('booking_owner_user_id', user.id)
      .order('scheduled_start', { ascending: false }),
  ])

  const profile = profileResult.data
  if (profile?.role === 'admin') redirect('/admin')

  const clearanceStatus = ((profile as Profile | null)?.pilot_clearance_status ?? 'checkout_required') as PilotClearanceStatus
  const isCleared = clearanceStatus === 'cleared_to_fly'

  const rows             = ((bookingsResult.data ?? []) as unknown as BookingRow[]).map((booking) => ({
    ...booking,
    status: deriveBookingStatusForFlightRecord(booking),
  }))
  const standardBookingIds = rows
    .filter((booking) => booking.booking_type !== 'checkout')
    .map((booking) => booking.id)
  const checkoutBookingIds = rows
    .filter((booking) => booking.booking_type === 'checkout')
    .map((booking) => booking.id)

  const [{ data: standardInvoiceRows }, { data: blockTimeInvoiceRows }, { data: checkoutInvoiceRows }] = await Promise.all([
    standardBookingIds.length > 0
      ? supabase
          .from('booking_invoices')
          .select('booking_id, status, pdf_url, invoice_number')
          .in('booking_id', standardBookingIds)
      : Promise.resolve({ data: null, error: null }),
    standardBookingIds.length > 0
      ? supabase
          .from('invoices')
          .select('booking_id, status, pdf_url, invoice_number')
          .in('booking_id', standardBookingIds)
          .eq('type', 'flight')
      : Promise.resolve({ data: null, error: null }),
    checkoutBookingIds.length > 0
      ? supabase
          .from('checkout_invoices')
          .select('booking_id, status, invoice_number')
          .in('booking_id', checkoutBookingIds)
      : Promise.resolve({ data: null, error: null }),
  ])

  const standardInvoiceByBookingId = new Map<string, { status: string; pdf_url: string | null; invoice_number: string }>()
  for (const row of (standardInvoiceRows ?? []) as { booking_id: string; status: string; pdf_url: string | null; invoice_number: string }[]) {
    standardInvoiceByBookingId.set(row.booking_id, {
      status: row.status,
      pdf_url: row.pdf_url,
      invoice_number: row.invoice_number,
    })
  }
  for (const row of (blockTimeInvoiceRows ?? []) as { booking_id: string; status: string; pdf_url: string | null; invoice_number: string }[]) {
    if (!standardInvoiceByBookingId.has(row.booking_id) || standardInvoiceByBookingId.get(row.booking_id)?.status !== 'paid') {
      standardInvoiceByBookingId.set(row.booking_id, {
        status: row.status,
        pdf_url: row.pdf_url,
        invoice_number: row.invoice_number,
      })
    }
  }

  const checkoutInvoiceByBookingId = new Map<string, { status: string; pdf_url: string | null; invoice_number: string }>()
  for (const row of (checkoutInvoiceRows ?? []) as { booking_id: string; status: string; invoice_number: string }[]) {
    checkoutInvoiceByBookingId.set(row.booking_id, {
      status: row.status,
      pdf_url: null,
      invoice_number: row.invoice_number,
    })
  }

  const [{ data: outstandingLandingInvoiceRows }, { data: outstandingOverageInvoiceRows }, { data: pendingBankTransferRows }] = await Promise.all([
    supabase
      .from('invoices')
      .select('id, invoice_number, total, booking_id, status')
      .eq('user_id', user.id)
      .eq('billing_mode', 'block_time')
      .eq('type', 'flight')
      .eq('is_block_time_overage', false)
      .in('status', ['awaiting', 'bank_transfer_pending_review'])
      .order('created_at', { ascending: true }),
    supabase
      .from('invoices')
      .select('id, invoice_number, total, booking_id, status')
      .eq('user_id', user.id)
      .eq('is_block_time_overage', true)
      .in('status', ['awaiting', 'bank_transfer_pending_review'])
      .order('created_at', { ascending: true }),
    standardBookingIds.length > 0
      ? supabase
          .from('booking_bank_transfer_submissions')
          .select('booking_id, invoice_id, status')
          .in('booking_id', standardBookingIds)
          .eq('status', 'pending_review')
      : Promise.resolve({ data: null, error: null }),
  ])
  const outstandingLandingInvoices = (outstandingLandingInvoiceRows ?? []) as {
    id: string
    invoice_number: string
    total: number
    booking_id: string | null
    status: string
  }[]
  const outstandingOverageInvoices = (outstandingOverageInvoiceRows ?? []) as {
    id: string
    invoice_number: string
    total: number
    booking_id: string | null
    status: string
  }[]
  const pendingBankTransferBookingIds = new Set<string>()
  const pendingBankTransferInvoiceIds = new Set<string>()
  for (const row of ((pendingBankTransferRows ?? []) as Array<{ booking_id: string | null; invoice_id: string | null }>)) {
    if (row.booking_id) pendingBankTransferBookingIds.add(row.booking_id)
    if (row.invoice_id) pendingBankTransferInvoiceIds.add(row.invoice_id)
  }

  const isInvoicePendingReview = (inv: { id: string; booking_id: string | null; status: string }) =>
    inv.status === 'bank_transfer_pending_review' ||
    pendingBankTransferInvoiceIds.has(inv.id) ||
    (Boolean(inv.booking_id) && pendingBankTransferBookingIds.has(inv.booking_id!))

  const unpaidOverageInvoices = outstandingOverageInvoices.filter((inv) => !isInvoicePendingReview(inv))
  const pendingReviewOverageInvoices = outstandingOverageInvoices.filter(isInvoicePendingReview)
  const unpaidOverageTotal = unpaidOverageInvoices.reduce((sum, row) => sum + Number(row.total || 0), 0)

  const unpaidLandingInvoices = outstandingLandingInvoices.filter((inv) => !isInvoicePendingReview(inv))
  const pendingReviewLandingInvoices = outstandingLandingInvoices.filter(isInvoicePendingReview)
  const unpaidLandingTotal = unpaidLandingInvoices.reduce((sum, row) => sum + Number(row.total || 0), 0)

  const outstandingLandingTotal = outstandingLandingInvoices.reduce((sum, row) => sum + Number(row.total || 0), 0)
  const outstandingOverageTotal = outstandingOverageInvoices.reduce((sum, row) => sum + Number(row.total || 0), 0)

  const blockTimePayInvoiceByBookingId = new Map<string, { id: string; invoice_number: string; total: number; kind: 'landing_fee' | 'overage'; status: string }>()
  const allOutstandingBlockTimeInvoices = [...outstandingOverageInvoices, ...outstandingLandingInvoices]
  type BTInvoiceItem = { id: string; invoice_number: string; total: number; booking_id: string | null; status: string }
  const blockTimeInvoicesByBooking = new Map<string, BTInvoiceItem[]>()
  for (const inv of allOutstandingBlockTimeInvoices) {
    if (!inv.booking_id) continue
    const list = blockTimeInvoicesByBooking.get(inv.booking_id) || []
    list.push(inv)
    blockTimeInvoicesByBooking.set(inv.booking_id, list)
  }

  Array.from(blockTimeInvoicesByBooking.entries()).forEach(([bId, invList]: [string, BTInvoiceItem[]]) => {
    const isPendingReview = invList.some((inv: BTInvoiceItem) => isInvoicePendingReview(inv))
    const ovInv = invList.find((i: BTInvoiceItem) => outstandingOverageInvoices.some((o) => o.id === i.id))
    const totalAmount = invList.reduce((sum: number, i: BTInvoiceItem) => sum + Number(i.total || 0), 0)
    const primary = ovInv || invList[0]

    blockTimePayInvoiceByBookingId.set(bId, {
      id: primary.id,
      invoice_number: invList.length > 1
        ? invList.map((i: BTInvoiceItem) => i.invoice_number).join(' / ')
        : primary.invoice_number,
      total: totalAmount,
      kind: ovInv ? 'overage' : 'landing_fee',
      status: isPendingReview ? 'bank_transfer_pending_review' : primary.status,
    })
  })

  const rowsWithInvoices = rows.map((booking) => ({
    ...booking,
    bookingInvoice: booking.booking_type === 'checkout'
      ? (checkoutInvoiceByBookingId.get(booking.id) ?? null)
      : (standardInvoiceByBookingId.get(booking.id) ?? null),
    blockTimePayInvoice: blockTimePayInvoiceByBookingId.get(booking.id) ?? null,
  }))

  const checkoutRequests = rowsWithInvoices.filter(b => b.booking_type === 'checkout')
  const upcomingAircraft = rowsWithInvoices.filter(b => b.booking_type !== 'checkout' && ACTIVE_STATUSES.includes(b.status))
  const completedFlights = rowsWithInvoices.filter(b => {
    if (b.booking_type === 'checkout') {
      // Include checkout flights that are fully done (not active/in-progress)
      const checkoutDoneStatuses = ['completed', 'checkout_payment_required', 'awaiting_outcome', 'checkout_completed_under_review', 'additional_checkout_required', 'not_currently_eligible', 'checkout_reschedule_required', 'cancelled']
      return checkoutDoneStatuses.includes(b.status)
    }
    return !ACTIVE_STATUSES.includes(b.status)
  }).sort((a, b) => {
    // Newest booking first (most recently created), then most recently updated
    const createdA = Date.parse(a.created_at || '') || 0
    const createdB = Date.parse(b.created_at || '') || 0
    if (createdA !== createdB) return createdB - createdA
    const updatedA = Date.parse(a.updated_at || a.scheduled_end || a.scheduled_start || '') || 0
    const updatedB = Date.parse(b.updated_at || b.scheduled_end || b.scheduled_start || '') || 0
    return updatedB - updatedA
  })

  const completedCheckoutIds = checkoutRequests.filter(b => b.status === 'completed').map(b => b.id)
  const checkoutOutcomeMap: Record<string, string> = {}
  if (completedCheckoutIds.length > 0) {
    const { data: outcomeRows } = await supabase
      .from('checkout_invoices')
      .select('booking_id, checkout_outcome')
      .in('booking_id', completedCheckoutIds)
    for (const row of (outcomeRows ?? []) as { booking_id: string; checkout_outcome: string | null }[]) {
      if (row.booking_id && row.checkout_outcome) {
        checkoutOutcomeMap[row.booking_id] = row.checkout_outcome
      }
    }

    const missingOutcomeIds = completedCheckoutIds.filter((id) => !checkoutOutcomeMap[id])
    if (missingOutcomeIds.length > 0) {
      const { data: auditRows } = await supabase
        .from('booking_audit_events')
        .select('booking_id, event_type, new_value, created_at')
        .in('booking_id', missingOutcomeIds)
        .in('event_type', [...CHECKOUT_OUTCOME_AUDIT_EVENT_TYPES])
        .order('created_at', { ascending: false })

      for (const row of auditRows ?? []) {
        const bookingId = row.booking_id as string
        if (!bookingId || checkoutOutcomeMap[bookingId]) continue
        const outcome = outcomeFromAuditNewValue(row.new_value)
        if (outcome) checkoutOutcomeMap[bookingId] = outcome
      }
    }
  }

  const checkoutBooking = rowsWithInvoices.find(b =>
    b.booking_type === 'checkout' &&
    ['checkout_requested', 'checkout_confirmed', 'checkout_completed_under_review', 'checkout_payment_required'].includes(b.status)
  ) ?? null

  const activeCheckoutIds = checkoutRequests
    .filter((r) => ['checkout_requested', 'checkout_confirmed'].includes(r.status))
    .map((r) => r.id)

  const rescheduleByCheckoutId = new Map<string, RescheduleRequestLite>()
  if (activeCheckoutIds.length > 0) {
    const { data: rescheduleRows } = await supabase
      .from('checkout_change_requests')
      .select('id, status, checkout_request_id, requested_scheduled_start, requested_scheduled_end, admin_note, customer_note, created_at')
      .in('checkout_request_id', activeCheckoutIds)
      .eq('request_type', 'reschedule')
      .order('created_at', { ascending: false })

    for (const row of (rescheduleRows ?? []) as RescheduleRequestLite[]) {
      if (!rescheduleByCheckoutId.has(row.checkout_request_id)) {
        rescheduleByCheckoutId.set(row.checkout_request_id, row)
      }
    }
  }

  // The table's customer policies only cover checkouts, so rental requests are
  // read with the service role, limited to this customer's own bookings.
  const activeRentalIds = rowsWithInvoices
    .filter((b) => b.booking_type === 'standard' && RESCHEDULABLE_RENTAL_STATUSES.includes(b.status))
    .map((b) => b.id)
  if (activeRentalIds.length > 0) {
    const { data: rentalRescheduleRows } = await createAdminClient()
      .from('checkout_change_requests')
      .select('id, status, checkout_request_id, requested_scheduled_start, requested_scheduled_end, admin_note, customer_note, created_at')
      .in('checkout_request_id', activeRentalIds)
      .eq('customer_id', user.id)
      .eq('request_type', 'reschedule')
      .eq('status', 'pending')

    for (const row of (rentalRescheduleRows ?? []) as RescheduleRequestLite[]) {
      rescheduleByCheckoutId.set(row.checkout_request_id, row)
    }
  }

  let hasPendingReschedule = false
  let latestRescheduleStatus: string | null = null
  if (checkoutBooking) {
    const latest = rescheduleByCheckoutId.get(checkoutBooking.id) ?? null
    latestRescheduleStatus = latest?.status ?? null
    hasPendingReschedule = latestRescheduleStatus === 'pending'
  }

  const allCheckoutBookingIds = checkoutRequests.map(b => b.id)
  const pendingCheckoutManualPaymentBookingIds = new Set<string>()
  if (allCheckoutBookingIds.length > 0) {
    const { data: checkoutInvoices } = await supabase
      .from('checkout_invoices')
      .select('id, booking_id, status')
      .in('booking_id', allCheckoutBookingIds)
    if (checkoutInvoices && checkoutInvoices.length > 0) {
      const invIds = checkoutInvoices.map((i: { id: string }) => i.id)
      const { data: submissions } = await supabase
        .from('checkout_bank_transfer_submissions')
        .select('id, invoice_id, status')
        .in('invoice_id', invIds)
        .order('submitted_at', { ascending: false })

      const subMap = new Map<string, { id: string; status: string }>()
      for (const sub of (submissions ?? []) as { id: string; invoice_id: string; status: string }[]) {
        if (!subMap.has(sub.invoice_id)) {
          subMap.set(sub.invoice_id, sub)
        }
      }

      for (const inv of checkoutInvoices as { id: string; booking_id: string; status: string }[]) {
        const sub = subMap.get(inv.id) ?? null
        const displayState = getCheckoutPaymentDisplayState(
          { status: inv.status ?? 'payment_required' },
          sub,
        )
        if (displayState === 'awaiting_manual_payment_confirmation') {
          pendingCheckoutManualPaymentBookingIds.add(inv.booking_id)
        }
      }
    }
  }

  let isAwaitingManualPayment = false
  if (checkoutBooking && pendingCheckoutManualPaymentBookingIds.has(checkoutBooking.id)) {
    isAwaitingManualPayment = true
  }
  const paymentSubmittedAwaitingConfirmation = isAwaitingManualPayment
  const checkoutPaymentHref = checkoutBooking?.id
    ? `/dashboard/bookings/${checkoutBooking.id}#payment`
    : '/dashboard/bookings'

  // Active checkout requests only — completed/cancelled history should not inflate the stat
  const ACTIVE_CHECKOUT_STATUSES = [
    'checkout_requested',
    'checkout_confirmed',
    'checkout_completed_under_review',
    'checkout_payment_required',
    'cancellation_requested',
  ]
  const activeCheckoutRequestCount = checkoutRequests.filter((b) =>
    ACTIVE_CHECKOUT_STATUSES.includes(b.status),
  ).length
  const completedCheckoutHistoryCount = checkoutRequests.filter((b) => b.status === 'completed').length
  const cancelledCheckoutCount = checkoutRequests.filter((b) => b.status === 'cancelled').length
  const finishedCheckoutCount = completedCheckoutHistoryCount + cancelledCheckoutCount

  // ── Derived stat values ───────────────────────────────────────────────────
  const statCards = !isCleared ? [
    { label: 'Checkout Request',           value: String(activeCheckoutRequestCount),                      icon: 'how_to_reg'    },
    { label: 'Awaiting Review',            value: String(rowsWithInvoices.filter(b => ['checkout_requested', 'pending_confirmation', 'checkout_completed_under_review'].includes(b.status)).length), icon: 'hourglass_top' },
    { label: 'Upcoming Aircraft Bookings', value: String(upcomingAircraft.length),                      icon: 'calendar_month'},
    { label: 'Completed Flights',          value: String(rowsWithInvoices.filter(b => b.booking_type !== 'checkout' && b.status === 'completed').length), icon: 'check_circle'  },
  ] : [
    { label: 'Upcoming Bookings',     value: String(upcomingAircraft.length),                                                                                                    icon: 'calendar_month' },
    { label: 'Awaiting Confirmation', value: String(rowsWithInvoices.filter(b => b.booking_type !== 'checkout' && ['pending_confirmation', 'needs_clarification'].includes(b.status)).length), icon: 'hourglass_top'  },
    { label: 'Completed Flights',     value: String(rowsWithInvoices.filter(b => b.booking_type !== 'checkout' && b.status === 'completed').length),                                          icon: 'check_circle'   },
    { label: 'Total Booked Hours',    value: rowsWithInvoices.filter(b => b.booking_type !== 'checkout' && b.status === 'completed').reduce((sum, b) => sum + (b.estimated_hours ?? 0), 0).toFixed(1), icon: 'schedule' },
  ]

  const allUpcoming = [
    ...(checkoutRequests?.filter((r) => ['checkout_requested', 'checkout_confirmed', 'cancellation_requested'].includes(r.status)) ?? []),
    ...(upcomingAircraft ?? []),
  ].sort((a, b) => {
    const dateA = a.scheduled_start ?? ''
    const dateB = b.scheduled_start ?? ''
    return dateA.localeCompare(dateB)
  })

  const activeCheckoutStatus = checkoutBooking?.status ?? clearanceStatus

  return (
    <>
      <BookingsViewedTracker />

      <PortalPageHero
        eyebrow="Flight Records"
        title="My Bookings"
        subtitle="Manage your bookings, track flight status, and access everything you need in one place."
        backgroundImage="/CustomerDashboard/CustomerDashboard-bookingHero.png"
        backgroundPosition="center"
        {...(isCleared
          ? { cta: { label: 'Book New Flight', href: '/dashboard/bookings/new', icon: 'flight_takeoff' } }
          : activeCheckoutStatus === 'checkout_payment_required'
            ? {
                cta: {
                  label: paymentSubmittedAwaitingConfirmation ? 'View Payment' : 'Pay Invoice',
                  href: checkoutPaymentHref,
                  icon: 'payments',
                },
              }
            : activeCheckoutStatus === 'checkout_confirmed'
              ? {
                  cta: {
                    label: 'View Checkout',
                    href: checkoutBooking?.id ? `/dashboard/bookings/${checkoutBooking.id}` : '/dashboard/checkout',
                    icon: 'event_available',
                  },
                }
              : activeCheckoutStatus === 'checkout_requested'
                ? {
                    cta: {
                      label: 'View Checkout',
                      href: checkoutBooking?.id ? `/dashboard/bookings/${checkoutBooking.id}` : '/dashboard/checkout',
                      icon: 'hourglass_empty',
                    },
                  }
                : activeCheckoutStatus === 'checkout_completed_under_review'
                  ? {
                      cta: {
                        label: 'View Outcome',
                        href: '/dashboard/checkout',
                        icon: 'manage_search',
                      },
                    }
                  : { cta: { label: 'Book a Checkout', href: '/dashboard/checkout', icon: 'flight_takeoff' } })}
      />

      <div className="max-w-[1320px] mx-auto pt-0 pb-16">
        <div className="relative z-10 mt-6 sm:-mt-10 md:-mt-16 mb-8 px-2 sm:px-4 md:px-0">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 sm:gap-3">
              {[
                {
                  icon: 'person_check',
                  value: activeCheckoutRequestCount,
                  label: finishedCheckoutCount > 0 && activeCheckoutRequestCount === 0
                    ? 'Active Checkouts'
                    : finishedCheckoutCount > 0
                      ? 'Active Checkouts'
                      : 'Checkout Requests',
                  hint: finishedCheckoutCount > 0
                    ? [
                        completedCheckoutHistoryCount > 0 ? `${completedCheckoutHistoryCount} completed` : null,
                        cancelledCheckoutCount > 0 ? `${cancelledCheckoutCount} cancelled` : null,
                      ].filter(Boolean).join(' · ')
                    : null,
                },
                {
                  icon: 'hourglass_empty',
                  value: rowsWithInvoices.filter((r) => ['checkout_requested', 'pending_confirmation', 'checkout_completed_under_review'].includes(r.status)).length,
                  label: 'Pending Review',
                  hint: null as string | null,
                },
                { icon: 'calendar_month', value: upcomingAircraft.length, label: 'Upcoming Flights', hint: null as string | null },
                {
                  icon: 'check_circle',
                  value: rowsWithInvoices.filter((r) => r.booking_type !== 'checkout' && r.status === 'completed').length,
                  label: 'Completed Flights',
                  hint: null as string | null,
                },
                {
                  icon: 'schedule',
                  value: `${rowsWithInvoices.filter((r) => r.booking_type !== 'checkout' && r.status === 'completed').reduce((acc, r) => acc + (r.estimated_hours ?? 0), 0).toFixed(1)}h`,
                  label: 'Total Booked Hours',
                  hint: null as string | null,
                },
              ].map((stat, idx) => (
                <div
                  key={stat.label}
                  className={`bg-[#152d5a] rounded-2xl px-3.5 sm:px-6 py-4 sm:py-6 flex items-center gap-2.5 sm:gap-4 min-h-[84px] sm:min-h-[96px] ${
                    idx === 4 ? 'col-span-2 md:col-span-1' : ''
                  }`}
                >
                  <div className="w-9 h-9 sm:w-12 sm:h-12 rounded-full border-2 border-white/20 flex items-center justify-center flex-shrink-0">
                    <span className="material-symbols-outlined text-[18px] sm:text-[22px] text-white/70">{stat.icon}</span>
                  </div>
                  <div className="min-w-0">
                    <p className="text-[24px] sm:text-[36px] font-bold text-white leading-none tracking-tight">{stat.value}</p>
                    <p className="text-[10px] text-white/50 uppercase tracking-[0.12em] mt-1.5 sm:mt-2 leading-snug">{stat.label}</p>
                    {stat.hint ? (
                      <p className="text-[10px] text-white/40 mt-0.5 leading-snug">{stat.hint}</p>
                    ) : null}
                  </div>
                </div>
              ))}
          </div>
        </div>

        {/* Action Required — always visible */}
        {(() => {
          let icon = 'warning'
          let iconBg = 'bg-amber-100'
          let iconColor = 'text-amber-600'
          let label = 'ACTION REQUIRED'
          let labelColor = 'text-amber-600'
          let heading = ''
          let body = ''
          let ctaLabel = ''
          let ctaHref = ''
          let ctaStyle = 'bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e]'
          let cardStyle = 'bg-amber-50 border border-amber-200 border-l-4 border-l-amber-500 rounded-2xl p-5 mb-6'

          const status = clearanceStatus
          const activeCheckoutStatus = checkoutBooking?.status ?? clearanceStatus
          const hasUpcoming = allUpcoming.length > 0

          if (status === 'cleared_to_fly' && hasUpcoming) {
            icon = 'check_circle'
            iconBg = 'bg-green-100'
            iconColor = 'text-green-600'
            label = 'ALL CLEAR'
            labelColor = 'text-green-600'
            heading = "You're ready to fly"
            body = 'Your upcoming flight is confirmed. Check your booking details and we\'ll see you on the day.'
            ctaLabel = 'View Booking'
            ctaHref = `/dashboard/bookings/${allUpcoming[0]?.id}`
            ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
            cardStyle = 'bg-white border border-green-200 border-l-4 border-l-green-500 rounded-2xl p-5 mb-6'
          } else if (status === 'cleared_to_fly' && !hasUpcoming) {
            icon = 'flight_takeoff'
            iconBg = 'bg-blue-100'
            iconColor = 'text-[#1a4fd6]'
            label = 'NEXT STEP'
            labelColor = 'text-[#1a4fd6]'
            heading = 'Ready to book your next flight?'
            body = 'Your pilot clearance is active. Browse available times and book your next rental flight.'
            ctaLabel = 'Book a Flight'
            ctaHref = '/dashboard/bookings/new'
            ctaStyle = 'bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e]'
            cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 mb-6'
          } else if (activeCheckoutStatus === 'checkout_confirmed') {
            icon = 'event_available'
            iconBg = 'bg-blue-100'
            iconColor = 'text-[#1a4fd6]'
            label = 'UPCOMING'
            labelColor = 'text-[#1a4fd6]'
            heading = 'Checkout Flight Confirmed'
            body = 'Your checkout flight has been confirmed. Once our team approves it, your aircraft bookings will unlock.'
            ctaLabel = 'View Checkout'
            ctaHref = '/dashboard/checkout'
            ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
            cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 mb-6'
          } else if (activeCheckoutStatus === 'checkout_requested') {
            if (hasPendingReschedule) {
              icon = 'event_repeat'
              iconBg = 'bg-amber-100'
              iconColor = 'text-amber-600'
              label = 'RESCHEDULE REVIEW'
              labelColor = 'text-amber-600'
              heading = 'Reschedule Request Under Review'
              body = 'Our team is reviewing your proposed new checkout time. Your current slot stays active until a decision is made.'
              ctaLabel = 'View Details'
              ctaHref = checkoutBooking?.id ? `/dashboard/bookings/${checkoutBooking.id}` : '/dashboard/checkout'
              ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
              cardStyle = 'bg-white border border-amber-200 border-l-4 border-l-amber-500 rounded-2xl p-5 mb-6'
            } else {
              icon = 'hourglass_empty'
              iconBg = 'bg-blue-100'
              iconColor = 'text-[#1a4fd6]'
              label = 'IN REVIEW'
              labelColor = 'text-[#1a4fd6]'
              heading = 'Checkout Request Under Review'
              body = 'Our team is reviewing your checkout request. We\'ll be in touch to confirm your time or suggest an alternative.'
              ctaLabel = 'View Status'
              ctaHref = '/dashboard/checkout'
              ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
              cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 mb-6'
            }
          } else if (activeCheckoutStatus === 'checkout_payment_required') {
            if (paymentSubmittedAwaitingConfirmation) {
              icon = 'hourglass_empty'
              iconBg = 'bg-blue-100'
              iconColor = 'text-blue-600'
              label = 'AWAITING CONFIRMATION'
              labelColor = 'text-blue-600'
              heading = 'Payment Proof Submitted'
              body = 'Your payment proof has been submitted. Our team will review it and update your status once confirmed.'
              ctaLabel = 'View Details'
              ctaHref = checkoutPaymentHref
              ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
              cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 mb-6'
            } else {
              icon = 'payments'
              iconBg = 'bg-amber-100'
              iconColor = 'text-amber-600'
              label = 'ACTION REQUIRED'
              labelColor = 'text-amber-600'
              heading = 'Checkout Payment Required'
              body = 'Your checkout flight is complete. Please pay your invoice to unlock aircraft bookings.'
              ctaLabel = 'Pay Invoice'
              ctaHref = checkoutPaymentHref
              ctaStyle = 'bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e]'
              cardStyle = 'bg-amber-50 border border-amber-200 border-l-4 border-l-amber-500 rounded-2xl p-5 mb-6'
            }
          } else if (activeCheckoutStatus === 'checkout_completed_under_review') {
            icon = 'manage_search'
            iconBg = 'bg-blue-100'
            iconColor = 'text-[#1a4fd6]'
            label = 'AWAITING OUTCOME'
            labelColor = 'text-[#1a4fd6]'
            heading = 'Checkout Outcome Under Review'
            body = 'Your checkout flight has been completed and is under review by our flight operations team.'
            ctaLabel = 'View Details'
            ctaHref = '/dashboard/checkout'
            ctaStyle = 'bg-[#152d5a] hover:bg-[#1a3a6e] text-white'
            cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 flex items-start gap-4 mb-6'
          } else {
            icon = 'flight_takeoff'
            iconBg = 'bg-blue-100'
            iconColor = 'text-[#1a4fd6]'
            label = 'NEXT STEP'
            labelColor = 'text-[#1a4fd6]'
            heading = 'Complete Your Checkout to Start Flying'
            body = 'A one-time checkout flight is required before you can hire an aircraft solo. Upload your documents and book your checkout to get started.'
            ctaLabel = 'Book a Checkout'
            ctaHref = '/dashboard/checkout'
            ctaStyle = 'bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e]'
            cardStyle = 'bg-white border border-blue-200 border-l-4 border-l-[#1a4fd6] rounded-2xl p-5 mb-6'
          }

          return (
            <div className={cardStyle}>
              <div className="flex items-start justify-between gap-3 mb-2">
                <div className="flex items-center gap-3">
                  <div className={`w-10 h-10 rounded-full ${iconBg} flex items-center justify-center flex-shrink-0`}>
                    <span className={`material-symbols-outlined text-[20px] ${iconColor}`}>{icon}</span>
                  </div>
                  <p className={`text-[10px] font-bold tracking-[0.15em] uppercase ${labelColor}`}>{label}</p>
                </div>
                {ctaLabel && (
                  <Link
                    href={ctaHref}
                    className={`flex-shrink-0 inline-flex items-center gap-1.5 ${ctaStyle} font-semibold text-[13px] px-4 py-2.5 rounded-xl transition-colors whitespace-nowrap`}
                  >
                    {ctaLabel}
                    <span className="material-symbols-outlined text-[14px]">chevron_right</span>
                  </Link>
                )}
              </div>
              <div className="pl-0">
                <p className="text-[17px] font-bold text-[#152d5a] leading-snug mb-1">{heading}</p>
                <p className="text-[13px] text-[#334155] leading-relaxed">{body}</p>
              </div>
            </div>
          )
        })()}

        <div className="flex flex-col lg:flex-row gap-6 lg:gap-8">
          <div className="flex-1 min-w-0 flex flex-col gap-6">
            <section className="mb-8">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2.5">
                  <span className="material-symbols-outlined text-[#1a4fd6] text-[18px]">flight_takeoff</span>
                  <h2 className="text-[13px] font-semibold text-[#152d5a] tracking-[0.05em] uppercase">
                    Upcoming Flights
                  </h2>
                </div>
                <Link
                  href="/dashboard/bookings"
                  className="text-[12px] font-semibold text-[#1a4fd6] hover:underline flex items-center gap-1"
                >
                  View all <span className="material-symbols-outlined text-[14px]">chevron_right</span>
                </Link>
              </div>

              {(() => {
                return allUpcoming.length === 0 ? (
                  <div className="bg-white rounded-2xl border border-[#152d5a]/10 p-12 text-center">
                    <div className="w-14 h-14 rounded-2xl bg-[#f0f4ff] flex items-center justify-center mx-auto mb-4">
                      <span className="material-symbols-outlined text-3xl text-[#1a4fd6]/40" style={{ fontVariationSettings: "'wght' 100" }}>flight_land</span>
                    </div>
                    <h3 className="text-base font-semibold text-[#152d5a] mb-2">No upcoming flights</h3>
                    <p className="text-[#6b7ea8] text-[13px] mb-6 max-w-sm mx-auto leading-relaxed">
                      {isCleared
                        ? 'Request your first aircraft booking and our team will confirm it for you.'
                        : 'Aircraft bookings become available once your checkout flight is completed and you are cleared to fly.'}
                    </p>
                    {isCleared && (
                      <Link href="/dashboard/bookings/new" className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#e8a020] hover:bg-[#d4911a] text-white rounded-xl text-sm font-semibold transition-colors">
                        <span className="material-symbols-outlined text-[16px]">flight_takeoff</span>
                        Book a Flight
                      </Link>
                    )}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {allUpcoming.map((booking) => {
                      const aircraft = Array.isArray(booking.aircraft) ? booking.aircraft[0] : booking.aircraft
                      const latestReschedule = rescheduleByCheckoutId.get(booking.id) ?? null
                      const pendingReschedule =
                        latestReschedule?.status === 'pending' ? latestReschedule : null
                      const requestedStart = pendingReschedule?.requested_scheduled_start
                      const requestedEnd = pendingReschedule?.requested_scheduled_end
                      return (
                        <div key={booking.id} className="bg-white border border-[#152d5a]/10 rounded-2xl overflow-hidden flex flex-col sm:flex-row">
                          <div
                            className="w-full h-36 sm:w-[220px] sm:h-auto sm:min-h-[160px] flex-shrink-0 bg-cover bg-center"
                            style={{ backgroundImage: `url('/Cessna-172.webp')` }}
                          />
                          <div className="flex-1 min-w-0 p-4 sm:p-5 flex flex-col justify-between gap-3">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className={`text-[11px] font-semibold uppercase tracking-wide px-2.5 py-1 rounded-full ${
                                booking.booking_type === 'checkout'
                                  ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                  : 'bg-blue-50 text-blue-700 border border-blue-200'
                              }`}>
                                {booking.booking_type === 'checkout' ? 'Checkout Flight' : 'Rental Booking'}
                              </span>
                              <StatusBadge
                                status={booking.status}
                                bookingType={booking.booking_type}
                                checkoutOutcome={
                                  booking.booking_type === 'checkout'
                                    ? checkoutOutcomeMap[booking.id] ?? null
                                    : null
                                }
                                pendingReschedule={!!pendingReschedule}
                                flightRecordStatus={booking.flight_records?.[0]?.status}
                              />
                            </div>
                            <div>
                              <p className="text-[18px] font-semibold text-[#152d5a] leading-snug">
                                {(booking.aircraft_name ?? 'Cessna 172N').replace(/Cessna 172(?!N)/g, 'Cessna 172N')}
                              </p>
                              <p className="text-[12px] text-[#4b6390] mt-0.5">{booking.aircraft_registration ?? aircraft?.registration ?? 'VH-KZG'}</p>
                            </div>
                            <div className="flex items-center gap-3 text-[12px] leading-none text-[#4b6390] flex-wrap">
                              {booking.scheduled_start && (
                                <span className="inline-flex items-center gap-1.5">
                                  <span className="material-symbols-outlined text-[14px] leading-none">calendar_today</span>
                                  <span className="leading-none">{formatDateFromISO(booking.scheduled_start)}</span>
                                </span>
                              )}
                              {booking.scheduled_start && (
                                <>
                                  <span className="text-[#152d5a]/20 leading-none" aria-hidden>·</span>
                                  <span className="inline-flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-[14px] leading-none">schedule</span>
                                    <span className="leading-none tabular-nums">
                                      {formatTime12hFromISO(booking.scheduled_start)} – {formatTime12hFromISO(booking.scheduled_end)}
                                    </span>
                                  </span>
                                </>
                              )}
                              {booking.estimated_hours && (
                                <>
                                  <span className="text-[#152d5a]/20 leading-none" aria-hidden>·</span>
                                  <span className="inline-flex items-center gap-1.5">
                                    <span className="material-symbols-outlined text-[14px] leading-none">timer</span>
                                    <span className="leading-none text-[#4b6390]">
                                      {isMultiDayBooking(booking.scheduled_start, booking.scheduled_end)
                                        ? 'Booking Window'
                                        : 'Est. Duration'}
                                    </span>
                                    <span className="font-semibold leading-none text-[#152d5a]">{booking.estimated_hours} hrs</span>
                                  </span>
                                </>
                              )}
                            </div>
                            {pendingReschedule && requestedStart && (
                              pendingReschedule.admin_note === 'admin_proposed' ? (
                                <div className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900 w-fit max-w-full">
                                  <span className="material-symbols-outlined text-[15px] text-amber-600 flex-shrink-0">schedule_send</span>
                                  <span className="min-w-0 break-words font-medium">
                                    Proposed by admin:{' '}
                                    <span className="font-bold text-[#152d5a]">
                                      {formatDateFromISO(requestedStart)}
                                      {requestedEnd
                                        ? ` · ${formatTime12hFromISO(requestedStart)} – ${formatTime12hFromISO(requestedEnd)}`
                                        : ` · ${formatTime12hFromISO(requestedStart)}`}
                                    </span>
                                  </span>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800 w-fit max-w-full">
                                  <span className="material-symbols-outlined text-[14px] flex-shrink-0">event_repeat</span>
                                  <span className="min-w-0 break-words">
                                    Requested:{' '}
                                    <span className="font-semibold">
                                      {formatDateFromISO(requestedStart)}
                                      {requestedEnd
                                        ? ` · ${formatTime12hFromISO(requestedStart)} – ${formatTime12hFromISO(requestedEnd)}`
                                        : ` · ${formatTime12hFromISO(requestedStart)}`}
                                    </span>
                                  </span>
                                </div>
                              )
                            )}
                          </div>
                          <UpcomingBookingActions
                            booking={{
                              id: booking.id,
                              booking_type: booking.booking_type,
                              status: booking.status,
                              scheduled_start: booking.scheduled_start,
                              scheduled_end: booking.scheduled_end,
                              checkout_lifecycle_status: booking.checkout_lifecycle_status ?? null,
                              aircraft_id: booking.aircraft_id ?? null,
                              aircraft_name: (booking.aircraft_name ?? 'Cessna 172N').replace(/Cessna 172(?!N)/g, 'Cessna 172N'),
                              aircraft_registration: booking.aircraft_registration ?? aircraft?.registration ?? 'VH-KZG',
                              estimated_hours: booking.estimated_hours ?? null,
                            }}
                            pendingRescheduleRequest={pendingReschedule}
                            latestRescheduleRequest={latestReschedule}
                            hasNightVfrRating={profile?.has_night_vfr_rating ?? null}
                            hasInvoice={Boolean(
                              (booking.bookingInvoice && ['paid', 'settled', 'waived'].includes(booking.bookingInvoice.status)) ||
                              (booking.blockTimePayInvoice && ['paid', 'settled', 'waived'].includes((booking.blockTimePayInvoice as any).status))
                            )}
                            flightRecordStatus={booking.flight_records?.[0]?.status}
                          />
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </section>

            <section>
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[18px] text-[#1a4fd6]">flight_land</span>
                  <span className="text-[13px] font-semibold text-[#152d5a] tracking-[0.05em] uppercase">Flight History</span>
                </div>
              </div>

              {completedFlights.length > 0 ? (
                <div className="flex flex-col gap-4">
                  {completedFlights.map((booking) => {
                    const aircraft = Array.isArray(booking.aircraft) ? booking.aircraft[0] : booking.aircraft
                    const checkoutOutcome = booking.booking_type === 'checkout' ? checkoutOutcomeMap[booking.id] ?? null : null
                    const bookingInvoice = booking.bookingInvoice
                    const blockTimePayInvoice = booking.blockTimePayInvoice
                    // TODO: restore when Download Invoice is re-enabled
                    // const bookingInvoiceHref = bookingInvoice?.pdf_url ?? `/dashboard/bookings/${booking.id}/invoice`
                    // const bookingInvoiceLabel = bookingInvoice?.status === 'paid' ? 'DOWNLOAD RECEIPT' : 'DOWNLOAD INVOICE'
                    const bookingAny = booking as any
                    const isCancelled = booking.status === 'cancelled'
                    const isCheckout = booking.booking_type === 'checkout'
                    const isCancelledByAdmin = isCheckout
                      ? booking.checkout_lifecycle_status === 'cancelled_by_admin'
                      : (bookingAny.cancellation_category === 'admin' || bookingAny.cancellation_category === 'weather' || bookingAny.cancellation_category === 'maintenance')
                    const rawCancelNote = (isCheckout ? booking.admin_notes : (bookingAny.cancellation_reason || booking.admin_notes))?.trim() || null
                    let adminCancelNoteText: string | null = rawCancelNote
                    if (adminCancelNoteText) {
                      adminCancelNoteText = adminCancelNoteText
                        .replace(/\s*\((?:flight\s+)?(?:never|did\s+not)\s+took?\s+place\)/gi, '')
                        .trim()
                      if (
                        !adminCancelNoteText ||
                        /^closed\s+(?:permanently\s+)?by\s+admin\.?$/i.test(adminCancelNoteText) ||
                        /^cancelled\s+by\s+admin\.?$/i.test(adminCancelNoteText)
                      ) {
                        adminCancelNoteText = null
                      }
                    }
                    const cancelMessageLabel = isCancelled
                      ? (isCancelledByAdmin
                          ? (isCheckout ? 'Checkout cancelled by admin' : 'Flight cancelled by admin')
                          : (isCheckout ? 'Checkout cancelled by you' : 'Cancelled by you'))
                      : null

                    return (
                      <div key={booking.id} className="bg-white border border-[#152d5a]/10 rounded-2xl overflow-visible flex flex-col sm:flex-row relative">
                        <div
                          className="w-full h-36 sm:w-[220px] sm:h-auto sm:min-h-[160px] flex-shrink-0 bg-cover bg-center rounded-t-2xl sm:rounded-t-none sm:rounded-l-2xl overflow-hidden"
                          style={{ backgroundImage: `url('/Cessna-172.webp')` }}
                        />
                        <div className="flex-1 min-w-0 p-4 sm:p-5 flex flex-col justify-between gap-3">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className={`text-[11px] font-semibold uppercase tracking-wide px-2.5 py-1 rounded-full ${
                              booking.booking_type === 'checkout'
                                ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                : 'bg-[#f0f6ff] text-[#4b6390] border border-[#152d5a]/10'
                            }`}>
                              {booking.booking_type === 'checkout' ? 'Checkout Flight' : 'Rental Booking'}
                            </span>
                            <StatusBadge
                              status={booking.status}
                              bookingType={booking.booking_type}
                              checkoutOutcome={checkoutOutcome}
                              isAwaitingManualPayment={
                                booking.booking_type === 'checkout'
                                   ? pendingCheckoutManualPaymentBookingIds.has(booking.id)
                                  : (bookingInvoice?.status === 'bank_transfer_pending_review' || blockTimePayInvoice?.status === 'bank_transfer_pending_review')
                              }
                              hasBlockTimePayInvoice={Boolean(blockTimePayInvoice)}
                              blockTimePayInvoiceKind={blockTimePayInvoice?.kind ?? null}
                            />
                          </div>
                          <div>
                            <p className="text-[18px] font-semibold text-[#152d5a] leading-snug">
                              {(booking.aircraft_name ?? 'Cessna 172N').replace(/Cessna 172(?!N)/g, 'Cessna 172N')}
                            </p>
                            <p className="text-[12px] text-[#4b6390] mt-0.5">{booking.aircraft_registration ?? aircraft?.registration ?? 'VH-KZG'}</p>
                            {isCancelled && cancelMessageLabel && (
                              isCancelledByAdmin && adminCancelNoteText ? (
                                <div className="mt-1.5 min-w-0 max-w-full">
                                  <AdminCancelNote
                                    note={adminCancelNoteText}
                                    label={`${cancelMessageLabel} —`}
                                    tooltipTitle="Cancelled by admin"
                                  />
                                </div>
                              ) : (
                                <div className="mt-1.5 flex min-w-0 max-w-full items-center gap-1.5 text-red-500">
                                  <span
                                    className="material-symbols-outlined shrink-0 text-[14px] leading-none"
                                    style={{ fontVariationSettings: "'FILL' 1" }}
                                    aria-hidden
                                  >
                                    cancel
                                  </span>
                                  <span className="min-w-0 truncate text-[12px] font-medium leading-none">
                                    {cancelMessageLabel}
                                  </span>
                                </div>
                              )
                            )}
                            {booking.booking_type === 'checkout' && booking.status !== 'cancelled' && checkoutOutcome && (
                              <div className="flex items-center gap-2 mt-1">
                                <span className="material-symbols-outlined text-[14px] leading-none text-[#4b6390]">assignment_turned_in</span>
                                <span className={`text-[12px] font-semibold leading-none ${
                                  checkoutOutcome === 'cleared_to_fly'
                                    ? 'text-green-600'
                                    : checkoutOutcome === 'additional_checkout_required' || checkoutOutcome === 'not_currently_eligible'
                                    ? 'text-red-500'
                                    : 'text-amber-600'
                                }`}>
                                  {checkoutOutcome === 'cleared_to_fly' ? 'Outcome: Cleared to fly' :
                                   checkoutOutcome === 'additional_checkout_required' ? 'Outcome: Additional checkout required' :
                                   checkoutOutcome === 'checkout_required' ? 'Outcome: Checkout required' :
                                   checkoutOutcome === 'not_currently_eligible' ? 'Outcome: Not currently eligible' :
                                   checkoutOutcome === 'checkout_reschedule_required' ? 'Outcome: Reschedule required' :
                                   `Outcome: ${checkoutOutcome.replace(/_/g, ' ')}`}
                                </span>
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-3 text-[12px] leading-none text-[#4b6390] flex-wrap">
                            {booking.scheduled_start && (
                              <span className="inline-flex items-center gap-1.5">
                                <span className="material-symbols-outlined text-[14px] leading-none">calendar_today</span>
                                <span className="leading-none">{formatDateFromISO(booking.scheduled_start)}</span>
                              </span>
                            )}
                            {booking.scheduled_start && booking.scheduled_end && (
                              <>
                                <span className="text-[#152d5a]/20 leading-none" aria-hidden>•</span>
                                <span className="inline-flex items-center gap-1.5">
                                  <span className="material-symbols-outlined text-[14px] leading-none">schedule</span>
                                  <span className="leading-none tabular-nums">
                                    {formatTime12hFromISO(booking.scheduled_start)} – {formatTime12hFromISO(booking.scheduled_end)}
                                  </span>
                                </span>
                              </>
                            )}
                            {booking.estimated_hours && (
                              <>
                                <span className="text-[#152d5a]/20 leading-none" aria-hidden>•</span>
                                <span className="inline-flex items-center gap-1.5">
                                  <span className="material-symbols-outlined text-[14px] leading-none">timer</span>
                                  <span className="leading-none text-[#4b6390]">
                                    {isMultiDayBooking(booking.scheduled_start, booking.scheduled_end)
                                      ? 'Booking Window'
                                      : 'Est. Duration'}
                                  </span>
                                  <span className="font-semibold leading-none text-[#152d5a]">{booking.estimated_hours} hrs</span>
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-col gap-2 p-4 justify-center sm:border-l border-t sm:border-t-0 border-[#152d5a]/[0.07] w-full sm:w-[180px] flex-shrink-0">
                          <Link
                            href={`/dashboard/bookings/${booking.id}`}
                            className="flex items-center justify-between whitespace-nowrap bg-[#152d5a] hover:bg-[#1a3a6e] text-white text-[13px] font-bold px-4 py-2.5 rounded-xl transition-colors"
                          >
                            VIEW DETAILS
                            <span className="material-symbols-outlined text-[16px] ml-2">chevron_right</span>
                          </Link>
                          {(() => {
                            const isInvoiceSettled = Boolean(bookingInvoice && ['paid', 'settled', 'waived'].includes(bookingInvoice.status))
                            const isBlockTimeInvoiceSettled = !blockTimePayInvoice || ['paid', 'settled', 'waived'].includes((blockTimePayInvoice as any).status)
                            const isBookingPaymentPending = booking.status === 'payment_pending' || booking.status === 'checkout_payment_required'
                            const canDownloadInvoice = isInvoiceSettled && isBlockTimeInvoiceSettled && !isBookingPaymentPending

                            if (!canDownloadInvoice) return null

                            return (
                              <a
                                href={`/dashboard/bookings/${booking.id}/invoice`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex items-center justify-center gap-1.5 whitespace-nowrap bg-white hover:bg-[#f0f6ff] text-[#152d5a] border border-[#152d5a]/20 text-[11px] font-bold tracking-[0.04em] px-3.5 py-2 rounded-xl transition-colors shadow-sm"
                              >
                                <span className="material-symbols-outlined text-[15px] text-[#1a4fd6]">download</span>
                                Download Invoice
                              </a>
                            )
                          })()}
                          {(() => {
                            const isCheckoutPayRequired =
                              booking.booking_type === 'checkout' &&
                              booking.status === 'checkout_payment_required' &&
                              bookingInvoice?.status !== 'waived'
                            const isCheckoutAwaitingReview =
                              isCheckoutPayRequired && pendingCheckoutManualPaymentBookingIds.has(booking.id)

                            const isRentalPayRequired =
                              booking.booking_type !== 'checkout' &&
                              (Boolean(bookingInvoice && bookingInvoice.status !== 'waived' && booking.status === 'payment_pending') ||
                               Boolean(blockTimePayInvoice))
                            const isRentalAwaitingReview =
                              isRentalPayRequired &&
                              (bookingInvoice?.status === 'bank_transfer_pending_review' ||
                               blockTimePayInvoice?.status === 'bank_transfer_pending_review')

                            const showPayInvoice = isCheckoutPayRequired || isRentalPayRequired
                            if (!showPayInvoice) return null

                            const isPendingReview = isCheckoutAwaitingReview || isRentalAwaitingReview

                            return (
                              <Link
                                href={`/dashboard/bookings/${booking.id}#payment`}
                                className={`flex items-center justify-center gap-1.5 whitespace-nowrap text-[11px] font-bold tracking-[0.08em] uppercase px-4 py-2 rounded-xl transition-colors ${
                                  isPendingReview
                                    ? 'border border-[#152d5a]/20 bg-white text-[#152d5a] hover:bg-[#f0f6ff]'
                                    : 'bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e]'
                                }`}
                              >
                                <span className="material-symbols-outlined text-[14px]">
                                  {isPendingReview ? 'hourglass_empty' : 'payments'}
                                </span>
                                {isPendingReview
                                  ? 'View Payment'
                                  : 'Pay Invoice'}
                              </Link>
                            )
                          })()}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-8 flex flex-col items-center gap-4 text-center">
                  <div className="w-14 h-14 rounded-full bg-[#f0f6ff] flex items-center justify-center">
                    <span className="material-symbols-outlined text-[28px] text-[#1a4fd6]">flight_land</span>
                  </div>
                  <div>
                    <p className="text-[16px] font-semibold text-[#152d5a]">No flight history yet</p>
                    <p className="text-[13px] text-[#4b6390] mt-1 max-w-[320px]">
                      {clearanceStatus === 'cleared_to_fly'
                        ? 'Your completed flights will appear here after each booking.'
                        : 'Complete your checkout flight to start building your flight history.'}
                    </p>
                  </div>
                  {clearanceStatus !== 'cleared_to_fly' && (
                    <Link
                      href="/dashboard/checkout"
                      className="inline-flex items-center gap-2 bg-[#1a4fd6] hover:bg-[#153eb5] text-white font-semibold text-[13px] px-5 py-2.5 rounded-xl transition-colors"
                    >
                      <span className="material-symbols-outlined text-[16px]">how_to_reg</span>
                      Request Checkout Flight
                    </Link>
                  )}
                </div>
              )}
            </section>
          </div>

          <div className="w-full lg:w-[300px] flex-shrink-0 flex flex-col gap-6">
            {unpaidOverageInvoices.length > 0 ? (
              <div className="bg-white border border-amber-200 rounded-2xl p-5">
                <div className="flex items-center gap-2 mb-3">
                  <span className="material-symbols-outlined text-[16px] text-amber-500">warning</span>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">Payment Required</span>
                </div>
                <p className="text-[15px] font-semibold text-amber-700">Block time overage unpaid</p>
                <p className="text-[12px] text-[#4b6390] mt-1 mb-3">
                  Your flight exceeded your block time balance by ${unpaidOverageTotal.toFixed(2)}. Pay the overage to book again.
                </p>
                <Link
                  href={unpaidOverageInvoices[0]?.booking_id ? `/dashboard/bookings/${unpaidOverageInvoices[0].booking_id}#payment` : '/dashboard/pricing'}
                  className="inline-flex items-center gap-2 bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e] font-semibold text-[13px] px-4 py-2.5 rounded-xl transition-colors w-full justify-center"
                >
                  <span className="material-symbols-outlined text-[15px]">credit_card</span>
                  Pay Overage
                </Link>
              </div>
            ) : unpaidLandingInvoices.length > 0 ? (
              <div className="bg-white border border-amber-200 rounded-2xl p-5">
                <div className="flex items-center gap-2 mb-3">
                  <span className="material-symbols-outlined text-[16px] text-amber-500">payments</span>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">Payment Status</span>
                </div>
                <p className="text-[15px] font-semibold text-amber-700">Landing fee payment required</p>
                <p className="text-[12px] text-[#4b6390] mt-1 mb-3">
                  Flight hours are settled from block time. ${unpaidLandingTotal.toFixed(2)} in landing fees
                  {unpaidLandingInvoices.length === 1
                    ? ` (invoice ${unpaidLandingInvoices[0].invoice_number})`
                    : ` across ${unpaidLandingInvoices.length} invoices`}{' '}
                  still needs payment.
                </p>
                <Link
                  href={unpaidLandingInvoices[0]?.booking_id ? `/dashboard/bookings/${unpaidLandingInvoices[0].booking_id}#payment` : '/dashboard/purchases'}
                  className="inline-flex items-center gap-2 bg-[#f59e0b] hover:bg-[#d97706] text-[#0d1b3e] font-semibold text-[13px] px-4 py-2.5 rounded-xl transition-colors w-full justify-center"
                >
                  <span className="material-symbols-outlined text-[15px]">credit_card</span>
                  Pay Landing Fee
                </Link>
              </div>
            ) : (pendingReviewOverageInvoices.length > 0 || pendingReviewLandingInvoices.length > 0) ? (
              <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-5">
                <div className="flex items-center gap-2 mb-3">
                  <span className="material-symbols-outlined text-[16px] text-blue-500">hourglass_empty</span>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">Payment Status</span>
                </div>
                <p className="text-[15px] font-semibold text-[#1a4fd6]">Payment proof submitted</p>
                <p className="text-[12px] text-[#4b6390] mt-1 mb-3">
                  Our team is reviewing your flight payment. We&apos;ll confirm within 2–24 hours.
                </p>
                <Link
                  href={
                    (pendingReviewOverageInvoices[0] || pendingReviewLandingInvoices[0])?.booking_id
                      ? `/dashboard/bookings/${(pendingReviewOverageInvoices[0] || pendingReviewLandingInvoices[0]).booking_id}#payment`
                      : '/dashboard/bookings'
                  }
                  className="inline-flex items-center gap-2 border border-[#152d5a]/20 bg-white hover:bg-[#f0f6ff] text-[#152d5a] font-semibold text-[13px] px-4 py-2.5 rounded-xl transition-colors w-full justify-center"
                >
                  <span className="material-symbols-outlined text-[15px]">visibility</span>
                  View Payment
                </Link>
              </div>
            ) : (
              <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-5">
                <div className="flex items-center gap-2 mb-3">
                  <span className="material-symbols-outlined text-[16px] text-[#1a4fd6]">payments</span>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">Payment Status</span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-[15px] font-semibold text-green-700">No outstanding payments</p>
                    <p className="text-[12px] text-[#4b6390] mt-0.5">All booked flights are paid in full.</p>
                  </div>
                  <span className="material-symbols-outlined text-[28px] text-green-500">check_circle</span>
                </div>
              </div>
            )}

            <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-5">
              <div className="flex items-center gap-2 mb-3">
                <span className="material-symbols-outlined text-[16px] text-[#1a4fd6]">headset_mic</span>
                <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">OPS Contact</span>
              </div>
              <p className="text-[14px] font-semibold text-[#152d5a]">Need assistance?</p>
              <p className="text-[12px] text-[#4b6390] mt-1 mb-3">Our operations team is here to help.</p>
              <a href={`tel:${ADMIN_CONTACT_PHONE_TEL}`} className="block text-[13px] font-semibold text-[#1a4fd6] hover:underline">{ADMIN_CONTACT_PHONE_DISPLAY}</a>
              <a href={`mailto:${ADMIN_CONTACT_EMAIL}`} className="block text-[13px] text-[#1a4fd6] hover:underline mt-0.5">{ADMIN_CONTACT_EMAIL}</a>
            </div>

            <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-5">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-[16px] text-[#1a4fd6]">history</span>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#4b6390]">Recent Activity</span>
                </div>
                <Link href="/dashboard/bookings" className="text-[12px] text-[#1a4fd6] hover:underline font-medium">View all</Link>
              </div>
              {[...rowsWithInvoices]
                .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
                .slice(0, 4)
                .map((row) => (
                <div key={row.id} className="py-3 border-b border-[#152d5a]/[0.06] last:border-0">
                  <div className="mb-1.5">
                    <StatusBadge
                      status={row.status}
                      bookingType={row.booking_type}
                      isAwaitingManualPayment={
                        row.status === 'checkout_payment_required'
                          ? paymentSubmittedAwaitingConfirmation
                          : row.status === 'payment_pending'
                            ? (standardInvoiceByBookingId.get(row.id)?.status === 'bank_transfer_pending_review' || row.blockTimePayInvoice?.status === 'bank_transfer_pending_review')
                            : false
                      }
                      hasBlockTimePayInvoice={Boolean(row.blockTimePayInvoice)}
                      blockTimePayInvoiceKind={row.blockTimePayInvoice?.kind ?? null}
                    />
                  </div>
                  <p className="text-[12px] font-semibold text-[#152d5a] leading-snug mb-1">
                    {row.booking_type === 'checkout' ? 'Checkout request submitted' : 'Rental booking confirmed'}
                  </p>
                  <p className="text-[11px] text-[#4b6390]">
                    {(row.aircraft_name ?? 'Cessna 172N').replace(/Cessna 172(?!N)/g, 'Cessna 172N')} · {row.aircraft_registration ?? 'VH-KZG'}
                  </p>
                  {row.created_at && (
                    <p className="text-[11px] text-[#4b6390]">
                      {formatDateFromISO(row.created_at)} · {formatTime12hFromISO(row.created_at)}
                    </p>
                  )}
                  {(row.status === 'checkout_payment_required' || row.status === 'payment_pending') && (
                    (row.status === 'checkout_payment_required'
                      ? paymentSubmittedAwaitingConfirmation
                      : (standardInvoiceByBookingId.get(row.id)?.status === 'bank_transfer_pending_review' || row.blockTimePayInvoice?.status === 'bank_transfer_pending_review')) ? (
                      <span className="text-[11px] text-[#1a4fd6] mt-1 block">Awaiting confirmation</span>
                    ) : (
                      <Link
                        href={`/dashboard/bookings/${row.id}#payment`}
                        className="text-[11px] font-semibold text-[#f59e0b] hover:underline mt-1 block"
                      >
                        Pay invoice →
                      </Link>
                    )
                  )}
                  {row.blockTimePayInvoice && row.status !== 'payment_pending' && row.status !== 'checkout_payment_required' && (
                    <Link
                      href={`/dashboard/bookings/${row.id}#payment`}
                      className="text-[11px] font-semibold text-[#f59e0b] hover:underline mt-1 block"
                    >
                      Pay invoice →
                    </Link>
                  )}
                </div>
              ))}
              <Link href="/dashboard/bookings" className="block text-center text-[12px] font-semibold text-[#1a4fd6] hover:underline mt-3 pt-3 border-t border-[#152d5a]/[0.06]">
                View all activity
              </Link>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
