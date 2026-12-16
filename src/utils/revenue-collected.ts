/**
 * Revenue Collected on the admin dashboard: paid orders plus paid invoices, each
 * dollar once (task 1af37caf). An invoice is money in that never touches `orders`,
 * so summing orders alone missed it.
 *
 * An invoice can carry an order_id. When that order is already counted as paid the
 * order is the record and the invoice adds nothing. When the order is unpaid or
 * reversed it is not in `paidOrders`, so the invoice is what carries the money.
 */
export interface RevenueOrder {
  id: string
  total: number | string | null
}

export interface RevenueInvoice {
  status: string
  subtotal_cents: number | null
  order_id: string | null
}

export function revenueCollected(
  paidOrders: RevenueOrder[],
  invoices: RevenueInvoice[] | null | undefined
): { total: number; paidInvoices: number } {
  const counted = new Set(paidOrders.map(order => order.id))
  const invoicesToAdd = (invoices ?? []).filter(
    invoice => invoice.status === 'paid' && !(invoice.order_id && counted.has(invoice.order_id))
  )

  const orderDollars = paidOrders.reduce((sum, order) => sum + (Number(order.total) || 0), 0)
  const invoiceCents = invoicesToAdd.reduce((sum, invoice) => sum + (Number(invoice.subtotal_cents) || 0), 0)

  return { total: orderDollars + invoiceCents / 100, paidInvoices: invoicesToAdd.length }
}
