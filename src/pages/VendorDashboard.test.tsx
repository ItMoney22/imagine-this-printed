// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { VENDOR_SHARE_PERCENT } from '../../backend/shared/vendor-share'
import pageSource from './VendorDashboard.tsx?raw'
import VendorDashboard from './VendorDashboard'
import type { VendorPayoutsData } from '../types'

// One rate for a submitted product, the same everywhere, and no payout to ask for: it is already in the Wallet (task
// 0368f0db). The Analytics tab told every vendor 47 products sold, up 23%, and $67.89 from 23 sales of each product
// (task f4f07053): every number here is now the vendor's own, and a read that fails shows none.

const auth = vi.hoisted(() => ({ user: { id: 'v1', role: 'vendor' } }))
const apiFetch = vi.hoisted(() => vi.fn())
const product = (id: string, name: string, more = {}) => ({ id, vendor_id: 'v1', name, price: 25, images: ['/koi.png'], category: 'shirts', approved: true, product_type: 'physical', created_at: '2026-12-01T00:00:00Z', ...more })
let products = [product('p1', 'Koi Tee')]
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => auth }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('../components/CreatorAnalytics', () => ({ CreatorAnalytics: () => null }))
vi.mock('../lib/api', () => ({ apiFetch, API_BASE: '' }))
vi.mock('../lib/supabase', () => {
  const rows: any = { select: () => rows, eq: () => rows, order: async () => ({ data: products, error: null }) }
  return { supabase: { from: () => rows } }
})

const empty: VendorPayoutsData = {
  summary: { salesCount: 0, salesCents: 0, keptCents: 0, referralCents: 0, earningsCents: 0, stripeCents: 0, walletCents: 0, notPaidCents: 0 },
  wallet: { availableCents: 0, minimumCents: 5000, cashoutReady: false },
  stores: [], sales: [], topProducts: [], cashouts: [],
}
const oneSale: VendorPayoutsData = {
  ...empty,
  summary: { ...empty.summary, salesCount: 1, salesCents: 2500, keptCents: 1875, earningsCents: 625, walletCents: 625 },
  sales: [{ id: 'catalog:r1', orderNumber: 'ITP-1', date: new Date().toISOString(), lane: 'catalog', items: 'Koi Tee', saleCents: 2500, keptCents: 1875, earningsCents: 625, status: 'wallet' }],
  topProducts: [{ id: 'p1', name: 'Koi Tee', quantity: 1, salesCents: 2500 }],
}

const open = async (data: VendorPayoutsData) => {
  apiFetch.mockResolvedValue(data)
  const { container } = render(<MemoryRouter><VendorDashboard /></MemoryRouter>)
  await screen.findByText('Total Sales')
  await act(async () => {})
  return () => container.textContent!
}
const tab = (name: string) => fireEvent.click(screen.getAllByRole('button', { name })[0])
const amounts = (text: string) => [...new Set(text.match(/\$[\d,]+(\.\d{2})?/g) || [])].sort()
/** The rows under Sales by Product, top to bottom. */
const rows = () => [...screen.getByText('Sales by Product').nextElementSibling!.children].map(r => r.textContent)

beforeEach(() => { auth.user = { id: 'v1', role: 'vendor' }; products = [product('p1', 'Koi Tee')] })
afterEach(() => { cleanup(); apiFetch.mockReset() })

it('holds no made-up figure', () => {
  expect(pageSource).not.toMatch(/\+23%|\b47\b|67\.89|23 sold|145\.67|234\.12|178\.93|from last month|Stripe Account Required|Request Payout/)
  // Money comes in as cents from the server, so a dollar amount with cents typed into the page is a made-up one.
  expect(pageSource).not.toMatch(/\$\d+\.\d{2}\b/)
})

it('says 25% everywhere a vendor reads a rate, and shows what was really earned', async () => {
  const text = await open(oneSale)
  const rates = () => [...new Set(text().match(/\d+(\.\d+)?%/g))]

  expect(VENDOR_SHARE_PERCENT).toBe(25)
  expect(text()).toContain('Total Sales$25.00')
  expect(text()).toContain('This Month$25.00')
  expect(text()).toContain('You Earned$6.25')
  expect(text()).toContain('You Earn Per Sale25%')
  expect(text()).toContain('You earn: 25%')
  expect(rates()).toEqual(['25%'])

  tab('Submit')
  expect(text()).toContain('You earn 25% of your price each time one sells. It goes into your Wallet.')
  expect(rates()).toEqual(['25%'])

  tab('Analytics')
  expect(rates()).toEqual(['25%'])

  tab('Payouts')
  expect(text()).toContain('25% of your price goes into your Wallet')
  expect(screen.getByRole('link', { name: 'See my payouts' }).getAttribute('href')).toBe('/vendor/payouts')
  expect(text()).not.toMatch(/Pending Payout|Request Payout|billing cycle|Stripe Account Required|145\.67|234\.12|178\.93|89\.5/)
  expect(rates()).toEqual(['25%'])
})

describe('the Analytics tab', () => {
  it('is all zeros for a vendor with no sales, beside every approved product', async () => {
    products = [product('p1', 'Koi Tee'), product('p2', 'Wave Mug', { price: 14 }), product('p3', 'Not Approved', { approved: false })]
    const text = await open(empty)
    tab('Analytics')
    expect(text()).toContain('Sales This Month$0.00Last month: $0.00')
    expect(text()).toContain('Products Sold0No sales yet')
    expect(rows()).toEqual(['Koi Tee$25.00$0.000 sold', 'Wave Mug$14.00$0.000 sold'])
    expect(amounts(text())).toEqual(['$0.00', '$14.00', '$25.00']) // the two prices and nothing else
  })

  it('has nothing to list for a vendor with no products', async () => {
    products = []
    const text = await open(empty)
    tab('Analytics')
    expect(text()).toContain('No products to show yet.')
    expect(amounts(text())).toEqual(['$0.00'])
  })

  it('shows one sale as that sale', async () => {
    products = [product('p2', 'Wave Mug', { price: 14 }), product('p1', 'Koi Tee')]
    const text = await open(oneSale)
    tab('Analytics')
    expect(text()).toContain('Sales This Month$25.00Last month: $0.00')
    expect(text()).toContain('Products Sold1Across 1 product')
    expect(rows()).toEqual(['Koi Tee$25.00$25.001 sold', 'Wave Mug$14.00$0.000 sold'])
  })

  it('goes by the product and not its name, and keeps what sold from outside this list', async () => {
    products = [product('twin', 'Koi Tee', { price: 30 }), product('p1', 'Koi Tee')]
    const text = await open({ ...oneSale, topProducts: [{ id: null, name: 'Grinch Mug', quantity: 4, salesCents: 6000 }, ...oneSale.topProducts] })
    tab('Analytics')
    expect(text()).toContain('Products Sold5Across 2 products')
    expect(rows()).toEqual(['Grinch Mug$60.004 sold', 'Koi Tee$25.00$25.001 sold', 'Koi Tee$30.00$0.000 sold'])
  })

  it('opens from the Analytics button on a product', async () => {
    await open(oneSale)
    fireEvent.click(screen.getAllByRole('button', { name: 'Analytics' })[1])
    expect(screen.getByText('Sales by Product')).toBeTruthy()
  })
})

it('shows no figure when the sales do not load, then loads on Try again', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  apiFetch.mockRejectedValueOnce(new Error('HTTP 500'))
  products = []
  const { container } = render(<MemoryRouter><VendorDashboard /></MemoryRouter>)
  expect((await screen.findByRole('alert')).textContent).toContain('Your sales did not load.')
  expect(container.textContent).not.toMatch(/\$/)
  tab('Analytics')
  expect(container.textContent).not.toMatch(/\$|\bsold\b/)
  apiFetch.mockResolvedValue(oneSale)
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Across 1 product')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('never leaves one vendor looking at another’s numbers', async () => {
  let lateAnswer = (_: VendorPayoutsData) => {}
  apiFetch.mockReturnValueOnce(new Promise(r => { lateAnswer = r }))
  const page = () => <MemoryRouter><VendorDashboard /></MemoryRouter>
  const { container, rerender } = render(page())
  auth.user = { id: 'v2', role: 'vendor' }
  apiFetch.mockResolvedValueOnce(empty)
  rerender(page())
  await screen.findAllByText('$0.00')
  await act(async () => lateAnswer(oneSale))
  expect(container.textContent).toContain('Total Sales$0.00')

  auth.user = { id: 'v1', role: 'vendor' }
  apiFetch.mockReturnValueOnce(new Promise(() => {}))
  rerender(page())
  expect(screen.getAllByRole('progressbar', { name: 'Loading your sales' })).toHaveLength(3)
  expect(container.textContent).not.toContain('Total Sales$')
})

it('asks for nothing when a shopper opens it', () => {
  auth.user = { id: 'c1', role: 'customer' }
  render(<MemoryRouter><VendorDashboard /></MemoryRouter>)
  expect(screen.getByText(/for vendors only/)).toBeTruthy()
  expect(apiFetch).not.toHaveBeenCalled()
})
