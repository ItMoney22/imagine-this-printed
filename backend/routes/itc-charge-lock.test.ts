// Every route that takes ITC has to survive the wallet moving between its read and its write
// (task 08f10cb1). Each of these used to read the balance, subtract and write with no check it
// still held, so a credit landing in that gap was erased and a spend landing in it was given back.
//
// The real routers run here behind the real auth middleware with a really signed token; only
// Supabase and the outside services are fakes. The fake keeps real rows, so each test reads the
// wallet the way a customer does: by what is left in it. The seventh site, deductITC in
// services/imagination-pricing.ts, has no route of its own: imagination-pricing.charge-lock.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET

const outside = vi.hoisted(() => ({
  uploadFromUrl: vi.fn(),
  uploadFromDataUrl: vi.fn(),
  replicateRun: vi.fn(),
}))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
    // decrement_itc is not on prod (MIGRATION_LEDGER.md), so the fallback is the live path.
    rpc: (() => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } })) as (name: string, args: any) => unknown,
  }

  const query = (table: string) => {
    let op = 'select'
    let payload: any
    let readBack = false
    const filters: Array<(row: Row) => boolean> = []
    const rows = () => (state.tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((keep) => keep(row)))

    const insertOne = (row: Row) => {
      const inserted = { id: `${table}-${++state.ids}`, created_at: new Date().toISOString(), ...row }
      rows().push(inserted)
      return inserted
    }

    const run = () => {
      const failure = state.intercept?.({ table, op, payload })
      if (failure) return { data: null, error: failure }

      if (op === 'insert') {
        const added = (Array.isArray(payload) ? payload : [payload]).map(insertOne)
        return { data: readBack ? added : null, error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, payload))
        // PostgREST hands rows back only when asked to.
        return { data: readBack ? hit : null, error: null }
      }
      if (op === 'delete') {
        const gone = new Set(matching())
        state.tables[table] = rows().filter((row) => !gone.has(row))
        return { data: null, error: null }
      }
      // A copy, as PostgREST hands back: a read that aliased the row would quietly update itself
      // after the charge, and hide every bug that comes from holding on to a stale read.
      return { data: matching().map((row) => ({ ...row })), error: null }
    }

    const one = async () => {
      const { data, error } = run()
      if (error) return { data: null, error }
      const list = (data ?? []) as Row[]
      return list.length === 1
        ? { data: list[0], error: null }
        : { data: null, error: { code: 'PGRST116', message: 'not exactly one row' } }
    }

    const chain: any = {
      select: () => {
        readBack = true
        return chain
      },
      insert: (value: unknown) => {
        op = 'insert'
        payload = value
        return chain
      },
      update: (value: unknown) => {
        op = 'update'
        payload = value
        return chain
      },
      delete: () => {
        op = 'delete'
        return chain
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => String(row[column]) === String(value))
        return chain
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]))
        return chain
      },
      order: () => chain,
      range: () => chain,
      neq: (column: string, value: unknown) => {
        filters.push((row) => row[column] !== value)
        return chain
      },
      not: (column: string, operator: string, value: unknown) => {
        filters.push((row) => (operator === 'is' ? (row[column] ?? null) !== value : true))
        return chain
      },
      single: one,
      maybeSingle: one,
      then: (done: (value: unknown) => void, failed: (reason: unknown) => void) =>
        Promise.resolve().then(run).then(done, failed),
    }
    return chain
  }

  return { state, query }
})

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (table: string) => db.query(table),
    rpc: async (name: string, args: unknown) => db.state.rpc(name, args),
  },
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
vi.mock('../services/ai-product.js', () => ({ normalizeProduct: vi.fn() }))
vi.mock('../services/replicate.js', () => ({
  getPrediction: vi.fn(),
  GHOST_MANNEQUIN_SUPPORTED_CATEGORIES: [],
  GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES: [],
}))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn() }))
vi.mock('../services/gcs-storage.js', () => ({
  uploadFromUrl: outside.uploadFromUrl,
  uploadFromDataUrl: outside.uploadFromDataUrl,
}))
vi.mock('../services/google-cloud-storage.js', () => ({
  sniffImageContentType: vi.fn(),
  extForImageContentType: vi.fn(),
}))
vi.mock('replicate', () => ({
  default: class {
    run = outside.replicateRun
  },
}))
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

const { jose } = await import('../lib/jose.js')

const USER = 'customer-1'
const DESIGN = 'design-1'
const DIGITAL = 'digital-1'
const POST = 'post-1'
const CREDIT = 60
const MOVED = 'Your balance changed while we were charging it. Nothing was taken, please try again.'

const app = express()
app.use(express.json())

let server: Server
let token: string
const realFetch = globalThis.fetch

const post = async (path: string, body: unknown) => {
  const { port } = server.address() as AddressInfo
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const rows = (table: string) => db.state.tables[table] ?? []
const balance = () => db.state.tables.user_wallets[0].itc_balance
const setBalance = (value: number) => {
  db.state.tables.user_wallets[0].itc_balance = value
}
const logged = () => (console.error as any).mock.calls.map((args: unknown[]) => JSON.stringify(args)).join('\n')

/** Runs `move` just before the route's Nth wallet write lands, so the write has to notice. */
const inTheGap = (move: () => void, onWrite: (write: number) => boolean = (write) => write === 1) => {
  let writes = 0
  db.state.intercept = ({ table, op }) => {
    if (table !== 'user_wallets' || op !== 'update') return null
    writes++
    if (onWrite(writes)) move()
    return null
  }
  return () => writes
}

const MODEL = {
  garmentColor: 'black', gender: 'female', ethnicity: 'any', hairColor: 'brown', eyeColor: 'brown', bodyType: 'average',
}

type Site = {
  name: string
  cost: number
  start: number
  send: () => ReturnType<typeof post>
  /** The wallet ledger row a charge writes. */
  charges: () => Record<string, any>[]
  /** What the customer got for the money: the row, or the answer, that proves it was served. */
  served: () => number
  /** The answer when the wallet cannot pay, in the words the first check has always used. */
  shortStatus: number
  shortWords?: string
  failedError: string
  /** A once-only route must not re-read and charge a second time past its own guard. */
  oneTry?: boolean
  ok?: false
}

const ledgerOf = (reference: string | RegExp) => () =>
  rows('itc_transactions').filter((row) => (typeof reference === 'string' ? row.reference === reference : reference.test(row.reference)))

const SITES: Site[] = [
  {
    name: 'POST /api/user-products/download',
    cost: 100,
    start: 130,
    send: () => post('/api/user-products/download', { designId: DESIGN, imageUrl: 'https://cdn.example/design.png' }),
    charges: ledgerOf('design_download'),
    served: () => ledgerOf('design_download')().length,
    shortStatus: 402,
    shortWords: 'You need 100 ITC credits to download. Current balance: 10 ITC',
    failedError: 'Failed to process payment',
  },
  {
    name: 'POST /api/user-products/:productId/buy-digital',
    cost: 300,
    start: 330,
    send: () => post(`/api/user-products/${DIGITAL}/buy-digital`, {}),
    charges: ledgerOf(`digital_purchase:${DIGITAL}`),
    served: () => rows('orders').length,
    shortStatus: 402,
    failedError: 'Failed to process payment',
    oneTry: true,
  },
  {
    name: 'POST /api/community/posts/:id/boost-paid',
    cost: 40,
    start: 70,
    send: () => post(`/api/community/posts/${POST}/boost-paid`, { itc_amount: 40 }),
    charges: () => rows('itc_transactions').filter((row) => row.reference === 'community_boost' && row.type === 'usage'),
    served: () => rows('community_boosts').length,
    shortStatus: 402,
    shortWords: 'Insufficient ITC balance',
    failedError: 'Failed to deduct ITC',
  },
  {
    name: 'POST /api/realistic-mockups/generate',
    cost: 25,
    start: 55,
    send: () =>
      post('/api/realistic-mockups/generate', {
        designImageUrl: 'https://cdn.example/design.png',
        designElements: [],
        productTemplate: 'shirts',
        modelDescription: MODEL,
      }),
    charges: () => rows('wallet_transactions').filter((row) => row.transaction_type === 'mockup_generation'),
    served: () => rows('mockup_generations').length,
    shortStatus: 402,
    shortWords: 'Insufficient ITC balance. Required: 25, Available: 10',
    failedError: 'Failed to deduct ITC',
    ok: false,
  },
  {
    name: 'POST /api/wallet/payout-request',
    cost: 5000,
    start: 5030,
    send: () =>
      post('/api/wallet/payout-request', {
        amount_itc: 5000,
        payout_method: 'paypal',
        payout_details: { email: 'buyer@example.com' },
      }),
    charges: ledgerOf('payout_request'),
    served: () => rows('payout_requests').length,
    shortStatus: 400,
    failedError: 'Failed to deduct ITC',
    oneTry: true,
  },
  {
    name: 'POST /api/wallet/deduct-itc (the fallback, the live path while decrement_itc is missing)',
    cost: 35,
    start: 65,
    send: () => post('/api/wallet/deduct-itc', { amount: 35, reason: 'Mockup unlock' }),
    charges: ledgerOf('feature_usage'),
    served: () => ledgerOf('feature_usage')().length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance',
    failedError: 'Failed to deduct ITC',
  },
]

beforeAll(async () => {
  const [{ default: userProducts }, { default: community }, { default: mockups }, { default: wallet }] = await Promise.all([
    import('./user-products.js'),
    import('./community.js'),
    import('./realistic-mockups.js'),
    import('./wallet.js'),
  ])
  app.use('/api/user-products', userProducts)
  app.use('/api/community', community)
  app.use('/api/realistic-mockups', mockups)
  app.use('/api/wallet', wallet)
  server = app.listen(0)

  const { SignJWT } = await jose()
  token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(`https://${new URL(SUPABASE_URL).host}/auth/v1`)
    .setSubject(USER)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(JWT_SECRET))
}, 60_000)

afterAll(() => {
  server.close()
})

beforeEach(() => {
  db.state.ids = 0
  db.state.intercept = null
  db.state.rpc = () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } })
  db.state.tables = {
    user_wallets: [{ id: 'wallet-1', user_id: USER, itc_balance: 0 }],
    products: [
      { id: DESIGN, name: 'Red Fox', created_by_user_id: USER, metadata: { creator_id: USER } },
      {
        id: DIGITAL,
        name: 'Fox Bundle',
        digital_price: 3,
        metadata: { assets: { clean: 'https://cdn.example/clean.png' } },
      },
    ],
    community_posts: [{ id: POST, creator_id: 'creator-1', creator_username: 'fox', status: 'active' }],
    orders: [],
    payout_requests: [],
    // The wallet's ITC was earned, so the earned-only rule (services/itc-earned.ts) lets it leave the store.
    itc_transactions: [{ id: 'earned-1', user_id: USER, type: 'royalty', amount: 1_000_000, reference: 'sales', metadata: {} }],
  }
  outside.uploadFromUrl.mockReset()
  outside.uploadFromUrl.mockResolvedValue({ publicUrl: 'https://cdn.example/temp.png' })
  outside.uploadFromDataUrl.mockReset()
  // The render never returns here: its own failure path refunds, and that is not what is on test.
  outside.replicateRun.mockReset()
  outside.replicateRun.mockReturnValue(new Promise(() => {}))
  // The async render checks its stock photo with a HEAD before it reaches the model.
  vi.spyOn(globalThis, 'fetch').mockImplementation(((input: any, init?: any) =>
    String(input).startsWith('http://127.0.0.1')
      ? realFetch(input, init)
      : Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe.each(SITES)('$name', (site) => {
  const { cost, start } = site
  beforeEach(() => setBalance(start))

  const expectNothingTaken = () => {
    expect(site.charges()).toHaveLength(0)
    expect(site.served()).toBe(0)
  }

  it('takes the cost once from a quiet wallet, with one write', async () => {
    const writes = inTheGap(() => {}, () => false)
    const { status } = await site.send()
    expect(status).toBe(200)
    expect(balance()).toBe(start - cost)
    expect(writes()).toBe(1)
    expect(site.charges()).toHaveLength(1)
    expect(site.charges()[0].balance_after).toBe(start - cost)
    expect(site.served()).toBe(1)
  })

  it('keeps a credit that lands between the read and the write', async () => {
    inTheGap(() => setBalance(start + CREDIT))
    const { status, body } = await site.send()

    if (site.oneTry) {
      // Nothing is charged on the second look, so the credit stands whole and the customer tries again.
      expect(status).toBe(409)
      expect(body.error).toBe(MOVED)
      expect(balance()).toBe(start + CREDIT)
      expectNothingTaken()
      return
    }
    expect(status).toBe(200)
    expect(balance()).toBe(start + CREDIT - cost)
  })

  it.skipIf(site.oneTry)('writes the balance the charge really left on the ledger after a miss', async () => {
    inTheGap(() => setBalance(start + CREDIT))
    await site.send()
    expect(site.charges()).toHaveLength(1)
    expect(site.charges()[0].balance_after).toBe(start + CREDIT - cost)
  })

  it('refuses with nothing taken when the money is spent in the gap', async () => {
    inTheGap(() => setBalance(10))
    const { status, body } = await site.send()
    expect(status).toBe(site.oneTry ? 409 : site.shortStatus)
    expect(balance()).toBe(10)
    expectNothingTaken()
    if (!site.oneTry) expect(JSON.stringify(body)).toContain(site.shortWords)
  })

  it('refuses with nothing taken when the balance will not hold still', async () => {
    let next = start
    const writes = inTheGap(() => setBalance(++next), () => true)
    const { status, body } = await site.send()
    expect(status).toBe(409)
    expect(body.error).toBe(MOVED)
    expect(writes()).toBe(site.oneTry ? 1 : 3)
    expect(balance()).toBe(next)
    expectNothingTaken()
    expect(logged()).toContain('kept moving')
    expect(logged()).toContain(USER)
  })

  it('refuses with nothing taken when the charge write fails', async () => {
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'connection lost' } : null)
    const { status, body } = await site.send()
    expect(status).toBe(500)
    expect(body.error).toBe(site.failedError)
    expect(balance()).toBe(start)
    expectNothingTaken()
  })

  it.skipIf(site.oneTry)('keeps the envelope its client reads on a refusal', async () => {
    inTheGap(() => setBalance(10))
    const { body } = await site.send()
    if (site.ok === false) expect(body.ok).toBe(false)
    else expect(body.error).toBeTruthy()
  })
})

describe('the once-only routes stop at their own guard after a miss', () => {
  it('buy-digital: a second click cannot pay twice for one download', async () => {
    setBalance(1000)
    // The first click's charge and order land between this request's read and its write.
    inTheGap(() => {
      setBalance(700)
      db.state.tables.orders.push({
        id: 'order-first',
        user_id: USER,
        payment_method: 'itc_digital',
        payment_status: 'paid',
        metadata: { items: [{ product_id: DIGITAL, digital: true }] },
      })
    })
    const second = await post(`/api/user-products/${DIGITAL}/buy-digital`, {})
    expect(second.status).toBe(409)
    expect(balance()).toBe(700)

    const again = await post(`/api/user-products/${DIGITAL}/buy-digital`, {})
    expect(again.status).toBe(200)
    expect(again.body.alreadyOwned).toBe(true)
    expect(balance()).toBe(700)
    expect(rows('orders')).toHaveLength(1)
  })

  it('buy-digital: a charge landing while the ownership check runs still refuses the second click', async () => {
    setBalance(1000)
    // The first click's charge has landed and its order has not, as this request checks ownership.
    // Reading the wallet after that check would see a clean balance and charge a second time.
    let checks = 0
    db.state.intercept = ({ table, op }) => {
      if (table === 'orders' && op === 'select' && ++checks === 1) setBalance(700)
      return null
    }
    const second = await post(`/api/user-products/${DIGITAL}/buy-digital`, {})
    expect(second.status).toBe(409)
    expect(balance()).toBe(700)
    expect(rows('orders')).toHaveLength(0)
  })

  it('buy-digital: an owner with no wallet row still gets the bundle', async () => {
    db.state.tables.user_wallets = []
    db.state.tables.orders.push({
      id: 'order-first',
      user_id: USER,
      payment_method: 'itc_digital',
      payment_status: 'paid',
      metadata: { items: [{ product_id: DIGITAL, digital: true }] },
    })
    const { status, body } = await post(`/api/user-products/${DIGITAL}/buy-digital`, {})
    expect(status).toBe(200)
    expect(body.alreadyOwned).toBe(true)
  })

  it('buy-digital: a product with no price is refused before the wallet is looked at', async () => {
    db.state.tables.user_wallets = []
    db.state.tables.products.find((row) => row.id === DIGITAL)!.digital_price = 0
    const { status } = await post(`/api/user-products/${DIGITAL}/buy-digital`, {})
    expect(status).toBe(400)
  })

  it('payout-request: a second click cannot file a second payout on one charge', async () => {
    setBalance(12000)
    const send = () =>
      post('/api/wallet/payout-request', { amount_itc: 5000, payout_method: 'paypal', payout_details: { email: 'buyer@example.com' } })
    inTheGap(() => {
      setBalance(7000)
      db.state.tables.payout_requests.push({ id: 'payout-first', user_id: USER, status: 'pending' })
    })
    const second = await send()
    expect(second.status).toBe(409)
    expect(balance()).toBe(7000)

    const again = await send()
    expect(again.status).toBe(400)
    expect(again.body.error).toContain('already have a pending payout')
    expect(balance()).toBe(7000)
    expect(rows('payout_requests')).toHaveLength(1)
  })
})

describe('POST /api/realistic-mockups/generate', () => {
  const site = SITES.find((candidate) => candidate.name.includes('realistic-mockups'))!

  it('rolls the generation row back on every refusal, so nothing is left rendering unpaid', async () => {
    setBalance(site.start)
    inTheGap(() => setBalance(10))
    await site.send()
    expect(rows('mockup_generations')).toHaveLength(0)
    expect(outside.uploadFromUrl).not.toHaveBeenCalled()
  })

  it('records the balance it really charged from, not the one it first read', async () => {
    setBalance(site.start)
    inTheGap(() => setBalance(site.start + CREDIT))
    await site.send()
    expect(site.charges()[0].balance_before).toBe(site.start + CREDIT)
    expect(site.charges()[0].balance_after).toBe(site.start + CREDIT - site.cost)
  })

  // Scope widened on purpose, and named in the handoff. The refund adds the cost to the balance it
  // is handed, and this path handed it the balance from BEFORE the charge, so every failed upload
  // left the customer 25 ITC better off than they started: a mint anyone could trigger on purpose
  // by sending a picture that does not exist.
  it('a failed upload puts the wallet back where it started, not 25 above it', async () => {
    setBalance(site.start)
    outside.uploadFromUrl.mockRejectedValue(new Error('no such picture'))
    const { status } = await site.send()
    expect(status).toBe(500)
    expect(balance()).toBe(site.start)
  })
})

describe('POST /api/wallet/deduct-itc with decrement_itc installed', () => {
  it('takes the RPC answer and never touches the fallback, so applying the RPC later needs no code', async () => {
    setBalance(65)
    db.state.rpc = () => ({ data: 30, error: null })
    const writes = inTheGap(() => {}, () => false)
    const { status, body } = await post('/api/wallet/deduct-itc', { amount: 35, reason: 'Mockup unlock' })
    expect(status).toBe(200)
    expect(body.new_balance).toBe(30)
    expect(writes()).toBe(0)
  })
})
