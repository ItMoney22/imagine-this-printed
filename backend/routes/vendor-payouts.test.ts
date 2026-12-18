import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'

// GET /api/vendor/payouts (task deb5fa17). The page used to show a fixed list: a brand new vendor saw $439.87 earned
// and $219.27 "available". Runs the REAL router and the real cashable-ITC rule on an ephemeral port; only the
// database, Stripe and auth are faked. What must hold:
//   * a vendor with no sales gets zeros, one with a sale gets that sale, from each of the four places a sale can be;
//   * nobody sees another vendor's money;
//   * a database error is an error, never a page of zeros.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_fake'

let tables: Record<string, any[]> = {}
let broken: string | null = null

/** 'metadata->store_referral->>storefront_id' reads into the JSON the way PostgREST does. */
const cell = (row: any, path: string) => path.split(/->>?/).reduce((v, k) => v?.[k], row)

function builder(table: string) {
  let cols: string[] = []
  const filters: ((r: any) => boolean)[] = []
  let window: [number, number] | null = null
  const answer = () => {
    if (broken === table) return { data: null, error: { message: `${table} is down` } }
    const rows = (tables[table] ?? []).filter(r => filters.every(f => f(r)))
    // Live answers 42703 for a column that does not exist; order_items.total is the one that bit /analytics.
    if (table === 'order_items' && cols.includes('total')) return { data: null, error: { message: 'column order_items.total does not exist' } }
    return { data: window ? rows.slice(window[0], window[1] + 1) : rows.slice(0, 1000), error: null }
  }
  const one = async () => { const a = answer(); return a.error ? a : { data: a.data![0] ?? null, error: null } }
  const b: any = {
    select: (c: string) => { cols = c.split(',').map(s => s.trim()); return b },
    neq: (c: string, v: any) => { filters.push(r => cell(r, c) !== v); return b },
    eq: (c: string, v: any) => { filters.push(r => cell(r, c) === v); return b },
    in: (c: string, v: any[]) => { filters.push(r => v.includes(cell(r, c))); return b },
    order: () => b,
    range: (from: number, to: number) => { window = [from, to]; return b },
    single: one,
    maybeSingle: one,
    then: (ok: any, err: any) => Promise.resolve(answer()).then(ok, err),
  }
  return b
}

let signedInAs = 'vendor-1'
vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => builder(t) } }))
vi.mock('../middleware/supabaseAuth.js', () => ({ requireAuth: (q: any, _s: any, n: any) => { q.user = { sub: signedInAs }; n() } }))
vi.mock('../lib/role-cache.js', () => ({ getCachedRole: async () => 'vendor' }))
vi.mock('../services/store-reminders.js', () => ({ payoutsReady: async (id: string | null) => id === 'acct_ready' }))

let base = ''
let server: any
beforeAll(async () => {
  const { default: router } = await import('./vendor-analytics.js')
  const app = express()
  app.use('/api/vendor', router)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => server?.close())

const get = async (path = '/payouts') => {
  const r = await fetch(`${base}/api/vendor${path}`)
  return { status: r.status, body: await r.json() }
}

beforeEach(() => {
  signedInAs = 'vendor-1'
  broken = null
  tables = { user_wallets: [{ user_id: 'vendor-1', itc_balance: 500 }, { user_id: 'vendor-2', itc_balance: 0 }] }
})

const order = (id: string, more: any = {}) => ({
  id, order_number: `ITP-${id}`, status: 'processing', payment_status: 'paid', source: 'web', created_at: '2026-12-01T10:00:00Z', paid_at: '2026-12-02T10:00:00Z', metadata: {}, ...more,
})

const STORE = { id: 'store-1', slug: 'crystal', name: 'Crystal’s', status: 'live', fee_percent: 10, stripe_account_id: 'acct_ready', owner_user_id: 'vendor-1' }
/** Two $25.00 shirts she made, a $5.00 code, $7.80 shipping: ITP keeps 10% of $50.00 plus the shipping. */
const storeOrder = (id: string, more: any = {}) => order(id, {
  source: 'store:crystal',
  metadata: {
    vendor_store: { id: 'store-1', split: { subtotalCents: 5000, discountCents: 500, shippingCents: 780, totalCents: 5280, itpShareCents: 1280, vendorShareCents: 4000 } },
    items: [{ name: 'Grinch Tee', price: 25, quantity: 2 }],
  },
  ...more,
})

describe('a vendor with no sales', () => {
  it('sees zero everywhere, and none of the old made-up numbers', async () => {
    const { status, body } = await get()
    expect(status).toBe(200)
    expect(body.summary).toEqual({
      salesCount: 0, salesCents: 0, keptCents: 0, referralCents: 0, earningsCents: 0, stripeCents: 0, walletCents: 0, notPaidCents: 0,
    })
    expect(body.sales).toEqual([])
    expect(body.cashouts).toEqual([])
    expect(body.topProducts).toEqual([])
    expect(body.stores).toEqual([])
    // 500 ITC sit in the wallet, but none of it was earned, so none of it can be withdrawn.
    expect(body.wallet).toEqual({ availableCents: 0, minimumCents: 5000, cashoutReady: false })
    expect(JSON.stringify(body)).not.toMatch(/439\.87|219\.27|80\.54|140\.06|15\.2|order_1|payout_1/)
  })

  it('is not shown money that belongs to another vendor', async () => {
    tables.vendor_storefronts = [{ ...STORE, owner_user_id: 'vendor-2' }]
    tables.orders = [storeOrder('a'), order('b'), order('c')]
    tables.user_product_royalties = [{ id: 'r1', user_id: 'vendor-2', product_id: 'p1', order_id: 'b', amount_cents: 900, status: 'credited', metadata: {} }]
    tables.itc_cashout_requests = [{ id: 'x', user_id: 'vendor-2', net_amount_usd: 50, status: 'paid', created_at: '2026-12-01T00:00:00Z' }]
    const { body } = await get()
    expect(body.sales).toEqual([])
    expect(body.cashouts).toEqual([])
    expect(body.summary.earningsCents).toBe(0)
  })
})

describe('a sale in her own store', () => {
  beforeEach(() => { tables.vendor_storefronts = [STORE] })

  it('shows the share Stripe sent her, and it is not offered for withdrawal a second time', async () => {
    tables.orders = [storeOrder('a')]
    const { body } = await get()
    expect(body.sales).toEqual([{
      id: 'store:a', orderNumber: 'ITP-a', date: '2026-12-02T10:00:00Z', lane: 'store', items: '2 x Grinch Tee',
      saleCents: 4500, keptCents: 500, earningsCents: 4000, status: 'stripe',
    }])
    expect(body.summary).toMatchObject({ salesCount: 1, salesCents: 4500, keptCents: 500, earningsCents: 4000, stripeCents: 4000, notPaidCents: 0 })
    expect(body.wallet.availableCents).toBe(0)
    expect(body.topProducts).toEqual([{ id: null, name: 'Grinch Tee', quantity: 2, salesCents: 5000 }])
    expect(body.stores).toEqual([{ slug: 'crystal', name: 'Crystal’s', status: 'live', feePercent: 10, hasAccount: true, payoutsReady: true }])
  })

  it('still counts a cancelled order until it is refunded, because her share is already in her Stripe account', async () => {
    tables.orders = [storeOrder('a', { status: 'cancelled' })]
    expect((await get()).body.summary).toMatchObject({ earningsCents: 4000, stripeCents: 4000 })
  })

  it('takes a partial refund’s part off the sale and off her share, because Stripe took it back out', async () => {
    // Half of the $52.80 came back: $20.00 of her $40.00 and half of everything else.
    const half = storeOrder('a', { payment_status: 'partially_refunded' })
    half.metadata.refunds = [{ amount_cents: 2000 }, { amount_cents: 640 }]
    tables.orders = [half]
    const { body } = await get()
    expect(body.sales[0]).toMatchObject({ saleCents: 2250, keptCents: 250, earningsCents: 2000, status: 'stripe' })
    expect(body.summary).toMatchObject({ salesCount: 1, salesCents: 2250, keptCents: 250, earningsCents: 2000, stripeCents: 2000 })
  })

  it('leaves out a checkout nobody paid for', async () => {
    tables.orders = [storeOrder('a', { payment_status: 'pending' })]
    expect((await get()).body.sales).toEqual([])
  })

  it('lists a refunded or disputed sale and counts it for nothing', async () => {
    tables.orders = [storeOrder('a'), storeOrder('b', { payment_status: 'refunded' }), storeOrder('c', { payment_status: 'disputed' })]
    const { body } = await get()
    expect(body.sales.map((s: any) => [s.orderNumber, s.keptCents, s.earningsCents, s.status]).sort()).toEqual([['ITP-a', 500, 4000, 'stripe'], ['ITP-b', null, 0, 'refunded'], ['ITP-c', null, 0, 'disputed']])
    expect(body.summary).toMatchObject({ salesCount: 1, salesCents: 4500, earningsCents: 4000 })
    expect(body.topProducts).toEqual([{ id: null, name: 'Grinch Tee', quantity: 2, salesCents: 5000 }])
  })

  it('counts every sale past the 1,000 rows one database answer holds', async () => {
    tables.orders = Array.from({ length: 1203 }, (_, i) => storeOrder(`n${i}`))
    const { body } = await get()
    expect(body.sales).toHaveLength(1203)
    expect(body.summary.earningsCents).toBe(1203 * 4000)
  })

  it('counts the sale once when the item is also her own design', async () => {
    tables.orders = [storeOrder('a')]
    tables.products = [{ id: 'p1', name: 'Grinch Tee' }]
    // The designer's credit on it is real extra money; the sale itself is already on the store's row.
    tables.user_product_royalties = [{ id: 'r1', user_id: 'vendor-1', product_id: 'p1', order_id: 'a', amount_cents: 750, status: 'credited', metadata: { quantity: 2, sale_price_cents: 5000 } }]
    const { body } = await get()
    expect(body.summary).toMatchObject({ salesCount: 1, salesCents: 4500, earningsCents: 4750, stripeCents: 4000, walletCents: 750 })
    expect(body.topProducts).toEqual([{ id: null, name: 'Grinch Tee', quantity: 2, salesCents: 5000 }])
  })

  it('adds what her referral link paid, and says which cuts are still waiting', async () => {
    const cut = (status: string, amount_cents: number) => ({ metadata: { store_referral: { storefront_id: 'store-1', cut: { status, amount_cents, base_cents: 3000 } } } })
    tables.orders = [order('a', cut('paid', 300)), order('b', cut('waiting_payouts', 200)), order('c', cut('reversed', 150)), order('d', cut('own_order', 0))]
    const { body } = await get()
    expect(body.sales.map((s: any) => [s.orderNumber, s.lane, s.saleCents, s.earningsCents, s.status])).toEqual([
      ['ITP-a', 'referral', null, 300, 'stripe'], ['ITP-b', 'referral', null, 200, 'not_paid'], ['ITP-c', 'referral', null, 0, 'refunded'],
    ])
    expect(body.summary).toMatchObject({ salesCount: 0, salesCents: 0, referralCents: 500, earningsCents: 500, stripeCents: 300, notPaidCents: 200 })
  })
})

describe('a sale of a product she designed', () => {
  beforeEach(() => {
    tables.orders = [order('a')]
    tables.products = [{ id: 'p1', name: 'Song Tee' }]
    tables.user_product_royalties = [{
      id: 'r1', user_id: 'vendor-1', product_id: 'p1', order_id: 'a', amount_cents: 6000, status: 'credited', created_at: '2026-12-02T10:00:01Z',
      metadata: { order_number: 'ITP-a', quantity: 3, sale_price_cents: 9000 },
    }]
    tables.itc_transactions = [{ user_id: 'vendor-1', type: 'royalty', amount: 6000 }]
    tables.user_wallets = [{ user_id: 'vendor-1', itc_balance: 6500 }]
  })

  it('shows in earnings and as money she can withdraw', async () => {
    tables.stripe_connect_accounts = [{ user_id: 'vendor-1', payouts_enabled: true }]
    const { body } = await get()
    expect(body.sales).toEqual([{
      id: 'creator:r1', orderNumber: 'ITP-a', date: '2026-12-02T10:00:00Z', lane: 'creator', items: '3 x Song Tee',
      saleCents: 9000, keptCents: 3000, earningsCents: 6000, status: 'wallet',
    }])
    expect(body.summary).toMatchObject({ salesCount: 1, earningsCents: 6000, walletCents: 6000 })
    // 6,500 ITC in the wallet, 6,000 of them earned.
    expect(body.wallet).toEqual({ availableCents: 6000, minimumCents: 5000, cashoutReady: true })
  })

  it('takes what she already cashed out off what is available, and lists the cash-out', async () => {
    tables.itc_transactions.push({ user_id: 'vendor-1', type: 'cashout', amount: -5000 })
    tables.user_wallets = [{ user_id: 'vendor-1', itc_balance: 1500 }]
    tables.itc_cashout_requests = [{ id: 'c1', user_id: 'vendor-1', net_amount_usd: '45.75', status: 'paid', created_at: '2026-12-05T00:00:00Z' }]
    tables.payout_requests = [{ id: 'p1', user_id: 'vendor-1', amount_usd: 47.5, status: 'pending', created_at: '2026-12-06T00:00:00Z' }]
    const { body } = await get()
    expect(body.wallet.availableCents).toBe(1000)
    expect(body.summary.earningsCents).toBe(6000)
    expect(body.cashouts).toEqual([
      { id: 'p1', date: '2026-12-06T00:00:00Z', amountCents: 4750, status: 'pending' },
      { id: 'c1', date: '2026-12-05T00:00:00Z', amountCents: 4575, status: 'paid' },
    ])
  })

  it('reads "not paid yet" when the wallet credit never landed, and zero once it was reversed', async () => {
    tables.user_product_royalties[0].status = 'pending'
    expect((await get()).body.sales[0]).toMatchObject({ earningsCents: 6000, status: 'not_paid' })
    tables.user_product_royalties[0].status = 'reversed'
    expect((await get()).body.sales[0]).toMatchObject({ earningsCents: 0, status: 'refunded' })
    // A database without the 'reversed' status keeps the marker in metadata (services/order-refunds.ts).
    Object.assign(tables.user_product_royalties[0], { status: 'failed', metadata: { reversal_status: 'reversed' } })
    expect((await get()).body.sales[0]).toMatchObject({ earningsCents: 0, status: 'refunded' })
  })
})

describe('a sale of a product she submitted', () => {
  beforeEach(() => {
    tables.products = [{ id: 'p1', name: 'Koi Tee', vendor_id: 'vendor-1' }]
    tables.orders = [order('a')]
    tables.order_items = [
      { id: 'i1', order_id: 'a', product_id: 'p1', product_name: 'Koi Tee', quantity: 1, subtotal: '25.00' },
      { id: 'i2', order_id: 'a', product_id: 'not-hers', product_name: 'Blank Tee', quantity: 1, subtotal: 12 },
    ]
    // What services/vendor-share.ts writes when the order is paid.
    tables.user_product_royalties = [{
      id: 'r1', user_id: 'vendor-1', product_id: 'p1', order_id: 'a', amount_cents: 625, status: 'credited', created_at: '2026-12-02T10:00:01Z',
      metadata: { model: 'vendor_share', percent: 25, order_number: 'ITP-a', quantity: 1, sale_price_cents: 2500 },
    }]
    tables.itc_transactions = [{ user_id: 'vendor-1', type: 'earned', amount: 625 }]
    tables.user_wallets = [{ user_id: 'vendor-1', itc_balance: 1125 }]
  })

  it('reads $6.25 of a $25.00 shirt, in her Wallet, and the same on the dashboard', async () => {
    const { body } = await get()
    expect(body.sales).toEqual([{
      id: 'catalog:r1', orderNumber: 'ITP-a', date: '2026-12-02T10:00:00Z', lane: 'catalog', items: 'Koi Tee',
      saleCents: 2500, keptCents: 1875, earningsCents: 625, status: 'wallet',
    }])
    expect(body.summary).toMatchObject({ salesCount: 1, earningsCents: 625, walletCents: 625, notPaidCents: 0 })
    expect(body.wallet.availableCents).toBe(625)
    expect((await get('/analytics')).body).toEqual({ totalSales: 25, thisMonth: expect.any(Number), earned: 6.25, orderCount: 1, commissionRate: 25 })
  })

  it('adds up every product that sold, apart by product even when two share a name, best first', async () => {
    const share = (n: number, product_id: string, quantity: number, sale_price_cents: number, more: any = {}) => ({
      id: `s${n}`, user_id: 'vendor-1', product_id, order_id: 'a', amount_cents: sale_price_cents / 4, status: 'credited', created_at: '2026-12-02T10:00:01Z',
      metadata: { model: 'vendor_share', quantity, sale_price_cents }, ...more,
    })
    tables.products = [...Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `Tee ${i}` })), { id: 'twin', name: 'Tee 0' }]
    tables.user_product_royalties = [
      ...Array.from({ length: 6 }, (_, i) => share(i, `p${i}`, 1, 1000 * (i + 1))),
      share(6, 'twin', 2, 9000), share(7, 'p5', 3, 18000), share(8, 'p0', 5, 5000, { status: 'reversed' }),
    ]
    const { body } = await get()
    expect(body.topProducts.map((p: any) => [p.id, p.name, p.quantity, p.salesCents])).toEqual([
      ['p5', 'Tee 5', 4, 24000], ['twin', 'Tee 0', 2, 9000], ['p4', 'Tee 4', 1, 5000], ['p3', 'Tee 3', 1, 4000], ['p2', 'Tee 2', 1, 3000], ['p1', 'Tee 1', 1, 2000], ['p0', 'Tee 0', 1, 1000],
    ])
  })

  it('names the product a store sale was for, so the dashboard can put it beside that product', async () => {
    tables.vendor_storefronts = [STORE]
    tables.orders.push(storeOrder('b', { metadata: { ...storeOrder('b').metadata, items: [{ id: 'p1', name: 'Koi Tee', price: 25, quantity: 2 }] } }))
    expect((await get()).body.topProducts).toEqual([{ id: 'p1', name: 'Koi Tee', quantity: 3, salesCents: 7500 }])
  })

  it('counts for nothing once it is refunded, on both pages', async () => {
    tables.orders[0].payment_status = 'refunded'
    tables.user_product_royalties[0].status = 'reversed'
    expect((await get()).body.summary).toMatchObject({ salesCount: 0, earningsCents: 0, walletCents: 0 })
    expect((await get()).body.sales[0]).toMatchObject({ earningsCents: 0, status: 'refunded' })
    expect((await get('/analytics')).body).toMatchObject({ totalSales: 0, earned: 0, orderCount: 0 })
  })

  it('says not paid yet only while the Wallet credit has not landed, and the dashboard does not count it as earned', async () => {
    tables.user_product_royalties[0].status = 'pending'
    expect((await get()).body.sales[0]).toMatchObject({ earningsCents: 625, status: 'not_paid' })
    expect((await get('/analytics')).body.earned).toBe(0)
  })

  it('keeps what she designed out of the dashboard figure for what she submitted', async () => {
    tables.user_product_royalties.push({ id: 'r2', user_id: 'vendor-1', product_id: 'p9', order_id: 'a', amount_cents: 300, status: 'credited', created_at: '2026-12-02T10:00:02Z', metadata: { model: 'royalty_15' } })
    expect((await get('/analytics')).body.earned).toBe(6.25)
    expect((await get()).body.sales.map((x: any) => x.lane).sort()).toEqual(['catalog', 'creator'])
  })
})

describe('when the database does not answer', () => {
  it.each(['vendor_storefronts', 'user_product_royalties', 'products', 'user_wallets', 'itc_transactions', 'itc_cashout_requests', 'payout_requests', 'stripe_connect_accounts'])(
    'says so instead of showing zeros (%s)', async (table) => {
      tables.user_product_royalties = [{ id: 'r1', user_id: 'vendor-1', product_id: 'p1', order_id: 'a', amount_cents: 625, status: 'credited', metadata: {} }]
      broken = table
      const { status, body } = await get()
      expect(status).toBe(500)
      expect(body).toEqual({ error: 'Your payouts did not load. Try again.' })
    })
})
