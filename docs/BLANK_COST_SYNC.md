# Blank cost sync & variant pricing

**Watchtower task:** `767f74d4-80d5-49bb-a703-481f056f7f93`
**Owner of the rule:** David — *"20% markup on the exact blank cost plus decoration cost."*

> **Retail = (blank_variant_cost × 1.20) + decoration_cost**

This is the runbook for keeping storefront prices honest when Jiffy moves its
wholesale prices. Two commands, in this order, and nothing else.

---

## TL;DR — re-run the sync

From `backend/`, with `backend/.env` present:

```bash
# 1. Pull today's supplier costs into public.blank_variant_costs
npx tsx --env-file=.env scripts/sync-jiffy-costs.ts --colors all

# 2. Push those costs into storefront prices
npx tsx --env-file=.env scripts/reprice-catalog-variants.ts --dry-run   # read the table first
npx tsx --env-file=.env scripts/reprice-catalog-variants.ts            # then apply
```

Then open **Admin → Margins** and check that nothing sits in the red.

Both scripts are idempotent. Running them twice changes nothing except
`last_synced`. Running only step 1 changes no prices at all — the costs land in
the table and the storefront keeps its old numbers until step 2 stamps them.

**Cadence:** monthly, run by the backend worker (next section), and by hand
whenever Jiffy announces an increase. The Margins screen shows how old the
oldest cost row is, so staleness is visible rather than assumed.

---

## The monthly worker job (Watchtower 213c2183)

`backend/worker/jiffy-cost-sync.ts`, started from `backend/worker/index.ts`
(`startJiffyCostSync()`). It runs the same commands a person runs, as child
processes (`node --import tsx scripts/<name>`), so the manual commands and the
job cannot drift. Order:

| # | Step | Command | Needs |
|---|---|---|---|
| 1 | `sync-costs` | `sync-jiffy-costs.ts --colors all` | — |
| 2 | `reprice` | `reprice-catalog-variants.ts` | step 1 passed |
| 3 | `capture` | `jiffy-capture.ts` (writes `data/jiffy-blank-costs.json`) | — |
| 4 | `seed-blanks` | `seed-blanks.ts` | step 3 passed |
| 5 | margin check | `services/negative-margin.ts` against fresh costs | — |
| 6 | capture diff | `shared/blank-cost-diff.ts`, old vs new capture | step 3 passed |

A failed step skips the steps that depend on it (a failed sync never reprices
off stale costs; a failed capture never seeds blanks off an old file) and is
reported. The other chain still runs.

**Schedule.** A tick runs hourly; a run is due once the UTC day-of-month is
`JIFFY_COST_SYNC_DAY` (default 1) and this month has no finished run. The claim
is a row in `admin_settings` keyed `jiffy_cost_sync:YYYY-MM` (the key is the
primary key, so one process wins the insert even with API and worker both up, or
after a restart). A failed run is retried after 6 hours, at most 3 attempts a
month. The row holds `status`, `attempts`, `started_at`, `finished_at`,
`summary` — `select * from admin_settings where key like 'jiffy_cost_sync:%'`
is the whole history. The first run happens on the first tick after the deploy
that ships this job (this month has no row yet).

**Switches** (worker env on Render):

| Var | Default | Effect |
|---|---|---|
| `JIFFY_COST_SYNC_ENABLED` | on | `false` stops the clock. |
| `JIFFY_COST_SYNC_APPLY` | on | `false` runs reprice + seed-blanks as `--dry-run` and still reports. |
| `JIFFY_COST_SYNC_DAY` | `1` | UTC day of month (1–28) the run becomes due. |
| `ADMIN_ALERT_EMAIL` | `wecare@imaginethisprinted.com` | Where the report email goes. |

### What gets reported, and where

Reporting target: **admin bell** (`admin_notifications`, type `health_alert`) +
**email to `ADMIN_ALERT_EMAIL`** + the worker log (`console.error`). Same
channels as the image-credit pause, without the phone pings: a monthly price
finding is not an outage. **A clean run sends nothing** (one log line).

A run alerts when any of these is true:

- **Negative margin.** A live, non-blank apparel listing whose CHARGED price is
  below the blank's cost today. Charged price = the listing's
  `variant_pricing` stamp (what `order-pricing.ts` bills) per tier × size ×
  colour; a listing with no stamp is judged on its flat price against the
  base-size (XS–XL) blank only, since the flat plus-size upcharge is not
  modelled. Break-even is not negative. One line per listing, deepest loss
  first. This catches what the repricer deliberately skips: it will not move a
  listed price that is at or under its blank, so after a Jiffy increase it can
  succeed while a listing bleeds.
- **Cost moved > 5%.** Any colour × size in the new capture whose cost differs
  from the previous capture by more than 5% either way (David 2026-10-08).
- **Jiffy dropped something.** A size, or a whole colour, in the previous
  capture and missing from the new one.
- **A step failed**, or the margin check could not load.

Limits worth knowing: the "previous capture" is the `data/jiffy-blank-costs.json`
on the worker's disk when the run starts. Render's disk is rebuilt on deploy, so
after a deploy the baseline is the file committed in git, which is the last
capture someone committed, not necessarily last month's run. The first run after
a long gap can therefore report moves that happened over several months. Commit
a fresh `data/jiffy-blank-costs.json` after a manual capture to keep the
baseline current.

### Running it by hand

Nothing changed for people: the commands in the TL;DR work exactly as before.
To run the whole job once from a shell without waiting for the clock, run its
steps in the order of the table above from `backend/`.

---

## What the pieces are

| Piece | Path | Job |
|---|---|---|
| Cost table | `public.blank_variant_costs` | One row per supplier × style × colour × size. Service-role only. |
| Migration | `supabase/migrations/20260922170000_blank_variant_costs.sql` | Creates it. Applied to prod 2026-09-22. |
| Supplier registry | `backend/shared/jiffy-catalog.ts` | Which Jiffy style backs each tier/garment, colour aliases, youth size mapping. |
| Pricing math | `backend/shared/variant-pricing.ts` | The house rule, the stamp shape, the readers. Shared by frontend + backend. |
| Resolver | `backend/services/variant-cost-resolver.ts` | Costs → per-product retail table. Used by the repricer AND the margin view, so they cannot disagree. |
| Ingest | `backend/scripts/sync-jiffy-costs.ts` | Scrapes Jiffy, upserts the table. |
| Reprice | `backend/scripts/reprice-catalog-variants.ts` | Stamps `products.metadata.garment.variant_pricing`. |
| Storefront | `src/lib/product-kind.ts` → `lineBasePrice()` | The one storefront price answer. |
| Server re-price | `backend/services/order-pricing.ts` | Authoritative. Reads the stamp from the DB row, never from the cart. |
| Admin view | `/admin/dashboard?tab=margins` | Cost vs retail vs margin per variant. |

---

## No credentials needed

Jiffy's **public** product page renders its size grid as

```html
<input … data-catalog-number="G500" data-color="Red" data-size="M"
       data-amount="2.99" data-sku="B11007524">
```

and `data-amount` is the wholesale unit price the account pays. Verified
2026-09-22: it matched, to the cent, all four tier cost tables David captured
on 2026-09-02 while **signed in** to his Jiffy account (G500 Red: 2.99 / 6.93 /
8.60 / 9.53). The struck-through `retail-amount` on the same row is Jiffy's
MSRP and is stored as `list_usd` for context only — nothing prices off it.

So there is **no Jiffy login, session cookie or API key anywhere in this
pipeline**, and there is nothing to rotate.

### Two traps, both already handled

1. **`?ac=` takes the colour NAME, not the anchor slug.** `?ac=sport-gray`
   silently serves whatever the page defaults to (Sand, on a G640) while
   `?ac=Sport%20Gray` serves the real thing. Single-word colours resolve either
   way, which is what makes it easy to miss — black/white/navy/red all work and
   only the two-word colours come back wrong. `jiffyProductUrl()` URL-encodes
   the name.
2. **The sync refuses to write a colour the page did not actually serve.** Every
   grid row echoes its own colour; if it does not match what was asked for, the
   rows are dropped with a warning rather than filed under the wrong name.

If Jiffy reshapes that markup, `backend/scripts/sync-jiffy-costs.test.ts` fails
against the captured fixture — the parser stops rather than repricing the
catalogue off zeros. The sync also exits non-zero rather than writing an empty
result over live costs.

---

## Command reference

### `sync-jiffy-costs.ts`

| Flag | Default | What it does |
|---|---|---|
| `--dry-run` | off | Parse and print the summary table, write nothing. |
| `--colors used` | `used` | Only the colours the storefront sells. Fast (~50 fetches). |
| `--colors all` | | Every colour the mill offers (~440 fetches, a few minutes). **Use this** — a colour we don't sell today is one we might tomorrow. |
| `--colors "Black,White"` | | An explicit list. |
| `--styles G500,G185` | all 7 | Limit to some styles. |
| `--concurrency 4` | 3 | Worker pool size. Keep it polite. |
| `--source snapshot` | `jiffy-web` | Offline seed from the costs checked into `backend/shared/blank-line.ts`. Tee tiers only — no hoodie, no youth. Fallback, not a substitute. |

The seven styles it covers:

| Code | Blank | Backs |
|---|---|---|
| `G500` | Gildan 5000 Heavy Cotton | standard tee tier |
| `G640` | Gildan 64000 Softstyle | soft tee tier |
| `3001C` | Bella+Canvas 3001 | premium tee tier |
| `C1717` | Comfort Colors 1717 | heavyweight tee tier |
| `G185` | Gildan 18500 Heavy Blend | hoodies |
| `G500B` | Gildan 5000B Youth | youth sizes on a tee listing |
| `G185B` | Gildan 18500B Youth | youth sizes on a hoodie listing |

Adding a style: add a row to `JIFFY_STYLES` in `backend/shared/jiffy-catalog.ts`
(the `slug` is the `jiffy.com/<slug>.html` path) and re-run. Nothing else needs
to change.

### `reprice-catalog-variants.ts`

| Flag | Default | What it does |
|---|---|---|
| `--dry-run` | off | Print the before/after table, write nothing. |
| `--markup 20` | 20 | Override the house markup. |
| `--status active` | `active` | `all` also reprices drafts. |
| `--product <uuid>` | | Just one listing. |
| `--include-underwater` | off | Also stamp listings priced at or below their own blank. **See below.** |

---

## What repricing does and does not move

The decoration half is **derived** from the listing's existing price against
its base blank:

```
decoration_cost = listing_price − (base_blank_cost × 1.20)
```

so the base variant (standard tier, S–XL, dearest stocked colour) keeps
**exactly** the price it already has. No headline price moves. What moves is
the upcharge on the variants that genuinely cost more.

Rails that a variant-priced line now **skips**, because the table already
contains them and charging both would charge twice:

- the flat **+$2.50 plus-size** upcharge
- the flat **$3 / $5 / $7 garment-tier** ladder

Rails that still apply on top:

- the **−$3 youth markdown** — it is a deliberate price decision, not a cost
  proxy. A youth blank actually costs *more* than an adult small ($3.22 vs
  $2.99 on a Gildan), so the rule would otherwise *raise* kids' prices.
- **add-ons**, unchanged.
- **bundle lines** ("2 for $25") stay on the old flat rails entirely — that base
  price ignores the product's own price, so the flat plus-size rule is still
  the only thing covering a 3XL inside a bundle.

### Underwater listings are skipped on purpose

A listing priced at or below its own blank cannot derive an honest decoration
cost, and repricing it would **move a listed price** — David's call, not a
script's. Those are reported and left alone. `deriveDecorationCost()` floors
the derived value at `MIN_DECORATION_COST` ($6) so the stamp stays sane if one
is ever forced through with `--include-underwater`.

As of 2026-09-22 there is exactly one: **America's 250th Anniversary Hoodie**,
listed at **$15.00** against a **$15.09** Gildan 18500 — a $3.11 loss on the
blank alone in S–XL, before ink, labour, packaging or the card fee, and a
$13.45 loss in 3XL.

### Youth sizes have one blank

There is no youth Comfort Colors to buy. A youth size on any listing is a
Gildan 5000B (tee) or 18500B (hoodie), so the quality ladder is hidden when a
youth size is selected and every tier prices at the youth blank. The old flat
ladder was taking $3–$7 for a blank we never pull.

---

## Reading the Margins screen

`/admin/dashboard?tab=margins` (admin or manager).

- Listings are sorted **thinnest variant margin first** — whatever is bleeding
  is the first row on the page.
- **Margin** is retail minus the blank it prints on. It is not net profit:
  ink, transfer film, press time, packaging and the card fee all come out of
  the decoration half, and there is no cost model for those yet.
- **Variants** counts every (tier × size × colour) the listing can be sold as;
  the `(n under)` suffix is how many of those sit at or below their blank.
- **Was / Change** on the drill-down is what that exact variant charged under
  the old flat rules. It is the whole argument for the change.
- **Supplier costs → oldest sync** is the staleness figure. If it drifts past a
  month, run the sync.

---

## Verified 2026-09-22

- Migration applied to prod; RLS on, zero policies (service-role only); ledger
  row inserted into `supabase_migrations.schema_migrations`.
- `--colors all` sync wrote **3,103 variant costs** across all 7 styles.
- Repricer stamped **91 of 92** active printed apparel listings (the 92nd is
  the underwater hoodie above); 4 blank products correctly skipped.
- Re-derived every stamped variant against the live table: **27,335 variants,
  zero at or below their blank** (was: every 2XL+ premium combination).
- Average change per **adult 2XL+** variant: **+$1.48**.
