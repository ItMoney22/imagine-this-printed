// Which objects leave the public bucket, and what a stored value becomes (task 4c100f9f).
// Pure, so a mistake that would move a live mockup fails a test instead of a product page.

export const PUBLIC_HOST = 'storage.googleapis.com'

/** The move group an object belongs to, or null when it stays public. */
export function groupOf(path) {
  if (path.startsWith('users/inbound/email-attachments/')) return 'email'
  if (path.startsWith('digital-products/')) return 'digital'
  if (path.startsWith('print-ready/')) return 'print-ready'
  if (path.startsWith('users/pet-ornaments/photos/')) return 'uploads'
  if (/^users\/[^/]+\/uploads\//.test(path)) return 'uploads'
  return null
}

/** Object path a stored value points at in the public bucket, or null. */
export function publicPathOf(value, publicBucket) {
  if (typeof value !== 'string') return null
  let u
  try { u = new URL(value) } catch { return null }
  if (u.hostname !== PUBLIC_HOST) return null
  const prefix = `/${publicBucket}/`
  if (!u.pathname.startsWith(prefix)) return null
  try { return decodeURIComponent(u.pathname.slice(prefix.length)) } catch { return null }
}

const isMoved = (value, publicBucket, moved) => {
  const path = publicPathOf(value, publicBucket)
  return path !== null && moved.has(path)
}

/** A gallery or outbox list without the moved files. Order of the rest is kept. */
export function withoutMoved(urls, publicBucket, moved) {
  return (urls || []).filter((u) => !isMoved(u, publicBucket, moved))
}

/** Stored attachments with each moved file's url replaced. `toValue(path)` gives the new value. */
export function rewriteAttachments(attachments, publicBucket, moved, toValue) {
  return (attachments || []).map((a) => {
    const path = publicPathOf(a?.url, publicBucket)
    return path !== null && moved.has(path) ? { ...a, url: toValue(path) } : a
  })
}

/**
 * products.metadata with moved print files rewritten to gs:// references (`toRef`):
 * the column is public on an active product, and readers sign these (task
 * cca4a8a3). Anything else is left alone and is caught by the scan that runs
 * before any delete.
 */
export function rewriteProductMetadata(metadata, publicBucket, moved, toRef) {
  if (!metadata || typeof metadata !== 'object') return metadata
  const next = { ...metadata }
  const results = metadata.print_upscale?.results
  if (Array.isArray(results)) {
    next.print_upscale = {
      ...metadata.print_upscale,
      results: results.map((r) => {
        const path = publicPathOf(r?.to, publicBucket)
        return path !== null && moved.has(path) ? { ...r, to: toRef(path) } : r
      }),
    }
  }
  const artwork = metadata.print_artwork
  if (artwork && typeof artwork === 'object') {
    const swapped = { ...artwork }
    for (const key of ['front_image', 'back_image']) {
      const path = publicPathOf(artwork[key], publicBucket)
      if (path !== null && moved.has(path)) swapped[key] = toRef(path)
    }
    next.print_artwork = swapped
  }
  return next
}

/**
 * Does this value still need the public copy of a file? Looks for the bare object
 * path, because product_assets.path and metadata.gcs_path hold it with no bucket.
 * The private reference that replaced the file does not count.
 */
export function namesPublicFile(value, path, privateBucket) {
  return JSON.stringify(value).split(`gs://${privateBucket}/${path}`).join('').includes(path)
}

/**
 * products.metadata with the links in print_artwork and print_upscale turned into
 * gs:// references (task cca4a8a3). Returns the new metadata and `moves`: the
 * public files that must go private for their reference to mean anything, since
 * a reference to a public file only tells a reader where to look.
 *
 *   press files, anywhere        reference into the private bucket
 *   sources (originals, from)    moved, unless `shared` says something else needs
 *                                the public file: then it keeps its bucket
 *   front_image / back_image in  left alone: readers show these as gallery pictures
 *   the public bucket
 */
export function artworkRefs(metadata, publicBucket, privateBucket, shared) {
  const moves = new Set()
  const pressRef = (value) => {
    const path = publicPathOf(value, privateBucket)
    return path === null ? value : `gs://${privateBucket}/${path}`
  }
  const sourceRef = (value) => {
    const path = publicPathOf(value, publicBucket)
    if (path === null) return pressRef(value)
    if (shared.has(path)) return `gs://${publicBucket}/${path}`
    moves.add(path)
    return `gs://${privateBucket}/${path}`
  }
  const next = { ...metadata }
  const artwork = metadata?.print_artwork
  if (artwork && typeof artwork === 'object') {
    next.print_artwork = { ...artwork }
    for (const key of ['front_image', 'back_image']) {
      if (key in artwork) next.print_artwork[key] = pressRef(artwork[key])
    }
    if (artwork.originals && typeof artwork.originals === 'object') {
      next.print_artwork.originals = Object.fromEntries(
        Object.entries(artwork.originals).map(([key, value]) => [key, sourceRef(value)])
      )
    }
  }
  const results = metadata?.print_upscale?.results
  if (Array.isArray(results)) {
    next.print_upscale = {
      ...metadata.print_upscale,
      results: results.map((r) => ({ ...r, from: sourceRef(r?.from), to: pressRef(r?.to) })),
    }
  }
  return { metadata: next, moves: [...moves] }
}
