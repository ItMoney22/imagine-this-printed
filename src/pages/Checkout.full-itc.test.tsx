// @vitest-environment jsdom
// Paying a whole order in ITC, against a route that prices it on the server (task 4d3f88f6). The page
// states what the customer was shown and sends no money figures of its own. A refusal carries the
// server's numbers, and the customer sees them before anything is charged.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const ORDER = '11111111-1111-4111-8111-111111111111'
const INTENT = '/api/stripe/checkout-payment-intent'
const PAY = '/api/wallet/process-full-itc-payment'

const tee = (price: number) => ({
  id: 'line-1',
  quantity: 1,
  product: { id: '44444444-4444-4444-8444-444444444444', name: 'A shirt', price, images: [], metadata: {} },
})

let items: any[] = []
let appliedCoupon: { code: string } | null = null
let discount = 0
const removeCoupon = vi.fn()
const clearCart = vi.fn()
const apiFetch = vi.fn()
const navigate = vi.hoisted(() => vi.fn())

vi.mock('react-router-dom', async importOriginal => ({ ...(await importOriginal<any>()), useNavigate: () => navigate }))
vi.mock('../lib/api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))
vi.mock('../context/CartContext', () => ({
  useCart: () => ({
    state: { items, total: 50 },
    clearCart,
    appliedCoupon,
    discount,
    finalTotal: 50,
    applyCoupon: vi.fn(),
    removeCoupon,
    couponLoading: false,
    restoreFromOrder: vi.fn(),
  }),
}))
const user = { id: 'user-1', email: 'owner@example.com', firstName: 'A', lastName: 'Customer', wallet: { itcBalance: 10_000 } }
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user, refreshProfile: vi.fn() }) }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('@stripe/stripe-js', () => ({ loadStripe: () => Promise.resolve(null) }))
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: () => null,
  PaymentElement: () => null,
  ExpressCheckoutElement: () => null,
  useStripe: () => null,
  useElements: () => null,
}))
vi.mock('../utils/shipping-calculator', async importOriginal => {
  const rate = { id: 'pickup', name: 'Local pickup', provider: 'local', amount: 0, currency: 'USD', estimatedDays: 1, selected: true, type: 'pickup' }
  return {
    ...(await importOriginal<any>()),
    shippingCalculator: {
      calculateShipping: async () => ({ rates: [rate], selectedRate: rate, freeShippingThreshold: 75, isFreeShipping: true }),
    },
  }
})

const { default: Checkout } = await import('./Checkout')

const draft = () => ({
  order: {
    id: ORDER,
    user_id: user.id,
    payment_status: 'pending',
    payment_intent_id: 'pi_test',
    customer_email: user.email,
    shipping_address: { firstName: 'A', lastName: 'Customer', email: user.email, address: '1 Main St', city: 'Portland', state: 'OR', zipCode: '97201', country: 'US' },
    metadata: {},
  },
})

const refusal = (body: Record<string, any>) => new Error(`HTTP 400: ${JSON.stringify(body)}`)
const pricing = (over: Record<string, number> = {}) => ({ subtotal: 25, discount: 0, shipping: 0, tax: 0, taxRate: 0, total: 25, ...over })

/** What each press of Pay sent, in order. */
const payCalls = () =>
  apiFetch.mock.calls.filter(([path]) => path === PAY).map(([, init]) => JSON.parse((init as RequestInit).body as string))

/** Answers Pay with each of `replies` in turn: an Error is thrown, anything else is returned. */
const answerPay = (...replies: unknown[]) => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === INTENT) return { clientSecret: 'pi_test_secret', paymentIntentId: 'pi_test', orderId: ORDER }
    if (path !== PAY) return draft()
    const reply = replies.shift()
    if (reply instanceof Error) throw reply
    return reply
  })
}

const page = () => (
  <MemoryRouter initialEntries={[`/checkout?order=${ORDER}`]}>
    <Checkout />
  </MemoryRouter>
)

/** Opens the draft and picks ITC, ready to press Pay. */
const chooseItc = async () => {
  const view = render(page())
  const radio = (await waitFor(
    () => {
      const found = document.querySelector('input[value="itc_full"]') as HTMLInputElement | null
      expect(found?.disabled).toBe(false)
      return found!
    },
    { timeout: 3000 },
  ))
  fireEvent.click(radio)
  // The rate arrives a moment after the address. Before it, the page has no shipping choice to send.
  await screen.findAllByText(/Local pickup/, undefined, { timeout: 3000 })
  return view
}

const payButton = (itc: string) => screen.findByRole('button', { name: `Pay ${itc} ITC` }, { timeout: 3000 })

beforeEach(() => {
  apiFetch.mockReset()
  removeCoupon.mockReset()
  clearCart.mockReset()
  navigate.mockReset()
  items = [tee(20)]
  appliedCoupon = null
  discount = 0
})

afterEach(cleanup)

describe('what the page sends', () => {
  it('states what the customer was shown and no money figures of its own', async () => {
    answerPay({ success: true, orderId: ORDER })
    await chooseItc()

    fireEvent.click(await payButton('2,000'))
    await waitFor(() => expect(payCalls()).toHaveLength(1))

    const sent = payCalls()[0]
    expect(sent.itcAmount).toBe(2_000)
    expect(sent).toMatchObject({ shippingType: 'pickup', shippingCost: 0 })
    expect(sent).not.toHaveProperty('usdEquivalent')
    expect(sent).not.toHaveProperty('tax')
    expect(sent).not.toHaveProperty('discount')
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/order-success?order_id=${ORDER}`))
    expect(clearCart).toHaveBeenCalled()
  })

  it.each([
    [1.11, '111', 111],
    [0.07, '7', 7],
    [2.24, '224', 224],
    [19.99, '1,999', 1_999],
  ])('a $%s cart states whole cents, with no float dust on top', async (price, shown, stated) => {
    items = [tee(price)]
    answerPay({ success: true, orderId: ORDER })
    await chooseItc()

    fireEvent.click(await payButton(shown))
    await waitFor(() => expect(payCalls()).toHaveLength(1))
    expect(payCalls()[0].itcAmount).toBe(stated)
  })
})

it('an approved wholesale buyer sees and states the price after their tier', async () => {
  answerPay({ success: true, orderId: ORDER })
  const answer = apiFetch.getMockImplementation()!
  apiFetch.mockImplementation(async (path: string, init?: unknown) => {
    const reply = await answer(path, init)
    return path === INTENT ? { ...reply, pricing: pricing({ subtotal: 20, discount: 5, wholesaleDiscount: 5, total: 15 }) } : reply
  })
  await chooseItc()

  fireEvent.click(await payButton('1,500'))
  await waitFor(() => expect(payCalls()).toHaveLength(1))
  expect(payCalls()[0].itcAmount).toBe(1_500)
})

describe('when the server refuses the number', () => {
  it('shows the new total, and the next press states it', async () => {
    answerPay(refusal({ error: 'The total for this order changed, so nothing was charged.', itcAmount: 2_500, pricing: pricing() }), {
      success: true,
      orderId: ORDER,
    })
    await chooseItc()

    fireEvent.click(await payButton('2,000'))

    expect(await screen.findByText(/changed to 2,500 ITC/)).toBeTruthy()
    expect(screen.queryByText(/HTTP 400/)).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
    expect(clearCart).not.toHaveBeenCalled()

    fireEvent.click(await payButton('2,500'))
    await waitFor(() => expect(payCalls()).toHaveLength(2))
    expect(payCalls()[1].itcAmount).toBe(2_500)
    await waitFor(() => expect(navigate).toHaveBeenCalled())
  })

  it('drops the server number once the cart changes', async () => {
    answerPay(refusal({ error: 'changed', itcAmount: 2_500, pricing: pricing() }))
    const view = await chooseItc()

    fireEvent.click(await payButton('2,000'))
    await payButton('2,500')

    items = [tee(30)]
    view.rerender(page())

    expect(await payButton('3,000')).toBeTruthy()
  })

  it('a refused coupon comes off and says why', async () => {
    appliedCoupon = { code: 'SPENT' }
    answerPay(refusal({ error: 'You have already used this coupon', couponError: 'You have already used this coupon', pricing: pricing({ total: 20, subtotal: 20 }) }))
    await chooseItc()

    fireEvent.click(await payButton('2,000'))

    await waitFor(() => expect(removeCoupon).toHaveBeenCalled())
    expect(screen.getAllByText('You have already used this coupon').length).toBeGreaterThan(0)
  })

  it('tax it did not know about moves the customer to card plus ITC credit, with no Pay button', async () => {
    answerPay(refusal({ error: 'changed', itcAmount: 2_080, pricing: pricing({ subtotal: 20, tax: 0.8, taxRate: 0.04, total: 20.8 }) }))
    await chooseItc()

    fireEvent.click(await payButton('2,000'))

    expect(await screen.findByText('Continue with Card + ITC Credit')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Pay .* ITC$/ })).toBeNull()
    expect(screen.queryByText(/changed to/)).toBeNull()
  })

  it('a new total past the balance moves to card rather than leaving a dead end', async () => {
    answerPay(refusal({ error: 'changed', itcAmount: 12_000, pricing: pricing({ subtotal: 120, total: 120 }) }))
    await chooseItc()

    fireEvent.click(await payButton('2,000'))

    await waitFor(() => expect((document.querySelector('input[value="card"]') as HTMLInputElement).checked).toBe(true))
    expect(screen.getByText(/Need 12,000 ITC/)).toBeTruthy()
  })

  it('any other refusal reads as its sentence, never the raw reply', async () => {
    answerPay(refusal({ error: 'Insufficient ITC balance', required: 2_000, available: 5 }))
    await chooseItc()

    fireEvent.click(await payButton('2,000'))

    expect(await screen.findByText('Insufficient ITC balance')).toBeTruthy()
    expect(screen.queryByText(/HTTP 400/)).toBeNull()
  })
})
