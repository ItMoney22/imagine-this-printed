// Single source of truth for the storefront bundle promo.
//
// David 2026-09-02 (verbatim): "i want to change our 3 for $25 to 2 for
// $25." Before this module, the deal was hardcoded three separate times —
// src/context/CartContext.tsx (the actual price math), src/components/ProductCard.tsx
// (the "3 for $25!" badge) and src/pages/AdminDashboard.tsx (the admin toggle
// label) — and NOT AT ALL in the server-side checkout pricing engine
// (backend/services/order-pricing.ts had zero bundle logic; see Watchtower
// row 54405e88). A cart of 2-3 bundle-eligible tees was charged full price
// at checkout even though the storefront advertised a discount. All four
// now import from here.

import { isCreatorProductMeta } from './creator-product.js'

export const BUNDLE_DEAL = {
  /** How many eligible units make one bundle. */
  qty: 2,
  /** Total price (cents) for one full bundle. */
  priceCents: 2500,
  /** Storefront copy — badge, admin toggle label, cart/checkout messaging. */
  label: '2 for $25'
} as const

/**
 * Total price (cents) for `eligibleQty` units of a bundle-eligible product,
 * POOLED across every eligible line in the cart/order (not per line — see
 * callers). Every complete group of BUNDLE_DEAL.qty costs
 * BUNDLE_DEAL.priceCents; whatever's left over (not enough to form another
 * full group) is charged at `unitCents` per unit.
 *
 * `unitCents` is a parameter rather than an implicit BUNDLE_DEAL.priceCents
 * reference so a future bundle with a genuinely different remainder price
 * doesn't have to fork this function — but today's callers (CartContext,
 * order-pricing) both pass BUNDLE_DEAL.priceCents, mirroring the original
 * CartContext.calculateTotal assumption that a bundle-eligible item's
 * non-bundled price is the deal's own $25, not the product's own listed
 * price (the deal was never "$X off," it's a flat $25 whether you buy 1 or
 * a matched pair).
 */
export function bundleTotalCents(eligibleQty: number, unitCents: number): number {
  const qty = Number.isFinite(eligibleQty) ? Math.max(0, Math.floor(eligibleQty)) : 0
  const sets = Math.floor(qty / BUNDLE_DEAL.qty)
  const remainder = qty % BUNDLE_DEAL.qty
  return sets * BUNDLE_DEAL.priceCents + remainder * unitCents
}

/**
 * Each line's share (cents) of the pooled bundle price, so a cart can show
 * line totals that add up to bundleTotalCents. `quantities` is one entry per
 * cart line (0 for a line that is not bundle-eligible). Units are taken in
 * line order: units that complete a set split BUNDLE_DEAL.priceCents between
 * them ($12.50 each for 2 for $25), a leftover unit costs `unitCents`.
 * The shares always sum to bundleTotalCents(sum of quantities, unitCents).
 */
export function bundleLineSharesCents(quantities: readonly number[], unitCents: number): number[] {
  const qtys = quantities.map(q => (Number.isFinite(q) ? Math.max(0, Math.floor(q)) : 0))
  const total = qtys.reduce((sum, q) => sum + q, 0)
  const pooledUnits = Math.floor(total / BUNDLE_DEAL.qty) * BUNDLE_DEAL.qty
  const base = Math.floor(BUNDLE_DEAL.priceCents / BUNDLE_DEAL.qty)
  const extra = BUNDLE_DEAL.priceCents % BUNDLE_DEAL.qty
  let unit = 0
  return qtys.map(q => {
    let cents = 0
    for (let i = 0; i < q; i++, unit++) {
      cents += unit < pooledUnits ? base + (unit % BUNDLE_DEAL.qty < extra ? 1 : 0) : unitCents
    }
    return cents
  })
}

/**
 * Eligibility rule — EXACTLY what CartContext.tsx's calculateTotal has
 * checked since before this module existed: a product is eligible when
 * EITHER its top-level `isThreeForTwentyFive` flag OR
 * `metadata.isThreeForTwentyFive` is truthy. The flag's name is legacy (from
 * the original "3 for $25" wording) — it is still the literal field stored
 * on the product row/metadata today. Only the deal's terms changed on
 * 2026-09-02, not the flag name, so no data migration was needed to ship
 * the new terms.
 *
 * Never a creator's own apparel (backend/shared/creator-product.ts): the
 * house bundle prices any eligible tee at $25 and a pair at $25, so a flag
 * left on Darrell McCutchen's $24.99 "Walk By Faith" sold two of his shirts
 * for $25 (found 2026-10-07). The creator sets his price; the house promo
 * does not apply to it. Both the cart and the server read this rule.
 */
export function isBundleEligible(
  product:
    | {
        isThreeForTwentyFive?: boolean | null
        metadata?: { isThreeForTwentyFive?: boolean | null } | null
      }
    | null
    | undefined
): boolean {
  if (!product) return false
  if (isCreatorProductMeta(product.metadata)) return false
  return !!(product.isThreeForTwentyFive || product.metadata?.isThreeForTwentyFive)
}
