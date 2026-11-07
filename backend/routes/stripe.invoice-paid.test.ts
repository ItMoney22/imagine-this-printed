// Replays Stripe's invoice events through the real POST /webhook route (task 1af37caf).
//
// David 2026-11-07: Jalynn Simmons paid a $100 admin invoice and nothing moved:
// the row stayed 'sent', it missed Collected, and nobody was told. handleInvoicePaid
// returned at its first line for any invoice with a blank metadata.founder_id, and
// every invoice from the admin Create Invoice modal has one.
//
// Signed with a throwaway secret, against an in-memory stand-in for the database.
// No live table, no Stripe call, no email transport.
import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import express from 'express'
import Stripe from 'stripe'

type Row = Record<string, any>
const { tables, emails } = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, any>[]>,
  emails: { teamAlert: [] as any[], anyOther: [] as string[] },
}))

// Just enough of the supabase-js builder for this route: filters collect, then
// the awaited chain runs them against the rows above.
function query(table: string) {
  const filters: Array<(r: Row) => boolean> = []
  let patch: Row | null = null
  let wantRows = false
  let single = false
  const run = async () => {
    const rows = (tables[table] ||= []).filter(r => filters.every(f => f(r)))
    if (patch) rows.forEach(r => Object.assign(r, patch))
    if (single) return { data: rows[0] ?? null, error: rows[0] ? null : { message: 'no row' } }
    return { data: patch && !wantRows ? null : rows.map(r => ({ ...r })), error: null }
  }
  const builder: any = {
    select: () => { wantRows = true; return builder },
    update: (p: Row) => { patch = p; return builder },
    eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return builder },
    neq: (c: string, v: unknown) => { filters.push(r => r[c] !== v); return builder },
    single: () => { single = true; return builder },
    insert: async (row: Row) => { (tables[table] ||= []).push(row); return { error: null } },
    then: (ok: any, bad: any) => run().then(ok, bad),
  }
  return builder
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => query(t) } }))

// Every sender in the module is replaced: the team alert is recorded, and any other
// one being called is the failure this suite exists to catch (no customer email).
vi.mock('../utils/email.js', async importOriginal => {
  const real = await importOriginal<Record<string, unknown>>()
  const stubbed: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(real)) {
    stubbed[name] = typeof value === 'function'
      ? async () => { emails.anyOther.push(name); return true }
      : value
  }
  stubbed.sendInvoicePaidTeamEmail = async (opts: any) => { emails.teamAlert.push(opts); return true }
  return stubbed
})

const WEBHOOK_SECRET = 'whsec_invoice_replay_not_real'
process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.SUPABASE_JWT_SECRET ||= 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.STRIPE_SECRET_KEY = 'sk_test_invoice_replay'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.WATCHTOWER_INTERNAL_SECRET = 'test-watchtower-secret'
process.env.WATCHTOWER_URL = 'https://watchtower.test'

const { default: router } = await import('./stripe.js')

const signer = new Stripe('sk_test_invoice_replay', { apiVersion: '2025-02-24.acacia' })
const PAID_AT = 1794006600 // Stripe's own moment, 2026-11-06, not the time the event landed
const realFetch = globalThis.fetch
let server: Server
let base = ''
let outbound: Array<{ url: string; headers: any; body: any }> = []

beforeAll(async () => {
  const app = express()
  app.use('/api/stripe/webhook', express.raw({ type: '*/*' }))
  app.use('/api/stripe', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).startsWith(base)) return realFetch(url, init)
    outbound.push({ url: String(url), headers: init?.headers, body: JSON.parse(init?.body ?? '{}') })
    return { ok: true, status: 200, json: async () => ({ ok: true, results: [{ sent: true }] }) } as unknown as Response
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
  server.close()
})

function replay(type: string, invoice: Row) {
  const payload = JSON.stringify({ id: `evt_${type}`, object: 'event', type, data: { object: invoice } })
  const header = signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET })
  return fetch(`${base}/api/stripe/webhook`, {
    method: 'POST',
    headers: { 'stripe-signature': header, 'content-type': 'application/json' },
    body: payload,
  })
}

const stripeInvoice = (id: string, founderId: string, over: Row = {}) => ({
  id,
  object: 'invoice',
  number: 'AYPNRZRS-0001',
  status: 'paid',
  amount_paid: 10000,
  status_transitions: { paid_at: PAID_AT },
  metadata: { invoice_type: founderId ? 'founder' : 'admin', founder_id: founderId },
  ...over,
})

const invoiceRow = (over: Row = {}): Row => ({
  id: 'row-admin',
  stripe_invoice_id: 'in_admin',
  invoice_type: 'admin',
  founder_id: null,
  status: 'sent',
  paid_at: null,
  client_name: 'Jalynn Simmons',
  client_email: 'client@example.test',
  subtotal_cents: 10000,
  founder_earnings_cents: 0,
  line_items: [{ description: 'Custom shirt Order Drummer 5- XL', amount_cents: 10000, quantity: 1 }],
  memo: null,
  ...over,
})

const row = (id: string) => tables.founder_invoices.find(r => r.id === id)!

beforeEach(() => {
  for (const name of Object.keys(tables)) delete tables[name]
  emails.teamAlert.length = 0
  emails.anyOther.length = 0
  outbound = []
})

describe('invoice.paid on an admin invoice (blank founder_id)', () => {
  beforeEach(() => { tables.founder_invoices = [invoiceRow()] })

  it("marks the row paid at Stripe's own paid time", async () => {
    const res = await replay('invoice.paid', stripeInvoice('in_admin', ''))
    expect(res.status).toBe(200)
    expect(row('row-admin').status).toBe('paid')
    expect(row('row-admin').paid_at).toBe(new Date(PAID_AT * 1000).toISOString())
  })

  it('tells David who paid, how much and what for, on the bell, the team email and direct', async () => {
    await replay('invoice.paid', stripeInvoice('in_admin', ''))

    const [bell] = tables.admin_notifications
    expect(bell.type).toBe('new_order')
    expect(`${bell.title} ${bell.message}`).toContain('Jalynn Simmons')
    expect(`${bell.title} ${bell.message}`).toContain('$100.00')
    expect(`${bell.title} ${bell.message}`).toContain('Custom shirt Order Drummer 5- XL')

    expect(emails.teamAlert).toHaveLength(1)
    expect(emails.teamAlert[0]).toMatchObject({
      payer: 'Jalynn Simmons',
      amount: 100,
      description: 'Custom shirt Order Drummer 5- XL',
      invoiceNumber: 'AYPNRZRS-0001',
    })

    expect(outbound).toHaveLength(1)
    expect(outbound[0].url).toBe('https://watchtower.test/api/notify/household')
    expect(outbound[0].headers['x-internal-secret']).toBe('test-watchtower-secret')
    expect(outbound[0].body.to).toBe('david')
    // Named on purpose: left to its defaults the route answers 200 and sends nothing.
    expect(outbound[0].body.channels).toEqual(['email'])
    expect(outbound[0].body.body).toContain('Jalynn Simmons')
    expect(outbound[0].body.body).toContain('$100.00')
    expect(outbound[0].body.body).toContain('Custom shirt Order Drummer 5- XL')
  })

  it('emails no customer and credits no wallet', async () => {
    tables.user_wallets = [{ user_id: 'founder-1', itc_balance: 500 }]
    await replay('invoice.paid', stripeInvoice('in_admin', ''))
    expect(emails.anyOther).toEqual([])
    expect(JSON.stringify(emails.teamAlert)).not.toContain('"to"')
    expect(tables.user_wallets[0].itc_balance).toBe(500)
    expect(tables.itc_transactions ?? []).toEqual([])
  })

  it('a redelivery changes nothing and alerts nobody twice', async () => {
    await replay('invoice.paid', stripeInvoice('in_admin', ''))
    const firstPaidAt = row('row-admin').paid_at
    const res = await replay('invoice.paid', stripeInvoice('in_admin', '', { status_transitions: { paid_at: PAID_AT + 500 } }))
    expect(res.status).toBe(200)
    expect(row('row-admin').paid_at).toBe(firstPaidAt)
    expect(tables.admin_notifications).toHaveLength(1)
    expect(emails.teamAlert).toHaveLength(1)
    expect(outbound).toHaveLength(1)
  })

  it('an alert channel that fails does not fail the delivery or stop the others', async () => {
    const before = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).startsWith(base)) return realFetch(url, init)
      throw new Error('watchtower down')
    }) as typeof fetch
    const res = await replay('invoice.paid', stripeInvoice('in_admin', ''))
    globalThis.fetch = before
    expect(res.status).toBe(200)
    expect(row('row-admin').status).toBe('paid')
    expect(tables.admin_notifications).toHaveLength(1)
    expect(emails.teamAlert).toHaveLength(1)
  })

  it('logs an error when the notify route answers 200 but delivered nothing', async () => {
    // Measured live 2026-11-07: 200 with {sent:false, reason:'no channels enabled'}.
    const { notifyInvoicePaid } = await import('../services/invoice-paid-alert.js')
    const before = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, results: [{ recipient: 'david', channel: 'in_app', sent: false, reason: 'no channels enabled' }] }),
    })) as unknown as typeof fetch
    const log = { error: vi.fn() }
    await notifyInvoicePaid(invoiceRow() as any, stripeInvoice('in_admin', '') as any, log as any)
    globalThis.fetch = before
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.error.mock.calls[0][1]).toContain('David was not reached')
  })

  it('an invoice this site never issued touches nothing and alerts nobody', async () => {
    const res = await replay('invoice.paid', stripeInvoice('in_someone_else', ''))
    expect(res.status).toBe(200)
    expect(row('row-admin').status).toBe('sent')
    expect(tables.admin_notifications ?? []).toEqual([])
    expect(outbound).toEqual([])
  })
})

describe('invoice.paid on a founder invoice', () => {
  beforeEach(() => {
    tables.founder_invoices = [invoiceRow({
      id: 'row-founder',
      stripe_invoice_id: 'in_founder',
      invoice_type: 'founder',
      founder_id: 'founder-1',
      founder_earnings_cents: 3500,
    })]
    // A string, as supabase-js returns NUMERIC: "500" + 3500 must not become "5003500".
    tables.user_wallets = [{ user_id: 'founder-1', itc_balance: '500' }]
  })

  it('still credits the 35% as ITC, with the same ledger row as before', async () => {
    const res = await replay('invoice.paid', stripeInvoice('in_founder', 'founder-1'))
    expect(res.status).toBe(200)
    expect(row('row-founder').status).toBe('paid')
    expect(tables.user_wallets[0].itc_balance).toBe(4000)
    expect(tables.itc_transactions).toHaveLength(1)
    expect(tables.itc_transactions[0]).toMatchObject({
      user_id: 'founder-1',
      type: 'reward',
      amount: 3500,
      balance_after: 4000,
      reference: 'row-founder',
      metadata: { description: 'Invoice earnings (35% of $100.00)', usd_value: 35 },
    })
  })

  it('a redelivery does not credit the founder twice', async () => {
    await replay('invoice.paid', stripeInvoice('in_founder', 'founder-1'))
    await replay('invoice.paid', stripeInvoice('in_founder', 'founder-1'))
    expect(tables.user_wallets[0].itc_balance).toBe(4000)
    expect(tables.itc_transactions).toHaveLength(1)
  })

  it('is reported to David too, and emails no customer', async () => {
    await replay('invoice.paid', stripeInvoice('in_founder', 'founder-1'))
    expect(tables.admin_notifications).toHaveLength(1)
    expect(outbound).toHaveLength(1)
    expect(emails.anyOther).toEqual([])
  })
})

describe('invoice.payment_failed', () => {
  it('no longer skips an admin invoice', async () => {
    tables.founder_invoices = [invoiceRow()]
    const res = await replay('invoice.payment_failed', stripeInvoice('in_admin', '', { status: 'open', amount_paid: 0 }))
    expect(res.status).toBe(200)
    expect(row('row-admin').status).toBe('overdue')
  })

  it('still marks a founder invoice overdue', async () => {
    tables.founder_invoices = [invoiceRow({ id: 'row-founder', stripe_invoice_id: 'in_founder', founder_id: 'founder-1' })]
    await replay('invoice.payment_failed', stripeInvoice('in_founder', 'founder-1', { status: 'open' }))
    expect(row('row-founder').status).toBe('overdue')
  })

  it('never reopens a paid or a voided invoice', async () => {
    tables.founder_invoices = [
      invoiceRow({ id: 'row-paid', stripe_invoice_id: 'in_paid', status: 'paid' }),
      invoiceRow({ id: 'row-void', stripe_invoice_id: 'in_void', status: 'void' }),
    ]
    await replay('invoice.payment_failed', stripeInvoice('in_paid', ''))
    await replay('invoice.payment_failed', stripeInvoice('in_void', ''))
    expect(row('row-paid').status).toBe('paid')
    expect(row('row-void').status).toBe('void')
  })
})
