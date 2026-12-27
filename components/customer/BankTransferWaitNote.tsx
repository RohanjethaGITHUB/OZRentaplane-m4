/**
 * What a customer sees while their bank transfer receipt is waiting.
 *
 * autoConfirm = Xero is connected and set to confirm payments automatically:
 * the payment is confirmed as soon as it reaches the bank and is matched in
 * Xero, with no admin step. Otherwise the existing "an admin will check" text.
 *
 * AUTO_CONFIRM_ETA is how long that usually takes end to end (the payment
 * coming into Xero through the bank feed, where automatic reconciliation
 * matches it to the invoice). Change it here only.
 */
export const AUTO_CONFIRM_ETA = '1 business day'

export function autoConfirmText(subject: string): string {
  return `Your ${subject} is confirmed automatically as soon as your payment reaches our bank, usually within ${AUTO_CONFIRM_ETA}. We'll email you when it's done.`
}

export default function BankTransferWaitNote({
  autoConfirm,
  subject,
  className = '',
  short = false,
}: {
  autoConfirm: boolean
  /** e.g. "booking payment", "package", "checkout payment" */
  subject: string
  className?: string
  /** The timing is already explained next to it: show only "no action needed". */
  short?: boolean
}) {
  if (!autoConfirm) {
    return (
      <div className={`flex items-center gap-2 rounded-lg border border-[#152d5a]/10 bg-[#f0f6ff] p-3 text-xs text-[#152d5a] sm:text-sm ${className}`}>
        <span className="material-symbols-outlined shrink-0 text-[18px] text-[#1a4fd6]">pending_actions</span>
        <span>Awaiting admin review — no further action needed</span>
      </div>
    )
  }
  return (
    <div className={`flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900 sm:text-sm ${className}`}>
      <span className="material-symbols-outlined mt-px shrink-0 text-[18px] text-emerald-600">bolt</span>
      <span className="leading-relaxed">
        <span className="font-semibold">No further action needed.</span>
        {short ? ' We take it from here.' : ` ${autoConfirmText(subject)}`}
      </span>
    </div>
  )
}
