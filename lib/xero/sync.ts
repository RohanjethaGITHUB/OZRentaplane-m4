import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { sendEmail } from '@/lib/email/send-email'
import { renderBaseTemplate } from '@/lib/email/templates/base-template'
import { getAppUrl } from '@/lib/email/app-url'
import { todaySydneyDateKey } from '@/lib/utils/sydney-time'
import {
  XeroApiError,
  XeroNotConnectedError,
  createSalesInvoice,
  findOrCreateContact,
  getInvoicesByIds,
  getRecentOverpaymentCents,
  getXeroSession,
  markConnectionError,
  voidInvoice,
  type XeroInvoiceSnapshot,
} from './client'
import {
  adminPathForLink,
  approvePayableViaXero,
  getPayableState,
  type PayableState,
  type XeroSource,
  type XeroSourceType,
} from './payables'

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'devjamaviation@gmail.com'
const LOCK_SECONDS = 120
const MAX_LINKS_PER_SWEEP = 200

// ─── Types / settings ────────────────────────────────────────────────────────

export type XeroLink = {
  id: string
  source_type: XeroSourceType
  source_id: string
  customer_id: string | null
  booking_id: string | null
  purchase_id: string | null
  submission_id: string | null
  reference: string
  description: string
  amount_cents: number
  tenant_id: string | null
  xero_contact_id: string | null
  xero_invoice_id: string | null
  xero_invoice_number: string | null
  sync_status: 'pending' | 'created' | 'error' | 'voided' | 'cancelled'
  xero_status: string | null
  xero_amount_paid_cents: number | null
  xero_paid_at: string | null
  approval_state: 'waiting' | 'auto_approved' | 'manual_approved' | 'needs_review' | 'closed'
  review_reason: string | null
  approved_at: string | null
  attempts: number
  next_attempt_at: string
  lock_until: string | null
  last_error: string | null
  last_checked_at: string | null
  alerted_unpaid_at: string | null
  alerted_reversal_at: string | null
  alerted_review_at: string | null
  created_at: string
}

export type XeroSettings = {
  enabled: boolean
  auto_approve: boolean
  account_code: string
  tax_type: string
  invoice_due_days: number
  unpaid_alert_business_days: number
  alert_email: string | null
}

const DEFAULT_SETTINGS: XeroSettings = {
  enabled: false,
  auto_approve: true,
  account_code: '200',
  tax_type: 'OUTPUT',
  invoice_due_days: 7,
  unpaid_alert_business_days: 3,
  alert_email: null,
}

export async function getXeroSettings(admin: SupabaseClient): Promise<XeroSettings> {
  const { data } = await admin
    .from('xero_settings')
    .select('enabled, auto_approve, account_code, tax_type, invoice_due_days, unpaid_alert_business_days, alert_email')
    .eq('id', 1)
    .maybeSingle()
  return { ...DEFAULT_SETTINGS, ...(data ?? {}) } as XeroSettings
}

/** Switched on AND connected. Missing tables (migration not run) = inactive. */
export async function isXeroActive(admin: SupabaseClient): Promise<boolean> {
  const [{ data: settings, error: settingsErr }, { data: conn }] = await Promise.all([
    admin.from('xero_settings').select('enabled').eq('id', 1).maybeSingle(),
    admin.from('xero_connection').select('status').eq('id', 1).maybeSingle(),
  ])
  if (settingsErr) return false
  return settings?.enabled === true && conn?.status === 'connected'
}

/**
 * True when a bank transfer the customer submits now will be confirmed
 * automatically once it is paid in Xero (integration on, connected and
 * auto-approve on). Used only to choose the wording customers see; never
 * throws (any failure = false, so the normal "admin will check" text shows).
 */
export async function isXeroAutoConfirmOn(admin: SupabaseClient): Promise<boolean> {
  try {
    const [{ data: settings, error: settingsErr }, { data: conn }] = await Promise.all([
      admin.from('xero_settings').select('enabled, auto_approve').eq('id', 1).maybeSingle(),
      admin.from('xero_connection').select('status').eq('id', 1).maybeSingle(),
    ])
    if (settingsErr) return false
    return settings?.enabled === true && settings?.auto_approve === true && conn?.status === 'connected'
  } catch {
    return false
  }
}

// ─── Small helpers ───────────────────────────────────────────────────────────

const aud = (cents: number) => `$${(cents / 100).toFixed(2)}`

function addDays(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Mon–Fri between two instants (Sydney calendar days; public holidays ignored). */
export function businessDaysBetween(fromIso: string, to: Date): number {
  const fmt = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(d)
  let cursor = new Date(`${fmt(new Date(fromIso))}T12:00:00Z`)
  const end = new Date(`${fmt(to)}T12:00:00Z`)
  let days = 0
  while (cursor < end) {
    cursor = new Date(cursor.getTime() + 86_400_000)
    const dow = cursor.getUTCDay()
    if (dow !== 0 && dow !== 6) days++
  }
  return days
}

function backoffIso(attempts: number, retryAfterSeconds?: number | null): string {
  const minutes = Math.min(2 ** Math.max(attempts - 1, 0) * 2, 6 * 60)
  const seconds = Math.max(minutes * 60, retryAfterSeconds ?? 0)
  return new Date(Date.now() + seconds * 1000).toISOString()
}

const errorText = (err: unknown) => ((err as Error)?.message ?? String(err)).slice(0, 500)

async function updateLink(admin: SupabaseClient, id: string, patch: Partial<XeroLink>) {
  const { error } = await admin
    .from('xero_payment_links')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) console.error('[xero] could not update payment link', id, error.message)
}

/** Overpayments dated up to 14 days before the receipt count (people pay first, upload later). */
function overpaymentWindowStart(createdAt: string): string {
  return new Date(new Date(createdAt).getTime() - 14 * 24 * 60 * 60 * 1000).toISOString()
}

// ─── Alerts ──────────────────────────────────────────────────────────────────

async function sendXeroAlert(
  admin: SupabaseClient,
  link: XeroLink,
  input: { subject: string; headline: string; message: string },
) {
  const settings = await getXeroSettings(admin)
  const to = settings.alert_email?.trim() || ADMIN_EMAIL
  if (!to) return
  const appUrl = getAppUrl()
  let customer = '—'
  if (link.customer_id) {
    const { data: p } = await admin.from('profiles').select('full_name, email').eq('id', link.customer_id).maybeSingle()
    customer = [p?.full_name, p?.email ? `(${p.email})` : null].filter(Boolean).join(' ') || '—'
  }
  await sendEmail({
    to,
    subject: input.subject,
    html: renderBaseTemplate({
      headline: input.headline,
      message: input.message,
      details: [
        { label: 'Customer', value: customer },
        { label: 'For', value: link.description },
        { label: 'Amount', value: aud(link.amount_cents) },
        { label: 'Payment reference', value: link.reference },
        { label: 'Xero invoice', value: link.xero_invoice_number },
      ],
      ctaLabel: 'Open on the website',
      ctaUrl: `${appUrl}${adminPathForLink(link)}`,
    }),
    eventType: 'admin_xero_alert',
    entityType: 'xero_payment_link',
    // One email per payment per kind of alert (part-paid, overpaid, unpaid…),
    // so a second, different alert for the same payment is not swallowed.
    entityIdText: `${link.id}:${input.subject}`,
    metadata: { sourceType: link.source_type, sourceId: link.source_id },
  }).catch((e) => console.error('[xero] alert email failed:', e))
}

async function flagForReview(admin: SupabaseClient, link: XeroLink, reason: string, alert: boolean) {
  const shouldAlert = alert && !link.alerted_review_at
  await updateLink(admin, link.id, {
    approval_state: 'needs_review',
    review_reason: reason,
    ...(shouldAlert ? { alerted_review_at: new Date().toISOString() } : {}),
  })
  if (shouldAlert) {
    await sendXeroAlert(admin, link, {
      subject: 'Bank transfer needs your review (Xero)',
      headline: 'A bank transfer needs your review',
      message: reason,
    })
  }
}

// ─── Link creation ───────────────────────────────────────────────────────────

async function activeLinkFor(admin: SupabaseClient, sourceType: XeroSourceType, sourceId: string): Promise<XeroLink | null> {
  const { data } = await admin
    .from('xero_payment_links')
    .select('*')
    .eq('source_type', sourceType)
    .eq('source_id', sourceId)
    .in('sync_status', ['pending', 'created', 'error'])
    .maybeSingle()
  return (data as XeroLink | null) ?? null
}

/**
 * Returns the live link for a payable, creating it when needed. A top-up
 * resubmission takes over the earlier top-up's open Xero invoice when the
 * amount and reference are the same (it is the same transfer).
 */
export async function ensureLink(admin: SupabaseClient, source: XeroSource, payable: PayableState): Promise<XeroLink | null> {
  if (payable.status === 'cancelled' || payable.expectedCents <= 0) return null

  const existing = await activeLinkFor(admin, source.sourceType, source.sourceId)
  if (existing) {
    if (payable.pendingSubmissionId && existing.submission_id !== payable.pendingSubmissionId) {
      await updateLink(admin, existing.id, { submission_id: payable.pendingSubmissionId })
      existing.submission_id = payable.pendingSubmissionId
    }
    return existing
  }

  if (source.sourceType === 'bt_topup' && source.purchaseId) {
    const { data: earlier } = await admin
      .from('xero_payment_links')
      .select('*')
      .eq('source_type', 'bt_topup')
      .eq('purchase_id', source.purchaseId)
      .in('sync_status', ['pending', 'created', 'error'])
    for (const old of (earlier ?? []) as XeroLink[]) {
      const oldState = await getPayableState(admin, 'bt_topup', old.source_id)
      if (oldState.status !== 'open' || oldState.pendingSubmissionId) continue // still its own live top-up
      if (old.amount_cents === payable.expectedCents && old.reference === (payable.reference ?? old.reference)) {
        await updateLink(admin, old.id, { source_id: source.sourceId, submission_id: payable.pendingSubmissionId })
        return { ...old, source_id: source.sourceId, submission_id: payable.pendingSubmissionId }
      }
      // Different transfer: retire the earlier, unpaid invoice.
      const claimed = await claimLink(admin, old.id)
      if (!claimed) continue
      try {
        if (claimed.xero_invoice_id) {
          const snap = (await getInvoicesByIds(admin, [claimed.xero_invoice_id])).get(claimed.xero_invoice_id)
          if (snap && (snap.amountPaidCents > 0 || snap.amountCreditedCents > 0 || snap.status === 'PAID')) {
            await flagForReview(admin, claimed, 'A new top-up receipt replaced this one, but Xero already shows a payment on the old invoice. Review both.', true)
            continue
          }
          if (snap && snap.status !== 'VOIDED' && snap.status !== 'DELETED') await voidInvoice(admin, claimed.xero_invoice_id)
          await updateLink(admin, claimed.id, { sync_status: 'voided', xero_status: 'VOIDED', approval_state: 'closed', review_reason: 'Replaced by a newer top-up receipt.' })
        } else {
          await updateLink(admin, claimed.id, { sync_status: 'cancelled', approval_state: 'closed', review_reason: 'Replaced by a newer top-up receipt.' })
        }
      } catch (err) {
        await updateLink(admin, claimed.id, { last_error: `Could not retire the replaced top-up invoice: ${errorText(err)}` })
      } finally {
        await admin.from('xero_payment_links').update({ lock_until: null }).eq('id', claimed.id)
      }
    }
  }

  const { data: inserted, error } = await admin
    .from('xero_payment_links')
    .insert({
      source_type: source.sourceType,
      source_id: source.sourceId,
      customer_id: payable.customerId ?? source.customerId,
      booking_id: payable.bookingId ?? source.bookingId,
      purchase_id: payable.purchaseId ?? source.purchaseId,
      submission_id: payable.pendingSubmissionId,
      reference: (payable.reference ?? '').slice(0, 255) || source.sourceId.slice(0, 8).toUpperCase(),
      description: payable.description.slice(0, 400),
      amount_cents: payable.expectedCents,
    })
    .select('*')
    .single()

  if (error) {
    if (error.code === '23505') return activeLinkFor(admin, source.sourceType, source.sourceId) // lost a race
    throw new Error(`Could not record the Xero payment link: ${error.message}`)
  }
  return inserted as XeroLink
}

// ─── Processing one link (under a lease) ─────────────────────────────────────

async function claimLink(admin: SupabaseClient, id: string): Promise<XeroLink | null> {
  const nowIso = new Date().toISOString()
  const { data } = await admin
    .from('xero_payment_links')
    .update({ lock_until: new Date(Date.now() + LOCK_SECONDS * 1000).toISOString() })
    .eq('id', id)
    .or(`lock_until.is.null,lock_until.lt."${nowIso}"`)
    .select('*')
    .maybeSingle()
  return (data as XeroLink | null) ?? null
}

async function createXeroInvoice(admin: SupabaseClient, link: XeroLink, settings: XeroSettings): Promise<XeroInvoiceSnapshot> {
  if (!link.customer_id) throw new Error('This payment has no customer.')
  const { data: profile } = await admin
    .from('profiles')
    .select('full_name, first_name, last_name, email, phone_country_code, phone_number')
    .eq('id', link.customer_id)
    .maybeSingle()

  const fullName =
    profile?.full_name?.trim() || `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim() || profile?.email || 'Customer'
  const contactId = await findOrCreateContact(admin, {
    customerId: link.customer_id,
    fullName,
    firstName: profile?.first_name ?? null,
    lastName: profile?.last_name ?? null,
    email: profile?.email ?? null,
    phone: profile?.phone_number ? `${profile?.phone_country_code ?? ''} ${profile.phone_number}`.trim() : null,
  })

  const today = todaySydneyDateKey()
  return createSalesInvoice(admin, {
    // Same key on every retry: Xero returns the first invoice instead of a duplicate.
    idempotencyKey: `oz-link-${link.id}`,
    contactId,
    reference: link.reference,
    description: `OZ Rent A Plane – ${link.description}`,
    amountCents: link.amount_cents,
    accountCode: settings.account_code,
    taxType: settings.tax_type,
    date: today,
    dueDate: addDays(today, settings.invoice_due_days),
  })
}

export type ProcessOutcome =
  | 'skipped'
  | 'locked'
  | 'created'
  | 'error'
  | 'auto_approved'
  | 'manual_approved'
  | 'needs_review'
  | 'voided'
  | 'waiting'
  | 'confirmed'

/**
 * Brings one link up to date. Safe to call any number of times, from any
 * process: a lease on the row makes concurrent calls skip, and every approval
 * claims the receipt while it is still 'pending_review'.
 */
export async function processLink(
  admin: SupabaseClient,
  linkId: string,
  /** force = an admin pressed "Retry now": try a flagged auto-approval again. */
  opts: { snapshot?: XeroInvoiceSnapshot | null; settings?: XeroSettings; force?: boolean } = {},
): Promise<ProcessOutcome> {
  const settings = opts.settings ?? (await getXeroSettings(admin))
  if (!settings.enabled) return 'skipped'

  const link = await claimLink(admin, linkId)
  if (!link) return 'locked'

  try {
    if (link.sync_status === 'voided' || link.sync_status === 'cancelled') return 'skipped'

    // Made under a different Xero organisation (e.g. the Demo Company used for
    // testing, before connecting the real one): never touch it in this one.
    if (link.tenant_id) {
      const { data: conn } = await admin.from('xero_connection').select('tenant_id').eq('id', 1).maybeSingle()
      if (conn?.tenant_id && conn.tenant_id !== link.tenant_id) {
        await updateLink(admin, link.id, {
          sync_status: 'cancelled',
          approval_state: link.approval_state === 'waiting' || link.approval_state === 'needs_review' ? 'closed' : link.approval_state,
          review_reason: 'From a previous Xero organisation. Not checked any more.',
        })
        return 'skipped'
      }
    }

    const payable = await getPayableState(admin, link.source_type, link.source_id)

    // 1. No Xero invoice yet → create it (unless there is nothing to collect).
    let snap = opts.snapshot ?? null
    if (!link.xero_invoice_id) {
      if (payable.status === 'cancelled') {
        await updateLink(admin, link.id, { sync_status: 'cancelled', approval_state: 'closed', review_reason: 'Cancelled on the website before a Xero invoice was needed.' })
        return 'voided'
      }
      try {
        snap = await createXeroInvoice(admin, link, settings)
      } catch (err) {
        const attempts = link.attempts + 1
        const notConnected = err instanceof XeroNotConnectedError
        const retryAfter = err instanceof XeroApiError ? err.retryAfterSeconds : null
        await updateLink(admin, link.id, {
          sync_status: 'error',
          attempts,
          last_error: errorText(err),
          next_attempt_at: notConnected ? new Date(Date.now() + 60 * 60_000).toISOString() : backoffIso(attempts, retryAfter),
        })
        if (notConnected) await markConnectionError(admin, errorText(err))
        return 'error'
      }
      if (snap.totalCents !== link.amount_cents) {
        // Should never happen (GST-inclusive single line). Never leave a wrong invoice open.
        await voidInvoice(admin, snap.invoiceId).catch(() => null)
        await updateLink(admin, link.id, {
          sync_status: 'error',
          attempts: link.attempts + 1,
          last_error: `Xero calculated ${aud(snap.totalCents)} instead of ${aud(link.amount_cents)}; the invoice was voided. Check the account code and tax rate settings.`,
          next_attempt_at: new Date(Date.now() + 6 * 60 * 60_000).toISOString(),
        })
        return 'error'
      }
      link.xero_invoice_id = snap.invoiceId
      link.xero_invoice_number = snap.invoiceNumber
      const { tenantId } = await getXeroSession(admin)
      await updateLink(admin, link.id, {
        tenant_id: tenantId,
        sync_status: 'created',
        xero_invoice_id: snap.invoiceId,
        xero_invoice_number: snap.invoiceNumber,
        xero_status: snap.status,
        attempts: 0,
        last_error: null,
      })
      link.sync_status = 'created'
    }

    // 2. Current Xero state.
    if (!snap) {
      snap = (await getInvoicesByIds(admin, [link.xero_invoice_id!])).get(link.xero_invoice_id!) ?? null
      if (!snap) {
        await updateLink(admin, link.id, { last_error: 'Invoice not found in Xero.', last_checked_at: new Date().toISOString() })
        return 'error'
      }
    }
    await updateLink(admin, link.id, {
      xero_status: snap.status,
      xero_amount_paid_cents: snap.amountPaidCents,
      xero_invoice_number: snap.invoiceNumber ?? link.xero_invoice_number,
      last_checked_at: new Date().toISOString(),
      last_error: null,
      ...(payable.pendingSubmissionId && payable.pendingSubmissionId !== link.submission_id
        ? { submission_id: payable.pendingSubmissionId }
        : {}),
    })

    return await decide(admin, link, snap, payable, settings, opts.force === true)
  } catch (err) {
    console.error('[xero] processing failed for link', link.id, err)
    await updateLink(admin, link.id, {
      attempts: link.attempts + 1,
      last_error: errorText(err),
      next_attempt_at: backoffIso(link.attempts + 1, err instanceof XeroApiError ? err.retryAfterSeconds : null),
    })
    if (err instanceof XeroNotConnectedError) await markConnectionError(admin, errorText(err))
    return 'error'
  } finally {
    await admin.from('xero_payment_links').update({ lock_until: null }).eq('id', linkId)
  }
}

async function decide(
  admin: SupabaseClient,
  link: XeroLink,
  snap: XeroInvoiceSnapshot,
  payable: PayableState,
  settings: XeroSettings,
  force: boolean,
): Promise<ProcessOutcome> {
  const nowIso = new Date().toISOString()
  // Closed (e.g. dismissed by an admin after handling it by hand): leave alone.
  if (link.approval_state === 'closed') return 'skipped'
  const approved = link.approval_state === 'auto_approved' || link.approval_state === 'manual_approved'
  const fullyPaid =
    snap.status === 'PAID' && snap.amountPaidCents === link.amount_cents && snap.amountCreditedCents === 0

  // ── Voided or deleted by someone in Xero ──
  if (snap.status === 'VOIDED' || snap.status === 'DELETED') {
    await updateLink(admin, link.id, { sync_status: 'voided' })
    if (!approved && payable.status === 'open') {
      await flagForReview(admin, link, 'The Xero invoice was voided in Xero. Approve or reject this payment on the website yourself.', true)
      return 'needs_review'
    }
    if (!approved) await updateLink(admin, link.id, { approval_state: 'closed' })
    return 'voided'
  }

  // ── Paid in full in Xero ──
  if (fullyPaid) {
    const firstSeenPaid = !link.xero_paid_at
    if (firstSeenPaid) await updateLink(admin, link.id, { xero_paid_at: snap.fullyPaidOn ?? nowIso })

    // Customer sent more than the invoice (Xero keeps the extra as an
    // overpayment on their contact). Looked up only when it can matter:
    // before an auto-approval, or once when an approved payment lands.
    const extraCents =
      link.xero_contact_id && (!approved || firstSeenPaid) && !force
        ? await getRecentOverpaymentCents(admin, link.xero_contact_id, overpaymentWindowStart(link.created_at))
        : null
    const overpaid = extraCents !== null && extraCents > 0

    if (approved) {
      if (overpaid && firstSeenPaid) {
        await updateLink(admin, link.id, {
          review_reason: `Customer overpaid: Xero holds ${aud(extraCents!)} extra as an overpayment. Refund it or keep it as credit in Xero.`,
        })
        await sendXeroAlert(admin, link, {
          subject: 'Customer overpaid a bank transfer',
          headline: 'Customer sent more than the invoice',
          message: `This payment is approved and Xero shows the invoice paid, but the customer also has ${aud(extraCents!)} extra held in Xero as an overpayment. Nothing was refunded automatically. Decide in Xero whether to refund it or keep it as credit.`,
        })
        return 'confirmed'
      }
      if (link.review_reason && !link.review_reason.startsWith('Customer overpaid')) await updateLink(admin, link.id, { review_reason: null })
      return 'confirmed'
    }
    if (payable.status === 'paid') {
      await updateLink(admin, link.id, { approval_state: 'manual_approved', approved_at: link.approved_at ?? nowIso, review_reason: null })
      return 'manual_approved'
    }
    if (payable.status === 'cancelled') {
      await flagForReview(
        admin,
        link,
        'Xero shows this transfer as PAID, but the payment was rejected or cancelled on the website. Check it and arrange a refund or re-approval.',
        true,
      )
      return 'needs_review'
    }
    if (payable.expectedCents !== link.amount_cents) {
      await flagForReview(
        admin,
        link,
        `Paid ${aud(link.amount_cents)} in Xero, but the website now expects ${aud(payable.expectedCents)}. Review it manually.`,
        true,
      )
      return 'needs_review'
    }
    if (overpaid) {
      await flagForReview(
        admin,
        link,
        `Customer overpaid: the invoice is paid and Xero holds ${aud(extraCents!)} extra as an overpayment. Approve it (Retry now or on the website), then refund or keep the extra as credit in Xero.`,
        true,
      )
      return 'needs_review'
    }
    if (!payable.pendingSubmissionId) {
      await updateLink(admin, link.id, { approval_state: 'waiting', review_reason: "Paid in Xero — waiting for the customer's receipt." })
      return 'waiting'
    }
    if (payable.holdReason) {
      await updateLink(admin, link.id, { approval_state: 'waiting', review_reason: payable.holdReason })
      return 'waiting'
    }
    if (!settings.auto_approve) {
      await updateLink(admin, link.id, { approval_state: 'waiting', review_reason: 'Paid in Xero — ready for you to approve (auto-approve is off).' })
      return 'waiting'
    }
    // A failed auto-approval is not retried on every sync, only on "Retry now".
    if (link.approval_state === 'needs_review' && !force) return 'needs_review'

    try {
      await approvePayableViaXero(admin, link, payable.pendingSubmissionId)
      await updateLink(admin, link.id, {
        approval_state: 'auto_approved',
        approved_at: nowIso,
        review_reason: null,
        submission_id: payable.pendingSubmissionId,
      })
      return 'auto_approved'
    } catch (err) {
      const message = errorText(err)
      // An admin approved it a moment ago: record that instead of an error.
      const after = await getPayableState(admin, link.source_type, link.source_id)
      if (after.status === 'paid') {
        await updateLink(admin, link.id, { approval_state: 'manual_approved', approved_at: nowIso, review_reason: null })
        return 'manual_approved'
      }
      await flagForReview(admin, link, `Paid in Xero, but automatic approval failed: ${message}`, true)
      return 'needs_review'
    }
  }

  // ── Not (fully) paid in Xero ──
  if (link.xero_paid_at && approved && !link.alerted_reversal_at) {
    await updateLink(admin, link.id, {
      alerted_reversal_at: nowIso,
      review_reason: 'The payment was removed from this invoice in Xero after it was approved.',
    })
    await sendXeroAlert(admin, link, {
      subject: 'Payment removed in Xero after approval',
      headline: 'A Xero payment was removed after approval',
      message:
        'This payment was approved on the website, but its payment has since been removed from the invoice in Xero (un-reconciled or deleted). The package / booking was NOT changed. Please check the bank account and decide what to do.',
    })
    return 'needs_review'
  }

  const partPaid = snap.amountPaidCents > 0 || snap.amountCreditedCents > 0
  if (partPaid && !approved) {
    await flagForReview(
      admin,
      link,
      `Part-paid in Xero (${aud(snap.amountPaidCents + snap.amountCreditedCents)} of ${aud(link.amount_cents)}). Review it manually.`,
      true,
    )
    return 'needs_review'
  }

  if (payable.status === 'cancelled' && !partPaid) {
    await voidInvoice(admin, link.xero_invoice_id!)
    await updateLink(admin, link.id, {
      sync_status: 'voided',
      xero_status: 'VOIDED',
      approval_state: approved ? link.approval_state : 'closed',
      review_reason: 'Voided in Xero: the payment was rejected or cancelled on the website.',
    })
    return 'voided'
  }

  if (payable.status === 'paid' && !approved) {
    await updateLink(admin, link.id, { approval_state: 'manual_approved', approved_at: nowIso, review_reason: null })
    link.approval_state = 'manual_approved'
    link.approved_at = nowIso
  }

  if (link.approval_state === 'manual_approved' && link.approved_at && !link.alerted_unpaid_at) {
    const waited = businessDaysBetween(link.approved_at, new Date())
    if (waited >= settings.unpaid_alert_business_days) {
      // Approved by hand while Xero shows only part of the money (the admin
      // accepted a short payment, or the rest has not been reconciled yet).
      const receivedCents = snap.amountPaidCents + snap.amountCreditedCents
      const owing = aud(Math.max(link.amount_cents - receivedCents, 0))
      await updateLink(admin, link.id, {
        alerted_unpaid_at: nowIso,
        review_reason: partPaid
          ? `Approved ${waited} business days ago, but Xero shows only ${aud(receivedCents)} of ${aud(link.amount_cents)} paid (${owing} still open in Xero).`
          : `Approved ${waited} business days ago, but no matching payment has been reconciled in Xero yet.`,
      })
      await sendXeroAlert(admin, link, partPaid
        ? {
            subject: 'Approved bank transfer is short in Xero',
            headline: 'Approved payment is only part-paid in Xero',
            message: `This bank transfer was approved on the website ${waited} business days ago, but Xero shows only ${aud(receivedCents)} of ${aud(link.amount_cents)} paid. ${owing} is still open on the Xero invoice. Either collect it from the customer, or clear it in Xero (for example with a credit note) if you accepted the short payment. Nothing was changed on the website.`,
          }
        : {
            subject: 'Approved bank transfer not found in Xero',
            headline: 'Approved payment not found in Xero',
            message: `This bank transfer was approved on the website ${waited} business days ago, but Xero has no payment against its invoice yet. Check the bank account: the receipt may have been wrong, or the payment may still need reconciling in Xero.`,
          })
    }
    return 'manual_approved'
  }

  if (payable.status === 'open' && payable.expectedCents !== link.amount_cents && !approved) {
    // The amount owed changed before anything was paid: replace the invoice.
    await voidInvoice(admin, link.xero_invoice_id!)
    await updateLink(admin, link.id, {
      sync_status: 'voided',
      xero_status: 'VOIDED',
      approval_state: 'closed',
      review_reason: `Replaced: the amount owed changed to ${aud(payable.expectedCents)}.`,
    })
    const replacement = await ensureLink(
      admin,
      { sourceType: link.source_type, sourceId: link.source_id, customerId: link.customer_id, bookingId: link.booking_id, purchaseId: link.purchase_id },
      payable,
    )
    if (replacement) await admin.from('xero_payment_links').update({ next_attempt_at: nowIso }).eq('id', replacement.id)
    return 'voided'
  }

  if (link.approval_state === 'needs_review' && payable.status === 'paid') {
    await updateLink(admin, link.id, { approval_state: 'manual_approved', approved_at: link.approved_at ?? nowIso })
    return 'manual_approved'
  }
  return approved ? 'confirmed' : 'waiting'
}

// ─── Sweep: everything that needs attention ──────────────────────────────────

export type XeroSyncStats = Record<string, number | string | boolean>

export async function runXeroSync(
  admin: SupabaseClient,
  opts: { invoiceIds?: string[]; budgetMs?: number } = {},
): Promise<XeroSyncStats> {
  const started = Date.now()
  const budget = opts.budgetMs ?? 50_000
  const stats: XeroSyncStats = { created: 0, checked: 0, auto_approved: 0, needs_review: 0, voided: 0, errors: 0 }
  const count = (outcome: ProcessOutcome) => {
    if (outcome === 'created') stats.created = Number(stats.created) + 1
    if (outcome === 'auto_approved') stats.auto_approved = Number(stats.auto_approved) + 1
    if (outcome === 'needs_review') stats.needs_review = Number(stats.needs_review) + 1
    if (outcome === 'voided') stats.voided = Number(stats.voided) + 1
    if (outcome === 'error') stats.errors = Number(stats.errors) + 1
  }

  if (!(await isXeroActive(admin))) return { ...stats, skipped: true }
  const settings = await getXeroSettings(admin)

  // 1. Links whose Xero invoice still has to be created (new or retrying).
  const { data: toCreate } = await admin
    .from('xero_payment_links')
    .select('id')
    .in('sync_status', ['pending', 'error'])
    .lte('next_attempt_at', new Date().toISOString())
    .order('next_attempt_at', { ascending: true })
    .limit(25)
  for (const row of toCreate ?? []) {
    if (Date.now() - started > budget) break
    const outcome = await processLink(admin, row.id, { settings })
    count(outcome === 'waiting' || outcome === 'confirmed' ? 'created' : outcome)
  }

  // 2. Links with a Xero invoice that still matter: not yet settled both
  //    sides, or recently approved (to catch a payment being removed).
  let query = admin
    .from('xero_payment_links')
    .select('id, xero_invoice_id')
    .eq('sync_status', 'created')
    .neq('approval_state', 'closed')
    .not('xero_invoice_id', 'is', null)
  if (opts.invoiceIds && opts.invoiceIds.length > 0) {
    query = query.in('xero_invoice_id', opts.invoiceIds.slice(0, 100))
  } else {
    const recent = new Date(Date.now() - 21 * 86_400_000).toISOString()
    const horizon = new Date(Date.now() - 120 * 86_400_000).toISOString()
    query = query
      .gt('created_at', horizon)
      .or(`approval_state.in.(waiting,needs_review),xero_paid_at.is.null,approved_at.gt."${recent}"`)
  }
  const { data: toCheck } = await query.order('last_checked_at', { ascending: true, nullsFirst: true }).limit(MAX_LINKS_PER_SWEEP)

  const rows = (toCheck ?? []).filter((r) => r.xero_invoice_id)
  if (rows.length > 0) {
    let snapshots: Map<string, XeroInvoiceSnapshot>
    try {
      snapshots = await getInvoicesByIds(admin, rows.map((r) => r.xero_invoice_id as string))
    } catch (err) {
      console.error('[xero] sync could not read invoices:', errorText(err))
      if (err instanceof XeroNotConnectedError) await markConnectionError(admin, errorText(err))
      return { ...stats, errors: Number(stats.errors) + 1, error: errorText(err) }
    }
    for (const row of rows) {
      if (Date.now() - started > budget) break
      const snap = snapshots.get(row.xero_invoice_id as string)
      if (!snap) continue
      stats.checked = Number(stats.checked) + 1
      count(await processLink(admin, row.id, { snapshot: snap, settings }))
    }
  }

  if (rows.length === 0) await keepConnectionAlive(admin)

  await admin.from('xero_connection').update({ last_sync_at: new Date().toISOString() }).eq('id', 1)
  return stats
}

/**
 * Xero drops a connection whose refresh token goes unused for 60 days. In a
 * quiet spell (no bank transfers to check) refresh it about once a week so
 * the admin never has to reconnect. Never throws.
 */
async function keepConnectionAlive(admin: SupabaseClient) {
  try {
    const { data } = await admin.from('xero_connection').select('status, access_expires_at').eq('id', 1).maybeSingle()
    if (data?.status !== 'connected') return
    const weekAgo = Date.now() - 7 * 86_400_000
    if (data.access_expires_at && new Date(data.access_expires_at).getTime() > weekAgo) return
    await getXeroSession(admin)
  } catch (err) {
    console.warn('[xero] keep-alive refresh failed (non-fatal):', errorText(err))
  }
}
