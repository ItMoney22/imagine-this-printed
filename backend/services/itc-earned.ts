/**
 * Bought ITC is spend-only (money audit 2026-11-27, ITP line P1).
 *
 * Every ITC used to redeem at $0.01: store credit (wallet.ts /itc-to-credit) or a cash-out
 * (wallet.ts /payout-request, stripe-connect.ts processInstantPayout), with only a balance
 * check. 10,000 ITC cost $70, so one buy-and-cash-out cycle paid out $91.50 for $70.
 *
 * Now only EARNED ITC can leave the store: royalties, rewards, referral rewards and referral
 * bonuses, less what was reversed and what was already cashed out or converted. Bought ITC,
 * gift cards, admin gifts, refunds of spending and welcome/sign-up ITC stay spend-only.
 * Spending draws the non-earned part first, so the cashable part is
 * min(balance, earned - withdrawn).
 *
 * Existing balances are classified from itc_transactions history (no new column): a wallet
 * row with no earned rows behind it is not cashable.
 */
import { supabase } from '../lib/supabase.js'

export interface LedgerRow {
  type: string | null
  amount: number | string | null
  reference?: string | null
  metadata?: Record<string, any> | null
}

/** Credits a person earned. */
export const EARNED_TYPES = ['reward', 'royalty', 'earned', 'referral'] as const
/** Take-backs of an earned credit (order-refunds.ts). */
export const EARNED_REVERSAL_TYPES = ['royalty_reversal', 'order_reward_refund', 'referral_bonus_refund'] as const
/** ITC that left the store as money or store credit. */
export const WITHDRAWAL_TYPES = ['payout', 'conversion', 'cashout'] as const

const READ_TYPES = [...EARNED_TYPES, ...EARNED_REVERSAL_TYPES, ...WITHDRAWAL_TYPES, 'refund']
const has = (list: readonly string[], t: string | null | undefined) => !!t && list.includes(t)

/** The referee's welcome bonus is a gift, not earnings (referral_attribution.sql). */
function isWelcomeBonus(r: LedgerRow) {
  return r.type === 'referral' && r.metadata?.reason === 'Welcome bonus'
}

/** A cancelled payout (wallet.ts) or a failed Connect payout (stripe-connect.ts) gives back what it took. */
function isWithdrawalReturn(r: LedgerRow) {
  return r.type === 'refund' && (r.reference === 'payout_cancelled' || !!r.metadata?.payout_id)
}

/** How much of `balance` was earned and is still cashable. */
export function cashableItc(balance: number, rows: LedgerRow[]): number {
  let earned = 0
  for (const r of rows) {
    const amt = Math.abs(Number(r.amount) || 0)
    if (has(EARNED_TYPES, r.type) && Number(r.amount) > 0 && !isWelcomeBonus(r)) earned += amt
    else if (has(EARNED_REVERSAL_TYPES, r.type) || has(WITHDRAWAL_TYPES, r.type)) earned -= amt
    else if (isWithdrawalReturn(r)) earned += amt
  }
  return Math.max(0, Math.min(Math.floor(Number(balance) || 0), Math.floor(earned)))
}

/** Reads the person's whole ledger (every page) and returns the cashable part. Fails closed. */
export async function getCashableItc(userId: string, balance: number): Promise<number> {
  const PAGE = 1000
  const rows: LedgerRow[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('itc_transactions')
      .select('type, amount, reference, metadata')
      .eq('user_id', userId)
      .in('type', READ_TYPES)
      .order('created_at', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`Could not read the ITC history: ${error.message}`)
    rows.push(...((data as LedgerRow[]) || []))
    if (!data || data.length < PAGE) break
  }
  return cashableItc(balance, rows)
}

export function notEarnedMessage(cashable: number): string {
  const what = cashable > 0 ? `${cashable.toLocaleString('en-US')} ITC you earned` : 'no earned ITC yet'
  return (
    `Only ITC you earned (sales, royalties and rewards) can be cashed out or turned into store credit. ` +
    `You have ${what} to use that way. ITC you bought or were given is still yours to spend on designs and orders.`
  )
}

export type CashableCheck = { ok: true; cashable: number } | { ok: false; cashable: number; error: string }

/** The one check every cash-out and store-credit path runs. */
export async function checkCashable(userId: string, balance: number, amount: number): Promise<CashableCheck> {
  const cashable = await getCashableItc(userId, balance)
  if (amount > cashable) return { ok: false, cashable, error: notEarnedMessage(cashable) }
  return { ok: true, cashable }
}
