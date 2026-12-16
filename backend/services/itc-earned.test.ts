import { describe, it, expect, vi, beforeEach } from 'vitest'

// Money audit 2026-11-27, ITP line P1: $70 bought 10,000 ITC, and every ITC redeemed at
// $0.01 as store credit or a cash-out, so one cycle paid out $91.50 for $70. Bought ITC is
// now spend-only: only ITC a person EARNED can be cashed out or turned into store credit.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

type Row = Record<string, any>
let ledger: Row[]
let failRead: boolean

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: (_t: string) => {
      const filters: Array<(r: Row) => boolean> = []
      let from = 0
      let to = Infinity
      const chain: any = {
        select: () => chain,
        eq: (k: string, v: any) => {
          filters.push((r) => r[k] === v)
          return chain
        },
        in: (k: string, vs: any[]) => {
          filters.push((r) => vs.includes(r[k]))
          return chain
        },
        order: () => chain,
        range: (a: number, b: number) => {
          from = a
          to = b
          return chain
        },
        then: (ok: any, err?: any) =>
          Promise.resolve(
            failRead
              ? { data: null, error: { message: 'read failed' } }
              : { data: ledger.filter((r) => filters.every((f) => f(r))).slice(from, to + 1), error: null }
          ).then(ok, err),
      }
      return chain
    },
  },
}))

const { cashableItc, getCashableItc, checkCashable } = await import('./itc-earned')

const U = 'user-1'
const row = (type: string, amount: number, extra: Row = {}): Row => ({ user_id: U, type, amount, reference: null, metadata: null, ...extra })

beforeEach(() => {
  ledger = []
  failRead = false
})

describe('cashableItc: what part of a balance was earned', () => {
  it('bought ITC is never cashable', () => {
    expect(cashableItc(10000, [row('purchase', 10000)])).toBe(0)
  })

  it('gifts, gift cards, admin grants, refunds of spending and sign-up ITC are not earned', () => {
    const rows = [
      row('admin_credit', 5000),
      row('gift_card_redemption', 2500),
      row('credit', 105, { reference: 'imagination_station_refund:generate' }),
      row('refund', 25, { metadata: { refunded_transaction_id: 'd1' } }),
      row('referral', 10, { metadata: { reason: 'Welcome bonus' } }),
    ]
    expect(cashableItc(7640, rows)).toBe(0)
  })

  it('royalties, rewards, referral rewards and referral bonuses are earned', () => {
    const rows = [
      row('royalty', 3000),
      row('reward', 1000),
      row('referral', 500, { metadata: { reason: 'Referral reward' } }),
      row('earned', 700),
    ]
    expect(cashableItc(5200, rows)).toBe(5200)
  })

  it('earned ITC stays cashable after the person also buys ITC', () => {
    expect(cashableItc(16000, [row('royalty', 6000), row('purchase', 10000)])).toBe(6000)
  })

  it('never more than the balance: spending draws bought ITC first, then earned', () => {
    expect(cashableItc(4000, [row('royalty', 6000), row('debit', -2000)])).toBe(4000)
  })

  it('cash-outs, payouts and store-credit conversions use up earned ITC', () => {
    const rows = [row('royalty', 9000), row('cashout', -5000), row('conversion', -1000), row('payout', -1000), row('purchase', 10000)]
    expect(cashableItc(12000, rows)).toBe(2000)
  })

  it('a cancelled payout or a failed cash-out gives the earned ITC back', () => {
    const rows = [
      row('royalty', 6000),
      row('payout', -5000),
      row('refund', 5000, { reference: 'payout_cancelled' }),
      row('cashout', -1000),
      row('refund', 1000, { metadata: { payout_id: 'po_1' } }),
    ]
    expect(cashableItc(6000, rows)).toBe(6000)
  })

  it('a reversed royalty, order reward or referral bonus is no longer earned', () => {
    const rows = [
      row('royalty', 3000),
      row('royalty_reversal', -3000),
      row('reward', 400),
      row('order_reward_refund', -400),
      row('earned', 50),
      row('referral_bonus_refund', -50),
    ]
    expect(cashableItc(0, rows)).toBe(0)
  })
})

describe('getCashableItc reads the whole ledger', () => {
  it('reads past the first 1,000 rows', async () => {
    for (let i = 0; i < 1500; i++) ledger.push(row('royalty', 10))
    expect(await getCashableItc(U, 1_000_000)).toBe(15000)
  })

  it('only reads this person', async () => {
    ledger.push(row('royalty', 9000, { user_id: 'someone-else' }))
    expect(await getCashableItc(U, 9000)).toBe(0)
  })

  it('fails closed when the ledger cannot be read', async () => {
    failRead = true
    await expect(getCashableItc(U, 9000)).rejects.toThrow()
  })
})

describe('checkCashable gives a plain, kind answer', () => {
  it('allows earned ITC', async () => {
    ledger.push(row('royalty', 6000))
    expect(await checkCashable(U, 6000, 5000)).toEqual({ ok: true, cashable: 6000 })
  })

  it('refuses bought ITC and says what is still possible', async () => {
    ledger.push(row('purchase', 10000))
    const r = await checkCashable(U, 10000, 5000)
    expect(r.ok).toBe(false)
    expect(r.cashable).toBe(0)
    if (!r.ok) {
      expect(r.error).toMatch(/earned/i)
      expect(r.error).toMatch(/spend/i)
    }
  })
})
