'use client'

/**
 * Optional $ discount for standard-flight billing (Flight Billing panel and
 * Submit Flight Record). Same look as the checkout discount block.
 */

export function parseDiscountInput(
  raw: string,
  maxCents: number,
): { cents: number; error: string | null } {
  const typed = raw.trim()
  if (typed === '') return { cents: 0, error: null }
  const amount = Number(typed)
  if (!Number.isFinite(amount) || amount < 0) {
    return { cents: 0, error: 'Enter a discount amount in dollars, e.g. 9 or 1.50.' }
  }
  if (Math.round(amount * 100) !== Math.round(amount * 10000) / 100) {
    return { cents: 0, error: 'Discount can only have 2 decimal places (cents).' }
  }
  const cents = Math.round(amount * 100)
  if (cents > 0 && maxCents <= 0) {
    return { cents: 0, error: 'Nothing to discount — the customer has nothing to pay for this flight.' }
  }
  if (cents > maxCents) {
    return { cents: 0, error: `Discount cannot be more than the amount the customer pays ($${(maxCents / 100).toFixed(2)}).` }
  }
  return { cents, error: null }
}

type Props = {
  value: string
  reason: string
  onValueChange: (value: string) => void
  onReasonChange: (value: string) => void
  disabled: boolean
  waived: boolean
  error: string | null
  discountCents: number
  /** What the customer would pay with no discount. */
  payableBeforeCents: number
  /** What the customer pays after the discount. */
  payableAfterCents: number
  helperText: string
}

function money(cents: number) {
  return `$${(cents / 100).toFixed(2)}`
}

export default function StandardDiscountField({
  value,
  reason,
  onValueChange,
  onReasonChange,
  disabled,
  waived,
  error,
  discountCents,
  payableBeforeCents,
  payableAfterCents,
  helperText,
}: Props) {
  return (
    <div className={`rounded-xl border p-3.5 sm:p-4 ${discountCents > 0 ? 'border-emerald-300 bg-emerald-50/60' : 'border-[var(--admin-border)] bg-white'}`}>
      <p className="text-sm font-semibold text-[#152d5a]">
        Discount <span className="font-normal text-gray-400">(optional)</span>
      </p>
      {waived ? (
        <p className="mt-0.5 text-xs text-gray-500">Not needed — payment is waived.</p>
      ) : (
        <>
          <p className="mb-2.5 mt-0.5 text-xs text-gray-500">{helperText}</p>
          <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-[180px_minmax(0,1fr)]">
            <label className={`flex items-center rounded-lg border bg-white px-3 ${error ? 'border-rose-300' : 'border-gray-200 focus-within:border-[#152d5a]/40'}`}>
              <span className="shrink-0 whitespace-nowrap text-sm text-gray-400">−$</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                placeholder="0.00"
                value={value}
                onChange={(e) => onValueChange(e.target.value)}
                disabled={disabled}
                aria-label="Discount amount in dollars"
                className="w-full min-w-0 border-0 bg-transparent px-1.5 py-2.5 text-sm text-gray-900 focus:outline-none"
              />
            </label>
            <input
              type="text"
              maxLength={120}
              placeholder="Reason (optional), e.g. loyalty discount"
              value={reason}
              onChange={(e) => onReasonChange(e.target.value)}
              disabled={disabled || discountCents === 0}
              aria-label="Discount reason"
              className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-[#152d5a]/40 focus:outline-none disabled:bg-gray-50"
            />
          </div>
          {error ? (
            <p className="mt-2 text-xs font-medium text-rose-700">{error}</p>
          ) : discountCents > 0 ? (
            <p className="mt-2 text-sm text-emerald-800">
              Customer pays <span className="font-semibold tabular-nums">{money(payableAfterCents)}</span> instead of{' '}
              <span className="tabular-nums line-through decoration-emerald-800/50">{money(payableBeforeCents)}</span>.
            </p>
          ) : null}
        </>
      )}
    </div>
  )
}
