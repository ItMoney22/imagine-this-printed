import React, { useCallback, useEffect, useState } from 'react'
import { CircleDollarSign, Receipt, ShoppingBag, Store } from 'lucide-react'
import { useAuth } from '../context/SupabaseAuthContext'
import { Card, EmptyCard, Figure, ReadFailed, Reading, ReportPage, SELECT, formatCents } from '../components/ReportCards'
import { kioskService, summarizeKioskSales } from '../utils/kiosk-service'
import type { KioskReport } from '../types'

// Every number here is added up from the signed-in person's own kiosk orders (GET /api/kiosk/report). It was a fixed list
// until 2026-12-17 (task 8f3d1131), so a read that fails shows an error, never a number. No menu links here: there is no
// kiosk yet (card 31ecb7b9).

const DAY = 24 * 60 * 60 * 1000
const PERIODS = [
  { id: 'all', label: 'All time', days: Infinity },
  { id: 'day', label: 'Last 24 hours', days: 1 },
  { id: 'week', label: 'Last 7 days', days: 7 },
  { id: 'month', label: 'Last 30 days', days: 30 },
  { id: 'quarter', label: 'Last 90 days', days: 90 },
]
const PAYMENT: Record<string, string> = { card: 'Card', cash: 'Cash', itc_wallet: 'ITC Wallet' }

const orderCount = (n: number) => `${n} order${n === 1 ? '' : 's'}`
const hourName = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`
const saleTime = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })

const Row: React.FC<{ name: string; note?: string; cents: number }> = ({ name, note, cents }) => (
  <li className="flex justify-between gap-4 py-3 text-sm">
    <span className="min-w-0">
      <span className="block text-text break-words">{name}</span>
      {note && <span className="block text-xs text-muted">{note}</span>}
    </span>
    <span className="shrink-0 font-medium text-text tabular-nums">{formatCents(cents)}</span>
  </li>
)

const KioskAnalyticsPage: React.FC = () => {
  const { user } = useAuth()
  const [report, setReport] = useState<KioskReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [kioskId, setKioskId] = useState('all')
  const [period, setPeriod] = useState('all')

  const userId = user?.id
  const allowed = user?.role === 'admin' || user?.role === 'founder' || user?.role === 'vendor'

  const loadData = useCallback(async () => {
    if (!userId) return
    setReport(null)
    setFailed(false)
    try {
      setReport(await kioskService.getReport())
    } catch (error) {
      console.error('Error loading kiosk sales:', error)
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
          <p className="text-red-800">Access denied. Admin, Founder, or Vendor access required.</p>
        </div>
      </div>
    )
  }

  const page = (children: React.ReactNode) => <ReportPage title="Kiosk Analytics" about="What your kiosks sold">{children}</ReportPage>
  if (failed) return page(<ReadFailed message="Your kiosk sales did not load. Nothing about your sales has changed." onRetry={loadData} />)
  if (!report) return page(<Reading what="Adding up your kiosk sales" />)
  if (report.kiosks.length === 0) {
    return page(
      <EmptyCard title="No kiosks yet">
        <p className="text-muted max-w-md mx-auto">When a kiosk is set up for you, what it sells shows up here.</p>
      </EmptyCard>,
    )
  }

  const since = Date.now() - (PERIODS.find(p => p.id === period)?.days ?? Infinity) * DAY
  const sales = report.sales.filter(sale => (kioskId === 'all' || sale.kioskId === kioskId) && new Date(sale.date).getTime() >= since)
  const totals = summarizeKioskSales(sales)
  const kioskName = (id: string) => report.kiosks.find(kiosk => kiosk.id === id)?.name
  const busiest = Math.max(1, ...totals.byHour.map(hour => hour.cents))

  return page(
    <div className="space-y-6">
      <div className="bg-card rounded-lg shadow p-4 grid grid-cols-2 gap-4 sm:flex">
        <label className="min-w-0 text-sm font-medium text-text">
          <span className="mb-1 block">Kiosk</span>
          <select value={kioskId} onChange={(e) => setKioskId(e.target.value)} className={`${SELECT} w-full`}>
            <option value="all">All kiosks</option>
            {report.kiosks.map(kiosk => <option key={kiosk.id} value={kiosk.id}>{kiosk.name}</option>)}
          </select>
        </label>
        <label className="min-w-0 text-sm font-medium text-text">
          <span className="mb-1 block">Period</span>
          <select value={period} onChange={(e) => setPeriod(e.target.value)} className={`${SELECT} w-full`}>
            {PERIODS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
        <Figure label="Total sales" value={formatCents(totals.totalCents)} icon={CircleDollarSign} />
        <Figure label="Orders" value={String(totals.orders)} icon={ShoppingBag} />
        <Figure label="Average order" value={formatCents(totals.averageCents)} icon={Receipt} />
        <Figure label="Kiosks turned on" value={String(report.kiosks.filter(kiosk => kiosk.isActive).length)} icon={Store} />
      </div>

      {sales.length === 0 ? (
        <EmptyCard title="No sales here yet">
          <p className="text-muted max-w-md mx-auto">
            {report.sales.length === 0 ? 'When a kiosk order is paid, it shows up here.' : 'Nothing sold for this kiosk and period. Try All kiosks and All time.'}
          </p>
        </EmptyCard>
      ) : (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <Card title="How people paid">
              <ul className="divide-y divide-border">
                {totals.byPayment.map(({ key, orders, cents }) => <Row key={key} name={PAYMENT[key] ?? key} note={orderCount(orders)} cents={cents} />)}
              </ul>
            </Card>

            <Card title="Sales by hour">
              <ul className="space-y-3">
                {totals.byHour.map(({ key, orders, cents }) => (
                  <li key={key} className="flex items-center gap-3 text-sm">
                    <span className="w-14 shrink-0 text-muted">{hourName(key)}</span>
                    <span className="h-2 min-w-0 flex-1 rounded-full bg-border">
                      <span className="block h-2 rounded-full bg-primary" style={{ width: `${(cents / busiest) * 100}%` }} />
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block font-medium text-text tabular-nums">{formatCents(cents)}</span>
                      <span className="block text-xs text-muted">{orderCount(orders)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>

            <Card title="Top products">
              <ul className="divide-y divide-border">
                {totals.topProducts.slice(0, 5).map(({ key, name, quantity, cents }) => <Row key={key} name={name} note={`${quantity} sold`} cents={cents} />)}
              </ul>
            </Card>

            <Card title="How the sales split">
              <p className="text-sm text-muted">Worked out when each sale was rung up.</p>
              <ul className="divide-y divide-border">
                <Row name="Vendor share" cents={totals.split.vendorCents} />
                <Row name="Platform fee" cents={totals.split.platformCents} />
                <Row name="Location partner share" cents={totals.split.partnerCents} />
              </ul>
            </Card>
          </div>

          <Card title="Recent orders">
            <ul className="divide-y divide-border">
              {sales.slice(0, 10).map(sale => (
                <Row
                  key={sale.id}
                  name={`${sale.customerName || 'Guest'}, ${kioskName(sale.kioskId)}`}
                  note={`${sale.orderNumber}, ${PAYMENT[sale.paymentMethod] ?? sale.paymentMethod}, ${saleTime(sale.date)}`}
                  cents={sale.totalCents}
                />
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>,
  )
}

export default KioskAnalyticsPage
