import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { BarChart3, CircleDollarSign, Clock, LayoutDashboard, Receipt, Send, Settings, Wallet } from 'lucide-react'
import { useAuth } from '../context/SupabaseAuthContext'
import { useToast } from '../hooks/useToast'
import { vendorStoreApi } from '../lib/vendor-store'
import { SALE_STATUS_LABEL, chartTop, earningsByMonth, formatCents, loadVendorPayouts } from '../utils/vendor-payouts'
import type { VendorPayoutsData, VendorSale, VendorSaleStatus } from '../types'
import { VENDOR_SHARE_PERCENT } from '../../backend/shared/vendor-share'

// Every number here comes from GET /api/vendor/payouts (backend/services/vendor-earnings.ts), the vendor's own rows.
// It was a fixed list until 2026-12-17, so a read that fails shows an error, never a number.

const TABS = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'payouts', label: 'Payouts', icon: Receipt },
  { id: 'analytics', label: 'Analytics', icon: BarChart3 },
  { id: 'settings', label: 'Settings', icon: Settings },
] as const

const STATUS_STYLE: Record<VendorSaleStatus, string> = {
  stripe: 'bg-green-100 text-green-800',
  wallet: 'bg-green-100 text-green-800',
  not_paid: 'bg-yellow-100 text-yellow-800',
  refunded: 'bg-gray-100 text-gray-700',
  disputed: 'bg-gray-100 text-gray-700',
}

const SMALL_BUTTON = 'inline-flex min-h-11 shrink-0 items-center rounded-md border border-border px-4 text-sm font-medium text-text hover:border-primary hover:text-primary disabled:opacity-50'

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

const Card: React.FC<{ title?: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="bg-card rounded-lg shadow p-6">
    {title && <h3 className="text-lg font-medium text-text mb-4">{title}</h3>}
    {children}
  </div>
)

const Line: React.FC<{ label: string; cents: number; total?: boolean; minus?: boolean }> = ({ label, cents, total, minus }) => (
  <div className={`flex justify-between gap-4 ${total ? 'border-t border-border pt-3 font-medium text-text' : ''}`}>
    <span className={total ? '' : 'text-muted'}>{label}</span>
    <span className="font-medium tabular-nums">{minus && cents > 0 ? '-' : ''}{formatCents(cents)}</span>
  </div>
)

const NoSales: React.FC<{ stores: VendorPayoutsData['stores'] }> = ({ stores }) => (
  <div className="bg-card rounded-lg shadow px-6 py-10 text-center">
    <h3 className="text-xl font-medium text-text mb-2">No sales yet</h3>
    <p className="text-muted max-w-md mx-auto mb-6">
      When somebody buys one of your products, the sale and what you earned from it show up here.
    </p>
    <Link to={stores.length ? `/vendor/store/${stores[0].slug}` : '/vendor/dashboard'} className="btn-secondary">
      {stores.length ? 'Open my store' : 'Go to my products'}
    </Link>
  </div>
)

/** One bar a month. Hover, tap or tab to a bar and the line above the chart reads that month. */
const MonthChart: React.FC<{ sales: VendorSale[] }> = ({ sales }) => {
  const months = useMemo(() => earningsByMonth(sales), [sales])
  const [picked, setPicked] = useState<string | null>(null)
  const shown = months.find(m => m.key === picked) ?? [...months].reverse().find(m => m.cents > 0) ?? months[months.length - 1]
  const top = chartTop(Math.max(...months.map(m => m.cents)))
  return (
    <Card title="Your earnings by month">
      <p className="mb-4 text-sm text-muted" aria-live="polite">
        <span className="text-xl font-semibold text-text">{formatCents(shown.cents)}</span> in {shown.name}
      </p>
      <div className="flex gap-3">
        <div className="flex h-48 flex-col justify-between text-right text-xs text-muted tabular-nums" aria-hidden="true">
          {[top, top / 2, 0].map(v => <span key={v} className="leading-none">${(v / 100).toLocaleString('en-US')}</span>)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative h-48">
            {['top-0', 'top-1/2', 'bottom-0'].map(at => <div key={at} className={`absolute inset-x-0 ${at} border-t border-border`} />)}
            <div className="absolute inset-0 flex">
              {months.map(m => (
                <button
                  key={m.key}
                  type="button"
                  aria-label={`${m.name}: ${formatCents(m.cents)}`}
                  onPointerEnter={() => setPicked(m.key)}
                  onFocus={() => setPicked(m.key)}
                  onClick={() => setPicked(m.key)}
                  className="group flex h-full flex-1 items-end justify-center"
                >
                  <span
                    className={`block w-6 max-w-[70%] rounded-t bg-primary transition-opacity ${shown.key === m.key ? '' : 'opacity-70 group-hover:opacity-100'}`}
                    style={{ height: `${(m.cents / top) * 100}%` }}
                  />
                </button>
              ))}
            </div>
          </div>
          <div className="mt-2 flex text-xs text-muted" aria-hidden="true">
            {months.map(m => <span key={m.key} className="flex-1 text-center">{m.label}</span>)}
          </div>
        </div>
      </div>
    </Card>
  )
}

const VendorPayouts: React.FC = () => {
  const { user } = useAuth()
  const toast = useToast()
  const [data, setData] = useState<VendorPayoutsData | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [selectedTab, setSelectedTab] = useState<(typeof TABS)[number]['id']>('overview')
  const [filter, setFilter] = useState<'all' | VendorSaleStatus>('all')
  const [openingStripe, setOpeningStripe] = useState(false)

  const allowed = user?.role === 'vendor' || user?.role === 'admin' || user?.role === 'founder'

  const loadData = useCallback(async () => {
    setIsLoading(true)
    setFailed(false)
    try {
      setData(await loadVendorPayouts())
    } catch (error) {
      console.error('Error loading payouts:', error)
      setFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (allowed) loadData()
  }, [allowed, user?.id, loadData])

  const openStripeSetup = async (slug: string) => {
    setOpeningStripe(true)
    try {
      window.location.href = (await vendorStoreApi.payoutsLink(slug)).url
    } catch (error) {
      console.error('Error opening payouts setup:', error)
      toast.error('Stripe did not open', 'Try again in a minute.')
      setOpeningStripe(false)
    }
  }

  if (!allowed) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="bg-red-50 border border-red-200 rounded-md p-4">
          <p className="text-red-800">Access denied. Vendor access required.</p>
        </div>
      </div>
    )
  }

  const heading = (
    <div className="mb-6">
      <h1 className="text-3xl font-bold text-text">Vendor Payouts</h1>
      <p className="text-muted">What you sold, what you earned, and where the money is</p>
    </div>
  )

  if (failed) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {heading}
        <div role="alert" className="bg-card rounded-lg shadow p-6">
          <p className="text-text mb-4">Your payouts did not load. Nothing about your money has changed.</p>
          <button onClick={loadData} className="btn-secondary">Try again</button>
        </div>
      </div>
    )
  }

  if (!data) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {heading}
        <div className="bg-card rounded-lg shadow p-6">
          <p className="text-muted mb-3">Adding up your sales</p>
          <div role="progressbar" aria-label="Loading your payouts" className="h-2 overflow-hidden rounded-full bg-border">
            <div className="h-full w-full rounded-full bg-primary animate-subtle-pulse" />
          </div>
        </div>
      </div>
    )
  }

  const { summary, wallet, stores, sales, topProducts, cashouts } = data
  const canCashOut = wallet.availableCents >= wallet.minimumCents
  const filteredSales = sales.filter(sale => filter === 'all' || sale.status === filter)
  const storesToSetUp = stores.filter(store => !store.payoutsReady)
  const minimum = formatCents(wallet.minimumCents)

  const metrics = [
    { label: 'Total Earnings', cents: summary.earningsCents, note: summary.salesCount === 1 ? 'From 1 sale' : summary.salesCount ? `From ${summary.salesCount} sales` : summary.referralCents ? 'From your link' : 'No sales yet', icon: CircleDollarSign },
    { label: 'Available for withdrawal', cents: wallet.availableCents, note: 'Earned, in your Wallet', icon: Wallet },
    { label: 'Sent to your Stripe', cents: summary.stripeCents, note: 'From your own store', icon: Send },
    { label: 'Not paid yet', cents: summary.notPaidCents, note: 'Earned, not sent to you yet', icon: Clock },
  ]

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      {heading}

      {storesToSetUp.map(store => (
        <div key={store.slug} className="mb-6 bg-yellow-50 border border-yellow-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-yellow-900">{store.hasAccount ? 'Finish your payout setup' : 'Set up your payouts'}</h3>
            <p className="text-yellow-700">{store.name} can take orders once Stripe knows where to send your money.</p>
          </div>
          <button onClick={() => openStripeSetup(store.slug)} disabled={openingStripe} className="btn-primary shrink-0 disabled:opacity-50">
            {openingStripe ? 'Opening Stripe' : store.hasAccount ? 'Finish setup' : 'Set up payouts'}
          </button>
        </div>
      ))}

      {/* Tabs */}
      <div className="border-b border-border mb-6">
        <nav className="-mb-px flex justify-between sm:justify-start sm:gap-8">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => setSelectedTab(id)}
              aria-current={selectedTab === id ? 'page' : undefined}
              className={`min-h-11 py-2 px-1 border-b-2 font-medium text-sm flex items-center ${
                selectedTab === id ? 'border-primary text-primary' : 'border-transparent text-muted hover:text-text'
              }`}
            >
              <Icon className="mr-2 w-4 h-4 hidden sm:block" aria-hidden="true" />
              {label}
            </button>
          ))}
        </nav>
      </div>

      {/* Overview Tab */}
      {selectedTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {metrics.map(({ label, cents, note, icon: Icon }) => (
              <Card key={label}>
                <div className="flex items-start">
                  <Icon className="w-8 h-8 shrink-0 text-primary" aria-hidden="true" />
                  <div className="ml-4">
                    <p className="text-sm font-medium text-muted">{label}</p>
                    <p className="text-2xl font-semibold text-text">{formatCents(cents)}</p>
                    <p className="text-sm text-muted">{note}</p>
                  </div>
                </div>
              </Card>
            ))}
          </div>

          {sales.length === 0 && <NoSales stores={stores} />}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <Card title="Cash out">
              <div className="flex items-center justify-between mb-4">
                <span className="text-sm text-muted">Available:</span>
                <span className="font-medium text-text">{formatCents(wallet.availableCents)}</span>
              </div>
              <p className="text-muted mb-4">
                {canCashOut
                  ? 'Cash out from your Wallet. It shows the fee and what you get before you confirm.'
                  : `You can cash out from your Wallet once you have ${minimum} in earnings there.`}
              </p>
              <Link to="/wallet?tab=cashout" className={`${canCashOut ? 'btn-primary' : 'btn-secondary'} w-full`}>
                {canCashOut ? 'Cash out in my Wallet' : 'Open my Wallet'}
              </Link>
            </Card>

            <Card title="From sales to earnings">
              <div className="space-y-3">
                <Line label="Sales" cents={summary.salesCents} />
                <Line label="Printing and fees" cents={summary.keptCents} minus />
                {summary.referralCents > 0 && <Line label="Sales through your link" cents={summary.referralCents} />}
                <Line label="Your earnings" cents={summary.earningsCents} total />
              </div>
            </Card>

            <Card title="How you get paid">
              <ul className="space-y-3 text-muted">
                {stores.map(store => (
                  <li key={store.slug}><span className="font-medium text-text">{store.name}:</span> your share of each sale goes to your Stripe account when the buyer pays. If the order is refunded, it comes back out.</li>
                ))}
                <li><span className="font-medium text-text">Products you designed:</span> your earnings go into your Wallet when one sells.</li>
                <li><span className="font-medium text-text">Products you submitted:</span> {VENDOR_SHARE_PERCENT}% of your price goes into your Wallet when one sells. If the order is refunded, it comes back out.</li>
                <li>Cash out from your Wallet once you have {minimum} in earnings.</li>
              </ul>
            </Card>
          </div>
        </div>
      )}

      {/* Payouts Tab */}
      {selectedTab === 'payouts' && (
        <div className="space-y-6">
          <div className="bg-card rounded-lg shadow p-4 flex items-center justify-between gap-4">
            <label className="flex min-w-0 items-center gap-3 text-sm font-medium text-text">
              Show
              <select value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} className="form-select min-h-11 min-w-0 rounded-md border border-border bg-card px-3 text-text">
                <option value="all">All sales ({sales.length})</option>
                {(Object.keys(SALE_STATUS_LABEL) as VendorSaleStatus[]).map(status => {
                  const count = sales.filter(sale => sale.status === status).length
                  return count > 0 && <option key={status} value={status}>{SALE_STATUS_LABEL[status]} ({count})</option>
                })}
              </select>
            </label>
            <button onClick={loadData} disabled={isLoading} className={SMALL_BUTTON}>
              {isLoading ? 'Refreshing' : 'Refresh'}
            </button>
          </div>

          {sales.length === 0 ? <NoSales stores={stores} /> : (
            <div className={`bg-card rounded-lg shadow overflow-hidden ${isLoading ? 'opacity-60' : ''}`}>
              <h3 className="px-4 sm:px-6 py-4 border-b border-border text-lg font-medium text-text">Your sales</h3>
              <table className="w-full">
                <thead>
                  <tr className="text-left text-xs font-medium text-muted uppercase tracking-wider">
                    <th className="px-4 sm:px-6 py-3">Sale</th>
                    <th className="hidden md:table-cell px-6 py-3">Date</th>
                    <th className="hidden md:table-cell px-6 py-3 text-right">Buyer paid</th>
                    <th className="hidden md:table-cell px-6 py-3 text-right">Printing and fees</th>
                    <th className="px-4 sm:px-6 py-3 text-right">You earned</th>
                    <th className="hidden md:table-cell px-6 py-3">Where it is</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSales.map(sale => {
                    const status = <span className={`inline-flex whitespace-nowrap px-2 py-1 text-xs font-semibold rounded-full ${STATUS_STYLE[sale.status]}`}>{SALE_STATUS_LABEL[sale.status]}</span>
                    return (
                      <tr key={sale.id} className="border-t border-border align-top text-sm text-text">
                        <td className="px-4 sm:px-6 py-4">
                          <p className="font-medium">{sale.items}</p>
                          <p className="text-xs text-muted">{sale.orderNumber}</p>
                          <p className="text-xs text-muted md:hidden">{shortDate(sale.date)}</p>
                        </td>
                        <td className="hidden md:table-cell px-6 py-4 whitespace-nowrap text-muted">{shortDate(sale.date)}</td>
                        <td className="hidden md:table-cell px-6 py-4 text-right tabular-nums">{sale.saleCents === null ? '' : formatCents(sale.saleCents)}</td>
                        <td className="hidden md:table-cell px-6 py-4 text-right tabular-nums text-muted">{sale.keptCents === null ? '' : formatCents(sale.keptCents)}</td>
                        <td className="px-4 sm:px-6 py-4 text-right">
                          <p className="font-medium tabular-nums">{formatCents(sale.earningsCents)}</p>
                          <div className="mt-1 md:hidden">{status}</div>
                        </td>
                        <td className="hidden md:table-cell px-6 py-4">{status}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          <Card title="Cash-outs">
            {cashouts.length === 0 ? <p className="text-muted">No cash-outs yet.</p> : (
              <ul className="divide-y divide-border">
                {cashouts.map(cashout => (
                  <li key={cashout.id} className="flex justify-between gap-4 py-3 text-sm">
                    <span className="text-muted">{shortDate(cashout.date)}</span>
                    <span className="text-text capitalize">{cashout.status}</span>
                    <span className="font-medium text-text tabular-nums">{formatCents(cashout.amountCents)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}

      {/* Analytics Tab */}
      {selectedTab === 'analytics' && (sales.length === 0 ? <NoSales stores={stores} /> : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <MonthChart sales={sales} />
          <Card title="Your top products">
            {topProducts.length === 0 ? <p className="text-muted">No product sales yet.</p> : (
              <ul className="divide-y divide-border">
                {topProducts.slice(0, 5).map(product => (
                  <li key={product.id ?? product.name} className="flex justify-between gap-4 py-3 text-sm">
                    <span className="text-text">{product.name}</span>
                    <span className="shrink-0 text-right">
                      <span className="font-medium text-text tabular-nums">{formatCents(product.salesCents)}</span>
                      <span className="block text-xs text-muted">{product.quantity} sold</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      ))}

      {/* Settings Tab */}
      {selectedTab === 'settings' && (
        <Card title="Where your money goes">
          <ul className="divide-y divide-border">
            {stores.map(store => (
              <li key={store.slug} className="flex items-center justify-between gap-4 py-4">
                <div>
                  <p className="font-medium text-text">{store.name}</p>
                  <p className="text-sm text-muted">{store.payoutsReady ? 'Ready. Stripe pays you for each sale.' : 'Not ready. Stripe still needs your details.'}</p>
                </div>
                <Link to={`/vendor/store/${store.slug}`} className={SMALL_BUTTON}>Open my store</Link>
              </li>
            ))}
            <li className="flex items-center justify-between gap-4 py-4">
              <div>
                <p className="font-medium text-text">Wallet cash-out</p>
                <p className="text-sm text-muted">{wallet.cashoutReady ? `Ready. Cash out from ${minimum}.` : 'Not set up. You add your debit card in your Wallet.'}</p>
              </div>
              <Link to="/wallet?tab=cashout" className={SMALL_BUTTON}>Open my Wallet</Link>
            </li>
          </ul>
        </Card>
      )}
    </div>
  )
}

export default VendorPayouts
