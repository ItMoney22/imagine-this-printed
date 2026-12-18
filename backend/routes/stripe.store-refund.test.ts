// Refunding an order from a vendor's own store (task 3b8636bd), through the real POST /orders/:orderId/refund.
//
// The vendor was paid at the sale, so a refund that only pays the buyer back leaves ITP covering the vendor's share too.
// Stripe here is a stand-in that moves money the way its docs say (connect/destination-charges, read 2026-12-17): the
// whole charge goes to the vendor and the fee comes back out of it; a refund touches neither unless asked; asked, it
// takes both in proportion; and a refused request is repeated for a day under the same idempotency key.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import express from 'express'

type Row = Record<string, any>
const h = vi.hoisted(() => {
  const state = {
    tables: {} as Record<string, Record<string, any>[]>,
    charges: {} as Record<string, any>,
    calls: [] as any[][],
    reversals: [] as any[][],
    saved: new Map<string, any>(),
    /** 'debt' = Stripe lets the vendor's balance go below zero; 'refuse' = it refuses; or an error to throw. */
    lowBalance: 'debt' as 'debt' | 'refuse',
    fail: null as any,
  }
  const stripeError = (fields: any) => Object.assign(new Error(fields.message), fields)
  class FakeStripe {
    refunds = {
      create: async (params: any, options: any) => {
        state.calls.push([params, options])
        const before = state.saved.get(options.idempotencyKey)
        if (before?.error) throw before.error
        if (before) return before.refund
        if (state.fail) throw state.fail
        const c = state.charges[params.payment_intent ?? params.charge]
        const part = (whole: number) => (c.refunded + params.amount >= c.amount ? whole : Math.round((whole * (c.refunded + params.amount)) / c.amount))
        const pulled = params.reverse_transfer ? part(c.amount) - c.reversed : 0
        const feeBack = params.refund_application_fee ? part(c.fee) - c.feeRefunded : 0
        if (state.lowBalance === 'refuse' && c.vendor - pulled + feeBack < 0) {
          const error = stripeError({ statusCode: 400, type: 'StripeInvalidRequestError', code: 'balance_insufficient', message: 'Insufficient funds in the connected account.' })
          state.saved.set(options.idempotencyKey, { error })
          throw error
        }
        c.refunded += params.amount
        c.reversed += pulled
        c.feeRefunded += feeBack
        c.vendor += feeBack - pulled
        c.itp += pulled - feeBack - params.amount
        const refund = { id: `re_${state.calls.length}`, charge: 'ch_1', currency: 'usd', status: 'succeeded' }
        state.saved.set(options.idempotencyKey, { refund })
        return refund
      },
    }
    transfers = { createReversal: async (...args: any[]) => { state.reversals.push(args); return { id: 'trr_1' } } }
  }
  return { state, stripeError, FakeStripe }
})
vi.mock('stripe', () => ({ default: h.FakeStripe }))

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let patch: Row | null = null
  const hit = () => (h.state.tables[table] ||= []).filter(r => filters.every(f => f(r)))
  const run = () => {
    const rows = hit()
    if (patch) rows.forEach(r => Object.assign(r, structuredClone(patch)))
    return rows.map(r => structuredClone(r))
  }
  const one = async () => { const rows = run(); return { data: rows[0] ?? null, error: rows[0] ? null : { code: 'PGRST116', message: 'no row' } } }
  const b: any = {
    select: () => b, order: () => b, limit: () => b, or: () => b, is: () => b, gt: () => b, lt: () => b, lte: () => b, like: () => b,
    update: (p: Row) => { patch = p; return b },
    eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return b },
    neq: (c: string, v: unknown) => { filters.push(r => r[c] !== v); return b },
    in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return b },
    single: one,
    maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
    insert: (row: Row) => { (h.state.tables[table] ||= []).push(row); return b },
    then: (ok: any, bad: any) => Promise.resolve({ data: run(), error: null }).then(ok, bad),
  }
  return b
}
vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => query(t), rpc: async () => ({ data: null, error: null }) } }))
vi.mock('../middleware/supabaseAuth.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: (req: any, _res: any, next: any) => { req.user = { sub: 'admin-1' }; next() },
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}))
vi.mock('../services/merch-webhook.js', () => ({ sendMerchOrderEvent: async () => undefined }))

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.SUPABASE_JWT_SECRET ||= 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.STRIPE_SECRET_KEY = 'sk_test_store_refund'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_store_refund'

const { default: router } = await import('./stripe.js')
const { splitOrder } = await import('../lib/vendor-store-split.js')
const { vendorGivesBackCents } = await import('../lib/vendor-store-refund.js')

let server: Server
let base = ''
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/stripe', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server.close())

// The card's own example, worked out by the real store split: a $50.00 item, $7.80 shipping, a 10% fee.
const SPLIT = splitOrder([{ kind: 'own', unitCents: 5000, itpCostCents: 0, quantity: 1 }], { feePercent: 10, ownShippingCents: 780, itpShippingCents: 0 })
const STORE = { id: 'store-1', slug: 'crystal', name: 'Crystal’s', split: SPLIT }

const { state } = h
const order = () => state.tables.orders[0]
/** One paid order and the money as it stands right after the sale. */
function paid(metadata: Row, over: Row = {}) {
  state.tables = {
    orders: [{
      id: 'order-1', order_number: 'ITP-1', user_id: null, customer_email: 'buyer@example.test', source: 'web', total: 57.8, currency: 'USD',
      status: 'processing', payment_status: 'paid', payment_intent_id: 'pi_1', charge_id: 'ch_1', metadata, ...over,
    }],
  }
  const fee = metadata.vendor_store ? SPLIT.itpShareCents : 5780
  state.charges = { pi_1: { amount: 5780, fee, vendor: 5780 - fee, itp: fee, refunded: 0, reversed: 0, feeRefunded: 0 } }
}
const money = () => ({ vendor: state.charges.pi_1.vendor, itp: state.charges.pi_1.itp })
async function refund(body: Row = {}) {
  const res = await fetch(`${base}/api/stripe/orders/order-1/refund`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() as any }
}

beforeEach(() => {
  Object.assign(state, { tables: {}, charges: {}, calls: [], reversals: [], saved: new Map(), lowBalance: 'debt', fail: null })
})

describe('an order from a vendor’s own store', () => {
  beforeEach(() => paid({ vendor_store: STORE }, { source: 'store:crystal' }))

  it('starts with $45.00 at the vendor and $12.80 at ITP', () => {
    expect(money()).toEqual({ vendor: 4500, itp: 1280 })
  })

  it('full refund: the vendor gives back exactly their $45.00 and ITP covers only its own $12.80', async () => {
    const { status, body } = await refund()
    expect(status).toBe(200)
    expect(money()).toEqual({ vendor: 0, itp: 0 })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0][0]).toMatchObject({ payment_intent: 'pi_1', amount: 5780, reverse_transfer: true, refund_application_fee: true })
    expect(order()).toMatchObject({ status: 'refunded', payment_status: 'refunded' })
    expect(body.message).toContain('$45.00 of it came out of the vendor’s Stripe account (Crystal’s) and ITP covered $12.80.')
  })

  it('partial refund: $10.00 takes $7.79 from the vendor and $2.21 from ITP', async () => {
    const { body } = await refund({ amount: 10 })
    expect(money()).toEqual({ vendor: 4500 - 779, itp: 1280 - 221 })
    expect(order()).toMatchObject({ status: 'processing', payment_status: 'partially_refunded' })
    expect(body).toMatchObject({ partial: true, remainingRefundable: 47.8 })
    expect(body.message).toContain('$7.79 of it came out of the vendor’s Stripe account (Crystal’s) and ITP covered $2.21.')
  })

  it('partials that add up to the whole order leave nobody a cent out', async () => {
    for (const amount of [10, 0.01, 33.33]) expect((await refund({ amount })).status).toBe(200)
    const last = await refund()
    expect(last.body.refund.amount).toBe(14.46)
    // This refund's own part, not the running total.
    expect(last.body.message).toContain('$11.26 of it came out of the vendor’s Stripe account (Crystal’s) and ITP covered $3.20.')
    expect(money()).toEqual({ vendor: 0, itp: 0 })
    expect(order().payment_status).toBe('refunded')
  })

  it('a vendor who already spent the money goes into debt to Stripe, and the buyer is still paid back', async () => {
    state.charges.pi_1.vendor = 0
    expect((await refund()).status).toBe(200)
    expect(money()).toEqual({ vendor: -4500, itp: 0 })
  })

  it('if Stripe refuses for a low balance, nothing moves and the admin is told what to do', async () => {
    state.charges.pi_1.vendor = 0
    state.lowBalance = 'refuse'
    const { status, body } = await refund()
    expect(status).toBe(502)
    expect(body.error).toMatch(/^Nothing was refunded\. The vendor \(Crystal’s\) does not have the \$45\.00 they owe back in their Stripe balance right now\./)
    expect(money()).toEqual({ vendor: 0, itp: 1280 })
    expect(order()).toMatchObject({ status: 'processing', payment_status: 'paid' })
    expect(order().metadata.refunds).toBeUndefined()

    // The vendor's next sale covers it. Stripe would repeat the refusal for a day under the first key.
    state.charges.pi_1.vendor = 4500
    expect((await refund()).status).toBe(200)
    expect(money()).toEqual({ vendor: 0, itp: 0 })
    const [first, second] = state.calls.map(c => c[1].idempotencyKey)
    expect(first).toBe('itp-refund:order-1:0:5780')
    expect(second).toBe('itp-refund:order-1:0:5780:r1')
  })

  it.each([
    ['a timeout', { type: 'StripeConnectionError', message: 'socket hang up' }],
    ['a Stripe outage', { type: 'StripeAPIError', statusCode: 500, message: 'down' }],
    ['a key Stripe already used for a refund', { type: 'StripeIdempotencyError', statusCode: 400, message: 'Keys for idempotent requests can only be used with the same parameters' }],
  ])('keeps the same key after %s, so a refund that did go through is never paid twice', async (_what, error) => {
    state.fail = h.stripeError(error)
    expect((await refund()).body.error).toBe('Stripe refund failed')
    state.fail = null
    await refund()
    expect(state.calls.map(c => c[1].idempotencyKey)).toEqual(['itp-refund:order-1:0:5780', 'itp-refund:order-1:0:5780'])
  })

  it('does not touch a referral transfer: a store order has none', async () => {
    await refund()
    expect(state.reversals).toEqual([])
  })
})

describe('every other order', () => {
  const same = (amount: number, over: Row = {}, already = 0) => [
    { payment_intent: 'pi_1', amount, metadata: { orderId: 'order-1', orderNumber: 'ITP-1', refundedBy: 'admin-1', note: '' }, ...over },
    { idempotencyKey: `itp-refund:order-1:${already}:${amount}` },
  ]

  it('sends Stripe exactly the call it sent before, full and partial', async () => {
    paid({})
    const partial = await refund({ amount: 10, reason: 'requested_by_customer', note: 'late' })
    const full = await refund()
    expect(state.calls).toStrictEqual([
      same(1000, { reason: 'requested_by_customer', metadata: { orderId: 'order-1', orderNumber: 'ITP-1', refundedBy: 'admin-1', note: 'late' } }),
      same(4780, {}, 1000),
    ])
    expect(partial.body.message).toBe('Refunded $10.00. Partial refunds do not reverse store credit, inventory, or creator margins.')
    expect(full.body.message).not.toMatch(/vendor/)
  })

  it('a refusal reads the way it did before, and nothing is written on the order', async () => {
    paid({})
    state.fail = h.stripeError({ statusCode: 400, type: 'StripeInvalidRequestError', message: 'Insufficient funds' })
    expect(await refund()).toEqual({ status: 502, body: { error: 'Stripe refund failed', message: 'Insufficient funds' } })
    expect(order().metadata).toEqual({})
  })

  it('an order through a store’s referral link: the same call, and the referral cut is reversed exactly once', async () => {
    paid({ store_referral: { storefront_id: 'store-1', slug: 'crystal', code: 'CRYSTAL', cut: { status: 'paid', transfer_id: 'tr_ref', amount_cents: 500, percent: 10, base_cents: 5000, updated_at: '' } } })
    await refund()
    expect(state.calls).toStrictEqual([same(5780)])
    expect(state.reversals).toHaveLength(1)
    expect(state.reversals[0][0]).toBe('tr_ref')
    expect(order().metadata.store_referral.cut.status).toBe('reversed')
    expect((await refund()).status).toBe(409)
    expect(state.reversals).toHaveLength(1)
  })
})

describe('the vendor’s part of a refund', () => {
  it('never takes more than the vendor kept, whatever the split, code or amount', () => {
    for (const fee of [0, 7, 10, 33]) for (const unit of [999, 2500, 5000]) for (const code of [null, { kind: 'percent' as const, amount: 15 }]) {
      const split = splitOrder([{ kind: 'own', unitCents: unit, itpCostCents: 0, quantity: 2 }, { kind: 'itp', unitCents: 2500, itpCostCents: 1387, quantity: 1 }], { feePercent: fee, ownShippingCents: 613, itpShippingCents: 780 }, code)
      let last = 0
      for (let refunded = 0; refunded <= split.totalCents; refunded++) {
        const vendor = vendorGivesBackCents(split, refunded)
        if (vendor < last || vendor > refunded || vendor > split.vendorShareCents) throw new Error(`${vendor} of ${refunded}`)
        last = vendor
      }
      expect(last).toBe(split.vendorShareCents)
    }
  })
})
