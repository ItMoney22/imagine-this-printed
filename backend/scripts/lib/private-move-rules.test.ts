import { describe, expect, it } from 'vitest'
import {
  artworkRefs, groupOf, namesPublicFile, publicPathOf, rewriteAttachments, rewriteProductMetadata, withoutMoved,
} from './private-move-rules.mjs'

const B = 'imagine-this-printed-main'
const G = `https://storage.googleapis.com/${B}`
const PRINT = 'print-ready/p1/art.png'
const moved = new Set([PRINT])

describe('groupOf', () => {
  it('takes the private prefixes', () => {
    expect(groupOf('users/inbound/email-attachments/a-0-report.xml.gz')).toBe('email')
    expect(groupOf('digital-products/abc.png')).toBe('digital')
    expect(groupOf(PRINT)).toBe('print-ready')
    expect(groupOf('users/3e409705/uploads/own-design-1.png')).toBe('uploads')
    expect(groupOf('users/pet-ornaments/photos/abc.png')).toBe('uploads')
  })

  it('leaves live mockups and everything the storefront shows where they are', () => {
    for (const path of [
      'users/3e409705/mockups/etsy_shot_a.png',
      'users/mrs-imagine/mockups/a.png',
      'users/system/mockups/p1-details-1.png',
      'users/pet-ornaments/portraits/abc.png',
      'users/pet-ornaments/geo-v1/k/print-spec.json',
      'users/team-plates/flare-v1/x-press.png',
      'mockups/a/hanger/a.png',
      'design-library/gaming/12.png',
    ]) expect(groupOf(path)).toBeNull()
  })
})

describe('publicPathOf', () => {
  it('reads plain, signed and percent-encoded links', () => {
    expect(publicPathOf(`${G}/${PRINT}`, B)).toBe(PRINT)
    expect(publicPathOf(`${G}/${PRINT}?GoogleAccessId=x&Signature=y`, B)).toBe(PRINT)
    expect(publicPathOf(`${G}/users/a%40b.com/uploads/x.png`, B)).toBe('users/a@b.com/uploads/x.png')
  })

  it('ignores anything that is not the public bucket', () => {
    expect(publicPathOf(`https://storage.googleapis.com/imagine-this-printed-products/${PRINT}`, B)).toBeNull()
    expect(publicPathOf(`gs://imagine-this-printed-products/${PRINT}`, B)).toBeNull()
    expect(publicPathOf('https://example.com/print-ready/p1/art.png', B)).toBeNull()
    expect(publicPathOf(null, B)).toBeNull()
  })
})

describe('withoutMoved', () => {
  it('drops the print file and keeps the gallery order', () => {
    const shot = `${G}/mockups/a/hanger/a.png?Signature=y`
    const card = `${G}/users/system/mockups/p1-details-1.png?Signature=y`
    expect(withoutMoved([`${G}/${PRINT}?Signature=y`, shot, card], B, moved)).toEqual([shot, card])
  })
})

describe('rewriteAttachments', () => {
  it('swaps only the moved file', () => {
    const other = { filename: 'b.png', url: `${G}/users/inbound/email-attachments/b.png?Signature=y` }
    const out = rewriteAttachments([{ filename: 'a.png', url: `${G}/${PRINT}?Signature=y` }, other], B, moved, (p: string) => `gs://private/${p}`)
    expect(out).toEqual([{ filename: 'a.png', url: `gs://private/${PRINT}` }, other])
  })
})

describe('rewriteProductMetadata', () => {
  const toRef = (p: string) => `gs://private/${p}`

  it('gives the upscale record and the artwork a reference', () => {
    const out = rewriteProductMetadata(
      {
        step_flow: { idea: 'kept' },
        print_upscale: { at: 'now', results: [{ from: 'x', to: `${G}/${PRINT}?Signature=y` }, { from: 'y', to: null }] },
        print_artwork: { front_image: `${G}/${PRINT}?Signature=y`, originals: { front_image: 'kept' } },
      },
      B, moved, toRef
    )
    expect(out.print_upscale.results).toEqual([{ from: 'x', to: `gs://private/${PRINT}` }, { from: 'y', to: null }])
    expect(out.print_artwork).toEqual({ front_image: `gs://private/${PRINT}`, originals: { front_image: 'kept' } })
    expect(out.step_flow).toEqual({ idea: 'kept' })
  })

  it('leaves a product with neither field unchanged', () => {
    expect(rewriteProductMetadata({ a: 1 }, B, moved, toRef)).toEqual({ a: 1 })
  })
})

describe('artworkRefs', () => {
  const PRIV = 'private-bucket'
  const pub = (p: string) => `${G}/${p}?GoogleAccessId=a&Signature=y`
  const priv = (p: string) => `https://storage.googleapis.com/${PRIV}/${p}?GoogleAccessId=a&Signature=y`
  const none = new Set<string>()

  it('turns press-file links into references and asks for nothing to move', () => {
    const { metadata, moves } = artworkRefs(
      { print_artwork: { front_image: priv('print-ready/p/f.png'), back_image: priv('print-ready/p/b.png') } },
      B, PRIV, none
    )
    expect(metadata.print_artwork).toEqual({
      front_image: `gs://${PRIV}/print-ready/p/f.png`,
      back_image: `gs://${PRIV}/print-ready/p/b.png`,
    })
    expect(moves).toEqual([])
  })

  it('moves a source in the public bucket, because a reference to a public file protects nothing', () => {
    const { metadata, moves } = artworkRefs(
      {
        print_artwork: { originals: { front_image: pub('products/f.png') } },
        print_upscale: { at: 'now', results: [{ from: pub('products/f.png'), to: `gs://${PRIV}/print-ready/p/f.png` }] },
      },
      B, PRIV, none
    )
    expect(metadata.print_artwork.originals.front_image).toBe(`gs://${PRIV}/products/f.png`)
    expect(metadata.print_upscale.results[0].from).toBe(`gs://${PRIV}/products/f.png`)
    expect(metadata.print_upscale.results[0].to).toBe(`gs://${PRIV}/print-ready/p/f.png`)
    expect(metadata.print_upscale.at).toBe('now')
    expect(moves).toEqual(['products/f.png'])
  })

  it('leaves a shared source where it is and drops only the signature', () => {
    const { metadata, moves } = artworkRefs(
      { print_upscale: { results: [{ from: pub('products/live.png'), to: null }] } },
      B, PRIV, new Set(['products/live.png'])
    )
    expect(metadata.print_upscale.results[0].from).toBe(`gs://${B}/products/live.png`)
    expect(moves).toEqual([])
  })

  it('never moves a front or back image out of the public bucket: readers show those as gallery pictures', () => {
    const value = pub('users/u/mockups/a.png')
    const { metadata, moves } = artworkRefs({ print_artwork: { front_image: value, back_image: null } }, B, PRIV, none)
    expect(metadata.print_artwork).toEqual({ front_image: value, back_image: null })
    expect(moves).toEqual([])
  })

  it('touches nothing outside the two fields', () => {
    const shot = pub('mockups/a.png')
    const { metadata } = artworkRefs({ step_flow: { shots: { back: { url: shot } } }, image: { width_px: 1 } }, B, PRIV, none)
    expect(metadata).toEqual({ step_flow: { shots: { back: { url: shot } } }, image: { width_px: 1 } })
  })

  it('is idempotent', () => {
    const first = artworkRefs(
      { print_artwork: { back_image: priv('print-ready/p/b.png'), originals: { back_image: pub('products/b.png') } } },
      B, PRIV, none
    )
    const second = artworkRefs(first.metadata, B, PRIV, none)
    expect(second.metadata).toEqual(first.metadata)
    expect(second.moves).toEqual([])
  })

  it('lists each file once however many values point at it', () => {
    const { moves } = artworkRefs(
      { print_artwork: { originals: { front_image: pub('products/f.png') } }, print_upscale: { results: [{ from: pub('products/f.png') }] } },
      B, PRIV, none
    )
    expect(moves).toEqual(['products/f.png'])
  })
})

describe('namesPublicFile', () => {
  const PRIV = 'private-bucket'
  const PATH = 'products/f.png'

  it('sees a full link', () => {
    expect(namesPublicFile({ a: `${G}/${PATH}?Signature=y` }, PATH, PRIV)).toBe(true)
  })

  // product_assets.path and metadata.gcs_path hold the bare object path. A guard
  // that only looks for bucket/path would delete a file those still use.
  it('sees a bare object path with no bucket on it', () => {
    expect(namesPublicFile({ gcs_path: PATH }, PATH, PRIV)).toBe(true)
  })

  it('does not count the private reference that replaced it', () => {
    expect(namesPublicFile({ a: `gs://${PRIV}/${PATH}` }, PATH, PRIV)).toBe(false)
  })

  it('still sees a bare path sitting beside a private reference', () => {
    expect(namesPublicFile({ a: `gs://${PRIV}/${PATH}`, gcs_path: PATH }, PATH, PRIV)).toBe(true)
  })

  it('does not match a different file', () => {
    expect(namesPublicFile({ a: 'products/other.png' }, PATH, PRIV)).toBe(false)
  })
})
