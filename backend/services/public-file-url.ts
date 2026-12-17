/**
 * Addresses for files in the public photo bucket (Watchtower task 8d33af00).
 *
 * Anyone can read a file in imagine-this-printed-main by its plain address, so
 * that is what we hand out and store. A signature on a link there protected
 * nothing and killed the photo the day its storage key was deleted: 1,468
 * stored links on 2026-11-09. Private files are not here: private-files.ts,
 * print-files.ts and model-files.ts keep them in the private bucket and sign.
 */

// The exact spelling Google's own signer writes. The links already stored kept
// it, so the same file always reads as the same address.
const encodeSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

let lastStamp = 0

/** The permanent address of a file in a public bucket. */
export function publicFileUrl(bucket: string, path: string): string {
  return `https://storage.googleapis.com/${bucket}/${path.split('/').map(encodeSegment).join('/')}`
}

/**
 * The same address with a ?v= stamp, for a file saved over an older one at the
 * same path. Google keeps serving the old file at the bare address for up to an
 * hour (measured 2026-12-17); a new stamp gets the new file at once. Not needed
 * when the path itself is new, which is the better choice where it is possible.
 */
export function stampedUrl(url: string): string {
  // Always higher than the last one, so two saves in one millisecond still differ.
  lastStamp = Math.max(Date.now(), lastStamp + 1)
  return `${url}${url.includes('?') ? '&' : '?'}v=${lastStamp}`
}
