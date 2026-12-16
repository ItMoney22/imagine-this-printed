/**
 * Storefront sales read-out — what a creator storefront's products sold, so the
 * site that listed them can pay its own sellers (task edf62053, the I AM
 * Network: one ITP creator account holds every member's shirts, and ITW pays
 * each member their share from this list).
 *
 * READ ONLY. ITP stays the one source of truth for payments; nothing here moves
 * money or changes a row. Creator margins are still booked by
 * creator-margins.ts to the creator account behind the key, exactly as before.
 *
 * One line per (order, product): the same product bought twice in one order
 * (two sizes) is one line with its quantities summed, the same unit as
 * creator-margins.ts accrues and as user_product_royalties is keyed.
 *
 * Paid state, read from the order:
 *   paid       payment_status paid or partially_refunded (a partial refund
 *              leaves the order and the creator margin standing, as ITP does)
 *   disputed   payment_status disputed (the buyer opened a chargeback)
 *   refunded   status or payment_status refunded (ITP reversed the margin)
 *   cancelled  status cancelled after payment
 * An order that was never paid is not a sale and is left out.
 */

import { supabase } from '../lib/supabase.js'

export type StorefrontSaleState = 'paid' | 'disputed' | 'refunded' | 'cancelled'

export interface StorefrontSale {
  orderId: string
  orderNumber: string | null
  productId: string
  /** The storefront's own id for the product (metadata.external_ref at publish). */
  externalRef: string | null
  quantity: number
  /** What the buyer paid for these units, before shipping and tax. */
  subtotalCents: number
  currency: string
  state: StorefrontSaleState
  /** What ITP booked to the creator account for this line (null = nothing booked). */
  creatorMarginCents: number | null
  soldAt: string
  updatedAt: string
}

export interface SalesOrderRow {
  id: string
  order_number: string | null
  status: string | null
  payment_status: string | null
  currency?: string | null
  created_at: string
  updated_at: string | null
}

export interface SalesItemRow {
  order_id: string
  product_id: string | null
  quantity: number | null
  unit_price: number | string | null
}

export interface SalesProductRow {
  id: string
  metadata: Record<string, any> | null
}

export interface SalesRoyaltyRow {
  order_id: string
  product_id: string
  amount_cents: number | null
  status: string | null
}

export function saleStateOf(order: Pick<SalesOrderRow, 'status' | 'payment_status'>): StorefrontSaleState | null {
  const status = (order.status || '').toLowerCase()
  const payment = (order.payment_status || '').toLowerCase()
  if (status === 'refunded' || payment === 'refunded') return 'refunded'
  if (payment === 'disputed') return 'disputed'
  const paid = payment === 'paid' || payment === 'partially_refunded'
  if (status === 'cancelled' || status === 'canceled') return paid ? 'cancelled' : null
  return paid ? 'paid' : null
}

/** Pure: joins the rows into sale lines, newest change last (the order a cursor walks). */
export function buildStorefrontSales(input: {
  products: SalesProductRow[]
  items: SalesItemRow[]
  orders: SalesOrderRow[]
  royalties: SalesRoyaltyRow[]
}): StorefrontSale[] {
  const products = new Map(input.products.map((p) => [p.id, p]))
  const orders = new Map(input.orders.map((o) => [o.id, o]))
  const royalties = new Map<string, number>()
  for (const r of input.royalties) {
    // A reversed accrual (refund) books nothing any more. order-refunds.ts
    // writes 'failed' (+ metadata.reversal_status) where 'reversed' is refused.
    const rs = (r.status || '').toLowerCase()
    if (rs === 'reversed' || rs === 'failed') continue
    const key = `${r.order_id}:${r.product_id}`
    royalties.set(key, (royalties.get(key) ?? 0) + (Number(r.amount_cents) || 0))
  }

  const lines = new Map<string, StorefrontSale>()
  for (const item of input.items) {
    if (!item.product_id) continue
    const product = products.get(item.product_id)
    const order = orders.get(item.order_id)
    if (!product || !order) continue
    const state = saleStateOf(order)
    if (!state) continue
    const key = `${order.id}:${product.id}`
    const quantity = Math.max(1, Math.floor(Number(item.quantity) || 1))
    const unitCents = Math.round((Number(item.unit_price) || 0) * 100)
    const line = lines.get(key)
    if (line) {
      line.quantity += quantity
      line.subtotalCents += unitCents * quantity
      continue
    }
    lines.set(key, {
      orderId: order.id,
      orderNumber: order.order_number ?? null,
      productId: product.id,
      externalRef: typeof product.metadata?.external_ref === 'string' ? product.metadata.external_ref : null,
      quantity,
      subtotalCents: unitCents * quantity,
      currency: (order.currency || 'usd').toLowerCase(),
      state,
      creatorMarginCents: royalties.has(key) ? royalties.get(key)! : null,
      soldAt: order.created_at,
      updatedAt: order.updated_at || order.created_at,
    })
  }
  return [...lines.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : a.orderId < b.orderId ? -1 : 1))
}

type Db = { from: (table: string) => any }

const CHUNK = 200
const chunks = <T>(list: T[]) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK))

/**
 * The sales of one creator storefront's products whose order changed at or
 * after `since` (a refund shows up as a change), oldest change first, at most
 * `limit` lines. Scoped twice: products the key's creator made, AND made through
 * this vendor's storefront.
 */
export async function listStorefrontSales(
  scope: { creatorUserId: string; vendor: string; since: string; limit: number },
  db: Db = supabase,
): Promise<StorefrontSale[]> {
  const { data: products, error: productsErr } = await db
    .from('products')
    .select('id, metadata')
    .eq('created_by_user_id', scope.creatorUserId)
    .eq('metadata->>storefront_vendor', scope.vendor)
    .limit(5000)
  if (productsErr) throw new Error(`products: ${productsErr.message}`)
  const productRows = (products || []) as SalesProductRow[]
  if (!productRows.length) return []

  const items: SalesItemRow[] = []
  for (const ids of chunks(productRows.map((p) => p.id))) {
    const { data, error } = await db.from('order_items').select('order_id, product_id, quantity, unit_price').in('product_id', ids).limit(10000)
    if (error) throw new Error(`order_items: ${error.message}`)
    items.push(...((data || []) as SalesItemRow[]))
  }
  const orderIds = [...new Set(items.map((i) => i.order_id).filter(Boolean))]
  if (!orderIds.length) return []

  const orders: SalesOrderRow[] = []
  const royalties: SalesRoyaltyRow[] = []
  for (const ids of chunks(orderIds)) {
    const { data, error } = await db
      .from('orders')
      .select('id, order_number, status, payment_status, currency, created_at, updated_at')
      .in('id', ids)
      .gte('updated_at', scope.since)
    if (error) throw new Error(`orders: ${error.message}`)
    orders.push(...((data || []) as SalesOrderRow[]))
  }
  const changed = orders.map((o) => o.id)
  for (const ids of chunks(changed)) {
    const { data, error } = await db.from('user_product_royalties').select('order_id, product_id, amount_cents, status').in('order_id', ids)
    if (error) throw new Error(`user_product_royalties: ${error.message}`)
    royalties.push(...((data || []) as SalesRoyaltyRow[]))
  }

  return buildStorefrontSales({ products: productRows, items, orders, royalties }).slice(0, scope.limit)
}
