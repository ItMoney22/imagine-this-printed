import { Router, Request, Response } from 'express'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { supabase } from '../lib/supabase.js'
import { processOrderCompletion } from '../services/order-reward-service.js'
import {
  createReferralCode,
  validateReferralCode,
  processReferralSignup,
  processReferralFirstPurchase,
  getReferralStats,
  getPlatformReferralStats
} from '../services/referral-service.js'
import {
  createExpressAccount,
  createOnboardingLink,
  getConnectAccountStatus,
  calculateCashout,
  processInstantPayout,
  MINIMUM_CASHOUT_ITC,
  ITC_TO_USD as CONNECT_ITC_TO_USD
} from '../services/stripe-connect.js'
import { ITC_TO_USD_RATE } from '../config/itc-pricing.js'
import { checkCashable } from '../services/itc-earned.js'
import { payVendorShareForOrder } from '../services/vendor-share.js'
import { recordCouponUsage } from './coupons.js'
import { calculateOrderPricing, evaluateCheckoutAmount, pricingItemsFromCart } from '../services/order-pricing.js'
import { sanitizeAttribution, DIRECT_ATTRIBUTION } from '../services/order-attribution.js'
import { isStoreReferralCode } from '../services/store-referral.js'
import { liveOptInStamp } from '../services/print-live.js'
import { addToWallet, BALANCE_MOVED_MESSAGE, takeFromWallet, takeForStoreCredit, refuseCharge, type WalletTake } from '../services/itc-wallet.js'

const router = Router()

// The (type, reference) shape POST /deduct-itc writes on every feature debit.
// POST /refund-itc will only ever pay back a row of exactly this shape — see the
// security note on that route — so the two must be changed together.
const FEATURE_DEBIT_TYPE = 'usage'
const FEATURE_DEBIT_REFERENCE = 'feature_usage'

// Per-IP rate limit for the public referral-code validate endpoint. The
// endpoint is intentionally pre-auth (signup flow validates a code before
// the user has an account), so requireAuth would break the legitimate
// flow. Rate-limiting prevents brute-force enumeration of the 36^6 ~= 2.2B
// referral-code space — at 10 attempts/min, exhausting the space would
// take ~419 years. Same in-memory pattern used in account.ts:378-410.
const referralValidateRateLimit = new Map<string, { count: number; resetAt: number }>()
function checkReferralValidateLimit(ip: string): boolean {
  const now = Date.now()
  const state = referralValidateRateLimit.get(ip)
  if (!state || state.resetAt < now) {
    referralValidateRateLimit.set(ip, { count: 1, resetAt: now + 60_000 })
    return true
  }
  if (state.count >= 10) return false
  state.count++
  return true
}

// GET /api/wallet/get - Get user wallet data
router.get('/get', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Fetch wallet from user_wallets table
    const { data: wallet, error } = await supabase
      .from('user_wallets')
      .select('*')
      .eq('user_id', userId)
      .single()

    if (error) {
      console.error('[wallet/get] Error fetching wallet:', error)
      return res.status(500).json({ error: 'Failed to fetch wallet data' })
    }

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found' })
    }

    return res.json({ ok: true, wallet })
  } catch (error: any) {
    console.error('[wallet/get] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// GET /api/wallet/transactions/itc - Get ITC transaction history
router.get('/transactions/itc', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { limit = 50, offset = 0 } = req.query

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { data: transactions, error } = await supabase
      .from('itc_transactions')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(Number(offset), Number(offset) + Number(limit) - 1)

    if (error) {
      console.error('[wallet/transactions/itc] Error:', error)
      return res.status(500).json({ error: 'Failed to fetch transactions' })
    }

    return res.json({ ok: true, transactions })
  } catch (error: any) {
    console.error('[wallet/transactions/itc] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// GET /api/wallet/rewards/orders - Get order rewards history
router.get('/rewards/orders', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { limit = 50, offset = 0 } = req.query

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Fetch order rewards with order details
    const { data: rewards, error } = await supabase
      .from('order_rewards')
      .select(`
        *,
        orders:order_id (
          id,
          total,
          status,
          created_at
        )
      `)
      .eq('user_id', userId)
      .eq('status', 'awarded')
      .order('awarded_at', { ascending: false })
      .range(Number(offset), Number(offset) + Number(limit) - 1)

    if (error) {
      console.error('[wallet/rewards/orders] Error:', error)
      return res.status(500).json({ error: 'Failed to fetch order rewards' })
    }

    return res.json({ ok: true, rewards })
  } catch (error: any) {
    console.error('[wallet/rewards/orders] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// POST /api/wallet/referral/create - Create referral code
router.post('/referral/create', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { description } = req.body

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Check if user already has an active code
    const { data: existing } = await supabase
      .from('referral_codes')
      .select('*')
      .eq('user_id', userId)
      .eq('is_active', true)
      .single()

    if (existing) {
      return res.json({
        ok: true,
        code: existing,
        message: 'You already have an active referral code'
      })
    }

    // Create new code
    const result = await createReferralCode({
      userId,
      description
    })

    if (!result.success) {
      return res.status(400).json({ error: result.error })
    }

    return res.json({
      ok: true,
      code: result.code,
      message: 'Referral code created successfully'
    })
  } catch (error: any) {
    console.error('[wallet/referral/create] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// GET /api/wallet/referral/stats - Get referral statistics
router.get('/referral/stats', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const result = await getReferralStats(userId)

    if (!result.success) {
      return res.status(500).json({ error: result.error })
    }

    return res.json({
      ok: true,
      stats: result.stats
    })
  } catch (error: any) {
    console.error('[wallet/referral/stats] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// POST /api/wallet/referral/validate - Validate a referral code
// Public (no requireAuth) by design — called during signup before the user
// has a JWT. Rate-limited per IP to prevent enumeration of valid codes.
router.post('/referral/validate', async (req: Request, res: Response): Promise<any> => {
  try {
    const { code } = req.body
    if (!code) {
      return res.status(400).json({ error: 'Referral code is required' })
    }

    const ip = (req.ip || req.headers['x-forwarded-for'] || 'unknown') as string
    if (!checkReferralValidateLimit(ip)) {
      return res.status(429).json({ error: 'Too many validation attempts, slow down' })
    }

    const result = await validateReferralCode(code)

    return res.json({
      ok: result.valid,
      valid: result.valid,
      error: result.error
    })
  } catch (error: any) {
    console.error('[wallet/referral/validate] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// POST /api/wallet/referral/apply - Record the referral link a new account
// arrived through. Called once by the site after the account's first sign-in
// (src/components/ReferralApplier.tsx). 200 = recorded (or the same link was
// already recorded: a no-op); 4xx = final refusal, the site clears the stored
// link and never retries; 5xx = try again on the next sign-in.
router.post('/referral/apply', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { code } = req.body || {}

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Referral code is required' })
    }

    // A store owner's link (?ref=CRYSTAL) isn't an account referral: it pays her a cut of
    // what this visitor buys (services/store-referral.ts), so the site keeps it for checkout.
    if (await isStoreReferralCode(code)) {
      return res.json({ ok: true, store: true, message: 'Store link kept for checkout' })
    }

    // user_profiles.id is the auth user id. (user_id is NULL on most live
    // rows: handle_new_user never sets it, so the old .eq('user_id') lookup
    // answered 404 for nearly every account.)
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('email')
      .eq('id', userId)
      .maybeSingle()

    const result = await processReferralSignup(code, userId, profile?.email || req.user?.email || '')

    if (!result.success) {
      if (result.reason === 'invalid_code' || result.reason === 'bad_type') {
        return res.status(400).json({ error: result.error, reason: result.reason })
      }
      if (result.reason) {
        return res.status(409).json({ error: result.error, reason: result.reason })
      }
      return res.status(500).json({ error: result.error || 'Could not record referral' })
    }

    return res.json({
      ok: true,
      already: !!result.already,
      message: result.already ? 'Referral already recorded' : 'Referral recorded'
    })
  } catch (error: any) {
    console.error('[wallet/referral/apply] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// ==============================================
// ITC CASHOUT / PAYOUT REQUESTS
// ==============================================

// Minimum ITC for payout = 5000 ITC ($50)
const MINIMUM_PAYOUT_ITC = 5000
// Processing fee = 5%
const PAYOUT_FEE_PERCENT = 5
// ITC to USD conversion — single canonical source, backend/config/itc-pricing.ts
// (used to be a hardcoded local 0.01 that happened to agree with the canonical
// rate; sourcing it from the config means it can't silently drift again).
const ITC_TO_USD = ITC_TO_USD_RATE

/**
 * GET /api/wallet/payout-requests
 * Get user's payout request history
 */
router.get('/payout-requests', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { data: requests, error } = await supabase
      .from('payout_requests')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })

    if (error) {
      console.error('[wallet/payout-requests] Error:', error)
      return res.status(500).json({ error: 'Failed to fetch payout requests' })
    }

    return res.json({ ok: true, requests: requests || [] })
  } catch (error: any) {
    console.error('[wallet/payout-requests] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/payout-request
 * Request a payout (cash out ITC)
 */
router.post('/payout-request', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { amount_itc, payout_method, payout_details } = req.body

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Validate amount
    if (!amount_itc || amount_itc < MINIMUM_PAYOUT_ITC) {
      return res.status(400).json({
        error: `Minimum payout is ${MINIMUM_PAYOUT_ITC} ITC ($${(MINIMUM_PAYOUT_ITC * ITC_TO_USD).toFixed(2)})`,
        minimum: MINIMUM_PAYOUT_ITC
      })
    }

    // Validate payout method
    if (!payout_method || !['paypal', 'venmo', 'bank'].includes(payout_method)) {
      return res.status(400).json({ error: 'Invalid payout method. Choose: paypal, venmo, or bank' })
    }

    // Validate payout details
    if (!payout_details || !payout_details.email) {
      return res.status(400).json({ error: 'Payout details required (email for PayPal/Venmo)' })
    }

    // Check wallet balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      return res.status(404).json({ error: 'Wallet not found' })
    }

    if (wallet.itc_balance < amount_itc) {
      return res.status(400).json({
        error: 'Insufficient ITC balance',
        required: amount_itc,
        current: wallet.itc_balance
      })
    }

    // Only earned ITC can be cashed out; bought ITC is spend-only (money audit 2026-11-27).
    const earned = await checkCashable(userId, wallet.itc_balance, amount_itc)
    if (!earned.ok) {
      return res.status(400).json({ error: earned.error, code: 'itc_not_earned', cashable: earned.cashable })
    }

    // Check for pending requests (prevent spam)
    const { data: pendingRequests } = await supabase
      .from('payout_requests')
      .select('id')
      .eq('user_id', userId)
      .eq('status', 'pending')

    if (pendingRequests && pendingRequests.length > 0) {
      return res.status(400).json({
        error: 'You already have a pending payout request. Please wait for it to be processed.'
      })
    }

    // Calculate USD amount (minus fee)
    const grossUsd = amount_itc * ITC_TO_USD
    const feeUsd = grossUsd * (PAYOUT_FEE_PERCENT / 100)
    const netUsd = grossUsd - feeUsd

    // Deduct ITC from wallet. One try: the pending-request guard above has run, and a retry would
    // file a second payout from a double click. The 409 sends the customer back through that guard.
    const site = 'wallet/payout-request'
    const take = await takeFromWallet(supabase, userId, wallet.itc_balance, amount_itc, { site, attempts: 1 })
    if (take.outcome !== 'taken') {
      return refuseCharge(res, take, {
        site,
        short: (current) => ({ status: 400, body: { error: 'Insufficient ITC balance', required: amount_itc, current } }),
        failed: { error: 'Failed to deduct ITC' },
      })
    }
    const newBalance = take.balanceAfter

    // Log the transaction (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    const { error: payoutLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'payout',
      amount: -amount_itc,
      balance_after: newBalance,
      reference: 'payout_request',
      metadata: {
        description: `Payout request: ${amount_itc} ITC -> $${netUsd.toFixed(2)} via ${payout_method}`,
        payout_method,
        gross_usd: grossUsd,
        fee_usd: feeUsd,
        net_usd: netUsd
      }
    })
    if (payoutLedgerError) console.error('[wallet/payout-request] ledger insert failed:', payoutLedgerError.message)

    // Create payout request
    const { data: request, error: requestError } = await supabase
      .from('payout_requests')
      .insert({
        user_id: userId,
        amount_itc,
        amount_usd: netUsd,
        payout_method,
        payout_details,
        status: 'pending'
      })
      .select()
      .single()

    if (requestError) {
      console.error('[wallet/payout-request] Request error:', requestError)
      // Give the ITC back onto the wallet as it stands now: writing the first read back would erase
      // anything that landed since.
      const back = await addToWallet(supabase, userId, amount_itc, { site })
      if (back.outcome === 'added') {
        const { error: refundLedgerError } = await supabase.from('itc_transactions').insert({
          user_id: userId,
          type: 'refund',
          amount: amount_itc,
          balance_after: back.balanceAfter,
          reference: 'payout_request_refund',
          metadata: { description: `Payout request could not be created - ${amount_itc} ITC returned` }
        })
        if (refundLedgerError) console.error('[wallet/payout-request] refund ledger insert failed:', refundLedgerError.message)
      }
      return res.status(500).json({ error: 'Failed to create payout request' })
    }

    console.log('[wallet/payout-request] ✅ Payout request created:', {
      userId,
      amount_itc,
      net_usd: netUsd,
      method: payout_method
    })

    return res.json({
      ok: true,
      message: 'Payout request submitted successfully',
      request,
      summary: {
        itc_amount: amount_itc,
        gross_usd: grossUsd,
        fee_usd: feeUsd,
        fee_percent: PAYOUT_FEE_PERCENT,
        net_usd: netUsd,
        new_balance: newBalance
      }
    })
  } catch (error: any) {
    console.error('[wallet/payout-request] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * DELETE /api/wallet/payout-request/:id
 * Cancel a pending payout request
 */
router.delete('/payout-request/:id', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Get the request and verify ownership + status
    const { data: request, error: fetchError } = await supabase
      .from('payout_requests')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .single()

    if (fetchError || !request) {
      return res.status(404).json({ error: 'Payout request not found' })
    }

    if (request.status !== 'pending') {
      return res.status(400).json({
        error: `Cannot cancel a ${request.status} payout request`
      })
    }

    // The delete is the claim: of two cancels at once exactly one gets the row back, so the ITC goes
    // back once, and a request an admin has already picked up stays out of reach.
    const { data: claimed, error: claimError } = await supabase
      .from('payout_requests')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)
      .eq('status', 'pending')
      .select()

    if (claimError) {
      console.error('[wallet/payout-cancel] claim failed:', claimError.message)
      return res.status(500).json({ error: 'Failed to cancel payout request' })
    }
    if (!claimed?.length) {
      return res.status(400).json({ error: 'This payout request has already been cancelled or picked up' })
    }

    const back = await addToWallet(supabase, userId, request.amount_itc, { site: 'wallet/payout-cancel' })
    if (back.outcome !== 'added') {
      // Nothing came back, so the request has to: it is the customer's only claim on this ITC.
      if (!back.maybeLanded) {
        const { error: restoreError } = await supabase.from('payout_requests').insert(claimed[0])
        if (restoreError) console.error('[wallet/payout-cancel] ⚠️ could not restore the request:', { id, reason: restoreError.message })
      }
      return res.status(500).json({ error: 'Failed to cancel payout request' })
    }

    // Log the refund (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    const { error: cancelLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'refund',
      amount: request.amount_itc,
      balance_after: back.balanceAfter,
      reference: 'payout_cancelled',
      metadata: { description: `Payout request cancelled - ${request.amount_itc} ITC refunded` }
    })
    if (cancelLedgerError) console.error('[wallet/payout-cancel] ledger insert failed:', cancelLedgerError.message)

    console.log('[wallet/payout-request] ✅ Payout request cancelled and refunded:', id)

    return res.json({
      ok: true,
      message: 'Payout request cancelled and ITC refunded',
      refunded_itc: request.amount_itc
    })
  } catch (error: any) {
    console.error('[wallet/payout-request] Cancel error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/itc-to-credit
 * Convert ITC to store credit (instant, no fee)
 */
router.post('/itc-to-credit', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const amount_itc = Number(req.body.amount_itc)

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (!Number.isFinite(amount_itc) || amount_itc <= 0) {
      return res.status(400).json({ error: 'Invalid amount' })
    }

    // Check wallet balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance, usd_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      return res.status(404).json({ error: 'Wallet not found' })
    }

    if (wallet.itc_balance < amount_itc) {
      return res.status(400).json({
        error: 'Insufficient ITC balance',
        required: amount_itc,
        current: wallet.itc_balance
      })
    }

    // Only earned ITC becomes store credit; bought ITC is spend-only (money audit 2026-11-27).
    const earned = await checkCashable(userId, wallet.itc_balance, amount_itc)
    if (!earned.ok) {
      return res.status(400).json({ error: earned.error, code: 'itc_not_earned', cashable: earned.cashable })
    }

    // Convert ITC to USD store credit (1 ITC = $0.01)
    const creditAmount = amount_itc * ITC_TO_USD

    // Update wallet. One try: the earned-only check above has run, and a retry would walk past it, so a
    // double click could turn bought ITC into store credit. The 409 sends the next click back through it.
    const site = 'wallet/itc-to-credit'
    const take = await takeForStoreCredit(supabase, userId, wallet, amount_itc, creditAmount, { site, attempts: 1 })
    if (take.outcome !== 'taken') {
      return refuseCharge(res, take, {
        site,
        short: (current) => ({ status: 400, body: { error: 'Insufficient ITC balance', required: amount_itc, current } }),
        failed: { error: 'Failed to convert ITC' },
      })
    }
    const newItcBalance = take.balanceAfter
    const newUsdBalance = take.usdAfter

    // Log the transaction (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    const { error: convLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'conversion',
      amount: -amount_itc,
      balance_after: newItcBalance,
      reference: 'store_credit',
      metadata: { description: `Converted ${amount_itc} ITC to $${creditAmount.toFixed(2)} store credit` }
    })
    if (convLedgerError) console.error('[wallet/itc-to-credit] ledger insert failed:', convLedgerError.message)

    console.log('[wallet/itc-to-credit] ✅ ITC converted to store credit:', {
      userId,
      itc: amount_itc,
      credit: creditAmount
    })

    return res.json({
      ok: true,
      message: `Converted ${amount_itc} ITC to $${creditAmount.toFixed(2)} store credit`,
      converted: {
        itc: amount_itc,
        usd: creditAmount
      },
      new_balances: {
        itc: newItcBalance,
        store_credit: newUsdBalance
      }
    })
  } catch (error: any) {
    console.error('[wallet/itc-to-credit] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/deduct-itc
 * Deduct ITC for premium features (mockups, upscaling, etc.)
 * Used by frontend for unlocking paid features
 */
router.post('/deduct-itc', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { amount, reason } = req.body

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Invalid amount - must be positive' })
    }

    if (!reason) {
      return res.status(400).json({ error: 'Reason is required for ITC deduction' })
    }

    // Atomic debit via the decrement_itc RPC (migration:
    // supabase/migrations/20260428_decrement_itc_atomic.sql). The RPC does the
    // balance check + UPDATE in a single statement, closing the TOCTOU race
    // that the previous read-then-write pattern had. Returns:
    //   * NEW balance on success
    //   * NULL when insufficient funds OR wallet missing
    // We fall back to the legacy read-then-write path if the RPC isn't
    // installed yet (PGRST202 = "function not found" from PostgREST), so the
    // server keeps working between code deploy and migration apply.
    const { data: rpcResult, error: rpcError } = await supabase.rpc('decrement_itc', {
      p_user_id: userId,
      p_amount: amount,
    })

    let newBalance: number | null = null
    let usedFallback = false
    const site = 'wallet/deduct-itc'

    if (rpcError) {
      // PGRST202 = function not in schema cache (migration not yet applied)
      const fnMissing = rpcError.code === 'PGRST202' || /function .*decrement_itc.* does not exist/i.test(rpcError.message ?? '')
      if (!fnMissing) {
        console.error('[wallet/deduct-itc] RPC error:', rpcError)
        return res.status(500).json({ error: rpcError.message })
      }
      console.warn('[wallet/deduct-itc] decrement_itc RPC not yet installed — falling back to the locked read-then-write')
      usedFallback = true

      // Fallback path, and the live one while the RPC is missing from prod. The write only
      // lands if the balance is still the one read here (services/itc-wallet.ts).
      const { data: wallet, error: walletError } = await supabase
        .from('user_wallets')
        .select('itc_balance')
        .eq('user_id', userId)
        .single()
      if (walletError || !wallet) {
        return res.status(404).json({ error: 'Wallet not found' })
      }
      if (wallet.itc_balance < amount) {
        return res.status(400).json({
          error: 'Insufficient ITC balance',
          required: amount,
          current: wallet.itc_balance,
        })
      }
      const take = await takeFromWallet(supabase, userId, wallet.itc_balance, amount, { site })
      if (take.outcome !== 'taken') {
        return refuseCharge(res, take, {
          site,
          short: (current) => ({ status: 400, body: { error: 'Insufficient ITC balance', required: amount, current } }),
          failed: { error: 'Failed to deduct ITC' },
        })
      }
      newBalance = take.balanceAfter
    } else {
      // RPC returns NULL when the wallet is missing OR the balance was
      // insufficient. Distinguish so the user gets the right error.
      if (rpcResult === null || rpcResult === undefined) {
        const { data: existing } = await supabase
          .from('user_wallets')
          .select('itc_balance')
          .eq('user_id', userId)
          .single()
        if (!existing) {
          return res.status(404).json({ error: 'Wallet not found' })
        }
        return res.status(400).json({
          error: 'Insufficient ITC balance',
          required: amount,
          current: existing.itc_balance,
        })
      }
      newBalance = Number(rpcResult)
    }

    // Log the transaction (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    //
    // The row's id is returned to the caller as `transaction_id`. That id is the
    // receipt a later POST /refund-itc has to present: without it a refund has
    // nothing to prove it is compensating a real debit, which is exactly how the
    // self-mint hole worked. Keep the (type='usage', reference='feature_usage')
    // shape in step with refund_itc_for_debit()'s refundability test.
    const { data: deductLedgerRow, error: deductLedgerError } = await supabase
      .from('itc_transactions')
      .insert({
        user_id: userId,
        type: 'usage',
        amount: -amount,
        balance_after: newBalance,
        reference: FEATURE_DEBIT_REFERENCE,
        metadata: { description: reason },
      })
      .select('id')
      .single()
    if (deductLedgerError) console.error('[wallet/deduct-itc] ledger insert failed:', deductLedgerError.message)

    console.log('[wallet/deduct-itc] ✅ ITC deducted', usedFallback ? '(legacy fallback)' : '(atomic RPC)', '— user:', userId, 'amount:', amount, 'new balance:', newBalance)

    return res.json({
      ok: true,
      message: `Deducted ${amount} ITC`,
      deducted: amount,
      new_balance: newBalance,
      // null only when the ledger insert failed — in that case the debit is
      // unprovable and therefore unrefundable, which is the safe direction.
      transaction_id: deductLedgerRow?.id ?? null,
      reason,
    })
  } catch (error: any) {
    console.error('[wallet/deduct-itc] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/refund-itc
 *
 * Credit ITC back to the authenticated user's wallet after a paid action failed
 * (e.g. the mockup endpoint errored after /deduct-itc already debited them).
 *
 * SECURITY — this route used to be a mint. It ran on the service-role client,
 * so the wallet RLS lockdown never applied to it, and it credited whatever
 * `amount` the body carried without checking that anything had been debited.
 * Any logged-in user could POST themselves unlimited ITC and cash it out
 * through Stripe Connect. Watchtower task b66fb61f.
 *
 * Every refund is now bound to a specific prior debit row in itc_transactions:
 *   * the debit must exist and belong to the authenticated user;
 *   * it must be a feature-usage debit written by /deduct-itc — order payments,
 *     conversions, cashouts and admin adjustments are NOT refundable here, or a
 *     user could reclaim the ITC they paid with and keep the goods;
 *   * it must not already have a refund row pointing at it;
 *   * the credit is capped at the original debit amount.
 * The pairing is recorded as metadata.refunded_transaction_id on the refund row
 * and enforced by a unique index — see
 * supabase/migrations/20261013120000_itc_refund_guard.sql.
 */

/**
 * How far back the legacy matcher will look for a debit when the caller does
 * not send `debit_transaction_id`. Vercel and Render deploy independently, so
 * a browser still running the old bundle will POST without the id for a while
 * after this ships; rather than break their refund we match the debit for them.
 * The match is still a real, unrefunded, amount-capped debit of this user's —
 * it cannot mint, it just guesses which receipt they meant.
 */
const LEGACY_REFUND_MATCH_WINDOW_MS = 60 * 60 * 1000

type DebitRow = { id: string; amount: number; created_at?: string }

/**
 * True when a refund row already points at this debit. Tries the jsonb filter
 * first and falls back to scanning the user's refund rows, so a PostgREST that
 * chokes on the `->>` selector degrades into a slower check rather than into a
 * missing one.
 */
async function debitAlreadyRefunded(userId: string, debitId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('itc_transactions')
    .select('id')
    .eq('type', 'refund')
    .eq('metadata->>refunded_transaction_id', debitId)
    .limit(1)

  if (!error) return (data?.length ?? 0) > 0

  console.warn('[wallet/refund-itc] jsonb refund lookup failed, scanning instead:', error.message)
  const { data: rows, error: scanError } = await supabase
    .from('itc_transactions')
    .select('metadata')
    .eq('user_id', userId)
    .eq('type', 'refund')
    .order('created_at', { ascending: false })
    .limit(1000)
  if (scanError) throw new Error(`refund lookup failed: ${scanError.message}`)
  return (rows ?? []).some((r: any) => r?.metadata?.refunded_transaction_id === debitId)
}

/** Newest unrefunded feature debit that can cover `amount`, or null. */
async function findLegacyRefundableDebit(userId: string, amount: number): Promise<DebitRow | null> {
  const since = new Date(Date.now() - LEGACY_REFUND_MATCH_WINDOW_MS).toISOString()

  const { data: debits, error } = await supabase
    .from('itc_transactions')
    .select('id, amount, created_at')
    .eq('user_id', userId)
    .eq('type', FEATURE_DEBIT_TYPE)
    .eq('reference', FEATURE_DEBIT_REFERENCE)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(25)
  if (error) throw new Error(`debit lookup failed: ${error.message}`)

  for (const debit of debits ?? []) {
    if (Math.abs(Number(debit.amount)) < amount) continue
    if (await debitAlreadyRefunded(userId, debit.id)) continue
    return debit as DebitRow
  }
  return null
}

router.post('/refund-itc', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { amount, reason, reference_type, reference_id, debit_transaction_id } = req.body

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const refundAmount = Number(amount)
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ error: 'Invalid amount - must be positive' })
    }
    if (!reason || typeof reason !== 'string') {
      return res.status(400).json({ error: 'Reason is required for refund' })
    }
    if (debit_transaction_id !== undefined && typeof debit_transaction_id !== 'string') {
      return res.status(400).json({ error: 'debit_transaction_id must be a string' })
    }

    // ---- 1. Resolve the debit this refund claims to compensate --------------
    let debit: DebitRow | null = null

    if (debit_transaction_id) {
      const { data, error } = await supabase
        .from('itc_transactions')
        .select('id, user_id, type, amount, reference, created_at')
        .eq('id', debit_transaction_id)
        .maybeSingle()

      if (error) {
        console.error('[wallet/refund-itc] debit lookup error:', error)
        return res.status(500).json({ error: 'Failed to verify refund' })
      }

      // Ownership, shape and sign are all checked here so a spoofed id — another
      // user's debit, a credit row, an order payment — never reaches the wallet.
      // Same 422 for every miss: probing must not reveal which part failed.
      const owned = data && data.user_id === userId
      const refundable =
        owned &&
        Number(data.amount) < 0 &&
        data.type === FEATURE_DEBIT_TYPE &&
        data.reference === FEATURE_DEBIT_REFERENCE

      if (!refundable) {
        console.warn('[wallet/refund-itc] rejected — no refundable debit for id', debit_transaction_id, 'user', userId)
        return res.status(422).json({
          error: 'No refundable ITC debit matches this request',
          code: 'debit_not_found',
        })
      }
      debit = { id: data.id, amount: Number(data.amount), created_at: data.created_at }
    } else {
      debit = await findLegacyRefundableDebit(userId, refundAmount)
      if (!debit) {
        console.warn('[wallet/refund-itc] rejected — no unrefunded feature debit for user', userId, 'amount', refundAmount)
        return res.status(422).json({
          error: 'No refundable ITC debit matches this request',
          code: 'debit_not_found',
        })
      }
    }

    const debitAmount = Math.abs(Number(debit.amount))
    if (refundAmount > debitAmount) {
      return res.status(422).json({
        error: 'Refund exceeds the original debit',
        code: 'amount_exceeds_debit',
        debit_amount: debitAmount,
      })
    }

    if (await debitAlreadyRefunded(userId, debit.id)) {
      console.warn('[wallet/refund-itc] rejected — debit', debit.id, 'already refunded')
      return res.status(409).json({
        error: 'This ITC debit has already been refunded',
        code: 'already_refunded',
      })
    }

    // ---- 2. Credit, atomically where the RPC is installed -------------------
    const description = String(reason).slice(0, 300)
    const referenceLabel = typeof reference_type === 'string' && reference_type ? reference_type : 'feature_refund'

    const { data: rpcResult, error: rpcError } = await supabase.rpc('refund_itc_for_debit', {
      p_user_id: userId,
      p_debit_id: debit.id,
      p_amount: refundAmount,
      p_reference: referenceLabel,
      p_description: description,
      p_reference_id: reference_id ? String(reference_id).slice(0, 200) : null,
    })

    const rpcMissing =
      !!rpcError &&
      (rpcError.code === 'PGRST202' || /function .*refund_itc_for_debit.* does not exist/i.test(rpcError.message ?? ''))

    if (rpcError && !rpcMissing) {
      // A unique-violation here means a concurrent request won the race.
      if (rpcError.code === '23505') {
        return res.status(409).json({
          error: 'This ITC debit has already been refunded',
          code: 'already_refunded',
        })
      }
      console.error('[wallet/refund-itc] RPC error:', rpcError)
      return res.status(500).json({ error: 'Failed to refund ITC' })
    }

    if (!rpcMissing) {
      const verdict = (rpcResult ?? {}) as Record<string, any>
      if (!verdict.ok) {
        const status =
          verdict.code === 'already_refunded' ? 409 :
          verdict.code === 'wallet_not_found' ? 404 :
          verdict.code === 'invalid_amount' ? 400 : 422
        console.warn('[wallet/refund-itc] rejected by guard:', verdict.code, 'user', userId, 'debit', debit.id)
        return res.status(status).json({
          error: verdict.code === 'wallet_not_found'
            ? 'Wallet not found'
            : 'Refund rejected',
          code: verdict.code ?? 'refund_rejected',
        })
      }

      console.log('[wallet/refund-itc] ✅ ITC refunded (atomic RPC):', {
        userId, amount: refundAmount, debitId: debit.id, newBalance: verdict.new_balance,
      })
      return res.json({
        ok: true,
        refunded: refundAmount,
        new_balance: Number(verdict.new_balance),
        debit_transaction_id: debit.id,
        reason,
      })
    }

    // ---- 3. Legacy path: RPC not installed yet ------------------------------
    // Still safe — every check above already ran against the ledger. What this
    // path loses is atomicity: two simultaneous refunds of the same debit could
    // both pass the read check. Applying the migration closes that window (and
    // its unique index rejects the second insert outright).
    console.warn('[wallet/refund-itc] refund_itc_for_debit RPC not yet installed — falling back to read-then-write')

    const back = await addToWallet(supabase, userId, refundAmount, { site: 'wallet/refund-itc' })
    if (back.outcome !== 'added') {
      console.error('[wallet/refund-itc] Update error:', back.reason)
      return res.status(500).json({ error: 'Failed to refund ITC' })
    }
    const newBalance = back.balanceAfter

    // itc_transactions live schema: type/amount/balance_after/reference/metadata.
    // refunded_transaction_id is what makes this refund un-repeatable.
    const { error: refundLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'refund',
      amount: refundAmount,
      balance_after: newBalance,
      reference: referenceLabel,
      metadata: {
        refunded_transaction_id: debit.id,
        reference_id: reference_id || null,
        description,
      },
    })
    if (refundLedgerError) console.error('[wallet/refund-itc] ledger insert failed:', refundLedgerError.message)

    console.log('[wallet/refund-itc] ✅ ITC refunded (legacy fallback):', {
      userId, amount: refundAmount, debitId: debit.id, newBalance,
    })

    return res.json({
      ok: true,
      refunded: refundAmount,
      new_balance: newBalance,
      debit_transaction_id: debit.id,
      reason,
    })
  } catch (error: any) {
    console.error('[wallet/refund-itc] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * Take back an order whose ITC charge was refused. It was written as paid, so if the delete fails it
 * must at least stop saying so, or it ships for nothing.
 */
async function rollBackUnpaidOrder(orderId: string, orderNumber: string): Promise<void> {
  const { error: deleteError } = await supabase.from('orders').delete().eq('id', orderId)
  if (!deleteError) return

  console.error('[wallet/process-full-itc-payment] ⚠️ Refused order would not delete:', orderNumber, deleteError.message)
  const { error: cancelError } = await supabase
    .from('orders')
    .update({ status: 'cancelled', payment_status: 'failed' })
    .eq('id', orderId)
  if (cancelError) {
    console.error('[wallet/process-full-itc-payment] ⚠️ UNPAID ORDER STILL MARKED PAID:', orderNumber, cancelError.message)
  }
}

/**
 * POST /api/wallet/process-full-itc-payment
 * Process a full order payment using ITC tokens
 * Deducts ITC from user's wallet and creates an order
 *
 * The price is the server's, from the same engine the card path charges with
 * (services/order-pricing.ts). The browser's itcAmount is only ever compared to
 * it, so a stale cart is refused rather than charged a price nobody agreed to.
 * Its usdEquivalent, tax, discount and item prices are not read at all: they
 * once let a $500 cart pay 1 ITC and be written as paid (task 4d3f88f6).
 */
router.post('/process-full-itc-payment', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const userEmail = req.user?.email
    const {
      items,
      itcAmount: statedItc,
      shipping,
      shippingCost,
      shippingQuoteToken,
      couponCode,
      shippingMethod,
      shippingType,
      pickupAppointment,
      attribution,
      liveOptIn
    } = req.body
    const sanitizedAttribution = sanitizeAttribution(attribution)

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'No items provided' })
    }

    const pricingItems = pricingItemsFromCart(items)

    let pricing
    try {
      pricing = await calculateOrderPricing({
        items: pricingItems,
        shippingAddress: { state: shipping?.state, postalCode: shipping?.zipCode, country: shipping?.country },
        shipping: {
          type: shippingType,
          clientAmountCents: Math.round((Number(shippingCost) || 0) * 100),
          shippingQuoteToken: shippingQuoteToken || null
        },
        couponCode: couponCode || null,
        userId,
        customerEmail: shipping?.email || userEmail || null
      })
    } catch (pricingError: any) {
      console.error('[wallet/process-full-itc-payment] Pricing error:', pricingError)
      return res.status(500).json({ error: 'Failed to price order' })
    }

    if (pricing.errors.length > 0) {
      console.warn('[wallet/process-full-itc-payment] Order could not be priced:', pricing.errors)
      return res.status(400).json({
        error: 'We could not price this order, so nothing was charged. Check your cart and shipping choice, then try again.',
        details: pricing.errors
      })
    }

    // Same shape as /checkout-payment-intent, so Checkout resyncs from either route.
    const pricingResponse = {
      subtotal: pricing.productSubtotalCents / 100,
      discount: pricing.discountCents / 100,
      wholesaleDiscount: (pricing.discountCents - pricing.couponDiscountCents) / 100,
      shipping: pricing.shippingCents / 100,
      tax: pricing.taxCents / 100,
      taxRate: pricing.taxRate,
      total: pricing.totalCents / 100
    }

    if (couponCode && pricing.couponError) {
      return res.status(400).json({ error: pricing.couponError, couponError: pricing.couponError, pricing: pricingResponse })
    }

    const itcAmount = Math.round(pricingResponse.total / ITC_TO_USD_RATE)
    if (itcAmount <= 0) {
      return res.status(400).json({ error: 'Invalid ITC amount' })
    }

    // No rounding slack, unlike the card path: ITC is a whole number the page can
    // state exactly, and the customer is only ever charged the one they agreed to.
    if (!evaluateCheckoutAmount(Number(statedItc), itcAmount, 0).ok) {
      console.warn('[wallet/process-full-itc-payment] Stated amount refused:', { userId, statedItc, itcAmount })
      return res.status(400).json({
        error: 'The total for this order changed, so nothing was charged.',
        itcAmount,
        pricing: pricingResponse
      })
    }

    console.log('[wallet/process-full-itc-payment] Processing ITC payment:', {
      userId,
      itcAmount,
      itemCount: items.length
    })

    // Get current wallet balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      console.error('[wallet/process-full-itc-payment] Wallet error:', walletError)
      return res.status(400).json({ error: 'Wallet not found' })
    }

    const currentBalance = wallet.itc_balance || 0
    if (currentBalance < itcAmount) {
      return res.status(400).json({
        error: 'Insufficient ITC balance',
        required: itcAmount,
        available: currentBalance
      })
    }

    // Generate order number
    const orderNumber = `ITP-ITC-${Date.now().toString(36).toUpperCase()}`

    // Create the order in Supabase
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_number: orderNumber,
        user_id: userId,
        customer_email: shipping?.email || userEmail,
        subtotal: pricingResponse.subtotal,
        // Live `orders` columns are *_amount; the old shipping_cost/tax/discount
        // plus shipping_method/shipping_type/pickup_appointment/coupon_code don't
        // exist on the table, so this insert rejected the whole row and EVERY
        // full-ITC checkout failed with "Failed to create order". Map to the real
        // columns and fold the rest into discount_codes[] + metadata.
        shipping_amount: pricingResponse.shipping,
        tax_amount: pricingResponse.tax,
        discount_amount: pricingResponse.discount,
        total: pricingResponse.total,
        currency: 'ITC',
        status: 'processing',
        payment_status: 'paid',
        payment_method: 'itc_full',
        shipping_address: {
          firstName: shipping?.firstName,
          lastName: shipping?.lastName,
          email: shipping?.email || userEmail,
          address: shipping?.address,
          city: shipping?.city,
          state: shipping?.state,
          zipCode: shipping?.zipCode,
          country: shipping?.country || 'US'
        },
        discount_codes: couponCode ? [couponCode] : [],
        attribution: sanitizedAttribution ?? { ...DIRECT_ATTRIBUTION },
        metadata: {
          items: items.map((item: any, index: number) => {
            // The quantity the engine priced, so a line can't say more than was paid for.
            const quantity = Math.floor(pricingItems[index].quantity)
            return {
              id: item.id,
              productId: item.product?.id,
              name: item.product?.name,
              price: pricing.lineCents[index] / quantity / 100,
              quantity,
              size: item.selectedSize,
              color: item.selectedColor,
              image: item.product?.images?.[0],
              // Add-on upsells (metal-art stand/mount/etc.) so fulfillment sees them.
              addons: Array.isArray(item.selectedAddons) && item.selectedAddons.length ? item.selectedAddons : null
            }
          }),
          itc_payment: {
            itc_amount: itcAmount,
            usd_equivalent: pricingResponse.total.toFixed(2),
            rate: '0.01'
          },
          payment_method: 'itc_full',
          shipping_method: shippingMethod,
          shipping_type: shippingType,
          pickup_appointment: pickupAppointment,
          coupon_code: couponCode || null,
          ...liveOptInStamp(liveOptIn)
        }
      })
      .select()
      .single()

    if (orderError) {
      console.error('[wallet/process-full-itc-payment] Order creation error:', orderError)
      return res.status(500).json({ error: 'Failed to create order' })
    }

    // Deduct ITC from wallet. The order above already says paid, so anything but a taken charge
    // has to take that order back, a throw included.
    const site = 'wallet/process-full-itc-payment'
    let take: WalletTake
    try {
      take = await takeFromWallet(supabase, userId, wallet.itc_balance, itcAmount, { site })
    } catch (chargeError: any) {
      take = { outcome: 'failed', reason: chargeError.message }
    }
    if (take.outcome !== 'taken') {
      await rollBackUnpaidOrder(order.id, orderNumber)
      return refuseCharge(res, take, {
        site,
        short: (current) => ({ status: 400, body: { error: 'Insufficient ITC balance', required: itcAmount, available: current } }),
        failed: { error: 'Failed to process payment' },
      })
    }
    const newBalance = take.balanceAfter

    // Log the ITC transaction (live schema: type/amount/reference/balance_after/metadata —
    // the old reference_type/reference_id/description columns don't exist, so this
    // insert silently failed and ITC order payments had no ledger entry)
    const { error: ledgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'purchase_payment',
      amount: -itcAmount,
      balance_after: newBalance,
      reference: order.id,
      metadata: { reference_type: 'order', order_number: orderNumber, description: `Order payment: ${orderNumber}` }
    })
    if (ledgerError) {
      console.error('[wallet/process-full-itc-payment] Ledger insert failed:', ledgerError)
    }

    // Record coupon redemption + award order rewards / referral bonus. This
    // is the full-ITC-payment counterpart to the same wiring added to the
    // card-payment webhook (backend/routes/stripe.ts handleCheckoutOrderPayment).
    // Before this, only the admin-only POST /api/orders/:orderId/complete
    // triggered processOrderCompletion/processReferralFirstPurchase, so a
    // customer who paid entirely in ITC never earned rewards or triggered a
    // referral bonus, and their coupon usage was never recorded (max_uses /
    // per-user limits could never actually trigger). None of this should ever
    // block the "order placed" response the customer already paid for, so
    // every failure here is logged and swallowed rather than thrown.
    try {
      if (pricing.couponId) {
        await recordCouponUsage({
          couponId: pricing.couponId,
          userId,
          orderId: order.id,
          discountApplied: pricing.couponDiscountCents / 100
        })
      }

      const orderTotalUsd = pricingResponse.total
      const rewardResult = await processOrderCompletion({
        orderId: order.id,
        userId,
        orderTotal: orderTotalUsd,
        orderNumber
      })
      if (!rewardResult.success && rewardResult.error !== 'Duplicate reward attempt') {
        console.error('[wallet/process-full-itc-payment] Reward processing failed:', rewardResult.error)
      }

      // processReferralFirstPurchase has its own internal idempotency guard
      // (checks for an existing 'purchase'-type referral_transactions row for
      // this user), so it's safe to call unconditionally on every paid order —
      // it only actually awards ITC the first time.
      const referralResult = await processReferralFirstPurchase(userId, orderTotalUsd, order.id)
      if (referralResult.success) {
        console.log('[wallet/process-full-itc-payment] Referral first-purchase bonus awarded:', referralResult)
      }
    } catch (rewardsError: any) {
      console.error('[wallet/process-full-itc-payment] Rewards/referral/coupon post-processing error:', rewardsError)
    }

    // Pay the vendor of anything on this order they submitted, as a card order does (services/order-payment.ts).
    await payVendorShareForOrder(order.id, req.log)

    console.log('[wallet/process-full-itc-payment] ✅ Order created:', {
      orderId: order.id,
      orderNumber,
      itcAmount,
      newBalance
    })

    return res.json({
      success: true,
      orderId: order.id,
      orderNumber,
      itcDeducted: itcAmount,
      newBalance,
      message: 'Order placed successfully with ITC payment'
    })
  } catch (error: any) {
    console.error('[wallet/process-full-itc-payment] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// ==============================================
// STRIPE CONNECT INSTANT CASHOUT ENDPOINTS
// ==============================================

/**
 * GET /api/wallet/connect/status
 * Get user's Stripe Connect account status
 */
router.get('/connect/status', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const status = await getConnectAccountStatus(userId)

    return res.json({ ok: true, status })
  } catch (error: any) {
    console.error('[wallet/connect/status] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/connect/create-account
 * Create a new Stripe Connect Express account
 */
router.post('/connect/create-account', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Check if already has account
    const existingStatus = await getConnectAccountStatus(userId)
    if (existingStatus.hasAccount) {
      return res.status(400).json({
        error: 'You already have a Stripe Connect account',
        accountId: existingStatus.accountId
      })
    }

    // Get user email
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('email')
      .eq('id', userId)
      .single()

    if (!profile?.email) {
      return res.status(400).json({ error: 'User email not found' })
    }

    // Create account
    const account = await createExpressAccount(userId, profile.email)

    console.log('[wallet/connect] Created Express account:', account.id)

    return res.json({
      ok: true,
      accountId: account.id,
      message: 'Stripe Connect account created. Complete onboarding to enable payouts.'
    })
  } catch (error: any) {
    console.error('[wallet/connect/create-account] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/connect/onboarding-link
 * Get onboarding link for Stripe Express
 */
router.post('/connect/onboarding-link', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { returnUrl, refreshUrl } = req.body

    // Get account
    const { data: connectAccount } = await supabase
      .from('stripe_connect_accounts')
      .select('stripe_account_id')
      .eq('user_id', userId)
      .single()

    if (!connectAccount) {
      return res.status(404).json({ error: 'No Stripe Connect account found. Create one first.' })
    }

    const baseUrl = process.env.FRONTEND_URL || process.env.APP_ORIGIN || 'https://imaginethisprinted.com'
    const onboardingUrl = await createOnboardingLink(
      connectAccount.stripe_account_id,
      returnUrl || `${baseUrl}/wallet?connect=success`,
      refreshUrl || `${baseUrl}/wallet?connect=refresh`
    )

    return res.json({ ok: true, url: onboardingUrl })
  } catch (error: any) {
    console.error('[wallet/connect/onboarding-link] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/connect/calculate
 * Calculate cashout amounts before confirming
 */
router.post('/connect/calculate', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { amountItc } = req.body

    if (!amountItc || amountItc < MINIMUM_CASHOUT_ITC) {
      return res.status(400).json({
        error: `Minimum cashout is ${MINIMUM_CASHOUT_ITC} ITC ($${MINIMUM_CASHOUT_ITC * CONNECT_ITC_TO_USD})`,
        minimum: MINIMUM_CASHOUT_ITC
      })
    }

    // Check if instant payouts available
    const status = await getConnectAccountStatus(userId)
    const calculation = calculateCashout(amountItc, status.instantPayoutsEnabled)

    return res.json({
      ok: true,
      calculation,
      instantAvailable: status.instantPayoutsEnabled
    })
  } catch (error: any) {
    console.error('[wallet/connect/calculate] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/wallet/connect/cashout
 * Process ITC cashout via Stripe Connect instant payout
 */
router.post('/connect/cashout', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const amountItc = Number(req.body.amountItc)

    if (!Number.isFinite(amountItc) || amountItc < MINIMUM_CASHOUT_ITC) {
      return res.status(400).json({
        error: `Minimum cashout is ${MINIMUM_CASHOUT_ITC} ITC ($${MINIMUM_CASHOUT_ITC * CONNECT_ITC_TO_USD})`,
        minimum: MINIMUM_CASHOUT_ITC
      })
    }

    // Check for pending cashout requests
    const { data: pendingRequests } = await supabase
      .from('itc_cashout_requests')
      .select('id')
      .eq('user_id', userId)
      .in('status', ['pending', 'processing'])

    if (pendingRequests && pendingRequests.length > 0) {
      return res.status(400).json({
        error: 'You have a pending cashout request. Please wait for it to complete.'
      })
    }

    // Process the payout
    const result = await processInstantPayout(userId, amountItc)

    if (!result.success) {
      return res.status(result.error === BALANCE_MOVED_MESSAGE ? 409 : 400).json({ error: result.error })
    }

    console.log('[wallet/connect/cashout] ✅ Cashout processed:', result.payoutId)

    return res.json({
      ok: true,
      message: 'Cashout processed successfully! Funds will arrive on your debit card shortly.',
      payoutId: result.payoutId,
      transferId: result.transferId,
      cashoutRequestId: result.cashoutRequestId
    })
  } catch (error: any) {
    console.error('[wallet/connect/cashout] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/wallet/connect/cashout-history
 * Get user's cashout request history
 */
router.get('/connect/cashout-history', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { data: requests, error } = await supabase
      .from('itc_cashout_requests')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50)

    if (error) {
      console.error('[wallet/connect/cashout-history] Error:', error)
      return res.status(500).json({ error: 'Failed to fetch cashout history' })
    }

    return res.json({ ok: true, requests: requests || [] })
  } catch (error: any) {
    console.error('[wallet/connect/cashout-history] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// =============================================================================
// ADMIN: Connect Overview
// =============================================================================

router.get('/admin/connect/overview', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Check if user is admin
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('role')
      .eq('id', userId)
      .single()

    if (!profile || profile.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' })
    }

    // Fetch all connected accounts with user info
    const { data: accounts, error: accountsError } = await supabase
      .from('stripe_connect_accounts')
      .select(`
        id,
        user_id,
        stripe_account_id,
        onboarding_complete,
        payouts_enabled,
        instant_payouts_enabled,
        external_account_last4,
        external_account_brand,
        created_at
      `)
      .order('created_at', { ascending: false })

    if (accountsError) {
      console.error('[admin/connect/overview] Accounts error:', accountsError)
    }

    // Fetch user info for accounts
    const accountUserIds = (accounts || []).map(a => a.user_id)
    let accountUsers: Record<string, any> = {}
    if (accountUserIds.length > 0) {
      const { data: users } = await supabase
        .from('user_profiles')
        .select('id, email, first_name, last_name')
        .in('id', accountUserIds)

      if (users) {
        accountUsers = users.reduce((acc, u) => ({ ...acc, [u.id]: u }), {})
      }
    }

    // Attach user info to accounts
    const accountsWithUsers = (accounts || []).map(a => ({
      ...a,
      user: accountUsers[a.user_id] || null
    }))

    // Fetch all cashout requests
    const { data: cashouts, error: cashoutsError } = await supabase
      .from('itc_cashout_requests')
      .select(`
        id,
        user_id,
        amount_itc,
        gross_amount_usd,
        platform_fee_usd,
        net_amount_usd,
        status,
        created_at
      `)
      .order('created_at', { ascending: false })
      .limit(100)

    if (cashoutsError) {
      console.error('[admin/connect/overview] Cashouts error:', cashoutsError)
    }

    // Fetch user info for cashouts
    const cashoutUserIds = (cashouts || []).map(c => c.user_id)
    let cashoutUsers: Record<string, any> = {}
    if (cashoutUserIds.length > 0) {
      const { data: users } = await supabase
        .from('user_profiles')
        .select('id, email, first_name, last_name')
        .in('id', cashoutUserIds)

      if (users) {
        cashoutUsers = users.reduce((acc, u) => ({ ...acc, [u.id]: u }), {})
      }
    }

    // Attach user info to cashouts
    const cashoutsWithUsers = (cashouts || []).map(c => ({
      ...c,
      user: cashoutUsers[c.user_id] || null
    }))

    // Calculate stats
    const totalAccounts = accounts?.length || 0
    const activeAccounts = accounts?.filter(a => a.payouts_enabled).length || 0
    const pendingOnboarding = accounts?.filter(a => !a.payouts_enabled).length || 0

    const completedCashouts = cashouts?.filter(c => c.status === 'paid' || c.status === 'completed') || []
    const totalCashouts = completedCashouts.length
    const totalCashedOut = completedCashouts.reduce((sum, c) => sum + Number(c.net_amount_usd || 0), 0)
    const totalPlatformFees = completedCashouts.reduce((sum, c) => sum + Number(c.platform_fee_usd || 0), 0)
    const pendingCashouts = cashouts?.filter(c => c.status === 'pending' || c.status === 'processing').length || 0

    const stats = {
      totalAccounts,
      activeAccounts,
      pendingOnboarding,
      totalCashouts,
      totalCashedOut,
      totalPlatformFees,
      pendingCashouts
    }

    return res.json({
      ok: true,
      accounts: accountsWithUsers,
      cashouts: cashoutsWithUsers,
      stats
    })
  } catch (error: any) {
    console.error('[admin/connect/overview] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

// =============================================================================
// ADMIN: Platform-wide referral stats
// =============================================================================

/**
 * GET /api/wallet/admin/referral-stats
 * Platform-wide referral statistics for the admin dashboard. Backs
 * src/utils/referral-system.ts getPlatformReferralStats(), which previously
 * returned a hardcoded all-zeros stub because this endpoint didn't exist.
 */
router.get('/admin/referral-stats', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const { data: profile } = await supabase
      .from('user_profiles')
      .select('role')
      .eq('id', userId)
      .single()

    if (!profile || profile.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required' })
    }

    const result = await getPlatformReferralStats()

    if (!result.success) {
      return res.status(500).json({ error: result.error })
    }

    return res.json({ ok: true, stats: result.stats })
  } catch (error: any) {
    console.error('[wallet/admin/referral-stats] Error:', error)
    return res.status(500).json({ error: error.message })
  }
})

export default router
