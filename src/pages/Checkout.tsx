import React, { useState, useEffect, useMemo, useRef } from 'react'
import { useNavigate, Link, useSearchParams } from 'react-router-dom'
import { useCart } from '../context/CartContext'
import { useAuth } from '../context/SupabaseAuthContext'
import { useToast } from '../hooks/useToast'
import { loadStripe } from '@stripe/stripe-js'
import { Elements, PaymentElement, ExpressCheckoutElement, useStripe, useElements } from '@stripe/react-stripe-js'
import { shippingCalculator, WAREHOUSE_ADDRESS, PICKUP_HOURS, MAX_DELIVERY_RADIUS_MILES, RUSH_FEE, isRushAvailable, getRushUnavailableReason } from '../utils/shipping-calculator'
import { apiFetch } from '../lib/api'
import { FAMILY_WATCH_BOX_ENABLED, LIVE_OPT_IN_LABEL, cartHasOwnPrint } from '../lib/live-print'
import { addonsUnitTotal, lineBasePrice, printLocationLabel } from '../lib/product-kind'
import { garmentTierUpcharge, getGarmentTier } from '../lib/garment-tiers'
import { isBlankGarmentMeta, lineUnitBasePrice } from '../../backend/shared/blank-pricing'
import { BUNDLE_DEAL, bundleTotalCents, isBundleEligible } from '../../backend/shared/promos'
import { isYouthSize, isPlusSize, YOUTH_SIZE_DISCOUNT_DOLLARS, plusSizeUpchargeDollars } from '../../backend/shared/catalog-capability'
import { getLandingUtms } from '../utils/utm'
import { getPendingReferral } from '../utils/referral-capture'
import type { ShippingCalculation } from '../utils/shipping-calculator'
import { getColorName } from '../utils/color-presets'
import { ProgressNote } from '../components/checkout/ProgressNote'
import { STANDARD_FULFILLMENT_DAYS } from '../utils/shipping-calculator'
import { Tag, X, ShoppingBag, Truck, CreditCard, CheckCircle, Shield, Lock, ChevronDown, ArrowLeft, Package, MapPin, Calendar, Clock, Store, AlertCircle, Loader2, Coins, Wallet, Zap } from 'lucide-react'

const stripePromise = loadStripe(import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY)

// Sizes that incur an additional $2.50 upcharge (must match CartContext).
// Module scope so they aren't rebuilt on every Checkout render.
// The plus-size upcharge and the youth discount both come from
// backend/shared/catalog-capability.ts — ONE definition, shared with the cart,
// the server pricing engine and the Etsy variation axis.

// Server-calculated order totals, returned by POST /checkout-payment-intent.
// Tax in particular is authoritative here — the client no longer invents a
// flat rate (see ServerPricing usage below).
interface ServerPricing {
  subtotal: number
  discount: number
  /** The part of `discount` that is the buyer's wholesale tier; 0 or absent for everyone else. */
  wholesaleDiscount?: number
  shipping: number
  tax: number
  taxRate: number
  total: number
}

// apiFetch (src/lib/api.ts) throws `Error("HTTP <status>: <raw body>")` on a
// non-2xx response. checkout-payment-intent's 400 for a stale/mismatched
// amount still carries the authoritative `pricing` breakdown in that body —
// pulling it out here lets the UI resync to the real numbers (see the
// createPaymentIntent catch block) instead of getting stuck.
function extractPricingFromApiError(err: unknown): ServerPricing | null {
  if (!(err instanceof Error)) return null
  const match = err.message.match(/^HTTP \d+: ([\s\S]*)$/)
  if (!match) return null
  try {
    const body = JSON.parse(match[1])
    return body?.pricing ?? null
  } catch {
    return null
  }
}

// Same error body, the other field: the server names a coupon it refused
// (already used, first order only, expired) so the shopper sees why.
function extractCouponErrorFromApiError(err: unknown): string | null {
  if (!(err instanceof Error)) return null
  const match = err.message.match(/^HTTP \d+: ([\s\S]*)$/)
  if (!match) return null
  try {
    const body = JSON.parse(match[1])
    return typeof body?.couponError === 'string' ? body.couponError : null
  } catch {
    return null
  }
}

// Same error body again: the plain sentence the server refused with, so a
// customer never reads the raw "HTTP 400: {...}" text.
function extractRefusalFromApiError(err: unknown): string | null {
  if (!(err instanceof Error)) return null
  const match = err.message.match(/^HTTP \d+: ([\s\S]*)$/)
  if (!match) return null
  try {
    const body = JSON.parse(match[1])
    return typeof body?.error === 'string' ? body.error : null
  } catch {
    return null
  }
}

const ExpressCheckout: React.FC<{ total: number, items: any[], shipping: any, orderId: string }> = ({ orderId }) => {
  const { clearCart } = useCart()
  const navigate = useNavigate()
  const stripe = useStripe()
  const toast = useToast()

  const handleExpressPayment = async (event: any) => {
    const result = await stripe?.confirmPayment({
      elements: event.elements,
      confirmParams: {
        return_url: `${window.location.origin}/order-success?order_id=${orderId}`,
      },
      redirect: 'if_required'
    })

    if (result?.error) {
      console.error('Express payment failed:', result.error)
      toast.error('Payment failed', result.error.message || 'Please try a different payment method.')
      return
    }

    // redirect:'if_required' resolves here (instead of redirecting away) with
    // the PaymentIntent's REAL status. 'succeeded' is the only one that means
    // the charge went through — unconditionally clearing the cart here used
    // to also fire for 'processing' (ACH/bank debits) and 'requires_action',
    // losing the customer's cart before their payment had actually completed.
    // See Watchtower task 6079bd09.
    const status = result?.paymentIntent?.status
    if (status === 'succeeded') {
      clearCart()
      navigate(`/order-success?order_id=${orderId}`)
    } else if (status === 'processing') {
      // Order confirmation page reads the REAL status from the server and
      // shows a "confirming your payment" state — cart intentionally not
      // cleared until that status resolves to 'succeeded'.
      navigate(`/order-success?order_id=${orderId}`)
    } else {
      toast.error(
        'Payment not completed',
        status === 'requires_action' || status === 'requires_confirmation'
          ? 'Your bank needs additional confirmation for this payment. Please try again.'
          : 'Please try a different payment method.'
      )
    }
  }

  return (
    <div className="bg-card rounded-lg shadow p-6 mb-6">
      <h2 className="text-lg font-semibold mb-4">Express Checkout</h2>
      <ExpressCheckoutElement
        options={{
          buttonType: {
            applePay: 'buy',
            googlePay: 'buy'
          },
          layout: {
            maxColumns: 1,
            maxRows: 1
          }
        }}
        onConfirm={handleExpressPayment}
      />
      <div className="mt-4 text-center text-sm text-muted">
        <div className="flex items-center">
          <div className="flex-1 border-t card-border"></div>
          <div className="px-3 text-muted">or pay with card</div>
          <div className="flex-1 border-t card-border"></div>
        </div>
      </div>
    </div>
  )
}

const CheckoutForm: React.FC<{ clientSecret: string, total: number, items: any[], shipping: any, orderId: string }> = ({ orderId }) => {
  const stripe = useStripe()
  const elements = useElements()
  const { clearCart } = useCart()
  const navigate = useNavigate()
  const toast = useToast()
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)

    if (!stripe || !elements) {
      toast.error('Payment unavailable', 'Stripe failed to load. Refresh the page and try again.')
      setLoading(false)
      return
    }

    const { error, paymentIntent } = await stripe.confirmPayment({
      elements,
      confirmParams: {
        return_url: `${window.location.origin}/order-success?order_id=${orderId}`,
      },
      redirect: 'if_required'
    })

    if (error) {
      // Surface the specific decline/auth message so the user knows whether
      // to retry the same card, change card, or contact their bank. The old
      // inline banner was easy to miss on mobile under the Pay button.
      toast.error('Payment failed', error.message || 'Please try a different payment method.')
      setLoading(false)
      return
    }

    // redirect:'if_required' resolves here (instead of redirecting away) with
    // the PaymentIntent's REAL status — 'succeeded' is the only one that
    // means the charge actually went through. ACH/bank-debit methods land in
    // 'processing'; some flows can still come back 'requires_action'. The old
    // code unconditionally showed "Payment successful" and cleared the cart
    // for ANY non-error result, which meant a customer could see a false
    // success message and lose their cart for a payment that hadn't
    // completed. See Watchtower task 6079bd09.
    switch (paymentIntent?.status) {
      case 'succeeded':
        toast.success('Payment successful', 'Redirecting to order confirmation…')
        clearCart()
        navigate(`/order-success?order_id=${orderId}`)
        break
      case 'processing':
        toast.info('Payment processing', "We're confirming your payment — this can take a moment for bank transfers.")
        // Order confirmation page reads the REAL status from the server;
        // cart is intentionally NOT cleared until it resolves to 'succeeded'.
        navigate(`/order-success?order_id=${orderId}`)
        break
      case 'requires_action':
      case 'requires_confirmation':
        toast.error('Additional action required', 'Your bank needs you to confirm this payment. Please try again.')
        break
      default:
        toast.error('Payment not completed', `Payment status: ${paymentIntent?.status || 'unknown'}. Please try again or use a different payment method.`)
    }
    setLoading(false)
  }

  return (
    <div className="space-y-6">
      <ExpressCheckout total={0} items={[]} shipping={{}} orderId={orderId} />

      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-card rounded-lg shadow p-6">
          <h2 className="text-lg font-semibold mb-4">Payment Method</h2>
          <PaymentElement />
        </div>

        <button
          type="submit"
          disabled={loading || !stripe || !elements}
          className="w-full btn-primary disabled:bg-gray-400 disabled:cursor-not-allowed"
        >
          {loading ? 'Processing...' : 'Complete Payment'}
        </button>
      </form>
    </div>
  )
}

// All 50 US States + DC + Territories
const US_STATES = [
  { code: 'AL', name: 'Alabama' }, { code: 'AK', name: 'Alaska' }, { code: 'AZ', name: 'Arizona' },
  { code: 'AR', name: 'Arkansas' }, { code: 'CA', name: 'California' }, { code: 'CO', name: 'Colorado' },
  { code: 'CT', name: 'Connecticut' }, { code: 'DE', name: 'Delaware' }, { code: 'DC', name: 'District of Columbia' },
  { code: 'FL', name: 'Florida' }, { code: 'GA', name: 'Georgia' }, { code: 'HI', name: 'Hawaii' },
  { code: 'ID', name: 'Idaho' }, { code: 'IL', name: 'Illinois' }, { code: 'IN', name: 'Indiana' },
  { code: 'IA', name: 'Iowa' }, { code: 'KS', name: 'Kansas' }, { code: 'KY', name: 'Kentucky' },
  { code: 'LA', name: 'Louisiana' }, { code: 'ME', name: 'Maine' }, { code: 'MD', name: 'Maryland' },
  { code: 'MA', name: 'Massachusetts' }, { code: 'MI', name: 'Michigan' }, { code: 'MN', name: 'Minnesota' },
  { code: 'MS', name: 'Mississippi' }, { code: 'MO', name: 'Missouri' }, { code: 'MT', name: 'Montana' },
  { code: 'NE', name: 'Nebraska' }, { code: 'NV', name: 'Nevada' }, { code: 'NH', name: 'New Hampshire' },
  { code: 'NJ', name: 'New Jersey' }, { code: 'NM', name: 'New Mexico' }, { code: 'NY', name: 'New York' },
  { code: 'NC', name: 'North Carolina' }, { code: 'ND', name: 'North Dakota' }, { code: 'OH', name: 'Ohio' },
  { code: 'OK', name: 'Oklahoma' }, { code: 'OR', name: 'Oregon' }, { code: 'PA', name: 'Pennsylvania' },
  { code: 'RI', name: 'Rhode Island' }, { code: 'SC', name: 'South Carolina' }, { code: 'SD', name: 'South Dakota' },
  { code: 'TN', name: 'Tennessee' }, { code: 'TX', name: 'Texas' }, { code: 'UT', name: 'Utah' },
  { code: 'VT', name: 'Vermont' }, { code: 'VA', name: 'Virginia' }, { code: 'WA', name: 'Washington' },
  { code: 'WV', name: 'West Virginia' }, { code: 'WI', name: 'Wisconsin' }, { code: 'WY', name: 'Wyoming' },
  { code: 'AS', name: 'American Samoa' }, { code: 'GU', name: 'Guam' }, { code: 'MP', name: 'Northern Mariana Islands' },
  { code: 'PR', name: 'Puerto Rico' }, { code: 'VI', name: 'U.S. Virgin Islands' }
]

const Checkout: React.FC = () => {
  const { state, clearCart, appliedCoupon, discount, finalTotal, applyCoupon, removeCoupon, couponLoading, restoreFromOrder } = useCart()
  const { user, refreshProfile } = useAuth()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [clientSecret, setClientSecret] = useState('')
  // Phones fold the order summary into one row above the form (approved mock 0c21434e).
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [paymentIntentId, setPaymentIntentId] = useState('')
  const [orderId, setOrderId] = useState('')
  // Guards against createPaymentIntent firing twice concurrently (e.g. two
  // dependency changes in quick succession before paymentIntentId/orderId
  // state commits) — without it, both calls take the "create new" branch and
  // mint two Stripe PaymentIntents + two draft orders for the same cart.
  // Idempotency requirement — see task handoff.
  const creatingPaymentIntentRef = useRef(false)
  const [shippingCalculation, setShippingCalculation] = useState<ShippingCalculation | null>(null)
  const [loadingShipping, setLoadingShipping] = useState(false)
  const [processingITCPayment, setProcessingITCPayment] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const [couponCode, setCouponCode] = useState('')
  const [couponError, setCouponError] = useState<string | null>(null)
  // ITC Store Credit state
  const [itcCreditAmount, setItcCreditAmount] = useState<number>(0)
  const [applyingITCCredit, setApplyingITCCredit] = useState(false)
  const [itcCreditError, setItcCreditError] = useState<string | null>(null)
  // Draft order loading state
  const [loadingDraftOrder, setLoadingDraftOrder] = useState(false)
  const [draftOrderError, setDraftOrderError] = useState<string | null>(null)
  // Payment method selection: 'card' | 'itc_full'
  const [paymentMethod, setPaymentMethod] = useState<'card' | 'itc_full'>('card')
  const [processingFullITC, setProcessingFullITC] = useState(false)
  // Server-calculated tax/discount/shipping/total, refreshed on every
  // checkout-payment-intent response (success or the amount-mismatch 400).
  const [serverPricing, setServerPricing] = useState<ServerPricing | null>(null)
  // The product cost in ITC from the server's last refusal. The cart only holds
  // a copy of each price, so once the server has said otherwise its number is
  // the one to show and to state, until the order changes.
  const [serverProductItc, setServerProductItc] = useState<number | null>(null)
  const [formData, setFormData] = useState({
    email: '',
    firstName: '',
    lastName: '',
    address: '',
    city: '',
    state: '',
    zipCode: '',
    country: 'US'
  })
  // Local pickup appointment state
  const [pickupDate, setPickupDate] = useState('')
  const [pickupTime, setPickupTime] = useState('')
  const [pickupNotes, setPickupNotes] = useState('')
  // Rush upgrade (next-business-day pickup/delivery for a flat fee, pre-2PM ET only)
  const [rushSelected, setRushSelected] = useState(false)
  // Optional, off unless the customer ticks it. Rides the order to the print queue.
  const [liveOptIn, setLiveOptIn] = useState(false)
  // What the last payment-intent call carried. Null until the first one goes out.
  const liveOptInSentRef = useRef<boolean | null>(null)
  const [paymentIntentCallsDone, setPaymentIntentCallsDone] = useState(0)

  // Pre-fill form with user profile data
  useEffect(() => {
    if (user) {
      setFormData(prev => ({
        ...prev,
        email: user.email || prev.email,
        firstName: user.firstName || prev.firstName,
        lastName: user.lastName || prev.lastName
      }))
    }
  }, [user])

  // Load draft order from URL parameter if present
  useEffect(() => {
    const draftOrderId = searchParams.get('order')
    if (draftOrderId && user) {
      loadDraftOrder(draftOrderId)
    }
  }, [searchParams, user])

  const loadDraftOrder = async (draftOrderId: string) => {
    setLoadingDraftOrder(true)
    setDraftOrderError(null)
    try {
      // Fetch the order details
      const result = await apiFetch(`/api/orders/${draftOrderId}`)
      const order = result?.order

      if (!order) {
        setDraftOrderError('Order not found')
        return
      }

      // Check if order belongs to current user. Guest drafts have a null
      // user_id — `null !== undefined` used to flag a guest's own draft as
      // foreign; treat unowned drafts as resumable by anyone holding the link.
      if (order.user_id && order.user_id !== user?.id) {
        setDraftOrderError('This order does not belong to your account')
        return
      }

      // Check if order is already paid
      if (order.payment_status === 'paid') {
        setDraftOrderError('This order has already been paid')
        navigate(`/order-success?order_id=${draftOrderId}`)
        return
      }

      // Set the order ID for payment
      setOrderId(draftOrderId)
      setLiveOptIn(order.metadata?.live_opt_in === true)

      // If order has a payment intent, use it. The orders column is
      // payment_intent_id (NOT stripe_payment_intent_id) — reading the wrong
      // key meant the backend's update-existing-order path (which requires
      // BOTH existingPaymentIntentId and existingOrderId) never fired, so
      // paying a draft created a duplicate order and left the draft unpaid.
      const existingIntentId = order.payment_intent_id || order.stripe_payment_intent_id
      if (existingIntentId) {
        setPaymentIntentId(existingIntentId)
      }

      // Pre-fill shipping address from order if available
      if (order.shipping_address) {
        const addr = order.shipping_address
        setFormData(prev => ({
          ...prev,
          firstName: addr.firstName || addr.first_name || prev.firstName,
          lastName: addr.lastName || addr.last_name || prev.lastName,
          email: addr.email || order.customer_email || prev.email,
          address: addr.address || addr.line1 || prev.address,
          city: addr.city || prev.city,
          state: addr.state || prev.state,
          zipCode: addr.zipCode || addr.zip || addr.postal_code || prev.zipCode,
          country: addr.country || 'US'
        }))
      }

      // Restore cart items from order metadata if cart is empty
      if (state.items.length === 0 && order.metadata?.items) {
        if (typeof restoreFromOrder === 'function') {
          restoreFromOrder(order.metadata.items)
        }
      }

      console.log('[checkout] Loaded draft order:', draftOrderId)
    } catch (error: any) {
      console.error('[checkout] Error loading draft order:', error)
      setDraftOrderError(error.message || 'Failed to load order')
    } finally {
      setLoadingDraftOrder(false)
    }
  }

  // Calculate totals based on payment methods (including plus size upcharge)
  const { usdItems, itcItems, usdTotal, itcTotal, requiresITCPayment, requiresUSDPayment, plusSizeUpcharge, youthDiscount } = useMemo(() => {
    const usdItems = state.items.filter(item => !item.paymentMethod || item.paymentMethod === 'usd')
    const itcItems = state.items.filter(item => item.paymentMethod === 'itc')

    // Calculate base total (blank garments price per size + colour off their
    // own table — backend/shared/blank-pricing.ts; mirrors CartContext)
    // The "2 for $25" deal is pooled across every eligible line exactly like
    // CartContext.calculateTotal and the server's computeSubtotalCents (blanks
    // never qualify). Without this the page asked for $50 against a $25 cart.
    const isBundleLine = (item: (typeof usdItems)[number]) =>
      !isBlankGarmentMeta(item.product.metadata) && isBundleEligible(item.product)
    const bundleQty = usdItems.reduce((sum, item) => sum + (isBundleLine(item) ? item.quantity : 0), 0)
    const usdBaseTotal =
      usdItems.reduce(
        (sum, item) => sum + (isBundleLine(item) ? 0 : lineBasePrice(item.product, item.selectedSize, item.selectedColor) * item.quantity),
        0
      ) + bundleTotalCents(bundleQty, BUNDLE_DEAL.priceCents) / 100
    const itcBaseTotal = itcItems.reduce((sum, item) => sum + (lineBasePrice(item.product, item.selectedSize, item.selectedColor) * item.quantity), 0)

    // Add-on upsells (e.g. metal-art easel stand / wall mount), priced per unit.
    const usdAddonsTotal = usdItems.reduce((sum, item) => sum + addonsUnitTotal(item.selectedAddons) * item.quantity, 0)
    const itcAddonsTotal = itcItems.reduce((sum, item) => sum + addonsUnitTotal(item.selectedAddons) * item.quantity, 0)
    const itcTotal = itcBaseTotal + itcAddonsTotal

    // Calculate plus size upcharge for USD items (never for blanks — their
    // 2XL+ price is already in the table)
    const plusSizeUpcharge = usdItems.reduce((sum, item) => {
      if (!isBlankGarmentMeta(item.product.metadata) && isPlusSize(item.selectedSize)) {
        return sum + (plusSizeUpchargeDollars(item.selectedSize) * item.quantity)
      }
      return sum
    }, 0)

    // Garment quality tier upcharge (mirrors CartContext + order-pricing.ts).
    const usdTierTotal = usdItems.reduce((sum, item) => sum + garmentTierUpcharge(item.selectedTier) * item.quantity, 0)

    // Youth-size discount, $3 off per unit (mirrors CartContext +
    // order-pricing.ts). Never for blanks — their size price is already the
    // whole answer — and capped per unit at everything else that unit costs,
    // which is how the server's Math.max(0, ...) floor behaves. This is the
    // only negative term in the total, so the cap is what keeps this page
    // inside the 1-cent tolerance the server re-price gate enforces.
    const youthDiscount = usdItems.reduce((sum, item) => {
      // Bundle lines never earn the youth markdown (flat promo price; mirrors CartContext + server).
      if (isBlankGarmentMeta(item.product.metadata) || isBundleLine(item) || !isYouthSize(item.selectedSize)) return sum
      const otherPerUnit =
        lineBasePrice(item.product, item.selectedSize, item.selectedColor) +
        plusSizeUpchargeDollars(item.selectedSize) +
        garmentTierUpcharge(item.selectedTier) +
        addonsUnitTotal(item.selectedAddons)
      return sum + Math.min(YOUTH_SIZE_DISCOUNT_DOLLARS, otherPerUnit) * item.quantity
    }, 0)

    // USD total includes plus size upcharge + tier upcharge + add-ons, less
    // the youth discount. Rounded to whole cents: this is the first
    // subtraction in the total and float dust here fails the server's
    // 1-cent match.
    const usdTotal = Math.round((usdBaseTotal + plusSizeUpcharge + usdTierTotal + usdAddonsTotal - youthDiscount) * 100) / 100

    return {
      usdItems,
      itcItems,
      usdTotal,
      itcTotal,
      requiresITCPayment: itcItems.length > 0,
      requiresUSDPayment: usdItems.length > 0,
      plusSizeUpcharge,
      youthDiscount,
    }
  }, [state.items])

  const subtotal = state.total
  // Rush upgrade applies only to pickup/local delivery, and only before the
  // 2 PM ET warehouse cutoff. It's a paid add-on, so it stacks on top of the
  // base rate even when a free-shipping coupon zeroes standard shipping.
  const selectedRate = shippingCalculation?.selectedRate
  const rushAvailable = isRushAvailable()
  const rushEligible = !!selectedRate?.rushEligible && (selectedRate?.type === 'pickup' || selectedRate?.type === 'delivery')
  const rushActive = rushSelected && rushEligible && rushAvailable
  const rushFee = rushActive ? RUSH_FEE : 0
  const showLiveOptIn = FAMILY_WATCH_BOX_ENABLED && cartHasOwnPrint(state.items)
  const wantLiveOptIn = showLiveOptIn && liveOptIn
  // If free_shipping coupon is applied, the base shipping is $0 (rush still adds)
  const baseShipping = selectedRate?.amount || 0
  const shipping = (appliedCoupon?.freeShipping ? 0 : baseShipping) + rushFee
  // Tax is calculated server-side (US state rate table, keyed off the
  // shipping address) and reflected back from checkout-payment-intent — the
  // client never invents a flat rate. Shows $0 until the first server
  // round-trip resolves, same as the pre-address state in Cart.tsx.
  const tax = serverPricing?.tax ?? 0
  // ITC credit converts to USD at rate of 1 ITC = $0.01
  const itcCreditUSD = itcCreditAmount * 0.01
  // Only the server knows a buyer's wholesale tier. Leaving it out of the total kept
  // the server refusing the amount, so an approved buyer could never pay by card.
  const wholesaleDiscount = serverPricing?.wholesaleDiscount ?? 0
  const totalUSD = Math.max(0, usdTotal + shipping + tax - itcCreditUSD - wholesaleDiscount)
  const totalITC = itcTotal

  // Calculate max ITC that can be applied (user's balance, capped at order total in ITC)
  const userItcBalance = user?.wallet?.itcBalance || 0
  const maxItcCredit = Math.min(userItcBalance, Math.ceil((usdTotal + shipping + tax) / 0.01))

  // Debounce shipping recalc — every keystroke into address/city/state/zip
  // used to fire `calculateShipping`, and on a real address that hits the
  // Google Maps Distance Matrix API per call. 350ms is the sweet spot:
  // long enough to coalesce typing, short enough that the UI updates
  // before the user looks at the shipping line.
  useEffect(() => {
    if (state.items.length === 0) return
    const handle = setTimeout(() => {
      calculateShipping()
    }, 350)
    return () => clearTimeout(handle)
  }, [state.items, formData.address, formData.city, formData.state, formData.zipCode, formData.country])

  useEffect(() => {
    if (state.items.length > 0 && shippingCalculation && requiresUSDPayment) {
      createPaymentIntent()
    }
  }, [state.items, totalUSD, shippingCalculation, requiresUSDPayment, discount, itcCreditAmount, rushSelected])

  // A number the server gave for one order says nothing about a changed one.
  useEffect(() => {
    setServerProductItc(null)
  }, [state.items, discount, selectedRate?.id, formData.state, formData.zipCode])

  // The box never changes the total, so nothing else re-fires a save for it, and a
  // tick while a call is in flight is dropped by the guard in createPaymentIntent.
  // Checking again as each call lands means the order always ends up with what the
  // box shows. The first call carries the box itself.
  useEffect(() => {
    if (liveOptInSentRef.current === null || liveOptInSentRef.current === wantLiveOptIn) return
    createPaymentIntent()
  }, [wantLiveOptIn, paymentIntentCallsDone])

  const calculateShipping = async () => {
    // Address-first: don't quote shipping until the customer has entered a full
    // address. We used to fall back to a default Los Angeles address, which
    // showed rates for the wrong destination before anything was typed.
    if (!formData.address || !formData.city || !formData.state || !formData.zipCode) {
      setShippingCalculation(null)
      return
    }

    setLoadingShipping(true)
    try {
      const shippingAddress = {
        name: `${formData.firstName} ${formData.lastName}`.trim(),
        address1: formData.address,
        city: formData.city,
        state: formData.state,
        zip: formData.zipCode,
        country: formData.country,
        email: formData.email
      }

      const calculation = await shippingCalculator.calculateShipping(state.items, shippingAddress, state.total)
      setShippingCalculation(calculation)
    } catch (error) {
      console.error('Error calculating shipping:', error)
    } finally {
      setLoadingShipping(false)
    }
  }

  const handleApplyCoupon = async () => {
    if (!couponCode.trim()) return
    setCouponError(null)
    const result = await applyCoupon(couponCode.trim(), user?.id, formData.email)
    if (!result.success) {
      setCouponError(result.error || 'Failed to apply coupon')
    } else {
      setCouponCode('')
    }
  }

  const handleRemoveCoupon = () => {
    removeCoupon()
    setCouponError(null)
  }

  // A code applied before the email was typed is re-checked once we know who
  // is buying (first-order-only and one-per-customer codes depend on it).
  const handleEmailBlur = async () => {
    if (!appliedCoupon || !formData.email.trim()) return
    const result = await applyCoupon(appliedCoupon.code, user?.id, formData.email)
    if (!result.success) {
      removeCoupon()
      setCouponError(result.error || 'This code no longer applies')
    }
  }

  const createPaymentIntent = async () => {
    // Skip a re-entrant call rather than firing a second request in
    // parallel — see creatingPaymentIntentRef declaration above. The
    // effect that calls this re-fires on the next relevant state change
    // regardless, so a skipped call isn't lost, just deferred.
    if (creatingPaymentIntentRef.current) return
    creatingPaymentIntentRef.current = true
    try {
      // totalUSD already has itcCreditUSD deducted
      const discountedTotal = Math.max(0, totalUSD - discount)
      console.log('[checkout] createPaymentIntent called', { totalUSD, discount, discountedTotal, requiresUSDPayment, shippingCalculation: !!shippingCalculation })
      // Stripe minimum is 50 cents
      if (discountedTotal < 0.50) {
        console.log('[checkout] Order total too low for Stripe payment:', discountedTotal)
        // If ITC covers the whole order, we can skip Stripe
        if (itcCreditAmount > 0 && discountedTotal === 0) {
          setClientSecret('') // Clear any existing payment intent
        }
        return
      }
      // Get selected shipping method info
      const selectedShipping = shippingCalculation?.selectedRate
      const isLocalPickup = selectedShipping?.type === 'pickup'
      const isLocalDelivery = selectedShipping?.type === 'delivery'

      liveOptInSentRef.current = wantLiveOptIn
      const data = await apiFetch('/api/stripe/checkout-payment-intent', {
        method: 'POST',
        body: JSON.stringify({
          amount: Math.round(discountedTotal * 100),
          currency: 'usd',
          items: usdItems,
          shipping: formData,
          couponCode: appliedCoupon?.code,
          discount: discount,
          userId: user?.id || null,
          shippingCost: shipping,
          tax: tax,
          itcCreditAmount: itcCreditAmount,
          itcCreditUSD: itcCreditUSD,
          // Shipping method details (shippingCost above already includes the
          // rush surcharge when applicable). Tag the method name so the
          // fulfillment team sees the next-day promise on the order.
          shippingMethod: `${selectedShipping?.name || 'Standard'}${rushActive ? ' — Rush (Next Business Day)' : ''}`,
          shippingType: selectedShipping?.type || 'shipping',
          // Signed carrier quote (Watchtower task 188ead33 GAP 2) — only
          // standard carrier rates carry one; pickup/delivery are already
          // fully server-derived and don't need it. The server verifies this
          // instead of trusting `shippingCost` above.
          shippingQuoteToken: selectedShipping?.type === 'shipping' ? selectedShipping?.token : undefined,
          rush: rushActive,
          rushFee: rushFee,
          // Local pickup appointment info
          pickupAppointment: isLocalPickup ? {
            date: pickupDate || null,
            time: pickupTime || null,
            notes: pickupNotes || null
          } : null,
          isLocalDelivery: isLocalDelivery,
          // Pass existing payment intent ID to update instead of create new
          existingPaymentIntentId: paymentIntentId || undefined,
          existingOrderId: orderId || undefined,
          // Last-touch landing UTMs captured before React mounted (see
          // src/utils/utm.ts) — null when this visitor has no known campaign.
          attribution: getLandingUtms(),
          // The ?ref= link this visitor came through (src/utils/referral-capture.ts):
          // a store owner's code pays her a cut once this order is paid.
          referralCode: getPendingReferral()?.code ?? null,
          liveOptIn: wantLiveOptIn
        }),
      })

      console.log('[checkout] Payment intent API response:', data)
      if (data.pricing) {
        setServerPricing(data.pricing)
      }
      if (data.clientSecret) {
        console.log('[checkout] Setting clientSecret')
        setClientSecret(data.clientSecret)
        if (data.paymentIntentId) {
          setPaymentIntentId(data.paymentIntentId)
        }
        if (data.orderId) {
          setOrderId(data.orderId)
        }
      } else {
        console.error('No client secret received:', data)
      }
    } catch (error) {
      console.error('Error creating payment intent:', error)
      // The server rejects a stale/mismatched amount with 400, but still
      // returns its authoritative pricing (tax in particular — see the `tax`
      // definition above). Picking it up here lets the totals re-render with
      // the real numbers, which changes `totalUSD` and automatically retries
      // via the effect below instead of leaving checkout stuck.
      const serverPricingFromError = extractPricingFromApiError(error)
      if (serverPricingFromError) {
        setServerPricing(serverPricingFromError)
      }
      const refusedCoupon = extractCouponErrorFromApiError(error)
      if (refusedCoupon) {
        removeCoupon()
        setCouponError(refusedCoupon)
      }
    } finally {
      creatingPaymentIntentRef.current = false
      setPaymentIntentCallsDone(n => n + 1)
    }
  }

  // Mixed-cart ITC checkout is currently unwired. The original implementation
  // POSTed to /api/wallet/process-itc-payment, which doesn't exist on the
  // backend (verified by grep across 3 audit cycles). Worse: nothing in the
  // codebase ever sets `paymentMethod: 'itc'` on a cart item, so this branch
  // is dead today regardless. Rather than silently 404, surface a clear error
  // until product decides whether to (a) wire a backend route OR (b) remove
  // the mixed-cart UI scaffolding entirely. Full-cart ITC checkout still works
  // through handleProductITCPayment + /api/wallet/process-full-itc-payment.
  const handleITCPayment = async () => {
    setPaymentError(
      'Mixed-cart ITC checkout is not currently available. To pay with ITC, please ensure all items in your cart support ITC payment, or use a card.'
    )
    console.warn(
      '[checkout] handleITCPayment invoked but mixed-cart ITC is unwired. ' +
      'No paymentMethod==="itc" items should exist; investigate cart state.'
    )
  }

  // Calculate product cost in ITC (1 ITC = $0.01) - ITC only covers product cost, NOT shipping/tax.
  // Rounded on whole cents: dividing by 0.01 made a $1.11 cart 112 ITC, and the
  // server refuses any number that isn't its own.
  const productCostAfterDiscount = Math.max(0, usdTotal - discount - wholesaleDiscount)
  const productCostInITC = serverProductItc ?? Math.round(productCostAfterDiscount * 100)
  const shippingAndTaxUSD = shipping + tax
  const canPayProductsWithITC = user && userItcBalance >= productCostInITC && productCostInITC > 0

  // Handle paying product cost with ITC (shipping/tax still requires card)
  const handleProductITCPayment = async () => {
    if (!user) {
      setPaymentError('Please sign in to use ITC wallet')
      return
    }

    if (!canPayProductsWithITC) {
      setPaymentError(`Insufficient ITC balance. You need ${productCostInITC.toLocaleString()} ITC but have ${userItcBalance.toLocaleString()} ITC`)
      return
    }

    // Validate shipping info
    if (!formData.email || !formData.firstName || !formData.lastName || !formData.address || !formData.city || !formData.state || !formData.zipCode) {
      setPaymentError('Please fill in all shipping information')
      return
    }

    // If there's shipping/tax, user needs to pay that with card
    if (shippingAndTaxUSD > 0) {
      setPaymentError(`ITC covers product cost only. You'll need to pay $${shippingAndTaxUSD.toFixed(2)} (shipping + tax) with card.`)
      // Switch to card payment method to show Stripe form
      setPaymentMethod('card')
      // Apply max ITC as store credit instead
      setItcCreditAmount(productCostInITC)
      return
    }

    setProcessingFullITC(true)
    setPaymentError(null)

    try {
      // The server prices this order itself and charges that. itcAmount is what
      // the customer was shown: it is only checked, and a mismatch is refused.
      const response = await apiFetch('/api/wallet/process-full-itc-payment', {
        method: 'POST',
        body: JSON.stringify({
          items: state.items,
          itcAmount: productCostInITC,
          shipping: formData,
          shippingCost: shipping,
          shippingQuoteToken: selectedRate?.type === 'shipping' ? selectedRate?.token : undefined,
          couponCode: appliedCoupon?.code,
          shippingMethod: shippingCalculation?.selectedRate?.name || 'Standard',
          shippingType: shippingCalculation?.selectedRate?.type || 'shipping',
          pickupAppointment: shippingCalculation?.selectedRate?.type === 'pickup' ? {
            date: pickupDate || null,
            time: pickupTime || null,
            notes: pickupNotes || null
          } : null,
          attribution: getLandingUtms(),
          liveOptIn: wantLiveOptIn
        }),
      })

      if (response && response.success) {
        clearCart()
        // Refresh user profile to update wallet balance
        if (refreshProfile) {
          await refreshProfile()
        }
        navigate(`/order-success?order_id=${response.orderId}`)
      } else {
        setPaymentError(response.error || 'Failed to process ITC payment')
      }
    } catch (error: any) {
      console.error('ITC payment error:', error)
      const pricing = extractPricingFromApiError(error)
      const refusedCoupon = extractCouponErrorFromApiError(error)
      if (pricing) setServerPricing(pricing)
      if (refusedCoupon) {
        removeCoupon()
        setCouponError(refusedCoupon)
        setPaymentError(refusedCoupon)
      } else if (pricing) {
        const newCost = Math.round((pricing.subtotal - pricing.discount) * 100)
        setServerProductItc(newCost)
        // Past the balance, this box closes and only the card can finish the order.
        if (newCost > userItcBalance) setPaymentMethod('card')
        // Shipping or tax brings up its own notice with the way forward.
        setPaymentError(
          shipping + pricing.tax > 0
            ? null
            : `The total for this order changed to ${newCost.toLocaleString()} ITC. Nothing was charged. Check it, then press Pay again.`
        )
      } else {
        setPaymentError(extractRefusalFromApiError(error) || 'Failed to process ITC payment')
      }
    } finally {
      setProcessingFullITC(false)
    }
  }

  const handleShippingRateChange = (rateId: string) => {
    if (!shippingCalculation) return

    // Reset the rush upgrade whenever the option changes — a carrier rate isn't
    // rush-eligible, and we don't want a stale $7.99 carried over.
    setRushSelected(false)

    const updatedRates = shippingCalculation.rates.map(rate => ({
      ...rate,
      selected: rate.id === rateId
    }))

    const nextSelected = updatedRates.find(rate => rate.selected)

    setShippingCalculation({
      ...shippingCalculation,
      rates: updatedRates,
      selectedRate: nextSelected
    })
  }

  if (state.items.length === 0) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <div className="w-24 h-24 mx-auto mb-6 rounded-full bg-gradient-to-br from-purple-100 to-pink-100 flex items-center justify-center">
            <ShoppingBag className="w-12 h-12 text-purple-500" />
          </div>
          <h2 className="text-2xl font-bold text-text mb-3">Your cart is empty</h2>
          <p className="text-muted mb-8">
            Looks like you haven't added anything to your cart yet. Discover our amazing custom printed products!
          </p>
          <div className="space-y-3">
            <button
              onClick={() => navigate('/catalog')}
              className="w-full btn-primary flex items-center justify-center gap-2"
            >
              <Package className="w-5 h-5" />
              Browse Products
            </button>
            <Link
              to="/imagination-station"
              className="block w-full py-3 px-4 bg-gradient-to-r from-purple-600/20 to-pink-600/20 border border-purple-500/30 text-purple-400 rounded-lg font-medium hover:from-purple-600/30 hover:to-pink-600/30 transition-colors"
            >
              Create Custom Design
            </Link>
          </div>
        </div>
      </div>
    )
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setFormData({
      ...formData,
      [e.target.name]: e.target.value
    })
  }

  // Determine current step based on filled data
  const currentStep = !formData.email ? 1 : !formData.address ? 2 : 3

  // Address-first gate: shipping options only appear once the full address is in.
  const addressComplete = !!(formData.address && formData.city && formData.state && formData.zipCode)

  return (
    <div className="min-h-screen bg-bg">
      {/* Header with back button */}
      <div className="bg-card border-b border-border sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <button
              onClick={() => navigate('/cart')}
              className="flex items-center gap-2 text-muted hover:text-text transition-colors"
            >
              <ArrowLeft className="w-5 h-5" />
              <span className="hidden sm:inline">Back to cart</span>
            </button>
            <h1 className="font-display text-2xl text-text">Checkout</h1>
            <div className="flex items-center gap-1 text-primary text-sm font-semibold">
              <Lock className="w-4 h-4" />
              <span className="hidden sm:inline">Secure</span>
            </div>
          </div>
        </div>
      </div>

      {/* Progress Steps */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        <div className="flex items-center justify-center mb-8">
          <div className="flex items-center gap-2 sm:gap-4">
            {/* Step 1: Contact */}
            <div className={`flex items-center gap-2 ${currentStep >= 1 ? 'text-primary' : 'text-muted'}`}>
              <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
                currentStep > 1 ? 'bg-primary text-white' : currentStep === 1 ? 'bg-primary text-white' : 'bg-card border border-border text-muted'
              }`}>
                {currentStep > 1 ? <CheckCircle className="w-5 h-5" /> : '1'}
              </div>
              <span className="hidden sm:inline text-sm font-medium">Contact</span>
            </div>
            <div className={`w-8 sm:w-16 h-0.5 ${currentStep > 1 ? 'bg-primary' : 'bg-border'}`} />

            {/* Step 2: Shipping */}
            <div className={`flex items-center gap-2 ${currentStep >= 2 ? 'text-primary' : 'text-muted'}`}>
              <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
                currentStep > 2 ? 'bg-primary text-white' : currentStep === 2 ? 'bg-primary text-white' : 'bg-card border border-border text-muted'
              }`}>
                {currentStep > 2 ? <CheckCircle className="w-5 h-5" /> : <Truck className="w-4 h-4" />}
              </div>
              <span className="hidden sm:inline text-sm font-medium">Shipping</span>
            </div>
            <div className={`w-8 sm:w-16 h-0.5 ${currentStep > 2 ? 'bg-primary' : 'bg-border'}`} />

            {/* Step 3: Payment */}
            <div className={`flex items-center gap-2 ${currentStep >= 3 ? 'text-primary' : 'text-muted'}`}>
              <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
                currentStep === 3 ? 'bg-primary text-white' : 'bg-card border border-border text-muted'
              }`}>
                <CreditCard className="w-4 h-4" />
              </div>
              <span className="hidden sm:inline text-sm font-medium">Payment</span>
            </div>
          </div>
        </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <div>
          <div className="space-y-6">
            {/* Contact Information */}
            <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                  <span className="font-bold text-sm">1</span>
                </div>
                <h2 className="font-display text-xl text-text">Contact Information</h2>
              </div>
              {!user && (
                <p className="text-sm text-muted mb-4 -mt-1">
                  Checking out as a guest — your confirmation goes to the email below.{' '}
                  <button
                    type="button"
                    onClick={() => navigate('/login?redirect=/checkout')}
                    className="text-primary hover:text-secondary font-medium underline underline-offset-2"
                  >
                    Sign in
                  </button>{' '}
                  to earn points and track orders.
                </p>
              )}
              <div className="space-y-4">
                <input
                  type="email"
                  name="email"
                  value={formData.email}
                  onChange={handleInputChange}
                  onBlur={handleEmailBlur}
                  placeholder="Email address"
                  required
                  className="w-full px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
              </div>
            </div>

            {/* Shipping Address */}
            <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                  <span className="font-bold text-sm">2</span>
                </div>
                <h2 className="font-display text-xl text-text">Shipping Address</h2>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <input
                  type="text"
                  name="firstName"
                  value={formData.firstName}
                  onChange={handleInputChange}
                  placeholder="First name"
                  required
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <input
                  type="text"
                  name="lastName"
                  value={formData.lastName}
                  onChange={handleInputChange}
                  placeholder="Last name"
                  required
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <input
                  type="text"
                  name="address"
                  value={formData.address}
                  onChange={handleInputChange}
                  placeholder="Address"
                  required
                  className="md:col-span-2 px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <input
                  type="text"
                  name="city"
                  value={formData.city}
                  onChange={handleInputChange}
                  placeholder="City"
                  required
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <select
                  name="state"
                  value={formData.state}
                  onChange={handleInputChange}
                  required
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary bg-bg text-text"
                >
                  <option value="">Select State</option>
                  {US_STATES.map(state => (
                    <option key={state.code} value={state.code}>{state.name}</option>
                  ))}
                </select>
                <input
                  type="text"
                  name="zipCode"
                  value={formData.zipCode}
                  onChange={handleInputChange}
                  placeholder="ZIP Code"
                  required
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <select
                  name="country"
                  value={formData.country}
                  onChange={handleInputChange}
                  className="px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  <option value="US">United States</option>
                  <option value="CA">Canada</option>
                </select>
              </div>
            </div>

            {/* Shipping Options */}
            {!addressComplete ? (
              <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                    <span className="font-bold text-sm">3</span>
                  </div>
                  <h2 className="font-display text-xl text-text">Shipping Options</h2>
                </div>
                <p className="text-sm text-muted flex items-center gap-2 mt-3">
                  <MapPin className="w-4 h-4 text-muted flex-shrink-0" />
                  Enter your shipping address above to see pickup, delivery, and live shipping rates.
                </p>
              </div>
            ) : !shippingCalculation ? (
              <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                    <span className="font-bold text-sm">3</span>
                  </div>
                  <h2 className="font-display text-xl text-text">Shipping Options</h2>
                </div>
                <ProgressNote title="Getting live shipping rates" detail="Pickup, local delivery and carrier prices for your address." />
              </div>
            ) : (
              <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                    <span className="font-bold text-sm">3</span>
                  </div>
                  <h2 className="font-display text-xl text-text">Shipping Options</h2>
                </div>
                {loadingShipping ? (
                  <ProgressNote title="Getting live shipping rates" detail="Pickup, local delivery and carrier prices for your address." />
                ) : (
                  <div className="space-y-3">
                    {shippingCalculation.rates.map((rate) => (
                      <div key={rate.id}>
                        <label
                          className={`flex items-start justify-between p-4 border rounded-lg transition-colors ${
                            rate.disabled
                              ? 'opacity-60 cursor-not-allowed border-slate-300 bg-slate-50'
                              : rate.selected
                                ? 'border-purple-500 bg-purple-500/10 cursor-pointer'
                                : 'card-border hover:border-purple-400/50 cursor-pointer'
                          }`}
                        >
                          <div className="flex items-start">
                            <input
                              type="radio"
                              name="shippingRate"
                              value={rate.id}
                              checked={rate.selected}
                              onChange={() => !rate.disabled && handleShippingRateChange(rate.id)}
                              disabled={rate.disabled}
                              className="mr-3 mt-1"
                            />
                            <div>
                              <div className="flex items-center gap-2">
                                {rate.type === 'pickup' && <Store className={`w-4 h-4 ${rate.disabled ? 'text-slate-400' : 'text-green-500'}`} />}
                                {rate.type === 'delivery' && <MapPin className={`w-4 h-4 ${rate.disabled ? 'text-slate-400' : 'text-blue-500'}`} />}
                                {rate.type === 'shipping' && <Truck className={`w-4 h-4 ${rate.disabled ? 'text-slate-400' : 'text-purple-500'}`} />}
                                <p className={`font-medium ${rate.disabled ? 'text-slate-500' : ''}`}>{rate.name}</p>
                                {rate.type === 'pickup' && !rate.disabled && (
                                  <span className="text-xs bg-green-500/20 text-green-400 px-2 py-0.5 rounded-full">
                                    Recommended
                                  </span>
                                )}
                                {rate.disabled && (
                                  <span className="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full">
                                    Unavailable
                                  </span>
                                )}
                              </div>
                              <p className={`text-sm mt-1 ${rate.disabled ? 'text-slate-400' : 'text-muted'}`}>
                                {rate.type === 'pickup' ? (
                                  rate.selected && rushActive ? (
                                    <>Ready next business day ⚡</>
                                  ) : (
                                    <>Ready in {rate.estimatedDays} business days</>
                                  )
                                ) : rate.type === 'delivery' ? (
                                  rate.selected && rushActive ? (
                                    <>Delivered next business day ⚡ • Within {MAX_DELIVERY_RADIUS_MILES} miles</>
                                  ) : (
                                    <>{rate.estimatedDays} business days • Within {MAX_DELIVERY_RADIUS_MILES} miles</>
                                  )
                                ) : (
                                  <>{rate.provider} • {rate.estimatedDays} business days</>
                                )}
                              </p>
                              {rate.description && !rate.disabled && (
                                <p className="text-xs text-muted/70 mt-1 flex items-center gap-1">
                                  <MapPin className="w-3 h-3" />
                                  {rate.description}
                                </p>
                              )}
                              {rate.disabled && rate.disabledReason && (
                                <p className="text-xs text-amber-600 mt-2 flex items-start gap-1 bg-amber-50 p-2 rounded">
                                  <AlertCircle className="w-3 h-3 mt-0.5 flex-shrink-0" />
                                  {rate.disabledReason}
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="text-right">
                            <p className={`font-semibold ${rate.disabled ? 'text-slate-400' : rate.amount === 0 ? 'text-green-500' : ''}`}>
                              {rate.amount === 0 ? 'FREE' : rate.disabled ? `From $${rate.amount.toFixed(2)}` : `$${rate.amount.toFixed(2)}`}
                            </p>
                          </div>
                        </label>

                        {/* Rush upgrade — next-business-day pickup/delivery for a flat fee.
                            Disabled (with reason) after the 2 PM ET warehouse cutoff. */}
                        {rate.selected && rate.rushEligible && (
                          <div className="mt-3 ml-6">
                            <label
                              className={`flex items-start gap-3 p-3 rounded-lg border transition-colors ${
                                !rushAvailable
                                  ? 'opacity-60 cursor-not-allowed border-slate-300 bg-slate-50'
                                  : rushActive
                                    ? 'border-amber-500 bg-amber-500/10 cursor-pointer'
                                    : 'card-border hover:border-amber-400/50 cursor-pointer'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={rushActive}
                                disabled={!rushAvailable}
                                onChange={(e) => setRushSelected(e.target.checked)}
                                className="mt-1"
                              />
                              <div className="flex-1">
                                <div className="flex items-center justify-between gap-2">
                                  <p className={`font-medium flex items-center gap-1 ${!rushAvailable ? 'text-slate-500' : ''}`}>
                                    <Zap className={`w-4 h-4 ${rushAvailable ? 'text-amber-500' : 'text-slate-400'}`} />
                                    Rush — {rate.type === 'pickup' ? 'ready' : 'delivered'} next business day
                                  </p>
                                  <span className={`font-semibold whitespace-nowrap ${rushAvailable ? 'text-amber-500' : 'text-slate-400'}`}>
                                    +${RUSH_FEE.toFixed(2)}
                                  </span>
                                </div>
                                <p className={`text-xs mt-0.5 ${!rushAvailable ? 'text-amber-600' : 'text-muted'}`}>
                                  {rushAvailable
                                    ? 'Skip the line — your order is prioritized for next-business-day turnaround if placed before 2 PM ET.'
                                    : getRushUnavailableReason()}
                                </p>
                              </div>
                            </label>
                          </div>
                        )}

                        {/* Pickup Appointment Booking - Shows when local pickup is selected */}
                        {rate.type === 'pickup' && rate.selected && (
                          <div className="mt-3 ml-6 p-4 bg-green-500/5 border border-green-500/20 rounded-lg">
                            <h4 className="text-sm font-medium text-green-400 mb-3 flex items-center gap-2">
                              <Calendar className="w-4 h-4" />
                              Schedule Your Pickup (Optional but Recommended)
                            </h4>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div>
                                <label className="block text-xs text-muted mb-1">Preferred Date</label>
                                <input
                                  type="date"
                                  value={pickupDate}
                                  onChange={(e) => setPickupDate(e.target.value)}
                                  min={new Date().toISOString().split('T')[0]}
                                  className="w-full px-3 py-2 bg-bg border card-border rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                                />
                              </div>
                              <div>
                                <label className="block text-xs text-muted mb-1">Preferred Time</label>
                                <select
                                  value={pickupTime}
                                  onChange={(e) => setPickupTime(e.target.value)}
                                  className="w-full px-3 py-2 bg-bg border card-border rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                                >
                                  <option value="">Select a time</option>
                                  <option value="10:00 AM">10:00 AM</option>
                                  <option value="11:00 AM">11:00 AM</option>
                                  <option value="12:00 PM">12:00 PM</option>
                                  <option value="1:00 PM">1:00 PM</option>
                                  <option value="2:00 PM">2:00 PM</option>
                                  <option value="3:00 PM">3:00 PM</option>
                                  <option value="4:00 PM">4:00 PM</option>
                                  <option value="5:00 PM">5:00 PM</option>
                                  <option value="6:00 PM">6:00 PM</option>
                                  <option value="7:00 PM">7:00 PM</option>
                                  <option value="8:00 PM">8:00 PM</option>
                                </select>
                              </div>
                            </div>
                            <div className="mt-3">
                              <label className="block text-xs text-muted mb-1">Notes (Optional)</label>
                              <input
                                type="text"
                                value={pickupNotes}
                                onChange={(e) => setPickupNotes(e.target.value)}
                                placeholder="e.g., I'll call when arriving"
                                className="w-full px-3 py-2 bg-bg border card-border rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
                              />
                            </div>
                            <div className="mt-3 p-2 bg-card rounded border border-border text-xs text-muted">
                              <div className="flex items-center gap-2 mb-1">
                                <Clock className="w-3 h-3" />
                                <span className="font-medium">Store Hours: {PICKUP_HOURS}</span>
                              </div>
                              <p className="flex items-start gap-2">
                                <MapPin className="w-3 h-3 mt-0.5 flex-shrink-0" />
                                <span>
                                  {WAREHOUSE_ADDRESS.address}, {WAREHOUSE_ADDRESS.city}, {WAREHOUSE_ADDRESS.state} {WAREHOUSE_ADDRESS.zip}
                                </span>
                              </p>
                            </div>
                          </div>
                        )}

                        {/* Local Delivery Info - Shows when local delivery is selected */}
                        {rate.type === 'delivery' && rate.selected && (
                          <div className="mt-3 ml-6 p-4 bg-blue-500/5 border border-blue-500/20 rounded-lg">
                            <h4 className="text-sm font-medium text-blue-400 mb-2 flex items-center gap-2">
                              <Truck className="w-4 h-4" />
                              Local Delivery Details
                            </h4>
                            <p className="text-xs text-muted">
                              Your order will be delivered directly to your address within {MAX_DELIVERY_RADIUS_MILES} miles of our warehouse.
                              We'll contact you to confirm delivery timing.
                            </p>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Free Shipping Progress */}
                {!shippingCalculation.isFreeShipping && (
                  <div className="mt-4 p-3 bg-card rounded-lg">
                    <div className="flex justify-between items-center mb-2">
                      <span className="text-sm text-muted">Free shipping progress</span>
                      <span className="text-sm font-medium">
                        ${shippingCalculation.freeShippingThreshold.toFixed(2)}
                      </span>
                    </div>
                    <div className="w-full bg-gray-200 rounded-full h-2">
                      <div
                        className="bg-purple-600 h-2 rounded-full transition-all duration-300"
                        style={{
                          width: `${Math.min(100, (subtotal / shippingCalculation.freeShippingThreshold) * 100)}%`
                        }}
                      ></div>
                    </div>
                    <p className="text-xs text-muted mt-1">
                      Add ${Math.max(0, shippingCalculation.freeShippingThreshold - subtotal).toFixed(2)} more for free shipping
                    </p>
                  </div>
                )}
              </div>
            )}

            {showLiveOptIn && (
              <label className="flex items-start gap-3 bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6 cursor-pointer">
                <input
                  type="checkbox"
                  checked={liveOptIn}
                  onChange={(e) => setLiveOptIn(e.target.checked)}
                  className="mt-1"
                />
                <span className="font-medium text-text">{LIVE_OPT_IN_LABEL}</span>
              </label>
            )}

            {/* Payment Method Selection - Show when logged in, even with 0 ITC (so users know the option exists) */}
            {requiresUSDPayment && user && (
              <div className="bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center shrink-0">
                    <Wallet className="w-4 h-4 text-primary" />
                  </div>
                  <h2 className="font-display text-xl text-text">Payment Method</h2>
                </div>

                <div className="space-y-3">
                  {/* Card Payment Option */}
                  <label
                    className={`flex items-center justify-between p-4 border rounded-xl transition-all cursor-pointer ${
                      paymentMethod === 'card'
                        ? 'border-primary bg-bg-warm'
                        : 'border-border hover:border-primary'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="card"
                        checked={paymentMethod === 'card'}
                        onChange={() => setPaymentMethod('card')}
                        className="w-4 h-4 text-primary"
                      />
                      <div className="flex items-center gap-2">
                        <CreditCard className="w-5 h-5 text-primary" />
                        <div>
                          <p className="font-medium">Pay with Card</p>
                          <p className="text-xs text-muted">Credit card, Apple Pay, Google Pay</p>
                        </div>
                      </div>
                    </div>
                    <span className="font-semibold">${Math.max(0, totalUSD - discount).toFixed(2)}</span>
                  </label>

                  {/* ITC Payment Option (products only) */}
                  <label
                    className={`flex items-center justify-between p-4 border rounded-xl transition-all ${
                      canPayProductsWithITC ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'
                    } ${
                      paymentMethod === 'itc_full'
                        ? 'border-amber-500 bg-amber-500/10'
                        : 'border-border hover:border-primary'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="itc_full"
                        checked={paymentMethod === 'itc_full'}
                        onChange={() => canPayProductsWithITC && setPaymentMethod('itc_full')}
                        disabled={!canPayProductsWithITC}
                        className="w-4 h-4 text-amber-500"
                      />
                      <div className="flex items-center gap-2">
                        <Coins className="w-5 h-5 text-amber-500" />
                        <div>
                          <p className="font-medium">Pay Products with ITC</p>
                          <p className="text-xs text-muted">
                            {canPayProductsWithITC
                              ? `Your balance: ${userItcBalance.toLocaleString()} ITC`
                              : `Need ${productCostInITC.toLocaleString()} ITC (you have ${userItcBalance.toLocaleString()})`
                            }
                          </p>
                          {shippingAndTaxUSD > 0 && (
                            <p className="text-xs text-amber-400 mt-0.5">
                              + ${shippingAndTaxUSD.toFixed(2)} shipping/tax (card)
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="text-right">
                      <span className="font-semibold text-amber-500">{productCostInITC.toLocaleString()} ITC</span>
                      <p className="text-xs text-muted">≈ ${(productCostInITC * 0.01).toFixed(2)}</p>
                    </div>
                  </label>

                  {!canPayProductsWithITC && userItcBalance > 0 && (
                    <p className="text-xs text-amber-500 flex items-center gap-1 mt-2">
                      <AlertCircle className="w-3 h-3" />
                      You can still use ITC as partial store credit with card payment
                    </p>
                  )}

                  {/* Note about ITC usage */}
                  <div className="p-3 bg-amber-500/5 border border-amber-500/20 rounded-lg mt-2">
                    <p className="text-xs text-amber-400 flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                      <span><strong>Note:</strong> ITC can only be used for product costs. Shipping and tax must be paid with a card.</span>
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* ITC Payment Section - when ITC is selected */}
            {paymentMethod === 'itc_full' && canPayProductsWithITC && (
              <div className="bg-card rounded-xl shadow-lg border border-amber-500/30 p-6">
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-8 h-8 rounded-full bg-amber-500/20 flex items-center justify-center">
                    <Coins className="w-4 h-4 text-amber-500" />
                  </div>
                  <h2 className="font-display text-xl text-text">Pay Products with ITC</h2>
                </div>

                <div className="space-y-4">
                  {/* Product cost in ITC */}
                  <div className="flex justify-between items-center p-4 bg-amber-500/10 border border-amber-500/20 rounded-xl">
                    <div>
                      <p className="text-sm text-muted">Product Cost</p>
                      <p className="text-2xl font-bold text-amber-500">{productCostInITC.toLocaleString()} ITC</p>
                      <p className="text-xs text-muted">≈ ${(productCostInITC * 0.01).toFixed(2)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-sm text-muted">Your Balance</p>
                      <p className="text-lg font-semibold text-green-400">{userItcBalance.toLocaleString()} ITC</p>
                      <p className="text-xs text-muted">After: {(userItcBalance - productCostInITC).toLocaleString()} ITC</p>
                    </div>
                  </div>

                  {/* Shipping/tax notice */}
                  {shippingAndTaxUSD > 0 && (
                    <div className="p-4 bg-blue-500/10 border border-blue-500/20 rounded-xl">
                      <div className="flex items-start gap-3">
                        <CreditCard className="w-5 h-5 text-blue-400 flex-shrink-0 mt-0.5" />
                        <div>
                          <p className="text-sm font-medium text-blue-400">Card payment required for shipping & tax</p>
                          <p className="text-xs text-muted mt-1">
                            ITC covers product costs only. You'll need to pay <strong>${shippingAndTaxUSD.toFixed(2)}</strong> (shipping: ${shipping.toFixed(2)} + tax: ${tax.toFixed(2)}) with a card.
                          </p>
                          <button
                            onClick={() => {
                              setPaymentMethod('card')
                              setItcCreditAmount(productCostInITC)
                            }}
                            className="mt-2 text-xs text-blue-400 underline hover:text-blue-300"
                          >
                            Switch to card payment with ITC credit applied
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  {paymentError && (
                    <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-xl text-sm text-red-400">
                      {paymentError}
                    </div>
                  )}

                  {/* Only show pay button if no shipping/tax (e.g., free shipping + local pickup) */}
                  {shippingAndTaxUSD === 0 ? (
                    <>
                      <button
                        onClick={handleProductITCPayment}
                        disabled={processingFullITC}
                        className="w-full py-4 bg-gradient-to-r from-amber-500 to-orange-500 text-white font-semibold rounded-xl hover:shadow-lg hover:shadow-amber-500/30 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                      >
                        {processingFullITC ? (
                          <>
                            <Loader2 className="w-5 h-5 animate-spin" />
                            Processing...
                          </>
                        ) : (
                          <>
                            <Coins className="w-5 h-5" />
                            Pay {productCostInITC.toLocaleString()} ITC
                          </>
                        )}
                      </button>
                      <p className="text-xs text-center text-muted">
                        By completing this purchase, you agree to our terms and conditions.
                      </p>
                    </>
                  ) : (
                    <div className="text-center">
                      <p className="text-sm text-muted">
                        To complete your order, switch to card payment with ITC credit applied.
                      </p>
                      <button
                        onClick={() => {
                          setPaymentMethod('card')
                          setItcCreditAmount(productCostInITC)
                        }}
                        className="mt-3 px-6 py-2 bg-primary text-white rounded-lg font-medium hover:bg-primary/90 transition-colors"
                      >
                        Continue with Card + ITC Credit
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Legacy ITC Payment Section - for items specifically marked as ITC */}
            {requiresITCPayment && (
              <div className="bg-card rounded-lg shadow p-6">
                <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
                  <img src="/itc-coin.png" alt="ITC" className="w-5 h-5 object-contain" />
                  ITC Wallet Payment
                </h2>

                <div className="space-y-4">
                  <div className="flex justify-between items-center p-4 bg-secondary/10 border border-secondary/30 rounded">
                    <div>
                      <p className="text-sm text-muted">Total ITC Amount</p>
                      <p className="text-2xl font-bold text-secondary">{totalITC.toFixed(2)} ITC</p>
                    </div>
                    {user && (
                      <div className="text-right">
                        <p className="text-sm text-muted">Your Balance</p>
                        <p className={`text-lg font-semibold ${(user.wallet?.itcBalance || 0) >= totalITC ? 'text-green-400' : 'text-red-400'}`}>
                          {(user.wallet?.itcBalance || 0).toFixed(2)} ITC
                        </p>
                      </div>
                    )}
                  </div>

                  {paymentError && (
                    <div className="p-3 bg-red-500/10 border border-red-500/30 rounded text-sm text-red-400">
                      {paymentError}
                    </div>
                  )}

                  <button
                    onClick={handleITCPayment}
                    disabled={processingITCPayment || !user || (user.wallet?.itcBalance || 0) < totalITC}
                    className={`w-full px-4 py-3 rounded font-medium transition-all ${
                      processingITCPayment || !user || (user.wallet?.itcBalance || 0) < totalITC
                        ? 'bg-secondary/10 text-muted cursor-not-allowed'
                        : 'bg-gradient-to-r from-secondary to-accent hover:shadow-glowLg text-white'
                    }`}
                  >
                    {processingITCPayment ? 'Processing...' : `Pay ${totalITC.toFixed(2)} ITC`}
                  </button>

                  {!user && (
                    <p className="text-xs text-muted text-center">
                      Please sign in to use ITC wallet
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Card Payment with Stripe - only show when card is selected */}
            {requiresUSDPayment && paymentMethod === 'card' && clientSecret && (
              <Elements stripe={stripePromise} options={{ clientSecret }}>
                <CheckoutForm
                  clientSecret={clientSecret}
                  total={totalUSD}
                  items={usdItems}
                  shipping={formData}
                  orderId={orderId}
                />
              </Elements>
            )}

            {/* Debug: Show why payment form isn't displaying */}
            {requiresUSDPayment && !clientSecret && (
              <div className="bg-card rounded-2xl border border-border shadow-soft p-5">
                {!shippingCalculation ? (
                  <p className="text-sm text-text-secondary">
                    <span className="font-semibold text-text">Card payment opens here</span> once your address is in and a shipping option is picked.
                  </p>
                ) : (
                  <ProgressNote title="Getting secure payment ready" detail="Opening the card form." />
                )}
              </div>
            )}
          </div>
        </div>

        {/* Order Summary - Right Column (first on a phone, folded into one row) */}
        <div className="order-first lg:order-none">
          <button
            type="button"
            onClick={() => setSummaryOpen(o => !o)}
            aria-expanded={summaryOpen}
            className="lg:hidden w-full flex items-center justify-between gap-3 bg-card rounded-2xl border border-border shadow-soft px-4 py-3 mb-3"
          >
            <span className="flex items-center gap-2 text-sm font-semibold text-primary">
              <ShoppingBag className="w-4 h-4" />
              {summaryOpen ? 'Hide order summary' : 'Show order summary'}
              <ChevronDown className={`w-4 h-4 transition-transform ${summaryOpen ? 'rotate-180' : ''}`} />
            </span>
            <span className="font-display text-lg text-text">${Math.max(0, totalUSD - discount).toFixed(2)}</span>
          </button>
          <div className={`${summaryOpen ? '' : 'hidden'} lg:block bg-card rounded-2xl shadow-soft border border-border p-5 sm:p-6 lg:sticky lg:top-24`}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-display text-xl text-text">Order Summary</h2>
              <span className="text-sm text-muted">{state.items.length} item{state.items.length !== 1 ? 's' : ''}</span>
            </div>

            <div className="space-y-4 mb-6 max-h-[300px] overflow-y-auto pr-2">
              {state.items.map((item) => (
                <div key={item.id} className="flex items-start gap-3 p-3 rounded-xl border border-border">
                  <div className="relative w-16 h-16 flex-shrink-0 rounded-lg overflow-hidden bg-bg">
                    <img
                      src={item.product.images?.[0] || '/placeholder-product.png'}
                      alt={item.product.name}
                      className="w-full h-full object-contain"
                    />
                    <div className="absolute -top-1 -right-1 w-5 h-5 bg-primary text-white text-xs font-bold rounded-full flex items-center justify-center">
                      {item.quantity}
                    </div>
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-sm truncate">{item.product.name}</p>
                    <div className="flex flex-wrap items-center gap-2 mt-1">
                      {item.selectedSize && (
                        <span className="text-xs px-2 py-0.5 rounded-full border border-border text-text-secondary">
                          {item.selectedSize}
                        </span>
                      )}
                      {item.selectedColor && (
                        <span className="inline-flex items-center gap-1 text-xs text-muted">
                          <span
                            className="w-4 h-4 rounded-full border border-black/15"
                            style={{ backgroundColor: item.selectedColor }}
                          />
                          {getColorName(item.selectedColor)}
                        </span>
                      )}
                      {printLocationLabel(item.printLocation) && (
                        <span className="text-xs px-2 py-0.5 rounded-full border border-border text-text-secondary">
                          {printLocationLabel(item.printLocation)} print
                        </span>
                      )}
                      {item.selectedTier && getGarmentTier(item.selectedTier) && (
                        <span className="text-xs px-2 py-0.5 rounded-full border border-border text-text-secondary">
                          {getGarmentTier(item.selectedTier)!.label}
                        </span>
                      )}
                      {item.paymentMethod === 'itc' && (
                        <span className="text-xs px-2 py-0.5 bg-secondary/20 text-secondary rounded flex items-center gap-1">
                          <img src="/itc-coin.png" alt="" className="w-3 h-3" />
                          ITC
                        </span>
                      )}
                    </div>
                    {item.selectedAddons && item.selectedAddons.length > 0 && (
                      <div className="mt-1 space-y-0.5">
                        {item.selectedAddons.map(addon => (
                          <p key={addon.id} className="text-xs text-muted">
                            + {addon.name} (+${addon.price.toFixed(2)})
                          </p>
                        ))}
                      </div>
                    )}
                  </div>
                  <p className="font-semibold text-sm flex-shrink-0">
                    ${((lineBasePrice(item.product, item.selectedSize, item.selectedColor) + garmentTierUpcharge(item.selectedTier) + addonsUnitTotal(item.selectedAddons)) * item.quantity).toFixed(2)}
                  </p>
                </div>
              ))}
            </div>

            {/* Coupon Code Section */}
            <div className="border-t pt-4 mb-4">
              <label className="block text-sm font-medium mb-2">Coupon Code</label>
              {appliedCoupon ? (
                <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-lg p-3">
                  <div className="flex items-center gap-2">
                    <Tag className="w-4 h-4 text-green-600" />
                    <span className="font-medium text-green-700">{appliedCoupon.code}</span>
                    <span className="text-green-600 text-sm">
                      {appliedCoupon.freeShipping
                        ? '(Free Shipping)'
                        : `(-$${discount.toFixed(2)})`
                      }
                    </span>
                  </div>
                  <button
                    onClick={handleRemoveCoupon}
                    className="text-green-600 hover:text-green-800"
                    title="Remove coupon"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={couponCode}
                    onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                    placeholder="Enter coupon code"
                    className="flex-1 min-w-0 px-3.5 py-2.5 text-base sm:text-sm border border-border bg-bg rounded-xl focus:outline-none focus:ring-2 focus:ring-primary"
                  />
                  <button
                    onClick={handleApplyCoupon}
                    disabled={couponLoading || !couponCode.trim()}
                    className="px-4 py-2.5 bg-primary text-white rounded-xl text-sm font-semibold hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {couponLoading ? 'Applying...' : 'Apply'}
                  </button>
                </div>
              )}
              {couponError && (
                <p className="text-red-500 text-sm mt-1">{couponError}</p>
              )}
            </div>

            {/* ITC Store Credit Section */}
            {user && requiresUSDPayment && (
              <div className="border-t pt-4 mb-4">
                <label className="block text-sm font-medium mb-2 flex items-center gap-2">
                  <img src="/itc-coin.png" alt="ITC" className="w-4 h-4 object-contain" />
                  Apply ITC as Store Credit
                </label>
                <div className="bg-purple-50 border border-purple-200 rounded-lg p-3 mb-3">
                  <div className="flex justify-between items-center text-sm">
                    <span className="text-purple-700">Your ITC Balance:</span>
                    <span className="font-semibold text-purple-700">{userItcBalance.toFixed(2)} ITC</span>
                  </div>
                  <p className="text-xs text-purple-600 mt-1">1 ITC = $0.01 USD</p>
                </div>

                {itcCreditAmount > 0 ? (
                  <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-lg p-3">
                    <div className="flex items-center gap-2">
                      <img src="/itc-coin.png" alt="ITC" className="w-4 h-4 object-contain" />
                      <span className="font-medium text-green-700">{itcCreditAmount.toFixed(2)} ITC applied</span>
                      <span className="text-green-600 text-sm">(-${itcCreditUSD.toFixed(2)})</span>
                    </div>
                    <button
                      onClick={() => setItcCreditAmount(0)}
                      className="text-green-600 hover:text-green-800"
                      title="Remove ITC credit"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <input
                        type="number"
                        min="0"
                        max={maxItcCredit}
                        step="1"
                        placeholder={`Max: ${maxItcCredit.toFixed(0)} ITC`}
                        className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent"
                        onChange={(e) => {
                          const value = Math.min(Math.max(0, parseFloat(e.target.value) || 0), maxItcCredit)
                          setItcCreditAmount(value)
                        }}
                      />
                    </div>
                    <button
                      onClick={() => setItcCreditAmount(maxItcCredit)}
                      className="px-4 py-2 bg-purple-600 text-white rounded-lg text-sm font-medium hover:bg-purple-700"
                    >
                      Use Max
                    </button>
                  </div>
                )}
                {itcCreditError && (
                  <p className="text-red-500 text-sm mt-1">{itcCreditError}</p>
                )}
              </div>
            )}

            <div className="border-t pt-4 space-y-2">
              {requiresUSDPayment && (
                <>
                  <div className="flex justify-between">
                    <span>USD Subtotal</span>
                    <span>${(usdTotal - plusSizeUpcharge + youthDiscount).toFixed(2)}</span>
                  </div>
                  {plusSizeUpcharge > 0 && (
                    <div className="flex justify-between text-muted">
                      <span>Plus Size Upcharge (2XL+)</span>
                      <span>+${plusSizeUpcharge.toFixed(2)}</span>
                    </div>
                  )}
                  {youthDiscount > 0 && (
                    <div className="flex justify-between text-green-600">
                      <span>Youth Size Discount</span>
                      <span>-${youthDiscount.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span>Shipping</span>
                    <span>
                      {appliedCoupon?.freeShipping ? (
                        <span className="text-green-600">Free (coupon)</span>
                      ) : !selectedRate ? (
                        // No rate picked yet (no address): $0 here is "unknown", not "free".
                        <span className="text-muted">Calculated after address</span>
                      ) : baseShipping === 0 ? (
                        selectedRate?.type === 'pickup' ? 'Free (pickup)' : 'Free'
                      ) : (
                        `$${baseShipping.toFixed(2)}`
                      )}
                    </span>
                  </div>
                  {rushActive && (
                    <div className="flex justify-between text-amber-600">
                      <span className="flex items-center gap-1">
                        <Zap className="w-3 h-3" />
                        Rush (Next Business Day)
                      </span>
                      <span>+${rushFee.toFixed(2)}</span>
                    </div>
                  )}
                  {discount > 0 && (
                    <div className="flex justify-between text-green-600">
                      <span>Discount ({appliedCoupon?.code})</span>
                      <span>-${discount.toFixed(2)}</span>
                    </div>
                  )}
                  {wholesaleDiscount > 0 && (
                    <div className="flex justify-between text-green-600">
                      <span>Wholesale discount</span>
                      <span>-${wholesaleDiscount.toFixed(2)}</span>
                    </div>
                  )}
                  {itcCreditAmount > 0 && (
                    <div className="flex justify-between text-purple-600">
                      <span className="flex items-center gap-1">
                        <img src="/itc-coin.png" alt="ITC" className="w-3 h-3 object-contain" />
                        ITC Credit ({itcCreditAmount.toFixed(0)} ITC)
                      </span>
                      <span>-${itcCreditUSD.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span>Tax</span>
                    <span>${tax.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between font-semibold">
                    <span>USD Total</span>
                    <span>${Math.max(0, totalUSD - discount).toFixed(2)}</span>
                  </div>
                </>
              )}

              {requiresITCPayment && (
                <>
                  {requiresUSDPayment && <div className="border-t pt-2" />}
                  <div className="flex justify-between items-center">
                    <span className="flex items-center gap-1">
                      <img src="/itc-coin.png" alt="ITC" className="w-4 h-4 object-contain" />
                      ITC Total
                    </span>
                    <span className="font-semibold text-secondary">{totalITC.toFixed(2)} ITC</span>
                  </div>
                </>
              )}

              {requiresUSDPayment && requiresITCPayment && (
                <div className="border-t pt-2 mt-2">
                  <p className="text-xs text-muted">
                    You will be charged ${(totalUSD - discount).toFixed(2)} USD and {totalITC.toFixed(2)} ITC
                  </p>
                </div>
              )}
            </div>

            {/* Three quiet facts (shipping days = the one STANDARD_FULFILLMENT_DAYS; damage = the Returns policy). */}
            <div className="mt-6 pt-5 border-t border-border space-y-4">
              <ul className="grid grid-cols-3 gap-2 text-center text-xs text-text-secondary">
                <li className="flex flex-col items-center gap-1.5">
                  <Lock className="w-5 h-5 text-primary" strokeWidth={1.75} />
                  Secure checkout
                </li>
                <li className="flex flex-col items-center gap-1.5">
                  <Truck className="w-5 h-5 text-primary" strokeWidth={1.75} />
                  Ships in {STANDARD_FULFILLMENT_DAYS} business days
                </li>
                <li className="flex flex-col items-center gap-1.5">
                  <Shield className="w-5 h-5 text-primary" strokeWidth={1.75} />
                  Replaced if it arrives damaged
                </li>
              </ul>

              {/* Payment Method Icons */}
              <div className="flex items-center justify-center gap-3 pt-2">
                <CreditCard className="w-4 h-4 text-muted" />
                <span className="text-xs text-muted">Visa • Mastercard • Amex • Apple Pay • Google Pay</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  )
}

export default Checkout

