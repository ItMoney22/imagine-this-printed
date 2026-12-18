// Refunding an order from a vendor's own store (task 3b8636bd).
//
// The store checkout is a destination charge with an application fee (routes/vendor-store.ts). Stripe moves the WHOLE
// charge to the vendor's account, then takes ITP's share back out of it as the fee. A refund has to undo both:
//
//   reverse_transfer         takes the whole charge back from the vendor, ITP's share included
//   refund_application_fee   gives ITP's share back to the vendor
//
// On a $57.80 order where ITP's share is $12.80, the vendor gives back $45.00 and ITP covers $12.80. reverse_transfer
// on its own would take $57.80 from a vendor who only kept $45.00. A partial refund takes both in proportion, and the
// refund that completes the order takes whatever is left (docs.stripe.com/connect/destination-charges, 2026-12-17).
//
// The referral cut on an ITP order (services/store-referral.ts) is a separate transfer that reverses itself. Those
// orders carry metadata.store_referral, never metadata.vendor_store, so nothing here touches them.
//
// Dependency-free so the tests and the payouts reader import it plainly.

export const STORE_REFUND_PARAMS = { reverse_transfer: true, refund_application_fee: true } as const

type Split = { totalCents?: number; itpShareCents?: number } | null | undefined

/** What the vendor has given back once refundedCents of the order is refunded. Stripe's own rounding can differ by a cent. */
export function vendorGivesBackCents(split: Split, refundedCents: number): number {
  const total = Number(split?.totalCents) || 0
  if (total <= 0) return 0
  const refunded = Math.min(total, Math.max(0, refundedCents))
  return refunded - Math.round(((Number(split?.itpShareCents) || 0) * refunded) / total)
}

/**
 * Stripe answered "no" and moved nothing. A timeout or a 5xx is not that: the refund may have gone through. Neither is an
 * idempotency error, which means an earlier refund under this key DID go through with a different note or reason.
 */
export function isDefiniteRefusal(err: any): boolean {
  return (err?.statusCode === 400 || err?.statusCode === 402) && err?.type !== 'StripeIdempotencyError'
}

/** Stripe refused because the vendor's balance can't cover the share it has to give back. */
export function isLowBalance(err: any): boolean {
  return /insufficient/i.test(`${err?.code ?? ''} ${err?.message ?? ''}`)
}
