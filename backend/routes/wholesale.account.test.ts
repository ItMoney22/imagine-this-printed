// The wholesale routes through the real router (tasks 297ffeb5, 5f977c5a).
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
const { tables, caller, broken, mail } = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, any>[]>,
  caller: { sub: 'never-applied' },
  /** A table whose next writes fail, the way a dropped connection would. */
  broken: { table: '' },
  mail: { approved: vi.fn(), declined: vi.fn() },
}))

// Read from the live schema 2026-12-16; order_items, products and audit_logs 2026-12-17.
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
  order_items: `id order_id product_id product_name variant_id variant_name quantity unit_price subtotal metadata
    created_at`.split(/\s+/),
  products: `id name description price images category sku is_active is_featured metadata created_at updated_at
    vendor_id category_id slug status created_by_user_id is_user_generated view_count product_type digital_price
    shipping_cost file_url sizes colors print_locations meta_title meta_description search_keywords cost_price
    alt_text approved maker_agent_id`.split(/\s+/),
  audit_logs: `id user_id action entity entity_id changes metadata ip_address user_agent created_at`.split(/\s+/),
}

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  const used: string[] = []
  let picked: string[] = []
  let order: { col: string; ascending: boolean } | null = null
  let max = Infinity
  let one: 'single' | 'maybe' | null = null
  let write: { kind: 'update' | 'insert'; values: Row } | null = null
  const run = () => {
    const unknown = [...picked, ...used, ...Object.keys(write?.values ?? {})].find(c => !LIVE_COLUMNS[table]?.includes(c))
    if (unknown) {
      return { data: null, error: { code: '42703', message: `column ${table}.${unknown} does not exist` } }
    }
    if (write && broken.table === table) return { data: null, error: { code: '08006', message: 'connection lost' } }
    if (write?.kind === 'insert') {
      tables[table] = [...(tables[table] || []), { ...write.values }]
      return { data: null, error: null }
    }
    let rows = (tables[table] || []).filter(r => filters.every(f => f(r)))
    if (write) for (const r of rows) Object.assign(r, write.values)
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
    update: (values: Row) => { write = { kind: 'update', values }; return builder },
    insert: (values: Row) => { write = { kind: 'insert', values }; return builder },
    in: (c: string, list: unknown[]) => { used.push(c); filters.push(r => list.includes(r[c])); return builder },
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
vi.mock('../utils/email.js', () => ({
  sendNewWholesaleApplicationEmail: vi.fn(),
  sendWholesaleApprovedEmail: mail.approved,
  sendWholesaleDeclinedEmail: mail.declined,
}))

const { default: router } = await import('./wholesale.js')
const { invalidateAllCachedRoles } = await import('../lib/role-cache.js')

let server: Server
let base = ''

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/wholesale', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close() })

beforeEach(() => {
  invalidateAllCachedRoles()
  broken.table = ''
  mail.approved.mockReset().mockResolvedValue(true)
  mail.declined.mockReset().mockResolvedValue(true)
  tables.audit_logs = []
  tables.products = [
    { id: 'p1', name: 'Ember Tee', description: null, price: 25, images: ['ember.png'], category: 'shirts', is_active: true, metadata: null, sizes: ['M', 'L'], colors: ['Black'] },
  ]
  tables.order_items = [
    { id: 'i1', order_id: 'o2', product_id: 'p1', quantity: 12, metadata: { size: 'L', color: 'Black' } },
    { id: 'i2', order_id: 'o2', product_id: 'p1', quantity: 1, metadata: { size: null, color: null } },
    { id: 'i3', order_id: 'o2', product_id: null, quantity: 1, metadata: null },
    { id: 'i4', order_id: 'o1', product_id: 'p1', quantity: 99, metadata: { size: 'M', color: 'White' } },
  ]
  tables.user_profiles = [
    { id: 'boss', role: 'admin', email: 'boss@example.com' },
    { id: 'seller', role: 'vendor', email: 'seller@example.com' },
    { id: 'crew', role: 'manager', email: 'crew@example.com' },
    { id: 'never-applied', role: 'customer', email: 'shopper@example.com' },
    { id: 'applicant', role: 'customer', email: 'applicant@example.com', credit_limit: 0, payment_terms: 30 },
    {
      id: 'buyer', role: 'wholesale', wholesale_status: 'approved', wholesale_tier: 'silver',
      company_name: 'Test Shop', email: 'buyer@example.com', shipping_phone: '555-0100',
      credit_limit: 500, payment_terms: 15,
    },
  ]
  tables.wholesale_applications = [
    { id: 'old', user_id: 'applicant', company_name: 'Corner Store', business_type: 'retail', status: 'rejected', created_at: '2026-11-01' },
    {
      id: 'new', user_id: 'applicant', company_name: 'Corner Store', business_type: 'retail', status: 'pending', created_at: '2026-12-01',
      tax_id: '12-345', contact_first_name: 'Rosa', contact_email: 'applicant@example.com',
    },
    { id: 'seller-app', user_id: 'seller', company_name: 'Seller Co', business_type: 'reseller', status: 'pending', created_at: '2026-11-20', contact_email: 'seller@example.com' },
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

const APPS = '/admin/applications'
async function call(sub: string, method: string, path: string, body?: unknown) {
  caller.sub = sub
  const res = await fetch(`${base}/api/wholesale${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
const profile = (id: string) => tables.user_profiles.find(p => p.id === id)!
const application = (id: string) => tables.wholesale_applications.find(a => a.id === id)!
const TERMS = { tier: 'silver', creditLimit: 250, paymentTerms: 15 }

describe('who can review applications', () => {
  it.each(['applicant', 'buyer', 'seller', 'crew', 'nobody'])('%s gets 403 on every admin route, and nothing changes', async who => {
    const before = JSON.stringify(tables)
    expect((await call(who, 'GET', APPS)).status).toBe(403)
    expect((await call(who, 'POST', `${APPS}/new/approve`, TERMS)).status).toBe(403)
    expect((await call(who, 'POST', `${APPS}/new/decline`, { reason: 'no' })).status).toBe(403)
    expect(JSON.stringify(tables)).toBe(before)
    expect(mail.approved).not.toHaveBeenCalled()
    expect(mail.declined).not.toHaveBeenCalled()
  })
})

describe('GET /api/wholesale/admin/applications', () => {
  it('lists the waiting ones, longest wait first, and says who can be approved', async () => {
    const { status, body } = await call('boss', 'GET', APPS)
    expect(status).toBe(200)
    expect(body.applications.map((a: Row) => [a.id, a.canApprove])).toEqual([['seller-app', false], ['new', true]])
    expect(body.applications[0].account.role).toBe('vendor')
  })

  it('lists the declined ones when asked, and refuses a made-up status', async () => {
    expect((await call('boss', 'GET', `${APPS}?status=rejected`)).body.applications.map((a: Row) => a.id)).toEqual(['old'])
    expect((await call('boss', 'GET', `${APPS}?status=maybe`)).status).toBe(400)
  })
})

describe('approve', () => {
  it('turns the applicant into a buyer with exactly what the admin typed', async () => {
    expect((await account('applicant')).body.status).toBe('pending')
    expect(await call('boss', 'POST', `${APPS}/new/approve`, TERMS)).toEqual({ status: 200, body: { ok: true, status: 'approved', emailed: true } })

    expect(profile('applicant')).toMatchObject({
      role: 'wholesale', wholesale_status: 'approved', wholesale_tier: 'silver', credit_limit: 250, payment_terms: 15,
      company_name: 'Corner Store', business_type: 'retail', tax_id: '12-345',
    })
    expect(application('new')).toMatchObject({ status: 'approved', reviewed_by: 'boss' })
    expect(application('old').status).toBe('rejected')

    const { body } = await account('applicant')
    expect(body.status).toBe('approved')
    expect(body.account).toMatchObject({ companyName: 'Corner Store', tier: 'silver', discountRate: 0.25, creditLimit: 250, paymentTerms: 15 })
    expect(mail.approved).toHaveBeenCalledWith('applicant@example.com', {
      companyName: 'Corner Store', firstName: 'Rosa', tier: 'silver', discountRate: 0.25, creditLimit: 250, paymentTerms: 15,
    })
    expect(tables.audit_logs).toMatchObject([{ user_id: 'boss', action: 'WHOLESALE_APPROVED', entity_id: 'applicant', changes: { previous_role: 'customer', credit_limit: 250 } }])
  })

  it.each([
    ['no credit limit', { tier: 'silver', paymentTerms: 15 }],
    ['an empty credit limit', { tier: 'silver', creditLimit: '', paymentTerms: 15 }],
    ['a credit limit sent as text', { tier: 'silver', creditLimit: '500', paymentTerms: 15 }],
    ['a credit limit below zero', { tier: 'silver', creditLimit: -1, paymentTerms: 15 }],
    ['no tier', { creditLimit: 0, paymentTerms: 15 }],
    ['a made-up tier', { tier: 'constructor', creditLimit: 0, paymentTerms: 15 }],
    ['no payment terms', { tier: 'silver', creditLimit: 0 }],
    ['half a day', { tier: 'silver', creditLimit: 0, paymentTerms: 1.5 }],
  ])('refuses %s, and fills nothing in by itself', async (_what, body) => {
    const before = JSON.stringify(tables)
    expect((await call('boss', 'POST', `${APPS}/new/approve`, body)).status).toBe(400)
    expect(JSON.stringify(tables)).toBe(before)
    expect(mail.approved).not.toHaveBeenCalled()
  })

  it('keeps $0 credit and due-at-checkout as zero', async () => {
    await call('boss', 'POST', `${APPS}/new/approve`, { tier: 'bronze', creditLimit: 0, paymentTerms: 0 })
    expect((await account('applicant')).body.account).toMatchObject({ creditLimit: 0, paymentTerms: 0 })
  })

  it('never takes a vendor or an admin role away', async () => {
    const { status, body } = await call('boss', 'POST', `${APPS}/seller-app/approve`, TERMS)
    expect(status).toBe(409)
    expect(body.error).toMatch(/vendor/)
    expect(profile('seller').role).toBe('vendor')
    expect(application('seller-app').status).toBe('pending')
  })

  it('answers an application once', async () => {
    await call('boss', 'POST', `${APPS}/new/approve`, TERMS)
    expect((await call('boss', 'POST', `${APPS}/new/approve`, { ...TERMS, creditLimit: 9000 })).status).toBe(409)
    expect((await call('boss', 'POST', `${APPS}/new/decline`, { reason: 'changed my mind' })).status).toBe(409)
    expect(profile('applicant').credit_limit).toBe(250)
    expect(mail.approved).toHaveBeenCalledTimes(1)
    expect(mail.declined).not.toHaveBeenCalled()
  })

  it('goes back to waiting when the account could not be updated', async () => {
    broken.table = 'user_profiles'
    expect((await call('boss', 'POST', `${APPS}/new/approve`, TERMS)).status).toBe(500)
    expect(application('new')).toMatchObject({ status: 'pending', reviewed_by: null })
    expect(mail.approved).not.toHaveBeenCalled()
  })

  it('says so when the email did not go out', async () => {
    mail.approved.mockRejectedValueOnce(new Error('mail is down'))
    expect((await call('boss', 'POST', `${APPS}/new/approve`, TERMS)).body).toEqual({ ok: true, status: 'approved', emailed: false })
    expect(profile('applicant').role).toBe('wholesale')
  })

  it('answers 404 for an application that is not there', async () => {
    expect((await call('boss', 'POST', `${APPS}/gone/approve`, TERMS)).status).toBe(404)
  })
})

describe('decline', () => {
  it('saves the reason where the applicant reads it, and leaves the account alone', async () => {
    const reason = 'We need a business address first.'
    expect(await call('boss', 'POST', `${APPS}/new/decline`, { reason: `  ${reason} ` })).toEqual({ status: 200, body: { ok: true, status: 'rejected', emailed: true } })
    expect((await account('applicant')).body).toMatchObject({ status: 'rejected', application: { id: 'new', rejection_reason: reason } })
    expect(profile('applicant')).toMatchObject({ role: 'customer', credit_limit: 0 })
    expect(mail.declined).toHaveBeenCalledWith('applicant@example.com', { companyName: 'Corner Store', firstName: 'Rosa', reason })
  })

  it.each([{}, { reason: '   ' }, { reason: 'x'.repeat(1001) }])('needs a reason they can read', async body => {
    expect((await call('boss', 'POST', `${APPS}/new/decline`, body)).status).toBe(400)
    expect(application('new').status).toBe('pending')
  })
})

// It read order_items.variations, which the live table does not have, so every
// Quick Reorder answered 500.
describe('POST /api/wholesale/reorder', () => {
  it('answers the newest real order with the size and colour that were bought', async () => {
    const { status, body } = await call('buyer', 'POST', '/reorder')
    expect(status).toBe(200)
    expect(body.skipped).toBe(1)
    expect(body.items.map((i: Row) => [i.product.name, i.quantity, i.selectedSize, i.selectedColor])).toEqual([
      ['Ember Tee', 12, 'L', 'Black'],
      ['Ember Tee', 1, undefined, undefined],
    ])
  })

  it('is for approved buyers only', async () => {
    expect((await call('applicant', 'POST', '/reorder')).status).toBe(403)
  })
})
