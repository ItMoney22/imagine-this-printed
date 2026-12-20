import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { trimMarginsToSquare, trimsMargins } from './trim-margins.js'

/** A W x W field with a w x h block of art at (x, y). */
async function frame(W: number, field: [number, number, number, number], art: { x: number; y: number; w: number; h: number }): Promise<Buffer> {
  const raw = Buffer.alloc(W * W * 4)
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const inArt = x >= art.x && x < art.x + art.w && y >= art.y && y < art.y + art.h
      const px = inArt ? [200, 30, 30, 255] : field
      raw[i] = px[0]; raw[i + 1] = px[1]; raw[i + 2] = px[2]; raw[i + 3] = px[3]
    }
  }
  return sharp(raw, { raw: { width: W, height: W, channels: 4 } }).png().toBuffer()
}

async function artBox(png: Buffer, isArt: (r: number, g: number, b: number, a: number) => boolean) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  let x0 = info.width, x1 = -1
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    const i = (y * info.width + x) * 4
    if (isArt(data[i], data[i + 1], data[i + 2], data[i + 3])) { x0 = Math.min(x0, x); x1 = Math.max(x1, x) }
  }
  return { width: info.width, artWidth: x1 - x0 + 1 }
}
const red = (r: number, g: number) => r > 150 && g < 80

describe('trimMarginsToSquare', () => {
  it('only v4 Turbo is trimmed', () => {
    expect(trimsMargins('ideogram-ai/ideogram-v4-turbo')).toBe(true)
    expect(trimsMargins('ideogram-ai/ideogram-v3-turbo')).toBe(false)
    expect(trimsMargins(undefined)).toBe(false)
  })

  it('crops a small word banner on black to fill a square frame, art unscaled', async () => {
    const src = await frame(400, [0, 0, 0, 255], { x: 100, y: 170, w: 160, h: 60 })
    const r = await trimMarginsToSquare(src)
    expect(r.trimmed).toBe(true)
    const b = await artBox(r.buffer, red)
    expect(b.artWidth).toBe(160) // no resampling
    expect(b.width).toBe(r.height) // square
    expect(b.artWidth / b.width).toBeGreaterThan(0.9)
    // field kept: border is still solid black, so the colour key still works
    const { data } = await sharp(r.buffer).raw().toBuffer({ resolveWithObject: true })
    expect([data[0], data[1], data[2]]).toEqual([0, 0, 0])
  })

  it('keeps a transparent field transparent', async () => {
    const src = await frame(300, [0, 0, 0, 0], { x: 120, y: 120, w: 60, h: 40 })
    const r = await trimMarginsToSquare(src)
    expect(r.trimmed).toBe(true)
    const { data } = await sharp(r.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect(data[3]).toBe(0)
  })

  it('leaves art that already fills its frame alone', async () => {
    const src = await frame(200, [255, 255, 255, 255], { x: 6, y: 6, w: 188, h: 188 })
    const r = await trimMarginsToSquare(src)
    expect(r.trimmed).toBe(false)
    expect(r.buffer).toBe(src)
  })

  it('leaves a picture with no flat field alone', async () => {
    const raw = Buffer.alloc(120 * 120 * 3)
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) % 256
    const src = await sharp(raw, { raw: { width: 120, height: 120, channels: 3 } }).png().toBuffer()
    const r = await trimMarginsToSquare(src)
    expect(r.trimmed).toBe(false)
  })
})
