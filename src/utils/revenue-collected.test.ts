import { describe, it, expect } from 'vitest'
import { revenueCollected } from './revenue-collected'

const order = (id: string, total: number | string) => ({ id, total })
const invoice = (status: string, subtotal_cents: number, order_id: string | null = null) => ({ status, subtotal_cents, order_id })

describe('revenueCollected (task 1af37caf)', () => {
  it('adds a paid invoice to the paid orders', () => {
    const r = revenueCollected([order('a', 53.51)], [invoice('paid', 10_000)])
    expect(r.total).toBeCloseTo(153.51, 2)
    expect(r.paidInvoices).toBe(1)
  })

  it('counts only paid invoices: sent, overdue, void and draft are not money in', () => {
    const r = revenueCollected([], ['sent', 'overdue', 'void', 'draft', 'uncollectible'].map(s => invoice(s, 9_900)))
    expect(r.total).toBe(0)
    expect(r.paidInvoices).toBe(0)
  })

  it('counts the order, once, when a paid invoice points at a paid order', () => {
    const r = revenueCollected([order('a', 100)], [invoice('paid', 10_000, 'a')])
    expect(r.total).toBe(100)
    expect(r.paidInvoices).toBe(0)
  })

  it('counts the invoice when the order it points at was never paid or was reversed', () => {
    const r = revenueCollected([], [invoice('paid', 10_000, 'unpaid-order')])
    expect(r.total).toBe(100)
    expect(r.paidInvoices).toBe(1)
  })

  it('takes string totals and junk amounts without NaN', () => {
    const r = revenueCollected([order('a', '20.50')], [invoice('paid', Number.NaN)])
    expect(r.total).toBeCloseTo(20.5, 2)
  })

  it('survives no invoices at all, which is what a failed invoice read hands it', () => {
    expect(revenueCollected([order('a', 10)], null).total).toBe(10)
  })
})
