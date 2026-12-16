// ---------------------------------------------------------------------------
// A paid image job that fails for good gives its ITC back, once (task f6d2643f).
//
// POST /create and POST /:id/variations take the ITC when they queue the job and stamp the
// charge's ledger id on it. If the image then fails, nobody refunded it: routes/user-products.ts
// only covers failures inside the request. This settles those charges.
//
// WHY A SWEEP. 'failed' gets written from the worker's catch, the worker's prediction poll,
// GET /:id/status and the replicate callback. Reading the status catches every writer, and a
// refund that hits a database blip simply runs again on the next tick instead of being lost to a
// log line. It runs at the end of the worker tick, so a job refunds on the tick it fails.
//
// WHAT COUNTS AS FOR GOOD. Every job on the charge is 'succeeded' or 'failed'. A 'blocked' job
// (credit pause, services/image-credit-outage.ts) is held, not failed: it restarts by itself. So
// are 'queued' and 'running'. Any of those holds the whole charge.
//
// ONE REFUND PER CHARGE, three checks, none of which needs the other two:
//   1. itc_charge_settled on the job: the sweep stops reading a job it has finished with.
//   2. A refund row naming the charge in metadata.refunded_transaction_id: covers a refund this
//      code did not write (the route's own, a hand backfill).
//   3. The latch: metadata.refund_claim on the charge's ledger row, taken by compare-and-swap, so
//      of any number of racing workers exactly one moves money. This is the one that needs no
//      schema: live state of itc_transactions_one_refund_per_debit is unknown (it is on main in
//      20261013120000_itc_refund_guard.sql, nothing records it running on prod).
//
// The latch is on the charge because the charge is what can only be owed once. Not on the job:
// three variation jobs share a charge. And never in ai_jobs.output, where creator-studio.ts keeps
// its own: POST /jobs/:jobId/retry wipes output, so a retried job would pay again.
//
// /VARIATIONS. Three jobs on one 25 ITC charge. The charge settles once all three are done, with
// ONE refund row for the share that failed: round(25 x failed / 3) = 8, 17, 25. One row because
// the guard index allows one refund row per debit. A retry after that pays nothing more.
//
// A retried job that later renders keeps its refund: the customer paid once and was refunded
// once. Retry is admin-only, so that is the admin's call.
//
// WHEN IT STOPS SHORT. Two statements cannot be one transaction over PostgREST, so a crash between
// the latch and the ledger row leaves money uncertain. Every such case fails towards not paying
// twice, and the charge stays latched with no refund row. This lists them:
//   select c.* from itc_transactions c where c.metadata ? 'refund_claim' and not exists (
//     select 1 from itc_transactions r where r.type = 'refund'
//        and r.metadata->>'refunded_transaction_id' = c.id::text);
// ---------------------------------------------------------------------------

type Db = { from(table: string): any }

/** How many failed jobs one sweep looks at. Normally none. */
const SWEEP_BATCH = 100

/** How many times a refund re-reads a balance that moved under it before it gives up. */
const WALLET_WRITE_ATTEMPTS = 3

/** A refund holds its latch for seconds, so a latch this old was left by a worker that died. */
const LATCH_PATIENCE_MS = 10 * 60_000

/** The only jobs this refunds: nothing else carries the stamp, and mockups copy input around. */
const PAID_JOB_TYPE = 'replicate_image'

const FINISHED_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed'])

/** A charge this may refund, and the reference its refund row carries. Anything else is refused. */
const REFUND_REFERENCE: Record<string, string> = {
  design_generation: 'design_generation_refund',
  design_variation: 'design_variation_refund',
}

type Outcome = 'refunded' | 'nothing_owed' | 'already_refunded' | 'not_a_design_charge' | 'latched_elsewhere' | 'uncertain'

/** Nothing moved, so the latch can come off and the next tick can try again. */
class WalletUntouched extends Error {}

/** What goes on each job's input. No ledger id means no key to refund on, so the job carries nothing. */
export function chargeStamp(chargeId: string | null, jobCount: number): Record<string, string | number> {
  return chargeId ? { itc_charge_id: chargeId, itc_charge_jobs: jobCount } : {}
}

/** The failed share of a charge, in whole ITC. Never more than the charge. */
export function refundOwed(charged: number, failedJobs: number, paidJobs: number): number {
  const jobs = Math.max(1, paidJobs)
  return Math.round((charged * Math.min(failedJobs, jobs)) / jobs)
}

/** Add to whatever is in the wallet now, under the optimistic lock routes/tryon.ts uses. */
async function addToWallet(db: Db, userId: string, amount: number): Promise<number> {
  for (let attempt = 0; attempt < WALLET_WRITE_ATTEMPTS; attempt++) {
    const { data: wallet, error: readError } = await db
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()
    if (readError || !wallet) throw new WalletUntouched(readError?.message ?? 'wallet not found')

    const balanceAfter = Number(wallet.itc_balance) + amount
    const { data: written, error: writeError } = await db
      .from('user_wallets')
      .update({ itc_balance: balanceAfter })
      .eq('user_id', userId)
      .eq('itc_balance', wallet.itc_balance) // optimistic lock
      .select('itc_balance')
    // A write that errored may still have landed: its answer is what got lost.
    if (writeError) throw new Error(writeError.message)
    if (written?.length) return balanceAfter
  }
  throw new WalletUntouched('the balance kept moving')
}

/** Pay what the charge is owed. Returns null when the next tick should try again. */
async function payCharge(db: Db, chargeId: string, jobs: any[]): Promise<Outcome | null> {
  const { data: charge, error: chargeError } = await db
    .from('itc_transactions')
    .select('id, user_id, type, amount, reference, metadata')
    .eq('id', chargeId)
    .maybeSingle()
  if (chargeError) throw new Error(chargeError.message)

  // Who and how much come from the ledger, never from the job.
  const reference = charge?.type === 'usage' && Number(charge.amount) < 0 ? REFUND_REFERENCE[charge.reference] : undefined
  if (!reference) {
    console.error('[itc-refund] ⚠️ Job names a charge this cannot refund:', { chargeId, jobId: jobs[0].id })
    return 'not_a_design_charge'
  }

  const failed = jobs.filter((job) => job.status === 'failed').length
  const paidJobs = Number(jobs[0].input?.itc_charge_jobs) || 1
  const owed = refundOwed(-Number(charge.amount), failed, paidJobs)
  if (owed <= 0) return 'nothing_owed'

  const { data: refunds, error: refundsError } = await db
    .from('itc_transactions')
    .select('id')
    .eq('type', 'refund')
    .eq('metadata->>refunded_transaction_id', chargeId)
    .limit(1)
  if (refundsError) throw new Error(refundsError.message)
  if (refunds?.length) return 'already_refunded'

  const { data: latched, error: latchError } = await db
    .from('itc_transactions')
    .update({ metadata: { ...(charge.metadata ?? {}), refund_claim: { at: new Date().toISOString(), job_id: jobs[0].id } } })
    .eq('id', chargeId)
    .is('metadata->>refund_claim', null)
    .select('id')
  if (latchError) throw new Error(latchError.message)
  if (!latched?.length) {
    // The holder finishes, or lets go to try again, so the job stays open for it. Closing it here
    // would strand a customer whose refund the holder has not paid yet. An unreadable age waits too:
    // this read of the charge can predate the latch.
    const heldFor = Date.now() - Date.parse(charge.metadata?.refund_claim?.at)
    if (!(heldFor >= LATCH_PATIENCE_MS)) return null
    console.error('[itc-refund] 🚨 ITC REFUND FAILED, a dead worker left the latch, customer may be owed:', {
      chargeId,
      userId: charge.user_id,
      owed,
    })
    return 'latched_elsewhere'
  }

  let balanceAfter: number
  try {
    balanceAfter = await addToWallet(db, charge.user_id, owed)
  } catch (error: any) {
    const untouched = error instanceof WalletUntouched
    console.error(`[itc-refund] 🚨 ITC REFUND FAILED, customer is owed ${owed} ITC:`, {
      userId: charge.user_id,
      chargeId,
      moneyMoved: untouched ? false : 'unknown',
      reason: error.message,
    })
    if (!untouched) return 'uncertain'
    const { error: releaseError } = await db
      .from('itc_transactions')
      .update({ metadata: charge.metadata ?? {} })
      .eq('id', chargeId)
    if (releaseError) console.error('[itc-refund] 🚨 Latch stuck on:', { chargeId, reason: releaseError.message })
    return null
  }

  const { error: ledgerError } = await db.from('itc_transactions').insert({
    user_id: charge.user_id,
    type: 'refund',
    amount: owed,
    balance_after: balanceAfter,
    reference,
    metadata: {
      refunded_transaction_id: chargeId,
      description:
        reference === 'design_generation_refund'
          ? 'Refund: design generation failed'
          : `Refund: ${failed} of ${paidJobs} design variations failed`,
    },
  })
  if (ledgerError) {
    console.error('[itc-refund] ⚠️ ITC refunded but the ledger row failed:', {
      userId: charge.user_id,
      chargeId,
      owed,
      balanceAfter,
      reason: ledgerError.message,
    })
  } else {
    console.log('[itc-refund] 💸 ITC refunded:', { userId: charge.user_id, owed, chargeId, balanceAfter })
  }
  return 'refunded'
}

async function settleCharge(db: Db, chargeId: string, productId: string): Promise<void> {
  const { data: jobs, error } = await db
    .from('ai_jobs')
    .select('id, status, input')
    .eq('product_id', productId)
    .eq('type', PAID_JOB_TYPE)
    .eq('input->>itc_charge_id', chargeId)
  if (error) throw new Error(error.message)
  if (!jobs?.length || jobs.some((job: any) => !FINISHED_STATUSES.has(job.status))) return

  const outcome = await payCharge(db, chargeId, jobs)
  if (!outcome) return

  const at = new Date().toISOString()
  for (const job of jobs) {
    await db
      .from('ai_jobs')
      .update({ input: { ...job.input, itc_charge_settled: { outcome, at } } })
      .eq('id', job.id)
  }
}

/** Once per worker tick: settle every charge whose jobs have all finished and one failed. */
export async function settleFailedPaidJobs(db: Db): Promise<void> {
  const { data: failed, error } = await db
    .from('ai_jobs')
    .select('product_id, input')
    .eq('status', 'failed')
    .eq('type', PAID_JOB_TYPE)
    .not('input->>itc_charge_id', 'is', null)
    .is('input->>itc_charge_settled', null)
    .order('updated_at', { ascending: true })
    .limit(SWEEP_BATCH)
  if (error) throw new Error(error.message)

  const charges = new Map<string, string>()
  for (const job of failed ?? []) charges.set(job.input.itc_charge_id, job.product_id)

  for (const [chargeId, productId] of charges) {
    try {
      await settleCharge(db, chargeId, productId)
    } catch (err: any) {
      console.error('[itc-refund] ❌ Could not settle charge, trying again next tick:', { chargeId, reason: err?.message })
    }
  }
}
