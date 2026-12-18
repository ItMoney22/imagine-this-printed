/**
 * Creator margin accrual — pays creators when a paid order contains their
 * user-generated products.
 *
 * Money model (D1, David 2026-07-10): products with a cost basis
 * (products.cost_price > 0 — e.g. Merch Studio shirts at $12 base + back
 * upcharge) accrue `retail − cost_price − fee share` per unit to the creator's
 * ITC wallet. Products WITHOUT a cost basis (legacy AI-flow designs) keep the
 * platform's standing 15% royalty promise.
 *
 * Idempotency: at most ONE accrual per (order, product). Two layers:
 *   1. an existence check on user_product_royalties before inserting
 *   2. the uq_user_product_royalties_order_product unique index
 *      (supabase/migrations/20260710_merch_studio_storefront.sql) — a
 *      concurrent duplicate insert fails 23505 and is treated as already-done.
 * Safe to call from BOTH paid paths (stripe.ts handleCheckoutOrderPayment and
 * the webhooks.ts payment_intent.succeeded fallback), same as
 * decrementBlanksForOrder.
 *
 * Paying it: the row is inserted 'pending', then the wallet moves under the lock in
 * services/itc-wallet.ts, then the row says 'credited'. A row only says that once its own ITC landed,
 * so two orders at once cannot pay one royalty and mark both.
 *
 * A credit that fails with nothing moved marks the row metadata.credit_retry, and the worker's
 * hourly sweep (retryOwedRoyalties) pays it. The mark is the whole test: a bare 'pending' row can be
 * one whose ITC landed before a crash, or one from before this code, so it is never retried. Every
 * such case fails towards not paying twice, and this lists them:
 *   select * from user_product_royalties where status = 'pending' and not metadata ? 'credit_retry';
 */

import { supabase } from '../lib/supabase.js'
import { addToWallet } from './itc-wallet.js'

const CREDIT_SITE = 'creator-margins'

/** How many owed royalties one sweep pays. Normally none. */
const RETRY_BATCH = 50

const LEGACY_ROYALTY_PERCENT = 15 // no-cost-basis fallback — matches user-royalties.ts
const ITC_PER_CENT = 1 // 1 cent = 1 ITC (matches user-royalties.ts)

function feePercent(): number {
  const raw = Number(process.env.STOREFRONT_CREATOR_FEE_PERCENT)
  return Number.isFinite(raw) && raw >= 0 && raw <= 50 ? raw : 3
}

type Logger = { info?: Function; warn?: Function; error?: Function } | undefined

type RoyaltyRow = {
  id: string
  user_id: string
  product_id: string | null
  order_id: string | null
  itc_amount: number | string
  metadata: Record<string, any> | null
}

/** Mark a pending row as owed, so the sweep pays it. Only for a credit where nothing moved. */
export async function queueRoyaltyRetry(royalty: RoyaltyRow, reason: string, log?: Logger): Promise<void> {
  const { error } = await supabase
    .from('user_product_royalties')
    .update({ metadata: { ...(royalty.metadata ?? {}), credit_retry: { at: new Date().toISOString(), reason } } })
    .eq('id', royalty.id)
    .eq('status', 'pending')
  if (error) log?.error?.({ err: error, royaltyId: royalty.id }, '[creator-margins] could not mark the royalty for a retry')
}

/** Pay one pending row, and only mark it credited once its ITC landed. */
async function payRoyalty(royalty: RoyaltyRow, log?: Logger): Promise<void> {
  const itcAmount = Number(royalty.itc_amount)
  const credit = await addToWallet(supabase, royalty.user_id, itcAmount, { site: CREDIT_SITE })
  if (credit.outcome !== 'added') {
    log?.error?.({ reason: credit.reason, creatorId: royalty.user_id, royaltyId: royalty.id }, '[creator-margins] wallet credit failed — royalty row left pending')
    if (!credit.maybeLanded) await queueRoyaltyRetry(royalty, credit.reason, log)
    return
  }

  const { error: markErr } = await supabase
    .from('user_product_royalties')
    .update({ status: 'credited', credited_at: new Date().toISOString() })
    .eq('id', royalty.id)
  if (markErr) log?.error?.({ err: markErr, royaltyId: royalty.id }, '[creator-margins] ITC landed but the row still says pending')

  // Ledger entry so creator analytics (itc_transactions type='royalty')
  // sees storefront earnings too. Non-blocking.
  const details = royalty.metadata ?? {}
  const { error: ledgerErr } = await supabase.from('itc_transactions').insert({
    user_id: royalty.user_id,
    type: 'royalty',
    amount: itcAmount,
    balance_after: credit.balanceAfter,
    reference: royalty.order_id,
    metadata: {
      product_id: royalty.product_id,
      product_name: details.product_name,
      order_number: details.order_number,
      model: details.model,
      description: `Creator earnings for order ${details.order_number ?? royalty.order_id}`,
    },
  })
  if (ledgerErr) log?.warn?.({ err: ledgerErr }, '[creator-margins] ledger insert failed (non-blocking)')

  log?.info?.({
    orderId: royalty.order_id,
    productId: royalty.product_id,
    creatorId: royalty.user_id,
    model: details.model,
    itcAmount,
  }, '💰 [creator-margins] creator margin credited')
}

/**
 * Pay every royalty a failed credit left owed. Taking the mark off is the claim: it is one conditional
 * write, so of any two sweeps exactly one gets the row back. A failure puts the mark back on.
 */
export async function retryOwedRoyalties(log?: Logger): Promise<void> {
  const { data: rows, error } = await supabase
    .from('user_product_royalties')
    .select('id, user_id, product_id, order_id, itc_amount, metadata')
    .eq('status', 'pending')
    .not('metadata->credit_retry', 'is', null)
    .limit(RETRY_BATCH)
  if (error) {
    log?.error?.({ err: error }, '[creator-margins] could not read owed royalties')
    return
  }

  for (const row of (rows ?? []) as RoyaltyRow[]) {
    const { credit_retry: _mark, ...metadata } = row.metadata ?? {}
    const { data: claimed, error: claimErr } = await supabase
      .from('user_product_royalties')
      .update({ metadata })
      .eq('id', row.id)
      .eq('status', 'pending')
      .not('metadata->credit_retry', 'is', null)
      .select('id')
    if (claimErr || !claimed?.length) continue
    await payRoyalty({ ...row, metadata }, log)
  }
}

export async function accrueCreatorMarginsForOrder(orderId: string, log?: Logger): Promise<void> {
  try {
    const { data: order, error: orderErr } = await supabase
      .from('orders')
      .select('id, order_number, source')
      .eq('id', orderId)
      .single()
    if (orderErr || !order) {
      log?.error?.({ err: orderErr, orderId }, '[creator-margins] order not found')
      return
    }

    const { data: items, error: itemsErr } = await supabase
      .from('order_items')
      .select('product_id, quantity, unit_price')
      .eq('order_id', orderId)
    if (itemsErr) {
      log?.error?.({ err: itemsErr, orderId }, '[creator-margins] failed to load order items')
      return
    }

    const productIds = [...new Set((items || []).map(i => i.product_id).filter(Boolean))]
    if (productIds.length === 0) return

    const { data: products, error: productsErr } = await supabase
      .from('products')
      .select('id, name, cost_price, is_user_generated, created_by_user_id')
      .in('id', productIds)
    if (productsErr) {
      log?.error?.({ err: productsErr, orderId }, '[creator-margins] failed to load products')
      return
    }

    for (const product of products || []) {
      if (!product.is_user_generated || !product.created_by_user_id) continue

      // One accrual per (order, product): aggregate every matching line item
      // (same product can appear twice, e.g. size M + plus-size 2XL at
      // different unit prices) into a single royalty row.
      const productItems = (items || []).filter(i => i.product_id === product.id)
      if (productItems.length === 0) continue

      const costCents = Math.round((Number(product.cost_price) || 0) * 100)
      const pct = feePercent()
      let marginCents = 0
      let saleCents = 0
      let quantity = 0
      let feeShareCents = 0
      for (const item of productItems) {
        const qty = Math.max(1, Number(item.quantity) || 1)
        const unitCents = Math.round((Number(item.unit_price) || 0) * 100)
        saleCents += unitCents * qty
        quantity += qty
        if (costCents > 0) {
          const fee = Math.round(unitCents * (pct / 100))
          feeShareCents += fee * qty
          marginCents += Math.max(0, unitCents - costCents - fee) * qty
        }
      }
      const model = costCents > 0 ? 'margin_d1' : 'royalty_15'
      if (costCents <= 0) {
        marginCents = Math.round(saleCents * (LEGACY_ROYALTY_PERCENT / 100))
      }
      if (marginCents <= 0) {
        log?.info?.({ orderId, productId: product.id, model }, '[creator-margins] zero margin — nothing to accrue')
        continue
      }

      // Idempotency check (unique index is the concurrent-race backstop).
      const { data: existing } = await supabase
        .from('user_product_royalties')
        .select('id')
        .eq('order_id', orderId)
        .eq('product_id', product.id)
        .maybeSingle()
      if (existing) {
        log?.info?.({ orderId, productId: product.id }, '[creator-margins] already accrued — skipping')
        continue
      }

      const itcAmount = marginCents * ITC_PER_CENT
      const { data: royalty, error: insertErr } = await supabase
        .from('user_product_royalties')
        .insert({
          user_id: product.created_by_user_id,
          product_id: product.id,
          order_id: orderId,
          amount_cents: marginCents,
          itc_amount: itcAmount,
          status: 'pending',
          metadata: {
            model,
            order_number: order.order_number,
            product_name: product.name,
            storefront: order.source || null,
            quantity,
            sale_price_cents: saleCents,
            cost_price_cents: costCents,
            fee_share_cents: feeShareCents,
            fee_percent: costCents > 0 ? pct : null,
          },
        })
        .select()
        .single()

      if (insertErr) {
        if ((insertErr as any).code === '23505') {
          log?.info?.({ orderId, productId: product.id }, '[creator-margins] concurrent duplicate accrual blocked by unique index')
        } else {
          log?.error?.({ err: insertErr, orderId, productId: product.id }, '[creator-margins] royalty insert failed')
        }
        continue
      }

      await payRoyalty(royalty, log)
    }
  } catch (err: any) {
    log?.error?.({ err, orderId }, '[creator-margins] accrual failed (non-fatal)')
  }
}
