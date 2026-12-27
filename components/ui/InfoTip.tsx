'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const MARGIN = 12
const GAP = 8
const MAX_WIDTH = 300

/**
 * Small "i" button that opens a short explanation. Click (or tap) to open,
 * click again, click outside or press Escape to close.
 *
 * The panel is rendered at the end of <body> with fixed positioning, so a
 * card with overflow-hidden can never cut it off. It is kept inside the
 * screen and opens above the button when there is no room below.
 */
export default function InfoTip({ title, children }: { title?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const place = useCallback(() => {
    const btn = buttonRef.current
    if (!btn) return
    const r = btn.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const width = Math.min(MAX_WIDTH, vw - MARGIN * 2)
    const left = Math.min(Math.max(r.left + r.width / 2 - width / 2, MARGIN), vw - width - MARGIN)
    const panelHeight = panelRef.current?.offsetHeight ?? 0
    const below = r.bottom + GAP
    const fitsBelow = below + panelHeight <= vh - MARGIN
    const above = r.top - GAP - panelHeight
    const top = fitsBelow || above < MARGIN ? Math.min(below, Math.max(vh - MARGIN - panelHeight, MARGIN)) : above
    setPos({ top, left, width })
  }, [])

  // Place once to measure, then again with the real panel height.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    place()
    const id = requestAnimationFrame(place)
    return () => cancelAnimationFrame(id)
  }, [open, place])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node
      if (buttonRef.current?.contains(t) || panelRef.current?.contains(t)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, place])

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={title ? `About ${title}` : 'More information'}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setOpen((v) => !v)
        }}
        className={`ml-1.5 inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border align-[-3px] text-[11px] font-bold normal-case leading-none tracking-normal transition-colors ${
          open ? 'border-[#1a4fd6] bg-[#1a4fd6] text-white' : 'border-[#3d5a80]/40 bg-white text-[#3d5a80] hover:border-[#1a4fd6] hover:text-[#1a4fd6]'
        }`}
      >
        i
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            role="tooltip"
            style={{
              position: 'fixed',
              top: pos?.top ?? -9999,
              left: pos?.left ?? -9999,
              width: pos?.width ?? MAX_WIDTH,
              visibility: pos ? 'visible' : 'hidden',
            }}
            className="z-[1000] max-h-[70vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-3.5 text-left text-xs font-normal normal-case leading-relaxed tracking-normal text-[#0C2340] shadow-xl"
          >
            {title && <p className="mb-1.5 text-[13px] font-semibold text-[#0C2340]">{title}</p>}
            <div className="space-y-1.5 text-[#3d5a80]">{children}</div>
          </div>,
          document.body,
        )}
    </>
  )
}
