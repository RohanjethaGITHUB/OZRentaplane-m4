'use client'

import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { CheckCircle2, Clock3, X } from 'lucide-react'
import ModalPortal from '@/components/ModalPortal'
import { formatDateTime } from '@/lib/formatDateTime'
import { sydneyInputToUTC } from '@/lib/utils/sydney-time'

type BookingConfirmationModalProps = {
  open: boolean
  bookingId: string
  bookingReference: string
  bookingStatus: string
  bookingMode: 'single' | 'multi'
  startDT: string
  endDT: string
  estimatedHours: number | null
  onClose: () => void
}

function formatInputAsAU(dtLocal: string): string {
  const utc = sydneyInputToUTC(dtLocal)
  if (!utc) return '—'
  return formatDateTime(utc)
}

function formatDuration(hours: number): string {
  const wholeHours = Math.floor(hours)
  const minutes = Math.round((hours - wholeHours) * 60)
  if (minutes === 0) return `${wholeHours}h`
  if (wholeHours === 0) return `${minutes}m`
  return `${wholeHours}h ${minutes}m`
}

function formatStatusLabel(status: string): string {
  return status
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

export default function BookingConfirmationModal({
  open,
  bookingId,
  bookingReference,
  bookingStatus,
  bookingMode,
  startDT,
  endDT,
  estimatedHours,
  onClose,
}: BookingConfirmationModalProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const isConfirmed = bookingStatus === 'confirmed'

  useEffect(() => {
    if (!open) return

    closeButtonRef.current?.focus()

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  return (
    <ModalPortal>
      {/* Bottom sheet on phones, centred dialog from sm up. */}
      <div className="fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-6">
        <button
          type="button"
          aria-label="Close booking confirmation dialog"
          onClick={onClose}
          className="absolute inset-0 bg-slate-950/60 backdrop-blur-sm"
        />

        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="booking-confirmation-title"
          className="relative z-10 flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-[#dbe3ef] bg-white text-[#152d5a] shadow-[0_24px_80px_rgba(21,45,90,0.18)] sm:max-h-[calc(100dvh-3rem)] sm:rounded-3xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="absolute inset-x-0 top-0 z-10 h-1.5 bg-[#1a4fd6]" />

          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="absolute right-3 top-4 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full text-[#6b7280] transition-colors hover:bg-[#f1f5f9] hover:text-[#152d5a] sm:right-5 sm:top-5"
            aria-label="Close booking confirmation dialog"
          >
            <X className="h-4 w-4" />
          </button>

          {/* Scrollable content */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="flex items-start gap-3 px-5 pb-4 pt-6 sm:gap-4 sm:px-8 sm:pb-6">
              <div
                className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl sm:h-12 sm:w-12 ${
                  isConfirmed ? 'bg-emerald-50 text-emerald-600 border border-emerald-200' : 'bg-[#f0f6ff] text-[#1a4fd6] border border-[#dbe7f4]'
                }`}
              >
                <CheckCircle2 className="h-5 w-5 sm:h-6 sm:w-6" />
              </div>

              <div className="min-w-0 flex-1 pr-8 sm:pr-10">
                <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#6b7280] sm:text-[11px]">
                  {isConfirmed ? 'Booking confirmed' : 'Request received'}
                </p>
                <h3
                  id="booking-confirmation-title"
                  className="mt-1 text-xl font-semibold leading-tight sm:text-3xl"
                >
                  {isConfirmed ? 'Your booking is confirmed' : 'Your booking request is submitted'}
                </h3>
                <p className="mt-2 max-w-xl text-[13px] leading-5 text-[#4b6390] sm:text-sm sm:leading-6">
                  {isConfirmed
                    ? 'Review the booking details below, then open the booking directly or head back to your booking list.'
                    : 'Our operations team will review the request shortly. Review the details below, then open the booking directly or head back to your booking list.'}
                </p>
              </div>
            </div>

            <div className="px-5 pb-4 sm:px-8 sm:pb-5">
              <div className="grid gap-3 sm:gap-4 md:grid-cols-[1.1fr_0.9fr]">
                <div className="rounded-2xl border border-[#e2e8f0] bg-white p-4 shadow-[0_1px_0_rgba(21,45,90,0.02)] sm:p-5">
                  <p className="text-[10px] font-bold uppercase tracking-[0.25em] text-[#1a4fd6]/80">
                    Booking reference
                  </p>
                  <p className="mt-2 break-all font-mono text-xl font-bold tracking-[0.06em] text-[#152d5a] sm:text-3xl sm:tracking-[0.12em]">
                    {bookingReference}
                  </p>
                  <p className="mt-2 text-xs text-[#6b7280]">
                    Save this reference for your records.
                  </p>
                </div>

                <div className="rounded-2xl border border-[#e2e8f0] bg-white p-4 shadow-[0_1px_0_rgba(21,45,90,0.02)] sm:p-5">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.22em] text-[#64748b] sm:text-xs">
                    <Clock3 className="h-4 w-4" />
                    Status
                  </div>
                  <p className="mt-1.5 text-base font-semibold text-[#152d5a] sm:mt-2 sm:text-lg">
                    {formatStatusLabel(bookingStatus)}
                  </p>
                  <p className="mt-1.5 text-[13px] leading-5 text-[#4b6390] sm:mt-2 sm:text-sm sm:leading-6">
                    {isConfirmed
                      ? 'This booking is ready and visible in your bookings list.'
                      : 'This booking is waiting on operations review before final confirmation.'}
                  </p>
                </div>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 rounded-2xl border border-[#e2e8f0] bg-white p-4 shadow-[0_1px_0_rgba(21,45,90,0.02)] sm:mt-4 sm:grid-cols-3 sm:gap-4 sm:p-5">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#94a3b8] sm:tracking-[0.22em]">
                    Departure
                  </p>
                  <p className="mt-1.5 text-[13px] font-medium leading-5 text-[#152d5a] sm:mt-2 sm:text-sm">
                    {formatInputAsAU(startDT)}
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#94a3b8] sm:tracking-[0.22em]">
                    Estimated return
                  </p>
                  <p className="mt-1.5 text-[13px] font-medium leading-5 text-[#152d5a] sm:mt-2 sm:text-sm">
                    {formatInputAsAU(endDT)}
                  </p>
                </div>
                <div className="col-span-2 min-w-0 border-t border-[#f1f5f9] pt-3 sm:col-span-1 sm:border-0 sm:pt-0">
                  <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#94a3b8] sm:tracking-[0.22em]">
                    {bookingMode === 'multi' ? 'Booking window' : 'Estimated duration'}
                  </p>
                  <p className="mt-1.5 text-sm font-semibold text-[#1a4fd6] sm:mt-2">
                    {estimatedHours != null ? formatDuration(estimatedHours) : '—'}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Buttons stay visible at the bottom */}
          <div className="flex shrink-0 flex-col gap-2.5 border-t border-[#eef2f7] bg-white px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 sm:flex-row sm:gap-3 sm:border-0 sm:px-8 sm:pb-6 sm:pt-1">
            <Link
              href={`/dashboard/bookings/${bookingId}`}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-[#1a4fd6] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#1847bf] sm:py-3.5"
            >
              View Booking
            </Link>
            <Link
              href="/dashboard/bookings"
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-[#dbe3ef] bg-white px-5 py-3 text-sm font-semibold text-[#152d5a] transition-colors hover:bg-[#f8fafc] sm:py-3.5"
            >
              My Bookings
            </Link>
          </div>
        </div>
      </div>
    </ModalPortal>
  )
}
