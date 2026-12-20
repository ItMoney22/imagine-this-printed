// Trim the empty field around a generated picture before it is placed anywhere
// (task ced65de5, 2026-12-19).
//
// Imagination Station places a picture at its WHOLE FRAME's size (6 in on the
// long side by default) and /sheets/:id/render scales that whole frame into the
// 300 DPI print file. Nothing on that path trims, so the empty field around the
// art prints as empty film: art that fills half its frame prints half as wide.
//
// Ideogram v4 Turbo draws words smaller in its frame than v3 Turbo did (32
// measured pictures: art width 38-87% of the frame, v3 54-100%). So its pictures
// are cropped to the art and squared back up on their own field here, right
// after generation, and everything downstream (gallery, sheet, background
// removal, mockup, print file) gets the trimmed frame. Only engines listed in
// TRIM_MARGIN_MODELS are touched, so every other engine's pictures are unchanged.
//
// The field is kept (squared, solid, around the art), not cut away: the colour
// key in background-removal.ts reads the border ring to find it.

import sharp from 'sharp'
import { alreadyTransparent, detectSolidBg } from './bg-key.js'

/** Engines whose pictures are trimmed to the art. */
export const TRIM_MARGIN_MODELS: ReadonlySet<string> = new Set(['ideogram-ai/ideogram-v4-turbo'])

export function trimsMargins(modelId: string | undefined | null): boolean {
  return !!modelId && TRIM_MARGIN_MODELS.has(modelId)
}

export interface TrimResult {
  buffer: Buffer
  trimmed: boolean
  /** Why it was or wasn't trimmed, for the log. */
  reason: string
  /** The art's box in the ORIGINAL frame. */
  box?: { left: number; top: number; width: number; height: number }
  width: number
  height: number
}

export interface TrimOptions {
  /** Field left on each side of the art, as a share of the new frame. */
  pad?: number
  /** Skip the trim unless the art's long side grows by at least this share. */
  minGain?: number
}

/** How far off the field a pixel must be to count as art. */
const ART_TOL = 40

/**
 * Crop to the art and square the frame back up on the picture's own field.
 * Never scales the art (no pixels invented or lost). A picture with no solid or
 * transparent field (a scene, a photo, a full-bleed panel) is returned as is.
 */
export async function trimMarginsToSquare(input: Buffer, opts: TrimOptions = {}): Promise<TrimResult> {
  const pad = opts.pad ?? 0.04
  const minGain = opts.minGain ?? 0.08

  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const W = info.width, H = info.height
  const unchanged = (reason: string): TrimResult => ({ buffer: input, trimmed: false, reason, width: W, height: H })

  const clear = await alreadyTransparent(input)
  const solid = clear ? null : await detectSolidBg(input)
  if (!clear && !solid) return unchanged('no solid or transparent field')

  // The field's own colour, from the border ring (median per channel).
  let field: [number, number, number, number] = [0, 0, 0, 0]
  if (!clear) {
    const rs: number[] = [], gs: number[] = [], bs: number[] = []
    const step = Math.max(1, Math.floor(Math.min(W, H) / 256))
    const ring = (x: number, y: number) => { const i = (y * W + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]) }
    for (let x = 0; x < W; x += step) { ring(x, 0); ring(x, H - 1) }
    for (let y = 0; y < H; y += step) { ring(0, y); ring(W - 1, y) }
    const med = (a: number[]) => a.sort((p, q) => p - q)[a.length >> 1]
    field = [med(rs), med(gs), med(bs), 255]
  }

  let x0 = W, y0 = H, x1 = -1, y1 = -1
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      if (data[i + 3] < 24) continue
      if (!clear) {
        const d = Math.max(Math.abs(data[i] - field[0]), Math.abs(data[i + 1] - field[1]), Math.abs(data[i + 2] - field[2]))
        if (d <= ART_TOL) continue
      }
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  if (x1 < 0) return unchanged('no art found')

  const bw = x1 - x0 + 1, bh = y1 - y0 + 1
  const side = Math.round(Math.max(bw, bh) / (1 - 2 * pad))
  const box = { left: x0, top: y0, width: bw, height: bh }
  // Art's long side as a share of the frame, before and after.
  const before = Math.max(bw / W, bh / H)
  const after = Math.max(bw, bh) / side
  if (after - before < minGain) return { ...unchanged('art already fills the frame'), box }

  const left = Math.floor((side - bw) / 2), top = Math.floor((side - bh) / 2)
  const background = { r: field[0], g: field[1], b: field[2], alpha: clear ? 0 : 1 }
  const buffer = await sharp(input)
    .ensureAlpha()
    .extract(box)
    .extend({ left, top, right: side - bw - left, bottom: side - bh - top, background })
    .png()
    .toBuffer()
  return { buffer, trimmed: true, reason: `art ${Math.round(before * 100)}% -> ${Math.round(after * 100)}% of the frame`, box, width: side, height: side }
}
