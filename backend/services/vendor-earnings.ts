// ---------------------------------------------------------------------------
// What one vendor sold, what they earned from it, and where that money is.
//
// Behind /vendor/payouts, which showed a fixed list until 2026-12-17 (task deb5fa17). Read only, and only the caller's
// own rows. A vendor's money comes from four places, each with its own way of being paid:
//
//   store     a sale in their own store (vendor_storefronts). Stripe sends their share to their Stripe account at the
//             sale (routes/vendor-store.ts), so there is nothing to withdraw.
//   referral  a sale through the store's link (services/store-referral.ts). Also sent to their Stripe account.
//   creator   a product they designed (services/creator-margins.ts). Credited to their Wallet, cashed out there.
//   catalog   a product they submitted (products.vendor_id). Nothing on the site pays these yet. vendor_payouts is
//             the table for it and has no writer, so the sale reads "not paid" until a row there says otherwise.
// ---------------------------------------------------------------------------
import { supabase } from '../lib/supabase.js'
import { ITC_TO_USD_RATE } from '../config/itc-pricing.js'
import { getCashableItc } from './itc-earned.js'
import type { StoreReferralCut } from './store-referral.js'

/** Sales that earn nothing. */
const NOT_COUNTED: SaleStatus[] = ['refunded', 'disputed', 'cancelled']

/** A vendor's share of a catalogue product, the rate the vendor dashboard states. */
export const VENDOR_CATALOG_SHARE_PERCENT = 25

export type SaleLane = 'store' | 'referral' | 'creator' | 'catalog'
export type SaleStatus =
  | 'stripe'    // sent to their Stripe account
  | 'wallet'    // credited to their Wallet
  | 'paid'      // a vendor_payouts row says paid
  | 'not_paid'  // owed, not paid yet
  | 'refunded'
  | 'disputed'
  | 'cancelled'

export interface VendorSale {
  id: string
  orderNumber: string
  date: string
  lane: SaleLane
  items: string
  /** What the buyer paid for these items. null when the sale itself was not theirs (a referral). */
  saleCents: number | null
  /** The part of saleCents that was not theirs: printing, fees. null on a sale that does not count. */
  keptCents: number | null
  earningsCents: number
  status: SaleStatus
}

type Line = { name: string; quantity: number; saleCents: number }
type Row = VendorSale & { orderId: string; lines: Line[] }

const EVER_PAID = ['paid', 'partially_refunded', 'refunded', 'disputed']
const ORDER_COLUMNS = 'id, order_number, status, payment_status, created_at, paid_at, metadata'
const PAGE = 1000

const cents = (usd: unknown) => Math.round((Number(usd) || 0) * 100)
const unique = (ids: unknown[]) => [...new Set(ids.filter(Boolean))] as string[]
const saleDate = (o: any): string => o.paid_at || o.created_at
const describeLines = (lines: Line[]) => lines.map(l => (l.quantity > 1 ? `${l.quantity} x ${l.name}` : l.name)).join(', ')

/** Every row, a page at a time. Throws on a database error: a failed read must never look like "no sales". */
async function readAll(query: () => any): Promise<any[]> {
  const rows: any[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query().range(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    rows.push(...(data || []))
    if (!data || data.length < PAGE) return rows
  }
}

/** The same, for a list of ids too long for one address. */
async function readByIds(ids: string[], query: (chunk: string[]) => any): Promise<any[]> {
  const rows: any[] = []
  for (let i = 0; i < ids.length; i += 100) rows.push(...(await readAll(() => query(ids.slice(i, i + 100)))))
  return rows
}

async function readOne(query: any): Promise<any> {
  const { data, error } = await query.maybeSingle()
  if (error) throw new Error(error.message)
  return data
}

/** A refunded or disputed order earns nothing. A partial refund takes back no share, so that order still counts. */
function settle(order: any, status: SaleStatus, earningsCents: number): Pick<VendorSale, 'status' | 'earningsCents'> {
  if (order?.payment_status === 'refunded' || order?.payment_status === 'disputed') return { status: order.payment_status, earningsCents: 0 }
  return { status, earningsCents }
}

async function storeSales(stores: any[]): Promise<Row[]> {
  if (!stores.length) return []
  const orders = await readAll(() =>
    supabase.from('orders').select(ORDER_COLUMNS).in('source', stores.map(s => `store:${s.slug}`)).in('payment_status', EVER_PAID).order('id'))
  return orders.map(o => {
    const split = o.metadata?.vendor_store?.split || {}
    const saleCents = (split.subtotalCents || 0) - (split.discountCents || 0)
    const share = split.vendorShareCents || 0
    const lines = (o.metadata?.items || []).map((i: any) => ({ name: i.name, quantity: Number(i.quantity) || 1, saleCents: cents(i.price) * (Number(i.quantity) || 1) }))
    return {
      id: `store:${o.id}`, orderId: o.id, orderNumber: o.order_number, date: saleDate(o), lane: 'store', items: describeLines(lines), lines,
      saleCents, keptCents: saleCents - share, ...settle(o, 'stripe', share),
    }
  })
}

async function referralCuts(stores: any[]): Promise<Row[]> {
  const rows: Row[] = []
  for (const store of stores) {
    const orders = await readAll(() =>
      supabase.from('orders').select(ORDER_COLUMNS).eq('metadata->store_referral->>storefront_id', store.id).in('payment_status', EVER_PAID).order('id'))
    for (const o of orders) {
      const cut: StoreReferralCut | undefined = o.metadata?.store_referral?.cut
      if (cut?.status === 'nothing' || cut?.status === 'own_order') continue
      const takenBack = cut?.status === 'reversed' || cut?.status === 'cancelled'
      rows.push({
        id: `referral:${o.id}`, orderId: o.id, orderNumber: o.order_number, date: saleDate(o), lane: 'referral', items: 'Sale through your link', lines: [],
        saleCents: null, keptCents: null,
        ...(takenBack ? { status: 'refunded' as const, earningsCents: 0 } : settle(o, cut?.status === 'paid' ? 'stripe' : 'not_paid', cut?.amount_cents || 0)),
      })
    }
  }
  return rows
}

async function creatorSales(userId: string, ownStoreOrders: Set<string>): Promise<{ rows: Row[]; paidLines: Set<string> }> {
  const royalties = await readAll(() =>
    supabase.from('user_product_royalties').select('id, product_id, order_id, amount_cents, status, created_at, metadata').eq('user_id', userId).order('id'))
  const [orders, products] = await Promise.all([
    readByIds(unique(royalties.map(r => r.order_id)), ids => supabase.from('orders').select(ORDER_COLUMNS).in('id', ids).order('id')),
    readByIds(unique(royalties.map(r => r.product_id)), ids => supabase.from('products').select('id, name').in('id', ids).order('id')),
  ])
  const orderById = new Map(orders.map(o => [o.id, o]))
  const nameById = new Map(products.map(p => [p.id, p.name]))
  const rows = royalties.map((r): Row => {
    const order = orderById.get(r.order_id)
    const reversed = r.status === 'reversed' || r.metadata?.reversal_status === 'reversed'
    const share = Number(r.amount_cents) || 0
    // Sold in their own store as well: the store's row already carries the sale, this is the extra they earned on it.
    const saleCents = ownStoreOrders.has(r.order_id) ? null : Number(r.metadata?.sale_price_cents) || share
    const lines = [{ name: nameById.get(r.product_id) || 'Your design', quantity: Number(r.metadata?.quantity) || 1, saleCents: saleCents ?? 0 }]
    return {
      id: `creator:${r.id}`, orderId: r.order_id || r.id, orderNumber: order?.order_number || r.metadata?.order_number || '', date: order ? saleDate(order) : r.created_at,
      lane: 'creator', items: describeLines(lines), lines: saleCents === null ? [] : lines,
      saleCents, keptCents: saleCents === null ? null : saleCents - share,
      ...(reversed ? { status: 'refunded' as const, earningsCents: 0 } : settle(order, r.status === 'credited' ? 'wallet' : 'not_paid', share)),
    }
  })
  return { rows, paidLines: new Set(royalties.map(r => `${r.order_id}:${r.product_id}`)) }
}

async function catalogSales(userId: string, ownStoreOrders: Set<string>, paidLines: Set<string>): Promise<Row[]> {
  const products = await readAll(() => supabase.from('products').select('id').eq('vendor_id', userId).order('id'))
  const items = (await readByIds(products.map(p => p.id), ids =>
    supabase.from('order_items').select('id, order_id, product_id, product_name, quantity, subtotal').in('product_id', ids).order('id')))
    .filter(i => !ownStoreOrders.has(i.order_id) && !paidLines.has(`${i.order_id}:${i.product_id}`))
  if (!items.length) return []
  const [orders, payouts] = await Promise.all([
    readByIds(unique(items.map(i => i.order_id)), ids => supabase.from('orders').select(ORDER_COLUMNS).in('id', ids).in('payment_status', EVER_PAID).order('id')),
    readAll(() => supabase.from('vendor_payouts').select('id, order_id, payout_amount, status').eq('vendor_id', userId).order('id')),
  ])
  return orders.map((o): Row => {
    const lines = items.filter(i => i.order_id === o.id).map(i => ({ name: i.product_name, quantity: Number(i.quantity) || 1, saleCents: cents(i.subtotal) }))
    const saleCents = lines.reduce((sum, l) => sum + l.saleCents, 0)
    const paid = payouts.filter(p => p.order_id === o.id)
    const share = paid.length ? paid.reduce((sum, p) => sum + cents(p.payout_amount), 0) : Math.round((saleCents * VENDOR_CATALOG_SHARE_PERCENT) / 100)
    // Cancelling an order leaves it 'paid' until it is refunded. The other lanes go by the money that moved; here nothing has, so nothing is owed.
    const cancelled = o.status === 'cancelled' && !paid.length
    return {
      id: `catalog:${o.id}`, orderId: o.id, orderNumber: o.order_number, date: saleDate(o), lane: 'catalog', items: describeLines(lines), lines,
      saleCents, keptCents: saleCents - share,
      ...(cancelled ? { status: 'cancelled' as const, earningsCents: 0 } : settle(o, paid.length && paid.every(p => p.status === 'paid') ? 'paid' : 'not_paid', share)),
    }
  })
}

function summarize(rows: Row[]) {
  const counted = rows.filter(r => !NOT_COUNTED.includes(r.status))
  const sum = (list: Row[], of: (r: Row) => number | null) => list.reduce((n, r) => n + (of(r) || 0), 0)
  const earned = (status: SaleStatus) => sum(counted.filter(r => r.status === status), r => r.earningsCents)
  const byName = new Map<string, { name: string; quantity: number; salesCents: number }>()
  for (const line of counted.flatMap(r => r.lines)) {
    const p = byName.get(line.name) || { name: line.name, quantity: 0, salesCents: 0 }
    byName.set(line.name, { ...p, quantity: p.quantity + line.quantity, salesCents: p.salesCents + line.saleCents })
  }
  return {
    summary: {
      salesCount: new Set(counted.filter(r => r.saleCents !== null).map(r => r.orderId)).size,
      salesCents: sum(counted, r => r.saleCents),
      keptCents: sum(counted, r => r.keptCents),
      referralCents: sum(counted.filter(r => r.lane === 'referral'), r => r.earningsCents),
      earningsCents: sum(counted, r => r.earningsCents),
      stripeCents: earned('stripe'),
      walletCents: earned('wallet'),
      paidCents: earned('paid'),
      notPaidCents: earned('not_paid'),
    },
    topProducts: [...byName.values()].sort((a, b) => b.salesCents - a.salesCents).slice(0, 5),
  }
}

/** Everything the payouts page shows except whether each store's Stripe account is ready, which the route asks Stripe. */
export async function loadVendorEarnings(userId: string) {
  const stores = await readAll(() =>
    supabase.from('vendor_storefronts').select('id, slug, name, status, fee_percent, stripe_account_id').eq('owner_user_id', userId).order('id'))
  const own = await storeSales(stores)
  const ownOrders = new Set(own.map(r => r.orderId))
  const [referral, creator, wallet, connect, cashouts, requests] = await Promise.all([
    referralCuts(stores),
    creatorSales(userId, ownOrders),
    readOne(supabase.from('user_wallets').select('itc_balance').eq('user_id', userId)),
    readOne(supabase.from('stripe_connect_accounts').select('payouts_enabled').eq('user_id', userId)),
    readAll(() => supabase.from('itc_cashout_requests').select('id, net_amount_usd, status, created_at').eq('user_id', userId).order('id')),
    readAll(() => supabase.from('payout_requests').select('id, amount_usd, status, created_at').eq('user_id', userId).order('id')),
  ])
  const rows = [...own, ...referral, ...creator.rows, ...(await catalogSales(userId, ownOrders, creator.paidLines))]
  // The number the cash-out itself checks: earned, less what was reversed, less what was already cashed out.
  const cashable = await getCashableItc(userId, Number(wallet?.itc_balance) || 0)

  return {
    ...summarize(rows),
    sales: rows
      .sort((a, b) => b.date.localeCompare(a.date))
      .map(({ orderId: _orderId, lines: _lines, ...sale }): VendorSale => (NOT_COUNTED.includes(sale.status) ? { ...sale, keptCents: null } : sale)),
    cashouts: [
      ...cashouts.map(c => ({ id: c.id as string, date: c.created_at as string, amountCents: cents(c.net_amount_usd), status: c.status as string })),
      ...requests.map(r => ({ id: r.id as string, date: r.created_at as string, amountCents: cents(r.amount_usd), status: r.status as string })),
    ].sort((a, b) => b.date.localeCompare(a.date)),
    wallet: { availableCents: Math.round(cashable * ITC_TO_USD_RATE * 100), cashoutReady: !!connect?.payouts_enabled },
    stores: stores as Array<{ id: string; slug: string; name: string; status: string; fee_percent: number; stripe_account_id: string | null }>,
  }
}
