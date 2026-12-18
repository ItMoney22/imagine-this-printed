// ---------------------------------------------------------------------------
// "This checkout order is paid" — the single implementation.
//
// Extracted verbatim from routes/stripe.ts's handleCheckoutOrderPayment on
// 2026-08-07 for one reason: it had exactly ONE caller (the Stripe webhook), so
// when the webhook stopped arriving, nothing else on the system knew how to
// mark an order paid. A real $26 order (ITP-MSJK1K3I-8GDG) sat at
// status=pending/payment_status=pending with the money already captured in
// Stripe, because the Dashboard endpoint still pointed at
// /api/webhooks/stripe — a route deleted on 2026-07-27 in f4785ce — and every
// delivery 404'd.
//
// Now there are two callers that share this logic byte for byte:
//   1. POST /api/stripe/webhook           (the happy path)
//   2. reconcileUnrecordedPayments()      (services/order-monitor.ts, hourly —
//                                          the net that catches a dead webhook)
//
// The `req` parameter became `log` because that was the only thing the original
// ever used it for. Everything else — the atomic payment_status claim, the
// order of side effects, every fail-soft catch — is unchanged, deliberately:
// this function runs against live money and the reconciler's whole value
// depends on it behaving identically to the webhook path.
// ---------------------------------------------------------------------------
import type Stripe from 'stripe'
import type { Logger } from 'pino'
import { supabase } from '../lib/supabase.js'
import { sendOrderConfirmationEmail as sendOrderEmail, sendNewOrderTeamEmail } from '../utils/email.js'
import { decrementBlanksForOrder } from './blank-inventory.js'
import { accrueCreatorMarginsForOrder } from './creator-margins.js'
import { payVendorShareForOrder } from './vendor-share.js'
import { sendMerchOrderEvent } from './merch-webhook.js'
import { backfillVendorStoreBuyer, notifyVendorOfPaidOrder } from './vendor-store-orders.js'
import { onQrStandOrderPaid } from './qr-stand-builds.js'
import { payStoreReferralCut } from './store-referral.js'
import { processOrderCompletion } from './order-reward-service.js'
import { processReferralFirstPurchase } from './referral-service.js'
import { findCouponIdByCode, recordCouponUsage } from '../routes/coupons.js'
import { takeFromWallet, type WalletRefusal } from './itc-wallet.js'

/**
 * Where the paid order came from, for logging and for the team alert's subject.
 * 'webhook' is the normal path; 'reconciler' means a webhook was MISSED and the
 * hourly sweep found the payment in Stripe — that distinction is the signal
 * that delivery is broken, so it must survive into the alert.
 */
export type PaidOrderSource = 'webhook' | 'reconciler'

/**
 * Marks a checkout order paid and runs every downstream side effect exactly
 * once. Safe to call repeatedly with the same PaymentIntent: the UPDATE …
 * WHERE payment_status != 'paid' below is the atomic gate, and a caller that
 * loses the race returns before touching anything else.
 *
 * Throws only when the order can't be identified or the claim UPDATE itself
 * errors (the webhook turns that into a 500 so Stripe retries). Every
 * *secondary* effect — email, rewards, inventory, margins, notifications —
 * logs and swallows its own failures, because the payment already succeeded and
 * nothing here is worth telling Stripe the delivery failed over.
 */
export async function applyPaidCheckoutOrder(
  paymentIntent: Stripe.PaymentIntent,
  log?: Logger,
  source: PaidOrderSource = 'webhook'
): Promise<{ claimed: boolean }> {
  const { orderId, orderNumber, userId, itcCreditAmount, itcCreditUSD } = paymentIntent.metadata

  if (!orderId) {
    log?.error({ metadata: paymentIntent.metadata }, 'Missing orderId in checkout order metadata')
    throw new Error('Missing orderId in metadata')
  }

  log?.info({
    orderId,
    orderNumber,
    amount: paymentIntent.amount,
    itcCreditAmount,
    itcCreditUSD,
    source
  }, 'Processing checkout order payment')

  // Idempotency claim — Stripe retries webhook deliveries, and the reconciler
  // may race a late one. Flipping payment_status is the atomic gate (single
  // UPDATE … WHERE != 'paid'): if another delivery already claimed this order,
  // skip ALL side effects. Without this, the ITC deduction below double-charged
  // wallets on retries.
  //
  // charge_id is captured here too (2026-08-07). It used to stay NULL forever,
  // which left findOrderForCharge()'s charge_id fallback permanently dead and
  // made refund/dispute events depend entirely on payment_intent_id matching.
  const latestCharge = typeof paymentIntent.latest_charge === 'string'
    ? paymentIntent.latest_charge
    : paymentIntent.latest_charge?.id ?? null

  const { data: claimedRows, error: orderUpdateError } = await supabase
    .from('orders')
    .update({
      status: 'processing',
      payment_status: 'paid',
      payment_intent_id: paymentIntent.id,
      ...(latestCharge ? { charge_id: latestCharge } : {}),
      updated_at: new Date().toISOString()
    })
    .eq('id', orderId)
    .neq('payment_status', 'paid')
    .select('id')

  if (orderUpdateError) {
    log?.error({ err: orderUpdateError, orderId }, 'Failed to update order status')
    throw new Error('Failed to update order status')
  }
  if (!claimedRows || claimedRows.length === 0) {
    log?.info(
      { orderId, paymentIntentId: paymentIntent.id, source },
      'Order already marked paid — duplicate delivery, skipping side effects'
    )
    return { claimed: false }
  }

  // Defensive: if the order row lost its user linkage (created while the
  // session was missing/expired) but the payment intent knows the user,
  // backfill it so the order shows up in /api/orders/my. Only fills NULL —
  // never reassigns.
  if (userId) {
    await supabase
      .from('orders')
      .update({ user_id: userId })
      .eq('id', orderId)
      .is('user_id', null)
  }

  // Process ITC credit deduction if applicable
  const itcAmount = parseFloat(itcCreditAmount || '0')
  if (itcAmount > 0 && userId) {
    const refusal = await takeOrderItc(userId, itcAmount, orderId, orderNumber, itcCreditUSD, log)
    if (refusal) await holdOrderForItc(orderId, orderNumber, itcAmount, refusal, log)
  }

  // Get order details for notification/email
  const { data: fetchedOrder, error: orderError } = await supabase
    .from('orders')
    .select('*, order_items(*)')
    .eq('id', orderId)
    .single()

  if (orderError) {
    log?.error({ err: orderError, orderId }, 'Failed to fetch order details')
    // Don't throw - order was updated successfully
  }

  // A vendor storefront order (store:<slug>) gets its buyer from Stripe Checkout; copy the
  // email and address in before the confirmation email reads them.
  const order = fetchedOrder ? await backfillVendorStoreBuyer(fetchedOrder, log) : fetchedOrder

  // Award order rewards + first-purchase referral bonus, and record coupon
  // redemption. This runs only once we've won the idempotency claim above, and
  // processOrderCompletion / processReferralFirstPurchase each have their own
  // internal dedup guard as a second layer. None of this should ever fail the
  // caller — the payment already succeeded — so every failure here is logged
  // and swallowed.
  if (order) {
    try {
      const rewardsUserId = order.user_id || userId
      const orderTotalUsd = Number(order.total) || 0

      const rewardResult = await processOrderCompletion({
        orderId,
        userId: rewardsUserId,
        orderTotal: orderTotalUsd,
        orderNumber
      })
      if (!rewardResult.success && rewardResult.error !== 'Duplicate reward attempt') {
        log?.error({ orderId, err: rewardResult.error }, '[rewards] Failed to award order rewards')
      }

      // Safe to call unconditionally — processReferralFirstPurchase only
      // actually awards ITC the first time (checks for an existing
      // 'purchase'-type referral_transactions row for this user first).
      if (rewardsUserId) {
        const referralResult = await processReferralFirstPurchase(rewardsUserId, orderTotalUsd, orderId)
        if (referralResult.success) {
          log?.info({ orderId, referrerId: referralResult.referrerId, bonus: referralResult.bonusITC }, '[rewards] Referral first-purchase bonus awarded')
        }
      }

      const couponCode = Array.isArray(order.discount_codes) ? order.discount_codes[0] : null
      if (couponCode && Number(order.discount_amount) > 0) {
        const couponId = await findCouponIdByCode(couponCode)
        if (couponId) {
          await recordCouponUsage({
            couponId,
            userId: rewardsUserId,
            orderId,
            discountApplied: Number(order.discount_amount) || 0
          })
        } else {
          log?.warn({ orderId, couponCode }, '[coupons] Could not resolve coupon id for redemption recording')
        }
      }
    } catch (rewardsError: any) {
      log?.error({ err: rewardsError, orderId }, '[rewards] Reward/referral/coupon post-processing error')
    }
  }

  // Send order confirmation email
  if (order?.customer_email) {
    try {
      await sendOrderConfirmation(order)
    } catch (emailError) {
      log?.error({ err: emailError, orderId }, 'Failed to send order confirmation email')
      // Don't throw - this is non-critical
    }
  }

  // Tell the TEAM a real order just landed (2026-08-07). Before this, the paid
  // path emailed only the customer: the sole team-facing order signals were the
  // stalled-order alert (3 DAYS late) and the 8am daily digest, so ITP's first
  // real order came in and nobody on staff was told. Fail-soft in both halves —
  // an alerting problem must never corrupt a paid order.
  if (order) {
    await notifyTeamOfPaidOrder(order, source, log)
    // The seller of a vendor storefront gets the lines she ships herself.
    await notifyVendorOfPaidOrder(order, log)
  }

  // Decrement blank-shirt inventory for shirt line items (idempotent — the
  // DB unique index dedupes).
  await decrementBlanksForOrder(orderId)

  // Pay the creators: for each user-generated product on the order, accrue
  // margin (D1: retail − cost_price − fee share; legacy designs: 15% royalty)
  // to the creator's ITC wallet. Idempotent per (order, product).
  await accrueCreatorMarginsForOrder(orderId, log)

  // Pay the vendors: 25% of their price for each product they submitted, into their Wallet. Never throws.
  await payVendorShareForOrder(orderId, log)

  // Notify Darrell V2's merch sales ledger. Emitted AFTER margins accrue so
  // creatorMarginCents can be read back rather than recomputed. Fail-soft:
  // sendMerchOrderEvent never throws, and this catch is a second
  // belt-and-suspenders guard — a delivery failure must never break checkout.
  await sendMerchOrderEvent({ orderId, type: 'order.paid', log }).catch((err) => {
    log?.error({ err, orderId }, '[merch-webhook] emission threw unexpectedly')
  })

  // QR counter stands: queue each stand's print file for the builder on Earth,
  // and tell a reseller site (Darrell's) about a stand sold through it so its
  // own revenue share records the 10%. Fail-soft inside, like everything here.
  await onQrStandOrderPaid(
    {
      id: orderId,
      order_number: order?.order_number ?? orderNumber ?? null,
      subtotal: Number(order?.subtotal) || 0,
      discount_amount: Number(order?.discount_amount) || 0
    },
    log
  ).catch((err) => {
    log?.error({ err, orderId }, '[qr-stand] paid-order hook threw unexpectedly')
  })

  // A store owner's referral link (Crystal's ?ref=CRYSTAL): pay her cut of the products to
  // her Stripe account, or record on the order why it waits. Never throws.
  await payStoreReferralCut(orderId, log)

  log?.info({
    orderId,
    orderNumber,
    paymentIntentId: paymentIntent.id,
    customerEmail: order?.customer_email,
    source
  }, '✅ Checkout order payment processed successfully')

  return { claimed: true }
}

/**
 * Take the ITC this card order was discounted by. It is priced in at checkout and taken here, after the
 * card has paid, so the wallet can have moved by any amount in between. Answers why it took nothing, or
 * null when it took the lot. Never throws: the card money is in, and a retry would not get past the claim.
 *
 * Default retry, not one try: the claim in applyPaidCheckoutOrder is one atomic UPDATE, so only one
 * delivery reaches this, and a refund landing in the gap must not put a paid order on hold.
 */
async function takeOrderItc(
  userId: string,
  itcAmount: number,
  orderId: string,
  orderNumber: string | undefined,
  itcCreditUSD: string | undefined,
  log?: Logger
): Promise<WalletRefusal | null> {
  try {
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      log?.error({ err: walletError, userId }, 'Failed to fetch wallet for ITC deduction')
      return { outcome: 'failed', reason: walletError?.message ?? 'wallet not found' }
    }
    if (Number(wallet.itc_balance) < itcAmount) {
      return { outcome: 'short', current: Number(wallet.itc_balance) }
    }

    const take = await takeFromWallet(supabase, userId, wallet.itc_balance, itcAmount, { site: 'order-payment' })
    if (take.outcome !== 'taken') return take

    // Record the transaction (itc_transactions live schema:
    // type/amount/balance_after/reference/metadata — the old reason/usd_value
    // columns don't exist, so this ledger insert silently failed). The ITC is taken by now, so a
    // failure here is logged, never answered as a refusal: order-refunds reads this row to pay back.
    const { error: creditLedgerError } = await supabase
      .from('itc_transactions')
      .insert({
        user_id: userId,
        type: 'purchase_payment',
        amount: -itcAmount, // Negative for deduction
        balance_after: take.balanceAfter,
        reference: orderId,
        metadata: {
          description: `Store credit applied to order ${orderNumber}`,
          usd_value: parseFloat(itcCreditUSD || '0')
        },
        created_at: new Date().toISOString()
      })
      .then(
        (answer) => answer,
        (error: any) => ({ error })
      )
    if (creditLedgerError) log?.error({ err: creditLedgerError, userId }, 'Failed to log ITC store-credit ledger')

    log?.info({
      userId,
      itcDeducted: itcAmount,
      newBalance: take.balanceAfter,
      orderId
    }, 'ITC store credit deducted successfully')
    return null
  } catch (itcError: any) {
    log?.error({ err: itcError, userId, itcAmount }, 'Error processing ITC credit deduction')
    return { outcome: 'failed', reason: itcError.message }
  }
}

/**
 * The card paid but the ITC part did not, so the customer has paid less than the order costs. This
 * used to floor the wallet at zero and carry on, which gave that part away and wrote a ledger row for
 * ITC nobody took. Nothing is taken now: the order waits On Hold for the team to collect the difference
 * or release it. It stays paid, because the card money is real and a refund has to find it.
 */
async function holdOrderForItc(
  orderId: string,
  orderNumber: string | undefined,
  itcAmount: number,
  refusal: WalletRefusal,
  log?: Logger
): Promise<void> {
  const available = refusal.outcome === 'short' ? refusal.current : null
  log?.error({ orderId, itcAmount, refusal }, '⚠️ ITC part of a paid order was not taken, holding the order')
  try {
    const { data: row } = await supabase.from('orders').select('metadata').eq('id', orderId).single()
    const { error: holdError } = await supabase
      .from('orders')
      .update({
        status: 'on_hold',
        metadata: {
          ...(row?.metadata ?? {}),
          itc_shortfall: { requested: itcAmount, taken: 0, available, reason: refusal.outcome, at: new Date().toISOString() }
        },
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId)
    if (holdError) log?.error({ err: holdError, orderId }, '⚠️ Could not hold an order short of its ITC')

    const { error: bellError } = await supabase.from('admin_notifications').insert({
      type: 'itc_shortfall',
      title: `⚠️ Order ${orderNumber || orderId} on hold: ITC not taken`,
      message:
        `The card paid, but the ${itcAmount} ITC this order was discounted by could not be taken` +
        (available === null ? '.' : ` (the wallet holds ${available}).`) +
        ' Collect the difference or release the order.'
    })
    if (bellError) log?.error({ err: bellError, orderId }, '[itc-shortfall] admin_notifications insert failed')
  } catch (error: any) {
    log?.error({ err: error, orderId }, '⚠️ Could not hold an order short of its ITC')
  }
}

/**
 * Customer-facing confirmation. Identifies the order by its friendly
 * order_number (never the uuid) and addresses the buyer by name; order.id
 * rides along in the options so the email can mint a tokenized, no-login
 * order-status link.
 */
async function sendOrderConfirmation(order: any) {
  if (!order.customer_email) {
    console.log('[Email] No customer email, skipping order confirmation')
    return
  }

  // `unit_price` is the real column on order_items (see replaceOrderItems in
  // routes/stripe.ts, which writes unit_price/subtotal). The original read
  // `item.price`, which does not exist, so every confirmation email itemised
  // the order at $0.00 while showing the correct grand total. `price` is kept
  // as a fallback in case an older row shape turns up.
  const items = order.order_items?.map((item: any) => ({
    name: item.product_name || 'Product',
    quantity: item.quantity || 1,
    price: Number(item.unit_price ?? item.price ?? 0) || 0
  })) || []

  const customerName =
    order.customer_name ||
    [order.shipping_address?.firstName, order.shipping_address?.lastName].filter(Boolean).join(' ') ||
    undefined

  await sendOrderEmail(
    order.customer_email,
    order.order_number || order.id,
    items,
    order.total || 0,
    customerName,
    {
      orderId: order.id,
      // The order row already carries these; they just never reached the email.
      totals: {
        subtotal: order.subtotal,
        discount: order.discount_amount,
        shipping: order.shipping_amount,
        tax: order.tax_amount
      }
    }
  )
  console.log(`[Email] Order confirmation sent to ${order.customer_email}: Order #${order.order_number}`)
}

/**
 * Admin bell row + immediate email to the fulfilment crew. Two independent
 * try/catch blocks on purpose: a failed insert must not cost us the email, and
 * a failed email must not cost us the bell.
 */
async function notifyTeamOfPaidOrder(order: any, source: PaidOrderSource, log?: Logger): Promise<void> {
  const label = order.order_number || String(order.id).slice(0, 8)
  const total = Number(order.total) || 0
  const itemCount = Array.isArray(order.order_items)
    ? order.order_items.reduce((n: number, i: any) => n + (Number(i.quantity) || 0), 0)
    : 0
  // A reconciler-sourced order means the webhook did NOT arrive. Say so in the
  // alert — otherwise a broken delivery pipeline looks like a normal sale.
  const viaReconciler = source === 'reconciler'

  try {
    const { error } = await supabase.from('admin_notifications').insert({
      type: 'new_order',
      title: `💰 New order ${label} — $${total.toFixed(2)}`,
      message:
        `${itemCount || 'Some'} item(s) from ${order.customer_name || order.customer_email || 'a customer'}. ` +
        `Ready to fulfil.` +
        (viaReconciler ? ' ⚠️ Recovered by the payment reconciler — the Stripe webhook did NOT deliver.' : '')
    })
    if (error) log?.error({ err: error, orderId: order.id }, '[new-order-alert] admin_notifications insert failed')
  } catch (err: any) {
    log?.error({ err, orderId: order.id }, '[new-order-alert] admin_notifications insert threw')
  }

  try {
    const items = (order.order_items || []).map((i: any) => ({
      name: i.product_name || 'Product',
      quantity: Number(i.quantity) || 1,
      size: i.metadata?.size ?? null,
      color: i.metadata?.color ?? null
    }))
    await sendNewOrderTeamEmail({
      orderId: order.id,
      orderNumber: label,
      total,
      customerName: order.customer_name,
      customerEmail: order.customer_email,
      shippingAddress: order.shipping_address,
      // What the customer actually chose — pickup vs delivery vs carrier, rush,
      // and the pickup appointment. Written by snapshotShippingChoice() at
      // checkout; absent on orders created before 2026-08-07.
      shippingChoice: order.metadata?.shipping ?? null,
      items,
      recoveredByReconciler: viaReconciler
    })
  } catch (err: any) {
    log?.error({ err, orderId: order.id }, '[new-order-alert] team email failed')
  }

  // Becky pings Christina's phone in her own voice (David 2026-10-01: "when an order comes in, Becky pings her right
  // away"). davidtrinidad.com writes the line, drops it in her chat and sends the push. Same bridge token the print
  // factory uses, the other way round. Five seconds at most, and a failure never touches the order.
  try {
    const token = process.env.PRINT_BRIDGE_TOKEN
    if (token) {
      const base = (process.env.WATCHTOWER_URL || 'https://davidtrinidad.com').replace(/\/$/, '')
      const first = String(order.customer_name || order.shipping_address?.firstName || '').trim().split(/\s+/)[0] || null
      const res = await fetch(`${base}/api/phone/order-ping`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: order.id,
          orderNumber: label,
          total,
          itemCount,
          items: (order.order_items || []).slice(0, 8).map((i: any) => ({ name: i.product_name || 'Product', quantity: Number(i.quantity) || 1 })),
          customerFirstName: first,
          shipping: order.metadata?.shipping?.method ?? order.metadata?.shipping?.type ?? null,
          recoveredByReconciler: viaReconciler,
        }),
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) log?.error({ status: res.status, orderId: order.id }, '[new-order-alert] Becky ping refused')
    }
  } catch (err: any) {
    log?.error({ err, orderId: order.id }, '[new-order-alert] Becky ping failed')
  }
}
