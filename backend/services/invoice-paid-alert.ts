// "An invoice was paid": who paid, how much, what for (task 1af37caf).
//
// David 2026-11-07: "we got a invoice paid from someone on ITP i got no indication".
// A paid order already reaches the team on the admin bell and the team email, so a
// paid invoice uses those two. Neither is addressed to David himself, so it also goes
// to him by email through davidtrinidad.com's household notify. Becky's order ping is
// left out: it tells Christina there is a job to make, and an invoice is not an order row.
//
// Every channel is tried once and swallows its own failure. By the time this runs
// the money is in and the row is claimed, so nothing here may fail the delivery.
import type Stripe from 'stripe'
import type { Logger } from 'pino'
import { supabase } from '../lib/supabase.js'
import { sendInvoicePaidTeamEmail } from '../utils/email.js'

/** The founder_invoices columns the alert reads. */
export interface PaidInvoiceRow {
  id: string
  client_name?: string | null
  client_email?: string | null
  subtotal_cents?: number | null
  line_items?: Array<{ description?: string | null }> | null
  memo?: string | null
}

export interface PaidInvoiceSummary {
  payer: string
  /** Dollars Stripe says were paid. */
  amount: number
  description: string
  invoiceNumber: string
}

export function summarizePaidInvoice(row: PaidInvoiceRow, invoice: Stripe.Invoice): PaidInvoiceSummary {
  const lines = (row.line_items ?? [])
    .map(item => String(item?.description ?? '').trim())
    .filter(Boolean)
  const stripeLines = (invoice.lines?.data ?? [])
    .map(line => String(line?.description ?? '').trim())
    .filter(Boolean)

  return {
    payer: row.client_name || invoice.customer_name || row.client_email || invoice.customer_email || 'A client',
    amount: (invoice.amount_paid || Number(row.subtotal_cents) || 0) / 100,
    description: lines.join(', ') || row.memo || stripeLines.join(', ') || invoice.description || 'no description on the invoice',
    invoiceNumber: invoice.number || row.id.slice(0, 8).toUpperCase(),
  }
}

export async function notifyInvoicePaid(row: PaidInvoiceRow, invoice: Stripe.Invoice, log?: Logger): Promise<void> {
  let summary: PaidInvoiceSummary
  try {
    summary = summarizePaidInvoice(row, invoice)
  } catch (err: any) {
    log?.error({ err, invoiceId: invoice.id }, '[invoice-paid-alert] could not read the invoice')
    return
  }

  const money = `$${summary.amount.toFixed(2)}`
  const title = `Invoice ${summary.invoiceNumber} paid: ${money}`
  const line = `${summary.payer} paid ${money} for ${summary.description}.`

  try {
    // 'new_order' is the money-in type the bell's CHECK already allows, so this needs no migration.
    const { error } = await supabase.from('admin_notifications').insert({ type: 'new_order', title, message: line })
    if (error) log?.error({ err: error, invoiceId: invoice.id }, '[invoice-paid-alert] bell insert failed')
  } catch (err: any) {
    log?.error({ err, invoiceId: invoice.id }, '[invoice-paid-alert] bell insert threw')
  }

  try {
    await sendInvoicePaidTeamEmail(summary)
  } catch (err: any) {
    log?.error({ err, invoiceId: invoice.id }, '[invoice-paid-alert] team email failed')
  }

  try {
    const secret = process.env.WATCHTOWER_INTERNAL_SECRET
    if (!secret) {
      log?.error({ invoiceId: invoice.id }, '[invoice-paid-alert] WATCHTOWER_INTERNAL_SECRET not set, David not told directly')
      return
    }
    const base = (process.env.WATCHTOWER_URL || 'https://davidtrinidad.com').replace(/\/$/, '')
    const res = await fetch(`${base}/api/notify/household`, {
      method: 'POST',
      headers: { 'x-internal-secret': secret, 'Content-Type': 'application/json' },
      // Email is named because the route's default list is Telegram, Discord and SMS, none
      // of them on in production: left out, it answers 200 and sends nothing (2026-11-07).
      body: JSON.stringify({ to: 'david', subject: title, body: `ITP: ${line}`, urgency: 'normal', event: 'itp.invoice_paid', channels: ['email'] }),
      signal: AbortSignal.timeout(5000),
    })
    // A 200 only means the route ran. Delivery is in the per-channel results.
    const reply = (await res.json().catch(() => null)) as { results?: Array<{ sent?: boolean; reason?: string }> } | null
    if (!res.ok || !reply?.results?.some(result => result.sent)) {
      log?.error({ status: res.status, results: reply?.results, invoiceId: invoice.id }, '[invoice-paid-alert] David was not reached')
    }
  } catch (err: any) {
    log?.error({ err, invoiceId: invoice.id }, '[invoice-paid-alert] household notify failed')
  }
}
