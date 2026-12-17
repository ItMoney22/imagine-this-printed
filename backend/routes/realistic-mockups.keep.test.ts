// Keeping a realistic mockup has to leave the picture there (task 98da8f88).
//
// The file sits at temp/designs/<name> and the keep path was made with replace('/temp/', ...), which
// never matched: the picture was copied onto itself and then deleted, 3 of 3 on live.
//
// The real router and the real storage service run here behind real auth. Only Supabase and Google's
// bucket are fakes, and both keep real state, so each test asks what a customer would: does the
// stored address still open?
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { File } from '@google-cloud/storage'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
const BUCKET = 'test-photos'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'
process.env.REPLICATE_API_TOKEN = 'test-replicate-token'
process.env.GCS_PROJECT_ID = 'test-project'
process.env.GCS_BUCKET_NAME = BUCKET

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }
  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands. Return an error to fail the call, or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
  }
  // A read hands back a copy, as PostgREST does: an aliased row would update itself.
  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))

  const query = (table: string) => {
    let op = 'select'
    let payload: any
    let readBack = false
    let cap = Infinity
    const filters: Array<(row: Row) => boolean> = []
    const rows = () => (state.tables[table] ??= [])
    const keep = (test: (row: Row) => boolean) => (filters.push(test), chain)

    const run = async () => {
      const failure = await state.intercept?.({ table, op, payload })
      if (failure) return { data: null, error: failure }
      if (op === 'insert') {
        const row = { id: `${table}-${++state.ids}`, ...clone(payload) }
        if (rows().some((other) => other.id === row.id)) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
        }
        rows().push(row)
        return { data: readBack ? [clone(row)] : null, error: null }
      }
      const hit = rows().filter((row) => filters.every((passes) => passes(row)))
      if (op === 'update') {
        hit.forEach((row) => Object.assign(row, clone(payload)))
        return { data: readBack ? clone(hit) : null, error: null }
      }
      return { data: clone(hit.slice(0, cap)), error: null }
    }
    const one = async (allowNone: boolean) => {
      const { data, error } = await run()
      if (error) return { data: null, error }
      if (data?.length === 1) return { data: data[0], error: null }
      if (allowNone && !data?.length) return { data: null, error: null }
      return { data: null, error: { code: 'PGRST116', message: 'not exactly one row' } }
    }

    const chain: any = {
      select: () => ((readBack = true), chain),
      insert: (value: unknown) => ((op = 'insert'), (payload = value), chain),
      update: (value: unknown) => ((op = 'update'), (payload = value), chain),
      eq: (column: string, value: unknown) => keep((row) => row[column] != null && String(row[column]) === String(value)),
      neq: (column: string, value: unknown) => keep((row) => row[column] != null && String(row[column]) !== String(value)),
      in: (column: string, values: unknown[]) => keep((row) => values.includes(row[column])),
      not: (column: string, _is: string, value: unknown) => keep((row) => (row[column] ?? null) !== value),
      limit: (count: number) => ((cap = count), chain),
      single: () => one(false),
      maybeSingle: () => one(true),
      then: (done: (value: unknown) => void, failed: (reason: unknown) => void) => run().then(done, failed),
    }
    return chain
  }
  return { state, query }
})

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (table: string) => db.query(table) } }))

// The bucket: what is in it, by path. Only these three calls leave the process.
const bucket = new Map<string, string>()
let beforeCopy: null | (() => void) = null
const gone = (path: string) => Object.assign(new Error(`No such object: ${BUCKET}/${path}`), { code: 404 })
vi.spyOn(File.prototype, 'copy').mockImplementation(async function (this: File, to: any) {
  beforeCopy?.()
  if (!bucket.has(this.name)) throw gone(this.name)
  bucket.set(to.name, bucket.get(this.name)!)
  return [to] as any
} as any)
vi.spyOn(File.prototype, 'delete').mockImplementation(async function (this: File) {
  if (!bucket.delete(this.name)) throw gone(this.name)
  return [{}] as any
} as any)

/** What a browser gets at a stored address: the picture, or nothing. */
const opens = (url: string) => {
  const prefix = `https://storage.googleapis.com/${BUCKET}/`
  return url.startsWith(prefix) ? bucket.get(decodeURIComponent(url.slice(prefix.length).split('?')[0])) : undefined
}

const { jose } = await import('../lib/jose.js')
const store = await import('../services/gcs-storage.js')

const USER = 'customer-1'
const ID = '920906fe-619f-487d-98f4-74f73ce44945'
const TEMP = `temp/designs/mockup_${ID}.jpg`
const KEPT = `mockups/designs/mockup_${ID}.jpg`
const address = (path: string) => `https://storage.googleapis.com/${BUCKET}/${path}`

const app = express()
app.use(express.json())
let server: Server
let token: string

const call = async (method: string, action: string) => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}/api/realistic-mockups/${action}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}
const keep = () => call('POST', `${ID}/select`)
const rows = (table: string) => (db.state.tables[table] ??= [])
const mockup = () => rows('mockup_generations')[0]
const seedMockup = (overrides: Record<string, unknown> = {}) => {
  rows('mockup_generations').push({
    id: ID,
    user_id: USER,
    status: 'completed',
    refunded: false,
    generation_cost: 25,
    product_template: 'shirts',
    model_description: { gender: 'female' },
    gcs_path: TEMP,
    mockup_url: address(TEMP),
    ...overrides,
  })
  bucket.set(TEMP, 'the picture')
}
/** Runs `move` once, just before the first call of this kind lands. */
const justBefore = (table: string, op: string, move: () => unknown) => {
  let done = false
  db.state.intercept = (seen) => {
    if (done || seen.table !== table || seen.op !== op) return null
    done = true
    return move() ?? null
  }
}

beforeAll(async () => {
  const { SignJWT } = await jose()
  token = await new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER)
    .setIssuer(`${SUPABASE_URL}/auth/v1`)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(JWT_SECRET))
  app.use('/api/realistic-mockups', (await import('./realistic-mockups.js')).default)
  await new Promise<void>((ready) => (server = app.listen(0, '127.0.0.1', ready)))
})
afterAll(() => new Promise((done) => server.close(done)))

beforeEach(() => {
  db.state.tables = {}
  db.state.intercept = null
  beforeCopy = null
  bucket.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('keeping a mockup', () => {
  it('leaves the picture in the bucket, at the address in the row, the gallery and the answer', async () => {
    seedMockup()

    const { status, body } = await keep()

    expect(status).toBe(200)
    expect([...bucket.keys()]).toEqual([KEPT])
    expect(mockup()).toMatchObject({ status: 'selected', gcs_path: KEPT, mockup_url: address(KEPT) })
    expect(rows('user_media')).toHaveLength(1)
    expect(rows('user_media')[0]).toMatchObject({ user_id: USER, media_type: 'mockup', gcs_path: KEPT, source_generation_id: ID })
    for (const url of [mockup().mockup_url, rows('user_media')[0].file_url, body.downloadUrl]) {
      expect(opens(url)).toBe('the picture')
    }
  })

  it('the picture still opens when the row was stored with a signed link', async () => {
    // Every mockup made before the plain-address ship has one, signed for the temp path.
    seedMockup({ mockup_url: `${address(TEMP)}?GoogleAccessId=x&Expires=1&Signature=y` })

    const { body } = await keep()

    expect(body.downloadUrl).toBe(address(KEPT))
    expect(mockup().mockup_url).toBe(address(KEPT))
  })

  it('pressed twice, answers the same and adds one gallery entry', async () => {
    seedMockup()

    const first = await keep()
    const second = await keep()

    expect(second).toEqual(first)
    expect(rows('user_media')).toHaveLength(1)
    expect(opens(second.body.downloadUrl)).toBe('the picture')
  })

  it('two presses at once keep one picture and one gallery entry', async () => {
    seedMockup()

    const answers = await Promise.all([keep(), keep()])

    expect(answers.map((answer) => answer.status)).toEqual([200, 200])
    expect(rows('user_media')).toHaveLength(1)
    expect(opens(mockup().mockup_url)).toBe('the picture')
  })

  it('a copy that fails changes nothing, and the next press keeps it', async () => {
    seedMockup()
    beforeCopy = () => {
      throw new Error('bucket is having a moment')
    }

    const first = await keep()

    expect(first.status).toBe(500)
    expect(mockup()).toMatchObject({ status: 'completed', gcs_path: TEMP })
    expect(opens(mockup().mockup_url)).toBe('the picture')

    beforeCopy = null
    expect((await keep()).status).toBe(200)
    expect(opens(mockup().mockup_url)).toBe('the picture')
  })

  it('a row that will not save leaves the picture where the row says it is', async () => {
    seedMockup()
    justBefore('mockup_generations', 'update', () => ({ message: 'connection lost' }))

    expect((await keep()).status).toBe(500)
    expect(opens(mockup().mockup_url)).toBe('the picture')
    expect(rows('user_media')).toHaveLength(0)
  })

  it('a gallery entry that will not save is put right by the next press', async () => {
    seedMockup()
    justBefore('user_media', 'insert', () => ({ message: 'connection lost' }))

    expect((await keep()).status).toBe(500)
    expect(opens(mockup().mockup_url)).toBe('the picture')

    const again = await keep()
    expect(again.status).toBe(200)
    expect(opens(rows('user_media')[0].file_url)).toBe('the picture')
  })

  it('a file that is not in temp is refused, not deleted', async () => {
    seedMockup({ gcs_path: 'stock-models/female.jpg' })
    bucket.set('stock-models/female.jpg', 'somebody else')

    expect((await keep()).status).toBe(500)
    expect(bucket.get('stock-models/female.jpg')).toBe('somebody else')
  })

  it.each(['generating', 'failed', 'discarded'])('a %s mockup cannot be kept', async (state) => {
    seedMockup({ status: state })

    expect((await keep()).status).toBe(400)
    expect(mockup().status).toBe(state)
    expect(bucket.has(TEMP)).toBe(true)
  })
})

describe('a discard that lands while the keep is copying', () => {
  it('wins: the mockup stays refunded and never reaches the gallery', async () => {
    seedMockup()
    justBefore('mockup_generations', 'update', () => {
      Object.assign(mockup(), { status: 'discarded', refunded: true })
    })

    const { status } = await keep()

    expect(status).toBe(400)
    expect(mockup()).toMatchObject({ status: 'discarded', refunded: true })
    expect(rows('user_media')).toHaveLength(0)
  })
})

describe('moveFile', () => {
  it('refuses to move a file onto itself, and deletes nothing', async () => {
    bucket.set(TEMP, 'the picture')

    await expect(store.moveFile(TEMP, TEMP)).rejects.toThrow(/itself/)

    expect(bucket.get(TEMP)).toBe('the picture')
  })

  it('still moves a file to a new path', async () => {
    bucket.set(TEMP, 'the picture')

    await store.moveFile(TEMP, KEPT)

    expect([...bucket.entries()]).toEqual([[KEPT, 'the picture']])
  })
})
