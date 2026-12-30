'use client'

import { useState } from 'react'
import Link from 'next/link'
import { filterTransfers, isPaidAndHeld, TRANSFER_FILTERS, type TransferFilter } from '@/lib/xero/transfer-filters'
import { LinkActions } from './XeroControls'

const PAGE_SIZE = 10

export type BankTransferRow = {
  id: string
  created: string
  customer: string
  label: string
  href: string
  description: string
  reference: string
  amount_cents: number
  paid_cents: number
  xero_invoice_number: string | null
  sync_status: string
  xero_status: string | null
  approval_state: string
  review_reason: string | null
  last_error: string | null
}

const STATE_BADGE: Record<string, { label: string; className: string }> = {
  waiting: { label: 'Waiting for payment', className: 'bg-slate-50 text-slate-700 border-slate-200' },
  auto_approved: { label: 'Confirmed automatically', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  manual_approved: { label: 'Approved by admin', className: 'bg-blue-50 text-blue-700 border-blue-200' },
  needs_review: { label: 'Needs review', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  closed: { label: 'Closed', className: 'bg-slate-100 text-slate-500 border-slate-200' },
}

const aud = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

function xeroLabel(r: BankTransferRow): string {
  if (r.sync_status === 'error') return 'Not sent (retrying)'
  if (r.sync_status === 'pending') return 'Sending…'
  if (r.sync_status === 'cancelled') return 'Not needed'
  if (r.xero_status === 'PAID') return 'Paid'
  if (r.xero_status === 'VOIDED') return 'Voided'
  if (r.xero_status === 'AUTHORISED') return r.paid_cents > 0 ? 'Part-paid' : 'Awaiting payment'
  return r.xero_status ?? '—'
}

function WebsiteBadge({ row }: { row: BankTransferRow }) {
  // Paid in Xero but held for the admin: the money is in, a person acts next.
  const badge = isPaidAndHeld(row)
    ? { label: 'Paid, needs admin', className: 'bg-amber-50 text-amber-800 border-amber-200' }
    : row.approval_state === 'waiting' && row.sync_status === 'error'
      ? { label: 'Not sent to Xero', className: 'bg-red-50 text-red-800 border-red-200' }
      : STATE_BADGE[row.approval_state] ?? STATE_BADGE.waiting
  return (
    <span className={`inline-block whitespace-nowrap rounded border px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider ${badge.className}`}>
      {badge.label}
    </span>
  )
}

function XeroCell({ row }: { row: BankTransferRow }) {
  const showPart = row.xero_status === 'AUTHORISED' && row.paid_cents > 0
  const approved = row.approval_state === 'manual_approved' || row.approval_state === 'auto_approved'
  return (
    <>
      <span className={showPart ? 'font-semibold text-amber-800' : 'text-[#0C2340]'}>{xeroLabel(row)}</span>
      {showPart && (
        <p className="text-xs text-amber-800">
          {aud(row.paid_cents)} paid · {aud(Math.max(row.amount_cents - row.paid_cents, 0))} owing
        </p>
      )}
      {showPart && approved && (
        <p className="mt-1 text-xs text-slate-500 xl:max-w-[200px]">
          Approved on the website. Collect the balance or clear it in Xero with a credit note.
        </p>
      )}
      {row.xero_invoice_number && <p className="text-xs text-slate-500">{row.xero_invoice_number}</p>}
    </>
  )
}

function Notes({ row }: { row: BankTransferRow }) {
  return (
    <>
      {row.review_reason && <p className="text-xs text-[#3d5a80]">{row.review_reason}</p>}
      {row.last_error && <p className="break-words text-xs text-red-700">{row.last_error}</p>}
      <LinkActions
        linkId={row.id}
        canRetry={row.sync_status === 'error' || row.sync_status === 'pending' || row.approval_state === 'needs_review'}
        canDismiss={row.approval_state === 'needs_review'}
      />
    </>
  )
}

export default function BankTransfersList({ rows }: { rows: BankTransferRow[] }) {
  const [filter, setFilter] = useState<TransferFilter>('all')
  const [requestedPage, setPage] = useState(1)

  if (rows.length === 0) {
    return (
      <div className="px-6 py-12 text-center">
        <span className="material-symbols-outlined text-[32px] text-slate-300">inbox</span>
        <p className="mt-1 text-sm font-medium text-slate-600">No bank transfers yet</p>
        <p className="text-xs text-slate-500">A row appears here when a customer uploads a bank transfer receipt.</p>
      </div>
    )
  }

  const filtered = filterTransfers(rows, filter)
  const totalCents = filtered.reduce((sum, r) => sum + r.amount_cents, 0)
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  // The list can get shorter after "Mark as handled", so keep the page in range.
  const page = Math.min(requestedPage, pageCount)
  const start = (page - 1) * PAGE_SIZE
  const visible = filtered.slice(start, start + PAGE_SIZE)
  const tabs = TRANSFER_FILTERS.map((f) => ({ ...f, count: filterTransfers(rows, f.value).length }))
  const help = TRANSFER_FILTERS.find((f) => f.value === filter)?.help
  const changeFilter = (value: TransferFilter) => {
    setFilter(value)
    setPage(1)
  }
  const pageButton =
    'rounded-full border border-[#152d5a]/15 bg-white px-3 py-1.5 font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white'

  return (
    <>
      <div className="space-y-3 border-b border-slate-100 px-4 py-4 sm:px-6">
        <div role="group" aria-label="Filter transfers by status" className="scrollbar-none -mx-4 flex gap-2 overflow-x-auto px-4 py-1 [-webkit-overflow-scrolling:touch] sm:mx-0 sm:flex-wrap sm:px-0">
          {tabs.map((tab) => {
            const active = tab.value === filter
            const alert = tab.value === 'not_sent' && tab.count > 0
            return (
              <button
                key={tab.value}
                type="button"
                onClick={() => changeFilter(tab.value)}
                aria-pressed={active}
                className={`inline-flex min-h-10 shrink-0 items-center whitespace-nowrap gap-2 rounded-full border px-3.5 py-2 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(26,79,214,0.22)] focus-visible:ring-offset-2 ${
                  active
                    ? 'border-[rgba(26,79,214,0.24)] bg-[rgba(26,79,214,0.08)] text-[var(--admin-accent-blue)]'
                    : alert
                      ? 'border-red-200 bg-red-50 text-red-800 hover:bg-white'
                      : 'border-[rgba(12,35,64,0.10)] bg-[rgba(247,251,255,0.95)] text-[var(--admin-text-muted)] hover:border-[rgba(26,79,214,0.18)] hover:bg-white hover:text-[var(--admin-text)]'
                }`}
              >
                {tab.label}
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums ${active || alert ? 'bg-white' : 'bg-[rgba(12,35,64,0.06)] text-[var(--admin-text-secondary)]'}`}>
                  {tab.count}
                </span>
              </button>
            )
          })}
        </div>
        <div className="flex flex-col gap-1.5 text-sm text-[#3d5a80] sm:flex-row sm:items-start sm:justify-between sm:gap-8" aria-live="polite">
          <p className="max-w-3xl">{help}</p>
          <p className="shrink-0">
            {filtered.length} {filtered.length === 1 ? 'transfer' : 'transfers'} ·{' '}
            <span className="font-semibold text-[#0C2340]">{aud(totalCents)}</span>
          </p>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="px-6 py-10 text-center">
          <p className="text-sm font-medium text-slate-600">No transfers with this status</p>
          <button type="button" onClick={() => changeFilter('all')} className="mt-1 text-xs font-semibold text-[#1a4fd6] hover:underline">
            Show all transfers
          </button>
        </div>
      ) : (
        <>
          {/* Phones and tablets: one card per transfer */}
          <ul className="space-y-3 bg-slate-50/60 p-3 sm:p-6 xl:hidden">
            {visible.map((r) => (
              <li key={r.id} className="rounded-xl border border-slate-200 bg-white p-4 text-sm shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-semibold text-[#0C2340]">{r.customer}</p>
                    <p className="text-xs text-slate-500">{r.created}</p>
                  </div>
                  <p className="shrink-0 font-semibold text-[#0C2340]">{aud(r.amount_cents)}</p>
                </div>
                <div className="mt-2"><WebsiteBadge row={r} /></div>
                <dl className="mt-3 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-2 border-t border-slate-100 pt-3">
                  <dt className="text-xs text-slate-500">For</dt>
                  <dd>
                    <Link href={r.href} className="text-[#1a4fd6] hover:underline">{r.label}</Link>
                    <p className="break-words text-xs text-slate-500">{r.description}</p>
                  </dd>
                  <dt className="text-xs text-slate-500">Reference</dt>
                  <dd className="break-all font-mono text-xs text-[#0C2340]">{r.reference}</dd>
                  <dt className="text-xs text-slate-500">Xero</dt>
                  <dd><XeroCell row={r} /></dd>
                </dl>
                <div className="mt-3 space-y-1 empty:hidden"><Notes row={r} /></div>
              </li>
            ))}
          </ul>

          <div className="hidden overflow-x-auto xl:block">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-[#3d5a80]">
                <tr>
                  <th className="px-6 py-3">Created</th>
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">For</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Reference</th>
                  <th className="px-4 py-3">Xero</th>
                  <th className="px-4 py-3">Website</th>
                  <th className="px-4 py-3">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="px-6 py-3 whitespace-nowrap text-slate-600">{r.created}</td>
                    <td className="px-4 py-3 text-[#0C2340]">{r.customer}</td>
                    <td className="px-4 py-3">
                      <Link href={r.href} className="text-[#1a4fd6] hover:underline">{r.label}</Link>
                      <p className="text-xs text-slate-500">{r.description}</p>
                    </td>
                    <td className="px-4 py-3 text-right font-semibold text-[#0C2340] whitespace-nowrap">{aud(r.amount_cents)}</td>
                    <td className="px-4 py-3 font-mono text-xs text-[#0C2340]">{r.reference}</td>
                    <td className="px-4 py-3"><XeroCell row={r} /></td>
                    <td className="px-4 py-3"><WebsiteBadge row={r} /></td>
                    <td className="px-4 py-3 max-w-[340px] space-y-1"><Notes row={r} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <nav
            aria-label="Bank transfer pages"
            className="flex flex-wrap items-center justify-between gap-3 rounded-b-2xl border-t border-slate-100 bg-slate-50/50 px-4 py-3 text-xs text-slate-500 sm:px-6"
          >
            <span>Showing {start + 1}–{start + visible.length} of {filtered.length}</span>
            {pageCount > 1 && (
              <div className="flex items-center gap-3">
                <button type="button" onClick={() => setPage(page - 1)} disabled={page === 1} className={pageButton}>Previous</button>
                <span className="tabular-nums">Page {page} of {pageCount}</span>
                <button type="button" onClick={() => setPage(page + 1)} disabled={page === pageCount} className={pageButton}>Next</button>
              </div>
            )}
          </nav>
        </>
      )}
    </>
  )
}
