/** Statuses for the "Bank transfers sent to Xero" list (admin → Xero settings). */

export type TransferState = {
  approval_state: string
  sync_status: string
  xero_status: string | null
}

export type TransferStatus = 'not_sent' | 'needs_action' | 'waiting' | 'approved_unpaid' | 'completed' | 'closed'
export type TransferFilter = 'all' | TransferStatus

/** Paid in Xero but still held for an admin (readings review, auto-approve off, no receipt yet). */
export const isPaidAndHeld = (t: TransferState) => t.approval_state === 'waiting' && t.xero_status === 'PAID'

/** Every transfer has exactly one status, so the counts always add up to "All". */
export function transferStatus(t: TransferState): TransferStatus {
  if (t.approval_state === 'closed') return 'closed'
  if (t.sync_status === 'error') return 'not_sent'
  if (t.approval_state === 'needs_review' || isPaidAndHeld(t)) return 'needs_action'
  if (t.approval_state === 'auto_approved' || t.approval_state === 'manual_approved') {
    return t.xero_status === 'PAID' ? 'completed' : 'approved_unpaid'
  }
  return 'waiting'
}

/** In the order an admin should look at them: problems first, finished ones last. */
export const TRANSFER_FILTERS: { value: TransferFilter; label: string; help: string }[] = [
  { value: 'all', label: 'All', help: 'Every bank transfer. Choose a status to see what it means and what to do.' },
  {
    value: 'not_sent',
    label: 'Not sent',
    help: 'Xero did not get the invoice. The website tries again at the daily check, or press "Retry now". You can still approve the payment by hand.',
  },
  {
    value: 'needs_action',
    label: 'Needs action',
    help: 'An admin needs to finish these: the money is in but something still needs approving, or the payment does not match. The note on each one says why.',
  },
  {
    value: 'waiting',
    label: 'Waiting for payment',
    help: 'The payment has not shown up in Xero yet. Nothing to do for now. If you reject the receipt, the Xero invoice is cancelled and it moves to Closed.',
  },
  {
    value: 'approved_unpaid',
    label: 'Approved, not paid',
    help: 'Approved on the website, but Xero does not show the full payment. Check the bank account. Admins get an email if it stays unpaid.',
  },
  { value: 'completed', label: 'Completed', help: 'Approved on the website and paid in Xero. Nothing to do.' },
  { value: 'closed', label: 'Closed', help: 'Rejected, cancelled, replaced by a new invoice, or marked as handled by an admin.' },
]

export function filterTransfers<T extends TransferState>(rows: T[], filter: TransferFilter): T[] {
  return filter === 'all' ? rows : rows.filter((r) => transferStatus(r) === filter)
}
