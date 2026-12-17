import { apiFetch } from '../lib/api'
import type { VendorPayoutsData, VendorSale, VendorSaleStatus } from '../types'

/** The signed-in vendor's own sales, earnings and cash-outs. Throws when they can't be read: never zeros for a failure. */
export const loadVendorPayouts = (): Promise<VendorPayoutsData> => apiFetch('/api/vendor/payouts')

export const formatCents = (cents: number): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100)

export const SALE_STATUS_LABEL: Record<VendorSaleStatus, string> = {
  stripe: 'Sent to your Stripe',
  wallet: 'In your Wallet',
  not_paid: 'Not paid yet',
  refunded: 'Refunded',
  disputed: 'Disputed',
}

export interface MonthEarnings {
  key: string
  label: string
  name: string
  cents: number
}

const MIN_MONTHS = 6
const MAX_MONTHS = 12

const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth()

/** What buyers paid for the vendor's items this month and last. A refunded or disputed sale counts for nothing. */
export function salesByMonth(sales: VendorSale[], now: Date = new Date()): { thisMonthCents: number; lastMonthCents: number } {
  const inMonth = (month: number) => sales
    .filter(sale => sale.status !== 'refunded' && sale.status !== 'disputed' && monthIndex(new Date(sale.date)) === month)
    .reduce((sum, sale) => sum + (sale.saleCents ?? 0), 0)
  return { thisMonthCents: inMonth(monthIndex(now)), lastMonthCents: inMonth(monthIndex(now) - 1) }
}

/** Earnings per month up to this one: back to the first sale, at least six months and at most twelve. */
export function earningsByMonth(sales: VendorSale[], now: Date = new Date()): MonthEarnings[] {
  const totals = new Map<number, number>()
  for (const sale of sales) {
    const month = monthIndex(new Date(sale.date))
    totals.set(month, (totals.get(month) || 0) + sale.earningsCents)
  }
  const last = monthIndex(now)
  const first = Math.min(...totals.keys(), last)
  const count = Math.min(MAX_MONTHS, Math.max(MIN_MONTHS, last - first + 1))
  return Array.from({ length: count }, (_, i) => {
    const month = last - count + 1 + i
    const date = new Date(Math.floor(month / 12), month % 12, 1)
    return {
      key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`,
      label: date.toLocaleDateString('en-US', { month: 'short' }),
      name: date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
      cents: totals.get(month) || 0,
    }
  })
}

/** A round number of dollars, in cents, at or above the tallest bar and easy to halve: $10, $20, $40, $60, $80, $100... */
export function chartTop(cents: number): number {
  const step = 10 ** Math.max(3, Math.floor(Math.log10(Math.max(1, cents))))
  return step * ([1, 2, 4, 6, 8, 10].find(m => cents <= m * step) ?? 10)
}
