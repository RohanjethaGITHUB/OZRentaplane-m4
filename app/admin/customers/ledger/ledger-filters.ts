/**
 * Row filters shared by the KPI totals (server) and the invoices table (client),
 * so the records listed for a KPI always add up to the figure on its card.
 */

export type TabKey =
  | 'all'
  | 'outstanding'
  | 'manual_review'
  | 'payment_required'
  | 'pending'
  | 'paid'
  | 'waived'
  | 'cancelled'

export const TAB_KEYS: TabKey[] = [
  'all',
  'outstanding',
  'manual_review',
  'payment_required',
  'pending',
  'paid',
  'waived',
  'cancelled',
]

type FilterableRow = { status: string; bank_submission_id?: string | null }

export function matchesTab(row: FilterableRow, tab: TabKey): boolean {
  const s = row.status
  switch (tab) {
    case 'all':
      return true
    case 'outstanding':
      return ['payment_required', 'pending', 'manual_review', 'payment_review_pending'].includes(s)
    case 'manual_review':
      return (
        ['manual_review', 'payment_review_pending', 'bank_transfer_pending_review'].includes(s) ||
        Boolean(row.bank_submission_id)
      )
    case 'waived':
      return ['waived', 'admin_waived', 'void'].includes(s)
    default:
      return s === tab
  }
}

/** Text shown in place of a missing value. Only says "Pending" if something is still to come. */
export function missingValueLabel(status: string): string {
  if (status === 'waived' || status === 'admin_waived') return 'Waived'
  if (status === 'cancelled') return 'Cancelled'
  if (status === 'refunded' || status === 'void') return 'Refunded'
  return 'Pending'
}
