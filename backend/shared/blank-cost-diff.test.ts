import { describe, it, expect } from 'vitest'
import { diffBlankCosts, hasBlankCostFindings, type BlankCostFile } from './blank-cost-diff.js'

const file = (colors: Record<string, Record<string, number>>): BlankCostFile => ({
  tiers: { standard: { colors } },
})

describe('diffBlankCosts', () => {
  const before = file({ Black: { S: 3, M: 3, '2XL': 5 }, White: { S: 2.5, M: 2.5 } })

  it('is quiet when nothing changed', () => {
    const d = diffBlankCosts(before, file({ Black: { S: 3, M: 3, '2XL': 5 }, White: { S: 2.5, M: 2.5 } }))
    expect(hasBlankCostFindings(d)).toBe(false)
  })

  it('flags a move over 5% in either direction, not one at or under it', () => {
    const d = diffBlankCosts(before, file({ Black: { S: 3.2, M: 3.16, '2XL': 4.5 }, White: { S: 2.5, M: 2.5 } }))
    // S +6.7%, M +5.3%, 2XL -10%
    expect(d.moves.map((m) => `${m.color}/${m.size}`).sort()).toEqual(['Black/2XL', 'Black/M', 'Black/S'])
    const exact = diffBlankCosts(before, file({ Black: { S: 3.15, M: 3, '2XL': 5 }, White: { S: 2.5, M: 2.5 } }))
    expect(exact.moves).toEqual([]) // exactly +5% is not over 5%
  })

  it('reports a size Jiffy stopped listing, with its last cost', () => {
    const d = diffBlankCosts(before, file({ Black: { S: 3, M: 3 }, White: { S: 2.5, M: 2.5 } }))
    expect(d.dropped).toEqual([{ tier: 'standard', color: 'Black', size: '2XL', lastCost: 5 }])
  })

  it('reports a whole colour that vanished once, not as every size', () => {
    const d = diffBlankCosts(before, file({ Black: { S: 3, M: 3, '2XL': 5 } }))
    expect(d.droppedColors).toEqual([{ tier: 'standard', color: 'White' }])
    expect(d.dropped).toEqual([])
  })

  it('has nothing to compare on a first capture', () => {
    expect(hasBlankCostFindings(diffBlankCosts(null, before))).toBe(false)
  })

  it('a brand new colour or size is not a finding', () => {
    const d = diffBlankCosts(
      before,
      file({ Black: { S: 3, M: 3, '2XL': 5, '3XL': 6 }, White: { S: 2.5, M: 2.5 }, Red: { S: 3 } })
    )
    expect(hasBlankCostFindings(d)).toBe(false)
  })
})
