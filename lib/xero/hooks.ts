import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { getPayableState, resolveSourceFromSubmission, type SubmissionTable, type XeroSourceType } from './payables'
import { ensureLink, isXeroActive, processLink } from './sync'

/**
 * Entry points called by the existing bank transfer actions. They NEVER throw
 * and never block the customer or admin for long: if Xero is off, not
 * connected, slow or down, the action carries on exactly as before and the
 * background sync catches up later.
 */

const INLINE_BUDGET_MS = 8_000

function withBudget<T>(work: Promise<T>, label: string): Promise<T | null> {
  return Promise.race([
    work,
    new Promise<null>((resolve) =>
      setTimeout(() => {
        console.warn(`[xero] ${label} is still running after ${INLINE_BUDGET_MS}ms; the background sync will finish it.`)
        resolve(null)
      }, INLINE_BUDGET_MS),
    ),
  ]).catch((err) => {
    console.error(`[xero] ${label} failed (non-fatal):`, err)
    return null
  })
}

type SubmissionRef = { table: SubmissionTable; submissionId: string }

/**
 * A customer uploaded a bank transfer receipt: create (or reuse) the Xero
 * invoice for what they are paying. If Xero already shows it paid, this
 * approves it straight away.
 */
export async function registerXeroInvoiceForSubmission(ref: SubmissionRef): Promise<void> {
  await withBudget(
    (async () => {
      const admin = createAdminClient()
      if (!(await isXeroActive(admin))) return
      const source = await resolveSourceFromSubmission(admin, ref.table, ref.submissionId)
      if (!source) return
      const payable = await getPayableState(admin, source.sourceType, source.sourceId)
      const link = await ensureLink(admin, source, payable)
      if (link) await processLink(admin, link.id)
    })(),
    'creating the Xero invoice',
  )
}

/**
 * An admin approved a receipt by hand. Record it on the Xero link (database
 * only, no Xero call). The Xero invoice stays open so the incoming payment
 * can still be reconciled against it; if it never arrives the admin is alerted.
 */
export async function markXeroLinkManuallyApproved(_kind: XeroSourceType | string, ref: SubmissionRef): Promise<void> {
  await withBudget(
    (async () => {
      const admin = createAdminClient()
      const source = await resolveSourceFromSubmission(admin, ref.table, ref.submissionId)
      if (!source) return
      const nowIso = new Date().toISOString()
      const { error } = await admin
        .from('xero_payment_links')
        .update({ approval_state: 'manual_approved', approved_at: nowIso, review_reason: null, updated_at: nowIso })
        .eq('source_type', source.sourceType)
        .eq('source_id', source.sourceId)
        .in('sync_status', ['pending', 'created', 'error'])
        .in('approval_state', ['waiting', 'needs_review'])
      // 42P01 = table missing (migration 132 not applied yet) — nothing to record.
      if (error && error.code !== '42P01') console.error('[xero] could not record manual approval:', error.message)
    })(),
    'recording the manual approval',
  )
}

/**
 * A receipt was rejected or a purchase cancelled: bring the Xero invoice up
 * to date (voids it when nothing was paid; alerts the admin if Xero shows a
 * payment).
 */
export async function notifyXeroPayableChanged(
  ref: SubmissionRef | { sourceType: XeroSourceType; sourceId: string },
): Promise<void> {
  await withBudget(
    (async () => {
      const admin = createAdminClient()
      if (!(await isXeroActive(admin))) return
      const source =
        'table' in ref
          ? await resolveSourceFromSubmission(admin, ref.table, ref.submissionId)
          : { sourceType: ref.sourceType, sourceId: ref.sourceId }
      if (!source) return
      const { data: links } = await admin
        .from('xero_payment_links')
        .select('id')
        .eq('source_type', source.sourceType)
        .eq('source_id', source.sourceId)
        .in('sync_status', ['pending', 'created', 'error'])
      for (const link of links ?? []) await processLink(admin, link.id)
    })(),
    'updating the Xero invoice',
  )
}
