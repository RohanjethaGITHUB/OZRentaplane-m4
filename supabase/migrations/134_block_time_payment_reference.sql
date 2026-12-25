-- ============================================================================
-- 134: A unique, stored payment reference for each block time purchase
-- ============================================================================
-- Until now the bank transfer reference for a package ("OZ-NAME-DDHHmm") was
-- worked out from the customer's name and the minute of purchase, so two
-- purchases could in theory get the same one. New purchases now get a random
-- code ("OZ-NAME-7K3QXP") stored here, and the unique index below makes a
-- duplicate impossible. Older purchases keep the reference they were shown
-- (this column stays empty for them).
--
-- Additive only: one nullable column and one index. Safe to run more than once.
-- ============================================================================

BEGIN;

ALTER TABLE public.pilot_block_time_purchases
  ADD COLUMN IF NOT EXISTS payment_reference text;

CREATE UNIQUE INDEX IF NOT EXISTS pilot_block_time_purchases_payment_reference_key
  ON public.pilot_block_time_purchases (payment_reference)
  WHERE payment_reference IS NOT NULL;

COMMIT;
