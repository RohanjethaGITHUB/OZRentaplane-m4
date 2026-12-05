-- 125_block_time_integrity_and_bank_transfer_topups.sql
--
-- 1. invoices.status: allow 'bank_transfer_pending_review'.
--    The app already writes this status when a customer uploads a bank
--    transfer receipt for a block time landing / overage invoice
--    (submitStandardBankTransferProof) and reads it everywhere, but the check
--    constraint (migration 106) rejected it, so the update failed silently and
--    the invoice stayed 'awaiting'.
--
-- 2. (Moved to migration 126 — run that one after deploying the new code.)
--
-- Safe to run BEFORE the new code is deployed: the old code does not use
-- anything changed here (only additions: a status value, a function, columns).
--
-- 3. set_booking_block_time_deduction(): the single place a booking's block
--    time deduction is written for the customer post-flight flow. It is
--    idempotent per booking: it first gives back whatever this booking already
--    deducted, then deducts the new amount, all under row locks. A re-submit,
--    a double click, or the admin approval correcting the hours can therefore
--    never take the hours twice or overwrite a top-up / another flight.
--
-- 4. block_time_bank_transfer_submissions: support bank transfer for top-ups
--    (kind = 'topup', topup_hours, topup_amount). Approval applies the top-up
--    with apply_block_time_topup(), using 'bank_transfer:<submission id>' as
--    its idempotency key.

BEGIN;

-- ── 1. invoices.status ──────────────────────────────────────────────────────
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('draft', 'paid', 'awaiting', 'bank_transfer_pending_review', 'void', 'refunded', 'waived'));

-- ── 2. pilot_block_time_purchases RLS ───────────────────────────────────────
-- Moved to 126_lock_block_time_purchase_writes.sql: it must run only AFTER the
-- new application code is deployed (the old code still inserts reservations
-- with the customer's session).

-- ── 3. set_booking_block_time_deduction ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_booking_block_time_deduction(
  p_booking_id      uuid,
  p_purchase_id     uuid,
  p_hours           numeric,
  p_overage_hours   numeric DEFAULT 0,
  p_overage_amount  numeric DEFAULT 0
)
RETURNS TABLE (
  out_hours_before       numeric,
  out_hours_after        numeric,
  out_previous_deducted  numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking    RECORD;
  v_purchase   public.pilot_block_time_purchases%ROWTYPE;
  v_prev       RECORD;
  v_prev_total numeric(8,2) := 0;
  v_hours      numeric(8,2);
  v_before     numeric(8,2);
  v_after      numeric(8,2);
BEGIN
  v_hours := ROUND(COALESCE(p_hours, 0), 2);
  IF v_hours < 0 THEN
    RAISE EXCEPTION 'BLOCK_TIME: Hours to deduct cannot be negative.';
  END IF;

  SELECT id, booking_owner_user_id INTO v_booking
  FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found: %', p_booking_id;
  END IF;

  -- Usage written by the admin drawdown (process_block_time_flight) is linked
  -- to issued invoices and must not be silently reshuffled here.
  IF EXISTS (
    SELECT 1 FROM public.pilot_block_time_usage
    WHERE booking_id = p_booking_id AND invoice_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'BLOCK_TIME: This booking was already billed through the admin billing panel. Correct its hours manually.';
  END IF;

  -- Give back whatever this booking deducted before (any package).
  FOR v_prev IN
    SELECT u.id, u.purchase_id, u.hours_deducted
    FROM public.pilot_block_time_usage u
    WHERE u.booking_id = p_booking_id AND u.invoice_id IS NULL
    ORDER BY u.purchase_id
    FOR UPDATE
  LOOP
    -- Hours given back. A used-up package becomes usable again, but only when
    -- the customer has no other active package (one active package per
    -- customer: idx_one_active_block_time_purchase_per_user, migration 099).
    UPDATE public.pilot_block_time_purchases p
    SET hours_remaining = ROUND(p.hours_remaining + v_prev.hours_deducted, 2),
        status = CASE
          WHEN p.status = 'exhausted'
           AND p.id IS DISTINCT FROM p_purchase_id
           AND NOT EXISTS (
             SELECT 1 FROM public.pilot_block_time_purchases o
             WHERE o.user_id = p.user_id AND o.status = 'active' AND o.id <> p.id
           )
          THEN 'active'
          ELSE p.status
        END,
        updated_at = now()
    WHERE p.id = v_prev.purchase_id;

    IF v_prev.purchase_id = p_purchase_id THEN
      v_prev_total := v_prev_total + v_prev.hours_deducted;
    END IF;

    DELETE FROM public.pilot_block_time_usage WHERE id = v_prev.id;
  END LOOP;

  IF p_purchase_id IS NULL THEN
    RETURN QUERY SELECT NULL::numeric, NULL::numeric, v_prev_total;
    RETURN;
  END IF;

  SELECT * INTO v_purchase
  FROM public.pilot_block_time_purchases
  WHERE id = p_purchase_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Block time purchase not found: %', p_purchase_id;
  END IF;
  IF v_purchase.user_id <> v_booking.booking_owner_user_id THEN
    RAISE EXCEPTION 'BLOCK_TIME: This package belongs to a different customer.';
  END IF;

  v_before := v_purchase.hours_remaining;
  IF v_hours > v_before THEN
    RAISE EXCEPTION 'BLOCK_TIME: Only %h left on the package, cannot deduct %h.', v_before, v_hours;
  END IF;

  v_after := ROUND(v_before - v_hours, 2);

  UPDATE public.pilot_block_time_purchases p
  SET hours_remaining = v_after,
      status = CASE
        WHEN p.status IN ('active', 'exhausted') AND v_after = 0 THEN 'exhausted'
        WHEN p.status = 'exhausted'
         AND NOT EXISTS (
           SELECT 1 FROM public.pilot_block_time_purchases o
           WHERE o.user_id = p.user_id AND o.status = 'active' AND o.id <> p.id
         )
        THEN 'active'
        ELSE p.status
      END,
      updated_at = now()
  WHERE p.id = p_purchase_id;

  IF v_hours > 0 THEN
    INSERT INTO public.pilot_block_time_usage (
      purchase_id, user_id, booking_id, invoice_id,
      hours_deducted, overflow_hours, overflow_amount, hours_before, hours_after
    ) VALUES (
      p_purchase_id, v_purchase.user_id, p_booking_id, NULL,
      v_hours,
      GREATEST(ROUND(COALESCE(p_overage_hours, 0), 2), 0),
      GREATEST(ROUND(COALESCE(p_overage_amount, 0), 2), 0),
      v_before, v_after
    );
  END IF;

  RETURN QUERY SELECT v_before, v_after, v_prev_total;
END;
$$;

REVOKE ALL ON FUNCTION public.set_booking_block_time_deduction(uuid, uuid, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_booking_block_time_deduction(uuid, uuid, numeric, numeric, numeric)
  TO service_role;

-- ── 4. Bank transfer top-ups ────────────────────────────────────────────────
ALTER TABLE public.block_time_bank_transfer_submissions
  ADD COLUMN IF NOT EXISTS kind         text NOT NULL DEFAULT 'purchase',
  ADD COLUMN IF NOT EXISTS topup_hours  numeric(8,2),
  ADD COLUMN IF NOT EXISTS topup_amount numeric(10,2);

ALTER TABLE public.block_time_bank_transfer_submissions
  DROP CONSTRAINT IF EXISTS bt_bank_submissions_kind_check;
ALTER TABLE public.block_time_bank_transfer_submissions
  ADD CONSTRAINT bt_bank_submissions_kind_check
  CHECK (
    (kind = 'purchase' AND topup_hours IS NULL)
    OR (kind = 'topup' AND topup_hours > 0 AND topup_amount > 0)
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
