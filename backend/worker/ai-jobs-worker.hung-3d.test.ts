// A Tripo job costs real money twice over: the customer's ITC and David's Tripo bill. Two things can
// go wrong while one is silent (task 80d59527):
//   - the 12-minute sweep puts it back in the queue, and Tripo is paid a second time;
//   - the 30-minute ceiling ends it and the customer's ITC stays gone.
//
// The real worker loop runs here against a fake that keeps real rows. Only the database and the outside
// services are fakes. Two copies of the worker module are loaded, because one process cannot sweep its
// own live job: processQueuedJobs holds its in-flight lock for the whole run. A job is only ever swept
// from under a live run by a second process, so that is what these tests use.
import { readFileSync } from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

process.env.SUPABASE_URL = 'https://test-project.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.OPENAI_API_KEY ||= 'test-openai-key'

const outside = vi.hoisted(() => ({ tripo: vi.fn() }))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Every write to ai_jobs, in order: a row can be put back and started again inside one tick.
    jobWrites: [] as Array<{ id: string; payload: Row }>,
    // Runs before each call lands. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
  }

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
    let refused: unknown = null
    const filters: Array<(row: Row) => boolean> = []
    const rows = () => (state.tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((keep) => keep(row)))
    const keep = (test: (row: Row) => boolean) => {
      filters.push(test)
      return chain
    }

    const run = () => {
      if (refused) return { data: null, error: refused }
      const failure = state.intercept?.({ table, op, payload })
      if (failure) return { data: null, error: failure }

      if (op === 'insert') {
        const now = new Date().toISOString()
        const added = (Array.isArray(payload) ? payload : [payload]).map((row: Row) => {
          const inserted = { id: `${table}-${++state.ids}`, created_at: now, updated_at: now, ...clone(row) }
          rows().push(inserted)
          return inserted
        })
        return { data: readBack ? clone(added) : null, error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => {
          Object.assign(row, clone(payload))
          if (table === 'ai_jobs') state.jobWrites.push({ id: row.id, payload: clone(payload) })
        })
        // PostgREST hands rows back only when asked to.
        return { data: readBack ? clone(hit) : null, error: null }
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
      // SQL: x = NULL matches nothing, and a value compares as text across a JSON path.
      eq: (column: string, value: unknown) =>
        keep((row) => read(row, column) !== null && String(read(row, column)) === String(value)),
      neq: (column: string, value: unknown) =>
        keep((row) => read(row, column) !== null && read(row, column) !== value),
      in: (column: string, values: unknown[]) => keep((row) => values.includes(read(row, column))),
      is: (column: string, value: unknown) => keep((row) => read(row, column) === value),
      not: (column: string, operator: string, value: unknown) => {
        if (operator === 'is') return keep((row) => read(row, column) !== value)
        if (operator !== 'in') throw new Error(`this fake has no not.${operator}`)
        // PostgREST wants a bracketed list here, and answers anything else with a 400.
        const list = /^\((.+)\)$/.exec(String(value))
        if (!list) {
          refused = { code: 'PGRST100', message: `"failed to parse filter (not.in.${value})"` }
          return chain
        }
        const names = list[1].split(',')
        return keep((row) => read(row, column) !== null && !names.includes(read(row, column)))
      },
      lt: (column: string, value: any) => keep((row) => read(row, column) !== null && read(row, column) < value),
      gt: (column: string, value: any) => keep((row) => read(row, column) !== null && read(row, column) > value),
      like: () => chain,
      order: () => chain,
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
vi.mock('../services/tripo3d.js', async (original) => ({
  ...(await original<any>()),
  generateTripo3D: outside.tripo,
}))
vi.mock('../services/model-files.js', async (original) => ({
  ...(await original<any>()),
  storeModelFile: async () => 'gs://files/model.stl',
  storeModelFileFromUrl: async () => 'gs://files/model.glb',
}))
vi.mock('../services/glb-to-stl.js', () => ({
  convertGlbToStl: async () => ({ stlBuffer: Buffer.from('stl'), triangleCount: 100 }),
}))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn(async () => true) }))

const USER = 'customer-1'
const MODEL = 'model-1'
const JOB = 'job-1'
const START = 500
const PRICE = 80
const TIMED_OUT = 'Generation timed out after 30 minutes. The 3D service may be backed up — please try again.'
const TRIPO_RESULT = {
  glbUrl: 'https://tripo.test/model.glb',
  processingTimeSec: 90,
  modelMetadata: { provider: 'tripo', faceLimit: 1000, texture: 'none', quad: false, autoSized: true, model: 'v3' },
  rendererPreviewUrl: undefined,
}

const openRuns: Array<() => Promise<void>> = []

// Loaded twice on purpose: each copy has its own in-flight lock, as two worker processes do.
let workerOne: () => Promise<void>
let workerTwo: () => Promise<void>
const loadWorker = async () => {
  vi.resetModules()
  return (await import('./ai-jobs-worker.js')).processQueuedJobs
}

beforeAll(async () => {
  workerOne = await loadWorker()
  workerTwo = await loadWorker()
}, 120_000)

beforeEach(() => {
  db.state.tables = {
    user_wallets: [{ id: 'wallet-1', user_id: USER, itc_balance: START }],
    user_3d_models: [{ id: MODEL, user_id: USER, status: 'generating_3d', metadata: {} }],
    ai_jobs: [],
    itc_transactions: [],
  }
  db.state.ids = 0
  db.state.jobWrites = []
  db.state.intercept = null
  outside.tripo.mockReset()
  outside.tripo.mockResolvedValue(TRIPO_RESULT)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  // A test that fails mid-run must not leave worker one's lock held for every test after it.
  await Promise.all(openRuns.splice(0).map((release) => release()))
  vi.restoreAllMocks()
})

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const balance = () => db.state.tables.user_wallets[0].itc_balance
const setBalance = (itc: number) => {
  db.state.tables.user_wallets[0].itc_balance = itc
}
const refunds = () => db.state.tables.itc_transactions.filter((row) => row.reference === '3d_model_refund')
const charges = () => db.state.tables.itc_transactions.filter((row) => row.reference === '3d_model')
const job = (id = JOB) => db.state.tables.ai_jobs.find((row) => row.id === id)!
const model = () => db.state.tables.user_3d_models[0]
const putBack = (id = JOB) => db.state.jobWrites.filter((write) => write.id === id && write.payload.status === 'queued')

const addJob = (minutesSilent: number, fields: Record<string, any> = {}) => {
  const updated = minutesAgo(minutesSilent)
  db.state.tables.ai_jobs.push({
    id: JOB,
    type: '3d_model_tripo_v2',
    status: 'running',
    prediction_id: null,
    input: {
      model_id: MODEL,
      user_id: USER,
      source_image_url: 'https://cdn.example/concept.png',
      size_tier: 'small',
    },
    output: {},
    created_at: updated,
    updated_at: updated,
    ...fields,
  })
}

// The wallet as the worker leaves it after a charge: the money gone and a row on the ledger.
const charge = (cost = PRICE, id = JOB) => {
  setBalance(balance() - cost)
  db.state.tables.itc_transactions.push({
    id: `charge-${++db.state.ids}`,
    user_id: USER,
    type: 'debit',
    amount: -cost,
    reference: '3d_model',
    metadata: { job_id: id },
  })
}

const refund = (cost = PRICE, id = JOB) => {
  setBalance(balance() + cost)
  db.state.tables.itc_transactions.push({
    id: `refund-${++db.state.ids}`,
    user_id: USER,
    type: 'credit',
    amount: cost,
    reference: '3d_model_refund',
    metadata: { job_id: id },
  })
}

// Fires once, on the write that ends a job, before that write lands.
const justBeforeTheJobFails = (act: () => void) => {
  let fired = false
  db.state.intercept = ({ table, op, payload }) => {
    if (fired || table !== 'ai_jobs' || op !== 'update' || payload.status !== 'failed') return
    fired = true
    act()
  }
}

const silence = (id: string, minutes: number) => {
  job(id).updated_at = minutesAgo(minutes)
}

// A run on worker one that stays inside Tripo until the test lets it out.
const startSlowRun = async () => {
  addJob(0, { status: 'queued' })
  let finish!: (result: typeof TRIPO_RESULT) => void
  let fail!: (error: Error) => void
  let inside!: () => void
  const reachedTripo = new Promise<void>((resolve) => (inside = resolve))
  outside.tripo.mockImplementationOnce(() => {
    inside()
    return new Promise((resolve, reject) => {
      finish = resolve
      fail = reject
    })
  })
  const run = workerOne()
  await reachedTripo
  openRuns.push(async () => {
    fail(new Error('the test is over'))
    await run
  })
  return { run, finish: (result = TRIPO_RESULT) => finish(result), fail: (error: Error) => fail(error) }
}

describe('the 12-minute sweep leaves a Tripo job alone', () => {
  it('a slow first run keeps its one Tripo bill while a second worker ticks past it', async () => {
    const first = await startSlowRun()
    silence(JOB, 13)

    await workerTwo()
    await workerTwo()

    expect(putBack()).toEqual([])
    expect(job(JOB).status).toBe('running')
    expect(outside.tripo).toHaveBeenCalledTimes(1)

    first.finish()
    await first.run

    expect(job(JOB).status).toBe('succeeded')
    expect(outside.tripo).toHaveBeenCalledTimes(1)
    expect(charges()).toHaveLength(1)
    expect(balance()).toBe(START - PRICE)
  })

  it.each(['3d_model_tripo', '3d_model_tripo_v2'])('%s silent for 13 minutes is not put back', async (type) => {
    addJob(13, { type })
    charge()

    await workerOne()

    expect(putBack()).toEqual([])
    expect(job(JOB).status).toBe('running')
    expect(outside.tripo).not.toHaveBeenCalled()
    expect(balance()).toBe(START - PRICE)
  })

  it('still puts back the jobs that are not on the list', async () => {
    addJob(13, { type: 'some_other_job' })

    await workerOne()

    expect(putBack()).toHaveLength(1)
  })

  it('a queue full of silent Tripo jobs does not crowd out the job behind them', async () => {
    for (let i = 0; i < 20; i++) addJob(13, { id: `tripo-${i}` })
    addJob(13, { id: 'behind-them', type: 'some_other_job' })

    await workerOne()

    expect(putBack('behind-them')).toHaveLength(1)
    expect(putBack('tripo-0')).toEqual([])
  })

  it('names each job type once, so the sweep and the ceiling cannot drift apart', () => {
    const source = readFileSync(new URL('./ai-jobs-worker.ts', import.meta.url), 'utf8')

    expect(source.match(/'3d_model_tripo'/g)).toHaveLength(1)
    expect(source.match(/'3d_model_tripo_v2'/g)).toHaveLength(1)
  })
})
