// The lock itself (task 08f10cb1). What each route does with it is pinned route by route in
// routes/itc-charge-lock.test.ts and imagination-pricing.charge-lock.test.ts; this holds the parts
// no single route can see: the retry budget, a re-read that fails, and the shape of a refusal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BALANCE_MOVED_MESSAGE, refuseCharge, takeFromWallet } from './itc-wallet.js'

type Wallet = { itc_balance: number }

/** One wallet, the two calls the lock makes, and a hook that runs just before each write lands. */
const fakeDb = (wallet: Wallet, hooks: { beforeWrite?: (write: number) => void; readError?: string; writeError?: string } = {}) => {
  const seen = { reads: 0, writes: 0 }
  const db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => {
            seen.reads++
            return hooks.readError
              ? { data: null, error: { message: hooks.readError } }
              : { data: { itc_balance: wallet.itc_balance }, error: null }
          },
        }),
      }),
      update: (patch: Wallet) => ({
        eq: () => ({
          eq: (_column: string, expected: number) => ({
            select: async () => {
              seen.writes++
              hooks.beforeWrite?.(seen.writes)
              if (hooks.writeError) return { data: null, error: { message: hooks.writeError } }
              if (wallet.itc_balance !== expected) return { data: [], error: null }
              wallet.itc_balance = patch.itc_balance
              return { data: [{ itc_balance: wallet.itc_balance }], error: null }
            },
          }),
        }),
      }),
    }),
  }
  return { db, seen }
}

const USER = 'customer-1'
const SITE = 'test-site'

const fakeRes = () => {
  const res: any = {}
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  res.json = (body: unknown) => {
    res.body = body
    return res
  }
  return res
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('takeFromWallet', () => {
  it('takes on the first write when the wallet is quiet, without reading again', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet)
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'taken', balanceBefore: 100, balanceAfter: 70 })
    expect(wallet.itc_balance).toBe(70)
    expect(seen).toEqual({ reads: 0, writes: 1 })
  })

  it('reports the balance it really charged from after a miss', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, { beforeWrite: (write) => write === 1 && (wallet.itc_balance = 160) })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'taken', balanceBefore: 160, balanceAfter: 130 })
  })

  it('gives up after three writes by default, and takes nothing', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, { beforeWrite: () => wallet.itc_balance++ })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'moving' })
    expect(seen.writes).toBe(3)
    expect(wallet.itc_balance).toBe(103)
  })

  it('lands on the last attempt when the balance settles just in time', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, { beforeWrite: (write) => write < 3 && wallet.itc_balance++ })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take.outcome).toBe('taken')
    expect(wallet.itc_balance).toBe(72)
  })

  it('never reads again on one attempt, so nothing can charge past a route guard', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, { beforeWrite: () => (wallet.itc_balance = 500) })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE, attempts: 1 })
    expect(take).toEqual({ outcome: 'moving' })
    expect(seen).toEqual({ reads: 0, writes: 1 })
    expect(wallet.itc_balance).toBe(500)
  })

  it('answers short with the fresh balance when a spend landed in the gap', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, { beforeWrite: () => (wallet.itc_balance = 29) })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'short', current: 29 })
    expect(seen.writes).toBe(1)
    expect(wallet.itc_balance).toBe(29)
  })

  it('takes a balance that lands exactly on the cost', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, { beforeWrite: (write) => write === 1 && (wallet.itc_balance = 30) })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'taken', balanceBefore: 30, balanceAfter: 0 })
  })

  it('fails rather than guesses when the wallet cannot be read again', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, { beforeWrite: () => (wallet.itc_balance = 160), readError: 'connection lost' })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'failed', reason: 'connection lost' })
    expect(wallet.itc_balance).toBe(160)
  })

  it('fails on a write error, and does not spend its other attempts', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, { writeError: 'connection lost' })
    const take = await takeFromWallet(db, USER, 100, 30, { site: SITE })
    expect(take).toEqual({ outcome: 'failed', reason: 'connection lost' })
    expect(seen.writes).toBe(1)
  })

  it('names the site, the customer and the amount when it refuses', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, { beforeWrite: () => wallet.itc_balance++ })
    await takeFromWallet(db, USER, 100, 30, { site: SITE })
    const line = JSON.stringify((console.error as any).mock.calls[0])
    expect(line).toContain(SITE)
    expect(line).toContain('kept moving')
    expect(line).toContain(USER)
    expect(line).toContain('30')
  })
})

describe('refuseCharge', () => {
  const answers = {
    site: SITE,
    short: (current: number) => ({ status: 400, body: { error: 'Too little', current } }),
    failed: { error: 'Nope' },
  }

  it('answers short the way the route always has, with what is really there', () => {
    const res = refuseCharge(fakeRes(), { outcome: 'short', current: 12 }, answers) as any
    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({ error: 'Too little', current: 12 })
  })

  it('answers 409 and says nothing was taken when the balance would not settle', () => {
    const res = refuseCharge(fakeRes(), { outcome: 'moving' }, answers) as any
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ error: BALANCE_MOVED_MESSAGE })
    expect(BALANCE_MOVED_MESSAGE).toContain('Nothing was taken')
  })

  it('answers 500 with the route\'s own words, and keeps the database text in the log', () => {
    const res = refuseCharge(fakeRes(), { outcome: 'failed', reason: 'connection lost' }, answers) as any
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ error: 'Nope' })
    expect(JSON.stringify((console.error as any).mock.calls[0])).toContain('connection lost')
  })

  it.each([
    ['short', { outcome: 'short', current: 12 }],
    ['moving', { outcome: 'moving' }],
    ['failed', { outcome: 'failed', reason: 'x' }],
  ] as const)('carries the route envelope on %s', (_name, take) => {
    const res = refuseCharge(fakeRes(), take, { ...answers, envelope: { ok: false } }) as any
    expect(res.body.ok).toBe(false)
  })
})
