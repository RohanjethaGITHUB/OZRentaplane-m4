'use server'

import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { disconnectXero } from '@/lib/xero/client'
import { currentAdminId } from '@/lib/xero/require-admin'
import { processLink, runXeroSync } from '@/lib/xero/sync'

const PAGE = '/admin/settings/xero'

async function requireAdminId(): Promise<string> {
  const id = await currentAdminId()
  if (!id) throw new Error('Forbidden')
  return id
}

export type XeroSettingsInput = {
  enabled: boolean
  autoApprove: boolean
  accountCode: string
  taxType: string
  invoiceDueDays: number
  unpaidAlertBusinessDays: number
  alertEmail: string
}

export async function saveXeroSettings(input: XeroSettingsInput) {
  const adminId = await requireAdminId()

  const accountCode = input.accountCode.trim()
  const taxType = input.taxType.trim().toUpperCase()
  const alertEmail = input.alertEmail.trim()
  if (!/^[A-Za-z0-9.\-]{1,10}$/.test(accountCode)) throw new Error('Enter a valid Xero account code, e.g. 200.')
  if (!/^[A-Z0-9_]{2,30}$/.test(taxType)) throw new Error('Enter a valid Xero tax type, e.g. OUTPUT.')
  if (alertEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertEmail)) throw new Error('Enter a valid alert email.')
  const dueDays = Math.round(Number(input.invoiceDueDays))
  const alertDays = Math.round(Number(input.unpaidAlertBusinessDays))
  if (!Number.isFinite(dueDays) || dueDays < 0 || dueDays > 60) throw new Error('Due days must be between 0 and 60.')
  if (!Number.isFinite(alertDays) || alertDays < 1 || alertDays > 30) throw new Error('Alert days must be between 1 and 30.')

  const admin = createAdminClient()
  if (input.enabled) {
    const { data: conn } = await admin.from('xero_connection').select('status').eq('id', 1).maybeSingle()
    if (conn?.status !== 'connected') throw new Error('Connect Xero before switching the integration on.')
  }

  const { error } = await admin
    .from('xero_settings')
    .update({
      enabled: input.enabled,
      auto_approve: input.autoApprove,
      account_code: accountCode,
      tax_type: taxType,
      invoice_due_days: dueDays,
      unpaid_alert_business_days: alertDays,
      alert_email: alertEmail || null,
      updated_by: adminId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1)
  if (error) throw new Error(error.message)

  revalidatePath(PAGE)
  return { success: true }
}

export async function disconnectXeroAction() {
  await requireAdminId()
  const admin = createAdminClient()
  // Switch off first so nothing tries to use the connection meanwhile.
  await admin.from('xero_settings').update({ enabled: false, updated_at: new Date().toISOString() }).eq('id', 1)
  await disconnectXero(admin)
  revalidatePath(PAGE)
  return { success: true }
}

export async function syncXeroNow() {
  await requireAdminId()
  const stats = await runXeroSync(createAdminClient(), { budgetMs: 45_000 })
  revalidatePath(PAGE)
  return stats
}

export async function retryXeroLink(linkId: string) {
  await requireAdminId()
  const admin = createAdminClient()
  await admin
    .from('xero_payment_links')
    .update({ next_attempt_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', linkId)
  // 'locked' = another sync is working on it right now; the page will update.
  const outcome = await processLink(admin, linkId, { force: true })
  revalidatePath(PAGE)
  return { outcome }
}

/** The admin has dealt with a flagged item by hand: stop showing it. */
export async function dismissXeroReview(linkId: string) {
  const adminId = await requireAdminId()
  const admin = createAdminClient()
  const { error } = await admin
    .from('xero_payment_links')
    .update({
      approval_state: 'closed',
      review_reason: `Dismissed by an admin on ${new Date().toISOString().slice(0, 10)}.`,
      updated_at: new Date().toISOString(),
    })
    .eq('id', linkId)
    .eq('approval_state', 'needs_review')
  if (error) throw new Error(error.message)
  console.info('[xero] review dismissed', { linkId, adminId })
  revalidatePath(PAGE)
  return { success: true }
}
