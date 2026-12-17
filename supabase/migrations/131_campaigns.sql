-- 131_campaigns.sql
--
-- Promotions become reusable campaigns (Black Friday, End of Year, January, ...).
--
--   title            — sale name customers see (menu link, banner, sale page)
--   page_description — intro paragraph on the sale page
--   offer_terms      — sale page terms, one per line
--
-- Also stops two switched-on campaigns from overlapping, so there is never any
-- doubt which offer a customer gets. Run this BEFORE deploying the new code.

BEGIN;

ALTER TABLE public.promotions
  ADD COLUMN IF NOT EXISTS title            text,
  ADD COLUMN IF NOT EXISTS page_description text,
  ADD COLUMN IF NOT EXISTS offer_terms      text;

UPDATE public.promotions SET title = 'Black Friday Sale'
WHERE slug = 'black-friday-2026' AND title IS NULL;

UPDATE public.promotions SET title = name WHERE title IS NULL;

ALTER TABLE public.promotions DROP CONSTRAINT IF EXISTS promotions_no_enabled_overlap;
ALTER TABLE public.promotions
  ADD CONSTRAINT promotions_no_enabled_overlap
  EXCLUDE USING gist (tstzrange(starts_at, ends_at, '[]') WITH &&) WHERE (is_enabled);

COMMIT;

NOTIFY pgrst, 'reload schema';
