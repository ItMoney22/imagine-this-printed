// A misspelled team shirt is redrawn at the SAME path (the cache keeps the good
// one), and the print file is built from what that address answers. Google keeps
// serving the first file at a plain address for up to an hour (measured
// 2026-12-17, task 8d33af00), so without a stamp the shirt would be printed with
// the spelling the redraw was paid to fix.
//
// The bucket and Google's cache are fakes; everything between them is the real
// code the API runs, editor and fetch included.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import sharp from 'sharp'
import type { TeamTemplate } from '../../shared/team-template.js'
import { publicFileUrl } from '../public-file-url.js'

const BUCKET = 'imagine-this-printed-main'
const bucket = new Map<string, Buffer>()
const edge = new Map<string, Buffer>()

/** What a browser, an image model or our own fetch gets back for an address. */
function open(url: string): Buffer {
  const path = decodeURIComponent(new URL(url).pathname.replace(`/${BUCKET}/`, ''))
  if (!edge.has(url)) edge.set(url, bucket.get(path)!)
  return edge.get(url)!
}

vi.mock('../../lib/supabase.js', () => ({ supabase: { from: () => { throw new Error('no db in this test') } } }))
vi.mock('../gcs-storage.js', () => ({
  fileExists: async (p: string) => bucket.has(p),
  downloadFile: async (p: string) => bucket.get(p),
  generateSignedUrl: async (p: string) => `${publicFileUrl(BUCKET, p)}?sig=${Math.random()}`,
}))
vi.mock('../google-cloud-storage.js', () => ({
  uploadImageFromBuffer: async (buf: Buffer, path: string) => {
    bucket.set(path, buf)
    return { publicUrl: publicFileUrl(BUCKET, path), path }
  },
}))

// The first draw comes out red (misspelled), every later one green (right).
const RED = { r: 200, g: 0, b: 0, alpha: 1 }
const GREEN = { r: 0, g: 200, b: 0, alpha: 1 }
const paint = (background: typeof RED) =>
  sharp({ create: { width: 48, height: 64, channels: 4, background } }).png().toBuffer()
const colourOf = async (png: Buffer) => {
  const { data } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return data[0] > data[1] ? 'the misspelled draw' : 'the good draw'
}

let draws = 0
vi.mock('../image-flow/providers/openai-image.js', () => ({
  editOpenAIImage: async (o: { objectPath: string }) => {
    bucket.set(o.objectPath, await paint(++draws === 1 ? RED : GREEN))
    return { url: publicFileUrl(BUCKET, o.objectPath), path: o.objectPath, modelId: 'openai/gpt-image-2.6-flare' }
  },
}))

const { renderOrGetCached, realDeps, __setGenerateDeps } = await import('./plate-store.js')

const template = {
  version: 1, side: 'back_image', plateAssetId: 'plate', sourceAssetId: 'source', distressAssetId: null,
  canvas: { w: 96, h: 128, dpi: 300 }, halftone: false, upcharge: 0, styleNotes: '',
  fields: [{
    key: 'name', label: 'Last name', type: 'text', max: 12, uppercase: true, zone: { x: 0, y: 0, w: 96, h: 40 }, arch: 0,
    font: { family: 'varsity-block', src: 'house' }, fill: '#8C1D2D', strokes: [], offset: null,
  }],
} as unknown as TeamTemplate

const read: string[] = []
const upscaledFrom: string[] = []

beforeEach(async () => {
  bucket.clear(); edge.clear(); read.length = 0; upscaledFrom.length = 0; draws = 0
  vi.stubGlobal('fetch', async (url: string) => new Response(new Uint8Array(open(url))))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const source = await paint(RED)
  __setGenerateDeps({
    ...realDeps,
    loadAsset: async () => ({ url: 'https://signed.example/source', buffer: source }),
    // The spelling check is a vision model: it opens the address it is given.
    verify: async (url) => {
      const saw = await colourOf(open(url))
      read.push(saw)
      return { ok: saw === 'the good draw', read: [], mismatches: [] }
    },
    upscale: async (url, buffer) => {
      upscaledFrom.push(await colourOf(open(url)))
      return { buffer, width: 48, height: 64 }
    },
  })
})

afterEach(() => {
  __setGenerateDeps(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a redrawn team shirt', () => {
  it('is checked, shown and printed from the redraw, not from the first picture', async () => {
    const press = await renderOrGetCached(template, { name: 'SMITH' }, template.canvas.w)

    expect(draws).toBe(2)
    expect(read).toEqual(['the misspelled draw', 'the good draw'])
    expect(upscaledFrom).toEqual(['the good draw'])
    expect(await colourOf(bucket.get(press.path)!)).toBe('the good draw')
  })

  it('shows the redraw in the preview the customer approves', async () => {
    const preview = await renderOrGetCached(template, { name: 'SMITH' }, 48)

    expect(preview.lettering?.ok).toBe(true)
    expect(await colourOf(open(preview.url))).toBe('the good draw')
    // What an order keeps is the path, and a stamp never gets into it.
    expect(preview.path).not.toContain('?')
  })
})
