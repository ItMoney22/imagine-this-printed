// Every ITC credit, refund and clawback has to survive the wallet moving between its read and its
// write (task c2257f7a). The real routers and services run here behind real auth with a really signed
// token. Only Supabase and the outside services are fakes, and the fake keeps real rows, so each test
// reads the wallet the way a customer does: by what is left in it.
//
// Run against the code from before this task, the "spend in the gap" tests fail with the spend erased.
// That is their control: E:/memory/watchtower/assets/c2257f7a/red-before-fix.txt.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.STRIPE_SECRET_KEY ||= 'sk_test_fake'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_fake'
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.OPENAI_API_KEY ||= 'test-openai-key'
delete process.env.PRINT_BRIDGE_TOKEN

const outside = vi.hoisted(() => ({
  replicateRun: vi.fn(),
  uploadFromUrl: vi.fn(),
  deleteFile: vi.fn(),
  transferReverse: vi.fn(),
}))

// The stock-model check in the mockup job asks the internet. Nothing here should.
vi.hoisted(() => {
  const real = globalThis.fetch
  globalThis.fetch = ((input: any, init?: any) =>
    String(input?.url ?? input).startsWith('http://127.0.0.1')
      ? real(input, init)
      : Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch
})

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands, and may wait. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
    rpc: (() => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } })) as (name: string) => unknown,
  }

  // A read hands back a copy, as PostgREST does. An aliased row would update itself after the write
  // and hide every bug that comes from holding on to a stale read (task 08f10cb1).
  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  // 'metadata->>job_id' reads as text, 'metadata->credit_retry' as JSON, null when the key is missing.
  const read = (row: Row, path: string) => {
    const json = /^(\w+)->>?(\w+)$/.exec(path)
    if (!json) return row[path] ?? null
    const value = row[json[1]]?.[json[2]]
    return value === undefined || value === null ? null : value
  }

  const query = (table: string) => {
    let op = 'select'
    let payload: any
    let readBack = false
    let cap: number | null = null
    const filters: Array<(row: Row) => boolean> = []
    const rows = () => (state.tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((keep) => keep(row)))
    const keep = (test: (row: Row) => boolean) => {
      filters.push(test)
      return chain
    }

    const insertOne = (row: Row) => {
      const now = new Date().toISOString()
      const inserted = { id: `${table}-${++state.ids}`, created_at: now, updated_at: now, ...clone(row) }
      rows().push(inserted)
      return inserted
    }

    const run = async () => {
      const failure = await state.intercept?.({ table, op, payload })
      if (failure) return { data: null, error: failure }

      if (op === 'insert') {
        const added = (Array.isArray(payload) ? payload : [payload]).map(insertOne)
        return { data: readBack ? clone(added) : null, error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, clone(payload)))
        // PostgREST hands rows back only when asked to.
        return { data: readBack ? clone(hit) : null, error: null }
      }
      if (op === 'delete') {
        const gone = matching()
        state.tables[table] = rows().filter((row) => !gone.includes(row))
        return { data: readBack ? clone(gone) : null, error: null }
      }
      const found = matching()
      return { data: clone(cap === null ? found : found.slice(0, cap)), error: null }
    }

    const exactlyOne = async (allowNone: boolean) => {
      const { data, error } = await run()
      if (error) return { data: null, error }
      const list = (data ?? []) as Row[]
      if (list.length === 1) return { data: list[0], error: null }
      if (allowNone && list.length === 0) return { data: null, error: null }
      return { data: null, error: { code: 'PGRST116', message: 'not exactly one row' } }
    }

    const chain: any = {
      select: () => {
        if (op !== 'select') readBack = true
        return chain
      },
      insert: (value: unknown) => ((op = 'insert'), (payload = value), chain),
      update: (value: unknown) => ((op = 'update'), (payload = value), chain),
      delete: () => ((op = 'delete'), chain),
      // SQL: x = NULL matches nothing, and x <> y is not true for a NULL x either.
      eq: (column: string, value: unknown) =>
        keep((row) => {
          const stored = read(row, column)
          return stored !== null && String(stored) === String(value)
        }),
      neq: (column: string, value: unknown) =>
        keep((row) => {
          const stored = read(row, column)
          return stored !== null && String(stored) !== String(value)
        }),
      in: (column: string, values: unknown[]) => keep((row) => values.includes(read(row, column))),
      is: (column: string, value: unknown) => keep((row) => read(row, column) === value),
      not: (column: string, operator: string, value: unknown) =>
        keep((row) => (operator === 'is' ? read(row, column) !== value : true)),
      gte: (column: string, value: any) => keep((row) => read(row, column) !== null && read(row, column) >= value),
      lt: (column: string, value: any) => keep((row) => read(row, column) !== null && read(row, column) < value),
      order: () => chain,
      range: () => chain,
      limit: (count: number) => ((cap = count), chain),
      single: () => exactlyOne(false),
      maybeSingle: () => exactlyOne(true),
      then: (done: (value: unknown) => void, failed: (reason: unknown) => void) => run().then(done, failed),
    }
    return chain
  }

  return { state, query }
})

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => db.query(table),
    rpc: async (name: string) => db.state.rpc(name),
  },
}))
// routes/gift-cards.ts makes its own client.
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => db.query(table),
    rpc: async (name: string) => db.state.rpc(name),
  }),
}))
vi.mock('stripe', () => ({
  default: class {
    transfers = { create: vi.fn(), createReversal: outside.transferReverse }
    payouts = { create: vi.fn() }
    webhooks = { constructEvent: (body: Buffer) => JSON.parse(body.toString()) }
  },
}))
vi.mock('replicate', () => ({
  default: class {
    run = outside.replicateRun
  },
}))
vi.mock('../services/gcs-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadFromUrl: outside.uploadFromUrl,
  deleteFile: outside.deleteFile,
}))
vi.mock('../middleware/requireAdmin.js', () => ({ requireAdmin: (_req: any, _res: any, next: any) => next() }))
vi.mock('../utils/email.js', async (original) => ({
  ...(await original<any>()),
  sendEmail: vi.fn(async () => true),
  sendOrderConfirmationEmail: vi.fn(async () => true),
  sendNewOrderTeamEmail: vi.fn(async () => true),
}))
vi.mock('../services/order-reward-service.js', () => ({ processOrderCompletion: vi.fn(async () => ({ success: true })) }))
vi.mock('../services/referral-service.js', () => ({
  createReferralCode: vi.fn(),
  validateReferralCode: vi.fn(),
  processReferralSignup: vi.fn(),
  processReferralFirstPurchase: vi.fn(async () => ({ success: false })),
  getReferralStats: vi.fn(),
  getPlatformReferralStats: vi.fn(),
}))
vi.mock('./coupons.js', () => ({ validateCouponForOrder: vi.fn(), recordCouponUsage: vi.fn(), findCouponIdByCode: vi.fn() }))

const { jose } = await import('../lib/jose.js')
const { pricingService } = await import('../services/imagination-pricing.js')
const { accrueCreatorMarginsForOrder, retryOwedRoyalties } = await import('../services/creator-margins.js')
const { processRoyaltyPayment } = await import('../services/user-royalties.js')
const { reverseItcStoreCredit, reverseCreatorMargins, reverseOrderRewards, reverseReferralBonus } = await import('../services/order-refunds.js')
const { settleFailure } = await import('../services/virtual-tryon.js')
const { runCleanupSweeps } = await import('../worker/ai-jobs-worker.js')
const { deps: tryOnDeps } = await import('./tryon.js')

const USER = 'customer-1'
const CREATOR = 'creator-1'
const POST_ID = 'post-1'
const GENERATION = 'generation-1'
const CASHOUT = 'cashout-1'
const ORDER = 'order-1'

const app = express()
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }))
app.use(express.json())

let server: Server
let token: string
const realFetch = globalThis.fetch

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const { port } = server.address() as AddressInfo
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}
const post = (path: string, body: unknown = {}) => call('POST', path, body)
const webhook = (event: unknown) => call('POST', '/api/stripe/webhook', event, { 'stripe-signature': 't=1,v1=fake' })

const rows = (table: string) => (db.state.tables[table] ??= [])
const walletOf = (user: string) => rows('user_wallets').find((row) => row.user_id === user)!
const balance = (user = USER) => walletOf(user).itc_balance
const seedWallet = (user: string, itc: number) => {
  rows('user_wallets').push({ id: `wallet-${user}`, user_id: user, itc_balance: itc, usd_balance: 0 })
}
const ledger = (keep: (row: Record<string, any>) => boolean = () => true) => rows('itc_transactions').filter(keep)
const logged = () => (console.error as any).mock.calls.map((args: unknown[]) => JSON.stringify(args)).join('\n')
const later = (ms: number) => new Promise((done) => setTimeout(done, ms))
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await later(5)
  expect(ready()).toBe(true)
}

/** Runs `move` just before the Nth wallet write lands, so the write has to notice. */
const inTheGap = (move: () => void, nth = 1) => {
  let writes = 0
  db.state.intercept = ({ table, op }) => {
    if (table !== 'user_wallets' || op !== 'update') return null
    if (++writes === nth) move()
    return null
  }
  return () => writes
}
const spendInTheGap = (user: string, amount: number, nth = 1) =>
  inTheGap(() => {
    walletOf(user).itc_balance -= amount
  }, nth)

/** Fails the wallet read, the blip that used to replace the whole wallet with the refund. */
const blipOnWalletRead = () => {
  db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'select' ? { message: 'connection lost' } : null)
}

/** Holds the first arrivals at a call until `count` have reached it, so they all read the same row. */
const meetAt = (table: string, op: string, count: number) => {
  let arrived = 0
  let open: () => void = () => {}
  const everyone = new Promise<void>((done) => (open = done))
  return async (call: { table: string; op: string }) => {
    if (call.table !== table || call.op !== op || arrived >= count) return null
    if (++arrived === count) open()
    await Promise.race([everyone, later(250)])
    return null
  }
}

const seedPost = () => {
  rows('community_posts').push({ id: POST_ID, creator_id: CREATOR, creator_username: 'maker', status: 'active', free_vote_count: 0 })
}
const failInsertInto = (table: string) => {
  const before = db.state.intercept
  const wrapped = (call: { table: string; op: string }) =>
    call.table === table && call.op === 'insert' ? { message: 'insert failed' } : before?.(call) ?? null
  db.state.intercept = wrapped
}
const seedGeneration = (overrides: Record<string, unknown> = {}) => {
  rows('mockup_generations').push({
    id: GENERATION,
    user_id: USER,
    status: 'completed',
    generation_cost: 25,
    refunded: false,
    gcs_path: 'temp/mockup.png',
    ...overrides,
  })
}
const seedCashout = (overrides: Record<string, unknown> = {}) => {
  rows('itc_cashout_requests').push({
    id: CASHOUT,
    user_id: USER,
    amount_itc: 5000,
    status: 'processing',
    stripe_transfer_id: 'tr_1',
    ...overrides,
  })
}
const payoutEvent = (type: 'payout.failed' | 'payout.paid') => ({
  type,
  account: 'acct_1',
  data: {
    object: {
      id: 'po_1',
      failure_code: type === 'payout.failed' ? 'account_closed' : null,
      failure_message: type === 'payout.failed' ? 'The bank account has been closed' : null,
      metadata: { cashout_request_id: CASHOUT, transfer_id: 'tr_1' },
    },
  },
})
const seedCreatorOrder = (orderId: string, productId: string) => {
  rows('orders').push({ id: orderId, order_number: `ITP-${orderId}`, source: 'storefront' })
  rows('order_items').push({ id: `item-${orderId}`, order_id: orderId, product_id: productId, quantity: 1, price: 20, unit_price: 20, total_price: 20 })
  if (!rows('products').some((row) => row.id === productId)) {
    rows('products').push({ id: productId, name: 'Tee', created_by_user_id: CREATOR, is_user_generated: true, cost_price: null, price: 20, metadata: {} })
  }
}
const royaltyRows = () => rows('user_product_royalties')
const generateBody = {
  designImageUrl: 'https://cdn.example/design.png',
  designElements: [],
  productTemplate: 'shirts',
  modelDescription: { gender: 'female', ethnicity: 'caucasian', hairColor: 'brown', eyeColor: 'brown', bodyType: 'athletic', garmentColor: 'white', shirtType: 'crew' },
}
const tryOnDecision = { userId: USER, itcCost: 30, usedFree: false, tier: { featureKey: 'tryon_standard' }, usageDate: '2026-11-05' } as any

beforeAll(async () => {
  const [wallet, community, mockups, giftCards, adminWallet, stripeRoutes] = await Promise.all([
    import('./wallet.js'),
    import('./community.js'),
    import('./realistic-mockups.js'),
    import('./gift-cards.js'),
    import('./admin/wallet.js'),
    import('./stripe.js'),
  ])
  app.use('/api/wallet', wallet.default)
  app.use('/api/community', community.default)
  app.use('/api/realistic-mockups', mockups.default)
  app.use('/api/gift-cards', giftCards.default)
  app.use('/api/admin/wallet', adminWallet.default)
  app.use('/api/stripe', stripeRoutes.default)
  server = app.listen(0)
  const { SignJWT } = await jose()
  token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(`https://${new URL(SUPABASE_URL).host}/auth/v1`)
    .setSubject(USER)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(JWT_SECRET))
})

afterAll(() => {
  server.close()
})

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.clearAllMocks()
  outside.replicateRun.mockReset().mockRejectedValue(new Error('the model is down'))
  outside.uploadFromUrl.mockReset().mockResolvedValue({ publicUrl: 'https://cdn.example/design.png' })
  outside.deleteFile.mockReset().mockResolvedValue(undefined)
  outside.transferReverse.mockReset().mockResolvedValue({ id: 'trr_1' })
  db.state.tables = {}
  db.state.ids = 0
  db.state.intercept = null
  db.state.rpc = () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a spend landing between the read and the write survives, at every site', () => {
  const SPEND = 30

  it('refundITC, every Imagination tool refund', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    await pricingService.refundITC(USER, 25, 'generate_failed')

    expect(balance()).toBe(95)
    expect(ledger()[0]).toMatchObject({ type: 'credit', amount: 25, balance_after: 95 })
  })

  it('creator-margins, a paid order', async () => {
    seedWallet(CREATOR, 100)
    seedCreatorOrder(ORDER, 'product-1')
    spendInTheGap(CREATOR, SPEND)

    await accrueCreatorMarginsForOrder(ORDER)

    const royalty = Number(royaltyRows()[0].itc_amount)
    expect(royalty).toBeGreaterThan(0)
    expect(balance(CREATOR)).toBe(100 + royalty - SPEND)
    expect(royaltyRows()[0].status).toBe('credited')
    expect(ledger()[0]).toMatchObject({ type: 'royalty', balance_after: 100 + royalty - SPEND })
  })

  it('user-royalties, the older product sale path', async () => {
    seedWallet(CREATOR, 100)
    spendInTheGap(CREATOR, SPEND)

    await processRoyaltyPayment({ userId: CREATOR, productId: 'p', orderId: ORDER, salePriceCents: 1000, royaltyAmountCents: 150, itcAmount: 150 })

    expect(balance(CREATOR)).toBe(220)
    expect(royaltyRows()[0].status).toBe('credited')
  })

  it('community boost give-back, and it leaves a ledger row', async () => {
    seedWallet(USER, 100)
    seedPost()
    spendInTheGap(USER, SPEND, 2)
    failInsertInto('community_boosts')

    const { status } = await post(`/api/community/posts/${POST_ID}/boost-paid`, { itc_amount: 40 })

    expect(status).toBe(500)
    expect(balance()).toBe(70)
    expect(ledger((row) => row.type === 'refund')).toEqual([
      expect.objectContaining({ user_id: USER, amount: 40, balance_after: 70, reference: 'community_boost_refund' }),
    ])
  })

  it('payout request give-back, and it leaves a ledger row', async () => {
    seedWallet(USER, 6000)
    // Only earned ITC can be cashed out.
    rows('itc_transactions').push({ id: 'earned-1', user_id: USER, type: 'royalty', amount: 6000, reference: 'sales', metadata: {} })
    spendInTheGap(USER, SPEND, 2)
    failInsertInto('payout_requests')

    const { status } = await post('/api/wallet/payout-request', { amount_itc: 5000, payout_method: 'paypal', payout_details: { email: 'b@example.com' } })

    expect(status).toBe(500)
    expect(balance()).toBe(5970)
    expect(ledger((row) => row.type === 'refund')).toEqual([
      expect.objectContaining({ user_id: USER, amount: 5000, balance_after: 5970, reference: 'payout_request_refund' }),
    ])
  })

  it('refundGeneration, a failed upload in /generate', async () => {
    seedWallet(USER, 100)
    outside.uploadFromUrl.mockRejectedValue(new Error('no such picture'))
    spendInTheGap(USER, SPEND, 2)

    const { status } = await post('/api/realistic-mockups/generate', generateBody)

    expect(status).toBe(500)
    expect(balance()).toBe(70)
    expect(rows('mockup_generations')[0]).toMatchObject({ refunded: true, status: 'failed' })
  })

  it('refundGeneration, a render that fails after the answer went back', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND, 2)

    const { status } = await post('/api/realistic-mockups/generate', generateBody)

    expect(status).toBe(200)
    await until(() => rows('mockup_generations')[0].status === 'failed')
    expect(balance()).toBe(70)
    expect(rows('mockup_generations')[0].refunded).toBe(true)
  })

  it('/discard', async () => {
    seedWallet(USER, 100)
    seedGeneration()
    spendInTheGap(USER, SPEND)

    const { status, body } = await post(`/api/realistic-mockups/${GENERATION}/discard`)

    expect(balance()).toBe(95)
    expect(status).toBe(200)
    expect(body).toMatchObject({ refundAmount: 25, newBalance: 95 })
  })

  it('creditCreatorITC, a free vote', async () => {
    seedWallet(CREATOR, 100)
    seedPost()
    spendInTheGap(CREATOR, SPEND)

    const { status } = await post(`/api/community/posts/${POST_ID}/boost`)

    expect(status).toBe(200)
    expect(balance(CREATOR)).toBe(71)
    expect(rows('community_boost_earnings')[0]).toMatchObject({ status: 'credited', itc_earned: 1 })
  })

  it('cancelling a payout request', async () => {
    seedWallet(USER, 100)
    rows('payout_requests').push({ id: 'payout-1', user_id: USER, status: 'pending', amount_itc: 5000 })
    spendInTheGap(USER, SPEND)

    const { status } = await call('DELETE', '/api/wallet/payout-request/payout-1')

    expect(status).toBe(200)
    expect(balance()).toBe(5070)
    expect(ledger()[0]).toMatchObject({ type: 'refund', reference: 'payout_cancelled', balance_after: 5070 })
  })

  it('payout.failed', async () => {
    seedWallet(USER, 100)
    seedCashout()
    spendInTheGap(USER, SPEND)

    const { status } = await webhook(payoutEvent('payout.failed'))

    expect(status).toBe(200)
    expect(balance()).toBe(5070)
    expect(ledger()[0]).toMatchObject({ type: 'refund', reference: CASHOUT, balance_after: 5070 })
  })

  it('a failed try-on', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    await settleFailure(tryOnDeps, tryOnDecision)

    expect(balance()).toBe(100)
    expect(ledger()[0]).toMatchObject({ type: 'credit', amount: 30, balance_after: 100 })
  })

  it('an order refund giving store credit back', async () => {
    seedWallet(USER, 100)
    rows('itc_transactions').push({ id: 'spend-1', user_id: USER, type: 'purchase_payment', amount: -500, reference: ORDER, metadata: {} })
    spendInTheGap(USER, SPEND)

    const step = await reverseItcStoreCredit(ORDER)

    expect(step).toMatchObject({ ok: true, skipped: false })
    expect(balance()).toBe(570)
  })

  it('an order refund clawing back a creator margin', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({ id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'credited', metadata: {} })
    spendInTheGap(CREATOR, SPEND)

    const step = await reverseCreatorMargins(ORDER)

    expect(step).toMatchObject({ ok: true, skipped: false })
    expect(balance(CREATOR)).toBe(30)
  })

  it('an order refund clawing back loyalty ITC', async () => {
    seedWallet(USER, 100)
    rows('order_rewards').push({ id: 'reward-1', order_id: ORDER, user_id: USER, itc_bonus: 40, status: 'awarded' })
    spendInTheGap(USER, SPEND)

    const step = await reverseOrderRewards(ORDER)

    expect(step).toMatchObject({ ok: true, skipped: false })
    expect(balance()).toBe(30)
  })

  it('an order refund clawing back a referral bonus', async () => {
    seedWallet(CREATOR, 100)
    rows('orders').push({ id: ORDER, user_id: USER, payment_status: 'paid', created_at: '2026-11-01T00:00:00Z' })
    rows('referral_transactions').push({ id: 'ref-1', referrer_id: CREATOR, referee_id: USER, type: 'purchase', referrer_reward_itc: 40, status: 'completed' })
    spendInTheGap(CREATOR, SPEND)

    const step = await reverseReferralBonus(ORDER)

    expect(step).toMatchObject({ ok: true, skipped: false })
    expect(balance(CREATOR)).toBe(30)
  })

  it('an ITC purchase landing from Stripe', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    const { status } = await webhook({
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_1', amount: 500, metadata: { userId: USER, itcAmount: '500', packagePriceUSD: '5' } } },
    })

    expect(status).toBe(200)
    expect(balance()).toBe(570)
    expect(ledger()[0]).toMatchObject({ type: 'purchase', reference: 'pi_1', balance_after: 570 })
  })

  it('founder earnings from a paid invoice', async () => {
    seedWallet(CREATOR, 100)
    rows('founder_invoices').push({ id: 'invoice-1', stripe_invoice_id: 'in_1', status: 'open', founder_earnings_cents: 500, subtotal_cents: 1500 })
    spendInTheGap(CREATOR, SPEND)

    const { status } = await webhook({ type: 'invoice.paid', data: { object: { id: 'in_1', metadata: { founder_id: CREATOR } } } })

    expect(status).toBe(200)
    expect(balance(CREATOR)).toBe(570)
  })

  it('redeeming a gift card', async () => {
    seedWallet(USER, 100)
    rows('gift_cards').push({ id: 'card-1', code: 'GIFT1', is_active: true, itc_amount: 500, balance: 500 })
    spendInTheGap(USER, SPEND)

    const { status, body } = await post('/api/gift-cards/redeem', { code: 'GIFT1', userId: USER })

    expect(status).toBe(200)
    expect(body.new_balance).toBe(570)
    expect(balance()).toBe(570)
  })

  it('an admin credit', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    const { status, body } = await post('/api/admin/wallet/credit', { userId: USER, amount: 500, reason: 'a goodwill credit' })

    expect(balance()).toBe(570)
    expect(status).toBe(200)
    expect(body.transaction).toMatchObject({ balanceBefore: 70, balanceAfter: 570 })
  })

  it('an admin debit', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    const { status, body } = await post('/api/admin/wallet/debit', { userId: USER, amount: 40, reason: 'a correction entry' })

    expect(balance()).toBe(30)
    expect(status).toBe(200)
    expect(body.transaction).toMatchObject({ balanceBefore: 70, balanceAfter: 30 })
  })

  it('an admin adjust stops and asks them to look again, because the number was typed against the old balance', async () => {
    seedWallet(USER, 100)
    spendInTheGap(USER, SPEND)

    const { status, body } = await post('/api/admin/wallet/adjust', { userId: USER, newBalance: 500, reason: 'a correction entry' })

    expect(balance()).toBe(70)
    expect(status).toBe(409)
    expect(body.error).toContain('changed')
    expect(ledger()).toHaveLength(0)
  })

  it('the /refund-itc fallback, dormant while refund_itc_for_debit is on prod', async () => {
    seedWallet(USER, 100)
    rows('itc_transactions').push({ id: 'debit-1', user_id: USER, type: 'usage', amount: -40, reference: 'feature_usage', created_at: new Date().toISOString() })
    spendInTheGap(USER, SPEND)

    const { status, body } = await post('/api/wallet/refund-itc', { amount: 25, reason: 'mockup failed', debit_transaction_id: 'debit-1' })

    expect(status).toBe(200)
    expect(body.new_balance).toBe(95)
    expect(balance()).toBe(95)
  })
})

describe('refundITC', () => {
  it('credits a wallet whose balance is NULL', async () => {
    rows('user_wallets').push({ id: 'wallet-1', user_id: USER, itc_balance: null, usd_balance: 0 })

    expect(await pricingService.refundITC(USER, 10, 'generate_failed')).toBe(true)

    expect(balance()).toBe(10)
  })

  it('a failed read writes nothing: 5,000 ITC can never become 10', async () => {
    seedWallet(USER, 5000)
    blipOnWalletRead()

    const landed = await pricingService.refundITC(USER, 10, 'generate_failed')

    expect(balance()).toBe(5000)
    expect(landed).toBe(false)
    expect(ledger()).toHaveLength(0)
    expect(logged()).toContain('ITC GIVE-BACK FAILED')
  })

  it('a failed write leaves no ledger row for money that never moved', async () => {
    seedWallet(USER, 100)
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    expect(await pricingService.refundITC(USER, 10, 'generate_failed')).toBe(false)

    expect(ledger()).toHaveLength(0)
  })

  it('answers instead of throwing, so it cannot replace the error a failed job is reporting', async () => {
    seedWallet(USER, 100)
    blipOnWalletRead()

    await expect(pricingService.refundITC(USER, 10, 'generate_failed')).resolves.toBe(false)
  })
})

describe('creator-margins', () => {
  it('two paid orders at once both pay, and both rows tell the truth', async () => {
    seedWallet(CREATOR, 100)
    seedCreatorOrder('order-a', 'product-1')
    seedCreatorOrder('order-b', 'product-1')
    db.state.intercept = meetAt('user_wallets', 'select', 2)

    await Promise.all([accrueCreatorMarginsForOrder('order-a'), accrueCreatorMarginsForOrder('order-b')])

    const [first, second] = royaltyRows()
    expect(royaltyRows()).toHaveLength(2)
    expect(balance(CREATOR)).toBe(100 + Number(first.itc_amount) + Number(second.itc_amount))
    expect(royaltyRows().map((row) => row.status)).toEqual(['credited', 'credited'])
    expect(ledger((row) => row.type === 'royalty')).toHaveLength(2)
  })

  it('a credit that fails leaves the row owed, and the sweep pays it once', async () => {
    seedWallet(CREATOR, 100)
    seedCreatorOrder(ORDER, 'product-1')
    blipOnWalletRead()
    await accrueCreatorMarginsForOrder(ORDER)
    expect(royaltyRows()[0].status).toBe('pending')
    expect(royaltyRows()[0].metadata.credit_retry.reason).toBe('connection lost')
    expect(balance(CREATOR)).toBe(100)

    db.state.intercept = null
    await retryOwedRoyalties()
    await retryOwedRoyalties()

    const royalty = Number(royaltyRows()[0].itc_amount)
    expect(balance(CREATOR)).toBe(100 + royalty)
    expect(royaltyRows()[0].status).toBe('credited')
    expect(royaltyRows()[0].metadata.credit_retry).toBeUndefined()
    expect(ledger((row) => row.type === 'royalty')).toHaveLength(1)
  })

  it('two sweeps at once pay an owed royalty once', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({
      id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'pending',
      metadata: { credit_retry: { at: '2026-11-05T00:00:00Z', reason: 'connection lost' } },
    })
    db.state.intercept = meetAt('user_product_royalties', 'select', 2)

    await Promise.all([retryOwedRoyalties(), retryOwedRoyalties()])

    expect(balance(CREATOR)).toBe(140)
    expect(ledger((row) => row.type === 'royalty')).toHaveLength(1)
  })

  it('a sweep that fails again puts the mark back, so the next one still pays it', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({
      id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'pending',
      metadata: { credit_retry: { at: '2026-11-05T00:00:00Z', reason: 'first' } },
    })
    blipOnWalletRead()
    await retryOwedRoyalties()
    expect(royaltyRows()[0].metadata.credit_retry.reason).toBe('connection lost')

    db.state.intercept = null
    await retryOwedRoyalties()

    expect(balance(CREATOR)).toBe(140)
    expect(royaltyRows()[0].status).toBe('credited')
  })

  it('a write that errored may have landed, so it is never retried', async () => {
    seedWallet(CREATOR, 100)
    seedCreatorOrder(ORDER, 'product-1')
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)
    await accrueCreatorMarginsForOrder(ORDER)
    db.state.intercept = null

    await retryOwedRoyalties()

    expect(royaltyRows()[0].status).toBe('pending')
    expect(royaltyRows()[0].metadata.credit_retry).toBeUndefined()
    expect(balance(CREATOR)).toBe(100)
  })

  it('the worker really runs the sweep: an unwired retry would fail in silence', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({
      id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'pending',
      metadata: { credit_retry: { at: '2026-11-05T00:00:00Z', reason: 'connection lost' } },
    })

    await runCleanupSweeps()

    expect(balance(CREATOR)).toBe(140)
  })

  it('a bare pending row is left alone: its ITC may have landed before a crash', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({ id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'pending', metadata: {} })

    await retryOwedRoyalties()

    expect(balance(CREATOR)).toBe(100)
  })

  it('a refund that reversed an owed royalty stops the sweep paying it', async () => {
    seedWallet(CREATOR, 100)
    rows('user_product_royalties').push({
      id: 'r1', user_id: CREATOR, product_id: 'p', order_id: ORDER, itc_amount: 40, status: 'pending',
      metadata: { credit_retry: { at: '2026-11-05T00:00:00Z', reason: 'connection lost' } },
    })
    await reverseCreatorMargins(ORDER)

    await retryOwedRoyalties()

    expect(balance(CREATOR)).toBe(100)
    expect(royaltyRows()[0].status).toBe('reversed')
  })

  it('user-royalties leaves a failed credit owed too, and the same sweep pays it', async () => {
    seedWallet(CREATOR, 100)
    blipOnWalletRead()
    await expect(
      processRoyaltyPayment({ userId: CREATOR, productId: 'p', orderId: ORDER, salePriceCents: 1000, royaltyAmountCents: 150, itcAmount: 150 }),
    ).rejects.toThrow('Could not credit the royalty')
    db.state.intercept = null

    await retryOwedRoyalties()

    expect(balance(CREATOR)).toBe(250)
    expect(royaltyRows()[0].status).toBe('credited')
  })
})

describe('give-backs that could not land', () => {
  it('a boost give-back leaves no ledger row for money that never moved', async () => {
    seedWallet(USER, 100)
    seedPost()
    let reads = 0
    db.state.intercept = ({ table, op }) => {
      if (table === 'community_boosts' && op === 'insert') return { message: 'insert failed' }
      if (table === 'user_wallets' && op === 'select' && ++reads === 2) return { message: 'connection lost' }
      return null
    }

    await post(`/api/community/posts/${POST_ID}/boost-paid`, { itc_amount: 40 })

    expect(balance()).toBe(60)
    expect(ledger((row) => row.type === 'refund')).toHaveLength(0)
    expect(logged()).toContain('ITC GIVE-BACK FAILED')
  })

  it('a creator credit that could not land is on record as failed, and the vote stands', async () => {
    seedWallet(CREATOR, 100)
    seedPost()
    blipOnWalletRead()

    const { status } = await post(`/api/community/posts/${POST_ID}/boost`)

    expect(status).toBe(200)
    expect(balance(CREATOR)).toBe(100)
    expect(ledger()).toHaveLength(0)
    expect(rows('community_boost_earnings')[0]).toMatchObject({ status: 'failed', creator_id: CREATOR })
  })
})

describe('/discard', () => {
  const discard = () => post(`/api/realistic-mockups/${GENERATION}/discard`)

  it('two at once pay once', async () => {
    seedWallet(USER, 100)
    seedGeneration()
    db.state.intercept = meetAt('mockup_generations', 'select', 2)

    const answers = await Promise.all([discard(), discard()])

    expect(balance()).toBe(125)
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400])
    expect(rows('wallet_transactions').filter((row) => row.transaction_type === 'mockup_refund')).toHaveLength(1)
  })

  it('pays what the row says it cost, not a number written in the code', async () => {
    seedWallet(USER, 100)
    seedGeneration({ generation_cost: 40 })

    const { body } = await discard()

    expect(body.refundAmount).toBe(40)
    expect(balance()).toBe(140)
  })

  it('a mockup with NULL in refunded still pays: the column default cannot be read from the repo', async () => {
    seedWallet(USER, 100)
    seedGeneration({ refunded: null })

    const { status } = await discard()

    expect(status).toBe(200)
    expect(balance()).toBe(125)
  })

  it('a refund that cannot land lets go of the claim, keeps the file, and the next try pays', async () => {
    seedWallet(USER, 100)
    seedGeneration()
    blipOnWalletRead()

    const first = await discard()

    expect(first.status).toBe(500)
    expect(rows('mockup_generations')[0]).toMatchObject({ refunded: false, status: 'completed' })
    expect(outside.deleteFile).not.toHaveBeenCalled()

    db.state.intercept = null
    const second = await discard()

    expect(second.status).toBe(200)
    expect(balance()).toBe(125)
    expect(outside.deleteFile).toHaveBeenCalledTimes(1)
  })

  it('a write that errored keeps the claim: it may have landed, and a second try would pay twice', async () => {
    seedWallet(USER, 100)
    seedGeneration()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    const { status } = await discard()

    expect(status).toBe(500)
    expect(rows('mockup_generations')[0].refunded).toBe(true)
  })

  it('a selected mockup cannot be refunded', async () => {
    seedWallet(USER, 100)
    seedGeneration({ status: 'selected' })

    const { status } = await discard()

    expect(status).toBe(400)
    expect(balance()).toBe(100)
  })

  it('a discard that lands after the job refunded pays nothing more', async () => {
    seedWallet(USER, 100)
    const { body } = await post('/api/realistic-mockups/generate', generateBody)
    await until(() => rows('mockup_generations')[0].status === 'failed')
    expect(balance()).toBe(100)

    const { status } = await post(`/api/realistic-mockups/${body.generationId}/discard`)

    expect(status).toBe(400)
    expect(balance()).toBe(100)
  })

  it('a failed refund in the job leaves it payable by /discard, instead of marking it refunded', async () => {
    seedWallet(USER, 100)
    outside.uploadFromUrl.mockRejectedValue(new Error('no such picture'))
    let reads = 0
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'select' && ++reads === 2 ? { message: 'connection lost' } : null)
    await post('/api/realistic-mockups/generate', generateBody)
    expect(balance()).toBe(75)
    expect(rows('mockup_generations')[0].refunded).toBe(false)

    db.state.intercept = null
    const { status } = await post(`/api/realistic-mockups/${rows('mockup_generations')[0].id}/discard`)

    expect(status).toBe(200)
    expect(balance()).toBe(100)
  })
})

describe('cancelling a payout request', () => {
  const cancel = () => call('DELETE', '/api/wallet/payout-request/payout-1')
  const seedRequest = () => rows('payout_requests').push({ id: 'payout-1', user_id: USER, status: 'pending', amount_itc: 5000, payout_method: 'paypal' })

  it('two at once pay once', async () => {
    seedWallet(USER, 100)
    seedRequest()
    db.state.intercept = meetAt('payout_requests', 'select', 2)

    const answers = await Promise.all([cancel(), cancel()])

    expect(balance()).toBe(5100)
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400])
    expect(ledger((row) => row.reference === 'payout_cancelled')).toHaveLength(1)
  })

  it('a failed read used to delete the request and keep the ITC: now the request stays', async () => {
    seedWallet(USER, 100)
    seedRequest()
    blipOnWalletRead()

    const { status } = await cancel()

    expect(status).toBe(500)
    expect(balance()).toBe(100)
    expect(rows('payout_requests')).toEqual([expect.objectContaining({ id: 'payout-1', status: 'pending', amount_itc: 5000, payout_method: 'paypal' })])
    expect(ledger()).toHaveLength(0)
  })

  it('a write that errored does not bring the request back: it may have paid', async () => {
    seedWallet(USER, 100)
    seedRequest()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    const { status } = await cancel()

    expect(status).toBe(500)
    expect(rows('payout_requests')).toHaveLength(0)
  })

  it('a request an admin picked up between the check and the claim stays theirs', async () => {
    seedWallet(USER, 100)
    seedRequest()
    let reads = 0
    db.state.intercept = ({ table, op }) => {
      if (table === 'payout_requests' && op === 'delete' && ++reads === 1) rows('payout_requests')[0].status = 'processing'
      return null
    }

    const { status } = await cancel()

    expect(status).toBe(400)
    expect(balance()).toBe(100)
    expect(rows('payout_requests')).toHaveLength(1)
  })
})

describe('payout.failed', () => {
  it('reverses the transfer before any ITC goes back: the money sits on the connected account', async () => {
    seedWallet(USER, 100)
    seedCashout()
    outside.transferReverse.mockImplementation(async () => {
      expect(balance()).toBe(100)
      return { id: 'trr_1' }
    })

    await webhook(payoutEvent('payout.failed'))

    expect(outside.transferReverse).toHaveBeenCalledWith(
      'tr_1',
      expect.objectContaining({ metadata: expect.objectContaining({ cashout_request_id: CASHOUT }) }),
      { idempotencyKey: `cashout-reversal-${CASHOUT}` },
    )
    expect(balance()).toBe(5100)
  })

  it('keeps the ITC when the reversal fails, says why on the row, and has Stripe deliver it again', async () => {
    seedWallet(USER, 100)
    seedCashout()
    outside.transferReverse.mockRejectedValueOnce(new Error('Stripe is down'))

    const first = await webhook(payoutEvent('payout.failed'))

    expect(first.status).toBe(500)
    expect(balance()).toBe(100)
    expect(rows('itc_cashout_requests')[0]).toMatchObject({ status: 'processing', failure_code: 'transfer_not_reversed' })
    expect(logged()).toContain('CASHOUT STRANDED')

    const second = await webhook(payoutEvent('payout.failed'))

    expect(second.status).toBe(200)
    expect(balance()).toBe(5100)
    expect(rows('itc_cashout_requests')[0]).toMatchObject({ status: 'failed', failure_code: 'account_closed' })
  })

  it('keeps the ITC when there is no transfer on record to reverse', async () => {
    seedWallet(USER, 100)
    seedCashout({ stripe_transfer_id: null })
    const event = payoutEvent('payout.failed')
    delete (event.data.object.metadata as any).transfer_id

    const { status } = await webhook(event)

    expect(status).toBe(500)
    expect(balance()).toBe(100)
    expect(rows('itc_cashout_requests')[0].failure_code).toBe('transfer_not_reversed')
  })

  it('finds the transfer on the payout when the row never saved it', async () => {
    seedWallet(USER, 100)
    seedCashout({ stripe_transfer_id: null })

    await webhook(payoutEvent('payout.failed'))

    expect(outside.transferReverse).toHaveBeenCalledWith('tr_1', expect.anything(), expect.anything())
    expect(balance()).toBe(5100)
  })

  it('a redelivery pays once', async () => {
    seedWallet(USER, 100)
    seedCashout()

    await webhook(payoutEvent('payout.failed'))
    const { status } = await webhook(payoutEvent('payout.failed'))

    expect(status).toBe(200)
    expect(balance()).toBe(5100)
    expect(ledger((row) => row.type === 'refund')).toHaveLength(1)
  })

  it('a redelivery does not reverse the transfer a second time', async () => {
    seedWallet(USER, 100)
    seedCashout()

    await webhook(payoutEvent('payout.failed'))
    await webhook(payoutEvent('payout.failed'))

    expect(outside.transferReverse).toHaveBeenCalledTimes(1)
  })

  it('two deliveries at once pay once, and any second reversal carries the same key', async () => {
    seedWallet(USER, 100)
    seedCashout()
    db.state.intercept = meetAt('itc_cashout_requests', 'select', 2)

    await Promise.all([webhook(payoutEvent('payout.failed')), webhook(payoutEvent('payout.failed'))])

    expect(balance()).toBe(5100)
    expect(ledger((row) => row.type === 'refund')).toHaveLength(1)
    const keys = outside.transferReverse.mock.calls.map(([, , options]) => options.idempotencyKey)
    expect(new Set(keys)).toEqual(new Set([`cashout-reversal-${CASHOUT}`]))
  })

  it('a late payout.paid cannot undo the failure and let a redelivery pay again', async () => {
    seedWallet(USER, 100)
    seedCashout()

    await webhook(payoutEvent('payout.failed'))
    await webhook(payoutEvent('payout.paid'))
    await webhook(payoutEvent('payout.failed'))

    expect(rows('itc_cashout_requests')[0].status).toBe('failed')
    expect(balance()).toBe(5100)
  })

  it('a payout that showed paid and then failed still gives the ITC back: Stripe allows 5 business days', async () => {
    seedWallet(USER, 100)
    seedCashout({ status: 'paid' })

    await webhook(payoutEvent('payout.failed'))

    expect(balance()).toBe(5100)
  })

  it('an error reading the row answers 500, so Stripe delivers it again with nothing moved', async () => {
    seedWallet(USER, 100)
    seedCashout()
    db.state.intercept = ({ table, op }) => (table === 'itc_cashout_requests' && op === 'select' ? { message: 'connection lost' } : null)

    const { status } = await webhook(payoutEvent('payout.failed'))

    expect(status).toBe(500)
    expect(balance()).toBe(100)
    expect(outside.transferReverse).not.toHaveBeenCalled()

    db.state.intercept = null
    await webhook(payoutEvent('payout.failed'))

    expect(balance()).toBe(5100)
  })

  it('an error on the claim answers 500, and the redelivery still pays', async () => {
    seedWallet(USER, 100)
    seedCashout()
    db.state.intercept = ({ table, op }) => (table === 'itc_cashout_requests' && op === 'update' ? { message: 'connection lost' } : null)

    const { status } = await webhook(payoutEvent('payout.failed'))

    expect(status).toBe(500)
    expect(balance()).toBe(100)

    db.state.intercept = null
    await webhook(payoutEvent('payout.failed'))

    expect(balance()).toBe(5100)
  })

  it('a credit that cannot land lets go, and the redelivery pays without reversing a second time', async () => {
    seedWallet(USER, 100)
    seedCashout()
    blipOnWalletRead()

    const first = await webhook(payoutEvent('payout.failed'))

    expect(first.status).toBe(500)
    expect(balance()).toBe(100)
    expect(ledger()).toHaveLength(0)
    expect(rows('itc_cashout_requests')[0]).toMatchObject({ status: 'processing', failure_code: 'itc_not_returned' })

    db.state.intercept = null
    const second = await webhook(payoutEvent('payout.failed'))

    expect(second.status).toBe(200)
    expect(balance()).toBe(5100)
    expect(outside.transferReverse).toHaveBeenCalledTimes(1)
  })

  it('a write that errored may have landed, so it answers 200 and is never delivered again', async () => {
    seedWallet(USER, 100)
    seedCashout()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    const { status } = await webhook(payoutEvent('payout.failed'))

    expect(status).toBe(200)
    expect(rows('itc_cashout_requests')[0]).toMatchObject({ status: 'failed', failure_code: 'itc_not_returned' })
  })
})

describe('an ITC purchase from Stripe', () => {
  const purchased = () => webhook({
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_1', amount: 500, metadata: { userId: USER, itcAmount: '500', packagePriceUSD: '5' } } },
  })

  it('a failed read answers 500, so Stripe delivers it again and the customer still gets it', async () => {
    seedWallet(USER, 100)
    blipOnWalletRead()

    expect((await purchased()).status).toBe(500)
    expect(balance()).toBe(100)

    db.state.intercept = null
    expect((await purchased()).status).toBe(200)
    expect(balance()).toBe(600)
  })

  it('a write that errored answers 200: delivered again, a credit that did land would pay twice', async () => {
    seedWallet(USER, 100)
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    const { status } = await purchased()

    expect(status).toBe(200)
    expect(logged()).toContain('ITC GIVE-BACK FAILED')
  })

  it('a redelivery after it landed pays nothing more', async () => {
    seedWallet(USER, 100)

    await purchased()
    await purchased()

    expect(balance()).toBe(600)
  })
})

describe('a failed try-on', () => {
  it('a failed read writes nothing, the same wipe refundITC had', async () => {
    seedWallet(USER, 5000)
    blipOnWalletRead()

    await settleFailure(tryOnDeps, tryOnDecision)

    expect(balance()).toBe(5000)
    expect(ledger()).toHaveLength(0)
  })

  it('answers instead of throwing: the route settles again in its catch, and that would pay twice', async () => {
    seedWallet(USER, 100)
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    await expect(settleFailure(tryOnDeps, tryOnDecision)).resolves.toBeUndefined()

    expect(ledger()).toHaveLength(0)
  })
})

describe('order refunds', () => {
  it('a clawback that hits a spend in the gap works the floor out again', async () => {
    seedWallet(USER, 100)
    rows('order_rewards').push({ id: 'reward-1', order_id: ORDER, user_id: USER, itc_bonus: 40, status: 'awarded' })
    inTheGap(() => {
      walletOf(USER).itc_balance = 25
    })

    const step = await reverseOrderRewards(ORDER)

    expect(step).toMatchObject({ ok: true, skipped: false })
    expect(balance()).toBe(0)
    expect(ledger()[0]).toMatchObject({ amount: -25, balance_after: 0, metadata: expect.objectContaining({ shortfall_itc: 15 }) })
  })

  it('warns the person re-running a step when the failed write may have landed', async () => {
    seedWallet(USER, 100)
    rows('itc_transactions').push({ id: 'spend-1', user_id: USER, type: 'purchase_payment', amount: -500, reference: ORDER, metadata: {} })
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    const step = await reverseItcStoreCredit(ORDER)

    expect(step.ok).toBe(false)
    expect(step.reason).toContain('may have landed')
  })

  it('a failed store-credit read writes no ledger marker, so the step can run again', async () => {
    seedWallet(USER, 100)
    rows('itc_transactions').push({ id: 'spend-1', user_id: USER, type: 'purchase_payment', amount: -500, reference: ORDER, metadata: {} })
    blipOnWalletRead()

    const step = await reverseItcStoreCredit(ORDER)

    expect(step.ok).toBe(false)
    expect(balance()).toBe(100)
    expect(ledger((row) => row.type !== 'purchase_payment')).toHaveLength(0)

    db.state.intercept = null
    expect(await reverseItcStoreCredit(ORDER)).toMatchObject({ ok: true, skipped: false })
    expect(balance()).toBe(600)
  })
})

describe('a gift card', () => {
  const redeem = () => post('/api/gift-cards/redeem', { code: 'GIFT1', userId: USER })
  const seedCard = () => rows('gift_cards').push({ id: 'card-1', code: 'GIFT1', is_active: true, itc_amount: 500, balance: 500, redeemed_by: null })

  it('comes back if the credit could not land, so the customer can try again', async () => {
    seedWallet(USER, 100)
    seedCard()
    let reads = 0
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'select' && ++reads === 2 ? { message: 'connection lost' } : null)

    const first = await redeem()

    expect(first.status).toBe(500)
    expect(balance()).toBe(100)
    expect(rows('gift_cards')[0]).toMatchObject({ is_active: true, redeemed_by: null, balance: 500 })

    db.state.intercept = null
    expect((await redeem()).status).toBe(200)
    expect(balance()).toBe(600)
  })

  it('comes back on a read that fails before the credit', async () => {
    seedWallet(USER, 100)
    seedCard()
    blipOnWalletRead()

    const { status } = await redeem()

    expect(status).toBe(500)
    expect(rows('gift_cards')[0].is_active).toBe(true)
  })

  it('stays spent if the write errored: the credit may have landed', async () => {
    seedWallet(USER, 100)
    seedCard()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'write failed' } : null)

    await redeem()

    expect(rows('gift_cards')[0].is_active).toBe(false)
  })

  it('comes back when the database refused the new wallet', async () => {
    seedCard()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'insert' ? { code: '23503', message: 'no such user' } : null)

    const { status } = await redeem()

    expect(status).toBe(500)
    expect(rows('gift_cards')[0].is_active).toBe(true)
  })

  it('stays spent when the answer to the new wallet was lost: the ITC may be in it', async () => {
    seedCard()
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'insert' ? { code: '', message: 'fetch failed' } : null)

    await redeem()

    expect(rows('gift_cards')[0].is_active).toBe(false)
  })

  it('makes a wallet for someone who has none', async () => {
    seedCard()

    const { status, body } = await redeem()

    expect(status).toBe(200)
    expect(body.new_balance).toBe(500)
    expect(balance()).toBe(500)
  })

  it('lands on a wallet that appeared between the read and the insert', async () => {
    seedCard()
    db.state.intercept = ({ table, op }) => {
      if (table !== 'user_wallets' || op !== 'insert') return null
      seedWallet(USER, 100)
      return { code: '23505', message: 'duplicate key' }
    }

    const { status } = await redeem()

    expect(status).toBe(200)
    expect(balance()).toBe(600)
  })

  it('pays one person when two redeem at once', async () => {
    seedWallet(USER, 100)
    seedCard()
    db.state.intercept = meetAt('gift_cards', 'select', 2)

    const answers = await Promise.all([redeem(), redeem()])

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400])
    expect(balance()).toBe(600)
  })
})

describe('admin wallet actions', () => {
  it('a debit still refuses a short wallet when a spend in the gap makes it short', async () => {
    seedWallet(USER, 100)
    inTheGap(() => {
      walletOf(USER).itc_balance = 10
    })

    const { status, body } = await post('/api/admin/wallet/debit', { userId: USER, amount: 40, reason: 'a correction entry' })

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: 'Insufficient balance', current: 10, shortfall: 30 })
    expect(balance()).toBe(10)
  })

  it('a debit with allowNegative may still go below zero', async () => {
    seedWallet(USER, 10)

    const { status } = await post('/api/admin/wallet/debit', { userId: USER, amount: 40, reason: 'a correction entry', allowNegative: true })

    expect(status).toBe(200)
    expect(balance()).toBe(-30)
  })

  it('a credit answers with the wallet as it now stands', async () => {
    seedWallet(USER, 100)

    const { body } = await post('/api/admin/wallet/credit', { userId: USER, amount: 500, reason: 'a goodwill credit' })

    expect(body.wallet).toMatchObject({ user_id: USER, itc_balance: 600 })
  })

  it('an adjust on a wallet that held still writes the exact balance and the true difference', async () => {
    seedWallet(USER, 100)

    const { status, body } = await post('/api/admin/wallet/adjust', { userId: USER, newBalance: 500, reason: 'a correction entry' })

    expect(status).toBe(200)
    expect(body.wallet).toMatchObject({ itc_balance: 500 })
    expect(ledger()[0]).toMatchObject({ type: 'admin_adjust', amount: 400, balance_after: 500 })
  })
})
