import type { Response } from 'express'

// ---------------------------------------------------------------------------
// Moving ITC in and out of a wallet (tasks 8572ffe6, 08f10cb1, 7829adc6, c2257f7a).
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
const GIVE_BACK_ATTEMPTS = 10

/**
 * A miss means someone else just wrote, and everyone who missed with it would retry in step and miss
 * again: 8 refunds at once lost a third of their tries on a real Postgres with no wait. Spreading the
 * retries at random, a little wider each time, is what lets them through.
 */
const RETRY_SPREAD_MS = 10
const waitBeforeRetry = (attempt: number) =>
  new Promise((done) => setTimeout(done, Math.random() * RETRY_SPREAD_MS * (attempt + 1)))

/**
 * The write only lands on the balance that was read. A column that is NULL equals nothing in SQL, so
 * that case asks for it by name, or a wallet with no balance could never be credited at all.
 */
const onBalance = (write: any, read: unknown) =>
  read == null ? write.is('itc_balance', null) : write.eq('itc_balance', read) // optimistic lock

export const BALANCE_MOVED_MESSAGE = 'Your balance changed while we were charging it. Nothing was taken, please try again.'

export type WalletTake =
  | { outcome: 'taken'; balanceBefore: number; balanceAfter: number }
  | { outcome: 'short'; current: number }
  | { outcome: 'moving' }
  | { outcome: 'failed'; reason: string }

export type WalletRefusal = Exclude<WalletTake, { outcome: 'taken' }>

/**
 * maybeLanded: the write itself errored, so it may have landed and only its answer was lost. A caller
 * holding a claim keeps it then: letting go would pay a second time. With no flag, nothing moved.
 */
export type WalletWriteFailed = { outcome: 'failed'; reason: string; maybeLanded?: boolean }

export type WalletAdd =
  | { outcome: 'added'; balanceBefore: number; balanceAfter: number }
  | WalletWriteFailed

export type WalletClawback =
  | { outcome: 'taken'; taken: number; shortfall: number; balanceBefore: number; balanceAfter: number }
  | WalletWriteFailed

export type WalletSet =
  | { outcome: 'set'; balanceBefore: number; balanceAfter: number }
  | { outcome: 'moving' }
  | WalletWriteFailed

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
  /** An admin debit may push a wallet below zero on purpose. Nothing else should set this. */
  allowNegative?: boolean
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
  { site, attempts = CHARGE_WRITE_ATTEMPTS, allowNegative = false }: TakeOptions,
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
      if (!allowNegative && Number(balance) < cost) return { outcome: 'short', current: Number(balance) }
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
  const failed = (reason: string, maybeLanded?: boolean): WalletAdd => {
    console.error(`[${site}] ⚠️ ITC GIVE-BACK FAILED, the customer is owed this by hand:`, { userId, amount, reason, maybeLanded })
    return maybeLanded ? { outcome: 'failed', reason, maybeLanded } : { outcome: 'failed', reason }
  }

  // NaN goes over the wire as null, which would blank the wallet. A NUMERIC can arrive as a string,
  // and adding one to a balance would write 100 and 50 as 10050.
  const credit = Number(amount)
  if (!Number.isFinite(credit) || credit < 0) return failed(`not a credit: ${amount}`)

  for (let attempt = 0; attempt < attempts; attempt++) {
    const { data: wallet, error: readError } = await db
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()
    if (readError || !wallet) return failed(readError?.message ?? 'wallet not found')

    const balanceBefore = Number(wallet.itc_balance)
    const balanceAfter = balanceBefore + credit
    const write = db.from('user_wallets').update({ itc_balance: balanceAfter }).eq('user_id', userId)
    const { data: written, error: writeError } = await onBalance(write, wallet.itc_balance).select('itc_balance')
    if (writeError) return failed(writeError.message, true)
    if (written?.length) return { outcome: 'added', balanceBefore, balanceAfter }
    await waitBeforeRetry(attempt)
  }
  return failed('the balance kept moving')
}

/**
 * Take back up to `amount` from the wallet as it stands now, floored at zero: a refund's clawback
 * must never push someone negative, so what it could not reach comes back as `shortfall` for the
 * caller to record. Same lock as a credit, because the floor is only right on a balance that holds.
 */
export async function clawBackFromWallet(
  db: Db,
  userId: string,
  amount: number,
  { site, attempts = GIVE_BACK_ATTEMPTS }: TakeOptions,
): Promise<WalletClawback> {
  const failed = (reason: string, maybeLanded?: boolean): WalletClawback => {
    console.error(`[${site}] ⚠️ ITC CLAWBACK FAILED, this is still owed back:`, { userId, amount, reason, maybeLanded })
    return maybeLanded ? { outcome: 'failed', reason, maybeLanded } : { outcome: 'failed', reason }
  }

  const owed = Number(amount)
  if (!Number.isFinite(owed) || owed < 0) return failed(`not a clawback: ${amount}`)

  for (let attempt = 0; attempt < attempts; attempt++) {
    const { data: wallet, error: readError } = await db
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()
    if (readError || !wallet) return failed(readError?.message ?? 'wallet not found')

    const balanceBefore = Number(wallet.itc_balance)
    // A wallet already below zero has nothing to take: the min alone would pay it up to zero.
    const taken = Math.max(0, Math.min(balanceBefore, owed))
    const shortfall = owed - taken
    if (taken === 0) return { outcome: 'taken', taken, shortfall, balanceBefore, balanceAfter: balanceBefore }

    const balanceAfter = balanceBefore - taken
    const write = db.from('user_wallets').update({ itc_balance: balanceAfter }).eq('user_id', userId)
    const { data: written, error: writeError } = await onBalance(write, wallet.itc_balance).select('itc_balance')
    if (writeError) return failed(writeError.message, true)
    if (written?.length) return { outcome: 'taken', taken, shortfall, balanceBefore, balanceAfter }
    await waitBeforeRetry(attempt)
  }
  return failed('the balance kept moving')
}

/**
 * Set a wallet to an exact balance, for an admin who typed one. One try and no re-read: the number
 * was chosen looking at the balance that was read, so if that moved the admin has to look again.
 * Writing it anyway would erase whatever landed.
 */
export async function setWalletBalance(db: Db, userId: string, readBalance: number, newBalance: number): Promise<WalletSet> {
  const target = Number(newBalance)
  if (!Number.isFinite(target) || target < 0) return { outcome: 'failed', reason: `not a balance: ${newBalance}` }

  const write = db.from('user_wallets').update({ itc_balance: target }).eq('user_id', userId)
  const { data: written, error: writeError } = await onBalance(write, readBalance).select('itc_balance')
  if (writeError) return { outcome: 'failed', reason: writeError.message, maybeLanded: true }
  if (!written?.length) return { outcome: 'moving' }
  return { outcome: 'set', balanceBefore: Number(readBalance), balanceAfter: target }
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
