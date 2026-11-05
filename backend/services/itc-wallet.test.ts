// The lock itself (task 08f10cb1). What each route does with it is pinned route by route in
// routes/itc-charge-lock.test.ts and imagination-pricing.charge-lock.test.ts; this holds the parts
// no single route can see: the retry budget, a re-read that fails, and the shape of a refusal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addToWallet,
  BALANCE_MOVED_MESSAGE,
  clawBackFromWallet,
  refuseCharge,
  setWalletBalance,
  takeForStoreCredit,
  takeFromWallet,
} from './itc-wallet.js'

type Wallet = { itc_balance: number | null }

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
        eq: () => {
          const lockedOn = (expected: number | null) => ({
            select: async () => {
              seen.writes++
              hooks.beforeWrite?.(seen.writes)
              if (hooks.writeError) return { data: null, error: { message: hooks.writeError } }
              if (wallet.itc_balance !== expected) return { data: [], error: null }
              wallet.itc_balance = patch.itc_balance
              return { data: [{ itc_balance: wallet.itc_balance }], error: null }
            },
          })
          return {
            eq: (_column: string, expected: number) => {
              // SQL: = NULL matches nothing, and PostgREST sends eq.null to a numeric column as an error.
              if (expected === null) throw new Error('eq on a NULL balance can never match')
              return lockedOn(expected)
            },
            is: (_column: string, _null: null) => lockedOn(null),
          }
        },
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

describe('a charge that is not a number', () => {
  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [-5]])('refuses %s without touching the wallet', async (cost) => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet)

    const take = await takeFromWallet(db, USER, 100, cost, { site: SITE })

    expect(take.outcome).toBe('failed')
    expect(wallet.itc_balance).toBe(100)
    expect(seen.writes).toBe(0)
  })
})

describe('addToWallet', () => {
  it('adds to a fresh read, not to whatever the caller last saw', async () => {
    const wallet = { itc_balance: 40 }
    const { db } = fakeDb(wallet)

    const back = await addToWallet(db, USER, 25, { site: SITE })

    expect(back).toEqual({ outcome: 'added', balanceBefore: 40, balanceAfter: 65 })
    expect(wallet.itc_balance).toBe(65)
  })

  it('reads again when the wallet moves under it, so neither side is lost', async () => {
    const wallet = { itc_balance: 40 }
    const { db, seen } = fakeDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.itc_balance = 10
      },
    })

    const back = await addToWallet(db, USER, 25, { site: SITE })

    expect(back).toEqual({ outcome: 'added', balanceBefore: 10, balanceAfter: 35 })
    expect(wallet.itc_balance).toBe(35)
    expect(seen.writes).toBe(2)
  })

  it('writes nothing on a failed read: a blip must never wipe the wallet', async () => {
    const wallet = { itc_balance: 5000 }
    const { db, seen } = fakeDb(wallet, { readError: 'connection lost' })

    const back = await addToWallet(db, USER, 10, { site: SITE })

    expect(back.outcome).toBe('failed')
    expect(wallet.itc_balance).toBe(5000)
    expect(seen.writes).toBe(0)
  })

  it('says who is owed what when it gives up on a wallet that will not hold still', async () => {
    const wallet = { itc_balance: 40 }
    const { db, seen } = fakeDb(wallet, {
      beforeWrite: () => {
        wallet.itc_balance += 1
      },
    })

    const back = await addToWallet(db, USER, 25, { site: SITE })

    expect(back.outcome).toBe('failed')
    expect(seen.writes).toBe(10)
    const line = JSON.stringify((console.error as any).mock.calls[0])
    expect(line).toContain('ITC GIVE-BACK FAILED')
    expect(line).toContain(USER)
    expect(line).toContain('25')
  })

  it('reports a failed write the same way', async () => {
    const { db } = fakeDb({ itc_balance: 40 }, { writeError: 'connection lost' })

    const back = await addToWallet(db, USER, 25, { site: SITE })

    expect(back).toEqual({ outcome: 'failed', reason: 'connection lost', maybeLanded: true })
    expect(JSON.stringify((console.error as any).mock.calls[0])).toContain('ITC GIVE-BACK FAILED')
  })

  it('says nothing moved unless the write itself errored, so a caller knows when to let go of a claim', async () => {
    const { db } = fakeDb({ itc_balance: 40 }, { readError: 'connection lost' })

    const back = await addToWallet(db, USER, 25, { site: SITE })

    expect(back).toEqual({ outcome: 'failed', reason: 'connection lost' })
  })

  it.each([[NaN], [Infinity], [-5], [undefined as unknown as number]])('refuses %s: null over the wire would blank the wallet', async (amount) => {
    const wallet = { itc_balance: 40 }
    const { db, seen } = fakeDb(wallet)

    const back = await addToWallet(db, USER, amount, { site: SITE })

    expect(back.outcome).toBe('failed')
    expect(seen.writes).toBe(0)
    expect(wallet.itc_balance).toBe(40)
  })

  it('credits a wallet whose balance is NULL: = NULL matches nothing, so it asks by name', async () => {
    const wallet: Wallet = { itc_balance: null }
    const { db } = fakeDb(wallet)

    expect(await addToWallet(db, USER, 25, { site: SITE })).toEqual({ outcome: 'added', balanceBefore: 0, balanceAfter: 25 })
    expect(wallet.itc_balance).toBe(25)
  })

  it('adds a NUMERIC that arrived as a string, instead of writing 40 and 25 as 4025', async () => {
    const wallet = { itc_balance: 40 }
    const { db } = fakeDb(wallet)

    await addToWallet(db, USER, '25' as unknown as number, { site: SITE })

    expect(wallet.itc_balance).toBe(65)
  })
})

describe('takeFromWallet with allowNegative', () => {
  it('re-reads past a short balance only when told to, because an admin debit may go negative', async () => {
    const wallet = { itc_balance: 40 }
    const { db } = fakeDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.itc_balance = 10
      },
    })

    const take = await takeFromWallet(db, USER, 40, 25, { site: SITE, allowNegative: true })

    expect(take).toEqual({ outcome: 'taken', balanceBefore: 10, balanceAfter: -15 })
    expect(wallet.itc_balance).toBe(-15)
  })

  it('still stops at a short balance by default', async () => {
    const wallet = { itc_balance: 40 }
    const { db } = fakeDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.itc_balance = 10
      },
    })

    expect(await takeFromWallet(db, USER, 40, 25, { site: SITE })).toEqual({ outcome: 'short', current: 10 })
  })
})

describe('clawBackFromWallet', () => {
  it('takes what is owed from a fresh read and says what is left', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet)

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw).toEqual({ outcome: 'taken', taken: 40, shortfall: 0, balanceBefore: 100, balanceAfter: 60 })
  })

  it('floors at zero and reports the shortfall', async () => {
    const wallet = { itc_balance: 25 }
    const { db } = fakeDb(wallet)

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw).toEqual({ outcome: 'taken', taken: 25, shortfall: 15, balanceBefore: 25, balanceAfter: 0 })
    expect(wallet.itc_balance).toBe(0)
  })

  it('works the floor out again when a spend lands in the gap, or it would take more than is there', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.itc_balance = 30
      },
    })

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw).toEqual({ outcome: 'taken', taken: 30, shortfall: 10, balanceBefore: 30, balanceAfter: 0 })
    expect(wallet.itc_balance).toBe(0)
  })

  it('never pays a wallet that is already below zero up to zero', async () => {
    const wallet = { itc_balance: -20 }
    const { db, seen } = fakeDb(wallet)

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw).toEqual({ outcome: 'taken', taken: 0, shortfall: 40, balanceBefore: -20, balanceAfter: -20 })
    expect(seen.writes).toBe(0)
    expect(wallet.itc_balance).toBe(-20)
  })

  it('writes nothing on a failed read', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, { readError: 'connection lost' })

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw.outcome).toBe('failed')
    expect(seen.writes).toBe(0)
  })

  it('says a failed write may have landed, so the step is not run again blind', async () => {
    const { db } = fakeDb({ itc_balance: 100 }, { writeError: 'connection lost' })

    expect(await clawBackFromWallet(db, USER, 40, { site: SITE })).toEqual({
      outcome: 'failed',
      reason: 'connection lost',
      maybeLanded: true,
    })
  })

  it('gives up with a log line on a wallet that will not hold still', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, {
      beforeWrite: () => {
        wallet.itc_balance += 1
      },
    })

    const claw = await clawBackFromWallet(db, USER, 40, { site: SITE })

    expect(claw.outcome).toBe('failed')
    expect(seen.writes).toBe(10)
    expect(JSON.stringify((console.error as any).mock.calls[0])).toContain('ITC CLAWBACK FAILED')
  })

  it.each([[NaN], [-5]])('refuses %s', async (amount) => {
    const { db, seen } = fakeDb({ itc_balance: 100 })

    expect((await clawBackFromWallet(db, USER, amount, { site: SITE })).outcome).toBe('failed')
    expect(seen.writes).toBe(0)
  })
})

describe('setWalletBalance', () => {
  it('sets the exact balance while the read still holds', async () => {
    const wallet = { itc_balance: 100 }
    const { db } = fakeDb(wallet)

    expect(await setWalletBalance(db, USER, 100, 500)).toEqual({ outcome: 'set', balanceBefore: 100, balanceAfter: 500 })
    expect(wallet.itc_balance).toBe(500)
  })

  it('writes nothing and does not retry if the balance moved: the admin has to look again', async () => {
    const wallet = { itc_balance: 100 }
    const { db, seen } = fakeDb(wallet, {
      beforeWrite: () => {
        wallet.itc_balance = 70
      },
    })

    expect(await setWalletBalance(db, USER, 100, 500)).toEqual({ outcome: 'moving' })
    expect(wallet.itc_balance).toBe(70)
    expect(seen.writes).toBe(1)
  })

  it.each([[NaN], [-1]])('refuses %s as a balance', async (value) => {
    const { db, seen } = fakeDb({ itc_balance: 100 })

    expect((await setWalletBalance(db, USER, 100, value)).outcome).toBe('failed')
    expect(seen.writes).toBe(0)
  })

  it('says a failed write may have landed', async () => {
    const { db } = fakeDb({ itc_balance: 100 }, { writeError: 'connection lost' })

    expect(await setWalletBalance(db, USER, 100, 500)).toEqual({ outcome: 'failed', reason: 'connection lost', maybeLanded: true })
  })
})

describe('takeForStoreCredit', () => {
  type TwoBalances = { itc_balance: number; usd_balance: number | null }

  /** One wallet with both balances; the write only lands if both are still what the caller read. */
  const twoColumnDb = (wallet: TwoBalances, hooks: { beforeWrite?: (write: number) => void; writeError?: string } = {}) => {
    const seen = { reads: 0, writes: 0, nullLocks: 0 }
    const landing = (patch: TwoBalances, expected: { itc: number; usd: number | null }) => ({
      select: async () => {
        seen.writes++
        hooks.beforeWrite?.(seen.writes)
        if (hooks.writeError) return { data: null, error: { message: hooks.writeError } }
        if (wallet.itc_balance !== expected.itc || wallet.usd_balance !== expected.usd) return { data: [], error: null }
        Object.assign(wallet, patch)
        return { data: [{ itc_balance: wallet.itc_balance }], error: null }
      },
    })
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => {
              seen.reads++
              return { data: { ...wallet }, error: null }
            },
          }),
        }),
        update: (patch: TwoBalances) => ({
          eq: () => ({
            eq: (_itc: string, itc: number) => ({
              eq: (_usd: string, usd: number) => landing(patch, { itc, usd }),
              is: () => {
                seen.nullLocks++
                return landing(patch, { itc, usd: null })
              },
            }),
          }),
        }),
      }),
    }
    return { db, seen }
  }

  it('moves both balances in one write', async () => {
    const wallet = { itc_balance: 530, usd_balance: 2 }
    const { db, seen } = twoColumnDb(wallet)

    const take = await takeForStoreCredit(db, USER, { ...wallet }, 500, 5, { site: SITE })

    expect(take).toEqual({ outcome: 'taken', balanceBefore: 530, balanceAfter: 30, usdAfter: 7 })
    expect(wallet).toEqual({ itc_balance: 30, usd_balance: 7 })
    expect(seen.writes).toBe(1)
  })

  it('a store credit landing in the gap is kept, with no ITC change to warn it', async () => {
    const wallet = { itc_balance: 530, usd_balance: 2 }
    const { db } = twoColumnDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.usd_balance = 12
      },
    })

    await takeForStoreCredit(db, USER, { itc_balance: 530, usd_balance: 2 }, 500, 5, { site: SITE })

    expect(wallet).toEqual({ itc_balance: 30, usd_balance: 17 })
  })

  it('asks for NULL by name, because NULL equals nothing in SQL', async () => {
    const wallet = { itc_balance: 530, usd_balance: null }
    const { db, seen } = twoColumnDb(wallet)

    const take = await takeForStoreCredit(db, USER, { ...wallet }, 500, 5, { site: SITE })

    expect(take.outcome).toBe('taken')
    expect(seen.nullLocks).toBe(1)
    expect(wallet).toEqual({ itc_balance: 30, usd_balance: 5 })
  })

  it('re-checks the balance after a miss and refuses with nothing taken', async () => {
    const wallet = { itc_balance: 530, usd_balance: 0 }
    const { db } = twoColumnDb(wallet, {
      beforeWrite: (write) => {
        if (write === 1) wallet.itc_balance = 100
      },
    })

    const take = await takeForStoreCredit(db, USER, { itc_balance: 530, usd_balance: 0 }, 500, 5, { site: SITE })

    expect(take).toEqual({ outcome: 'short', current: 100 })
    expect(wallet).toEqual({ itc_balance: 100, usd_balance: 0 })
  })

  it('gives up with nothing taken on a balance that will not hold still', async () => {
    const wallet = { itc_balance: 530, usd_balance: 0 }
    const { db, seen } = twoColumnDb(wallet, {
      beforeWrite: () => {
        wallet.itc_balance += 1
      },
    })

    const take = await takeForStoreCredit(db, USER, { itc_balance: 530, usd_balance: 0 }, 500, 5, { site: SITE })

    expect(take).toEqual({ outcome: 'moving' })
    expect(seen.writes).toBe(3)
    expect(wallet.usd_balance).toBe(0)
  })

  it('a failed write answers failed', async () => {
    const wallet = { itc_balance: 530, usd_balance: 0 }
    const { db } = twoColumnDb(wallet, { writeError: 'connection lost' })

    const take = await takeForStoreCredit(db, USER, { ...wallet }, 500, 5, { site: SITE })

    expect(take).toEqual({ outcome: 'failed', reason: 'connection lost' })
  })
})
