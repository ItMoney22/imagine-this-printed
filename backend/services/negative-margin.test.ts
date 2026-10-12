import { describe, it, expect } from 'vitest'

// variant-cost-resolver imports lib/supabase.ts, which builds its client at load.
process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const { findNegativeMargins, worstPerListing } = await import('./negative-margin.js')
const { priceProduct } = await import('./variant-cost-resolver.js')

type Index = Map<string, Map<string, Record<string, number>>>
// A hoodie is one blank (Gildan 18500) in one tier, so the fixture stays small.
const hoodieIndex = (cost: number): Index =>
  new Map([['G185', new Map([['black', { S: cost, M: cost, L: cost, XL: cost, '2XL': cost + 2, '3XL': cost + 3 }]])]])

const hoodie = (price: number, metadata: Record<string, any> = {}) => ({
  id: 'p1',
  name: 'Test Hoodie',
  category: 'hoodies',
  price,
  metadata: { product_type: 'hoodie', ...metadata },
})

describe('findNegativeMargins', () => {
  it('flags an unstamped listing priced under its blank (the $15.00 vs $15.09 hoodie)', () => {
    const rows = findNegativeMargins([hoodie(15)], hoodieIndex(15.09))
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0]).toMatchObject({ productId: 'p1', source: 'flat', price: 15, cost: 15.09, margin: -0.09 })
  })

  it('stays quiet when the price clears the blank', () => {
    expect(findNegativeMargins([hoodie(30)], hoodieIndex(15.09))).toEqual([])
  })

  it('a price equal to the blank is break-even, not negative', () => {
    expect(findNegativeMargins([hoodie(15.09)], hoodieIndex(15.09))).toEqual([])
  })

  it('does not judge plus sizes against a flat price (the flat rails add their own upcharge)', () => {
    expect(findNegativeMargins([hoodie(16)], hoodieIndex(15.09))).toEqual([])
  })

  it('catches a stamped listing once the supplier raises cost above what the stamp charges', () => {
    const priced = priceProduct(hoodieIndex(15.09) as any, { garmentId: 'hoodie', listingPrice: 32 })
    if ('error' in priced) throw new Error(priced.error)
    const stamped = hoodie(32, { garment: { variant_pricing: priced.pricing } })

    expect(findNegativeMargins([stamped], hoodieIndex(15.09) as any)).toEqual([])

    // Jiffy jumps the blank to $40: the stamp still charges the old table.
    const rows = findNegativeMargins([stamped], hoodieIndex(40) as any)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.source === 'stamp' && r.margin < 0)).toBe(true)
  })

  it('skips a product that is not an offered garment', () => {
    expect(
      findNegativeMargins([{ id: 'x', name: 'Mug', category: 'mugs', price: 1, metadata: {} }], hoodieIndex(15) as any)
    ).toEqual([])
  })

  it('worstPerListing keeps one row per product, the deepest loss', () => {
    const rows = findNegativeMargins([hoodie(10)], hoodieIndex(15.09) as any)
    const worst = worstPerListing(rows)
    expect(worst).toHaveLength(1)
    expect(worst[0].margin).toBe(Math.min(...rows.map((r) => r.margin)))
  })
})
