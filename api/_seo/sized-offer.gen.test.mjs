// The bot renderer prices a ?size= offer with a bundled copy of the product
// page's own rule (scripts/seo/build-sized-offer.mjs). Two guards: the bundle
// on disk is exactly what the generator builds from today's TypeScript, and it
// answers what the TypeScript answers across the listing kinds.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderSizedOffer, OUT_FILE } from '../../scripts/seo/build-sized-offer.mjs'
import * as gen from './sized-offer.gen.mjs'
import { linkedSizeFor, sizedUnitPrice, sizeChoicesFor } from '../../src/lib/product-kind'

const LISTINGS = {
  tee: { category: 'shirts', price: 25, sizes: [], metadata: {} },
  cutTee: { category: 'shirts', price: 25, sizes: ['S', 'M', 'L', 'XL'], metadata: {} },
  frozenTee: { category: 'shirts', price: 22, sizes: ['S', 'M', 'L', 'XL', '2XL', '3XL'], metadata: {} },
  hoodie: { category: 'hoodies', price: 45, sizes: [], metadata: {} },
  youthTee: { category: 'shirts', price: 20, sizes: [], metadata: { product_type: 'youth-tshirt' } },
  metal: { category: 'metal-art', price: 65, sizes: ['4x6', '8x10'], metadata: {} },
  transfer: { category: 'dtf-transfers', price: 5, sizes: [], metadata: {} },
  blank: { category: 'shirts', price: 12, sizes: ['S', 'M', '2XL'], metadata: { garment: { blank: true } } },
  toy: { category: '3d-prints', price: 30, sizes: [], metadata: {} }
}
const PROBES = ['S', 'm', '2XL', '2xl', '3XL', '4XL', '5XL', 'YS', 'YM', 'YXL', '4x6', '8X10', '8x11', 'ZZZ', '', ' 2XL ']

describe('sized-offer.gen.mjs', () => {
  it('is up to date with src/lib/product-kind.ts (run node scripts/seo/build-sized-offer.mjs)', async () => {
    const onDisk = readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n')
    expect(onDisk).toBe(await renderSizedOffer())
  })

  it('answers exactly what the product page answers, for every listing kind and size', () => {
    for (const [name, row] of Object.entries(LISTINGS)) {
      for (const probe of [...PROBES, ...sizeChoicesFor(row)]) {
        const size = linkedSizeFor(row, probe)
        expect(gen.linkedSizeFor(row, probe), `${name} ${probe}`).toBe(size)
        expect(gen.sizedUnitPrice(row, size), `${name} ${probe}`).toBe(sizedUnitPrice(row, size))
      }
    }
  })
})
