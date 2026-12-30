'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import type { CustomerTransaction, CustomerTransactionStatus } from '@/lib/admin/customer-transactions'
import { formatDateFromISO } from '@/lib/formatDateTime'

const PAGE_SIZE = 5

const STATUS_CFG: Record<CustomerTransactionStatus, { label: string; cls: string }> = {
  paid:      { label: 'Paid',            cls: 'border-emerald-300 bg-emerald-50 text-emerald-700' },
  review:    { label: 'Awaiting review', cls: 'border-amber-300 bg-amber-50 text-amber-700' },
  unpaid:    { label: 'Unpaid',          cls: 'border-rose-300 bg-rose-50 text-rose-700' },
  waived:    { label: 'Waived',          cls: 'border-slate-300 bg-slate-50 text-slate-600' },
  failed:    { label: 'Failed',          cls: 'border-rose-300 bg-rose-50 text-rose-700' },
  cancelled: { label: 'Cancelled',       cls: 'border-slate-300 bg-slate-50 text-slate-600' },
  refund:    { label: 'Refunded',        cls: 'border-purple-300 bg-purple-50 text-purple-700' },
  credit:    { label: 'Credit',          cls: 'border-blue-300 bg-blue-50 text-blue-700' },
}

const METHOD_LABELS: Record<string, string> = {
  card: 'Card',
  stripe: 'Card',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  card_in_person: 'Card in person',
  account_credit: 'Account credit',
  advance_credit: 'Account credit',
}

function methodLabel(method: string | null): string {
  if (!method) return '—'
  return METHOD_LABELS[method] ?? method.replace(/_/g, ' ')
}

export function audFromCents(cents: number): string {
  return (cents / 100).toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2 })
}

const COLS = 'xl:grid xl:grid-cols-[100px_minmax(0,1fr)_110px_130px_100px_110px] xl:items-center xl:gap-4'
const CARD_BUTTON =
  'flex flex-1 items-center justify-center rounded-lg border border-[#152d5a]/15 bg-white px-4 py-2 text-[12px] font-semibold text-[#1a4fd6] transition-colors hover:bg-[#f0f6ff] sm:flex-none'

export default function CustomerTransactionsSection({ transactions }: { transactions: CustomerTransaction[] | null }) {
  const [page, setPage] = useState(1)
  const total = transactions?.length ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  // The list can shrink after a refresh, so never stay on a page that no longer exists.
  const currentPage = Math.min(page, pageCount)
  const start = (currentPage - 1) * PAGE_SIZE

  return (
    <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-4 sm:p-5 mt-3">
      <h4 className="text-[11px] uppercase tracking-widest font-semibold text-[#4b6390] mb-3">
        Transactions{transactions && transactions.length > 0 ? ` (${transactions.length})` : ''}
      </h4>

      {transactions === null ? (
        <p className="text-[12px] text-red-700">Transactions could not be loaded. Please refresh the page.</p>
      ) : transactions.length === 0 ? (
        <p className="text-[12px] text-[#4b6390]">No transactions yet.</p>
      ) : (
        <>
          <div className={`hidden ${COLS} border-b border-[#152d5a]/10 pb-2 text-[10px] font-semibold uppercase tracking-wider text-[#4b6390]`}>
            <span>Date</span>
            <span>Details</span>
            <span>Method</span>
            <span>Status</span>
            <span className="text-right">Amount</span>
            <span className="text-right">Actions</span>
          </div>
          {transactions.slice(start, start + PAGE_SIZE).map((txn) => {
            const status = STATUS_CFG[txn.status]
            const detail = [
              txn.reference,
              txn.invoiceNumber !== txn.reference ? txn.invoiceNumber : null,
              txn.flightDate ? `Flight ${formatDateFromISO(txn.flightDate)}` : null,
              txn.note,
            ].filter(Boolean).join(' · ')
            const mobileDetails = [
              ['Booking', txn.reference],
              ['Invoice', txn.invoiceNumber !== txn.reference ? txn.invoiceNumber : null],
              ['Flight', txn.flightDate ? formatDateFromISO(txn.flightDate) : null],
              ['Note', txn.note],
            ].filter((entry): entry is [string, string] => Boolean(entry[1]))
            const statusPill = (
              <span className={`inline-flex shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${status.cls}`}>
                {status.label}
              </span>
            )
            const date = txn.date ? formatDateFromISO(txn.date) : '—'
            return (
              <Fragment key={txn.id}>
                {/* Phones, tablets and small laptops: card */}
                <div className="mb-3 rounded-xl border border-[#152d5a]/10 bg-[#f8fbff] p-3.5 text-[12px] text-[#4b6390] last:mb-0 xl:hidden">
                  <div className="flex items-start justify-between gap-3">
                    <p className="min-w-0 text-[14px] font-semibold text-[#152d5a]">{txn.title}</p>
                    <p className="shrink-0 text-[15px] font-semibold tabular-nums text-[#152d5a]">{audFromCents(txn.amountCents)}</p>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-3">
                    <p className="min-w-0">{[date, txn.method ? methodLabel(txn.method) : null].filter(Boolean).join(' · ')}</p>
                    {statusPill}
                  </div>
                  {mobileDetails.length > 0 ? (
                    <dl className="mt-3 space-y-1 border-t border-[#152d5a]/10 pt-3 text-[11px]">
                      {mobileDetails.map(([label, value]) => (
                        <div key={label} className="flex gap-3">
                          <dt className="w-14 shrink-0 text-[#7c8aa7]">{label}</dt>
                          <dd className="min-w-0 font-medium text-[#152d5a] [overflow-wrap:anywhere]">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {txn.href || txn.invoiceUrl ? (
                    <div className="mt-3 flex gap-2">
                      {txn.href ? <Link href={txn.href} className={CARD_BUTTON}>View</Link> : null}
                      {txn.invoiceUrl ? (
                        <a href={txn.invoiceUrl} target="_blank" rel="noreferrer" className={CARD_BUTTON}>Invoice</a>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Wide screens: table row */}
                <div className={`hidden ${COLS} py-3 border-b border-[#152d5a]/10 last:border-b-0 text-[12px] text-[#4b6390]`}>
                  <span>{date}</span>
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold text-[#152d5a]">{txn.title}</p>
                    {detail ? <p className="mt-0.5 text-[11px] [overflow-wrap:anywhere]">{detail}</p> : null}
                  </div>
                  <span>{methodLabel(txn.method)}</span>
                  <span>{statusPill}</span>
                  <span className="text-right text-[13px] font-semibold tabular-nums text-[#152d5a]">
                    {audFromCents(txn.amountCents)}
                  </span>
                  <span className="flex justify-end gap-3">
                    {txn.href ? (
                      <Link href={txn.href} className="text-[#1a4fd6] underline underline-offset-2">View</Link>
                    ) : null}
                    {txn.invoiceUrl ? (
                      <a href={txn.invoiceUrl} target="_blank" rel="noreferrer" className="text-[#1a4fd6] underline underline-offset-2">
                        Invoice
                      </a>
                    ) : null}
                  </span>
                </div>
              </Fragment>
            )
          })}
          {pageCount > 1 ? (
            <nav
              aria-label="Transactions pages"
              className="mt-3 flex flex-col items-center gap-3 text-[12px] text-[#4b6390] sm:flex-row sm:justify-between xl:mt-0 xl:border-t xl:border-[#152d5a]/10 xl:pt-4"
            >
              <span>
                Showing {start + 1}&ndash;{Math.min(start + PAGE_SIZE, total)} of {total}
              </span>
              <div className="flex w-full items-center justify-between gap-3 sm:w-auto">
                <button
                  type="button"
                  onClick={() => setPage(currentPage - 1)}
                  disabled={currentPage === 1}
                  className="rounded-full border border-[#152d5a]/15 px-3 py-1.5 font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  Previous
                </button>
                <span className="tabular-nums">Page {currentPage} of {pageCount}</span>
                <button
                  type="button"
                  onClick={() => setPage(currentPage + 1)}
                  disabled={currentPage === pageCount}
                  className="rounded-full border border-[#152d5a]/15 px-3 py-1.5 font-semibold text-[#152d5a] transition-colors hover:bg-[#f0f6ff] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  Next
                </button>
              </div>
            </nav>
          ) : null}
        </>
      )}
    </div>
  )
}
