-- 126_lock_block_time_purchase_writes.sql
--
-- RUN THIS ONLY AFTER THE NEW APPLICATION CODE IS DEPLOYED.
-- (The previous code inserted package reservations with the customer's own
-- session; with this migration applied, that old code would fail with a
-- row-level security error when a customer clicks "Buy … Bank Transfer".)
--
-- Security fix: customers can no longer INSERT or UPDATE their own
-- pilot_block_time_purchases rows. Migration 092 allowed both, which let any
-- logged-in user create an 'active' package, or set their own hours_remaining,
-- directly through the Supabase API. All writes now go through server actions
-- using the service-role client, or an admin session.
--
-- Reading is unchanged ("Pilots can view own block time purchases").

BEGIN;

DROP POLICY IF EXISTS "Pilots can create own block time purchases" ON public.pilot_block_time_purchases;
DROP POLICY IF EXISTS "Pilots can update own block time purchases" ON public.pilot_block_time_purchases;

-- Admin sessions keep full access (admin pages update packages directly).
DROP POLICY IF EXISTS "Admins can manage block time purchases" ON public.pilot_block_time_purchases;
CREATE POLICY "Admins can manage block time purchases"
  ON public.pilot_block_time_purchases
  FOR ALL
  USING (public.get_own_role() = 'admin')
  WITH CHECK (public.get_own_role() = 'admin');

COMMIT;
