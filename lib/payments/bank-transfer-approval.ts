import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/email/send-email'
import { flightPaymentSettledEmail } from '@/lib/email/templates/payment'
import { generateStandardBookingInvoicePdf } from '@/lib/invoices/standard-booking-pdf'
import { emitBookingChanged, emitClearanceUpdated, emitOpsChanged, emitPaymentUpdated } from '@/lib/realtime/emit'

/**
 * Bank transfer approvals shared by the admin buttons and the Xero
 * auto-approve. Moved here unchanged from app/actions/payment.ts
 * (adminApproveBankTransfer) and app/actions/admin-booking.ts
 * (adminConfirmStandardBankTransfer) so both paths run the same code.
 *
 *   db       – admin session client (manual) or service-role client (Xero).
 *              The approve RPCs accept either (migration 132).
 *   actorId  – the admin's user id, or null when approved via Xero.
 *
 * Each approval claims the submission while it is still 'pending_review', so
 * an admin click and an auto-approval can never both succeed.
 */

/** Checkout flight bank transfer (checkout_bank_transfer_submissions). */
export async function approveCheckoutBankTransferCore(
  db: SupabaseClient,
  submissionId: string,
  bookingId: string,
  actorId: string | null,
): Promise<void> {
  const { error } = await db.rpc("approve_bank_transfer_atomic", {
    p_submission_id: submissionId,
  });

  if (error) {
    console.error("Failed to approve bank transfer:", error);
    throw new Error(error.message || "Failed to approve bank transfer.");
  }

  // Notify customer — mirror the same outcome-aware copy as the Stripe webhook
  try {
    const { data: sub } = await db
      .from("checkout_bank_transfer_submissions")
      .select("customer_id, invoice_id")
      .eq("id", submissionId)
      .single();

    if (sub) {
      const { data: inv } = await db
        .from("checkout_invoices")
        .select("checkout_outcome")
        .eq("id", sub.invoice_id)
        .single();

      const outcome = inv?.checkout_outcome as string | null;
      let notifTitle = "Bank transfer payment confirmed";
      let notifBody  = "Your bank transfer has been approved and your invoice is now paid.";

      if (outcome === "cleared_to_fly") {
        notifTitle = "Bank transfer confirmed — you're cleared to fly";
        notifBody  = "Your bank transfer has been approved. Aircraft bookings are now available.";
      } else if (outcome === "additional_checkout_required") {
        notifTitle = "Bank transfer confirmed — additional checkout required";
        notifBody  = "Your bank transfer has been approved. An additional checkout session is required before you can be cleared to fly.";
      } else if (outcome === "checkout_reschedule_required") {
        notifTitle = "Bank transfer confirmed — reschedule required";
        notifBody  = "Your bank transfer has been approved. You can now book another checkout session when you are ready.";
      } else if (outcome === "not_currently_eligible") {
        notifTitle = "Bank transfer confirmed";
        notifBody  = "Your bank transfer has been approved. Based on your assessment, further training with a qualified instructor is required before you can continue with aircraft hire.";
      }

      await db.from("verification_events").insert({
        user_id:      sub.customer_id,
        actor_role:   actorId ? "admin" : "system",
        event_type:   "approved",
        title:        notifTitle,
        body:         notifBody,
        is_read:      false,
        email_status: "pending",
      });

      const [{ data: profile }, { data: bookingRecord }, { data: invRecord }] = await Promise.all([
        db.from("profiles").select("email, full_name").eq("id", sub.customer_id).single(),
        db
          .from("bookings")
          .select("booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)")
          .eq("id", bookingId)
          .maybeSingle(),
        db
          .from("checkout_invoices")
          .select("amount_cents, subtotal_cents, invoice_number")
          .eq("id", sub.invoice_id)
          .maybeSingle(),
      ]);

      let pdfResult: any = null;
      try {
        const { generateCheckoutBookingInvoicePdf } = await import("@/lib/invoices/checkout-booking-pdf");
        pdfResult = await generateCheckoutBookingInvoicePdf({
          supabase: db,
          bookingId,
          invoiceId: sub.invoice_id,
        });
      } catch (pdfErr) {
        console.warn("[adminApproveBankTransfer] PDF generation failed (non-fatal):", pdfErr);
      }

      if (profile?.email) {
        const aircraftData = Array.isArray(bookingRecord?.aircraft)
          ? bookingRecord.aircraft[0]
          : bookingRecord?.aircraft;
        const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N'
        const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
        const aircraftLabel = aircraftData?.registration
          ? `${cleanType} (${aircraftData.registration})`
          : "Cessna 172N (VH-KZG)";

        const flightDateFormatted = bookingRecord?.scheduled_start
          ? new Date(bookingRecord.scheduled_start).toLocaleDateString("en-AU", {
              timeZone: "Australia/Sydney",
              dateStyle: "full",
            })
          : null;

        const amountCents = invRecord?.amount_cents ?? invRecord?.subtotal_cents ?? 25000;
        const amountFormatted = `$${(amountCents / 100).toFixed(2)} AUD`;
        const invoiceNumber = invRecord?.invoice_number ?? null;

        const template = flightPaymentSettledEmail({
          bookingId,
          bookingReference: bookingRecord?.booking_reference ?? null,
          flightDate: flightDateFormatted,
          aircraft: aircraftLabel,
          amountPaid: amountFormatted,
          paymentMethod: "bank_transfer",
          invoiceNumber,
          pdfUrl: pdfResult?.pdfUrl ?? null,
          message: notifBody,
        });

        await sendEmail({
          to: profile.email,
          subject: template.subject,
          html: template.html,
          eventType: "payment_confirmed",
          entityType: "checkout",
          entityId: bookingId,
          metadata: { outcome: outcome ?? null },
          attachments: pdfResult ? [pdfResult.attachment] : undefined,
        }).catch((error) => console.error("[adminApproveBankTransfer] customer email failed:", error));

        const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'devjamaviation@gmail.com';
        if (ADMIN_EMAIL) {
          const { adminFlightPaymentSettledEmail } = await import("@/lib/email/templates/payment");
          const adminTemplate = adminFlightPaymentSettledEmail({
            bookingId,
            customerName: profile.full_name,
            customerEmail: profile.email,
            bookingReference: bookingRecord?.booking_reference ?? null,
            flightDate: flightDateFormatted,
            aircraft: aircraftLabel,
            amountPaid: amountFormatted,
            paymentMethod: "bank_transfer",
            invoiceNumber,
            note: actorId ? "Bank transfer payment proof approved by admin." : "Payment matched in Xero and approved automatically.",
            pdfUrl: pdfResult?.pdfUrl ?? null,
          });

          await sendEmail({
            to: ADMIN_EMAIL,
            subject: adminTemplate.subject,
            html: adminTemplate.html,
            eventType: "admin_bank_transfer_approved",
            entityType: "checkout",
            entityId: bookingId,
            metadata: { outcome: outcome ?? null },
            attachments: pdfResult ? [pdfResult.attachment] : undefined,
          }).catch((err) => console.error("[adminApproveBankTransfer] admin email failed:", err));
        }
      }
    }
  } catch (notifErr: any) {
    console.warn("Failed to send approval notification (non-fatal):", notifErr?.message);
  }

  revalidatePath("/admin");
  revalidatePath("/admin/bookings");
  revalidatePath("/admin/bookings/flights");
  revalidatePath(`/admin/bookings/requests/${bookingId}`);
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/bookings");
  revalidatePath(`/dashboard/bookings/${bookingId}`);
  revalidatePath("/dashboard/purchases");

  const approvedSub = await db
    .from("checkout_bank_transfer_submissions")
    .select("customer_id")
    .eq("id", submissionId)
    .single();
  if (approvedSub.data?.customer_id) {
    void emitPaymentUpdated({ userId: approvedSub.data.customer_id, bookingId });
    void emitBookingChanged({ bookingId, userId: approvedSub.data.customer_id });
    void emitClearanceUpdated(approvedSub.data.customer_id);
  }
  void emitOpsChanged();

}

export function isMissingReviewedByColumnError(error: { message?: string; code?: string; details?: string } | null): boolean {
  const text = `${error?.message ?? ''} ${error?.details ?? ''}`.toLowerCase()
  return text.includes('reviewed_by') && text.includes('does not exist')
}

/** Fallback when DB is missing booking_bank_transfer_submissions.reviewed_by (migration 112). */
async function approveStandardBankTransferWithoutReviewedBy(
  actorId: string | null,
  submissionId: string,
  bookingId: string,
): Promise<void> {
  const admin = createAdminClient()
  const now = new Date().toISOString()

  const { data: sub, error: subErr } = await admin
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, booking_id, customer_id, status, submitted_at, created_at')
    .eq('id', submissionId)
    .single()

  if (subErr || !sub) throw new Error(subErr?.message || 'Submission not found.')
  if (sub.booking_id !== bookingId) throw new Error('Submission does not belong to this booking.')
  if (sub.status !== 'pending_review') throw new Error(`Submission is not pending review: ${sub.status}`)

  const { data: invoice, error: invErr } = await admin
    .from('booking_invoices')
    .select('id, status, subtotal_cents, advance_applied_cents')
    .eq('id', sub.invoice_id)
    .single()

  if (invErr || !invoice) throw new Error(invErr?.message || 'Invoice not found.')
  if (!['payment_required', 'bank_transfer_pending_review'].includes(invoice.status)) {
    throw new Error(`Invoice is not awaiting payment review: ${invoice.status}`)
  }

  const amountCents = (invoice.subtotal_cents ?? 0) - (invoice.advance_applied_cents ?? 0)

  const { error: subUpdateErr } = await admin
    .from('booking_bank_transfer_submissions')
    .update({ status: 'approved', reviewed_at: now, updated_at: now })
    .eq('id', submissionId)
    .eq('status', 'pending_review')
  if (subUpdateErr) throw new Error(subUpdateErr.message)

  const { error: invUpdateErr } = await admin
    .from('booking_invoices')
    .update({
      status: 'paid',
      payment_method: 'bank_transfer',
      total_paid_cents: amountCents,
      paid_at: now,
      updated_at: now,
    })
    .eq('id', sub.invoice_id)
  if (invUpdateErr) throw new Error(invUpdateErr.message)

  const { error: ledgerErr } = await admin.from('customer_payment_ledger').insert({
    customer_id: sub.customer_id,
    booking_id: sub.booking_id,
    invoice_id: sub.invoice_id,
    invoice_source_type: 'booking',
    amount_cents: amountCents,
    entry_type: 'bank_transfer',
    payment_method: 'bank_transfer',
    note: actorId ? 'Bank transfer approved by admin' : 'Bank transfer confirmed via Xero',
    created_by: actorId,
  })
  if (ledgerErr) throw new Error(ledgerErr.message)

  const { error: bookingErr } = await admin
    .from('bookings')
    .update({ status: 'completed', updated_at: now })
    .eq('id', sub.booking_id)
  if (bookingErr) throw new Error(bookingErr.message)

  await admin
    .from('schedule_blocks')
    .update({ status: 'cancelled', updated_at: now })
    .eq('related_booking_id', sub.booking_id)
    .eq('status', 'active')
}

/**
 * Pay-as-you-fly invoice (booking_invoices) or block-time landing / extra-hours
 * invoices (invoices, billing_mode = 'block_time') paid by one transfer.
 */
export async function confirmStandardBankTransferCore(
  db: SupabaseClient,
  submissionId: string,
  bookingId: string,
  actorId: string | null,
): Promise<void> {
  const { data: subData } = await db
    .from('booking_bank_transfer_submissions')
    .select('id, invoice_id, customer_id, booking_id')
    .eq('id', submissionId)
    .single()

  const { data: blockTimeInvoice } = subData?.invoice_id
    ? await db
        .from('invoices')
        .select('id, total, status, invoice_number, is_block_time_overage')
        .eq('id', subData.invoice_id)
        .maybeSingle()
    : { data: null }

  if (blockTimeInvoice) {
    const now = new Date().toISOString()
    // Claim the submission: only one approver (admin or Xero) can win.
    let { data: claimedRow, error: subErr } = await db
      .from('booking_bank_transfer_submissions')
      .update({
        status: 'approved',
        reviewed_by: actorId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq('id', submissionId)
      .eq('status', 'pending_review')
      .select('id')
      .maybeSingle()

    if (subErr && isMissingReviewedByColumnError(subErr)) {
      // Fallback if reviewed_by column missing
      ;({ data: claimedRow, error: subErr } = await db
        .from('booking_bank_transfer_submissions')
        .update({
          status: 'approved',
          reviewed_at: now,
          updated_at: now,
        })
        .eq('id', submissionId)
        .eq('status', 'pending_review')
        .select('id')
        .maybeSingle())
    }
    if (subErr) throw new Error(subErr.message || 'Failed to approve the submission.')
    if (!claimedRow) throw new Error('This receipt is no longer pending review.')

    // Settle ALL pending block-time invoices (both overage and landing fee) for this booking
    const { data: btInvoicesToPay } = await db
      .from('invoices')
      .select('id, total, is_block_time_overage')
      .eq('booking_id', bookingId)
      .eq('billing_mode', 'block_time')
      .in('status', ['awaiting', 'bank_transfer_pending_review'])

    const invoicesToSettle = btInvoicesToPay && btInvoicesToPay.length > 0 ? btInvoicesToPay : [blockTimeInvoice]

    for (const inv of invoicesToSettle) {
      await db
        .from('invoices')
        .update({
          status: 'paid',
          payment_method: 'bank_transfer',
          paid_at: now,
        })
        .eq('id', inv.id)

      const amountCents = Math.round(Number(inv.total) * 100)
      await db
        .from('customer_payment_ledger')
        .insert({
          customer_id: subData!.customer_id,
          booking_id: bookingId,
          invoice_id: inv.id,
          invoice_source_type: 'block_time',
          amount_cents: amountCents,
          entry_type: 'bank_transfer',
          payment_method: 'bank_transfer',
          note: `Bank transfer ${actorId ? 'approved by admin' : 'confirmed via Xero'} (${inv.is_block_time_overage ? 'overage' : 'landing fee'})`,
          created_by: actorId,
        })
    }

    const { data: remainingAwaiting } = await db
      .from('invoices')
      .select('id')
      .eq('booking_id', bookingId)
      .in('status', ['awaiting', 'bank_transfer_pending_review'])

    if (!remainingAwaiting || remainingAwaiting.length === 0) {
      await db
        .from('bookings')
        .update({ status: 'completed', updated_at: now })
        .eq('id', bookingId)

      await db
        .from('schedule_blocks')
        .update({ status: 'cancelled' })
        .eq('related_booking_id', bookingId)
        .eq('status', 'active')
    }
  } else {
    const { error } = await db.rpc('approve_standard_bank_transfer_atomic', {
      p_submission_id: submissionId,
    })
    if (error) {
      if (isMissingReviewedByColumnError(error)) {
        console.warn(
          '[adminConfirmStandardBankTransfer] reviewed_by column missing — using fallback. Apply fix-reviewed-by-column.sql / migration 112.',
          { message: error.message, code: error.code },
        )
        try {
          await approveStandardBankTransferWithoutReviewedBy(actorId, submissionId, bookingId)
        } catch (fallbackError: any) {
          console.error('[adminConfirmStandardBankTransfer] fallback failed:', fallbackError)
          throw new Error(fallbackError?.message || 'Failed to confirm payment.')
        }
      } else {
        console.error('[adminConfirmStandardBankTransfer] RPC failed:', error)
        throw new Error(error.message || 'Failed to confirm payment.')
      }
    }
  }

  let pdfResult: any = null
  if (!blockTimeInvoice && subData?.invoice_id) {
    try {
      pdfResult = await generateStandardBookingInvoicePdf({ supabase: db, invoiceId: subData.invoice_id })
    } catch (pdfErr) {
      console.error('[adminConfirmStandardBankTransfer] standard invoice PDF generation failed:', pdfErr)
    }
  } else if (blockTimeInvoice) {
    try {
      const { data: invRow } = await db
        .from('invoices')
        .select('id, invoice_number, user_id, booking_id, total, subtotal, gst_amount, paid_at, created_at, billing_mode, is_block_time_overage')
        .eq('id', blockTimeInvoice.id)
        .single()
      const { data: lineItems } = await db
        .from('invoice_line_items')
        .select('description, quantity, unit_price, amount')
        .eq('invoice_id', blockTimeInvoice.id)
        .order('display_order', { ascending: true })
      const { data: bRow } = await db
        .from('bookings')
        .select('booking_reference, scheduled_start, aircraft(registration, aircraft_type)')
        .eq('id', bookingId)
        .maybeSingle()
      const { data: pilotProf } = await db
        .from('profiles')
        .select('full_name, email, phone_country_code, phone_number')
        .eq('id', subData!.customer_id)
        .maybeSingle()

      if (invRow) {
        const { generateInvoicePdf } = await import('@/lib/invoices/pdf')
        const { storeInvoicePdf } = await import('@/lib/invoices/pdf-storage')
        const aircraftData = Array.isArray(bRow?.aircraft) ? bRow.aircraft[0] : bRow?.aircraft
        const pdfBuffer = await generateInvoicePdf({
          invoiceNumber: invRow.invoice_number,
          documentKind: 'tax_invoice',
          statusLabel: 'PAID',
          createdAt: invRow.created_at,
          dueAt: invRow.paid_at || new Date().toISOString(),
          paidAt: invRow.paid_at || new Date().toISOString(),
          paymentMethodLabel: 'Direct Deposit (Bank Transfer)',
          billingModeLabel: 'Block Time',
          bookingRefLabel: bRow?.booking_reference,
          flightDate: bRow?.scheduled_start ?? null,
          billToName: pilotProf?.full_name || 'Pilot',
          billToEmail: pilotProf?.email || '—',
          billToPhone: pilotProf?.phone_number || null,
          lineItems: (lineItems ?? []).map(li => ({
            description: li.description,
            quantity: Number(li.quantity),
            unitPrice: Number(li.unit_price),
            amount: Number(li.amount),
          })),
          subtotal: Number(invRow.subtotal),
          gstAmount: Number(invRow.gst_amount),
          total: Number(invRow.total),
          amountPaid: Number(invRow.total),
          footerNote: 'All prices include GST. Payment confirmed. Flight hours deducted from block time package.',
          flightMetrics: {
            aircraftRegistration: aircraftData?.registration || 'VH-KZG',
            aircraftModel: aircraftData?.aircraft_type || 'Cessna 172N',
          },
        })
        pdfResult = await storeInvoicePdf({
          supabase: db,
          table: 'invoices',
          rowId: invRow.id,
          userId: invRow.user_id,
          invoiceNumber: invRow.invoice_number,
          pdfBuffer,
        })
      }
    } catch (pdfErr) {
      console.error('[adminConfirmStandardBankTransfer] block time PDF regeneration failed:', pdfErr)
    }
  }

  const { data: sub } = await db
    .from('booking_bank_transfer_submissions')
    .select('customer_id')
    .eq('id', submissionId)
    .single()

  if (sub) {
    await db.from('verification_events').insert({
      user_id:      sub.customer_id,
      actor_role:   actorId ? 'admin' : 'system',
      event_type:   'approved',
      title:        'Bank transfer confirmed — booking complete',
      body:         'Your bank transfer payment has been confirmed. Your booking is now complete.',
      is_read:      false,
      email_status: 'pending',
    })

    const [{ data: profileForPaymentEmail }, { data: bookingRecord }, { data: stdInvoiceRecord }] = await Promise.all([
      db
        .from('profiles')
        .select('email, full_name')
        .eq('id', sub.customer_id)
        .single(),
      db
        .from('bookings')
        .select('booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)')
        .eq('id', bookingId)
        .maybeSingle(),
      subData?.invoice_id && !blockTimeInvoice
        ? db
            .from('booking_invoices')
            .select('invoice_number, subtotal_cents, total_paid_cents, pdf_url')
            .eq('id', subData.invoice_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ])

    if (profileForPaymentEmail?.email) {
      const aircraftData = Array.isArray(bookingRecord?.aircraft)
        ? bookingRecord.aircraft[0]
        : bookingRecord?.aircraft
      const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N'
      const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N')
      const aircraftLabel = aircraftData?.registration
        ? `${cleanType} (${aircraftData.registration})`
        : 'Cessna 172N (VH-KZG)'

      const flightDateFormatted = bookingRecord?.scheduled_start
        ? new Date(bookingRecord.scheduled_start).toLocaleDateString('en-AU', {
            timeZone: 'Australia/Sydney',
            dateStyle: 'full',
          })
        : null

      const amountFormatted = blockTimeInvoice
        ? `$${Number(blockTimeInvoice.total).toFixed(2)} AUD`
        : stdInvoiceRecord?.total_paid_cents
        ? `$${(stdInvoiceRecord.total_paid_cents / 100).toFixed(2)} AUD`
        : stdInvoiceRecord?.subtotal_cents
        ? `$${(stdInvoiceRecord.subtotal_cents / 100).toFixed(2)} AUD`
        : 'Confirmed'

      const invoiceNum = blockTimeInvoice?.invoice_number ?? stdInvoiceRecord?.invoice_number ?? null
      const pdfUrl = pdfResult?.pdfUrl ?? stdInvoiceRecord?.pdf_url ?? null

      const template = flightPaymentSettledEmail({
        bookingId,
        bookingReference: bookingRecord?.booking_reference ?? null,
        flightDate: flightDateFormatted,
        aircraft: aircraftLabel,
        amountPaid: amountFormatted,
        paymentMethod: 'bank_transfer',
        invoiceNumber: invoiceNum,
        pdfUrl: pdfUrl,
        message: actorId
          ? 'Your bank transfer payment has been confirmed by our operations team. Your flight booking is now complete.'
          : 'Your bank transfer payment has been received and confirmed. Your flight booking is now complete.',
      })

      // The billing write is the source of truth; email delivery can continue
      // in the background so the admin does not sit on the spinner waiting for
      // an external API round-trip.
      void sendEmail({
        to: profileForPaymentEmail.email,
        subject: template.subject,
        html: template.html,
        eventType: 'post_flight_payment_received',
        entityType: 'booking',
        entityId: bookingId,
        attachments: pdfResult ? [pdfResult.attachment] : undefined,
      }).catch((emailError) => console.error('[adminConfirmStandardBankTransfer] email failed:', emailError))
    }
  }

  await db.from('booking_status_history').insert({
    booking_id:         bookingId,
    old_status:         'payment_pending',
    new_status:         'completed',
    changed_by_user_id: actorId,
    note:               actorId
      ? 'Admin confirmed bank transfer payment. Booking completed.'
      : 'Bank transfer payment confirmed via Xero. Booking completed.',
  })

  revalidatePath('/admin')
  revalidatePath(`/admin/bookings/requests/${bookingId}`)
  revalidatePath(`/dashboard/bookings/${bookingId}`)
  revalidatePath('/dashboard/bookings')
  revalidatePath('/admin/bookings/payments')

  if (sub) {
    void emitPaymentUpdated({ userId: sub.customer_id, bookingId })
    void emitBookingChanged({ bookingId, userId: sub.customer_id })
  }
  void emitOpsChanged()
}
