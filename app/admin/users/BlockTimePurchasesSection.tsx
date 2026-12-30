'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import ConfirmModal from '@/components/ui/ConfirmModal'
import { refundBlockTimePurchase } from '@/app/actions/block-time'

import { formatDateFromISO } from '@/lib/formatDateTime'
import { LoadingButtonContent } from '@/components/ui/Spinner'
import type { AdminBlockTimeFlightInvoice } from './BlockTimeUnpaidInvoicesAlert'

export type AdminBlockTimePurchase = {
  id: string
  status: string
  hours_purchased: number
  hours_remaining: number
  /** Free promotion / manual bonus hours included in hours_remaining. */
  bonus_hours?: number
  rate_per_hour: number
  amount_paid: number
  purchased_at: string
  expires_at: string
  refund_amount: number | null
  refunded_at: string | null
  refund_stripe_id: string | null
  stripe_payment_intent_id: string | null
  package_name: string
}

export type AdminBlockTimeTopup = {
  id: string
  purchase_id: string
  hours_added: number
  rate_per_hour: number
  amount_paid: number
  validity_extension_days: number
  hours_remaining_before: number
  hours_remaining_after: number
  expires_at_after: string
  created_at: string
  package_name: string
}

const STATUS_PILL: Record<string, string> = {
  active:    'text-emerald-700 bg-emerald-50 border-emerald-200',
  pending:   'text-amber-700 bg-amber-50 border-amber-200',
  exhausted: 'text-slate-600 bg-slate-50 border-slate-200',
  expired:   'text-slate-600 bg-slate-50 border-slate-200',
  refunded:  'text-red-700 bg-red-50 border-red-200',
}

function shortDate(value: string | null | undefined): string {
  if (!value) return '—'
  return formatDateFromISO(value)
}

function aud(value: number): string {
  return value.toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2 })
}

/** Each package with its own top-ups and flights. Hidden until the customer buys block time. */
export default function BlockTimePurchasesSection({
  purchases,
  topups,
  flightInvoices,
}: {
  purchases: AdminBlockTimePurchase[]
  topups: AdminBlockTimeTopup[]
  flightInvoices: AdminBlockTimeFlightInvoice[]
}) {
  const router = useRouter()
  const [confirmTarget, setConfirmTarget] = useState<AdminBlockTimePurchase | null>(null)
  const [result, setResult] = useState<{ kind: 'success' | 'error'; message: string } | null>(null)
  const [isPending, startTransition] = useTransition()

  function requestRefund(purchase: AdminBlockTimePurchase) {
    setResult(null)
    setConfirmTarget(purchase)
  }

  function runRefund() {
    const target = confirmTarget
    setConfirmTarget(null)
    if (!target) return
    startTransition(async () => {
      try {
        const outcome = await refundBlockTimePurchase(target.id)
        setResult({
          kind: 'success',
          message: outcome.bookkeepingComplete
            ? `Refunded ${aud(outcome.refundAmount)} (Stripe refund ${outcome.refundId}).`
            : `Stripe refund ${outcome.refundId} succeeded, but recording it in the database failed — see the admin alert for manual follow-up.`,
        })
        router.refresh()
      } catch (err: unknown) {
        setResult({ kind: 'error', message: err instanceof Error ? err.message : 'Refund failed.' })
      }
    })
  }

  if (purchases.length === 0) return null

  return (
    <div className="bg-white border border-[#152d5a]/10 rounded-2xl p-5 mt-3">
      <h4 className="text-[11px] uppercase tracking-widest font-semibold text-[#4b6390] mb-3">Block time purchases</h4>

      {result ? (
        <div
          className={`mb-3 rounded-xl border px-4 py-3 text-[13px] ${
            result.kind === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          {result.message}
        </div>
      ) : null}

      {purchases.map((purchase) => {
          const purchaseTopups = topups.filter((topup) => topup.purchase_id === purchase.id)
          const flights = flightInvoices.filter(
            (invoice) => invoice.kind === 'usage' && invoice.block_time_purchase_id === purchase.id,
          )
          // hours_remaining includes free bonus hours, so compare against paid + bonus.
          const hoursUsed = Math.round((Number(purchase.hours_purchased) + Number(purchase.bonus_hours ?? 0) - Number(purchase.hours_remaining)) * 100) / 100
          const isUntouched = purchase.status === 'active' && hoursUsed === 0
          const refundBlockedReason =
            purchase.status === 'refunded'
              ? null
              : purchase.status === 'pending'
                ? 'Never paid'
                : purchase.status !== 'active'
                  ? 'Already consumed'
                  : hoursUsed > 0
                    ? `${hoursUsed.toFixed(1)}h flown — partially used packages are not refundable`
                    : !purchase.stripe_payment_intent_id
                      ? 'No Stripe payment on record'
                      : null

          return (
            <div key={purchase.id} className="py-3 border-b border-[#152d5a]/10 last:border-b-0">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[14px] font-semibold text-[#152d5a]">{purchase.package_name}</p>
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                      STATUS_PILL[purchase.status] ?? STATUS_PILL.exhausted
                    }`}
                  >
                    {purchase.status}
                  </span>
                </div>
                <p className="text-[12px] text-[#4b6390] mt-0.5">
                  {Number(purchase.hours_purchased).toFixed(0)}h at ${Number(purchase.rate_per_hour).toFixed(0)}/hr ·{' '}
                  {aud(Number(purchase.amount_paid))} · purchased {shortDate(purchase.purchased_at)}
                  {purchase.status === 'active' ? (
                    <> · {Number(purchase.hours_remaining).toFixed(1)}h remaining · expires {shortDate(purchase.expires_at)}</>
                  ) : null}
                </p>
                {purchase.status === 'refunded' ? (
                  <p className="text-[12px] font-medium text-red-600 mt-0.5">
                    Refunded {aud(Number(purchase.refund_amount ?? purchase.amount_paid))} on {shortDate(purchase.refunded_at)}
                    {purchase.refund_stripe_id ? <> · {purchase.refund_stripe_id}</> : ' · Stripe id missing — check alerts'}
                  </p>
                ) : null}
              </div>

              <div className="flex-shrink-0">
                {isUntouched && purchase.stripe_payment_intent_id ? (
                  <button
                    type="button"
                    disabled={isPending}
                    onClick={() => requestRefund(purchase)}
                    className="inline-flex items-center justify-center gap-2 rounded-full border border-red-200 px-4 py-1.5 text-[12px] font-semibold text-red-600 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <LoadingButtonContent loading={isPending} loadingLabel="Refunding…">Refund</LoadingButtonContent>
                  </button>
                ) : refundBlockedReason ? (
                  <p className="text-[11px] text-[#4b6390]/70 sm:text-right sm:max-w-[220px]">{refundBlockedReason}</p>
                ) : null}
              </div>
            </div>

              {purchaseTopups.length > 0 ? (
                <details className="mt-2 rounded-xl bg-[#f8fbff] px-4 py-2.5 text-[12px] text-[#4b6390]">
                  <summary className="cursor-pointer font-semibold text-[#152d5a]">Top-ups ({purchaseTopups.length})</summary>
                  {purchaseTopups.map((topup) => (
                    <div key={topup.id} className="flex justify-between gap-3 pt-2">
                      <span>
                        {shortDate(topup.created_at)} · +{Number(topup.hours_added).toFixed(1)}h at ${Number(topup.rate_per_hour).toFixed(0)}/hr ·
                        balance {Number(topup.hours_remaining_before).toFixed(1)}h → {Number(topup.hours_remaining_after).toFixed(1)}h ·
                        expiry extended to {shortDate(topup.expires_at_after)}
                      </span>
                      <span className="shrink-0 font-semibold text-[#152d5a]">{aud(Number(topup.amount_paid))}</span>
                    </div>
                  ))}
                </details>
              ) : null}

              {flights.length > 0 ? (
                <details className="mt-2 rounded-xl bg-[#f8fbff] px-4 py-2.5 text-[12px] text-[#4b6390]">
                  <summary className="cursor-pointer font-semibold text-[#152d5a]">Flights paid with these hours ({flights.length})</summary>
                  {flights.map((flight) => (
                    <div key={flight.id} className="flex justify-between gap-3 pt-2">
                      <span>
                        {shortDate(flight.created_at)} · {flight.invoice_number}
                        {flight.pdf_url ? (
                          <>
                            {' · '}
                            <a href={flight.pdf_url} target="_blank" rel="noreferrer" className="text-[#1a4fd6] underline underline-offset-2">PDF</a>
                          </>
                        ) : null}
                      </span>
                      <span className="shrink-0">{aud(flight.total)} of prepaid hours</span>
                    </div>
                  ))}
                </details>
              ) : null}
            </div>
          )
        })}

      <ConfirmModal
        open={confirmTarget !== null}
        title="Refund this block time purchase?"
        description={
          confirmTarget
            ? `${confirmTarget.package_name} — ${aud(Number(confirmTarget.amount_paid))} will be refunded in full to the customer's original payment method, and the package will no longer be usable for flights.`
            : undefined
        }
        confirmLabel={isPending ? 'Refunding…' : 'Refund in full'}
        variant="danger"
        isPending={isPending}
        onConfirm={runRefund}
        onCancel={() => setConfirmTarget(null)}
      />
    </div>
  )
}
