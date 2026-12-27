'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/send-email'
import { getOutstandingOverageInvoices, overageGateMessage } from '@/lib/payments/block-time-overage'
import { canPurchaseBlockTime, getLivePromotion, getPackagePromo } from '@/lib/promotions'
import {
  approveBlockTimeBankTransfer,
  approveBlockTimeTopupBankTransfer,
  blockTimePurchaseReference,
  blockTimeTopupReferenceFor,
  blockTimeTransferReference,
  newBlockTimePurchaseReference,
} from '@/lib/payments/block-time-bank-transfer'
import { validateBlockTimeTopupHours } from '@/lib/payments/block-time-topup'
import { PAYMENT_CONFIG } from '@/lib/payments/config'
import {
  adminBlockTimeBankTransferUploadedEmail,
  blockTimeBankTransferReceivedEmail,
  blockTimeBankTransferRejectedEmail,
  blockTimeBankTransferResubmitEmail,
} from '@/lib/email/templates/block-time-bank-transfer'
import { emitBlockTimeUpdated, emitOpsChanged, emitPaymentUpdated } from '@/lib/realtime/emit'
import { markXeroLinkManuallyApproved, notifyXeroPayableChanged, registerXeroInvoiceForSubmission } from '@/lib/xero/hooks'
import { isXeroAutoConfirmOn } from '@/lib/xero/sync'

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'devjamaviation@gmail.com'
const VALID_RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
const MAX_RECEIPT_BYTES = 5 * 1024 * 1024

function one<T>(value: T | T[] | null | undefined): T | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null
}

function aud(value: number) {
  return `$${Number(value).toFixed(2)} AUD`
}

async function requireUser() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user) throw new Error('Unauthorized')
  return { supabase, user }
}

async function requireAdmin() {
  const { supabase, user } = await requireUser()
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (!profile || profile.role !== 'admin') throw new Error('Forbidden')
  return { supabase, adminId: user.id }
}

function revalidateBlockTimePages(purchaseId: string) {
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/pricing')
  revalidatePath('/dashboard/purchases')
  revalidatePath(`/dashboard/purchases/${purchaseId}/bank-transfer`)
  revalidatePath('/admin')
  revalidatePath('/admin/block-time-purchases')
  revalidatePath(`/admin/block-time-purchases/${purchaseId}`)
}

// ─── Customer: reserve a package to pay by bank transfer ─────────────────────

export async function createBlockTimeBankTransferPurchase(packageId: string) {
  const { supabase, user } = await requireUser()

  const outstandingOverage = await getOutstandingOverageInvoices(supabase, user.id)
  if (outstandingOverage.length > 0) throw new Error(overageGateMessage(outstandingOverage))

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('id, account_status, pilot_clearance_status')
    .eq('id', user.id)
    .single()
  if (profileErr || !profile) throw new Error('Profile not found.')

  const livePromotion = await getLivePromotion(supabase)
  if (
    !canPurchaseBlockTime({
      accountStatus: profile.account_status,
      pilotClearanceStatus: profile.pilot_clearance_status,
      promotion: livePromotion,
    })
  ) {
    throw new Error(
      profile.account_status && profile.account_status !== 'active'
        ? 'Your account cannot purchase block time right now. Please contact OZ Rent A Plane.'
        : 'Block time can be purchased once your checkout is cleared.',
    )
  }

  const { data: activePurchase } = await supabase
    .from('pilot_block_time_purchases')
    .select('id')
    .eq('user_id', user.id)
    .eq('status', 'active')
    .limit(1)
    .maybeSingle()
  if (activePurchase) {
    throw new Error('You already have an active block time package. Please top it up instead.')
  }

  const { data: pkg, error: pkgErr } = await supabase
    .from('block_time_packages')
    .select('id, name, hours, rate_per_hour, total_price, is_active')
    .eq('id', packageId)
    .eq('is_active', true)
    .single()
  if (pkgErr || !pkg) throw new Error('Selected package is not available.')

  // Existing reservations: keep any that already has a receipt on file (never
  // lose a payment trail); reuse a same-package one; drop the rest.
  const { data: pending } = await supabase
    .from('pilot_block_time_purchases')
    .select('id, package_id')
    .eq('user_id', user.id)
    .eq('status', 'pending')

  let reuseId: string | null = null
  if (pending && pending.length > 0) {
    const { data: withReceipts } = await supabase
      .from('block_time_bank_transfer_submissions')
      .select('purchase_id, status')
      .in('purchase_id', pending.map((p) => p.id))

    const hasReceipt = new Set((withReceipts ?? []).map((s) => s.purchase_id))
    const underReview = new Set(
      (withReceipts ?? []).filter((s) => s.status === 'pending_review').map((s) => s.purchase_id),
    )

    const awaiting = pending.find((p) => underReview.has(p.id))
    if (awaiting) {
      redirect(`/dashboard/purchases/${awaiting.id}/bank-transfer`)
    }

    const sameKept = pending.find((p) => p.package_id === pkg.id && hasReceipt.has(p.id))
    const sameFresh = pending.find((p) => p.package_id === pkg.id)
    reuseId = (sameKept ?? sameFresh)?.id ?? null

    const dropIds = pending.filter((p) => p.id !== reuseId && !hasReceipt.has(p.id)).map((p) => p.id)
    if (dropIds.length > 0) {
      // Service role: customers have no write access to this table (migration 125).
      await createAdminClient()
        .from('pilot_block_time_purchases')
        .delete()
        .in('id', dropIds)
        .eq('user_id', user.id)
        .eq('status', 'pending')
    }
  }

  if (!reuseId) {
    // Service role: customers have no write access to this table (migration 125).
    // Every value below comes from the server-side package row, never the client.
    const admin = createAdminClient()
    const { data: nameRow } = await admin.from('profiles').select('full_name').eq('id', user.id).single()
    const baseRow = {
      user_id: user.id,
      package_id: pkg.id,
      hours_purchased: pkg.hours,
      hours_remaining: pkg.hours,
      rate_per_hour: pkg.rate_per_hour,
      amount_paid: pkg.total_price,
      status: 'pending',
      payment_method: 'bank_transfer',
      purchased_at: new Date().toISOString(),
      // Placeholder: replaced with now + validity when the admin approves.
      expires_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    }

    // A unique payment reference, stored on the purchase. The unique index
    // (migration 134) rejects a duplicate even under a race: then try again.
    let created: { id: string } | null = null
    let lastError: string | null = null
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      const payment_reference = await newBlockTimePurchaseReference(admin, nameRow?.full_name)
      const { data, error } = await admin
        .from('pilot_block_time_purchases')
        .insert({ ...baseRow, payment_reference })
        .select('id')
        .single()
      if (data) created = data
      else if (error?.code === '23505') continue
      else if (error?.code === '42703' || error?.code === 'PGRST204') {
        // Migration 134 not run yet: reserve without it (older reference format).
        const { data: legacy, error: legacyErr } = await admin.from('pilot_block_time_purchases').insert(baseRow).select('id').single()
        if (legacyErr || !legacy) throw new Error(legacyErr?.message ?? 'Failed to reserve the purchase.')
        created = legacy
      } else lastError = error?.message ?? 'Failed to reserve the purchase.'
      if (lastError) break
    }

    if (!created) throw new Error(lastError ?? 'Failed to reserve the purchase.')
    reuseId = created.id
  }

  revalidatePath('/dashboard/purchases')
  redirect(`/dashboard/purchases/${reuseId}/bank-transfer`)
}

// ─── Customer: upload the receipt ────────────────────────────────────────────

export async function submitBlockTimeBankTransferProof(purchaseId: string, formData: FormData) {
  const { supabase, user } = await requireUser()

  const file = formData.get('receipt')
  if (!(file instanceof File) || file.size === 0) throw new Error('Please choose a receipt file to upload.')
  if (!VALID_RECEIPT_TYPES.includes(file.type)) {
    throw new Error('Invalid file type. Please upload a JPEG, PNG, WebP, or PDF.')
  }
  if (file.size > MAX_RECEIPT_BYTES) throw new Error('File is too large. Maximum size is 5MB.')

  const { data: purchase } = await supabase
    .from('pilot_block_time_purchases')
    .select(`
      *,
      package:block_time_packages ( name )
    `)
    .eq('id', purchaseId)
    .eq('user_id', user.id)
    .maybeSingle()

  if (!purchase) throw new Error('Purchase not found.')
  if (purchase.status !== 'pending') throw new Error('This purchase is no longer awaiting payment.')

  const admin = createAdminClient()

  const { data: previous } = await admin
    .from('block_time_bank_transfer_submissions')
    .select('id, status, promotion_id, promo_bonus_hours, promo_free_checkout')
    .eq('purchase_id', purchaseId)
    .order('submitted_at', { ascending: false })

  if ((previous ?? []).some((s) => s.status === 'pending_review')) {
    throw new Error('A receipt is already awaiting review.')
  }

  // Lock the promotion terms on the first receipt; later receipts keep them.
  let promoFields: { promotion_id: string | null; promo_bonus_hours: number; promo_free_checkout: boolean }
  const firstSubmission = previous && previous.length > 0 ? previous[previous.length - 1] : null
  if (firstSubmission) {
    promoFields = {
      promotion_id: firstSubmission.promotion_id,
      promo_bonus_hours: Number(firstSubmission.promo_bonus_hours ?? 0),
      promo_free_checkout: firstSubmission.promo_free_checkout === true,
    }
  } else {
    const promo = getPackagePromo(await getLivePromotion(supabase), purchase.package_id)
    promoFields = {
      promotion_id: promo?.promotionId ?? null,
      promo_bonus_hours: promo?.bonusHours ?? 0,
      promo_free_checkout: promo?.freeCheckout ?? false,
    }
  }

  const ext = (file.name.split('.').pop() || 'bin').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'bin'
  const filePath = `${user.id}/block-time-${purchaseId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`

  const { error: uploadError } = await supabase.storage
    .from('bank_transfer_receipts')
    .upload(filePath, file, { upsert: false })
  if (uploadError) {
    console.error('[submitBlockTimeBankTransferProof] upload failed', uploadError)
    throw new Error('Failed to upload receipt. Please try again.')
  }

  const { data: nameRow } = await admin.from('profiles').select('full_name').eq('id', user.id).single()
  const reference = blockTimePurchaseReference(purchase, nameRow?.full_name)
  const { data: insertedSubmission, error: insertError } = await admin
    .from('block_time_bank_transfer_submissions')
    .insert({
      purchase_id: purchaseId,
      customer_id: user.id,
      reference,
      receipt_storage_path: filePath,
      status: 'pending_review',
      ...promoFields,
    })
    .select('id')
    .single()

  if (insertError) {
    console.error('[submitBlockTimeBankTransferProof] insert failed', insertError)
    await supabase.storage.from('bank_transfer_receipts').remove([filePath])
    throw new Error(
      insertError.code === '23505'
        ? 'A receipt is already awaiting review.'
        : 'Failed to submit your receipt. Please try again.',
    )
  }

  await admin
    .from('pilot_block_time_purchases')
    .update({ payment_method: 'bank_transfer' })
    .eq('id', purchaseId)

  // Emails — never block the submission on these.
  try {
    const { data: profile } = await admin
      .from('profiles')
      .select('full_name, email')
      .eq('id', user.id)
      .single()
    const pkgName = one(purchase.package as any)?.name ?? 'Block Time'
    const details = {
      packageName: pkgName,
      packageHours: Number(purchase.hours_purchased),
      amount: aud(Number(purchase.amount_paid)),
      transferReference: reference,
      purchaseId,
    }

    if (profile?.email) {
      const t = blockTimeBankTransferReceivedEmail(details)
      await sendEmail({
        to: profile.email,
        subject: t.subject,
        html: t.html,
        eventType: 'block_time_bank_transfer_received',
        entityType: 'block_time_purchase',
        entityId: purchaseId,
      }).catch((e) => console.error('[submitBlockTimeBankTransferProof] customer email failed:', e))
    }

    if (ADMIN_EMAIL) {
      const t = adminBlockTimeBankTransferUploadedEmail({
        ...details,
        customerName: profile?.full_name?.trim() || 'Pilot',
        customerEmail: profile?.email ?? '—',
        bonusHours: promoFields.promo_bonus_hours,
        freeCheckout: promoFields.promo_free_checkout,
        isResubmission: Boolean(previous && previous.length > 0),
      })
      await sendEmail({
        to: ADMIN_EMAIL,
        subject: t.subject,
        html: t.html,
        eventType: 'admin_block_time_bank_transfer_uploaded',
        entityType: 'block_time_purchase',
        entityId: purchaseId,
        metadata: { amount: details.amount, reference },
      }).catch((e) => console.error('[submitBlockTimeBankTransferProof] admin email failed:', e))
    }
  } catch (emailErr) {
    console.error('[submitBlockTimeBankTransferProof] notification failed (non-fatal):', emailErr)
  }

  // Xero: create the matching invoice (never blocks or fails the upload).
  if (insertedSubmission?.id) {
    await registerXeroInvoiceForSubmission({ table: 'block_time_bank_transfer_submissions', submissionId: insertedSubmission.id })
  }

  revalidateBlockTimePages(purchaseId)
  void emitPaymentUpdated({ userId: user.id })
  void emitBlockTimeUpdated(user.id)
  void emitOpsChanged()

  return { success: true }
}

// ─── Admin: approve / request new receipt / reject ───────────────────────────

export async function adminApproveBlockTimeBankTransfer(submissionId: string) {
  const { adminId } = await requireAdmin()
  const admin = createAdminClient()
  const { data: sub } = await admin
    .from('block_time_bank_transfer_submissions')
    .select('kind')
    .eq('id', submissionId)
    .maybeSingle()
  const result = sub?.kind === 'topup'
    ? await approveBlockTimeTopupBankTransfer(admin, submissionId, adminId)
    : await approveBlockTimeBankTransfer(admin, submissionId, adminId)
  await markXeroLinkManuallyApproved(sub?.kind === 'topup' ? 'bt_topup' : 'bt_purchase', {
    table: 'block_time_bank_transfer_submissions',
    submissionId,
  })
  revalidateBlockTimePages(result.purchaseId)
  revalidatePath(`/admin/users/${result.userId}`)
  return { success: true }
}

/**
 * Admin quick view of a bank transfer receipt (Block Time Purchases list).
 * Returns a short-lived signed URL for the private receipt file plus what the
 * admin needs to check the transfer.
 */
export async function getBlockTimeReceiptPreview(submissionId: string) {
  await requireAdmin()
  const admin = createAdminClient()

  const { data: sub } = await admin
    .from('block_time_bank_transfer_submissions')
    .select(`
      id, purchase_id, customer_id, status, reference, receipt_storage_path, submitted_at, admin_note,
      kind, topup_hours, topup_amount,
      purchase:pilot_block_time_purchases ( status, hours_purchased, amount_paid, purchased_at, package:block_time_packages ( name ) )
    `)
    .eq('id', submissionId)
    .maybeSingle()
  if (!sub) throw new Error('Receipt not found.')

  const [{ data: signed }, { data: profile }] = await Promise.all([
    admin.storage.from('bank_transfer_receipts').createSignedUrl(sub.receipt_storage_path, 600),
    admin.from('profiles').select('full_name, email').eq('id', sub.customer_id).maybeSingle(),
  ])

  const purchase = one(sub.purchase as any) as
    | { status: string; hours_purchased: number; amount_paid: number; purchased_at: string; package: unknown }
    | null
  const packageName = (one((purchase?.package ?? null) as any) as { name?: string } | null)?.name ?? 'Block Time'
  const isTopup = sub.kind === 'topup'

  return {
    submissionId: sub.id as string,
    purchaseId: sub.purchase_id as string,
    status: sub.status as string,
    isTopup,
    customerName: profile?.full_name?.trim() || profile?.email || 'Customer',
    packageName,
    hours: isTopup ? Number(sub.topup_hours ?? 0) : Number(purchase?.hours_purchased ?? 0),
    amount: isTopup ? Number(sub.topup_amount ?? 0) : Number(purchase?.amount_paid ?? 0),
    reference:
      (sub.reference as string | null) ||
      blockTimeTransferReference(profile?.full_name, sub.purchase_id, purchase?.purchased_at),
    submittedAt: sub.submitted_at as string,
    adminNote: (sub.admin_note as string | null) ?? null,
    signedUrl: signed?.signedUrl ?? null,
    isPdf: String(sub.receipt_storage_path).toLowerCase().endsWith('.pdf'),
  }
}

// ─── Customer: top up an active package by bank transfer ─────────────────────

type TopupEligibility = {
  purchase: {
    id: string
    user_id: string
    hours_purchased: number
    hours_remaining: number
    rate_per_hour: number
    status: string
    expires_at: string
    package: { name: string; validity_days: number } | null
  }
  hours: number
  amount: number
}

async function checkTopupEligibility(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  purchaseId: string,
  hoursRequested: number,
): Promise<TopupEligibility> {
  const outstandingOverage = await getOutstandingOverageInvoices(supabase, userId)
  if (outstandingOverage.length > 0) throw new Error(overageGateMessage(outstandingOverage))

  const { data: profile } = await supabase.from('profiles').select('account_status').eq('id', userId).single()
  if (profile?.account_status && profile.account_status !== 'active') {
    throw new Error('Your account cannot purchase block time right now. Please contact OZ Rent A Plane.')
  }

  const { data: row } = await supabase
    .from('pilot_block_time_purchases')
    .select('id, user_id, hours_purchased, hours_remaining, rate_per_hour, status, expires_at, package:block_time_packages ( name, validity_days )')
    .eq('id', purchaseId)
    .eq('user_id', userId)
    .in('status', ['active', 'exhausted'])
    .maybeSingle()
  if (!row) throw new Error('No eligible block time package found to top up.')
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new Error('This package has expired and can no longer be topped up.')
  }

  const validation = validateBlockTimeTopupHours(Number(hoursRequested), Number(row.hours_purchased))
  if (!validation.ok) throw new Error(validation.reason)

  const ratePerHour = Number(row.rate_per_hour)
  return {
    purchase: { ...row, package: one(row.package as any) } as TopupEligibility['purchase'],
    hours: validation.hours,
    amount: Math.round(validation.hours * ratePerHour * 100) / 100,
  }
}

/**
 * Bank details, reference and the latest top-up receipt for a package — what
 * the top-up card needs to show the bank transfer option.
 */
export async function getBlockTimeTopupBankTransferState(purchaseId: string) {
  const { supabase, user } = await requireUser()

  const { data: purchase } = await supabase
    .from('pilot_block_time_purchases')
    .select('id')
    .eq('id', purchaseId)
    .eq('user_id', user.id)
    .maybeSingle()
  if (!purchase) throw new Error('Purchase not found.')

  const admin = createAdminClient()
  const [{ data: latest }, { data: nameRow }] = await Promise.all([
    admin
      .from('block_time_bank_transfer_submissions')
      .select('id, status, reference, topup_hours, topup_amount, admin_note, submitted_at')
      .eq('purchase_id', purchaseId)
      .eq('kind', 'topup')
      .order('submitted_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    admin.from('profiles').select('full_name').eq('id', user.id).single(),
  ])

  return {
    bank: {
      bankName: PAYMENT_CONFIG.BANK_NAME,
      accountName: PAYMENT_CONFIG.BANK_ACCOUNT_NAME,
      bsb: PAYMENT_CONFIG.BANK_BSB,
      accountNumber: PAYMENT_CONFIG.BANK_ACCOUNT_NUMBER,
    },
    suggestedReference: await blockTimeTopupReferenceFor(admin, purchaseId, nameRow?.full_name),
    // Wording only: a submitted top-up is confirmed automatically once paid in Xero.
    autoConfirm: latest?.status === 'pending_review' ? await isXeroAutoConfirmOn(admin) : false,
    latest: latest
      ? {
          status: latest.status as string,
          reference: latest.reference as string | null,
          hours: Number(latest.topup_hours ?? 0),
          amount: Number(latest.topup_amount ?? 0),
          adminNote: latest.admin_note as string | null,
          submittedAt: latest.submitted_at as string,
        }
      : null,
  }
}

/** Customer uploads the receipt for a top-up they paid by bank transfer. */
export async function submitBlockTimeTopupBankTransfer(
  purchaseId: string,
  hoursRequested: number,
  reference: string,
  formData: FormData,
) {
  const { supabase, user } = await requireUser()

  const file = formData.get('receipt')
  if (!(file instanceof File) || file.size === 0) throw new Error('Please choose a receipt file to upload.')
  if (!VALID_RECEIPT_TYPES.includes(file.type)) {
    throw new Error('Invalid file type. Please upload a JPEG, PNG, WebP, or PDF.')
  }
  if (file.size > MAX_RECEIPT_BYTES) throw new Error('File is too large. Maximum size is 5MB.')

  const { purchase, hours, amount } = await checkTopupEligibility(supabase, user.id, purchaseId, hoursRequested)

  const admin = createAdminClient()
  const { data: pending } = await admin
    .from('block_time_bank_transfer_submissions')
    .select('id')
    .eq('purchase_id', purchaseId)
    .eq('status', 'pending_review')
    .limit(1)
    .maybeSingle()
  if (pending) throw new Error('A top-up receipt for this package is already awaiting review.')

  // The server works the reference out again (same value the customer was
  // shown: it stays the same until this top-up's receipt is in), so it is
  // unique and cannot be altered from the browser.
  const { data: refName } = await admin.from('profiles').select('full_name').eq('id', user.id).single()
  const cleanReference = await blockTimeTopupReferenceFor(admin, purchaseId, refName?.full_name)
  void reference

  const ext = (file.name.split('.').pop() || 'bin').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'bin'
  const filePath = `${user.id}/block-time-topup-${purchaseId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`

  const { error: uploadError } = await supabase.storage
    .from('bank_transfer_receipts')
    .upload(filePath, file, { upsert: false })
  if (uploadError) {
    console.error('[submitBlockTimeTopupBankTransfer] upload failed', uploadError)
    throw new Error('Failed to upload receipt. Please try again.')
  }

  const { data: insertedTopup, error: insertError } = await admin
    .from('block_time_bank_transfer_submissions')
    .insert({
      purchase_id: purchaseId,
      customer_id: user.id,
      kind: 'topup',
      topup_hours: hours,
      topup_amount: amount,
      reference: cleanReference,
      receipt_storage_path: filePath,
      status: 'pending_review',
    })
    .select('id')
    .single()

  if (insertError) {
    console.error('[submitBlockTimeTopupBankTransfer] insert failed', insertError)
    await supabase.storage.from('bank_transfer_receipts').remove([filePath])
    throw new Error(
      insertError.code === '23505'
        ? 'A top-up receipt for this package is already awaiting review.'
        : 'Failed to submit your receipt. Please try again.',
    )
  }

  try {
    const { data: profile } = await admin.from('profiles').select('full_name, email').eq('id', user.id).single()
    const details = {
      packageName: `${purchase.package?.name ?? 'Block Time'} top-up`,
      packageHours: hours,
      amount: aud(amount),
      transferReference: cleanReference,
      purchaseId,
    }
    if (profile?.email) {
      const t = blockTimeBankTransferReceivedEmail(details)
      await sendEmail({
        to: profile.email,
        subject: t.subject,
        html: t.html,
        eventType: 'block_time_topup_bank_transfer_received',
        entityType: 'block_time_purchase',
        entityId: purchaseId,
      }).catch((e) => console.error('[submitBlockTimeTopupBankTransfer] customer email failed:', e))
    }
    if (ADMIN_EMAIL) {
      const t = adminBlockTimeBankTransferUploadedEmail({
        ...details,
        customerName: profile?.full_name?.trim() || 'Pilot',
        customerEmail: profile?.email ?? '—',
        bonusHours: 0,
        freeCheckout: false,
        isResubmission: false,
      })
      await sendEmail({
        to: ADMIN_EMAIL,
        subject: t.subject,
        html: t.html,
        eventType: 'admin_block_time_topup_bank_transfer_uploaded',
        entityType: 'block_time_purchase',
        entityId: purchaseId,
        metadata: { amount: details.amount, reference: cleanReference, hours },
      }).catch((e) => console.error('[submitBlockTimeTopupBankTransfer] admin email failed:', e))
    }
  } catch (emailErr) {
    console.error('[submitBlockTimeTopupBankTransfer] notification failed (non-fatal):', emailErr)
  }

  // Xero: create the matching invoice (never blocks or fails the upload).
  if (insertedTopup?.id) {
    await registerXeroInvoiceForSubmission({ table: 'block_time_bank_transfer_submissions', submissionId: insertedTopup.id })
  }

  revalidateBlockTimePages(purchaseId)
  void emitPaymentUpdated({ userId: user.id })
  void emitBlockTimeUpdated(user.id)
  void emitOpsChanged()

  return { success: true }
}

async function reviewWithoutApproval(
  submissionId: string,
  note: string,
  nextStatus: 'resubmission_requested' | 'rejected',
) {
  const { adminId } = await requireAdmin()
  const cleanNote = note?.trim()
  if (!cleanNote) {
    throw new Error(nextStatus === 'rejected' ? 'A rejection reason is required.' : 'Please tell the customer what is needed.')
  }

  const admin = createAdminClient()
  const { data: sub, error } = await admin
    .from('block_time_bank_transfer_submissions')
    .update({
      status: nextStatus,
      admin_note: cleanNote,
      reviewed_by: adminId,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
    .select('id, purchase_id, customer_id, reference, kind, topup_hours, topup_amount')
    .maybeSingle()

  if (error) throw new Error(error.message || 'Failed to update the submission.')
  const isTopup = sub?.kind === 'topup'
  if (!sub) throw new Error('This receipt is no longer pending review.')

  try {
    const [{ data: purchase }, { data: profile }] = await Promise.all([
      admin
        .from('pilot_block_time_purchases')
        .select('hours_purchased, amount_paid, purchased_at, package:block_time_packages ( name )')
        .eq('id', sub.purchase_id)
        .single(),
      admin.from('profiles').select('email, full_name').eq('id', sub.customer_id).single(),
    ])

    const baseName = one(purchase?.package as any)?.name ?? 'Block Time'
    const details = {
      packageName: isTopup ? `${baseName} top-up` : baseName,
      packageHours: isTopup ? Number(sub.topup_hours ?? 0) : Number(purchase?.hours_purchased ?? 0),
      amount: aud(isTopup ? Number(sub.topup_amount ?? 0) : Number(purchase?.amount_paid ?? 0)),
      transferReference: sub.reference ?? blockTimeTransferReference(profile?.full_name, sub.purchase_id, purchase?.purchased_at),
      purchaseId: sub.purchase_id as string,
      note: cleanNote,
    }

    const resubmit = nextStatus === 'resubmission_requested'
    await admin.from('verification_events').insert({
      user_id: sub.customer_id,
      actor_role: 'admin',
      event_type: 'document_rejected',
      title: resubmit ? 'Please upload a new payment receipt' : 'Bank transfer could not be verified',
      body: resubmit
        ? `We need a clearer receipt for your ${details.packageName} Block Time purchase. Note: ${cleanNote}`
        : `Your bank transfer for ${details.packageName} Block Time could not be verified. Note: ${cleanNote}`,
      is_read: false,
      email_status: 'skipped',
    })

    if (profile?.email) {
      const t = resubmit ? blockTimeBankTransferResubmitEmail(details) : blockTimeBankTransferRejectedEmail(details)
      await sendEmail({
        to: profile.email,
        subject: t.subject,
        html: t.html,
        eventType: resubmit ? 'block_time_bank_transfer_resubmit' : 'block_time_bank_transfer_rejected',
        entityType: 'block_time_purchase',
        entityId: sub.purchase_id,
      }).catch((e) => console.error('[block-time-bank-transfer] customer email failed:', e))
    }
  } catch (notifyErr) {
    console.error('[block-time-bank-transfer] notification failed (non-fatal):', notifyErr)
  }

  // Rejected: void the Xero invoice (or alert if Xero already shows a payment).
  if (nextStatus === 'rejected') {
    await notifyXeroPayableChanged({ table: 'block_time_bank_transfer_submissions', submissionId: sub.id })
  }

  revalidateBlockTimePages(sub.purchase_id)
  void emitPaymentUpdated({ userId: sub.customer_id })
  void emitBlockTimeUpdated(sub.customer_id)
  void emitOpsChanged()

  return { success: true }
}

export async function adminRequestNewBlockTimeReceipt(submissionId: string, note: string) {
  return reviewWithoutApproval(submissionId, note, 'resubmission_requested')
}

export async function adminRejectBlockTimeBankTransfer(submissionId: string, note: string) {
  return reviewWithoutApproval(submissionId, note, 'rejected')
}
