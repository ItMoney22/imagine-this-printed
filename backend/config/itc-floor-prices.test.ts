import { describe, it, expect } from 'vitest'
import {
  DEEPEST_PACK_NET_USD_PER_ITC,
  DEEPEST_PACK_USD_PER_ITC,
  FLOOR_ITC,
  FLOOR_WORST_COST_USD,
  LIST_ITC,
  MIN_MARGIN,
  floorItc,
  marginAtDeepestPack,
  noLossItc,
  floorCost,
  voiceLineItc,
  VOICE_CHARS_PER_10S,
} from './itc-pricing'

// Money audit 2026-11-27, ITP lines P2-P5 (David: "make sure we don't lose money at all").
// A price must cover the worst vendor cost x 1.2 even when the ITC came from the deepest
// pack (10,000 ITC for $70) after Stripe's 2.9% + 30c.

describe('the deepest pack sets the floor', () => {
  it('is 10,000 ITC for $70 less Stripe: 0.6767 cents of real money per ITC', () => {
    expect(DEEPEST_PACK_NET_USD_PER_ITC).toBeCloseTo((70 - 70 * 0.029 - 0.3) / 10000, 10)
  })

  it('noLossItc rounds up so the price never lands under cost x 1.2', () => {
    for (const cost of [0.001, 0.008, 0.026, 0.034, 0.5, 1.37]) {
      const itc = noLossItc(cost)
      expect(itc * DEEPEST_PACK_NET_USD_PER_ITC).toBeGreaterThanOrEqual(cost * 1.2)
      expect((itc - 1) * DEEPEST_PACK_NET_USD_PER_ITC).toBeLessThan(cost * 1.2)
    }
  })
})

describe('P2-P5 prices', () => {
  it('Reimagine (Standard) is 7 ITC, not 1 (nano-banana-2-lite $0.034 an image)', () => {
    expect(FLOOR_WORST_COST_USD.reimagine_standard).toBe(0.034)
    expect(FLOOR_ITC.reimagine_standard).toBe(7)
  })

  it('the room / wall shot lists at 10 ITC and can never go under 5 ($0.026)', () => {
    expect(FLOOR_ITC.room_mockup).toBe(5)
    expect(LIST_ITC.room_mockup).toBe(10)
    expect(marginAtDeepestPack(10, FLOOR_WORST_COST_USD.room_mockup)).toBeGreaterThan(0.6)
  })

  it('a voice line is 2 ITC per started 10 seconds, not free ($0.008 per 10 s)', () => {
    expect(FLOOR_ITC.voice_line).toBe(2)
  })

  it('3D model conversion is 90 ITC, not 89 (Tripo $0.50): 89 kept 19.7%, under the 20% rule', () => {
    expect(marginAtDeepestPack(89, 0.5)).toBeLessThan(MIN_MARGIN)
    expect(FLOOR_ITC['3d_convert']).toBe(90)
  })

  it('a try-on is 14 ITC and Premium (2 poses) is 27, not 10 and 25 (FASHN $0.075 a pose)', () => {
    expect(FLOOR_ITC.tryon_standard).toBe(14)
    expect(FLOOR_ITC.tryon_premium).toBe(27)
  })

  it('every floor keeps 20% at the deepest pack, and one ITC less breaks a rule', () => {
    expect(DEEPEST_PACK_USD_PER_ITC).toBeCloseTo(0.007, 10)
    for (const cost of [...Object.values(FLOOR_WORST_COST_USD), 0.001, 0.07, 1.37]) {
      const itc = floorItc(cost)
      expect(marginAtDeepestPack(itc, cost)).toBeGreaterThanOrEqual(MIN_MARGIN - 1e-9)
      const oneLess = marginAtDeepestPack(itc - 1, cost) < MIN_MARGIN || itc - 1 < noLossItc(cost)
      expect(oneLess).toBe(true)
    }
  })

  it('every floor covers its cost x 1.2 at the deepest pack', () => {
    for (const key of Object.keys(FLOOR_ITC) as (keyof typeof FLOOR_ITC)[]) {
      expect(FLOOR_ITC[key] * DEEPEST_PACK_NET_USD_PER_ITC).toBeGreaterThanOrEqual(FLOOR_WORST_COST_USD[key] * 1.2)
    }
  })
})

describe('floorCost: a database price or a promo can never go under the floor', () => {
  it('keeps a database price that is above the floor', () => {
    expect(floorCost('3d_convert', 120)).toBe(120)
  })

  it('lifts a stale or promo price to the floor', () => {
    expect(floorCost('reimagine_standard', 1)).toBe(7)
    expect(floorCost('3d_convert', 0)).toBe(90)
    expect(floorCost('3d_convert', 89)).toBe(90)
    expect(floorCost('room_mockup', null)).toBe(5)
    expect(floorCost('room_mockup', undefined)).toBe(5)
  })
})

describe('voiceLineItc: 2 ITC per started 10 seconds of speech', () => {
  it('counts 10 seconds as 125 characters', () => {
    expect(VOICE_CHARS_PER_10S).toBe(125)
  })

  it('charges one block for a short line and adds a block per started 125 characters', () => {
    expect(voiceLineItc('Hi!')).toBe(2)
    expect(voiceLineItc('a'.repeat(125))).toBe(2)
    expect(voiceLineItc('a'.repeat(126))).toBe(4)
    expect(voiceLineItc('a'.repeat(600))).toBe(10)
  })
})
