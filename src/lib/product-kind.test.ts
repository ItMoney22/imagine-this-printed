// Product classification + the metal-art add-on catalog. Two things here are
// load-bearing for the storefront: a product must not render as a t-shirt just
// because its category column is null, and a halftone/DTF print file must NEVER
// escape into the public gallery — those are paid digital deliverables.

import { describe, it, expect } from 'vitest'
import {
  METAL_ADDONS,
  getAddonById,
  resolveProductAddons,
  addonsUnitTotal,
  addonsSignature,
  productKindOf,
  canonicalCategoryOf,
  defaultSizesFor,
  sizeChoicesFor,
  getProductAssets,
  hasDigitalDeliverables,
  getGalleryImages,
  isGarmentShotUrl,
  getDeliverables,
  unitBasePrice,
  startingPrice,
  hasPriceRange,
  metalSizeOptions,
  listingKindOf,
  listingOptionSets,
  colorChoicesFor,
  transferSizeChoicesFor,
  defaultSizeFor,
  sizePriceDelta,
  linkedSizeFor,
  sizedUnitPrice,
  formatPriceDelta,
  placementChoicesFor,
  defaultPrintLocation,
  offersDigitalDownload
} from './product-kind'
import { STUDIO_SIZE_KEYS } from '../../backend/shared/metal-art'
import type { Product } from '../types'

const p = (over: Partial<Product>) => over as Product

describe('productKindOf', () => {
  it('classifies from the category column first', () => {
    expect(productKindOf(p({ category: 'metal-art' }))).toBe('metal')
    expect(productKindOf(p({ category: '3d-prints' }))).toBe('3d')
    expect(productKindOf(p({ category: 'shirts' }))).toBe('apparel')
    expect(productKindOf(p({ category: 'tumblers' }))).toBe('apparel')
  })

  it('falls back to metadata.product_template when the category column is null', () => {
    // The regression this fallback exists for: metal art approved before the
    // approve route started writing the category column would render as a
    // t-shirt without it.
    expect(productKindOf(p({ category: null as never, metadata: { product_template: 'metal-art' } }))).toBe('metal')
    expect(productKindOf(p({ metadata: { product_template: 'wall-art' } }))).toBe('metal')
    expect(productKindOf(p({ metadata: { category: '3d-prints' } }))).toBe('3d')
  })

  it('treats toys as 3D prints', () => {
    expect(productKindOf(p({ category: 'toys' as never }))).toBe('3d')
    expect(productKindOf(p({ metadata: { product_template: 'toy-figure' } }))).toBe('3d')
  })

  it('is case-insensitive', () => {
    expect(productKindOf(p({ category: 'Metal-Art' as never }))).toBe('metal')
  })

  it('defaults to apparel for an unclassifiable product rather than throwing', () => {
    expect(productKindOf(p({}))).toBe('apparel')
    expect(productKindOf(p({ category: undefined, metadata: {} }))).toBe('apparel')
  })

  it('prefers metal over 3d when a product mentions both', () => {
    // A 3D-printed metal wall piece must land in the metal-art catalog.
    expect(productKindOf(p({ category: '3d-prints', metadata: { product_template: 'metal-art' } }))).toBe('metal')
  })
})

describe('canonicalCategoryOf — the id the storefront filter uses', () => {
  it('normalises metal and 3D onto their canonical catalog ids', () => {
    expect(canonicalCategoryOf(p({ metadata: { product_template: 'metal-art' } }))).toBe('metal-art')
    expect(canonicalCategoryOf(p({ category: 'toys' as never }))).toBe('3d-prints')
  })

  it('keeps a real apparel category and only defaults to shirts when there is none', () => {
    expect(canonicalCategoryOf(p({ category: 'hoodies' }))).toBe('hoodies')
    expect(canonicalCategoryOf(p({}))).toBe('shirts')
  })
})

describe('defaultSizesFor', () => {
  it('offers print sizes for metal and garment sizes for apparel', () => {
    expect(defaultSizesFor('metal')).toEqual(STUDIO_SIZE_KEYS)
    expect(defaultSizesFor('apparel')).toEqual(['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL'])
  })

  // David 2026-09-06: a 3D print ships at the one size in its own photo. The
  // old mini/small/medium/large fallback advertised four variants that don't
  // exist and made the customer pick one before checkout.
  it('offers NO default sizes for a 3D print (one size unless tiers are set)', () => {
    expect(defaultSizesFor('3d')).toEqual([])
  })

  it('never shows shirt sizes on a metal print', () => {
    expect(defaultSizesFor('metal')).not.toContain('XL')
  })
})

describe('sizeChoicesFor', () => {
  it('gives a 3D print with no sizes column nothing to pick', () => {
    expect(sizeChoicesFor(p({ category: '3d-models', sizes: [] }))).toEqual([])
    expect(sizeChoicesFor(p({ category: '3d-prints' }))).toEqual([])
  })

  it('still honours explicit tiers set on a 3D listing', () => {
    expect(sizeChoicesFor(p({ category: '3d-prints', sizes: ['small', 'large'] })))
      .toEqual(['small', 'large'])
  })

  it('falls back to the capability adult range plus youth for apparel, panels for metal', () => {
    // Was a hardcoded S-2XL, which is what every live shirt actually showed
    // (measured 2026-09-07: all 84 shirt/hoodie rows have an EMPTY sizes
    // column, so all of them landed here) — it hid the 3XL we do stock.
    expect(sizeChoicesFor(p({ category: 'shirts' })))
      .toEqual(['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
    expect(sizeChoicesFor(p({ category: 'metal-art' }))).toEqual(STUDIO_SIZE_KEYS)
  })

  it('offers youth sizes on a hoodie too', () => {
    expect(sizeChoicesFor(p({ category: 'hoodies' })))
      .toEqual(['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
  })

  it('appends youth to a legacy metadata.sizes list instead of replacing it', () => {
    // The stored list is still honoured — but a sizes list frozen before the
    // youth band existed must not be able to leave a shirt without one, which
    // is exactly what David asked for ("ALL of our shirts and hoodies").
    expect(sizeChoicesFor(p({ category: 'shirts', sizes: [], metadata: { sizes: ['M', 'L'] } } as any)))
      .toEqual(['M', 'L', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
  })

  // NOTE: the live products.category column holds 't-shirts', but the Product
  // type's union still says 'shirts' — pre-existing drift, so these cases cast.
  // normalizeGarment() accepts both spellings, which is why it doesn't bite.
  it('appends youth to an explicit sizes column too', () => {
    expect(sizeChoicesFor(p({ category: 't-shirts' as any, sizes: ['S', 'M'] })))
      .toEqual(['S', 'M', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
  })

  it('never duplicates a youth size a row already stores', () => {
    expect(sizeChoicesFor(p({ category: 't-shirts' as any, sizes: ['S', 'YM'] })))
      .toEqual(['S', 'YM', 'YXS', 'YS', 'YL', 'YXL'])
  })

  it('leaves the youth tee listing alone — it is already all youth', () => {
    expect(sizeChoicesFor(p({ category: 't-shirts', metadata: { product_type: 'youth-tshirt' } } as any)))
      .toEqual(['YXS', 'YS', 'YM', 'YL', 'YXL'])
  })

  it('does NOT add youth sizes to a blank, whose sizes are its price table', () => {
    // A blank prices per size off metadata.garment.pricing; a size with no row
    // in that table cannot be priced, so offering one would make it unbuyable.
    const blank = p({
      category: 't-shirts',
      sizes: ['S', 'M', 'L'],
      metadata: { garment: { blank: true, pricing: { default: { S: 3.29, M: 3.29, L: 3.29 } } } }
    } as any)
    expect(sizeChoicesFor(blank)).toEqual(['S', 'M', 'L'])
  })

  it('does not put youth sizes on metal or 3D listings', () => {
    expect(sizeChoicesFor(p({ category: 'metal-art' }))).not.toContain('YM')
    expect(sizeChoicesFor(p({ category: '3d-prints', sizes: ['small', 'large'] }))).toEqual(['small', 'large'])
  })
})

describe('metal-art add-on catalog', () => {
  it('holds all six add-ons at their published prices (imported from backend/shared/metal-art.ts)', () => {
    expect(METAL_ADDONS.map(a => [a.id, a.price])).toEqual([
      ['easel_stand', 7],
      ['standoff_mount', 10],
      ['hanging_kit', 5],
      ['gift_box', 5],
      ['magnet_mount', 4.95],
      ['printed_stand', 6.95]
    ])
  })

  it('marks only the physical/printed mounts as printed in-house', () => {
    expect(METAL_ADDONS.filter(a => a.printed).map(a => a.id))
      .toEqual(['easel_stand', 'standoff_mount', 'hanging_kit', 'printed_stand'])
    expect(getAddonById('gift_box')!.printed).toBe(false)
    expect(getAddonById('magnet_mount')!.printed).toBe(false)
  })

  it('returns null for an unknown add-on id instead of undefined', () => {
    expect(getAddonById('nope')).toBeNull()
  })

  it('resolves stored ids into catalog entries and drops ids that no longer exist', () => {
    const resolved = resolveProductAddons(p({ metadata: { addons: ['gift_box', 'retired_addon', 'easel_stand'] } }))
    expect(resolved.map(a => a.id)).toEqual(['gift_box', 'easel_stand'])
  })

  it('returns nothing when metadata.addons is missing or not a list', () => {
    expect(resolveProductAddons(p({}))).toEqual([])
    expect(resolveProductAddons(p({ metadata: { addons: 'easel_stand' } }))).toEqual([])
  })
})

describe('cart add-on pricing + line-item identity', () => {
  it('sums the per-unit add-on price', () => {
    expect(addonsUnitTotal([{ id: 'easel_stand', name: 'Easel', price: 7 }, { id: 'gift_box', name: 'Box', price: 5 }]))
      .toBe(12)
  })

  it('treats a missing or unparseable price as $0 rather than NaN-ing the cart', () => {
    expect(addonsUnitTotal([{ id: 'x', name: 'X', price: undefined as never }])).toBe(0)
    expect(addonsUnitTotal([{ id: 'x', name: 'X', price: 'abc' as never }, { id: 'y', name: 'Y', price: 5 }])).toBe(5)
    expect(addonsUnitTotal(null)).toBe(0)
    expect(addonsUnitTotal(undefined)).toBe(0)
  })

  it('signs the same add-on set identically regardless of selection order', () => {
    const a = addonsSignature([{ id: 'gift_box', name: '', price: 5 }, { id: 'easel_stand', name: '', price: 7 }])
    const b = addonsSignature([{ id: 'easel_stand', name: '', price: 7 }, { id: 'gift_box', name: '', price: 5 }])
    expect(a).toBe(b)
    expect(a).toBe('easel_stand,gift_box')
  })

  it('signs different add-on sets differently so the cart keeps them as separate lines', () => {
    expect(addonsSignature([{ id: 'gift_box', name: '', price: 5 }]))
      .not.toBe(addonsSignature([{ id: 'easel_stand', name: '', price: 7 }]))
  })

  it('signs "no add-ons" as an empty string', () => {
    expect(addonsSignature([])).toBe('')
    expect(addonsSignature(null)).toBe('')
  })
})

describe('gallery images — deliverables must never be shown', () => {
  const assets = {
    clean: 'https://cdn/clean.png',
    display: 'https://cdn/display.png',
    mockups: ['https://cdn/mockup-1.png', 'https://cdn/mockup-2.png'],
    halftone: 'https://cdn/halftone.png',
    dtf: 'https://cdn/dtf.png'
  }

  it('never lets a halftone or DTF file into the public gallery', () => {
    const images = getGalleryImages(p({ metadata: { assets }, images: [assets.halftone, assets.dtf] }))
    expect(images).not.toContain(assets.halftone)
    expect(images).not.toContain(assets.dtf)
  })

  it('leads with the watermarked display art, then the contextual mockups', () => {
    const images = getGalleryImages(p({ metadata: { assets }, images: [] }))
    expect(images[0]).toBe(assets.display)
    expect(images.slice(1, 3)).toEqual(assets.mockups)
  })

  it('gates the un-watermarked clean art out once a watermarked display exists', () => {
    const images = getGalleryImages(p({ metadata: { assets }, images: [assets.clean] }))
    expect(images).not.toContain(assets.clean)
  })

  it('does show the clean art when there is no watermarked variant', () => {
    const noDisplay = { clean: assets.clean, mockups: assets.mockups, halftone: assets.halftone, dtf: assets.dtf }
    const images = getGalleryImages(p({ metadata: { assets: noDisplay }, images: [] }))
    expect(images).toContain(assets.clean)
    expect(images).not.toContain(assets.halftone)
  })

  it('picks up the legacy single mockup_url and dedupes repeats', () => {
    const images = getGalleryImages(p({
      metadata: { assets: { mockups: ['https://cdn/m1.png'] }, mockup_url: 'https://cdn/m1.png' },
      images: ['https://cdn/m1.png', 'https://cdn/raw.png']
    }))
    expect(images).toEqual(['https://cdn/m1.png', 'https://cdn/raw.png'])
  })

  it('drops empty and non-string image entries', () => {
    const images = getGalleryImages(p({ metadata: {}, images: ['', null as never, 'https://cdn/ok.png'] }))
    expect(images).toEqual(['https://cdn/ok.png'])
  })

  it('returns an empty list for a product with no images at all', () => {
    expect(getGalleryImages(p({}))).toEqual([])
  })
})

describe('digital deliverables bundle', () => {
  it('lists design, halftone and DTF in that order', () => {
    const out = getDeliverables(p({ metadata: { assets: { dtf: 'd.png', clean: 'c.png', halftone: 'h.png' } } }))
    expect(out.map(d => d.kind)).toEqual(['design', 'halftone', 'dtf'])
    expect(out[0].url).toBe('c.png')
  })

  it('omits the files a product does not have', () => {
    const out = getDeliverables(p({ metadata: { assets: { halftone: 'h.png' } } }))
    expect(out.map(d => d.kind)).toEqual(['halftone'])
  })

  it('flags a product as having downloads only when a deliverable file exists', () => {
    expect(hasDigitalDeliverables(p({ metadata: { assets: { dtf: 'd.png' } } }))).toBe(true)
    expect(hasDigitalDeliverables(p({ metadata: { assets: { clean: 'c.png' } } }))).toBe(true)
    // A mockup or display image alone is not a purchasable download.
    expect(hasDigitalDeliverables(p({ metadata: { assets: { mockups: ['m.png'], display: 'd.png' } } }))).toBe(false)
    expect(hasDigitalDeliverables(p({}))).toBe(false)
  })

  it('tolerates a malformed assets blob', () => {
    expect(getProductAssets(p({ metadata: { assets: 'not-an-object' } }))).toEqual({})
    expect(getProductAssets(p({}))).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// Metal print pricing (David 2026-09-02): "you click 4x6 or 8x10 u get the
// same price with no addons". The storefront's one answer to a line's base
// price — shared by ProductPage, cart, floating cart, checkout — must follow
// the panel size from the locked table, never the flat products.price column
// (which on the first Golden Gate print was the Etsy anchor's $25).
// ---------------------------------------------------------------------------
describe('unitBasePrice / startingPrice — metal prints', () => {
  const metal = p({ category: 'metal-art', price: 25, sizes: ['4x6', '8x10'], metadata: { metal_sizes: ['4x6', '8x10'] } })

  it('prices a 4x6 pick at $8.95 and an 8x10 pick at $16.95, ignoring the $25 column', () => {
    expect(unitBasePrice(metal, '4x6')).toBe(8.95)
    expect(unitBasePrice(metal, '8x10')).toBe(16.95)
  })

  it('defaults to the smallest offered size when nothing is picked yet', () => {
    expect(unitBasePrice(metal)).toBe(8.95)
    expect(unitBasePrice(p({ category: 'metal-art', price: 65, sizes: ['8x10'] }))).toBe(16.95)
  })

  it('normalizes the legacy 8x11 label onto the 8x10 price', () => {
    expect(unitBasePrice(metal, '8x11')).toBe(16.95)
  })

  it('reprices a legacy catalog metal row (no sizes recorded, $65 column) from the table', () => {
    const legacy = p({ category: 'metal-art', price: 65, sizes: [], metadata: {} })
    expect(startingPrice(legacy)).toBe(8.95)
    expect(unitBasePrice(legacy, '8x10')).toBe(16.95)
    expect(hasPriceRange(legacy)).toBe(true)
  })

  it('leaves every other product on products.price, size or not', () => {
    const tee = p({ category: 'shirts', price: 22, sizes: ['S', 'M'] })
    expect(unitBasePrice(tee, 'M')).toBe(22)
    expect(startingPrice(tee)).toBe(22)
    expect(hasPriceRange(tee)).toBe(false)
  })

  it('offers only one size (no range) when the listing sells a single panel', () => {
    const single = p({ category: 'metal-art', price: 16.95, sizes: ['8x10'] })
    expect(metalSizeOptions(single)).toEqual(['8x10'])
    expect(hasPriceRange(single)).toBe(false)
  })
})

describe('linkedSizeFor / sizedUnitPrice — a ?size= feed link lands on its own price', () => {
  const tee = p({ category: 'shirts', price: 25, sizes: [], metadata: {} })
  const metal = p({ category: 'metal-art', price: 65, sizes: ['4x6', '8x10'], metadata: {} })

  it('matches a listed size case-insensitively and spells it the way the listing does', () => {
    expect(linkedSizeFor(tee, '2xl')).toBe('2XL')
    expect(linkedSizeFor(tee, ' 2XL ')).toBe('2XL')
    expect(linkedSizeFor(metal, '8X10')).toBe('8x10')
  })

  it('ignores a size the listing does not offer, and an empty param', () => {
    expect(linkedSizeFor(tee, 'ZZZ')).toBeUndefined()
    expect(linkedSizeFor(tee, '')).toBeUndefined()
    expect(linkedSizeFor(tee, null)).toBeUndefined()
    expect(linkedSizeFor(p({ category: 'shirts', price: 25, sizes: ['S', 'M', 'L', 'XL'] }), '2XL')).toBeUndefined()
  })

  it('prices the tee size the way the headline and checkout do', () => {
    expect(sizedUnitPrice(tee, '2XL')).toBe(27.5)
    expect(sizedUnitPrice(tee, '4XL')).toBe(28.25)
    expect(sizedUnitPrice(tee, 'M')).toBe(25)
    expect(sizedUnitPrice(tee, 'YM')).toBe(22)
    expect(sizedUnitPrice(tee)).toBe(25)
  })

  it('prices a metal panel from the table, not the column', () => {
    expect(sizedUnitPrice(metal, '8x10')).toBe(16.95)
    expect(sizedUnitPrice(metal)).toBe(startingPrice(metal))
  })

  it('never goes below zero', () => {
    expect(sizedUnitPrice(p({ category: 'shirts', price: 2, sizes: [], metadata: {} }), 'YM')).toBe(0)
  })
})

describe('resolveProductAddons — metal prints offer the catalog by default', () => {
  it('offers every metal add-on when the row has no addons list (the Step Flow never wrote one)', () => {
    const ids = resolveProductAddons(p({ category: 'metal-art', metadata: {} })).map(a => a.id)
    expect(ids).toEqual(METAL_ADDONS.map(a => a.id))
    expect(ids).toContain('magnet_mount')
    expect(ids).toContain('printed_stand')
  })

  it('offers them for an approval-tab row that saved an EMPTY list too', () => {
    expect(resolveProductAddons(p({ category: 'metal-art', metadata: { addons: [] } })).length).toBe(METAL_ADDONS.length)
  })

  it('an explicit non-empty list still wins', () => {
    const ids = resolveProductAddons(p({ category: 'metal-art', metadata: { addons: ['gift_box'] } })).map(a => a.id)
    expect(ids).toEqual(['gift_box'])
  })

  it('a garment with no list still gets nothing', () => {
    expect(resolveProductAddons(p({ category: 'shirts', metadata: {} }))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Option sets by listing kind (David 2026-10-07 live phone walk, task b2784c8d).
// The fixtures are the LIVE rows the walk found broken, trimmed to the columns
// that decide the page: the $5 transfer, a hoodie, the tee whose placement
// picker blocked Add to Cart, and a blank.
const patrioticTransfer = p({
  name: 'Patriotic Heartbeat DTF', category: 'dtf-transfers', price: 5,
  sizes: ['S', 'M', 'L', 'XL', '2XL', '3XL'], colors: ['#000000', '#FFFFFF', '#9CA3AF'], print_locations: [],
  metadata: { duplicated_from: '99637ebe-7ed3-42eb-b24f-0e3ddbb21fb8' }
})
const lionTransfer = p({
  category: 'dtf-transfers', price: 25, sizes: [], colors: [], print_locations: ['front_image'],
  metadata: { product_type: 'tshirt', shirt_color: 'black', print_placement: 'front-center' }
})
const athleteHoodie = p({
  category: 'hoodies', price: 35, sizes: [], colors: ['#FFFFFF', '#000000'], print_locations: [],
  metadata: { product_type: 'hoodie', shirt_color: 'white', garment: { variant_pricing: { styles: { standard: 'G185' } } } }
})
const leftoversTee = p({
  category: 'shirts', price: 24.99, sizes: [], colors: ['black'],
  print_locations: ['front_image', 'back_image', 'pocket'],
  metadata: { product_type: 'tshirt', shirt_color: 'black', print_placement: 'front-center', print_size_inches: 11 }
})
const classicBlank = p({
  category: 'shirts', price: 3.07, sizes: ['S', 'M', 'L', 'XL', '2XL'], colors: ['White', 'Black'], print_locations: ['front_image'],
  metadata: { garment: { blank: true, tier: 'standard' } }
})

describe('listingKindOf — what the shopper is actually buying', () => {
  it('a dtf-transfers row is a transfer even when its metadata was written for a tee', () => {
    expect(listingKindOf(patrioticTransfer)).toBe('dtf-transfer')
    expect(listingKindOf(lionTransfer)).toBe('dtf-transfer')
  })

  it('hoodies, tees, blanks, metal and 3D each resolve to their own kind', () => {
    expect(listingKindOf(athleteHoodie)).toBe('hoodie')
    expect(listingKindOf(p({ category: 'shirts', metadata: { product_type: 'hoodie' } }))).toBe('hoodie')
    expect(listingKindOf(leftoversTee)).toBe('tee')
    // Live rows carry the legacy 't-shirts' value the type union doesn't list.
    expect(listingKindOf(p({ category: 't-shirts' as Product['category'] }))).toBe('tee')
    expect(listingKindOf(classicBlank)).toBe('blank')
    expect(listingKindOf(p({ category: 'metal-art' }))).toBe('metal')
    expect(listingKindOf(p({ category: '3d-prints' }))).toBe('3d')
  })
})

describe('listingOptionSets — which pickers a listing renders', () => {
  it('a DTF transfer offers transfer size, quantity and the gang sheet only', () => {
    const o = listingOptionSets(patrioticTransfer)
    expect(o.blankPicker).toBeNull()
    expect(o.colors).toBe(false)
    expect(o.placement).toBe(false)
    expect(o.upload).toBe(false)
    expect(o.gangSheet).toBe(true)
    expect(o.tryOn).toBe(false)
  })

  it('a hoodie offers hoodie blanks and a tee offers tee blanks', () => {
    expect(listingOptionSets(athleteHoodie).blankPicker).toBe('hoodie')
    expect(listingOptionSets(leftoversTee).blankPicker).toBe('tee')
  })

  it('upload shows only where the shopper brings the art: blanks and personalizable templates', () => {
    expect(listingOptionSets(leftoversTee).upload).toBe(false)
    expect(listingOptionSets(athleteHoodie).upload).toBe(false)
    expect(listingOptionSets(classicBlank).upload).toBe(true)
    expect(listingOptionSets(p({ category: 'shirts', metadata: { is_template: true, personalization: 'customer_photo' } })).upload).toBe(true)
  })

  it('a blank carries no placement, no quality picker (it IS its tier) and no gang sheet', () => {
    const o = listingOptionSets(classicBlank)
    expect(o.blankPicker).toBeNull()
    expect(o.placement).toBe(false)
    expect(o.gangSheet).toBe(false)
  })
})

describe('transfer sizes — a DTF transfer never shows shirt sizes or colours', () => {
  it('the $5 transfer offers transfer sizes, not the shirt sizes stored on its row', () => {
    const sizes = sizeChoicesFor(patrioticTransfer)
    for (const shirt of ['S', 'M', 'L', 'XL', '2XL', '3XL', 'YXS', 'YS', 'YM', 'YL', 'YXL']) expect(sizes).not.toContain(shirt)
    expect(sizes).toEqual(['11 in (adult)', '8 in (youth)'])
    expect(colorChoicesFor(patrioticTransfer)).toEqual([])
  })

  it('sizes follow the width the design was made at, when the row records one', () => {
    expect(transferSizeChoicesFor(p({ category: 'dtf-transfers', metadata: { print_size_inches: 10 } }))).toEqual(['10 in (adult)', '8 in (youth)'])
    expect(transferSizeChoicesFor(p({ category: 'dtf-transfers', metadata: { print_size_inches: 8 } }))).toEqual(['8 in'])
  })

  it('real transfer sheet sizes an admin set on the row win', () => {
    const sheet = p({ category: 'dtf-transfers', sizes: ['8.5x11"', '11x17"', '13x19"'] })
    expect(sizeChoicesFor(sheet)).toEqual(['8.5x11"', '11x17"', '13x19"'])
  })

  it('a transfer opens on a size, so Add to Cart never waits on a pick', () => {
    expect(defaultSizeFor(patrioticTransfer)).toBe('11 in (adult)')
  })

  it('no transfer size carries a shirt upcharge or youth discount', () => {
    for (const sz of [...sizeChoicesFor(patrioticTransfer), '8.5x11"', '13x19"']) {
      expect(sizePriceDelta(patrioticTransfer, sz)).toBe(0)
    }
  })

  it('a tee still opens with no size picked, and a one-size listing opens on it', () => {
    expect(defaultSizeFor(leftoversTee)).toBe('')
    expect(defaultSizeFor(p({ category: 'metal-art', sizes: ['4x6', '8x10'] }))).toBe('4x6')
  })
})

describe('defaultPrintLocation — placement opens on where the design is printed', () => {
  it('f09a7d64 (printed front-center, offered front/back/pocket) opens on Front', () => {
    expect(placementChoicesFor(leftoversTee)).toEqual(['front_image', 'back_image', 'pocket'])
    expect(defaultPrintLocation(leftoversTee)).toBe('front_image')
  })

  it('maps every recorded print_placement onto the location it is printed at', () => {
    const offer = (print_placement: string) => p({ category: 'shirts', print_locations: ['front_image', 'back_image', 'pocket'], metadata: { print_placement } })
    expect(defaultPrintLocation(offer('left-pocket'))).toBe('pocket')
    expect(defaultPrintLocation(offer('back-only'))).toBe('back_image')
    expect(defaultPrintLocation(offer('front-back'))).toBe('front_image')
    expect(defaultPrintLocation(offer('pocket-front-back-full'))).toBe('pocket')
  })

  it('falls back to Front, then the first offered location, when nothing is recorded', () => {
    expect(defaultPrintLocation(p({ category: 'shirts', print_locations: ['back_image', 'front_image'], metadata: {} }))).toBe('front_image')
    expect(defaultPrintLocation(p({ category: 'shirts', print_locations: ['back_image', 'pocket'], metadata: {} }))).toBe('back_image')
  })

  it('a transfer, a blank or a listing with no locations has no placement', () => {
    expect(placementChoicesFor(lionTransfer)).toEqual([])
    expect(defaultPrintLocation(lionTransfer)).toBeNull()
    expect(defaultPrintLocation(classicBlank)).toBeNull()
    expect(defaultPrintLocation(p({ category: 'shirts', print_locations: [] }))).toBeNull()
  })
})

describe('sizePriceDelta — size buttons carry the whole amount', () => {
  it('a tee charges +$2.50 for 2XL and up and takes $3.00 off youth sizes', () => {
    expect(sizePriceDelta(leftoversTee, '2XL')).toBe(2.5)
    expect(sizePriceDelta(leftoversTee, '3XL')).toBe(2.5)
    expect(sizePriceDelta(leftoversTee, '4XL')).toBe(3.25)
    expect(sizePriceDelta(leftoversTee, 'YXS')).toBe(-3)
    expect(sizePriceDelta(leftoversTee, 'M')).toBe(0)
    expect(formatPriceDelta(2.5)).toBe('+$2.50')
    expect(formatPriceDelta(-3)).toBe('-$3.00')
    expect(formatPriceDelta(0)).toBe('')
  })

  it('a hoodie follows the same rails', () => {
    expect(sizePriceDelta(athleteHoodie, '2XL')).toBe(2.5)
    expect(sizePriceDelta(athleteHoodie, 'YL')).toBe(-3)
  })

  it('blanks and metal price per size outright, so they carry no delta', () => {
    expect(sizePriceDelta(classicBlank, '2XL')).toBe(0)
    expect(sizePriceDelta(p({ category: 'metal-art' }), '4x6')).toBe(0)
  })
})

// Darrell McCutchen's "Walk By Faith" (e387149e) as it sits live: a Merch
// Studio row whose print file doubles as clean + DTF, a watermarked bare-art
// display, and three maroon garment photos (David 2026-10-07 phone walk).
describe("creator apparel (Merch Studio) — sold as the creator's shirt", () => {
  const assets = {
    clean: 'https://cdn/front.png',
    dtf: 'https://cdn/front.png',
    display: 'https://cdn/watermarked-display.png',
    mockups: ['https://cdn/mockup-1.png', 'https://cdn/mockup-2.png', 'https://cdn/mockup-3.png']
  }
  const walkByFaith = p({
    category: 'shirts',
    images: assets.mockups,
    colors: ['maroon'],
    metadata: { source: 'merch-studio', assets, mockup_url: 'https://cdn/mockup-1.png', print_files: { front: 'https://cdn/front.png' } }
  })

  it('leads with the maroon garment photos and never shows the bare art or the print file', () => {
    expect(getGalleryImages(walkByFaith)).toEqual(assets.mockups)
  })

  it('offers no digital download even though the print file exists', () => {
    expect(hasDigitalDeliverables(walkByFaith)).toBe(true)
    expect(offersDigitalDownload(walkByFaith)).toBe(false)
  })

  it('has no upload and no Imagination Sheet, but keeps the tee pickers', () => {
    const o = listingOptionSets(walkByFaith)
    expect(o).toMatchObject({ kind: 'tee', upload: false, gangSheet: false, colors: true, tryOn: true })
    expect(colorChoicesFor(walkByFaith)).toEqual(['maroon'])
  })

  it('leaves a non-creator design alone', () => {
    const house = p({ category: 'shirts', images: [], metadata: { assets, creator_id: 'someone' } })
    expect(getGalleryImages(house)[0]).toBe(assets.display)
    expect(offersDigitalDownload(house)).toBe(true)
    expect(listingOptionSets(house).gangSheet).toBe(true)
  })
})

import { printLocationLabel as _pll } from './product-kind'
describe('printLocationLabel', () => {
  it('maps placement codes to shopper words', () => {
    expect(_pll('front_image')).toBe('Front')
    expect(_pll('back_image')).toBe('Back')
    expect(_pll('pocket')).toBe('Pocket')
  })
  it('never shows a raw code and tolerates missing values', () => {
    expect(_pll('sleeve_image')).toBe('Sleeve')
    expect(_pll(undefined)).toBe('')
    expect(_pll('')).toBe('')
  })
})

describe('gallery images — a garment shot leads, never bare art (task 732f8a71)', () => {
  const base = 'https://storage.googleapis.com/b/'
  const raw = `${base}gnome/original/gnome-gpt.png`
  const ghost = `${base}gnome/ghost_mannequin/gnome-ghost_mannequin-1.png`
  const hanger = `${base}gnome/hanger/gnome-hanger-1.png`
  const flat = `${base}gnome/flat_lay/gnome-flat_lay-1.png`
  const onModel = `${base}u/mockups/etsy_shot_abc_step-model-x_1.png`
  const details = `${base}system/mockups/abc-details-1.png`

  it('moves the ghost mannequin ahead of the raw original', () => {
    expect(getGalleryImages(p({ metadata: {}, images: [raw, hanger, ghost, details, onModel] }))[0]).toBe(ghost)
  })

  it('ranks ghost mannequin, flat lay, hanger, then on-model; art and details trail', () => {
    expect(getGalleryImages(p({ metadata: {}, images: [raw, onModel, hanger, details, flat, ghost] }))).toEqual([
      ghost, flat, hanger, onModel, raw, details,
    ])
  })

  it('beats a watermarked display hero when a garment shot exists', () => {
    const display = 'https://cdn/display.png'
    expect(getGalleryImages(p({ metadata: { assets: { display } }, images: [raw, ghost] }))).toEqual([ghost, display, raw])
  })

  it('leaves a row with no garment shot in its stored order', () => {
    expect(getGalleryImages(p({ metadata: {}, images: [raw, details] }))).toEqual([raw, details])
  })

  it('does not treat a details card or bare art as a garment shot', () => {
    expect(isGarmentShotUrl(details)).toBe(false)
    expect(isGarmentShotUrl(raw)).toBe(false)
    expect(isGarmentShotUrl(ghost)).toBe(true)
  })
})

describe('sizeChoicesFor — 4XL on listings frozen before it existed (David 2026-10-16)', () => {
  const tee = (sizes: string[]) => p({ category: 'shirts', sizes, metadata: { product_type: 'tshirt' } })

  it('puts 4XL right after 3XL on a Step Flow row frozen at S-3XL', () => {
    expect(sizeChoicesFor(tee(['S', 'M', 'L', 'XL', '2XL', '3XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'])))
      .toEqual(['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
  })

  it('leaves a listing that was cut short of 3XL exactly as it was', () => {
    expect(sizeChoicesFor(tee(['S', 'M', 'L', 'XL']))).toEqual(['S', 'M', 'L', 'XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'])
    expect(sizeChoicesFor(tee(['M', 'L', 'XL', '2XL']))).not.toContain('4XL')
  })

  it('never doubles a 4XL a listing already has', () => {
    expect(sizeChoicesFor(tee(['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', '5XL'])).filter(s => s === '4XL')).toHaveLength(1)
  })
})

