import test from 'node:test'
import assert from 'node:assert/strict'
import { filterTransfers, TRANSFER_FILTERS, transferStatus, type TransferStatus } from '../../lib/xero/transfer-filters'

const row = (approval_state: string, xero_status: string | null, sync_status = 'created') => ({ approval_state, xero_status, sync_status })

const cases: [string, ReturnType<typeof row>, TransferStatus][] = [
  ['paid but held for an admin', row('waiting', 'PAID'), 'needs_action'],
  ['flagged for review', row('needs_review', 'AUTHORISED'), 'needs_action'],
  ['invoice voided in Xero while still open', row('needs_review', 'VOIDED', 'voided'), 'needs_action'],
  ['invoice not paid yet', row('waiting', 'AUTHORISED'), 'waiting'],
  ['invoice still being sent', row('waiting', null, 'pending'), 'waiting'],
  ['failed to reach Xero', row('waiting', null, 'error'), 'not_sent'],
  ['approved by hand but never reached Xero', row('manual_approved', null, 'error'), 'not_sent'],
  ['approved by hand before the money arrived', row('manual_approved', 'AUTHORISED'), 'approved_unpaid'],
  ['confirmed automatically', row('auto_approved', 'PAID'), 'completed'],
  ['approved by hand and paid', row('manual_approved', 'PAID'), 'completed'],
  ['receipt rejected', row('closed', 'VOIDED', 'voided'), 'closed'],
]

for (const [name, transfer, status] of cases) {
  test(`${name} → ${status}`, () => assert.equal(transferStatus(transfer), status))
}

test('the counts of all statuses add up to All', () => {
  const rows = cases.map(([, transfer]) => transfer)
  const sum = TRANSFER_FILTERS.filter((f) => f.value !== 'all').reduce((n, f) => n + filterTransfers(rows, f.value).length, 0)
  assert.equal(sum, filterTransfers(rows, 'all').length)
})
