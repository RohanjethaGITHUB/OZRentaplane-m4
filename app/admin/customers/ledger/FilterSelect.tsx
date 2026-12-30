'use client'

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'

export type FilterOption<T extends string> = {
  value: T
  label: string
  count?: number
  /** Tailwind background class for a coloured dot before the label. */
  dotClass?: string
}

/** Styled single-choice dropdown. Works with mouse, touch and keyboard. */
export default function FilterSelect<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: FilterOption<T>[]
  onChange: (value: T) => void
}) {
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [highlighted, setHighlighted] = useState(0)
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value))
  const selected = options[selectedIndex]

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside)
    return () => document.removeEventListener('pointerdown', closeOnOutside)
  }, [open])

  function openMenu() {
    setHighlighted(selectedIndex)
    setOpen(true)
  }

  function choose(index: number) {
    const option = options[index]
    if (option) onChange(option.value)
    setOpen(false)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event
    if (key === 'Tab') {
      setOpen(false)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(key)) return
    if (key === 'Escape' && !open) return
    event.preventDefault()
    if (key === 'Escape') setOpen(false)
    else if (!open) openMenu()
    else if (key === 'Enter' || key === ' ') choose(highlighted)
    else if (key === 'Home') setHighlighted(0)
    else if (key === 'End') setHighlighted(options.length - 1)
    else setHighlighted((i) => Math.min(options.length - 1, Math.max(0, i + (key === 'ArrowDown' ? 1 : -1))))
  }

  return (
    <div ref={rootRef} className="relative min-w-0 sm:w-60">
      <span id={`${id}-label`} className="mb-1 block text-[11px] font-semibold text-slate-500">{label}</span>
      <button
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-labelledby={`${id}-label ${id}-value`}
        aria-activedescendant={open ? `${id}-${highlighted}` : undefined}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleKeyDown}
        className={`flex w-full items-center gap-2 rounded-xl border bg-white px-3 py-2.5 text-left text-xs font-semibold text-[#152d5a] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#1a4fd6]/30 ${
          open ? 'border-[#1a4fd6] ring-2 ring-[#1a4fd6]/20' : 'border-slate-200 hover:border-slate-300'
        }`}
      >
        {selected?.dotClass && <span className={`h-2 w-2 shrink-0 rounded-full ${selected.dotClass}`} />}
        <span id={`${id}-value`} className="min-w-0 flex-1 truncate">{selected?.label}</span>
        <span className={`material-symbols-outlined shrink-0 text-[18px] text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true">
          expand_more
        </span>
      </button>

      {open && (
        <ul
          id={`${id}-list`}
          role="listbox"
          aria-labelledby={`${id}-label`}
          className="absolute left-0 top-full z-40 mt-1.5 max-h-72 w-full overflow-y-auto rounded-xl border border-slate-200 bg-white p-1.5 shadow-[0_16px_40px_rgba(8,20,50,0.18)] sm:w-max sm:min-w-full"
        >
          {options.map((option, index) => {
            const isSelected = index === selectedIndex
            return (
              <li
                key={option.value}
                id={`${id}-${index}`}
                role="option"
                aria-selected={isSelected}
                onClick={() => choose(index)}
                onMouseEnter={() => setHighlighted(index)}
                className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 text-xs ${
                  isSelected ? 'font-bold text-[#1a4fd6]' : 'font-medium text-slate-700'
                } ${index === highlighted ? 'bg-blue-50' : ''}`}
              >
                {option.dotClass && <span className={`h-2 w-2 shrink-0 rounded-full ${option.dotClass}`} />}
                <span className="min-w-0 flex-1">{option.label}</span>
                {option.count !== undefined && (
                  <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold tabular-nums text-slate-600">
                    {option.count}
                  </span>
                )}
                <span className={`material-symbols-outlined shrink-0 text-[16px] ${isSelected ? '' : 'invisible'}`} aria-hidden="true">
                  check
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
