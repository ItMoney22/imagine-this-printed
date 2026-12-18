import { beforeEach, describe, expect, it, vi } from 'vitest'

// A vendor is paid when a product they submitted sells, and the payment comes back when the order is refunded (task
// 0368f0db). Runs the REAL paid-order path (applyPaidCheckoutOrder), the REAL refund path (reverseOrderSideEffects) and
// the real cash-out rule against rows in memory. Only Supabase and the outgoing emails are faked.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_fake'
delete process.env.MERCH_WEBHOOK_SECRET

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const db = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  ids: 0,
  /** Return an error to fail that call. */
  fail: null as null | ((table: string, op: string, payload: any) => { message: string } | undefined),
}))

function query(table: string) {
  let op = 'select'
  let payload: any
  let readBack = false
  const filters: ((r: any) => boolean)[] = []
  const rows = () => (db.tables[table] ??= [])
  const run = (): { data: any; error: any } => {
    const error = db.fail?.(table, op, payload)
    if (error) return { data: null, error }
    if (op === 'insert') {
      const list = (Array.isArray(payload) ? payload : [payload]).map(p => ({ id: `${table}-${++db.ids}`, created_at: new Date().toISOString(), ...structuredClone(p) }))
      // uq_user_product_royalties_order_product
      if (table === 'user_product_royalties' && list.some(n => rows().some(r => r.order_id === n.order_id && r.product_id === n.product_id))) {
        return { data: null, error: { code: '23505', message: 'duplicate key' } }
      }
      rows().push(...list)
      return { data: readBack ? structuredClone(list) : null, error: null }
    }
    const hit = rows().filter(r => filters.every(f => f(r)))
    if (op === 'update') {
      hit.forEach(r => Object.assign(r, structuredClone(payload)))
      return { data: readBack ? structuredClone(hit) : null, error: null }
    }
    return { data: structuredClone(hit), error: null }
  }
  const one = async (allowNone: boolean) => {
    const { data, error } = run()
    if (error) return { data: null, error }
    return data?.length ? { data: data[0], error: null } : { data: null, error: allowNone ? null : { code: 'PGRST116', message: 'no rows' } }
  }
  const b: any = new Proxy({}, {
    get: (_t, name: string) => {
      const call: Record<string, any> = {
        select: () => { if (op !== 'select') readBack = true; return b },
        insert: (p: any) => { op = 'insert'; payload = p; return b },
        update: (p: any) => { op = 'update'; payload = p; return b },
        eq: (c: string, v: any) => { filters.push(r => r[c] === v); return b },
        neq: (c: string, v: any) => { filters.push(r => r[c] !== v); return b },
        in: (c: string, v: any[]) => {
          // Postgres refuses the whole question when one id in it is not a uuid.
          if (table === 'products' && c === 'id' && v.some(id => !UUID.test(id))) filters.push(() => { throw new Error('22P02 invalid uuid') })
          filters.push(r => v.includes(r[c])); return b
        },
        is: (c: string, v: any) => { filters.push(r => (r[c] ?? null) === v); return b },
        not: (c: string, _op: string, v: any) => { filters.push(r => (r[c] ?? null) !== v); return b },
        single: () => one(false),
        maybeSingle: () => one(true),
        then: (ok: any, err: any) => Promise.resolve().then(run).then(ok, err),
      }
      return call[name] ?? (() => b)
    },
  })
  return b
}

vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (t: string) => query(t), rpc: async () => ({ data: null, error: { message: 'no rpc here' } }) },
}))
vi.mock('../utils/email.js', () => ({ sendEmail: async () => true, sendOrderConfirmationEmail: async () => true, sendNewOrderTeamEmail: async () => true }))

const { applyPaidCheckoutOrder } = await import('./order-payment.js')
const { reverseOrderSideEffects } = await import('./order-refunds.js')
const { getCashableItc } = await import('./itc-earned.js')
const { payVendorShareForOrder } = await import('./vendor-share.js')

const SHIRT = '11111111-1111-4111-8111-111111111111'
const HOUSE = '22222222-2222-4222-8222-222222222222'
const DESIGNED = '33333333-3333-4333-8333-333333333333'

const line = (product_id: string | null, quantity = 1, unit_price = 25) => ({ id: `i${++db.ids}`, order_id: 'o1', product_id, quantity, unit_price, subtotal: unit_price * quantity })
const order = (more: any = {}) => ({
  id: 'o1', order_number: 'ITP-1', user_id: 'buyer', status: 'pending', payment_status: 'pending', source: 'web', subtotal: 25, discount_amount: 0, total: 31.5, discount_codes: [], metadata: {}, ...more,
})
/** Stripe says the order is paid: what the webhook does. */
const pay = () => applyPaidCheckoutOrder({ id: 'pi_1', amount: 3150, latest_charge: 'ch_1', metadata: { orderId: 'o1', orderNumber: 'ITP-1' } } as any)
const refund = () => reverseOrderSideEffects('o1')
const balance = () => db.tables.user_wallets.find(w => w.user_id === 'vendor')!.itc_balance
const shares = () => db.tables.user_product_royalties ?? []
const bells = () => (db.tables.admin_notifications ?? []).filter(n => n.type === 'order_stalled')
const cashable = () => getCashableItc('vendor', balance())

beforeEach(() => {
  db.fail = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
  db.tables = {
    // 500 ITC the vendor bought: theirs to spend, never to cash out.
    user_wallets: [{ user_id: 'vendor', itc_balance: 500 }, { user_id: 'designer', itc_balance: 0 }],
    products: [
      { id: SHIRT, name: 'Koi Tee', price: '25.00', vendor_id: 'vendor', is_user_generated: false, created_by_user_id: null },
      { id: HOUSE, name: 'House Tee', price: 25, vendor_id: null, is_user_generated: false, created_by_user_id: null },
      { id: DESIGNED, name: 'Song Tee', price: 20, vendor_id: null, cost_price: null, is_user_generated: true, created_by_user_id: 'designer' },
    ],
    orders: [order()],
    order_items: [line(SHIRT)],
    user_product_royalties: [],
    itc_transactions: [],
  }
})

describe('a $25.00 shirt a vendor submitted sells', () => {
  it('puts $6.25 in the vendor’s Wallet, ready to cash out, with nobody doing anything', async () => {
    expect(await pay()).toEqual({ claimed: true })
    expect(balance()).toBe(500 + 625)
    expect(await cashable()).toBe(625)
    expect(shares()).toMatchObject([{ user_id: 'vendor', product_id: SHIRT, order_id: 'o1', amount_cents: 625, itc_amount: 625, status: 'credited', metadata: { percent: 25, quantity: 1, sale_price_cents: 2500 } }])
    expect(db.tables.itc_transactions).toMatchObject([{ user_id: 'vendor', type: 'earned', amount: 625, balance_after: 1125, reference: 'o1', metadata: { description: 'Your 25% of Koi Tee, order ITP-1' } }])
    expect(bells()).toEqual([])
  })

  it('pays once, however often Stripe or anybody else repeats it', async () => {
    await pay()
    await pay()
    await Promise.all([payVendorShareForOrder('o1'), payVendorShareForOrder('o1')])
    expect(balance()).toBe(1125)
    expect(shares()).toHaveLength(1)
    expect(bells()).toEqual([])
  })

  it('takes the same $6.25 back when the order is refunded, once', async () => {
    await pay()
    expect((await refund()).creatorMargins).toMatchObject({ ok: true, skipped: false })
    expect(balance()).toBe(500)
    expect(await cashable()).toBe(0)
    expect(shares()[0].status).toBe('reversed')
    expect(db.tables.itc_transactions.map(t => [t.type, t.amount])).toEqual([['earned', 625], ['royalty_reversal', -625]])
    await refund()
    await payVendorShareForOrder('o1')
    expect(balance()).toBe(500)
  })

  it('pays nothing for a checkout nobody paid for', async () => {
    await payVendorShareForOrder('o1')
    expect([balance(), shares().length]).toEqual([500, 0])
  })
})

describe('what the share is a percent of', () => {
  it('is the price on the product, not the one the browser put on the order line', async () => {
    db.tables.order_items = [line(SHIRT, 1, 10_000)]
    await pay()
    expect(balance()).toBe(1125)
  })

  it('counts every one sold, across sizes, as one payment', async () => {
    db.tables.order_items = [line(SHIRT, 1), line(SHIRT, 2), line(HOUSE, 1)]
    db.tables.orders = [order({ subtotal: 105 })]
    await pay()
    expect(shares()).toMatchObject([{ amount_cents: 1875, metadata: { quantity: 3, sale_price_cents: 7500 } }])
    expect(balance()).toBe(500 + 1875)
  })

  it('is never more than the order’s products cost: two of them in the 2 for $25 deal pay on $25', async () => {
    db.tables.order_items = [line(SHIRT, 2)]
    await pay()
    expect(balance()).toBe(1125)
  })
})

describe('sales that are paid another way', () => {
  it('leaves a designed product to the designer’s own rate', async () => {
    db.tables.order_items = [line(DESIGNED, 1, 20), line(SHIRT)]
    db.tables.orders = [order({ subtotal: 45 })]
    Object.assign(db.tables.products[2], { vendor_id: 'vendor' }) // even when a vendor is on the row as well
    await pay()
    expect(shares().map(r => [r.user_id, r.product_id, r.amount_cents, r.metadata.model]).sort()).toEqual([
      ['designer', DESIGNED, 300, 'royalty_15'], ['vendor', SHIRT, 625, 'vendor_share'],
    ])
    expect(db.tables.user_wallets.find(w => w.user_id === 'designer')!.itc_balance).toBe(300)
  })

  it('does not step in with the vendor rate when a designed product left its designer no margin', async () => {
    db.tables.order_items = [line(DESIGNED, 1, 20)]
    Object.assign(db.tables.products[2], { vendor_id: 'vendor', cost_price: 20 })
    await pay()
    expect([balance(), shares().length]).toEqual([500, 0])
  })

  it('pays nothing on an order in a vendor’s own store, which Stripe already split', async () => {
    db.tables.orders = [order({ source: 'store:crystal', payment_status: 'paid' })]
    await payVendorShareForOrder('o1')
    expect([balance(), shares().length]).toEqual([500, 0])
  })

  it('pays nothing on ITP’s own product', async () => {
    db.tables.order_items = [line(HOUSE), line(null)]
    await pay()
    expect([balance(), shares().length]).toEqual([500, 0])
  })
})

describe('an order paid in full with ITC, which keeps its lines in metadata and its price from the browser', () => {
  const itcOrder = (subtotal: number, itc_amount: number) => {
    db.tables.order_items = []
    db.tables.orders = [order({
      payment_status: 'paid', subtotal, metadata: { itc_payment: { itc_amount }, items: [{ id: `${SHIRT}-M-Black`, productId: SHIRT, quantity: 1 }, { id: 'x', productId: '3d-print-abc', quantity: 1 }] },
    })]
  }

  it('pays the same $6.25, with a custom print in the same cart', async () => {
    itcOrder(25, 3150)
    await payVendorShareForOrder('o1')
    expect(balance()).toBe(1125)
  })

  it('pays a quarter of the ITC that was really taken when the browser lied about the price', async () => {
    itcOrder(10_000, 100)
    await payVendorShareForOrder('o1')
    expect(balance()).toBe(500 + 25)
  })
})

describe('when the payment does not go through', () => {
  it('keeps the order paid, leaves the sale unpaid on the vendor’s page, and tells the admins', async () => {
    db.fail = (table, op) => (table === 'user_wallets' && op === 'update' ? { message: 'wallet is down' } : undefined)
    expect(await pay()).toEqual({ claimed: true })
    expect(db.tables.orders[0].payment_status).toBe('paid')
    expect([balance(), shares()[0].status]).toEqual([500, 'pending'])
    expect(db.tables.itc_transactions).toEqual([])
    expect(bells()).toMatchObject([{ title: 'Vendor share needs a look: order ITP-1', message: '$6.25 for Koi Tee: the Wallet could not be credited: wallet is down' }])
    // Nothing was paid, so a refund takes nothing.
    db.fail = null
    await refund()
    expect(balance()).toBe(500)
  })

  it.each([
    ['the sale row', (t: string, op: string) => t === 'user_product_royalties' && op === 'insert', 500, /could not be recorded/],
    ['the paid mark', (t: string, op: string) => t === 'user_product_royalties' && op === 'update', 1125, /a refund would not take it back/],
    ['the history row', (t: string, op: string) => t === 'itc_transactions' && op === 'insert', 1125, /cannot be cashed out/],
  ])('says so when %s is not saved', async (_what, broken, left, message) => {
    db.fail = (table, op) => (broken(table, op) ? { message: 'down' } : undefined)
    expect(await pay()).toEqual({ claimed: true })
    expect(balance()).toBe(left)
    expect(bells()).toHaveLength(1)
    expect(bells()[0].message).toMatch(message)
  })

  it('never undoes the sale when the products cannot be read, and tells the admins', async () => {
    db.fail = table => (table === 'products' ? { message: 'down' } : undefined)
    expect(await pay()).toEqual({ claimed: true })
    expect([balance(), shares().length]).toEqual([500, 0])
    expect(bells()).toMatchObject([{ message: "If a vendor's product is on it, they have not been paid: products: down" }])
  })
})
