-- 2026-12-20 — Edit Profile Save is broken for every customer (Watchtower task 9e690330)
--
-- POST /api/profile/update (backend/routes/user.ts) writes social_twitter and
-- social_instagram, and both profile doors (src/pages/ProfileEdit.tsx and
-- src/components/profile/ProfileEditPanel.tsx) always send them, even empty.
-- The live user_profiles has neither column (it has social_links jsonb and
-- social_tiktok), so PostgREST answers PGRST204 and every Save is a 500.
-- The code has sent them since 390a3a6c (2025-12-30); no migration added them.
--
-- Additive only: two nullable text columns, no default, no backfill. Fixes Save
-- on live the moment it is applied, with no deploy. The public_profiles view is
-- NOT changed, so the new columns stay off the public read; anon already has no
-- table SELECT on user_profiles (20260806_03_profiles_cut_anon.sql), and the
-- REVOKE below keeps a column-level grant from ever being the way in, the same
-- as social_tiktok (which has no anon grant either).
--
-- Rollback: ALTER TABLE public.user_profiles DROP COLUMN IF EXISTS social_twitter,
--           DROP COLUMN IF EXISTS social_instagram; NOTIFY pgrst, 'reload schema';
--   (only after the route stops writing them, or Save breaks again).

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS social_twitter text,
  ADD COLUMN IF NOT EXISTS social_instagram text;

REVOKE SELECT (social_twitter, social_instagram) ON public.user_profiles FROM anon;

-- PostgREST caches the schema; without this the 500 lasts until its next reload.
NOTIFY pgrst, 'reload schema';
