import { describe, it, expect } from 'vitest'
import { MIN_MARGIN, marginAtDeepestPack } from '../../config/itc-pricing.js'
import { buildInput } from './input-builder.js'
import { MODELS, brandFor, getModel } from './models.js'
import { pickFanOutModels } from './worker-helpers.js'

// A customer's standard picture is 15 ITC whichever engine draws it, so the dearest engine the
// picker can draw must still keep 20% (David 2026-12-19: keep 15, swap the one dear engine).
const STANDARD_PICTURE_ITC = 15
const QUALITY = 'ideogram-ai/ideogram-v3-quality'
const V3_TURBO = 'ideogram-ai/ideogram-v3-turbo'
// Out-spelled v3 Turbo 14 of 16 to 4 of 16 at the same $0.03 (task b808194f).
const V4_TURBO = 'ideogram-ai/ideogram-v4-turbo'

const BRIEFS: [prompt: string, style?: string][] = [
  ['a red dragon over a mountain'],
  ['realistic photo of a horse', 'realistic'],
  ['cinematic portrait of a firefighter'],
  ['cartoon cat mascot', 'cartoon'],
  ['family reunion shirt that says "Smith Family 2027"'],
  ['vintage motorcycle badge with lettering'],
  ['cartoon mascot that says "Go Team"', 'cartoon'],
  ['photo of a trophy with the text "Champions"', 'realistic'],
]

function picks(n: number): Set<string> {
  const picked = new Set<string>()
  for (let i = 0; i < n; i++) pickFanOutModels(...BRIEFS[i % BRIEFS.length]).forEach((id) => picked.add(id))
  return picked
}

describe('what a 15 ITC standard picture can cost us', () => {
  it('every engine the picker draws keeps 20% at the deepest pack, over 20,000 picks', () => {
    const under = [...picks(20_000)].filter(
      (id) => marginAtDeepestPack(STANDARD_PICTURE_ITC, getModel(id)!.costPerImageUsd) < MIN_MARGIN
    )
    expect(under).toEqual([])
  })

  it('never draws Ideogram v3 Quality or v3 Turbo, and does draw v4 Turbo for a picture with words', () => {
    const picked = picks(20_000)
    expect(picked).not.toContain(QUALITY)
    expect(picked).not.toContain(V3_TURBO)
    expect(picked).toContain(V4_TURBO)
  })

  it('charges the same 15 ITC picture for v4 Turbo, at the same $0.03 as v3 Turbo', () => {
    expect(getModel(V4_TURBO)!.costPerImageUsd).toBe(getModel(V3_TURBO)!.costPerImageUsd)
  })

  it('asks v4 Turbo for a square by resolution, since it has no aspect_ratio', () => {
    expect(buildInput(getModel(V4_TURBO)!, { prompt: 'x' })).toEqual({ prompt: 'x', resolution: '2048x2048' })
  })

  it("lists Wan 2.7 and Seedream 4.5 at Replicate's prices (read 2026-12-19)", () => {
    expect(getModel('wan-video/wan-2.7-image-pro')!.costPerImageUsd).toBe(0.03)
    expect(getModel('bytedance/seedream-4.5')!.costPerImageUsd).toBe(0.04)
  })

  it('keeps v3 Quality and v3 Turbo for an admin to cast by id, under the same customer name', () => {
    expect(MODELS.map((m) => m.id)).toEqual(expect.arrayContaining([QUALITY, V3_TURBO]))
    expect(brandFor(V4_TURBO)).toBe(brandFor(QUALITY))
    expect(brandFor(V3_TURBO)).toBe(brandFor(QUALITY))
    expect(buildInput(getModel(V3_TURBO)!, { prompt: 'x' })).toEqual(buildInput(getModel(QUALITY)!, { prompt: 'x' }))
  })
})
