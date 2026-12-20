import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'

// ---------------------------------------------------------------------------
// A designer is paid from the price ITP charged, not the cart's copy of it
// (Watchtower task 7252c11a).
//
// Checkout always CHARGED the pricing engine's number, but it SAVED the
// browser's product.price on order_items.unit_price and orders.metadata.items,
// and creator-margins.ts pays the designer from unit_price. So a cart claiming
// $9,999 for a $25 designed tee paid $25 and earned the designer a cut of
// $9,999, which cashes out to a bank.
//
// This runs the REAL checkout route, the REAL pricing engine, the REAL
// creator-margin accrual and the REAL refund reversal over one in-memory
// database. Only Stripe and the wallet are fake.
// ---------------------------------------------------------------------------

process.env.SUPABASE_URL = 'https://test-project.supabase.co'
process.env.SUPABASE_JWT_SECRET ||= 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_charged_line_price'
delete process.env.STOREFRONT_CREATOR_FEE_PERCENT

const DESIGNER = 'dddddddd-0000-4000-8000-000000000001'
const TEE = '22222222-2222-4222-8222-222222222222' // designed, $25.00, cost $12.00
const BUNDLE_TEE = '33333333-3333-4333-8333-333333333333' // designed, in the 2 for $25 deal
const BLANK = '44444444-4444-4444-8444-444444444444' // blank tee, priced by its size table
const QR_STAND_ID = 'qr-stand-1'

type Row = Record<string, any>
let db: Record<string, Row[]>
let wallets: Map<string, number>
let nextId = 0

function seed() {
  nextId = 0
  wallets = new Map([[DESIGNER, 0]])
  db = {
    products: [
      { id: TEE, name: 'Designer Tee', price: 25, cost_price: 12, is_user_generated: true, created_by_user_id: DESIGNER, category: 'shirts', metadata: {} },
      { id: BUNDLE_TEE, name: 'Bundle Tee', price: 25, cost_price: 12, is_user_generated: true, created_by_user_id: DESIGNER, category: 'shirts', metadata: { isThreeForTwentyFive: true } },
      { id: BLANK, name: 'Blank Tee', price: 3.29, cost_price: 0, is_user_generated: false, created_by_user_id: null, category: 'shirts', metadata: { garment: { blank: true, pricing: { default: { M: 3.29, '2XL': 5.49 } } } } },
    ],
    orders: [],
    order_items: [],
    user_product_royalties: [],
    itc_transactions: [],
  }
}

// --- a small PostgREST-shaped fake: enough filters for the code under test ---
function valueAt(row: Row, column: string): any {
  // 'metadata->garment->>blank' style JSON paths
  const parts = column.split(/->>?/)
  let v: any = row[parts[0]]
  for (const p of parts.slice(1)) v = v == null ? undefined : v[p]
  return column.includes('->>') && v != null ? String(v) : v
}

function query(table: string) {
  const filters: ((r: Row) => boolean)[] = []
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select'
  let payload: any = null
  let returning = false
  let limitN = Infinity

  const rowsOf = () => (db[table] ??= [])
  const run = (): { data: any; error: any } => {
    const rows = rowsOf()
    if (op === 'insert') {
      const list = (Array.isArray(payload) ? payload : [payload]).map(r => ({ id: r.id ?? `row-${++nextId}`, ...r }))
      if (table === 'user_product_royalties') {
        for (const r of list) {
          if (rows.some(x => x.order_id === r.order_id && x.product_id === r.product_id)) return { data: null, error: { code: '23505' } }
        }
      }
      rows.push(...list)
      return { data: returning ? list : null, error: null }
    }
    const hit = rows.filter(r => filters.every(f => f(r))).slice(0, limitN)
    if (op === 'update') {
      for (const r of hit) Object.assign(r, payload)
      return { data: returning ? hit : null, error: null }
    }
    if (op === 'delete') {
      db[table] = rows.filter(r => !hit.includes(r))
      return { data: null, error: null }
    }
    return { data: hit, error: null }
  }

  const b: any = {
    select: () => { if (op !== 'select') returning = true; return b },
    insert: (rows: any) => { op = 'insert'; payload = rows; return b },
    update: (patch: any) => { op = 'update'; payload = patch; return b },
    upsert: (rows: any) => { op = 'insert'; payload = rows; return b },
    delete: () => { op = 'delete'; return b },
    eq: (c: string, v: any) => { filters.push(r => String(valueAt(r, c)) === String(v)); return b },
    neq: (c: string, v: any) => { filters.push(r => String(valueAt(r, c)) !== String(v)); return b },
    in: (c: string, vs: any[]) => { filters.push(r => vs.map(String).includes(String(valueAt(r, c)))); return b },
    is: (c: string, v: any) => { filters.push(r => (valueAt(r, c) ?? null) === v); return b },
    not: (c: string, o: string, v: any) => { filters.push(r => !(o === 'is' && (valueAt(r, c) ?? null) === v)); return b },
    gte: () => b, lte: () => b, gt: () => b, lt: () => b, order: () => b, range: () => b, ilike: () => b, or: () => b, filter: () => b, contains: () => b,
    limit: (n: number) => { limitN = n; return b },
    single: async () => {
      const { data, error } = run()
      const one = Array.isArray(data) ? data[0] : data
      return error ? { data: null, error } : one ? { data: one, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    },
    maybeSingle: async () => {
      const { data, error } = run()
      return { data: Array.isArray(data) ? data[0] ?? null : data, error }
    },
    then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
  }
  return b
}

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (t: string) => query(t), rpc: async () => ({ data: null, error: null }) },
}))

vi.mock('stripe', () => ({
  default: class {
    paymentIntents = {
      create: async () => ({ id: 'pi_test', client_secret: 'pi_test_secret' }),
      update: async () => ({ id: 'pi_test', client_secret: 'pi_test_secret' }),
    }
  },
}))

// The designer's wallet, kept here so a credit and a claw-back are plain numbers.
vi.mock('../services/itc-wallet.js', async importOriginal => ({
  ...(await importOriginal<any>()),
  addToWallet: async (_db: unknown, userId: string, amount: number) => {
    const after = (wallets.get(userId) ?? 0) + amount
    wallets.set(userId, after)
    return { outcome: 'added', balanceAfter: after }
  },
  clawBackFromWallet: async (_db: unknown, userId: string, amount: number) => {
    const before = wallets.get(userId) ?? 0
    const taken = Math.min(before, amount)
    wallets.set(userId, before - taken)
    return { outcome: 'taken', taken, shortfall: amount - taken, balanceAfter: before - taken }
  },
}))

let server: ReturnType<ReturnType<typeof express>['listen']>
let base = ''
let accrue: (orderId: string) => Promise<void>
let reverse: (orderId: string) => Promise<{ ok: boolean }>

beforeAll(async () => {
  const [{ default: stripeRouter }, margins, refunds] = await Promise.all([
    import('./stripe.js'),
    import('../services/creator-margins.js'),
    import('../services/order-refunds.js'),
  ])
  accrue = id => margins.accrueCreatorMarginsForOrder(id)
  reverse = id => refunds.reverseCreatorMargins(id, undefined, { from: (t: string) => query(t) } as any)
  const app = express()
  app.use(express.json())
  app.use('/api/stripe', stripeRouter)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
}, 60_000)

afterAll(() => new Promise(resolve => server.close(resolve)))
beforeEach(seed)

const shipping = { firstName: 'A', lastName: 'Buyer', email: 'buyer@example.com', address: '1 Main St', city: 'Rome', state: 'GA', zipCode: '30161', country: 'US' }

const line = (id: string, price: number, extra: Row = {}) => ({
  quantity: 1,
  selectedSize: 'M',
  ...extra,
  product: { id, name: 'line', price, images: [], metadata: {}, ...(extra.product ?? {}) },
})

/** Check out at the server's own total, the way an honest page resyncs to it.
 *  `existing` re-prices a draft order the card form already opened. */
async function checkout(items: any[], existing?: { orderId: string }) {
  const post = (amount: number) =>
    fetch(`${base}/stripe/checkout-payment-intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount, currency: 'usd', items, shipping, shippingType: 'pickup', shippingMethod: 'Local Pickup', shippingCost: 0, pickupAppointment: { date: '2026-12-22', time: '10:00' },
        ...(existing ? { existingPaymentIntentId: 'pi_test', existingOrderId: existing.orderId } : {}),
      }),
    })
  let res = await post(0)
  const first = await res.json()
  expect(first.pricing, JSON.stringify(first)).toBeTruthy()
  const chargedCents = Math.round(first.pricing.total * 100)
  res = await post(chargedCents)
  const body = await res.json()
  expect(res.status, JSON.stringify(body)).toBe(200)
  const order = db.orders.find(o => o.id === body.orderId)!
  return { order, items: db.order_items.filter(i => i.order_id === body.orderId), chargedCents }
}

describe('the order line records what was charged', () => {
  it('a $25.00 designed tee whose cart says $9,999 saves $25.00, and the charge is $25.00', async () => {
    const { order, items, chargedCents } = await checkout([line(TEE, 9999)])
    // $25.00 and Georgia's 4% tax: the $26.00 the walk saw charged.
    expect(chargedCents).toBe(2600)
    expect(order.subtotal).toBe(25)
    expect(items).toHaveLength(1)
    expect(items[0].unit_price).toBe(25)
    expect(items[0].subtotal).toBe(25)
    expect(order.metadata.items[0].price).toBe(25)
  })

  it('a cart edited to $9,999 after the card form opened re-saves $25.00 on the same order', async () => {
    const first = await checkout([line(TEE, 25)])
    const { order, items } = await checkout([line(TEE, 9999)], { orderId: first.order.id })
    expect(order.id).toBe(first.order.id)
    expect(items).toHaveLength(1)
    expect(items[0].unit_price).toBe(25)
    expect(order.metadata.items[0].price).toBe(25)
  })

  it('a plus-size line saves its upcharge, the price it was charged', async () => {
    const { order, items } = await checkout([line(TEE, 25, { selectedSize: '2XL' })])
    expect(order.subtotal).toBe(27.5)
    expect(items[0].unit_price).toBe(27.5)
    expect(items[0].subtotal).toBe(27.5)
    expect(order.metadata.items[0].price).toBe(27.5)
  })

  it('a blank tee saves its size-table price, not the cart copy', async () => {
    const { order, items } = await checkout([line(BLANK, 1, { selectedSize: '2XL', quantity: 2 })])
    expect(order.subtotal).toBe(10.98)
    expect(items[0].unit_price).toBe(5.49)
    expect(items[0].quantity).toBe(2)
    expect(items[0].subtotal).toBe(10.98)
  })

  it('a 2 for $25 pair saves $12.50 a tee, the deal price, not the $25 listing', async () => {
    const { order, items } = await checkout([line(BUNDLE_TEE, 25), line(BUNDLE_TEE, 9999, { selectedSize: 'L' })])
    expect(order.subtotal).toBe(25)
    expect(items.map(i => i.unit_price)).toEqual([12.5, 12.5])
    expect(items.reduce((s, i) => s + i.subtotal, 0)).toBe(order.subtotal)
  })

  it('the QR stand still saves its own server price', async () => {
    const { QR_STAND } = await import('../shared/qr-stand.js')
    const { items } = await checkout([{ quantity: 1, product: { id: QR_STAND_ID, name: 'x', price: 1, images: [] }, personalization: { qr_link: 'https://example.com', qr_caption: 'Scan me' } }])
    expect(items[0].unit_price).toBe(QR_STAND.priceCents / 100)
  })

  it('a line with a server-priced add-on keeps the add-on out of unit_price and in the line subtotal', async () => {
    const { KNOWN_ADDON_ID, KNOWN_ADDON_CENTS } = await knownAddon()
    const { order, items } = await checkout([line(TEE, 9999, { selectedAddons: [{ id: KNOWN_ADDON_ID, name: 'add-on', price: 500 }] })])
    expect(items[0].unit_price).toBe(25)
    expect(items[0].metadata.addons_total).toBe(KNOWN_ADDON_CENTS / 100)
    expect(items[0].subtotal).toBe(order.subtotal)
  })
})

describe('the designer is paid from the charged price', () => {
  async function paidOrder(cartPrice: number) {
    seed()
    const { order } = await checkout([line(TEE, cartPrice)])
    await accrue(order.id)
    return { order, earned: wallets.get(DESIGNER)!, royalty: db.user_product_royalties.find(r => r.order_id === order.id) }
  }

  it('a cart claiming $9,999 pays the designer exactly what an honest cart does', async () => {
    const honest = await paidOrder(25)
    const forged = await paidOrder(9999)
    // $25.00 - $12.00 cost - 3% fee (75c) = $12.25 = 1,225 ITC
    expect(honest.earned).toBe(1225)
    expect(forged.earned).toBe(honest.earned)
    expect(forged.royalty?.metadata.sale_price_cents).toBe(2500)
  })

  it('a refund takes back exactly what was paid', async () => {
    const { order, earned } = await paidOrder(9999)
    expect(earned).toBe(1225)
    expect((await reverse(order.id)).ok).toBe(true)
    expect(wallets.get(DESIGNER)).toBe(0)
    const reversal = db.itc_transactions.find(t => t.type === 'royalty_reversal')
    expect(reversal?.amount).toBe(-1225)
  })
})

async function knownAddon() {
  const { METAL_ADDONS_CENTS } = await import('../shared/metal-art.js')
  const [id, cents] = Object.entries(METAL_ADDONS_CENTS as Record<string, number>)[0]
  return { KNOWN_ADDON_ID: id, KNOWN_ADDON_CENTS: cents }
}
