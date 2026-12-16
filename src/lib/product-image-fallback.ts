import type { SyntheticEvent } from 'react'

/** ITP's own "no photo" tile (public/catalog/product-image-fallback.svg): the bulb mark on the warm
 *  background. Every product image that is missing or fails to load shows this, never a third-party
 *  stock photo passed off as our product (task 227293bd). */
export const PRODUCT_IMAGE_FALLBACK = '/catalog/product-image-fallback.svg'

/** Older photo links carry a signature from a storage key that was deleted on 2026-11-09, so they answer
 *  403 while the same file is public at its plain address (task b65def66). Points the image at the plain
 *  address and returns true, or returns false when there is no signature left to drop. */
export function retryWithoutSignature(img: HTMLImageElement): boolean {
  const plain = img.src.split('?')[0]
  if (plain === img.src || !plain.startsWith('https://storage.googleapis.com/')) return false
  img.src = plain
  return true
}

/** onError for a product <img>: try the photo without its dead signature, then swap to the ITP tile.
 *  Skips when the tile itself is what failed, so a missing tile cannot loop. */
export function showProductImageFallback(e: SyntheticEvent<HTMLImageElement>) {
  const img = e.currentTarget
  if (img.src.endsWith(PRODUCT_IMAGE_FALLBACK)) return
  if (retryWithoutSignature(img)) return
  img.src = PRODUCT_IMAGE_FALLBACK
}
