import { describe, expect, it } from 'vitest'
import { markupPrice } from './blank-pricing'
import { takesWholesaleTier, wholesaleDiscountCentsOf, WHOLESALE_TIER_DISCOUNT_RATES } from './wholesale'
import { wholesalePricingCalculator } from '../../src/utils/wholesale-pricing'

describe('wholesale tiers', () => {
  it('are 15, 25, 35 and 45 percent, and the pages read the same table', () => {
    expect(WHOLESALE_TIER_DISCOUNT_RATES).toEqual({ bronze: 0.15, silver: 0.25, gold: 0.35, platinum: 0.45 })
    expect(Object.fromEntries(wholesalePricingCalculator.getAllTiers().map(t => [t.id, t.discountPercentage]))).toEqual(WHOLESALE_TIER_DISCOUNT_RATES)
  })

  it('round to the cent like the checkout', () => {
    expect(wholesaleDiscountCentsOf(2499, 0.25)).toBe(625) // 6.2475 -> 18.74 left
    expect(wholesaleDiscountCentsOf(895, 0.25)).toBe(224) // metal 4x6 -> 6.71 left
  })

  it('come off ordinary products, not blanks or a creator\'s own apparel', () => {
    expect(takesWholesaleTier({})).toBe(true)
    expect(takesWholesaleTier(null)).toBe(true)
    expect(takesWholesaleTier({ source: 'toy_creator_promotion', creator_id: 'x' })).toBe(true)
    expect(takesWholesaleTier({ garment: { blank: true } })).toBe(false)
    expect(takesWholesaleTier({ blank_only: true })).toBe(false)
    expect(takesWholesaleTier({ source: 'merch-studio' })).toBe(false)
  })

  it('why blanks are left out: every tier would sell one under cost', () => {
    const cost = 299, price = Math.round(markupPrice(cost / 100, 15) * 100)
    for (const rate of Object.values(WHOLESALE_TIER_DISCOUNT_RATES)) expect(price - wholesaleDiscountCentsOf(price, rate)).toBeLessThan(cost)
  })
})
