'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import {
  sendVerificationEmail,
  buildApprovedEmail,
  buildRejectedEmail,
  buildOnHoldEmail,
} from '@/lib/email'
import {
  emitVerificationUpdated,
  emitChatMessage,
  emitChatRead,
  emitOpsChanged,
  emitLedgerUpdated,
  emitClearanceUpdated,
  emitBookingChanged,
  emitPaymentUpdated,
} from '@/lib/realtime/emit'
import type { ThreadSummary, VerificationEvent, ActorRole, RequestKind } from '@/lib/supabase/types'
import type { AdminThreadListFilter, AdminThreadListPage } from '@/lib/chat/admin-threads'
import { ADMIN_THREAD_PAGE_SIZE } from '@/lib/chat/admin-threads'
import { enqueueAdminChatMessageEmail } from '@/lib/email/outbox'
import {
  MID_FLOW_CHECKOUT_STATUSES,
  OVERRIDE_APPROVABLE_DOC_TYPES,
  clearanceOverrideNotification,
  resolveCheckoutBookingAction,
} from '@/lib/admin/clearance-override'
import { settleClearanceOverrideInvoice } from '@/lib/admin/clearance-override-settlement'
import { getCachedAdminShellBadges } from '@/lib/admin/operational-counts'

// ─── Admin guard ──────────────────────────────────────────────────────────────

async function requireAdmin() {
  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { data: profile } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .single()

  if (!profile || profile.role !== 'admin') throw new Error('Forbidden')
  return { supabase, adminId: user.id }
}

// ─── Approve customer ─────────────────────────────────────────────────────────

export async function approveCustomer(customerId: string, reviewNotes: string) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  // Fetch current state for from_status and email
  const { data: current } = await supabase
    .from('profiles')
    .select('verification_status, email, full_name')
    .eq('id', customerId)
    .single()

  const fromStatus = current?.verification_status ?? null
  const customerEmail = current?.email ?? null
  const customerName  = current?.full_name ?? 'Pilot'

  // Guard: nothing to do if already verified with the same notes
  if (fromStatus === 'verified' && (reviewNotes.trim() || null) === null) {
    // Still allow re-approve with a new note — only truly skip if identical
  }

  // Update profile
  const { error } = await supabase
    .from('profiles')
    .update({
      verification_status: 'verified',
      reviewed_at: now,
      reviewed_by: adminId,
      admin_review_note: reviewNotes.trim() || null,
    })
    .eq('id', customerId)

  if (error) {
    console.error('[approveCustomer] Profile update failed:', error)
    throw new Error('Failed to approve customer')
  }

  // Insert customer-visible event
  const { data: event } = await supabase
    .from('verification_events')
    .insert({
      user_id:       customerId,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'approved',
      from_status:   fromStatus,
      to_status:     'verified',
      title:         'Verification Approved',
      body:          'Your pilot credentials have been reviewed and verified. You are now cleared to book aircraft from the Sydney fleet.',
      email_status:  'pending',
    })
    .select('id')
    .single()

  // Send email (non-blocking relative to status update — failure is logged only)
  if (customerEmail) {
    const { subject, html } = buildApprovedEmail(customerName)
    const { status: emailStatus } = await sendVerificationEmail(customerEmail, subject, html)
    if (event?.id) {
      await supabase
        .from('verification_events')
        .update({
          email_status:  emailStatus,
          email_sent_at: emailStatus === 'sent' ? now : null,
        })
        .eq('id', event.id)
    }
  }

  revalidatePath('/admin')
  revalidatePath('/admin/pending-verifications')
  revalidatePath('/admin/on-hold')
  revalidatePath('/admin/verified-users')
  revalidatePath('/admin/customers/all')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/dashboard')

  void emitVerificationUpdated(customerId)
  void emitOpsChanged()
}

// ─── Reject customer ──────────────────────────────────────────────────────────

export async function rejectCustomer(customerId: string, reviewNotes: string) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: current } = await supabase
    .from('profiles')
    .select('verification_status, email, full_name')
    .eq('id', customerId)
    .single()

  const fromStatus    = current?.verification_status ?? null
  const customerEmail = current?.email ?? null
  const customerName  = current?.full_name ?? 'Pilot'

  const { error } = await supabase
    .from('profiles')
    .update({
      verification_status: 'rejected',
      reviewed_at: now,
      reviewed_by: adminId,
      admin_review_note: reviewNotes.trim() || null,
    })
    .eq('id', customerId)

  if (error) {
    console.error('[rejectCustomer] Profile update failed:', error)
    throw new Error('Failed to reject customer')
  }

  await supabase
    .from('user_documents')
    .update({ status: 'rejected', review_notes: reviewNotes.trim() || null, reviewed_at: now })
    .eq('user_id', customerId)

  const { data: event } = await supabase
    .from('verification_events')
    .insert({
      user_id:       customerId,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'rejected',
      from_status:   fromStatus,
      to_status:     'rejected',
      title:         'Verification Unsuccessful',
      body:          'Your verification review has been completed. Unfortunately we were unable to approve your application at this time. Please contact support or resubmit updated documentation.',
      email_status:  'pending',
    })
    .select('id')
    .single()

  if (customerEmail) {
    const { subject, html } = buildRejectedEmail(customerName)
    const { status: emailStatus } = await sendVerificationEmail(customerEmail, subject, html)
    if (event?.id) {
      await supabase
        .from('verification_events')
        .update({
          email_status:  emailStatus,
          email_sent_at: emailStatus === 'sent' ? now : null,
        })
        .eq('id', event.id)
    }
  }

  revalidatePath('/admin')
  revalidatePath('/admin/pending-verifications')
  revalidatePath('/admin/on-hold')
  revalidatePath('/admin/rejected-users')
  revalidatePath('/admin/customers/all')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/dashboard')

  void emitVerificationUpdated(customerId)
  void emitOpsChanged()
}

// ─── Place customer on hold ───────────────────────────────────────────────────
// Requires a non-empty customer-facing message. The message goes into
// verification_events.body and is sent via email. It is deliberately
// kept out of admin_review_note, which remains internal/admin-only.
//
// requestKind tells the customer what kind of response is expected:
//   document_request      → upload/replace documents, then resubmit
//   clarification_request → reply by message, resubmit when ready
//   confirmation_request  → confirm by message, resubmit when ready
//   general_update        → informational
//
// Returns a warning string if the status was updated but the event could
// not be saved — so the caller can surface a non-blocking advisory.

export async function placeCustomerOnHold(
  customerId: string,
  customerMessage: string,
  requestKind: RequestKind = 'document_request',
): Promise<{ warning?: string }> {
  if (!customerMessage.trim()) {
    throw new Error('VALIDATION: A customer-facing message is required when placing a user on hold.')
  }

  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: current, error: profileSelectError } = await supabase
    .from('profiles')
    .select('verification_status, email, full_name')
    .eq('id', customerId)
    .single()

  if (profileSelectError) {
    console.warn('[placeCustomerOnHold] Profile select warning (proceeding):', profileSelectError)
  }

  const fromStatus    = current?.verification_status ?? null
  const customerEmail = current?.email ?? null
  const customerName  = current?.full_name ?? 'Pilot'

  // ── Critical path: update profile status ─────────────────────────────────
  const { error: updateError } = await supabase
    .from('profiles')
    .update({
      verification_status: 'on_hold',
      reviewed_at:  now,
      reviewed_by:  adminId,
      // admin_review_note intentionally NOT updated here — it is internal-admin-only
    })
    .eq('id', customerId)

  if (updateError) {
    // Surface Postgres error code to help diagnose constraint violations
    console.error('[placeCustomerOnHold] Profile update failed:', updateError)
    const hint = updateError.code === '23514'
      ? ' (Postgres check constraint — ensure migration 008 has been applied in the Supabase SQL Editor)'
      : ` (${updateError.code ?? 'unknown error'})`
    throw new Error(`Failed to place customer on hold${hint}`)
  }

  // ── Non-critical path: insert customer-visible event ─────────────────────
  // If this fails we do NOT throw — the status update already succeeded.
  // We return a warning so the client can show an advisory without rolling back.
  const { data: event, error: eventError } = await supabase
    .from('verification_events')
    .insert({
      user_id:       customerId,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'on_hold',
      from_status:   fromStatus,
      to_status:     'on_hold',
      title:         'Additional Information Required',
      body:          customerMessage.trim(),
      request_kind:  requestKind,
      email_status:  'pending',
    })
    .select('id')
    .single()

  if (eventError || !event?.id) {
    console.error('[placeCustomerOnHold] Event insert failed (status was still updated):', eventError)
    revalidatePath('/admin')
    revalidatePath('/admin/pending-verifications')
    revalidatePath('/admin/on-hold')
    revalidatePath('/admin/customers/all')
    revalidatePath(`/admin/users/${customerId}`)
    revalidatePath('/dashboard')

    void emitVerificationUpdated(customerId)
    void emitOpsChanged()

    return {
      warning: 'Status updated to On Hold, but the customer message could not be saved. Check server logs and verify verification_events RLS policies.',
    }
  }

  // ── Non-critical path: send email ─────────────────────────────────────────
  if (customerEmail) {
    try {
      const { subject, html } = buildOnHoldEmail(customerName, customerMessage.trim())
      const { status: emailStatus } = await sendVerificationEmail(customerEmail, subject, html)
      await supabase
        .from('verification_events')
        .update({
          email_status:  emailStatus,
          email_sent_at: emailStatus === 'sent' ? now : null,
        })
        .eq('id', event.id)
    } catch (emailErr) {
      // Email failure is fully non-blocking
      console.error('[placeCustomerOnHold] Email send error (non-fatal):', emailErr)
      await supabase
        .from('verification_events')
        .update({ email_status: 'failed' })
        .eq('id', event.id)
    }
  } else {
    await supabase
      .from('verification_events')
      .update({ email_status: 'skipped' })
      .eq('id', event.id)
  }

  revalidatePath('/admin')
  revalidatePath('/admin/pending-verifications')
  revalidatePath('/admin/on-hold')
  revalidatePath('/admin/verified-users')
  revalidatePath('/admin/rejected-users')
  revalidatePath('/admin/customers/all')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/dashboard')

  void emitVerificationUpdated(customerId)
  void emitChatMessage(customerId, event.id)
  void emitOpsChanged()

  return {}
}

// ─── Signed document URL ──────────────────────────────────────────────────────

export async function getSignedDocumentUrl(storagePath: string): Promise<string> {
  const { supabase } = await requireAdmin()

  const { data, error } = await supabase.storage
    .from('verification_documents')
    .createSignedUrl(storagePath, 60 * 5)

  if (error || !data?.signedUrl) throw new Error('Could not generate secure file URL')
  return data.signedUrl
}

// ─── Admin chat message ───────────────────────────────────────────────────────
// Admin sends a direct chat message to a customer without changing their status.
// This is separate from placeCustomerOnHold which changes status + sends a message.

export async function sendAdminChatMessage(
  customerId: string,
  message: string,
): Promise<void> {
  if (!message.trim()) {
    throw new Error('VALIDATION: Message cannot be empty.')
  }

  const { supabase, adminId } = await requireAdmin()

  const { data: customer } = await supabase
    .from('profiles')
    .select('full_name, email')
    .eq('id', customerId)
    .maybeSingle()
  const customerEmail = customer?.email?.trim() || null

  const { data: inserted, error } = await supabase
    .from('verification_events')
    .insert({
      user_id:       customerId,
      actor_user_id: adminId,
      actor_role:    'admin',
      event_type:    'message',
      from_status:   null,
      to_status:     null,
      title:         'Message from Admin',
      body:          message.trim(),
      email_status:  customerEmail ? 'pending' : 'skipped',
      admin_read_at: new Date().toISOString(), // admin sent it, so already read by admin
    })
    .select('id')
    .single()

  if (error || !inserted) {
    console.error('[sendAdminChatMessage] Insert failed:', error)
    throw new Error('Failed to send message. Please try again.')
  }

  // Also email the customer. The chat message is already saved, so an email
  // problem must never make the send fail.
  if (customerEmail) {
    try {
      await enqueueAdminChatMessageEmail({
        eventId: inserted.id,
        customerId,
        customerName: customer?.full_name?.trim() || 'Pilot',
        customerEmail,
        messageBody: message.trim(),
      })
    } catch (emailErr) {
      console.error('[sendAdminChatMessage] Email enqueue failed (non-fatal):', emailErr)
      await supabase.from('verification_events').update({ email_status: 'failed' }).eq('id', inserted.id)
    }
  }

  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/admin/messages')
  revalidatePath('/dashboard')

  void emitChatMessage(customerId)
  void emitOpsChanged()
}

// ─── Mark admin chat messages as read ────────────────────────────────────────
// Called when admin opens the chat panel for a customer.
// Marks all customer-sent events for this customer as read by admin.

export async function markAdminChatRead(customerId: string): Promise<void> {
  const { supabase } = await requireAdmin()
  const now = new Date().toISOString()

  await supabase
    .from('verification_events')
    .update({ admin_read_at: now })
    .eq('user_id', customerId)
    .eq('actor_role', 'customer')
    .is('admin_read_at', null)
  // Non-throwing — read-marking failure is not critical

  void emitChatRead(customerId)
}

// ─── Admin inbox: thread list ─────────────────────────────────────────────────
// Returns ThreadSummary rows for customers (including those with no chat history).
// Sorted: unread first, then latest message timestamp desc (nulls last).

async function buildAdminThreadSummaries(): Promise<ThreadSummary[]> {
  const { supabase } = await requireAdmin()

  const { data: customers } = await supabase
    .from('profiles')
    .select('id, full_name, email, verification_status')
    .eq('role', 'customer')

  if (!customers || customers.length === 0) return []

  const customerIds = customers.map((c) => c.id)

  const { data: events } = await supabase
    .from('verification_events')
    .select('user_id, body, created_at, actor_role, admin_read_at, event_type')
    .in('user_id', customerIds)
    .in('event_type', ['message', 'on_hold'])
    .not('body', 'is', null)
    .order('created_at', { ascending: false })

  const agg = new Map<
    string,
    {
      latestEvent: NonNullable<typeof events>[number]
      unreadCount: number
      total: number
    }
  >()

  for (const ev of events ?? []) {
    if (!agg.has(ev.user_id)) {
      agg.set(ev.user_id, { latestEvent: ev, unreadCount: 0, total: 0 })
    }
    const entry = agg.get(ev.user_id)!
    entry.total++
    if (ev.actor_role === 'customer' && !ev.admin_read_at) {
      entry.unreadCount++
    }
  }

  const threads: ThreadSummary[] = customers.map((c) => {
    const a = agg.get(c.id)
    return {
      customerId: c.id,
      customerName: c.full_name,
      customerEmail: c.email,
      verificationStatus: c.verification_status,
      lastMessageBody: a?.latestEvent.body ?? null,
      lastMessageAt: a?.latestEvent.created_at ?? null,
      lastMessageRole: (a?.latestEvent.actor_role as ActorRole | undefined) ?? null,
      unreadCount: a?.unreadCount ?? 0,
      totalMessages: a?.total ?? 0,
    }
  })

  threads.sort((a, b) => {
    if (a.unreadCount > 0 && b.unreadCount === 0) return -1
    if (a.unreadCount === 0 && b.unreadCount > 0) return 1
    return new Date(b.lastMessageAt ?? 0).getTime() - new Date(a.lastMessageAt ?? 0).getTime()
  })

  return threads
}

function applyThreadListFilter(
  threads: ThreadSummary[],
  filter: AdminThreadListFilter = 'all',
): ThreadSummary[] {
  if (filter === 'all') return threads
  if (filter === 'unread') return threads.filter((t) => t.unreadCount > 0)
  return threads.filter((t) => t.verificationStatus === filter)
}

export async function getAdminThreadListPage(opts?: {
  offset?: number
  limit?: number
  filter?: AdminThreadListFilter
}): Promise<AdminThreadListPage> {
  const offset = Math.max(0, opts?.offset ?? 0)
  const limit = Math.max(1, Math.min(opts?.limit ?? ADMIN_THREAD_PAGE_SIZE, 100))
  const filter = opts?.filter ?? 'all'

  const all = applyThreadListFilter(await buildAdminThreadSummaries(), filter)
  const threads = all.slice(offset, offset + limit)

  return {
    threads,
    hasMore: offset + threads.length < all.length,
    total: all.length,
  }
}

/** Full list helper (realtime refresh / legacy callers). */
export async function getAdminThreadList(
  filter: AdminThreadListFilter = 'all',
): Promise<ThreadSummary[]> {
  return applyThreadListFilter(await buildAdminThreadSummaries(), filter)
}

// ─── Admin inbox: single thread ───────────────────────────────────────────────
// Returns all chat events for one customer, chronological order.

export async function getAdminThread(customerId: string): Promise<VerificationEvent[]> {
  const { supabase } = await requireAdmin()

  const { data } = await supabase
    .from('verification_events')
    .select('*')
    .eq('user_id', customerId)
    .in('event_type', ['message', 'on_hold'])
    .not('body', 'is', null)
    .order('created_at', { ascending: true })

  return (data ?? []) as VerificationEvent[]
}

// ─── Admin inbox: total unread count ─────────────────────────────────────────
// Fast scalar count of unread customer chat events (message / on_hold with body).
// Must match buildAdminThreadSummaries unread logic so the Action Queue /
// sidebar "Messages" badge agrees with the inbox Unread filter.

export async function getAdminUnreadCount(): Promise<number> {
  try {
    const { supabase } = await requireAdmin()

    const { count } = await supabase
      .from('verification_events')
      .select('id', { count: 'exact', head: true })
      .eq('actor_role', 'customer')
      .in('event_type', ['message', 'on_hold'])
      .not('body', 'is', null)
      .is('admin_read_at', null)

    return count ?? 0
  } catch {
    // Soft-fail for badge sync when Supabase/auth is briefly unreachable.
    return 0
  }
}

/**
 * Soft realtime sync for sidebar badges — avoids full admin page RSC refresh.
 * Returns null on auth/network failure so the client can keep last-known badges
 * without surfacing a 500 from requireAdmin().
 */
export async function getAdminShellBadges(): Promise<{
  unreadMessageCount: number
  actionCounts: Record<string, number>
} | null> {
  try {
    await requireAdmin()
    return await getCachedAdminShellBadges()
  } catch (err) {
    console.warn(
      '[getAdminShellBadges] soft-fail:',
      err instanceof Error ? err.message : err,
    )
    return null
  }
}

// ─── Customer search ──────────────────────────────────────────────────────────

export async function searchCustomers(
  query: string
): Promise<Array<{ id: string; full_name: string | null; email: string | null; pilot_arn: string | null; verification_status: string }>> {
  if (!query.trim()) return []
  const { supabase } = await requireAdmin()

  const { data } = await supabase
    .from('profiles')
    .select('id, full_name, email, pilot_arn, verification_status')
    .eq('role', 'customer')
    .ilike('full_name', `%${query.trim()}%`)
    .limit(8)

  return data ?? []
}

// ─── Pilot Metadata Management ────────────────────────────────────────────────

export async function updateCustomerPilotArn(customerId: string, pilotArn: string): Promise<void> {
  if (!pilotArn.trim()) throw new Error('VALIDATION: Pilot ARN cannot be empty.')
  
  const { supabase, adminId } = await requireAdmin()

  // Update profile
  const { error } = await supabase
    .from('profiles')
    .update({ pilot_arn: pilotArn.trim() })
    .eq('id', customerId)
    .eq('role', 'customer')

  if (error) {
    console.error('[updateCustomerPilotArn] Failed:', error)
    throw new Error('Failed to update Pilot ARN. Please try again.')
  }

  // Audit event
  await supabase.from('verification_events').insert({
    user_id: customerId,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'message', // using message as a generic audit bucket for metadata change for now
    title: 'Pilot ARN Updated',
    body: `Admin updated Pilot ARN to: ${pilotArn.trim()}`,
    email_status: 'skipped'
  })

  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/admin/customers/all')
  revalidatePath('/admin')

  void emitVerificationUpdated(customerId)
}

export async function updateDocumentExpiryDate(documentId: string, customerId: string, expiryDate: string | null): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  const { error } = await supabase
    .from('user_documents')
    .update({ expiry_date: expiryDate })
    .eq('id', documentId)
    .eq('user_id', customerId)

  if (error) {
    console.error('[updateDocumentExpiryDate] Failed:', error)
    throw new Error('Failed to update document expiry date.')
  }

  // Audit event
  await supabase.from('verification_events').insert({
    user_id: customerId,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: 'message',
    title: 'Document Expiry Updated',
    body: `Admin updated document expiry date to: ${expiryDate || 'None'}`,
    email_status: 'skipped'
  })

  revalidatePath(`/admin/users/${customerId}`)

  void emitVerificationUpdated(customerId)
}

// ─── Customer Credits ──────────────────────────────────────────────────────────

export async function getCustomerCreditBalance(customerId: string): Promise<number> {
  const { supabase } = await requireAdmin()

  const { data, error } = await supabase
    .from('customer_credit_balances')
    .select('balance_cents')
    .eq('customer_id', customerId)
    .single()

  if (error && error.code !== 'PGRST116') {
    console.error('[getCustomerCreditBalance] Failed to fetch balance:', error)
    throw new Error('Failed to fetch customer credit balance.')
  }

  return data?.balance_cents ?? 0
}

export async function getCustomerCreditTransactions(customerId: string) {
  const { supabase } = await requireAdmin()

  const { data, error } = await supabase
    .from('customer_payment_ledger')
    .select('*')
    .eq('customer_id', customerId)
    .in('entry_type', ['advance_credit', 'advance_applied', 'refund', 'manual_adjustment', 'credit_reversed', 'credit_refunded', 'bank_transfer'])
    .order('created_at', { ascending: false })

  if (error) {
    console.error('[getCustomerCreditTransactions] Failed to fetch transactions:', error)
    throw new Error('Failed to fetch customer credit transactions.')
  }

  return data ?? []
}

export async function recordAdvancePayment(
  customerId: string,
  amountDollars: number,
  paymentMethod: string,
  receivedAt: string,
  reference?: string,
  note?: string
): Promise<void> {
  if (amountDollars <= 0) {
    throw new Error('VALIDATION: Amount must be greater than 0.')
  }

  const { supabase, adminId } = await requireAdmin()
  const amountCents = Math.round(amountDollars * 100)

  const { error } = await supabase
    .from('customer_payment_ledger')
    .insert({
      customer_id: customerId,
      amount_cents: amountCents,
      entry_type: 'advance_credit',
      payment_method: paymentMethod,
      note: note || `Advance payment received. Ref: ${reference || 'N/A'}`,
      created_by: adminId,
      created_at: receivedAt || new Date().toISOString(),
    })

  if (error) {
    console.error('[recordAdvancePayment] Failed to record advance payment:', error)
    throw new Error('Failed to record advance payment.')
  }

  revalidatePath(`/admin/customers/ledger`)
  revalidatePath(`/admin/users/${customerId}`)

  void emitLedgerUpdated(customerId)
}

export async function reverseCreditEntry(ledgerId: string, reason: string): Promise<void> {
  const { supabase, adminId } = await requireAdmin()

  if (!reason || reason.trim() === '') {
    throw new Error('VALIDATION: Reason is required for reversal.')
  }

  const { data: ledgerEntry } = await supabase
    .from('customer_payment_ledger')
    .select('customer_id')
    .eq('id', ledgerId)
    .single()

  const { error } = await supabase.rpc('reverse_customer_credit_atomic', {
    p_ledger_id: ledgerId,
    p_reason: reason.trim()
  })

  if (error) {
    console.error('[reverseCreditEntry] Failed:', error)
    throw new Error(error.message || 'Failed to reverse credit entry.')
  }

  revalidatePath(`/admin/customers/ledger`)

  if (ledgerEntry?.customer_id) {
    void emitLedgerUpdated(ledgerEntry.customer_id)
  }
}

export async function recordRefund(
  customerId: string,
  amountDollars: number,
  paymentMethod: string,
  reference: string,
  note: string
): Promise<void> {
  if (amountDollars <= 0) {
    throw new Error('VALIDATION: Refund amount must be greater than 0.')
  }

  const { supabase, adminId } = await requireAdmin()
  const amountCents = Math.round(amountDollars * 100)

  const { error } = await supabase.rpc('record_customer_refund_atomic', {
    p_customer_id: customerId,
    p_amount_cents: amountCents,
    p_payment_method: paymentMethod,
    p_reference: reference.trim(),
    p_note: note.trim()
  })

  if (error) {
    console.error('[recordRefund] Failed:', error)
    throw new Error(error.message || 'Failed to record refund.')
  }

  revalidatePath(`/admin/customers/ledger`)
  revalidatePath(`/admin/users/${customerId}`)

  void emitLedgerUpdated(customerId)
}

// ─── Update account status ────────────────────────────────────────────────────
// Admin blocks, unblocks, or archives a customer account.
// 'blocked'  → customer cannot create any new bookings.
// 'archived' → hidden from active queues; soft-deleted state.
// 'active'   → normal account.

export async function updateAccountStatus(
  customerId: string,
  status: 'active' | 'blocked' | 'archived',
  reason?: string,
) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()

  const { data: current } = await supabase
    .from('profiles')
    .select('account_status, full_name, admin_review_note')
    .eq('id', customerId)
    .single()

  const { error } = await supabase
    .from('profiles')
    .update({
      account_status:    status,
      admin_review_note: reason === undefined ? (current?.admin_review_note ?? null) : (reason.trim() || null),
      reviewed_at:       now,
      reviewed_by:       adminId,
      updated_at:        now,
    })
    .eq('id', customerId)

  if (error) {
    console.error('[updateAccountStatus] Failed:', error)
    throw new Error('Failed to update account status.')
  }

  const statusEventMap: Record<'active' | 'blocked' | 'archived', { title: string; body: string }> = {
    active: {
      title: 'Customer unblocked by admin',
      body: 'An admin restored account access. Standard booking and checkout access now follows the customer’s current clearance and document status.',
    },
    blocked: {
      title: 'Customer blocked by admin',
      body: reason?.trim() || 'An admin blocked this account from further platform access.',
    },
    archived: {
      title: 'Customer archived by admin',
      body: reason?.trim() || 'An admin archived this customer account.',
    },
  }

  if (current?.account_status !== status) {
    await supabase.from('verification_events').insert({
      user_id: customerId,
      actor_user_id: adminId,
      actor_role: 'admin',
      event_type: 'message',
      title: statusEventMap[status].title,
      body: statusEventMap[status].body,
      email_status: 'skipped',
    })
  }

  revalidatePath('/admin/customers')
  revalidatePath('/admin/customers/all')
  revalidatePath('/admin/customers/blocked')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/admin')
  revalidatePath('/dashboard')

  void emitVerificationUpdated(customerId)
  void emitOpsChanged()
  if (status === 'blocked') {
    void emitClearanceUpdated(customerId)
  }
}

// ─── Update pilot clearance status ───────────────────────────────────────────
// Admin power override (friend path): sets clearance without the full
// confirm → mark completed → outcome → payment flow. Cascades docs,
// open checkout bookings, historical evidence, notifications, and sockets.

export async function updatePilotClearanceStatus(
  customerId: string,
  status: string,
  note?: string,
) {
  const { supabase, adminId } = await requireAdmin()
  const now = new Date().toISOString()
  const trimmedNote = note?.trim() || null

  const ALLOWED = [
    'checkout_required',
    'checkout_requested',
    'checkout_confirmed',
    'checkout_completed_under_review',
    'checkout_payment_required',
    'cleared_to_fly',
    'additional_checkout_required',
    'checkout_reschedule_required',
    'not_currently_eligible',
  ]

  if (!ALLOWED.includes(status)) {
    throw new Error(`VALIDATION: Invalid clearance status: ${status}`)
  }

  // ── 1. Auto-approve uploaded required docs (bypass doc review) ────────────
  let docsApproved = false
  if (
    status === 'cleared_to_fly' ||
    status === 'checkout_required' ||
    status === 'additional_checkout_required' ||
    status === 'not_currently_eligible'
  ) {
    const { data: uploadedDocs, error: docsFetchError } = await supabase
      .from('user_documents')
      .select('id, document_type, status')
      .eq('user_id', customerId)
      .eq('status', 'uploaded')
      .in('document_type', [...OVERRIDE_APPROVABLE_DOC_TYPES])

    if (docsFetchError) {
      throw new Error(`Failed to load documents for clearance override: ${docsFetchError.message}`)
    }

    const ids = (uploadedDocs ?? []).map((d) => d.id)
    if (ids.length > 0) {
      const { error: docsUpdateError } = await supabase
        .from('user_documents')
        .update({
          status: 'approved',
          review_notes: trimmedNote || 'Auto-approved via admin clearance override.',
          reviewed_at: now,
        })
        .in('id', ids)
        .eq('user_id', customerId)

      if (docsUpdateError) {
        throw new Error(`Failed to auto-approve documents: ${docsUpdateError.message}`)
      }
      docsApproved = true
    }
  }

  // ── 2. Resolve open mid-flow checkout bookings ────────────────────────────
  const { data: openBookings, error: bookingsFetchError } = await supabase
    .from('bookings')
    .select('id, status, aircraft_id, booking_type')
    .eq('booking_owner_user_id', customerId)
    .eq('booking_type', 'checkout')
    .in('status', [...MID_FLOW_CHECKOUT_STATUSES])

  if (bookingsFetchError) {
    throw new Error(`Failed to load checkout bookings: ${bookingsFetchError.message}`)
  }

  const touchedBookingIds: string[] = []
  const settledPayments: Array<{ bookingId: string; invoiceId: string }> = []

  for (const booking of openBookings ?? []) {
    const action = resolveCheckoutBookingAction(status, booking.status)
    if (!action) continue

    const oldStatus = booking.status

    if (action === 'complete') {
      const { error: bookingUpdateErr } = await supabase
        .from('bookings')
        .update({
          status: 'completed',
          checkout_lifecycle_status: 'completed',
          updated_at: now,
          admin_notes: trimmedNote || `Completed via admin clearance override (${status}).`,
        })
        .eq('id', booking.id)

      if (bookingUpdateErr) {
        throw new Error(`Failed to complete checkout booking ${booking.id}.`)
      }

      await supabase
        .from('schedule_blocks')
        .update({ status: 'cancelled' })
        .eq('related_booking_id', booking.id)
        .eq('status', 'active')

      // Mirror "Mark as Already Paid": settle/create a paid checkout invoice
      // so Charges & payment shows Paid in full (not Awaiting payment).
      const settled = await settleClearanceOverrideInvoice({
        supabase,
        adminId,
        customerId,
        bookingId: booking.id,
        outcome: status,
        note: trimmedNote,
        now,
      })
      settledPayments.push({ bookingId: booking.id, invoiceId: settled.invoiceId })

      await supabase.from('booking_status_history').insert({
        booking_id: booking.id,
        old_status: oldStatus,
        new_status: 'completed',
        changed_by_user_id: adminId,
        note: `Admin clearance override: ${status}.`,
      })

      if (status === 'cleared_to_fly') {
        await supabase.from('booking_audit_events').insert([
          {
            booking_id: booking.id,
            aircraft_id: booking.aircraft_id,
            actor_user_id: adminId,
            actor_role: 'admin',
            event_type: 'checkout_manual_completion_started',
            event_summary: 'Admin initiated clearance override (cleared_to_fly).',
            new_value: {
              outcome: 'cleared_to_fly',
              source: 'clearance_override',
            },
          },
          {
            booking_id: booking.id,
            aircraft_id: booking.aircraft_id,
            actor_user_id: adminId,
            actor_role: 'admin',
            event_type: 'checkout_manual_completion_submitted',
            event_summary: 'Checkout completed via admin clearance override: cleared_to_fly.',
            new_value: {
              outcome: 'cleared_to_fly',
              pilot_clearance_status: 'cleared_to_fly',
              booking_status: 'completed',
              source: 'clearance_override',
              invoice_created: settled.created,
              invoice_id: settled.invoiceId,
              payment_required: false,
              payment_settled: true,
            },
          },
        ])
      } else {
        await supabase.from('booking_audit_events').insert([
          {
            booking_id: booking.id,
            aircraft_id: booking.aircraft_id,
            actor_user_id: adminId,
            actor_role: 'admin',
            event_type: 'checkout_manual_completion_started',
            event_summary: `Admin initiated clearance override (${status}).`,
            new_value: {
              outcome: status,
              source: 'clearance_override',
            },
          },
          {
            booking_id: booking.id,
            aircraft_id: booking.aircraft_id,
            actor_user_id: adminId,
            actor_role: 'admin',
            event_type: 'checkout_manual_completion_submitted',
            event_summary: `Checkout completed via admin clearance override: ${status}.`,
            new_value: {
              outcome: status,
              pilot_clearance_status: status,
              booking_status: 'completed',
              source: 'clearance_override',
              invoice_created: settled.created,
              invoice_id: settled.invoiceId,
              payment_required: false,
              payment_settled: true,
            },
          },
          {
            booking_id: booking.id,
            aircraft_id: booking.aircraft_id,
            actor_user_id: adminId,
            actor_role: 'admin',
            event_type: 'checkout_outcome_recorded',
            event_summary: `Checkout outcome recorded via admin clearance override: ${status}.`,
            new_value: {
              outcome: status,
              pilot_clearance_status: status,
              booking_status: 'completed',
              source: 'clearance_override',
              invoice_created: settled.created,
              invoice_id: settled.invoiceId,
              payment_required: false,
              payment_settled: true,
            },
          },
        ])
      }
    } else {
      // cancel
      const { error: bookingUpdateErr } = await supabase
        .from('bookings')
        .update({
          status: 'cancelled',
          checkout_lifecycle_status: 'cancelled_by_admin',
          updated_at: now,
          admin_notes: trimmedNote || `Cancelled via admin clearance override (${status}).`,
        })
        .eq('id', booking.id)

      if (bookingUpdateErr) {
        throw new Error(`Failed to cancel checkout booking ${booking.id}.`)
      }

      await supabase
        .from('schedule_blocks')
        .update({ status: 'cancelled' })
        .eq('related_booking_id', booking.id)
        .eq('status', 'active')

      await supabase
        .from('checkout_invoices')
        .update({ status: 'void', updated_at: now })
        .eq('booking_id', booking.id)
        .eq('status', 'payment_required')

      await supabase.from('booking_status_history').insert({
        booking_id: booking.id,
        old_status: oldStatus,
        new_status: 'cancelled',
        changed_by_user_id: adminId,
        note: `Admin clearance override cancelled open checkout: ${status}.`,
      })

      await supabase.from('booking_audit_events').insert({
        booking_id: booking.id,
        aircraft_id: booking.aircraft_id,
        actor_user_id: adminId,
        actor_role: 'admin',
        event_type: 'checkout_cancelled',
        event_summary: `Checkout cancelled via admin clearance override: ${status}.`,
        new_value: {
          outcome: status,
          pilot_clearance_status: status,
          booking_status: 'cancelled',
          checkout_lifecycle_status: 'cancelled_by_admin',
          source: 'clearance_override',
        },
      })
    }

    touchedBookingIds.push(booking.id)
    revalidatePath(`/admin/bookings/requests/${booking.id}`)
    revalidatePath(`/dashboard/bookings/${booking.id}`)
  }

  // ── 3. Profile clearance ──────────────────────────────────────────────────
  const { error } = await supabase
    .from('profiles')
    .update({
      pilot_clearance_status: status,
      admin_review_note:      trimmedNote,
      reviewed_at:            now,
      reviewed_by:            adminId,
      updated_at:             now,
    })
    .eq('id', customerId)

  if (error) {
    console.error('[updatePilotClearanceStatus] Failed:', error)
    throw new Error('Failed to update pilot clearance status.')
  }

  // ── 4. Historical clearance evidence ──────────────────────────────────────
  const { error: deactivateError } = await supabase
    .from('historical_checkout_completions')
    .update({ is_active: false, updated_at: now })
    .eq('customer_id', customerId)
    .eq('is_active', true)

  if (deactivateError) {
    throw new Error(`Failed to deactivate prior historical checkout record: ${deactivateError.message}`)
  }

  if (status === 'cleared_to_fly') {
    const { error: insertError } = await supabase
      .from('historical_checkout_completions')
      .insert({
        customer_id: customerId,
        checkout_date: now.split('T')[0],
        checkout_outcome: 'cleared_to_fly',
        admin_notes: trimmedNote || 'Cleared via admin clearance override (no checkout flight on file).',
        recorded_by_admin_id: adminId,
        linked_aircraft_flight_log_id: null,
        created_flight_log: false,
        source: 'historical_admin',
        is_active: true,
        updated_at: now,
      })

    if (insertError) {
      throw new Error(`Failed to record historical checkout clearance: ${insertError.message}`)
    }
  }

  // ── 5. Customer-visible notification ──────────────────────────────────────
  const notification = clearanceOverrideNotification(status)
  await supabase.from('verification_events').insert({
    user_id: customerId,
    actor_user_id: adminId,
    actor_role: 'admin',
    event_type: status === 'cleared_to_fly' ? 'approved' : 'message',
    request_kind: 'booking_update',
    title: notification.title,
    body: notification.body,
    is_read: false,
    email_status: 'skipped',
  })

  // ── 6. Revalidate ─────────────────────────────────────────────────────────
  revalidatePath('/admin/customers')
  revalidatePath('/admin/customers/all')
  revalidatePath(`/admin/users/${customerId}`)
  revalidatePath('/admin/bookings/checkout')
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings')
  revalidatePath('/dashboard/documents')

  // ── 7. Sockets ────────────────────────────────────────────────────────────
  void emitClearanceUpdated(customerId)
  void emitOpsChanged()
  if (docsApproved) {
    void emitVerificationUpdated(customerId)
  }
  for (const bookingId of touchedBookingIds) {
    void emitBookingChanged({ bookingId, userId: customerId })
  }
  for (const payment of settledPayments) {
    void emitPaymentUpdated({
      userId: customerId,
      bookingId: payment.bookingId,
      invoiceId: payment.invoiceId,
    })
  }
  if (settledPayments.length > 0) {
    void emitLedgerUpdated(customerId)
  }
}
