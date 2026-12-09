-- 130_standard_booking_discount.sql
--
-- Admin discount on STANDARD flights (the checkout version is migration 129).
--
-- 1. booking_invoices.discount_cents / discount_reason — pay-as-you-fly
--    flights finalised by the admin (Flight Billing / Submit Flight Record).
--    subtotal_cents holds the total AFTER the discount, so card, bank
--    transfer, account credit and mark-paid all use the discounted amount.
--    finalise_standard_booking_invoice_atomic gains p_discount_cents
--    (DEFAULT 0) and p_discount_reason (DEFAULT NULL); validated >= 0 and
--    <= total in the same transaction.
--
-- 2. invoices.discount_amount (dollars) / discount_reason — block time flights. The
--    discount comes off what the customer pays (landing fee invoice first,
--    then the overage invoice); the server action records it per invoice.
--
-- Callers that don't send a discount behave exactly as before.
-- Body copied from the live definition (migration 127) with only the
-- discount added. The 6-argument version is dropped; grants re-applied.

BEGIN;

ALTER TABLE public.booking_invoices
  ADD COLUMN IF NOT EXISTS discount_cents  integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_reason text;
ALTER TABLE public.booking_invoices
  DROP CONSTRAINT IF EXISTS booking_invoices_discount_check;
ALTER TABLE public.booking_invoices
  ADD CONSTRAINT booking_invoices_discount_check CHECK (discount_cents >= 0);

-- invoices stores money in DOLLARS (numeric), so this column is dollars too.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS discount_amount numeric(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_reason text;
ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_discount_check;
ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_discount_check CHECK (discount_amount >= 0);

DROP FUNCTION IF EXISTS public.finalise_standard_booking_invoice_atomic(
  uuid, uuid, numeric, integer, jsonb, text
);

CREATE OR REPLACE FUNCTION public.finalise_standard_booking_invoice_atomic(
  p_booking_id          uuid,
  p_customer_id         uuid,
  p_vdo_reading         numeric(10,1),
  p_rate_cents_per_hour integer   DEFAULT 29000,
  p_landing_charges     jsonb     DEFAULT NULL,
  p_admin_notes         text      DEFAULT NULL,
  p_discount_cents      integer   DEFAULT 0,
  p_discount_reason     text      DEFAULT NULL
)
RETURNS TABLE (
  out_invoice_id           uuid,
  out_amount_due_now_cents integer,
  out_final_booking_status text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_booking                RECORD;
  v_vdo_base_cents         integer;
  v_landing_subtotal_cents integer  := 0;
  v_subtotal_cents         integer;
  v_advance_balance        integer  := 0;
  v_advance_applied        integer  := 0;
  v_amount_due             integer;
  v_invoice_id             uuid;
  v_invoice_status         text;
  v_final_booking_status   text;
  v_invoice_number         text;
  v_landing                jsonb;
  v_airport_id             uuid;
  v_airport_count          integer;
  v_airport_active         boolean;
  v_unit_amount_cents      integer;
  v_existing_invoice       uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin') THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;

  SELECT id INTO v_existing_invoice FROM booking_invoices WHERE booking_id = p_booking_id;
  IF FOUND THEN
    RAISE EXCEPTION 'Invoice already exists for booking %', p_booking_id;
  END IF;

  IF p_vdo_reading IS NULL OR p_vdo_reading <= 0 THEN
    RAISE EXCEPTION 'VDO reading must be greater than 0';
  END IF;
  IF p_vdo_reading < 0.1 THEN
    RAISE EXCEPTION 'VDO reading must be at least 0.1 hours';
  END IF;
  IF p_vdo_reading > 24.0 THEN
    RAISE EXCEPTION 'VDO reading exceeds maximum of 24.0 hours';
  END IF;

  IF p_rate_cents_per_hour IS NULL OR p_rate_cents_per_hour <= 0 THEN
    RAISE EXCEPTION 'Hourly rate must be a positive number';
  END IF;

  SELECT id, status, booking_type, booking_owner_user_id
  INTO v_booking
  FROM bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found: %', p_booking_id;
  END IF;
  IF v_booking.booking_type <> 'standard' THEN
    RAISE EXCEPTION 'Booking is not a standard booking';
  END IF;
  IF v_booking.status <> 'pending_post_flight_review' THEN
    RAISE EXCEPTION 'Booking status must be pending_post_flight_review, got: %', v_booking.status;
  END IF;
  IF v_booking.booking_owner_user_id <> p_customer_id THEN
    RAISE EXCEPTION 'Customer ID mismatch';
  END IF;

  IF p_landing_charges IS NOT NULL AND jsonb_array_length(p_landing_charges) > 0 THEN
    FOR v_landing IN SELECT * FROM jsonb_array_elements(p_landing_charges) LOOP
      v_airport_id    := (v_landing->>'airport_id')::uuid;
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
  END IF;

  v_vdo_base_cents := ROUND(p_vdo_reading::numeric * p_rate_cents_per_hour)::integer;
  v_subtotal_cents := v_vdo_base_cents + v_landing_subtotal_cents;

  -- Admin discount (migration 130): taken off the invoice total, before
  -- account credit. It can bring the total to $0 but never below.
  IF COALESCE(p_discount_cents, 0) < 0 THEN
    RAISE EXCEPTION 'VALIDATION: Discount cannot be negative.';
  END IF;
  IF COALESCE(p_discount_cents, 0) > v_subtotal_cents THEN
    RAISE EXCEPTION 'VALIDATION: Discount ($%) cannot be more than the invoice total ($%).',
      to_char(p_discount_cents / 100.0, 'FM999990.00'), to_char(v_subtotal_cents / 100.0, 'FM999990.00');
  END IF;
  v_subtotal_cents := v_subtotal_cents - COALESCE(p_discount_cents, 0);

  PERFORM pg_advisory_xact_lock(hashtext('customer_credit:' || p_customer_id::text));
  SELECT balance_cents INTO v_advance_balance
  FROM customer_credit_balances WHERE customer_id = p_customer_id;
  v_advance_balance := COALESCE(v_advance_balance, 0);
  v_advance_applied := LEAST(v_advance_balance, v_subtotal_cents);
  v_amount_due := v_subtotal_cents - v_advance_applied;

  IF v_amount_due = 0 THEN
    v_invoice_status := 'paid';
    v_final_booking_status := 'completed';
  ELSE
    v_invoice_status := 'payment_required';
    v_final_booking_status := 'payment_pending';
  END IF;

  v_invoice_number := 'BKINV-' || to_char(now(), 'YYYYMMDDHH24MISS') || '-' ||
    upper(substring(p_booking_id::text, 1, 6));

  INSERT INTO booking_invoices (
    booking_id, customer_id, invoice_number, status, currency,
    vdo_reading, rate_cents_per_hour, base_amount_cents,
    landing_subtotal_cents, subtotal_cents,
    advance_applied_cents, stripe_amount_due_cents, total_paid_cents,
    finalised_by, finalised_at, admin_notes,
    discount_cents, discount_reason
  )
  VALUES (
    p_booking_id, p_customer_id, v_invoice_number, v_invoice_status, 'aud',
    p_vdo_reading, p_rate_cents_per_hour, v_vdo_base_cents,
    v_landing_subtotal_cents, v_subtotal_cents,
    v_advance_applied, v_amount_due, 0,
    auth.uid(),
    now(), p_admin_notes,
    COALESCE(p_discount_cents, 0),
    CASE WHEN COALESCE(p_discount_cents, 0) > 0
         THEN NULLIF(trim(COALESCE(p_discount_reason, '')), '') END
  )
  RETURNING id INTO v_invoice_id;

  IF p_landing_charges IS NOT NULL THEN
    FOR v_landing IN SELECT * FROM jsonb_array_elements(p_landing_charges) LOOP
      v_airport_id := (v_landing->>'airport_id')::uuid;
      v_airport_count := (v_landing->>'landing_count')::integer;
      IF v_airport_id IS NOT NULL AND v_airport_count > 0 THEN
        SELECT default_landing_fee_cents INTO v_unit_amount_cents FROM airports WHERE id = v_airport_id;
      -- Admin-entered fee per landing (migration 127); airport default otherwise.
      IF NULLIF(v_landing->>'unit_amount_cents', '') IS NOT NULL THEN
        v_unit_amount_cents := (v_landing->>'unit_amount_cents')::integer;
        IF v_unit_amount_cents < 0 OR v_unit_amount_cents > 100000 THEN
          RAISE EXCEPTION 'VALIDATION: Landing fee must be between $0 and $1,000 per landing.';
        END IF;
      END IF;
        INSERT INTO booking_landing_charges (
          booking_invoice_id, booking_id, airport_id,
          landing_count, unit_amount_cents, total_amount_cents
        ) VALUES (
          v_invoice_id, p_booking_id, v_airport_id,
          v_airport_count, v_unit_amount_cents, v_unit_amount_cents * v_airport_count
        );
      END IF;
    END LOOP;
  END IF;

  IF v_advance_applied > 0 THEN
    INSERT INTO public.customer_payment_ledger (
      customer_id, booking_id, invoice_id, invoice_source_type,
      amount_cents, entry_type, note, created_by
    ) VALUES (
      p_customer_id, p_booking_id, v_invoice_id, 'booking',
      -v_advance_applied, 'advance_applied',
      'Credit applied to standard booking invoice', auth.uid()
    );
  END IF;

  UPDATE bookings
  SET status = v_final_booking_status,
      admin_notes = COALESCE(p_admin_notes, admin_notes),
      updated_at = now()
  WHERE id = p_booking_id;

  IF v_final_booking_status = 'completed' THEN
    PERFORM public.release_related_schedule_blocks(p_booking_id);
  END IF;

  RETURN QUERY SELECT v_invoice_id, v_amount_due, v_final_booking_status;
END;
$$;

REVOKE ALL ON FUNCTION public.finalise_standard_booking_invoice_atomic(
  uuid, uuid, numeric, integer, jsonb, text, integer, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalise_standard_booking_invoice_atomic(
  uuid, uuid, numeric, integer, jsonb, text, integer, text
) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
