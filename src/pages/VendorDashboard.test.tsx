// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { VENDOR_SHARE_PERCENT } from '../../backend/shared/vendor-share'
import VendorDashboard from './VendorDashboard'

// One rate for a submitted product, the same everywhere, and no payout to ask for: it is already in the Wallet (task
// 0368f0db). The Payouts tab used to list three payouts nobody got and a button that did nothing.

const product = { id: 'p1', vendor_id: 'v1', name: 'Koi Tee', price: 25, images: ['/koi.png'], category: 'shirts', approved: true, product_type: 'physical', created_at: '2026-12-01T00:00:00Z' }
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user }) }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('../components/CreatorAnalytics', () => ({ CreatorAnalytics: () => null }))
vi.mock('../lib/supabase', () => {
  const rows: any = { select: () => rows, eq: () => rows, order: async () => ({ data: [product], error: null }) }
  return { supabase: { from: () => rows, auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } } }
})
const user = { id: 'v1', role: 'vendor' }

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('says 25% everywhere a vendor reads a rate, and shows what was really earned', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ totalSales: 25, thisMonth: 25, earned: 6.25, orderCount: 1, commissionRate: 25 }))))
  const { container } = render(<MemoryRouter><VendorDashboard /></MemoryRouter>)
  await screen.findByText('$6.25')
  await screen.findByText('Koi Tee')
  const text = () => container.textContent!
  const rates = () => [...new Set(text().match(/\d+(\.\d+)?%/g))]

  expect(VENDOR_SHARE_PERCENT).toBe(25)
  expect(text()).toContain('Total Sales$25.00')
  expect(text()).toContain('You Earned$6.25')
  expect(text()).toContain('You Earn Per Sale25%')
  expect(text()).toContain('You earn: 25%')
  expect(rates()).toEqual(['25%'])

  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  expect(text()).toContain('You earn 25% of your price each time one sells. It goes into your Wallet.')
  expect(rates()).toEqual(['25%'])

  fireEvent.click(screen.getByRole('button', { name: 'Payouts' }))
  expect(text()).toContain('25% of your price goes into your Wallet')
  expect(screen.getByRole('link', { name: 'See my payouts' }).getAttribute('href')).toBe('/vendor/payouts')
  expect(text()).not.toMatch(/Pending Payout|Request Payout|billing cycle|Stripe Account Required|145\.67|234\.12|178\.93|89\.5/)
  expect(rates()).toEqual(['25%'])
})
