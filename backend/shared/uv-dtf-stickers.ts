// UV DTF sticker bundles ITP sells to a vendor site that resells them (first sender: the I AM Network's "print it as
// real stickers" offer, ITW task 2b076e0e, David 2026-12-04: "do you want this printed as a sticker, 1-inch or 1.5?
// They can order 25, 50, 100, 200, 500 bundle.").
//
// One bundle = that many copies of ONE design, at one size, ganged on the 16-inch UV DTF sheet
// (config/imagination-presets.ts uv_dtf) with cut lines, cut to shape, packed and shipped. The vendor sends the art once
// (a transparent PNG at 300 dpi, one sticker's size); the press repeats it.
//
// ITP's price per bundle, about 40% over its estimated cost to make (ITW src/server/iam/sticker-prints.ts carries the
// cost workings and the same table; the two must match to the cent or the prepaid door refuses the order):
//   film + ink 4c a sq in of sheet used (each sticker's square plus a 1/8-inch cut gap), cutting 3c / 4c a sticker,
//   setup $1 an order, pack $1 (up to 100) or $1.50 (200, 500). Estimates, labelled as such until David confirms.

export type StickerSizeKey = '1in' | '1.5in'
export type StickerBundleCount = 25 | 50 | 100 | 200 | 500

export const STICKER_SIZE_KEYS: StickerSizeKey[] = ['1in', '1.5in']
export const STICKER_BUNDLE_COUNTS: StickerBundleCount[] = [25, 50, 100, 200, 500]

export const UV_DTF_STICKER_BUNDLE_CENTS: Record<StickerSizeKey, Record<StickerBundleCount, number>> = {
  '1in': { 25: 600, 50: 850, 100: 1450, 200: 2650, 500: 6000 },
  '1.5in': { 25: 800, 50: 1350, 100: 2350, 200: 4450, 500: 10550 },
}

export const isStickerSizeKey = (v: unknown): v is StickerSizeKey => typeof v === 'string' && (STICKER_SIZE_KEYS as string[]).includes(v)
export const isStickerBundleCount = (v: unknown): v is StickerBundleCount =>
  typeof v === 'number' && (STICKER_BUNDLE_COUNTS as number[]).includes(v)
