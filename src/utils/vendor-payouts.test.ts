import { describe, expect, it } from 'vitest'
import { chartTop, earningsByMonth, formatCents } from './vendor-payouts'
import type { VendorSale } from '../types'

const NOW = new Date(2026, 11, 17)
const sale = (date: string, earningsCents: number): VendorSale => ({
  id: date, orderNumber: 'ITP-1', date, lane: 'store', items: 'Tee', saleCents: earningsCents, keptCents: 0, earningsCents, status: 'stripe',
})

describe('earningsByMonth', () => {
  it('is six empty months when nothing sold', () => {
    const months = earningsByMonth([], NOW)
    expect(months.map(m => m.label)).toEqual(['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])
    expect(months.every(m => m.cents === 0)).toBe(true)
  })

  it('puts each sale in its own month, across a new year', () => {
    const months = earningsByMonth([sale('2026-01-15T12:00:00', 500), sale('2026-01-20T12:00:00', 250), sale('2025-12-15T12:00:00', 100)], new Date(2026, 0, 31))
    expect(months.slice(-2).map(m => [m.key, m.cents])).toEqual([['2025-12', 100], ['2026-01', 750]])
  })

  it('goes back to the first sale, and no further than twelve months', () => {
    expect(earningsByMonth([sale('2026-04-10T12:00:00', 1)], NOW)[0].key).toBe('2026-04')
    const old = earningsByMonth([sale('2024-04-10T12:00:00', 999)], NOW)
    expect(old).toHaveLength(12)
    expect(old.every(m => m.cents === 0)).toBe(true)
  })
})

it('chartTop is a round amount the tallest bar fits under', () => {
  expect([0, 999, 1000, 1001, 4000, 4575, 10000, 10001, 123456].map(chartTop)).toEqual([1000, 1000, 1000, 2000, 4000, 6000, 10000, 20000, 200000])
})

it('formatCents writes dollars and cents', () => {
  expect([0, 4000, 123456].map(formatCents)).toEqual(['$0.00', '$40.00', '$1,234.56'])
})
