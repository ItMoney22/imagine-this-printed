import { apiFetch } from '../lib/api'
import type { FounderInvoice } from '../types'

/**
 * The signed-in person's own invoices. Throws when they can't be read: never zeros for a failure.
 * The server gives a founder only their own rows and an admin everybody's, so the filter is for an admin: this page is
 * about the person looking at it, and an admin invoice has no founder.
 */
export async function loadFounderInvoices(userId: string): Promise<FounderInvoice[]> {
  const { invoices } = (await apiFetch('/api/invoices')) as { invoices: FounderInvoice[] }
  return invoices.filter(invoice => invoice.founder_id === userId)
}

/** A founder's share of the invoices clients paid this month. */
export function earnedThisMonthCents(invoices: FounderInvoice[], now: Date = new Date()): number {
  return invoices
    .filter(({ status, paid_at }) => {
      const paid = new Date(paid_at || 0)
      return status === 'paid' && paid.getFullYear() === now.getFullYear() && paid.getMonth() === now.getMonth()
    })
    .reduce((sum, invoice) => sum + invoice.founder_earnings_cents, 0)
}
