'use client'

import Link from 'next/link'
import CheckoutChangeActions from '@/app/dashboard/checkout/CheckoutChangeActions'
import FlightChangeActions from './FlightChangeActions'
import CustomerBookingActions from './[id]/CustomerBookingActions'

const CANCELLABLE_STATUSES = ['confirmed', 'pending_confirmation', 'ready_for_dispatch', 'dispatched']

type RescheduleRequestLite = {
  id: string
  status: string
  requested_scheduled_start: string | null
  requested_scheduled_end: string | null
  admin_note?: string | null
}

type Props = {
  booking: {
    id: string
    booking_type: string
    status: string
    scheduled_start: string
    scheduled_end?: string | null
    checkout_lifecycle_status?: string | null
    aircraft_id?: string | null
    aircraft_name?: string | null
    aircraft_registration?: string | null
    estimated_hours?: number | null
  }
  pendingRescheduleRequest: RescheduleRequestLite | null
  latestRescheduleRequest: RescheduleRequestLite | null
  hasNightVfrRating?: boolean | null
  hasInvoice?: boolean
  flightRecordStatus?: string | null
}

export default function UpcomingBookingActions({
  booking,
  pendingRescheduleRequest,
  latestRescheduleRequest,
  hasNightVfrRating,
  hasInvoice,
  flightRecordStatus,
}: Props) {
  const isCheckout = booking.booking_type === 'checkout'
  const msUntilDeparture = new Date(booking.scheduled_start).getTime() - Date.now()
  const isWithin24Hours = msUntilDeparture <= 24 * 60 * 60 * 1000
  const departureSydney = new Date(booking.scheduled_start).toLocaleString('en-AU', {
    timeZone: 'Australia/Sydney',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  const showCancelButton =
    !isCheckout && CANCELLABLE_STATUSES.includes(booking.status)

  const isClarificationNeeded =
    booking.status === 'needs_clarification' ||
    (booking.status === 'pending_post_flight_review' && flightRecordStatus === 'needs_clarification')

  return (
    <div className="flex flex-col gap-2 p-4 justify-center sm:border-l border-t sm:border-t-0 border-[#152d5a]/[0.07] w-full sm:w-[200px] flex-shrink-0">
      {isClarificationNeeded ? (
        <Link
          href={`/dashboard/bookings/${booking.id}?action=flight_record`}
          className="flex items-center justify-between whitespace-nowrap bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white text-[12px] font-bold tracking-wide px-4 py-2.5 rounded-xl transition-all shadow-sm hover:shadow"
        >
          <span>Update Flight Record</span>
          <span className="material-symbols-outlined text-[17px]">edit_note</span>
        </Link>
      ) : null}

      <Link
        href={`/dashboard/bookings/${booking.id}`}
        className="flex items-center justify-between whitespace-nowrap bg-[#152d5a] hover:bg-[#1a3a6e] text-white text-[13px] font-bold px-4 py-2.5 rounded-xl transition-colors"
      >
        VIEW DETAILS
        <span className="material-symbols-outlined text-[16px] ml-2">chevron_right</span>
      </Link>

      {hasInvoice && (
        <a
          href={`/dashboard/bookings/${booking.id}/invoice`}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-1.5 whitespace-nowrap bg-white hover:bg-[#f0f6ff] text-[#152d5a] border border-[#152d5a]/20 text-[11px] font-bold tracking-[0.04em] px-3.5 py-2 rounded-xl transition-colors shadow-sm"
        >
          <span className="material-symbols-outlined text-[15px] text-[#1a4fd6]">download</span>
          Download Invoice
        </a>
      )}

      {isCheckout && booking.aircraft_id ? (
        <CheckoutChangeActions
          variant="listCard"
          checkout={{
            id: booking.id,
            booking_type: booking.booking_type,
            status: booking.status,
            scheduled_start: booking.scheduled_start,
            scheduled_end: booking.scheduled_end ?? null,
            checkout_lifecycle_status: booking.checkout_lifecycle_status ?? null,
          }}
          aircraftId={booking.aircraft_id}
          pendingRescheduleRequest={pendingRescheduleRequest}
          latestRescheduleRequest={latestRescheduleRequest}
        />
      ) : booking.aircraft_id ? (
        <FlightChangeActions
          variant="listCard"
          booking={{
            id: booking.id,
            booking_type: booking.booking_type,
            status: booking.status,
            scheduled_start: booking.scheduled_start,
            scheduled_end: booking.scheduled_end ?? null,
            aircraft_name: booking.aircraft_name ?? null,
            aircraft_registration: booking.aircraft_registration ?? null,
            estimated_hours: booking.estimated_hours ?? null,
          }}
          aircraftId={booking.aircraft_id}
          hasNightVfrRating={hasNightVfrRating}
          hasPendingReschedule={!!pendingRescheduleRequest}
        />
      ) : (
        <>
          <Link
            href={`/dashboard/bookings/${booking.id}`}
            className="flex items-center justify-center whitespace-nowrap border border-[#152d5a]/20 text-[#152d5a] hover:bg-[#f0f6ff] text-[11px] font-bold tracking-[0.08em] uppercase px-4 py-2 rounded-xl transition-colors"
          >
            Reschedule flight
          </Link>
          {showCancelButton && (
            <CustomerBookingActions
              variant="listCard"
              bookingId={booking.id}
              showCancelButton
              showFlightRecordButton={false}
              isWithin24Hours={isWithin24Hours}
              departureSydney={departureSydney}
            />
          )}
        </>
      )}
    </div>
  )
}
