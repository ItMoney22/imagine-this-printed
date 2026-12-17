import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Building2, CheckCircle2, Mail, Phone, X } from 'lucide-react'
import api from '../lib/api'
import { wholesalePricingCalculator } from '../utils/wholesale-pricing'

// Admin > People > Wholesale: every shop that applied, with Approve and Decline
// (task 5f977c5a). The server checks everything again: backend/routes/wholesale.ts.

type Status = 'pending' | 'approved' | 'rejected'

interface Application {
  id: string
  company_name: string
  business_type: string
  tax_id: string | null
  contact_first_name: string | null
  contact_last_name: string | null
  contact_email: string
  contact_phone: string | null
  message: string | null
  status: Status
  reviewed_at: string | null
  rejection_reason: string | null
  created_at: string
  account?: { role: string; tier: string | null; creditLimit: number; paymentTerms: number | null }
  canApprove: boolean
}

const VIEWS: { value: Status; label: string; empty: string }[] = [
  { value: 'pending', label: 'Waiting', empty: 'Nobody is waiting. When a shop applies, it shows up here and you get an email.' },
  { value: 'approved', label: 'Approved', empty: 'No wholesale buyers yet. Approve a shop and it moves here.' },
  { value: 'rejected', label: 'Declined', empty: 'You have not declined anyone.' },
]

const TIERS = wholesalePricingCalculator.getAllTiers().map(t => ({
  id: t.id,
  name: t.id.charAt(0).toUpperCase() + t.id.slice(1),
  percent: Math.round(t.discountPercentage * 100),
}))
const tierText = (id: string | null | undefined) => {
  const tier = TIERS.find(t => t.id === id)
  return tier ? `${tier.name}, ${tier.percent}% off` : 'No tier'
}

const TERMS = [0, 15, 30, 45, 60]
const termsText = (days: number | null | undefined) => (days ? `${days} days` : 'Due at checkout')

const dollars = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

export default function AdminWholesaleApplications() {
  const [view, setView] = useState<Status>('pending')
  const [applications, setApplications] = useState<Application[] | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [done, setDone] = useState<{ text: string; emailed: boolean; email: string } | null>(null)

  const load = useCallback(async (status: Status) => {
    setApplications(null)
    setLoadError(false)
    try {
      const { data } = await api.get('/api/wholesale/admin/applications', { params: { status } })
      setApplications(data.applications)
    } catch (error) {
      console.error('Failed to load wholesale applications:', error)
      setLoadError(true)
    }
  }, [])
  useEffect(() => { load(view) }, [view, load])

  const answered = (app: Application, text: string, emailed: boolean) => {
    setApplications(list => (list || []).filter(a => a.id !== app.id))
    setDone({ text, emailed, email: app.contact_email })
  }

  return (
    <section className="space-y-5">
      <div>
        <h2 className="text-xl font-display font-bold text-text">Shops asking for wholesale prices</h2>
        <p className="text-sm text-text-secondary">You choose their tier, credit limit and payment terms. They get an email either way.</p>
      </div>

      <div role="group" aria-label="Show" className="inline-flex rounded-xl border border-border bg-card p-1">
        {VIEWS.map(v => (
          <button
            key={v.value}
            type="button"
            aria-pressed={view === v.value}
            onClick={() => { setDone(null); setView(v.value) }}
            className={`min-h-[44px] rounded-lg px-4 text-sm font-medium transition-colors ${view === v.value ? 'bg-primary text-white' : 'text-text-secondary hover:bg-primary/10'}`}
          >
            {v.label}
          </button>
        ))}
      </div>

      {done && (
        <div role="status" className="flex items-start gap-3 rounded-2xl border border-border bg-card p-4 shadow-soft">
          {done.emailed
            ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" aria-hidden="true" />
            : <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" aria-hidden="true" />}
          <p className="flex-1 text-sm text-text">
            <strong>{done.text}</strong>{' '}
            {done.emailed
              ? `We emailed ${done.email}.`
              : <>The email did not go out. Write to <a className="font-medium text-primary underline" href={`mailto:${done.email}`}>{done.email}</a> yourself.</>}
          </p>
          <button type="button" aria-label="Close" onClick={() => setDone(null)} className="-m-2 p-2 text-muted hover:text-text">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      )}

      {loadError ? (
        <div role="alert" className="rounded-2xl border border-border bg-card p-6">
          <p className="mb-4 text-text">The applications did not load.</p>
          <button type="button" onClick={() => load(view)} className="btn-primary !px-6 !py-3">Try again</button>
        </div>
      ) : applications === null ? (
        <div aria-label="Loading applications" className="space-y-4">
          {[0, 1].map(i => <div key={i} className="h-40 animate-pulse rounded-2xl border border-border bg-card" />)}
        </div>
      ) : applications.length === 0 ? (
        <div className="rounded-2xl border border-border bg-card px-6 py-12 text-center">
          <Building2 className="mx-auto mb-3 h-10 w-10 text-primary" strokeWidth={1.75} aria-hidden="true" />
          <p className="mx-auto max-w-sm text-text-secondary">{VIEWS.find(v => v.value === view)!.empty}</p>
        </div>
      ) : (
        <ul className="space-y-4">
          {applications.map(app => <ApplicationCard key={app.id} app={app} onAnswered={answered} />)}
        </ul>
      )}
    </section>
  )
}

function ApplicationCard({ app, onAnswered }: {
  app: Application
  onAnswered: (app: Application, text: string, emailed: boolean) => void
}) {
  const [open, setOpen] = useState<'approve' | 'decline' | null>(null)
  const [tier, setTier] = useState('')
  const [credit, setCredit] = useState('0')
  const [terms, setTerms] = useState(0)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const contact = [app.contact_first_name, app.contact_last_name].filter(Boolean).join(' ')
  // An empty box is not zero: the admin has to type the number.
  const creditLimit = /^\d+(\.\d{1,2})?$/.test(credit.trim()) ? Number(credit) : null

  const show = (panel: 'approve' | 'decline') => { setError(null); setOpen(open === panel ? null : panel) }

  const send = async (path: 'approve' | 'decline', body: unknown, text: string) => {
    setBusy(true)
    setError(null)
    try {
      const { data } = await api.post(`/api/wholesale/admin/applications/${app.id}/${path}`, body)
      onAnswered(app, text, data.emailed)
    } catch (err: any) {
      setError(err.message || 'That did not go through. Please try again.')
      setBusy(false)
    }
  }

  const approve = (event: React.FormEvent) => {
    event.preventDefault()
    if (!tier) return setError('Pick a tier.')
    if (creditLimit === null) return setError('Type a credit limit in dollars. Use 0 for no credit.')
    send('approve', { tier, creditLimit, paymentTerms: terms }, `${app.company_name} is a wholesale buyer now.`)
  }
  const decline = (event: React.FormEvent) => {
    event.preventDefault()
    if (!reason.trim()) return setError('Type a reason. They will read it.')
    send('decline', { reason }, `${app.company_name} was declined.`)
  }

  const field = (name: string) => `${name}-${app.id}`

  return (
    <li className="rounded-2xl border border-border bg-card p-5 shadow-soft sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h3 className="break-words text-lg font-display font-bold text-text">{app.company_name}</h3>
          <p className="text-sm text-text-secondary">
            <span className="capitalize">{app.business_type}</span>, applied {day(app.created_at)}
          </p>
        </div>
        {app.status === 'approved' && app.account && (
          <p className="text-sm text-text-secondary sm:text-right">
            <strong className="block text-text">{tierText(app.account.tier)}</strong>
            {app.account.creditLimit > 0 ? `${dollars(app.account.creditLimit)} credit, ${termsText(app.account.paymentTerms)}` : 'No credit'}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-col gap-x-6 gap-y-1 text-sm text-text-secondary sm:flex-row sm:flex-wrap">
        {contact && <span className="text-text">{contact}</span>}
        <a href={`mailto:${app.contact_email}`} className="inline-flex min-w-0 items-center gap-1.5 text-primary hover:underline">
          <Mail className="h-4 w-4 shrink-0" aria-hidden="true" /> <span className="break-all">{app.contact_email}</span>
        </a>
        {app.contact_phone && (
          <a href={`tel:${app.contact_phone}`} className="inline-flex items-center gap-1.5 text-primary hover:underline">
            <Phone className="h-4 w-4 shrink-0" aria-hidden="true" /> {app.contact_phone}
          </a>
        )}
        <span>{app.tax_id ? `Tax ID ${app.tax_id}` : 'No tax ID given'}</span>
      </div>
      {app.message && <p className="mt-3 whitespace-pre-wrap rounded-xl bg-bg p-3 text-sm text-text">{app.message}</p>}
      {app.status === 'rejected' && app.rejection_reason && (
        <p className="mt-3 rounded-xl bg-bg p-3 text-sm text-text"><strong>You told them:</strong> {app.rejection_reason}</p>
      )}

      {app.status === 'pending' && (
        <>
          {!app.canApprove && (
            <p className="mt-4 flex items-start gap-2 text-sm text-text">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
              {app.account
                ? `This account is ${/^[aeiou]/.test(app.account.role) ? 'an' : 'a'} ${app.account.role.replace('_', ' ')}. Approving would take that access away, so ask them to apply from a separate account.`
                : 'The account behind this application no longer exists.'}
            </p>
          )}
          <div className="mt-4 flex gap-3">
            <button
              type="button" onClick={() => show('approve')} disabled={busy || !app.canApprove} aria-expanded={open === 'approve'}
              className="min-h-[44px] flex-1 rounded-xl bg-primary px-5 text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40 sm:flex-none"
            >
              Approve
            </button>
            <button
              type="button" onClick={() => show('decline')} disabled={busy} aria-expanded={open === 'decline'}
              className="min-h-[44px] flex-1 rounded-xl border border-border px-5 text-sm font-semibold text-text transition-colors hover:bg-bg disabled:opacity-40 sm:flex-none"
            >
              Decline
            </button>
          </div>
        </>
      )}

      {open === 'approve' && (
        <form onSubmit={approve} onChange={() => setError(null)} noValidate className="mt-4 rounded-xl bg-bg p-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor={field('tier')} className="mb-1.5 block text-sm font-medium text-text">Tier</label>
              <select id={field('tier')} value={tier} onChange={e => setTier(e.target.value)} className="form-select w-full">
                <option value="">Pick a tier</option>
                {TIERS.map(t => <option key={t.id} value={t.id}>{t.name}, {t.percent}% off</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={field('credit')} className="mb-1.5 block text-sm font-medium text-text">Credit limit ($)</label>
              <input id={field('credit')} inputMode="decimal" value={credit} onChange={e => setCredit(e.target.value)} className="form-input w-full" />
            </div>
            <div>
              <label htmlFor={field('terms')} className="mb-1.5 block text-sm font-medium text-text">Payment terms</label>
              <select id={field('terms')} value={terms} onChange={e => setTerms(Number(e.target.value))} className="form-select w-full">
                {TERMS.map(d => <option key={d} value={d}>{termsText(d)}</option>)}
              </select>
            </div>
          </div>
          <p className="mt-3 text-sm text-text-secondary">
            The tier comes off their cart at checkout. Credit and terms are only written down for now: checkout still takes full payment.
          </p>
          <Submit busy={busy} error={error} label="Approve and email them" busyLabel="Approving" onCancel={() => setOpen(null)} />
        </form>
      )}

      {open === 'decline' && (
        <form onSubmit={decline} onChange={() => setError(null)} noValidate className="mt-4 rounded-xl bg-bg p-4">
          <label htmlFor={field('reason')} className="mb-1.5 block text-sm font-medium text-text">Why not? They will read this.</label>
          <textarea
            id={field('reason')} rows={3} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)}
            placeholder="We need your business address before we can set you up."
            className="form-input w-full"
          />
          <Submit busy={busy} error={error} label="Decline and email them" busyLabel="Declining" onCancel={() => setOpen(null)} />
        </form>
      )}
    </li>
  )
}

function Submit({ busy, error, label, busyLabel, onCancel }: {
  busy: boolean; error: string | null; label: string; busyLabel: string; onCancel: () => void
}) {
  return (
    <>
      {error && <p role="alert" className="mt-3 text-sm font-medium text-red-600">{error}</p>}
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        <button
          type="submit" disabled={busy}
          className="min-h-[44px] rounded-xl bg-primary px-5 text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {busy ? `${busyLabel}…` : label}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className="min-h-[44px] rounded-xl px-5 text-sm font-medium text-text-secondary hover:text-text">
          Cancel
        </button>
      </div>
    </>
  )
}
