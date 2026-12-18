// What one person's kiosks sold. Behind /admin/kiosk-analytics and /admin/kiosks, which showed two made-up kiosks and orders
// from a "John Doe" until 2026-12-17 (task 8f3d1131). Read only.
//
// The live kiosks table is id, name, location, user_id, is_active, created_at, updated_at. It has no totals and no rates, so
// every figure is added up from the orders a kiosk rang up (routes/kiosk.ts: source 'kiosk', metadata.kioskId).
import { supabase } from '../lib/supabase.js'

/** Money taken and not given back. A kiosk order reads 'completed' once it is paid. */
const PAID = ['completed', 'paid', 'partially_refunded']
const PAGE = 1000

const cents = (usd: unknown) => Math.round((Number(usd) || 0) * 100)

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

export async function loadKioskReport(userId: string, everyKiosk: boolean) {
  const kiosks = await readAll(() => {
    const query = supabase.from('kiosks').select('id, name, location, user_id, is_active, created_at').order('id')
    return everyKiosk ? query : query.eq('user_id', userId)
  })
  const orders = await readByIds(kiosks.map(k => k.id), ids =>
    supabase.from('orders').select('id, order_number, total, payment_method, customer_name, created_at, metadata')
      .eq('source', 'kiosk').in('payment_status', PAID).in('metadata->>kioskId', ids).order('id'))
  const items = await readByIds(orders.map(o => o.id), ids =>
    supabase.from('order_items').select('id, order_id, product_id, product_name, quantity, subtotal').in('order_id', ids).order('id'))

  return {
    kiosks: kiosks.map(k => ({
      id: k.id as string, name: k.name as string, location: (k.location || '') as string, vendorId: (k.user_id || '') as string,
      isActive: !!k.is_active, createdAt: k.created_at as string,
    })),
    sales: orders
      .map(o => ({
        id: o.id as string,
        orderNumber: o.order_number as string,
        kioskId: o.metadata.kioskId as string,
        date: (o.metadata.completedAt || o.created_at) as string,
        totalCents: cents(o.total),
        paymentMethod: (o.payment_method || 'unknown') as string,
        customerName: (o.customer_name || null) as string | null,
        items: items.filter(i => i.order_id === o.id).map(i => ({
          productId: (i.product_id || null) as string | null, name: i.product_name as string,
          quantity: Number(i.quantity) || 0, cents: cents(i.subtotal),
        })),
        // Worked out when the sale was rung up (routes/kiosk.ts).
        split: {
          vendorCents: cents(o.metadata.commission?.vendorAmount),
          platformCents: cents(o.metadata.commission?.platformFee),
          partnerCents: cents(o.metadata.commission?.partnerCommission),
        },
      }))
      .sort((a, b) => b.date.localeCompare(a.date)),
  }
}
