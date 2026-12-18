import { blankFromPriceDollars, blankPricingOf } from '../../backend/shared/blank-pricing'
import { BUNDLE_DEAL, isBundleEligible } from '../../backend/shared/promos'
import { takesWholesaleTier, wholesaleDiscountCentsOf } from '../../backend/shared/wholesale'
import { hasPriceRange, isBlankProduct, unitBasePrice } from './product-kind'
import type { Product } from '../types'

/** What one of these costs a wholesale buyer, worked out the way checkout does it. */
export function wholesaleCardPrice(product: Product, rate: number) {
  const blank = isBlankProduct(product)
  // Checkout charges the deal's own price for one of these, not the listed one.
  const bundle = !blank && isBundleEligible(product)
  const regular = blank
    ? blankFromPriceDollars(blankPricingOf(product.metadata)) ?? product.price
    : bundle ? BUNDLE_DEAL.priceCents / 100 : unitBasePrice(product)
  const regularCents = Math.round(regular * 100)
  const off = takesWholesaleTier(product.metadata) ? wholesaleDiscountCentsOf(regularCents, rate) : 0
  return { regularCents, cents: regularCents - off, from: blank || hasPriceRange(product), bundle }
}
