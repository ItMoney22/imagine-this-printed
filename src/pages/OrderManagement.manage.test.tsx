// @vitest-environment jsdom
// What Manage tells the person at the press about where an order goes (task f3b9756a).
// Orders from I AM and ZenTress carry line2 and zip; the screen read neither, so a label
// typed from it went out without the apartment.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import OrderManagement from './OrderManagement'

const api = vi.hoisted(() => ({ orders: [] as any[] }))
const auth = vi.hoisted(() => ({ user: { id: 'u1', role: 'admin' } }))
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => auth }))
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() })
}))
vi.mock('../lib/api', () => ({ apiFetch: vi.fn(async () => ({ orders: api.orders })) }))
vi.mock('../components/orders/LiveTrackingPanel', () => ({ default: () => null }))

afterEach(() => cleanup())

/** A cross-site order the way backend/services/vendor-prepaid-orders.ts writes one. */
const prepaid = (address: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  id: '6bd193db-0000-4000-8000-000000000001',
  order_number: 'ITP-TEST-PREPAID',
  user_id: null,
  customer_email: 'buyer@example.test',
  customer_name: 'TEST Buyer',
  subtotal: 17.7, tax_amount: 0, shipping_amount: 8.95, discount_amount: 0, total: 26.65,
  status: 'processing', payment_status: 'paid', fulfillment_status: 'unfulfilled',
  payment_method: 'vendor_prepaid', source: 'iamnetwork',
  shipping_address: { address: '1 Test Street', city: 'Decatur', state: 'GA', country: 'US', ...address },
  tracking_number: null, tracking_company: null, shipping_label_url: null, notes: null, internal_notes: null,
  created_at: '2026-12-18T11:52:57Z', updated_at: '2026-12-18T11:52:57Z',
  metadata: { storefront: 'iamnetwork', order_type: 'store' },
  order_items: [],
  ...more
})

async function openManage(order: unknown) {
  api.orders = [order]
  render(<MemoryRouter initialEntries={['/admin/orders?tab=all']}><OrderManagement /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Manage' }))
  const box = (title: RegExp) => screen.getByRole('heading', { name: title }).parentElement!.textContent!
  return { address: box(/Shipping Address|Customer Address/), fulfilment: box(/Fulfilment Method/) }
}

describe('Manage: the shipping address', () => {
  it.each(['line2', 'address2', 'street2'])('shows the apartment when the order calls it %s', async key => {
    const { address } = await openManage(prepaid({ [key]: 'Apt 4B', zip: '30030' }))
    expect(address).toContain('1 Test Street')
    expect(address).toContain('Apt 4B')
  })

  it.each(['zip', 'zipCode', 'postal_code', 'postalCode'])('shows the ZIP when the order calls it %s', async key => {
    const { address } = await openManage(prepaid({ [key]: '30030' }))
    expect(address).toContain('Decatur, GA 30030')
  })

  it.each(['address', 'line1', 'street1', 'address1'])('shows the street when the order calls it %s', async key => {
    const { address } = await openManage(prepaid({ address: undefined, [key]: '9 Elm Road', zip: '30030' }))
    expect(address).toContain('9 Elm Road')
  })

  it('leaves out an empty second line', async () => {
    await openManage(prepaid({ line1: '1 Test Street', line2: null, zip: '30030' }))
    const street = screen.getByText('1 Test Street')
    expect(street.nextElementSibling!.textContent).toBe('Decatur, GA 30030')
  })
})

describe('Manage: the Fulfilment Method box', () => {
  it('says a prepaid order ships, with the shipping the buyer paid', async () => {
    const { fulfilment } = await openManage(prepaid({ zip: '30030' }))
    expect(fulfilment).toContain('Ships to the customer')
    expect(fulfilment).toContain('Customer paid $8.95 shipping')
    expect(fulfilment).not.toMatch(/predates|Check with the customer/)
  })

  it('still says a prepaid order ships when its shipping was $0', async () => {
    const { fulfilment } = await openManage(prepaid({ zip: '30030' }, { shipping_amount: 0 }))
    expect(fulfilment).toContain('Ships to the customer')
    expect(fulfilment).toContain('No shipping charge')
  })

  it('shows the recorded choice when an order has one', async () => {
    const { fulfilment } = await openManage(prepaid({ zip: '30030' }, {
      payment_method: 'stripe', metadata: { shipping: { type: 'pickup', method: 'Local Pickup', amount: 0 } }
    }))
    expect(fulfilment).toContain('Local Pickup')
    expect(fulfilment).not.toContain('Ships to the customer')
  })

  it('keeps the warning on an old store order with nothing recorded', async () => {
    const { fulfilment } = await openManage(prepaid({ zip: '30030' }, { payment_method: 'stripe', metadata: {} }))
    expect(fulfilment).toContain('predates fulfilment-choice tracking')
  })
})
