// GET /api/wholesale/account through the real router (task 297ffeb5).
//
// Until 2026-12-16 the route selected user_profiles.phone, a column the live
// database does not have, so it answered 500 to every signed-in person and an
// approved buyer only ever saw the Apply form. The stand-in database below knows
// the live tables' real columns and refuses any other, the way Postgres does.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import express from 'express'

type Row = Record<string, any>
const { tables, caller } = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, any>[]>,
  caller: { sub: 'never-applied' },
}))

// Read from the live schema 2026-12-16.
const LIVE_COLUMNS: Record<string, string[]> = {
  user_profiles: `id user_id username display_name first_name last_name bio profile_image location website
    social_links is_public show_order_history show_designs show_models role points itc_balance stripe_account_id
    company_name business_type tax_id wholesale_status wholesale_tier credit_limit payment_terms joined_date
    created_at updated_at avatar_url email_verified metadata preferences email full_name referral_code
    cover_image_url show_activity allow_messages social_tiktok show_reviews shipping_address_line1
    shipping_address_line2 shipping_city shipping_state shipping_zip shipping_country shipping_phone referred_by
    welcome_email_sent_at`.split(/\s+/),
  wholesale_applications: `id user_id company_name business_type tax_id contact_first_name contact_last_name
    contact_email contact_phone address message status reviewed_by reviewed_at rejection_reason created_at
    updated_at`.split(/\s+/),
  orders: `id order_number user_id customer_email customer_name subtotal tax_amount shipping_amount discount_amount
    total currency status payment_status fulfillment_status payment_method payment_intent_id charge_id
    billing_address shipping_address tracking_number tracking_company estimated_delivery notes internal_notes source
    kiosk_id discount_codes referral_code tags metadata cancelled_at shipped_at delivered_at created_at updated_at
    shipping_label_url attribution etsy_receipt_id paid_at`.split(/\s+/),
}

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  const used: string[] = []
  let picked: string[] = []
  let order: { col: string; ascending: boolean } | null = null
  let max = Infinity
  let one: 'single' | 'maybe' | null = null
  const run = () => {
    const unknown = [...picked, ...used].find(c => !LIVE_COLUMNS[table]?.includes(c))
    if (unknown) {
      return { data: null, error: { code: '42703', message: `column ${table}.${unknown} does not exist` } }
    }
    let rows = (tables[table] || []).filter(r => filters.every(f => f(r)))
    if (order) {
      const { col, ascending } = order
      rows = [...rows].sort((a, b) => (a[col] < b[col] ? -1 : 1) * (ascending ? 1 : -1))
    }
    rows = rows.slice(0, max).map(r => Object.fromEntries(picked.map(c => [c, r[c] ?? null])))
    if (!one) return { data: rows, error: null }
    if (rows.length === 0 && one === 'single') return { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    return { data: rows[0] ?? null, error: null }
  }
  const builder: any = {
    select: (cols: string) => { picked = cols.split(',').map(c => c.trim()); return builder },
    eq: (c: string, v: unknown) => { used.push(c); filters.push(r => r[c] === v); return builder },
    not: (c: string, _op: string, list: string) => {
      used.push(c)
      const out = list.replace(/[()]/g, '').split(',')
      filters.push(r => !out.includes(r[c]))
      return builder
    },
    order: (col: string, opts: { ascending: boolean }) => {
      used.push(col)
      order = { col, ascending: opts.ascending }
      return builder
    },
    limit: (n: number) => { max = n; return builder },
    single: () => { one = 'single'; return builder },
    maybeSingle: () => { one = 'maybe'; return builder },
    then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
  }
  return builder
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => query(t) } }))
vi.mock('../middleware/supabaseAuth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { id: caller.sub, sub: caller.sub }; next() },
}))
vi.mock('../utils/email.js', () => ({ sendNewWholesaleApplicationEmail: vi.fn() }))

const { default: router } = await import('./wholesale.js')

let server: Server
let base = ''

beforeAll(async () => {
  const app = express()
  app.use('/api/wholesale', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close() })

beforeEach(() => {
  tables.user_profiles = [
    { id: 'never-applied', role: 'customer', email: 'shopper@example.com' },
    { id: 'applicant', role: 'customer', email: 'applicant@example.com' },
    {
      id: 'buyer', role: 'wholesale', wholesale_status: 'approved', wholesale_tier: 'silver',
      company_name: 'Test Shop', email: 'buyer@example.com', shipping_phone: '555-0100',
      credit_limit: 500, payment_terms: 15,
    },
  ]
  tables.wholesale_applications = [
    { id: 'old', user_id: 'applicant', company_name: 'Corner Store', business_type: 'retail', status: 'rejected', created_at: '2026-11-01' },
    { id: 'new', user_id: 'applicant', company_name: 'Corner Store', business_type: 'retail', status: 'pending', created_at: '2026-12-01' },
  ]
  tables.orders = [
    { id: 'o1', user_id: 'buyer', order_number: 'ITP-1', total: '40.00', status: 'delivered', created_at: '2026-12-01' },
    { id: 'o2', user_id: 'buyer', order_number: 'ITP-2', total: '60.00', status: 'processing', created_at: '2026-12-10' },
    { id: 'o3', user_id: 'buyer', order_number: 'ITP-3', total: '999.00', status: 'cancelled', created_at: '2026-12-12' },
  ]
})

async function account(sub: string) {
  caller.sub = sub
  const res = await fetch(`${base}/api/wholesale/account`)
  return { status: res.status, body: await res.json() }
}

describe('GET /api/wholesale/account', () => {
  it('answers not_applied to someone who never applied', async () => {
    expect(await account('never-applied')).toEqual({ status: 200, body: { status: 'not_applied' } })
  })

  it('answers the newest application to someone who applied', async () => {
    const { status, body } = await account('applicant')
    expect(status).toBe(200)
    expect(body).toMatchObject({ status: 'pending', application: { id: 'new', company_name: 'Corner Store' } })
  })

  it('answers the real account to an approved buyer, with the phone on their profile', async () => {
    const { status, body } = await account('buyer')
    expect(status).toBe(200)
    expect(body.status).toBe('approved')
    expect(body.account).toMatchObject({
      companyName: 'Test Shop', tier: 'silver', contactEmail: 'buyer@example.com', contactPhone: '555-0100',
      creditLimit: 500, paymentTerms: 15, totalOrders: 2, totalSpent: 100, lastOrderDate: '2026-12-10',
    })
    expect(body.account.recentOrders.map((o: Row) => o.orderNumber)).toEqual(['ITP-2', 'ITP-1'])
  })
})
