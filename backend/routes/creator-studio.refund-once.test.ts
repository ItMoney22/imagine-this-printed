// A creator studio generation refunds once, however many times its job is retried (task b8074ada).
//
// The real POST /create, the real GET /:id/status and the real admin POST /jobs/:jobId/retry all run
// here, behind real auth with really signed tokens, and the real pricingService moves the ITC. Only
// Supabase, the image model and the file store are fakes. The fake keeps real rows, so every test
// reads the wallet and the ledger the way a customer would: by what is left in them.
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

const model = vi.hoisted(() => ({ normalize: vi.fn(), generate: vi.fn() }))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any; filters: string[] }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands. Change rows here to race the call.
    intercept: null as null | ((call: Call) => void),
  }

  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  // 'input->>itc_refunded' reads the way PostgREST does: text, or null when the key is missing.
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
      rows().push(inserted)
      return inserted
    }

    const run = () => {
      state.intercept?.({ table, op, payload, filters: described })

      if (op === 'insert') {
        const added = (Array.isArray(payload) ? payload : [payload]).map(insertOne)
        return { data: readBack ? clone(added) : null, error: null }
      }
      if (op === 'upsert') {
        const existing = rows().find((row) => row.slug === payload.slug)
        if (existing) Object.assign(existing, clone(payload))
        return { data: clone([existing ?? insertOne(payload)]), error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, clone(payload)))
        // PostgREST hands rows back only when asked to.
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
      const { data } = run()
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
      // SQL: x = NULL matches nothing.
      eq: (column: string, value: unknown) =>
        keep(`eq:${column}`, (row) => read(row, column) !== null && String(read(row, column)) === String(value)),
      in: (column: string, values: unknown[]) => keep(`in:${column}`, (row) => values.includes(read(row, column))),
      is: (column: string, value: unknown) => keep(`is:${column}`, (row) => read(row, column) === value),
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
// pricingService builds its own client, so it has to land on the same rows.
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: (table: string) => db.query(table) }) }))
vi.mock('../services/ai-product.js', async (original) => ({
  ...(await original<any>()),
  normalizeProduct: model.normalize,
}))
vi.mock('../services/image-flow/worker-helpers.js', async (original) => ({
  ...(await original<any>()),
  runImageFlowMultiGenerate: model.generate,
}))
vi.mock('../services/google-cloud-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadImageFromUrl: async (_url: string, path: string) => ({ publicUrl: `https://gcs.test/${path}`, path }),
}))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn(async () => true) }))

const { jose } = await import('../lib/jose.js')

const CREATOR = 'creator-1'
const ADMIN = 'admin-1'
const START = 120
// imagination_pricing 'generate' at 10 ITC, times the studio's fan-out of 4.
const COST = 40

const NORMALIZED = {
  title: 'Red Fox Tee',
  description: 'A red fox in a bow tie.',
  category_slug: 'shirts',
  category_name: 'Shirts',
  suggested_price_cents: 2500,
  tags: ['fox'],
  image_prompt: 'a red fox in a bow tie',
}

const EVERY_MODEL_DIED = [{ modelId: 'test/model', modelLabel: 'Test', status: 'failed', error: 'the model fell over' }]
const RENDERED = [{ modelId: 'test/model', modelLabel: 'Test', status: 'succeeded', url: 'https://replicate.delivery/out.png' }]

const app = express()
app.use(express.json())

let server: Server
let creatorToken: string
let adminToken: string
// The per-minute limiters read the clock, so it only ever moves forward, across tests too.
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
  const { default: creatorStudio } = await import('./creator-studio.js')
  const { default: adminProducts } = await import('./admin/ai-products.js')
  app.use('/api/creator/studio', creatorStudio)
  app.use('/api/admin/products/ai', adminProducts)
  server = app.listen(0)
  creatorToken = await signToken(CREATOR)
  adminToken = await signToken(ADMIN)
}, 120_000)

afterAll(() => {
  server.close()
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  clock += 60 * 60_000
  vi.setSystemTime(clock)
  db.state.tables = {
    user_wallets: [{ id: 'wallet-1', user_id: CREATOR, itc_balance: START }],
    user_profiles: [
      { id: CREATOR, role: 'customer', metadata: { creator: { agreed_at: '2026-01-01T00:00:00.000Z' } } },
      { id: ADMIN, role: 'admin', metadata: {} },
    ],
    imagination_pricing: [{ feature_key: 'generate', current_cost: 10 }],
  }
  db.state.ids = 0
  db.state.intercept = null
  model.normalize.mockReset()
  model.normalize.mockResolvedValue(NORMALIZED)
  model.generate.mockReset()
  model.generate.mockResolvedValue(EVERY_MODEL_DIED)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const balance = () => db.state.tables.user_wallets[0].itc_balance
const refunds = () =>
  (db.state.tables.itc_transactions ?? []).filter((row) => row.type === 'credit')
const jobRow = (jobId: string) => db.state.tables.ai_jobs.find((row) => row.id === jobId)!

const call = async (method: string, path: string, token: string, body?: unknown) => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

// The render runs after the route has answered, the way it does in production.
const finished = (jobId: string, status: string) =>
  vi.waitFor(() => expect(jobRow(jobId).status).toBe(status), { timeout: 3_000, interval: 5 })

const generate = async (ending: 'failed' | 'succeeded' = 'failed') => {
  if (ending === 'succeeded') model.generate.mockResolvedValueOnce(RENDERED)
  const { status, body } = await call('POST', '/api/creator/studio/create', creatorToken, { prompt: 'a red fox in a bow tie' })
  expect(status).toBe(200)
  expect(balance()).toBe(START - COST)
  await finished(body.jobs[0].id, ending)
  return { productId: body.productId as string, jobId: body.jobs[0].id as string }
}

const poll = async (productId: string) => {
  const { status, body } = await call('GET', `/api/creator/studio/${productId}/status`, creatorToken)
  expect(status).toBe(200)
  return body
}

const retry = (jobId: string) => call('POST', `/api/admin/products/ai/jobs/${jobId}/retry`, adminToken)

const retryTo = async (jobId: string, ending: 'failed' | 'succeeded') => {
  if (ending === 'succeeded') model.generate.mockResolvedValueOnce(RENDERED)
  const { status } = await retry(jobId)
  expect(status).toBe(200)
  await finished(jobId, ending)
}

// A job the way it sits on a row refunded before the mark moved to input.
const refundedBeforeTheMove = (jobId: string) => {
  const row = jobRow(jobId)
  row.output = { itc_refunded: true }
  db.state.tables.user_wallets[0].itc_balance = START
  db.state.tables.itc_transactions.push({
    id: 'old-refund',
    user_id: CREATOR,
    type: 'credit',
    amount: COST,
    balance_after: START,
    reference: `imagination_station_refund:creator_studio_job_${jobId}`,
    metadata: { source: 'imagination_station', reason: `creator_studio_job_${jobId}`, status: 'refund' },
  })
}

describe('a failed generation with no retry', () => {
  it('gives the ITC back on the first poll', async () => {
    const { productId, jobId } = await generate()

    await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
    expect(refunds()[0]).toMatchObject({
      user_id: CREATOR,
      amount: COST,
      balance_after: START,
      reference: `imagination_station_refund:creator_studio_job_${jobId}`,
    })
  })

  it('refunds once however often the owner polls', async () => {
    const { productId } = await generate()

    for (let i = 0; i < 5; i++) await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('writes nothing to the job on the polls after the refund', async () => {
    const { productId } = await generate()
    await poll(productId)
    const writes: string[] = []
    db.state.intercept = (seen) => {
      if (seen.table === 'ai_jobs' && seen.op === 'update') writes.push(seen.op)
    }

    await poll(productId)
    await poll(productId)

    expect(writes).toHaveLength(0)
  })

  it('takes nothing back and pays nothing out on a job that rendered', async () => {
    const { productId } = await generate('succeeded')

    await poll(productId)

    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
  })

  it('keeps the mark out of output, where the admin retry would wipe it', async () => {
    const { productId, jobId } = await generate()

    await poll(productId)

    expect(jobRow(jobId).input.itc_refunded).toBe(true)
    expect(jobRow(jobId).output?.itc_refunded).toBeUndefined()
  })

  it('keeps the rest of the job input when it stamps the mark', async () => {
    const { productId, jobId } = await generate()
    const before = { ...jobRow(jobId).input }

    await poll(productId)

    expect(jobRow(jobId).input).toEqual({ ...before, itc_refunded: true })
  })
})

describe('a failed generation retried through the admin route', () => {
  it('leaves exactly one refund after fail, refund, retry, fail again', async () => {
    const { productId, jobId } = await generate()
    await poll(productId)
    expect(refunds()).toHaveLength(1)

    await retryTo(jobId, 'failed')
    await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('still leaves one refund after five retries, polled between each', async () => {
    const { productId, jobId } = await generate()
    await poll(productId)

    for (let i = 0; i < 5; i++) {
      await retryTo(jobId, 'failed')
      await poll(productId)
    }

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('still refunds, once, when the retry lands before the first poll', async () => {
    const { productId, jobId } = await generate()

    await retryTo(jobId, 'failed')
    await poll(productId)
    await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('pays nothing more when a retry renders after the refund', async () => {
    const { productId, jobId } = await generate()
    await poll(productId)

    await retryTo(jobId, 'succeeded')
    await poll(productId)

    expect(jobRow(jobId).status).toBe('succeeded')
    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('pays nothing when a retry renders before any refund was owed', async () => {
    const { productId, jobId } = await generate()

    await retryTo(jobId, 'succeeded')
    await poll(productId)

    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
  })
})

describe('a job refunded before the mark moved to input', () => {
  it('does not refund again on the next poll', async () => {
    const { productId, jobId } = await generate()
    refundedBeforeTheMove(jobId)

    await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('does not refund again after an admin retry wipes output and it fails again', async () => {
    const { productId, jobId } = await generate()
    refundedBeforeTheMove(jobId)

    await retryTo(jobId, 'failed')
    await poll(productId)

    expect(jobRow(jobId).output?.itc_refunded).toBeUndefined()
    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })

  it('keeps the rest of the job input when the retry carries the mark across', async () => {
    const { jobId } = await generate()
    refundedBeforeTheMove(jobId)
    const before = { ...jobRow(jobId).input }

    await retryTo(jobId, 'failed')

    expect(jobRow(jobId).input).toEqual({ ...before, itc_refunded: true })
  })
})

describe('two polls at once', () => {
  it('pays nothing on the poll that loses the claim', async () => {
    const { productId, jobId } = await generate()
    // The other poll wins in the gap between this one's read and its write.
    db.state.intercept = (seen) => {
      if (seen.table !== 'ai_jobs' || seen.op !== 'update') return
      db.state.intercept = null
      jobRow(jobId).input.itc_refunded = true
    }

    await poll(productId)

    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
  })
})

describe('the admin retry for every other job', () => {
  const failedJob = (fields: Record<string, unknown>) => {
    const row = {
      id: 'other-job',
      product_id: 'other-product',
      status: 'failed',
      error: 'it broke',
      prediction_id: 'p-1',
      output: { message: 'old output' },
      ...fields,
    }
    ;(db.state.tables.ai_jobs ??= []).push(row)
    return row as Record<string, any>
  }

  it('queues a worker job and leaves its input alone', async () => {
    const input = { selected_asset_id: 'asset-1', template: 'flat_lay' }
    const job = failedJob({ type: 'replicate_mockup', input })

    const { status, body } = await retry(job.id)

    expect(status).toBe(200)
    expect(body.job.status).toBe('queued')
    expect(job).toMatchObject({ status: 'queued', error: null, prediction_id: null })
    expect(job.output.retried_at).toBeTruthy()
    expect(job.input).toEqual(input)
  })

  it('reruns an admin image job inline and adds nothing to its input', async () => {
    db.state.tables.products = [{ id: 'other-product', slug: 'other', name: 'Other', category: 'shirts' }]
    const input = { prompt: 'an admin design', multiModel: true }
    const job = failedJob({ type: 'replicate_image_v2', input })

    await retryTo(job.id, 'succeeded')

    expect(model.generate).toHaveBeenCalledTimes(1)
    expect(job.input).toEqual(input)
  })

  it('still refuses a job that has not failed', async () => {
    const job = failedJob({ type: 'replicate_mockup', input: {}, status: 'running' })

    const { status } = await retry(job.id)

    expect(status).toBe(400)
    expect(job.status).toBe('running')
  })

  it('never reads a mark on a job that carries no charge', async () => {
    const { productId } = await generate('succeeded')
    db.state.tables.ai_jobs.push({
      id: 'admin-image',
      product_id: productId,
      type: 'replicate_image_v2',
      status: 'failed',
      input: { prompt: 'no charge on this one' },
      output: null,
      created_at: new Date().toISOString(),
    })

    await poll(productId)

    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
    expect(jobRow('admin-image').input.itc_refunded).toBeUndefined()
  })
})

describe('an admin regenerate on a creator product', () => {
  it('starts a job with no charge on it, so its failure refunds nothing', async () => {
    const { productId, jobId } = await generate()
    await poll(productId)

    const { status, body } = await call('POST', `/api/admin/products/ai/${productId}/regenerate-images`, adminToken, {})
    expect(status).toBe(200)
    expect(body.job.id).not.toBe(jobId)
    expect(body.job.input.itcCharged).toBeUndefined()

    jobRow(body.job.id).status = 'failed'
    await poll(productId)

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
  })
})
