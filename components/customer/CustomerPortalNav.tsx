'use client'

import { useEffect, useRef, useState } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { getCustomerUnreadMessageCount, getCustomerUnreadMessageSummary } from '@/app/actions/verification'
import { useRealtimeEvent } from '@/hooks/useRealtimeEvent'

type PortalLink = {
  label: string
  href: string
  icon: string
  exact?: boolean
}

type CustomerPortalNavProps = {
  firstName: string
  email: string
  hideCheckout?: boolean
  unreadMessageCount?: number
  hasDocumentIssue?: boolean
}

const BASE_PORTAL_LINKS: PortalLink[] = [
  { label: 'Dashboard', href: '/dashboard', icon: 'dashboard', exact: true },
  { label: 'Documents', href: '/dashboard/documents', icon: 'description' },
  { label: 'Bookings', href: '/dashboard/bookings', icon: 'event' },
  { label: 'Resources', href: '/dashboard/resources', icon: 'menu_book' },
  { label: 'Pricing', href: '/dashboard/pricing', icon: 'sell' },
]

const CHECKOUT_LINK: PortalLink = { label: 'Checkout', href: '/dashboard/checkout', icon: 'flight_takeoff' }

const BOTTOM_NAV_LINKS: PortalLink[] = [
  { label: 'Home', href: '/dashboard', icon: 'dashboard', exact: true },
  { label: 'Documents', href: '/dashboard/documents', icon: 'description' },
  { label: 'Bookings', href: '/dashboard/bookings', icon: 'event' },
  { label: 'Resources', href: '/dashboard/resources', icon: 'menu_book' },
  { label: 'Pricing', href: '/dashboard/pricing', icon: 'sell' },
]

function isActive(pathname: string | null, href: string, exact?: boolean): boolean {
  if (exact) return pathname === href
  return pathname === href || (pathname?.startsWith(`${href}/`) ?? false)
}

function initialsFor(firstName: string, email: string): string {
  const source = firstName.trim().charAt(0) || email.trim().charAt(0) || 'P'
  return source.toUpperCase()
}

function buildPortalLinks(hideCheckout: boolean): PortalLink[] {
  if (hideCheckout) return BASE_PORTAL_LINKS
  return [BASE_PORTAL_LINKS[0], CHECKOUT_LINK, ...BASE_PORTAL_LINKS.slice(1)]
}

export default function CustomerPortalNav({
  firstName,
  email,
  hideCheckout = false,
  unreadMessageCount = 0,
  hasDocumentIssue = false,
}: CustomerPortalNavProps) {
  const pathname = usePathname()
  const router = useRouter()
  const supabase = createClient()
  const [menuOpen, setMenuOpen] = useState(false)
  const [unreadCount, setUnreadCount] = useState(unreadMessageCount)
  const [toast, setToast] = useState<{ count: number; preview: string | null } | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unreadCountRef = useRef(unreadMessageCount)
  unreadCountRef.current = unreadCount
  const containerRef = useRef<HTMLDivElement | null>(null)
  const unreadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  const portalLinks = buildPortalLinks(hideCheckout)
  const avatarInitial = initialsFor(firstName, email)
  const displayName = firstName.trim() || email.split('@')[0] || 'Pilot'

  useEffect(() => {
    setUnreadCount(unreadMessageCount)
  }, [unreadMessageCount])

  // Viewing Messages — badges must stay clear.
  useEffect(() => {
    if (pathname?.startsWith('/dashboard/messages')) {
      setUnreadCount(0)
    }
  }, [pathname])

  useEffect(() => {
    return () => {
      if (unreadTimerRef.current) clearTimeout(unreadTimerRef.current)
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (pathname?.startsWith('/dashboard/messages')) setToast(null)
  }, [pathname])

  // Soft badge sync — avoids full dashboard RSC refresh on every chat event.
  useRealtimeEvent('chat:message', () => {
    // Already in the inbox: panel marks read; don't flash a red badge.
    if (pathnameRef.current?.startsWith('/dashboard/messages')) {
      setUnreadCount(0)
      return
    }
    if (unreadTimerRef.current) clearTimeout(unreadTimerRef.current)
    unreadTimerRef.current = setTimeout(() => {
      void getCustomerUnreadMessageSummary()
        .then(({ count, preview }) => {
          const previous = unreadCountRef.current
          setUnreadCount(count)
          if (count > previous && !pathnameRef.current?.startsWith('/dashboard/messages')) {
            setToast({ count, preview })
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
            toastTimerRef.current = setTimeout(() => setToast(null), 9000)
          }
        })
        .catch(() => {
          /* non-critical */
        })
    }, 400)
  })

  useRealtimeEvent('chat:read', () => {
    if (pathnameRef.current?.startsWith('/dashboard/messages')) {
      setUnreadCount(0)
      return
    }
    if (unreadTimerRef.current) clearTimeout(unreadTimerRef.current)
    unreadTimerRef.current = setTimeout(() => {
      void getCustomerUnreadMessageCount()
        .then(setUnreadCount)
        .catch(() => {
          /* non-critical */
        })
    }, 400)
  })

  useEffect(() => {
    function onMouseDown(event: MouseEvent) {
      if (!containerRef.current) return
      if (!containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }

    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [])

  async function handleLogout() {
    setMenuOpen(false)
    await supabase.auth.signOut()
    router.push('/login')
    router.refresh()
  }

  return (
    <>
      <header
        className="fixed top-0 left-0 right-0 z-50"
        style={{
          backgroundColor: 'rgba(22, 48, 92, 0.97)',
                  backdropFilter: 'blur(12px)',
                  WebkitBackdropFilter: 'blur(12px)',
          borderBottom: '1px solid rgba(167, 200, 255, 0.12)',
        }}
      >
        <div className="relative max-w-[1400px] mx-auto h-[64px] px-6 md:px-10 flex items-center justify-between gap-6">
          <Link
            href="/"
            className="shrink-0 flex items-center gap-3 select-none"
            style={{
              borderLeft: '3px solid rgba(245, 158, 11, 0.6)',
              paddingLeft: '12px',
            }}
          >
            <Image
              src="/Logo/ozrentaplane-transparent-bg.png"
              alt="OZRentAPlane logo"
              width={160}
              height={48}
              className="block h-12 w-auto object-contain bg-transparent"
              priority
              style={{
                filter: 'drop-shadow(0 0 8px rgba(167,200,255,0.45)) drop-shadow(0 0 3px rgba(167,200,255,0.3))',
              }}
            />
            <div className="flex flex-col justify-center leading-none">
              <span
                style={{
                  fontFamily: 'Manrope, system-ui, sans-serif',
                  fontSize: '20px',
                  fontWeight: 800,
                  letterSpacing: '0.08em',
                  color: '#f59e0b',
                }}
              >
                OZ
              </span>
              <span
                style={{
                  fontFamily: 'Manrope, system-ui, sans-serif',
                  fontSize: '13px',
                  fontWeight: 600,
                  letterSpacing: '0.12em',
                  color: 'rgba(167,200,255,0.85)',
                  textTransform: 'uppercase',
                }}
              >
                Rent A Plane
              </span>
            </div>
          </Link>

          <nav className="hidden md:flex absolute left-1/2 -translate-x-1/2 items-center gap-6">
            {portalLinks.map((link) => {
              const active = isActive(pathname, link.href, link.exact)
              const isDocuments = link.href === '/dashboard/documents'
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  className={`inline-flex items-center gap-1.5 text-[13.5px] font-medium font-sans transition-colors ${
                    active
                      ? 'text-[#f59e0b] border-b-2 border-[#f59e0b] pb-0.5'
                      : 'text-white/70 hover:text-white'
                  }`}
                >
                  <span className="relative inline-flex items-center">
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      {link.icon}
                    </span>
                    {isDocuments && hasDocumentIssue && (
                      <span
                        className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-red-500 ring-2 ring-[#16305c] animate-pulse"
                        aria-hidden="true"
                      />
                    )}
                  </span>
                  <span>{link.label}</span>
                </Link>
              )
            })}
          </nav>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {/* Become an Instructor CTA Button — Temporarily commented out
            <Link
              href="/dashboard/instructor"
              className={`hidden xl:inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[13px] font-semibold font-sans transition-all duration-200 shadow-sm ${
                pathname === '/dashboard/instructor' || pathname === '/dashboard/become-an-instructor'
                  ? 'bg-sky-500/25 text-sky-200 border border-sky-400/60 shadow-[0_0_12px_rgba(56,189,248,0.20)]'
                  : 'bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 border border-sky-400/30 hover:border-sky-400/50'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">school</span>
              <span>Become an Instructor</span>
            </Link>
            */}

            <Link
              href="/dashboard/messages"
              className={`relative inline-flex items-center justify-center w-10 h-10 rounded-full transition-colors ${
                unreadCount > 0
                  ? 'bg-amber-400 text-[#0d1e34] hover:bg-amber-300 shadow-[0_0_0_3px_rgba(251,191,36,0.25)]'
                  : 'text-white/80 hover:text-white hover:bg-white/10'
              }`}
              aria-label={unreadCount > 0 ? `Messages, ${unreadCount} unread` : 'Messages'}
            >
              <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                chat
              </span>
              {unreadCount > 0 && (
                <span
                  className="absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center"
                  aria-hidden="true"
                >
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-70" />
                  <span className="relative inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-bold leading-none text-white ring-2 ring-[#0d1e34]">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                </span>
              )}
            </Link>

            {toast && (
              <div
                role="status"
                className="fixed left-3 right-3 top-[72px] z-[100] sm:left-auto sm:right-5 sm:w-[360px] rounded-xl border-l-4 border-amber-400 bg-white p-4 shadow-2xl"
              >
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined mt-0.5 text-[22px] text-amber-500" aria-hidden="true">
                    mark_chat_unread
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-[#0d1e34]">New message from OZ Rent A Plane</p>
                    {toast.preview && (
                      <p className="mt-1 line-clamp-2 text-[13px] text-slate-600">{toast.preview}</p>
                    )}
                    <Link
                      href="/dashboard/messages"
                      onClick={() => setToast(null)}
                      className="mt-2 inline-block text-[13px] font-bold text-[#1a4fd6] hover:underline"
                    >
                      View message
                    </Link>
                  </div>
                  <button
                    type="button"
                    onClick={() => setToast(null)}
                    className="text-slate-400 hover:text-slate-600"
                    aria-label="Dismiss"
                  >
                    <span className="material-symbols-outlined text-[18px]">close</span>
                  </button>
                </div>
              </div>
            )}

            <div className="relative" ref={containerRef}>
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                className="w-8 h-8 rounded-full bg-[#1a4fd6] flex items-center justify-center text-white text-[13px] font-bold font-sans"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="Open account menu"
              >
                {avatarInitial}
              </button>

              {menuOpen && (
                <div className="absolute top-full right-0 mt-2 w-52 rounded-xl border border-white/[0.08] bg-[#0d1e34] shadow-2xl py-1">
                  <div className="px-4 py-3 border-b border-white/[0.06]">
                    <div className="text-[13px] font-semibold text-white">{displayName}</div>
                    <div className="text-[11px] text-white/50 truncate">{email}</div>
                  </div>

                  {/*
                  <Link
                    href="/dashboard/instructor"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-sky-400 hover:text-sky-300 hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      school
                    </span>
                    <span>Become an Instructor</span>
                  </Link>
                  */}

                  <Link
                    href="/dashboard/settings"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      settings
                    </span>
                    <span>Profile</span>
                  </Link>

                  <Link
                    href="/dashboard/billing"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      receipt_long
                    </span>
                    <span>Billing & Invoices</span>
                  </Link>

                  <Link
                    href="/dashboard/purchases"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      shopping_bag
                    </span>
                    <span>Purchases</span>
                  </Link>

                  <Link
                    href="/"
                    onClick={() => setMenuOpen(false)}
                    className="flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      home
                    </span>
                    <span>Back to main site</span>
                  </Link>

                  <div className="my-1 h-px bg-white/[0.06]" />

                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2.5 px-4 py-2.5 text-[13px] text-white/75 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      logout
                    </span>
                    <span>Sign out</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <nav
        className="fixed bottom-0 left-0 right-0 z-50 md:hidden"
        style={{
          backgroundColor: 'rgba(22, 48, 92, 0.97)',
                  backdropFilter: 'blur(12px)',
                  WebkitBackdropFilter: 'blur(12px)',
          borderTop: '1px solid rgba(167, 200, 255, 0.12)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        <div className="flex items-center justify-around px-2 pt-2 pb-1.5">
          {BOTTOM_NAV_LINKS.map((link) => {
            const active = isActive(pathname, link.href, link.exact)
            const isDocuments = link.href === '/dashboard/documents'
            return (
              <Link
                key={link.href}
                href={link.href}
                className="relative flex flex-col items-center gap-0.5 px-1 py-1 rounded-lg transition-colors flex-1 min-w-0"
                aria-label={link.label}
              >
                <span className="relative inline-flex">
                  <span
                    className={`material-symbols-outlined text-[21px] ${
                      active ? 'text-[#f59e0b]' : 'text-white/50 hover:text-white/80'
                    }`}
                    aria-hidden="true"
                  >
                    {link.icon}
                  </span>
                  {isDocuments && hasDocumentIssue && (
                    <span
                      className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500 ring-2 ring-[#16305c] animate-pulse"
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className={`text-[10px] font-medium font-sans tracking-tight truncate max-w-full ${active ? 'text-[#f59e0b]' : 'text-white/50'}`}>
                  {link.label}
                </span>
              </Link>
            )
          })}
        </div>
      </nav>
    </>
  )
}
