-- 2026-12-20 — Profile links show on the public page (Watchtower task 0e0a201e)
--
-- 20261220010000 added user_profiles.social_twitter / social_instagram so the
-- Edit Profile Save stopped 500ing, but the public page reads social_links
-- (through the public_profiles view), so a link saved into those columns never
-- showed. POST /api/profile/update now writes twitter / instagram / tiktok into
-- social_links, merged with the keys already there. This copies any value that
-- landed in the columns into social_links, for rows saved in between.
--
-- Never clobbers: a row is touched only when its social_links has no value for
-- that key (missing or blank), so a link already in social_links always wins
-- over the column. Blank column values are skipped. Other keys are kept.
-- Safe whether or not 20261220010000 was applied: each column is checked first.
-- Idempotent: a second run finds every key already present and changes nothing.
--
-- The columns stay (read by nothing, written by nothing) so this is additive;
-- dropping them is a later clean-up once this has run on live.
-- Rollback: none needed (only adds keys that were missing); to undo by hand,
--   remove the copied keys from rows whose column still holds the same value.

DO $$
DECLARE
  col text;
  key text;
BEGIN
  FOREACH col IN ARRAY ARRAY['social_twitter', 'social_instagram', 'social_tiktok'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_profiles' AND column_name = col
    ) THEN
      key := substring(col FROM 8);
      EXECUTE format(
        'UPDATE public.user_profiles
            SET social_links = CASE WHEN jsonb_typeof(social_links) = ''object'' THEN social_links ELSE ''{}''::jsonb END
                               || jsonb_build_object(%L, btrim(%I))
          WHERE btrim(coalesce(%I, '''')) <> ''''
            AND btrim(coalesce(CASE WHEN jsonb_typeof(social_links) = ''object'' THEN social_links ->> %L END, '''')) = ''''',
        key, col, col, key);
    END IF;
  END LOOP;
END $$;
