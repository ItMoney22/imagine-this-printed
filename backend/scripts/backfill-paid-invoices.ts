/**
 * Backfill founder_invoices rows that Stripe shows paid but the database still has
 * open (task 1af37caf). Stripe is the only authority: a row is written only when
 * Stripe reports status 'paid', and paid_at is Stripe's own time.
 *
 * Dry run by default, prints what it would do and writes nothing:
 *   npx tsx --env-file=<env with ITP's keys> backend/scripts/backfill-paid-invoices.ts
 * Write:
 *   ... backend/scripts/backfill-paid-invoices.ts --apply
 *
 * Sends no alert and no email, and credits no ITC. A founder invoice is reported and
 * skipped, because its earnings are owed through the webhook path, not a status flip.
 */
import { createClient } from '@supabase/supabase-js'
import Stripe from 'stripe'

const apply = process.argv.includes('--apply')
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY } = process.env
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !STRIPE_SECRET_KEY) {
  console.error('Needs SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and STRIPE_SECRET_KEY for ITP.')
  process.exit(1)
}

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const stripe = new Stripe(STRIPE_SECRET_KEY, { apiVersion: '2025-02-24.acacia' })

const { data: rows, error } = await db
  .from('founder_invoices')
  .select('id, stripe_invoice_id, invoice_type, status, subtotal_cents, client_name')
  .in('status', ['sent', 'overdue'])
if (error) throw error

console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${rows?.length ?? 0} open row(s) to check against Stripe`)

for (const row of rows ?? []) {
  const tag = `${row.id.slice(0, 8)} ${row.client_name ?? ''} $${(row.subtotal_cents / 100).toFixed(2)}`
  if (!row.stripe_invoice_id) {
    console.log(`SKIP  ${tag}: no Stripe invoice id`)
    continue
  }
  const invoice = await stripe.invoices.retrieve(row.stripe_invoice_id)
  const paidAtSeconds = invoice.status_transitions?.paid_at
  if (invoice.status !== 'paid' || !paidAtSeconds) {
    console.log(`LEAVE ${tag}: Stripe says ${invoice.status}`)
    continue
  }
  if (row.invoice_type !== 'admin') {
    console.log(`SKIP  ${tag}: ${row.invoice_type} invoice, paid in Stripe, needs its ITC credit looked at by hand`)
    continue
  }

  const paidAt = new Date(paidAtSeconds * 1000).toISOString()
  if (!apply) {
    console.log(`WOULD ${tag}: ${invoice.number} paid at ${paidAt}`)
    continue
  }

  // Guarded on the status just read, so a webhook landing in between is never overwritten.
  const { data: written, error: writeError } = await db
    .from('founder_invoices')
    .update({ status: 'paid', paid_at: paidAt })
    .eq('id', row.id)
    .eq('status', row.status)
    .select('id, status, paid_at')
  if (writeError) throw writeError
  console.log(written?.length ? `PAID  ${tag}: ${invoice.number} paid_at ${written[0].paid_at}` : `RACED ${tag}: row moved, left alone`)
}

const { data: after, error: readError } = await db.from('founder_invoices').select('status')
if (readError) throw readError
const counts: Record<string, number> = {}
for (const r of after ?? []) counts[r.status] = (counts[r.status] ?? 0) + 1
console.log('Read back, rows by status:', JSON.stringify(counts))
