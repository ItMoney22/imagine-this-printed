import { describe, it, expect, vi, beforeEach } from 'vitest'

// backend/services/stripe-connect.ts processInstantPayout: a Stripe Connect cash-out may only
// pay out EARNED ITC (money audit 2026-11-27, ITP line P1). Bought ITC is refused before any
// wallet change or Stripe call.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_fake'

type Row = Record<string, any>
let db: Record<string, Row[]>

const transfersCreate = vi.fn(async () => ({ id: 'tr_1' }))
const payoutsCreate = vi.fn(async () => ({ id: 'po_1', status: 'paid' }))
vi.mock('stripe', () => ({
  default: class {
    transfers = { create: transfersCreate }
    payouts = { create: payoutsCreate }
  },
}))

function makeQuery(table: string) {
  let mode: 'select' | 'insert' | 'update' = 'select'
  let payload: any = null
  let from = 0
  let to = Infinity
  const filters: Array<(r: Row) => boolean> = []
  const rows = () => db[table] || (db[table] = [])
  const exec = () => {
    if (mode === 'insert') {
      const inserted = { id: `${table}-${rows().length + 1}`, ...payload }
      rows().push(inserted)
      return { data: [inserted], error: null }
    }
    if (mode === 'update') {
      // The wallet writes are locked (services/itc-wallet.ts) and read back the row they changed.
      const hit = rows().filter((r) => filters.every((f) => f(r)))
      hit.forEach((r) => Object.assign(r, payload))
      return { data: hit.map((r) => ({ ...r })), error: null }
    }
    return { data: rows().filter((r) => filters.every((f) => f(r))).slice(from, to + 1), error: null }
  }
  const chain: any = {
    select: () => chain,
    insert: (p: any) => ((mode = 'insert'), (payload = p), chain),
    update: (p: any) => ((mode = 'update'), (payload = p), chain),
    eq: (k: string, v: any) => (filters.push((r) => String(r[k]) === String(v)), chain),
    in: (k: string, vs: any[]) => (filters.push((r) => vs.includes(r[k])), chain),
    order: () => chain,
    range: (a: number, b: number) => ((from = a), (to = b), chain),
    single: async () => {
      const { data } = exec() as { data: Row[] }
      return data?.length ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    },
    then: (ok: any, err?: any) => Promise.resolve(exec()).then(ok, err),
  }
  return chain
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => makeQuery(t) } }))

const { processInstantPayout } = await import('./stripe-connect')

const account = (user_id: string) => ({
  id: `acct-row-${user_id}`,
  user_id,
  stripe_account_id: `acct_${user_id}`,
  onboarding_complete: true,
  payouts_enabled: true,
  instant_payouts_enabled: true,
})

beforeEach(() => {
  transfersCreate.mockClear()
  payoutsCreate.mockClear()
  db = {
    stripe_connect_accounts: [account('buyer'), account('maker')],
    user_wallets: [
      { user_id: 'buyer', itc_balance: 10000 },
      { user_id: 'maker', itc_balance: 16000 },
    ],
    itc_transactions: [
      { user_id: 'buyer', type: 'purchase', amount: 10000, reference: 'pi_1', metadata: {} },
      { user_id: 'maker', type: 'purchase', amount: 10000, reference: 'pi_2', metadata: {} },
      { user_id: 'maker', type: 'royalty', amount: 6000, reference: 'order-1', metadata: {} },
    ],
    itc_cashout_requests: [],
  }
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('processInstantPayout', () => {
  it('refuses bought ITC before touching the wallet or Stripe', async () => {
    const r = await processInstantPayout('buyer', 10000)
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/earned/i)
    expect(db.user_wallets.find((w) => w.user_id === 'buyer')!.itc_balance).toBe(10000)
    expect(db.itc_cashout_requests).toHaveLength(0)
    expect(transfersCreate).not.toHaveBeenCalled()
  })

  it('refuses more than the earned part', async () => {
    const r = await processInstantPayout('maker', 7000)
    expect(r.success).toBe(false)
    expect(transfersCreate).not.toHaveBeenCalled()
  })

  it('pays out earned ITC', async () => {
    const r = await processInstantPayout('maker', 6000)
    expect(r.success).toBe(true)
    expect(transfersCreate).toHaveBeenCalledTimes(1)
    expect(db.user_wallets.find((w) => w.user_id === 'maker')!.itc_balance).toBe(10000)
  })
})
