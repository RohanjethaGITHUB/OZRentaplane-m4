-- ============================================================================
-- 133: Restore the standard bank-transfer reject function (from 112)
-- ============================================================================
-- Production ran the 049 version of reject_standard_bank_transfer_atomic with
-- an admin check added by hand. It only marked the receipt 'rejected': it did
-- not record reviewed_by, and left the invoice in
-- 'bank_transfer_pending_review'. The customer's booking page then kept showing
-- "awaiting admin review" and never offered the upload form again.
--
-- This re-creates the 112 version exactly (the same admin check, plus
-- reviewed_by, row lock, newest-receipt guard, invoice back to
-- 'payment_required'), and repairs invoices left stuck by the old one.
-- Safe to run more than once. Nothing is refunded or deleted.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.reject_standard_bank_transfer_atomic(
  p_submission_id uuid,
  p_admin_note text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub RECORD;
  v_caller_id uuid := auth.uid();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_caller_id AND role = 'admin') THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;

  SELECT id, invoice_id, status, submitted_at, created_at
  INTO v_sub
  FROM public.booking_bank_transfer_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Submission not found: %', p_submission_id;
  END IF;
  IF v_sub.status <> 'pending_review' THEN
    RAISE EXCEPTION 'Submission not found or not in pending_review state: %', p_submission_id;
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

  UPDATE public.booking_bank_transfer_submissions
  SET status = 'rejected',
      admin_note = p_admin_note,
      reviewed_by = v_caller_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_submission_id;

  UPDATE public.booking_invoices
  SET status = 'payment_required',
      paid_at = NULL,
      updated_at = now()
  WHERE id = v_sub.invoice_id
    AND status IN ('payment_required', 'bank_transfer_pending_review');
END;
$$;


REVOKE ALL ON FUNCTION public.reject_standard_bank_transfer_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_standard_bank_transfer_atomic(uuid, text) TO authenticated;

-- Repair: invoices still 'bank_transfer_pending_review' although their latest
-- receipt was rejected and nothing is waiting for review. Same end state the
-- reject function now produces, so the customer can upload a new receipt.
UPDATE public.booking_invoices bi
SET status     = 'payment_required',
    paid_at    = NULL,
    updated_at = now()
WHERE bi.status = 'bank_transfer_pending_review'
  AND COALESCE(bi.total_paid_cents, 0) = 0
  AND NOT EXISTS (
    SELECT 1 FROM public.booking_bank_transfer_submissions s
    WHERE s.invoice_id = bi.id AND s.status = 'pending_review'
  )
  AND EXISTS (
    SELECT 1 FROM public.booking_bank_transfer_submissions s
    WHERE s.invoice_id = bi.id AND s.status = 'rejected'
  );

COMMIT;
