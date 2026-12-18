// @vitest-environment jsdom
// An approved wholesale buyer must be able to pay (task 5f977c5a). The server takes
// their tier off the total and refuses any other number. The page never knew about
// the tier, so it sent the full price, was refused, and sent the full price again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const INTENT = '/api/stripe/checkout-payment-intent'
const ORDER = '11111111-1111-4111-8111-111111111111'
const items = [{ id: 'line-1', quantity: 2, product: { id: '44444444-4444-4444-8444-444444444444', name: 'A shirt', price: 25, images: [], metadata: {} } }]
const user = { id: 'user-1', email: 'buyer@example.com', firstName: 'A', lastName: 'Buyer', wallet: { itcBalance: 0 } }

const apiFetch = vi.fn()
vi.mock('../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))
vi.mock('../context/CartContext', () => ({
  useCart: () => ({
    state: { items, total: 50 }, clearCart: vi.fn(), appliedCoupon: null, discount: 0, finalTotal: 50,
    applyCoupon: vi.fn(), removeCoupon: vi.fn(), couponLoading: false, restoreFromOrder: vi.fn(),
  }),
}))
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user, refreshProfile: vi.fn() }) }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@stripe/stripe-js', () => ({ loadStripe: () => Promise.resolve(null) }))
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: () => null, PaymentElement: () => null, ExpressCheckoutElement: () => null, useStripe: () => null, useElements: () => null,
}))
vi.mock('../utils/shipping-calculator', async importOriginal => {
  const rate = { id: 'std', name: 'Standard', provider: 'usps', amount: 5, currency: 'USD', estimatedDays: 3, selected: true, type: 'shipping' }
  return {
    ...(await importOriginal<any>()),
    shippingCalculator: { calculateShipping: async () => ({ rates: [rate], selectedRate: rate, freeShippingThreshold: 75, isFreeShipping: false }) },
  }
})

const { default: Checkout } = await import('./Checkout')

const draft = {
  order: {
    id: ORDER, user_id: user.id, payment_status: 'pending', payment_intent_id: 'pi_test', customer_email: user.email, metadata: {},
    shipping_address: { firstName: 'A', lastName: 'Buyer', email: user.email, address: '1 Main St', city: 'Rome', state: 'GA', zipCode: '30161', country: 'US' },
  },
}

/** The server's own arithmetic and its one-cent gate (evaluateCheckoutAmount). */
const server = (wholesaleDiscount: number) => {
  const pricing = { subtotal: 50, discount: wholesaleDiscount, wholesaleDiscount, shipping: 5, tax: 2, taxRate: 0.04, total: 57 - wholesaleDiscount }
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path !== INTENT) return draft
    const sent = JSON.parse(init!.body as string).amount
    if (Math.abs(sent - Math.round(pricing.total * 100)) > 1) {
      throw new Error(`HTTP 400: ${JSON.stringify({ error: 'Order total does not match', pricing })}`)
    }
    return { clientSecret: 'pi_test_secret', paymentIntentId: 'pi_test', orderId: ORDER, pricing }
  })
}
const sentAmounts = () => apiFetch.mock.calls.filter(([p]) => p === INTENT).map(([, init]) => JSON.parse(init.body).amount)
const open = () => render(<MemoryRouter initialEntries={[`/checkout?order=${ORDER}`]}><Checkout /></MemoryRouter>)

beforeEach(() => apiFetch.mockReset())
afterEach(cleanup)

describe('checkout for a wholesale buyer', () => {
  it('lands on the server total with the tier taken off, and shows it', async () => {
    server(12.5)
    open()
    await waitFor(() => expect(sentAmounts().at(-1)).toBe(4450), { timeout: 3000 })
    expect((await screen.findByText('Wholesale discount')).parentElement!.textContent).toContain('-$12.50')
    expect(screen.getAllByText('$44.50').length).toBeGreaterThan(0)
  })

  it('changes nothing for everyone else', async () => {
    server(0)
    open()
    await waitFor(() => expect(sentAmounts().at(-1)).toBe(5700), { timeout: 3000 })
    expect(screen.queryByText('Wholesale discount')).toBeNull()
  })
})
