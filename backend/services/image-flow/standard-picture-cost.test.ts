import { describe, it, expect } from 'vitest'
import { MIN_MARGIN, marginAtDeepestPack } from '../../config/itc-pricing.js'
import { buildInput } from './input-builder.js'
import { MODELS, brandFor, getModel } from './models.js'
import { pickFanOutModels } from './worker-helpers.js'

// A customer's standard picture is 15 ITC whichever engine draws it, so the dearest engine the
// picker can draw must still keep 20% (David 2026-12-19: keep 15, swap the one dear engine).
const STANDARD_PICTURE_ITC = 15
const QUALITY = 'ideogram-ai/ideogram-v3-quality'
const TURBO = 'ideogram-ai/ideogram-v3-turbo'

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

  it('never draws Ideogram v3 Quality, and does draw v3 Turbo for a picture with words', () => {
    const picked = picks(20_000)
    expect(picked).not.toContain(QUALITY)
    expect(picked).toContain(TURBO)
  })

  it('keeps v3 Quality for an admin to cast by id, under the same customer name', () => {
    expect(MODELS.map((m) => m.id)).toContain(QUALITY)
    expect(brandFor(TURBO)).toBe(brandFor(QUALITY))
    expect(buildInput(getModel(TURBO)!, { prompt: 'x' })).toEqual(buildInput(getModel(QUALITY)!, { prompt: 'x' }))
  })
})
