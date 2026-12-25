-- ============================================================================
-- 132: Xero integration — auto-approve bank transfers that Xero marks as paid
-- ============================================================================
-- How it works:
--   1. A customer uploads a bank transfer receipt (any of the four flows).
--   2. The website creates a matching AUTHORISED sales invoice in Xero, with
--      the exact amount and the payment reference the customer was given.
--   3. When the bank feed arrives, Xero reconciles the payment against that
--      invoice and marks it PAID.
--   4. The website sees PAID (webhook or background sync) and runs the SAME
--      approval the admin button runs. Manual approval always keeps working.
--
-- Everything here is additive and safe to run on the live database:
--   * New tables only readable/writable by the service role (RLS on, no
--     policies). Customers and the admin session client never touch them.
--   * The integration is OFF until an admin connects Xero and switches it on.
--   * The two approve RPCs below are copied verbatim from their latest
--     definitions (090 and 118); the ONLY change is the guard, which now also
--     accepts the service role (auth.uid() is NULL there). Admin calls behave
--     exactly as before. The reviewer / ledger author is NULL for system
--     approvals (all those columns are nullable).
-- ============================================================================

BEGIN;

-- ── 1. Connection (single row) ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.xero_connection (
  id                   smallint     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  status               text         NOT NULL DEFAULT 'disconnected'
                                    CHECK (status IN ('connected', 'disconnected', 'error')),
  tenant_id            text,
  tenant_name          text,
  connection_id        text,
  access_token_enc     text,
  refresh_token_enc    text,
  access_expires_at    timestamptz,
  refresh_lock_until   timestamptz,
  scopes               text,
  connected_by         uuid         REFERENCES auth.users (id) ON DELETE SET NULL,
  connected_at         timestamptz,
  last_error           text,
  last_error_at        timestamptz,
  last_sync_at         timestamptz,
  updated_at           timestamptz  NOT NULL DEFAULT now()
);

INSERT INTO public.xero_connection (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ── 2. Settings (single row) ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.xero_settings (
  id                        smallint    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Master switch: when false nothing is sent to Xero and nothing is approved.
  enabled                   boolean     NOT NULL DEFAULT false,
  -- When false, payments Xero marks as paid are flagged for the admin
  -- ("Paid in Xero — ready to approve") instead of being approved.
  auto_approve              boolean     NOT NULL DEFAULT true,
  account_code              text        NOT NULL DEFAULT '200',
  tax_type                  text        NOT NULL DEFAULT 'OUTPUT',
  invoice_due_days          integer     NOT NULL DEFAULT 7 CHECK (invoice_due_days BETWEEN 0 AND 60),
  -- Alert when an admin-approved payment has not shown up in Xero after this
  -- many business days.
  unpaid_alert_business_days integer    NOT NULL DEFAULT 3 CHECK (unpaid_alert_business_days BETWEEN 1 AND 30),
  alert_email               text,
  updated_by                uuid        REFERENCES auth.users (id) ON DELETE SET NULL,
  updated_at                timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.xero_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ── 3. Customer -> Xero contact cache ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.xero_contacts (
  customer_id      uuid        NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  tenant_id        text        NOT NULL,
  xero_contact_id  text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, tenant_id)
);

-- ── 4. One row per website payable that has a Xero invoice ──────────────────
-- source_type / source_id identify what the customer is paying for:
--   bt_purchase : pilot_block_time_purchases.id
--   bt_topup    : block_time_bank_transfer_submissions.id (kind = 'topup')
--   checkout    : checkout_invoices.id
--   booking     : booking_invoices.id (pay-as-you-fly)
--   bt_flight   : bookings.id (block-time landing / extra-hours invoices,
--                 settled together by one transfer)
-- No foreign keys on source_id: the row must survive the source being
-- deleted (e.g. an abandoned reservation) so the Xero invoice can be voided.
CREATE TABLE IF NOT EXISTS public.xero_payment_links (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type           text        NOT NULL
                                    CHECK (source_type IN ('bt_purchase', 'bt_topup', 'checkout', 'booking', 'bt_flight')),
  source_id             uuid        NOT NULL,
  customer_id           uuid        REFERENCES public.profiles (id) ON DELETE SET NULL,
  booking_id            uuid,
  purchase_id           uuid,
  submission_id         uuid,
  reference             text        NOT NULL,
  description           text        NOT NULL,
  amount_cents          integer     NOT NULL CHECK (amount_cents > 0),

  tenant_id             text,
  xero_contact_id       text,
  xero_invoice_id       text,
  xero_invoice_number   text,

  -- Lifecycle of the Xero invoice itself.
  sync_status           text        NOT NULL DEFAULT 'pending'
                                    CHECK (sync_status IN ('pending', 'created', 'error', 'voided', 'cancelled')),
  xero_status           text,
  xero_amount_paid_cents integer,
  xero_paid_at          timestamptz,

  -- What happened on the website side.
  approval_state        text        NOT NULL DEFAULT 'waiting'
                                    CHECK (approval_state IN ('waiting', 'auto_approved', 'manual_approved', 'needs_review', 'closed')),
  review_reason         text,
  approved_at           timestamptz,

  attempts              integer     NOT NULL DEFAULT 0,
  next_attempt_at       timestamptz NOT NULL DEFAULT now(),
  lock_until            timestamptz,
  last_error            text,
  last_checked_at       timestamptz,
  alerted_unpaid_at     timestamptz,
  alerted_reversal_at   timestamptz,
  alerted_review_at     timestamptz,

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- At most one live link per payable. Voided / cancelled rows stay as history.
CREATE UNIQUE INDEX IF NOT EXISTS xero_payment_links_active_source_uidx
  ON public.xero_payment_links (source_type, source_id)
  WHERE sync_status IN ('pending', 'created', 'error');

CREATE UNIQUE INDEX IF NOT EXISTS xero_payment_links_invoice_uidx
  ON public.xero_payment_links (xero_invoice_id)
  WHERE xero_invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS xero_payment_links_work_idx
  ON public.xero_payment_links (sync_status, approval_state, next_attempt_at);

CREATE INDEX IF NOT EXISTS xero_payment_links_purchase_idx
  ON public.xero_payment_links (purchase_id)
  WHERE purchase_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS xero_payment_links_booking_idx
  ON public.xero_payment_links (booking_id)
  WHERE booking_id IS NOT NULL;

-- ── 5. Webhook delivery log (dedupe + audit) ─────────────────────────────────
CREATE TABLE IF NOT EXISTS public.xero_webhook_events (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_key       text        NOT NULL UNIQUE,
  tenant_id       text,
  event_category  text,
  event_type      text,
  resource_id     text,
  event_date      timestamptz,
  received_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS xero_webhook_events_received_idx
  ON public.xero_webhook_events (received_at DESC);

-- ── 6. Lock the new tables to the service role ───────────────────────────────
ALTER TABLE public.xero_connection     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.xero_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.xero_contacts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.xero_payment_links  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.xero_webhook_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.xero_connection     FROM anon, authenticated;
REVOKE ALL ON public.xero_settings       FROM anon, authenticated;
REVOKE ALL ON public.xero_contacts       FROM anon, authenticated;
REVOKE ALL ON public.xero_payment_links  FROM anon, authenticated;
REVOKE ALL ON public.xero_webhook_events FROM anon, authenticated;

GRANT ALL ON public.xero_connection     TO service_role;
GRANT ALL ON public.xero_settings       TO service_role;
GRANT ALL ON public.xero_contacts       TO service_role;
GRANT ALL ON public.xero_payment_links  TO service_role;
GRANT ALL ON public.xero_webhook_events TO service_role;

-- ── 7. Checkout approval: allow the service role (copied from 090) ──────────
CREATE OR REPLACE FUNCTION public.approve_bank_transfer_atomic(
    p_submission_id uuid
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_caller_id   uuid;
    v_submission  record;
    v_invoice     record;
    v_base_amount integer;
BEGIN
    v_caller_id := auth.uid();
    IF v_caller_id IS NULL THEN
        -- 132: system approval (Xero auto-approve) runs as the service role.
        IF COALESCE(auth.role(), '') <> 'service_role' THEN
            RAISE EXCEPTION 'Unauthorized: not authenticated';
        END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_caller_id AND role = 'admin') THEN
        RAISE EXCEPTION 'Unauthorized: must be an admin';
    END IF;

    SELECT * INTO v_submission FROM public.checkout_bank_transfer_submissions
        WHERE id = p_submission_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Submission not found'; END IF;
    IF v_submission.status != 'pending_review' THEN
        RAISE EXCEPTION 'Submission is not pending review (status: %)', v_submission.status;
    END IF;

    SELECT * INTO v_invoice FROM public.checkout_invoices
        WHERE id = v_submission.invoice_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invoice not found for submission %', p_submission_id;
    END IF;

    IF v_invoice.status != 'payment_required' THEN
        RAISE EXCEPTION 'Invoice % is not in payment_required state (status: %)', v_invoice.id, v_invoice.status;
    END IF;
    IF v_invoice.customer_id != v_submission.customer_id THEN
        RAISE EXCEPTION 'Invoice customer does not match submission customer';
    END IF;
    IF v_invoice.booking_id != v_submission.booking_id THEN
        RAISE EXCEPTION 'Invoice booking does not match submission booking';
    END IF;
    IF v_invoice.invoice_type IS DISTINCT FROM 'checkout' THEN
        RAISE EXCEPTION 'Invoice % is not a checkout invoice', v_invoice.id;
    END IF;

    v_base_amount := GREATEST(
        v_invoice.subtotal_cents - v_invoice.advance_applied_cents - v_invoice.total_paid_cents,
        0
    );

    UPDATE public.checkout_bank_transfer_submissions
    SET status = 'approved', reviewed_by = v_caller_id, reviewed_at = now()
    WHERE id = p_submission_id;

    UPDATE public.checkout_invoices
    SET
        status                         = 'paid',
        paid_at                        = now(),
        payment_method                 = 'bank_transfer',
        total_paid_cents               = total_paid_cents + v_base_amount,
        stripe_amount_due_cents        = 0,
        online_payment_surcharge_cents = 0,
        stripe_fee_rate_bps            = NULL,
        stripe_fee_fixed_cents         = NULL,
        stripe_gross_amount_cents      = NULL,
        updated_at                     = now()
    WHERE id = v_invoice.id;

    IF NOT EXISTS (
        SELECT 1 FROM public.customer_payment_ledger
        WHERE invoice_id = v_invoice.id AND entry_type = 'bank_transfer'
    ) THEN
        INSERT INTO public.customer_payment_ledger (
            customer_id, booking_id, invoice_id, invoice_source_type, amount_cents,
            entry_type, payment_method, note, created_by
        ) VALUES (
            v_invoice.customer_id, v_invoice.booking_id, v_invoice.id, 'checkout', v_base_amount,
            'bank_transfer', 'bank_transfer',
            CASE WHEN v_caller_id IS NULL THEN 'Bank transfer confirmed via Xero' ELSE 'Bank transfer approved' END,
            v_caller_id
        );
    END IF;

    UPDATE public.bookings SET status = 'completed', updated_at = now()
        WHERE id = v_invoice.booking_id;

    UPDATE public.profiles
    SET pilot_clearance_status = v_invoice.checkout_outcome, updated_at = now()
    WHERE id = v_invoice.customer_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.approve_bank_transfer_atomic(uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.approve_bank_transfer_atomic(uuid) TO authenticated, service_role;

-- ── 8. Pay-as-you-fly approval: allow the service role (copied from 118) ────
CREATE OR REPLACE FUNCTION public.approve_standard_bank_transfer_atomic(
  p_submission_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub RECORD;
  v_invoice RECORD;
  v_caller_id uuid := auth.uid();
BEGIN
  IF v_caller_id IS NULL THEN
    -- 132: system approval (Xero auto-approve) runs as the service role.
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
      RAISE EXCEPTION 'Admin access required';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_caller_id AND role = 'admin') THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;

  SELECT id, invoice_id, booking_id, customer_id, status, submitted_at, created_at
  INTO v_sub
  FROM public.booking_bank_transfer_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Submission not found: %', p_submission_id;
  END IF;
  IF v_sub.status <> 'pending_review' THEN
    RAISE EXCEPTION 'Submission is not pending review: %', v_sub.status;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.booking_bank_transfer_submissions s
    WHERE s.invoice_id = v_sub.invoice_id
      AND (
        COALESCE(s.submitted_at, s.created_at, '-infinity'::timestamptz),
        COALESCE(s.created_at, s.submitted_at, '-infinity'::timestamptz),
        s.id
      ) > (
        COALESCE(v_sub.submitted_at, v_sub.created_at, '-infinity'::timestamptz),
        COALESCE(v_sub.created_at, v_sub.submitted_at, '-infinity'::timestamptz),
        v_sub.id
      )
  ) THEN
    RAISE EXCEPTION 'A newer submission exists for this invoice and must be reviewed instead.';
  END IF;

  SELECT id, status, subtotal_cents, advance_applied_cents
  INTO v_invoice
  FROM public.booking_invoices
  WHERE id = v_sub.invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found: %', v_sub.invoice_id;
  END IF;
  IF v_invoice.status NOT IN ('payment_required', 'bank_transfer_pending_review') THEN
    RAISE EXCEPTION 'Invoice is not awaiting payment review: %', v_invoice.status;
  END IF;

  UPDATE public.booking_bank_transfer_submissions
  SET status = 'approved',
      reviewed_by = v_caller_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_submission_id;

  UPDATE public.booking_invoices
  SET status = 'paid',
      payment_method = 'bank_transfer',
      total_paid_cents = subtotal_cents - advance_applied_cents,
      paid_at = now(),
      updated_at = now()
  WHERE id = v_sub.invoice_id;

  INSERT INTO public.customer_payment_ledger (
    customer_id,
    booking_id,
    invoice_id,
    invoice_source_type,
    amount_cents,
    entry_type,
    payment_method,
    note,
    created_by
  ) VALUES (
    v_sub.customer_id,
    v_sub.booking_id,
    v_sub.invoice_id,
    'booking',
    v_invoice.subtotal_cents - v_invoice.advance_applied_cents,
    'bank_transfer',
    'bank_transfer',
    CASE WHEN v_caller_id IS NULL THEN 'Bank transfer confirmed via Xero' ELSE 'Bank transfer approved by admin' END,
    v_caller_id
  );

  UPDATE public.bookings
  SET status = 'completed', updated_at = now()
  WHERE id = v_sub.booking_id;

  PERFORM public.release_related_schedule_blocks(v_sub.booking_id);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.approve_standard_bank_transfer_atomic(uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.approve_standard_bank_transfer_atomic(uuid) TO authenticated, service_role;

COMMIT;
