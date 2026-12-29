'use client'

import { useState, useTransition, type ComponentProps } from 'react'
import { useRouter } from 'next/navigation'
import { FlightRescheduleModal, type RescheduleFormData } from '@/app/dashboard/bookings/FlightChangeActions'
import { adminRescheduleRentalBooking } from '@/app/actions/rental-reschedule'

type ModalProps = ComponentProps<typeof FlightRescheduleModal>

type Props = {
  booking: ModalProps['booking'] & { scheduled_end: string }
  aircraftId: string
  hasNightVfrRating?: boolean | null
  label?: string
  className?: string
}

/** Moves a rental straight away, with no customer request needed. The customer is emailed. */
export default function AdminRescheduleBookingButton({
  booking,
  aircraftId,
  hasNightVfrRating,
  label = 'Reschedule Flight',
  className,
}: Props) {
  const router = useRouter()
  const [isOpen, setIsOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const durationMin = Math.max(
    15,
    Math.round((new Date(booking.scheduled_end).getTime() - new Date(booking.scheduled_start).getTime()) / 60_000),
  )

  const handleSubmit = ({ startDate, startTime, returnDate, returnTime }: RescheduleFormData) => {
    setError(null)
    startTransition(async () => {
      try {
        const result = await adminRescheduleRentalBooking(booking.id, { startDate, startTime, returnDate, returnTime })
        if (!result.ok) {
          setError(result.error)
          return
        }
        setIsOpen(false)
        router.refresh()
      } catch {
        setError('Could not reach the server. Please try again.')
      }
    })
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError(null)
          setIsOpen(true)
        }}
        className={
          className ??
          'inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-white hover:bg-[#f0f6ff] border border-[#152d5a]/25 text-[#152d5a] rounded-xl text-xs font-semibold uppercase tracking-wider transition-colors shadow-xs'
        }
      >
        <span className="material-symbols-outlined text-[16px]">event_repeat</span>
        {label}
      </button>

      {isOpen && (
        <FlightRescheduleModal
          mode="admin"
          submitError={error}
          booking={booking}
          aircraftId={aircraftId}
          initialNightVfrRating={hasNightVfrRating}
          originalDurationMin={durationMin}
          submitting={isPending}
          onClose={() => setIsOpen(false)}
          onSubmit={handleSubmit}
        />
      )}
    </>
  )
}
