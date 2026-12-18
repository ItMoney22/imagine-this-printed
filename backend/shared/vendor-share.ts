// What a vendor earns when a product they submitted sells on ITP (task 0368f0db). The one place the rate is written:
// the credit (services/vendor-share.ts), the vendor dashboard and the payouts page all read it from here.

/** Percent of the price the vendor set. */
export const VENDOR_SHARE_PERCENT = 25

/** Marks these rows in user_product_royalties, which also holds designers' earnings. */
export const VENDOR_SHARE_MODEL = 'vendor_share'

export const vendorShareCents = (saleCents: number): number => Math.round((saleCents * VENDOR_SHARE_PERCENT) / 100)

export const isVendorShare = (royalty: { metadata?: any }): boolean => royalty.metadata?.model === VENDOR_SHARE_MODEL
