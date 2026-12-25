import 'server-only'

import { createHash, randomInt } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sendEmail } from '@/lib/email/send-email'
import {
  blockTimePurchaseConfirmedEmail,
  adminBlockTimePurchaseConfirmedEmail,
  blockTimeTopupConfirmedEmail,
  adminBlockTimeTopupConfirmedEmail,
} from '@/lib/email/templates/block-time'
import { getCampaignTitle } from '@/lib/promotions'
import { requestPdfGeneration } from '@/lib/invoices/request-pdf'
import { emitBlockTimeUpdated, emitBookingChanged, emitClearanceUpdated, emitOpsChanged, emitPaymentUpdated } from '@/lib/realtime/emit'

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'devjamaviation@gmail.com'

// ─── Unique payment references ───────────────────────────────────────────────
// "OZ-" (package) or "TU-" (top-up) + name (letters, max 8) + "-" + a 6-character
// code, e.g. "OZ-JOHNSMIT-7K3QXP". At most 18 characters (the common bank
// reference limit). The code avoids look-alike characters (0/O, 1/I/L) so it
// is easy to type into a banking app. Every new reference is checked against
// all references already stored; package references are also protected by a
// unique index (migration 134).

const REFERENCE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

function referenceNamePart(fullName: string | null | undefined): string {
  const letters = (fullName ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z]/g, '')
    .toUpperCase()
    .slice(0, 8)
  return letters.length >= 2 ? letters : 'PILOT'
}

function codeFromBytes(bytes: Buffer, length = 6): string {
  let out = ''
  for (let i = 0; i < length; i++) out += REFERENCE_ALPHABET[bytes[i] % REFERENCE_ALPHABET.length]
  return out
}

/** Is this reference already used by any block time purchase or receipt? */
export async function blockTimeReferenceInUse(admin: SupabaseClient, reference: string): Promise<boolean> {
  const [{ data: onPurchase, error: purchaseErr }, { data: onReceipt }] = await Promise.all([
    admin.from('pilot_block_time_purchases').select('id').eq('payment_reference', reference).limit(1).maybeSingle(),
    admin.from('block_time_bank_transfer_submissions').select('id').eq('reference', reference).limit(1).maybeSingle(),
  ])
  // 42703 = column missing (migration 134 not run yet): only receipts can be checked.
  if (purchaseErr && purchaseErr.code !== '42703') throw new Error(purchaseErr.message)
  return Boolean(onPurchase || onReceipt)
}

/** A new, never-used package reference ("OZ-NAME-XXXXXX"). */
export async function newBlockTimePurchaseReference(admin: SupabaseClient, fullName: string | null | undefined): Promise<string> {
  const name = referenceNamePart(fullName)
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = Array.from({ length: 6 }, () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)]).join('')
    const ref = `OZ-${name}-${code}`
    if (!(await blockTimeReferenceInUse(admin, ref))) return ref
  }
  throw new Error('Could not create a unique payment reference. Please try again.')
}

/**
 * The top-up reference for a package's next top-up ("TU-NAME-XXXXXX"). Stable:
 * the same value on every page load until that top-up's receipt is in, so the
 * customer can transfer first and upload later. When the admin asked for a new
 * receipt, the earlier reference is kept (the money was sent with it).
 */
export async function blockTimeTopupReferenceFor(
  admin: SupabaseClient,
  purchaseId: string,
  fullName: string | null | undefined,
): Promise<string> {
  const { data: topups } = await admin
    .from('block_time_bank_transfer_submissions')
    .select('id, status, reference')
    .eq('purchase_id', purchaseId)
    .eq('kind', 'topup')
    .order('submitted_at', { ascending: false })
  const list = topups ?? []
  if (list[0]?.status === 'resubmission_requested' && list[0].reference) return list[0].reference as string

  const name = referenceNamePart(fullName)
  for (let salt = 0; salt < 20; salt++) {
    const digest = createHash('sha256').update(`topup:${purchaseId}:${list.length}:${salt}`).digest()
    const ref = `TU-${name}-${codeFromBytes(digest)}`
    if (!(await blockTimeReferenceInUse(admin, ref))) return ref
  }
  throw new Error('Could not create a unique top-up reference. Please try again.')
}

/** The reference shown for a package: the stored one, or (older purchases) the original formula. */
export function blockTimePurchaseReference(
  purchase: { id: string; purchased_at?: string | Date | null; payment_reference?: string | null },
  fullName: string | null | undefined,
): string {
  return purchase.payment_reference || blockTimeTransferReference(fullName, purchase.id, purchase.purchased_at)
}

/**
 * Payment reference the customer puts on the transfer:
 *   "OZ-" + name (letters, max 8) + "-" + DDHHmm of the reservation (Sydney time)
 * e.g. "OZ-JOHNSMIT-231934". The time stamp keeps it unique per purchase and it
 * stays within 18 characters, the common bank description limit. Falls back to
 * the purchase id when the customer has no usable name.
 */
export function blockTimeTransferReference(
  fullName: string | null | undefined,
  purchaseId: string,
  purchasedAt?: string | Date | null,
): string {
  const namePart = (fullName ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z]/g, '')
    .toUpperCase()
    .slice(0, 8)

  let stamp = ''
  if (purchasedAt) {
    const parts = new Intl.DateTimeFormat('en-AU', {
      timeZone: 'Australia/Sydney',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(purchasedAt))
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
    stamp = `${get('day')}${get('hour')}${get('minute')}`
  }
  if (!stamp) stamp = purchaseId.replace(/-/g, '').slice(0, 6).toUpperCase()

  if (namePart.length >= 2) return `OZ-${namePart}-${stamp}`
  return `OZ-${purchaseId.replace(/-/g, '').slice(0, 8).toUpperCase()}`
}

/**
 * Payment reference for a block time TOP-UP bank transfer:
 *   "TU-" + name (letters, max 8) + "-" + DDHHmm (Sydney time)
 * e.g. "TU-JOHNSMIT-051430" — 18 characters max, distinct from the "OZ-"
 * package reference so the team can tell the two apart in the bank feed.
 */
export function blockTimeTopupTransferReference(
  fullName: string | null | undefined,
  at: string | Date = new Date(),
): string {
  const namePart = (fullName ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z]/g, '')
    .toUpperCase()
    .slice(0, 8)
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Sydney',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const stamp = `${get('day')}${get('hour')}${get('minute')}`
  return `TU-${namePart.length >= 2 ? namePart : 'PILOT'}-${stamp}`
}

function roundToCents(value: number) {
  return Math.round(value * 100) / 100
}

/**
 * GST-inclusive total -> { subtotal, gstAmount, total } that satisfies the
 * invoices table checks (gst_amount = ROUND(subtotal / 10, 2) and
 * total = subtotal + gst_amount). Mirrors block_time_gst_parts (migration 104):
 * the naive total/1.1 split breaks the check for some totals (e.g. $500.00).
 */
export function gstPartsForTotal(totalAmount: number): { subtotal: number; gstAmount: number; total: number } {
  const totalCents = Math.round(totalAmount * 100)
  const baseCents = Math.round(totalCents / 1.1)
  for (let delta = -2; delta <= 2; delta++) {
    const subCents = baseCents + delta
    const gstCents = Math.round(subCents / 10)
    if (subCents + gstCents === totalCents) {
      return { subtotal: subCents / 100, gstAmount: gstCents / 100, total: totalCents / 100 }
    }
  }
  const gstCents = Math.round(baseCents / 10)
  return { subtotal: baseCents / 100, gstAmount: gstCents / 100, total: (baseCents + gstCents) / 100 }
}

function one<T>(value: T | T[] | null | undefined): T | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null
}

/**
 * Approves a pending block time bank-transfer submission and activates the
 * package. Mirrors what the Stripe webhook does for card payments:
 * purchase -> active, paid invoice (+ line items), promotion bonus / free
 * checkout, PDF, emails and in-app notification.
 *
 * `admin` must be a service-role client. Throws a user-facing Error on any
 * problem; in that case the submission and purchase are put back as they were.
 */
export async function approveBlockTimeBankTransfer(
  admin: SupabaseClient,
  submissionId: string,
  /** null = approved automatically (payment confirmed in Xero). */
  adminUserId: string | null,
) {
  // 1. Claim the submission. Only one reviewer can win this.
  const { data: claimed, error: claimErr } = await admin
    .from('block_time_bank_transfer_submissions')
    .update({
      status: 'approved',
      reviewed_by: adminUserId,
      reviewed_at: new Date().toISOString(),
      admin_note: null,
    })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
    // Top-up receipts are approved by approveBlockTimeTopupBankTransfer.
    .neq('kind', 'topup')
    .select('id, purchase_id, customer_id, reference, promotion_id, promo_bonus_hours, promo_free_checkout')
    .maybeSingle()

  if (claimErr) throw new Error(claimErr.message || 'Failed to approve the submission.')
  if (!claimed) throw new Error('This receipt is no longer pending review.')

  const revertSubmission = async () => {
    await admin
      .from('block_time_bank_transfer_submissions')
      .update({ status: 'pending_review', reviewed_by: null, reviewed_at: null })
      .eq('id', submissionId)
  }

  try {
    const { data: purchase, error: purchaseErr } = await admin
      .from('pilot_block_time_purchases')
      .select(`
        id, user_id, package_id, status, hours_purchased, rate_per_hour, amount_paid,
        package:block_time_packages ( id, name, hours, rate_per_hour, validity_days )
      `)
      .eq('id', claimed.purchase_id)
      .single()

    if (purchaseErr || !purchase) throw new Error('Purchase not found.')
    if (purchase.status !== 'pending') {
      throw new Error(`This purchase is ${purchase.status}, not pending, so it cannot be activated.`)
    }

    const { data: alreadyActive } = await admin
      .from('pilot_block_time_purchases')
      .select('id')
      .eq('user_id', purchase.user_id)
      .eq('status', 'active')
      .limit(1)
      .maybeSingle()

    if (alreadyActive) {
      throw new Error(
        'This customer already has an active block time package. A customer can only hold one active package — resolve that first (top-up or refund), then approve.',
      )
    }

    const packageRow = one(purchase.package as any) as
      | { name: string; validity_days: number }
      | null
    const packageName = packageRow?.name ?? 'Block Time'
    const packageHours = Number(purchase.hours_purchased)
    const ratePerHour = Number(purchase.rate_per_hour)
    const validityDays = Number(packageRow?.validity_days ?? 0)
    const amountPaid = Number(purchase.amount_paid)

    // 2. Re-validate the promotion terms that were locked at submission time.
    let promoBonusHours = 0
    let promoFreeCheckout = false
    let promotionId: string | null = null
    if (claimed.promotion_id) {
      const { data: rule } = await admin
        .from('promotion_package_rules')
        .select('bonus_hours, includes_free_checkout')
        .eq('promotion_id', claimed.promotion_id)
        .eq('package_id', purchase.package_id)
        .maybeSingle()
      if (rule) {
        const lockedBonus = Number(claimed.promo_bonus_hours ?? 0)
        promoBonusHours = Number.isFinite(lockedBonus) ? Math.min(Math.max(lockedBonus, 0), 50) : 0
        promoFreeCheckout = claimed.promo_free_checkout === true && rule.includes_free_checkout === true
        if (promoBonusHours > 0 || promoFreeCheckout) promotionId = claimed.promotion_id
        else promoBonusHours = 0
      }
    }
    const creditedHours = packageHours + promoBonusHours

    const { subtotal, gstAmount, total } = gstPartsForTotal(roundToCents(amountPaid))
    const activatedAt = new Date()
    const activationExpiry = new Date(activatedAt.getTime() + validityDays * 24 * 60 * 60 * 1000).toISOString()

    // 3. Activate the purchase (guarded on status so a double click is harmless).
    const { data: activated, error: activateErr } = await admin
      .from('pilot_block_time_purchases')
      .update({
        status: 'active',
        activated_at: activatedAt.toISOString(),
        expires_at: activationExpiry,
        hours_remaining: creditedHours,
        // bonus_hours must be written with hours_remaining (DB check, migration 121).
        bonus_hours: promoBonusHours,
        promotion_id: promotionId,
        payment_method: 'bank_transfer',
      })
      .eq('id', purchase.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()

    if (activateErr || !activated) {
      throw new Error(activateErr?.message || 'Failed to activate the package.')
    }

    const revertPurchase = async () => {
      await admin
        .from('pilot_block_time_purchases')
        .update({
          status: 'pending',
          activated_at: null,
          hours_remaining: packageHours,
          bonus_hours: 0,
          promotion_id: null,
        })
        .eq('id', purchase.id)
    }

    const saleName = promotionId ? ((await getCampaignTitle(admin, promotionId)) ?? 'Offer') : null

    // 4. Paid invoice + line items (idempotent if an invoice already exists).
    let invoice: { id: string; invoice_number: string } | null = null
    let createdInvoice = false
    try {
      const { data: existingInvoice } = await admin
        .from('invoices')
        .select('id, invoice_number')
        .eq('block_time_purchase_id', purchase.id)
        .eq('type', 'block_time_purchase')
        .maybeSingle()

      if (existingInvoice) {
        invoice = existingInvoice
        await admin
          .from('invoices')
          .update({
            status: 'paid',
            payment_method: 'bank_transfer',
            bank_transfer_reference: claimed.reference,
            bank_transfer_confirmed_at: activatedAt.toISOString(),
            bank_transfer_confirmed_by: adminUserId,
            paid_at: activatedAt.toISOString(),
          })
          .eq('id', existingInvoice.id)
      } else {
        const { data: inserted, error: invoiceErr } = await admin
          .from('invoices')
          .insert({
            type: 'block_time_purchase',
            user_id: purchase.user_id,
            block_time_purchase_id: purchase.id,
            subtotal,
            gst_amount: gstAmount,
            total,
            status: 'paid',
            payment_method: 'bank_transfer',
            bank_transfer_reference: claimed.reference,
            bank_transfer_confirmed_at: activatedAt.toISOString(),
            bank_transfer_confirmed_by: adminUserId,
            paid_at: activatedAt.toISOString(),
          })
          .select('id, invoice_number')
          .single()

        if (invoiceErr || !inserted) throw new Error(invoiceErr?.message || 'Failed to create the invoice.')
        invoice = inserted
        createdInvoice = true

        const campaignName = saleName ?? 'Offer'
        const lines: Record<string, unknown>[] = [
          {
            invoice_id: inserted.id,
            type: 'block_time_hours',
            description: saleName ? `${packageName} Block Time purchase (${saleName})` : `${packageName} Block Time purchase (normal package)`,
            quantity: packageHours,
            unit_price: ratePerHour,
            amount: amountPaid,
            display_order: 1,
          },
        ]
        if (promoBonusHours > 0) {
          lines.push({
            invoice_id: inserted.id,
            type: 'block_time_hours',
            description: `${campaignName} bonus hours (free)`,
            quantity: promoBonusHours,
            unit_price: 0,
            amount: 0,
            display_order: 2,
          })
        }
        if (promoFreeCheckout) {
          lines.push({
            invoice_id: inserted.id,
            type: 'block_time_hours',
            description: `${campaignName} free checkout flight (included)`,
            quantity: 1,
            unit_price: 0,
            amount: 0,
            display_order: 3,
          })
        }
        const { error: lineErr } = await admin.from('invoice_line_items').insert(lines)
        if (lineErr) throw new Error(lineErr.message || 'Failed to create invoice line items.')
      }
    } catch (invoiceFailure) {
      if (invoice && createdInvoice) {
        await admin.from('invoice_line_items').delete().eq('invoice_id', invoice.id)
        await admin.from('invoices').delete().eq('id', invoice.id)
      }
      await revertPurchase()
      throw invoiceFailure
    }

    // ── Everything below is best-effort: the package is already active. ──

    let applied: { out_applied_booking_id: string | null } | null = null
    if (promotionId) {
      const { data: promoData, error: promoErr } = await admin.rpc('record_block_time_promotion', {
        p_purchase_id: purchase.id,
        p_promotion_id: promotionId,
        p_bonus_hours: promoBonusHours,
        p_free_checkout: promoFreeCheckout,
      })
      if (promoErr) {
        console.error('[block-time-bank-transfer] record_block_time_promotion failed', promoErr)
      } else {
        applied = (Array.isArray(promoData) ? promoData[0] : promoData) ?? null
      }
    }

    try {
      const { data: profile } = await admin
        .from('profiles')
        .select('full_name, first_name, last_name, phone_country_code, phone_number, email, pilot_arn')
        .eq('id', purchase.user_id)
        .single()

      let pdfResult: Awaited<ReturnType<typeof requestPdfGeneration>> = null
      try {
        pdfResult = await requestPdfGeneration({
          type: 'block_time_purchase',
          invoiceId: invoice!.id,
          invoiceNumber: invoice!.invoice_number,
          userId: purchase.user_id,
          createdAt: activatedAt.toISOString(),
          packageName,
          packageHours,
          ratePerHour,
          validityDays,
          amountPaid,
          subtotal,
          gstAmount,
          total,
          saleName,
          bonusHours: promoBonusHours,
          freeCheckout: promoFreeCheckout,
          customerProfile: profile ?? null,
        })
      } catch (pdfErr: any) {
        console.warn('[block-time-bank-transfer] PDF generation failed (non-fatal)', pdfErr?.message)
      }

      const expiryLabel = new Date(activationExpiry).toLocaleDateString('en-AU', {
        timeZone: 'Australia/Sydney',
        dateStyle: 'medium',
      })

      if (profile?.email) {
        const template = blockTimePurchaseConfirmedEmail({
          pilotFirstName: profile.first_name?.trim() || profile.full_name?.split(' ')[0]?.trim() || 'Pilot',
          packageName,
          packageHours,
          saleName,
          bonusHours: promoBonusHours,
          freeCheckout: promoFreeCheckout,
          currentBalance: creditedHours,
          ratePerHour,
          expiryDate: expiryLabel,
          validityDays,
          amountPaid,
          invoiceNumber: invoice!.invoice_number,
          pdfUrl: pdfResult?.pdfUrl ?? null,
        })
        await sendEmail({
          to: profile.email,
          subject: template.subject,
          html: template.html,
          eventType: 'block_time_purchase_confirmed',
          entityType: 'block_time_purchase',
          entityId: purchase.id,
          metadata: { invoiceId: invoice!.id, invoiceNumber: invoice!.invoice_number, paymentMethod: 'bank_transfer' },
          attachments: pdfResult ? [pdfResult.attachment] : undefined,
        }).catch((e) => console.error('[block-time-bank-transfer] customer email failed:', e))
      }

      if (ADMIN_EMAIL) {
        const customerName =
          profile?.full_name?.trim() || `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || 'Customer'
        const adminTemplate = adminBlockTimePurchaseConfirmedEmail({
          customerName,
          customerEmail: profile?.email || '—',
          customerPhone: profile?.phone_number
            ? `${profile?.phone_country_code || ''} ${profile.phone_number}`.trim()
            : null,
          pilotArn: profile?.pilot_arn || null,
          packageName,
          packageHours,
          saleName,
          bonusHours: promoBonusHours,
          freeCheckout: promoFreeCheckout,
          ratePerHour,
          expiryDate: expiryLabel,
          validityDays,
          amountPaid,
          invoiceNumber: invoice!.invoice_number,
          pdfUrl: pdfResult?.pdfUrl ?? null,
          userId: purchase.user_id,
        })
        await sendEmail({
          to: ADMIN_EMAIL,
          subject: adminTemplate.subject,
          html: adminTemplate.html,
          eventType: 'admin_block_time_purchase_confirmed',
          entityType: 'block_time_purchase',
          entityId: purchase.id,
          metadata: { userId: purchase.user_id, paymentMethod: 'bank_transfer', amountPaid },
          attachments: pdfResult ? [pdfResult.attachment] : undefined,
        }).catch((e) => console.error('[block-time-bank-transfer] admin email failed:', e))
      }

      await admin.from('verification_events').insert({
        user_id: purchase.user_id,
        actor_role: adminUserId ? 'admin' : 'system',
        event_type: 'approved',
        title: `${packageName} Block Time activated`,
        body:
          promoBonusHours > 0 || promoFreeCheckout
            ? `Your bank transfer was verified and your ${packageHours} hour Block Time package is active.${
                promoBonusHours > 0 ? ` Bonus: +${promoBonusHours} hour${promoBonusHours === 1 ? '' : 's'} (${creditedHours} hours in total).` : ''
              }${promoFreeCheckout ? ' Your free checkout flight is ready to use.' : ''}`
            : `Your bank transfer was verified and your ${packageHours} hour Block Time package is now active.`,
        is_read: false,
        email_status: 'skipped',
      })
    } catch (notifyErr: any) {
      console.warn('[block-time-bank-transfer] post-approval notifications failed (non-fatal)', notifyErr?.message)
    }

    void emitBlockTimeUpdated(purchase.user_id)
    void emitPaymentUpdated({ userId: purchase.user_id, invoiceId: invoice!.id })
    void emitOpsChanged()
    if (applied?.out_applied_booking_id) {
      void emitBookingChanged({ bookingId: applied.out_applied_booking_id, userId: purchase.user_id })
      void emitClearanceUpdated(purchase.user_id)
    }

    return { purchaseId: purchase.id as string, userId: purchase.user_id as string }
  } catch (error) {
    await revertSubmission()
    throw error
  }
}

/**
 * Approves a pending block time TOP-UP bank-transfer submission
 * (kind = 'topup', migration 125). Mirrors the Stripe top-up webhook:
 * hours added at the purchase's locked rate, expiry extended, paid
 * 'block_time_topup' invoice + line item, PDF, emails, notification.
 *
 * The hours are applied by apply_block_time_topup() with
 * 'bank_transfer:<submission id>' as its idempotency key, so approving twice
 * can never add the hours twice. `admin` must be a service-role client.
 */
export async function approveBlockTimeTopupBankTransfer(
  admin: SupabaseClient,
  submissionId: string,
  /** null = approved automatically (payment confirmed in Xero). */
  adminUserId: string | null,
) {
  const { data: claimed, error: claimErr } = await admin
    .from('block_time_bank_transfer_submissions')
    .update({
      status: 'approved',
      reviewed_by: adminUserId,
      reviewed_at: new Date().toISOString(),
      admin_note: null,
    })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
    .eq('kind', 'topup')
    .select('id, purchase_id, customer_id, reference, topup_hours, topup_amount')
    .maybeSingle()

  if (claimErr) throw new Error(claimErr.message || 'Failed to approve the submission.')
  if (!claimed) throw new Error('This top-up receipt is no longer pending review.')

  const idempotencyKey = `bank_transfer:${claimed.id}`

  const { data: topupRows, error: topupErr } = await admin.rpc('apply_block_time_topup', {
    p_purchase_id: claimed.purchase_id,
    p_hours: Number(claimed.topup_hours),
    p_stripe_payment_intent_id: idempotencyKey,
  })

  if (topupErr || !topupRows?.[0]) {
    await admin
      .from('block_time_bank_transfer_submissions')
      .update({ status: 'pending_review', reviewed_by: null, reviewed_at: null })
      .eq('id', submissionId)
    throw new Error(topupErr?.message || 'The top-up could not be applied to the package.')
  }

  const topup = topupRows[0] as {
    out_topup_id: string
    out_already_applied: boolean
    out_user_id: string
    out_package_name: string
    out_hours_added: number
    out_amount_paid: number
    out_rate_per_hour: number
    out_validity_extension_days: number
    out_new_hours_remaining: number
    out_new_expires_at: string
  }

  // ── Everything below is best-effort: the hours are already on the package. ──
  const approvedAt = new Date().toISOString()
  const amountPaid = Number(topup.out_amount_paid)
  const amounts = gstPartsForTotal(amountPaid)
  let invoice: { id: string; invoice_number: string } | null = null

  try {
    const { data: topupRow } = await admin
      .from('block_time_topups')
      .select('invoice_id')
      .eq('id', topup.out_topup_id)
      .maybeSingle()

    if (topupRow?.invoice_id) {
      const { data: existing } = await admin
        .from('invoices')
        .select('id, invoice_number')
        .eq('id', topupRow.invoice_id)
        .maybeSingle()
      invoice = existing ?? null
    }

    if (!invoice) {
      const { data: inserted, error: invoiceErr } = await admin
        .from('invoices')
        .insert({
          type: 'block_time_topup',
          user_id: topup.out_user_id,
          block_time_purchase_id: claimed.purchase_id,
          subtotal: amounts.subtotal,
          gst_amount: amounts.gstAmount,
          total: amounts.total,
          status: 'paid',
          payment_method: 'bank_transfer',
          bank_transfer_reference: claimed.reference,
          bank_transfer_confirmed_at: approvedAt,
          bank_transfer_confirmed_by: adminUserId,
          paid_at: approvedAt,
        })
        .select('id, invoice_number')
        .single()
      if (invoiceErr || !inserted) throw new Error(invoiceErr?.message || 'Failed to create the top-up invoice.')
      invoice = inserted

      await admin.from('invoice_line_items').insert({
        invoice_id: inserted.id,
        type: 'block_time_hours',
        description: `${topup.out_package_name} Block Time top-up`,
        quantity: Number(topup.out_hours_added),
        unit_price: Number(topup.out_rate_per_hour),
        amount: amountPaid,
        display_order: 1,
      })

      await admin.from('block_time_topups').update({ invoice_id: inserted.id }).eq('id', topup.out_topup_id)
    }
  } catch (invoiceFailure: any) {
    console.error('[block-time-bank-transfer] top-up invoice creation failed (hours already added)', invoiceFailure?.message)
    await admin.from('verification_events').insert({
      user_id: topup.out_user_id,
      actor_role: 'system',
      event_type: 'message',
      title: 'Block time top-up applied but invoice missing — manual follow-up required',
      body: `Bank transfer top-up ${claimed.id} added ${topup.out_hours_added}h, but the tax invoice could not be created: ${invoiceFailure?.message ?? 'unknown error'}.`,
      is_read: false,
      email_status: 'pending',
    })
  }

  try {
    const { data: profile } = await admin
      .from('profiles')
      .select('full_name, first_name, last_name, phone_country_code, phone_number, email, pilot_arn')
      .eq('id', topup.out_user_id)
      .single()

    let pdfResult: Awaited<ReturnType<typeof requestPdfGeneration>> = null
    if (invoice) {
      pdfResult = await requestPdfGeneration({
        type: 'block_time_topup',
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoice_number,
        userId: topup.out_user_id,
        createdAt: approvedAt,
        packageName: topup.out_package_name,
        hoursAdded: Number(topup.out_hours_added),
        ratePerHour: Number(topup.out_rate_per_hour),
        amountPaid,
        subtotal: amounts.subtotal,
        gstAmount: amounts.gstAmount,
        total: amounts.total,
        newExpiresAt: topup.out_new_expires_at,
        customerProfile: profile ?? null,
      }).catch(() => null)
    }

    const expiryLabel = new Date(topup.out_new_expires_at).toLocaleDateString('en-AU', {
      timeZone: 'Australia/Sydney',
      dateStyle: 'medium',
    })

    if (profile?.email) {
      const template = blockTimeTopupConfirmedEmail({
        pilotFirstName: profile.first_name?.trim() || profile.full_name?.split(' ')[0]?.trim() || 'Pilot',
        packageName: topup.out_package_name,
        hoursAdded: Number(topup.out_hours_added),
        newBalance: Number(topup.out_new_hours_remaining),
        ratePerHour: Number(topup.out_rate_per_hour),
        newExpiresAt: expiryLabel,
        extensionDays: Number(topup.out_validity_extension_days),
        amountPaid,
        invoiceNumber: invoice?.invoice_number ?? null,
        pdfUrl: pdfResult?.pdfUrl ?? null,
      })
      await sendEmail({
        to: profile.email,
        subject: template.subject,
        html: template.html,
        eventType: 'block_time_topup_confirmed',
        entityType: 'block_time_purchase',
        entityId: claimed.purchase_id,
        metadata: { invoiceId: invoice?.id ?? null, paymentMethod: 'bank_transfer', hoursAdded: Number(topup.out_hours_added) },
        attachments: pdfResult ? [pdfResult.attachment] : undefined,
      }).catch((e) => console.error('[block-time-bank-transfer] top-up customer email failed:', e))
    }

    if (ADMIN_EMAIL) {
      const adminTemplate = adminBlockTimeTopupConfirmedEmail({
        customerName:
          profile?.full_name?.trim() || `${profile?.first_name || ''} ${profile?.last_name || ''}`.trim() || 'Customer',
        customerEmail: profile?.email || '—',
        customerPhone: profile?.phone_number ? `${profile?.phone_country_code || ''} ${profile.phone_number}`.trim() : null,
        pilotArn: profile?.pilot_arn || null,
        packageName: topup.out_package_name,
        hoursAdded: Number(topup.out_hours_added),
        newBalance: Number(topup.out_new_hours_remaining),
        ratePerHour: Number(topup.out_rate_per_hour),
        newExpiresAt: expiryLabel,
        extensionDays: Number(topup.out_validity_extension_days),
        amountPaid,
        invoiceNumber: invoice?.invoice_number ?? null,
        pdfUrl: pdfResult?.pdfUrl ?? null,
        userId: topup.out_user_id,
      })
      await sendEmail({
        to: ADMIN_EMAIL,
        subject: adminTemplate.subject,
        html: adminTemplate.html,
        eventType: 'admin_block_time_topup_confirmed',
        entityType: 'block_time_purchase',
        entityId: claimed.purchase_id,
        metadata: { userId: topup.out_user_id, paymentMethod: 'bank_transfer', amountPaid },
        attachments: pdfResult ? [pdfResult.attachment] : undefined,
      }).catch((e) => console.error('[block-time-bank-transfer] top-up admin email failed:', e))
    }

    await admin.from('verification_events').insert({
      user_id: topup.out_user_id,
      actor_role: adminUserId ? 'admin' : 'system',
      event_type: 'approved',
      title: 'Block Time top-up added',
      body: `Your bank transfer was verified and ${Number(topup.out_hours_added)} hours were added to your ${topup.out_package_name} package. New balance: ${Number(topup.out_new_hours_remaining).toFixed(1)} hours, expires ${expiryLabel}.`,
      is_read: false,
      email_status: 'skipped',
    })
  } catch (notifyErr: any) {
    console.warn('[block-time-bank-transfer] top-up notifications failed (non-fatal)', notifyErr?.message)
  }

  void emitBlockTimeUpdated(topup.out_user_id)
  void emitPaymentUpdated({ userId: topup.out_user_id, invoiceId: invoice?.id })
  void emitOpsChanged()

  return { purchaseId: claimed.purchase_id as string, userId: topup.out_user_id }
}
