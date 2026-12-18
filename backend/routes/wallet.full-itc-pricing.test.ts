// POST /api/wallet/process-full-itc-payment charges the server's price (task 4d3f88f6).
//
// It used to take itcAmount, usdEquivalent and every item price from the browser: a $500 item with
// itcAmount 1 answered 200, took 1 ITC and wrote the order as paid. The real router, the real pricing
// engine and real auth run here with a really signed token. Only Supabase is a fake, and it keeps real
// rows, so each test reads the outcome the way a customer would: by what is left in the wallet.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_fake'

const USER = '99999999-9999-4999-8999-999999999999'
const PRICEY = '11111111-1111-4111-8111-111111111111'
const TEE = '22222222-2222-4222-8222-222222222222'
const BUNDLE_A = '33333333-3333-4333-8333-333333333333'
const BUNDLE_B = '44444444-4444-4444-8444-444444444444'

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  const state = { tables: {} as Record<string, Row[]>, ids: 0, failNext: null as null | string }
  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  const query = (table: string) => {
    const filters: ((row: Row) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select'
    let payload: any
    let count = false

    const run = () => {
      if (state.failNext === table) {
        state.failNext = null
        return { data: null, error: { message: `${table} is down` }, count: null }
      }
      const rows = (state.tables[table] ??= [])
      if (op === 'insert') {
        const added = (Array.isArray(payload) ? payload : [payload]).map((row: Row) => ({ id: `row-${++state.ids}`, ...clone(row) }))
        rows.push(...added)
        return { data: clone(added), error: null, count: null }
      }
      const hit = rows.filter((row) => filters.every((keep) => keep(row)))
      if (op === 'update') {
        hit.forEach((row) => Object.assign(row, clone(payload)))
        return { data: clone(hit), error: null, count: null }
      }
      if (op === 'delete') {
        state.tables[table] = rows.filter((row) => !hit.includes(row))
        return { data: null, error: null, count: null }
      }
      return { data: count ? null : clone(hit), error: null, count: hit.length }
    }

    const b: any = {
      select: (_cols?: string, opts?: { head?: boolean; count?: string }) => {
        if (opts?.head) count = true
        return b
      },
      insert: (row: any) => ((op = 'insert'), (payload = row), b),
      update: (row: any) => ((op = 'update'), (payload = row), b),
      delete: () => ((op = 'delete'), b),
      eq: (column: string, value: any) => {
        // A json path this fake cannot read matches nothing, as a missing key would.
        filters.push((row) => (column in row ? row[column] === value : false))
        return b
      },
      in: (column: string, values: any[]) => (filters.push((row) => values.includes(row[column])), b),
      is: () => b,
      not: () => b,
      gte: () => b,
      order: () => b,
      limit: () => b,
      single: async () => {
        const result = run()
        const row = Array.isArray(result.data) ? result.data[0] : result.data
        return row ? { data: row, error: null } : { data: null, error: result.error ?? { message: 'no rows' } }
      },
      maybeSingle: async () => {
        const result = run()
        return { data: Array.isArray(result.data) ? (result.data[0] ?? null) : result.data, error: result.error }
      },
      then: (resolve: any) => resolve(run()),
    }
    return b
  }

  return { state, query }
})

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (table: string) => db.query(table), rpc: async () => ({ data: null, error: null }) },
}))

const after = vi.hoisted(() => ({
  orderCompletion: vi.fn(async (_input: any) => ({ success: true })),
  referral: vi.fn(async (_userId: string, _total: number, _orderId: string) => ({ success: false })),
  couponUsage: vi.fn(async (_input: any) => ({ success: true })),
}))
// coupons.ts holds its own database client, so its write is watched here instead of in the fake.
vi.mock('./coupons.js', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  recordCouponUsage: after.couponUsage,
}))
vi.mock('../services/order-reward-service.js', () => ({ processOrderCompletion: after.orderCompletion }))
vi.mock('../services/referral-service.js', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  processReferralFirstPurchase: after.referral,
}))

let server: Server
let base = ''
let token = ''

beforeAll(async () => {
  const [{ default: walletRouter }, { jose }] = await Promise.all([import('./wallet.js'), import('../lib/jose.js')])
  const { SignJWT } = await jose()
  token = await new SignJWT({ email: 'buyer@example.com' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER)
    .setIssuer(`https://${new URL(SUPABASE_URL).host}/auth/v1`)
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(JWT_SECRET))

  const app = express()
  app.use(express.json())
  app.use('/api/wallet', walletRouter)
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve())
  })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 60_000)

afterAll(() => new Promise((resolve) => server.close(resolve)))

const START = 100_000

beforeEach(() => {
  after.orderCompletion.mockClear()
  after.referral.mockClear()
  after.couponUsage.mockClear()
  db.state.failNext = null
  db.state.tables = {
    user_wallets: [{ user_id: USER, itc_balance: START }],
    user_profiles: [{ id: USER, role: 'customer' }],
    products: [
      { id: PRICEY, price: 500, category: 'apparel', metadata: {} },
      { id: TEE, price: 20, category: 'apparel', metadata: {} },
      { id: BUNDLE_A, price: 30, category: 'apparel', metadata: { isThreeForTwentyFive: true } },
      { id: BUNDLE_B, price: 30, category: 'apparel', metadata: { isThreeForTwentyFive: true } },
    ],
    discount_codes: [],
    coupon_usage: [],
    orders: [],
    itc_transactions: [],
  }
})

const balance = () => db.state.tables.user_wallets[0].itc_balance
const orders = () => db.state.tables.orders
const payments = () => db.state.tables.itc_transactions.filter((row) => row.type === 'purchase_payment')

const line = (id: string, price: number, extra: Record<string, any> = {}) => ({
  id: `line-${id.slice(0, 4)}`,
  quantity: 1,
  product: { id, name: 'Item', price, images: [] },
  ...extra,
})

const PICKUP_ADDRESS = { email: 'buyer@example.com', firstName: 'A', lastName: 'Buyer', state: 'OR', zipCode: '97201' }

const pay = async (body: Record<string, any>) => {
  const res = await fetch(`${base}/api/wallet/process-full-itc-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ shipping: PICKUP_ADDRESS, shippingType: 'pickup', ...body }),
  })
  return { status: res.status, body: (await res.json()) as any }
}

const nothingHappened = () => {
  expect(balance()).toBe(START)
  expect(orders()).toHaveLength(0)
  expect(payments()).toHaveLength(0)
}

describe('the $500 item', () => {
  it('cannot pay 1 ITC: refused, nothing charged, no order', async () => {
    const { status, body } = await pay({ items: [line(PRICEY, 500)], itcAmount: 1, usdEquivalent: '0.01' })

    expect(status).toBe(400)
    expect(body.itcAmount).toBe(50_000)
    expect(body.pricing.total).toBe(500)
    nothingHappened()
  })

  it('cannot pay 1 ITC by also saying the item costs a cent', async () => {
    const { status } = await pay({ items: [line(PRICEY, 0.01)], itcAmount: 1, usdEquivalent: '0.01' })

    expect(status).toBe(400)
    nothingHappened()
  })

  it('pays its real price', async () => {
    const { status, body } = await pay({ items: [line(PRICEY, 500)], itcAmount: 50_000 })

    expect(status).toBe(200)
    expect(body.itcDeducted).toBe(50_000)
    expect(balance()).toBe(START - 50_000)
    expect(payments()[0].amount).toBe(-50_000)
    expect(orders()[0]).toMatchObject({ subtotal: 500, total: 500, payment_status: 'paid', payment_method: 'itc_full' })
  })
})

describe('nothing the browser says about money reaches the charge or the order', () => {
  const forged = [
    { name: 'a price of a cent', item: 0.01, usd: '500.00' },
    { name: 'a price of a million', item: 1_000_000, usd: '500.00' },
    { name: 'no price at all', item: undefined as unknown as number, usd: undefined },
    { name: 'a usdEquivalent of a cent', item: 500, usd: '0.01' },
  ]

  it.each(forged)('$name: the same charge and the same order', async ({ item, usd }) => {
    const { status } = await pay({
      items: [line(PRICEY, item)],
      itcAmount: 50_000,
      usdEquivalent: usd,
      tax: 0.01,
      discount: 499,
    })

    expect(status).toBe(200)
    expect(balance()).toBe(START - 50_000)
    const order = orders()[0]
    expect(order).toMatchObject({ subtotal: 500, total: 500, tax_amount: 0, discount_amount: 0, shipping_amount: 0 })
    expect(order.metadata.items[0].price).toBe(500)
    expect(order.metadata.itc_payment).toMatchObject({ itc_amount: 50_000, usd_equivalent: '500.00' })
  })

  it('rewards and the referral bonus run on the server total, not the stated one', async () => {
    await pay({ items: [line(PRICEY, 500)], itcAmount: 50_000, usdEquivalent: '999999.00' })

    expect(after.orderCompletion.mock.calls[0][0].orderTotal).toBe(500)
    expect(after.referral.mock.calls[0][1]).toBe(500)
  })

  it('a line records the quantity it was priced at', async () => {
    const { status } = await pay({ items: [line(TEE, 20, { quantity: 2.9 })], itcAmount: 4_000 })

    expect(status).toBe(200)
    expect(balance()).toBe(START - 4_000)
    expect(orders()[0].metadata.items[0]).toMatchObject({ quantity: 2, price: 20 })
  })
})

describe('a stated amount that is not the server price', () => {
  it('a stale cart is refused, told the real number, and then pays it', async () => {
    const stale = await pay({ items: [line(TEE, 15)], itcAmount: 1_500 })

    expect(stale.status).toBe(400)
    expect(stale.body.error).toMatch(/changed/)
    expect(stale.body.pricing).toMatchObject({ subtotal: 20, discount: 0, shipping: 0, tax: 0, total: 20 })
    nothingHappened()

    const fresh = await pay({ items: [line(TEE, 15)], itcAmount: stale.body.itcAmount })
    expect(fresh.status).toBe(200)
    expect(balance()).toBe(START - 2_000)
  })

  it.each([
    ['one ITC under', 1_999],
    ['one ITC over', 2_001],
    ['zero', 0],
    ['negative', -2_000],
    ['text', 'lots'],
    ['null', null],
  ])('%s is refused', async (_name, stated) => {
    const { status } = await pay({ items: [line(TEE, 20)], itcAmount: stated })

    expect(status).toBe(400)
    nothingHappened()
  })

  it('no stated amount at all is refused', async () => {
    const { status } = await pay({ items: [line(TEE, 20)] })

    expect(status).toBe(400)
    nothingHappened()
  })
})

describe('the price is the whole order, from the same engine as the card path', () => {
  it('tax on the address is part of it', async () => {
    const shipping = { ...PICKUP_ADDRESS, state: 'GA', zipCode: '30161' } // 4%
    const short = await pay({ items: [line(TEE, 20)], itcAmount: 2_000, shipping })

    expect(short.status).toBe(400)
    expect(short.body.pricing).toMatchObject({ tax: 0.8, total: 20.8 })
    nothingHappened()

    expect((await pay({ items: [line(TEE, 20)], itcAmount: 2_080, shipping })).status).toBe(200)
    expect(balance()).toBe(START - 2_080)
    expect(orders()[0]).toMatchObject({ subtotal: 20, tax_amount: 0.8, total: 20.8 })
  })

  it('a local delivery fee is checked against the tiers', async () => {
    const delivery = { shippingType: 'delivery', shippingCost: 10 }

    expect((await pay({ items: [line(TEE, 20)], itcAmount: 3_000, ...delivery })).status).toBe(200)
    expect(orders()[0]).toMatchObject({ shipping_amount: 10, total: 30 })
    expect(balance()).toBe(START - 3_000)
  })

  it('a made-up delivery fee is refused', async () => {
    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 2_100, shippingType: 'delivery', shippingCost: 1 })

    expect(status).toBe(400)
    expect(body.details.join(' ')).toMatch(/Local delivery fee/)
    nothingHappened()
  })

  it('carrier shipping under the free line needs a signed quote, so $0 cannot be claimed', async () => {
    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 2_000, shippingType: 'shipping', shippingCost: 0 })

    expect(status).toBe(400)
    expect(body.details).toBeTruthy()
    nothingHappened()
  })

  it('the 2 for $25 deal comes from the product row, and the lines add up to what was paid', async () => {
    const items = [line(BUNDLE_A, 30), line(BUNDLE_B, 30, { quantity: 2 })] // 3 units: $25 pair + $25 single
    const { status } = await pay({ items, itcAmount: 5_000 })

    expect(status).toBe(200)
    expect(balance()).toBe(START - 5_000)
    const lines = orders()[0].metadata.items
    const sum = lines.reduce((total: number, row: any) => total + row.price * row.quantity, 0)
    expect(sum).toBeCloseTo(50, 10)
  })

  it('a forged bundle flag buys nothing', async () => {
    const forged = line(TEE, 20)
    ;(forged.product as any).metadata = { isThreeForTwentyFive: true }
    const pair = { ...forged, quantity: 2 }

    const { status, body } = await pay({ items: [pair], itcAmount: 2_500 })

    expect(status).toBe(400)
    expect(body.itcAmount).toBe(4_000)
    nothingHappened()
  })

  it('a refusal says how much of the discount is the wholesale tier, as the card path does', async () => {
    db.state.tables.user_profiles = [{ id: USER, role: 'wholesale', wholesale_status: 'approved', wholesale_tier: 'silver' }]

    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 2_000 })

    expect(status).toBe(400)
    expect(body.itcAmount).toBe(1_500)
    expect(body.pricing).toMatchObject({ discount: 5, wholesaleDiscount: 5 })
    nothingHappened()
  })

  it('an approved wholesale tier is honoured from the account, not the body', async () => {
    db.state.tables.user_profiles[0] = { id: USER, role: 'wholesale', wholesale_status: 'approved', wholesale_tier: 'gold' }

    expect((await pay({ items: [line(TEE, 20)], itcAmount: 1_300 })).status).toBe(200)
    expect(orders()[0]).toMatchObject({ subtotal: 20, discount_amount: 7, total: 13 })
  })
})

describe('coupons come from the coupon table', () => {
  const code = (overrides: Record<string, any> = {}) => ({
    id: 'code-1',
    code: 'SAVE10',
    type: 'percentage',
    value: 10,
    is_active: true,
    expires_at: null,
    max_uses: null,
    current_uses: 0,
    min_order_amount: null,
    max_discount_amount: null,
    per_user_limit: null,
    metadata: {},
    ...overrides,
  })

  it('a good code comes off and its use is recorded at the amount it took', async () => {
    db.state.tables.discount_codes.push(code())

    const { status } = await pay({ items: [line(TEE, 20)], itcAmount: 1_800, couponCode: 'SAVE10', discount: 19 })

    expect(status).toBe(200)
    expect(balance()).toBe(START - 1_800)
    expect(orders()[0]).toMatchObject({ subtotal: 20, discount_amount: 2, total: 18, discount_codes: ['SAVE10'] })
    expect(after.couponUsage).toHaveBeenCalledTimes(1)
    expect(after.couponUsage.mock.calls[0][0]).toMatchObject({ couponId: 'code-1', userId: USER, discountApplied: 2 })
  })

  it('a code that does not exist is named, and nothing is charged', async () => {
    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 1_800, couponCode: 'NOPE' })

    expect(status).toBe(400)
    expect(body.couponError).toBe('Invalid coupon code')
    expect(body.pricing.total).toBe(20)
    expect(after.couponUsage).not.toHaveBeenCalled()
    nothingHappened()
  })

  it('a used-up code is refused', async () => {
    db.state.tables.discount_codes.push(code({ max_uses: 1, current_uses: 1 }))

    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 1_800, couponCode: 'SAVE10' })

    expect(status).toBe(400)
    expect(body.couponError).toMatch(/limit/)
    nothingHappened()
  })

  it('a code that takes the whole order to nothing is refused, as before', async () => {
    db.state.tables.discount_codes.push(code({ value: 100 }))

    const { status, body } = await pay({ items: [line(TEE, 20)], itcAmount: 0, couponCode: 'SAVE10' })

    expect(status).toBe(400)
    expect(body.error).toBe('Invalid ITC amount')
    nothingHappened()
  })
})

describe('refusals before the charge', () => {
  it('a wallet short of the server price is told that price, whatever was stated', async () => {
    db.state.tables.user_wallets[0].itc_balance = 49_999

    const { status, body } = await pay({ items: [line(PRICEY, 500)], itcAmount: 50_000 })

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: 'Insufficient ITC balance', required: 50_000, available: 49_999 })
    expect(balance()).toBe(49_999)
    expect(orders()).toHaveLength(0)
  })

  it('a product that is not in the catalog cannot be bought at any price', async () => {
    const { status, body } = await pay({ items: [line('55555555-5555-4555-8555-555555555555', 1)], itcAmount: 100 })

    expect(status).toBe(400)
    expect(body.details.join(' ')).toMatch(/not found/)
    nothingHappened()
  })

  it('a made-up line id cannot be bought at any price', async () => {
    const { status } = await pay({ items: [line('free-stuff', 1)], itcAmount: 100 })

    expect(status).toBe(400)
    nothingHappened()
  })

  it('a catalog that cannot be read charges nothing', async () => {
    db.state.failNext = 'products'

    const { status, body } = await pay({ items: [line(PRICEY, 500)], itcAmount: 50_000 })

    expect(status).toBe(500)
    expect(body.error).toBe('Failed to price order')
    nothingHappened()
  })
})
