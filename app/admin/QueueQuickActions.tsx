'use client'

import { useState } from 'react'
import { formatDateFromISO, formatTime12hFromISO } from '@/lib/formatDateTime'
import { isSameSydneyCalendarDay } from '@/lib/utils/sydney-time'
import AdminCancelBookingButton from './bookings/requests/[id]/AdminCancelBookingButton'
import AdminRescheduleBookingButton from './bookings/requests/[id]/AdminRescheduleBookingButton'
import AdminRescheduleReviewProvider, { RescheduleReviewButton } from './bookings/requests/[id]/AdminRescheduleReviewProvider'
import CheckoutTimeModal from './bookings/requests/[id]/CheckoutTimeModal'

/** What an admin can do to a booking straight from its Action Queue card. */
export type QueueQuickActionData = {
  bookingId: string
  isCheckout: boolean
  status: string
  scheduledStart: string
  scheduledEnd: string
  aircraftId: string
  aircraftRegistration: string | null
  hasNightVfrRating: boolean | null
  canReschedule: boolean
  canCancel: boolean
  hasPendingAdminProposal?: boolean
  /** A customer's requested new time that is waiting for approve or reject. */
  request?: { id: string; start: string; end: string; note: string | null } | null
}

// The icon font sets its own size, so the smaller icons need !important.
const BASE_CLASS =
  'inline-flex h-8 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-full border bg-white px-2 text-[12px] font-medium transition-colors [&>.material-symbols-outlined]:!text-[15px]'
const NEUTRAL_CLASS = `${BASE_CLASS} border-slate-200 text-slate-600 hover:border-slate-300 hover:text-[#152d5a] hover:bg-[#f0f6ff]`
const DANGER_CLASS = `${BASE_CLASS} border-rose-200 text-rose-600 hover:bg-rose-50`
const REVIEW_CLASS = `${BASE_CLASS} border-amber-300 text-amber-800 hover:bg-amber-50 [&>.material-symbols-outlined]:hidden`

function CheckoutTimeButton({ data }: { data: QueueQuickActionData }) {
  const [isOpen, setIsOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)} className={NEUTRAL_CLASS}>
        <span className="material-symbols-outlined text-[15px]">event_repeat</span>
        Reschedule
      </button>
      {isOpen && (
        <CheckoutTimeModal
          bookingId={data.bookingId}
          scheduledStart={data.scheduledStart}
          hasPendingAdminProposal={data.hasPendingAdminProposal}
          onClose={() => setIsOpen(false)}
        />
      )}
    </>
  )
}

export default function QueueQuickActions({
  data,
  customerName,
  customerEmail,
}: {
  data: QueueQuickActionData
  customerName: string
  customerEmail?: string | null
}) {
  const { scheduledStart, scheduledEnd, request } = data
  const registration = data.aircraftRegistration ?? 'VH-KZG'
  const isMultiDay = !isSameSydneyCalendarDay(scheduledStart, scheduledEnd)
  const startDate = formatDateFromISO(scheduledStart)

  return (
    // The card ignores clicks and key presses that come from inside this wrapper.
    <div data-quick-actions className="flex w-full items-center gap-1.5">
      {request && (
        <AdminRescheduleReviewProvider
          changeRequestId={request.id}
          currentStart={scheduledStart}
          currentEnd={scheduledEnd}
          requestedStart={request.start}
          requestedEnd={request.end}
          customerNote={request.note}
          customerName={customerName}
          isRental={!data.isCheckout}
        >
          <RescheduleReviewButton label="Review new time" className={REVIEW_CLASS} />
        </AdminRescheduleReviewProvider>
      )}
      {data.canReschedule &&
        (data.isCheckout ? (
          <CheckoutTimeButton data={data} />
        ) : (
          <AdminRescheduleBookingButton
            booking={{
              id: data.bookingId,
              booking_type: 'standard',
              status: data.status,
              scheduled_start: scheduledStart,
              scheduled_end: scheduledEnd,
              aircraft_name: 'Cessna 172N',
              aircraft_registration: registration,
            }}
            aircraftId={data.aircraftId}
            hasNightVfrRating={data.hasNightVfrRating}
            label="Reschedule"
            className={NEUTRAL_CLASS}
          />
        ))}
      {data.canCancel && (
        <AdminCancelBookingButton
          bookingId={data.bookingId}
          isCheckout={data.isCheckout}
          customerName={customerName}
          customerEmail={customerEmail}
          aircraftLabel={`Cessna 172N (${registration})`}
          scheduleRangeLabel={isMultiDay ? `${startDate} – ${formatDateFromISO(scheduledEnd)}` : startDate}
          timeRangeLabel={`${formatTime12hFromISO(scheduledStart)} – ${formatTime12hFromISO(scheduledEnd)}`}
          isMultiDay={isMultiDay}
          label="Cancel"
          className={DANGER_CLASS}
        />
      )}
    </div>
  )
}
