# Migration Ledger — imagine-this-printed

Audited 2026-07-28 by Iahhm, Watchtower ITP Closeout campaign (tasks `5b86e9ac`,
`c5335439`, `3390cc85`). Read-only against production throughout — every
APPLIED/MISSING claim below comes from a live `information_schema` / `pg_proc`
/ `pg_policies` / `pg_trigger` SELECT run against the production database, not
from reading file contents and assuming. No migration was applied, no `supabase
db push`/`db reset` was run, nothing was written to the live database.

## 2026-12-20 — Profile links to social_links: `20261220030000_user_profiles_social_links_backfill.sql` NOT APPLIED, apply right after the API ship (Levi James, Watchtower `0e0a201e`)

- `POST /api/profile/update` now writes Twitter / Instagram / TikTok into `social_links` (jsonb, merged with the stored keys)
  and no longer writes `social_twitter` / `social_instagram`; the public page and Edit Profile read `social_links`. This file
  copies any value that landed in those columns (and `social_tiktok`) into `social_links` where that key is missing or blank.
  A link already in `social_links` always wins; other keys kept. Each column is checked in `information_schema` first, so it
  is safe whether or not `20261220010000` was applied. Proven on PGlite with and without the columns, run twice (idempotent):
  `jobs/saturn/20261220-t0e0a201e-*.previews/backfill-proof.mjs`. Apply AFTER the API ship (before it, the old API still
  writes the columns, so a row saved in between would need a second run; re-running is safe). The columns stay, read and
  written by nothing; dropping them is a later clean-up.

## 2026-12-20 — Edit Profile Save: `20261220010000_user_profiles_social_twitter_instagram.sql` APPLIED + TRACKED (Iahhm + Zero Nine, Watchtower `9e690330`)

- **APPLIED LIVE** 2026-12-20 01:37:47Z (12/19 8:37 PM ET) by Zero Nine, dry-run in a rolled-back transaction first, then one
  transaction with the ledger row inserted into `supabase_migrations.schema_migrations`. No deploy needed. Verified live after: 50 -> 52
  columns, both nullable text with the same grants as `social_tiktok` (anon has no SELECT), every other value in all 10 profiles
  unchanged, the save writes no column the table lacks. Walked on the live site as a throwaway customer (removed after): Save works on
  `/account/profile/edit` and on the My Profile panel, photo and shipping address stay after a reload.
- OUTAGE FIX. `POST /api/profile/update` writes `social_twitter` and `social_instagram`, which live `user_profiles` never had
  (PGRST204), so every customer's Save on Edit Profile and on the My Profile panel was a 500. Adds both as nullable text, no
  default, no backfill; `public_profiles` view unchanged; ends with `NOTIFY pgrst, 'reload schema'`. Safe to run twice (PGlite).
  Route test: `backend/routes/user.profile-update.test.ts`. Rollback is in the file header (only after the route stops writing
  the columns).

## 2026-12-19 — room / wall shot 10 ITC: `20261219230000_room_shot_10_itc.sql` APPLIED + TRACKED (Marcus Wolfe, Watchtower `029fb6f3`)

- **APPLIED LIVE** 2026-12-19 21:40Z on David's yes, dry-run in a rolled-back transaction first, then one transaction with the
  ledger row inserted into `supabase_migrations.schema_migrations`. One row: `room_mockup` 5 -> 10 (base and current). All 10
  wallets had the same balances before and after. The live page and API already read this row, so no deploy was needed; the code
  beside it only moves the fallback for when the row cannot be read. Rollback is in the file header.

## 2026-12-19 — credit prices keep 20%: `20261219221500_credit_prices_keep_20_percent.sql` NOT APPLIED, apply with the ship (Marcus Wolfe, Watchtower `fc7f2a41`)

- Raises three `imagination_pricing` rows to the prices David approved: `3d_convert` 89 -> 90, `tryon_standard` 10 -> 14,
  `tryon_premium` 25 -> 27. Touches no wallet, ledger or order. Run on a throwaway local Postgres 18 only: first run 3 rows,
  second run 0, a price an admin set higher stays, every other row and both test wallets unchanged. The code floors the same
  three prices, so the charge is right before and after it runs. Rollback is in the file header.

## 2026-10-28 — print bridge paid time: `orders.paid_at` + trigger `on_order_paid_stamp` APPLIED + TRACKED (Zero Pluto, Watchtower `b17dc9f6`)

- `20261028220000_orders_paid_at.sql` — **APPLIED LIVE** 2026-10-28 ~21:45Z, dry-run in a rolled-back transaction
  first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`. Adds the
  nullable `orders.paid_at timestamptz`, backfills the 6 paid rows with `paid_at = created_at` (their real paid time
  was never recorded), trigger `on_order_paid_stamp` (BEFORE INSERT OR UPDATE OF payment_status: stamps
  `clock_timestamp()` once, when a row is or becomes 'paid' with no stamp) and the partial index `idx_orders_paid_at`.
  The dry run proved: a webhook-shaped flip stamps; a later status update, a same-value payment_status update,
  paid -> refunded -> paid and an Etsy-style upsert all keep the first stamp; an insert as paid stamps; an explicit
  paid_at is kept; a pending row stays unstamped; from the print bridge's seeded cursor (2026-09-12T14:07:56.865516Z)
  no old order comes back. Verified live after: column, trigger, index and ledger row present, 6 backfilled, 3 pending
  unstamped, 0 past the seeded cursor, and the route's own PostgREST query answers (0 rows from the cursor). Live code
  does not read it yet: `backend/routes/print-bridge.ts` GET /queue walks it once the b17dc9f6 branch ships.
  Rollback is in the file header.

## 2026-11-04 — live printer cam: `order_print_live` NOT APPLIED, apply before the ship (Cole Iverson, Watchtower `528180f9`)

- `20261104130000_order_print_live.sql` — **NOT APPLIED to production.** Run on a throwaway local Postgres 18 only:
  safe to run twice, two pushes leave one row, an unknown order is refused with 23503, anon and authenticated both get
  permission denied, RLS on with 0 policies, deleting the order clears its rows. Apply it before the code ships: until
  then POST /api/print-bridge/live answers 500 (Watchtower logs it and moves on) and the order page shows no live view.
  Empty table, unread by live code, so applying ahead of the ship is harmless.
  Rollback = `drop table public.order_print_live;` (nothing references it).

## 2026-10-26 — store referral link: `vendor_storefronts.referral_code` + `referral_percent` APPLIED, NOT TRACKED (Zero Pluto, Watchtower `1a699ba8`; renamed by Zero Nine, `963903af`)

- `20261026211000_vendor_store_referral.sql` — **APPLIED LIVE** 2026-10-26 by Zero Pluto. It was committed as
  `20261026210000_vendor_store_referral.sql`, the same version as `20261026210000_vendor_store_inbox.sql`, so
  Zero Nine renamed it to `20261026211000` before it shipped; the SQL is unchanged. Verified live 2026-10-26 16:25Z
  by SELECT: both columns, `vendor_storefronts_referral_code_check`, `vendor_storefronts_referral_percent_check`,
  `idx_vendor_storefronts_referral_code`, `idx_orders_store_referral`, and slug `crystal` = code `CRYSTAL`, percent
  NULL. No row in `supabase_migrations.schema_migrations` (version `20261026210000` there is the inbox); every
  statement is `if not exists` / null-guarded, so a later `db push` that runs it again changes nothing.

## 2026-10-26 — store discount codes: `vendor_store_discount_codes` APPLIED + TRACKED (Dr. Dill, Watchtower `b72f83b5`)

- `20261026220000_vendor_store_discount_codes.sql` — **APPLIED LIVE** 2026-10-26 16:18Z, dry-run in a rolled-back
  transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`.
  Creates the empty table (storefront_id FK ON DELETE CASCADE, code upper-case CHECK `^[A-Z0-9][A-Z0-9_-]{2,23}$`,
  kind percent|amount, amount > 0 and <= 100 for percent, ends_on date, active, UNIQUE (storefront_id, code)).
  RLS on with no policies and every grant revoked from anon/authenticated. Verified live: anon REST read and insert
  both 401, service role 200 (empty); the CHECKs refused a lower-case code and 101 percent inside the dry run.
  Rollback = `drop table public.vendor_store_discount_codes;` (no other table references it; checkout orders keep
  the code they used in `orders.metadata.vendor_store.discount`).

## 2026-10-26 — store ship-from address: `vendor_storefronts.ship_from` APPLIED + TRACKED (Mia Potts, Watchtower `41551288`)

- `20261026230000_vendor_store_ship_from.sql` — **APPLIED LIVE** 2026-10-26, dry-run in a rolled-back transaction
  first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`. Adds the
  nullable `vendor_storefronts.ship_from jsonb` (where a store seller ships her own items from: her package is rated
  from it at checkout and her Print label buys from it). Additive and unread by the live code, so applying ahead of
  the ship is harmless; 0 rows set. Rollback = `alter table vendor_storefronts drop column ship_from;`.

## 2026-10-26 — store inbox: `vendor_storefronts.inbox_mailbox_id` + crystal@ mailbox APPLIED + TRACKED (Dr. Dill, Watchtower `f4a337b0`)

- `20261026210000_vendor_store_inbox.sql` — **APPLIED LIVE** 2026-10-26 15:43Z, dry-run in a rolled-back
  transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`.
  Adds `vendor_storefronts.inbox_mailbox_id` (FK email_mailboxes, ON DELETE SET NULL, partial UNIQUE: one mailbox
  per store), creates the ACTIVE `crystal@imaginethisprinted.com` mailbox (id `4d9ad818`, user_id null until she
  claims the store; no forward_to) and links it to slug `crystal`. From that moment the Resend webhook stores her
  mail and Jev files spam archived (Junk). Verified live: a test email landed in her inbox unread, a cold SEO pitch
  landed archived + read; both test rows and the test reply deleted after the walk. Rollback = `update
  vendor_storefronts set inbox_mailbox_id = null; drop index idx_vendor_storefronts_inbox; alter table
  vendor_storefronts drop column inbox_mailbox_id;` and deactivate (not delete: it cascades her mail) the mailbox.
## 2026-10-12 — products public read narrowed to published rows; catalogue policies codified (Cole Iverson, Watchtower `7e54a10f`)

New file: **`20261012210000_restrict_products_public_read.sql`** — **APPLIED LIVE
2026-10-12** in one transaction by `scripts/apply-restrict-products-public-read.mjs
--apply`, dry-run first (rolled back), ledger row inserted into
`supabase_migrations.schema_migrations` in the same transaction.

- **The leak it closes.** Production's `products` SELECT policy was `"Anyone can
  view products"` `USING (true)` and no migration created it. Measured through
  the real anon key just before the apply: 2,605 rows readable, 2,567 of them
  unpublished (drafts, design-library imports, rejected, archived). After: 38,
  all published; a draft fetched by id returns `[]`.
- **Replacement.** `"All users can view approved products"` `USING (approved =
  true AND status = 'active')` for everyone (the 002 rule, now actually live),
  plus three signed-in reads: `"Staff can view all products"` (admin/manager via
  `get_user_role`), `"Vendors can view their own products"`, `"Creators can view
  their own products"`. Every `src/` reader of unpublished rows is an admin,
  vendor or the creator's own profile page; the customer Step Flow and every
  backend path run on the service role.
- **Chain convergence on `products`.** Dropped the chain-only `"Vendors can
  manage their own products"` (002) and `"Admins have full access to all
  products"` (005), which production never had, and codified production's three
  `"Admins can insert/update/delete products"` with their live definitions.
- **`imagination_products`, `imagination_product_sizes`, `shipping_methods`.**
  Their live public reads and admin manage rules are now created by this file.
  The tables themselves are still created by no migration, so every block sits
  behind `to_regclass`.
- **Proof.** `node scripts/verify-rls-policy-reconciliation.mjs --live` → PASS:
  strict convergence on the four tables identical (10 / 2 / 2 / 1 policies,
  expressions included), no live-only wide-open policy, probe: anon 38/38 with 0
  unpublished, customer 38, draft owner 40 (published + own), admin 2,605/2,605.
  Real-JWT PostgREST check with a throwaway user (deleted): customer reads 38 and
  a PATCH on a draft matches 0 rows; promoted to admin it reads 2,605, the pending
  queue, the 2,369 held-back library rows, and a no-op PATCH on a draft returns
  the row.
- **Rollback** (restores the old exposure, so only in an emergency):
  `CREATE POLICY "Anyone can view products" ON public.products FOR SELECT USING (true);`
  The new rules can stay; permissive policies are OR-ed.

## 2026-09-22 — email_logs authenticated INSERT dropped (Sifu, Watchtower `0c9f693c`)

New file: **`20260922220000_drop_email_logs_authenticated_insert.sql`**. Closes
the residual `82d4ae2e` left live on purpose. `"Service can insert email logs"`
was `FOR INSERT TO authenticated WITH CHECK (true)` — any signed-in customer
could forge an `email_logs` row. `service_role` has `rolbypassrls`, and no
`src/` path writes the table, so the policy granted nothing the backend used.
One guarded `DROP POLICY IF EXISTS` behind `to_regclass`. The admin SELECT
policy is untouched. Grants (including `TRUNCATE`, which RLS does not gate)
stay with Watchtower `b6d6720f`. Verifier: the name is gone from
`KNOWN_LIVE_RESIDUALS` and listed in `CLOSED_RESIDUALS`, because the live
wide-open scan only sees `public` / `anon` and would not notice this policy
coming back.

## 2026-09-22 — `print_materials` APPLIED + TRACKED, initial stock seeded (Lucas Blaze, Watchtower `c89e511c`)

- `20260819230000_print_materials.sql` — **APPLIED LIVE** 2026-09-22 via
  `node --env-file=backend/.env scripts/apply-pending-migrations.mjs
  --only=print-materials --apply --track` (PLAN entry `print-materials`).
  **Tracked** in `supabase_migrations.schema_migrations` as version
  `20260819230000`. It had been merged to `main` since 2026-08-19 and sat
  unapplied for a month, so the Admin Dashboard "Filament & Paint" tab and the
  filament/paint plan on every toy order were dark that whole time (the code
  degrades silently — `matchMaterials()` returns `null` on a missing relation,
  so orders simply shipped with no color plan and nothing errored).
- **Verified read-only after the apply:** all 15 columns with the file's types
  and defaults; `print_materials_kind_check`, `print_materials_hex_check`,
  the `(kind, brand, material, color_name)` UNIQUE and the pkey all present;
  `print_materials_kind_active_idx` present; `relrowsecurity = true` with
  **zero policies** — the intended service-role-only posture, same as
  `blank_inventory`.
- **Note for the anon-grant sweep (task `b6d6720f`):** this table arrives with
  Supabase's default `anon` / `authenticated` table grants (SELECT/INSERT/
  UPDATE/DELETE). RLS-on-with-no-policies denies all of it, so it is not
  reachable today, but it is one more table for that sweep to revoke.
- **Initial stock seeded through the live admin API** (`POST
  /api/admin/print-materials/bulk`, 13 rows). The four filament rows are the
  spools physically loaded in the two A1s, read live off the AMS via the
  Watchtower `printers` table: Bambu Lab PLA Matte `#757575` (genuine RFID),
  Unbranded PLA `#ffffff`, `#000000` (qty 2 — loaded on both machines) and
  `#f65973`. The nine paint rows are **placeholders at `qty_on_hand = 0`**;
  `matchMaterials()` filters on `qty_on_hand > 0`, so they cannot put a paint
  the shop does not own onto a floor sheet.
- CRUD proven against production through the deployed route: GET, GET
  `?kind=filament`, POST, POST duplicate → 409, POST bad hex → 400, PUT,
  DELETE. The real `matchMaterials()` was then run against the seeded stock and
  produced `Load filament: 1. Black …; 2. Coral Pink …; 3. White …; 4. NO STOCK
  MATCH for #0000ff — restock needed`.

## 2026-09-22 — legacy wide-open RLS policies reconciled FORWARD (Sifu, Watchtower `82d4ae2e`)

New file: **`20260922210000_drop_legacy_wide_open_rls_policies.sql`**. Full
writeup with the audit table and the live evidence:
`docs/SECURITY-rls-policy-reconciliation-82d4ae2e.md`.

**The gap.** The August 2026 hardening (2026-08-06 `security_round2`, and commit
`dbb8476` on 2026-08-19 for the anon INSERT policies) dropped wide-open policies
by running SQL straight at production — path (2)/(3) below. Production was
correct; the repo was not. `002_rls_policies.sql` and
`20251231000002_community_features.sql` still `CREATE` those policies and nothing
later dropped them, so `supabase db reset` / a staging stack / a DR rebuild /
a test database replayed the chain and came up **wide open** while production was
locked. A fresh environment was strictly less safe than prod.

**What the new file does.** Seven `DROP POLICY IF EXISTS` statements, each behind
a `to_regclass(...) IS NOT NULL` guard inside one `DO $$ … $$` block:
`points_transactions` / `itc_transactions` / `referral_transactions` /
`order_items` / `vendor_payouts` / `founder_earnings` (all six "System can …"
policies from `002_rls_policies.sql`) and `community_boost_earnings`
("System can insert earnings"). **No historical migration was edited** —
checksums and history intact.

- The guards are not decoration: `DROP POLICY IF EXISTS "p" ON t` still raises
  `42P01` when `t` is missing (`IF EXISTS` covers the policy, not the relation —
  verified live inside a rolled-back transaction). Without them the file aborts
  on a partially provisioned database.
- The nine wide-open policies in `20251219_coupons_giftcards_support.sql` needed
  **no** new statement — `20260805_security_lockdown.sql` and
  `20260805_02_discount_codes_lockdown.sql` sort after it and already drop all of
  them forward. Listed in the new file's comments so nobody re-derives it.
- **Nine public `FOR SELECT USING (true)` policies were deliberately retained**
  (`products`, `imagination_pricing`, `imagination_products`,
  `imagination_product_sizes`, `shipping_methods`, `social_votes`,
  `community_boosts`, `agent_status`, `product_copurchase`). Each is a real
  storefront read through the anon client; dropping one is an outage, not a fix.
  They are allow-listed **by name** in the verifier so a future pass cannot
  quietly take one out.

**Applied to prod? YES — 2026-09-22, and it was a proven no-op.** Executed inside
a transaction with a full `pg_policies` snapshot either side: **0 removed, 0
added, 187 policies before and 187 after** — expected, because production was
already hardened. Because it is a proven no-op it was committed and the tracking
row inserted, so version `20260922210000` now exists in
`supabase_migrations.schema_migrations` and `supabase migration up` will not
replay it.

- **Version-number collisions are real on this repo.** The first pick,
  `20260922160000`, was already taken in `schema_migrations` by
  `20260922160000_products_maker_agent_id` (a different agent's unmerged branch),
  and `20260922120000` is used by **two** different files across branches
  (`signup_wallet_and_welcome_email` and `itc_refund_guard`). The insert used
  `ON CONFLICT (version) DO NOTHING`, so nothing was overwritten — but check
  `SELECT version FROM supabase_migrations.schema_migrations` **and**
  `git log --all --name-only -- 'supabase/migrations/*'` before choosing a stamp.

**Re-runnable proof:** `scripts/verify-rls-policy-reconciliation.mjs` (new).
Static mode needs no credentials and is CI-safe; `--live` additionally diffs the
replayed set against production `pg_policies` (one read-only SELECT). Replayed
set went from **149 policies / 13 wide-open** to **142 / 6**, and all six
survivors are allow-listed with a reason. Exit code 0.

**Two things it found and did NOT fix** (both filed as follow-ups):

1. `email_logs` · `Service can insert email logs` ·
   `FOR INSERT TO authenticated WITH CHECK (true)`
   (`20251223000000_email_templates.sql:104`) is **live in production**, so
   dropping it here would make the replay *diverge*. No browser-client writes
   that table, so it looks removable — but that is a production change and needs
   its own reviewed migration.
2. **Production is MORE open than the chain on `products`.** Live carries
   `Anyone can view products` `USING (true)`, which exists in **no migration
   file**; the chain only ever creates `All users can view approved products`
   `USING (approved = true AND status = 'active')`. Measured live: **2,474 of
   2,602 `products` rows are not approved and not active and are readable with
   the public anon key**, design library and unreleased drafts included. Same
   shape for `imagination_products`, `imagination_product_sizes` and
   `shipping_methods` (legitimate public reads, but created by no file, so
   staging/DR comes up without them).

## 2026-08-19 — vendor-marketplace bundle MERGED to `main` + tracking rows reconciled (Levi James, Watchtower `c53ca544`)

- Merge commit `9144e7b` brings `16727bf` (vendor-scoped products RLS),
  `587a096` (admin UPDATE policy on `user_profiles` + admin vendors tab
  repointed at `products`) and `74a81da` (dead `public.vendor_products`
  dropped) onto `main`, on top of `56f955f`. `main` and production are no
  longer split across three places for this feature.
- **`schema_migrations` reconciled.** At merge time only `20260819210000` had
  a tracking row — `20260819130000` and `20260819190000` were applied live but
  never recorded (see the two sections below, which called this out). Verified
  read-only against production that both were genuinely applied — the three
  `Vendors can insert/update/delete their own products` policies, the
  `enforce_vendor_product_write_limits_trigger` trigger and the
  `enforce_vendor_product_write_limits()` function all present, plus the
  `Admins can update any profile` policy on `user_profiles` — then inserted the
  two missing rows (`ON CONFLICT (version) DO NOTHING`, `statements` NULL like
  their siblings). Both files are fully idempotent (`DROP … IF EXISTS` +
  `CREATE`, `CREATE OR REPLACE FUNCTION`), so a replay would have been harmless
  either way; the rows exist so a replay does not happen at all.
- All three 2026-08-19 migrations plus `20260817010000` / `20260817020000` now
  carry full-filename `name` values in `supabase_migrations.schema_migrations`.
- **Do NOT read this as the whole table becoming an honest ledger.** Everything
  older than 2026-08-17 is still desynced exactly as documented below; this
  reconciliation was scoped to the three migrations this merge shipped.
- Verified after the push: `origin/main` at `9144e7b`; typecheck, `eslint .`
  (0 errors), `vitest run` (56 files / 736 tests) and `npm run build` all green
  on the merged tree; Vercel serving the merged bundles in production (the
  `Marked rejected and taken off the store` string from `74a81da` and the
  `Floating standoff wall mount` string from `56f955f` both present in the live
  chunks); `/api/health`, `/health/email`, `/health/auth`, `/health/database`
  all OK. Render skipped a deploy by design — both services use `rootDir:
  backend` and this merge touched no file under `backend/`.

## 2026-08-19 — dead `public.vendor_products` table DROPPED (Jessica Steele, Watchtower `5b16357c`)

- `20260819210000_drop_vendor_products.sql` — **APPLIED LIVE** 2026-08-19 via
  `node --env-file=backend/.env scripts/apply-pending-migrations.mjs
  --only=drop-vendor-products --apply --track` (new PLAN entry
  `drop-vendor-products`). **Tracked** in
  `supabase_migrations.schema_migrations` as version `20260819210000`.
- **What it removes:** the whole table, and with it its 6 RLS policies, 4
  indexes, the `update_vendor_products_updated_at` trigger, the pkey, the
  `vendor_products_vendor_id_fkey -> user_profiles(id)` FK and every table
  grant (including the stale `anon` INSERT/UPDATE/DELETE grants that the
  89-table anon-grant sweep, task `b6d6720f`, would otherwise still have had
  to revoke here). No separate `DROP POLICY` statements: policies are owned by
  the table and die with it.
- **Why it was safe.** Pre-drop, read-only against production: 0 rows; no
  inbound FK; no dependent view or matview (`pg_depend` + `pg_rewrite`); no
  function body mentioning it; no policy on any other table mentioning it; no
  CHECK/FK constraint elsewhere mentioning it; not in the `supabase_realtime`
  publication. `DROP TABLE` is issued with the default **RESTRICT**, not
  CASCADE, on purpose — with zero dependents proven, a RESTRICT error is the
  signal that something new started depending on the table. Do not "fix" such
  an error by adding CASCADE.
- **Why it existed at all.** `20260817010000_restore_admin_submission_tables.sql`
  re-created it on 2026-08-17 only because `AdminDashboard.tsx` was still
  reading it and 404ing; restoring it never gave it a writer. Commit `587a096`
  repointed the admin vendors tab at `products WHERE vendor_id IS NOT NULL`
  (which is what `VendorDashboard.tsx` actually writes) and kept a
  transitional merge of legacy rows; this task removes that fallback from
  `loadMetrics`, `loadVendorProductsData`, `approveVendorProduct` and
  `rejectVendorProduct`, along with the `VendorSubmission.source`
  discriminator. `VendorProduct` in `src/types/index.ts` is a frontend shape,
  not this table, and is untouched.
- **Ordering note:** `20260817010000` (the CREATE) is still unmerged. If it
  lands on `main` after this file, a from-scratch replay still ends correct —
  `20260817010000` (create) → `20260817020000` (drop shim cols) →
  `20260819210000` (drop table) sorts in that order.
- **Verified live after applying:** table `to_regclass` NULL; 0 policies,
  0 indexes, 0 grants, 0 triggers, FK gone; PostgREST
  `GET /rest/v1/vendor_products` → `404 42P01`, `GET
  /rest/v1/products?vendor_id=not.is.null` → `200`; `products` still 2,468
  rows, `user_profiles` still 185 (customer 182 / admin 2 / vendor 1),
  `three_d_models` untouched. The drop was rehearsed first inside
  `BEGIN … ROLLBACK` (rollback proven real with a throwaway `CREATE TABLE`
  probe) and re-run twice in-transaction to prove idempotency. Then an 11/11
  end-to-end suite over real HTTP with a real admin GoTrue session (magic link
  generated with the service role and redeemed via `verifyOtp` — no password
  touched): seed a vendor submission → it appears in the tab's query →
  Approve sets `status='active'/is_active=true` and the derived `approved`
  flips true → audit-log insert accepted without the removed `source` field →
  Reject sets `status='rejected'/is_active=false` without deleting → test row
  and its audit rows cleaned up, `products` back to 2,468.
- **Found while doing this, NOT fixed:** the shared checkout's
  `backend/.env` holds a `SUPABASE_SERVICE_ROLE_KEY` for a *different* project
  (`ref: yrjoblqqgrposgbvsbxm`, not `czzyrmizvjqlifcivrhn`); it 401s "Invalid
  API key" against both PostgREST and GoTrue admin. The correct ITP key is in
  the vault at `itp.SUPABASE_SERVICE_ROLE_KEY`. Local-only as far as this task
  could tell (production backend health is fine, so Render's copy is a
  different value), but any agent running a service-role script off
  `backend/.env` will hit it. Filed as a follow-up.

## 2026-08-19 — admin UPDATE policy on user_profiles applied (Marcus Wolfe, Watchtower `54fb9414`)

- `20260819190000_admin_update_user_profiles_rls.sql` — **APPLIED LIVE** 2026-08-19.
  Adds one policy, `Admins can update any profile`, `FOR UPDATE TO authenticated`
  with `get_user_role(auth.uid()) = ANY (ARRAY['admin','founder'])` on both
  `USING` and `WITH CHECK`.
- The bug it fixes: `public.user_profiles` carried exactly **one** UPDATE policy
  — `Users can update own profile`, `USING (auth.uid() = id)`. An admin
  promoting somebody else matched **zero rows**, and PostgREST answers that with
  200 and an empty array rather than an error, so `AdminDashboard.tsx`'s
  `updateUserRole()` showed a green "Role updated" toast for a write that never
  happened. That is why production held 183 customers, 2 admins and 0 vendors:
  the promotion UI had been a silent no-op since it was written. The
  `enforce_user_profile_role_immutable` trigger was never the blocker — it
  already exempts admin/founder; RLS stopped the statement one layer earlier.
- Purely additive. No existing policy dropped or rewritten; permissive policies
  OR together, so self-update and `service_role` are untouched. A non-admin
  gains nothing — `USING` is evaluated against the CALLER's role.
- Verified against production:
  1. the whole file plus an 11-check impersonation suite
     (`set_config('request.jwt.claims', …)` + `SET LOCAL ROLE authenticated`,
     each expected-failure in its own SAVEPOINT) inside a `BEGIN … ROLLBACK` —
     11/11, including a BEFORE check proving the admin UPDATE matched 0 rows,
     AFTER checks for promote **and** demote, `customer CANNOT update another
     profile`, `customer CANNOT self-escalate` (trigger raises), `customer CAN
     still edit own fields`, and a second run of the whole file for idempotency.
     Rollback proven real with a throwaway `CREATE TABLE` probe;
  2. end-to-end through the real UI in a headless browser afterwards — an admin
     session promoted `info@darrellmccutchen.com` to `vendor`, demoted them,
     re-promoted them, and was blocked from demoting itself; audit rows written
     each time.
- Applied over a direct connection in an explicit transaction, so it was NOT
  tracked in `schema_migrations` at apply time. **Backfilled 2026-08-19** as
  version `20260819190000` during the merge (task `c53ca544`) — see the
  reconciliation section above.
- ~~Prod is ahead of `main`~~ — **RESOLVED 2026-08-19**: merged to `main` in
  `9144e7b` (task `c53ca544`) via branch
  `earth/jessica-steele/itp-drop-dead-public-ven-5b16357c-mt0ffi4q`, which
  bundled this commit.

## 2026-08-19 — vendor-scoped products RLS applied (Zero Nine, Watchtower `f8ecc070`)

- `20260819130000_vendor_scoped_products_rls.sql` — **APPLIED LIVE** 2026-08-19.
  Adds three vendor-scoped RLS policies on `public.products`
  (`Vendors can insert/update/delete their own products`, all keyed on
  `vendor_id = auth.uid()` plus `get_user_role(auth.uid()) = 'vendor'`) and the
  `enforce_vendor_product_write_limits_trigger` BEFORE INSERT OR UPDATE guard
  that keeps `status`/`is_active`/`is_featured`/`cost_price`/`vendor_id`/
  `created_by_user_id` out of a vendor's reach.
- Purely additive. The three `Admins can … products` policies were **not**
  touched, dropped or rewritten; permissive policies OR together, so admin
  reach is unchanged. Row count before and after: 2,468. Grants unchanged.
- The bug it fixes: there was NO vendor write policy at all, so every
  `VendorDashboard.tsx` write failed — INSERT with 42501 and UPDATE with a
  200-and-zero-rows that the UI reported as success. Live proof before the fix:
  `SELECT count(*) FROM products WHERE vendor_id IS NOT NULL` = **0** of 2,468.
- Verified three ways, all against production:
  1. the whole migration plus a 31-check impersonation suite
     (`set_config('request.jwt.claims', …)` + `SET LOCAL ROLE authenticated`)
     inside a `BEGIN … ROLLBACK` — 31/31, run once before the apply and again
     after, against the committed policies;
  2. a no-JWT direct-connection write (the worker/psql path) — still able to
     publish, feature and set `cost_price`, i.e. no server-side regression;
  3. a true end-to-end run through GoTrue + PostgREST with two throwaway
     vendor accounts on prod — 14/14, covering insert, edit-own,
     cannot-edit-other, cannot-insert-as-other, cannot-self-publish,
     cannot-self-feature, delete-own. Both users and every row were deleted
     afterwards; post-teardown check reported 0 stray users, 0 stray products,
     2,468 total.
- Applied via the Supabase Management API SQL endpoint, so it was NOT tracked
  in `schema_migrations` at apply time. **Backfilled 2026-08-19** as version
  `20260819130000` during the merge (task `c53ca544`) — see the reconciliation
  section above.
- ~~Prod is ahead of `main`~~ — **RESOLVED 2026-08-19**: merged to `main` in
  `9144e7b` (task `c53ca544`) via branch
  `earth/jessica-steele/itp-drop-dead-public-ven-5b16357c-mt0ffi4q`, which
  bundled this commit.

## 2026-08-17 — design QA gate applied (Zero Nine, Watchtower `9ec9444a`)

- `20260817120000_design_qa_gate.sql` — **APPLIED LIVE** 2026-08-17. Creates
  `design_qa_reviews` (the presentation QA audit trail) plus
  `next_design_qa_submission_no()`, and enables RLS on the new table only.
  Purely additive: no existing table, policy, grant or row was touched.
  Verified after apply with a live `information_schema.columns` +
  `pg_policies` read (14 columns, 1 SELECT policy) and then end-to-end via
  `backend/scripts/qa-gate-e2e-check.ts` — submit, resubmit, gate refusal,
  freshness, override, all green. The six scaffold rows that check created were
  deleted afterwards; the table is empty and the sample product's metadata was
  restored.
- Applied via the pg-script path, so NOT tracked in `schema_migrations` (like
  most of this repo).
- **Prod is ahead of `main` until branch
  `earth/zero-nine/itp-implement-qa-gate-fo-9ec9444a-msxqu4j7` merges.** The
  table is inert without that code — nothing reads or writes it — so the
  ordering is safe either way, but the merge must not be forgotten.

## 2026-08-16 — social_outbox.scheduled_for + orders.attribution applied (Iahhm, task ba470233)

Applied LIVE to prod, directly via `pg` against the ITP pooler (each inside its
own `BEGIN`, verified against `information_schema`/`pg_indexes` after, then
`COMMIT`). Not tracked in `schema_migrations` (same as most of this repo).

- `20260728_social_outbox_scheduled_for.sql` — was **PENDING since 2026-07-28**
  and the deployed `main` branch's `/bridge/next` had queried the column
  unconditionally since commit `c3f4d41` — a live outage (every bridge poll
  one PostgREST 42703 away from failing) that this audit found and fixed
  before it was reported.
- `20260816_orders_attribution.sql` (NEW file, same session) — adds
  `orders.attribution JSONB` + a GIN index for the checkout-UTM-capture work.

## 2026-08-05/06 — security hardening applied (Zero Nine)

Applied LIVE to prod via `scripts/apply-pending-migrations.mjs` (each verified
in-transaction; re-confirmed against the live catalog after). Applied via the
pg-script path, so NOT tracked in `schema_migrations` (like most of this repo).

- `20260728_fix_get_user_role_ambiguity.sql` + `20260727_prevent_role_self_escalation.sql`
  — the role self-escalation trigger + its prerequisite (were listed MISSING
  below; now LIVE). Trigger `enforce_user_profile_role_immutable_trigger`.
- `20260805_security_lockdown.sql` — dropped the wide-open "Service role full
  access … TO public USING(true)" policies on support_tickets, ticket_messages,
  admin_notifications, gift_cards, discount_codes, coupon_usage, chat_sessions,
  agent_status (they exposed those tables to the anon key).
- `20260805_02_discount_codes_lockdown.sql` — dropped "Anyone can read active
  discount codes".
- `20260806_security_round2.sql` — `reject_spam_support_ticket` BEFORE INSERT
  trigger (kills the contact-form spam bot) + the `public_profiles` safe view.
- `20260806_03_profiles_cut_anon.sql` — `REVOKE SELECT ON user_profiles FROM
  anon` (closes the email/address/tax_id leak). Kept the "Public profiles
  viewable by all" RLS policy so authenticated cross-user reads still work.

`orders-staff-write` and `landing-page-suggestions` (below) remain PENDING —
unrelated to the security work, left for a separate decision.

## Root cause: why nobody could tell what's applied

Migrations in this repo reach production through **three different, disjoint
paths**, and only one of them is visible to the Supabase CLI:

1. **Supabase CLI** (`supabase db push` / `migration up`) — the only path that
   writes to `supabase_migrations.schema_migrations`. Live has exactly **7
   rows**, oldest `20251224000340`, newest `20251231204047` (all Dec 2025).
2. **Ad hoc Node/`pg` scripts** that open a direct `pg.Client`/`Pool` and run
   raw SQL — e.g. `backend/scripts/run-migration-pg.ts` (ran
   `20251209000000_product_assets_role_columns.sql` by hand),
   `scripts/fix-rls.mjs` (ran only the `CREATE FUNCTION get_user_role`
   statement out of `005_rls_fixes.sql`, nothing else in that file). **These
   never touch `schema_migrations`.**
3. **Manual SQL** (Supabase Studio SQL editor, or similar) — indistinguishable
   from (2) after the fact.

Because most of this repo's real history went through (2)/(3), **the 7-row
`schema_migrations` table is not an honest ledger of what's live**, and cannot
be trusted for a "what's applied" answer. This audit went object-by-object
against the live catalog instead. That's also why the 7 tracked rows use full
14-digit timestamp versions (`20251224121126`, `add_3d_model_licenses`, etc.)
that don't match ANY current filename in this repo — those files were
originally created with `supabase migration new` (which auto-generates a
14-digit stamp), applied under those names, and later renamed locally to the
short `YYYYMMDD_name.sql` convention without ever repairing the remote ledger.
**Every file discussed below was already desynced from `schema_migrations`
before this audit touched anything.**

## Which branch you're reading this on matters

This campaign runs many agents across many unmerged branches sharing one
working tree. This ledger describes the file state on
**`earth/zero-nine/itp-payments-hardening`** (current branch as of this audit).
Two sibling branches materially change the picture and are **not merged
here**:

- `earth/iahhm/consolidate-database-sch-c759b3d4-ms2cp0pn` (commit `7bf3d36`) —
  ports 8 migrations out of the root `migrations/` directory into
  `supabase/migrations/` with proper timestamps, and deletes `migrations/`,
  `backend/migrations/`, `backend/db/migrations/`, `backend/supabase/migrations/`,
  `backend/prisma/migrations/`, root `prisma/` entirely. Its own README
  documents the exact same two ordering bugs this audit fixes (see below) and
  explicitly deferred fixing them for the same reason this task now had to
  weigh: renaming an applied migration is dangerous.
- `earth/iahhm/fix-award-order-rewards-e9034a97-ms3eu9v5` (commit `cbbbc5c`) —
  adds `20260727_fix_award_order_rewards.sql` and a superseded-banner on
  `migrations/006_reward_system.sql`.

**The live database already reflects both of those branches' intended end
state**, even though neither branch is merged anywhere yet — the SQL was run
against production directly (path 2/3 above) as part of doing that work. This
is exactly the drift mechanism described above, caught in the act: branch
merge state and live DB state are two different timelines in this repo. Don't
infer "is this applied" from `git log`/`git branch --contains`. Query the
database.

Also touched by a concurrent agent in this same session: `20260728_fix_get_user_role_ambiguity.sql`
and a rewrite of `src/pages/OrderManagement.tsx` / `backend/routes/orders.ts`
(see the "manager order-write" section below) — both already sitting in this
working tree as of this audit.

## Canonical directories, going forward

| Concern | Canonical location | Status |
|---|---|---|
| PostgreSQL / Supabase migrations | `supabase/migrations/` | ACTIVE — keep adding here |
| Prisma model layer | `backend/prisma/schema.prisma` | ACTIVE |
| Root `migrations/` | — | LEGACY. 7 files, all either superseded-by-live-drift or already ported elsewhere. See table below. Do not add new files here. |
| `backend/migrations/`, `backend/db/migrations/`, `backend/supabase/migrations/`, `backend/prisma/migrations/` | — | STRAY DUPLICATES, mostly single files each, superseded by files in `supabase/migrations/`. Not deleted by this audit (out of scope for tasks `5b86e9ac`/`3390cc85`/`c5335439` — `7bf3d36` already deletes them, pending merge). Do not add new files here. |

## `supabase/migrations/` — file-by-file status

Legend: **APPLIED** = live objects verified to exist and match the file.
**APPLIED (drifted)** = live objects exist but their shape differs from what
the file declares (file is a no-op today; do not trust its `CREATE TABLE`
shape as documentation of live reality). **NEVER APPLIED** = live objects
confirmed absent. **NOT RE-VERIFIED** = not independently re-checked in this
pass; classified by strong circumstantial evidence only (noted per row) —
treat as a lead, not a fact, until someone runs the actual query.

| File | Status | Evidence |
|---|---|---|
| `001_initial_schema.sql` | APPLIED | Baseline; `orders`, `user_profiles`, `products`, etc. all live. |
| `002_rls_policies.sql` | APPLIED (partially superseded) | Original policies; many later replaced by `005`'s function-based versions where `005` actually shipped (see below). |
| `003_user_triggers.sql` | APPLIED (drifted) | `handle_new_user()` is live but its current body is **not** this file's — it's the hardcoded-role version from `20260727_signup_role_hardcode_customer.sql` territory (see that row). |
| `004_schema_fixes.sql` | NOT RE-VERIFIED | Not individually queried this pass. |
| `005_rls_fixes.sql` | **APPLIED (PARTIALLY — this is the one to know)** | `get_user_role()` exists live, but was created by `scripts/fix-rls.mjs` running *only* that one `CREATE FUNCTION` statement out of this file — not the file itself. None of the file's `CREATE POLICY` statements for `orders` shipped (`orders` RLS live has exactly one policy, `"Users can view their own orders"`, SELECT-own-only — confirmed via `pg_policies`). `cost_variables` **does** have `"Admins have full access to all cost variables"` live (matches this file's policy name) via an unknown out-of-band path — so this file was applied piecemeal, table by table, not as a unit. `user_profiles`/`user_wallets`/`products`/`product_cost_breakdowns` policies from this file were checked and are **not** live under these names either (different, older policy names are live instead). Treat every policy this file declares as independently unverified until checked — do not assume "one policy from this file is live" implies the rest are. |
| `20251130153953_add_metadata_column_to_product_assets.sql` | Was **EMPTY (0 bytes)**, now fixed by this audit | Live `product_assets.metadata` column exists (applied via the `backend/supabase/migrations/` duplicate or another out-of-band run); canonical file restored to match live, idempotent. A from-scratch `supabase db reset` would previously have silently skipped this column. |
| `20251209000000_product_assets_role_columns.sql` | APPLIED | `asset_role`/`is_primary`/`display_order` all live on `product_assets`. Applied by hand via `backend/scripts/run-migration-pg.ts` (untracked in `schema_migrations`). |
| `20251211_imagination_station.sql` | NOT RE-VERIFIED | `imagination_pricing` table confirmed to exist (see `20260612` row below), strongly implying this shipped, but not independently re-checked. |
| `20251219_coupons_giftcards_support.sql` | NOT RE-VERIFIED | `7bf3d36`'s README claims this table's `message`/`sender_type` shape is the live one (vs. `backend/db/migrations/01_support_system.sql`'s `content` shape) — not independently re-confirmed here. |
| `20251220_performance_indexes.sql` | NOT RE-VERIFIED | Indexes only; low risk either way (`CREATE INDEX IF NOT EXISTS` is safe to re-run). |
| `20251222000000_marketing_campaigns.sql` (renamed, was `20251222_marketing_campaigns.sql`) | NOT RE-VERIFIED | Referenced for its RLS convention (manager = write-equivalent to admin) in task `3390cc85`'s fix; not independently re-verified as applied. Renamed for prefix uniqueness (see "ordering fix" below) — self-contained, no cross-file ordering risk. |
| `20251222000001_social_content.sql` (renamed, was `20251222_social_content.sql`) | NOT RE-VERIFIED | Same as above. |
| `20251222000002_platform_settings.sql` (renamed, was `20251222_platform_settings.sql`) | NOT RE-VERIFIED | Renamed for prefix uniqueness. |
| `20251223000000_email_templates.sql` | NOT RE-VERIFIED | — |
| `20251224000000_user_3d_models.sql` (renamed, was `20251224_user_3d_models.sql`) | APPLIED (untracked under this name) | `user_3d_models` table live; tracked in `schema_migrations` under version `20251224121126` / name `user_3d_models` — a different version string than any filename that has ever existed for it. See "Ordering fix" below. |
| `20251224000001_3d_models_licenses.sql` (renamed, was `20251224_3d_models_licenses.sql`) | APPLIED (untracked under this name) | `user_3d_models.purchased_licenses` column live; tracked under version `20251224160017` / name `add_3d_model_licenses`. |
| `20251230000000_product_variants.sql` (renamed, was `20251230_product_variants.sql`) | NOT RE-VERIFIED | Renamed for prefix uniqueness — altered `products` only, no cross-file ordering risk. |
| `20251230000001_profile_storage_buckets.sql` (renamed, was `20251230_profile_storage_buckets.sql`) | NOT RE-VERIFIED | Renamed for prefix uniqueness. |
| `20251231000000_founder_invoices.sql` (renamed, was `20251231_founder_invoices.sql`) | APPLIED (untracked under this name) | `founder_invoices` table live; tracked under version `20251231202037`. |
| `20251231000001_admin_invoices.sql` (renamed, was `20251231_admin_invoices.sql`) | APPLIED (untracked under this name) | `founder_invoices.invoice_type` column live; tracked under version `20251231204047`. |
| `20251231000002_community_features.sql` (renamed, was `20251231_community_features.sql`) | APPLIED, **NOT tracked at all** | `community_posts`/`community_boosts` live, but no corresponding row exists in `schema_migrations` under any version — applied entirely out-of-band. |
| `20251231000003_stripe_connect_cashout.sql` (renamed, was `20251231_stripe_connect_cashout.sql`) | APPLIED (untracked under this name) | `stripe_connect_accounts`/`itc_cashout_requests` live; tracked under version `20251231151403`. |
| `20260428_decrement_itc_atomic.sql` | **NEVER APPLIED — live incident risk** | `public.decrement_itc(uuid, numeric)` does not exist in `pg_proc`. `backend/routes/wallet.ts` calls this RPC live — any code path that hits it is 500ing today. Not fixed by this audit (out of scope for `5b86e9ac`/`c5335439`/`3390cc85`); flagging for a follow-up task. |
| `20260612000000_imagination_reimagine_pricing.sql` (renamed, was `20260612_imagination_reimagine_pricing.sql`) | APPLIED | `imagination_pricing` rows `reimagine_standard`/`reimagine_premium` confirmed present via `SELECT`. Renamed for prefix uniqueness — pure `INSERT ... ON CONFLICT DO NOTHING`, no ordering risk. |
| `20260612000001_email_system.sql` (renamed, was `20260612_email_system.sql`) | APPLIED | `email_mailboxes`/`email_messages` tables live. Renamed for prefix uniqueness. |
| `20260613_email_signatures.sql` | APPLIED | `email_mailboxes.signature_title` column live (file likely adds more signature columns; only this one spot-checked). |
| `20260614_audit_logs.sql` | APPLIED | `audit_logs` table live. |
| `20260629_tshirt_print_locations.sql` | NOT RE-VERIFIED | `products` table columns not individually diffed for this file's additions. |
| `20260706000000_blank_inventory.sql` (renamed, was `20260706_blank_inventory.sql`) | APPLIED | `blank_inventory`, `blank_inventory_movements` tables and `record_blank_sale()` function all live. Renamed for prefix uniqueness — self-contained. |
| `20260706000001_product_seo_columns.sql` (renamed, was `20260706_product_seo_columns.sql`) | APPLIED | `products.meta_title`/`meta_description`/`search_keywords` live. Renamed for prefix uniqueness. |
| `20260706000002_social_outbox.sql` (renamed, was `20260706_social_outbox.sql`) | APPLIED | `social_outbox` table live. Renamed for prefix uniqueness. |
| `20260710_merch_studio_storefront.sql` | APPLIED | `products.cost_price` live. |
| `20260714_product_alt_text.sql` | APPLIED | `products.alt_text` live. |
| `20260724_etsy_integration.sql` | APPLIED | `etsy_oauth_states`, `etsy_connection`, `etsy_listings` all live. |
| `20260725_email_forwarding.sql` | NOT RE-VERIFIED | `email_mailboxes` confirmed to exist generally; this file's specific columns not individually checked. |
| `20260727_prevent_role_self_escalation.sql` | **NOT APPLIED — and must not be, alone** | `enforce_user_profile_role_immutable_trigger` confirmed absent from `pg_trigger`. Its trigger body calls `public.get_user_role()`, which is currently broken live (see next row) — **do not apply this file without `20260728_fix_get_user_role_ambiguity.sql` in the same push.** If this file ever applies on its own, every role-changing `UPDATE user_profiles` (including David's own admin tooling) will start raising `column reference "user_id" is ambiguous` and role management breaks. See "Ordering / dependency constraints" below. |
| `20260727_signup_role_hardcode_customer.sql` | APPLIED (drifted from `003`) | Live `handle_new_user()` already hardcodes `default_role := 'customer'` with an admin-email allowlist, matching this file's intent — confirmed via `pg_get_functiondef`. Applied out-of-band, not tracked. |
| `20260727_fix_itc_wallet_schema_drift.sql` | APPLIED | `itc_transactions`/`user_wallets` live columns match the corrected shape this file documents (`itc_transactions`: id/user_id/type/amount/reference/balance_after/metadata/created_at; `user_wallets` has `points`, no `points_balance`). |
| `20260727_imagination_layers_allow_shape.sql` | APPLIED | `imagination_layers` table live (specific column not isolated, but table-level presence is a strong signal — this file only alters an existing table). |
| `20260728_fix_get_user_role_ambiguity.sql` | **NOT YET APPLIED — fixes a live-broken function** | Added by a concurrent agent in this session. Verified live: `public.get_user_role(uuid)` currently raises `ERROR: column reference "user_id" is ambiguous` on **every call** — `user_profiles` has both `id` and a drifted `user_id` column, and the original `005_rls_fixes.sql` body (`WHERE id = user_id`) can't tell them apart. This file qualifies every reference (`up.id`, `up.role`, `get_user_role.user_id`) without dropping/renaming the function (a rename or `DROP FUNCTION` would cascade into every RLS policy that calls it). Confirmed correct by direct read. **This is the single highest-priority migration in this ledger** — every RLS policy in this repo that calls `get_user_role()` (there are ~15+) is silently broken until this applies. |
| `20260728120000_orders_staff_write_access.sql` | **NOT YET APPLIED — new, added by this audit** | See "manager order-write" section below. |

## `migrations/` (root, legacy) — file-by-file status

| File | Status | Notes |
|---|---|---|
| `006_reward_system.sql` | **SUPERSEDED — banner added by this audit, do not apply** | Live `itc_transactions`/`points_transactions` are in a corrected shape this file doesn't match (see banner in the file for exact column diff). `order_rewards`, `referral_codes`, `referral_transactions`, `user_total_spend`, `award_order_rewards()`, `process_referral_reward()` are all live and correct, fixed via commit `cbbbc5c` on an unmerged sibling branch — the corrected SQL is already live even though that branch isn't merged. Applying this file today would `CREATE OR REPLACE` the two RPCs back into their broken, phantom-column form, silently re-breaking order rewards exactly as they were broken from 2025-11-10 until the `cbbbc5c` fix. |
| `2025-11-04-ai-product-builder.sql` | APPLIED, untracked | `ai_jobs`/`product_assets`/`product_categories`/`product_tags`/`product_variants` all live. Ported (with a corrected timestamp so it CREATEs before later ALTERs) into `supabase/migrations/20251104000000_ai_product_builder.sql` on the unmerged `7bf3d36` branch — not present under that name here. |
| `2025-12-09-product-assets-role-columns.sql` | APPLIED, byte-for-byte duplicate | Identical content to `supabase/migrations/20251209000000_product_assets_role_columns.sql`, which is the one that actually ran (see table above). Orphaned duplicate. |
| `add_product_mockups_table.sql` | APPLIED, untracked | `product_mockups` table live, used by `backend/routes/mockups.ts`/`designer.ts`. |
| `create_wallet_transactions_table.sql` | **ORPHANED — describes a table that was never built this way** | Live `wallet_transactions` has columns `transaction_type`/`amount [integer]`/`balance_before`/`balance_after`/`reference_id`/`reference_type`/`description` — completely different from this file's `type`/`currency`/`amount [decimal]`/`admin_id` shape. No code in this repo writes to the shape this file declares (admin wallet routes write to `itc_transactions` instead). Do not apply. |
| `sync_product_images.sql` | APPLIED (this is the live version) | Live `sync_product_images()` matches this file's body exactly (`kind IN ('mockup','source')` only) — **not** the newer `fix_` version below. |
| `fix_sync_product_images.sql` | **NEVER APPLIED — live gap** | Meant to widen the sync to `kind IN ('mockup','dtf','source','nobg','upscaled')`. Live function body is still the 2-kind version from `sync_product_images.sql` above, confirmed via `pg_get_functiondef`. Products with only DTF/nobg/upscaled assets are missing images in `products.images` today. Out of scope to fix in this pass; flagging for follow-up. |

## Other stray migration directories (found, not audited in depth)

Out of scope for `c5335439`'s stated deliverable ("audit `migrations/` and
`supabase/migrations/` against each other") but discovered during this pass —
worth knowing they exist:

- `backend/prisma/migrations/{001,002,003}_*.sql` — smaller (86-105 lines)
  subsets of `supabase/migrations/{001,002,003}_*.sql` (277-422 lines). Not a
  valid Prisma migration layout (Prisma expects `<timestamp>_<name>/migration.sql`
  directories, not loose `.sql` files) — Prisma almost certainly never reads
  these. Orphaned.
- `backend/migrations/add-metadata-column-to-product-assets.sql`,
  `create_admin_settings.sql`, `create_user_royalty_system.sql` — the latter
  two's target tables (`admin_settings`, `user_product_royalties`) are
  confirmed live with matching shapes; likely the actual source of those two
  tables, applied out-of-band.
- `backend/db/migrations/01_support_system.sql` — earlier draft of support
  tables, believed superseded by `20251219_coupons_giftcards_support.sql`
  (not independently re-verified this pass).
- `backend/supabase/migrations/20251130153953_add_metadata_column_to_product_assets.sql` —
  the non-empty twin of the canonical file this audit just restored.

None of these were modified by this audit (not in scope for the three tasks
this ledger closes out). The unmerged `7bf3d36` branch already deletes all of
them.

## The 2026-07-28 ordering fix (`5b86e9ac`)

**Bugs found**, both pre-existing (not introduced by any work in this
campaign):

1. `supabase/migrations/20251224_3d_models_licenses.sql` `ALTER`s
   `user_3d_models`, which `20251224_user_3d_models.sql` `CREATE`s. Lexical
   sort put the `ALTER` first (`3` < `u`) — a from-scratch `supabase db reset`
   would fail here.
2. `supabase/migrations/20251231_admin_invoices.sql` `ALTER`s
   `founder_invoices`, which `20251231_founder_invoices.sql` `CREATE`s. Same
   bug (`a` < `f`).
3. Four files shared the bare `20251231` version prefix
   (`admin_invoices`/`community_features`/`founder_invoices`/`stripe_connect_cashout`) —
   the Supabase CLI requires unique prefixes; three of the four could never
   have been tracked simultaneously under that prefix.

**Safety check performed before renaming anything** (per this task's explicit
instruction — renaming an applied migration can corrupt the live ledger):
queried `supabase_migrations.schema_migrations` directly. All six affected
files' *current* filenames (`20251224_*`, `20251231_*`) **already fail to
match any row** in that table — the table's real entries use full 14-digit
timestamps (see "Root cause" above) that predate the short-name convention
these files were renamed to at some earlier point in this repo's history.
**Renaming these files again changes their match status from
"already-mismatched" to "still-mismatched" — a no-op for `schema_migrations`
purposes.** No already-tracked-and-matching migration was touched. This is
the basis for treating the renames as safe rather than merely convenient.

**Fix applied**: renamed to full 14-digit-safe unique prefixes, `CREATE`s
sorting before their `ALTER`s:

- `20251224_user_3d_models.sql` → `20251224000000_user_3d_models.sql`
- `20251224_3d_models_licenses.sql` → `20251224000001_3d_models_licenses.sql`
- `20251231_founder_invoices.sql` → `20251231000000_founder_invoices.sql`
- `20251231_admin_invoices.sql` → `20251231000001_admin_invoices.sql`
- `20251231_community_features.sql` → `20251231000002_community_features.sql`
- `20251231_stripe_connect_cashout.sql` → `20251231000003_stripe_connect_cashout.sql`

**Scope note**: `5b86e9ac`'s deliverables list named exactly those six files.
While re-running the ordering/uniqueness check the task also asked for
(deliverable 5, "re-run the ordering check documented in the README"), this
audit found the acceptance criterion ("all migration files have unique
version prefixes") was violated by four more **pre-existing** collision
groups the task description didn't mention, none with cross-file
CREATE/ALTER ordering issues (each file only touches its own new tables or
already-live tables) but all equally untrackable by the CLI. Verified safe by
the same method as above (none of their prefixes match any live
`schema_migrations` row either) and fixed in the same pass rather than
leaving the acceptance criterion half-met:

- `20251222_marketing_campaigns.sql` / `_social_content.sql` / `_platform_settings.sql` → `20251222000000_…` / `20251222000001_…` / `20251222000002_…`
- `20251230_product_variants.sql` / `_profile_storage_buckets.sql` → `20251230000000_…` / `20251230000001_…`
- `20260612_imagination_reimagine_pricing.sql` / `_email_system.sql` → `20260612000000_…` / `20260612000001_…`
- `20260706_blank_inventory.sql` / `_product_seo_columns.sql` / `_social_outbox.sql` → `20260706000000_…` / `20260706000001_…` / `20260706000002_…`

**What this fix does NOT do**: reconcile `schema_migrations`. These files
remain untracked under their new names exactly as they were untracked under
their old names. A `supabase db push` against production today would still
attempt to (re-)apply all six — each `CREATE TABLE`/`ADD COLUMN` is
`IF NOT EXISTS` (safe, no-op) but every bare `CREATE POLICY` in these files
(no `DROP POLICY IF EXISTS` guard) would error `policy already exists`. **This
was already true before the rename; renaming did not create this risk.**
Reconciling it is a separate, deliberate, live-write action — see "For David"
below.

## Ordering / dependency constraints (read this before running `db push`)

1. `20251224000000_user_3d_models.sql` before `20251224000001_3d_models_licenses.sql` (CREATE before ALTER, enforced by filename now).
2. `20251231000000_founder_invoices.sql` before `20251231000001_admin_invoices.sql` (CREATE before ALTER, enforced by filename now).
3. **`20260728_fix_get_user_role_ambiguity.sql` must apply before or together with `20260727_prevent_role_self_escalation.sql`.** Filenames currently sort the *other* way (`27` before `28`) — that's fine for a single atomic `db push` that applies both in the same run (nothing calls the trigger in the gap between the two statements executing), but **do not apply `20260727_prevent_role_self_escalation.sql` in isolation** while `get_user_role()` is still broken, or every admin role change starts failing with `column reference "user_id" is ambiguous` the moment the trigger goes live.
4. `20260728120000_orders_staff_write_access.sql` (this audit's new file) depends on `20260728_fix_get_user_role_ambiguity.sql` — named with a later 14-digit prefix specifically so it sorts after.

## Manager order-write mismatch (`3390cc85`)

**Diagnosis**: `src/pages/OrderManagement.tsx:284` gates the whole page to
`admin`/`manager`/`founder`. The RLS policy `005_rls_fixes.sql` intended for
`orders` (`"Admins have full access to all orders"`, admin/founder only) was
never actually applied live (see the `005` row above) — live `orders` RLS has
exactly one policy, self-view SELECT only. So the mismatch as originally
filed was real, but worse than described: **no staff role**, not just
manager, could write to `orders` via a direct browser/RLS path.

**A concurrent agent in this same working tree already fixed the live
user-facing bug** by moving `OrderManagement.tsx`'s writes off the browser
Supabase client entirely, onto `PATCH /api/orders/:orderId`
(`backend/routes/orders.ts:294`), gated by
`requireRole(['admin','manager','founder'])`. That backend client runs on
`SUPABASE_SERVICE_ROLE_KEY` (`backend/lib/supabase.ts:5`), which bypasses RLS
— so authorization for this path is enforced entirely by the Express
middleware now, and manager writes already work end-to-end with explicit
success/failure toasts (`extractApiError`). **Deliverables 1 and 4 from task
`3390cc85` are already done, by that other agent, not by this ledger.**

**Decision on the underlying security question** (independently reached the
same way, before finding the other agent's fix): manager **should** have
order write access. Every other RLS-gated write surface in this schema treats
`manager` as write-equivalent to `admin` — `marketing_campaigns` (INSERT/UPDATE),
`email_templates`, `social_content`, `20251231_community_features` (renamed
`20251231000002_...`), and `cost_variables` (`"Managers can manage their cost
variables"`, live today) all do this. `orders` was the outlier by omission,
not by design.

**What this audit added on top**: `20260728120000_orders_staff_write_access.sql`
restores `005`'s never-shipped `"Admins have full access to all orders"`
policy and adds a new `"Managers can update orders"` policy (UPDATE only, not
DELETE — no delete-order flow exists in the app and it wasn't asked for). This
is not what fixes the live bug (the backend route already does); it closes
the actual RLS-layer gap task `3390cc85` named in its objective ("ensure UI
role gates align with database RLS policies"), and is defense-in-depth if a
browser-side write path to `orders` is ever reintroduced.

## LIVE, GROWING collision — found mid-audit, NOT fixed, needs coordinator routing

This surfaced *while this ledger was being written*, from other agents' concurrent
commits landing in this same shared working tree, and **kept changing while
this section was being written** — file counts below are a snapshot, not a
stable fact. Flagging instead of fixing because these are other agents'
in-flight files, not something in the three tasks this pass closes out, and
touching them mid-edit risks colliding with work in progress. **The pattern
matters more than the exact count**: this working tree is actively
regenerating the exact bug task `5b86e9ac` fixed, in real time, faster than
one agent can chase it file-by-file.

**Two more duplicate-prefix groups, neither present when this audit started
(snapshot ~2026-07-28, mid-session):**

- `20260727` — at least five files seen: `fix_itc_wallet_schema_drift`,
  `imagination_layers_allow_shape`, `prevent_role_self_escalation`,
  `signup_role_hardcode_customer` (all four pre-existing), plus
  `refunds_and_disputes` (new this session).
- `20260728` — at least eight files seen and climbing:
  `backfill_user_profiles_user_id`, `email_unmatched_inbound`,
  `etsy_receipts_and_inventory_sync`, `fix_get_user_role_ambiguity`,
  `kiosk_device_sessions`, `refund_reward_reversal`,
  `social_outbox_scheduled_for`, `wholesale_applications` (all new this
  session; this ledger's own `20260728120000_orders_staff_write_access.sql`
  uses a 14-digit prefix specifically to avoid adding to this group).

Checked all twelve for the CREATE-before-ALTER ordering bug this ledger
already fixed once (`5b86e9ac`) — **none of them collide that way**; each
either creates its own new table or alters an existing live table
(`itc_transactions`, `user_wallets`, `imagination_layers`, `orders`,
`etsy_connection`, `coupon_usage`, `blank_inventory_movements`,
`user_product_royalties`, `admin_notifications`), never a table created by
another file in the same group.

**One of them is a real correctness bug, not just an untrackable-prefix
nuisance**: `20260727_refunds_and_disputes.sql` and
`20260728_wholesale_applications.sql` both `DROP CONSTRAINT IF EXISTS` +
`ADD CONSTRAINT admin_notifications_type_check` on the same table, with
**different, non-overlapping allowed values** —
`refunds_and_disputes` adds `'payment_dispute'`, `wholesale_applications` adds
`'wholesale_application'`, and neither includes the other's. Applied in
filename order (727 then 728, since both are new/never-applied — no
already-tracked version to worry about here), the second file's `DROP
CONSTRAINT` silently removes `'payment_dispute'` as an allowed value. Whoever
owns `refund_reward_reversal`/`refunds_and_disputes` needs to know the value
they added will vanish unless one of these two files is updated to include
both values in its `CHECK (type IN (...))`.

**Recommendation for the coordinator**: route the prefix collisions back to
whichever agents own `refunds_and_disputes`/`wholesale_applications` (constraint
conflict, needs a real merge of the two CHECK lists — not just a rename) and
have the remaining `20260728_*` bare-date files renamed to unique full
14-digit timestamps before this branch's migrations are considered ready,
same pattern this ledger used for `20260728120000_orders_staff_write_access.sql`.

## 2026-08-17 — vendor_products legacy shim columns dropped (Amelia Chan, task 7b3e842c)

- `20260817020000_drop_obsolete_vendor_product_columns.sql` — **APPLIED LIVE**
  via `scripts/apply-pending-migrations.mjs --apply --track` (new PLAN entry
  `drop-vendor-product-shim-columns`). Drops `vendor_products.name` and
  `vendor_products.metadata`, the two legacy-compat columns
  `20260817010000_restore_admin_submission_tables.sql` added so the old
  `/download` route select wouldn't 42703. That route was repointed to
  `products` (commit `b0b5756`, task `bd44ca82`) — but note **neither
  `20260817010000` nor `b0b5756` is merged to `main` as of this migration**;
  both are live in the DB / on unmerged branches respectively (same drift
  pattern this ledger describes throughout). Confirmed safe regardless:
  `vendor_products` had 0 rows and no INSERT writer anywhere in the repo at
  the time of this drop, so the un-repointed `/download` select already
  0-rows/errors into the same "Design not found" 404 either way. Verified
  live via PostgREST: `select=*` → 200 `[]`; explicit `select=id,name,metadata`
  → 400/42703 (columns confirmed gone); full insert → PATCH approved=true →
  DELETE smoke test against a real row reproduced `AdminDashboard.tsx`'s
  approve/reject calls end-to-end, 201/200/204 throughout, table back to 0
  rows after cleanup.

## Other drift observed, not fixed (out of scope for this pass)

- `20260428_decrement_itc_atomic.sql`'s `decrement_itc(uuid, numeric)` is
  **never applied live**; `backend/routes/wallet.ts` calls it. Live incident
  risk — recommend filing a follow-up task at the same severity as the
  reward-system incident (`e9034a97`).
- `migrations/fix_sync_product_images.sql` never applied; live
  `sync_product_images()` is still the narrower 2-kind version. Products with
  only DTF/nobg/upscaled assets are missing from `products.images`.
- `social_posts.status` three-way drift (reported by the build agent this
  session, spot-checked here): live CHECK constraint allows
  `approved/featured/hidden`; the frontend `Order`-adjacent type previously
  said `pending/approved/rejected/featured` (written against a different
  table, `social_submissions`) and has since been narrowed to match the wire
  by that same agent. Not this ledger's area; logged for awareness only.
- `20260726_cost_variables.sql` does **not exist** in this working tree —
  it's only on unmerged commit `1ada658`
  (`earth/zero-nine/persist-manager-cost-var-fe413f2e-ms2cs8qp`). Anything
  that assumes it's part of the current tree is wrong.

## For David — exact next steps, in order

Nothing below was run by this audit. All of it writes to production; treat as
a reviewed, deliberate action, not a rubber stamp.

1. **Apply `20260728_fix_get_user_role_ambiguity.sql` first, alone or together
   with everything below it** — this unblocks every RLS policy in the repo
   that calls `get_user_role()`, including the two below.
2. Then `20260727_prevent_role_self_escalation.sql` and
   `20260728120000_orders_staff_write_access.sql` (both depend on step 1).
3. Reconcile `schema_migrations` for the untracked-but-live migrations listed
   as "APPLIED, untracked" above, so future `supabase db push` runs stop
   trying to re-apply them. The CLI's own mechanism for this is
   `supabase migration repair --status applied <version>` run once per
   version, using each file's *current* filename-derived version (not the
   old 14-digit ones in the table — those correspond to filenames that no
   longer exist anywhere). This does not change any table/column/function;
   it only edits the ledger row.
4. File the two "other drift observed" items above as their own follow-up
   tasks (`decrement_itc` missing is the more urgent of the two — it's an
   active 500, not just a data-completeness gap).
5. Decide whether to merge `earth/iahhm/consolidate-database-sch-c759b3d4-ms2cp0pn`
   (`7bf3d36`) — once merged, this ledger's "root `migrations/` / stray
   directories" sections collapse to "deleted," and the ordering-bug section
   above becomes redundant with that branch's own fix (verify the merge
   doesn't reintroduce the bare-prefix filenames when combining the two
   branches' renames).

## Keeping this ledger honest going forward

- Any new migration PR should update this file's "file-by-file status" table
  in the same PR — don't let it drift again.
- Prefer full 14-digit timestamp prefixes (`YYYYMMDDHHMMSS`) over bare dates
  for any migration landing the same day as another, per
  `supabase/migrations/README.md` rule 1.
- If you must apply a migration by hand (`pg`/`psql`, not `supabase db push`),
  also manually insert the matching row into
  `supabase_migrations.schema_migrations (version, name, statements)` so the
  CLI's ledger doesn't drift further from reality. This is the single biggest
  lever available to stop this problem from recurring — everything in this
  document exists because that step kept getting skipped.

## New since this ledger was written

| File | Applied to prod? | Notes |
|---|---|---|
| `20260816_virtual_tryon.sql` | **YES — applied 2026-08-17** (Zero Nine, task d7ceb366; verified live: 3 tables + `virtual_tryon_conversion` view + 3 RLS policies + both pricing rows present in `information_schema`/`pg_policies`) | Watchtower task 3b362203. Creates `virtual_tryon_runs`, `virtual_tryon_daily_usage`, `virtual_tryon_events`, the `virtual_tryon_conversion` view, and seeds two `imagination_pricing` rows (`tryon_standard`, `tryon_premium`). Idempotent: every CREATE is `IF NOT EXISTS`, policies are `DROP POLICY IF EXISTS` first, and the pricing seed is `ON CONFLICT DO NOTHING`. Safe to re-run. The feature stays dark without `FASHN_API_KEY`, so applying this early is harmless. |
| `20260816_02_tryon_photo_retention.sql` | **YES — applied 2026-08-17** (Zero Nine, task d7ceb366; `photos_purged_at` + `idx_tryon_runs_retention` confirmed live, and a real 40-day-old run was purged end-to-end by the worker sweep) | Watchtower task f3bf450c. Adds `virtual_tryon_runs.photos_purged_at` (audit stamp for the automatic photo-retention sweep) plus the partial index `idx_tryon_runs_retention` that the sweep's query rides. Additive and idempotent (`ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`); order against `20260816_virtual_tryon.sql` does not matter as long as that one is applied first. **The sweep does not depend on this migration** — `purgeRow()` retries the write without the stamp if PostgREST reports the column missing, so an unapplied migration costs the audit timestamp and the index, not the deletions. |

| `20260922120000_signup_wallet_and_welcome_email.sql` | **YES — applied 2026-09-22** (Sifu, Watchtower task 4d915741; ledger row inserted into `supabase_migrations.schema_migrations` in the same script, so the CLI is not drifting further on this one) | Signup hardening. (1) `public.create_user_wallet()` rewritten: production had it minting **500 ITC unconditionally** while every migration file in this repo showed zeros — `handle_new_user()`'s own zero-balance insert was losing to its `ON CONFLICT (user_id) DO NOTHING` because the profile insert had already fired the wallet trigger. Now zeros, with `SET search_path` added to a `SECURITY DEFINER` function that lacked one. (2) Adds `user_profiles.welcome_email_sent_at` and backfills every existing row, so the durable one-welcome-per-account stamp cannot re-mail the existing customer base. (3) Drops `on_auth_user_welcome_email` + `send_welcome_email_webhook()` — it POSTed to `/api/webhooks/supabase-auth` on every `auth.users` INSERT with no `x-webhook-secret`, so it has only ever been answered 401/503, and it fired before confirmation. Verified live by inserting a real `auth.users` row and reading the wallet back at 0.00, then deleting the probe. Uses production's actual column names (`points`, `usd_balance`, `total_earned`, `total_spent` — NOT `points_balance`/`lifetime_*`, which `COMPLETE_DATABASE_SETUP.sql` still wrongly describes). Full writeup: `docs/SIGNUP_BOT_PROTECTION.md`. |
| `20260922210000_drop_legacy_wide_open_rls_policies.sql` | **YES — applied 2026-09-22** (Sifu, Watchtower task 82d4ae2e; proven no-op — executed in a transaction with a full `pg_policies` snapshot either side, 0 removed / 0 added / 187 before / 187 after, then committed and the tracking row inserted into `supabase_migrations.schema_migrations`) | Forward reconciliation of the legacy wide-open RLS policies. Seven guarded `DROP POLICY IF EXISTS` statements (`points_transactions`, `itc_transactions`, `referral_transactions`, `order_items`, `vendor_payouts`, `founder_earnings`, `community_boost_earnings`) so a from-scratch replay stops recreating `TO public` write policies that production dropped by hand in August. **No historical migration edited.** Nine public `FOR SELECT USING (true)` policies deliberately retained and allow-listed by name. Idempotent and safe to re-run: every drop is `IF EXISTS` behind a `to_regclass(...) IS NOT NULL` guard (a bare `DROP POLICY IF EXISTS` still raises 42P01 when the table is missing). Verify with `node scripts/verify-rls-policy-reconciliation.mjs --live`. Full writeup: `docs/SECURITY-rls-policy-reconciliation-82d4ae2e.md`. |
| `20260922220000_drop_email_logs_authenticated_insert.sql` | **YES — applied 2026-09-22** (Sifu, Watchtower task 0c9f693c; executed in a transaction, snapshot either side, committed only when the sole change was the removal of `"Service can insert email logs"`, then the tracking row was inserted into `supabase_migrations.schema_migrations`) | Drops the authenticated `WITH CHECK (true)` INSERT policy on `email_logs` that `82d4ae2e` retained so its own replay would not diverge. Service-role writers are unaffected (`rolbypassrls`). Admin SELECT policy untouched. Idempotent: `DROP POLICY IF EXISTS` behind `to_regclass('public.email_logs') IS NOT NULL`. |
| `20260923130000_support_schema_align.sql` | **YES — applied 2026-09-23** (Dr. Dill, Watchtower task 6ff6495c; ledger row inserted into `supabase_migrations.schema_migrations`) | Additive fix for a dead contact form. Prod had the old `01_support_system.sql` shape (`ticket_messages.content`, no `sender_type`, no `support_tickets.email`) while every writer uses the `20251219` shape. Since `1676724` started writing `support_tickets.email`, `POST /api/support/tickets` returned "Could not find the 'email' column" for every submission — last prod ticket before this was 2026-08-17. Adds `support_tickets.email`, `ticket_messages.message` + `sender_type` (CHECK user/agent/system/ai), backfills `message` from `content` (0 rows), reloads the PostgREST schema. Verified live: a real contact-form POST created ticket 9c0baf99 with both ticket_messages rows incl. the `[Jev triage]` internal note (then closed). Rollback = drop the three columns. |
| `20261007120000_signup_bot_flag.sql` | **YES — applied 2026-10-07** (Zero Nine, Watchtower task 673c0b4a; dry-run in a rolled-back transaction first, then applied in one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | Marks bot signups, deletes nothing. Adds `signup_name_bigrams` (729 letter-pair log-probs from real names; RLS on, no policies), `signup_name_score()` + `signup_bot_verdict()` (execute revoked from anon/authenticated), trigger `on_auth_user_flag_bot` (AFTER INSERT on auth.users: strong bot names get `user_profiles.metadata.bot_suspect`; errors swallowed so it can never fail a signup) and a DORMANT gate `on_auth_user_gate_bot` (BEFORE INSERT: refuses strong bot names only while `admin_settings.signup_bot_gate` = "block"). Backfill marked all 152 bot accounts (147 strong + 5 weak/new/never-signed-in/no-orders); the 5 real accounts untouched; auth.users 157 before and after. Proven live with admin-created probes (bot flagged, real not, gate refused bot only while on), probes then removed. Rollback = drop both triggers, the four functions and the table; `update user_profiles set metadata = metadata - 'bot_suspect'`. Writeup: `docs/SIGNUP_BOT_PROTECTION.md` section 6. |
| `20261007200000_product_print_files.sql` | **YES — applied 2026-10-07** (Zero Pluto, Watchtower task b312de9c; one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | Creator print files leave the public products row. Creates `product_print_files` (product_id PK → products ON DELETE CASCADE, bucket, front_path, back_path, source): object PATHS in the private bucket, never URLs. RLS on with no policies and every grant revoked from anon/authenticated, so PostgREST refuses it to the website (verified: anon REST read = 401 permission denied; service role 200). Backfill done by `backend/scripts/move-creator-print-files-private.mjs` (3 merch-studio rows). Rollback = drop the table after restoring the public metadata from `E:/memory/watchtower/projects/imagine-this-printed/2026-10-07-b312de9c-metadata-before.json`. |
| `20261007210000_user_3d_models_server_writes_only.sql` | **YES — applied 2026-10-07** (Daisy Carter, Watchtower task 1417e863; dry-run in a rolled-back transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | Only the API writes `user_3d_models`. Drops the three user INSERT/UPDATE/DELETE policies, revokes every grant from `anon` and all writes from `authenticated` (SELECT on own rows kept). Proven live with an admin-created throwaway shopper before and after: before, the shopper's PostgREST INSERT of a `status=ready, purchased_licenses={commercial}, print_price_usd=0.01` row answered 201 and a PATCH self-granting the license + $0.01 price on a server-made row answered 200 and changed it; after, both 403 `permission denied for table user_3d_models` with the row unchanged, own-row SELECT still 200. Probe user + rows deleted. Rollback = re-create the three policies from `20251224000000_user_3d_models.sql` and `GRANT INSERT, UPDATE, DELETE ON public.user_3d_models TO authenticated`. Same task moved the 35 paid mesh files to the private bucket (`backend/scripts/move-3d-model-files-private.mjs`). |
| `20261026213500_vendor_store_reminders.sql` | **YES — applied 2026-10-26** (Zero Earth019, Watchtower task 5cf5ca93; dry-run in a rolled-back transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | A seller's reminder emails. Creates `vendor_store_reminders` (kind, title, note, Eastern `days` + `time_of_day`, `enabled`, `armed_at`) and `vendor_store_reminder_sends` (one row per reminder per slot; unique `(reminder_id, slot_at)` is the worker's claim). RLS on, no policies, every grant revoked from anon/authenticated (verified `has_table_privilege` false). `seed_vendor_store_reminders()` + trigger `on_vendor_storefront_seed_reminders` give every store the three mock reminders (proven live in a rolled-back insert); Crystal's three seeded. Rollback = drop the trigger, both functions and both tables. |
| `20261030120000_phone_calls.sql` | **YES — applied 2026-10-30** (Zero Pluto, Watchtower task 20d54c05; dry-run in a rolled-back transaction first (probe rows, duplicate turn refused), then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | ITP phone line (470) 227-8666. Adds `phone_calls` (one row per inbound call: from/to, status, duration, Mr. Imagine seconds, the support ticket the call left) and `phone_call_turns` (transcript lines, unique `call_sid,seq`). Written only by `backend/routes/phone.ts` with the service role; RLS on, no policies, anon/authenticated grants revoked (anon read = 401 permission denied, verified). Additive; nothing reads it until the phone routes deploy. Rollback = drop both tables. |
| `20261012210000_restrict_products_public_read.sql` | **YES — applied 2026-10-12** (Cole Iverson, Watchtower task 7e54a10f; dry-run in a rolled-back transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | `products` public read narrowed from `USING (true)` (2,567 unpublished rows readable with the anon key) to `approved = true AND status = 'active'`, plus signed-in reads for staff (admin/manager), vendors' own rows and creators' own rows. Chain-only products policies from 002/005 dropped, production's three admin write policies codified, and the live policies of `imagination_products`, `imagination_product_sizes`, `shipping_methods` codified behind `to_regclass`. Proof: `node scripts/verify-rls-policy-reconciliation.mjs --live` (strict convergence + visibility probe). See the dated section at the top of this file. |
| `20261104190000_print_ready_rows_off_public.sql` | **YES — applied 2026-11-04** (Zero Pluto, Watchtower task 4c100f9f; dry-run in a rolled-back transaction first, then one transaction with the ledger row inserted into `supabase_migrations.schema_migrations`) | `print-ready/` asset rows leave the public read and the public gallery. Their files moved to the private bucket and the rows keep a one-year signed link, because about twenty readers use `product_assets.url` as a plain URL, so the public must not read those rows. `Public can read published assets` now skips `path like 'print-ready/%'`, and `sync_product_images()` skips the same rows so a press file is never copied into `products.images`. Proven with a signed-in non-admin session set inside a rolled-back transaction: Folgers 9c3b3d19 went from 8 rows (1 print-ready) to 7 (0); service role still 8. Every other row reads and syncs as before. The card 83a2ab40 draft rewrites the same function and also skips print-ready urls, so it can land after this one; do not re-apply this file after it. Rollback bodies are in the file header. |
