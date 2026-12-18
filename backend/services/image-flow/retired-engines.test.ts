import { describe, it, expect } from 'vitest'
import { MODELS, RETIRED_MODELS, getModel } from './models.js'
import { pickFanOutModels } from './worker-helpers.js'
import { route } from './router.js'

// Google shut Imagen 4 down on 2026-08-17. Replicate answers 422 "discontinued by its
// provider", and both model pages 404 (read 2026-12-18). Named here on purpose, so moving
// either one back into MODELS fails this file even if RETIRED_MODELS is edited too.
const DEAD = ['google/imagen-4-fast', 'google/imagen-4-ultra']

const BRIEFS: [prompt: string, style?: string][] = [
  ['a red dragon over a mountain'],
  ['realistic photo of a horse', 'realistic'],
  ['cinematic portrait of a firefighter'],
  ['cartoon cat mascot', 'cartoon'],
  ['family reunion shirt that says "Smith Family 2027"'],
  ['vintage motorcycle badge with lettering'],
]

describe('retired engines', () => {
  it('are out of the live list and on the retired one', () => {
    expect(MODELS.map((m) => m.id).filter((id) => DEAD.includes(id))).toEqual([])
    expect(RETIRED_MODELS.map((m) => m.id)).toEqual(expect.arrayContaining(DEAD))
  })

  it('are never picked for a standard picture, over 10,000 picks', () => {
    const retired = new Set([...DEAD, ...RETIRED_MODELS.map((m) => m.id)])
    const picked = new Set<string>()
    for (let i = 0; i < 10_000; i++) {
      const [prompt, style] = BRIEFS[i % BRIEFS.length]
      const ids = pickFanOutModels(prompt, style)
      expect(ids).toHaveLength(4)
      ids.forEach((id) => picked.add(id))
    }
    expect([...picked].filter((id) => retired.has(id))).toEqual([])
  })

  it('are never routed to by the admin image route', () => {
    const r = route({ purpose: 'product', modifiers: { tier: 'hero', photoreal: true } })
    expect(DEAD).not.toContain(r.model.id)
  })

  it('still resolve by id, so old pictures keep their label', () => {
    expect(getModel('google/imagen-4-fast')?.label).toBe('Imagen 4 Fast')
    expect(getModel('google/imagen-4-ultra')?.label).toBe('Imagen 4 Ultra')
  })
})
