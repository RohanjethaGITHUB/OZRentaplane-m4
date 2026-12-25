import { NextRequest, NextResponse } from 'next/server'
import { createHash } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAppUrl } from '@/lib/email/app-url'
import { xeroWebhookKey } from '@/lib/xero/config'
import { isValidXeroSignature } from '@/lib/xero/crypto'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

type XeroEvent = {
  resourceId?: string
  tenantId?: string
  eventCategory?: string
  eventType?: string
  eventDateUtc?: string
}

/**
 * Xero webhook. Xero requires:
 *   - 401 for a bad signature, 200 for a good one (also for the empty
 *     "intent to receive" test deliveries);
 *   - a reply within 5 seconds.
 * Events are thin ("invoice X changed"), so we only note them and start a
 * sync of the affected invoices. Every step is idempotent.
 */
export async function POST(request: NextRequest) {
  const key = xeroWebhookKey()
  const rawBody = await request.text()
  if (!key || !isValidXeroSignature(rawBody, request.headers.get('x-xero-signature'), key)) {
    return new NextResponse(null, { status: 401 })
  }

  let events: XeroEvent[] = []
  try {
    events = (JSON.parse(rawBody)?.events ?? []) as XeroEvent[]
  } catch {
    return new NextResponse(null, { status: 200 })
  }
  if (events.length === 0) return new NextResponse(null, { status: 200 }) // intent to receive

  try {
    const admin = createAdminClient()
    const { data: conn } = await admin.from('xero_connection').select('tenant_id').eq('id', 1).maybeSingle()

    const rows = events.map((e) => ({
      event_key: createHash('sha256')
        .update(`${e.tenantId}|${e.eventCategory}|${e.eventType}|${e.resourceId}|${e.eventDateUtc}`)
        .digest('hex'),
      tenant_id: e.tenantId ?? null,
      event_category: e.eventCategory ?? null,
      event_type: e.eventType ?? null,
      resource_id: e.resourceId ?? null,
      event_date: e.eventDateUtc ?? null,
    }))
    await admin.from('xero_webhook_events').upsert(rows, { onConflict: 'event_key', ignoreDuplicates: true })

    // Only invoices of the connected organisation that we created.
    const invoiceIds = Array.from(
      new Set(
        events
          .filter((e) => e.eventCategory === 'INVOICE' && e.resourceId && (!conn?.tenant_id || e.tenantId === conn.tenant_id))
          .map((e) => e.resourceId as string),
      ),
    )
    const { data: ours } = invoiceIds.length
      ? await admin.from('xero_payment_links').select('xero_invoice_id').in('xero_invoice_id', invoiceIds)
      : { data: [] as { xero_invoice_id: string }[] }
    const relevant = (ours ?? []).map((r) => r.xero_invoice_id).filter(Boolean) as string[]

    // Approvals can take several seconds (PDFs, emails), longer than Xero
    // waits. Hand the work to a separate run of the sync job.
    if (relevant.length > 0) await kickBackgroundSync(relevant)
  } catch (err) {
    // Never make Xero retry forever because of our own error: the background
    // sync will still see the invoice change.
    console.error('[xero] webhook processing failed (sync will catch up):', err)
  }

  return new NextResponse(null, { status: 200 })
}

/**
 * Start a separate run of the sync job and don't wait for it to finish (the
 * request only has to reach the server). If this ever fails, the scheduled
 * sync picks the invoices up instead.
 */
async function kickBackgroundSync(invoiceIds: string[]) {
  const secret = process.env.CRON_SECRET || process.env.EMAIL_OUTBOX_CRON_SECRET
  const url = `${getAppUrl().replace(/\/+$/, '')}/api/cron/xero-sync?invoiceIds=${encodeURIComponent(invoiceIds.join(','))}`
  await fetch(url, {
    method: 'POST',
    headers: secret ? { Authorization: `Bearer ${secret}` } : {},
    // Long enough for the request to reach the server even on a cold start
    // (the background run keeps going after we stop waiting), short enough
    // to answer Xero well inside its 5-second limit.
    signal: AbortSignal.timeout(2500),
  }).catch(() => null)
}
