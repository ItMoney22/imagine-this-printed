import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'

// GET /api/kiosk/report (task 8f3d1131). The page used to show every vendor two made-up kiosks and a "John Doe" order.
// Runs the REAL router and role check; only the database and the sign-in are faked. What must hold:
//   * nobody sees another person's kiosk or its customers, except an admin;
//   * only money a kiosk took counts;
//   * a database error is an error, never an empty list.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.SUPABASE_JWT_SECRET ||= 'test-jwt-secret'

// The columns the live database has (read 2026-12-17). 001_initial_schema.sql lists more, and they do not exist there.
const LIVE: Record<string, string[]> = {
  kiosks: ['id', 'name', 'location', 'user_id', 'is_active', 'created_at', 'updated_at'],
  orders: ['id', 'order_number', 'total', 'payment_method', 'payment_status', 'customer_name', 'created_at', 'metadata', 'source'],
  order_items: ['id', 'order_id', 'product_id', 'product_name', 'quantity', 'unit_price', 'subtotal', 'metadata', 'created_at'],
}
let tables: Record<string, any[]> = {}
let broken: string | null = null
let me = { sub: 'vendor-1', role: 'vendor' as string | null }

const cell = (row: any, path: string) => path.split(/->>?/).reduce((v, k) => v?.[k], row)

function builder(table: string) {
  const asked: string[] = []
  const filters: ((r: any) => boolean)[] = []
  let window: [number, number] = [0, 999]
  const b: any = {
    select: (c: string) => { asked.push(...c.split(',').map(s => s.trim())); return b },
    eq: (c: string, v: any) => { asked.push(c); filters.push(r => cell(r, c) === v); return b },
    in: (c: string, v: any[]) => { asked.push(c); filters.push(r => v.includes(cell(r, c))); return b },
    order: () => b,
    range: (from: number, to: number) => { window = [from, to]; return b },
    then: (ok: any, err: any) => {
      const missing = asked.map(c => c.split('->')[0]).find(c => !LIVE[table]?.includes(c))
      const error = broken === table ? `${table} is down` : missing ? `column ${table}.${missing} does not exist` : null
      const rows = (tables[table] ?? []).filter(r => filters.every(f => f(r))).slice(window[0], window[1] + 1)
      return Promise.resolve(error ? { data: null, error: { message: error } } : { data: rows, error: null }).then(ok, err)
    },
  }
  return b
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => builder(t) } }))
vi.mock('../lib/jose.js', () => ({ jose: async () => ({ decodeJwt: () => ({}), jwtVerify: async () => ({ payload: { sub: me.sub } }) }) }))
vi.mock('../lib/role-cache.js', () => ({ getCachedRole: async () => me.role }))

let base = ''
let server: any
beforeAll(async () => {
  const { default: router } = await import('./kiosk.js')
  const app = express()
  app.use('/api/kiosk', router)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 30_000)
afterAll(() => server?.close())

const get = async (headers: Record<string, string> = { authorization: 'Bearer t' }) => {
  const r = await fetch(`${base}/api/kiosk/report`, { headers })
  return { status: r.status, body: await r.json() }
}

const kiosk = (id: string, user_id: string | null, more: any = {}) => ({ id, name: `Kiosk ${id}`, location: 'Front', user_id, is_active: true, created_at: '2026-12-01T10:00:00', updated_at: null, ...more })
const order = (id: string, kioskId: string, more: any = {}) => ({
  id, order_number: `KIOSK-${id}`, total: 25, payment_method: 'cash', payment_status: 'completed', customer_name: 'Ana', source: 'kiosk', created_at: '2026-12-10T15:00:00Z',
  metadata: { kioskId, completedAt: '2026-12-10T15:02:00Z', commission: { vendorAmount: 6.25, platformFee: 1.75, partnerCommission: 1.25 } }, ...more,
})

beforeEach(() => {
  me = { sub: 'vendor-1', role: 'vendor' }
  broken = null
  tables = {
    kiosks: [kiosk('k1', 'vendor-1'), kiosk('k2', 'vendor-2')],
    orders: [order('a', 'k1'), order('b', 'k2', { customer_name: 'Somebody Else' })],
    order_items: [{ id: 'i1', order_id: 'a', product_id: 'p1', product_name: 'Koi Tee', quantity: 1, subtotal: 25 }, { id: 'i2', order_id: 'b', product_id: 'p2', product_name: 'Mug', quantity: 1, subtotal: 25 }],
  }
})

describe('GET /api/kiosk/report', () => {
  it('gives a vendor with no kiosk nothing', async () => {
    me.sub = 'vendor-3'
    expect(await get()).toEqual({ status: 200, body: { kiosks: [], sales: [] } })
  })

  it('gives a vendor their own kiosk and its sale, whole', async () => {
    const { status, body } = await get()
    expect(status).toBe(200)
    expect(body.kiosks).toEqual([{ id: 'k1', name: 'Kiosk k1', location: 'Front', vendorId: 'vendor-1', isActive: true, createdAt: '2026-12-01T10:00:00' }])
    expect(body.sales).toEqual([{
      id: 'a', orderNumber: 'KIOSK-a', kioskId: 'k1', date: '2026-12-10T15:02:00Z', totalCents: 2500, paymentMethod: 'cash', customerName: 'Ana',
      items: [{ productId: 'p1', name: 'Koi Tee', quantity: 1, cents: 2500 }],
      split: { vendorCents: 625, platformCents: 175, partnerCents: 125 },
    }])
  })

  it('never shows a vendor or a founder somebody else\'s kiosk or customer', async () => {
    for (const role of ['vendor', 'founder']) {
      me = { sub: 'vendor-1', role }
      expect(JSON.stringify((await get()).body)).not.toMatch(/k2|Somebody Else|Mug/)
    }
  })

  it('shows an admin every kiosk', async () => {
    me = { sub: 'admin-1', role: 'admin' }
    const { body } = await get()
    expect(body.kiosks.map((k: any) => k.id)).toEqual(['k1', 'k2'])
    expect(body.sales).toHaveLength(2)
  })

  it('counts only money a kiosk took and kept, newest first', async () => {
    tables.orders = [
      order('old', 'k1', { metadata: { kioskId: 'k1', completedAt: '2026-12-01T09:00:00Z' } }),
      order('new', 'k1'),
      order('partly', 'k1', { payment_status: 'partially_refunded', metadata: { kioskId: 'k1', completedAt: '2026-12-05T09:00:00Z' } }),
      order('unpaid', 'k1', { payment_status: 'pending' }),
      order('refunded', 'k1', { payment_status: 'refunded' }),
      order('web', 'k1', { source: 'web' }),
    ]
    const { body } = await get()
    expect(body.sales.map((s: any) => s.id)).toEqual(['new', 'partly', 'old'])
    expect(body.sales[2].split).toEqual({ vendorCents: 0, platformCents: 0, partnerCents: 0 })
  })

  it('reads past the database\'s 1,000 rows a page', async () => {
    tables.orders = Array.from({ length: 1001 }, (_, i) => order(`o${i}`, 'k1'))
    expect((await get()).body.sales).toHaveLength(1001)
  })

  it.each(['kiosks', 'orders', 'order_items'])('answers an error, not an empty list, when %s cannot be read', async (table) => {
    broken = table
    const { status, body } = await get()
    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Your kiosk sales did not load. Try again.' })
  })

  it('turns away a customer and anyone signed out', async () => {
    me = { sub: 'c1', role: 'customer' }
    expect((await get()).status).toBe(403)
    expect((await get({})).status).toBe(401)
  })
})
