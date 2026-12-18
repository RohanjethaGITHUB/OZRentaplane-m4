'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sydneyInputToUTC } from '@/lib/utils/sydney-time'
import { emitBlockTimeUpdated, emitOpsChanged } from '@/lib/realtime/emit'

type ActionResult = { ok: true } | { ok: false; error: string }

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user) throw new Error('Unauthorized')
  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  if (!profile || profile.role !== 'admin') throw new Error('Forbidden')
  return { supabase, adminId: user.id }
}

function fail(error: unknown): ActionResult {
  return { ok: false, error: error instanceof Error ? error.message : 'Something went wrong. Please try again.' }
}

function revalidatePromotionSurfaces() {
  revalidatePath('/', 'layout')
  revalidatePath('/sale')
  revalidatePath('/dashboard/pricing')
  revalidatePath('/admin/campaigns', 'layout')
}

// ─── Campaigns ────────────────────────────────────────────────────────────────

export type SaveCampaignInput = {
  /** null creates a new campaign. */
  campaignId: string | null
  title: string
  isEnabled: boolean
  /** Sydney local time, "YYYY-MM-DDTHH:mm". */
  startsAtSydney: string
  endsAtSydney: string
  headline: string
  marqueeText: string
  pageDescription: string
  offerTerms: string
  rules: { packageId: string; bonusHours: number; includesFreeCheckout: boolean }[]
}

const OVERLAP_MESSAGE = 'These dates overlap another campaign that is switched on. Change the dates, or switch the other campaign off first.'

function slugify(title: string, startsAt: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'campaign'
  return `${base}-${startsAt.slice(0, 4)}-${Math.random().toString(36).slice(2, 6)}`
}

export async function saveCampaign(input: SaveCampaignInput): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const { supabase, adminId } = await requireAdmin()
    const title = input.title.trim()
    const startsAt = sydneyInputToUTC(input.startsAtSydney)
    const endsAt = sydneyInputToUTC(input.endsAtSydney)
    if (!title) return { ok: false, error: 'Enter the sale name.' }
    if (!startsAt || !endsAt) return { ok: false, error: 'Enter a valid start and end date/time.' }
    if (new Date(endsAt) <= new Date(startsAt)) return { ok: false, error: 'The end must be after the start.' }
    if (input.rules.some((r) => !Number.isFinite(r.bonusHours) || r.bonusHours < 0 || r.bonusHours > 50)) {
      return { ok: false, error: 'Bonus hours must be between 0 and 50.' }
    }

    const fields = {
      name: title,
      title,
      is_enabled: input.isEnabled,
      starts_at: startsAt,
      ends_at: endsAt,
      headline: input.headline.trim() || null,
      marquee_text: input.marqueeText.trim() || null,
      page_description: input.pageDescription.trim() || null,
      offer_terms: input.offerTerms.trim() || null,
      updated_by: adminId,
    }

    const query = input.campaignId
      ? supabase.from('promotions').update(fields).eq('id', input.campaignId)
      : supabase.from('promotions').insert({ ...fields, slug: slugify(title, input.startsAtSydney), created_by: adminId })
    const { data: saved, error } = await query.select('id').single()
    // 23P01 = the no-overlap constraint from migration 131.
    if (error || !saved) return { ok: false, error: error?.code === '23P01' ? OVERLAP_MESSAGE : error?.message ?? 'Failed to save the campaign.' }

    if (input.rules.length > 0) {
      const { error: rulesError } = await supabase.from('promotion_package_rules').upsert(
        input.rules.map((r) => ({
          promotion_id: saved.id,
          package_id: r.packageId,
          bonus_hours: Math.round(r.bonusHours * 100) / 100,
          includes_free_checkout: r.includesFreeCheckout,
        })),
        { onConflict: 'promotion_id,package_id' },
      )
      if (rulesError) {
        // Never leave a half-created campaign behind.
        if (!input.campaignId) await supabase.from('promotions').delete().eq('id', saved.id)
        return { ok: false, error: rulesError.message }
      }
    }

    revalidatePromotionSurfaces()
    void emitOpsChanged()
    return { ok: true, id: saved.id }
  } catch (error) {
    const failed = fail(error)
    return { ok: false, error: failed.ok ? '' : failed.error }
  }
}

/** Closes the sale immediately (keeps it enabled so history/status stays visible). */
export async function endPromotionNow(promotionId: string): Promise<ActionResult> {
  try {
    const { supabase, adminId } = await requireAdmin()
    const { data: promo } = await supabase.from('promotions').select('starts_at').eq('id', promotionId).single()
    if (!promo) return { ok: false, error: 'Campaign not found.' }
    const now = new Date()
    // ends_at must stay after starts_at (DB check) — for a sale that has not
    // started yet, ending it means switching it off.
    const update = new Date(promo.starts_at) < now
      ? { ends_at: now.toISOString(), updated_by: adminId }
      : { is_enabled: false, updated_by: adminId }
    const { error } = await supabase.from('promotions').update(update).eq('id', promotionId)
    if (error) return { ok: false, error: error.message }
    revalidatePromotionSurfaces()
    return { ok: true }
  } catch (error) {
    return fail(error)
  }
}

/**
 * Deletes a campaign no customer has used. A live one must be switched off
 * first, and one that just ended is kept for a day: a card payment still in
 * progress needs its package rules.
 */
export async function deleteCampaign(promotionId: string): Promise<ActionResult> {
  try {
    await requireAdmin()
    const admin = createAdminClient()
    const { data: promo } = await admin.from('promotions').select('is_enabled, starts_at, ends_at').eq('id', promotionId).single()
    if (!promo) return { ok: false, error: 'Campaign not found.' }
    const now = Date.now()
    // A running sale must be closed first. Once closed it can be deleted at once,
    // as long as no customer used it (checked below).
    if (promo.is_enabled && new Date(promo.starts_at).getTime() <= now && new Date(promo.ends_at).getTime() > now) {
      return { ok: false, error: 'This sale is running. Close it before deleting.' }
    }
    const used: string[] = []
    const checks: [string, string][] = [
      ['pilot_block_time_purchases', 'package purchase'],
      ['block_time_bank_transfer_submissions', 'bank transfer receipt'],
      ['checkout_credits', 'free checkout credit'],
      ['block_time_bonus_grants', 'bonus hours grant'],
    ]
    for (const [table, label] of checks) {
      const { count, error } = await admin.from(table).select('id', { count: 'exact', head: true }).eq('promotion_id', promotionId)
      if (error) return { ok: false, error: error.message }
      if (count) used.push(`${count} ${label}${count === 1 ? '' : 's'}`)
    }
    if (used.length > 0) {
      return {
        ok: false,
        error: `Cannot delete: customers used this campaign (${used.join(', ')}). It is kept for the records, and deleting it would remove the offer from any receipt still waiting for approval.`,
      }
    }
    const { error } = await admin.from('promotions').delete().eq('id', promotionId)
    if (error) return { ok: false, error: error.message }
    revalidatePromotionSurfaces()
    return { ok: true }
  } catch (error) {
    return fail(error)
  }
}

// ─── Case-by-case: manual bonus hours ─────────────────────────────────────────
// The client agrees extra hours one-to-one with regular customers. These are
// never advertised; the admin records them here with a reason (audited).

export async function grantBonusHours(input: {
  customerId: string
  purchaseId: string
  hours: number
  reason: string
}): Promise<ActionResult> {
  try {
    const { adminId } = await requireAdmin()
    const hours = Math.round(Number(input.hours) * 100) / 100
    if (!Number.isFinite(hours) || hours <= 0 || hours > 50) {
      return { ok: false, error: 'Enter between 0.1 and 50 hours.' }
    }
    if (!input.reason.trim()) return { ok: false, error: 'A reason is required (for example "Regular customer — agreed by phone").' }

    const admin = createAdminClient()
    const { data: purchase, error: purchaseErr } = await admin
      .from('pilot_block_time_purchases')
      .select('id, user_id, status, hours_remaining, bonus_hours')
      .eq('id', input.purchaseId)
      .single()
    if (purchaseErr || !purchase) return { ok: false, error: 'Package not found.' }
    if (purchase.user_id !== input.customerId) return { ok: false, error: 'This package belongs to a different customer.' }
    if (!['active', 'exhausted'].includes(purchase.status)) {
      return { ok: false, error: 'Bonus hours can only be added to an active (or used-up) package.' }
    }

    const newRemaining = Math.round((Number(purchase.hours_remaining) + hours) * 100) / 100
    const { data: updated, error: updateErr } = await admin
      .from('pilot_block_time_purchases')
      .update({
        hours_remaining: newRemaining,
        bonus_hours: Math.round((Number(purchase.bonus_hours ?? 0) + hours) * 100) / 100,
        status: 'active',
      })
      .eq('id', purchase.id)
      .eq('hours_remaining', purchase.hours_remaining) // optimistic lock against a concurrent drawdown
      .select('id')
    if (updateErr) return { ok: false, error: updateErr.message }
    if (!updated || updated.length === 0) {
      return { ok: false, error: 'The package balance changed while saving. Refresh and try again.' }
    }

    const { error: grantErr } = await admin.from('block_time_bonus_grants').insert({
      purchase_id: purchase.id,
      user_id: purchase.user_id,
      hours,
      source: 'manual',
      reason: input.reason.trim(),
      granted_by: adminId,
    })
    if (grantErr) console.error('[grantBonusHours] audit insert failed', grantErr)

    await admin.from('verification_events').insert({
      user_id: purchase.user_id,
      actor_user_id: adminId,
      actor_role: 'admin',
      event_type: 'message',
      title: `${hours} bonus flight ${hours === 1 ? 'hour' : 'hours'} added`,
      body: `We've added ${hours} bonus ${hours === 1 ? 'hour' : 'hours'} to your block time package. Your balance is now ${newRemaining} hours. Thanks for flying with OZ Rent A Plane!`,
      is_read: false,
      email_status: 'skipped',
    })

    revalidatePath(`/admin/users/${purchase.user_id}`)
    revalidatePath('/admin/campaigns', 'layout')
    revalidatePath('/dashboard/pricing')
    void emitBlockTimeUpdated(purchase.user_id)
    return { ok: true }
  } catch (error) {
    return fail(error)
  }
}

// ─── Free checkout credits ────────────────────────────────────────────────────

export async function cancelCheckoutCredit(creditId: string, reason: string): Promise<ActionResult> {
  try {
    await requireAdmin()
    if (!reason.trim()) return { ok: false, error: 'A reason is required.' }
    const admin = createAdminClient()
    const { data, error } = await admin
      .from('checkout_credits')
      .update({ status: 'cancelled', cancelled_reason: reason.trim() })
      .eq('id', creditId)
      .eq('status', 'available')
      .select('user_id')
      .maybeSingle()
    if (error) return { ok: false, error: error.message }
    if (!data) return { ok: false, error: 'Only an available credit can be cancelled.' }
    revalidatePath(`/admin/users/${data.user_id}`)
    revalidatePath('/admin/campaigns', 'layout')
    return { ok: true }
  } catch (error) {
    return fail(error)
  }
}

/** Manually give a customer a free checkout credit (case-by-case goodwill). */
export async function issueCheckoutCredit(customerId: string, reason: string): Promise<ActionResult> {
  try {
    const { adminId } = await requireAdmin()
    if (!reason.trim()) return { ok: false, error: 'A reason is required.' }
    const admin = createAdminClient()
    const { error } = await admin.from('checkout_credits').insert({ user_id: customerId })
    if (error) return { ok: false, error: error.message }
    await admin.from('booking_audit_events').insert({
      actor_user_id: adminId,
      actor_role: 'admin',
      event_type: 'checkout_credit_issued',
      event_summary: `Free checkout credit issued manually. Reason: ${reason.trim()}`,
      new_value: { customer_id: customerId, reason: reason.trim() },
    })
    revalidatePath(`/admin/users/${customerId}`)
    revalidatePath('/admin/campaigns', 'layout')
    return { ok: true }
  } catch (error) {
    return fail(error)
  }
}

// ─── Customer profile summary ─────────────────────────────────────────────────

export type CustomerPromotionSummary = {
  credits: { id: string; status: string; created_at: string; used_at: string | null; used_on_booking_id: string | null; cancelled_reason: string | null; promotion_name: string | null }[]
  grants: { id: string; hours: number; source: string; reason: string | null; created_at: string; package_name: string | null }[]
  purchases: { id: string; package_name: string; status: string; hours_remaining: number; bonus_hours: number; promotion_name: string | null }[]
}

export async function getCustomerPromotionSummary(customerId: string): Promise<CustomerPromotionSummary> {
  const { supabase } = await requireAdmin()
  const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)

  const [credits, grants, purchases] = await Promise.all([
    supabase
      .from('checkout_credits')
      .select('id, status, created_at, used_at, used_on_booking_id, cancelled_reason, promotion:promotions ( name )')
      .eq('user_id', customerId)
      .order('created_at', { ascending: false }),
    supabase
      .from('block_time_bonus_grants')
      .select('id, hours, source, reason, created_at, purchase:pilot_block_time_purchases ( package:block_time_packages ( name ) )')
      .eq('user_id', customerId)
      .order('created_at', { ascending: false }),
    supabase
      .from('pilot_block_time_purchases')
      .select('id, status, hours_remaining, bonus_hours, package:block_time_packages ( name ), promotion:promotions ( name )')
      .eq('user_id', customerId)
      .in('status', ['active', 'exhausted'])
      .order('purchased_at', { ascending: false }),
  ])

  return {
    credits: (credits.data ?? []).map((c: any) => ({
      id: c.id, status: c.status, created_at: c.created_at, used_at: c.used_at,
      used_on_booking_id: c.used_on_booking_id, cancelled_reason: c.cancelled_reason,
      promotion_name: one<{ name: string }>(c.promotion)?.name ?? null,
    })),
    grants: (grants.data ?? []).map((g: any) => ({
      id: g.id, hours: Number(g.hours), source: g.source, reason: g.reason, created_at: g.created_at,
      package_name: one<{ name: string }>(one<any>(g.purchase)?.package)?.name ?? null,
    })),
    purchases: (purchases.data ?? []).map((p: any) => ({
      id: p.id, status: p.status, hours_remaining: Number(p.hours_remaining), bonus_hours: Number(p.bonus_hours ?? 0),
      package_name: one<{ name: string }>(p.package)?.name ?? 'Block Time',
      promotion_name: one<{ name: string }>(p.promotion)?.name ?? null,
    })),
  }
}
