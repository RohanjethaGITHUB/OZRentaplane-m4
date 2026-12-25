import type { JobDefinition, JobContext } from '../types'
import { runXeroSync } from '@/lib/xero/sync'

/**
 * Xero safety-net sync: creates any Xero invoices that failed earlier, reads
 * the latest status of open ones, auto-approves paid ones, voids rejected
 * ones and sends alerts. Webhooks normally do this within seconds; this job
 * catches anything missed.
 *
 * Runs inside daily-maintenance, and can be called more often by an external
 * scheduler:  GET /api/cron/xero-sync  (Authorization: Bearer <CRON_SECRET>)
 * Optional ?invoiceIds=a,b limits the run to those Xero invoices.
 */
export const xeroSyncJob: JobDefinition = {
  id: 'xero-sync',
  description: 'Sync bank transfer invoices with Xero and auto-approve payments Xero has reconciled',
  async run(ctx: JobContext) {
    const invoiceIds = (ctx.params.invoiceIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f-]{36}$/i.test(s))
    try {
      const stats = await runXeroSync(ctx.admin, { invoiceIds, budgetMs: 50_000 })
      return { ok: true, stats }
    } catch (err) {
      const message = (err as Error)?.message ?? String(err)
      console.error('[job:xero-sync] failed:', message)
      return { ok: false, error: message }
    }
  },
}
