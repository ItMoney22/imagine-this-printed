import { describe, it, expect, beforeEach, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Tests for the Step Flow mockup pipeline (backend/services/step-flow/shots.ts).
//
// Backed by a tiny in-memory fake of `products` / `ai_jobs` / `product_assets`
// so the real job-conventions logic (asset_role pinning via input.mockupRole,
// "old asset kept" on redo, one-approve-per-step gating on approveShot, the
// job-status -> shot-status sync on resolveStepFlow) is exercised without a
// live Supabase project.
// ---------------------------------------------------------------------------

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.REPLICATE_API_TOKEN ||= 'test-replicate-token'

// --- fake supabase --------------------------------------------------------
type Row = Record<string, any>
let db: Record<string, Row[]> = { products: [], ai_jobs: [], product_assets: [] }
let idCounter = 0

function resetDb() {
  db = { products: [], ai_jobs: [], product_assets: [] }
  idCounter = 0
}

function matches(row: Row, filters: [string, any][]): boolean {
  return filters.every(([k, v]) => row[k] === v)
}

function makeQuery(table: string) {
  let mode: 'select' | 'insert' | 'update' | 'delete' | null = null
  let payload: any = null
  const filters: [string, any][] = []
  let orderBy: { col: string; asc: boolean } | null = null
  let limitN: number | null = null

  const exec = (): { data: any; error: any } => {
    const rows = db[table] || (db[table] = [])
    if (mode === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload]
      const created = items.map((it: any) => ({ id: it.id || `id-${++idCounter}`, created_at: new Date().toISOString(), ...it }))
      db[table] = [...rows, ...created]
      return { data: created.length === 1 ? created[0] : created, error: null }
    }
    if (mode === 'update') {
      db[table] = rows.map((r) => (matches(r, filters) ? { ...r, ...payload } : r))
      return { data: db[table].filter((r) => matches(r, filters)), error: null }
    }
    if (mode === 'delete') {
      db[table] = rows.filter((r) => !matches(r, filters))
      return { data: null, error: null }
    }
    let matched = rows.filter((r) => matches(r, filters))
    if (orderBy) {
      const { col, asc } = orderBy
      matched = [...matched].sort((a, b) => (asc ? 1 : -1) * String(a[col] ?? '').localeCompare(String(b[col] ?? '')))
    }
    if (limitN != null) matched = matched.slice(0, limitN)
    return { data: matched, error: null }
  }

  const chain: any = {
    select: () => {
      mode = mode ?? 'select'
      return chain
    },
    insert: (p: any) => {
      mode = 'insert'
      payload = p
      return chain
    },
    update: (p: any) => {
      mode = 'update'
      payload = p
      return chain
    },
    delete: () => {
      mode = 'delete'
      return chain
    },
    eq: (k: string, v: any) => {
      filters.push([k, v])
      return chain
    },
    order: (col: string, opts?: { ascending?: boolean }) => {
      orderBy = { col, asc: opts?.ascending !== false }
      return chain
    },
    limit: (n: number) => {
      limitN = n
      return chain
    },
    single: async () => {
      const { data } = exec()
      const row = Array.isArray(data) ? data[0] : data
      return { data: row ?? null, error: row ? null : { message: `${table}: not found` } }
    },
    maybeSingle: async () => {
      const { data } = exec()
      const row = Array.isArray(data) ? data[0] ?? null : data
      return { data: row, error: null }
    },
    then: (onOk: any, onErr?: any) => Promise.resolve(exec()).then(onOk, onErr),
  }
  return chain
}

vi.mock('../../lib/supabase.js', () => ({
  supabase: { from: (table: string) => makeQuery(table) },
}))

const shootOneModelShot = vi.fn()
// designReferenceForProduct: the artwork the casting pass looks at (2026-09-03).
// Stubbed rather than left out — an undefined import here would make every
// model shot throw, which is how this mock's incompleteness would show up.
const designReferenceForProduct = vi.fn(async () => 'https://cdn/design.png')
vi.mock('../etsy-model-shots.js', () => ({
  shootOneModelShot: (...args: any[]) => shootOneModelShot(...args),
  designReferenceForProduct: (...args: any[]) => designReferenceForProduct(...args),
}))

// Casting (David 2026-09-03): who Mrs. Imagine puts in the photo. Its own
// behaviour is covered in casting.test.ts against the real archetype
// catalog — here it is a stub so these tests stay about the SHOT pipeline.
const castForDesign = vi.fn(async () => ({
  subjectId: 'goth', label: 'goth', audience: 'adult' as const,
  reason: 'Skulls and heavy black linework.', source: 'mrs-imagine' as const,
}))
// manualCast (David 2026-09-08): the admin's explicit pick. 'known-subject'
// is a stand-in for a real castable archetype id; anything else — including
// a real archetype from the wrong audience — is "not castable here", same as
// the real function's contract.
const manualCast = vi.fn((subjectId: string) =>
  subjectId === 'known-subject'
    ? { subjectId: 'known-subject', label: 'Known Subject', audience: 'adult' as const, reason: 'Known Subject — you picked this person for the shot.', source: 'manual' as const }
    : null
)
vi.mock('./casting.js', () => ({
  castForDesign: (...args: any[]) => castForDesign(...args),
  manualCast: (...args: any[]) => manualCast(...args),
}))

const renderDetailsCard = vi.fn()
const renderMetalDetailsCard = vi.fn()
vi.mock('./details-card.js', () => ({
  renderDetailsCard: (...args: any[]) => renderDetailsCard(...args),
  renderMetalDetailsCard: (...args: any[]) => renderMetalDetailsCard(...args),
}))

// Track B (2026-09-02): shots.ts now calls the worker's mockup renderer
// directly/inline instead of leaving the job 'queued' for the worker's poll
// loop to pick up. Mocked here the same way the other real-model/network
// calls above are — a real ai-jobs-worker.js import would pull in Replicate/
// GCS/etc. calls this test file never wants to make.
const processMockupJob = vi.fn()
// A stored print file is signed per read (task cca4a8a3).
const signObjectInBucket = vi.fn(async (_bucket: string, path: string) => `https://signed.test/${path}?Signature=fresh`)
vi.mock('../google-cloud-storage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../google-cloud-storage.js')>()),
  signObjectInBucket: (...args: any[]) => (signObjectInBucket as any)(...args),
}))
vi.mock('../../worker/ai-jobs-worker.js', () => ({ processMockupJob: (...args: any[]) => processMockupJob(...args) }))

const {
  queueStepShots,
  redoShot,
  addModelShot,
  removeModelShot,
  approveShot,
  approveShotsBatch,
  resolveStepFlow,
  defaultShotKeys,
  productPrintsOnBack,
  backArtworkUrl,
  defaultMetalShotKeys,
  roleForShotKey,
  buildApprovedGallery,
  getStepFlow,
  failStalledShot,
  StepFlowValidationError,
} = await import('./shots.js')

async function waitUntil(fn: () => boolean, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 0))
  }
  throw new Error('waitUntil timed out')
}

function seedProduct(over: Partial<Row> = {}): Row {
  const product = {
    id: 'p1',
    category: 't-shirts',
    metadata: {
      step_flow: {
        version: 1,
        idea: 'street monkey',
        brief: { title: 'Street Monkey' },
        garment: 'tshirt',
        colors: { primary: 'black', extras: ['white'] },
        shots: {},
        approvals: {},
      },
      ...over.metadata,
    },
    ...over,
  }
  db.products.push(product)
  return product
}

/** Same shape as seedProduct but for the metal wall-art lane (design doc §14) — no garment/colors, brief.productKind:'metal', sizes from step/sizes. */
function seedMetalProduct(over: Partial<Row> = {}): Row {
  const product = {
    id: 'p1',
    category: 'metal-art',
    metadata: {
      step_flow: {
        version: 1,
        idea: 'aurora wolf',
        brief: { title: 'Aurora Wolf', productKind: 'metal' },
        sizes: ['4x6', '8x10'],
        shots: {},
        approvals: {},
      },
      ...over.metadata,
    },
    ...over,
  }
  db.products.push(product)
  return product
}

beforeEach(() => {
  resetDb()
  renderMetalDetailsCard.mockReset()
  shootOneModelShot.mockReset()
  renderDetailsCard.mockReset()
  processMockupJob.mockReset()
  castForDesign.mockClear()
  manualCast.mockClear()
})

describe('defaultShotKeys', () => {
  it('is product/hanger/model/details plus one color:<id> per extra', () => {
    expect(defaultShotKeys({ primary: 'black', extras: ['white', 'navy'] })).toEqual([
      'product',
      'hanger',
      'model',
      'details',
      'color:white',
      'color:navy',
    ])
  })

  it('excludes the primary from the extras list even if duplicated', () => {
    expect(defaultShotKeys({ primary: 'black', extras: ['black', 'white'] })).toEqual([
      'product',
      'hanger',
      'model',
      'details',
      'color:white',
    ])
  })

  it('is just the four base keys with no extra colors', () => {
    expect(defaultShotKeys({ primary: 'black', extras: [] })).toEqual(['product', 'hanger', 'model', 'details'])
  })
})

describe('roleForShotKey', () => {
  it('maps every key to its gallery asset_role', () => {
    expect(roleForShotKey('product', 'tshirt')).toBe('mockup_ghost_mannequin')
    expect(roleForShotKey('hanger', 'tshirt')).toBe('mockup_hanger')
    expect(roleForShotKey('model', 'tshirt')).toBe('mockup_model_1')
    expect(roleForShotKey('details', 'tshirt')).toBe('mockup_details')
    expect(roleForShotKey('color:navy', 'tshirt')).toBe('mockup_color_navy')
  })
})

describe('buildApprovedGallery', () => {
  // SHOULD-FIX #4/#5: built from the shared backend/shared/product-gallery.ts
  // ROLE_ORDER, but ONLY over assets whose step-flow shot was approved — a
  // rendered-but-unapproved (or since-redone) asset under a tracked role must
  // never reach the storefront just because a product_assets row exists.
  const flowWith = (shots: Record<string, any>): any => ({
    version: 1,
    idea: '',
    brief: null,
    garment: 'tshirt' as const,
    colors: { primary: 'black' as const, extras: [] },
    shots,
    approvals: {},
  })

  it('includes an approved shot and excludes an unapproved one under the same tracked role type', () => {
    const sf = flowWith({
      product: { approved: true, status: 'done', assetId: 'a1', url: 'ghost.png' },
      hanger: { approved: false, status: 'done', assetId: 'a2', url: 'hanger.png' },
    })
    const assets = [
      { id: 'a1', asset_role: 'mockup_ghost_mannequin', url: 'ghost.png', created_at: '2026-01-01' },
      { id: 'a2', asset_role: 'mockup_hanger', url: 'hanger.png', created_at: '2026-01-01' },
    ]
    const { images, approvedFlowCount } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['ghost.png'])
    expect(approvedFlowCount).toBe(1)
  })

  it('passes non-flow roles (design_watermarked, mr_imagine, pocket) through unfiltered', () => {
    const sf = flowWith({ product: { approved: true, status: 'done', assetId: 'a1', url: 'ghost.png' } })
    const assets = [
      { id: 'a1', asset_role: 'mockup_ghost_mannequin', url: 'ghost.png', created_at: '2026-01-01' },
      { id: 'w1', asset_role: 'design_watermarked', url: 'wm.png', created_at: '2026-01-01' },
    ]
    const { images } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['ghost.png', 'wm.png'])
  })

  it('reports zero approvedFlowCount when nothing is approved, even if a tracked-role asset exists', () => {
    const sf = flowWith({ product: { approved: false, status: 'done', assetId: 'a1', url: 'ghost.png' } })
    const assets = [{ id: 'a1', asset_role: 'mockup_ghost_mannequin', url: 'ghost.png', created_at: '2026-01-01' }]
    const { images, approvedFlowCount } = buildApprovedGallery(sf, assets)
    expect(images).toEqual([])
    expect(approvedFlowCount).toBe(0)
  })

  it('orders the approved set by the shared ROLE_ORDER (ghost -> hanger -> color -> mr imagine)', () => {
    const sf = flowWith({
      product: { approved: true, status: 'done', assetId: 'a1', url: 'ghost.png' },
      hanger: { approved: true, status: 'done', assetId: 'a2', url: 'hanger.png' },
      'color:navy': { approved: true, status: 'done', assetId: 'a3', url: 'navy.png' },
    })
    const assets = [
      { id: 'a3', asset_role: 'mockup_color_navy', url: 'navy.png', created_at: '2026-01-01' },
      { id: 'mri', asset_role: 'mockup_mr_imagine', url: 'mri.png', created_at: '2026-01-01' },
      { id: 'a2', asset_role: 'mockup_hanger', url: 'hanger.png', created_at: '2026-01-01' },
      { id: 'a1', asset_role: 'mockup_ghost_mannequin', url: 'ghost.png', created_at: '2026-01-01' },
    ]
    const { images } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['ghost.png', 'hanger.png', 'navy.png', 'mri.png'])
  })
})

describe('queueStepShots', () => {
  it('queues product/hanger/color jobs with mockupRole pinning, defers details, and self-manages the model shot', async () => {
    seedProduct()
    // Real shoots take real seconds; a small macrotask delay here (rather
    // than an instantly-resolved mock) keeps the test honest about ordering —
    // step_flow writes for the OTHER keys in this same queueStepShots() call
    // land first, exactly like production, instead of racing them.
    shootOneModelShot.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ url: 'https://cdn/model.png', check: { ok: true } }), 5))
    )

    const { jobs } = await queueStepShots('p1', 'user-1')
    const keys = jobs.map((j) => j.key)
    expect(keys).toEqual(['product', 'hanger', 'model', 'details', 'color:white'])

    const details = jobs.find((j) => j.key === 'details')!
    expect(details.jobId).toBeNull()

    const hangerJob = db.ai_jobs.find((j) => j.input?.stepKey === 'hanger')
    expect(hangerJob?.type).toBe('replicate_mockup_v2')
    expect(hangerJob?.input?.template).toBe('hanger')
    expect(hangerJob?.input?.mockupRole).toBe('mockup_hanger')

    const colorJob = db.ai_jobs.find((j) => j.input?.stepKey === 'color:white')
    expect(colorJob?.input?.mockupRole).toBe('mockup_color_white')
    expect(colorJob?.input?.shirtColor).toBe('white')

    const productJob = db.ai_jobs.find((j) => j.input?.stepKey === 'product')
    expect(productJob?.input?.mockupRole).toBeUndefined()
    expect(productJob?.input?.shirtColor).toBe('black')

    // Pre-claimed as 'running' at insert time so the worker never touches it;
    // with the mocked shootOneModelShot resolving immediately, the
    // fire-and-forget continuation may already have flipped it to
    // 'succeeded' by the time we check — either is correct, 'queued' is not.
    const modelJob = db.ai_jobs.find((j) => j.type === 'step_flow_model_shot')
    expect(['running', 'succeeded']).toContain(modelJob?.status)

    // Pre-claimed as 'running' at insert, same as the mockup ai_jobs rows
    // above — never 'queued', so the production worker's polling loop never
    // sees these.
    const savedProduct = db.products.find((p) => p.id === 'p1')!
    const sf = getStepFlow(savedProduct)
    expect(sf.shots.product?.status).toBe('running')
    expect(sf.shots.hanger?.approved).toBe(false)
    expect(sf.shots.details).toEqual({ status: 'queued', error: undefined, approved: false })

    // processMockupJob fired inline for each of the 3 mockup-type shots
    // (product/hanger/color:white) — never for 'model' (its own
    // shootOneModelShot path) or 'details' (deferred, no job at all).
    await waitUntil(() => processMockupJob.mock.calls.length === 3)
    expect(hangerJob).toBeDefined()
    expect(colorJob).toBeDefined()
    expect(productJob).toBeDefined()
    const calledIds = processMockupJob.mock.calls.map((args: any[]) => args[0]?.id)
    expect(calledIds.sort()).toEqual([hangerJob!.id, colorJob!.id, productJob!.id].sort())

    // The model shot resolves asynchronously (fire-and-forget) — wait for its
    // continuation to mirror the result into product_assets AND finish
    // patching step_flow (asset-insert and step_flow-patch are two separate
    // awaited writes in that order, so wait on the LATTER).
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')
    const finalProduct = db.products.find((p) => p.id === 'p1')!
    const finalSf = getStepFlow(finalProduct)
    expect(db.product_assets.some((a) => a.asset_role === 'mockup_model_1')).toBe(true)
    expect(finalSf.shots.model?.status).toBe('done')
    expect(finalSf.shots.model?.url).toBe('https://cdn/model.png')
  })

  it('throws a StepFlowValidationError when garment/colors are not approved yet', async () => {
    seedProduct({ metadata: { step_flow: { version: 1, idea: '', brief: null, shots: {}, approvals: {} } } })
    await expect(queueStepShots('p1', 'user-1')).rejects.toBeInstanceOf(StepFlowValidationError)
  })

  it('honours an explicit keys[] subset', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/model.png', check: { ok: true } })
    const { jobs } = await queueStepShots('p1', 'user-1', ['hanger'])
    expect(jobs.map((j) => j.key)).toEqual(['hanger'])
  })

  // SHOULD-FIX #9
  it('is idempotent for the default fan-out: a shot already queued/running/done is never re-queued', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: false, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: false, status: 'running', jobId: 'existing-job' },
          },
          approvals: {},
        },
      },
    })
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/model.png', check: { ok: true } })

    const { jobs } = await queueStepShots('p1', 'user-1')
    const keys = jobs.map((j) => j.key)
    expect(keys).not.toContain('product') // already 'done'
    expect(keys).not.toContain('hanger') // already 'running'
    expect(keys).toContain('model')
    expect(keys).toContain('details')
  })

  it('returns an empty jobs[] (not an error) when the default fan-out finds nothing left to queue', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: true, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: true, status: 'done', assetId: 'a2', url: 'https://cdn/a2.png' },
            model: { approved: true, status: 'done', assetId: 'a3', url: 'https://cdn/a3.png' },
            details: { approved: true, status: 'done', assetId: 'a4', url: 'https://cdn/a4.png' },
          },
          approvals: {},
        },
      },
    })
    const { jobs } = await queueStepShots('p1', 'user-1')
    expect(jobs).toEqual([])
  })
})

// MUST-FIX #3
describe('runModelShot (via queueStepShots) — design-fidelity QA gating', () => {
  it('marks the model shot failed and does NOT mirror into product_assets when the shot fails QA', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/rejected.png', check: { ok: false, reason: 'text was redrawn' } })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'failed')

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    expect(sf.shots.model).toMatchObject({ status: 'failed', error: 'text was redrawn' })
    expect(db.product_assets.some((a) => a.asset_role === 'mockup_model_1')).toBe(false)
  })

  it('still mirrors and marks done when the shot passes QA', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/good.png', check: { ok: true } })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

    expect(db.product_assets.some((a) => a.asset_role === 'mockup_model_1' && a.url === 'https://cdn/good.png')).toBe(true)
  })

  // Board task d9c0e648: the engine that drew the shot is recorded on the job
  // too, pass or fail, so QA failure rates per engine read straight off ai_jobs.
  it('records the engine on the asset and on the job when the shot passes', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/good.png', check: { ok: true }, modelId: 'openai/gpt-image-2.5-flare' })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

    const asset = db.product_assets.find((a) => a.asset_role === 'mockup_model_1')!
    expect(asset.metadata.model_id).toBe('openai/gpt-image-2.5-flare')
    const job = db.ai_jobs.find((j) => j.input?.stepKey === 'model')!
    expect(job.output).toEqual({ url: 'https://cdn/good.png', model_id: 'openai/gpt-image-2.5-flare' })
  })

  it('records the engine on the job when the shot fails QA', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/rejected.png', check: { ok: false, reason: 'text was redrawn' }, modelId: 'google/nano-banana-2-lite' })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'failed')

    const job = db.ai_jobs.find((j) => j.input?.stepKey === 'model')!
    expect(job.output).toEqual({ url: 'https://cdn/rejected.png', model_id: 'google/nano-banana-2-lite' })
  })
})

// David 2026-09-03: the on-person shot used to be fired with NO cast, so
// etsy-model-shots.ts fell through to a uniform random draw over every adult
// archetype — which is how a cute kids' ghost tee got a bearded man. The shot
// is now cast from the artwork first, and that decision has to (a) actually
// reach the shoot and (b) be visible afterwards.
describe('runModelShot — design-aware casting', () => {
  it('casts from the design and passes the chosen subject to the shoot', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/good.png', check: { ok: true } })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

    expect(castForDesign).toHaveBeenCalledWith(
      expect.objectContaining({ designUrl: 'https://cdn/design.png', garment: 'tshirt' })
    )
    // The whole point: a cast is passed, and it is the one that was decided.
    const [, , opts] = shootOneModelShot.mock.calls.at(-1)!
    expect(opts.cast).toEqual({ subjects: ['goth'] })
  })

  it('records the casting decision on step_flow so the panel can show who was cast and why', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/good.png', check: { ok: true } })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

    expect(getStepFlow(db.products.find((p) => p.id === 'p1')!).casting).toMatchObject({
      subjectId: 'goth',
      label: 'goth',
      reason: 'Skulls and heavy black linework.',
      source: 'mrs-imagine',
    })
  })

  it('keeps a degraded shot as done, with the reason attached as a note rather than an error', async () => {
    seedProduct()
    shootOneModelShot.mockResolvedValue({
      url: 'https://cdn/empty-shirt.png',
      check: { ok: true, degraded: 'The image engine declined to render a child model.' },
    })

    await queueStepShots('p1', 'user-1', ['model'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

    const model = getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model!
    expect(model.note).toBe('The image engine declined to render a child model.')
    expect(model.error).toBeUndefined()
    // Still a usable listing photo — it must be mirrored, not thrown away.
    expect(db.product_assets.some((a) => a.asset_role === 'mockup_model_1')).toBe(true)
  })
})

// Track B (2026-09-02): mockup jobs are pre-claimed 'running' and rendered
// inline via processMockupJob (mirroring processImageJobInline for design
// jobs), with a per-product concurrency cap so a multi-color fan-out doesn't
// burst every render at Replicate at once.
describe('processMockupJob wiring — inline render, never the worker queue', () => {
  it('marks the shot (and the ai_jobs row) failed when processMockupJob throws', async () => {
    seedProduct()
    processMockupJob.mockRejectedValueOnce(new Error('replicate refused'))

    await queueStepShots('p1', 'user-1', ['hanger'])
    await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.hanger?.status === 'failed')

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    expect(sf.shots.hanger).toMatchObject({ status: 'failed', error: 'replicate refused' })

    const hangerJob = db.ai_jobs.find((j) => j.input?.stepKey === 'hanger')
    expect(hangerJob?.status).toBe('failed')
    expect(hangerJob?.error).toBe('replicate refused')
  })

  it('caps concurrent mockup renders at 3 per product; extra shots queue for a free slot', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: ['white', 'navy', 'red'] },
          shots: {},
          approvals: {},
        },
      },
    })
    shootOneModelShot.mockResolvedValue({ url: 'https://cdn/model.png', check: { ok: true } })

    // Each call parks on an unresolved promise until the test releases it —
    // lets us observe exactly how many are in flight at once.
    const resolvers: Array<() => void> = []
    processMockupJob.mockImplementation(() => new Promise<void>((resolve) => resolvers.push(resolve)))

    // Default fan-out = product, hanger, model, details, color:white,
    // color:navy, color:red — 5 of those 7 are mockup-type (go through
    // processMockupJob); model/details don't.
    await queueStepShots('p1', 'user-1')

    await waitUntil(() => resolvers.length === 3)
    // Give any 4th call a chance to sneak in before asserting it didn't.
    await new Promise((r) => setTimeout(r, 5))
    expect(resolvers.length).toBe(3)
    expect(processMockupJob).toHaveBeenCalledTimes(3)

    // Release the 3 in-flight renders — the 2 queued ones should backfill.
    resolvers.splice(0).forEach((resolve) => resolve())
    await waitUntil(() => processMockupJob.mock.calls.length === 5)

    // Drain the last 2 so no state leaks into another test via the
    // module-level per-product slot map.
    resolvers.splice(0).forEach((resolve) => resolve())
  })
})

describe('redoShot', () => {
  it('keeps the old asset visible and resets approved=false, with a fresh job', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            hanger: { jobId: 'old-job', assetId: 'old-asset', url: 'https://cdn/old-hanger.png', approved: true, status: 'done' },
          },
          approvals: {},
        },
      },
    })

    const { job } = await redoShot('p1', 'user-1', 'hanger')
    expect(job.id).not.toBe('old-job')
    expect(job.status).toBe('running') // pre-claimed, not left 'queued' for the worker

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    expect(sf.shots.hanger?.approved).toBe(false)
    expect(sf.shots.hanger?.assetId).toBe('old-asset') // old asset kept until the redo lands
    expect(sf.shots.hanger?.jobId).toBe(job.id)
  })

  // "Retry with Flare" (David 2026-09-11). The engine rides on the job so the
  // renderer knows the admin asked for it BY NAME and must not quietly hand
  // back a flux render instead.
  it('stamps the forced engine on the job for a garment mockup', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
          shots: { hanger: { jobId: 'old-job', assetId: 'a', url: 'https://cdn/h.png', approved: true, status: 'done' } },
          approvals: {},
        },
      },
    })

    const { job } = await redoShot('p1', 'user-1', 'hanger', undefined, 'print-true')
    expect(db.ai_jobs.find((j: any) => j.id === job.id)?.input?.engine).toBe('print-true')
  })

  it('leaves the engine off a normal redo, so the default path is untouched', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
          shots: { hanger: { jobId: 'old-job', assetId: 'a', url: 'https://cdn/h.png', approved: true, status: 'done' } },
          approvals: {},
        },
      },
    })

    const { job } = await redoShot('p1', 'user-1', 'hanger')
    expect(db.ai_jobs.find((j: any) => j.id === job.id)?.input?.engine).toBeUndefined()
  })

  // A button that looks like it worked and did nothing is the same lie as a
  // mislabelled card, so the server refuses instead of silently ignoring it.
  it('refuses Flare on a card print-true cannot render', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
          shots: { model: { jobId: 'old-job', assetId: 'a', url: 'https://cdn/m.png', approved: true, status: 'done' } },
          approvals: {},
        },
      },
    })

    await expect(redoShot('p1', 'user-1', 'model', undefined, 'print-true')).rejects.toBeInstanceOf(
      StepFlowValidationError
    )
  })

  it('renders details synchronously when the product shot is done', async () => {
    // MUST-FIX #8: renderDetailsShot reads the mockup URL straight off
    // step_flow.shots.product (not a separate product_assets-by-role query)
    // so the "ready?" gate and the render use the SAME source of truth.
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: { title: 'Street Monkey' },
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: true, status: 'done', assetId: 'product-asset-1', url: 'https://cdn/ghost.png' },
            details: { approved: false, status: 'queued' },
          },
          approvals: {},
        },
      },
    })
    renderDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details.png', path: 'x', assetId: 'details-1' })

    const { job } = await redoShot('p1', 'user-1', 'details')
    expect(job.id).toBeNull()
    expect(job.status).toBe('done')
    expect(renderDetailsCard).toHaveBeenCalledWith(expect.objectContaining({ mockupUrl: 'https://cdn/ghost.png', garment: 'tshirt' }))

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    expect(sf.shots.details?.assetId).toBe('details-1')
    // MUST-FIX #8: stamps which product-shot assetId the card was built from.
    expect(sf.shots.details?.sourceAssetId).toBe('product-asset-1')
  })

  it('rejects redoing details before the product shot exists', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: { details: { approved: false, status: 'queued' } },
          approvals: {},
        },
      },
    })
    await expect(redoShot('p1', 'user-1', 'details')).rejects.toBeInstanceOf(StepFlowValidationError)
  })

  // David 2026-09-08: "keep the adult and add a kid ... or even what if i want
  // a family all wearing the shirts."
  describe('addModelShot — more than one person on a listing', () => {
    it('adds a second on-person shot without touching the first', async () => {
      seedProduct({
        metadata: {
          step_flow: {
            version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
            shots: { model: { assetId: 'adult-shot', url: 'https://cdn/adult.png', approved: true, status: 'done' } },
            approvals: {},
          },
        },
      })
      shootOneModelShot.mockResolvedValue({ url: 'https://cdn/kid.png', check: { ok: true } })

      const { job } = await addModelShot('p1', 'user-1', 'known-subject')
      expect(job.key).toBe('model:2')

      await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots['model:2']?.status === 'done')
      const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
      // The adult shot is untouched — still approved, same asset.
      expect(sf.shots.model).toMatchObject({ assetId: 'adult-shot', approved: true, status: 'done' })
      // ...and the new one landed in its own gallery slot with its own cast.
      expect(sf.shots['model:2']?.casting).toMatchObject({ subjectId: 'known-subject' })
      expect(db.product_assets.some((a) => a.asset_role === 'mockup_model_2')).toBe(true)
    })

    it('keeps allocating fresh slots and can remove an added one', async () => {
      seedProduct({
        metadata: {
          step_flow: {
            version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
            shots: {
              model: { approved: true, status: 'done' },
              'model:2': { approved: true, status: 'done' },
            },
            approvals: {},
          },
        },
      })
      shootOneModelShot.mockResolvedValue({ url: 'https://cdn/third.png', check: { ok: true } })

      const { job } = await addModelShot('p1', 'user-1')
      expect(job.key).toBe('model:3')

      await removeModelShot('p1', 'model:3' as any)
      expect(getStepFlow(db.products.find((p) => p.id === 'p1')!).shots['model:3']).toBeUndefined()
      // The first on-person shot is part of every listing — it is redone, never dropped.
      await expect(removeModelShot('p1', 'model' as any)).rejects.toBeInstanceOf(StepFlowValidationError)
    })

    it('routes an added shot to its own asset role', () => {
      expect(roleForShotKey('model' as any)).toBe('mockup_model_1')
      expect(roleForShotKey('model:2' as any)).toBe('mockup_model_2')
      expect(roleForShotKey('model:7' as any)).toBe('mockup_model_7')
    })
  })

  // David 2026-09-08: "I should be able to say who I want the mock up to be."
  describe('with a subjectId (the admin picks the model)', () => {
    it('skips castForDesign and records a manual casting decision', async () => {
      seedProduct()
      shootOneModelShot.mockResolvedValue({ url: 'https://cdn/model.png', check: { ok: true } })

      await redoShot('p1', 'user-1', 'model', 'known-subject')
      await waitUntil(() => getStepFlow(db.products.find((p) => p.id === 'p1')!).shots.model?.status === 'done')

      expect(castForDesign).not.toHaveBeenCalled()
      expect(manualCast).toHaveBeenCalledWith('known-subject', 'tshirt')
      const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
      expect(sf.casting).toMatchObject({ subjectId: 'known-subject', source: 'manual' })
      expect(shootOneModelShot).toHaveBeenCalledWith(
        'p1', 'user-1',
        expect.objectContaining({ cast: { subjects: ['known-subject'] } })
      )
    })

    it('rejects an id that is not castable on this garment, before creating a job', async () => {
      seedProduct()
      const jobsBefore = db.ai_jobs.length
      await expect(redoShot('p1', 'user-1', 'model', 'not-a-real-subject')).rejects.toBeInstanceOf(StepFlowValidationError)
      expect(db.ai_jobs.length).toBe(jobsBefore) // failed validation before any job was inserted
      expect(shootOneModelShot).not.toHaveBeenCalled()
    })

    it('rejects a subjectId on any shot other than the on-person one', async () => {
      seedProduct({
        metadata: {
          step_flow: {
            version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
            shots: { hanger: { assetId: 'a1', url: 'https://cdn/a1.png', approved: true, status: 'done' } },
            approvals: {},
          },
        },
      })
      await expect(redoShot('p1', 'user-1', 'hanger', 'known-subject')).rejects.toBeInstanceOf(StepFlowValidationError)
    })
  })
})

describe('approveShot', () => {
  it('validates that assetId belongs to the product', async () => {
    seedProduct()
    db.product_assets.push({ id: 'other-asset', product_id: 'OTHER-PRODUCT', url: 'https://cdn/x.png' })
    await expect(approveShot('p1', 'hanger', true, 'other-asset')).rejects.toBeInstanceOf(StepFlowValidationError)
  })

  it('stamps approvals.mockups once every tracked shot is approved or failed', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: false, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: false, status: 'done', assetId: 'a2', url: 'https://cdn/a2.png' },
            model: { approved: false, status: 'failed', error: 'boom' },
            details: { approved: false, status: 'done', assetId: 'a3', url: 'https://cdn/a3.png' },
          },
          approvals: {},
        },
      },
    })

    await approveShot('p1', 'product', true)
    await approveShot('p1', 'hanger', true)
    const { step_flow } = await approveShot('p1', 'details', true)

    // model is 'failed' (skippable) — approving the other three should be
    // enough to stamp the group approval.
    expect(step_flow.approvals.mockups).toBeTruthy()
  })

  // MUST-FIX #2
  it('treats an explicitly skipped shot as settled for the group approval, without marking it approved', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: false, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: false, status: 'failed', error: 'design flagged' },
            model: { approved: false, status: 'done', assetId: 'a3', url: 'https://cdn/a3.png' },
            details: { approved: false, status: 'done', assetId: 'a4', url: 'https://cdn/a4.png' },
          },
          approvals: {},
        },
      },
    })

    await approveShot('p1', 'product', true)
    await approveShot('p1', 'hanger', false, undefined, true) // explicit skip — the admin looked at the QA flag and moved on
    await approveShot('p1', 'model', true)
    const { step_flow } = await approveShot('p1', 'details', true)

    expect(step_flow.shots.hanger).toMatchObject({ approved: false, skipped: true })
    expect(step_flow.approvals.mockups).toBeTruthy()
  })

  // MUST-FIX #1a/#1b — this is exactly the "Approve all" race: N calls fire
  // in parallel for DIFFERENT keys on the SAME product. Under the old
  // read-modify-write-with-no-lock implementation, every call read the same
  // starting snapshot and only the last write survived — this would have
  // failed with only one of the four approvals persisted.
  it('persists every key from N parallel approveShot calls (simulates "Approve all")', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: false, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: false, status: 'done', assetId: 'a2', url: 'https://cdn/a2.png' },
            model: { approved: false, status: 'done', assetId: 'a3', url: 'https://cdn/a3.png' },
            details: { approved: false, status: 'done', assetId: 'a4', url: 'https://cdn/a4.png' },
          },
          approvals: {},
        },
      },
    })

    await Promise.all([
      approveShot('p1', 'product', true),
      approveShot('p1', 'hanger', true),
      approveShot('p1', 'model', true),
      approveShot('p1', 'details', true),
    ])

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    expect(sf.shots.product?.approved).toBe(true)
    expect(sf.shots.hanger?.approved).toBe(true)
    expect(sf.shots.model?.approved).toBe(true)
    expect(sf.shots.details?.approved).toBe(true)
    expect(sf.approvals.mockups).toBeTruthy()
  })

  // MUST-FIX #1c: the new batch route's underlying function, exercised
  // directly — "Approve all" is meant to call this ONCE instead of firing N
  // parallel approveShot calls.
  it('approveShotsBatch approves every listed key in one locked write', async () => {
    seedProduct({
      metadata: {
        step_flow: {
          version: 1,
          idea: '',
          brief: null,
          garment: 'tshirt',
          colors: { primary: 'black', extras: [] },
          shots: {
            product: { approved: false, status: 'done', assetId: 'a1', url: 'https://cdn/a1.png' },
            hanger: { approved: false, status: 'done', assetId: 'a2', url: 'https://cdn/a2.png' },
          },
          approvals: {},
        },
      },
    })

    const { step_flow } = await approveShotsBatch('p1', [
      { key: 'product', approved: true },
      { key: 'hanger', approved: true },
    ])
    expect(step_flow.shots.product?.approved).toBe(true)
    expect(step_flow.shots.hanger?.approved).toBe(true)
  })
})

describe('resolveStepFlow', () => {
  // Every mutation now goes through patchShotState's lock (re-reads/writes
  // the real `db.products` row), so — unlike the old blind-whole-object-save
  // version — these fixtures must actually be seeded into `db.products`
  // whenever the test expects a write (a "touched" case).

  it('promotes a shot to done once its job succeeds and the asset has landed', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'succeeded' }]
    const assets = [{ id: 'asset-1', asset_role: 'mockup_hanger', url: 'https://cdn/hanger.png', created_at: '2026-01-01' }]

    const sf = await resolveStepFlow(product as any, assets, jobs)
    expect(sf.shots.hanger).toMatchObject({ status: 'done', assetId: 'asset-1', url: 'https://cdn/hanger.png' })
  })

  it('reports the engine from the asset that landed, not from what was queued', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'succeeded' }]
    const assets = [{ id: 'asset-1', asset_role: 'mockup_hanger', url: 'https://cdn/hanger.png', created_at: '2026-01-01',
      metadata: { model_id: 'black-forest-labs/flux-2-pro' } }]

    const sf = await resolveStepFlow(product as any, assets, jobs)
    expect(sf.shots.hanger?.engine).toBe('black-forest-labs/flux-2-pro')
  })

  // The regression David hit: a build whose cards were all already 'done'
  // gets no further poll, so a stamp-only implementation left every label
  // blank forever. The engine has to come out of the assets in hand.
  it('reports the engine on a settled build that was never stamped', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: true, status: 'done' as const, assetId: 'asset-1', url: 'https://cdn/hanger.png' } },
      approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'succeeded' }]
    const assets = [{ id: 'asset-1', asset_role: 'mockup_hanger', url: 'https://cdn/hanger.png', created_at: '2026-01-01',
      metadata: { model_id: 'print-true/openai/gpt-image-2.5-flare+composite' } }]

    const sf = await resolveStepFlow(product as any, assets, jobs)
    expect(sf.shots.hanger?.engine).toBe('print-true/openai/gpt-image-2.5-flare+composite')
  })

  it('leaves the engine unset when the asset recorded no model', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'succeeded' }]
    const assets = [{ id: 'asset-1', asset_role: 'mockup_hanger', url: 'https://cdn/hanger.png', created_at: '2026-01-01' }]

    const sf = await resolveStepFlow(product as any, assets, jobs)
    expect(sf.shots.hanger?.engine).toBeUndefined()
  })

  it('calls a details card composed rather than leaving it blank', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: {
        product: { approved: true, status: 'done' as const, assetId: 'asset-p', url: 'https://cdn/p.png' },
        details: { approved: true, status: 'done' as const, assetId: 'asset-d', url: 'https://cdn/d.png', sourceAssetId: 'asset-p' },
      },
      approvals: {},
    } } }
    db.products.push(product)
    const assets = [
      { id: 'asset-p', asset_role: 'mockup_ghost_mannequin', url: 'https://cdn/p.png', created_at: '2026-01-01' },
      { id: 'asset-d', asset_role: 'mockup_details', url: 'https://cdn/d.png', created_at: '2026-01-01' },
    ]

    const sf = await resolveStepFlow(product as any, assets, [])
    expect(sf.shots.details?.engine).toBe('local/details-card')
  })

  it('marks a shot failed when its job failed', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'failed', error: 'model refused' }]
    const sf = await resolveStepFlow(product as any, [], jobs)
    expect(sf.shots.hanger).toMatchObject({ status: 'failed', error: 'model refused' })
  })

  // MUST-FIX #11
  it('fails a job that succeeded but landed no asset under its role', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-1', status: 'succeeded' }]
    const sf = await resolveStepFlow(product as any, [], jobs) // no matching asset in `assets`
    expect(sf.shots.hanger).toMatchObject({ status: 'failed', error: 'render finished, no asset landed' })
  })

  // MUST-FIX #11
  it('fails a shot stuck running for more than 15 minutes', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { hanger: { jobId: 'job-1', approved: false, status: 'running' as const } }, approvals: {},
    } } }
    db.products.push(product)
    const staleCreatedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    const jobs = [{ id: 'job-1', status: 'running', created_at: staleCreatedAt }]
    const sf = await resolveStepFlow(product as any, [], jobs)
    expect(sf.shots.hanger).toMatchObject({ status: 'failed', error: 'stale — no result after 15 minutes, redo this shot' })
  })

  it('leaves details queued (not failed) when the product shot has not landed yet', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: { details: { approved: false, status: 'queued' as const } }, approvals: {},
    } } }
    const sf = await resolveStepFlow(product as any, [], [])
    expect(sf.shots.details?.status).toBe('queued')
    expect(renderDetailsCard).not.toHaveBeenCalled()
  })

  it('renders details once the product shot is done, and stamps sourceAssetId', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: { title: 'x' }, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: {
        product: { approved: true, status: 'done' as const, assetId: 'ga1', url: 'https://cdn/ghost.png' },
        details: { approved: false, status: 'queued' as const },
      },
      approvals: {},
    } } }
    db.products.push(product)
    renderDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details.png', path: 'x', assetId: 'd1' })

    const sf = await resolveStepFlow(product as any, [], [])
    expect(sf.shots.details).toMatchObject({ status: 'done', assetId: 'd1', url: 'https://cdn/details.png', sourceAssetId: 'ga1' })
  })

  // MUST-FIX #8: a redo of the product shot (new assetId) must re-render an
  // already-'done' details card instead of leaving it showing the old take.
  it('re-renders details when the product shot has been redone (assetId changed)', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: { title: 'x' }, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: {
        product: { approved: true, status: 'done' as const, assetId: 'ga2-new', url: 'https://cdn/ghost-new.png' },
        details: { approved: true, status: 'done' as const, assetId: 'd1', url: 'https://cdn/details.png', sourceAssetId: 'ga1-old' },
      },
      approvals: {},
    } } }
    db.products.push(product)
    renderDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details-2.png', path: 'x', assetId: 'd2' })

    const sf = await resolveStepFlow(product as any, [], [])
    expect(renderDetailsCard).toHaveBeenCalledWith(expect.objectContaining({ mockupUrl: 'https://cdn/ghost-new.png' }))
    expect(sf.shots.details).toMatchObject({ assetId: 'd2', sourceAssetId: 'ga2-new' })
  })

  // Follow-up to MUST-FIX #8 above: that test pre-seeded `product` as already
  // 'done' with the new assetId, which never exercised the SAME poll where the
  // redo's job transitions running -> succeeded. `product` sorts before
  // `details` in `Object.keys(stepFlow.shots)`, so within one resolveStepFlow
  // call the loop resolves `product` to 'done' first and must hand `details`
  // that FRESH state, not the snapshot read at the top of the function — the
  // in-memory `stepFlow` is otherwise stale for the rest of this call, and the
  // client's poll loop stops the instant both shots report a terminal status
  // (hasNonTerminalWork), so a details re-render deferred to "next poll" would
  // never actually get a next poll and the card would stay stuck on the old take.
  it('re-renders details in the SAME poll that resolves the redone product job (no stale one-poll lag)', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: { title: 'x' }, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: {
        // Old asset stays visible while the redo is in flight (see redoShot's
        // comment) — status is 'running', but assetId/url still point at the
        // pre-redo take until the job resolves.
        product: { approved: false, status: 'running' as const, jobId: 'job-redo', assetId: 'ga1-old', url: 'https://cdn/ghost-old.png' },
        details: { approved: true, status: 'done' as const, assetId: 'd1', url: 'https://cdn/details.png', sourceAssetId: 'ga1-old' },
      },
      approvals: {},
    } } }
    db.products.push(product)
    const jobs = [{ id: 'job-redo', status: 'succeeded' }]
    const assets = [{ id: 'ga2-new', asset_role: 'mockup_ghost_mannequin', url: 'https://cdn/ghost-new.png', created_at: '2026-01-02' }]
    renderDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details-2.png', path: 'x', assetId: 'd2' })

    const sf = await resolveStepFlow(product as any, assets, jobs)

    expect(sf.shots.product).toMatchObject({ status: 'done', assetId: 'ga2-new', url: 'https://cdn/ghost-new.png' })
    expect(renderDetailsCard).toHaveBeenCalledWith(expect.objectContaining({ mockupUrl: 'https://cdn/ghost-new.png' }))
    expect(sf.shots.details).toMatchObject({ status: 'done', assetId: 'd2', url: 'https://cdn/details-2.png', sourceAssetId: 'ga2-new' })
  })

  // MUST-FIX #2
  it('marks details failed, without attempting to render, when the product shot itself failed', async () => {
    const product = { id: 'p1', category: 't-shirts', metadata: { step_flow: {
      version: 1, idea: '', brief: null, garment: 'tshirt' as const, colors: { primary: 'black' as const, extras: [] },
      shots: {
        product: { approved: false, status: 'failed' as const, error: 'model refused' },
        details: { approved: false, status: 'queued' as const },
      },
      approvals: {},
    } } }
    db.products.push(product)

    const sf = await resolveStepFlow(product as any, [], [])
    expect(sf.shots.details).toMatchObject({ status: 'failed', error: 'source shot failed — nothing to render' })
    expect(renderDetailsCard).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Metal prints lane (design doc §14, David 2026-09-02) — a completely
// different shot set from garments: scene:<size> per SELECTED panel size
// (no product/hanger/model/color:* keys) plus a metal-variant details card,
// composed from the largest selected size's scene.
// ---------------------------------------------------------------------------

describe('defaultMetalShotKeys', () => {
  it('is one scene:<size> per selected size, smallest first, plus details', () => {
    expect(defaultMetalShotKeys(['8x10', '4x6'])).toEqual(['scene:4x6', 'scene:8x10', 'details'])
  })

  it('is just the one selected size plus details', () => {
    expect(defaultMetalShotKeys(['4x6'])).toEqual(['scene:4x6', 'details'])
  })

  it('is just details when no sizes are selected', () => {
    expect(defaultMetalShotKeys([])).toEqual(['details'])
  })
})

describe('roleForShotKey — metal', () => {
  it('maps scene:<size> to mockup_metal_<size>, with no garment needed', () => {
    expect(roleForShotKey('scene:4x6')).toBe('mockup_metal_4x6')
    expect(roleForShotKey('scene:8x10')).toBe('mockup_metal_8x10')
    expect(roleForShotKey('details')).toBe('mockup_details')
  })

  it('still throws for a "product" key with no garment', () => {
    expect(() => roleForShotKey('product')).toThrow(/garment is required/)
  })
})

describe('queueStepShots — metal', () => {
  it('queues one scene job per selected size with mockupRole pinning, and defers details', async () => {
    seedMetalProduct()

    const { jobs } = await queueStepShots('p1', 'user-1')
    const keys = jobs.map((j) => j.key)
    expect(keys).toEqual(['scene:4x6', 'scene:8x10', 'details'])

    const details = jobs.find((j) => j.key === 'details')!
    expect(details.jobId).toBeNull()

    const smallJob = db.ai_jobs.find((j) => j.input?.stepKey === 'scene:4x6')
    expect(smallJob?.type).toBe('replicate_mockup_v2')
    expect(smallJob?.input?.template).toBe('metal_shelf')
    expect(smallJob?.input?.metalSize).toBe('4x6')
    expect(smallJob?.input?.mockupRole).toBe('mockup_metal_4x6')
    expect(smallJob?.input?.printPlacement).toBe('not-applicable')

    const largeJob = db.ai_jobs.find((j) => j.input?.stepKey === 'scene:8x10')
    expect(largeJob?.input?.template).toBe('metal_wall')
    expect(largeJob?.input?.metalSize).toBe('8x10')
    expect(largeJob?.input?.mockupRole).toBe('mockup_metal_8x10')

    // Never a garment-flow key.
    expect(keys).not.toContain('product')
    expect(keys).not.toContain('hanger')
    expect(keys).not.toContain('model')
    expect(keys.some((k) => k.startsWith('color:'))).toBe(false)

    const savedProduct = db.products.find((p) => p.id === 'p1')!
    const sf = getStepFlow(savedProduct)
    expect(sf.shots['scene:4x6' as any]?.status).toBe('running')
    expect(sf.shots.details).toEqual({ status: 'queued', error: undefined, approved: false })

    await waitUntil(() => processMockupJob.mock.calls.length === 2)
    const calledIds = processMockupJob.mock.calls.map((args: any[]) => args[0]?.id)
    expect(calledIds.sort()).toEqual([smallJob!.id, largeJob!.id].sort())
  })

  it('queues only the one selected size when just one is picked', async () => {
    seedMetalProduct({ metadata: { step_flow: { version: 1, idea: 'x', brief: { title: 'x', productKind: 'metal' }, sizes: ['4x6'], shots: {}, approvals: {} } } })
    const { jobs } = await queueStepShots('p1', 'user-1')
    expect(jobs.map((j) => j.key)).toEqual(['scene:4x6', 'details'])
  })

  it('throws a StepFlowValidationError when no sizes have been selected yet', async () => {
    seedMetalProduct({ metadata: { step_flow: { version: 1, idea: 'x', brief: { title: 'x', productKind: 'metal' }, shots: {}, approvals: {} } } })
    await expect(queueStepShots('p1', 'user-1')).rejects.toThrow(StepFlowValidationError)
  })
})

describe('redoShot — metal', () => {
  it('re-queues a single scene job, keeping the old asset in place until the redo lands', async () => {
    seedMetalProduct({
      metadata: {
        step_flow: {
          version: 1, idea: 'x', brief: { title: 'x', productKind: 'metal' }, sizes: ['4x6', '8x10'],
          shots: { 'scene:4x6': { approved: true, status: 'done', assetId: 'old-1', url: 'https://cdn/old-4x6.png' } },
          approvals: {},
        },
      },
    })

    const { job } = await redoShot('p1', 'user-1', 'scene:4x6' as any)
    expect(job.status).toBe('running')

    const sf = getStepFlow(db.products.find((p) => p.id === 'p1')!)
    // Old asset/url survive until the (mocked, async) render lands.
    expect(sf.shots['scene:4x6' as any]?.assetId).toBe('old-1')
    expect(sf.shots['scene:4x6' as any]?.approved).toBe(false)
  })

  it('rejects an unknown key for the currently selected sizes', async () => {
    seedMetalProduct({ metadata: { step_flow: { version: 1, idea: 'x', brief: { title: 'x', productKind: 'metal' }, sizes: ['4x6'], shots: {}, approvals: {} } } })
    await expect(redoShot('p1', 'user-1', 'scene:8x10' as any)).rejects.toThrow(/Unknown shot key/)
  })
})

describe('resolveStepFlow — metal details card', () => {
  it('renders the metal details card from the LARGEST selected size once it is done', async () => {
    const product = {
      id: 'p1',
      category: 'metal-art',
      metadata: {
        step_flow: {
          version: 1, idea: 'x', brief: { title: 'Aurora Wolf', productKind: 'metal' }, sizes: ['4x6', '8x10'],
          shots: {
            'scene:4x6': { approved: true, status: 'done', assetId: 's46', url: 'https://cdn/4x6.png' },
            'scene:8x10': { approved: true, status: 'done', assetId: 's810', url: 'https://cdn/8x10.png' },
            details: { approved: false, status: 'queued' },
          },
          approvals: {},
        },
      },
    }
    db.products.push(product)
    renderMetalDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details.png', path: 'x', assetId: 'd1' })

    const sf = await resolveStepFlow(product as any, [], [])

    expect(renderMetalDetailsCard).toHaveBeenCalledWith(
      expect.objectContaining({ mockupUrl: 'https://cdn/8x10.png', sizes: ['4x6', '8x10'], title: 'Aurora Wolf' })
    )
    expect(sf.shots.details).toMatchObject({ status: 'done', assetId: 'd1', url: 'https://cdn/details.png', sourceAssetId: 's810' })
  })

  it('falls back to the smaller size when only it is done', async () => {
    const product = {
      id: 'p1',
      category: 'metal-art',
      metadata: {
        step_flow: {
          version: 1, idea: 'x', brief: { title: 'Aurora Wolf', productKind: 'metal' }, sizes: ['4x6', '8x10'],
          shots: {
            'scene:4x6': { approved: true, status: 'done', assetId: 's46', url: 'https://cdn/4x6.png' },
            'scene:8x10': { approved: false, status: 'running' },
            details: { approved: false, status: 'queued' },
          },
          approvals: {},
        },
      },
    }
    db.products.push(product)
    renderMetalDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details.png', path: 'x', assetId: 'd1' })

    await resolveStepFlow(product as any, [], [])
    expect(renderMetalDetailsCard).toHaveBeenCalledWith(expect.objectContaining({ mockupUrl: 'https://cdn/4x6.png' }))
  })

  it('never touches renderDetailsCard (the garment card) for a metal product', async () => {
    const product = {
      id: 'p1',
      category: 'metal-art',
      metadata: {
        step_flow: {
          version: 1, idea: 'x', brief: { title: 'x', productKind: 'metal' }, sizes: ['4x6'],
          shots: {
            'scene:4x6': { approved: true, status: 'done', assetId: 's46', url: 'https://cdn/4x6.png' },
            details: { approved: false, status: 'queued' },
          },
          approvals: {},
        },
      },
    }
    db.products.push(product)
    renderMetalDetailsCard.mockResolvedValue({ buffer: Buffer.from(''), url: 'https://cdn/details.png', path: 'x', assetId: 'd1' })

    await resolveStepFlow(product as any, [], [])
    expect(renderDetailsCard).not.toHaveBeenCalled()
  })
})

describe('buildApprovedGallery — metal ordering', () => {
  const metalFlowWith = (shots: Record<string, any>): any => ({
    version: 1,
    idea: '',
    brief: { title: 'x', productKind: 'metal' },
    sizes: ['4x6', '8x10'],
    shots,
    approvals: {},
  })

  it('orders 8x10 before 4x6 before details, per the shared ROLE_ORDER', () => {
    const sf = metalFlowWith({
      'scene:4x6': { approved: true, status: 'done', assetId: 'a1', url: 'small.png' },
      'scene:8x10': { approved: true, status: 'done', assetId: 'a2', url: 'large.png' },
      details: { approved: true, status: 'done', assetId: 'a3', url: 'details.png' },
    })
    const assets = [
      { id: 'a3', asset_role: 'mockup_details', url: 'details.png', created_at: '2026-01-01' },
      { id: 'a1', asset_role: 'mockup_metal_4x6', url: 'small.png', created_at: '2026-01-01' },
      { id: 'a2', asset_role: 'mockup_metal_8x10', url: 'large.png', created_at: '2026-01-01' },
    ]
    const { images, approvedFlowCount } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['large.png', 'small.png', 'details.png'])
    expect(approvedFlowCount).toBe(3)
  })

  it('excludes an unapproved metal scene the same way a garment shot is excluded', () => {
    const sf = metalFlowWith({
      'scene:4x6': { approved: false, status: 'done', assetId: 'a1', url: 'small.png' },
      'scene:8x10': { approved: true, status: 'done', assetId: 'a2', url: 'large.png' },
    })
    const assets = [
      { id: 'a1', asset_role: 'mockup_metal_4x6', url: 'small.png', created_at: '2026-01-01' },
      { id: 'a2', asset_role: 'mockup_metal_8x10', url: 'large.png', created_at: '2026-01-01' },
    ]
    const { images } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['large.png'])
  })
})

describe('buildApprovedGallery — metal prints lead with the artwork', () => {
  // David 2026-09-02 (first Golden Gate metal print): the flow "didn't put
  // the main image in the product details, just the mockups". A metal panel
  // IS the flat art, so the watermarked design is the hero, then the wall
  // (8x10) and desk (4x6) scenes, then the details card — METAL_ROLE_ORDER.
  const metalFlow = (shots: Record<string, any>): any => ({
    version: 1,
    idea: 'golden gate',
    brief: { title: 'Golden Gate', productKind: 'metal' },
    productKind: 'metal',
    sizes: ['4x6', '8x10'],
    shots,
    approvals: {},
  })

  it('orders design_watermarked → 8x10 scene → 4x6 scene → details', () => {
    const sf = metalFlow({
      'scene:4x6': { approved: true, status: 'done', assetId: 's4', url: 'desk.png' },
      'scene:8x10': { approved: true, status: 'done', assetId: 's8', url: 'wall.png' },
      details: { approved: true, status: 'done', assetId: 'd1', url: 'details.png' },
    })
    const assets = [
      { id: 'd1', asset_role: 'mockup_details', url: 'details.png', created_at: '2026-01-01' },
      { id: 's4', asset_role: 'mockup_metal_4x6', url: 'desk.png', created_at: '2026-01-01' },
      { id: 's8', asset_role: 'mockup_metal_8x10', url: 'wall.png', created_at: '2026-01-01' },
      { id: 'w1', asset_role: 'design_watermarked', url: 'art-wm.png', created_at: '2026-01-01' },
    ]
    const { images, approvedFlowCount } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['art-wm.png', 'wall.png', 'desk.png', 'details.png'])
    expect(approvedFlowCount).toBe(3)
  })

  it('never surfaces the RAW source design — only the watermarked copy can lead', () => {
    const sf = metalFlow({ 'scene:8x10': { approved: true, status: 'done', assetId: 's8', url: 'wall.png' } })
    const assets = [
      { id: 'src', kind: 'source', asset_role: 'design', url: 'raw.png', created_at: '2026-01-01' },
      { id: 's8', asset_role: 'mockup_metal_8x10', url: 'wall.png', created_at: '2026-01-01' },
    ]
    const { images } = buildApprovedGallery(sf, assets)
    expect(images).toEqual(['wall.png'])
  })

  it('keeps garments mockup-first with the watermarked design LAST', () => {
    const sf: any = {
      version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
      shots: { product: { approved: true, status: 'done', assetId: 'a1', url: 'ghost.png' } },
      approvals: {},
    }
    const assets = [
      { id: 'w1', asset_role: 'design_watermarked', url: 'wm.png', created_at: '2026-01-01' },
      { id: 'a1', asset_role: 'mockup_ghost_mannequin', url: 'ghost.png', created_at: '2026-01-01' },
    ]
    expect(buildApprovedGallery(sf, assets).images).toEqual(['ghost.png', 'wm.png'])
  })
})

describe('failStalledShot', () => {
  // The recovery half of worker/step-flow-stall-sweep.ts. These renders run
  // inline in the API process, so the sweep is always racing a render that may
  // still be alive — every case below is about not lying to the admin.
  const withModel = (model: Record<string, any>) => ({
    metadata: {
      step_flow: {
        version: 1,
        idea: '',
        brief: null,
        garment: 'tshirt',
        colors: { primary: 'black', extras: [] },
        shots: { model, hanger: { approved: false, status: 'done', url: 'https://cdn/h.png' } },
        approvals: {},
      },
    },
  })

  it('fails a shot still stuck in flight, with a message the admin can act on', async () => {
    seedProduct(withModel({ approved: false, status: 'running', jobId: 'j1' }))

    const changed = await failStalledShot('p1', 'model', 'interrupted — hit Redo')

    expect(changed).toBe(true)
    const shots = getStepFlow(db.products[0]).shots
    expect(shots.model.status).toBe('failed')
    expect(shots.model.error).toBe('interrupted — hit Redo')
    // The job id survives so the card can still be traced back to its render.
    expect(shots.model.jobId).toBe('j1')
  })

  it('recovers a shot that never got past queued', async () => {
    seedProduct(withModel({ approved: false, status: 'queued' }))
    expect(await failStalledShot('p1', 'model', 'interrupted')).toBe(true)
    expect(getStepFlow(db.products[0]).shots.model.status).toBe('failed')
  })

  it('does NOT clobber a shot that landed while the sweep was deciding', async () => {
    // The whole reason this is guarded: the inline render can finish between
    // the sweep's query and this write. Overwriting 'done' would replace a
    // photo we already paid for with a red error card.
    seedProduct(withModel({ approved: false, status: 'done', url: 'https://cdn/m.png', assetId: 'a9' }))

    const changed = await failStalledShot('p1', 'model', 'interrupted')

    expect(changed).toBe(false)
    const shot = getStepFlow(db.products[0]).shots.model
    expect(shot.status).toBe('done')
    expect(shot.url).toBe('https://cdn/m.png')
    expect(shot.error).toBeUndefined()
  })

  it('leaves an already-failed shot and its original reason alone', async () => {
    // A shot that failed design-fidelity QA carries the reason the admin needs
    // in order to decide what to redo. A stall message would erase it.
    seedProduct(withModel({ approved: false, status: 'failed', error: 'design QA: text is wrong' }))

    expect(await failStalledShot('p1', 'model', 'interrupted')).toBe(false)
    expect(getStepFlow(db.products[0]).shots.model.error).toBe('design QA: text is wrong')
  })

  it('touches only the stalled slot, never its siblings', async () => {
    seedProduct(withModel({ approved: false, status: 'running' }))

    await failStalledShot('p1', 'model', 'interrupted')

    expect(getStepFlow(db.products[0]).shots.hanger).toEqual({
      approved: false,
      status: 'done',
      url: 'https://cdn/h.png',
    })
  })

  it('is a no-op for a slot that does not exist', async () => {
    seedProduct(withModel({ approved: false, status: 'running' }))
    expect(await failStalledShot('p1', 'model:7', 'interrupted')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Back view for two-sided products (David 2026-09-21: "since its a front and
// back it should mock up a front n back").
//
// The Step Flow never shot the back at all — its default set was
// product/hanger/model/details/colors. A front-and-back product whose listing
// only ever shows the front is a listing that cannot sell the back.
// ---------------------------------------------------------------------------
describe('back view for two-sided products', () => {
  const colors = { primary: 'black' as const, extras: [] }

  it('is absent for an ordinary front-only product', () => {
    expect(defaultShotKeys(colors, { print_locations: ['front_image'], metadata: {} })).toEqual([
      'product', 'hanger', 'model', 'details',
    ])
  })

  it('is absent when no product row is supplied — no silent change for old callers', () => {
    expect(defaultShotKeys(colors)).toEqual(['product', 'hanger', 'model', 'details'])
  })

  it('appears when the product offers a back placement', () => {
    const keys = defaultShotKeys(colors, { print_locations: ['front_image', 'back_image'], metadata: {} })
    expect(keys).toContain('back')
  })

  it('appears when back ARTWORK is tagged, even if the placement list is missing it', () => {
    // Tagged artwork with no placement is a data slip, not a reason to skip
    // the photo.
    const keys = defaultShotKeys(colors, {
      print_locations: ['front_image'],
      metadata: { print_artwork: { back_image: 'https://cdn/back.png' } },
    })
    expect(keys).toContain('back')
  })

  it('appears for a front-back print_placement', () => {
    const keys = defaultShotKeys(colors, { print_locations: [], metadata: { print_placement: 'front-back' } })
    expect(keys).toContain('back')
  })

  it('sits after the core shots and before the extra colours', () => {
    const keys = defaultShotKeys(
      { primary: 'black', extras: ['white'] },
      { print_locations: ['front_image', 'back_image'], metadata: {} }
    )
    expect(keys).toEqual(['product', 'hanger', 'model', 'details', 'back', 'color:white'])
  })

  it('maps to the gallery back-view role', () => {
    expect(roleForShotKey('back', 'tee')).toBe('mockup_back')
  })
})

describe('productPrintsOnBack / backArtworkUrl', () => {
  const BACK_REF = 'gs://imagine-this-printed-products/print-ready/p1/back.png'

  it('reads the tagged back artwork', async () => {
    await expect(backArtworkUrl({ metadata: { print_artwork: { back_image: 'https://cdn/b.png' } } })).resolves.toBe(
      'https://cdn/b.png'
    )
  })

  it('signs a stored press file, because a renderer cannot open gs://', async () => {
    await expect(backArtworkUrl({ metadata: { print_artwork: { back_image: BACK_REF } } })).resolves.toBe(
      'https://signed.test/print-ready/p1/back.png?Signature=fresh'
    )
  })

  it('returns null when nothing is tagged, so the shot falls back to the product design', async () => {
    await expect(backArtworkUrl({ metadata: {} })).resolves.toBeNull()
    await expect(backArtworkUrl({})).resolves.toBeNull()
  })

  it('counts a stored reference as a back print', () => {
    expect(productPrintsOnBack({ metadata: { print_artwork: { back_image: BACK_REF } }, print_locations: ['front_image'] })).toBe(true)
  })

  function seedBackShot(backImage: string) {
    seedProduct({
      metadata: {
        print_artwork: { back_image: backImage },
        step_flow: {
          version: 1, idea: '', brief: null, garment: 'tshirt', colors: { primary: 'black', extras: [] },
          shots: { back: { jobId: 'old-job', assetId: 'old-asset', url: 'https://cdn/old-back.png', approved: true, status: 'done' } },
          approvals: {},
        },
      },
    })
  }

  it('renders the back shot from a fresh link, never the stored reference', async () => {
    seedBackShot(BACK_REF)
    const { job } = await redoShot('p1', 'user-1', 'back')
    const { input } = db.ai_jobs.find((j) => j.id === job.id)!
    expect(input.design_url).toBe('https://signed.test/print-ready/p1/back.png?Signature=fresh')
    expect(JSON.stringify(input)).not.toContain('gs://')
  })

  // Without design_url the worker renders the FRONT design on the back, which
  // looks plausible and is wrong. A failed signature has to be a failed shot.
  it('fails the back shot when the stored press file cannot be signed', async () => {
    seedBackShot(BACK_REF)
    signObjectInBucket.mockRejectedValueOnce(new Error('signing is down'))
    await expect(redoShot('p1', 'user-1', 'back')).rejects.toThrow(/back artwork/i)
    expect(db.ai_jobs.filter((j) => j.input?.stepKey === 'back')).toHaveLength(0)
  })

  it('does not claim a back print for a plain product', () => {
    expect(productPrintsOnBack({ metadata: {}, print_locations: ['front_image'] })).toBe(false)
  })
})
