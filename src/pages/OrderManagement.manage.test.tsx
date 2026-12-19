// @vitest-environment jsdom
// What Manage tells the person at the press about where an order goes (task f3b9756a).
// Orders from I AM and ZenTress carry line2 and zip; the screen read neither, so a label
// typed from it went out without the apartment.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import OrderManagement from './OrderManagement'
import walletSource from '../../backend/routes/wallet.ts?raw'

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

/** An Etsy sale the way backend/worker/etsy-receipt-ingest.ts writes one. */
const etsy = (more: Record<string, unknown> = {}) => prepaid({ zipCode: '30030' }, {
  order_number: 'ETSY-1234567890', payment_method: 'etsy', source: 'etsy', shipping_amount: 5.99,
  metadata: { etsy_receipt_id: 1234567890, message_from_buyer: null, items: [] },
  ...more
})

/** An order paid in full with coins the way backend/routes/wallet.ts writes one. */
const coins = (choice: Record<string, unknown>, more: Record<string, unknown> = {}) => prepaid({ zipCode: '30030' }, {
  order_number: 'ITP-ITC-TEST', payment_method: 'itc_full', source: 'web', currency: 'ITC', shipping_amount: 0,
  metadata: { payment_method: 'itc_full', itc_payment: { itc_amount: 2500 }, items: [], ...choice },
  ...more
})
const coinPickup = { shipping_type: 'pickup', shipping_method: 'Free Local Pickup', pickup_appointment: { date: '2026-12-21', time: '14:30', notes: 'Blue truck' } }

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

  it('says an Etsy order ships, with the shipping the buyer paid', async () => {
    const { address, fulfilment } = await openManage(etsy())
    expect(fulfilment).toContain('Ships to the customer')
    expect(fulfilment).toContain('Customer paid $5.99 shipping')
    expect(fulfilment).not.toMatch(/predates|Check with the customer/)
    expect(address).toContain('Shipping Address')
  })

  it('says an Etsy order with free shipping still ships', async () => {
    const { fulfilment } = await openManage(etsy({ shipping_amount: 0 }))
    expect(fulfilment).toContain('Ships to the customer')
    expect(fulfilment).toContain('No shipping charge')
  })

  it('shows a coin-paid pickup as a pickup, with its appointment', async () => {
    const { address, fulfilment } = await openManage(coins(coinPickup))
    expect(fulfilment).toContain('Free Local Pickup')
    expect(fulfilment).toContain('Pickup: 2026-12-21 at 14:30')
    expect(fulfilment).toContain('Note: Blue truck')
    expect(fulfilment).not.toMatch(/predates|Ships to the customer/)
    expect(address).toContain('Customer Address (pickup order)')
  })

  it('says so when a coin-paid pickup has no appointment', async () => {
    const { fulfilment } = await openManage(coins({ ...coinPickup, pickup_appointment: { date: null, time: null, notes: null } }))
    expect(fulfilment).toContain('Pickup — no appointment time chosen')
  })

  it('shows the carrier rate a coin-paid order picked, and what its shipping cost', async () => {
    const { address, fulfilment } = await openManage(coins(
      { shipping_type: 'shipping', shipping_method: 'USPS Ground Advantage', pickup_appointment: null }, { shipping_amount: 8.41 }
    ))
    expect(fulfilment).toContain('USPS Ground Advantage')
    expect(fulfilment).toContain('Customer paid $8.41 shipping')
    expect(fulfilment).not.toMatch(/Pickup|predates/)
    expect(address).toContain('Shipping Address')
  })

  it('shows a coin-paid local delivery as a delivery', async () => {
    const { fulfilment } = await openManage(coins(
      { shipping_type: 'delivery', shipping_method: 'Local Delivery', pickup_appointment: null }, { shipping_amount: 10 }
    ))
    expect(fulfilment).toContain('Local Delivery')
    expect(fulfilment).toContain('Customer paid $10.00 shipping')
  })

  // The buyer's browser writes these fields and the server keeps them as sent, so one odd
  // order must not take the whole screen down.
  it('opens a coin-paid order whose choice is not plain text', async () => {
    const { fulfilment } = await openManage(coins({
      shipping_type: 'pickup', shipping_method: { a: 1 }, pickup_appointment: { date: { a: 1 }, time: '14:30', notes: ['x'] }
    }))
    expect(fulfilment).toContain('Local Pickup')
    expect(fulfilment).toContain('Pickup: 14:30')
  })

  it('keeps the warning on a coin-paid order with nothing recorded', async () => {
    const { fulfilment } = await openManage(coins({}))
    expect(fulfilment).toContain('predates fulfilment-choice tracking')
  })

  it.each(['shipping_type', 'shipping_method', 'pickup_appointment'])('the coin checkout still saves %s', key => {
    expect(walletSource).toMatch(new RegExp(`^\\s*${key}: `, 'm'))
  })
})

describe('Manage: the button row', () => {
  // jsdom has no widths: the fit at 390 is measured in a browser (assets/331b09b0/kit/walk.mjs).
  it('lets the row wrap when Refund Order is showing', async () => {
    await openManage(prepaid({ zip: '30030' }))
    const row = screen.getByRole('button', { name: 'Refund Order' }).parentElement!
    expect(row.className).toMatch(/flex-wrap/)
    expect([...row.children].map(b => b.textContent!.trim())).toEqual(['Refund Order', 'Save Changes', 'Cancel'])
  })
})
