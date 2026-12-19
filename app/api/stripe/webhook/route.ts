import { NextResponse } from "next/server";
import { getCampaignTitle } from "@/lib/promotions";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import { sendEmail } from "@/lib/email/send-email";
import { paymentConfirmedEmail } from "@/lib/email/templates/payment";
import {
  blockTimePurchaseConfirmedEmail,
  adminBlockTimePurchaseConfirmedEmail,
  blockTimeTopupConfirmedEmail,
  adminBlockTimeTopupConfirmedEmail,
} from "@/lib/email/templates/block-time";
import { requestPdfGeneration } from "@/lib/invoices/request-pdf";

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'devjamaviation@gmail.com';
import {
  emitBlockTimeUpdated,
  emitBookingChanged,
  emitClearanceUpdated,
  emitOpsChanged,
  emitPaymentUpdated,
  emitFlightRecordUpdated,
} from "@/lib/realtime/emit";
import { renderBaseTemplate } from "@/lib/email/templates/base-template";

function logErr(step: string, err: any) {
  console.error(`[webhook] ${step}`, {
    message: err?.message,
    code: err?.code,
    details: err?.details,
    hint: err?.hint,
  });
}

function roundToCents(value: number) {
  return Math.round(value * 100) / 100;
}

function getServiceClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return null;
  return createClient(supabaseUrl, serviceKey);
}

// ── Block time campaign offer ─────────────────────────────────────
// Promotion terms are set server-side in the Stripe metadata when the payment
// session is created. They are re-checked against promotion_package_rules so
// only a real rule for this package can add bonus hours or a free checkout.
type BlockTimePromo = { promotionId: string; bonusHours: number; freeCheckout: boolean };

async function resolveBlockTimePromo(
  supabase: any,
  metadata: Stripe.Metadata | null | undefined,
  packageId: string | null | undefined,
): Promise<BlockTimePromo | null> {
  const promotionId = metadata?.promotion_id;
  if (!promotionId || !packageId) return null;
  const { data: rule, error } = await supabase
    .from("promotion_package_rules")
    .select("bonus_hours, includes_free_checkout")
    .eq("promotion_id", promotionId)
    .eq("package_id", packageId)
    .maybeSingle();
  if (error || !rule) {
    console.warn("[webhook] promotion metadata present but no matching rule — ignoring promo", { promotionId, packageId });
    return null;
  }
  const metaBonus = Number(metadata?.promo_bonus_hours ?? 0);
  // Honour the terms shown at checkout, but never exceed the rule ceiling of 50h.
  const bonusHours = Number.isFinite(metaBonus) ? Math.min(Math.max(metaBonus, 0), 50) : 0;
  const freeCheckout = metadata?.promo_free_checkout === "true" && rule.includes_free_checkout === true;
  if (bonusHours <= 0 && !freeCheckout) return null;
  return { promotionId, bonusHours, freeCheckout };
}

async function recordBlockTimePromo(supabase: any, purchaseId: string, promo: BlockTimePromo | null) {
  if (!promo) return null;
  const { data, error } = await supabase.rpc("record_block_time_promotion", {
    p_purchase_id: purchaseId,
    p_promotion_id: promo.promotionId,
    p_bonus_hours: promo.bonusHours,
    p_free_checkout: promo.freeCheckout,
  });
  if (error) {
    // Hours were already credited; the grant/credit audit rows can be re-run by
    // replaying the event. Alert loudly but do not fail the payment.
    logErr("record_block_time_promotion FAILED (bonus hours credited, audit/credit missing)", error);
    return null;
  }
  return (Array.isArray(data) ? data[0] : data) as { out_credit_id: string | null; out_applied_booking_id: string | null } | null;
}

// Event-ID level dedupe (additive to the purchase/invoice-based checks below).
// A lookup failure never blocks payment processing.
async function isEventAlreadyProcessed(supabase: any, eventId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("stripe_webhook_events")
    .select("event_id")
    .eq("event_id", eventId)
    .maybeSingle();

  if (error) {
    console.warn("[webhook] event dedupe lookup failed (continuing without dedupe)", {
      message: error.message,
    });
    return false;
  }

  return Boolean(data);
}

async function markEventProcessed(supabase: any, event: Stripe.Event) {
  const { error } = await supabase
    .from("stripe_webhook_events")
    .upsert(
      { event_id: event.id, event_type: event.type },
      { onConflict: "event_id", ignoreDuplicates: true }
    );

  if (error) {
    console.warn("[webhook] failed to record processed event id (non-fatal)", {
      message: error.message,
    });
  }
}

function buildGstBreakdown(totalAmount: number) {
  const total = roundToCents(totalAmount);
  const subtotal = roundToCents(total / 1.1);
  const gstAmount = roundToCents(total - subtotal);

  return {
    subtotal,
    gstAmount,
    total,
  };
}

export async function POST(req: Request) {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeKey || !webhookSecret) {
    console.error("[webhook] Missing STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET");
    return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
  }

  const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" as any });

  let body: string;
  try {
    body = await req.text();
  } catch (e: any) {
    console.error("[webhook] Failed to read request body", { error: e?.message });
    return NextResponse.json({ error: "Could not read body" }, { status: 400 });
  }

  const sig = req.headers.get("stripe-signature");
  if (!sig) {
    console.error("[webhook] Missing stripe-signature header");
    return NextResponse.json({ error: "No signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: any) {
    console.error(`[webhook] Signature verification failed: ${err.message}`);
    return NextResponse.json({ error: `Webhook Error: ${err.message}` }, { status: 400 });
  }

  console.log(`[webhook] Event received: type=${event.type} id=${event.id}`);

  const dedupeClient = getServiceClient();
  if (dedupeClient && (await isEventAlreadyProcessed(dedupeClient, event.id))) {
    console.log(`[webhook] Event ${event.id} already processed — skipping (dedupe)`);
    return NextResponse.json({ received: true, deduped: true });
  }

  if (event.type === "payment_intent.succeeded") {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;

    console.log("[webhook] payment_intent.succeeded - payment intent details", {
      payment_intent_id: paymentIntent.id,
      amount_received: paymentIntent.amount_received,
      metadata: paymentIntent.metadata,
      purchase_id: paymentIntent.metadata?.purchase_id,
      purchase_type: paymentIntent.metadata?.purchase_type,
    });

    if (paymentIntent.metadata?.purchase_type === "block_time_topup") {
      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!supabaseUrl || !serviceKey) {
          console.error("[webhook] Missing Supabase env vars");
          return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
        }

        const supabase = createClient(supabaseUrl, serviceKey) as any;
        const purchaseId = paymentIntent.metadata.purchase_id ?? null;
        const hoursAdded = Number(paymentIntent.metadata.hours_added ?? 0);

        if (!purchaseId || !Number.isFinite(hoursAdded) || hoursAdded <= 0) {
          console.error("[webhook] block_time_topup missing purchase_id/hours_added metadata", {
            paymentIntentId: paymentIntent.id,
            purchaseId,
            hoursAdded,
          });
          // Money has been taken but the top-up cannot be applied — alert admin.
          await supabase.from("verification_events").insert({
            user_id: paymentIntent.metadata.supabase_user_id ?? null,
            actor_role: "system",
            event_type: "message",
            title: "Block time top-up payment received but not applied — manual follow-up required",
            body: `Stripe payment ${paymentIntent.id} carries purchase_type=block_time_topup but is missing usable purchase_id/hours_added metadata, so the hours were not credited. Please apply the top-up manually or refund the payment.`,
            is_read: false,
            email_status: "pending",
          });
          return NextResponse.json({ received: true });
        }

        const { data: topupRows, error: topupErr } = await supabase.rpc("apply_block_time_topup", {
          p_purchase_id: purchaseId,
          p_hours: hoursAdded,
          p_stripe_payment_intent_id: paymentIntent.id,
        });

        if (topupErr || !topupRows?.[0]) {
          logErr("apply_block_time_topup FAILED", topupErr);
          try {
            await supabase.from("verification_events").insert({
              user_id: paymentIntent.metadata.supabase_user_id ?? null,
              actor_role: "system",
              event_type: "message",
              title: "Block time top-up payment received but not applied — manual follow-up required",
              body: `Stripe payment ${paymentIntent.id} for a ${hoursAdded}h top-up of purchase ${purchaseId} could not be applied: ${topupErr?.message ?? "no result"}. Please apply the top-up manually or refund the payment.`,
              is_read: false,
              email_status: "pending",
            });
          } catch (alertErr: any) {
            console.warn("[webhook] top-up failure alert insert failed", { message: alertErr?.message });
          }
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }

        const topup = topupRows[0] as {
          out_topup_id: string;
          out_already_applied: boolean;
          out_user_id: string;
          out_package_name: string;
          out_hours_added: number;
          out_amount_paid: number;
          out_rate_per_hour: number;
          out_validity_extension_days: number;
          out_new_hours_purchased: number;
          out_new_hours_remaining: number;
          out_new_expires_at: string;
        };

        // Invoice: keyed to the payment intent so a replayed event never
        // creates a second receipt.
        const { data: existingTopupInvoice, error: existingTopupInvoiceErr } = await supabase
          .from("invoices")
          .select("id, invoice_number, pdf_url, created_at")
          .eq("stripe_payment_intent_id", paymentIntent.id)
          .eq("type", "block_time_topup")
          .maybeSingle();

        if (existingTopupInvoiceErr) {
          logErr("check existing top-up invoice FAILED", existingTopupInvoiceErr);
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }

        const amountPaid = Number(topup.out_amount_paid);
        const invoiceAmounts = buildGstBreakdown(amountPaid);
        let invoice = existingTopupInvoice as { id: string; invoice_number: string; pdf_url?: string | null; created_at?: string } | null;
        const isNewInvoice = !invoice;

        if (!invoice) {
          const { data: newInvoice, error: invoiceErr } = await supabase
            .from("invoices")
            .insert({
              type: "block_time_topup",
              user_id: topup.out_user_id,
              block_time_purchase_id: purchaseId,
              subtotal: invoiceAmounts.subtotal,
              gst_amount: invoiceAmounts.gstAmount,
              total: invoiceAmounts.total,
              status: "paid",
              payment_method: "stripe",
              stripe_payment_intent_id: paymentIntent.id,
              paid_at: new Date().toISOString(),
            })
            .select("id, invoice_number")
            .single();

          if (invoiceErr || !newInvoice) {
            logErr("insert block time top-up invoice FAILED", invoiceErr);
            return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
          }

          invoice = newInvoice;

          const { error: lineItemErr } = await supabase
            .from("invoice_line_items")
            .insert({
              invoice_id: newInvoice.id,
              type: "block_time_hours",
              description: `${topup.out_package_name} Block Time top-up`,
              quantity: Number(topup.out_hours_added),
              unit_price: Number(topup.out_rate_per_hour),
              amount: amountPaid,
              display_order: 1,
            });

          if (lineItemErr) {
            logErr("insert block time top-up line item FAILED", lineItemErr);
            return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
          }

          const { error: linkErr } = await supabase
            .from("block_time_topups")
            .update({ invoice_id: newInvoice.id })
            .eq("id", topup.out_topup_id);

          if (linkErr) {
            console.warn("[webhook] linking top-up to invoice failed (non-fatal)", { message: linkErr.message });
          }
        }

        if (!invoice) {
          // Unreachable: either the existing invoice was found or one was just
          // inserted (failures returned 500 above).
          logErr("top-up invoice unexpectedly missing", null);
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }
        const invoiceRecord = invoice;

        await markEventProcessed(supabase, event);

        if (topup.out_already_applied && !isNewInvoice) {
          console.log("[webhook] block_time_topup replay — already applied and invoiced", {
            purchaseId,
            topupId: topup.out_topup_id,
            invoiceId: invoiceRecord.id,
          });
          return NextResponse.json({ received: true });
        }

        try {
          const paymentMethodId =
            typeof paymentIntent.payment_method === "string"
              ? paymentIntent.payment_method
              : (paymentIntent.payment_method as { id?: string } | null)?.id ?? null;

          if (paymentMethodId) {
            const { error: pmUpdateErr } = await supabase
              .from("profiles")
              .update({ default_payment_method_id: paymentMethodId })
              .eq("id", topup.out_user_id);

            if (pmUpdateErr) {
              console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
                message: pmUpdateErr.message,
              });
            }
          }
        } catch (pmErr: any) {
          console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
            message: pmErr?.message,
          });
        }

        try {
          const { data: profile } = await supabase
            .from("profiles")
            .select("full_name, first_name, last_name, phone_country_code, phone_number, email, pilot_arn")
            .eq("id", topup.out_user_id)
            .single();

          let pdfResult: any = null;

          try {
            pdfResult = await requestPdfGeneration({
              type: "block_time_topup",
              invoiceId: invoiceRecord.id,
              invoiceNumber: invoiceRecord.invoice_number,
              userId: topup.out_user_id,
              createdAt: invoiceRecord.created_at ?? new Date().toISOString(),
              packageName: topup.out_package_name,
              hoursAdded: Number(topup.out_hours_added),
              ratePerHour: Number(topup.out_rate_per_hour),
              amountPaid,
              subtotal: invoiceAmounts.subtotal,
              gstAmount: invoiceAmounts.gstAmount,
              total: invoiceAmounts.total,
              newExpiresAt: topup.out_new_expires_at,
              customerProfile: profile ?? null,
            });
          } catch (pdfErr: any) {
            console.warn("[webhook] Top-up invoice PDF generation failed (non-fatal)", {
              message: pdfErr?.message,
            });
          }

          const formattedExpiry = new Date(topup.out_new_expires_at).toLocaleDateString("en-AU", {
            timeZone: "Australia/Sydney",
            dateStyle: "medium",
          });

          if (profile?.email) {
            const pilotFirstName =
              profile.first_name?.trim() ||
              profile.full_name?.split(" ")[0]?.trim() ||
              "Pilot";

            const template = blockTimeTopupConfirmedEmail({
              pilotFirstName,
              packageName: topup.out_package_name,
              hoursAdded: Number(topup.out_hours_added),
              newBalance: Number(topup.out_new_hours_remaining),
              ratePerHour: Number(topup.out_rate_per_hour),
              newExpiresAt: formattedExpiry,
              extensionDays: Number(topup.out_validity_extension_days),
              amountPaid,
              invoiceNumber: invoiceRecord.invoice_number,
              pdfUrl: pdfResult?.pdfUrl ?? null,
            });

            await sendEmail({
              to: profile.email,
              subject: template.subject,
              html: template.html,
              eventType: "block_time_topup_confirmed",
              entityType: "block_time_purchase",
              entityId: purchaseId,
              metadata: {
                invoiceId: invoiceRecord.id,
                invoiceNumber: invoiceRecord.invoice_number,
                topupId: topup.out_topup_id,
                packageName: topup.out_package_name,
                hoursAdded: Number(topup.out_hours_added),
                ratePerHour: Number(topup.out_rate_per_hour),
                amountPaid,
                pdfUrl: pdfResult?.pdfUrl ?? null,
              },
              attachments: pdfResult ? [pdfResult.attachment] : undefined,
            });
          }

          if (ADMIN_EMAIL) {
            const customerFullName =
              profile?.full_name?.trim() ||
              `${profile?.first_name || ""} ${profile?.last_name || ""}`.trim() ||
              "Customer";
            const customerPhone = profile?.phone_number
              ? `${profile?.phone_country_code || ""} ${profile.phone_number}`.trim()
              : null;

            const adminTemplate = adminBlockTimeTopupConfirmedEmail({
              customerName: customerFullName,
              customerEmail: profile?.email || "customer@ozrentaplane.com",
              customerPhone,
              pilotArn: profile?.pilot_arn || null,
              packageName: topup.out_package_name,
              hoursAdded: Number(topup.out_hours_added),
              newBalance: Number(topup.out_new_hours_remaining),
              ratePerHour: Number(topup.out_rate_per_hour),
              newExpiresAt: formattedExpiry,
              extensionDays: Number(topup.out_validity_extension_days),
              amountPaid,
              invoiceNumber: invoiceRecord.invoice_number,
              pdfUrl: pdfResult?.pdfUrl ?? null,
              userId: topup.out_user_id,
            });

            await sendEmail({
              to: ADMIN_EMAIL,
              subject: adminTemplate.subject,
              html: adminTemplate.html,
              eventType: "admin_block_time_topup_confirmed",
              entityType: "block_time_purchase",
              entityId: purchaseId,
              metadata: {
                userId: topup.out_user_id,
                customerEmail: profile?.email,
                invoiceId: invoiceRecord.id,
                invoiceNumber: invoiceRecord.invoice_number,
                topupId: topup.out_topup_id,
                packageName: topup.out_package_name,
                hoursAdded: Number(topup.out_hours_added),
                amountPaid,
              },
              attachments: pdfResult ? [pdfResult.attachment] : undefined,
            }).catch((err) => console.error("[webhook] admin block time topup email failed:", err));
          }

          const { error: notifErr } = await supabase
            .from("verification_events")
            .insert({
              user_id: topup.out_user_id,
              actor_role: "system",
              event_type: "approved",
              title: `${topup.out_package_name} Block Time topped up`,
              body: `${Number(topup.out_hours_added).toFixed(1)} hours have been added to your package. New balance: ${Number(topup.out_new_hours_remaining).toFixed(1)} hours, valid until ${new Date(topup.out_new_expires_at).toLocaleDateString("en-AU")}.`,
              is_read: false,
              email_status: "skipped",
            });

          if (notifErr) {
            console.warn("[webhook] Top-up notification insert FAILED (non-fatal)", { message: notifErr.message });
          }
        } catch (notifEx: any) {
          console.warn("[webhook] Top-up notification failed (non-fatal)", { message: notifEx?.message });
        }

        console.log("[webhook] block_time_topup payment_intent.succeeded processed successfully ✓", {
          purchaseId,
          topupId: topup.out_topup_id,
          invoiceId: invoiceRecord.id,
          paymentIntentId: paymentIntent.id,
        });

        void emitBlockTimeUpdated(topup.out_user_id);
        void emitPaymentUpdated({ userId: topup.out_user_id, invoiceId: invoiceRecord.id });
        void emitOpsChanged();

        return NextResponse.json({ received: true });
      } catch (err: any) {
        console.error("[webhook] block_time_topup fatal error", {
          message: err?.message,
          stack: err?.stack,
          name: err?.name,
        });
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
      }
    }

    if (paymentIntent.metadata?.purchase_type === "block_time_overage_payment") {
      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

        if (!supabaseUrl || !serviceKey) {
          console.error("[webhook] Missing Supabase env vars");
          return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
        }

        const supabase = createClient(supabaseUrl, serviceKey) as any;
        const invoiceId = paymentIntent.metadata.invoice_id ?? null;

        if (!invoiceId) {
          console.error("[webhook] block_time_overage_payment missing invoice_id metadata", {
            paymentIntentId: paymentIntent.id,
          });
          // Money has been taken but the invoice cannot be settled — alert admin.
          await supabase.from("verification_events").insert({
            user_id: paymentIntent.metadata.supabase_user_id ?? null,
            actor_role: "system",
            event_type: "message",
            title: "Block time overage payment received but not applied — manual follow-up required",
            body: `Stripe payment ${paymentIntent.id} carries purchase_type=block_time_overage_payment but is missing invoice_id metadata, so the overage invoice was not marked paid. Please settle the invoice manually or refund the payment.`,
            is_read: false,
            email_status: "pending",
          });
          return NextResponse.json({ received: true });
        }

        // Covers both overage invoices and landing fee invoices — the
        // customer-facing payment session (createBlockTimeOveragePaymentSession)
        // creates sessions for either kind of awaiting block time flight invoice.
        const { data: overageInvoice, error: overageInvoiceErr } = await supabase
          .from("invoices")
          .select("id, invoice_number, user_id, booking_id, total, status, is_block_time_overage")
          .eq("id", invoiceId)
          .eq("billing_mode", "block_time")
          .eq("type", "flight")
          .maybeSingle();

        if (overageInvoiceErr) {
          logErr("load block time invoice FAILED", overageInvoiceErr);
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }

        if (!overageInvoice) {
          console.error("[webhook] overage invoice not found", { invoiceId, paymentIntentId: paymentIntent.id });
          await supabase.from("verification_events").insert({
            user_id: paymentIntent.metadata.supabase_user_id ?? null,
            actor_role: "system",
            event_type: "message",
            title: "Block time overage payment received but invoice not found — manual follow-up required",
            body: `Stripe payment ${paymentIntent.id} references overage invoice ${invoiceId}, which does not exist. Please investigate and settle or refund manually.`,
            is_read: false,
            email_status: "pending",
          });
          return NextResponse.json({ received: true });
        }

        if (overageInvoice.status === "paid") {
          // Replay (same payment under a fresh event id) — nothing to do.
          await markEventProcessed(supabase, event);
          console.log("[webhook] block_time_overage_payment replay — invoice already paid", { invoiceId });
          return NextResponse.json({ received: true });
        }

        const { error: paidErr } = await supabase
          .from("invoices")
          .update({
            status: "paid",
            payment_method: "stripe",
            stripe_payment_intent_id: paymentIntent.id,
            paid_at: new Date().toISOString(),
          })
          .eq("id", invoiceId)
          .eq("status", "awaiting");

        if (paidErr) {
          logErr("mark overage invoice paid FAILED", paidErr);
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }

        await markEventProcessed(supabase, event);

        // Customer notification + email — the gate lifts automatically now
        // that the invoice is paid.
        try {
          const { data: profile } = await supabase
            .from("profiles")
            .select("full_name, email")
            .eq("id", overageInvoice.user_id)
            .single();

          const isOverageInvoice = Boolean(overageInvoice.is_block_time_overage);
          const paidMessage = isOverageInvoice
            ? `Your block time overage invoice ${overageInvoice.invoice_number} ($${Number(overageInvoice.total).toFixed(2)}) has been paid. Thank you — bookings and block time purchases are available again.`
            : `Your landing fee invoice ${overageInvoice.invoice_number} ($${Number(overageInvoice.total).toFixed(2)}) has been paid. Thank you.`;

          if (profile?.email) {
            const template = paymentConfirmedEmail(paidMessage);
            await sendEmail({
              to: profile.email,
              subject: template.subject,
              html: template.html,
              eventType: isOverageInvoice ? "block_time_overage_paid" : "block_time_landing_fee_paid",
              entityType: "invoice",
              entityId: overageInvoice.id,
              metadata: {
                invoiceNumber: overageInvoice.invoice_number,
                total: Number(overageInvoice.total),
              },
            });
          }

          await supabase.from("verification_events").insert({
            user_id: overageInvoice.user_id,
            actor_role: "system",
            event_type: "approved",
            title: isOverageInvoice
              ? "Block time overage paid — account unlocked"
              : "Landing fee invoice paid",
            body: isOverageInvoice
              ? `Overage invoice ${overageInvoice.invoice_number} ($${Number(overageInvoice.total).toFixed(2)}) has been paid. New bookings, block time purchases, and top-ups are available again.`
              : `Landing fee invoice ${overageInvoice.invoice_number} ($${Number(overageInvoice.total).toFixed(2)}) has been paid.`,
            is_read: false,
            email_status: "skipped",
          });
        } catch (notifEx: any) {
          console.warn("[webhook] overage payment notification failed (non-fatal)", { message: notifEx?.message });
        }

        if (overageInvoice.booking_id) {
          const { data: remainingAwaiting } = await supabase
            .from("invoices")
            .select("id")
            .eq("booking_id", overageInvoice.booking_id)
            .in("status", ["awaiting", "bank_transfer_pending_review"]);

          if (!remainingAwaiting || remainingAwaiting.length === 0) {
            await supabase
              .from("bookings")
              .update({ status: "completed", updated_at: new Date().toISOString() })
              .eq("id", overageInvoice.booking_id);

            await supabase
              .from("schedule_blocks")
              .update({ status: "cancelled" })
              .eq("related_booking_id", overageInvoice.booking_id)
              .eq("status", "active");

            await supabase
              .from("booking_status_history")
              .insert({
                booking_id: overageInvoice.booking_id,
                old_status: "payment_pending",
                new_status: "completed",
                note: "Stripe online payment received. Booking completed.",
              });
          }
        }

        console.log("[webhook] block_time_overage_payment processed successfully ✓", {
          invoiceId,
          paymentIntentId: paymentIntent.id,
        });

        void emitBlockTimeUpdated(overageInvoice.user_id);
        void emitPaymentUpdated({
          userId: overageInvoice.user_id,
          bookingId: overageInvoice.booking_id ?? undefined,
          invoiceId: overageInvoice.id,
        });
        if (overageInvoice.booking_id) {
          void emitBookingChanged({ bookingId: overageInvoice.booking_id, userId: overageInvoice.user_id });
        }
        void emitOpsChanged();

        return NextResponse.json({ received: true });
      } catch (err: any) {
        console.error("[webhook] block_time_overage_payment fatal error", {
          message: err?.message,
          stack: err?.stack,
          name: err?.name,
        });
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
      }
    }

    try {
      if (paymentIntent.metadata?.purchase_type !== "block_time") {
        console.log("[webhook] Skipping - non block_time payment intent");
        return NextResponse.json({ received: true });
      }

      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

      if (!supabaseUrl || !serviceKey) {
        console.error("[webhook] Missing Supabase env vars");
        return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
      }

      const supabase = createClient(supabaseUrl, serviceKey) as any;
      const purchaseId = paymentIntent.metadata.purchase_id ?? null;

      const filters = [
        purchaseId ? `id.eq.${purchaseId}` : null,
        `stripe_payment_intent_id.eq.${paymentIntent.id}`,
      ].filter(Boolean) as string[];

      const { data: purchase, error: purchaseErr } = await supabase
        .from("pilot_block_time_purchases")
        .select(`
          id,
          user_id,
          package_id,
          hours_purchased,
          hours_remaining,
          rate_per_hour,
          amount_paid,
          status,
          expires_at,
          stripe_payment_intent_id,
          package:block_time_packages (
            id,
            name,
            hours,
            rate_per_hour,
            validity_days,
            total_price
          )
        `)
        .or(filters.join(","))
        .maybeSingle();

      if (purchaseErr) {
        logErr("load pilot_block_time_purchases FAILED", purchaseErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      if (!purchase) {
        console.error("[webhook] No block time purchase found for payment intent", {
          paymentIntentId: paymentIntent.id,
          purchaseId,
        });
        return NextResponse.json({ received: true });
      }

      const { data: existingInvoice, error: existingInvoiceErr } = await supabase
        .from("invoices")
        .select("id, invoice_number, status, pdf_url, created_at")
        .eq("block_time_purchase_id", purchase.id)
        // Flight and top-up invoices also carry block_time_purchase_id, and
        // more than one row here would make maybeSingle() error out.
        .eq("type", "block_time_purchase")
        .maybeSingle();

      if (existingInvoiceErr) {
        logErr("check existing block time invoice FAILED", existingInvoiceErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      const packageRow = Array.isArray(purchase.package) ? purchase.package[0] : purchase.package;
      const packageName = packageRow?.name ?? paymentIntent.metadata.package_name ?? "Block Time";
      const packageHours = Number(purchase.hours_purchased ?? paymentIntent.metadata.hours_purchased ?? 0);
      const ratePerHour = Number(purchase.rate_per_hour ?? paymentIntent.metadata.rate_per_hour ?? 0);
      const validityDays = Number(packageRow?.validity_days ?? paymentIntent.metadata.validity_days ?? 0);
      const amountPaid = Number(purchase.amount_paid ?? (paymentIntent.amount_received ?? 0) / 100);
      const invoiceAmounts = buildGstBreakdown(amountPaid);
      const activationExpiry = new Date(Date.now() + validityDays * 24 * 60 * 60 * 1000).toISOString();
      const blockTimePromo = await resolveBlockTimePromo(supabase, paymentIntent.metadata, purchase.package_id);
      const promoBonusHours = blockTimePromo?.bonusHours ?? 0;
      const creditedHours = packageHours + promoBonusHours;

      if (existingInvoice) {
        const { error: updatePurchaseErr } = await supabase
          .from("pilot_block_time_purchases")
          .update({
            status: "active",
            activated_at: new Date().toISOString(),
            expires_at: activationExpiry,
            hours_remaining: creditedHours,
            // bonus_hours must be written with hours_remaining: the DB check is
            // hours_remaining <= hours_purchased + bonus_hours (migration 121).
            bonus_hours: promoBonusHours,
            promotion_id: blockTimePromo?.promotionId ?? null,
            stripe_payment_intent_id: paymentIntent.id,
          })
          .eq("id", purchase.id);

        if (updatePurchaseErr) {
          logErr("reactivate existing block time purchase FAILED", updatePurchaseErr);
          return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
        }

        await recordBlockTimePromo(supabase, purchase.id, blockTimePromo);

        try {
          const paymentMethodId =
            typeof paymentIntent.payment_method === "string"
              ? paymentIntent.payment_method
              : (paymentIntent.payment_method as { id?: string } | null)?.id ?? null;

          if (paymentMethodId) {
            const { error: pmUpdateErr } = await supabase
              .from("profiles")
              .update({ default_payment_method_id: paymentMethodId })
              .eq("id", purchase.user_id);

            if (pmUpdateErr) {
              console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
                message: pmUpdateErr.message,
              });
            } else {
              console.log("[webhook] Saved default_payment_method_id for user", purchase.user_id);
            }
          }
        } catch (pmErr: any) {
          console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
            message: pmErr?.message,
          });
        }

        console.log("[webhook] Block time purchase already invoiced; activation refreshed", {
          purchaseId: purchase.id,
          invoiceId: existingInvoice.id,
        });

        await markEventProcessed(supabase, event);

        if (!existingInvoice.pdf_url) {
          try {
            const { data: profile } = await supabase
              .from("profiles")
              .select("full_name, first_name, last_name, phone_country_code, phone_number, email")
              .eq("id", purchase.user_id)
              .single();

            const pdfResult = await requestPdfGeneration({
              type: "block_time_purchase",
              invoiceId: existingInvoice.id,
              invoiceNumber: existingInvoice.invoice_number,
              userId: purchase.user_id,
              createdAt: existingInvoice.created_at,
              packageName,
              packageHours,
              ratePerHour,
              validityDays,
              amountPaid,
              subtotal: invoiceAmounts.subtotal,
              gstAmount: invoiceAmounts.gstAmount,
              total: invoiceAmounts.total,
              customerProfile: profile ?? null,
            });

            console.log("[webhook] Existing block time invoice PDF generated", {
              invoiceId: existingInvoice.id,
              pdfUrl: pdfResult?.pdfUrl,
            });
          } catch (pdfErr: any) {
            console.warn("[webhook] Existing block time invoice PDF generation failed (non-fatal)", {
              message: pdfErr?.message,
            });
          }
        }

        void emitBlockTimeUpdated(purchase.user_id);
        void emitPaymentUpdated({ userId: purchase.user_id, invoiceId: existingInvoice.id });
        void emitOpsChanged();

        return NextResponse.json({ received: true });
      }

      const campaignName = (await getCampaignTitle(supabase, blockTimePromo?.promotionId)) ?? "Offer";
      const invoiceDescription = blockTimePromo
        ? `${packageName} Block Time purchase (${campaignName})`
        : `${packageName} Block Time purchase (normal package)`;

      const { data: invoice, error: invoiceErr } = await supabase
        .from("invoices")
        .insert({
          type: "block_time_purchase",
          user_id: purchase.user_id,
          block_time_purchase_id: purchase.id,
          subtotal: invoiceAmounts.subtotal,
          gst_amount: invoiceAmounts.gstAmount,
          total: invoiceAmounts.total,
          status: "paid",
          payment_method: "stripe",
          stripe_payment_intent_id: paymentIntent.id,
          paid_at: new Date().toISOString(),
        })
        .select("id, invoice_number")
        .single();

      if (invoiceErr || !invoice) {
        logErr("insert block time invoice FAILED", invoiceErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      const { error: lineItemErr } = await supabase
        .from("invoice_line_items")
        .insert({
          invoice_id: invoice.id,
          type: "block_time_hours",
          description: invoiceDescription,
          quantity: packageHours,
          unit_price: ratePerHour,
          amount: amountPaid,
          display_order: 1,
        });

      if (lineItemErr) {
        logErr("insert block time invoice line item FAILED", lineItemErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      if (blockTimePromo) {
        const promoLines = [
          promoBonusHours > 0
            ? {
                invoice_id: invoice.id,
                type: "block_time_hours",
                description: `${campaignName} bonus hours (free)`,
                quantity: promoBonusHours,
                unit_price: 0,
                amount: 0,
                display_order: 2,
              }
            : null,
          blockTimePromo.freeCheckout
            ? {
                invoice_id: invoice.id,
                type: "block_time_hours",
                description: `${campaignName} free checkout flight (included)`,
                quantity: 1,
                unit_price: 0,
                amount: 0,
                display_order: 3,
              }
            : null,
        ].filter(Boolean);
        if (promoLines.length > 0) {
          const { error: promoLineErr } = await supabase.from("invoice_line_items").insert(promoLines);
          if (promoLineErr) logErr("insert promotion invoice line items FAILED (non-fatal)", promoLineErr);
        }
      }

      const { error: updatePurchaseErr } = await supabase
        .from("pilot_block_time_purchases")
        .update({
          status: "active",
          activated_at: new Date().toISOString(),
          expires_at: activationExpiry,
          hours_remaining: creditedHours,
          // bonus_hours must be written with hours_remaining: the DB check is
          // hours_remaining <= hours_purchased + bonus_hours (migration 121).
          bonus_hours: promoBonusHours,
          promotion_id: blockTimePromo?.promotionId ?? null,
          stripe_payment_intent_id: paymentIntent.id,
        })
        .eq("id", purchase.id);

      if (updatePurchaseErr) {
        logErr("activate block time purchase FAILED", updatePurchaseErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      const promoResult = await recordBlockTimePromo(supabase, purchase.id, blockTimePromo);
      if (promoResult?.out_applied_booking_id) {
        void emitBookingChanged({ bookingId: promoResult.out_applied_booking_id, userId: purchase.user_id });
        void emitClearanceUpdated(purchase.user_id);
      }

      await markEventProcessed(supabase, event);

      try {
        const paymentMethodId =
          typeof paymentIntent.payment_method === "string"
            ? paymentIntent.payment_method
            : (paymentIntent.payment_method as { id?: string } | null)?.id ?? null;

        if (paymentMethodId) {
          const { error: pmUpdateErr } = await supabase
            .from("profiles")
            .update({ default_payment_method_id: paymentMethodId })
            .eq("id", purchase.user_id);

          if (pmUpdateErr) {
            console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
              message: pmUpdateErr.message,
            });
          } else {
            console.log("[webhook] Saved default_payment_method_id for user", purchase.user_id);
          }
        }
      } catch (pmErr: any) {
        console.warn("[webhook] Failed to save default_payment_method_id (non-fatal)", {
          message: pmErr?.message,
        });
      }

      try {
        const { data: profile } = await supabase
          .from("profiles")
          .select("full_name, first_name, last_name, phone_country_code, phone_number, email, pilot_arn")
          .eq("id", purchase.user_id)
          .single();

        let pdfResult: any = null;

        try {
          pdfResult = await requestPdfGeneration({
            type: "block_time_purchase",
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoice_number,
            userId: purchase.user_id,
            createdAt: new Date().toISOString(),
            packageName,
            packageHours,
            ratePerHour,
            validityDays,
            amountPaid,
            subtotal: invoiceAmounts.subtotal,
            gstAmount: invoiceAmounts.gstAmount,
            total: invoiceAmounts.total,
            saleName: blockTimePromo ? campaignName : null,
            bonusHours: promoBonusHours,
            freeCheckout: Boolean(blockTimePromo?.freeCheckout),
            customerProfile: profile ?? null,
          });
        } catch (pdfErr: any) {
          console.warn("[webhook] Block time invoice PDF generation failed (non-fatal)", {
            message: pdfErr?.message,
          });
        }

        if (profile?.email) {
          const pilotFirstName =
            profile.first_name?.trim() ||
            profile.full_name?.split(" ")[0]?.trim() ||
            "Pilot";

          const template = blockTimePurchaseConfirmedEmail({
            pilotFirstName,
            packageName,
            packageHours,
            saleName: blockTimePromo ? campaignName : null,
            bonusHours: promoBonusHours,
            freeCheckout: Boolean(blockTimePromo?.freeCheckout),
            currentBalance: creditedHours,
            ratePerHour,
            expiryDate: new Date(activationExpiry).toLocaleDateString("en-AU", {
              timeZone: "Australia/Sydney",
              dateStyle: "medium",
            }),
            validityDays,
            amountPaid,
            invoiceNumber: invoice.invoice_number,
            pdfUrl: pdfResult?.pdfUrl ?? null,
          });

          await sendEmail({
            to: profile.email,
            subject: template.subject,
            html: template.html,
            eventType: "block_time_purchase_confirmed",
            entityType: "block_time_purchase",
            entityId: purchase.id,
            metadata: {
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoice_number,
              packageName,
              hoursPurchased: packageHours,
              ratePerHour,
              pdfUrl: pdfResult?.pdfUrl ?? null,
            },
            attachments: pdfResult
              ? [pdfResult.attachment]
              : undefined,
          });
        }

        if (ADMIN_EMAIL) {
          const customerFullName =
            profile?.full_name?.trim() ||
            `${profile?.first_name || ""} ${profile?.last_name || ""}`.trim() ||
            "Customer";
          const customerPhone = profile?.phone_number
            ? `${profile?.phone_country_code || ""} ${profile.phone_number}`.trim()
            : null;

          const adminTemplate = adminBlockTimePurchaseConfirmedEmail({
            customerName: customerFullName,
            customerEmail: profile?.email || "customer@ozrentaplane.com",
            customerPhone,
            pilotArn: profile?.pilot_arn || null,
            packageName,
            packageHours,
            saleName: blockTimePromo ? campaignName : null,
            bonusHours: promoBonusHours,
            freeCheckout: Boolean(blockTimePromo?.freeCheckout),
            ratePerHour,
            expiryDate: new Date(activationExpiry).toLocaleDateString("en-AU", {
              timeZone: "Australia/Sydney",
              dateStyle: "medium",
            }),
            validityDays,
            amountPaid,
            invoiceNumber: invoice.invoice_number,
            pdfUrl: pdfResult?.pdfUrl ?? null,
            userId: purchase.user_id,
          });

          await sendEmail({
            to: ADMIN_EMAIL,
            subject: adminTemplate.subject,
            html: adminTemplate.html,
            eventType: "admin_block_time_purchase_confirmed",
            entityType: "block_time_purchase",
            entityId: purchase.id,
            metadata: {
              userId: purchase.user_id,
              customerEmail: profile?.email,
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoice_number,
              packageName,
              hoursPurchased: packageHours,
              amountPaid,
            },
            attachments: pdfResult ? [pdfResult.attachment] : undefined,
          }).catch((err) => console.error("[webhook] admin block time email failed:", err));
        }

        const { error: notifErr } = await supabase
          .from("verification_events")
          .insert({
            user_id: purchase.user_id,
            actor_role: "system",
            event_type: "approved",
            title: `${packageName} Block Time activated`,
            body: blockTimePromo
              ? `Your ${packageHours} hour Block Time purchase has been confirmed.${promoBonusHours > 0 ? ` ${campaignName} bonus: +${promoBonusHours} hour${promoBonusHours === 1 ? "" : "s"} added (${creditedHours} hours in total).` : ""}${blockTimePromo.freeCheckout ? " Your free checkout flight is ready to use." : ""}`
              : `Your ${packageHours} hour Block Time purchase has been confirmed and added to your account.`,
            is_read: false,
            email_status: "skipped",
          });

        if (notifErr) {
          console.warn("[webhook] Block time notification insert FAILED (non-fatal)", { message: notifErr.message });
        }
      } catch (notifEx: any) {
        console.warn("[webhook] Block time notification failed (non-fatal)", { message: notifEx?.message });
      }

      console.log("[webhook] block_time payment_intent.succeeded processed successfully ✓", {
        purchaseId: purchase.id,
        invoiceId: invoice.id,
        paymentIntentId: paymentIntent.id,
      });

      void emitBlockTimeUpdated(purchase.user_id);
      void emitPaymentUpdated({ userId: purchase.user_id, invoiceId: invoice.id });
      void emitOpsChanged();

      return NextResponse.json({ received: true });
    } catch (err: any) {
      console.error("[webhook] payment_intent.succeeded fatal error", {
        message: err?.message,
        stack: err?.stack,
        name: err?.name,
      });
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
  }

  if (event.type !== "checkout.session.completed") {
    return NextResponse.json({ received: true });
  }

  const session = event.data.object as Stripe.Checkout.Session;
  console.log("[webhook] checkout.session.completed - session details", {
    session_id: session.id,
    payment_intent: session.payment_intent,
    amount_total: session.amount_total,
    metadata: session.metadata,
    invoice_id: session.metadata?.invoice_id,
    booking_id: session.metadata?.booking_id,
    customer_id: session.metadata?.customer_id,
    invoice_type: session.metadata?.invoice_type,
  });

  try {
    const invoiceType = session.metadata?.invoice_type;
    if (invoiceType !== "checkout" && invoiceType !== "standard") {
      console.log(`[webhook] Skipping - unknown invoice_type: ${invoiceType}`);
      return NextResponse.json({ received: true });
    }

    const invoiceId = session.metadata?.invoice_id;
    const bookingId = session.metadata?.booking_id;
    const customerId = session.metadata?.customer_id;

    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : (session.payment_intent as any)?.id ?? null;

    const isPostFlight =
      session.metadata?.flow === "post_flight" ||
      session.metadata?.is_post_flight === "true";

    const amountPaid = session.amount_total ?? 0;

    console.log("[webhook] Extracted metadata", {
      invoiceId,
      bookingId,
      customerId,
      invoiceType,
      isPostFlight,
      sessionId: session.id,
      paymentIntentId,
      amountPaid,
    });

    if ((!isPostFlight && !invoiceId) || !bookingId || !customerId) {
      console.error("[webhook] Missing required metadata - aborting", {
        invoiceId,
        bookingId,
        customerId,
        isPostFlight,
      });
      return NextResponse.json({ received: true });
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceKey) {
      console.error("[webhook] Missing Supabase env vars");
      return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
    }

    const supabase = createClient(supabaseUrl, serviceKey);

    if (invoiceType === "standard") {
      const [{ data: bookingRecord }, { data: invRecord }] = await Promise.all([
        supabase
          .from("bookings")
          .select("id, status, booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type), flight_records(id, status)")
          .eq("id", bookingId)
          .maybeSingle(),
        invoiceId
          ? supabase
              .from("booking_invoices")
              .select("id, invoice_number, subtotal_cents, total_paid_cents, status")
              .eq("id", invoiceId)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null } as any),
      ]);

      const isPostFlightBooking =
        isPostFlight ||
        bookingRecord?.status === "pending_post_flight_review" ||
        Boolean(
          bookingRecord?.flight_records &&
          (Array.isArray(bookingRecord.flight_records)
            ? bookingRecord.flight_records
            : [bookingRecord.flight_records]
          ).some((fr: any) =>
            ["submitted", "resubmitted", "needs_clarification", "draft"].includes(fr.status)
          )
        );

      if (isPostFlightBooking) {
        console.log("[webhook] Standard invoice post-flight payment received via Stripe - recording payment and holding for admin verification", {
          invoiceId,
          bookingId,
          amountPaid,
        });

        await markEventProcessed(supabase, event);

        // Authoritative total paid: subtotal_cents is fully covered now (including upfront + remaining balance)
        let targetInvoiceId = invoiceId;
        if (!targetInvoiceId) {
          const { data: existingInv } = await supabase
            .from("booking_invoices")
            .select("id, invoice_number, subtotal_cents, total_paid_cents")
            .eq("booking_id", bookingId)
            .maybeSingle();

          if (existingInv) {
            targetInvoiceId = existingInv.id;
          }
        }

        const sessionTotal = session.amount_total ?? amountPaid;
        const baseAmountCents = Number(session.metadata?.base_amount_paid_cents) || (invRecord?.subtotal_cents ?? 0);
        const webhookSurchargeCents = Math.max(0, sessionTotal - baseAmountCents);
        const effectiveSubtotal = Number(session.metadata?.subtotal_cents) || baseAmountCents || (invRecord?.subtotal_cents ?? 0);
        const totalPaidCents = effectiveSubtotal > 0
          ? effectiveSubtotal
          : ((invRecord?.total_paid_cents || 0) + amountPaid);

        const isBlockTime = session.metadata?.is_block_time === "true";
        const blockPackageId = session.metadata?.block_package_id || null;
        const blockHoursDeducted = Number(session.metadata?.block_hours_deducted) || 0;
        const blockHoursRemainingAfter = session.metadata?.block_hours_remaining_after != null && session.metadata?.block_hours_remaining_after !== ''
          ? Number(session.metadata?.block_hours_remaining_after)
          : null;
        const blockHoursBefore = session.metadata?.block_hours_before != null && session.metadata?.block_hours_before !== ''
          ? Number(session.metadata?.block_hours_before)
          : null;
        const blockOverageHours = Number(session.metadata?.block_overage_hours) || 0;
        const blockOverageAmountCents = Number(session.metadata?.block_overage_amount_cents) || 0;
        const blockPackageName = session.metadata?.block_package_name || "Block Time Package";

        let actualHoursRefundRequest: any = null;
        if (session.metadata?.actual_hours_refund_request) {
          try {
            actualHoursRefundRequest = JSON.parse(session.metadata.actual_hours_refund_request);
          } catch (e) {
            console.warn("[webhook] actual_hours_refund_request parse error:", e);
          }
        }

        const notesObj: Record<string, any> = {};
        if (isBlockTime && blockPackageId) {
          notesObj.block_time = {
            package_id: blockPackageId,
            package_name: blockPackageName,
            hours_before: blockHoursBefore,
            hours_deducted: blockHoursDeducted,
            hours_remaining: blockHoursRemainingAfter,
            overage_hours: blockOverageHours,
            overage_amount_cents: blockOverageAmountCents,
          };
        }
        if (session.metadata?.customer_notes) {
          notesObj.customer_notes = session.metadata.customer_notes;
        }
        if (actualHoursRefundRequest) {
          notesObj.actual_hours_refund_request = actualHoursRefundRequest;
        }

        const adminNotesPayload = Object.keys(notesObj).length > 0
          ? JSON.stringify(notesObj)
          : (session.metadata?.customer_notes || null);

        if (!targetInvoiceId) {
          const invoiceNumber = `BKINV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}-${bookingId.slice(0, 6).toUpperCase()}`;
          const { data: newInv } = await supabase
            .from("booking_invoices")
            .insert({
              booking_id: bookingId,
              customer_id: customerId,
              invoice_number: invoiceNumber,
              status: "payment_verification_required",
              currency: "aud",
              vdo_reading: Number(session.metadata?.billed_vdo_hours) || null,
              rate_cents_per_hour: Number(session.metadata?.rate_cents_per_hour) || 33000,
              base_amount_cents: Number(session.metadata?.flight_base_cents) || 0,
              landing_subtotal_cents: Number(session.metadata?.landing_subtotal_cents) || 0,
              subtotal_cents: effectiveSubtotal,
              advance_applied_cents: Number(session.metadata?.credit_applied_cents) || 0,
              stripe_amount_due_cents: 0,
              total_paid_cents: totalPaidCents,
              payment_method: "card",
              stripe_payment_intent_id: paymentIntentId,
              stripe_checkout_session_id: session.id,
              online_payment_surcharge_cents: webhookSurchargeCents > 0 ? webhookSurchargeCents : undefined,
              stripe_gross_amount_cents: sessionTotal > 0 ? sessionTotal : undefined,
              paid_at: new Date().toISOString(),
              finalised_by: customerId,
              finalised_at: new Date().toISOString(),
              admin_notes: adminNotesPayload,
            })
            .select("id")
            .single();

          if (newInv?.id) {
            targetInvoiceId = newInv.id;
          }

          if (targetInvoiceId) {
            let landingItems: any[] = [];
            if (session.metadata?.landing_items) {
              try {
                landingItems = JSON.parse(session.metadata.landing_items);
              } catch (e) {
                console.warn("[webhook] Landing items metadata parse error (non-critical):", e);
              }
            }

            if (Array.isArray(landingItems) && landingItems.length > 0) {
              await supabase.from("booking_landing_charges").delete().eq("booking_invoice_id", targetInvoiceId);
              await supabase.from("booking_landing_charges").insert(
                landingItems.map((item: any) => ({
                  booking_invoice_id: targetInvoiceId,
                  booking_id: bookingId,
                  airport_id: item.airportId || item.id,
                  landing_count: Number(item.landingCount ?? item.c ?? 1),
                  unit_amount_cents: Number(item.unitAmountCents ?? item.u ?? 2895),
                  total_amount_cents: Number(item.totalAmountCents ?? item.t ?? 2895),
                }))
              );
            } else if (session.metadata?.flight_record_id) {
              // Fallback to flight_record_landings in database
              const { data: frLandings } = await supabase
                .from("flight_record_landings")
                .select("airport_id, landing_count, airports(default_landing_fee_cents)")
                .eq("flight_record_id", session.metadata.flight_record_id);

              if (frLandings && frLandings.length > 0) {
                await supabase.from("booking_landing_charges").delete().eq("booking_invoice_id", targetInvoiceId);
                await supabase.from("booking_landing_charges").insert(
                  frLandings.map((l: any) => {
                    const unit = Number(l.airports?.default_landing_fee_cents || 2895);
                    const count = Number(l.landing_count || 1);
                    return {
                      booking_invoice_id: targetInvoiceId,
                      booking_id: bookingId,
                      airport_id: l.airport_id,
                      landing_count: count,
                      unit_amount_cents: unit,
                      total_amount_cents: count * unit,
                    };
                  })
                );
              }
            }
          }
        } else {
          await supabase
            .from("booking_invoices")
            .update({
              payment_method: "card",
              stripe_payment_intent_id: paymentIntentId,
              stripe_checkout_session_id: session.id,
              total_paid_cents: totalPaidCents,
              online_payment_surcharge_cents: webhookSurchargeCents > 0 ? webhookSurchargeCents : undefined,
              stripe_gross_amount_cents: sessionTotal > 0 ? sessionTotal : undefined,
              stripe_amount_due_cents: 0,
              paid_at: new Date().toISOString(),
              status: "payment_verification_required",
              admin_notes: adminNotesPayload,
              updated_at: new Date().toISOString(),
            })
            .eq("id", targetInvoiceId);
        }

        // Deduct block time hours if booking utilized a block time package
        // Idempotent per booking (migration 125): a replayed event or a
        // re-submitted flight gives back the earlier deduction first.
        if (isBlockTime && blockPackageId && blockHoursDeducted > 0) {
          const { error: deductionErr } = await supabase.rpc("set_booking_block_time_deduction", {
            p_booking_id: bookingId,
            p_purchase_id: blockPackageId,
            p_hours: blockHoursDeducted,
            p_overage_hours: blockOverageHours,
            p_overage_amount: blockOverageAmountCents / 100,
          });
          if (deductionErr) {
            // Payment is already taken; alert the team instead of failing the webhook.
            logErr("set_booking_block_time_deduction FAILED (post-flight card payment)", deductionErr);
            await supabase.from("verification_events").insert({
              user_id: customerId,
              actor_role: "system",
              event_type: "message",
              title: "Block time hours not deducted — manual follow-up required",
              body: `Card payment for booking ${bookingId} was received, but ${blockHoursDeducted}h could not be deducted from block time package ${blockPackageId}: ${deductionErr.message}. Please correct the package balance manually.`,
              is_read: false,
              email_status: "pending",
            });
          }

          void emitBlockTimeUpdated(customerId);
        }

        await supabase
          .from("bookings")
          .update({
            status: "pending_post_flight_review",
            payment_status: "final_pending",
            updated_at: new Date().toISOString(),
          })
          .eq("id", bookingId);

        const flightRecordsList = Array.isArray(bookingRecord?.flight_records)
          ? bookingRecord.flight_records
          : (bookingRecord?.flight_records ? [bookingRecord.flight_records] : []);
        const clarificationFr = flightRecordsList.find((fr: any) => fr.status === "needs_clarification");
        if (clarificationFr) {
          await supabase
            .from("flight_records")
            .update({
              status: "resubmitted",
              updated_at: new Date().toISOString(),
            })
            .eq("id", clarificationFr.id);

          await supabase
            .from("flight_record_clarifications")
            .update({ is_resolved: true, resolved_at: new Date().toISOString() })
            .or(`flight_record_id.eq.${clarificationFr.id},booking_id.eq.${bookingId}`);
        }

        const draftFr = flightRecordsList.find((fr: any) => fr.status === "draft");
        if (draftFr) {
          await supabase
            .from("flight_records")
            .update({
              status: "pending_review",
              submitted_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq("id", draftFr.id);
        }

        void requestPdfGeneration({
          type: "standard_booking",
          invoiceId: targetInvoiceId,
        });

        await supabase.from("customer_payment_ledger").insert({
          customer_id: customerId,
          booking_id: bookingId,
          invoice_id: targetInvoiceId,
          invoice_source_type: "booking",
          amount_cents: amountPaid,
          currency: "aud",
          entry_type: "stripe_payment",
          payment_method: "card",
          note: "Post-flight card payment received via Stripe (awaiting admin review)",
          stripe_payment_intent_id: paymentIntentId,
          stripe_checkout_session_id: session.id,
        }).then(({ error: e }) => {
          if (e) console.warn("[webhook] post-flight payment ledger insert (non-critical)", e.message);
        });

        await supabase
          .from("booking_status_history")
          .insert({
            booking_id: bookingId,
            old_status: bookingRecord?.status ?? "pending_post_flight_review",
            new_status: "pending_post_flight_review",
            note: `Post-flight card payment of $${(amountPaid / 100).toFixed(2)} AUD received via Stripe. Awaiting admin flight verification and approval.`,
            changed_by_user_id: null,
          })
          .then(({ error: e }) => {
            if (e) console.warn("[webhook] post-flight status_history insert FAILED (non-critical)", e.message);
          });

        await supabase.from("verification_events").insert({
          user_id: customerId,
          actor_role: "system",
          event_type: "submitted",
          title: "Flight payment received - pending admin review",
          body: "Your post-flight card payment has been received via Stripe. Your flight record is now awaiting admin review and verification.",
          is_read: false,
          email_status: "skipped",
        });

        const [{ data: custProfile }] = await Promise.all([
          supabase.from("profiles").select("email, full_name").eq("id", customerId).maybeSingle(),
        ]);

        const aircraftData = Array.isArray(bookingRecord?.aircraft) ? bookingRecord.aircraft[0] : bookingRecord?.aircraft;
        const reg = aircraftData?.registration ?? "Aircraft";
        const bookingRef = bookingRecord?.booking_reference ?? bookingId.slice(0, 8).toUpperCase();
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

        if (ADMIN_EMAIL) {
          try {
            await sendEmail({
              to: ADMIN_EMAIL,
              subject: `[Admin Action Required] Post-Flight Card Payment Received: ${custProfile?.full_name ?? "Pilot"} — ${reg} (${bookingRef})`,
              html: renderBaseTemplate({
                headline: "Post-Flight Card Payment Received",
                message: `The customer has settled the remaining balance of $${(amountPaid / 100).toFixed(2)} AUD online via Stripe card payment. The flight record and payment are ready for your review and final approval.`,
                details: [
                  { label: "Customer", value: custProfile?.full_name ?? "Pilot" },
                  { label: "Email", value: custProfile?.email ?? "" },
                  { label: "Booking Ref", value: bookingRef },
                  { label: "Aircraft", value: reg },
                  { label: "Amount Paid", value: `$${(amountPaid / 100).toFixed(2)} AUD` },
                  { label: "Payment Method", value: "Stripe Online Card" },
                  { label: "Status", value: "Pending Post-Flight Review" },
                ],
                ctaLabel: "Review & Settle Flight",
                ctaUrl: `${appUrl}/admin/bookings/post-flight/${bookingId}`,
              }),
              eventType: "admin_payment_settled",
              entityType: "booking",
              entityId: bookingId,
            });
          } catch (emailErr) {
            console.warn("[webhook] Admin post-flight payment notification email failed (non-fatal):", emailErr);
          }
        }

        if (custProfile?.email) {
          try {
            await sendEmail({
              to: custProfile.email,
              subject: `Payment Received — Flight Record Under Review (${bookingRef})`,
              html: renderBaseTemplate({
                headline: "Flight Payment Received",
                message: `Thank you. Your card payment of $${(amountPaid / 100).toFixed(2)} AUD has been received and recorded. Your flight record and meter readings are currently being reviewed and verified by our operations team. You will receive your finalized receipt once approved.`,
                details: [
                  { label: "Booking Ref", value: bookingRef },
                  { label: "Aircraft", value: reg },
                  { label: "Amount Paid", value: `$${(amountPaid / 100).toFixed(2)} AUD` },
                  { label: "Payment Method", value: "Card (Stripe Online)" },
                  { label: "Status", value: "Under Review by Operations" },
                ],
                ctaLabel: "View Booking Details",
                ctaUrl: `${appUrl}/dashboard/bookings/${bookingId}`,
              }),
              eventType: "post_flight_payment_received",
              entityType: "booking",
              entityId: bookingId,
            });
          } catch (emailErr) {
            console.warn("[webhook] Customer post-flight payment confirmation email failed (non-fatal):", emailErr);
          }
        }

        void emitPaymentUpdated({ userId: customerId, bookingId, invoiceId: targetInvoiceId });
        void emitBookingChanged({ bookingId, userId: customerId });
        void emitOpsChanged();
        void emitFlightRecordUpdated({ bookingId, userId: customerId });

        console.log("[webhook] post-flight online payment successfully recorded and queued for admin review ✓", { invoiceId: targetInvoiceId, bookingId });
        return NextResponse.json({ received: true });
      }

      console.log("[webhook] Calling mark_booking_invoice_paid_atomic", { invoiceId });

      const { error: rpcErr } = await supabase.rpc("mark_booking_invoice_paid_atomic", {
        p_invoice_id: invoiceId,
        p_stripe_payment_intent_id: paymentIntentId,
        p_stripe_checkout_session_id: session.id,
        p_amount_paid_cents: amountPaid,
      });

      if (rpcErr) {
        logErr("mark_booking_invoice_paid_atomic FAILED", rpcErr);
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      console.log("[webhook] mark_booking_invoice_paid_atomic succeeded ✓");

      await markEventProcessed(supabase, event);

      await supabase
        .from("booking_invoices")
        .update({ payment_method: "card", paid_at: new Date().toISOString() })
        .eq("id", invoiceId);

      await supabase.from("customer_payment_ledger").insert({
        customer_id: customerId,
        booking_id: bookingId,
        invoice_id: invoiceId,
        invoice_source_type: "booking",
        amount_cents: amountPaid,
        currency: "aud",
        entry_type: "stripe_payment",
        payment_method: "card",
        note: "Paid online via Stripe",
        stripe_payment_intent_id: paymentIntentId,
        stripe_checkout_session_id: session.id,
      }).then(({ error: e }) => {
        if (e) console.warn("[webhook] standard payment ledger insert (non-critical)", e.message);
      });

      await supabase
        .from("booking_status_history")
        .insert({
          booking_id: bookingId,
          old_status: "payment_pending",
          new_status: "completed",
          note: "Flight invoice paid via Stripe. Booking completed.",
          changed_by_user_id: null,
        })
        .then(({ error: e }) => {
          if (e) console.warn("[webhook] standard status_history insert FAILED (non-critical)", e.message);
        });

      try {
        let pdfResult: any = null;
        try {
          pdfResult = await requestPdfGeneration({
            type: "standard_booking",
            invoiceId,
          });
          if (pdfResult) {
            console.log("[webhook] Standard booking receipt generated", {
              invoiceId,
              pdfUrl: pdfResult.pdfUrl,
            });
          }
        } catch (pdfErr: any) {
          console.warn("[webhook] Standard booking receipt generation failed (non-fatal)", {
            message: pdfErr?.message,
          });
        }

        const [{ data: profile }, { data: bookingRecord }, { data: invRecord }] = await Promise.all([
          supabase.from("profiles").select("email, full_name").eq("id", customerId).single(),
          supabase
            .from("bookings")
            .select("booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)")
            .eq("id", bookingId)
            .maybeSingle(),
          supabase
            .from("booking_invoices")
            .select("invoice_number, subtotal_cents, total_paid_cents")
            .eq("id", invoiceId)
            .maybeSingle(),
        ]);

        const aircraftData = Array.isArray(bookingRecord?.aircraft) ? bookingRecord.aircraft[0] : bookingRecord?.aircraft;
        const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N';
        const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N');
        const aircraftLabel = aircraftData?.registration
          ? `${cleanType} (${aircraftData.registration})`
          : "Cessna 172N (VH-KZG)";

        const flightDateFormatted = bookingRecord?.scheduled_start
          ? new Date(bookingRecord.scheduled_start).toLocaleDateString("en-AU", {
              timeZone: "Australia/Sydney",
              dateStyle: "full",
            })
          : null;

        const effectivePaidCents = amountPaid > 0 ? amountPaid : (invRecord?.total_paid_cents || invRecord?.subtotal_cents || 0);
        const amountFormatted = `$${(effectivePaidCents / 100).toFixed(2)} AUD`;

        if (profile?.email) {
          const { flightPaymentSettledEmail } = await import("@/lib/email/templates/payment");
          const template = flightPaymentSettledEmail({
            bookingId,
            bookingReference: bookingRecord?.booking_reference ?? null,
            flightDate: flightDateFormatted,
            aircraft: aircraftLabel,
            amountPaid: amountFormatted,
            paymentMethod: "card",
            invoiceNumber: invRecord?.invoice_number ?? null,
            pdfUrl: pdfResult?.pdfUrl ?? null,
            message: "Payment has been received and recorded for your flight. Your booking is now complete.",
          });

          await sendEmail({
            to: profile.email,
            subject: template.subject,
            html: template.html,
            eventType: "post_flight_payment_received",
            entityType: "booking",
            entityId: bookingId,
            attachments: pdfResult ? [pdfResult.attachment] : undefined,
          });
        }

        if (ADMIN_EMAIL) {
          const { adminFlightPaymentSettledEmail } = await import("@/lib/email/templates/payment");
          const adminTemplate = adminFlightPaymentSettledEmail({
            bookingId,
            customerName: profile?.full_name,
            customerEmail: profile?.email,
            bookingReference: bookingRecord?.booking_reference ?? null,
            flightDate: flightDateFormatted,
            aircraft: aircraftLabel,
            amountPaid: amountFormatted,
            paymentMethod: "card",
            invoiceNumber: invRecord?.invoice_number ?? null,
            note: "Paid online via Stripe",
            pdfUrl: pdfResult?.pdfUrl ?? null,
          });

          await sendEmail({
            to: ADMIN_EMAIL,
            subject: adminTemplate.subject,
            html: adminTemplate.html,
            eventType: "admin_payment_settled",
            entityType: "booking",
            entityId: bookingId,
            attachments: pdfResult ? [pdfResult.attachment] : undefined,
          }).catch((err) => console.error("[webhook] standard admin email failed:", err));
        }

        await supabase.from("verification_events").insert({
          user_id: customerId,
          actor_role: "system",
          event_type: "approved",
          title: "Flight payment received - booking complete",
          body: "Your flight payment has been received. Your booking is now complete.",
          is_read: false,
          email_status: "skipped",
        });
      } catch (notifEx: any) {
        console.warn("[webhook] Standard notification failed (non-fatal)", notifEx?.message);
      }

      console.log("[webhook] standard payment processed ✓", { invoiceId, bookingId });

      void emitPaymentUpdated({ userId: customerId, bookingId, invoiceId });
      void emitBookingChanged({ bookingId, userId: customerId });
      void emitOpsChanged();

      return NextResponse.json({ received: true });
    }

    console.log("[webhook] Calling mark_checkout_invoice_paid_atomic", {
      invoiceId,
      sessionId: session.id,
    });

    const { error: rpcErr } = await supabase.rpc("mark_checkout_invoice_paid_atomic", {
      p_invoice_id: invoiceId,
      p_stripe_payment_intent_id: paymentIntentId,
      p_stripe_checkout_session_id: session.id,
      p_amount_paid_cents: amountPaid,
      p_is_stripe_payment: true,
    });

    if (rpcErr) {
      logErr("mark_checkout_invoice_paid_atomic FAILED (returning 500 for Stripe retry)", rpcErr);
      return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
    }

    console.log("[webhook] mark_checkout_invoice_paid_atomic succeeded ✓");

    await markEventProcessed(supabase, event);

    const { error: historyErr } = await supabase.from("booking_status_history").insert({
      booking_id: bookingId,
      old_status: "checkout_payment_required",
      new_status: "completed",
      note: "Checkout invoice paid via Stripe.",
      changed_by_user_id: null,
    });

    if (historyErr) {
      console.warn("[webhook] booking_status_history insert FAILED (non-critical)", {
        message: historyErr.message,
      });
    }

    const { data: invoiceRow } = await supabase
      .from("checkout_invoices")
      .select("checkout_outcome, invoice_number, subtotal_cents, amount_cents")
      .eq("id", invoiceId)
      .single();

    const checkoutOutcome = invoiceRow?.checkout_outcome as string | null;

    let notifTitle = "Checkout payment received";
    let notifBody = "Your checkout invoice has been paid.";

    if (checkoutOutcome === "cleared_to_fly") {
      notifTitle = "Checkout payment received - you're cleared to fly";
      notifBody = "Your checkout invoice has been paid. Aircraft bookings are now available.";
    } else if (checkoutOutcome === "additional_checkout_required") {
      notifTitle = "Checkout invoice paid - additional checkout required";
      notifBody =
        "Your checkout invoice has been paid. An additional checkout session is required before you can be cleared to fly. You can now book another checkout flight.";
    } else if (checkoutOutcome === "checkout_reschedule_required") {
      notifTitle = "Checkout invoice paid - reschedule required";
      notifBody =
        "Your checkout invoice has been paid. You can now book another checkout session when you are ready.";
    } else if (checkoutOutcome === "not_currently_eligible") {
      notifTitle = "Checkout invoice paid";
      notifBody =
        "Your checkout invoice has been paid. Based on your assessment, further training with a qualified instructor is required before you can continue with aircraft hire.";
    }

    try {
      let pdfResult: any = null;
      try {
        pdfResult = await requestPdfGeneration({
          type: "checkout_booking",
          bookingId,
          invoiceId,
        });
      } catch (pdfErr: any) {
        console.warn("[webhook] Checkout invoice PDF generation failed (non-fatal):", pdfErr?.message);
      }

      const [{ data: profile }, { data: bookingRecord }] = await Promise.all([
        supabase.from("profiles").select("email, full_name").eq("id", customerId).single(),
        supabase
          .from("bookings")
          .select("booking_reference, scheduled_start, aircraft_id, aircraft:aircraft_id(registration, aircraft_type)")
          .eq("id", bookingId)
          .maybeSingle(),
      ]);

      const aircraftData = Array.isArray(bookingRecord?.aircraft) ? bookingRecord.aircraft[0] : bookingRecord?.aircraft;
      const rawType = aircraftData?.aircraft_type || (aircraftData as any)?.model || 'Cessna 172N';
      const cleanType = rawType.replace(/^Cessna 172$/, 'Cessna 172N');
      const aircraftLabel = aircraftData?.registration
        ? `${cleanType} (${aircraftData.registration})`
        : "Cessna 172N (VH-KZG)";

      const flightDateFormatted = bookingRecord?.scheduled_start
        ? new Date(bookingRecord.scheduled_start).toLocaleDateString("en-AU", {
            timeZone: "Australia/Sydney",
            dateStyle: "full",
          })
        : null;

      const totalCents = invoiceRow?.amount_cents ?? invoiceRow?.subtotal_cents ?? amountPaid;
      const amountFormatted = `$${(totalCents / 100).toFixed(2)} AUD`;
      const invoiceNumber = invoiceRow?.invoice_number ?? null;

      if (profile?.email) {
        const { flightPaymentSettledEmail } = await import("@/lib/email/templates/payment");
        const template = flightPaymentSettledEmail({
          bookingId,
          bookingReference: bookingRecord?.booking_reference ?? null,
          flightDate: flightDateFormatted,
          aircraft: aircraftLabel,
          amountPaid: amountFormatted,
          paymentMethod: "card",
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
          metadata: { checkoutOutcome: checkoutOutcome ?? null, paymentMethod: "card" },
          attachments: pdfResult ? [pdfResult.attachment] : undefined,
        });
      }

      if (ADMIN_EMAIL) {
        const { adminFlightPaymentSettledEmail } = await import("@/lib/email/templates/payment");
        const adminTemplate = adminFlightPaymentSettledEmail({
          bookingId,
          customerName: profile?.full_name,
          customerEmail: profile?.email,
          bookingReference: bookingRecord?.booking_reference ?? null,
          flightDate: flightDateFormatted,
          aircraft: aircraftLabel,
          amountPaid: amountFormatted,
          paymentMethod: "card",
          invoiceNumber,
          note: "Paid online via Stripe",
          pdfUrl: pdfResult?.pdfUrl ?? null,
        });

        await sendEmail({
          to: ADMIN_EMAIL,
          subject: adminTemplate.subject,
          html: adminTemplate.html,
          eventType: "admin_payment_settled",
          entityType: "checkout",
          entityId: bookingId,
          metadata: { checkoutOutcome: checkoutOutcome ?? null, paymentMethod: "card" },
          attachments: pdfResult ? [pdfResult.attachment] : undefined,
        }).catch((err) => console.error("[webhook] checkout admin email failed:", err));
      }

      const { error: notifErr } = await supabase.from("verification_events").insert({
        user_id: customerId,
        actor_role: "system",
        event_type: "approved",
        title: notifTitle,
        body: notifBody,
        is_read: false,
        email_status: "skipped",
      });

      if (notifErr) {
        console.warn("[webhook] Notification insert FAILED (non-fatal)", {
          message: notifErr.message,
        });
      }
    } catch (notifEx: any) {
      console.warn("[webhook] Notification threw unexpectedly (non-fatal)", {
        message: notifEx?.message,
      });
    }

    console.log("[webhook] checkout.session.completed processed successfully ✓", {
      invoiceId,
      bookingId,
      customerId,
    });

    void emitPaymentUpdated({ userId: customerId, bookingId, invoiceId });
    void emitBookingChanged({ bookingId, userId: customerId });
    void emitClearanceUpdated(customerId);
    void emitOpsChanged();

    return NextResponse.json({ received: true });
  } catch (err: any) {
    console.error("[webhook] checkout.session.completed fatal error", {
      message: err?.message,
      stack: err?.stack,
      name: err?.name,
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
