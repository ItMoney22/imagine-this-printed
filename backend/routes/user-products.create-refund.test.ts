// POST /api/user-products/create takes 50 ITC before it does anything else, so every way it
// can fail afterwards has to hand the 50 back (task fed33097). The real router runs here behind
// the real auth middleware with a really signed token; only Supabase and the model are fakes.
// The fake keeps real rows, so each test reads the wallet the way a customer does: by what is
// left in it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET

const model = vi.hoisted(() => ({ normalize: vi.fn() }))

const db = vi.hoisted(() => {
  type Row = Record<string, any>
  type Call = { table: string; op: string; payload?: any }

  const state = {
    tables: {} as Record<string, Row[]>,
    ids: 0,
    // Runs before each call lands. Return an error to fail the call, throw to blow it up,
    // or change rows to race it.
    intercept: null as null | ((call: Call) => unknown),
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
      // The partial unique index from 20261013120000_itc_refund_guard.sql.
      const key = inserted.metadata?.refunded_transaction_id
      if (table === 'itc_transactions' && inserted.type === 'refund' && key) {
        const taken = rows().some((r) => r.type === 'refund' && r.metadata?.refunded_transaction_id === key)
        if (taken) throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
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
      if (op === 'upsert') {
        const existing = rows().find((row) => row.slug === payload.slug)
        return { data: [existing ?? insertOne(payload)], error: null }
      }
      if (op === 'update') {
        const hit = matching()
        hit.forEach((row) => Object.assign(row, payload))
        // PostgREST hands rows back only when asked to.
        return { data: readBack ? hit : null, error: null }
      }
      return { data: matching(), error: null }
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
      upsert: (value: unknown) => {
        op = 'upsert'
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
      like: (column: string, pattern: string) => {
        filters.push((row) => String(row[column]).startsWith(pattern.replace(/%$/, '')))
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

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (table: string) => db.query(table) } }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
vi.mock('../services/ai-product.js', () => ({ normalizeProduct: model.normalize }))
vi.mock('../services/replicate.js', () => ({
  getPrediction: vi.fn(),
  GHOST_MANNEQUIN_SUPPORTED_CATEGORIES: [],
  GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES: [],
}))
vi.mock('../utils/email.js', () => ({ sendEmail: vi.fn() }))

const { jose } = await import('../lib/jose.js')

const USER = 'customer-1'
const START = 120
const COST = 50

const NORMALIZED = {
  title: 'Red Fox Tee',
  description: 'A red fox in a bow tie.',
  category_slug: 'shirts',
  category_name: 'Shirts',
  suggested_price_cents: 2500,
  tags: ['fox'],
  image_prompt: 'a red fox in a bow tie',
}

const app = express()
app.use(express.json())

// The reply itself can blow up, which is how a path that already settled reaches the catch.
let blowUpNextReply = false
app.use((_req, res, next) => {
  const reply = res.json.bind(res)
  res.json = (body: unknown) => {
    if (blowUpNextReply) {
      blowUpNextReply = false
      throw new Error('the connection went away')
    }
    return reply(body)
  }
  next()
})

let server: Server
let token: string

beforeAll(async () => {
  const { default: router } = await import('./user-products.js')
  app.use('/api/user-products', router)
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
  db.state.tables = { user_wallets: [{ id: 'wallet-1', user_id: USER, itc_balance: START }] }
  db.state.ids = 0
  db.state.intercept = null
  blowUpNextReply = false
  model.normalize.mockReset()
  model.normalize.mockResolvedValue(NORMALIZED)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

const balance = () => db.state.tables.user_wallets[0].itc_balance
const ledger = () => db.state.tables.itc_transactions ?? []
const charges = () => ledger().filter((row) => row.reference === 'design_generation')
const refunds = () => ledger().filter((row) => row.type === 'refund')
const logged = () =>
  (console.error as any).mock.calls
    .map((call: unknown[]) => call.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '))
    .join(' | ')

const failOn = (table: string, op: string, error: unknown = { message: 'the database said no' }) => {
  db.state.intercept = (call) => (call.table === table && call.op === op ? error : undefined)
}

const createDesign = async () => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}/api/user-products/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'a red fox in a bow tie' }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const expectMadeWhole = () => {
  expect(balance()).toBe(START)
  expect(charges()).toHaveLength(1)
  expect(refunds()).toHaveLength(1)
  expect(ledger().reduce((sum, row) => sum + row.amount, 0)).toBe(0)
}

describe('POST /create gives the 50 ITC back when the customer gets nothing', () => {
  it('leaves the wallet where it started when normalizeProduct rejects', async () => {
    model.normalize.mockRejectedValue(new Error('the provider is down'))

    const { status } = await createDesign()

    expect(status).toBe(500)
    expect(balance()).toBe(START)
    expectMadeWhole()
  })

  it('writes a refund row that names the charge it pays back', async () => {
    model.normalize.mockRejectedValue(new Error('the provider is down'))

    await createDesign()

    expect(refunds()[0]).toMatchObject({
      user_id: USER,
      type: 'refund',
      amount: COST,
      balance_after: START,
      reference: 'design_generation_refund',
      metadata: { refunded_transaction_id: charges()[0].id },
    })
  })

  it('refunds when the category write fails, and answers as it always did', async () => {
    failOn('product_categories', 'upsert')

    const { status, body } = await createDesign()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to create category' })
    expectMadeWhole()
  })

  it('refunds when the product write fails, and answers as it always did', async () => {
    failOn('products', 'insert', { message: 'slug taken' })

    const { status, body } = await createDesign()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to create product', details: 'slug taken' })
    expectMadeWhole()
  })

  it('refunds and answers a failure when the image job cannot be queued', async () => {
    failOn('ai_jobs', 'insert')

    const { status, body } = await createDesign()

    expect(status).toBe(500)
    expect(body.productId).toBeUndefined()
    expectMadeWhole()
  })

  it('refunds when something throws after the product row is written', async () => {
    model.normalize.mockResolvedValue({ ...NORMALIZED, tags: undefined })

    const { status } = await createDesign()

    expect(status).toBe(500)
    expectMadeWhole()
  })

  it('still refunds when the charge row itself never reached the ledger', async () => {
    model.normalize.mockRejectedValue(new Error('the provider is down'))
    db.state.intercept = (call) =>
      call.table === 'itc_transactions' && call.payload?.reference === 'design_generation'
        ? { message: 'ledger is down' }
        : undefined

    await createDesign()

    expect(balance()).toBe(START)
    expect(refunds()).toHaveLength(1)
    expect(refunds()[0].metadata.refunded_transaction_id).toBeNull()
  })
})

describe('POST /create keeps the 50 ITC when it should', () => {
  it('takes the 50 and writes no refund when the design is queued', async () => {
    const { status, body } = await createDesign()

    expect(status).toBe(200)
    expect(body.productId).toBeTruthy()
    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
  })

  it('refunds nothing when the charge never landed', async () => {
    // Only the charge's write fails, so a refund that ran anyway would land and mint 50 ITC.
    let walletWrites = 0
    db.state.intercept = (call) =>
      call.table === 'user_wallets' && call.op === 'update' && ++walletWrites === 1
        ? { message: 'the database said no' }
        : undefined

    const { status, body } = await createDesign()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to process payment' })
    expect(balance()).toBe(START)
    expect(ledger()).toHaveLength(0)
  })

  it('takes no refund when the reply dies after the job is queued', async () => {
    db.state.intercept = (call) => {
      if (call.table === 'ai_jobs') blowUpNextReply = true
      return undefined
    }

    await createDesign()

    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
  })
})

describe('the refund adds to whatever is in the wallet now', () => {
  it('keeps a second spend made while the model was thinking', async () => {
    model.normalize.mockImplementation(async () => {
      db.state.tables.user_wallets[0].itc_balance -= 30 // another tab, mid-wait
      throw new Error('the provider is down')
    })

    await createDesign()

    expect(balance()).toBe(START - 30)
    expect(refunds()[0].balance_after).toBe(START - 30)
  })

  it('keeps a spend that lands between the refund reading and writing', async () => {
    model.normalize.mockRejectedValue(new Error('the provider is down'))
    let raced = false
    db.state.intercept = (call) => {
      const isRefundWrite = call.table === 'user_wallets' && call.op === 'update' && call.payload.itc_balance === START
      if (isRefundWrite && !raced) {
        raced = true
        db.state.tables.user_wallets[0].itc_balance -= 30
      }
      return undefined
    }

    await createDesign()

    expect(raced).toBe(true)
    expect(balance()).toBe(START - 30)
    expect(refunds()[0].balance_after).toBe(START - 30)
  })
})

const PRODUCT = 'product-1'
const VARIATION_COST = 25

const askForVariations = async () => {
  const { port } = server.address() as AddressInfo
  const res = await fetch(`http://127.0.0.1:${port}/api/user-products/${PRODUCT}/variations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ variationType: 'style' }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

const walletWrite = (call: { table: string; op: string }) => call.table === 'user_wallets' && call.op === 'update'
const setBalance = (itc: number) => {
  db.state.tables.user_wallets[0].itc_balance = itc
}

// The charge has read the balance by the time it writes, so moving the wallet just before that
// write lands is the gap itself. Only the first write: the retry has to be allowed through.
const inTheGap = (move: (balance: number) => number) => {
  let hit = false
  db.state.intercept = (call) => {
    if (walletWrite(call) && !hit) {
      hit = true
      setBalance(move(balance()))
    }
    return undefined
  }
  return () => hit
}

describe.each([
  { route: 'POST /create', cost: COST, reference: 'design_generation', send: createDesign },
  { route: 'POST /:id/variations', cost: VARIATION_COST, reference: 'design_variation', send: askForVariations },
])('$route cannot write over a balance that moved after it read it', ({ cost, reference, send }) => {
  const chargeRows = () => ledger().filter((row) => row.reference === reference)
  const jobs = () => db.state.tables.ai_jobs ?? []

  beforeEach(() => {
    db.state.tables.products = [
      { id: PRODUCT, description: 'A red fox.', metadata: { creator_id: USER, original_prompt: 'a red fox' } },
    ]
  })

  it('keeps a refund that lands between the read and the write', async () => {
    setBalance(70)
    const raced = inTheGap((itc) => itc + 50)

    const { status } = await send()

    expect(raced()).toBe(true)
    expect(status).toBe(200)
    expect(balance()).toBe(120 - cost)
  })

  it('writes the balance the charge really left on the ledger', async () => {
    setBalance(70)
    inTheGap((itc) => itc + 50)

    await send()

    expect(chargeRows()).toHaveLength(1)
    expect(chargeRows()[0]).toMatchObject({ amount: -cost, balance_after: 120 - cost })
  })

  it('keeps a spend that lands in the gap, and charges on top of it', async () => {
    inTheGap((itc) => itc - 30)

    const { status } = await send()

    expect(status).toBe(200)
    expect(balance()).toBe(START - 30 - cost)
    expect(chargeRows()[0].balance_after).toBe(START - 30 - cost)
  })

  it('takes nothing, and says what is really there, when the gap spent the money', async () => {
    setBalance(70)
    inTheGap(() => cost - 1)

    const { status, body } = await send()

    expect(status).toBe(402)
    expect(body).toMatchObject({ required: cost, current: cost - 1 })
    expect(balance()).toBe(cost - 1)
    expect(ledger()).toHaveLength(0)
    expect(jobs()).toHaveLength(0)
  })

  it('takes nothing and says so when the balance will not hold still', async () => {
    let moved = 0
    db.state.intercept = (call) => {
      if (walletWrite(call)) {
        moved++
        setBalance(balance() + 1)
      }
      return undefined
    }

    const { status, body } = await send()

    expect(status).toBe(409)
    expect(body.error).toMatch(/nothing was taken/i)
    expect(balance()).toBe(START + moved)
    expect(moved).toBeGreaterThan(1)
    expect(ledger()).toHaveLength(0)
    expect(jobs()).toHaveLength(0)
  })

  it('leaves a line naming who was refused when the balance will not hold still', async () => {
    db.state.intercept = (call) => {
      if (walletWrite(call)) setBalance(balance() + 1)
      return undefined
    }

    await send()

    expect(logged()).toContain('kept moving')
    expect(logged()).toContain(USER)
  })

  it('takes nothing and queues nothing when the charge write fails', async () => {
    failOn('user_wallets', 'update')

    const { status, body } = await send()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to process payment' })
    expect(balance()).toBe(START)
    expect(ledger()).toHaveLength(0)
    expect(jobs()).toHaveLength(0)
  })

  it('takes nothing when the wallet cannot be read again after a miss', async () => {
    let writes = 0
    let reads = 0
    db.state.intercept = (call) => {
      if (walletWrite(call) && ++writes === 1) setBalance(balance() + 50)
      if (call.table === 'user_wallets' && call.op === 'select' && writes > 0 && ++reads === 1) {
        return { message: 'the database said no' }
      }
      return undefined
    }

    const { status, body } = await send()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to process payment' })
    expect(balance()).toBe(START + 50)
    expect(ledger()).toHaveLength(0)
    expect(jobs()).toHaveLength(0)
  })

  it('charges once on a quiet wallet, with no second write', async () => {
    let writes = 0
    db.state.intercept = (call) => {
      if (walletWrite(call)) writes++
      return undefined
    }

    const { status } = await send()

    expect(status).toBe(200)
    expect(writes).toBe(1)
    expect(balance()).toBe(START - cost)
    expect(chargeRows()).toHaveLength(1)
  })
})

describe('a refund is paid once, and a failed one is not silent', () => {
  it('does not pay twice when the reply dies after an early refund', async () => {
    db.state.intercept = (call) => {
      if (call.table === 'itc_transactions' && call.payload?.type === 'refund') blowUpNextReply = true
      return call.table === 'product_categories' ? { message: 'the database said no' } : undefined
    }

    const { status } = await createDesign()

    expect(status).toBe(500)
    expectMadeWhole()
  })

  it('keeps the credit and logs it when only the refund row fails', async () => {
    model.normalize.mockRejectedValue(new Error('the provider is down'))
    db.state.intercept = (call) =>
      call.table === 'itc_transactions' && call.payload?.type === 'refund' ? { message: 'ledger is down' } : undefined

    const { status } = await createDesign()

    expect(status).toBe(500)
    expect(balance()).toBe(START)
    expect(logged()).toContain('ledger')
  })

  it('still answers, and names who is owed, when the wallet cannot be credited', async () => {
    let walletWrites = 0
    db.state.intercept = (call) => {
      if (call.table === 'product_categories') return { message: 'the database said no' }
      if (call.table === 'user_wallets' && call.op === 'update' && ++walletWrites > 1) return { message: 'wallet is down' }
      return undefined
    }

    const { status, body } = await createDesign()

    expect(status).toBe(500)
    expect(body).toEqual({ error: 'Failed to create category' })
    expect(balance()).toBe(START - COST)
    expect(refunds()).toHaveLength(0)
    expect(logged()).toContain('REFUND FAILED')
    expect(logged()).toContain(USER)
  })
})
