// ---------------------------------------------------------------------------
// Pays a vendor their share when a product they submitted (products.vendor_id) sells: 25% of their price, into their
// Wallet, the moment the order is paid (task 0368f0db). Until 2026-12-17 nothing paid these sales at all.
//
// It writes the same user_product_royalties row a designer's earnings use, so a refund already takes it back
// (reverseCreatorMargins in order-refunds.ts reverses every row of the order), and the unique (order_id, product_id)
// index already makes it at most one payment per product and order.
//
// Not paid here: products a customer designed (creator-margins.ts pays those) and orders in a vendor's own store
// (Stripe sends that share at the sale, routes/vendor-store.ts).
//
// The price on a saved order line is the browser's copy, so it is never used for money. The share is a percent of the
// price on the product's own row, and never of more than the server charged for the order's products.
// ---------------------------------------------------------------------------
import { supabase } from '../lib/supabase.js'
import { ITC_TO_USD_RATE } from '../config/itc-pricing.js'
import { VENDOR_SHARE_MODEL, VENDOR_SHARE_PERCENT, vendorShareCents } from '../shared/vendor-share.js'
import { addToWallet } from './itc-wallet.js'

type Logger = { info?: Function; warn?: Function; error?: Function } | undefined
type Order = { id: string; order_number: string | null; source: string | null; payment_status: string; subtotal: unknown; metadata: any }
type Product = { id: string; name: string; price: unknown; vendor_id: string; is_user_generated: boolean | null; created_by_user_id: string | null }

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const cents = (usd: unknown) => Math.round((Number(usd) || 0) * 100)
const money = (c: number) => `$${(c / 100).toFixed(2)}`

/**
 * product id -> how many were bought. An order paid in full with ITC has no order_items, only metadata.items, and there
 * a custom print's id is not a product's ('3d-print-...'): asking the database for one fails the whole question.
 */
async function quantitiesSold(order: Order): Promise<Map<string, number>> {
  const { data, error } = await supabase.from('order_items').select('product_id, quantity').eq('order_id', order.id)
  if (error) throw new Error(`order_items: ${error.message}`)
  const lines = data?.length ? data : (order.metadata?.items || []).map((i: any) => ({ product_id: i.productId ?? i.id, quantity: i.quantity }))
  const sold = new Map<string, number>()
  for (const { product_id, quantity } of lines) {
    if (UUID.test(product_id)) sold.set(product_id, (sold.get(product_id) || 0) + Math.max(1, Math.floor(Number(quantity) || 1)))
  }
  return sold
}

/** What the buyer paid for the products, before a discount code. A full-ITC order's subtotal is the browser's, so the ITC taken caps it. */
function paidForProducts(order: Order): number {
  const itc = order.metadata?.itc_payment?.itc_amount
  const subtotal = cents(order.subtotal)
  return itc === undefined ? subtotal : Math.min(subtotal, Math.round(Number(itc) * ITC_TO_USD_RATE * 100) || 0)
}

/** Credits one product's share. Returns what went wrong, in words for the admin bell, or null. */
async function payShare(order: Order, product: Product, quantity: number, saleCents: number): Promise<string | null> {
  const shareCents = vendorShareCents(saleCents)
  const itcAmount = Math.round(shareCents / (ITC_TO_USD_RATE * 100))
  if (itcAmount <= 0) return null

  const { data: row, error: insertError } = await supabase
    .from('user_product_royalties')
    .insert({
      user_id: product.vendor_id,
      product_id: product.id,
      order_id: order.id,
      amount_cents: shareCents,
      itc_amount: itcAmount,
      status: 'pending',
      metadata: { model: VENDOR_SHARE_MODEL, percent: VENDOR_SHARE_PERCENT, order_number: order.order_number, quantity, sale_price_cents: saleCents },
    })
    .select('id')
    .single()
  if (insertError) return insertError.code === '23505' ? null : `the sale could not be recorded: ${insertError.message}`

  const credit = await addToWallet(supabase, product.vendor_id, itcAmount, { site: 'vendor-share' })
  if (credit.outcome !== 'added') return `the Wallet could not be credited: ${credit.reason}`

  // From here the money is in the Wallet. Without this mark a refund would not take it back.
  const { error: markError } = await supabase
    .from('user_product_royalties')
    .update({ status: 'credited', credited_at: new Date().toISOString() })
    .eq('id', row.id)
  // Without this row it can be spent but not cashed out (itc-earned.ts). 'earned', not 'royalty': the Creator tab
  // adds up 'royalty' rows as 15% design royalties.
  const { error: ledgerError } = await supabase.from('itc_transactions').insert({
    user_id: product.vendor_id,
    type: 'earned',
    amount: itcAmount,
    balance_after: credit.balanceAfter,
    reference: order.id,
    metadata: {
      model: VENDOR_SHARE_MODEL,
      product_id: product.id,
      order_number: order.order_number,
      description: `Your ${VENDOR_SHARE_PERCENT}% of ${product.name}, order ${order.order_number || order.id}`,
    },
  })
  if (markError) return `the Wallet was credited but the sale still says pending, so a refund would not take it back: ${markError.message}`
  if (ledgerError) return `the Wallet was credited but its history row was not saved, so it cannot be cashed out: ${ledgerError.message}`
  return null
}

/** Nobody reads the log, so a vendor who may not have been paid goes on the admin bell. */
async function ringBell(order: string, message: string, log: Logger) {
  const { error } = await supabase.from('admin_notifications').insert({ type: 'order_stalled', title: `Vendor share needs a look: order ${order}`, message })
  if (error) log?.error?.({ err: error, order }, '[vendor-share] admin_notifications insert failed')
}

/** Safe to call again for the same order. Never throws: the buyer has paid, and this must not undo that. */
export async function payVendorShareForOrder(orderId: string, log?: Logger): Promise<void> {
  try {
    const { data: order, error } = await supabase
      .from('orders')
      .select('id, order_number, source, payment_status, subtotal, metadata')
      .eq('id', orderId)
      .single()
    if (error || !order) throw new Error(`order: ${error?.message ?? 'not found'}`)
    if (order.payment_status !== 'paid' || String(order.source || '').startsWith('store:')) return

    const sold = await quantitiesSold(order)
    if (!sold.size) return
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, price, vendor_id, is_user_generated, created_by_user_id')
      .in('id', [...sold.keys()])
      .not('vendor_id', 'is', null)
    if (productsError) throw new Error(`products: ${productsError.message}`)

    let left = paidForProducts(order)
    for (const product of (products || []) as Product[]) {
      if (product.is_user_generated && product.created_by_user_id) continue
      const quantity = sold.get(product.id)!
      const saleCents = Math.min(cents(product.price) * quantity, left)
      left -= saleCents
      const problem = await payShare(order, product, quantity, saleCents)
      if (!problem) {
        log?.info?.({ orderId, productId: product.id, vendorId: product.vendor_id, saleCents }, '[vendor-share] share settled')
        continue
      }
      log?.error?.({ orderId, productId: product.id, vendorId: product.vendor_id, problem }, '[vendor-share] share not paid cleanly')
      await ringBell(order.order_number || order.id, `${money(vendorShareCents(saleCents))} for ${product.name}: ${problem}`, log)
    }
  } catch (err: any) {
    log?.error?.({ err, orderId }, '[vendor-share] could not work out the vendor share')
    await ringBell(orderId, `If a vendor's product is on it, they have not been paid: ${err?.message || err}`, log).catch(() => {})
  }
}
