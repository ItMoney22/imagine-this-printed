// deductITC is the seventh charge site (task 08f10cb1), and the one with the most callers: every
// Imagination Station tool, Creator Studio, Flare Lab and the customer step flow. It has no route of
// its own, so the first half runs the real service on a fake client, and the second half runs the
// real imagination-ai service on top of it, because a refusal is only "nothing taken" if the caller
// does not then refund a charge that never landed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }
  const state = {
    tables: {} as Record<string, Row[]>,
    intercept: null as null | ((call: Call) => unknown),
  }
  const query = (table: string) => {
    let op = 'select'
    let payload: any
    let readBack = false
    const filters: Array<(row: Row) => boolean> = []
    const rows = () => (state.tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((keep) => keep(row)))
    const run = () => {
      const failure = state.intercept?.({ table, op, payload })
      if (failure) return { data: null, error: failure }
      if (op === 'insert') {
        rows().push(payload)
        return { data: null, error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, payload))
        return { data: readBack ? hit : null, error: null }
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
      eq: (column: string, value: unknown) => {
        filters.push((row) => String(row[column]) === String(value))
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

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => db.query(table),
    rpc: async () => ({ data: null, error: null }),
  }),
}))
vi.mock('replicate', () => ({ default: class {} }))
vi.mock('./bg-key.js', () => ({ transparentFraction: vi.fn() }))
vi.mock('./background-removal.js', () => ({ removeBackgroundToBuffer: vi.fn() }))
vi.mock('./removebg.js', () => ({ removeBackgroundWithRemoveBg: vi.fn() }))
vi.mock('./gcs-storage.js', () => ({}))
vi.mock('./google-cloud-storage.js', () => ({ uploadImageFromBase64: vi.fn(), uploadImageFromBuffer: vi.fn() }))
vi.mock('./image-flow/worker-helpers.js', () => ({ pickFanOutModels: vi.fn(), runImageFlowMultiGenerate: vi.fn() }))
vi.mock('./image-flow/models.js', () => ({ brandFor: vi.fn() }))
vi.mock('./image-flow/providers/openai-image.js', () => ({ runOpenAIImage: vi.fn() }))

const { pricingService } = await import('./imagination-pricing.js')
const { aiService } = await import('./imagination-ai.js')

const USER = 'customer-1'
const START = 120
const COST = 50
const CREDIT = 60
const MOVED = 'Your balance changed while we were charging it. Nothing was taken, please try again.'

const balance = () => db.state.tables.user_wallets[0].itc_balance
const setBalance = (value: number) => {
  db.state.tables.user_wallets[0].itc_balance = value
}
const ledger = () => db.state.tables.itc_transactions ?? []
const logged = () => (console.error as any).mock.calls.map((args: unknown[]) => JSON.stringify(args)).join('\n')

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

beforeEach(() => {
  db.state.tables = { user_wallets: [{ user_id: USER, itc_balance: START }] }
  db.state.intercept = null
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('deductITC', () => {
  it('takes the cost once from a quiet wallet, with one write', async () => {
    const writes = inTheGap(() => {}, () => false)
    await pricingService.deductITC(USER, COST, 'generate')
    expect(balance()).toBe(START - COST)
    expect(writes()).toBe(1)
    expect(ledger()).toHaveLength(1)
    expect(ledger()[0].balance_after).toBe(START - COST)
  })

  it('keeps a credit that lands between the read and the write', async () => {
    inTheGap(() => setBalance(START + CREDIT))
    await pricingService.deductITC(USER, COST, 'generate')
    expect(balance()).toBe(START + CREDIT - COST)
    expect(ledger()[0].balance_after).toBe(START + CREDIT - COST)
  })

  it('refuses with nothing taken when the money is spent in the gap', async () => {
    inTheGap(() => setBalance(10))
    await expect(pricingService.deductITC(USER, COST, 'generate')).rejects.toThrow('Insufficient ITC balance')
    expect(balance()).toBe(10)
    expect(ledger()).toHaveLength(0)
  })

  it('refuses with nothing taken when the balance will not hold still', async () => {
    let next = START
    const writes = inTheGap(() => setBalance(++next), () => true)
    await expect(pricingService.deductITC(USER, COST, 'generate')).rejects.toThrow(MOVED)
    expect(writes()).toBe(3)
    expect(balance()).toBe(next)
    expect(ledger()).toHaveLength(0)
    expect(logged()).toContain('kept moving')
    expect(logged()).toContain(USER)
  })

  it('takes one try when a route has a guard above it, and refuses a miss with nothing taken', async () => {
    const writes = inTheGap(() => setBalance(START + CREDIT))
    await expect(pricingService.deductITC(USER, COST, 'generate', { attempts: 1 })).rejects.toThrow(MOVED)
    expect(writes()).toBe(1)
    expect(balance()).toBe(START + CREDIT)
    expect(ledger()).toHaveLength(0)
  })

  it('refuses with nothing taken when the charge write fails', async () => {
    db.state.intercept = ({ table, op }) => (table === 'user_wallets' && op === 'update' ? { message: 'connection lost' } : null)
    await expect(pricingService.deductITC(USER, COST, 'generate')).rejects.toThrow('Failed to deduct ITC: connection lost')
    expect(balance()).toBe(START)
    expect(ledger()).toHaveLength(0)
  })
})

describe('a refused charge does not pay the customer', () => {
  const PARAMS = { userId: USER, sheetId: 'standalone', layerId: 'standalone', imageUrl: 'https://cdn.example/a.png', itcBalance: START }

  const TOOLS: Array<[string, () => Promise<unknown>]> = [
    ['generateImage', () => aiService.generateImage({ ...PARAMS, prompt: 'a fox', style: 'realistic' } as any)],
    ['removeBackground', () => aiService.removeBackground(PARAMS as any)],
    ['upscaleImage', () => aiService.upscaleImage({ ...PARAMS, scaleFactor: 2 } as any)],
    ['enhanceImage', () => aiService.enhanceImage(PARAMS as any)],
    ['reimagineImage', () => aiService.reimagineImage({ ...PARAMS, prompt: 'a fox', tier: 'standard' } as any)],
  ]

  beforeEach(() => {
    // Priced like the live row, with the free trial used up, so every tool reaches the charge.
    vi.spyOn(pricingService, 'checkCost').mockResolvedValue({ canProceed: true, cost: COST, useFreeTrial: false, freeTrialRemaining: 0 })
    db.state.tables.imagination_pricing = [{ feature_key: 'reimagine_standard', current_cost: COST, base_cost: COST }]
  })

  it.each(TOOLS)('%s: money spent in the gap leaves the wallet alone, with no refund', async (_name, run) => {
    inTheGap(() => setBalance(10))
    await expect(run()).rejects.toThrow('Insufficient ITC balance')
    expect(balance()).toBe(10)
    expect(ledger()).toHaveLength(0)
  })

  it.each(TOOLS)('%s: a balance that will not hold still leaves the wallet alone, with no refund', async (_name, run) => {
    let next = START
    inTheGap(() => setBalance(++next), () => true)
    await expect(run()).rejects.toThrow(MOVED)
    expect(balance()).toBe(next)
    expect(ledger()).toHaveLength(0)
  })

  it('still refunds a charge that really landed when the work fails after it', async () => {
    // Nothing is stubbed behind the charge in removeBackground's URL path, so the work itself throws.
    await expect(aiService.removeBackground(PARAMS as any)).rejects.toThrow()
    expect(balance()).toBe(START)
    expect(ledger().map((row) => row.type)).toEqual(['debit', 'credit'])
  })
})
