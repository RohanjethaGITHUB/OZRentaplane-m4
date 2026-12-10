'use client'

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

export type TimeSelectOption = { value: string; label: string }

type Props = {
  value: string
  options: TimeSelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  /** Scrolled into view when nothing is selected yet (e.g. "09:00"). */
  defaultScrollValue?: string
  /** Classes for the closed button (border, radius, padding). */
  buttonClassName?: string
  ariaLabel?: string
}

const LIST_MAX_HEIGHT = 264 // px, ~7 rows

/**
 * Time dropdown that replaces the native <select>: short scrolling list,
 * readable options, selected time highlighted and scrolled into view,
 * opens upward when there is no room below. Keyboard: arrows, Home/End,
 * Enter/Space to pick, Escape to close.
 */
export default function TimeSelect({
  value,
  options,
  onChange,
  placeholder = 'Select time',
  disabled = false,
  defaultScrollValue = '09:00',
  buttonClassName,
  ariaLabel,
}: Props) {
  const [open, setOpen] = useState(false)
  const [openUp, setOpenUp] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listId = useId()

  const selectedIndex = options.findIndex((o) => o.value === value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null

  const close = useCallback((focusButton = false) => {
    setOpen(false)
    if (focusButton) buttonRef.current?.focus()
  }, [])

  // Disabled while open, or the options vanish → close.
  useEffect(() => {
    if (disabled || options.length === 0) setOpen(false)
  }, [disabled, options.length])

  // Outside click closes.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  // On open: decide direction, pick the starting row, scroll it into view.
  useLayoutEffect(() => {
    if (!open) return
    const rect = buttonRef.current?.getBoundingClientRect()
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      setOpenUp(spaceBelow < Math.min(LIST_MAX_HEIGHT, 200) + 16 && spaceAbove > spaceBelow)
    }
    let start = selectedIndex
    if (start < 0) {
      start = options.findIndex((o) => o.value >= defaultScrollValue)
      if (start < 0) start = 0
    }
    setActiveIndex(start)
    const list = listRef.current
    const row = list?.children[start] as HTMLElement | undefined
    if (list && row) {
      list.scrollTop = row.offsetTop - list.clientHeight / 2 + row.clientHeight / 2
    }
    list?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Keep the keyboard-active row visible.
  useEffect(() => {
    if (!open || activeIndex < 0) return
    const row = listRef.current?.children[activeIndex] as HTMLElement | undefined
    row?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  const pick = (index: number) => {
    const option = options[index]
    if (!option) return
    onChange(option.value)
    close(true)
  }

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => Math.min(i + 1, options.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Home') {
      e.preventDefault()
      setActiveIndex(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      setActiveIndex(options.length - 1)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      pick(activeIndex)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      close(true)
    } else if (e.key === 'Tab') {
      close()
    }
  }

  const onButtonKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!disabled && options.length > 0) setOpen(true)
    }
  }

  const isDisabled = disabled || options.length === 0

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        disabled={isDisabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onButtonKeyDown}
        className={`flex w-full items-center justify-between gap-2 bg-white text-left text-sm shadow-sm transition-colors focus:outline-none ${
          buttonClassName ??
          'rounded-xl border border-[#d1d5db] px-4 py-3 focus:border-[#1a4fd6] focus:ring-2 focus:ring-[#1a4fd6]/20'
        } ${open ? 'border-[#1a4fd6] ring-2 ring-[#1a4fd6]/20' : ''} ${
          isDisabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer hover:border-[#cbd5e1]'
        }`}
      >
        <span className={`truncate ${selected ? 'text-[#152d5a]' : 'text-[#94a3b8]'}`}>
          {selected ? selected.label : placeholder}
        </span>
        <span
          className={`material-symbols-outlined shrink-0 text-base text-slate-500 transition-transform ${open ? 'rotate-180' : ''}`}
          style={{ fontVariationSettings: "'wght' 300" }}
          aria-hidden
        >
          expand_more
        </span>
      </button>

      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={-1}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          onKeyDown={onListKeyDown}
          style={{ maxHeight: LIST_MAX_HEIGHT }}
          className={`absolute left-0 right-0 z-50 overflow-y-auto overscroll-contain rounded-xl border border-[#e2e8f0] bg-white p-1 shadow-[0_12px_32px_rgba(15,23,42,0.14)] focus:outline-none ${
            openUp ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
          }`}
        >
          {options.map((option, index) => {
            const isSelected = option.value === value
            const isActive = index === activeIndex
            return (
              <li
                key={option.value}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => pick(index)}
                className={`flex cursor-pointer items-center justify-between rounded-lg px-3 py-2 text-sm tabular-nums ${
                  isSelected
                    ? 'bg-[#1a4fd6] font-semibold text-white'
                    : isActive
                      ? 'bg-[#eff4ff] text-[#152d5a]'
                      : 'text-[#152d5a]'
                }`}
              >
                <span>{option.label}</span>
                {isSelected && (
                  <span className="material-symbols-outlined text-[16px]" aria-hidden>
                    check
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
