// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import pageSource from './VendorPayouts.tsx?raw'
import utilSource from '../utils/vendor-payouts.ts?raw'
import VendorPayouts from './VendorPayouts'
import type { VendorPayoutsData } from '../types'

// The page showed every vendor a fixed list: $439.87 earned, $219.27 to withdraw, and a Request Payout button that
// said it worked and did nothing (task deb5fa17).

const auth = vi.hoisted(() => ({ user: { id: 'v1', role: 'vendor' } }))
const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => auth }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn() }) }))
vi.mock('../lib/api', () => ({ apiFetch, API_BASE: '' }))

const empty: VendorPayoutsData = {
  summary: { salesCount: 0, salesCents: 0, keptCents: 0, referralCents: 0, earningsCents: 0, stripeCents: 0, walletCents: 0, notPaidCents: 0 },
  wallet: { availableCents: 0, minimumCents: 5000, cashoutReady: false },
  stores: [], sales: [], topProducts: [], cashouts: [],
}
const oneSale: VendorPayoutsData = {
  ...empty,
  summary: { ...empty.summary, salesCount: 1, salesCents: 9000, keptCents: 3000, earningsCents: 6000, walletCents: 6000 },
  wallet: { availableCents: 6000, minimumCents: 5000, cashoutReady: true },
  sales: [{ id: 'creator:r1', orderNumber: 'ITP-REAL1', date: new Date().toISOString(), lane: 'creator', items: '3 x Song Tee', saleCents: 9000, keptCents: 3000, earningsCents: 6000, status: 'wallet' }],
  topProducts: [{ id: 'p1', name: 'Song Tee', quantity: 3, salesCents: 9000 }],
  cashouts: [{ id: 'c1', date: '2026-12-05T12:00:00Z', amountCents: 4575, status: 'paid' }],
}

const open = async (data: VendorPayoutsData) => {
  apiFetch.mockResolvedValue(data)
  const view = render(<MemoryRouter><VendorPayouts /></MemoryRouter>)
  await screen.findByText('Total Earnings')
  return view
}
const tab = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
/** The figure under a label on the Overview cards. */
const figure = (label: string) => within(screen.getByText(label).parentElement!).getByText(/^\$/).textContent

beforeEach(() => { auth.user = { id: 'v1', role: 'vendor' } })
afterEach(() => { cleanup(); apiFetch.mockReset() })

it('holds no fixed money, date, fee or Stripe address', () => {
  for (const source of [pageSource, utilSource]) {
    expect(source).not.toMatch(/mock|order_1|payout_1|15\.2|Jan 17|connect\.stripe\.com|7\.0%|10\.5%|alert\(|submitted successfully/i)
  }
  // Money comes in as cents from the server, so a dollar amount with cents typed into the page is a made-up one.
  expect(pageSource).not.toMatch(/\d+\.\d{2}\b/)
})

describe('a vendor with no sales', () => {
  it('sees zero on every figure and is told why, on all four tabs', async () => {
    const { container } = await open(empty)
    for (const label of ['Total Earnings', 'Available for withdrawal', 'Sent to your Stripe', 'Not paid yet']) expect(figure(label)).toBe('$0.00')
    expect(screen.getByRole('heading', { name: 'No sales yet' })).toBeTruthy()
    const amounts = () => [...new Set(container.textContent!.match(/\$[\d,]+(\.\d+)?/g) || [])].sort()
    expect(amounts()).toEqual(['$0.00', '$50.00']) // $50.00 is the Wallet's own cash-out minimum
    tab('Payouts')
    expect(screen.getByRole('heading', { name: 'No sales yet' })).toBeTruthy()
    expect(screen.getByText('No cash-outs yet.')).toBeTruthy()
    expect(amounts()).toEqual([])
    tab('Analytics')
    expect(amounts()).toEqual([])
  })

  it('is told what each kind of product pays, and that nothing waits on us', async () => {
    const { container } = await open(empty)
    expect(container.textContent).toContain('Products you submitted: 25% of your price goes into your Wallet when one sells. If the order is refunded, it comes back out.')
    expect(container.textContent).not.toMatch(/until we pay you|89\.5/)
    expect(container.textContent!.match(/\d+(\.\d+)?%/g)).toEqual(['25%'])
  })

  it('has no payout button to press, only the way to the Wallet', async () => {
    await open(empty)
    expect(screen.queryByRole('button', { name: /request|payout$/i })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open my Wallet' }).getAttribute('href')).toBe('/wallet?tab=cashout')
  })
})

describe('a vendor with a sale', () => {
  it('sees that sale in the figures, the list, the chart and the top products', async () => {
    await open(oneSale)
    expect(figure('Total Earnings')).toBe('$60.00')
    expect(figure('Available for withdrawal')).toBe('$60.00')
    expect(screen.getByText('From 1 sale')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Cash out in my Wallet' }).getAttribute('href')).toBe('/wallet?tab=cashout')
    expect(screen.queryByText('No sales yet')).toBeNull()

    tab('Payouts')
    const row = screen.getByText('3 x Song Tee').closest('tr')!
    expect(row.textContent).toMatch(/ITP-REAL1.*\$90\.00.*\$30\.00.*\$60\.00.*In your Wallet/)
    expect(screen.getByText('$45.75')).toBeTruthy()

    tab('Analytics')
    const month = new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
    expect(screen.getByRole('button', { name: `${month}: $60.00` })).toBeTruthy()
    expect(screen.getByText('Song Tee').closest('li')!.textContent).toBe('Song Tee$90.003 sold')
  })

  it('sees the five best of the products that sold', async () => {
    await open({ ...oneSale, topProducts: Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, name: `Tee ${i}`, quantity: 1, salesCents: 9000 - i })) })
    tab('Analytics')
    expect(screen.getAllByText(/^Tee \d$/).map(x => x.textContent)).toEqual(['Tee 0', 'Tee 1', 'Tee 2', 'Tee 3', 'Tee 4'])
  })

  it('sees a submitted product’s 25% as money in the Wallet', async () => {
    await open({ ...empty, summary: { ...empty.summary, salesCount: 1, salesCents: 2500, keptCents: 1875, earningsCents: 625, walletCents: 625 }, sales: [{ ...oneSale.sales[0], id: 'catalog:r1', lane: 'catalog', items: 'Koi Tee', saleCents: 2500, keptCents: 1875, earningsCents: 625 }] })
    expect([figure('Total Earnings'), figure('Not paid yet')]).toEqual(['$6.25', '$0.00'])
    tab('Payouts')
    expect(screen.getByText('Koi Tee').closest('tr')!.textContent).toMatch(/\$25\.00.*\$18\.75.*\$6\.25.*In your Wallet/)
  })

  it('only filters by a status that a sale has', async () => {
    await open({ ...oneSale, sales: [...oneSale.sales, { ...oneSale.sales[0], id: 'x', orderNumber: 'ITP-BACK', earningsCents: 0, status: 'refunded' }] })
    tab('Payouts')
    expect([...screen.getByRole('combobox').querySelectorAll('option')].map(o => o.textContent)).toEqual(['All sales (2)', 'In your Wallet (1)', 'Refunded (1)'])
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'refunded' } })
    expect(screen.queryByText(/ITP-REAL1/)).toBeNull()
    expect(screen.getByText(/ITP-BACK/)).toBeTruthy()
  })
})

it('asks the real route for the Stripe setup address', async () => {
  await open({ ...empty, stores: [{ slug: 'crystal', name: 'Crystal’s', status: 'draft', feePercent: 10, hasAccount: true, payoutsReady: false }] })
  apiFetch.mockReturnValue(new Promise(() => {}))
  fireEvent.click(screen.getByRole('button', { name: 'Finish setup' }))
  expect(apiFetch).toHaveBeenLastCalledWith('/api/vendor-store/manage/crystal/payouts-link', { method: 'POST' })
  expect(screen.getByRole('link', { name: 'Open my store' }).getAttribute('href')).toBe('/vendor/store/crystal')
})

it('shows an error and no figures when the numbers do not load, then loads on Try again', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  apiFetch.mockRejectedValueOnce(new Error('HTTP 500'))
  const { container } = render(<MemoryRouter><VendorPayouts /></MemoryRouter>)
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(container.textContent).not.toMatch(/\$/)
  apiFetch.mockResolvedValue(oneSale)
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('From 1 sale')).toBeTruthy()
})

it('never asks for a shopper’s numbers', () => {
  auth.user = { id: 'c1', role: 'customer' }
  render(<MemoryRouter><VendorPayouts /></MemoryRouter>)
  expect(screen.getByText(/Vendor access required/)).toBeTruthy()
  expect(apiFetch).not.toHaveBeenCalled()
})
