// A 3D toy keeps its pictures at fixed names (3d-models/<id>/concept.png, front.png, tripo-preview), so a
// model that is run again saves over the old file. Google keeps serving that old file at its plain address
// for up to an hour (measured 2026-12-17, task 8d33af00): the customer would pay, see the old toy, and the
// next step would build from it.
//
// The real worker loop runs; only the rows, the engines and the bucket are fakes. The bucket sits behind a
// cache that answers the way Google's did.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { publicFileUrl } from '../services/public-file-url.js'

process.env.SUPABASE_URL = 'https://test-project.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.OPENAI_API_KEY ||= 'test-openai-key'

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const tables: Record<string, Row[]> = {}
  const rows = (t: string) => (tables[t] ??= [])
  const copy = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
  const read = (row: Row, path: string) => {
    const json = /^(\w+)->>(\w+)$/.exec(path)
    const v = json ? row[json[1]]?.[json[2]] : row[path]
    return v === undefined ? null : json && v !== null ? String(v) : v
  }
  let ids = 0
  const from = (table: string) => {
    let op = 'select', payload: any, cap = Infinity
    const keeps: Array<(r: Row) => boolean> = []
    const run = () => {
      if (op === 'insert' || op === 'upsert') {
        const made = [payload].flat().map((r: Row) => ({ id: `${table}-${++ids}`, created_at: new Date().toISOString(), ...copy(r) }))
        rows(table).push(...made)
        return copy(made)
      }
      const hit = rows(table).filter((r) => keeps.every((k) => k(r)))
      if (op === 'update') hit.forEach((r) => Object.assign(r, copy(payload)))
      return copy(hit.slice(0, cap))
    }
    const one = async () => ({ data: run()[0] ?? null, error: null })
    const keep = (k: (r: Row) => boolean) => (keeps.push(k), chain)
    const chain: any = {
      select: () => chain, order: () => chain, or: () => chain, like: () => chain, not: () => chain,
      insert: (v: any) => ((op = 'insert'), (payload = v), chain),
      upsert: (v: any) => ((op = 'upsert'), (payload = v), chain),
      update: (v: any) => ((op = 'update'), (payload = v), chain),
      limit: (n: number) => ((cap = n), chain),
      eq: (c: string, v: any) => keep((r) => String(read(r, c)) === String(v)),
      neq: (c: string, v: any) => keep((r) => read(r, c) !== v),
      in: (c: string, v: any[]) => keep((r) => v.includes(read(r, c))),
      is: (c: string, v: any) => keep((r) => read(r, c) === v),
      lt: (c: string, v: any) => keep((r) => read(r, c) !== null && read(r, c) < v),
      single: one, maybeSingle: one,
      then: (ok: any, no: any) => Promise.resolve().then(() => ({ data: run(), error: null })).then(ok, no),
    }
    return chain
  }
  return { tables, rows, from, bucket: new Map<string, string>(), edge: new Map<string, string>(), render: 0 }
})

const BUCKET = 'imagine-this-printed-main'
const save = async (path: string) => {
  h.bucket.set(path, `render ${h.render}`)
  return { publicUrl: publicFileUrl(BUCKET, path), path }
}
/** What a person's browser, or the next engine, gets back for an address. */
const open = (url: string) => {
  if (!h.edge.has(url)) h.edge.set(url, h.bucket.get(decodeURIComponent(new URL(url).pathname.replace(`/${BUCKET}/`, '')))!)
  return h.edge.get(url)
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: h.from } }))
vi.mock('replicate', () => ({
  default: class {
    predictions = { create: async () => ({ id: 'p1', status: 'starting' }) }
    wait = async () => ({ id: 'p1', status: 'succeeded', output: 'https://replicate.delivery/out.png' })
    run = async () => 'https://replicate.delivery/out.png'
  },
}))
vi.mock('../services/google-cloud-storage.js', async (original) => ({
  ...(await original<any>()),
  uploadImageFromUrl: (_url: string, path: string) => save(path),
  uploadImageFromBuffer: (_buf: Buffer, path: string) => save(path),
}))
vi.mock('../services/watermark.js', () => ({ addWatermark: async () => Buffer.from('png') }))
vi.mock('../services/print-palette.js', () => ({ extractPalette: async () => null }))
vi.mock('../services/tripo3d.js', async (original) => ({
  ...(await original<any>()),
  generateTripo3D: async () => ({
    glbUrl: 'https://tripo.test/model.glb',
    processingTimeSec: 90,
    modelMetadata: { provider: 'tripo', faceLimit: 1000, texture: 'none', quad: false, autoSized: true, model: 'v3' },
    rendererPreviewUrl: 'https://tripo.test/preview',
  }),
}))
vi.mock('../services/model-files.js', async (original) => ({
  ...(await original<any>()),
  storeModelFile: async () => 'gs://files/model.stl',
  storeModelFileFromUrl: async () => 'gs://files/model.glb',
}))
vi.mock('../services/glb-to-stl.js', () => ({ convertGlbToStl: async () => ({ stlBuffer: Buffer.from('stl'), triangleCount: 100 }) }))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn(async () => true) }))

const { processQueuedJobs } = await import('./ai-jobs-worker.js')

const USER = 'customer-1'
const MODEL = 'model-1'
const toy = () => h.tables.user_3d_models[0]

const run = async (type: string, input: Record<string, any>) => {
  h.render++
  const id = `job-${h.render}`
  h.rows('ai_jobs').push({
    id, type, status: 'queued', input: { model_id: MODEL, user_id: USER, ...input }, output: {},
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  })
  await processQueuedJobs()
  const job = h.rows('ai_jobs').find((j) => j.id === id)!
  expect({ status: job.status, error: job.error ?? null }).toEqual({ status: 'succeeded', error: null })
}

beforeEach(() => {
  for (const t of Object.keys(h.tables)) delete h.tables[t]
  h.tables.user_wallets = [{ id: 'wallet-1', user_id: USER, itc_balance: 5000 }]
  h.tables.user_3d_models = [{ id: MODEL, user_id: USER, status: 'queued', metadata: {} }]
  h.bucket.clear(); h.edge.clear(); h.render = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('a toy that is run again shows its new picture', () => {
  it.each([
    ['the concept', '3d_model_concept', { prompt: 'a red fox', style: 'realistic' }, () => [toy().concept_image_url]],
    ['all four angles', '3d_model_angles', { style: 'realistic', concept_image_url: 'https://cdn.example/c.png' }, () => Object.values(toy().angle_images as Record<string, string>)],
    ['the 3D preview', '3d_model_tripo_v2', { source_image_url: 'https://cdn.example/c.png', size_tier: 'small' }, () => [toy().metadata.preview_url]],
  ])('%s', async (_what, type, input, pictures) => {
    await run(type, input)
    expect(new Set(pictures().map(open))).toEqual(new Set(['render 1']))
    const files = [...h.bucket.keys()]

    await run(type, input)
    expect(new Set(pictures().map(open))).toEqual(new Set(['render 2']))
    // Same files as before: /toys and the private-mesh move both know them by name.
    expect([...h.bucket.keys()]).toEqual(files)
  })
})
