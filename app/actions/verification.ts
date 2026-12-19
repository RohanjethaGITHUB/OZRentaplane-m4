'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { validateFlightReviewDate } from '@/lib/utils/flight-review'
import {
  sendVerificationEmail,
  buildSubmittedEmail,
} from '@/lib/email'
import {
  emitVerificationUpdated,
  emitChatMessage,
  emitChatRead,
  emitOpsChanged,
} from '@/lib/realtime/emit'

type UpdateDocumentStatusInput = {
  documentId: string
  userId: string
  status: 'uploaded' | 'approved' | 'rejected'
  reviewNotes?: string
}

type BulkUpdateDocumentStatusInput = {
  userId: string
  status: 'approved' | 'rejected'
  reviewNotes?: string
}

type BulkUpdateDocumentStatusResult =
  | { success: true; updatedCount: number; skippedCount: number; requiredCount: number }
  | { success: false; error: string }

type UserDocumentRow = {
  id: string
  document_type: string
  created_at: string
}

const REQUIRED_DOCUMENT_TYPES = ['pilot_licence', 'medical_certificate', 'photo_id'] as const

function revalidateVerificationPaths(userId: string) {
  revalidatePath('/dashboard/documents')
  revalidatePath('/dashboard')
  revalidatePath('/dashboard/bookings/new')
  revalidatePath('/dashboard/checkout')
  revalidatePath(`/admin/users/${userId}`)
  revalidatePath(`/admin/users/${userId}/documents`)
  revalidatePath('/admin/bookings')
  revalidatePath('/admin/bookings/on-hold')
  revalidatePath('/admin/bookings/checkout')
  revalidatePath('/admin/bookings/requests')
}

async function applyDocumentStatusUpdate(
  supabase: Awaited<ReturnType<typeof createClient>>,
  adminId: string,
  input: UpdateDocumentStatusInput,
): Promise<{ success: true } | { success: false; error: string }> {
  const reviewNotes = input.reviewNotes?.trim() || null

  if (input.status === 'rejected' && !reviewNotes) {
    return { success: false, error: 'VALIDATION: A rejection message is required.' }
  }

  const updatedRow = {
    status: input.status,
    review_notes: input.status === 'uploaded' ? null : reviewNotes,
    reviewed_at: input.status === 'uploaded' ? null : new Date().toISOString(),
  }

  const { error: updateError } = await supabase
    .from('user_documents')
    .update(updatedRow)
    .eq('id', input.documentId)
    .eq('user_id', input.userId)

  if (updateError) {
    return { success: false, error: updateError.message || 'Failed to update document status.' }
  }

  if (input.status === 'rejected') {
    const bodyBase = 'One of your documents has been rejected. Please upload a corrected version.'
    const body = reviewNotes ? `${bodyBase} Note from admin: ${reviewNotes}` : bodyBase

    const { error: eventError } = await supabase
      .from('verification_events')
      .insert({
        event_type: 'rejected',
        actor_role: 'admin',
        actor_user_id: adminId,
        user_id: input.userId,
        title: 'A document requires your attention',
        body,
        email_status: 'pending',
      })

    if (eventError) {
      return { success: false, error: eventError.message || 'Document was rejected, but notification failed.' }
    }

    // Checkout requests stay in checkout_requested so admins can keep reviewing
    // docs in place. The DB trigger historically put them on hold; undo that.
    const { data: heldCheckoutRequests } = await supabase
      .from('bookings')
      .select('id')
      .eq('booking_owner_user_id', input.userId)
      .eq('status', 'on_hold_pending_documents')
      .eq('pre_hold_status', 'checkout_requested')

    for (const held of heldCheckoutRequests ?? []) {
      const { error: restoreError } = await supabase
        .from('bookings')
        .update({
          status: 'checkout_requested',
          pre_hold_status: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', held.id)
        .eq('status', 'on_hold_pending_documents')

      if (!restoreError) {
        await supabase.from('booking_status_history').insert({
          booking_id: held.id,
          old_status: 'on_hold_pending_documents',
          new_status: 'checkout_requested',
          changed_by_user_id: adminId,
          note: 'Kept checkout_requested after document rejection so review can continue in place.',
        })
        revalidatePath(`/admin/bookings/requests/${held.id}`)
      }
    }
  }

  return { success: true }
}

// ─── Submit for review ────────────────────────────────────────────────────────
// Called when customer submits or resubmits their documents.
// For on_hold clarification requests the doc check is relaxed — the customer
// may have already uploaded all docs and just needs to reply and resubmit.

export async function submitForReview(skipDocCheck = false) {
  const supabase = await createClient()

  // 1. Authenticate
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  // 2. Fetch current profile
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('verification_status, full_name')
    .eq('id', user.id)
    .single()

  if (profileError) throw new Error('Failed to fetch profile')

  const fromStatus   = profile?.verification_status ?? 'not_started'
  const customerName = profile?.full_name ?? 'Pilot'
  const isResubmit   = fromStatus === 'on_hold' || fromStatus === 'rejected'

  // 3. Verify required documents (skippable for clarification resubmits)
  if (!skipDocCheck) {
    const { data: docs, error: fetchError } = await supabase
      .from('user_documents')
      .select('document_type')
      .eq('user_id', user.id)

    if (fetchError) throw new Error('Failed to verify documents')

    const hasLicence = docs?.some(d => d.document_type === 'pilot_licence')
    const hasMedical = docs?.some(d => d.document_type === 'medical_certificate')
    const hasId      = docs?.some(d => d.document_type === 'photo_id')

    if (!hasLicence || !hasMedical || !hasId) {
      throw new Error('Missing required verification documents')
    }
  }

  // 4. Update verification_status to pending_review
  const { error: updateError } = await supabase
    .from('profiles')
    .update({ verification_status: 'pending_review' })
    .eq('id', user.id)
    .in('verification_status', ['not_started', 'rejected', 'on_hold'])

  if (updateError) throw new Error('Failed to update verification status')

  // 5. Insert customer-visible event
  const eventTitle = isResubmit
    ? 'Documents Resubmitted for Review'
    : 'Documents Submitted for Review'
  const eventBody = isResubmit
    ? 'Your updated documents have been submitted and are now pending review. You will be notified once a decision has been made.'
    : 'Your verification documents have been submitted and are now pending review. You will be notified once a decision has been made.'

  const { data: event } = await supabase
    .from('verification_events')
    .insert({
      user_id:       user.id,
      actor_user_id: user.id,
      actor_role:    'customer',
      event_type:    isResubmit ? 'resubmitted' : 'submitted',
      from_status:   fromStatus,
      to_status:     'pending_review',
      title:         eventTitle,
      body:          eventBody,
      email_status:  'pending',
    })
    .select('id')
    .single()

  // 6. Send email confirmation (non-blocking)
  const customerEmail = user.email ?? null
  if (customerEmail) {
    const { subject, html } = buildSubmittedEmail(customerName, isResubmit)
    const { status: emailStatus } = await sendVerificationEmail(customerEmail, subject, html)
    if (event?.id) {
      await supabase
        .from('verification_events')
        .update({
          email_status:  emailStatus,
          email_sent_at: emailStatus === 'sent' ? new Date().toISOString() : null,
        })
        .eq('id', event.id)
    }
  }

  // 7. Revalidate
  revalidatePath('/dashboard')
  revalidatePath('/admin')
  revalidatePath('/admin/pending-verifications')
  revalidatePath('/admin/on-hold')
  revalidatePath('/admin/customers/all')

  void emitVerificationUpdated(user.id)
  void emitOpsChanged()
}

// ─── Customer chat message ────────────────────────────────────────────────────
// Customer sends a message in their verification thread.
// This does NOT change verification_status — it just adds a message event.
// Available whenever the customer has started the process (not_started blocked).
// The admin will see it as unread when they open the detail page.

export async function sendCustomerReply(message: string): Promise<void> {
  if (!message.trim()) {
    throw new Error('VALIDATION: Message cannot be empty.')
  }

  const supabase = await createClient()

  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { data: profile } = await supabase
    .from('profiles')
    .select('verification_status')
    .eq('id', user.id)
    .single()

  const currentStatus = profile?.verification_status ?? 'not_started'

  const { error: insertError } = await supabase
    .from('verification_events')
    .insert({
      user_id:       user.id,
      actor_user_id: user.id,
      actor_role:    'customer',
      event_type:    'message',
      from_status:   currentStatus,
      to_status:     currentStatus,  // status unchanged
      title:         'Customer Message',
      body:          message.trim(),
      email_status:  'skipped',  // customer-initiated, no email to customer
      // admin_read_at left NULL so admin sees it as unread
    })

  if (insertError) {
    console.error('[sendCustomerReply] Insert failed:', insertError)
    throw new Error('Failed to send message. Please try again.')
  }

  revalidatePath('/dashboard')
  revalidatePath(`/admin/users/${user.id}`)

  void emitChatMessage(user.id)
  void emitOpsChanged()
}

// ─── Mark customer messages as read ──────────────────────────────────────────
// Called when customer opens the Messages tab or Verification Updates section.
// Marks all unread admin events for this customer as read (is_read = true).

export async function markCustomerMessagesRead(): Promise<void> {
  const supabase = await createClient()

  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return  // Non-throwing — read-marking is not critical

  await supabase
    .from('verification_events')
    .update({ is_read: true })
    .eq('user_id', user.id)
    .eq('is_read', false)
  // No revalidatePath needed — this is a background read-state update

  void emitChatRead(user.id)
}

/** Lightweight unread badge count for soft realtime nav updates (no full RSC refresh). */
export async function getCustomerUnreadMessageCount(): Promise<number> {
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) return 0

  const { count } = await supabase
    .from('verification_events')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .eq('actor_role', 'admin')
    .in('event_type', ['message', 'on_hold'])
    .eq('is_read', false)
    .not('body', 'is', null)

  return count ?? 0
}

/** Unread count plus a short preview of the newest unread admin message (for the nav pop-up). */
export async function getCustomerUnreadMessageSummary(): Promise<{ count: number; preview: string | null }> {
  const supabase = await createClient()
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser()
  if (authError || !user) return { count: 0, preview: null }

  const { data, count } = await supabase
    .from('verification_events')
    .select('body', { count: 'exact' })
    .eq('user_id', user.id)
    .eq('actor_role', 'admin')
    .in('event_type', ['message', 'on_hold'])
    .eq('is_read', false)
    .not('body', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)

  const body = (data?.[0]?.body as string | null | undefined)?.trim() ?? ''
  return { count: count ?? 0, preview: body ? (body.length > 110 ? `${body.slice(0, 110)}…` : body) : null }
}

// ─── Save last flight review date ─────────────────────────────────────────────
// Customer records their most recent flight review date.
// Stored on profiles.last_flight_date — shared between the Documents page,
// checkout flow, and standard booking form.

export async function saveLastFlightDate(dateStr: string): Promise<{ success: true } | { error: string }> {
  const trimmed = dateStr.trim()

  const validationError = validateFlightReviewDate(trimmed)
  if (validationError) return { error: validationError }

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { error: 'Unauthorized' }

  console.log('saveLastFlightDate:start', {
    userId: user.id,
    dateStr: trimmed,
  })

  const { data, error } = await supabase
    .from('profiles')
    .update({ last_flight_date: trimmed })
    .eq('id', user.id)
    .select('id, last_flight_date')

  console.log('saveLastFlightDate:', {
    userId: user.id,
    dateStr: trimmed,
    error,
    data,
  })

  if (error) return { error: 'Failed to save flight review date. Please try again.' }

  revalidatePath('/dashboard/documents')
  revalidatePath('/dashboard/checkout')
  revalidatePath('/dashboard/bookings/new')
  revalidatePath('/dashboard')
  return { success: true }
}

// ─── Save customer ARN ────────────────────────────────────────────────────────
// Customer enters their own Aviation Reference Number during verification.
// Stored on profiles.pilot_arn — admin can also set/override this separately.

export async function saveCustomerArn(arn: string): Promise<void> {
  const trimmed = arn.trim()
  if (!trimmed) throw new Error('VALIDATION: ARN cannot be empty.')
  if (trimmed.length > 20) throw new Error('VALIDATION: ARN must be 20 characters or fewer.')

  const supabase = await createClient()

  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) throw new Error('Unauthorized')

  const { error } = await supabase
    .from('profiles')
    .update({ pilot_arn: trimmed })
    .eq('id', user.id)

  if (error) throw new Error('Failed to save ARN. Please try again.')

  revalidatePath('/dashboard/documents')
  revalidatePath('/dashboard/settings')
  revalidatePath('/dashboard/bookings/new')
}

// ─── Save customer phone number ───────────────────────────────────────────────
// Customer enters country code and phone number during onboarding/verification
// if not already present on profiles.

export async function saveCustomerPhone(input: {
  phoneCountryCode?: string
  phoneNumber: string
}): Promise<{ success: true } | { error: string }> {
  const phoneCountryCode = (input.phoneCountryCode ?? '+61').trim() || '+61'
  const phoneNumber = input.phoneNumber.trim()

  const COUNTRY_CODE_REGEX = /^\+?\d{1,4}$/
  const PHONE_NUMBER_REGEX = /^\d{6,15}$/

  if (!COUNTRY_CODE_REGEX.test(phoneCountryCode)) {
    return { error: 'Country code must be + followed by 1-4 digits.' }
  }
  if (!phoneNumber) {
    return { error: 'Phone number is required.' }
  }
  const cleanNumber = phoneNumber.replace(/[\s-]/g, '')
  if (!PHONE_NUMBER_REGEX.test(cleanNumber)) {
    return { error: 'Please enter a valid phone number (6-15 digits).' }
  }

  const supabase = await createClient()
  const { data: { user }, error: authError } = await supabase.auth.getUser()
  if (authError || !user) return { error: 'Unauthorized' }

  const { error } = await supabase
    .from('profiles')
    .update({
      phone_country_code: phoneCountryCode,
      phone_number: cleanNumber,
    })
    .eq('id', user.id)

  if (error) {
    return { error: 'Failed to save phone number. Please try again.' }
  }

  revalidatePath('/dashboard/documents')
  revalidatePath('/dashboard/checkout')
  revalidatePath('/dashboard/settings')
  revalidatePath('/dashboard/bookings/new')
  revalidatePath('/dashboard')
  return { success: true }
}


export async function updateDocumentStatus(
  input: UpdateDocumentStatusInput,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    const { supabase, adminId } = await requireAdmin()
    const result = await applyDocumentStatusUpdate(supabase, adminId, input)
    if (!result.success) return result

    revalidateVerificationPaths(input.userId)

    void emitVerificationUpdated(input.userId)
    void emitOpsChanged()

    return { success: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error'
    if (message === 'Unauthorized') return { success: false, error: 'Unauthorized' }
    if (message === 'Forbidden') return { success: false, error: 'Forbidden' }
    return { success: false, error: message }
  }
}

export async function bulkUpdateDocumentStatus(
  input: BulkUpdateDocumentStatusInput,
): Promise<BulkUpdateDocumentStatusResult> {
  try {
    if (!input.userId) {
      return { success: false, error: 'VALIDATION: Customer is required.' }
    }

    const { supabase, adminId } = await requireAdmin()

    const { data: profile } = await supabase
      .from('profiles')
      .select('has_night_vfr_rating')
      .eq('id', input.userId)
      .single()

    const { data: documents, error: docsError } = await supabase
      .from('user_documents')
      .select('id, document_type, created_at')
      .eq('user_id', input.userId)
      .in('document_type', ['pilot_licence', 'medical_certificate', 'photo_id', 'night_vfr_evidence'])
      .order('created_at', { ascending: false })

    if (docsError) {
      return { success: false, error: docsError.message || 'Failed to load documents.' }
    }

    const hasNightVfrEvidence = (documents ?? []).some((d) => d.document_type === 'night_vfr_evidence')
    const requiredTypes = [
      ...REQUIRED_DOCUMENT_TYPES,
      ...(profile?.has_night_vfr_rating || hasNightVfrEvidence ? ['night_vfr_evidence' as const] : []),
    ]

    const latestByType = new Map<string, UserDocumentRow>()
    for (const doc of documents ?? []) {
      if (!latestByType.has(doc.document_type)) {
        latestByType.set(doc.document_type, doc as UserDocumentRow)
      }
    }

    let updatedCount = 0
    let skippedCount = 0

    for (const documentType of requiredTypes) {
      const doc = latestByType.get(documentType)
      if (!doc) {
        skippedCount += 1
        continue
      }

      const result = await applyDocumentStatusUpdate(supabase, adminId, {
        documentId: doc.id,
        userId: input.userId,
        status: input.status,
        reviewNotes: input.reviewNotes,
      })

      if (!result.success) {
        return result
      }

      updatedCount += 1
    }

    revalidateVerificationPaths(input.userId)

    void emitVerificationUpdated(input.userId)
    void emitOpsChanged()

    return { success: true, updatedCount, skippedCount, requiredCount: requiredTypes.length }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error'
    if (message === 'Unauthorized') return { success: false, error: 'Unauthorized' }
    if (message === 'Forbidden') return { success: false, error: 'Forbidden' }
    return { success: false, error: message }
  }
}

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
