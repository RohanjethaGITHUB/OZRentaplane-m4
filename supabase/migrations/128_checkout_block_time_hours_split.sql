-- 128_checkout_block_time_hours_split.sql
--
-- Record Checkout Outcome: when the flight time is paid from block time, the
-- admin can choose HOW MANY hours come from the package. The rest of the VDO
-- is invoiced at the checkout hourly rate (plus landing fees as usual).
--   e.g. VDO 1.6h, admin enters 0.6h -> package -0.6h, invoice 1.0h x rate.
--
-- complete_checkout_outcome_atomic gains p_block_time_hours (DEFAULT NULL).
-- NULL keeps the existing behaviour (as many hours as the package covers), so
-- callers that don't send it are unaffected. Validated inside the same locked
-- transaction: > 0, <= VDO total, <= package balance.
--
-- Body copied from the live definition (migration 127, which includes the
-- editable landing fee) with only the hours split added. The 10-argument
-- version is dropped so calls are never ambiguous; grants are re-applied.

BEGIN;

DROP FUNCTION IF EXISTS public.complete_checkout_outcome_atomic(
  uuid, uuid, numeric, text, jsonb, text, boolean, text, integer, boolean
);

CREATE OR REPLACE FUNCTION public.complete_checkout_outcome_atomic(
  p_booking_id                   uuid,
  p_customer_id                  uuid,
  p_vdo_reading                  numeric(10,1),
  p_checkout_outcome             text,
  p_landing_charges              jsonb     DEFAULT NULL,
  p_admin_notes                  text      DEFAULT NULL,
  p_payment_waived               boolean   DEFAULT false,
  p_waiver_reason                text      DEFAULT NULL,
  p_checkout_rate_cents_per_hour integer   DEFAULT 29000,
  p_deduct_block_time            boolean   DEFAULT false,
  p_block_time_hours             numeric   DEFAULT NULL
)
RETURNS TABLE (
  out_invoice_id             uuid,
  out_amount_due_now_cents   integer,
  out_final_booking_status   text,
  out_pilot_clearance_status text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking                RECORD;
  v_vdo_hours              numeric(10,1);
  v_billable_hours         numeric(10,2);
  v_vdo_base_cents         integer;
  v_landing_subtotal_cents integer  := 0;
  v_final_amount_cents     integer;
  v_advance_balance        integer  := 0;
  v_advance_applied        integer  := 0;
  v_amount_due             integer;
  v_invoice_id             uuid;
  v_invoice_status         text;
  v_final_booking_status   text;
  v_clearance_status       text;
  v_invoice_number         text;
  v_landing                jsonb;
  v_airport_id             uuid;
  v_airport_count          integer;
  v_airport_active         boolean;
  v_unit_amount_cents      integer;
  v_existing_invoice       uuid;
  v_package                public.pilot_block_time_purchases%ROWTYPE;
  v_bt_hours_before        numeric(8,2);
  v_bt_deducted            numeric(8,2);
  v_bt_after               numeric(8,2);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin') THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;

  SELECT id INTO v_existing_invoice FROM checkout_invoices WHERE booking_id = p_booking_id;
  IF FOUND THEN
    RAISE EXCEPTION 'Invoice already exists for booking %', p_booking_id;
  END IF;

  SELECT id, status, booking_type, booking_owner_user_id, aircraft_id
  INTO v_booking
  FROM bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found: %', p_booking_id;
  END IF;
  IF v_booking.booking_type <> 'checkout' THEN
    RAISE EXCEPTION 'Booking is not a checkout booking';
  END IF;
  IF v_booking.status <> 'checkout_completed_under_review' THEN
    RAISE EXCEPTION 'Booking status must be checkout_completed_under_review, got: %', v_booking.status;
  END IF;
  IF v_booking.booking_owner_user_id <> p_customer_id THEN
    RAISE EXCEPTION 'Customer ID mismatch';
  END IF;

  IF p_checkout_outcome NOT IN (
    'cleared_to_fly', 'additional_checkout_required',
    'checkout_reschedule_required', 'not_currently_eligible'
  ) THEN
    RAISE EXCEPTION 'Invalid checkout outcome: %', p_checkout_outcome;
  END IF;

  IF p_payment_waived AND p_checkout_outcome = 'cleared_to_fly' THEN
    RAISE EXCEPTION 'Payment cannot be waived for cleared_to_fly outcome';
  END IF;
  IF p_payment_waived AND (p_waiver_reason IS NULL OR trim(p_waiver_reason) = '') THEN
    RAISE EXCEPTION 'Waiver reason is required when payment is waived';
  END IF;
  IF p_block_time_hours IS NOT NULL AND NOT COALESCE(p_deduct_block_time, false) THEN
    RAISE EXCEPTION 'VALIDATION: Block time hours were given but block time deduction is off.';
  END IF;
  IF p_payment_waived AND COALESCE(p_deduct_block_time, false) THEN
    RAISE EXCEPTION 'VALIDATION: Block time hours cannot be deducted when payment is waived.';
  END IF;

  IF NOT p_payment_waived THEN
    IF p_vdo_reading IS NULL OR p_vdo_reading <= 0 THEN
      RAISE EXCEPTION 'VDO reading must be greater than 0';
    END IF;
    IF p_vdo_reading < 0.1 THEN
      RAISE EXCEPTION 'VDO reading must be at least 0.1 hours';
    END IF;
    IF p_vdo_reading > 5.0 THEN
      RAISE EXCEPTION 'VDO reading exceeds maximum of 5.0 hours';
    END IF;
  END IF;

  IF p_landing_charges IS NULL OR jsonb_array_length(p_landing_charges) = 0 THEN
    RAISE EXCEPTION 'At least one landing airport is required';
  END IF;

  FOR v_landing IN SELECT * FROM jsonb_array_elements(p_landing_charges) LOOP
    v_airport_id := (v_landing->>'airport_id')::uuid;
    v_airport_count := (v_landing->>'landing_count')::integer;
    IF v_airport_id IS NULL OR v_airport_count IS NULL OR v_airport_count < 1 THEN
      RAISE EXCEPTION 'Each landing row must have airport_id and landing_count >= 1';
    END IF;
    SELECT is_active, default_landing_fee_cents INTO v_airport_active, v_unit_amount_cents FROM airports WHERE id = v_airport_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Airport not found: %', v_airport_id;
    END IF;
    IF NOT v_airport_active THEN
      RAISE EXCEPTION 'Airport is not active: %', v_airport_id;
    END IF;
    -- Admin-entered fee per landing (migration 127); airport default otherwise.
    IF NULLIF(v_landing->>'unit_amount_cents', '') IS NOT NULL THEN
      v_unit_amount_cents := (v_landing->>'unit_amount_cents')::integer;
      IF v_unit_amount_cents < 0 OR v_unit_amount_cents > 100000 THEN
        RAISE EXCEPTION 'VALIDATION: Landing fee must be between $0 and $1,000 per landing.';
      END IF;
    END IF;
    v_landing_subtotal_cents := v_landing_subtotal_cents + (v_unit_amount_cents * v_airport_count);
  END LOOP;

  IF p_payment_waived THEN
    v_vdo_hours := COALESCE(p_vdo_reading, 0);
    v_vdo_base_cents := 0;
    v_final_amount_cents := 0;
    v_advance_applied := 0;
    v_amount_due := 0;
    v_invoice_status := 'waived';
    v_final_booking_status := 'completed';
    v_clearance_status := p_checkout_outcome;
  ELSE
    v_vdo_hours := p_vdo_reading;
    v_billable_hours := p_vdo_reading;

    -- ── Block time deduction ────────────────────────────────────────────────
    -- Same package order as process_block_time_flight. The row lock makes a
    -- concurrent drawdown / top-up wait for this transaction.
    IF COALESCE(p_deduct_block_time, false) THEN
      SELECT *
      INTO v_package
      FROM public.pilot_block_time_purchases
      WHERE user_id = p_customer_id
        AND status = 'active'
        AND expires_at > now()
        AND hours_remaining > 0
      ORDER BY queue_position ASC NULLS LAST, activated_at ASC
      LIMIT 1
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'BLOCK_TIME: This pilot has no active block time package with hours remaining.';
      END IF;

      v_bt_hours_before := v_package.hours_remaining;
      IF p_block_time_hours IS NULL THEN
        -- Default: as many hours as the package can cover.
        v_bt_deducted := LEAST(p_vdo_reading, v_bt_hours_before);
      ELSE
        -- Admin chose how many hours come from the package (migration 128);
        -- the rest of the VDO is invoiced at the checkout rate.
        v_bt_deducted := ROUND(p_block_time_hours, 2);
        IF v_bt_deducted <= 0 THEN
          RAISE EXCEPTION 'VALIDATION: Block time hours must be more than 0.';
        END IF;
        IF v_bt_deducted > p_vdo_reading THEN
          RAISE EXCEPTION 'VALIDATION: Block time hours (%h) cannot be more than the VDO total (%h).', v_bt_deducted, p_vdo_reading;
        END IF;
        IF v_bt_deducted > v_bt_hours_before THEN
          RAISE EXCEPTION 'VALIDATION: Block time hours (%h) cannot be more than the package balance (%h).', v_bt_deducted, v_bt_hours_before;
        END IF;
      END IF;
      v_bt_after        := ROUND(v_bt_hours_before - v_bt_deducted, 2);
      -- Hours not taken from the package are billed at the checkout rate.
      v_billable_hours  := GREATEST(p_vdo_reading - v_bt_deducted, 0);

      UPDATE public.pilot_block_time_purchases
      SET hours_remaining = v_bt_after,
          status          = CASE WHEN v_bt_after = 0 THEN 'exhausted' ELSE 'active' END,
          updated_at      = now()
      WHERE id = v_package.id;

      INSERT INTO public.pilot_block_time_usage (
        purchase_id, user_id, booking_id, invoice_id,
        hours_deducted, overflow_hours, overflow_amount, hours_before, hours_after
      ) VALUES (
        v_package.id, p_customer_id, p_booking_id, NULL,
        v_bt_deducted,
        v_billable_hours,
        ROUND(v_billable_hours * p_checkout_rate_cents_per_hour / 100.0, 2),
        v_bt_hours_before,
        v_bt_after
      );
    END IF;

    v_vdo_base_cents := ROUND(v_billable_hours * p_checkout_rate_cents_per_hour)::integer;
    v_final_amount_cents := v_vdo_base_cents + v_landing_subtotal_cents;

    PERFORM pg_advisory_xact_lock(hashtext('customer_credit:' || p_customer_id::text));

    SELECT balance_cents INTO v_advance_balance
    FROM customer_credit_balances WHERE customer_id = p_customer_id;
    v_advance_balance := COALESCE(v_advance_balance, 0);
    v_advance_applied := GREATEST(LEAST(v_advance_balance, v_final_amount_cents), 0);
    v_amount_due := v_final_amount_cents - v_advance_applied;

    IF v_amount_due = 0 THEN
      v_invoice_status := 'paid';
      v_final_booking_status := 'completed';
      v_clearance_status := p_checkout_outcome;
    ELSE
      v_invoice_status := 'payment_required';
      v_final_booking_status := 'checkout_payment_required';
      v_clearance_status := 'checkout_payment_required';
    END IF;
  END IF;

  v_invoice_number := 'CHK-' || to_char(now(), 'YYYYMMDDHH24MISS') || '-' ||
    upper(substring(p_booking_id::text, 1, 6));

  INSERT INTO checkout_invoices (
    customer_id, booking_id, invoice_number, invoice_type, status, currency,
    subtotal_cents, advance_applied_cents, stripe_amount_due_cents, total_paid_cents,
    vdo_reading, vdo_start_reading, vdo_end_reading,
    checkout_duration_hours, checkout_rate_cents_per_hour,
    checkout_calculated_amount_cents, checkout_landing_subtotal_cents,
    checkout_final_amount_cents, checkout_outcome, waiver_reason,
    checkout_completed_by, checkout_completed_at,
    block_time_purchase_id, block_time_hours_deducted, block_time_hours_after
  )
  VALUES (
    p_customer_id, p_booking_id, v_invoice_number, 'checkout',
    v_invoice_status, 'aud',
    v_final_amount_cents, v_advance_applied, v_amount_due, 0,
    p_vdo_reading, NULL, NULL,
    v_vdo_hours, p_checkout_rate_cents_per_hour,
    v_vdo_base_cents, v_landing_subtotal_cents,
    v_final_amount_cents, p_checkout_outcome, p_waiver_reason,
    auth.uid(), now(),
    v_package.id, v_bt_deducted, v_bt_after
  )
  RETURNING id INTO v_invoice_id;

  FOR v_landing IN SELECT * FROM jsonb_array_elements(p_landing_charges) LOOP
    v_airport_id := (v_landing->>'airport_id')::uuid;
    v_airport_count := (v_landing->>'landing_count')::integer;
    SELECT default_landing_fee_cents INTO v_unit_amount_cents FROM airports WHERE id = v_airport_id;
    -- Admin-entered fee per landing (migration 127); airport default otherwise.
    IF NULLIF(v_landing->>'unit_amount_cents', '') IS NOT NULL THEN
      v_unit_amount_cents := (v_landing->>'unit_amount_cents')::integer;
      IF v_unit_amount_cents < 0 OR v_unit_amount_cents > 100000 THEN
        RAISE EXCEPTION 'VALIDATION: Landing fee must be between $0 and $1,000 per landing.';
      END IF;
    END IF;
    INSERT INTO checkout_landing_charges (
      booking_id, airport_id, landing_count, unit_amount_cents, total_amount_cents
    ) VALUES (
      p_booking_id, v_airport_id, v_airport_count,
      v_unit_amount_cents, v_unit_amount_cents * v_airport_count
    );
  END LOOP;

  IF v_advance_applied > 0 THEN
    INSERT INTO public.customer_payment_ledger (
      customer_id, booking_id, invoice_id, invoice_source_type,
      amount_cents, entry_type, note, created_by
    ) VALUES (
      p_customer_id, p_booking_id, v_invoice_id, 'checkout',
      -v_advance_applied, 'advance_applied',
      'Credit applied to checkout invoice', auth.uid()
    );
  END IF;

  UPDATE bookings
  SET status = v_final_booking_status,
      admin_notes = COALESCE(p_admin_notes, admin_notes),
      updated_at = now()
  WHERE id = p_booking_id;

  UPDATE profiles
  SET pilot_clearance_status = v_clearance_status,
      updated_at = now()
  WHERE id = p_customer_id;

  RETURN QUERY SELECT v_invoice_id, v_amount_due, v_final_booking_status, v_clearance_status;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_checkout_outcome_atomic(
  uuid, uuid, numeric, text, jsonb, text, boolean, text, integer, boolean, numeric
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_checkout_outcome_atomic(
  uuid, uuid, numeric, text, jsonb, text, boolean, text, integer, boolean, numeric
) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
