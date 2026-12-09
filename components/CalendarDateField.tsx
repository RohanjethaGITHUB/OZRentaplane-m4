'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Day grid, or the month / year picker that replaces it (no native <select>:
// the browser's own dropdown list can't be styled and spills over the popover).
type PickerMode = 'days' | 'months' | 'years'

function toDisplayDate(isoDate: string): string {
  if (!isoDate) return ''
  const parts = isoDate.split('-')
  if (parts.length !== 3) return ''
  const [y, m, d] = parts
  if (!y || !m || !d) return ''
  return `${d}/${m}/${y}`
}

function isValidDateObject(date: Date): boolean {
  return !Number.isNaN(date.getTime())
}

function isoToDate(iso: string): Date | null {
  if (!iso) return null
  const date = new Date(`${iso}T00:00:00`)
  return isValidDateObject(date) ? date : null
}

function toIso(year: number, month: number, day: number): string {
  return `${String(year)}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export default function CalendarDateField({
  label,
  required = false,
  value,
  onChange,
  minYear,
  maxYear,
  placeholder = 'DD/MM/YYYY',
  minDate,
  maxDate,
  disabled = false,
  error,
  className,
  popoverZIndex = 1300,
}: {
  label?: string
  required?: boolean
  value: string
  onChange: (nextIsoDate: string) => void
  minYear: number
  maxYear: number
  placeholder?: string
  minDate?: string
  maxDate?: string
  disabled?: boolean
  error?: string
  className?: string
  popoverZIndex?: number
}) {
  const now = new Date()
  const initial = isoToDate(value) ?? now
  const [open, setOpen] = useState(false)
  const [viewYear, setViewYear] = useState(initial.getFullYear())
  const [viewMonth, setViewMonth] = useState(initial.getMonth())
  const rootRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [popoverStyle, setPopoverStyle] = useState<{ top: number; left: number; width: number }>({
    top: 0,
    left: 0,
    width: 280,
  })
  const [mounted, setMounted] = useState(false)
  const [mode, setMode] = useState<PickerMode>('days')
  const yearListRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setMounted(true)
  }, [])

  const updatePopoverPosition = useCallback(() => {
    if (!buttonRef.current || !popoverRef.current) return
    const anchor = buttonRef.current.getBoundingClientRect()
    const popup = popoverRef.current.getBoundingClientRect()
    const viewportH = window.innerHeight
    const viewportW = window.innerWidth
    const margin = 12
    const desiredWidth = Math.min(320, Math.max(260, anchor.width))
    const belowTop = anchor.bottom + 6
    const aboveTop = anchor.top - popup.height - 6
    const fitsBelow = belowTop + popup.height <= viewportH - margin
    const top = fitsBelow ? belowTop : Math.max(margin, aboveTop)
    const left = Math.min(
      viewportW - desiredWidth - margin,
      Math.max(margin, anchor.left),
    )
    setPopoverStyle({ top, left, width: desiredWidth })
  }, [])

  // Re-place the popover when its height changes (days ↔ months ↔ years).
  useEffect(() => {
    if (open) updatePopoverPosition()
  }, [open, mode, viewMonth, viewYear, updatePopoverPosition])

  // Year list: bring the selected year into view.
  useEffect(() => {
    if (mode !== 'years' || !yearListRef.current) return
    const selected = yearListRef.current.querySelector<HTMLElement>('[data-selected="true"]')
    selected?.scrollIntoView({ block: 'center' })
  }, [mode])

  useEffect(() => {
    if (!open) return

    function onDocMouseDown(e: MouseEvent) {
      const target = e.target as Node
      const inRoot = !!rootRef.current?.contains(target)
      const inPopover = !!popoverRef.current?.contains(target)
      if (!inRoot && !inPopover) setOpen(false)
    }
    function onEsc(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      // First Esc closes the month/year picker, the next one the calendar.
      if (mode !== 'days') setMode('days')
      else setOpen(false)
    }
    function onViewportChange() {
      updatePopoverPosition()
    }

    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onEsc)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onEsc)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open, mode, updatePopoverPosition])

  const years = useMemo(() => {
    const result: number[] = []
    for (let y = minYear; y <= maxYear; y += 1) result.push(y)
    return result
  }, [minYear, maxYear])

  const minIso = minDate?.trim() || ''
  const maxIso = maxDate?.trim() || ''

  const firstOfMonth = new Date(viewYear, viewMonth, 1)
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate()
  const startOffset = (firstOfMonth.getDay() + 6) % 7
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

  function isDisabled(day: number): boolean {
    const iso = toIso(viewYear, viewMonth, day)
    if (minIso && iso < minIso) return true
    if (maxIso && iso > maxIso) return true
    return false
  }

  function pickDay(day: number) {
    if (isDisabled(day)) return
    onChange(toIso(viewYear, viewMonth, day))
    setOpen(false)
  }

  // A whole month is unavailable when it ends before minDate or starts after maxDate.
  function isMonthDisabled(year: number, month: number): boolean {
    const first = toIso(year, month, 1)
    const last = toIso(year, month, new Date(year, month + 1, 0).getDate())
    if (minIso && last < minIso) return true
    if (maxIso && first > maxIso) return true
    return false
  }

  function isYearDisabled(year: number): boolean {
    for (let m = 0; m < 12; m += 1) if (!isMonthDisabled(year, m)) return false
    return true
  }

  const canGoPrevMonth = viewYear > minYear || viewMonth > 0
  const canGoNextMonth = viewYear < maxYear || viewMonth < 11

  function shiftMonth(delta: number) {
    let m = viewMonth + delta
    let y = viewYear
    if (m < 0) { m = 11; y -= 1 }
    if (m > 11) { m = 0; y += 1 }
    if (y < minYear || y > maxYear) return
    setViewMonth(m)
    setViewYear(y)
  }

  function toggleOpen() {
    if (!open) {
      // Open on the selected date's month (or today), showing the day grid.
      const target = isoToDate(value) ?? new Date()
      setViewYear(Math.min(maxYear, Math.max(minYear, target.getFullYear())))
      setViewMonth(target.getMonth())
      setMode('days')
    }
    setOpen(!open)
  }

  const navButton =
    'flex h-8 w-8 items-center justify-center rounded-lg text-[#152d5a] transition-colors hover:bg-[#f0f6ff] disabled:cursor-not-allowed disabled:text-[#cbd5e1] disabled:hover:bg-transparent'

  return (
    <div className="relative" ref={rootRef}>
      {label && (
        <label className="block text-[9px] font-bold uppercase tracking-[0.15em] text-slate-600 mb-2">
          {label}
          {required && <span className="text-red-400 font-normal normal-case ml-1">Required</span>}
        </label>
      )}
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        onClick={toggleOpen}
        className={[
          'flex items-center justify-between gap-2 text-left',
          className ??
            `w-full bg-white/[0.03] border border-white/8 focus:border-oz-blue/40 focus:outline-none text-sm text-white/80 rounded-xl px-4 py-2.5 ${disabled ? 'opacity-40 cursor-not-allowed' : ''}`,
        ].join(' ')}
      >
        <span className="min-w-0 truncate">{value ? toDisplayDate(value) : placeholder}</span>
        <span
          className="material-symbols-outlined shrink-0 text-[#94a3b8] text-[18px] leading-none"
          aria-hidden="true"
        >
          calendar_month
        </span>
      </button>

      {open && mounted && createPortal(
        <div
          ref={popoverRef}
          className="fixed max-w-[calc(100vw-1.5rem)] rounded-xl border border-[#152d5a]/15 bg-white shadow-[0_8px_32px_rgba(21,45,90,0.15)] p-3"
          style={{ top: popoverStyle.top, left: popoverStyle.left, width: popoverStyle.width, zIndex: popoverZIndex }}
        >
          {/* Header: ‹  Month Year  ›  — click the title to pick a month / year */}
          <div className="mb-2 flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={() => (mode === 'days' ? shiftMonth(-1) : setViewYear((y) => Math.max(minYear, y - 1)))}
              disabled={mode === 'days' ? !canGoPrevMonth : viewYear <= minYear || mode === 'years'}
              className={`${navButton} ${mode === 'years' ? 'invisible' : ''}`}
              aria-label={mode === 'days' ? 'Previous month' : 'Previous year'}
            >
              <span className="material-symbols-outlined text-[20px]">chevron_left</span>
            </button>

            <button
              type="button"
              onClick={() => setMode(mode === 'days' ? 'months' : mode === 'months' ? 'years' : 'days')}
              className="inline-flex min-w-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff]"
              aria-label="Choose month and year"
            >
              <span className="truncate">
                {mode === 'days' ? `${MONTH_NAMES[viewMonth]} ${viewYear}` : mode === 'months' ? String(viewYear) : 'Select year'}
              </span>
              <span className={`material-symbols-outlined text-[18px] text-[#64748b] transition-transform ${mode !== 'days' ? 'rotate-180' : ''}`}>
                expand_more
              </span>
            </button>

            <button
              type="button"
              onClick={() => (mode === 'days' ? shiftMonth(1) : setViewYear((y) => Math.min(maxYear, y + 1)))}
              disabled={mode === 'days' ? !canGoNextMonth : viewYear >= maxYear || mode === 'years'}
              className={`${navButton} ${mode === 'years' ? 'invisible' : ''}`}
              aria-label={mode === 'days' ? 'Next month' : 'Next year'}
            >
              <span className="material-symbols-outlined text-[20px]">chevron_right</span>
            </button>
          </div>

          {mode === 'months' && (
            <div className="grid grid-cols-3 gap-1.5">
              {MONTH_SHORT.map((label, i) => {
                const selected = i === viewMonth
                const monthDisabled = isMonthDisabled(viewYear, i)
                return (
                  <button
                    key={label}
                    type="button"
                    disabled={monthDisabled}
                    onClick={() => { setViewMonth(i); setMode('days') }}
                    className={`h-10 rounded-lg border text-sm transition-colors ${
                      selected
                        ? 'border-[#1a4fd6] bg-[#1a4fd6] font-semibold text-white'
                        : monthDisabled
                        ? 'cursor-not-allowed border-[#e2e8f0] bg-[#f8fafc] text-[#cbd5e1]'
                        : 'border-[#e2e8f0] bg-white text-[#152d5a] hover:border-[#1a4fd6]/40 hover:bg-[#f0f6ff]'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          )}

          {mode === 'years' && (
            <div ref={yearListRef} className="grid max-h-56 grid-cols-3 gap-1.5 overflow-y-auto pr-0.5">
              {years.map((y) => {
                const selected = y === viewYear
                const yearDisabled = isYearDisabled(y)
                return (
                  <button
                    key={y}
                    type="button"
                    data-selected={selected ? 'true' : undefined}
                    disabled={yearDisabled}
                    onClick={() => { setViewYear(y); setMode('months') }}
                    className={`h-10 rounded-lg border text-sm transition-colors ${
                      selected
                        ? 'border-[#1a4fd6] bg-[#1a4fd6] font-semibold text-white'
                        : yearDisabled
                        ? 'cursor-not-allowed border-[#e2e8f0] bg-[#f8fafc] text-[#cbd5e1]'
                        : 'border-[#e2e8f0] bg-white text-[#152d5a] hover:border-[#1a4fd6]/40 hover:bg-[#f0f6ff]'
                    }`}
                  >
                    {y}
                  </button>
                )
              })}
            </div>
          )}

          {mode === 'days' && (
          <>
          <div className="grid grid-cols-7 gap-1 mb-1">
            {weekday.map((d) => (
              <div key={d} className="text-[10px] text-[#94a3b8] font-semibold text-center py-1">{d}</div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {Array.from({ length: startOffset }).map((_, i) => (
              <div key={`pad-${i}`} className="h-8" />
            ))}
            {Array.from({ length: daysInMonth }).map((_, idx) => {
              const day = idx + 1
              const iso = toIso(viewYear, viewMonth, day)
              const selected = iso === value
              const disabled = isDisabled(day)
              return (
                <button
                  key={iso}
                  type="button"
                  onClick={() => pickDay(day)}
                  disabled={disabled}
                  className={`h-8 rounded-md text-xs border transition-colors ${
                    selected
                      ? 'bg-[#1a4fd6] border-[#1a4fd6] text-white font-semibold'
                      : disabled
                      ? 'bg-[#f8fafc] border-[#e2e8f0] text-[#cbd5e1] cursor-not-allowed'
                      : 'bg-white border-[#e2e8f0] text-[#152d5a] hover:bg-[#f0f6ff] hover:border-[#1a4fd6]/40'
                  }`}
                >
                  {day}
                </button>
              )
            })}
          </div>
          </>
          )}
        </div>,
        document.body,
      )}
      {error && (
        <p className="text-[11px] text-red-400 mt-1.5 flex items-center gap-1">
          <span className="material-symbols-outlined text-[13px]">error</span>
          {error}
        </p>
      )}
    </div>
  )
}
