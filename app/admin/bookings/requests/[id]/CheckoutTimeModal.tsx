'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { CalendarDays, CheckCircle2 } from 'lucide-react'
import { adminDirectlyUpdateCheckoutTime, adminProposeCheckoutTime } from '@/app/actions/admin-booking'
import CalendarDateField from '@/components/CalendarDateField'
import ModalPortal from '@/components/ModalPortal'
import { sydneyInputToUTC } from '@/lib/utils/sydney-time'

const ALL_TIME_OPTIONS = (() => {
  const opts: { value: string; label: string }[] = []
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 30) {
      const value  = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
      const period = h < 12 ? 'AM' : 'PM'
      const h12    = h === 0 ? 12 : h > 12 ? h - 12 : h
      opts.push({ value, label: `${h12}:${String(m).padStart(2, '0')} ${period}` })
    }
  }
  return opts
})()

const CHECKOUT_DURATION_MINUTES = 120

function addCheckoutDuration(timeStr: string): string {
  const [h, m] = timeStr.split(':').map(Number)
  const totalMin = (h! * 60 + m!) + CHECKOUT_DURATION_MINUTES
  const newH = Math.floor((totalMin % (24 * 60)) / 60)
  const newM = totalMin % 60
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`
}

function toSydDate(utcISO: string): string {
  return new Date(utcISO).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
}

function toSydTime(utcISO: string): string {
  const d = new Date(utcISO)
  const h = d.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', hour12: false }).slice(-2)
  const m = d.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', minute: '2-digit' }).padStart(2, '0')
  return `${h}:${m}`
}

function TimeDropdown({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: string }[]
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [open])

  useEffect(() => {
    if (!open || !listRef.current) return
    const selected = listRef.current.querySelector('[data-selected="true"]') as HTMLElement | null
    selected?.scrollIntoView({ block: 'nearest' })
  }, [open])

  const selectedLabel = options.find(o => o.value === value)?.label ?? value

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="w-full bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm text-[#152d5a] focus:outline-none focus:border-[#1a4fd6] appearance-none cursor-pointer transition-colors hover:border-gray-300 flex items-center justify-between"
      >
        <span>{selectedLabel}</span>
        <span
          className={`material-symbols-outlined text-[16px] text-gray-500 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          style={{ fontVariationSettings: "'wght' 300" }}
        >
          expand_more
        </span>
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-2xl overflow-hidden">
          <div ref={listRef} className="max-h-52 overflow-y-auto overscroll-contain">
            {options.map(o => (
              <button
                key={o.value}
                type="button"
                data-selected={o.value === value ? 'true' : undefined}
                onClick={() => { onChange(o.value); setOpen(false) }}
                className={`w-full px-3 py-2 text-xs text-left transition-colors ${
                  o.value === value
                    ? 'bg-blue-50 text-[#1a4fd6] font-medium'
                    : 'text-[#152d5a] hover:bg-gray-50 hover:text-[#152d5a]'
                }`}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

type Props = {
  bookingId: string
  scheduledStart: string
  hasPendingAdminProposal?: boolean
  onClose: () => void
}

/** Proposes a new checkout time to the customer, or sets it directly once agreed with them. */
export default function CheckoutTimeModal({ bookingId, scheduledStart, hasPendingAdminProposal = false, onClose }: Props) {
  const router = useRouter()
  const [alreadyAgreedWithCustomer, setAlreadyAgreedWithCustomer] = useState(false)
  const [newDate, setNewDate] = useState(toSydDate(scheduledStart))
  const [newStartTime, setNewStartTime] = useState(toSydTime(scheduledStart))
  const [timeError, setTimeError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const newEndTime = addCheckoutDuration(newStartTime)
  const newStartUTC = newDate && newStartTime ? sydneyInputToUTC(`${newDate}T${newStartTime}`) : null
  const endTimeLabel = ALL_TIME_OPTIONS.find(o => o.value === newEndTime)?.label ?? newEndTime
  const now = new Date()
  const sydToday = now.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
  const sydNowHm = `${now.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', hour12: false }).slice(-2)}:${now.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', minute: '2-digit' }).padStart(2, '0')}`
  const timeOptions = newDate === sydToday
    ? ALL_TIME_OPTIONS.filter((o) => o.value >= sydNowHm)
    : ALL_TIME_OPTIONS

  async function handleSaveTime() {
    if (!newStartUTC) { setTimeError('Invalid date or time selection.'); return }
    const now = new Date()
    const sydToday = now.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })
    const sydNowHm = `${now.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', hour12: false }).slice(-2)}:${now.toLocaleString('en-AU', { timeZone: 'Australia/Sydney', minute: '2-digit' }).padStart(2, '0')}`
    if (newDate < sydToday) { setTimeError('Checkout date/time must be now or in the future.'); return }
    if (newDate === sydToday && newStartTime < sydNowHm) { setTimeError('For today, choose a future time.'); return }
    setSaving(true)
    setTimeError(null)
    try {
      if (alreadyAgreedWithCustomer) {
        await adminDirectlyUpdateCheckoutTime(bookingId, newStartUTC, newDate, newStartTime)
      } else {
        await adminProposeCheckoutTime(bookingId, newStartUTC, newDate, newStartTime)
      }
      onClose()
      router.refresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to update time.'
      if (msg.includes('INVALID_SCHEDULE_BLOCK_TIME_ORDER')) {
        setTimeError('Could not set checkout time because the schedule block was invalid. Please try another time.')
      } else {
        setTimeError(msg.replace(/^VALIDATION: |^AVAILABILITY: /, ''))
      }
      setSaving(false)
    }
  }

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-[1100] flex items-start sm:items-center justify-center p-3 sm:p-4 overflow-y-auto bg-black/50 backdrop-blur-xs animate-in fade-in duration-150">
        <div className="relative w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-4 sm:p-6 shadow-2xl border border-gray-100 space-y-4 my-auto animate-in zoom-in-95 duration-150">
          <div className="flex items-center justify-between border-b border-gray-100 pb-3 sm:pb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center text-[#1a4fd6]">
                <CalendarDays className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm sm:text-base font-bold text-[#152d5a]">
                  {hasPendingAdminProposal ? 'Propose Different Checkout Time' : 'Propose or Update Checkout Time'}
                </h3>
                <p className="text-[11px] sm:text-xs text-gray-500">
                  Duration is fixed at 2 hours (Sydney local time).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 transition-colors"
            >
              <span className="material-symbols-outlined text-lg">close</span>
            </button>
          </div>

          <div className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-600 block">Date</label>
                <CalendarDateField
                  value={newDate}
                  onChange={(next) => { setNewDate(next); setTimeError(null) }}
                  minYear={new Date().getFullYear() - 20}
                  maxYear={new Date().getFullYear() + 20}
                  minDate={sydToday}
                  className="w-full bg-white border border-gray-200 rounded-xl px-3 py-2.5 text-xs text-[#152d5a] focus:outline-none focus:border-[#1a4fd6] text-left flex items-center justify-between"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-600 block">Departure Time</label>
                <TimeDropdown
                  value={newStartTime}
                  options={timeOptions}
                  onChange={(next) => { setNewStartTime(next); setTimeError(null) }}
                />
              </div>
            </div>

            <div className="flex items-center justify-between bg-gray-50 border border-gray-100 rounded-xl px-3.5 py-2.5">
              <span className="text-xs text-gray-500 font-medium">Return Time (auto)</span>
              <span className="text-xs font-semibold text-[#152d5a]">
                {endTimeLabel} <span className="text-gray-400 font-normal">(fixed 2 hrs)</span>
              </span>
            </div>

            {/* Agreement Checkbox */}
            <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-3 sm:p-3.5 space-y-1">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={alreadyAgreedWithCustomer}
                  onChange={(e) => {
                    setAlreadyAgreedWithCustomer(e.target.checked)
                    setTimeError(null)
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-blue-300 text-[#1a4fd6] focus:ring-[#1a4fd6] accent-[#1a4fd6] cursor-pointer flex-shrink-0"
                />
                <div className="text-xs text-[#152d5a]">
                  <span className="font-bold block text-blue-950">
                    I have already spoken with the customer and agreed on this time
                  </span>
                  <span className="text-blue-800 text-[11px] leading-relaxed block mt-0.5">
                    {alreadyAgreedWithCustomer
                      ? 'Checking this will immediately update the flight time in both customer and admin systems without requiring customer approval.'
                      : 'Check this if you directly confirmed the new time with the pilot. Otherwise, leave unchecked to send a formal proposal for their approval.'}
                  </span>
                </div>
              </label>
            </div>

            {timeError && (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-600 font-medium">
                {timeError}
              </div>
            )}
          </div>

          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5 pt-3 border-t border-gray-100">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="inline-flex items-center justify-center px-4 py-2.5 text-xs font-semibold text-gray-700 bg-white hover:bg-gray-50 border border-gray-300 rounded-xl shadow-xs transition-colors w-full sm:w-auto text-center"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveTime}
              disabled={saving}
              className={`inline-flex items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-semibold text-white rounded-xl shadow-sm transition-colors disabled:opacity-50 w-full sm:w-auto text-center ${
                alreadyAgreedWithCustomer
                  ? 'bg-[#152d5a] hover:bg-[#1a4fd6]'
                  : 'bg-amber-600 hover:bg-amber-700'
              }`}
            >
              {saving ? (
                <>
                  <span className="material-symbols-outlined text-sm animate-spin">progress_activity</span>
                  {alreadyAgreedWithCustomer ? 'Updating…' : 'Sending…'}
                </>
              ) : alreadyAgreedWithCustomer ? (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  Update Flight Time Directly
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-sm">schedule_send</span>
                  Send Proposal to Customer
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  )
}
