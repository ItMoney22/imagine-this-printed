import { describe, expect, it } from 'vitest'
import { chartTop, earningsByMonth, formatCents, salesByMonth } from './vendor-payouts'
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

describe('salesByMonth', () => {
  const sold = (date: string, saleCents: number | null, status: VendorSale['status'] = 'wallet') => ({ ...sale(date, 1), saleCents, status })

  it('is zero and zero when nothing sold', () => {
    expect(salesByMonth([], NOW)).toEqual({ thisMonthCents: 0, lastMonthCents: 0 })
  })

  it('adds what buyers paid, this month apart from last, across a new year', () => {
    const sales = [sold('2026-01-01T00:00:00', 2500), sold('2026-01-31T23:59:00', 1000), sold('2025-12-31T23:59:00', 700), sold('2025-11-30T12:00:00', 9999), sold('2025-01-15T12:00:00', 9999)]
    expect(salesByMonth(sales, new Date(2026, 0, 31))).toEqual({ thisMonthCents: 3500, lastMonthCents: 700 })
  })

  it('leaves out refunded and disputed sales, and a referral, whose sale was not theirs', () => {
    const sales = [sold('2026-12-02T12:00:00', 2500), sold('2026-12-03T12:00:00', 800, 'refunded'), sold('2026-12-04T12:00:00', 900, 'disputed'), sold('2026-12-05T12:00:00', null, 'stripe')]
    expect(salesByMonth(sales, NOW)).toEqual({ thisMonthCents: 2500, lastMonthCents: 0 })
  })
})

it('chartTop is a round amount the tallest bar fits under', () => {
  expect([0, 999, 1000, 1001, 4000, 4575, 10000, 10001, 123456].map(chartTop)).toEqual([1000, 1000, 1000, 2000, 4000, 6000, 10000, 20000, 200000])
})

it('formatCents writes dollars and cents', () => {
  expect([0, 4000, 123456].map(formatCents)).toEqual(['$0.00', '$40.00', '$1,234.56'])
})
