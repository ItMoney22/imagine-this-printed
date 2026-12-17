import React, { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { CalendarDays, CircleDollarSign, Clock, Receipt } from 'lucide-react'
import { useAuth } from '../context/SupabaseAuthContext'
import { Card, EmptyCard, Figure, ReadFailed, Reading, ReportPage, SELECT, formatCents, shortDate } from '../components/ReportCards'
import { earnedThisMonthCents, loadFounderInvoices } from '../utils/founder-earnings'
import { DEAD_STATUSES, FOUNDER_PERCENTAGE, buildInvoiceStats } from '../../backend/services/invoice-stats'
import type { FounderInvoice } from '../types'

// Every number here is added up from the signed-in founder's own invoices. It was a fixed list until 2026-12-17
// (task 8f3d1131), so a read that fails shows an error, never a number.

const STATUS: Record<FounderInvoice['status'], { label: string; style: string }> = {
  paid: { label: 'Paid', style: 'bg-green-100 text-green-800' },
  sent: { label: 'Waiting on client', style: 'bg-yellow-100 text-yellow-800' },
  overdue: { label: 'Overdue', style: 'bg-red-100 text-red-800' },
  draft: { label: 'Not sent yet', style: 'bg-gray-100 text-gray-700' },
  void: { label: 'Cancelled', style: 'bg-gray-100 text-gray-700' },
  uncollectible: { label: 'Written off', style: 'bg-gray-100 text-gray-700' },
}

const FounderEarningsPage: React.FC = () => {
  const { user } = useAuth()
  const [invoices, setInvoices] = useState<FounderInvoice[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [filter, setFilter] = useState<'all' | FounderInvoice['status']>('all')

  const userId = user?.id
  const allowed = user?.role === 'founder' || user?.role === 'admin'

  const loadData = useCallback(async () => {
    if (!userId) return
    setInvoices(null)
    setFailed(false)
    try {
      setInvoices(await loadFounderInvoices(userId))
    } catch (error) {
      console.error('Error loading founder earnings:', error)
      setFailed(true)
    }
  }, [userId])

  useEffect(() => {
    if (allowed) loadData()
  }, [allowed, loadData])

  if (!allowed) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="bg-red-50 border border-red-200 rounded-md p-4">
          <p className="text-red-800">Access denied. Founder access required.</p>
        </div>
      </div>
    )
  }

  const page = (children: React.ReactNode) => (
    <ReportPage title="Founder Earnings" about={`Your ${FOUNDER_PERCENTAGE}% of every invoice your clients pay`}>{children}</ReportPage>
  )
  if (failed) return page(<ReadFailed message="Your earnings did not load. Nothing about your money has changed." onRetry={loadData} />)
  if (!invoices) return page(<Reading what="Adding up your invoices" />)

  const stats = buildInvoiceStats(invoices)
  const waiting = stats.sent + stats.overdue
  const shown = invoices.filter(invoice => filter === 'all' || invoice.status === filter)
  const count = (n: number, none: string) => (n === 0 ? none : `From ${n} invoice${n === 1 ? '' : 's'}`)

  return page(
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <Figure label="You earned" value={formatCents(stats.total_earnings_cents)} note={count(stats.paid, 'No paid invoices yet')} icon={CircleDollarSign} />
        <Figure label="This month" value={formatCents(earnedThisMonthCents(invoices))} note="Your share, paid this month" icon={CalendarDays} />
        <Figure label="On its way" value={formatCents(stats.pending_earnings_cents)} note={count(waiting, 'Nothing waiting on a client')} icon={Clock} />
        <Figure label="Clients paid" value={formatCents(stats.total_collected_cents)} note={`Before your ${FOUNDER_PERCENTAGE}%`} icon={Receipt} />
      </div>

      {invoices.length === 0 ? (
        <EmptyCard title="No invoices yet">
          <p className="text-muted max-w-md mx-auto mb-6">
            {user?.role === 'admin'
              ? 'This page shows a founder their own share. The shop\'s invoices have no founder share, so they stay in Shop Admin.'
              : `Send a client an invoice. When they pay it, ${FOUNDER_PERCENTAGE}% is yours and it shows up here.`}
          </p>
          {user?.role === 'admin'
            ? <Link to="/admin?tab=invoices" className="btn-primary">See the shop's invoices</Link>
            : <Link to="/founder/dashboard" className="btn-primary">Create an invoice</Link>}
        </EmptyCard>
      ) : (
        <div className="bg-card rounded-lg shadow overflow-hidden">
          <div className="flex items-center justify-between gap-4 border-b border-border px-4 sm:px-6 py-3">
            <h2 className="text-lg font-medium text-text">Your invoices</h2>
            <select aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} className={SELECT}>
              <option value="all">All ({invoices.length})</option>
              {(Object.keys(STATUS) as FounderInvoice['status'][]).map(status => {
                const n = invoices.filter(invoice => invoice.status === status).length
                return n > 0 && <option key={status} value={status}>{STATUS[status].label} ({n})</option>
              })}
            </select>
          </div>
          <table className="w-full">
            <thead>
              <tr className="text-left text-xs font-medium text-muted uppercase tracking-wider">
                <th className="px-4 sm:px-6 py-3">Client</th>
                <th className="hidden md:table-cell px-6 py-3">Date</th>
                <th className="hidden md:table-cell px-6 py-3 text-right">Invoice</th>
                <th className="px-4 sm:px-6 py-3 text-right">Your share</th>
                <th className="hidden md:table-cell px-6 py-3">Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(invoice => {
                const { label, style } = STATUS[invoice.status]
                const badge = <span className={`inline-flex whitespace-nowrap px-2 py-1 text-xs font-semibold rounded-full ${style}`}>{label}</span>
                const date = shortDate(invoice.paid_at || invoice.sent_at || invoice.created_at)
                return (
                  <tr key={invoice.id} className="border-t border-border align-top text-sm text-text">
                    <td className="px-4 sm:px-6 py-4">
                      <p className="font-medium break-words">{invoice.client_name || invoice.client_email}</p>
                      <p className="text-xs text-muted md:hidden">{formatCents(invoice.subtotal_cents)} invoice, {date}</p>
                    </td>
                    <td className="hidden md:table-cell px-6 py-4 whitespace-nowrap text-muted">{date}</td>
                    <td className="hidden md:table-cell px-6 py-4 text-right tabular-nums">{formatCents(invoice.subtotal_cents)}</td>
                    <td className="px-4 sm:px-6 py-4 text-right">
                      <p className="font-medium tabular-nums">{formatCents(DEAD_STATUSES.includes(invoice.status) ? 0 : invoice.founder_earnings_cents)}</p>
                      <div className="mt-1 md:hidden">{badge}</div>
                    </td>
                    <td className="hidden md:table-cell px-6 py-4">{badge}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <Card title="How you get paid">
        <p className="text-muted mb-4">When a client pays an invoice, your share goes into your Wallet. You can cash it out from there.</p>
        <Link to="/wallet" className="btn-secondary">Open my Wallet</Link>
      </Card>
    </div>
  )
}

export default FounderEarningsPage
