// Tests for the server-side pricing engine that closes Watchtower task
// 9a8431d9-a8d4-4adc-8e0d-81309df38547 (client-tamperable checkout amount).
//
// The async orchestrator (`calculateOrderPricing`) takes its Supabase calls
// via injected `deps` so these tests never touch a real database.

import { describe, it, expect } from 'vitest'

// backend/lib/supabase.ts creates its client eagerly at module load, so
// SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY must exist BEFORE order-pricing.ts
// (which imports it) is evaluated. These tests never hit the real client —
// every case injects fake `deps` — so dummy values are fine here. A dynamic
// import after setting the env vars (rather than a static import, which ESM
// hoists ahead of any code in this file) is what makes the ordering work.
process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const {
  calculateOrderPricing,
  computeDiscountFromCoupon,
  computeLineItemCents,
  computeSubtotalCents,
  computeTaxCents,
  evaluateCheckoutAmount,
  resolveShipping
} = await import('./order-pricing.js')
import type { PricingDependencies, PricingDiscountCodeRow } from './order-pricing.js'
import { signShippingQuote } from './shipping-quote.js'

const PRODUCT_A = '11111111-1111-1111-1111-111111111111'
const PRODUCT_B = '22222222-2222-2222-2222-222222222222'

function makeFakeDeps(overrides: Partial<PricingDependencies> = {}): PricingDependencies {
  return {
    fetchProductPrices: async () => new Map(),
    fetchBlankPricing: async () => new Map(),
    fetchDiscountCode: async () => null,
    countCouponUsageForUser: async () => 0,
    fetchWalletItcBalance: async () => 0,
    fetchWholesaleTier: async () => null,
    fetchCustomItemPrices: async () => new Map(),
    // Mirrors calculateTaxDefault with STRIPE_TAX_ENABLED off — the state
    // table — so every pre-existing tax-dependent assertion keeps working.
    calculateTax: async (taxableCents, address) => ({ ...computeTaxCents(taxableCents, address?.state), source: 'state_table' as const }),
    ...overrides
  }
}

// Blank garment (David 2026-09-02): priced per size + colour group off its
// own DB table — see backend/shared/blank-pricing.ts / blank-line.ts.
const BLANK_PRICING = {
  default: { S: 3.29, M: 3.29, L: 3.29, XL: 3.29, '2XL': 7.62, '3XL': 9.46 },
  by_color: { White: { S: 3.07, M: 3.07, L: 3.07, XL: 3.07, '2XL': 5.92, '3XL': 7.89 } }
}

describe('computeLineItemCents — blank garments', () => {
  const priceMap = new Map([[PRODUCT_A, 3.29]]) // products.price = the "from" figure
  const blankMap = new Map([[PRODUCT_A, BLANK_PRICING]])

  it('prices from the size/colour table, not products.price', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: PRODUCT_A, quantity: 2, selectedSize: '3XL', selectedColor: 'Navy', clientUnitPriceDollars: 0.01 },
      priceMap,
      new Map(),
      blankMap
    )
    expect(errors).toEqual([])
    expect(cents).toBe(1892) // 2 × $9.46
  })

  it('uses the White override', () => {
    const { cents } = computeLineItemCents(
      { productId: PRODUCT_A, quantity: 1, selectedSize: '2XL', selectedColor: 'white' },
      priceMap,
      new Map(),
      blankMap
    )
    expect(cents).toBe(592)
  })

  it('does NOT stack the flat $2.50 plus-size upcharge or a garment tier on a blank', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: PRODUCT_A, quantity: 1, selectedSize: '2XL', selectedColor: 'Black', selectedTier: 'heavyweight' },
      priceMap,
      new Map(),
      blankMap
    )
    expect(errors).toEqual([])
    expect(cents).toBe(762) // exactly the table price
  })

  it('hard-errors on a size the table does not carry (never falls back to the base price)', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: PRODUCT_A, quantity: 1, selectedSize: '6XL', selectedColor: 'Black' },
      priceMap,
      new Map(),
      blankMap
    )
    expect(cents).toBe(0)
    expect(errors[0]).toMatch(/no price for size "6XL"/)
  })

  it('is never bundle-eligible, whatever the cart metadata claims', () => {
    const { subtotalCents, errors } = computeSubtotalCents(
      [
        { productId: PRODUCT_A, quantity: 2, selectedSize: 'M', selectedColor: 'Black' }
      ],
      priceMap,
      new Map(),
      blankMap,
      new Set(),
      new Set([PRODUCT_A]) // even if the DB row said eligible, a blank never is
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(658) // 2 × $3.29, not the $25 bundle
  })

  it('flows through calculateOrderPricing via fetchBlankPricing', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => priceMap,
      fetchBlankPricing: async () => blankMap
    })
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 3, selectedSize: 'L', selectedColor: 'Red' }],
        shipping: { type: 'pickup', clientAmountCents: 0 }
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(987) // 3 × $3.29
  })
})

describe('computeLineItemCents', () => {
  it('prices a real catalog item from the DB price map, never the client price', () => {
    const map = new Map([[PRODUCT_A, 25]]) // $25.00 in DB
    const { cents, errors } = computeLineItemCents(
      { productId: PRODUCT_A, quantity: 2, clientUnitPriceDollars: 1 }, // client claims $1
      map
    )
    expect(errors).toEqual([])
    expect(cents).toBe(5000) // 2 * $25.00, NOT 2 * $1
  })

  it('rejects a catalog-shaped id that is not found in the DB', () => {
    const { cents, errors } = computeLineItemCents({ productId: PRODUCT_A, quantity: 1 }, new Map())
    expect(cents).toBe(0)
    expect(errors[0]).toMatch(/not found/)
  })

  it('prices metal-art custom items from the known size table', () => {
    // '8x11' is a legacy alias for the real 8x10 panel (see
    // backend/shared/metal-art.ts) — still priced, at the 8x10 price.
    const { cents, errors } = computeLineItemCents(
      { productId: 'metal-art-custom-123', quantity: 1, selectedSize: '8x11', clientUnitPriceDollars: 0.01 },
      new Map()
    )
    expect(errors).toEqual([])
    expect(cents).toBe(1695) // $16.95 (David 2026-09-02), not the client's claimed penny
  })

  it('rejects an unrecognized metal-art size', () => {
    const { errors } = computeLineItemCents(
      { productId: 'metal-art-custom-123', quantity: 1, selectedSize: '99x99' },
      new Map()
    )
    expect(errors[0]).toMatch(/Unknown metal-art print size/)
  })

  it('prices known add-ons from the server catalog and rejects unknown ones', () => {
    // NOTE: '4x6' collides with the PLUS_SIZES substring match ('4X' is a
    // plus-size token) — a pre-existing bug this engine faithfully mirrors
    // for parity with the current client (see isPlusSize comment). Using
    // '8x11' here avoids that collision so this test is only about add-ons.
    const good = computeLineItemCents(
      { productId: 'metal-art-custom-1', quantity: 1, selectedSize: '8x11', selectedAddonIds: ['easel_stand'] },
      new Map()
    )
    expect(good.errors).toEqual([])
    expect(good.cents).toBe(1695 + 700) // $16.95 print + $7.00 addon

    const bad = computeLineItemCents(
      { productId: 'metal-art-custom-1', quantity: 1, selectedSize: '8x11', selectedAddonIds: ['made_up_addon'] },
      new Map()
    )
    expect(bad.errors[0]).toMatch(/Unrecognized add-on/)
  })

  it('never treats a 4x6 metal-art size as a plus size (FIXED 2026-09-02 with the client copies): "4X" is a PLUS_SIZES substring token but a panel size is not apparel', () => {
    const { cents } = computeLineItemCents({ productId: 'metal-art-custom-1', quantity: 1, selectedSize: '4x6' }, new Map())
    expect(cents).toBe(895) // no +$2.50 — mirrors src/context/CartContext.tsx + src/pages/Checkout.tsx isPlusSize
  })

  it('applies the plus-size upcharge regardless of client price', () => {
    const map = new Map([[PRODUCT_A, 20]])
    const { cents } = computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: '2XL' }, map)
    expect(cents).toBe(2000 + 250)
  })

  it('charges a 4XL $3.25, not the flat $2.50 (David 2026-10-16)', () => {
    const map = new Map([[PRODUCT_A, 20]])
    expect(computeLineItemCents({ productId: PRODUCT_A, quantity: 2, selectedSize: '4XL' }, map).cents).toBe((2000 + 325) * 2)
    expect(computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: '3XL' }, map).cents).toBe(2000 + 250)
  })

  describe('youth-size discount (David 2026-09-07 — shirts and hoodies sell youth on the same listing)', () => {
    it('takes $3 off a youth size', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents } = computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: 'YM' }, map)
      expect(cents).toBe(2000 - 300)
    })

    it('applies per unit, not per line', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents } = computeLineItemCents({ productId: PRODUCT_A, quantity: 3, selectedSize: 'YL' }, map)
      expect(cents).toBe((2000 - 300) * 3)
    })

    it('honours the spelled-out Etsy label so an Etsy order prices the same', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents } = computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: 'Youth M' }, map)
      expect(cents).toBe(2000 - 300)
    })

    it('leaves every adult size alone', () => {
      const map = new Map([[PRODUCT_A, 20]])
      for (const sz of ['S', 'M', 'L', 'XL']) {
        expect(computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: sz }, map).cents).toBe(2000)
      }
    })

    it('never charges a youth size the plus-size upcharge', () => {
      const map = new Map([[PRODUCT_A, 20]])
      // 'YXL' must not trip the PLUS_SIZES substring match — the same shape of
      // bug that once charged a 4x6 metal panel a plus-size upcharge.
      expect(computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: 'YXL' }, map).cents).toBe(2000 - 300)
    })

    it('stacks with a garment tier the way the plus-size upcharge does', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'YM', selectedTier: 'heavyweight' }, map)
      expect(cents).toBe(2000 - 300 + 700)
    })

    it('never drives a line negative — floored at zero', () => {
      // A $2 listing minus the $3 youth discount would otherwise CREDIT the
      // customer; this is the first negative term the engine can produce.
      const map = new Map([[PRODUCT_A, 2]])
      const { cents } = computeLineItemCents({ productId: PRODUCT_A, quantity: 4, selectedSize: 'YM' }, map)
      expect(cents).toBe(0)
    })

    it('does NOT discount a blank garment — its size x colour table is its whole price', () => {
      const blankMap = new Map([[PRODUCT_A, 99]])
      const { cents } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'M', selectedColor: 'Black' },
        blankMap,
        new Map(),
        new Map([[PRODUCT_A, BLANK_PRICING]])
      )
      expect(cents).toBe(329) // the table price, untouched
    })
  })

  describe('garment quality tiers (mirrors src/lib/garment-tiers.ts)', () => {
    it('adds the per-unit tier upcharge for a recognized tier', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents, errors } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 2, selectedSize: 'M', selectedTier: 'premium' },
        map
      )
      expect(errors).toEqual([])
      expect(cents).toBe((2000 + 500) * 2) // $20 base + $5 Bella+Canvas, per unit
    })

    it('charges nothing extra for the standard tier and for no tier at all', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const standard = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'M', selectedTier: 'standard' },
        map
      )
      const none = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'M' },
        map
      )
      expect(standard.cents).toBe(2000)
      expect(none.cents).toBe(2000)
    })

    it('hard-errors on an unrecognized tier instead of trusting it', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { errors } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'M', selectedTier: 'diamond_deluxe' },
        map
      )
      expect(errors[0]).toMatch(/Unrecognized garment tier/)
    })

    it('stacks tier + plus-size upcharges per unit', () => {
      const map = new Map([[PRODUCT_A, 20]])
      const { cents } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: '3XL', selectedTier: 'heavyweight' },
        map
      )
      expect(cents).toBe(2000 + 250 + 700) // base + plus size + Comfort Colors
    })
  })

  describe('toy add-ons (mirrors src/lib/product-kind.ts TOY_ADDONS)', () => {
    it('prices toy add-ons from the server catalog', () => {
      const map = new Map([[PRODUCT_A, 30]])
      const { cents, errors } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'medium', selectedAddonIds: ['toy_paint_kit', 'toy_weapon_pack', 'toy_pet_companion', 'toy_magnet_pair'] },
        map
      )
      expect(errors).toEqual([])
      expect(cents).toBe(3000 + 1500 + 699 + 999 + 299)
    })

    it('still rejects an unknown add-on id after the toy catalog merge', () => {
      const map = new Map([[PRODUCT_A, 30]])
      const { errors } = computeLineItemCents(
        { productId: PRODUCT_A, quantity: 1, selectedSize: 'medium', selectedAddonIds: ['toy_rocket_launcher'] },
        map
      )
      expect(errors[0]).toMatch(/Unrecognized add-on/)
    })
  })

  describe('imagination-sheet / 3d-print pricing (Watchtower task 188ead33 GAP 1)', () => {
    it('prices an imagination sheet from the resolved server map, ignoring a lowball client price entirely', () => {
      const customMap = new Map([['imagination-sheet-abc', 12.34]])
      const { cents, errors } = computeLineItemCents(
        { productId: 'imagination-sheet-abc', quantity: 1, clientUnitPriceDollars: 0.01 },
        new Map(),
        customMap
      )
      expect(errors).toEqual([])
      expect(cents).toBe(1234) // $12.34 from the map, not the client's claimed penny
    })

    it('rejects an imagination sheet id that could not be resolved server-side instead of falling back to the client price', () => {
      const { cents, errors } = computeLineItemCents(
        { productId: 'imagination-sheet-does-not-exist', quantity: 1, clientUnitPriceDollars: 500 },
        new Map(),
        new Map() // resolver found nothing for this id
      )
      expect(cents).toBe(0)
      expect(errors[0]).toMatch(/could not be priced/)
    })

    it('prices a grey 3D print at the DB tier price with no premium/paint-kit', () => {
      const customMap = new Map([['3d-print-m1', 25]])
      const { cents, errors } = computeLineItemCents(
        { productId: '3d-print-m1', quantity: 1, clientUnitPriceDollars: 1 },
        new Map(),
        customMap
      )
      expect(errors).toEqual([])
      expect(cents).toBe(2500) // $25.00 from the DB tier price
    })

    it('applies the paint-kit add-on for grey mode', () => {
      const customMap = new Map([['3d-print-m1', 25]])
      const { cents } = computeLineItemCents(
        { productId: '3d-print-m1', quantity: 1, metadata: { include_paint_kit: true } },
        new Map(),
        customMap
      )
      expect(cents).toBe(2500 + 1500) // $25 base + $15 paint kit
    })

    it('applies the color4 30% premium (ceil, minus a cent) and drops the paint kit even if requested', () => {
      const customMap = new Map([['3d-print-m1', 25]])
      const { cents } = computeLineItemCents(
        { productId: '3d-print-m1', quantity: 1, metadata: { color_mode: 'color4', include_paint_kit: true } },
        new Map(),
        customMap
      )
      // Math.ceil(25 * 1.3) - 0.01 = 33 - 0.01 = $32.99 — mirrors
      // backend/routes/3d-models.ts POST /:id/order exactly. Paint kit only
      // applies to grey mode, so it's NOT added here even though requested.
      expect(cents).toBe(3299)
    })

    it('rejects a 3d-print id that could not be resolved (model not found / not ready)', () => {
      const { cents, errors } = computeLineItemCents(
        { productId: '3d-print-does-not-exist', quantity: 1, clientUnitPriceDollars: 500 },
        new Map(),
        new Map()
      )
      expect(cents).toBe(0)
      expect(errors[0]).toMatch(/not found, not ready, or could not be priced/)
    })
  })
})

describe('computeSubtotalCents — "2 for $25" bundle (GAP 4, mirrors CartContext.calculateTotal)', () => {
  // A bundle-eligible product's own catalog price is irrelevant to the base
  // charge (see order-pricing.ts comment) — every case here uses a
  // deliberately weird price ($9.00) to prove that.
  const eligibleMap = new Map([[PRODUCT_A, 9], [PRODUCT_B, 9]])
  // `ids` = the products rows the DB flags for the deal (deps.fetchBundleEligibleIds).
  const subtotal = (
    items: Parameters<typeof computeSubtotalCents>[0],
    prices: Map<string, number>,
    ids: string[] = [PRODUCT_A, 'not-a-real-id']
  ) => computeSubtotalCents(items, prices, new Map(), new Map(), new Set(), new Set(ids))

  it('charges nothing extra for zero eligible items — a plain non-eligible cart prices as before', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2 }],
      new Map([[PRODUCT_A, 20]]),
      []
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(4000)
  })

  it('charges a single eligible item the full $25, same as CartContext', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 1 }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500)
  })

  it('charges exactly $25 for 2 eligible units', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2 }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500)
  })

  it('charges one bundle plus one full-price leftover for 3 eligible units', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 3 }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500 + 2500)
  })

  it('charges two full bundles for 4 eligible units', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 4 }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(5000)
  })

  it('pools eligible quantity ACROSS separate cart lines, not per line', () => {
    // 1 + 1 across two different products = 2 pooled units = one $25 bundle,
    // not two separate $25 singles ($50). This is the exact bug GAP 4 closes.
    const { subtotalCents, errors } = subtotal(
      [
        { productId: PRODUCT_A, quantity: 1 },
        { productId: PRODUCT_B, quantity: 1 }
      ],
      eligibleMap,
      [PRODUCT_A, PRODUCT_B]
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500)
  })

  it('prices a mixed cart: bundle-eligible items pooled, non-eligible items priced normally', () => {
    const map = new Map([[PRODUCT_A, 9], [PRODUCT_B, 40]])
    const { subtotalCents, errors } = subtotal(
      [
        { productId: PRODUCT_A, quantity: 3 }, // pooled: $50
        { productId: PRODUCT_B, quantity: 1 } // normal: $40.00
      ],
      map
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(5000 + 4000)
  })

  it('still applies plus-size/tier/add-on extras per unit on top of the pooled bundle base', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2, selectedSize: '2XL', selectedTier: 'premium' }],
      eligibleMap
    )
    expect(errors).toEqual([])
    // Base: 2 units = one $25 bundle. Extras: (plus-size $2.50 + tier $5.00) * 2 units.
    expect(subtotalCents).toBe(2500 + (250 + 500) * 2)
  })

  it('does NOT stack the youth discount on top of the flat 2-for-$25 bundle price', () => {
    // The bundle IS the discount — it ignores the product's own price entirely
    // — so a second $3 markdown would sell a bundled youth tee at $9.50.
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2, selectedSize: 'YM' }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500)
  })

  it('still applies the plus-size UPCHARGE inside a bundle (a 3XL really does cost more)', () => {
    const { subtotalCents } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2, selectedSize: '3XL' }],
      eligibleMap
    )
    expect(subtotalCents).toBe(2500 + 250 * 2)
  })

  it('errors on a bundle-eligible id that does not resolve to a real catalog product', () => {
    const { errors } = subtotal(
      [{ productId: 'not-a-real-id', quantity: 2 }],
      new Map()
    )
    expect(errors[0]).toMatch(/Unrecognized product id/)
  })

  it('errors on a bundle-eligible UUID missing from the price map, same as a normal item', () => {
    const { errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2 }],
      new Map() // PRODUCT_A not in the map
    )
    expect(errors[0]).toMatch(/not found/)
  })

  it('is eligible when the DB row flags it, whatever the cart item carries', () => {
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_A, quantity: 2 }],
      eligibleMap
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(2500)
  })

  it('IGNORES a forged flag on the cart item: the DB row is the only judge', () => {
    // Probe B 2026-10-12: 2 hoodies ($40, DB flag null) with the flag in the body bought for $25.
    const { subtotalCents, errors } = subtotal(
      [{ productId: PRODUCT_B, quantity: 2, isThreeForTwentyFive: true, metadata: { isThreeForTwentyFive: true } } as any],
      new Map([[PRODUCT_B, 40]]),
      [] // DB flags nothing
    )
    expect(errors).toEqual([])
    expect(subtotalCents).toBe(8000)
  })
})

describe('resolveShipping', () => {
  it('forces pickup to $0 even if the client claims a nonzero fee', () => {
    const result = resolveShipping({ type: 'pickup', clientAmountCents: 999, productSubtotalCents: 100 })
    expect(result.shippingCents).toBe(0)
  })

  it('rejects a spoofed $0 local-delivery fee', () => {
    const result = resolveShipping({ type: 'delivery', clientAmountCents: 0, productSubtotalCents: 100 })
    expect(result.error).toMatch(/Local delivery fee must be/)
  })

  it('accepts a local-delivery fee matching a known tier', () => {
    const result = resolveShipping({ type: 'delivery', clientAmountCents: 1000, productSubtotalCents: 100 })
    expect(result.error).toBeUndefined()
    expect(result.shippingCents).toBe(1000)
  })

  it('allows $0 standard shipping once the free-shipping threshold is met', () => {
    const result = resolveShipping({ type: 'shipping', clientAmountCents: 0, productSubtotalCents: 6000 })
    expect(result.error).toBeUndefined()
    expect(result.shippingCents).toBe(0)
  })

  it('allows free shipping regardless of a stale/tampered clientAmountCents once the threshold is met', () => {
    // Strictly more authoritative than before: the OLD code trusted a
    // client-sent 0 to grant free shipping and fell through to the bounds
    // check on anything else. The server-computed subtotal decides now.
    const result = resolveShipping({ type: 'shipping', clientAmountCents: 12345, productSubtotalCents: 6000 })
    expect(result.error).toBeUndefined()
    expect(result.shippingCents).toBe(0)
  })

  describe('signed carrier shipping quotes (Watchtower task 188ead33 GAP 2)', () => {
    const destinationZip = '30153'
    const cartWeightLb = 2

    function validToken(amountCents = 1299) {
      return signShippingQuote({ amountCents, carrier: 'USPS', service: 'Ground Advantage', weightLb: cartWeightLb, destinationZip })
    }

    it('charges the AMOUNT INSIDE A VALID TOKEN, ignoring whatever the client sent', () => {
      const result = resolveShipping({
        type: 'shipping',
        clientAmountCents: 1, // client lowballs — irrelevant, the token wins
        productSubtotalCents: 1000,
        shippingQuoteToken: validToken(1299),
        cartWeightLb,
        destinationZip
      })
      expect(result.error).toBeUndefined()
      expect(result.shippingCents).toBe(1299)
    })

    it('rejects standard shipping with no quote token instead of falling back to a bounds check', () => {
      const result = resolveShipping({ type: 'shipping', clientAmountCents: 1299, productSubtotalCents: 1000, cartWeightLb, destinationZip })
      expect(result.error).toMatch(/reselect a shipping option/i)
      expect(result.shippingCents).toBe(0)
    })

    it('THE DELIVERABLE: rejects a token whose amount was tampered with after signing', () => {
      const token = validToken(1299)
      const [payload, signature] = token.split('.')
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      // Attacker edits the amount down to a penny and re-encodes the payload,
      // but keeps the OLD signature — it no longer matches.
      const tamperedPayload = Buffer.from(JSON.stringify({ ...claims, amountCents: 1 }), 'utf8').toString('base64url')
      const tamperedToken = `${tamperedPayload}.${signature}`

      const result = resolveShipping({
        type: 'shipping',
        clientAmountCents: 1,
        productSubtotalCents: 1000,
        shippingQuoteToken: tamperedToken,
        cartWeightLb,
        destinationZip
      })
      expect(result.error).toMatch(/signature invalid/i)
      expect(result.shippingCents).toBe(0) // rejected quote charges nothing — checkout must 400, never undercharge
    })

    it('rejects a quote reused against a materially heavier cart than it was minted for', () => {
      const token = signShippingQuote({ amountCents: 500, carrier: 'USPS', service: 'Ground', weightLb: 0.5, destinationZip })
      const result = resolveShipping({
        type: 'shipping', clientAmountCents: 500, productSubtotalCents: 1000,
        shippingQuoteToken: token, cartWeightLb: 20, destinationZip
      })
      expect(result.error).toMatch(/does not match the current cart/i)
    })

    it('rejects an expired quote', () => {
      const token = signShippingQuote({ amountCents: 500, carrier: 'USPS', service: 'Ground', weightLb: cartWeightLb, destinationZip }, -1)
      const result = resolveShipping({
        type: 'shipping', clientAmountCents: 500, productSubtotalCents: 1000,
        shippingQuoteToken: token, cartWeightLb, destinationZip
      })
      expect(result.error).toMatch(/expired/i)
    })

    it('no longer caps a legitimate high shipping quote at $60 — the old sanity band is gone', () => {
      const result = resolveShipping({
        type: 'shipping', clientAmountCents: 8500, productSubtotalCents: 1000,
        shippingQuoteToken: validToken(8500), cartWeightLb, destinationZip
      })
      expect(result.error).toBeUndefined()
      expect(result.shippingCents).toBe(8500) // $85 — would have hard-failed under the old $60 cap
    })
  })

  it('adds the fixed rush fee for pickup/delivery and ignores a client rush claim on standard shipping', () => {
    const pickupRush = resolveShipping({ type: 'pickup', clientAmountCents: 0, rush: true, productSubtotalCents: 100 })
    expect(pickupRush.shippingCents).toBe(799)

    const standardRush = resolveShipping({ type: 'shipping', clientAmountCents: 700, rush: true, productSubtotalCents: 100 })
    expect(standardRush.rushFeeCents).toBe(0) // not rush-eligible per business rule
  })
})

describe('computeTaxCents', () => {
  it('varies by shipping state', () => {
    expect(computeTaxCents(10000, 'CA').taxCents).toBe(725) // 7.25%
    expect(computeTaxCents(10000, 'OR').taxCents).toBe(0) // Oregon has no sales tax
    expect(computeTaxCents(10000, 'TX').taxCents).toBe(625) // 6.25%
  })

  it('defaults to 0 for an unknown or missing state', () => {
    expect(computeTaxCents(10000, undefined).taxCents).toBe(0)
    expect(computeTaxCents(10000, 'ZZ').taxCents).toBe(0)
  })
})

describe('computeDiscountFromCoupon', () => {
  const baseCoupon: PricingDiscountCodeRow = {
    id: 'coupon-1',
    code: 'SAVE10',
    type: 'percentage',
    value: 10,
    is_active: true,
    expires_at: null,
    max_uses: null,
    current_uses: null,
    min_order_amount: null,
    max_discount_amount: null,
    per_user_limit: null
  }

  it('computes a percentage discount and never trusts a client-supplied number', () => {
    const result = computeDiscountFromCoupon(baseCoupon, 6000, 0)
    expect(result.discountCents).toBe(600)
  })

  it('caps a percentage discount at max_discount_amount', () => {
    const result = computeDiscountFromCoupon({ ...baseCoupon, value: 50, max_discount_amount: 5 }, 6000, 0)
    expect(result.discountCents).toBe(500)
  })

  it('rejects an expired coupon', () => {
    const result = computeDiscountFromCoupon({ ...baseCoupon, expires_at: '2020-01-01' }, 6000, 0)
    expect(result.discountCents).toBe(0)
    expect(result.error).toMatch(/expired/)
  })

  it('SPOOKY20 (live row 769835fc) takes 20% off a 2-for-$25 cart until Oct 31 11:59pm ET, nothing after', () => {
    const spooky = { ...baseCoupon, code: 'SPOOKY20', value: 20, expires_at: '2026-11-01T03:59:00Z' }
    const { subtotalCents } = computeSubtotalCents(
      [{ productId: PRODUCT_A, quantity: 2 }],
      new Map([[PRODUCT_A, 9]]),
      new Map(),
      new Map(),
      new Set(),
      new Set([PRODUCT_A])
    )
    expect(subtotalCents).toBe(2500)
    expect(computeDiscountFromCoupon(spooky, subtotalCents, 0, new Date('2026-11-01T03:58:00Z')).discountCents).toBe(500)
    const after = computeDiscountFromCoupon(spooky, subtotalCents, 0, new Date('2026-11-01T04:00:00Z'))
    expect(after.discountCents).toBe(0)
    expect(after.error).toMatch(/expired/)
  })

  it('rejects a coupon below its minimum order amount', () => {
    const result = computeDiscountFromCoupon({ ...baseCoupon, min_order_amount: 100 }, 5000, 0)
    expect(result.error).toMatch(/Minimum order amount/)
  })

  it('rejects when the per-user limit is already reached', () => {
    const result = computeDiscountFromCoupon({ ...baseCoupon, per_user_limit: 1 }, 6000, 1)
    expect(result.error).toMatch(/already used/)
  })

  it('flags free_shipping coupons without a cash discount', () => {
    const result = computeDiscountFromCoupon({ ...baseCoupon, type: 'free_shipping', value: 0 }, 6000, 0)
    expect(result.discountCents).toBe(0)
    expect(result.freeShipping).toBe(true)
  })

  it('treats an invalid/unknown code as no discount', () => {
    const result = computeDiscountFromCoupon(null, 6000, 0)
    expect(result.discountCents).toBe(0)
    expect(result.error).toMatch(/Invalid coupon/)
  })
})

describe('evaluateCheckoutAmount', () => {
  it('rejects a tampered low amount ($1 for a $500 cart)', () => {
    const result = evaluateCheckoutAmount(100, 50000)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/expected \$500\.00/)
    expect(result.error).toMatch(/got \$1\.00/)
  })

  it('accepts an honest amount within the 1-cent rounding tolerance', () => {
    expect(evaluateCheckoutAmount(5835, 5835).ok).toBe(true)
    expect(evaluateCheckoutAmount(5834, 5835).ok).toBe(true) // 1 cent of rounding slack
  })

  it('rejects anything more than 1 cent off', () => {
    expect(evaluateCheckoutAmount(5833, 5835).ok).toBe(false)
  })
})

describe('calculateOrderPricing (end-to-end, injected deps)', () => {
  describe('SPOOKY20 takes 20% off Halloween designs only (David 2026-10-16)', () => {
    const SPOOKY20: PricingDiscountCodeRow = {
      id: 'coupon-spooky', code: 'SPOOKY20', type: 'percentage', value: 20, is_active: true,
      expires_at: null, max_uses: null, current_uses: null, min_order_amount: null,
      max_discount_amount: null, per_user_limit: null
    }
    // PRODUCT_A is the Halloween design, PRODUCT_B the Folgers racing tee.
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 25], [PRODUCT_B, 25]]),
      fetchDiscountCode: async code => (code === 'SPOOKY20' ? SPOOKY20 : null),
      fetchOfferThemedIds: async (ids, theme) => new Set(theme === 'halloween' ? ids.filter(id => id === PRODUCT_A) : []),
      // 2-for-$25 eligibility comes from the products row, never the cart.
      fetchBundleEligibleIds: async ids => new Set(bundleRows.filter(id => ids.includes(id)))
    })
    let bundleRows: string[] = []
    const price = (items: any[]) =>
      calculateOrderPricing({ items, shipping: { type: 'pickup', clientAmountCents: 0 }, couponCode: 'SPOOKY20', userId: null }, deps)

    it('a mixed cart only gets 20% off the Halloween line', async () => {
      const r = await price([{ productId: PRODUCT_A, quantity: 1 }, { productId: PRODUCT_B, quantity: 1 }])
      expect(r.productSubtotalCents).toBe(5000)
      expect(r.couponDiscountCents).toBe(500)
      expect(r.couponError).toBeUndefined()
    })

    it('a cart with no Halloween design gets nothing, and says why', async () => {
      const r = await price([{ productId: PRODUCT_B, quantity: 1, selectedSize: '4XL' }])
      expect(r.couponDiscountCents).toBe(0)
      expect(r.couponError).toMatch(/Halloween designs/)
    })

    it('splits a 2-for-$25 bundle evenly per unit', async () => {
      bundleRows = [PRODUCT_A, PRODUCT_B]
      try {
        const r = await price([{ productId: PRODUCT_A, quantity: 1 }, { productId: PRODUCT_B, quantity: 1 }])
        expect(r.productSubtotalCents).toBe(2500)
        expect(r.couponDiscountCents).toBe(250) // 20% of the Halloween tee's $12.50 half
      } finally {
        bundleRows = []
      }
    })

    it('a plain code still covers the whole order', async () => {
      const plain = makeFakeDeps({
        fetchProductPrices: async () => new Map([[PRODUCT_A, 25], [PRODUCT_B, 25]]),
        fetchDiscountCode: async () => ({ ...SPOOKY20, code: 'SAVE20' })
      })
      const r = await calculateOrderPricing(
        { items: [{ productId: PRODUCT_A, quantity: 1 }, { productId: PRODUCT_B, quantity: 1 }], shipping: { type: 'pickup', clientAmountCents: 0 }, couponCode: 'SAVE20', userId: null },
        plain
      )
      expect(r.couponDiscountCents).toBe(1000)
    })
  })

  it('prices a legitimate cart correctly end-to-end', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () =>
        new Map([
          [PRODUCT_A, 25], // $25.00
          [PRODUCT_B, 10] // $10.00
        ]),
      fetchDiscountCode: async code =>
        code === 'SAVE10'
          ? {
              id: 'coupon-1',
              code: 'SAVE10',
              type: 'percentage',
              value: 10,
              is_active: true,
              expires_at: null,
              max_uses: null,
              current_uses: null,
              min_order_amount: null,
              max_discount_amount: null,
              per_user_limit: null
            }
          : null
    })

    const result = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 2 }, // $50.00
          { productId: PRODUCT_B, quantity: 1 } // $10.00
        ],
        shippingAddress: { state: 'CA' },
        shipping: { type: 'shipping', clientAmountCents: 0 }, // subtotal clears free-shipping threshold
        couponCode: 'SAVE10',
        userId: null
      },
      deps
    )

    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(6000)
    expect(result.discountCents).toBe(600)
    expect(result.shippingCents).toBe(0)
    expect(result.taxCents).toBe(435) // 7.25% of the $60 pre-discount subtotal
    expect(result.taxRate).toBeCloseTo(0.0725)
    expect(result.totalCents).toBe(5835)

    // An honest client whose own math landed on the same total sails through.
    expect(evaluateCheckoutAmount(5835, result.totalCents).ok).toBe(true)
  })

  it('rejects a tampered low `amount` for a real cart (the reported exploit)', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 500]]) // $500.00 item
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' }, // 0% tax, keeps the math simple
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )

    expect(result.errors).toEqual([])
    expect(result.totalCents).toBe(50000) // $500.00, from the DB — not the client

    // Buyer submits amount: 100 ($1.00) — the exact scenario from the audit.
    const check = evaluateCheckoutAmount(100, result.totalCents)
    expect(check.ok).toBe(false)
    expect(check.error).toMatch(/\$500\.00/)
  })

  it('ignores a client-claimed discount for an invalid coupon code', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      fetchDiscountCode: async () => null // no such coupon on the server
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        couponCode: 'TOTALLY-MADE-UP',
        userId: null
      },
      deps
    )

    expect(result.discountCents).toBe(0)
    expect(result.couponError).toMatch(/Invalid coupon/)
    expect(result.totalCents).toBe(10000) // full $100, no discount applied
  })

  it('caps ITC store credit to the real wallet balance and ignores guest requests', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      fetchWalletItcBalance: async () => 500 // real balance: 500 ITC = $5.00
    })

    const authed = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: 'user-1',
        itcCreditRequested: 999999 // claims far more than the real balance
      },
      deps
    )
    expect(authed.itcCreditApplied).toBe(500) // capped to the real balance, not the claim
    expect(authed.totalCents).toBe(10000 - 500)

    const guest = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null, // unauthenticated
        itcCreditRequested: 999999
      },
      deps
    )
    expect(guest.itcCreditApplied).toBe(0)
    expect(guest.totalCents).toBe(10000)
  })

  it('surfaces pricing errors for unrecognized products instead of silently trusting the client', async () => {
    const deps = makeFakeDeps({ fetchProductPrices: async () => new Map() })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: 'not-a-real-id', quantity: 1, clientUnitPriceDollars: 500 }],
        shipping: { type: 'shipping', clientAmountCents: 700 },
        userId: null
      },
      deps
    )

    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors[0]).toMatch(/Unrecognized product id/)
  })
})

// Watchtower task 0af32316 — wholesale tiered pricing must be server-
// authoritative, same precedent as the checkout hardening above: the tier is
// resolved from fetchWholesaleTier (a stand-in for the real user_profiles
// lookup), never a client-supplied tier or role.
describe('wholesale tier discount', () => {
  it('applies the tier discount rate to the product subtotal for an approved wholesale account', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]), // $100
      fetchWholesaleTier: async () => 'gold' // 35% off, see WHOLESALE_TIER_DISCOUNT_RATES
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' }, // 0% tax
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: 'wholesale-user-1'
      },
      deps
    )

    expect(result.wholesaleTier).toBe('gold')
    expect(result.wholesaleDiscountCents).toBe(3500) // 35% of $100.00
    expect(result.discountCents).toBe(3500)
    expect(result.totalCents).toBe(6500) // $65.00
  })

  it('never resolves a wholesale tier for a guest, no matter what the client claims', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      // If this were ever called for a guest, the test should fail loudly —
      // fetchWholesaleTier must only be reachable via a real userId.
      fetchWholesaleTier: async () => 'platinum'
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null // guest
      },
      deps
    )

    expect(result.wholesaleTier).toBeNull()
    expect(result.wholesaleDiscountCents).toBe(0)
    expect(result.totalCents).toBe(10000) // full $100, no discount
  })

  it('stacks a coupon and a wholesale discount but caps the combined total at the subtotal', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      fetchWholesaleTier: async () => 'platinum', // 45% off = $45
      fetchDiscountCode: async () => ({
        id: 'coupon-1',
        code: 'HUGE',
        type: 'percentage',
        value: 90, // 90% off = $90 — combined with wholesale this would exceed the subtotal
        is_active: true,
        expires_at: null,
        max_uses: null,
        current_uses: null,
        min_order_amount: null,
        max_discount_amount: null,
        per_user_limit: null
      } as PricingDiscountCodeRow)
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        couponCode: 'HUGE',
        userId: 'wholesale-user-1'
      },
      deps
    )

    expect(result.couponDiscountCents).toBe(9000)
    expect(result.wholesaleDiscountCents).toBe(4500)
    expect(result.discountCents).toBe(10000) // capped to the $100 subtotal, not $135
    expect(result.totalCents).toBe(0)
  })

  it('does not discount a wholesale-role user whose application is still pending', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      // fetchWholesaleTier's real implementation returns null unless
      // wholesale_status === 'approved' — a pending applicant gets no
      // discount, which this fake stands in for.
      fetchWholesaleTier: async () => null
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: 'pending-applicant-1'
      },
      deps
    )

    expect(result.wholesaleTier).toBeNull()
    expect(result.totalCents).toBe(10000)
  })
})

// Task 7bb63cbd: blank tees sell at cost plus 15%, and a creator is paid from the full
// price, so a tier on either sold them at a loss.
describe('what a wholesale tier does not come off', () => {
  const BLANK = '33333333-3333-3333-3333-333333333333'
  const CREATOR = '44444444-4444-4444-4444-444444444444'
  const asked: string[][] = []
  const deps = (tier: 'bronze' | 'silver' | 'gold' | 'platinum' | null) => makeFakeDeps({
    fetchProductPrices: async () => new Map([[PRODUCT_A, 25], [PRODUCT_B, 24.99], [BLANK, 3.29], [CREATOR, 24.99]]),
    fetchBlankPricing: async () => new Map([[BLANK, BLANK_PRICING]]),
    fetchBundleEligibleIds: async () => new Set([PRODUCT_B]),
    fetchNoWholesaleTierIds: async ids => { asked.push(ids); return new Set([BLANK, CREATOR].filter(id => ids.includes(id))) },
    fetchWholesaleTier: async () => tier
  })
  const price = (tier: 'bronze' | 'silver' | 'gold' | 'platinum' | null, items: any[]) => calculateOrderPricing(
    { items, shippingAddress: { state: 'OR' }, shipping: { type: 'pickup', clientAmountCents: 0 }, userId: 'wholesale-user-1' },
    deps(tier)
  )

  it('a blank tee and a creator shirt on their own get nothing off, at every tier', async () => {
    for (const tier of ['bronze', 'silver', 'gold', 'platinum'] as const) {
      const blank = await price(tier, [{ productId: BLANK, quantity: 10, selectedSize: 'L', selectedColor: 'Black' }])
      expect([blank.wholesaleDiscountCents, blank.totalCents]).toEqual([0, 3290])
      const creator = await price(tier, [{ productId: CREATOR, quantity: 1 }])
      expect([creator.wholesaleDiscountCents, creator.totalCents]).toEqual([0, 2499])
    }
  })

  it('in a mixed cart the tier comes off everything else', async () => {
    const result = await price('silver', [
      { productId: PRODUCT_A, quantity: 2, selectedSize: '2XL' }, // (25 + 2.50) x 2 = 55.00
      { productId: PRODUCT_B, quantity: 2 }, // 2 for $25
      { productId: BLANK, quantity: 3, selectedSize: '2XL', selectedColor: 'White' }, // 5.92 x 3 = 17.76
      { productId: CREATOR, quantity: 1 } // 24.99
    ])
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(5500 + 2500 + 1776 + 2499)
    expect(result.wholesaleDiscountCents).toBe(1375) // 25% of 55.00, not of 122.75
  })

  it('a pair of 2 for $25 shirts stays $25, and one on its own gets the tier', async () => {
    const off = async (tier: 'silver' | 'platinum', quantity: number, selectedSize?: string) => {
      const r = await price(tier, [{ productId: PRODUCT_B, quantity, selectedSize }])
      return [r.productSubtotalCents, r.wholesaleDiscountCents]
    }
    expect(await off('silver', 1)).toEqual([2500, 625])
    expect(await off('silver', 2)).toEqual([2500, 0])
    expect(await off('silver', 3)).toEqual([5000, 625])
    expect(await off('silver', 4)).toEqual([5000, 0])
    expect(await off('silver', 2, '2XL')).toEqual([3000, 125]) // 25% of the two $2.50 extras
    // The pair must never cost more than two singles, or nobody should take it.
    expect(2500).toBeLessThan(2 * (2500 - (await off('platinum', 1))[1]))
  })

  it('reads the database for an approved buyer only', async () => {
    asked.length = 0
    await price(null, [{ productId: BLANK, quantity: 1, selectedSize: 'L' }])
    expect(asked).toEqual([])
    await price('bronze', [{ productId: PRODUCT_A, quantity: 1 }])
    expect(asked).toEqual([[PRODUCT_A]])
  })
})

// Watchtower task 188ead33 — end-to-end proof that the checkout orchestrator
// actually wires the signed shipping quote and the custom-item price
// resolver through, not just the unit-level pure functions above.
describe('calculateOrderPricing — GAP 1 + GAP 2 end-to-end', () => {
  it('prices a cart with a real product AND an imagination sheet, and charges the signed shipping quote — never any client-declared number', async () => {
    const zip = '30153'
    const token = signShippingQuote({ amountCents: 999, carrier: 'USPS', service: 'Ground Advantage', weightLb: 1, destinationZip: zip })
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 20]]), // $20
      fetchCustomItemPrices: async () => new Map([['imagination-sheet-s1', 9.5]]) // $9.50
    })

    const result = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 1, clientUnitPriceDollars: 20, weight: 0.5 },
          { productId: 'imagination-sheet-s1', quantity: 1, clientUnitPriceDollars: 0.01, weight: 0.5 } // client lowballs its own custom item
        ],
        shippingAddress: { state: 'OR', postalCode: zip }, // 0% tax, keeps the math simple
        shipping: { type: 'shipping', clientAmountCents: 1, shippingQuoteToken: token }, // client also lowballs shipping
        userId: null
      },
      deps
    )

    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(2000 + 950) // real DB price + real sheet price, not the client's pennies
    expect(result.shippingCents).toBe(999) // from the signed token, not clientAmountCents: 1
    expect(result.totalCents).toBe(2000 + 950 + 999)
  })

  it('400s (via a non-empty errors array) when the shipping quote token is missing for standard carrier shipping', async () => {
    const deps = makeFakeDeps({ fetchProductPrices: async () => new Map([[PRODUCT_A, 20]]) })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR', postalCode: '30153' },
        shipping: { type: 'shipping', clientAmountCents: 999 }, // no shippingQuoteToken
        userId: null
      },
      deps
    )

    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors[0]).toMatch(/reselect a shipping option/i)
  })

  it('honors whatever deps.calculateTax returns (proves the Stripe Tax seam is wired, without calling Stripe)', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]),
      calculateTax: async () => ({ taxCents: 777, rate: 0.0777, source: 'stripe_tax' as const })
    })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'CA' }, // would be 725 via the state table — proves the override, not the table, won
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )

    expect(result.taxCents).toBe(777)
    expect(result.taxSource).toBe('stripe_tax')
    expect(result.totalCents).toBe(10000 + 777)
  })

  it('defaults to the state-rate table (taxSource state_table) when Stripe Tax is not enabled', async () => {
    const deps = makeFakeDeps({ fetchProductPrices: async () => new Map([[PRODUCT_A, 100]]) })

    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'CA' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )

    expect(result.taxSource).toBe('state_table')
    expect(result.taxCents).toBe(725)
  })
})

describe('calculateOrderPricing — "2 for $25" bundle end-to-end (GAP 4, Watchtower row 54405e88)', () => {
  // Before this, calculateOrderPricing had NO bundle logic at all — a
  // bundle-eligible cart was charged full price at checkout regardless of
  // what CartContext.tsx advertised. These prove the server total now
  // matches what the cart itself would compute for the same cart, for the
  // full 1/2/3/4-eligible + mixed matrix.
  const deps = makeFakeDeps({
    fetchProductPrices: async () => new Map([[PRODUCT_A, 9], [PRODUCT_B, 40]]),
    // The DB flags only PRODUCT_A for the deal.
    fetchBundleEligibleIds: async () => new Set([PRODUCT_A])
  })

  it('1 eligible tee: full $25, matches CartContext', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 1 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(2500)
  })

  it('2 eligible tees: one bundle, $25 total', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 2 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(2500)
  })

  it('3 eligible tees: one bundle + one full-price single, $50 total', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 3 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(5000)
  })

  it('4 eligible tees: two bundles, $50 total', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 4 }],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(5000)
  })

  it('mixed cart: 2 eligible tees bundled ($25) + 1 non-eligible item at its real catalog price ($40)', async () => {
    const result = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 2 },
          { productId: PRODUCT_B, quantity: 1 }
        ],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(2500 + 4000)
    expect(result.totalCents).toBe(6500)
  })

  it('the anti-tampering gate still catches a client total that ignores the bundle discount', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_A, quantity: 2 }],
        shippingAddress: { state: 'OR' }, // 0% tax, keeps the math simple
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.totalCents).toBe(2500)

    // Client naively sent 2 * $9.00 = $18.00, ignoring the $25 bundle floor —
    // still rejected by evaluateCheckoutAmount even though it's LESS than
    // the server total, same posture as any other mismatch.
    const check = evaluateCheckoutAmount(1800, result.totalCents)
    expect(check.ok).toBe(false)
  })

  it('forged flag in the body: 2 non-eligible items price at full catalog price', async () => {
    const result = await calculateOrderPricing(
      {
        items: [{ productId: PRODUCT_B, quantity: 2, isThreeForTwentyFive: true, metadata: { isThreeForTwentyFive: true } } as any],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(8000)
  })

  it('parity with CartContext/Checkout: 2 eligible + 1 ineligible = $25 + ineligible price', async () => {
    const result = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 2 },
          { productId: PRODUCT_B, quantity: 1 }
        ],
        shippingAddress: { state: 'OR' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.productSubtotalCents).toBe(2500 + 4000)
  })
})

// ---------------------------------------------------------------------------
// Catalog METAL PRINTS (David 2026-09-02): a UUID product whose row is
// metal-art is priced by the PANEL SIZE the customer picked, from the same
// locked table the storefront picker uses (4x6 $8.95 / 8x10 $16.95) — never
// the flat products.price column, which is only the listing's entry price.
// Before this, 4x6 and 8x10 charged the same and the column ($25 from the
// Etsy anchor) was what got billed.
// ---------------------------------------------------------------------------
describe('calculateOrderPricing — what each line cost (task 4d3f88f6)', () => {
  const eligible = (ids: string[]) => async () => new Set(ids)
  const prices = (rows: [string, number][]) => async () => new Map(rows)

  it('gives each plain line its own cents, in cart order', async () => {
    const pricing = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 2 },
          { productId: PRODUCT_B, quantity: 1, selectedSize: '2XL' }
        ],
        shipping: { type: 'pickup', clientAmountCents: 0 }
      },
      makeFakeDeps({ fetchProductPrices: prices([[PRODUCT_A, 10], [PRODUCT_B, 20]]) })
    )

    expect(pricing.lineCents).toEqual([2000, 2250])
  })

  it.each([
    ['a pair on one line', [2], [2500]],
    ['a pair over two lines', [1, 1], [1250, 1250]],
    ['three over two lines', [1, 2], [1667, 3333]],
    ['three over three lines', [1, 1, 1], [1667, 1666, 1667]],
    ['one alone', [1], [2500]]
  ])('splits the pooled deal exactly: %s', async (_name, quantities, expected) => {
    const ids = quantities.map((_, i) => `${i + 1}`.repeat(8) + '-1111-1111-1111-111111111111')
    const pricing = await calculateOrderPricing(
      {
        items: quantities.map((quantity, i) => ({ productId: ids[i], quantity })),
        shipping: { type: 'pickup', clientAmountCents: 0 }
      },
      makeFakeDeps({
        fetchProductPrices: prices(ids.map(id => [id, 30])),
        fetchBundleEligibleIds: eligible(ids)
      })
    )

    expect(pricing.lineCents).toEqual(expected)
    expect(pricing.lineCents.reduce((sum, cents) => sum + cents, 0)).toBe(pricing.productSubtotalCents)
  })

  it('keeps a bundle line and a plain line apart, extras included', async () => {
    const pricing = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 1, selectedSize: '2XL' },
          { productId: PRODUCT_B, quantity: 1 }
        ],
        shipping: { type: 'pickup', clientAmountCents: 0 }
      },
      makeFakeDeps({
        fetchProductPrices: prices([[PRODUCT_A, 30], [PRODUCT_B, 40]]),
        fetchBundleEligibleIds: eligible([PRODUCT_A])
      })
    )

    expect(pricing.lineCents).toEqual([2750, 4000])
    expect(pricing.productSubtotalCents).toBe(6750)
  })

  it('leaves a line it could not price at nothing, and says so', async () => {
    const pricing = await calculateOrderPricing(
      {
        items: [
          { productId: PRODUCT_A, quantity: 1 },
          { productId: PRODUCT_B, quantity: 1 }
        ],
        shipping: { type: 'pickup', clientAmountCents: 0 }
      },
      makeFakeDeps({ fetchProductPrices: prices([[PRODUCT_A, 10]]) })
    )

    expect(pricing.lineCents).toEqual([1000, 0])
    expect(pricing.errors).toHaveLength(1)
  })
})

describe('calculateOrderPricing — which coupon applied (task 4d3f88f6)', () => {
  const coupon = (over: Partial<PricingDiscountCodeRow> = {}): PricingDiscountCodeRow => ({
    id: 'code-1',
    code: 'SAVE10',
    type: 'percentage',
    value: 10,
    is_active: true,
    expires_at: null,
    max_uses: null,
    current_uses: 0,
    min_order_amount: null,
    max_discount_amount: null,
    per_user_limit: null,
    ...over
  })
  const price = (row: PricingDiscountCodeRow | null, couponCode: string | null = 'SAVE10') =>
    calculateOrderPricing(
      { items: [{ productId: PRODUCT_A, quantity: 1 }], shipping: { type: 'pickup', clientAmountCents: 0 }, couponCode },
      makeFakeDeps({ fetchProductPrices: async () => new Map([[PRODUCT_A, 20]]), fetchDiscountCode: async () => row })
    )

  it('names the code that took money off', async () => {
    expect((await price(coupon())).couponId).toBe('code-1')
  })

  it('names a free-shipping code too, which takes no money off but was used', async () => {
    expect((await price(coupon({ type: 'free_shipping' }))).couponId).toBe('code-1')
  })

  it('names nothing when the code was refused', async () => {
    const pricing = await price(coupon({ max_uses: 1, current_uses: 1 }))
    expect(pricing.couponError).toBeTruthy()
    expect(pricing.couponId).toBeNull()
  })

  it('names nothing when there is no such code, or no code at all', async () => {
    expect((await price(null)).couponId).toBeNull()
    expect((await price(null, null)).couponId).toBeNull()
  })
})

describe('computeLineItemCents — catalog metal prints price by panel size', () => {
  const METAL = '33333333-3333-3333-3333-333333333333'
  const priceMap = new Map([[METAL, 25]]) // the stale $25 column the bug shipped with
  const metalIds = new Set([METAL])

  it('charges the 4x6 price for a 4x6 pick, ignoring the column', () => {
    const { cents, errors } = computeLineItemCents({ productId: METAL, quantity: 1, selectedSize: '4x6' }, priceMap, new Map(), new Map(), metalIds)
    expect(errors).toEqual([])
    expect(cents).toBe(895)
  })

  it('charges the 8x10 price for an 8x10 pick — the two sizes must differ', () => {
    const { cents, errors } = computeLineItemCents({ productId: METAL, quantity: 2, selectedSize: '8x10' }, priceMap, new Map(), new Map(), metalIds)
    expect(errors).toEqual([])
    expect(cents).toBe(2 * 1695)
  })

  it('normalizes the legacy 8x11 label onto the 8x10 panel price', () => {
    const { cents, errors } = computeLineItemCents({ productId: METAL, quantity: 1, selectedSize: '8x11' }, priceMap, new Map(), new Map(), metalIds)
    expect(errors).toEqual([])
    expect(cents).toBe(1695)
  })

  it('rejects a size that is not a metal panel size at all', () => {
    const { cents, errors } = computeLineItemCents({ productId: METAL, quantity: 1, selectedSize: 'XL' }, priceMap, new Map(), new Map(), metalIds)
    expect(cents).toBe(0)
    expect(errors.join(' ')).toMatch(/Unknown metal-art print size "XL"/)
  })

  it('falls back to the column price with a warning when no size was sent (pre-existing cart line)', () => {
    const { cents, errors, warnings } = computeLineItemCents({ productId: METAL, quantity: 1 }, priceMap, new Map(), new Map(), metalIds)
    expect(errors).toEqual([])
    expect(cents).toBe(2500)
    expect(warnings.join(' ')).toMatch(/no size selected/)
  })

  it('still prices a NON-metal product flat from the column even when a size is sent', () => {
    const { cents, errors } = computeLineItemCents({ productId: PRODUCT_A, quantity: 1, selectedSize: 'M' }, new Map([[PRODUCT_A, 25]]), new Map(), new Map(), metalIds)
    expect(errors).toEqual([])
    expect(cents).toBe(2500)
  })

  it('adds metal add-ons on top of the size price', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: METAL, quantity: 1, selectedSize: '4x6', selectedAddonIds: ['magnet_mount', 'printed_stand'] },
      priceMap, new Map(), new Map(), metalIds
    )
    expect(errors).toEqual([])
    expect(cents).toBe(895 + 495 + 695)
  })
})

describe('calculateOrderPricing — fetchMetalProductIds wires size pricing end-to-end', () => {
  const METAL = '33333333-3333-3333-3333-333333333333'

  it('bills an 8x10 and a 4x6 of the same listing at their own panel prices', async () => {
    const deps = makeFakeDeps({
      fetchProductPrices: async () => new Map([[METAL, 25]]),
      fetchMetalProductIds: async () => new Set([METAL])
    })
    const result = await calculateOrderPricing(
      {
        items: [
          { productId: METAL, quantity: 1, selectedSize: '8x10' },
          { productId: METAL, quantity: 1, selectedSize: '4x6' }
        ],
        shippingAddress: { state: 'TX' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(1695 + 895)
  })

  it('without the dependency (legacy injected deps) prices flat from the column, as before', async () => {
    const deps = makeFakeDeps({ fetchProductPrices: async () => new Map([[METAL, 25]]) })
    const result = await calculateOrderPricing(
      {
        items: [{ productId: METAL, quantity: 1, selectedSize: '8x10' }],
        shippingAddress: { state: 'TX' },
        shipping: { type: 'pickup', clientAmountCents: 0 },
        userId: null
      },
      deps
    )
    expect(result.errors).toEqual([])
    expect(result.productSubtotalCents).toBe(2500)
  })
})

describe('computeLineItemCents — custom QR counter stand', () => {
  it('charges the stand\'s own price per unit, never the cart\'s copy', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: 'qr-stand-1700000000', quantity: 2, clientUnitPriceDollars: 0.01 },
      new Map()
    )
    expect(errors).toEqual([])
    expect(cents).toBe(2 * 1795)
  })

  it('ignores sizes, tiers and add-ons a tampered cart puts on the line', () => {
    const { cents, errors } = computeLineItemCents(
      { productId: 'qr-stand', quantity: 1, selectedSize: 'YS', selectedTier: 'premium', selectedAddonIds: ['nope'] },
      new Map()
    )
    expect(errors).toEqual([])
    expect(cents).toBe(1795)
  })
})

describe('calculateOrderPricing — Etsy bag coupon (first order, one per customer; task 8cde2a1d)', () => {
  const ETSYBAG: PricingDiscountCodeRow = {
    id: 'coupon-etsy',
    code: 'ETSYBAG',
    type: 'percentage',
    value: 15,
    is_active: true,
    expires_at: null,
    max_uses: null,
    current_uses: 0,
    min_order_amount: 0,
    max_discount_amount: null,
    per_user_limit: 1,
    metadata: { first_order_only: true }
  }
  // One paid guest order on record, placed with ETSYBAG.
  const paidOrders = [{ email: 'buyer@etsy.example', codes: ['ETSYBAG'] }]
  const deps = makeFakeDeps({
    fetchProductPrices: async () => new Map([[PRODUCT_A, 20]]),
    fetchDiscountCode: async code => (code === 'ETSYBAG' ? ETSYBAG : null),
    customerOrderLookups: {
      countPaidOrders: async c => paidOrders.filter(o => o.email === c.email).length,
      countPaidOrdersWithCode: async (c, code) => paidOrders.filter(o => o.email === c.email && o.codes.includes(code)).length
    }
  })
  const cart = {
    items: [{ productId: PRODUCT_A, quantity: 1 }],
    shippingAddress: { state: 'OR' },
    shipping: { type: 'pickup' as const, clientAmountCents: 0 },
    couponCode: 'etsybag',
    userId: null
  }

  it('takes 15% off a first order placed as a guest', async () => {
    const result = await calculateOrderPricing({ ...cart, customerEmail: 'first@time.com' }, deps)
    expect(result.couponError).toBeUndefined()
    expect(result.couponDiscountCents).toBe(300) // 15% of $20
    expect(result.totalCents).toBe(1700)
  })

  it('refuses a second redemption by the same guest email and charges full price', async () => {
    const result = await calculateOrderPricing({ ...cart, customerEmail: 'BUYER@etsy.example' }, deps)
    expect(result.couponError).toMatch(/first order/)
    expect(result.couponDiscountCents).toBe(0)
    expect(result.totalCents).toBe(2000)
  })
})
