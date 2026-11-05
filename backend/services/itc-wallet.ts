import type { Response } from 'express'

// ---------------------------------------------------------------------------
// Taking ITC out of a wallet (tasks 8572ffe6, 08f10cb1, 7829adc6).
//
// Every charge reads the balance, checks it and writes the result, and the wallet can move in
// between. Write without checking and a credit that landed in the gap is erased, and a spend that
// landed in it is given back: on a real Postgres eight requests at once got eight designs for one
// charge. So the write only lands if the balance is still the one that was read.
//
// NOT THE decrement_itc RPC. One atomic statement would be better than this and needs no retry,
// but MIGRATION_LEDGER.md records it, and the non-negative CHECK that ships with it, as never
// applied to prod. Applying them is a database write that needs its own ruling.
// ---------------------------------------------------------------------------

type Db = { from(table: string): any }

/** How many times a charge re-reads a balance that moved under it before it gives up. */
const CHARGE_WRITE_ATTEMPTS = 3

/** A give-back tries harder than a charge: giving up on one leaves the customer out of pocket. */
const GIVE_BACK_ATTEMPTS = 5

export const BALANCE_MOVED_MESSAGE = 'Your balance changed while we were charging it. Nothing was taken, please try again.'

export type WalletTake =
  | { outcome: 'taken'; balanceBefore: number; balanceAfter: number }
  | { outcome: 'short'; current: number }
  | { outcome: 'moving' }
  | { outcome: 'failed'; reason: string }

export type WalletRefusal = Exclude<WalletTake, { outcome: 'taken' }>

export type WalletAdd =
  | { outcome: 'added'; balanceBefore: number; balanceAfter: number }
  | { outcome: 'failed'; reason: string }

export type StoreCreditTake =
  | { outcome: 'taken'; balanceBefore: number; balanceAfter: number; usdAfter: number }
  | WalletRefusal

type TakeOptions = {
  /** Names the caller in the log line a refusal leaves. */
  site: string
  /**
   * Pass 1 when the route has an "already bought" or "already pending" guard that runs before the
   * charge. A retry re-reads and charges again without passing that guard a second time, so a double
   * click would pay twice. One try answers 409, and the customer's next try lands on the guard.
   *
   * A guard that is itself one atomic write is different: an order's paid claim or a job's queue
   * claim lets exactly one caller through, so nobody is left to retry past it. Those keep the
   * default, because a refusal there costs more than a click.
   */
  attempts?: number
}

/**
 * Take a charge under an optimistic lock, so a credit that lands after the caller read the balance
 * survives instead of being written over. A miss reads again rather than failing: a refund landing
 * is no reason to refuse a paid click. Every re-read checks the balance afresh, because a spend can
 * land in the gap too and the database does not stop a wallet going negative.
 *
 * Pass the balance exactly as it was read: it is compared in the database, so a rounded or
 * defaulted copy would miss every time.
 */
export async function takeFromWallet(
  db: Db,
  userId: string,
  readBalance: number,
  cost: number,
  { site, attempts = CHARGE_WRITE_ATTEMPTS }: TakeOptions,
): Promise<WalletTake> {
  // NaN goes over the wire as null, so a bad request body would blank the wallet it was charging.
  if (!Number.isFinite(Number(cost)) || Number(cost) < 0) return { outcome: 'failed', reason: `not a charge: ${cost}` }

  let balance = readBalance
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      const { data: wallet, error: readError } = await db
        .from('user_wallets')
        .select('itc_balance')
        .eq('user_id', userId)
        .single()
      if (readError || !wallet) return { outcome: 'failed', reason: readError?.message ?? 'wallet not found' }
      balance = wallet.itc_balance
      if (Number(balance) < cost) return { outcome: 'short', current: Number(balance) }
    }

    const balanceAfter = Number(balance) - cost
    const { data: written, error: writeError } = await db
      .from('user_wallets')
      .update({ itc_balance: balanceAfter })
      .eq('user_id', userId)
      .eq('itc_balance', balance) // optimistic lock
      .select('itc_balance')
    if (writeError) return { outcome: 'failed', reason: writeError.message }
    if (written?.length) return { outcome: 'taken', balanceBefore: Number(balance), balanceAfter }
  }
  console.error(`[${site}] ⚠️ ITC charge refused, the balance kept moving:`, { userId, cost })
  return { outcome: 'moving' }
}

/**
 * Give ITC back onto the wallet as it stands now, under the same lock. Adding to a fresh read is the
 * whole point: writing back the balance from before the charge erases whatever landed since.
 *
 * A read that fails writes nothing. Only call this for money that really was taken.
 */
export async function addToWallet(
  db: Db,
  userId: string,
  amount: number,
  { site, attempts = GIVE_BACK_ATTEMPTS }: TakeOptions,
): Promise<WalletAdd> {
  const failed = (reason: string): WalletAdd => {
    console.error(`[${site}] ⚠️ ITC GIVE-BACK FAILED, the customer is owed this by hand:`, { userId, amount, reason })
    return { outcome: 'failed', reason }
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    const { data: wallet, error: readError } = await db
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()
    if (readError || !wallet) return failed(readError?.message ?? 'wallet not found')

    const balanceBefore = Number(wallet.itc_balance)
    const balanceAfter = balanceBefore + amount
    const { data: written, error: writeError } = await db
      .from('user_wallets')
      .update({ itc_balance: balanceAfter })
      .eq('user_id', userId)
      .eq('itc_balance', wallet.itc_balance) // optimistic lock
      .select('itc_balance')
    if (writeError) return failed(writeError.message)
    if (written?.length) return { outcome: 'added', balanceBefore, balanceAfter }
  }
  return failed('the balance kept moving')
}

/**
 * Turn ITC into store credit. Both balances move in one statement and both are locked: taking the
 * ITC first and adding the credit second would leave a crash between them with the ITC gone, and a
 * lock on the ITC alone would erase store credit that landed in the gap.
 */
export async function takeForStoreCredit(
  db: Db,
  userId: string,
  read: { itc_balance: number; usd_balance: number | null },
  cost: number,
  credit: number,
  { site, attempts = CHARGE_WRITE_ATTEMPTS }: TakeOptions,
): Promise<StoreCreditTake> {
  let { itc_balance: balance, usd_balance: usd } = read
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      const { data: wallet, error: readError } = await db
        .from('user_wallets')
        .select('itc_balance, usd_balance')
        .eq('user_id', userId)
        .single()
      if (readError || !wallet) return { outcome: 'failed', reason: readError?.message ?? 'wallet not found' }
      balance = wallet.itc_balance
      usd = wallet.usd_balance
      if (Number(balance) < cost) return { outcome: 'short', current: Number(balance) }
    }

    const balanceAfter = Number(balance) - cost
    const usdAfter = Number(usd || 0) + credit
    const write = db
      .from('user_wallets')
      .update({ itc_balance: balanceAfter, usd_balance: usdAfter })
      .eq('user_id', userId)
      .eq('itc_balance', balance) // optimistic lock
    // A column that is NULL equals nothing in SQL, so that case has to ask for it by name.
    const locked = usd === null ? write.is('usd_balance', null) : write.eq('usd_balance', usd)
    const { data: written, error: writeError } = await locked.select('itc_balance')
    if (writeError) return { outcome: 'failed', reason: writeError.message }
    if (written?.length) return { outcome: 'taken', balanceBefore: Number(balance), balanceAfter, usdAfter }
  }
  console.error(`[${site}] ⚠️ ITC charge refused, the balance kept moving:`, { userId, cost })
  return { outcome: 'moving' }
}

type RefusalAnswers = {
  site: string
  /** What this route has always answered when the wallet cannot cover the charge. */
  short: (current: number) => { status: number; body: Record<string, unknown> }
  /** What it has always answered when the charge write fails. */
  failed: Record<string, unknown>
  /** Fields every answer from this route carries, such as realistic-mockups' ok: false. */
  envelope?: Record<string, unknown>
}

/** Answer a charge that took nothing, in the shape the route's client already reads. */
export function refuseCharge(res: Response, take: WalletRefusal, { site, short, failed, envelope }: RefusalAnswers) {
  if (take.outcome === 'short') {
    const { status, body } = short(take.current)
    return res.status(status).json({ ...envelope, ...body })
  }
  if (take.outcome === 'moving') {
    return res.status(409).json({ ...envelope, error: BALANCE_MOVED_MESSAGE })
  }
  console.error(`[${site}] ❌ Failed to deduct ITC credits:`, take.reason)
  return res.status(500).json({ ...envelope, ...failed })
}
