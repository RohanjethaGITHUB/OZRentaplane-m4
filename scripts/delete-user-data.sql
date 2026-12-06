-- ════════════════════════════════════════════════════════════════════════════
-- Delete ONE customer and ALL their database data, found by email.
--
-- Deletes the user's database rows AND their uploaded files (storage), all
-- from this one SQL script — no other script needed.
--
-- HOW TO USE — only edit the SETTINGS block just below (2 values):
--   1. Put the customer's email.
--   2. Leave DRY RUN as  true  and run: you get a red "DRY RUN … nothing was
--      deleted" message with the row counts per table. Nothing is changed.
--   3. Change DRY RUN to  false  and run again to delete for real. The
--      result table then shows what was deleted.
--   (Supabase may warn about "tables without RLS": choose Run without RLS —
--    they are this script's own temporary tables.)
--
-- Files: rows in storage.objects are removed (the file disappears from the
-- dashboard and can no longer be opened or downloaded). Supabase blocks this
-- by default; the script enables it for this transaction only
-- (storage.allow_delete_query). Supabase notes the underlying bytes may stay
-- in its storage backend — only the Storage API purges those.
-- If your project refuses the file delete, that is shown as a line in the
-- result ("storage.objects — NOT deleted: …") and everything else still runs.
--
-- Safety: refuses an empty email, the business account, admin accounts, and
-- emails that match more than one user. Bookings are matched by OWNER only,
-- so other customers' bookings are never touched.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

DROP TABLE IF EXISTS pg_temp._oz_settings;
CREATE TEMP TABLE _oz_settings (email text NOT NULL, dry_run boolean NOT NULL);

-- ══════════════════════════════ SETTINGS ══════════════════════════════════
--                       customer email              DRY RUN (true / false)
INSERT INTO _oz_settings VALUES ('testuser1@gmail.com',      true);
-- ═══════════════════════════════════════════════════════════════════════════

DROP TABLE IF EXISTS pg_temp._oz_reset_counts;
DROP TABLE IF EXISTS pg_temp._oz_target_user_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_booking_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_checkout_request_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_booking_invoice_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_checkout_invoice_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_flight_record_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_document_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_block_time_purchase_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_invoice_ids;
DROP TABLE IF EXISTS pg_temp._oz_target_files;

CREATE TEMP TABLE _oz_reset_counts (table_name text, rows_deleted integer);
CREATE TEMP TABLE _oz_target_user_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_booking_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_checkout_request_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_booking_invoice_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_checkout_invoice_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_flight_record_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_document_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_block_time_purchase_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_invoice_ids (id text PRIMARY KEY);
CREATE TEMP TABLE _oz_target_files (bucket_id text, name text, PRIMARY KEY (bucket_id, name));

CREATE OR REPLACE FUNCTION pg_temp._oz_has_table(p_schema text, p_table text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT to_regclass(format('%I.%I', p_schema, p_table)) IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION pg_temp._oz_has_col(p_schema text, p_table text, p_col text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = p_schema AND table_name = p_table AND column_name = p_col
  );
$$;

-- Collect ids from p_table into p_target_temp where any of p_match_cols is in p_source_temp.
CREATE OR REPLACE FUNCTION pg_temp._oz_collect_ids_by_idset(
  p_schema text, p_table text, p_target_temp text, p_match_cols text[], p_source_temp text
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_parts text[] := ARRAY[]::text[];
  v_col text;
  v_count integer := 0;
BEGIN
  IF NOT pg_temp._oz_has_table(p_schema, p_table) OR NOT pg_temp._oz_has_col(p_schema, p_table, 'id') THEN
    RETURN 0;
  END IF;
  FOREACH v_col IN ARRAY p_match_cols LOOP
    IF pg_temp._oz_has_col(p_schema, p_table, v_col) THEN
      v_parts := array_append(v_parts, format('%I::text IN (SELECT id FROM pg_temp.%I)', v_col, p_source_temp));
    END IF;
  END LOOP;
  IF array_length(v_parts, 1) IS NULL THEN RETURN 0; END IF;
  EXECUTE format(
    'INSERT INTO pg_temp.%I(id) SELECT DISTINCT id::text FROM %I.%I WHERE %s ON CONFLICT DO NOTHING',
    p_target_temp, p_schema, p_table, array_to_string(v_parts, ' OR ')
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Delete rows from p_table where any of p_match_cols is in p_source_temp; record the count.
CREATE OR REPLACE FUNCTION pg_temp._oz_delete_by_idset(
  p_schema text, p_table text, p_match_cols text[], p_source_temp text
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_parts text[] := ARRAY[]::text[];
  v_col text;
  v_count integer := 0;
BEGIN
  IF NOT pg_temp._oz_has_table(p_schema, p_table) THEN RETURN 0; END IF;
  FOREACH v_col IN ARRAY p_match_cols LOOP
    IF pg_temp._oz_has_col(p_schema, p_table, v_col) THEN
      v_parts := array_append(v_parts, format('%I::text IN (SELECT id FROM pg_temp.%I)', v_col, p_source_temp));
    END IF;
  END LOOP;
  IF array_length(v_parts, 1) IS NULL THEN RETURN 0; END IF;
  EXECUTE format('DELETE FROM %I.%I WHERE %s', p_schema, p_table, array_to_string(v_parts, ' OR '));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO pg_temp._oz_reset_counts(table_name, rows_deleted)
    VALUES (format('%I.%I', p_schema, p_table), v_count);
  END IF;
  RETURN v_count;
END;
$$;

-- Delete rows from p_table where any of p_email_cols equals the email; record the count.
CREATE OR REPLACE FUNCTION pg_temp._oz_delete_by_email(
  p_schema text, p_table text, p_email_cols text[], p_email text
) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_parts text[] := ARRAY[]::text[];
  v_col text;
  v_count integer := 0;
BEGIN
  IF NOT pg_temp._oz_has_table(p_schema, p_table) THEN RETURN 0; END IF;
  FOREACH v_col IN ARRAY p_email_cols LOOP
    IF pg_temp._oz_has_col(p_schema, p_table, v_col) THEN
      v_parts := array_append(v_parts, format('lower(%I::text) = lower(%L)', v_col, p_email));
    END IF;
  END LOOP;
  IF array_length(v_parts, 1) IS NULL THEN RETURN 0; END IF;
  EXECUTE format('DELETE FROM %I.%I WHERE %s', p_schema, p_table, array_to_string(v_parts, ' OR '));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO pg_temp._oz_reset_counts(table_name, rows_deleted)
    VALUES (format('%I.%I', p_schema, p_table), v_count);
  END IF;
  RETURN v_count;
END;
$$;

DO $$
DECLARE
  -- Values come from the SETTINGS block at the top of the file.
  v_email     text    := (SELECT email FROM pg_temp._oz_settings LIMIT 1);
  v_dry_run   boolean := COALESCE((SELECT dry_run FROM pg_temp._oz_settings LIMIT 1), true);
  v_summary   text;
  v_users     integer;
  v_profiles  integer;
  v_admins    integer;
BEGIN
  -- ── Safety checks ─────────────────────────────────────────────────────────
  IF v_email IS NULL OR trim(v_email) = '' OR position('@' IN v_email) = 0 THEN
    RAISE EXCEPTION 'Blocked: v_email is empty or not an email.';
  END IF;
  IF lower(trim(v_email)) IN ('info@ozrentaplane.com') THEN
    RAISE EXCEPTION 'Blocked: % is the business account.', v_email;
  END IF;

  SELECT count(*) INTO v_users FROM auth.users WHERE lower(email::text) = lower(trim(v_email));
  SELECT count(*) INTO v_profiles FROM public.profiles WHERE lower(email::text) = lower(trim(v_email));
  IF v_users > 1 OR v_profiles > 1 THEN
    RAISE EXCEPTION 'Blocked: % matches % auth users and % profiles. Refusing to continue.', v_email, v_users, v_profiles;
  END IF;
  IF v_users = 0 AND v_profiles = 0 THEN
    RAISE EXCEPTION 'No user found for %. Nothing deleted.', v_email;
  END IF;

  -- ── Collect the user id ───────────────────────────────────────────────────
  INSERT INTO pg_temp._oz_target_user_ids(id)
  SELECT id::text FROM auth.users WHERE lower(email::text) = lower(trim(v_email))
  ON CONFLICT DO NOTHING;
  INSERT INTO pg_temp._oz_target_user_ids(id)
  SELECT id::text FROM public.profiles WHERE lower(email::text) = lower(trim(v_email))
  ON CONFLICT DO NOTHING;

  IF (SELECT count(*) FROM pg_temp._oz_target_user_ids) <> 1 THEN
    RAISE EXCEPTION 'Blocked: the auth user and profile for % have different ids. Check manually.', v_email;
  END IF;

  SELECT count(*) INTO v_admins
  FROM public.profiles
  WHERE id::text IN (SELECT id FROM pg_temp._oz_target_user_ids) AND role = 'admin';
  IF v_admins > 0 THEN
    RAISE EXCEPTION 'Blocked: % is an admin account.', v_email;
  END IF;

  -- ── Collect related ids ───────────────────────────────────────────────────
  -- Bookings: OWNER only (never another customer's booking where this user is PIC).
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'bookings', '_oz_target_booking_ids',
    ARRAY['booking_owner_user_id'], '_oz_target_user_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'checkout_requests', '_oz_target_checkout_request_ids',
    ARRAY['user_id', 'customer_id', 'booking_owner_user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'checkout_requests', '_oz_target_checkout_request_ids',
    ARRAY['booking_id'], '_oz_target_booking_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'booking_invoices', '_oz_target_booking_invoice_ids',
    ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'booking_invoices', '_oz_target_booking_invoice_ids',
    ARRAY['customer_id'], '_oz_target_user_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'checkout_invoices', '_oz_target_checkout_invoice_ids',
    ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'checkout_invoices', '_oz_target_checkout_invoice_ids',
    ARRAY['customer_id'], '_oz_target_user_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'flight_records', '_oz_target_flight_record_ids',
    ARRAY['booking_id'], '_oz_target_booking_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'user_documents', '_oz_target_document_ids',
    ARRAY['user_id'], '_oz_target_user_ids');

  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'pilot_block_time_purchases', '_oz_target_block_time_purchase_ids',
    ARRAY['user_id'], '_oz_target_user_ids');

  -- Block time / flight invoices (public.invoices)
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'invoices', '_oz_target_invoice_ids',
    ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'invoices', '_oz_target_invoice_ids',
    ARRAY['block_time_purchase_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_collect_ids_by_idset('public', 'invoices', '_oz_target_invoice_ids',
    ARRAY['booking_id'], '_oz_target_booking_ids');

  -- ── Collect this user's files (before the rows that point at them go) ─────
  -- Exact paths the app stored in the database.
  IF pg_temp._oz_has_col('public', 'user_documents', 'storage_path') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'verification_documents', storage_path FROM public.user_documents
    WHERE storage_path IS NOT NULL AND user_id::text IN (SELECT id FROM pg_temp._oz_target_user_ids)
    ON CONFLICT DO NOTHING;
  END IF;
  IF pg_temp._oz_has_table('public', 'user_document_files') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'verification_documents', storage_path FROM public.user_document_files
    WHERE storage_path IS NOT NULL AND document_id::text IN (SELECT id FROM pg_temp._oz_target_document_ids)
    ON CONFLICT DO NOTHING;
  END IF;
  IF pg_temp._oz_has_table('public', 'block_time_bank_transfer_submissions') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'bank_transfer_receipts', receipt_storage_path FROM public.block_time_bank_transfer_submissions
    WHERE receipt_storage_path IS NOT NULL AND customer_id::text IN (SELECT id FROM pg_temp._oz_target_user_ids)
    ON CONFLICT DO NOTHING;
  END IF;
  IF pg_temp._oz_has_table('public', 'booking_bank_transfer_submissions') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'bank_transfer_receipts', receipt_storage_path FROM public.booking_bank_transfer_submissions
    WHERE receipt_storage_path IS NOT NULL AND customer_id::text IN (SELECT id FROM pg_temp._oz_target_user_ids)
    ON CONFLICT DO NOTHING;
  END IF;
  IF pg_temp._oz_has_table('public', 'checkout_bank_transfer_submissions') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'bank_transfer_receipts', receipt_storage_path FROM public.checkout_bank_transfer_submissions
    WHERE receipt_storage_path IS NOT NULL AND customer_id::text IN (SELECT id FROM pg_temp._oz_target_user_ids)
    ON CONFLICT DO NOTHING;
  END IF;
  IF pg_temp._oz_has_table('public', 'flight_record_attachments') THEN
    INSERT INTO pg_temp._oz_target_files
    SELECT 'flight_record_evidence', storage_path FROM public.flight_record_attachments
    WHERE storage_path IS NOT NULL AND booking_id::text IN (SELECT id FROM pg_temp._oz_target_booking_ids)
    ON CONFLICT DO NOTHING;
  END IF;

  -- Folders the app writes per user / booking:
  --   verification_documents / bank_transfer_receipts / invoice_pdfs: <userId>/...
  --   bank_transfer_receipts: receipts/<userId>/...   flight_record_evidence: <bookingId>/...
  INSERT INTO pg_temp._oz_target_files
  SELECT o.bucket_id, o.name
  FROM storage.objects o
  WHERE
    (o.bucket_id IN ('verification_documents', 'bank_transfer_receipts', 'invoice_pdfs')
      AND split_part(o.name, '/', 1) IN (SELECT id FROM pg_temp._oz_target_user_ids))
    OR (o.bucket_id = 'bank_transfer_receipts'
      AND split_part(o.name, '/', 1) = 'receipts'
      AND split_part(o.name, '/', 2) IN (SELECT id FROM pg_temp._oz_target_user_ids))
    OR (o.bucket_id = 'flight_record_evidence'
      AND split_part(o.name, '/', 1) IN (SELECT id FROM pg_temp._oz_target_booking_ids))
  ON CONFLICT DO NOTHING;

  -- ── Delete: children first ────────────────────────────────────────────────

  -- Flight record children
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_attachments', ARRAY['flight_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_attachments', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_attachments', ARRAY['uploaded_by_user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_landings', ARRAY['flight_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_clarifications', ARRAY['flight_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_record_clarifications', ARRAY['booking_id'], '_oz_target_booking_ids');

  -- Landing charges
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_landing_charges', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_landing_charges', ARRAY['booking_invoice_id'], '_oz_target_booking_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_landing_charges', ARRAY['booking_id'], '_oz_target_booking_ids');

  -- Bank transfer receipts (rows; the files are removed by the script)
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_bank_transfer_submissions', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_bank_transfer_submissions', ARRAY['invoice_id'], '_oz_target_booking_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_bank_transfer_submissions', ARRAY['invoice_id'], '_oz_target_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_bank_transfer_submissions', ARRAY['customer_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_bank_transfer_submissions', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_bank_transfer_submissions', ARRAY['invoice_id'], '_oz_target_checkout_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_bank_transfer_submissions', ARRAY['customer_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_bank_transfer_submissions', ARRAY['purchase_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_bank_transfer_submissions', ARRAY['customer_id'], '_oz_target_user_ids');

  -- Payments ledger
  PERFORM pg_temp._oz_delete_by_idset('public', 'customer_payment_ledger', ARRAY['customer_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'customer_payment_ledger', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'customer_payment_ledger', ARRAY['invoice_id'], '_oz_target_booking_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'customer_payment_ledger', ARRAY['invoice_id'], '_oz_target_checkout_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'customer_payment_ledger', ARRAY['invoice_id'], '_oz_target_invoice_ids');

  -- Terms, cancellations, checkout change requests, instructor assignments
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_terms_acceptances', ARRAY['booking_id', 'checkout_request_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_terms_acceptances', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_cancellation_requests', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_cancellation_requests', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_change_requests', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_change_requests', ARRAY['user_id', 'customer_id', 'requested_by'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_instructor_assignments', ARRAY['checkout_id'], '_oz_target_booking_ids');

  -- History / audit / notifications
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_audit_events', ARRAY['booking_id', 'related_record_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_audit_events', ARRAY['related_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_audit_events', ARRAY['actor_user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_status_history', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_status_history', ARRAY['changed_by_user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'verification_events', ARRAY['user_id', 'actor_user_id'], '_oz_target_user_ids');

  -- Calendar holds (so no orphan active block keeps the aircraft slot taken)
  PERFORM pg_temp._oz_delete_by_idset('public', 'schedule_blocks', ARRAY['related_booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'schedule_blocks', ARRAY['created_by_user_id'], '_oz_target_user_ids');

  -- Aircraft records from this user's flights
  PERFORM pg_temp._oz_delete_by_idset('public', 'aircraft_meter_history', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'aircraft_meter_history', ARRAY['flight_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'aircraft_usage_records', ARRAY['related_booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'aircraft_flight_logs', ARRAY['related_booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'aircraft_flight_logs', ARRAY['pic_user_id', 'created_by', 'updated_by'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'squawks', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'squawks', ARRAY['flight_record_id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'squawks', ARRAY['reported_by_user_id'], '_oz_target_user_ids');

  -- Emails
  PERFORM pg_temp._oz_delete_by_idset('public', 'email_events', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'email_events', ARRAY['entity_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'email_events', ARRAY['entity_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'email_events', ARRAY['entity_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'email_events', ARRAY['entity_id'], '_oz_target_invoice_ids');
  PERFORM pg_temp._oz_delete_by_email('public', 'email_events', ARRAY['recipient_email', 'to_email', 'email'], v_email);
  PERFORM pg_temp._oz_delete_by_email('public', 'email_outbox', ARRAY['recipient_email'], v_email);

  -- Promotion credits / bonus hours
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_credits', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_credits', ARRAY['purchase_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_bonus_grants', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_bonus_grants', ARRAY['purchase_id'], '_oz_target_block_time_purchase_ids');

  -- Block time children (RESTRICT foreign keys → must go before invoices/purchases)
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_topups', ARRAY['purchase_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'block_time_topups', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'pilot_block_time_usage', ARRAY['purchase_id'], '_oz_target_block_time_purchase_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'pilot_block_time_usage', ARRAY['invoice_id'], '_oz_target_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'pilot_block_time_usage', ARRAY['booking_id'], '_oz_target_booking_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'pilot_block_time_usage', ARRAY['user_id'], '_oz_target_user_ids');

  -- Invoices (line items cascade). Booking & checkout invoices go BEFORE the
  -- packages: checkout_invoices.block_time_purchase_id references the package.
  PERFORM pg_temp._oz_delete_by_idset('public', 'invoice_line_items', ARRAY['invoice_id'], '_oz_target_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'invoices', ARRAY['id'], '_oz_target_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'booking_invoices', ARRAY['id'], '_oz_target_booking_invoice_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_invoices', ARRAY['id'], '_oz_target_checkout_invoice_ids');

  -- Block time packages
  PERFORM pg_temp._oz_delete_by_idset('public', 'pilot_block_time_purchases', ARRAY['id'], '_oz_target_block_time_purchase_ids');

  -- Flight records, documents, bookings
  PERFORM pg_temp._oz_delete_by_idset('public', 'flight_records', ARRAY['id'], '_oz_target_flight_record_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'user_document_files', ARRAY['document_id'], '_oz_target_document_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'user_documents', ARRAY['id'], '_oz_target_document_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'historical_checkout_completions', ARRAY['customer_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'checkout_requests', ARRAY['id'], '_oz_target_checkout_request_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'bookings', ARRAY['id'], '_oz_target_booking_ids');

  -- Files (storage.objects). Own savepoint: if the project refuses direct
  -- storage deletes, the rest of the user delete still goes through.
  DECLARE
    v_file_count integer := 0;
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_temp._oz_target_files) THEN
      PERFORM set_config('storage.allow_delete_query', 'true', true);
      DELETE FROM storage.objects o
      USING pg_temp._oz_target_files f
      WHERE o.bucket_id = f.bucket_id AND o.name = f.name;
      GET DIAGNOSTICS v_file_count = ROW_COUNT;
      IF v_file_count > 0 THEN
        INSERT INTO pg_temp._oz_reset_counts(table_name, rows_deleted)
        VALUES ('storage.objects (files)', v_file_count);
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO pg_temp._oz_reset_counts(table_name, rows_deleted)
    VALUES ('storage.objects — NOT deleted: ' || SQLERRM, 0);
  END;

  -- Roles, profile, auth
  PERFORM pg_temp._oz_delete_by_idset('public', 'user_roles', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'refresh_tokens', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'identities', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'sessions', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'mfa_factors', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'one_time_tokens', ARRAY['user_id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('public', 'profiles', ARRAY['id'], '_oz_target_user_ids');
  PERFORM pg_temp._oz_delete_by_idset('auth', 'users', ARRAY['id'], '_oz_target_user_ids');

  IF v_dry_run THEN
    SELECT string_agg(format('%s = %s', table_name, rows_deleted), E'\n' ORDER BY table_name)
    INTO v_summary
    FROM pg_temp._oz_reset_counts;
    -- Raising an error undoes everything above: nothing is deleted.
    RAISE EXCEPTION E'DRY RUN for % — nothing was deleted. Rows that would be deleted:\n%\n\nTo delete for real: change DRY RUN to false in the SETTINGS block at the top and run again.',
      v_email, COALESCE(v_summary, '(none)');
  END IF;
END $$;

COMMIT;

-- What was deleted (real run only):
SELECT table_name, rows_deleted
FROM _oz_reset_counts
UNION ALL
SELECT '── TOTAL ──', COALESCE(sum(rows_deleted), 0)::integer FROM _oz_reset_counts
ORDER BY 1;

