// ---------------------------------------------------------------------------
// Post-sync margin check: which live listings now sell BELOW their blank?
//
// Watchtower 213c2183 (follow-up to 767f74d4). reprice-catalog-variants.ts
// deliberately skips a listing priced at or below its own blank (moving a
// listed price is David's call), so after a supplier increase the repricer can
// finish "successfully" while a listing bleeds. This looks at what the
// customer will actually be CHARGED against what the blank costs NOW.
//
// CHARGED PRICE
//   - listing has a variant_pricing stamp: the stamp, per tier x size (and per
//     colour where the stamp has one). That is what order-pricing.ts bills.
//   - no stamp: only the flat listing price, compared to the base-band blank.
//     The flat rails add plus-size upcharges we do not model here, so judging
//     3XL against the flat price would be a false alarm.
//
// COST is the fresh supplier cost (dearest colour unless the colour has its
// own). A missing price/cost is never a finding: absence is not a loss.
//
// Pure: no database. The worker feeds it rows.
// ---------------------------------------------------------------------------

import { resolveVariantCosts, type CostIndex } from './variant-cost-resolver.js'
import { normalizeGarment } from '../shared/catalog-capability.js'
import {
  BASE_SIZE_BAND,
  DEFAULT_VARIANT_TIER,
  variantPricingOf,
  variantUnitPriceDollars,
} from '../shared/variant-pricing.js'

export interface MarginProductRow {
  id: string
  name: string
  category?: string | null
  price: number
  metadata?: Record<string, any> | null
}

export interface NegativeMargin {
  productId: string
  name: string
  garmentId: string
  tier: string
  size: string
  color: string | null
  price: number
  cost: number
  /** price - cost; negative. */
  margin: number
  /** 'stamp' = the variant table; 'flat' = the listing price. */
  source: 'stamp' | 'flat'
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function findNegativeMargins(products: MarginProductRow[], index: CostIndex): NegativeMargin[] {
  const found: NegativeMargin[] = []

  for (const p of products) {
    const meta = p.metadata ?? {}
    const garmentId =
      normalizeGarment(meta.product_type ?? meta.garment?.id ?? null) ?? normalizeGarment(p.category ?? null)
    if (!garmentId) continue

    const resolved = resolveVariantCosts(index, garmentId)
    const stamp = variantPricingOf(meta)
    const listing = Number(p.price)

    const push = (m: Omit<NegativeMargin, 'productId' | 'name' | 'garmentId' | 'margin'>) => {
      if (m.price < m.cost) {
        found.push({ productId: p.id, name: p.name, garmentId, ...m, margin: round2(m.price - m.cost) })
      }
    }

    if (stamp) {
      for (const [tier, sizes] of Object.entries(resolved.costs)) {
        for (const [size, cost] of Object.entries(sizes)) {
          const price = variantUnitPriceDollars(stamp, size, null, tier)
          if (price != null) push({ tier, size, color: null, price, cost, source: 'stamp' })
        }
      }
      for (const [color, tiers] of Object.entries(resolved.costsByColor)) {
        for (const [tier, sizes] of Object.entries(tiers)) {
          for (const [size, cost] of Object.entries(sizes)) {
            const price = variantUnitPriceDollars(stamp, size, color, tier)
            if (price != null) push({ tier, size, color, price, cost, source: 'stamp' })
          }
        }
      }
    } else if (Number.isFinite(listing)) {
      const tier = resolved.costs[DEFAULT_VARIANT_TIER] ? DEFAULT_VARIANT_TIER : Object.keys(resolved.costs)[0]
      if (!tier) continue
      for (const size of BASE_SIZE_BAND) {
        const cost = resolved.costs[tier]?.[size]
        if (cost != null) push({ tier, size, color: null, price: listing, cost, source: 'flat' })
      }
    }
  }

  return found.sort((a, b) => a.margin - b.margin)
}

/** One line per listing (its worst variant) so an alert stays readable. */
export function worstPerListing(rows: NegativeMargin[]): NegativeMargin[] {
  const worst = new Map<string, NegativeMargin>()
  for (const r of rows) {
    const cur = worst.get(r.productId)
    if (!cur || r.margin < cur.margin) worst.set(r.productId, r)
  }
  return [...worst.values()].sort((a, b) => a.margin - b.margin)
}
