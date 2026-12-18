// Every ITC charge task 08f10cb1 did not reach has to survive the wallet moving between its read and
// its write (task 7829adc6): the Stripe cashout, itc-to-credit, the full-ITC order, the three designer
// tools, the 3D licence, the 3D worker jobs and the ITC part of a card order.
//
// The real routers, the real worker loop and the real paid-order hook run here behind real auth with
// a really signed token. Only Supabase and the outside services are fakes. The fake keeps real rows,
// so each test reads the wallet the way a customer does: by what is left in it.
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
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.OPENAI_API_KEY ||= 'test-openai-key'
delete process.env.PRINT_BRIDGE_TOKEN

const outside = vi.hoisted(() => ({
  replicateRun: vi.fn(),
  predictionCreate: vi.fn(),
  predictionWait: vi.fn(),
  trellis: vi.fn(),
  tripo: vi.fn(),
  uploadFromUrl: vi.fn(),
  uploadFromBuffer: vi.fn(),
  uploadFile: vi.fn(),
  removeBackground: vi.fn(),
  applyImageSelection: vi.fn(),
  transferCreate: vi.fn(),
  transferReverse: vi.fn(),
  payoutCreate: vi.fn(),
}))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
  }

  // A read hands back a copy, as PostgREST does. An aliased row would update itself after the
  // charge and hide every bug that comes from holding on to a stale read (task 08f10cb1).
  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  // 'metadata->>job_id' reads the way PostgREST does: text, or null when the key is missing.
  const read = (row: Row, path: string) => {
    const json = /^(\w+)->>(\w+)$/.exec(path)
    if (!json) return row[path] ?? null
    const value = row[json[1]]?.[json[2]]
    return value === undefined || value === null ? null : String(value)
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

    const run = () => {
      const failure = state.intercept?.({ table, op, payload })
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
        return { data: null, error: null }
      }
      const found = matching()
      return { data: clone(cap === null ? found : found.slice(0, cap)), error: null }
    }

    const exactlyOne = async (allowNone: boolean) => {
      const { data, error } = run()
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
      // SQL: x = NULL matches nothing, and a value compares as text across a JSON path.
      eq: (column: string, value: unknown) =>
        keep((row) => {
          const stored = read(row, column)
          // A Postgres array compares as its literal.
          const text = Array.isArray(stored) ? `{${stored.join(',')}}` : String(stored)
          return stored !== null && text === String(value)
        }),
      neq: (column: string, value: unknown) => keep((row) => read(row, column) !== value),
      in: (column: string, values: unknown[]) => keep((row) => values.includes(read(row, column))),
      is: (column: string, value: unknown) => keep((row) => read(row, column) === value),
      not: (column: string, operator: string, value: unknown) =>
        keep((row) => (operator === 'is' ? read(row, column) !== value : true)),
      lt: (column: string, value: any) => keep((row) => read(row, column) !== null && read(row, column) < value),
      order: () => chain,
      range: () => chain,
      limit: (count: number) => ((cap = count), chain),
      single: () => exactlyOne(false),
      maybeSingle: () => exactlyOne(true),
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
    rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } }),
  },
}))
// routes/3d-models.ts makes its own client and signs people in through it.
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => db.query(table),
    // deduct_itc is not on prod: 404 PGRST202 on 2026-11-05, and no migration defines it.
    rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } }),
    auth: { getUser: async () => ({ data: { user: { id: 'customer-1' } }, error: null }) },
  }),
}))
vi.mock('stripe', () => ({
  default: class {
    transfers = { create: outside.transferCreate, createReversal: outside.transferReverse }
    payouts = { create: outside.payoutCreate }
  },
}))
vi.mock('replicate', () => ({
  default: class {
    run = outside.replicateRun
    predictions = { create: outside.predictionCreate }
    wait = outside.predictionWait
  },
}))
vi.mock('../services/trellis-client.js', async (original) => ({
  ...(await original<any>()),
  generate3DModel: outside.trellis,
}))
vi.mock('../services/tripo3d.js', async (original) => ({
  ...(await original<any>()),
  generateTripo3D: outside.tripo,
}))
vi.mock('../services/google-cloud-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadImageFromUrl: outside.uploadFromUrl,
  uploadImageFromBuffer: outside.uploadFromBuffer,
}))
vi.mock('../services/gcs-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadFile: outside.uploadFile,
}))
vi.mock('../services/background-removal.js', () => ({ removeBackgroundToBuffer: outside.removeBackground }))
vi.mock('../services/product-build.js', () => ({ applyImageSelection: outside.applyImageSelection }))
vi.mock('./admin/ai-products.js', () => ({ processImageJobInline: vi.fn() }))
vi.mock('../middleware/requireCreator.js', () => ({ requireCreator: (req: any, _res: any, next: any) => {
  req.user.id = req.user.sub
  next()
} }))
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
vi.mock('./coupons.js', () => ({
  validateCouponForOrder: vi.fn(),
  recordCouponUsage: vi.fn(),
  findCouponIdByCode: vi.fn(),
}))
vi.mock('../services/blank-inventory.js', async (original) => ({
  ...(await original<any>()),
  decrementBlanksForOrder: vi.fn(async () => {}),
}))
vi.mock('../services/creator-margins.js', () => ({ accrueCreatorMarginsForOrder: vi.fn(async () => {}) }))
vi.mock('../services/merch-webhook.js', () => ({ sendMerchOrderEvent: vi.fn(async () => {}) }))
vi.mock('../services/vendor-store-orders.js', async (original) => ({
  ...(await original<any>()),
  backfillVendorStoreBuyer: vi.fn(async (order: unknown) => order),
  notifyVendorOfPaidOrder: vi.fn(async () => {}),
}))
vi.mock('../services/qr-stand-builds.js', async (original) => ({
  ...(await original<any>()),
  onQrStandOrderPaid: vi.fn(async () => {}),
}))
vi.mock('../services/store-referral.js', async (original) => ({
  ...(await original<any>()),
  payStoreReferralCut: vi.fn(async () => {}),
}))

const { jose } = await import('../lib/jose.js')
const { processQueuedJobs } = await import('../worker/ai-jobs-worker.js')
const { applyPaidCheckoutOrder } = await import('../services/order-payment.js')
const { SIZE_TIERS } = await import('../services/tripo3d.js')

const USER = 'customer-1'
const MODEL_ID = 'model-1'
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
const wallet = () => db.state.tables.user_wallets[0]
const balance = () => wallet().itc_balance
const setBalance = (value: number) => {
  wallet().itc_balance = value
}
const logged = () => (console.error as any).mock.calls.map((args: unknown[]) => JSON.stringify(args)).join('\n')

/** Runs `move` just before the Nth wallet write lands, so the write has to notice. */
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

const ledger = (keep: (row: Record<string, any>) => boolean) => () => rows('itc_transactions').filter(keep)

type Site = {
  name: string
  cost: number
  start: number
  send: () => ReturnType<typeof post>
  /** The wallet ledger row a charge writes. */
  charges: () => Record<string, any>[]
  /** What the customer got for the money, or the paid work that ran for it. */
  served: () => number
  /** The answer when the wallet cannot pay. */
  shortStatus: number
  shortWords: string
  failedStatus: number
  failedWords: string
  /** A route with a guard above its charge must not re-read and charge past that guard. */
  oneTry?: boolean
}

// A real catalog row: the full-ITC order is priced from it, not from this cart line (task 4d3f88f6).
const PRODUCT = '77777777-7777-4777-8777-777777777777'
const ITEMS = [{ id: 'line-1', product: { id: PRODUCT, name: 'Tee', price: 7, images: [] }, quantity: 1 }]

const SITES: Site[] = [
  {
    name: 'POST /api/wallet/connect/cashout (real money out)',
    cost: 5000,
    start: 5030,
    send: () => post('/api/wallet/connect/cashout', { amountItc: 5000 }),
    charges: ledger((row) => row.type === 'cashout'),
    served: () => outside.transferCreate.mock.calls.length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance',
    failedStatus: 400,
    failedWords: 'Failed to deduct ITC from wallet',
    oneTry: true,
  },
  {
    name: 'POST /api/wallet/itc-to-credit',
    cost: 500,
    start: 530,
    send: () => post('/api/wallet/itc-to-credit', { amount_itc: 500 }),
    charges: ledger((row) => row.reference === 'store_credit'),
    served: () => (wallet().usd_balance > 0 ? 1 : 0),
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance',
    failedStatus: 500,
    failedWords: 'Failed to convert ITC',
    oneTry: true,
  },
  {
    name: 'POST /api/wallet/process-full-itc-payment',
    cost: 700,
    start: 730,
    send: () =>
      post('/api/wallet/process-full-itc-payment', {
        items: ITEMS,
        itcAmount: 700,
        shipping: { email: 'buyer@example.com' },
        shippingType: 'pickup',
      }),
    charges: ledger((row) => row.type === 'purchase_payment'),
    served: () => rows('orders').length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance',
    failedStatus: 500,
    failedWords: 'Failed to process payment',
  },
  {
    name: 'POST /api/designer/generate-mockup',
    cost: 25,
    start: 55,
    send: () =>
      post('/api/designer/generate-mockup', { designImageUrl: 'https://cdn.example/d.png', productTemplate: 'shirts' }),
    charges: ledger((row) => row.type === 'debit' && row.metadata?.service === 'mockup_generation'),
    served: () => outside.replicateRun.mock.calls.length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance. Need 25, have 10',
    failedStatus: 500,
    failedWords: 'Could not charge your wallet',
  },
  {
    name: 'POST /api/designer/remove-background',
    cost: 10,
    start: 40,
    send: () => post('/api/designer/remove-background', { imageUrl: 'https://cdn.example/d.png' }),
    charges: ledger((row) => row.type === 'debit' && row.metadata?.service === 'background_removal'),
    served: () => outside.removeBackground.mock.calls.length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance. Need 10, have 5',
    failedStatus: 500,
    failedWords: 'Could not charge your wallet',
  },
  {
    name: 'POST /api/designer/upscale-image',
    cost: 15,
    start: 45,
    send: () => post('/api/designer/upscale-image', { imageUrl: 'https://cdn.example/d.png', scale: 2 }),
    charges: ledger((row) => row.type === 'debit' && row.metadata?.service === 'image_upscale'),
    served: () => outside.replicateRun.mock.calls.length,
    shortStatus: 400,
    shortWords: 'Insufficient ITC balance. Need 15, have 10',
    failedStatus: 500,
    failedWords: 'Could not charge your wallet',
  },
  {
    name: 'POST /api/3d-models/:id/purchase-download',
    cost: 200,
    start: 230,
    send: () => post(`/api/3d-models/${MODEL_ID}/purchase-download`, { license_type: 'personal' }),
    charges: ledger((row) => row.reference === '3d_model_license'),
    served: () => rows('user_3d_models')[0].purchased_licenses.length,
    shortStatus: 402,
    shortWords: 'Insufficient ITC balance',
    failedStatus: 500,
    failedWords: 'Failed to purchase download',
    oneTry: true,
  },
]

const seed = (itc: number) => {
  db.state.intercept = null
  db.state.ids = 0
  db.state.tables = {
    user_wallets: [{ user_id: USER, itc_balance: itc, usd_balance: 0 }],
    itc_transactions: [],
    products: [{ id: PRODUCT, price: 7, category: 'apparel', metadata: {} }],
    stripe_connect_accounts: [
      {
        id: 'connect-row-1',
        user_id: USER,
        stripe_account_id: 'acct_1',
        onboarding_complete: true,
        payouts_enabled: true,
        instant_payouts_enabled: true,
      },
    ],
    itc_cashout_requests: [],
    orders: [],
    product_mockups: [],
    user_3d_models: [{ id: MODEL_ID, user_id: USER, status: 'ready', purchased_licenses: [], metadata: {} }],
    ai_jobs: [],
    admin_notifications: [],
  }
}

/** Only earned ITC may leave the store (services/itc-earned.ts), so a cash-out test needs sales behind the wallet. */
const seedEarned = (itc: number) => {
  seed(itc)
  db.state.tables.itc_transactions.push({ id: 'earned-1', user_id: USER, type: 'royalty', amount: itc, reference: 'sales', metadata: {} })
}

beforeAll(async () => {
  const [{ default: walletRoutes }, { default: designer }, { default: models }, { default: creatorStudio }] = await Promise.all([
    import('./wallet.js'),
    import('./designer.js'),
    import('./3d-models.js'),
    import('./creator-studio.js'),
  ])
  app.use('/api/wallet', walletRoutes)
  app.use('/api/designer', designer)
  app.use('/api/3d-models', models)
  app.use('/api/creator/studio', creatorStudio)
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
  outside.replicateRun.mockReset().mockResolvedValue('https://replicate.example/out.png')
  outside.predictionCreate.mockReset().mockRejectedValue(new Error('the model is down'))
  outside.predictionWait.mockReset()
  outside.trellis.mockReset().mockRejectedValue(new Error('the model is down'))
  outside.tripo.mockReset().mockRejectedValue(new Error('the model is down'))
  outside.uploadFromUrl.mockReset().mockResolvedValue({ publicUrl: 'https://cdn.example/final.png' })
  outside.uploadFromBuffer.mockReset().mockResolvedValue({ publicUrl: 'https://cdn.example/final.png' })
  outside.uploadFile.mockReset().mockResolvedValue({ publicUrl: 'https://cdn.example/original.png' })
  outside.removeBackground.mockReset().mockResolvedValue({ buffer: Buffer.from('png'), method: 'colour-key' })
  outside.transferCreate.mockReset().mockResolvedValue({ id: 'tr_1' })
  outside.transferReverse.mockReset().mockResolvedValue({ id: 'trr_1' })
  outside.payoutCreate.mockReset().mockResolvedValue({ id: 'po_1', status: 'pending' })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe.each(SITES)('$name', (site) => {
  beforeEach(() => seedEarned(site.start))

  it('takes the price once and writes what is left on the ledger', async () => {
    const { status } = await site.send()

    expect(status).toBe(200)
    expect(balance()).toBe(site.start - site.cost)
    expect(site.charges()).toHaveLength(1)
    expect(Number(site.charges()[0].amount)).toBe(-site.cost)
    expect(Number(site.charges()[0].balance_after)).toBe(site.start - site.cost)
    expect(site.served()).toBe(1)
  })

  it('a credit landing between the read and the write survives', async () => {
    inTheGap(() => setBalance(balance() + CREDIT))

    const { status, body } = await site.send()

    if (site.oneTry) {
      expect(status).toBe(409)
      expect(body.error).toBe(MOVED)
      expect(balance()).toBe(site.start + CREDIT)
      expect(site.charges()).toHaveLength(0)
      expect(site.served()).toBe(0)
    } else {
      expect(status).toBe(200)
      expect(balance()).toBe(site.start + CREDIT - site.cost)
      expect(Number(site.charges()[0].balance_after)).toBe(site.start + CREDIT - site.cost)
      expect(site.served()).toBe(1)
    }
  })

  it('money spent in the gap refuses with nothing taken', async () => {
    inTheGap(() => setBalance(5))

    const { status } = await site.send()

    expect(status).toBe(site.oneTry ? 409 : site.shortStatus)
    expect(balance()).toBe(5)
    expect(site.charges()).toHaveLength(0)
    expect(site.served()).toBe(0)
  })

  it('a balance that keeps moving refuses with nothing taken', async () => {
    const writes = inTheGap(() => setBalance(balance() + 1), () => true)

    const { status, body } = await site.send()

    expect(status).toBe(409)
    expect(body.error).toBe(MOVED)
    expect(writes()).toBe(site.oneTry ? 1 : 3)
    expect(balance()).toBe(site.start + writes())
    expect(site.charges()).toHaveLength(0)
    expect(site.served()).toBe(0)
  })

  it('a failed write takes nothing and serves nothing', async () => {
    db.state.intercept = ({ table, op }) =>
      table === 'user_wallets' && op === 'update' ? { code: '08006', message: 'connection lost' } : null

    const { status, body } = await site.send()

    expect(status).toBe(site.failedStatus)
    expect(body.error).toBe(site.failedWords)
    expect(balance()).toBe(site.start)
    expect(site.charges()).toHaveLength(0)
    expect(site.served()).toBe(0)
  })

  it('a charge that throws is not paid back by the catch around it', async () => {
    db.state.intercept = ({ table, op }) => {
      if (table === 'user_wallets' && op === 'update') throw new Error('socket hang up')
      return null
    }

    const { status } = await site.send()

    expect(status).toBeGreaterThanOrEqual(400)
    expect(balance()).toBe(site.start)
    expect(site.charges()).toHaveLength(0)
    expect(site.served()).toBe(0)
  })

  it('a wallet too short at the first read is refused the way it always was', async () => {
    setBalance(site.name.includes('remove-background') ? 5 : 10)

    const { status, body } = await site.send()

    expect(status).toBe(site.shortStatus)
    expect(body.error).toBe(site.shortWords)
    expect(site.served()).toBe(0)
  })
})

describe('Stripe cashout: nothing is handed back once money has left', () => {
  const START = 5030
  const request = () => rows('itc_cashout_requests')[0]

  beforeEach(() => seedEarned(START))

  it('a failed transfer gives the ITC back onto the wallet as it is now, not as it was', async () => {
    outside.transferCreate.mockImplementation(async () => {
      setBalance(balance() - 30) // a spend lands while Stripe is thinking
      throw new Error('Stripe is down')
    })

    const { status } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(400)
    expect(balance()).toBe(START - 30)
    expect(request().status).toBe('failed')
    expect(outside.transferReverse).not.toHaveBeenCalled()
  })

  it('a give-back that cannot land says so on the row, instead of looking finished', async () => {
    outside.transferCreate.mockRejectedValue(new Error('Stripe is down'))
    let reads = 0
    db.state.intercept = ({ table, op }) =>
      table === 'user_wallets' && op === 'select' && ++reads === 2 ? { message: 'connection lost' } : null

    await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(balance()).toBe(START - 5000)
    expect(request()).toMatchObject({ status: 'failed', failure_code: 'itc_not_returned' })
    expect(logged()).toContain('ITC GIVE-BACK FAILED')
  })

  it('a failed payout reverses the transfer before the ITC goes back', async () => {
    outside.payoutCreate.mockRejectedValue(new Error('Instant payouts are not available'))

    const { status } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(400)
    expect(outside.transferReverse).toHaveBeenCalledTimes(1)
    expect(outside.transferReverse.mock.calls[0][0]).toBe('tr_1')
    expect(balance()).toBe(START)
    expect(request().status).toBe('failed')
  })

  it('a transfer that cannot be reversed keeps the charge: the money is already out', async () => {
    outside.payoutCreate.mockRejectedValue(new Error('Instant payouts are not available'))
    outside.transferReverse.mockRejectedValue(new Error('Insufficient funds on the connected account'))

    const { status, body } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(400)
    expect(balance()).toBe(START - 5000)
    expect(request().status).toBe('failed')
    expect(request().failure_code).toBe('transfer_not_reversed')
    expect(body.error).not.toMatch(/stripe/i)
    expect(logged()).toContain('tr_1')
  })

  it('a request row that will not save gives the ITC back exactly once', async () => {
    db.state.intercept = ({ table, op }) =>
      table === 'itc_cashout_requests' && op === 'insert' ? { code: '23503', message: 'no such account' } : null

    const { status } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(400)
    expect(balance()).toBe(START)
    expect(outside.transferCreate).not.toHaveBeenCalled()
  })

  it('a payout that went out stands even if the bookkeeping after it throws', async () => {
    db.state.intercept = ({ table, op }) => {
      if (table === 'itc_cashout_requests' && op === 'update') throw new Error('socket hang up')
      return null
    }

    const { status, body } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(200)
    expect(body.payoutId).toBe('po_1')
    expect(balance()).toBe(START - 5000)
    expect(outside.transferReverse).not.toHaveBeenCalled()
    expect(logged()).toContain('po_1')
  })

  it('a pending request still stops a second cashout before any money moves', async () => {
    db.state.tables.itc_cashout_requests.push({ id: 'old', user_id: USER, status: 'processing' })

    const { status, body } = await post('/api/wallet/connect/cashout', { amountItc: 5000 })

    expect(status).toBe(400)
    expect(body.error).toMatch(/pending cashout/)
    expect(balance()).toBe(START)
    expect(outside.transferCreate).not.toHaveBeenCalled()
  })

  it.each([['words'], [null], [Number.NaN], [-5000], ['1e999']])('refuses %s as an amount and leaves the wallet alone', async (amountItc) => {
    const { status, body } = await post('/api/wallet/connect/cashout', { amountItc })

    expect(status).toBe(400)
    expect(body.error).toMatch(/Minimum cashout/)
    expect(balance()).toBe(START)
    expect(outside.transferCreate).not.toHaveBeenCalled()
  })
})

describe('itc-to-credit: both balances move in one statement', () => {
  beforeEach(() => seedEarned(530))

  it('adds the store credit and answers with both new balances', async () => {
    wallet().usd_balance = 2

    const { status, body } = await post('/api/wallet/itc-to-credit', { amount_itc: 500 })

    expect(status).toBe(200)
    expect(body.new_balances).toEqual({ itc: 30, store_credit: 7 })
    expect(wallet().usd_balance).toBe(7)
  })

  it('store credit landing in the gap survives too', async () => {
    wallet().usd_balance = 2
    inTheGap(() => {
      wallet().usd_balance = 12
    })

    const { status } = await post('/api/wallet/itc-to-credit', { amount_itc: 500 })

    // One try (the earned-only check runs first), so the credit stands whole and the customer clicks again.
    expect(status).toBe(409)
    expect(wallet().usd_balance).toBe(12)
    expect(balance()).toBe(530)
  })

  it('a double click cannot walk past the earned-only rule and turn bought ITC into store credit', async () => {
    // 500 earned, 500 bought. The first click's 500 lands in the gap, ledger row and all.
    setBalance(1000)
    rows('itc_transactions')[0].amount = 500
    inTheGap(() => {
      if (wallet().usd_balance > 0) return
      Object.assign(wallet(), { itc_balance: 500, usd_balance: 5 })
      rows('itc_transactions').push({ id: 'first-click', user_id: USER, type: 'conversion', amount: -500, reference: 'store_credit', metadata: {} })
    })

    const second = await post('/api/wallet/itc-to-credit', { amount_itc: 500 })
    expect(second.status).toBe(409)
    expect(second.body.error).toBe(MOVED)
    expect(wallet()).toMatchObject({ itc_balance: 500, usd_balance: 5 })

    db.state.intercept = null
    const third = await post('/api/wallet/itc-to-credit', { amount_itc: 500 })
    expect(third.status).toBe(400)
    expect(third.body.code).toBe('itc_not_earned')
    expect(wallet()).toMatchObject({ itc_balance: 500, usd_balance: 5 })
  })

  it('a wallet with no store credit row value yet converts', async () => {
    wallet().usd_balance = null

    const { status } = await post('/api/wallet/itc-to-credit', { amount_itc: 500 })

    expect(status).toBe(200)
    expect(wallet().usd_balance).toBe(5)
  })

  it.each([['words'], [Number.NaN], [-1], ['1e999']])('refuses %s as an amount and leaves the wallet alone', async (amount_itc) => {
    const { status } = await post('/api/wallet/itc-to-credit', { amount_itc })

    expect(status).toBe(400)
    expect(balance()).toBe(530)
    expect(wallet().usd_balance).toBe(0)
  })
})

describe('process-full-itc-payment: a vendor’s submitted product', () => {
  const SHIRT = '11111111-1111-4111-8111-111111111111'
  const buy = () =>
    post('/api/wallet/process-full-itc-payment', {
      items: [{ id: 'line-1', product: { id: SHIRT, name: 'Koi Tee', price: 25, images: [] }, quantity: 1 }],
      itcAmount: 2500,
      usdEquivalent: '25.00',
      shipping: { email: 'buyer@example.com' },
    })
  const vendorBalance = () => rows('user_wallets').find((row) => row.user_id === 'vendor-1')!.itc_balance

  it.each([
    ['puts 25% of its price in the vendor’s Wallet', 2500, 200, 625],
    ['pays the vendor nothing when the buyer could not pay', 2499, 400, 0],
  ])('%s', async (_what, start, status, paid) => {
    seed(start)
    rows('user_wallets').push({ user_id: 'vendor-1', itc_balance: 0 })
    db.state.tables.products = [{ id: SHIRT, name: 'Koi Tee', price: 25, vendor_id: 'vendor-1' }]

    expect((await buy()).status).toBe(status)
    expect(vendorBalance()).toBe(paid)
  })
})

describe('process-full-itc-payment: a refusal leaves no paid order behind', () => {
  const pay = () =>
    post('/api/wallet/process-full-itc-payment', {
      items: ITEMS,
      itcAmount: 700,
      shipping: { email: 'buyer@example.com' },
      shippingType: 'pickup',
    })

  beforeEach(() => seed(730))

  it('a delete that fails still leaves the order unable to ship as paid', async () => {
    inTheGap(() => setBalance(5))
    const before = db.state.intercept!
    db.state.intercept = (call) => {
      if (call.table === 'orders' && call.op === 'delete') return { code: '23503', message: 'still referenced' }
      return before(call)
    }

    const { status } = await pay()

    expect(status).toBe(400)
    expect(rows('orders')).toHaveLength(1)
    expect(rows('orders')[0].payment_status).toBe('failed')
    expect(rows('orders')[0].status).toBe('cancelled')
    expect(logged()).toContain('ITP-ITC-')
  })

  it('a charge that throws rolls the order back', async () => {
    db.state.intercept = ({ table, op }) => {
      if (table === 'user_wallets' && op === 'update') throw new Error('socket hang up')
      return null
    }

    const { status } = await pay()

    expect(status).toBe(500)
    expect(rows('orders')).toHaveLength(0)
  })
})

describe('designer tools: the charge comes before the paid work', () => {
  const generate = () =>
    post('/api/designer/generate-mockup', { designImageUrl: 'https://cdn.example/d.png', productTemplate: 'shirts' })
  const refunds = ledger((row) => row.type === 'credit' && row.metadata?.service === 'mockup_generation')

  beforeEach(() => seed(55))

  it('a model failure gives the price back onto the wallet as it is now', async () => {
    outside.replicateRun.mockImplementation(async () => {
      setBalance(balance() - 5) // a spend lands while the model runs
      throw new Error('the model is down')
    })

    const { status, body } = await generate()

    expect(status).toBe(500)
    expect(body.error).toBe('Failed to generate mockup with AI')
    expect(balance()).toBe(50)
    expect(refunds()).toHaveLength(1)
    expect(Number(refunds()[0].amount)).toBe(25)
  })

  it('a failed upload gives the price back once', async () => {
    outside.uploadFromUrl.mockRejectedValue(new Error('storage is down'))

    const { status } = await generate()

    expect(status).toBe(500)
    expect(balance()).toBe(55)
    expect(refunds()).toHaveLength(1)
  })

  it('a model answer it cannot read gives the price back once', async () => {
    outside.replicateRun.mockResolvedValue(42)

    const { status } = await generate()

    expect(status).toBe(500)
    expect(balance()).toBe(55)
    expect(refunds()).toHaveLength(1)
  })

  it('a throw after the charge lands in the outer catch and gives the price back once', async () => {
    outside.replicateRun.mockResolvedValue(['https://replicate.example/out.png'])
    outside.uploadFromUrl.mockResolvedValue({ get publicUrl() { throw new Error('bad answer') } })

    const { status } = await generate()

    expect(status).toBe(500)
    expect(balance()).toBe(55)
  })

  it('a failure that throws while it is being answered still gives the price back only once', async () => {
    // Rejected with nothing, so reading .message off it throws after the give-back, into the outer catch.
    outside.replicateRun.mockRejectedValue(null)

    const { status } = await generate()

    expect(status).toBe(500)
    expect(balance()).toBe(55)
    expect(refunds()).toHaveLength(1)
  })

  it('remove-background: a bad data URL is answered before anyone pays', async () => {
    const { status } = await post('/api/designer/remove-background', { imageUrl: 'data:nonsense' })

    expect(status).toBe(400)
    expect(balance()).toBe(55)
    expect(rows('itc_transactions')).toHaveLength(0)
  })

  it('remove-background: a tool failure gives the price back', async () => {
    outside.removeBackground.mockRejectedValue(new Error('segmentation failed'))

    const { status } = await post('/api/designer/remove-background', { imageUrl: 'https://cdn.example/d.png' })

    expect(status).toBe(500)
    expect(balance()).toBe(55)
  })

  it('upscale-image: a model failure gives the price back', async () => {
    outside.replicateRun.mockRejectedValue(new Error('the model is down'))

    const { status } = await post('/api/designer/upscale-image', { imageUrl: 'https://cdn.example/d.png', scale: 2 })

    expect(status).toBe(500)
    expect(balance()).toBe(55)
  })

  it('a give-back that will not land says so in the log, with the customer and the amount', async () => {
    outside.replicateRun.mockRejectedValue(new Error('the model is down'))
    let writes = 0
    db.state.intercept = ({ table, op }) => {
      if (table !== 'user_wallets' || op !== 'update') return null
      return ++writes === 1 ? null : { code: '08006', message: 'connection lost' }
    }

    const { status } = await generate()

    expect(status).toBe(500)
    expect(logged()).toContain('ITC GIVE-BACK FAILED')
    expect(logged()).toContain(USER)
  })
})

describe('3D licence: the charge is real now', () => {
  const buy = (license_type = 'personal') => post(`/api/3d-models/${MODEL_ID}/purchase-download`, { license_type })

  beforeEach(() => seed(730))

  it('a licence bought twice is only charged once', async () => {
    await buy()
    const { status, body } = await buy()

    expect(status).toBe(400)
    expect(body.error).toMatch(/Already purchased/)
    expect(balance()).toBe(530)
  })

  it('charges the commercial price for a commercial licence', async () => {
    const { status } = await buy('commercial')

    expect(status).toBe(200)
    expect(balance()).toBe(230)
  })

  it('two buyers past the guard at once: the second gets the price back and nothing is sold twice', async () => {
    db.state.intercept = ({ table, op }) => {
      if (table === 'user_3d_models' && op === 'update') rows('user_3d_models')[0].purchased_licenses = ['personal']
      return null
    }

    const { status, body } = await buy()

    expect(status).toBe(409)
    expect(body.error).toBe(MOVED)
    expect(balance()).toBe(730)
    expect(rows('itc_transactions')).toHaveLength(0)
  })

  it('a licence that will not save gives the price back and sells nothing', async () => {
    db.state.intercept = ({ table, op }) =>
      table === 'user_3d_models' && op === 'update' ? { code: '08006', message: 'connection lost' } : null

    const { status } = await buy()

    expect(status).toBe(500)
    expect(balance()).toBe(730)
    expect(rows('user_3d_models')[0].purchased_licenses).toEqual([])
  })
})

describe('creator studio build: the replay guard is a plain read, so the charge gets one try', () => {
  const PRODUCT = 'product-9'
  const COST = 50 // 10 a picture, 5 renders, one pick
  const build = () => post(`/api/creator/studio/${PRODUCT}/select-image`, { selectedAssetId: 'asset-1' })

  beforeEach(() => {
    seed(530)
    db.state.tables.products = [{ id: PRODUCT, created_by_user_id: USER, status: 'draft' }]
    db.state.tables.product_assets = []
    outside.applyImageSelection.mockReset().mockResolvedValue({ ok: true, siblings: [], createdJobs: [] })
  })

  it('builds and charges once on a quiet wallet', async () => {
    const { status } = await build()

    expect(status).toBe(200)
    expect(balance()).toBe(530 - COST)
    expect(outside.applyImageSelection).toHaveBeenCalledTimes(1)
  })

  it('a click that misses the lock answers 409, charges nothing and builds nothing', async () => {
    inTheGap(() => setBalance(balance() + CREDIT))

    const { status, body } = await build()

    expect(status).toBe(409)
    expect(body.error).toBe(MOVED)
    expect(balance()).toBe(530 + CREDIT)
    expect(outside.applyImageSelection).not.toHaveBeenCalled()
  })
})

describe.each([
  ['3d_model_concept', () => 20, { prompt: 'a red fox', style: 'realistic' }],
  ['3d_model_angles', () => 30, { style: 'realistic', concept_image_url: 'https://cdn.example/c.png' }],
  ['3d_model_trellis', () => 50, { angle_images: { front: 'f', back: 'b', left: 'l', right: 'r' } }],
  ['3d_model_tripo_v2', () => SIZE_TIERS.small.itcCost, { source_image_url: 'https://cdn.example/c.png', size_tier: 'small' }],
])('worker job %s', (type, price, input) => {
  const JOB = 'job-1'
  const debits = ledger((row) => row.reference === '3d_model')
  const refunds = ledger((row) => row.reference === '3d_model_refund')
  const job = () => rows('ai_jobs')[0]

  const queue = (itc: number) => {
    seed(itc)
    db.state.tables.ai_jobs.push({
      id: JOB,
      type,
      status: 'queued',
      input: { model_id: MODEL_ID, user_id: USER, ...input },
      output: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  }

  const alreadyCharged = (cost: number) =>
    db.state.tables.itc_transactions.push({
      id: 'earlier-charge',
      user_id: USER,
      type: 'debit',
      amount: -cost,
      reference: '3d_model',
      metadata: { job_id: JOB },
    })

  it('a wallet too short is refused and is NOT paid the price for being refused', async () => {
    queue(price() - 1)

    await processQueuedJobs()

    expect(job().status).toBe('failed')
    expect(balance()).toBe(price() - 1)
    expect(debits()).toHaveLength(0)
    expect(refunds()).toHaveLength(0)
  })

  it('money spent in the gap refuses with nothing taken and nothing paid', async () => {
    queue(price() + 30)
    inTheGap(() => setBalance(5))

    await processQueuedJobs()

    expect(job().status).toBe('failed')
    expect(balance()).toBe(5)
    expect(debits()).toHaveLength(0)
    expect(refunds()).toHaveLength(0)
  })

  it('a credit landing in the gap survives the charge and the refund', async () => {
    queue(price() + 30)
    inTheGap(() => setBalance(balance() + CREDIT))

    await processQueuedJobs()

    expect(balance()).toBe(price() + 30 + CREDIT)
    expect(debits()).toHaveLength(1)
    expect(refunds()).toHaveLength(1)
  })

  it('a model failure gives the price back once, keyed to the job', async () => {
    queue(price() + 30)

    await processQueuedJobs()

    expect(job().status).toBe('failed')
    expect(balance()).toBe(price() + 30)
    expect(debits().map((row) => row.metadata.job_id)).toEqual([JOB])
    expect(refunds().map((row) => row.metadata.job_id)).toEqual([JOB])
  })

  it('a spend landing in the gap of the refund survives it', async () => {
    queue(price() + 30)
    inTheGap(() => setBalance(balance() - 5), (write) => write === 2)

    await processQueuedJobs()

    expect(balance()).toBe(price() + 30 - 5)
    expect(refunds()).toHaveLength(1)
  })

  it('two runs of one job failing together pay the refund once', async () => {
    queue(30)
    alreadyCharged(price())
    // The other run gets there first, while this one is inside the model call.
    const otherRunRefunds = async () => {
      setBalance(balance() + price())
      db.state.tables.itc_transactions.push({
        id: 'other-run-refund',
        user_id: USER,
        type: 'credit',
        amount: price(),
        reference: '3d_model_refund',
        metadata: { job_id: JOB },
      })
      throw new Error('the model is down')
    }
    outside.predictionCreate.mockImplementation(otherRunRefunds)
    outside.trellis.mockImplementation(otherRunRefunds)
    outside.tripo.mockImplementation(otherRunRefunds)

    await processQueuedJobs()

    expect(refunds()).toHaveLength(1)
    expect(balance()).toBe(30 + price())
  })

  it('a job the stale sweep put back does not pay a second time', async () => {
    // Enough left to pay again, so a second charge would land rather than be refused.
    queue(price() + 30)
    alreadyCharged(price())

    await processQueuedJobs()

    expect(debits()).toHaveLength(1)
    expect(refunds()).toHaveLength(1)
    expect(balance()).toBe(price() * 2 + 30)
  })

  it('a job that was refunded and is run again pays again', async () => {
    queue(price() + 30)
    alreadyCharged(price())
    db.state.tables.itc_transactions.push({
      id: 'earlier-refund',
      user_id: USER,
      type: 'credit',
      amount: price(),
      reference: '3d_model_refund',
      metadata: { job_id: JOB },
    })

    await processQueuedJobs()

    expect(debits()).toHaveLength(2)
    expect(refunds()).toHaveLength(2)
    expect(balance()).toBe(price() + 30)
  })

  it('a job whose ledger cannot be read is refused, not charged blind', async () => {
    queue(price() + 30)
    db.state.intercept = ({ table, op }) =>
      table === 'itc_transactions' && op === 'select' ? { code: '08006', message: 'connection lost' } : null

    await processQueuedJobs()

    expect(job().status).toBe('failed')
    expect(balance()).toBe(price() + 30)
    expect(debits()).toHaveLength(0)
  })
})

describe('the ITC part of a card order', () => {
  const ORDER = 'order-1'
  const order = () => rows('orders')[0]
  const spends = ledger((row) => row.type === 'purchase_payment')
  const paid = () =>
    applyPaidCheckoutOrder({
      id: 'pi_1',
      latest_charge: 'ch_1',
      amount: 1500,
      metadata: { orderId: ORDER, orderNumber: 'ITP-1', userId: USER, itcCreditAmount: '500', itcCreditUSD: '5.00' },
    } as any)

  const open = (itc: number) => {
    seed(itc)
    db.state.tables.orders.push({
      id: ORDER,
      order_number: 'ITP-1',
      user_id: USER,
      status: 'pending',
      payment_status: 'pending',
      total: 20,
      discount_codes: [],
      metadata: { source: 'checkout' },
    })
  }

  it('takes the ITC that was promised at checkout', async () => {
    open(530)

    const { claimed } = await paid()

    expect(claimed).toBe(true)
    expect(balance()).toBe(30)
    expect(spends()).toHaveLength(1)
    expect(Number(spends()[0].balance_after)).toBe(30)
    expect(order().status).toBe('processing')
    expect(order().metadata.itc_shortfall).toBeUndefined()
  })

  it('a short balance is no longer forgiven: nothing taken, the order held, the team told', async () => {
    open(120)

    await paid()

    expect(balance()).toBe(120)
    expect(spends()).toHaveLength(0)
    expect(order().payment_status).toBe('paid')
    expect(order().status).toBe('on_hold')
    expect(order().metadata.source).toBe('checkout')
    expect(order().metadata.itc_shortfall).toMatchObject({ requested: 500, taken: 0, available: 120, reason: 'short' })
    expect(rows('admin_notifications').some((row) => row.type === 'itc_shortfall')).toBe(true)
  })

  it('a credit landing between the read and the write survives', async () => {
    open(530)
    inTheGap(() => setBalance(balance() + CREDIT))

    await paid()

    expect(balance()).toBe(30 + CREDIT)
    expect(Number(spends()[0].balance_after)).toBe(30 + CREDIT)
  })

  it('money spent in the gap holds the order with nothing taken', async () => {
    open(530)
    inTheGap(() => setBalance(5))

    await paid()

    expect(balance()).toBe(5)
    expect(spends()).toHaveLength(0)
    expect(order().status).toBe('on_hold')
    expect(order().metadata.itc_shortfall).toMatchObject({ taken: 0, available: 5, reason: 'short' })
  })

  it('a wallet that cannot be read holds the order instead of skipping the charge', async () => {
    open(530)
    db.state.intercept = ({ table, op }) =>
      table === 'user_wallets' && op === 'select' ? { code: '08006', message: 'connection lost' } : null

    await paid()

    expect(balance()).toBe(530)
    expect(order().status).toBe('on_hold')
    expect(order().metadata.itc_shortfall).toMatchObject({ taken: 0, reason: 'failed' })
  })

  it('a balance that keeps moving holds the order with nothing taken', async () => {
    open(530)
    inTheGap(() => setBalance(balance() + 1), () => true)

    await paid()

    expect(spends()).toHaveLength(0)
    expect(order().status).toBe('on_hold')
    expect(order().metadata.itc_shortfall).toMatchObject({ taken: 0, reason: 'moving' })
  })

  it('the webhook and the reconciler at once charge once: the claim lets one through', async () => {
    open(1500)

    const answers = await Promise.all([paid(), paid()])

    expect(answers.filter((answer) => answer.claimed)).toHaveLength(1)
    expect(balance()).toBe(1000)
    expect(spends()).toHaveLength(1)
  })

  it('an order with no ITC on it never touches the wallet', async () => {
    open(530)

    await applyPaidCheckoutOrder({
      id: 'pi_2',
      latest_charge: 'ch_2',
      amount: 2000,
      metadata: { orderId: ORDER, orderNumber: 'ITP-1', userId: USER, itcCreditAmount: '0', itcCreditUSD: '0' },
    } as any)

    expect(balance()).toBe(530)
    expect(order().status).toBe('processing')
  })
})
