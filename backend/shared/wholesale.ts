// What a wholesale buyer's tier takes off, in one place: the checkout charges from
// this (backend/services/order-pricing.ts) and the portal's Products tab shows it
// (src/components/WholesaleProducts.tsx), so the two can't disagree. Until 2026-12-17
// the tab said 30% off for silver and the checkout took 25% (task 7bb63cbd).

import { isBlankGarmentMeta } from './blank-pricing.js'
import { isCreatorProductMeta } from './creator-product.js'

export const WHOLESALE_TIER_DISCOUNT_RATES: Record<string, number> = {
  bronze: 0.15,
  silver: 0.25,
  gold: 0.35,
  platinum: 0.45
}

/**
 * Does the tier come off this product? Two kinds keep their own price:
 *   - blank tees: they sell at cost plus 15% (David 2026-10-07), so even the lowest
 *     tier (15% off) would sell them for less than we pay;
 *   - a creator's own apparel: the creator is paid from the full price, so a tier
 *     comes out of ITP's share and goes past it. Same rule as the "2 for $25" deal
 *     (isBundleEligible in promos.ts).
 * A pair of "2 for $25" shirts stays $25 too, because the tier on top of the deal sold
 * them from $10.63 down to $6.88 each. One on its own gets the tier (card 128a1f3d).
 */
export function takesWholesaleTier(metadata: Record<string, any> | null | undefined): boolean {
  return !isBlankGarmentMeta(metadata) && !isCreatorProductMeta(metadata)
}

/** Cents the tier takes off `cents`, rounded the way the checkout rounds it. */
export function wholesaleDiscountCentsOf(cents: number, rate: number): number {
  return Math.round(cents * rate)
}
