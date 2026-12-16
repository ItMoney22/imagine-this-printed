import { describe, it, expect, vi, beforeEach } from 'vitest'

// backend/routes/wallet.ts: POST /itc-to-credit and POST /payout-request may only use
// EARNED ITC (money audit 2026-11-27, ITP line P1). Bought ITC stays spend-only.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

type Row = Record<string, any>
let db: Record<string, Row[]>
let n = 0

function makeQuery(table: string) {
  let mode: 'select' | 'insert' | 'update' = 'select'
  let payload: any = null
  let from = 0
  let to = Infinity
  const filters: Array<(r: Row) => boolean> = []
  const rows = () => db[table] || (db[table] = [])
  const exec = () => {
    if (mode === 'insert') {
      const inserted = { id: `${table}-${++n}`, created_at: new Date().toISOString(), ...payload }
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

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => makeQuery(t), rpc: vi.fn() } }))
vi.mock('../middleware/supabaseAuth.js', () => ({ requireAuth: (_r: any, _s: any, nx: any) => nx() }))
vi.mock('../services/order-reward-service.js', () => ({ processOrderCompletion: vi.fn() }))
vi.mock('../services/referral-service.js', () => ({
  createReferralCode: vi.fn(),
  validateReferralCode: vi.fn(),
  processReferralSignup: vi.fn(),
  processReferralFirstPurchase: vi.fn(),
  getReferralStats: vi.fn(),
  getPlatformReferralStats: vi.fn(),
}))
vi.mock('../services/stripe-connect.js', () => ({
  createExpressAccount: vi.fn(),
  createOnboardingLink: vi.fn(),
  getConnectAccountStatus: vi.fn(),
  calculateCashout: vi.fn(),
  processInstantPayout: vi.fn(),
  MINIMUM_CASHOUT_ITC: 5000,
  ITC_TO_USD: 0.01,
}))
vi.mock('./coupons.js', () => ({ validateCouponForOrder: vi.fn(), recordCouponUsage: vi.fn() }))

const walletRouter = (await import('./wallet.js')).default

function handlerFor(method: string, path: string) {
  const layer = (walletRouter as any).stack.find((l: any) => l.route?.path === path && l.route?.methods?.[method])
  if (!layer) throw new Error(`No route for ${method.toUpperCase()} ${path}`)
  const handlers = layer.route.stack.map((s: any) => s.handle)
  return handlers[handlers.length - 1] as (req: any, res: any) => Promise<any>
}

async function call(path: string, userId: string, body: Row) {
  const res: any = { statusCode: 200 }
  res.status = (c: number) => ((res.statusCode = c), res)
  res.json = (b: any) => ((res.body = b), res)
  await handlerFor('post', path)({ body, user: { sub: userId } }, res)
  return res
}

const BUYER = 'user-buyer'
const MAKER = 'user-maker'
const wallet = (u: string) => db.user_wallets.find((w) => w.user_id === u)!

beforeEach(() => {
  n = 0
  db = {
    user_wallets: [
      { user_id: BUYER, itc_balance: 10000, usd_balance: 0 },
      { user_id: MAKER, itc_balance: 16000, usd_balance: 0 },
    ],
    itc_transactions: [
      { user_id: BUYER, type: 'purchase', amount: 10000, reference: 'pi_1', metadata: {} },
      { user_id: MAKER, type: 'purchase', amount: 10000, reference: 'pi_2', metadata: {} },
      { user_id: MAKER, type: 'royalty', amount: 6000, reference: 'order-1', metadata: {} },
    ],
    payout_requests: [],
  }
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST /itc-to-credit', () => {
  it('refuses to turn bought ITC into store credit, and changes nothing', async () => {
    const res = await call('/itc-to-credit', BUYER, { amount_itc: 10000 })
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('itc_not_earned')
    expect(res.body.cashable).toBe(0)
    expect(res.body.error).toMatch(/earned/i)
    expect(wallet(BUYER)).toMatchObject({ itc_balance: 10000, usd_balance: 0 })
    expect(db.itc_transactions.filter((r) => r.type === 'conversion')).toHaveLength(0)
  })

  it('turns earned ITC into store credit', async () => {
    const res = await call('/itc-to-credit', MAKER, { amount_itc: 6000 })
    expect(res.statusCode).toBe(200)
    expect(wallet(MAKER)).toMatchObject({ itc_balance: 10000, usd_balance: 60 })
  })

  it('refuses the part that is not earned', async () => {
    const res = await call('/itc-to-credit', MAKER, { amount_itc: 6001 })
    expect(res.statusCode).toBe(400)
    expect(res.body.cashable).toBe(6000)
  })

  it('earned ITC already converted is not cashable twice', async () => {
    expect((await call('/itc-to-credit', MAKER, { amount_itc: 6000 })).statusCode).toBe(200)
    const again = await call('/itc-to-credit', MAKER, { amount_itc: 1 })
    expect(again.statusCode).toBe(400)
    expect(again.body.cashable).toBe(0)
  })
})

describe('POST /payout-request', () => {
  const details = { payout_method: 'paypal', payout_details: { email: 'maker@example.com' } }

  it('refuses to cash out bought ITC, and changes nothing', async () => {
    const res = await call('/payout-request', BUYER, { amount_itc: 10000, ...details })
    expect(res.statusCode).toBe(400)
    expect(res.body.code).toBe('itc_not_earned')
    expect(wallet(BUYER).itc_balance).toBe(10000)
    expect(db.payout_requests).toHaveLength(0)
  })

  it('cashes out earned ITC', async () => {
    const res = await call('/payout-request', MAKER, { amount_itc: 6000, ...details })
    expect(res.statusCode).toBe(200)
    expect(wallet(MAKER).itc_balance).toBe(10000)
    expect(db.payout_requests).toHaveLength(1)
  })
})
