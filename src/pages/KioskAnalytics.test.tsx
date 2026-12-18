// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import pageSource from './KioskAnalytics.tsx?raw'
import utilSource from '../utils/kiosk-service.ts?raw'
import KioskAnalytics from './KioskAnalytics'
import KioskManagement from './KioskManagement'
import type { KioskReport, KioskSale } from '../types'

// The page showed "Downtown Print Shop", $24,395.75 of sales and orders from a "John Doe", split by fixed percentages
// (task 8f3d1131).

const auth = vi.hoisted(() => ({ user: { id: 'v1', role: 'vendor' } }))
const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => auth }))
vi.mock('../context/KioskAuthContext', () => ({ useKioskAuth: () => ({ kiosk: null, sessionToken: null }) }))
vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('../lib/api', () => ({ apiFetch, API_BASE: '' }))

const DAY = 24 * 60 * 60 * 1000
const at = (hour: number, daysAgo = 2) => { const d = new Date(Date.now() - daysAgo * DAY); d.setHours(hour, 5, 0, 0); return d.toISOString() }
const sale = (id: string, more: Partial<KioskSale> = {}): KioskSale => ({
  id, orderNumber: `KIOSK-${id}`, kioskId: 'k1', date: at(14), totalCents: 2500, paymentMethod: 'cash', customerName: 'Ana',
  items: [{ productId: 'p1', name: 'Koi Tee', quantity: 1, cents: 2500 }], split: { vendorCents: 625, platformCents: 175, partnerCents: 125 }, ...more,
})
const kiosk = (id: string, name: string, isActive = true) => ({ id, name, location: 'Front', vendorId: 'v1', isActive, createdAt: '2026-12-01T10:00:00' })
const one: KioskReport = { kiosks: [kiosk('k1', 'Test Kiosk')], sales: [sale('a')] }
const two: KioskReport = {
  kiosks: [kiosk('k1', 'Test Kiosk'), kiosk('k2', 'Second Kiosk', false)],
  sales: [
    sale('a'),
    sale('b', { date: at(14, 3), totalCents: 1000, paymentMethod: 'card', items: [{ productId: 'p2', name: 'Mug', quantity: 2, cents: 1000 }] }),
    sale('c', { kioskId: 'k2', date: at(9, 40), totalCents: 500, customerName: null, items: [{ productId: 'p2', name: 'Mug', quantity: 1, cents: 500 }] }),
  ],
}

const figure = (label: string) => screen.getByText(label).nextElementSibling!.textContent
const figures = () => ['Total sales', 'Orders', 'Average order', 'Kiosks turned on'].map(figure)
const card = (title: string) => within(screen.getByRole('heading', { name: title }).parentElement!).getAllByRole('listitem').map(li => li.textContent)
const open = async (report: KioskReport) => { apiFetch.mockResolvedValue(report); const view = render(<KioskAnalytics />); await screen.findAllByRole('heading', { level: 2 }); return view }
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

beforeEach(() => { auth.user = { id: 'v1', role: 'vendor' }; vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { cleanup(); apiFetch.mockReset(); vi.restoreAllMocks() })

it('holds no fixed kiosk, customer, money or split in either file', () => {
  for (const source of [pageSource, utilSource]) {
    expect(source).not.toMatch(/Downtown Print Shop|Mall Kiosk|"John Doe" order|customerName: 'John|vendor_123|15420|8975|3240|mockK|mockO|mockCurrent|Math\.random\(\) > /)
    expect(source).not.toMatch(/\* 0\.\d+|\|\| 0\.\d+|\d+\.\d{2}\b/)
  }
})

it('shows a vendor with no kiosk none, and no number', async () => {
  const { container } = await open({ kiosks: [], sales: [] })
  expect(screen.getByRole('heading', { name: 'No kiosks yet' })).toBeTruthy()
  expect(container.textContent).not.toMatch(/\$|\d/)
})

it('shows one kiosk and its one sale', async () => {
  await open(one)
  expect(apiFetch.mock.calls).toEqual([['/api/kiosk/report']]) // one read
  expect(figures()).toEqual(['$25.00', '1', '$25.00', '1'])
  expect(card('How people paid')).toEqual(['Cash1 order$25.00'])
  expect(card('Sales by hour')).toEqual(['2 PM$25.001 order'])
  expect(card('Top products')).toEqual(['Koi Tee1 sold$25.00'])
  expect(card('How the sales split').map(t => t!.match(/\$.*/)![0])).toEqual(['$6.25', '$1.75', '$1.25'])
  expect(card('Recent orders')[0]).toMatch(/^Ana, Test KioskKIOSK-a, Cash, .*\$25\.00$/)
})

it('adds up the hours and payments from the sales, so both come to the total', async () => {
  await open(two)
  expect(figures()).toEqual(['$40.00', '3', '$13.33', '1'])
  expect(card('How people paid')).toEqual(['Cash2 orders$30.00', 'Card1 order$10.00'])
  expect(card('Sales by hour')).toEqual(['9 AM$5.001 order', '2 PM$35.002 orders'])
  expect(card('Top products')).toEqual(['Koi Tee1 sold$25.00', 'Mug3 sold$15.00'])
  expect(card('Recent orders')[2]).toContain('Guest, Second Kiosk')
})

it('adds them up again for one kiosk or one period', async () => {
  await open(two)
  choose('Kiosk', 'k2')
  expect(figures().slice(0, 2)).toEqual(['$5.00', '1'])
  choose('Period', 'week')
  expect(figures().slice(0, 2)).toEqual(['$0.00', '0'])
  expect(screen.getByRole('heading', { name: 'No sales here yet' })).toBeTruthy()
  choose('Kiosk', 'all')
  expect(figures().slice(0, 2)).toEqual(['$35.00', '2'])
})

it('shows a kiosk that has sold nothing as zero', async () => {
  await open({ ...one, sales: [] })
  expect(figures()).toEqual(['$0.00', '0', '$0.00', '1'])
  expect(screen.getByText('When a kiosk order is paid, it shows up here.')).toBeTruthy()
})

it.each([['the read fails', () => Promise.reject(new Error('HTTP 500'))], ['a web page comes back', () => Promise.resolve('<!doctype html>')]])(
  'shows an error and no number when %s, and Try again reads again', async (_what, answer) => {
    apiFetch.mockImplementationOnce(answer)
    const { container } = render(<KioskAnalytics />)
    expect((await screen.findByRole('alert')).textContent).toContain('Your kiosk sales did not load')
    expect(container.textContent).not.toMatch(/\$|\d/)
    apiFetch.mockResolvedValue(one)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Total sales')).toBeTruthy()
  })

it('reads nothing for a customer', () => {
  auth.user = { id: 'c1', role: 'customer' }
  render(<KioskAnalytics />)
  expect(screen.getByText(/Access denied/)).toBeTruthy()
  expect(apiFetch).not.toHaveBeenCalled()
})

describe('Kiosk Management, which reads the same list', () => {
  beforeEach(() => { auth.user = { id: 'boss', role: 'admin' } })

  it('lists the real kiosks with what each one sold', async () => {
    apiFetch.mockResolvedValue(two)
    const { container } = render(<KioskManagement />)
    await screen.findByText('Second Kiosk')
    expect(container.textContent!.match(/\$[\d.,]+/g)).toEqual(['$35.00', '$5.00'])
    expect(screen.getAllByText('Not set')).toHaveLength(2) // the live table has no commission rate
  })

  it('says a failed read failed, not that there are no kiosks', async () => {
    apiFetch.mockRejectedValue(new Error('HTTP 500'))
    render(<KioskManagement />)
    expect((await screen.findByRole('alert')).textContent).toContain('The kiosks did not load')
    expect(screen.queryByText('No kiosks created')).toBeNull()
  })
})
