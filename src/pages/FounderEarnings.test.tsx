// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import pageSource from './FounderEarnings.tsx?raw'
import utilSource from '../utils/founder-earnings.ts?raw'
import FounderEarnings from './FounderEarnings'
import type { FounderInvoice } from '../types'

// The page showed every founder the same $17.93, $25.47 and $44.16, 97 shirts sold, 22.5% growth and $101,400 a year, with a
// Request Payout button that did nothing (task 8f3d1131).

const auth = vi.hoisted(() => ({ user: { id: 'f1', role: 'founder' } }))
const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => auth }))
vi.mock('../lib/api', () => ({ apiFetch, API_BASE: '' }))

const invoice = (id: string, more: Partial<FounderInvoice> = {}): FounderInvoice => ({
  id, founder_id: 'f1', client_name: `Client ${id}`, client_email: `${id}@example.com`, subtotal_cents: 20000, founder_earnings_cents: 7000,
  status: 'paid', sent_at: null, paid_at: new Date().toISOString(), created_at: '2026-11-01T12:00:00Z', ...more,
})
const LABELS = ['You earned', 'This month', 'On its way', 'Clients paid']
const figures = () => LABELS.map(label => within(screen.getByText(label).parentElement!).getByText(/^\$/).textContent)
const open = async (invoices: FounderInvoice[]) => {
  apiFetch.mockResolvedValue({ ok: true, invoices })
  render(<MemoryRouter><FounderEarnings /></MemoryRouter>)
  await screen.findByText('You earned')
}

beforeEach(() => { auth.user = { id: 'f1', role: 'founder' }; vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { cleanup(); apiFetch.mockReset(); vi.restoreAllMocks() })

it('holds no fixed money, growth or product in either file', () => {
  for (const source of [pageSource, utilSource]) {
    expect(source).not.toMatch(/mock|17\.93|25\.47|44\.16|2,?450|\b97\b|2025|22\.5|101,?400|Custom T-Shirt|Request Payout|projection/i)
    expect(source).not.toMatch(/\d+\.\d{2}\b/) // money arrives in cents, so dollars and cents typed in are made up
  }
})

it('shows a founder with no invoice $0.00 and how to start', async () => {
  await open([])
  expect(figures()).toEqual(['$0.00', '$0.00', '$0.00', '$0.00'])
  expect(screen.getByText('No invoices yet')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Create an invoice' }).getAttribute('href')).toBe('/founder/dashboard')
})

it('shows a founder with one paid invoice that one', async () => {
  await open([invoice('a')])
  expect(apiFetch.mock.calls).toEqual([['/api/invoices']]) // one read
  expect(figures()).toEqual(['$70.00', '$70.00', '$0.00', '$200.00'])
  expect(screen.getByText('From 1 invoice')).toBeTruthy()
  expect(screen.getByText('Client a')).toBeTruthy()
  expect(screen.getAllByRole('row')).toHaveLength(2) // the heading and the invoice
})

it('does not count an invoice no client has paid, and says what is on its way', async () => {
  await open([invoice('a', { status: 'sent', paid_at: null }), invoice('b', { status: 'overdue', paid_at: null }), invoice('c', { status: 'draft', paid_at: null })])
  expect(figures()).toEqual(['$0.00', '$0.00', '$140.00', '$0.00'])
  expect(screen.getByText('No paid invoices yet')).toBeTruthy()
  expect(screen.getByText('From 2 invoices')).toBeTruthy()
})

it('gives a cancelled or written off invoice no share', async () => {
  await open([invoice('a', { status: 'void', paid_at: null }), invoice('b', { status: 'uncollectible', paid_at: null })])
  expect(figures()).toEqual(['$0.00', '$0.00', '$0.00', '$0.00'])
  for (const row of screen.getAllByRole('row').slice(1)) expect(within(row).getByText('$0.00')).toBeTruthy()
})

it('leaves last month out of this month', async () => {
  const now = new Date()
  await open([invoice('a', { paid_at: new Date(now.getFullYear(), now.getMonth() - 1, 15).toISOString() })])
  expect(figures()).toEqual(['$70.00', '$0.00', '$0.00', '$200.00'])
})

it('filters the list by status', async () => {
  await open([invoice('a'), invoice('b', { status: 'sent', paid_at: null })])
  fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'sent' } })
  expect(screen.queryByText('Client a')).toBeNull()
  expect(screen.getByText('Client b')).toBeTruthy()
})

it('shows an admin only a founder share of their own, not the whole shop', async () => {
  auth.user = { id: 'boss', role: 'admin' }
  await open([invoice('a'), invoice('b', { founder_id: null, founder_earnings_cents: 0 })])
  expect(figures()).toEqual(['$0.00', '$0.00', '$0.00', '$0.00'])
  expect(screen.getByRole('link', { name: "See the shop's invoices" }).getAttribute('href')).toBe('/admin?tab=invoices')
})

it.each([['the read fails', () => Promise.reject(new Error('HTTP 500'))], ['a web page comes back', () => Promise.resolve('<!doctype html>')]])(
  'shows an error and no number when %s, and Try again reads again', async (_what, answer) => {
    apiFetch.mockImplementationOnce(answer)
    const { container } = render(<MemoryRouter><FounderEarnings /></MemoryRouter>)
    expect((await screen.findByRole('alert')).textContent).toContain('Your earnings did not load')
    expect(container.textContent).not.toContain('$')
    apiFetch.mockResolvedValue({ ok: true, invoices: [invoice('a')] })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('You earned')
    expect(figures()[0]).toBe('$70.00')
  })

it('reads nothing for a vendor', () => {
  auth.user = { id: 'v1', role: 'vendor' }
  render(<MemoryRouter><FounderEarnings /></MemoryRouter>)
  expect(screen.getByText(/Access denied/)).toBeTruthy()
  expect(apiFetch).not.toHaveBeenCalled()
})
