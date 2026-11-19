import { describe, it, expect, vi } from 'vitest'

// The service imports the shared Supabase client; these tests hand it their own.
vi.mock('../lib/supabase.js', () => ({ supabase: { from: () => { throw new Error('real supabase must not be used') } } }))

import { buildStorefrontSales, listStorefrontSales, saleStateOf, type SalesOrderRow } from './storefront-sales.js'

// Task edf62053: the I AM Network pays each member their shirt share from this
// read-out, so it must name the storefront's own id (externalRef), never list
// an unpaid order, show a refund when it happens, and never leak another
// creator's or another vendor's products.

const CREATOR = '41c6873c-0000-4000-8000-00000000a053'
const SHIRT = 'aaaaaaaa-0000-4000-8000-0000000000a1'
const OTHER_SHIRT = 'aaaaaaaa-0000-4000-8000-0000000000a2'
const ITEM_REF = 'c4ea7000-0000-4000-8000-000000000091'

const order = (id: string, fields: Partial<SalesOrderRow> = {}): SalesOrderRow => ({
  id,
  order_number: `ITP-${id.toUpperCase()}`,
  status: 'processing',
  payment_status: 'paid',
  currency: 'usd',
  created_at: '2026-11-20T15:00:00.000Z',
  updated_at: '2026-11-20T15:01:00.000Z',
  ...fields,
})

describe('saleStateOf', () => {
  it('reads the paid state the way ITP writes it', () => {
    expect(saleStateOf({ status: 'processing', payment_status: 'paid' })).toBe('paid')
    expect(saleStateOf({ status: 'shipped', payment_status: 'partially_refunded' })).toBe('paid')
    expect(saleStateOf({ status: 'on_hold', payment_status: 'disputed' })).toBe('disputed')
    expect(saleStateOf({ status: 'refunded', payment_status: 'refunded' })).toBe('refunded')
    expect(saleStateOf({ status: 'cancelled', payment_status: 'paid' })).toBe('cancelled')
  })

  it('an order nobody paid for is not a sale', () => {
    expect(saleStateOf({ status: 'pending', payment_status: 'pending' })).toBeNull()
    expect(saleStateOf({ status: 'cancelled', payment_status: 'pending' })).toBeNull()
    expect(saleStateOf({ status: null, payment_status: null })).toBeNull()
  })
})

describe('buildStorefrontSales', () => {
  const products = [{ id: SHIRT, metadata: { external_ref: ITEM_REF, storefront_vendor: 'iamnetwork' } }]

  it('one line per order and product: two sizes of one shirt sum, with the externalRef and what ITP booked', () => {
    const sales = buildStorefrontSales({
      products,
      orders: [order('o1')],
      items: [
        { order_id: 'o1', product_id: SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'o1', product_id: SHIRT, quantity: 2, unit_price: '30.50' },
      ],
      royalties: [{ order_id: 'o1', product_id: SHIRT, amount_cents: 4_993, status: 'credited' }],
    })
    expect(sales).toHaveLength(1)
    expect(sales[0]).toMatchObject({
      orderId: 'o1',
      orderNumber: 'ITP-O1',
      productId: SHIRT,
      externalRef: ITEM_REF,
      quantity: 3,
      subtotalCents: 2_800 + 2 * 3_050,
      currency: 'usd',
      state: 'paid',
      creatorMarginCents: 4_993,
      soldAt: '2026-11-20T15:00:00.000Z',
    })
  })

  it('an unpaid order, a product of someone else and a line with no product are left out', () => {
    const sales = buildStorefrontSales({
      products,
      orders: [order('paid'), order('unpaid', { status: 'pending', payment_status: 'pending' })],
      items: [
        { order_id: 'unpaid', product_id: SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'paid', product_id: OTHER_SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'paid', product_id: null, quantity: 1, unit_price: 28 },
      ],
      royalties: [],
    })
    expect(sales).toEqual([])
  })

  it('a refund reads refunded and ITP\'s reversed booking counts as nothing booked', () => {
    const sales = buildStorefrontSales({
      products,
      orders: [order('o2', { status: 'refunded', payment_status: 'refunded', updated_at: '2026-11-25T10:00:00.000Z' })],
      items: [{ order_id: 'o2', product_id: SHIRT, quantity: 1, unit_price: 28 }],
      royalties: [{ order_id: 'o2', product_id: SHIRT, amount_cents: 1_516, status: 'reversed' }],
    })
    expect(sales[0]).toMatchObject({ state: 'refunded', creatorMarginCents: null, updatedAt: '2026-11-25T10:00:00.000Z' })
  })

  it('oldest change first, so a reader can walk forward', () => {
    const sales = buildStorefrontSales({
      products,
      orders: [order('late', { updated_at: '2026-11-22T00:00:00.000Z' }), order('early', { updated_at: '2026-11-21T00:00:00.000Z' })],
      items: [
        { order_id: 'late', product_id: SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'early', product_id: SHIRT, quantity: 1, unit_price: 28 },
      ],
      royalties: [],
    })
    expect(sales.map((s) => s.orderId)).toEqual(['early', 'late'])
  })
})

describe('listStorefrontSales', () => {
  /** A stand-in for the Supabase client: answers from `tables`, applies eq / in / gte, and keeps every filter it saw. */
  function fakeDb(tables: Record<string, Record<string, any>[]>) {
    const seen: { table: string; filters: [string, string, any][] }[] = []
    const from = (table: string) => {
      const filters: [string, string, any][] = []
      seen.push({ table, filters })
      const pick = (row: Record<string, any>, column: string) =>
        column.includes('->>') ? row[column.split('->>')[0]]?.[column.split('->>')[1]] : row[column]
      const chain: any = {
        select: () => chain,
        eq: (c: string, v: any) => (filters.push(['eq', c, v]), chain),
        in: (c: string, v: any[]) => (filters.push(['in', c, v]), chain),
        gte: (c: string, v: any) => (filters.push(['gte', c, v]), chain),
        limit: () => chain,
        then: (resolve: (value: unknown) => void) => {
          const data = (tables[table] || []).filter((row) =>
            filters.every(([op, c, v]) =>
              op === 'eq' ? pick(row, c) === v : op === 'in' ? v.includes(pick(row, c)) : String(pick(row, c)) >= String(v),
            ),
          )
          resolve({ data, error: null })
        },
      }
      return chain
    }
    return { db: { from }, seen }
  }

  it('lists only this creator\'s products made through this vendor, orders changed since the date', async () => {
    const { db, seen } = fakeDb({
      products: [
        { id: SHIRT, created_by_user_id: CREATOR, metadata: { external_ref: ITEM_REF, storefront_vendor: 'iamnetwork' } },
        { id: OTHER_SHIRT, created_by_user_id: 'someone-else', metadata: { external_ref: 'x', storefront_vendor: 'iamnetwork' } },
        { id: 'darrell-shirt', created_by_user_id: CREATOR, metadata: { external_ref: 'y', storefront_vendor: 'darrell' } },
      ],
      order_items: [
        { order_id: 'new', product_id: SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'old', product_id: SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'new', product_id: OTHER_SHIRT, quantity: 1, unit_price: 28 },
        { order_id: 'new', product_id: 'darrell-shirt', quantity: 1, unit_price: 28 },
      ],
      orders: [order('new', { updated_at: '2026-11-20T00:00:00.000Z' }), order('old', { updated_at: '2026-01-01T00:00:00.000Z' })],
      user_product_royalties: [{ order_id: 'new', product_id: SHIRT, amount_cents: 1_516, status: 'credited' }],
    })
    const sales = await listStorefrontSales({ creatorUserId: CREATOR, vendor: 'iamnetwork', since: '2026-11-01T00:00:00.000Z', limit: 50 }, db)
    expect(sales).toHaveLength(1)
    expect(sales[0]).toMatchObject({ orderId: 'new', productId: SHIRT, externalRef: ITEM_REF, creatorMarginCents: 1_516 })
    const productQuery = seen.find((s) => s.table === 'products')!
    expect(productQuery.filters).toContainEqual(['eq', 'created_by_user_id', CREATOR])
    expect(productQuery.filters).toContainEqual(['eq', 'metadata->>storefront_vendor', 'iamnetwork'])
  })

  it('a creator with no products answers empty without reading orders', async () => {
    const { db, seen } = fakeDb({ products: [] })
    expect(await listStorefrontSales({ creatorUserId: CREATOR, vendor: 'iamnetwork', since: '2026-11-01T00:00:00.000Z', limit: 50 }, db)).toEqual([])
    expect(seen.map((s) => s.table)).toEqual(['products'])
  })
})
