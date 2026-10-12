import { describe, it, expect, vi } from 'vitest'

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const m = await import('./jiffy-cost-sync.js')
type BlankCostFile = import('../shared/blank-cost-diff.js').BlankCostFile
type SyncDeps = import('./jiffy-cost-sync.js').SyncDeps
type SyncRecord = import('./jiffy-cost-sync.js').SyncRecord

const capture = (cost: number, sizes: string[] = ['S', 'M']): BlankCostFile => ({
  tiers: { standard: { colors: { Black: Object.fromEntries(sizes.map((s) => [s, cost])) } } },
})

describe('schedule', () => {
  const at = (iso: string) => new Date(iso)

  it('runs once a month: due with no row, not again once done', () => {
    expect(m.isDue(at('2026-10-01T04:00:00Z'), null)).toBe('claim')
    const done: SyncRecord = { status: 'done', attempts: 1, started_at: '2026-10-01T00:00:00Z', finished_at: '2026-10-01T00:30:00Z' }
    expect(m.isDue(at('2026-10-20T04:00:00Z'), { value: done })).toBeNull()
  })

  it('waits for the configured day', () => {
    expect(m.isDue(at('2026-10-04T00:00:00Z'), null, 5)).toBeNull()
    expect(m.isDue(at('2026-10-05T00:00:00Z'), null, 5)).toBe('claim')
  })

  it('retries a failed run only after the cool-off, and only up to the cap', () => {
    const failed: SyncRecord = { status: 'failed', attempts: 1, started_at: '2026-10-02T00:00:00Z', finished_at: '2026-10-02T01:00:00Z' }
    expect(m.isDue(at('2026-10-02T03:00:00Z'), { value: failed })).toBeNull()
    expect(m.isDue(at('2026-10-02T08:00:00Z'), { value: failed })).toBe('retry')
    expect(m.isDue(at('2026-10-09T08:00:00Z'), { value: { ...failed, attempts: m.MAX_ATTEMPTS } })).toBeNull()
  })

  it('does not start over a run another process is still doing, but recovers a dead one', () => {
    const running: SyncRecord = { status: 'running', attempts: 1, started_at: '2026-10-02T00:00:00Z' }
    expect(m.isDue(at('2026-10-02T01:00:00Z'), { value: running })).toBeNull()
    expect(m.isDue(at('2026-10-02T09:00:00Z'), { value: running })).toBe('retry')
  })

  it('month key is UTC', () => {
    expect(m.monthKey(at('2026-10-31T23:59:00Z'))).toBe('2026-10')
  })
})

describe('buildSteps', () => {
  it('runs the same four commands a person ran, in order', () => {
    expect(m.buildSteps(true).map((s) => [s.script, ...s.args].join(' '))).toEqual([
      'sync-jiffy-costs.ts --colors all',
      'reprice-catalog-variants.ts',
      'jiffy-capture.ts',
      'seed-blanks.ts',
    ])
  })

  it('dry mode adds --dry-run to the two steps that write prices', () => {
    const dry = m.buildSteps(false)
    expect(dry.find((s) => s.name === 'reprice')!.args).toContain('--dry-run')
    expect(dry.find((s) => s.name === 'seed-blanks')!.args).toContain('--dry-run')
  })
})

describe('runSteps', () => {
  it('a failed sync skips the reprice (never reprice off stale costs) but the blank line still runs', async () => {
    const ran: string[] = []
    const res = await m.runSteps(m.buildSteps(true), async (s) => {
      ran.push(s.name)
      return s.name === 'sync-costs' ? { ok: false, tail: 'Jiffy 503' } : { ok: true, tail: 'done' }
    })
    expect(ran).toEqual(['sync-costs', 'capture', 'seed-blanks'])
    expect(res.find((r) => r.name === 'reprice')).toMatchObject({ status: 'skipped' })
    expect(res.find((r) => r.name === 'sync-costs')).toMatchObject({ status: 'failed', detail: 'Jiffy 503' })
  })

  it('a failed capture skips seed-blanks (never seed off an old file)', async () => {
    const res = await m.runSteps(m.buildSteps(true), async (s) => ({ ok: s.name !== 'capture', tail: '' }))
    expect(res.find((r) => r.name === 'seed-blanks')!.status).toBe('skipped')
  })

  it('a step that throws is a failure, not a crash', async () => {
    const res = await m.runSteps(m.buildSteps(true), async (s) => {
      if (s.name === 'reprice') throw new Error('spawn ENOENT')
      return { ok: true, tail: '' }
    })
    expect(res.find((r) => r.name === 'reprice')).toMatchObject({ status: 'failed', detail: 'spawn ENOENT' })
  })
})

describe('runJiffyCostSync', () => {
  const hoodieIndex = (cost: number) =>
    new Map([['G185', new Map([['black', { S: cost, M: cost, L: cost, XL: cost, '2XL': cost, '3XL': cost }]])]])
  const product = (price: number) => ({ id: 'h1', name: 'Test Hoodie', category: 'hoodies', price, metadata: { product_type: 'hoodie' } })

  function make(over: Partial<SyncDeps> & { captures?: BlankCostFile[] } = {}) {
    const captures = over.captures ?? [capture(3), capture(3)]
    let reads = 0
    const alert = vi.fn(async (_subject: string, _text: string) => {})
    const { captures: _c, ...rest } = over
    const deps: SyncDeps = {
      runStep: async () => ({ ok: true, tail: 'ok' }),
      loadMarginInputs: async () => ({ products: [product(30)], index: hoodieIndex(15.09) as any }),
      readCapture: () => captures[Math.min(reads++, captures.length - 1)],
      alert,
      ...rest,
    }
    return { deps, alert }
  }

  it('a clean run sends nothing', async () => {
    const { deps, alert } = make()
    const r = await m.runJiffyCostSync(deps)
    expect(r.ok).toBe(true)
    expect(alert).not.toHaveBeenCalled()
  })

  it('a negative-margin listing is reported by name with the numbers', async () => {
    const { deps, alert } = make({
      loadMarginInputs: async () => ({ products: [product(15)], index: hoodieIndex(15.09) as any }),
    })
    const r = await m.runJiffyCostSync(deps)
    expect(r.report.negatives.length).toBeGreaterThan(0)
    expect(alert).toHaveBeenCalledTimes(1)
    const [subject, text] = alert.mock.calls[0]
    expect(subject).toContain('negative-margin')
    expect(text).toContain('Test Hoodie')
    expect(text).toContain('$15.00')
    expect(text).toContain('$15.09')
  })

  it('a >5% cost move and a dropped size are reported (David 10/8)', async () => {
    const { deps, alert } = make({ captures: [capture(3, ['S', 'M']), capture(3.5, ['S'])] })
    const r = await m.runJiffyCostSync(deps)
    expect(r.report.diff!.moves).toHaveLength(1) // S 3 -> 3.5
    expect(r.report.diff!.dropped).toEqual([{ tier: 'standard', color: 'Black', size: 'M', lastCost: 3 }])
    const text = alert.mock.calls[0][1]
    expect(text).toContain('COST MOVED')
    expect(text).toContain('SIZES JIFFY DROPPED')
  })

  it('a failed step alerts and marks the run not-ok so the clock retries it', async () => {
    const { deps, alert } = make({ runStep: async (s) => ({ ok: s.name !== 'sync-costs', tail: 'Jiffy 503' }) })
    const r = await m.runJiffyCostSync(deps)
    expect(r.ok).toBe(false)
    expect(alert.mock.calls[0][1]).toContain('sync-costs: failed (Jiffy 503)')
  })

  it('a margin check that cannot load is a failure, not silence', async () => {
    const { deps } = make({
      loadMarginInputs: async () => {
        throw new Error('db down')
      },
    })
    const r = await m.runJiffyCostSync(deps)
    expect(r.ok).toBe(false)
    expect(r.report.steps.find((s) => s.name === 'margin-check')).toMatchObject({ status: 'failed', detail: 'db down' })
  })

  it('an alert that throws does not take the run down', async () => {
    const { deps } = make({
      loadMarginInputs: async () => ({ products: [product(10)], index: hoodieIndex(15.09) as any }),
      alert: async () => {
        throw new Error('smtp down')
      },
    })
    await expect(m.runJiffyCostSync(deps)).resolves.toBeTruthy()
  })
})

describe('claimMonth', () => {
  it('the insert is the claim: a second process hitting the primary key loses', async () => {
    let taken = false
    const db = {
      from: () => ({
        insert: async () => {
          if (taken) return { error: { message: 'duplicate key' } }
          taken = true
          return { error: null }
        },
      }),
    }
    expect(await m.claimMonth(db, new Date('2026-10-01T00:00:00Z'), 'claim', null)).toBe(true)
    expect(await m.claimMonth(db, new Date('2026-10-01T00:00:00Z'), 'claim', null)).toBe(false)
  })
})
