// A paid image job that fails for good gives its ITC back, exactly once (task f6d2643f), and so does
// a paid Creator Studio picture (task b913e6d5).
//
// The real POST /create, the real POST /:id/variations, the real /api/studio steps, the real worker
// loop and the real admin retry route all run here, behind real auth with really signed tokens. Only
// Supabase, the image models and the file store are fakes. The fake keeps real rows, so every test
// reads the wallet the way a customer does: by what is left in it.
//
// The fake has NO unique index unless a test turns it on. itc_transactions_one_refund_per_debit is
// live on production (checked 2026-12-17), but single-refund has to hold without it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.OPENAI_API_KEY = 'test-openai-key'
delete process.env.PRINT_BRIDGE_TOKEN
delete process.env.WATCHTOWER_INTERNAL_SECRET

const model = vi.hoisted(() => ({
  normalize: vi.fn(),
  generate: vi.fn(),
  probe: vi.fn(),
  // Creator Studio: the design, the garment photos, the on-person photo.
  design: vi.fn(),
  mockup: vi.fn(),
  person: vi.fn(),
}))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any; filters: string[] }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // The partial unique index from 20261013120000_itc_refund_guard.sql, off by default.
    uniqueIndexLive: false,
    // Runs before each call lands. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
  }

  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  // 'input->>itc_charge_id' reads the way PostgREST does: text, or null when the key is missing.
  const read = (row: Row, path: string) => {
    const json = /^(\w+)->>(\w+)$/.exec(path)
    if (!json) return row[path] ?? null
    const value = row[json[1]]?.[json[2]]
    if (value === undefined || value === null) return null
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  }

  const query = (table: string) => {
    let op = 'select'
    let payload: any
    let readBack = false
    let sort: [string, boolean] | null = null
    let cap: number | null = null
    const filters: Array<(row: Row) => boolean> = []
    const described: string[] = []
    const rows = () => (state.tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((keep) => keep(row)))
    const keep = (name: string, test: (row: Row) => boolean) => {
      described.push(name)
      filters.push(test)
      return chain
    }

    const insertOne = (row: Row) => {
      const now = new Date().toISOString()
      const inserted = { id: `${table}-${++state.ids}`, created_at: now, updated_at: now, ...clone(row) }
      if (table === 'admin_settings' && rows().some((r) => r.key === inserted.key)) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
      const key = inserted.metadata?.refunded_transaction_id
      if (state.uniqueIndexLive && table === 'itc_transactions' && inserted.type === 'refund' && key) {
        const taken = rows().some((r) => r.type === 'refund' && r.metadata?.refunded_transaction_id === key)
        if (taken) throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
      rows().push(inserted)
      return inserted
    }

    const run = () => {
      const failure = state.intercept?.({ table, op, payload, filters: described })
      if (failure) return { data: null, error: failure }

      if (op === 'insert') {
        try {
          const added = (Array.isArray(payload) ? payload : [payload]).map(insertOne)
          return { data: readBack ? clone(added) : null, error: null }
        } catch (error) {
          return { data: null, error }
        }
      }
      if (op === 'upsert') {
        const existing = rows().find((row) => row.slug === payload.slug || (payload.key && row.key === payload.key))
        if (existing) Object.assign(existing, clone(payload))
        return { data: clone([existing ?? insertOne(payload)]), error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, clone(payload)))
        // PostgREST hands rows back only when asked to.
        return { data: readBack ? clone(hit) : null, error: null }
      }
      if (op === 'delete') {
        const hit = matching()
        state.tables[table] = rows().filter((row) => !hit.includes(row))
        return { data: readBack ? clone(hit) : null, error: null }
      }
      let found = matching()
      if (sort) {
        const [column, ascending] = sort
        const rank = (a: Row, b: Row) => (read(a, column) < read(b, column) ? -1 : read(a, column) > read(b, column) ? 1 : 0)
        found = [...found].sort((a, b) => rank(a, b) * (ascending ? 1 : -1))
      }
      if (cap !== null) found = found.slice(0, cap)
      return { data: clone(found), error: null }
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
      upsert: (value: unknown) => ((op = 'upsert'), (payload = value), chain),
      update: (value: unknown) => ((op = 'update'), (payload = value), chain),
      delete: () => ((op = 'delete'), chain),
      eq: (column: string, value: unknown) => {
        // SQL: x = NULL matches nothing, and a value compares as text across a JSON path.
        return keep(`eq:${column}`, (row) => read(row, column) !== null && String(read(row, column)) === String(value))
      },
      neq: (column: string, value: unknown) => keep(`neq:${column}`, (row) => read(row, column) !== value),
      in: (column: string, values: unknown[]) => keep(`in:${column}`, (row) => values.includes(read(row, column))),
      is: (column: string, value: unknown) => keep(`is:${column}`, (row) => read(row, column) === value),
      not: (column: string, operator: string, value: unknown) =>
        keep(`not:${column}`, (row) => (operator === 'is' ? read(row, column) !== value : true)),
      lt: (column: string, value: any) => keep(`lt:${column}`, (row) => read(row, column) !== null && read(row, column) < value),
      like: (column: string, pattern: string) =>
        keep(`like:${column}`, (row) => String(read(row, column)).startsWith(pattern.replace(/%$/, ''))),
      order: (column: string, options?: { ascending?: boolean }) => {
        sort = [column, options?.ascending !== false]
        return chain
      },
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

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (table: string) => db.query(table) } }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: (table: string) => db.query(table) }) }))
vi.mock('../services/ai-product.js', async (original) => ({
  ...(await original<any>()),
  normalizeProduct: model.normalize,
}))
vi.mock('../services/replicate.js', async (original) => ({
  ...(await original<any>()),
  probeReplicateCredit: model.probe,
}))
vi.mock('../services/image-flow/worker-helpers.js', async (original) => ({
  ...(await original<any>()),
  runImageFlowGenerate: model.generate,
  runImageFlowMultiGenerate: model.design,
  runImageFlowMockup: model.mockup,
}))
vi.mock('../services/mockup-qa.js', async (original) => ({
  ...(await original<any>()),
  verifyWithOneRetry: async (_design: string, url: string) => ({ url, check: { ok: true } }),
}))
vi.mock('../services/etsy-model-shots.js', async (original) => ({
  ...(await original<any>()),
  shootOneModelShot: model.person,
  designReferenceForProduct: async () => 'https://gcs.test/design.png',
}))
vi.mock('../services/step-flow/casting.js', async (original) => ({
  ...(await original<any>()),
  castForDesign: async () => ({ subjectId: 'goth', label: 'goth', audience: 'adult', reason: 'fits', source: 'mrs-imagine' }),
}))
vi.mock('../services/google-cloud-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadImageFromUrl: async (_url: string, path: string) => ({ publicUrl: `https://gcs.test/${path}`, path }),
}))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn(async () => true) }))

const { jose } = await import('../lib/jose.js')
const { processQueuedJobs } = await import('./ai-jobs-worker.js')
const { settleFailedPaidJobs, refundOwed } = await import('../services/itc-charge-refund.js')

const CUSTOMER = 'customer-1'
const START = 120
const CREATE_COST = 50
const VARIATION_COST = 25
// Creator Studio: one picture, and the set of photos that is charged once per build.
const PICTURE_COST = 15
const SET_COST = 75

const NORMALIZED = {
  title: 'Red Fox Tee',
  description: 'A red fox in a bow tie.',
  category_slug: 'shirts',
  category_name: 'Shirts',
  suggested_price_cents: 2500,
  tags: ['fox'],
  variants: [],
  image_prompt: 'a red fox in a bow tie',
}

// What Replicate's out-of-credit answer looks like by the time it reaches the worker.
const OUT_OF_CREDIT = 'replicate google/imagen-4-fast 402: {"title":"Insufficient credit","status":402}'
const RENDERED = { url: 'https://replicate.delivery/out.png', modelId: 'test/model' }

const app = express()
app.use(express.json())

let server: Server
let customerToken: string
let adminToken: string
// The credit pause reads the clock, so it only ever moves forward, across tests too.
let clock = Date.now()

const signToken = async (subject: string) => {
  const { SignJWT } = await jose()
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(`https://${new URL(SUPABASE_URL).host}/auth/v1`)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(new TextEncoder().encode(JWT_SECRET))
}

beforeAll(async () => {
  const { default: userProducts } = await import('../routes/user-products.js')
  const { default: adminProducts } = await import('../routes/admin/ai-products.js')
  const { default: studio } = await import('../routes/studio-flow.js')
  app.use('/api/user-products', userProducts)
  app.use('/api/admin/products/ai', adminProducts)
  app.use('/api/studio', studio)
  server = app.listen(0)
  customerToken = await signToken(CUSTOMER)
  adminToken = await signToken('admin-1')
}, 120_000)

afterAll(() => {
  server.close()
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  clock += 60 * 60_000
  vi.setSystemTime(clock)
  db.state.tables = {
    user_wallets: [{ id: 'wallet-1', user_id: CUSTOMER, itc_balance: START }],
    user_profiles: [
      { id: 'admin-1', role: 'admin' },
      { id: CUSTOMER, role: 'customer', metadata: { creator: { agreed_at: '2026-10-01T00:00:00Z' } } },
    ],
    imagination_pricing: [{ feature_key: 'generate', current_cost: PICTURE_COST }],
  }
  db.state.ids = 0
  db.state.intercept = null
  db.state.uniqueIndexLive = false
  model.normalize.mockReset()
  model.normalize.mockResolvedValue(NORMALIZED)
  model.generate.mockReset()
  model.generate.mockRejectedValue(new Error('the model fell over'))
  model.probe.mockReset()
  model.probe.mockResolvedValue({ outcome: 'ok', detail: 'test call accepted' })
  for (const render of [model.design, model.mockup, model.person]) render.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const later = (minutes: number) => {
  clock += minutes * 60_000
  vi.setSystemTime(clock)
}

const balance = () => db.state.tables.user_wallets[0].itc_balance
const ledger = () => db.state.tables.itc_transactions ?? []
const chargeRows = () => ledger().filter((row) => row.type === 'usage')
const refundRows = () => ledger().filter((row) => row.type === 'refund')
const jobs = () => (db.state.tables.ai_jobs ?? []).filter((job) => job.type === 'replicate_image')
const logged = () =>
  (console.error as any).mock.calls
    .map((call: unknown[]) => call.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '))
    .join(' | ')

const call = async (method: string, path: string, token: string, body?: unknown) => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}
const post = (path: string, token: string, body: unknown = {}) => call('POST', path, token, body)

const createDesign = async () => {
  const { status, body } = await post('/api/user-products/create', customerToken, { prompt: 'a red fox in a bow tie' })
  expect(status).toBe(200)
  return body.productId as string
}

// A design whose first image rendered, then three variations of it on one 25 ITC charge.
const createVariations = async () => {
  model.generate.mockResolvedValueOnce(RENDERED)
  const productId = await createDesign()
  await processQueuedJobs()
  const { status } = await post(`/api/user-products/${productId}/variations`, customerToken)
  expect(status).toBe(200)
  expect(balance()).toBe(START - CREATE_COST - VARIATION_COST)
  return { productId, variations: jobs().filter((job) => job.input.is_variation) }
}

const retryJob = async (jobId: string) => {
  const { status } = await post(`/api/admin/products/ai/jobs/${jobId}/retry`, adminToken)
  expect(status).toBe(200)
}

const settle = () => settleFailedPaidJobs({ from: (table: string) => db.query(table) })

// Finish one variation job the way the worker would have, without running the model.
const finish = (job: Record<string, any>, status: string) => {
  const row = db.state.tables.ai_jobs.find((r) => r.id === job.id)!
  row.status = status
}

const failOn = (table: string, op: string, error: unknown = { message: 'the database said no' }) => {
  db.state.intercept = (call) => (call.table === table && call.op === op ? error : undefined)
}

describe('POST /create and POST /variations carry the charge onto the job', () => {
  it('stamps the ledger id of the 50 ITC charge on the image job', async () => {
    await createDesign()

    expect(chargeRows()).toHaveLength(1)
    expect(jobs()).toHaveLength(1)
    expect(jobs()[0].input.itc_charge_id).toBe(chargeRows()[0].id)
    expect(jobs()[0].input.itc_charge_jobs).toBe(1)
  })

  it('stamps all three variation jobs with the one 25 ITC charge', async () => {
    const { variations } = await createVariations()

    const charge = chargeRows().find((row) => row.reference === 'design_variation')!
    expect(charge.amount).toBe(-VARIATION_COST)
    expect(variations).toHaveLength(3)
    for (const job of variations) {
      expect(job.input.itc_charge_id).toBe(charge.id)
      expect(job.input.itc_charge_jobs).toBe(3)
    }
  })
})

describe('a /create job that fails in the worker', () => {
  it('leaves the wallet where it started', async () => {
    await createDesign()
    expect(balance()).toBe(START - CREATE_COST)

    await processQueuedJobs()

    expect(jobs()[0].status).toBe('failed')
    expect(balance()).toBe(START)
    expect(chargeRows()).toHaveLength(1)
    expect(refundRows()).toHaveLength(1)
    expect(ledger().reduce((sum, row) => sum + row.amount, 0)).toBe(0)
  })

  it('writes the same refund row the route writes', async () => {
    await createDesign()
    await processQueuedJobs()
    const fromWorker = refundRows()[0]
    const chargeId = chargeRows()[0].id

    expect(fromWorker).toMatchObject({
      user_id: CUSTOMER,
      type: 'refund',
      amount: CREATE_COST,
      balance_after: START,
      reference: 'design_generation_refund',
    })
    expect(fromWorker.metadata.refunded_transaction_id).toBe(chargeId)

    // Then the route's own row, from the failure it handles: a job that never queued.
    db.state.tables = { user_wallets: [{ id: 'wallet-1', user_id: CUSTOMER, itc_balance: START }] }
    failOn('ai_jobs', 'insert')
    await post('/api/user-products/create', customerToken, { prompt: 'a red fox in a bow tie' })
    const fromRoute = refundRows()[0]

    const shape = ({ id: _id, created_at: _c, updated_at: _u, metadata, ...row }: Record<string, any>) => ({
      ...row,
      metadata: { ...metadata, refunded_transaction_id: 'the charge' },
    })
    expect(shape(fromWorker)).toEqual(shape(fromRoute))
  })

  it('adds to the live balance, so a spend made while the job ran stays spent', async () => {
    await createDesign()
    model.generate.mockImplementation(async () => {
      db.state.tables.user_wallets[0].itc_balance -= 30
      throw new Error('the model fell over')
    })

    await processQueuedJobs()

    expect(balance()).toBe(START - 30)
    expect(refundRows()[0].balance_after).toBe(START - 30)
  })

  it('keeps the charge when the job succeeds', async () => {
    model.generate.mockResolvedValue(RENDERED)
    await createDesign()

    await processQueuedJobs()

    expect(jobs()[0].status).toBe('succeeded')
    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
  })

  it('pays for a job marked failed outside the worker too', async () => {
    await createDesign()
    // The /:id/status poll and the replicate callback both write this row without the worker.
    Object.assign(jobs()[0], { status: 'failed', error: 'Prediction failed' })

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('stops looking at a job once its charge is settled', async () => {
    await createDesign()
    await processQueuedJobs()
    const reads: string[] = []
    db.state.intercept = (call) => {
      if (call.table === 'itc_transactions') reads.push(call.op)
      return undefined
    }

    await settle()

    expect(reads).toEqual([])
  })
})

describe('jobs that must never pay', () => {
  const failedJob = (input: Record<string, any>) => {
    db.state.tables.ai_jobs = [{ id: 'job-x', product_id: 'product-x', type: 'replicate_image', status: 'failed', input }]
  }

  it('pays nothing for a job that carries no charge', async () => {
    failedJob({ prompt: 'an admin build, or a job from before this shipped' })

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
  })

  it('leaves a creator studio job to its own refund', async () => {
    failedJob({ prompt: 'a studio job', itcCharged: 40 })

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
  })

  it('pays nothing for a failed mockup, whatever its input carries', async () => {
    // The design rendered, so nothing but the job type stands between this mockup and a refund.
    model.generate.mockResolvedValue(RENDERED)
    await createDesign()
    await processQueuedJobs()
    expect(jobs()[0].status).toBe('succeeded')
    const { itc_charge_id, itc_charge_jobs } = jobs()[0].input
    db.state.tables.ai_jobs.push({
      id: 'mockup-1',
      product_id: jobs()[0].product_id,
      type: 'replicate_mockup',
      status: 'failed',
      input: { template: 'flat_lay', itc_charge_id, itc_charge_jobs },
    })

    await settle()

    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
  })

  it('pays nothing when the id on the job is not a design charge', async () => {
    db.state.tables.itc_transactions = [
      { id: 'order-payment', user_id: CUSTOMER, type: 'usage', amount: -500, reference: 'order_payment', metadata: {} },
    ]
    failedJob({ prompt: 'x', itc_charge_id: 'order-payment', itc_charge_jobs: 1 })

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
    expect(logged()).toContain('order-payment')
  })

  it('pays nothing when the id on the job points at no ledger row', async () => {
    failedJob({ prompt: 'x', itc_charge_id: 'no-such-row', itc_charge_jobs: 1 })

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
  })

  it('pays the ledger amount to the ledger user, whatever the job says', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    jobs()[0].input.itc_charge_jobs = 0.001
    jobs()[0].input.user_id = 'someone-else'

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()[0]).toMatchObject({ user_id: CUSTOMER, amount: CREATE_COST })
  })
})

describe('a job retried after it failed', () => {
  it('pays once and refunds once when it fails again', async () => {
    await createDesign()
    await processQueuedJobs()
    expect(balance()).toBe(START)

    await retryJob(jobs()[0].id)
    expect(jobs()[0].status).toBe('queued')
    await processQueuedJobs()

    expect(jobs()[0].status).toBe('failed')
    expect(balance()).toBe(START)
    expect(chargeRows()).toHaveLength(1)
    expect(refundRows()).toHaveLength(1)
  })

  it('pays once and refunds once across many retries', async () => {
    await createDesign()
    await processQueuedJobs()

    for (let round = 0; round < 3; round++) {
      await retryJob(jobs()[0].id)
      await processQueuedJobs()
      await processQueuedJobs()
    }

    expect(balance()).toBe(START)
    expect(chargeRows()).toHaveLength(1)
    expect(refundRows()).toHaveLength(1)
  })

  it('does not refund again, or charge again, when the retry succeeds', async () => {
    await createDesign()
    await processQueuedJobs()

    model.generate.mockResolvedValue(RENDERED)
    await retryJob(jobs()[0].id)
    await processQueuedJobs()

    expect(jobs()[0].status).toBe('succeeded')
    expect(balance()).toBe(START)
    expect(chargeRows()).toHaveLength(1)
    expect(refundRows()).toHaveLength(1)
  })

  it('refunds nothing when it is retried before the refund lands and then succeeds', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })

    model.generate.mockResolvedValue(RENDERED)
    await retryJob(jobs()[0].id)
    await processQueuedJobs()

    expect(jobs()[0].status).toBe('succeeded')
    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
  })
})

describe('no double refund, with or without the unique index', () => {
  it.each([
    ['missing', false],
    ['live', true],
  ])('two sweeps racing the same charge pay once (index %s)', async (_name, live) => {
    db.state.uniqueIndexLive = live
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })

    await Promise.all([settle(), settle(), settle()])

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('holds with the latch alone when the settled mark on the job is gone', async () => {
    await createDesign()
    await processQueuedJobs()
    delete jobs()[0].input.itc_charge_settled
    db.state.tables.itc_transactions = chargeRows()

    await settle()
    later(11)
    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
    expect(logged()).toContain(chargeRows()[0].id)
  })

  it('leaves the job open when the worker holding the latch lets go to try again', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    // The holder's wallet read blips, so it lets go. The worker it beat must not close the job.
    let blips = 1
    db.state.intercept = (call) => {
      if (call.table !== 'user_wallets' || call.op !== 'select' || blips === 0) return undefined
      blips--
      return { message: 'the database said no' }
    }

    await Promise.all([settle(), settle()])
    expect(balance()).toBe(START - CREATE_COST)
    expect(jobs()[0].input.itc_charge_settled).toBeUndefined()

    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('waits on a latch that a live worker is holding', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    chargeRows()[0].metadata.refund_claim = { at: new Date().toISOString(), job_id: 'another-worker' }

    await settle()

    expect(balance()).toBe(START - CREATE_COST)
    expect(jobs()[0].input.itc_charge_settled).toBeUndefined()
    expect(logged()).toBe('')
  })

  it('gives up on a latch left by a worker that died, and says so', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    chargeRows()[0].metadata.refund_claim = { at: new Date().toISOString(), job_id: 'a-dead-worker' }

    later(11)
    await settle()

    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
    expect(jobs()[0].input.itc_charge_settled.outcome).toBe('latched_elsewhere')
    expect(logged()).toContain('ITC REFUND FAILED')
  })

  it('holds with the ledger alone when a refund was written without the latch', async () => {
    await createDesign()
    const charge = chargeRows()[0]
    Object.assign(jobs()[0], { status: 'failed' })
    // The route's own refund, or a hand backfill: a keyed row, no latch on the charge.
    db.state.tables.itc_transactions.push({
      id: 'hand-refund',
      user_id: CUSTOMER,
      type: 'refund',
      amount: CREATE_COST,
      reference: 'design_generation_refund',
      metadata: { refunded_transaction_id: charge.id },
    })

    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(START - CREATE_COST)
  })

  it('leaves the charge row reading the same money after the latch', async () => {
    await createDesign()
    const before = { ...chargeRows()[0] }

    await processQueuedJobs()

    const after = chargeRows()[0]
    expect(after).toMatchObject({ id: before.id, amount: before.amount, balance_after: before.balance_after, reference: before.reference })
    expect(after.metadata).toMatchObject(before.metadata)
    expect(after.metadata.refund_claim).toBeTruthy()
  })
})

describe("a job in status 'blocked' during a credit pause", () => {
  const pause = async () => {
    model.generate.mockRejectedValue(new Error(OUT_OF_CREDIT))
    await createDesign()
    await processQueuedJobs()
    expect(jobs()[0].status).toBe('blocked')
  }

  const creditBack = () => {
    model.probe.mockResolvedValue({ outcome: 'ok', detail: 'test call accepted' })
    later(6)
  }

  it('writes no refund row and leaves the wallet charged', async () => {
    await pause()

    await processQueuedJobs()
    await settle()

    expect(jobs()[0].status).toBe('blocked')
    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
    expect(chargeRows()[0].metadata.refund_claim).toBeUndefined()
    expect(jobs()[0].input.itc_charge_settled).toBeUndefined()
  })

  it('never refunds when the held job runs and renders', async () => {
    await pause()
    model.generate.mockResolvedValue(RENDERED)

    creditBack()
    await processQueuedJobs()

    expect(jobs()[0].status).toBe('succeeded')
    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(0)
  })

  it('refunds once when the held job runs and then really fails', async () => {
    await pause()
    model.generate.mockRejectedValue(new Error('the model fell over'))

    creditBack()
    await processQueuedJobs()
    await processQueuedJobs()

    expect(jobs()[0].status).toBe('failed')
    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })
})

describe('/variations: three jobs on one 25 ITC charge', () => {
  const afterVariations = START - CREATE_COST - VARIATION_COST

  it.each([
    ['one failed', ['failed', 'succeeded', 'succeeded'], 8],
    ['two failed', ['failed', 'failed', 'succeeded'], 17],
    ['all failed', ['failed', 'failed', 'failed'], 25],
  ])('%s: pays the failed share in one row', async (_name, outcomes, owed) => {
    const { variations } = await createVariations()
    variations.forEach((job, i) => finish(job, outcomes[i]))

    await settle()

    expect(balance()).toBe(afterVariations + owed)
    expect(refundRows()).toHaveLength(1)
    const charge = chargeRows().find((row) => row.reference === 'design_variation')!
    expect(refundRows()[0]).toMatchObject({
      type: 'refund',
      amount: owed,
      reference: 'design_variation_refund',
      balance_after: afterVariations + owed,
    })
    expect(refundRows()[0].metadata.refunded_transaction_id).toBe(charge.id)
  })

  it('pays nothing when all three render', async () => {
    const { variations } = await createVariations()
    variations.forEach((job) => finish(job, 'succeeded'))

    await settle()

    expect(balance()).toBe(afterVariations)
    expect(refundRows()).toHaveLength(0)
  })

  it('leaves the wallet where it started the charge when all three fail in the real worker', async () => {
    await createVariations()

    await processQueuedJobs()

    expect(jobs().filter((job) => job.input.is_variation).map((job) => job.status)).toEqual(['failed', 'failed', 'failed'])
    expect(balance()).toBe(START - CREATE_COST)
    expect(refundRows()).toHaveLength(1)
  })

  it('waits for the last job, even when the last job is a success', async () => {
    const { variations } = await createVariations()
    finish(variations[0], 'failed')
    finish(variations[1], 'failed')

    await settle()
    expect(refundRows()).toHaveLength(0)
    expect(balance()).toBe(afterVariations)

    finish(variations[2], 'succeeded')
    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(afterVariations + 17)
  })

  it('holds the whole charge while one job is blocked', async () => {
    const { variations } = await createVariations()
    finish(variations[0], 'failed')
    finish(variations[1], 'succeeded')
    finish(variations[2], 'blocked')

    await settle()

    expect(refundRows()).toHaveLength(0)
    expect(balance()).toBe(afterVariations)
    expect(chargeRows().find((row) => row.reference === 'design_variation')!.metadata.refund_claim).toBeUndefined()

    finish(variations[2], 'failed')
    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(afterVariations + 17)
  })

  it('never pays a second share when a failed job is retried and fails again', async () => {
    const { variations } = await createVariations()
    finish(variations[0], 'failed')
    finish(variations[1], 'succeeded')
    finish(variations[2], 'succeeded')
    await settle()
    expect(balance()).toBe(afterVariations + 8)

    await retryJob(variations[0].id)
    await processQueuedJobs()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(afterVariations + 8)
  })

  it('never lets a second failure on a settled charge top the refund up', async () => {
    const { variations } = await createVariations()
    finish(variations[0], 'failed')
    finish(variations[1], 'succeeded')
    finish(variations[2], 'succeeded')
    await settle()

    finish(variations[1], 'failed')
    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(afterVariations + 8)
  })

  it('does not treat the first design job on the same product as part of the charge', async () => {
    const { variations } = await createVariations()
    variations.forEach((job) => finish(job, 'succeeded'))
    const first = jobs().find((job) => !job.input.is_variation)!
    Object.assign(first, { status: 'failed' })

    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(refundRows()[0]).toMatchObject({ amount: CREATE_COST, reference: 'design_generation_refund' })
  })

  it('splits any charge so the shares add up and never pass it', () => {
    expect([0, 1, 2, 3].map((failed) => refundOwed(25, failed, 3))).toEqual([0, 8, 17, 25])
    expect(refundOwed(50, 1, 1)).toBe(50)
    expect(refundOwed(25, 9, 3)).toBe(25)
    expect(refundOwed(25, 1, 0)).toBe(25)
  })
})

describe('a refund that cannot finish', () => {
  it('releases the latch and pays on the next tick when the balance keeps moving', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    let moves = 3
    db.state.intercept = (call) => {
      if (call.table === 'user_wallets' && call.op === 'update' && moves > 0) {
        moves--
        db.state.tables.user_wallets[0].itc_balance += 1
      }
      return undefined
    }

    await settle()
    expect(refundRows()).toHaveLength(0)
    expect(chargeRows()[0].metadata.refund_claim).toBeUndefined()

    await settle()

    expect(refundRows()).toHaveLength(1)
    expect(balance()).toBe(START + 3)
  })

  it('releases the latch and pays on the next tick when the wallet read fails', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    failOn('user_wallets', 'select')

    await settle()
    expect(refundRows()).toHaveLength(0)
    expect(balance()).toBe(START - CREATE_COST)
    expect(logged()).toContain('ITC REFUND FAILED')

    db.state.intercept = null
    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('never pays again after a wallet write that may have landed', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    db.state.intercept = (call) => {
      if (call.table !== 'user_wallets' || call.op !== 'update') return undefined
      // The write lands, then the answer is lost.
      db.state.tables.user_wallets[0].itc_balance += CREATE_COST
      return { message: 'fetch failed' }
    }

    await settle()
    db.state.intercept = null
    await settle()
    await settle()

    expect(balance()).toBe(START)
    expect(logged()).toContain('ITC REFUND FAILED')
    expect(chargeRows()[0].metadata.refund_claim).toBeTruthy()
  })

  it('never pays again when the credit lands and the ledger row does not', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    db.state.intercept = (call) =>
      call.table === 'itc_transactions' && call.op === 'insert' ? { message: 'the database said no' } : undefined

    await settle()
    db.state.intercept = null
    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(0)
    expect(logged()).toContain('ledger row failed')
  })

  it('writes nothing when the latch itself cannot be taken, and pays on the next tick', async () => {
    await createDesign()
    Object.assign(jobs()[0], { status: 'failed' })
    failOn('itc_transactions', 'update')

    await settle()
    expect(balance()).toBe(START - CREATE_COST)

    db.state.intercept = null
    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('pays one charge when another on the same tick blows up', async () => {
    await createDesign()
    await createDesign()
    jobs().forEach((job) => Object.assign(job, { status: 'failed' }))
    let blownUp = false
    db.state.intercept = (call) => {
      if (blownUp || call.table !== 'ai_jobs' || call.op !== 'select' || !call.filters.includes('eq:product_id')) return undefined
      blownUp = true
      return { message: 'the database said no' }
    }

    await settle()
    expect(refundRows()).toHaveLength(1)

    await settle()
    expect(refundRows()).toHaveLength(2)
    expect(balance()).toBe(START)
  })

  it('does not stop the worker when the sweep cannot read the queue', async () => {
    await createDesign()
    db.state.intercept = (call) =>
      call.table === 'ai_jobs' && call.op === 'select' && call.filters.includes('not:input->>itc_charge_id')
        ? { message: 'the database said no' }
        : undefined

    await expect(processQueuedJobs()).resolves.toBeUndefined()

    expect(jobs()[0].status).toBe('failed')
    expect(logged()).toContain('refund sweep')

    db.state.intercept = null
    await processQueuedJobs()

    expect(balance()).toBe(START)
  })
})

// ---------------------------------------------------------------------------
// Creator Studio (task b913e6d5). A step charges, answers 200, and the picture fails afterwards in
// this same process. The worker tick is what pays it back.
// ---------------------------------------------------------------------------

const BUILD = 'build-1'
const BOOM = new Error('the model fell over')

const studioJobs = () => (db.state.tables.ai_jobs ?? []).filter((job) => job.input?.stepKey || job.type === 'replicate_image_v2')
const jobFor = (key: string) => studioJobs().filter((job) => job.input?.stepKey === key).at(-1)!
const studioCharges = () => ledger().filter((row) => row.type === 'debit')
const build = () => db.state.tables.products.find((row) => row.id === BUILD)!
const shotsOf = () => build().metadata.step_flow.shots
const step = (path: string, body: unknown = {}) => post(`/api/studio/${BUILD}/step/${path}`, customerToken, body)

// The garment photos render through one function, so a test names the cards it wants to fail.
const photos = ({ fail = [] as string[] } = {}) => {
  const failing = (key: string) => fail.includes(key) || fail.includes('all')
  model.mockup.mockImplementation(async ({ template, shirtColor }: Record<string, string>) => {
    const key = shirtColor !== 'black' ? `color:${shirtColor}` : template === 'hanger' ? 'hanger' : 'product'
    if (failing(key)) throw BOOM
    return RENDERED
  })
  model.person.mockImplementation(async () => {
    if (failing('model')) throw BOOM
    return { url: 'https://gcs.test/person.png', check: { ok: true }, modelId: 'test/person' }
  })
}

// Renders are fire-and-forget, so wait for every studio job to reach an end.
const rendered = async () => {
  for (let i = 0; i < 400; i++) {
    const open = studioJobs().filter((job) => job.status === 'running' || job.status === 'queued')
    if (studioJobs().length > 0 && open.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`still rendering: ${JSON.stringify(studioJobs().map((job) => [job.input.stepKey, job.status]))}`)
}

// What the studio page does every 3 seconds. It is also what turns a failed photo's card to failed.
const look = (productId = BUILD) => call('GET', `/api/studio/${productId}/step`, customerToken)

const tick = async () => {
  await rendered()
  await processQueuedJobs()
}

const seedBuild = (over: { extras?: string[]; billing?: unknown; shots?: Record<string, unknown> } = {}) => {
  db.state.tables.products = [
    {
      id: BUILD,
      name: 'Red Fox Tee',
      slug: 'red-fox-tee',
      status: 'draft',
      category: 'shirts',
      created_by_user_id: CUSTOMER,
      metadata: {
        step_flow: {
          version: 1,
          idea: 'a red fox',
          brief: { title: 'Red Fox' },
          garment: 'tshirt',
          colors: { primary: 'black', extras: over.extras ?? [] },
          shots: over.shots ?? {},
          approvals: { design: 'yes', garments: 'yes' },
        },
        ...(over.billing ? { studio_billing: over.billing } : {}),
      },
    },
  ]
  db.state.tables.product_assets = [
    { id: 'source-1', product_id: BUILD, kind: 'source', asset_role: 'design', url: 'https://gcs.test/design.png' },
    { id: 'nobg-1', product_id: BUILD, kind: 'nobg', asset_role: 'nobg_front', url: 'https://gcs.test/nobg.png' },
  ]
}

const addColor = (color: string) => {
  build().metadata.step_flow.colors.extras = [color]
}

const refundFor = (charge: Record<string, any>) =>
  refundRows().filter((row) => row.metadata.refunded_transaction_id === charge.id)

const DESIGN_REQUEST = {
  prompt: 'a red fox',
  forceSingleModel: true,
  modelId: 'test/model',
  stepFlow: { idea: 'a red fox', brief: { title: 'Red Fox', designPrompt: 'a red fox', background: 'white' } },
}

const STEPS: Array<[string, { reference: string; cost: number; fire: () => Promise<{ status: number }> }]> = [
  [
    'generate',
    {
      reference: 'studio_flow_generate',
      cost: PICTURE_COST,
      fire: () => post('/api/studio/step/create', customerToken, DESIGN_REQUEST),
    },
  ],
  ['shots', { reference: 'studio_flow_shots', cost: SET_COST, fire: () => step('shots') }],
  ['model shot', { reference: 'studio_flow_model_shot', cost: PICTURE_COST, fire: () => step('shots/model') }],
  ['redo', { reference: 'studio_flow_redo_shot', cost: PICTURE_COST, fire: () => step('shots/hanger/redo') }],
]

describe.each(STEPS)('Creator Studio %s: the picture fails after the step answered', (_name, { reference, cost, fire }) => {
  beforeEach(() => {
    seedBuild()
    photos({ fail: ['all'] })
    model.design.mockRejectedValue(BOOM)
  })

  const charged = async () => {
    const { status } = await fire()
    expect(status).toBe(200)
    expect(balance()).toBe(START - cost)
    expect(studioCharges()).toHaveLength(1)
    return studioCharges()[0]
  }

  it('leaves the wallet where it started, with one refund row naming the charge', async () => {
    const charge = await charged()
    expect(charge).toMatchObject({ amount: -cost, reference: `imagination_station:${reference}` })

    await tick()

    expect(studioJobs().every((job) => job.status === 'failed')).toBe(true)
    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
    expect(refundRows()[0]).toMatchObject({
      user_id: CUSTOMER,
      type: 'refund',
      amount: cost,
      balance_after: START,
      reference: `imagination_station_refund:${reference}_failed`,
    })
    expect(refundRows()[0].metadata.refunded_transaction_id).toBe(charge.id)
    expect(ledger().reduce((sum, row) => sum + row.amount, 0)).toBe(0)
  })

  it('pays once when the tick runs again and again', async () => {
    await charged()

    await tick()
    await processQueuedJobs()
    later(20)
    await processQueuedJobs()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it.each([
    ['missing', false],
    ['live', true],
  ])('pays once when ticks race (index %s)', async (_index, live) => {
    db.state.uniqueIndexLive = live
    await charged()
    await rendered()

    await Promise.all([settle(), settle(), settle()])
    await settle()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('keeps a spend made while the picture was rendering', async () => {
    let spent = false
    const spendThenFail = async () => {
      if (!spent) db.state.tables.user_wallets[0].itc_balance -= 7
      spent = true
      throw BOOM
    }
    for (const render of [model.design, model.mockup, model.person]) render.mockImplementation(spendThenFail)
    // The render can spend before the step has even answered, so no balance is read in between.
    expect((await fire()).status).toBe(200)

    await tick()

    expect(spent).toBe(true)
    expect(balance()).toBe(START - 7)
    expect(refundRows()).toHaveLength(1)
    expect(refundRows()[0]).toMatchObject({ amount: cost, balance_after: START - 7 })
  })

  it('keeps the charge when the picture lands', async () => {
    photos()
    model.design.mockResolvedValue([{ status: 'succeeded', url: RENDERED.url, modelId: 'test/model', modelLabel: 'test' }])
    await charged()

    await tick()

    expect(studioJobs().every((job) => job.status === 'succeeded')).toBe(true)
    expect(balance()).toBe(START - cost)
    expect(refundRows()).toHaveLength(0)
  })

  it('tells the studio page the ITC came back', async () => {
    await charged()
    await tick()
    const productId = studioJobs()[0].product_id

    const { body } = await look(productId)

    const failed = body.jobs.filter((job: any) => job.status === 'failed')
    expect(failed.length).toBeGreaterThan(0)
    for (const job of failed) expect(job.input.itc_charge_settled.outcome).toBe('refunded')
  })
})

describe('Creator Studio photo set: one 75 ITC charge, several pictures', () => {
  it.each([
    ['one of three fails', [], ['model'], 25],
    ['two of three fail', [], ['product', 'model'], 50],
    ['one of four fails', ['white'], ['color:white'], 19],
  ])('%s: pays the failed share in one row', async (_name, extras, fail, owed) => {
    seedBuild({ extras })
    photos({ fail })
    expect((await step('shots')).status).toBe(200)

    await tick()

    expect(balance()).toBe(START - SET_COST + owed)
    expect(refundRows()).toHaveLength(1)
    expect(refundRows()[0].amount).toBe(owed)
    expect(refundFor(studioCharges()[0])).toHaveLength(1)
  })

  it('holds the whole charge while one picture is still rendering', async () => {
    seedBuild()
    photos({ fail: ['product', 'hanger'] })
    let finish!: () => void
    model.person.mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve({ url: 'https://gcs.test/person.png', check: { ok: true } })))
    )
    await step('shots')
    await vi.waitFor(() => expect(jobFor('hanger').status).toBe('failed'))
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))

    await processQueuedJobs()
    expect(refundRows()).toHaveLength(0)

    finish()
    await tick()
    expect(balance()).toBe(START - SET_COST + 50)
    expect(refundRows()).toHaveLength(1)
  })

  it('keeps the photo cards when it records that the set is paid for', async () => {
    seedBuild()
    photos()
    await step('shots')
    await rendered()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(build().metadata.studio_billing.shots).toBeTruthy()
    expect(Object.keys(shotsOf()).sort()).toEqual(['details', 'hanger', 'model', 'product'])
  })
})

// The set is charged once per build, so shooting a failed picture again through it used to be free.
// Paid back AND free would be both, so a failed paid picture is a new buy, at what a redo costs.
describe('Creator Studio: never a refund and a free picture', () => {
  const RESHOOT = 3 * PICTURE_COST

  const failSet = async () => {
    photos({ fail: ['all'] })
    expect((await step('shots')).status).toBe(200)
    await rendered()
    await vi.waitFor(() => expect(build().metadata.studio_billing?.shots).toBeTruthy())
    await look()
  }

  it('charges to shoot a refunded set again, and the new pictures are kept', async () => {
    seedBuild()
    await failSet()
    await processQueuedJobs()
    expect(balance()).toBe(START)

    photos()
    expect((await step('shots')).status).toBe(200)
    await tick()

    expect(studioJobs().filter((job) => job.status === 'succeeded')).toHaveLength(3)
    expect(balance()).toBe(START - RESHOOT)
    expect(refundRows()).toHaveLength(1)
  })

  it('is the same when it is shot again before the refund lands', async () => {
    seedBuild()
    await failSet()
    expect(balance()).toBe(START - SET_COST)

    photos()
    expect((await step('shots')).status).toBe(200)
    await tick()

    expect(studioJobs().filter((job) => job.status === 'succeeded')).toHaveLength(3)
    expect(balance()).toBe(START - RESHOOT)
    expect(refundRows()).toHaveLength(1)
    expect(refundFor(studioCharges()[0])).toHaveLength(1)
  })

  it('pays the second charge back too when the pictures fail again', async () => {
    seedBuild()
    await failSet()
    await processQueuedJobs()

    expect((await step('shots')).status).toBe(200)
    await tick()

    expect(balance()).toBe(START)
    expect(studioCharges()).toHaveLength(2)
    for (const charge of studioCharges()) expect(refundFor(charge)).toHaveLength(1)
  })

  it('charges only for the picture that failed, not for the ones that landed', async () => {
    seedBuild()
    photos({ fail: ['hanger'] })
    await step('shots')
    await tick()
    expect(balance()).toBe(START - SET_COST + 25)
    await look()

    photos()
    expect((await step('shots')).status).toBe(200)
    await tick()
    await look()

    expect(studioCharges().map((row) => row.amount)).toEqual([-SET_COST, -PICTURE_COST])
    expect(jobFor('hanger').status).toBe('succeeded')
    expect(shotsOf().hanger.status).toBe('done')
    expect(refundRows()).toHaveLength(1)
  })

  it('keeps a color added later free while the set it belongs to is paid for', async () => {
    seedBuild()
    photos()
    await step('shots')
    await tick()
    addColor('white')
    photos({ fail: ['color:white'] })

    expect((await step('shots', { keys: ['color:white'] })).status).toBe(200)
    await tick()

    expect(jobFor('color:white').status).toBe('failed')
    expect(balance()).toBe(START - SET_COST)
    expect(refundRows()).toHaveLength(0)
  })

  it('charges for a color added after the whole set was paid back', async () => {
    seedBuild()
    await failSet()
    await processQueuedJobs()
    expect(balance()).toBe(START)
    addColor('white')
    photos()

    expect((await step('shots', { keys: ['color:white'] })).status).toBe(200)
    await tick()

    expect(jobFor('color:white').status).toBe('succeeded')
    expect(balance()).toBe(START - PICTURE_COST)
  })

  it('never charges more than a whole set to shoot one again', async () => {
    db.state.tables.user_wallets[0].itc_balance = 500
    seedBuild({ extras: ['white', 'red', 'navy', 'royal-blue'] })
    await failSet()
    await processQueuedJobs()
    expect(balance()).toBe(500)

    photos()
    expect((await step('shots')).status).toBe(200)

    expect(studioCharges().at(-1)!.amount).toBe(-SET_COST)
  })

  it('does not start a picture again while it is still rendering', async () => {
    seedBuild()
    photos()
    let fail!: () => void
    model.person.mockImplementation(() => new Promise((_resolve, reject) => (fail = () => reject(BOOM))))
    await step('shots')
    await vi.waitFor(() => expect(build().metadata.studio_billing?.shots).toBeTruthy())
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'))

    const again = await step('shots', { keys: ['model'] })
    expect(again.status).toBe(200)
    expect(again.body.jobs).toEqual([])

    fail()
    await tick()
    expect(studioJobs().filter((job) => job.input.stepKey === 'model')).toHaveLength(1)
    expect(balance()).toBe(START - SET_COST + 25)
  })

  it('leaves a build paid for before this shipped as it was: free to shoot again, no refund', async () => {
    seedBuild({ billing: { shots: '2026-11-22T04:31:15Z' }, shots: { product: { status: 'failed', approved: false, jobId: 'old-job' } } })
    db.state.tables.ai_jobs = [
      { id: 'old-job', product_id: BUILD, type: 'replicate_mockup_v2', status: 'failed', created_at: '2026-11-22T04:31:15Z', input: { stepKey: 'product' } },
    ]
    photos()

    expect((await step('shots', { keys: ['product'] })).status).toBe(200)
    await tick()

    expect(balance()).toBe(START)
    expect(ledger()).toHaveLength(0)
  })

  it('does not queue what it cannot charge for', async () => {
    seedBuild()
    await failSet()
    await processQueuedJobs()
    db.state.tables.user_wallets[0].itc_balance = PICTURE_COST
    const before = studioJobs().length

    expect((await step('shots')).status).toBe(402)

    expect(studioJobs()).toHaveLength(before)
    expect(balance()).toBe(PICTURE_COST)
  })
})

describe('Creator Studio: a paid step that bought nothing', () => {
  it('gives the charge back by name when the step answers an error', async () => {
    seedBuild()
    photos()
    failOn('ai_jobs', 'insert')

    expect((await step('shots')).status).toBe(500)
    await vi.waitFor(() => expect(refundRows()).toHaveLength(1))

    expect(balance()).toBe(START)
    expect(refundFor(studioCharges()[0])).toHaveLength(1)
  })

  it('does not pay again for a picture that failed before the step gave up', async () => {
    seedBuild()
    photos({ fail: ['all'] })
    let inserts = 0
    db.state.intercept = (c) => (c.table === 'ai_jobs' && c.op === 'insert' && ++inserts === 2 ? { message: 'the database said no' } : undefined)

    expect((await step('shots')).status).toBe(500)
    await vi.waitFor(() => expect(balance()).toBe(START))
    await tick()
    later(20)
    await processQueuedJobs()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('gives the charge back when the design job never got a row', async () => {
    failOn('ai_jobs', 'insert')

    const { status } = await STEPS[0][1].fire()

    expect(status).toBe(500)
    await vi.waitFor(() => expect(balance()).toBe(START))
    expect(refundRows()).toHaveLength(1)
  })

  it('charges nothing when there is nothing left to shoot', async () => {
    const done = { status: 'done', approved: true, assetId: 'a', url: 'https://gcs.test/a.png' }
    seedBuild({ shots: { product: done, hanger: done, model: done, details: done } })
    photos()

    expect((await step('shots')).body.jobs).toEqual([])

    expect(balance()).toBe(START)
    expect(ledger()).toHaveLength(0)
    expect(build().metadata.studio_billing).toBeUndefined()
  })

  it('pays before a discarded draft takes its jobs with it', async () => {
    model.design.mockRejectedValue(BOOM)
    await STEPS[0][1].fire()
    await rendered()
    const productId = studioJobs()[0].product_id

    const { status } = await call('DELETE', `/api/studio/${productId}/step/draft`, customerToken)

    expect(status).toBe(200)
    expect(studioJobs()).toHaveLength(0)
    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })

  it('keeps the draft when that refund could not be paid', async () => {
    model.design.mockRejectedValue(BOOM)
    await STEPS[0][1].fire()
    await rendered()
    const productId = studioJobs()[0].product_id
    failOn('user_wallets', 'select')

    expect((await call('DELETE', `/api/studio/${productId}/step/draft`, customerToken)).status).toBe(500)
    db.state.intercept = null
    await processQueuedJobs()

    expect(balance()).toBe(START)
    expect(refundRows()).toHaveLength(1)
  })
})

describe('Creator Studio: the shop itself is never charged or refunded', () => {
  const asAdmin = (path: string, body: unknown = {}) => post(`/api/admin/products/ai/${BUILD}/step/${path}`, adminToken, body)

  it('pays nothing when a picture the shop started fails', async () => {
    seedBuild()
    photos({ fail: ['all'] })

    expect((await asAdmin('shots')).status).toBe(200)
    await tick()
    expect((await asAdmin('shots/hanger/redo')).status).toBe(200)
    await tick()

    expect(ledger()).toHaveLength(0)
    expect(balance()).toBe(START)
    for (const job of studioJobs()) expect(job.input.itc_charge_id).toBeUndefined()
  })

  it("pays nothing when the shop's new take of a customer's paid design fails", async () => {
    model.design.mockResolvedValue([{ status: 'succeeded', url: RENDERED.url, modelId: 'test/model', modelLabel: 'test' }])
    await post('/api/studio/step/create', customerToken, DESIGN_REQUEST)
    await tick()
    const productId = studioJobs()[0].product_id
    model.design.mockRejectedValue(BOOM)

    expect((await post(`/api/admin/products/ai/${productId}/regenerate-images`, adminToken)).status).toBe(200)
    await tick()

    expect(studioJobs().map((job) => job.status).sort()).toEqual(['failed', 'succeeded'])
    expect(balance()).toBe(START - PICTURE_COST)
    expect(refundRows()).toHaveLength(0)
  })

  it('takes no charge id from the request body', async () => {
    seedBuild({ billing: { shots: '2026-11-22T04:31:15Z' } })
    photos({ fail: ['all'] })

    await step('shots', { itcChargeId: 'debit-of-someone-else', itc_charge_id: 'debit-of-someone-else' })
    await tick()

    for (const job of studioJobs()) expect(job.input.itc_charge_id).toBeUndefined()
    expect(refundRows()).toHaveLength(0)
  })
})
