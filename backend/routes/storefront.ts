import { Router, Request, Response } from 'express'
import Stripe from 'stripe'
import multer from 'multer'
import { nanoid } from 'nanoid'
import { supabase } from '../lib/supabase.js'
import { requireStorefrontSecret } from '../middleware/requireStorefrontSecret.js'
import { uploadImageFromBuffer } from '../services/google-cloud-storage.js'
import { storeModelFile, signModelFileRef } from '../services/model-files.js'
import {
  PRINT_FILES_BUCKET,
  type PrintFileRefs,
  getPrintFileRefsFor,
  placementsOf,
  printFilePath,
  printModelFilePath,
  savePrintFileRefs,
  signPrintFileRefs,
  storePrintFile,
} from '../services/print-files.js'
import { slugify, generateUniqueSlug } from '../utils/slugify.js'
import { plusSizeUpchargeCents, PLUS_SIZE_UPCHARGE_CENTS } from '../shared/catalog-capability.js'
import { createPrepaidVendorOrder, readPrepaidVendorOrder, PrepaidOrderError } from '../services/vendor-prepaid-orders.js'
import { listStorefrontSales } from '../services/storefront-sales.js'

// Headless checkout API for external storefronts (earth019.com). A trusted
// storefront server POSTs a mixed cart; ITP resolves catalog prices server-side,
// persists a pending ITP order (so it lands in normal order management with the
// design attached for printing), and returns a Stripe-hosted Checkout URL. The
// buyer pays on Stripe and returns to the storefront — ITP never has to render a
// checkout UI for them. Payment is confirmed by the EXISTING Stripe webhook:
// because we stamp { orderId, orderNumber } into payment_intent_data.metadata,
// `payment_intent.succeeded` flows through handleCheckoutOrderPayment and flips
// the order to paid with no webhook changes.
const router = Router()

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-02-24.acacia'
})

// Plus-size upcharge — the SAME rule the ITP store charges
// (shared/catalog-capability.ts), so external storefronts price ITP catalog
// items exactly like the ITP store does. This used to be a private copy of
// the flat $2.50, which would have undercharged a 4XL (+$3.25, 2026-10-16).

const DEFAULT_SUCCESS_URL = process.env.STOREFRONT_SUCCESS_URL || 'https://earth019.com/checkout/success'
const DEFAULT_CANCEL_URL = process.env.STOREFRONT_CANCEL_URL || 'https://earth019.com/cart'

// D1 cost model for creator (Merch Studio) products: ITP base cost per shirt,
// plus an extra-location upcharge when a back print ships too. Env-overridable
// so the back-print $ can be tuned without a deploy. (Creator margin at sale
// time = retail − cost_price − fee share; see services/creator-margins.ts.)
const BASE_COST_USD = (() => {
  const v = Number(process.env.STOREFRONT_BASE_COST_USD)
  return Number.isFinite(v) && v > 0 ? v : 12
})()
const BACK_PRINT_UPCHARGE_USD = (() => {
  const v = Number(process.env.STOREFRONT_BACK_PRINT_UPCHARGE_USD)
  return Number.isFinite(v) && v >= 0 ? v : 5
})()

// Multipart upload for creator product publishes: print files are PNG
// (300 DPI at print size, transparent bg — DPI is enforced by the publishing
// studio; ITP re-checks at review), mockups may be png/jpg/webp composites.
// model_file is the optional 3D-print mesh (STL/GLB) a print3d lane (e.g.
// Darrell V2) sends alongside `placement.print3d` — see POST /products below.
const MODEL_FILE_EXTENSIONS = ['stl', 'glb']
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024, files: 12 },
  fileFilter: (_req, file, cb) => {
    if (file.fieldname === 'front_print' || file.fieldname === 'back_print') {
      cb(null, file.mimetype === 'image/png')
    } else if (file.fieldname === 'model_file') {
      // Mesh content-types are inconsistent across senders (browsers/CDNs often
      // report application/octet-stream for STL/GLB), so gate on the field name
      // + file extension rather than mimetype.
      const ext = (file.originalname.split('.').pop() || '').toLowerCase()
      cb(null, MODEL_FILE_EXTENSIONS.includes(ext))
    } else {
      cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype))
    }
  }
})

// Accepts either a JSON array string ('["Black","White"]') or CSV ('Black,White').
function parseListField(raw: unknown, max = 30): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  let values: unknown[] = []
  try {
    const parsed = JSON.parse(raw)
    values = Array.isArray(parsed) ? parsed : []
  } catch {
    values = raw.split(',')
  }
  return [...new Set(
    values
      .filter((v): v is string => typeof v === 'string')
      .map(v => v.trim())
      .filter(Boolean)
  )].slice(0, max)
}

const isHttpUrl = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function withParams(base: string, params: Record<string, string>): string {
  const qs = Object.entries(params).map(([k, v]) => `${k}=${v}`).join('&')
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`
}

type ResolvedLine = {
  name: string
  unitAmount: number // cents
  quantity: number
  productId: string | null
  designUrl: string | null
  size?: string
  color?: string
  image?: string
  /** Private print-file refs (bucket + paths, never URLs) for a creator product. */
  printFileRefs?: PrintFileRefs | null
}

// GET /api/storefront/catalog — sellable ITP products an external storefront can list.
//
// Liveness gate (reconciled 2026-07-10): sellable = status 'active' AND
// is_active true. is_active DEFAULTS TRUE in the live DB, so filtering on it
// alone leaked 2,000+ draft (unapproved) products into external storefronts;
// status alone misses admin-deactivated items. Both flags together are the
// single source of truth — the approval flow now sets both (see
// routes/admin/user-product-approvals.ts).
//
// Creator scoping: a creator-mapped key (STOREFRONT_CREATOR_KEYS) only sees
// products its ITP user created — e.g. Darrell's /shop lists only Darrell's
// merch. The legacy earth019 key has no creator mapping and keeps the full
// (unscoped) catalog.
router.get('/catalog', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  let query = supabase
    .from('products')
    .select('id, name, description, price, images, category, metadata, is_active, status, sizes, colors, print_locations, created_by_user_id')
    .eq('is_active', true)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(200)

  const creatorUserId = req.storefront?.creatorUserId
  if (creatorUserId) {
    query = query.eq('created_by_user_id', creatorUserId)
  }

  const { data, error } = await query

  if (error) {
    return res.status(500).json({ error: 'Failed to load catalog', message: error.message })
  }

  const products = (data || []).map((p: any) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    priceCents: Math.round((Number(p.price) || 0) * 100),
    image: Array.isArray(p.images) ? p.images[0] : undefined,
    images: Array.isArray(p.images) ? p.images : [],
    category: p.category,
    sizes: (Array.isArray(p.sizes) && p.sizes.length ? p.sizes : p.metadata?.sizes) || undefined,
    colors: Array.isArray(p.colors) && p.colors.length ? p.colors : undefined,
    printLocations: Array.isArray(p.print_locations) && p.print_locations.length ? p.print_locations : undefined
  }))

  return res.json({
    products,
    plusSizeUpchargeCents: PLUS_SIZE_UPCHARGE_CENTS,
    // Per size, for clients that label each size button. 4XL costs more.
    sizeUpchargeCents: { '2XL': plusSizeUpchargeCents('2XL'), '3XL': plusSizeUpchargeCents('3XL'), '4XL': plusSizeUpchargeCents('4XL') },
    ...(creatorUserId ? { vendor: req.storefront?.vendor } : {})
  })
})

// POST /api/storefront/checkout — create a hosted Stripe Checkout Session for a
// mixed cart and persist a pending ITP order tagged with the storefront source.
//
// Body: {
//   items: Array<
//     | { type: 'catalog', productId, quantity?, size?, color?, designUrl? }   // price resolved server-side
//     | { type: 'custom',  name, priceCents, quantity?, designUrl?, imageUrl?, garment?, size?, color? }
//   >,
//   customer?: { email?, name?, firstName?, lastName?, shipping? },
//   successUrl?, cancelUrl?, externalRef?, source?
// }
router.post('/checkout', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  try {
    const { items, customer, successUrl, cancelUrl, externalRef, source, embedded, shippingCents, shippingLabel } = req.body || {}

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array required' })
    }
    if (items.length > 50) {
      return res.status(400).json({ error: 'Too many items (max 50)' })
    }

    // Shipping chosen on the storefront (from /api/shipping/rates — the Shippo
    // flow) rides in as a fixed amount + label. Trusted like custom pricing:
    // the storefront key is authenticated. Clamped to something sane.
    const shipCents = Math.max(0, Math.min(20000, parseInt(shippingCents, 10) || 0))
    const shipLabel = (typeof shippingLabel === 'string' && shippingLabel.trim())
      ? shippingLabel.trim().slice(0, 80)
      : 'Shipping'
    // A storefront that collected the buyer's address itself (embedded flow)
    // passes customer.shipping — then Stripe skips re-collecting it.
    const providedAddress = customer?.shipping && typeof customer.shipping === 'object' &&
      (customer.shipping.address || customer.shipping.street1) && (customer.shipping.zipCode || customer.shipping.zip)
      ? customer.shipping
      : null
    const useEmbedded = embedded === true

    const storefront = (typeof source === 'string' && source.trim())
      ? source.trim()
      : (req.storefront?.vendor || 'earth019')
    const lines: ResolvedLine[] = []

    for (const raw of items) {
      const quantity = Math.max(1, Math.min(99, parseInt(raw?.quantity, 10) || 1))
      const size = typeof raw?.size === 'string' ? raw.size : undefined
      const color = typeof raw?.color === 'string' ? raw.color : undefined

      if (raw?.type === 'catalog') {
        if (!raw.productId) {
          return res.status(400).json({ error: 'catalog item missing productId' })
        }
        const { data: product, error } = await supabase
          .from('products')
          .select('id, name, price, images, is_active, status, metadata, colors')
          .eq('id', raw.productId)
          .single()

        if (error || !product) {
          return res.status(400).json({ error: `Unknown product: ${raw.productId}` })
        }
        // Same liveness gate as /catalog: only status-active AND is_active
        // products are sellable (is_active defaults true, so drafts passed the
        // old is_active-only check and were purchasable).
        if (product.is_active === false || product.status !== 'active') {
          return res.status(400).json({ error: `Product not available: ${raw.productId}` })
        }

        const base = Number(product.price) || 0
        const unitAmount = Math.round(base * 100) + plusSizeUpchargeCents(size)
        if (unitAmount < 50) {
          return res.status(400).json({ error: `Invalid price for product ${raw.productId}` })
        }

        // Creator (Merch Studio) products keep their print-ready files in the
        // private bucket (services/print-files.ts). The order line snapshots
        // where they are, so the DTF queue always has the art even when the
        // storefront omits designUrl; the order screen signs a short-lived
        // link when it reads the order (services/product-files.ts).
        const printFileRefs = (await getPrintFileRefsFor([product.id]))[product.id] ?? null

        // A one-colour product (Darrell's "Walk By Faith" is Maroon only)
        // always tells the press which blank to print, even when the
        // storefront sends no colour — his orders used to arrive with none.
        const lockedColor = Array.isArray(product.colors) && product.colors.length === 1 && typeof product.colors[0] === 'string'
          ? product.colors[0]
          : undefined

        lines.push({
          name: product.name || 'ITP Product',
          unitAmount,
          quantity,
          productId: product.id,
          designUrl: isHttpUrl(raw.designUrl) ? raw.designUrl : null,
          size,
          color: color || lockedColor,
          image: Array.isArray(product.images) ? product.images[0] : undefined,
          printFileRefs
        })
      } else {
        // Custom storefront item — price is TRUSTED from the authenticated storefront
        // (it owns its own art-on-shirt pricing). Still validated against Stripe's floor.
        const unitAmount = parseInt(raw?.priceCents, 10)
        if (!Number.isFinite(unitAmount) || unitAmount < 50) {
          return res.status(400).json({ error: 'custom item requires priceCents >= 50' })
        }
        const name = (typeof raw?.name === 'string' && raw.name.trim()) ? raw.name.trim() : 'Custom Item'
        const designUrl = isHttpUrl(raw?.designUrl) ? raw.designUrl : (isHttpUrl(raw?.imageUrl) ? raw.imageUrl : null)

        lines.push({
          name,
          unitAmount,
          quantity,
          productId: null,
          designUrl,
          size,
          color,
          image: isHttpUrl(raw?.imageUrl) ? raw.imageUrl : (designUrl || undefined)
        })
      }
    }

    const subtotalCents = lines.reduce((sum, l) => sum + l.unitAmount * l.quantity, 0)
    if (subtotalCents < 50) {
      return res.status(400).json({ error: 'Order total below Stripe minimum ($0.50)' })
    }

    const orderNumber = `ITP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`
    const email = customer?.email || null
    const customerName = customer?.name
      || [customer?.firstName, customer?.lastName].filter(Boolean).join(' ').trim()
      || null

    // Persist a pending order so it lands in normal ITP order management.
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_number: orderNumber,
        user_id: null, // external storefront buyers are guests on ITP
        customer_email: email,
        customer_name: customerName,
        subtotal: subtotalCents / 100,
        tax_amount: 0,
        shipping_amount: shipCents / 100,
        discount_amount: 0,
        total: (subtotalCents + shipCents) / 100,
        currency: 'USD',
        status: 'pending',
        payment_status: 'pending',
        fulfillment_status: 'unfulfilled',
        payment_method: 'stripe',
        shipping_address: customer?.shipping || {},
        discount_codes: [],
        source: storefront,
        metadata: {
          storefront,
          external_ref: externalRef || null,
          items: lines.map(l => ({
            id: l.productId,
            name: l.name,
            price: l.unitAmount / 100,
            quantity: l.quantity,
            image: l.image,
            designUrl: l.designUrl,
            size: l.size,
            color: l.color
          }))
        }
      })
      .select()
      .single()

    if (orderError) {
      req.log?.error({ err: orderError }, 'storefront: failed to create order')
      return res.status(500).json({ error: 'Failed to create order', message: orderError.message })
    }

    // Order items — live order_items schema is unit_price/subtotal/metadata.
    // The old price/total/variations/personalization columns DON'T exist, so this
    // insert was silently failing (logged, non-fatal) and external-storefront
    // orders had NO line items. Map to the real columns and keep the design URL,
    // size, color + client product id in metadata (the print bridge reads
    // metadata.client_product_id / design_url to fulfill). product_id must be a
    // UUID or null (external ids aren't ITP UUIDs).
    const { error: itemsError } = await supabase.from('order_items').insert(
      lines.map(l => ({
        order_id: order.id,
        product_id: (typeof l.productId === 'string' && UUID_RE.test(l.productId)) ? l.productId : null,
        product_name: l.name,
        quantity: l.quantity,
        unit_price: l.unitAmount / 100,
        subtotal: (l.unitAmount * l.quantity) / 100,
        metadata: {
          client_product_id: l.productId ?? null,
          design_url: l.designUrl ?? null,
          image_url: l.image ?? null,
          size: l.size ?? null,
          color: l.color ?? null,
          // Both placements for the DTF operator when the product ships with
          // print-ready files: where they are in the private bucket. GET
          // /api/orders turns these into short-lived print_files links.
          ...(l.printFileRefs ? { print_file_refs: l.printFileRefs } : {}),
        }
      }))
    )
    if (itemsError) {
      req.log?.error({ err: itemsError, orderId: order.id }, 'storefront: failed to insert order items')
    }

    const baseSuccess = isHttpUrl(successUrl) ? successUrl : DEFAULT_SUCCESS_URL
    const baseCancel = isHttpUrl(cancelUrl) ? cancelUrl : DEFAULT_CANCEL_URL

    const successWithParams = withParams(baseSuccess, { order: encodeURIComponent(orderNumber), session_id: '{CHECKOUT_SESSION_ID}' })
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: lines.map(l => ({
        quantity: l.quantity,
        price_data: {
          currency: 'usd',
          unit_amount: l.unitAmount,
          product_data: {
            name: l.name,
            ...(isHttpUrl(l.image) ? { images: [l.image] } : {})
          }
        }
      })),
      ...(email ? { customer_email: email } : {}),
      // Embedded mode renders inside the storefront's own page (no redirect);
      // hosted mode keeps the classic success/cancel redirect pair.
      ...(useEmbedded
        ? { ui_mode: 'embedded' as const, return_url: successWithParams }
        : { success_url: successWithParams, cancel_url: baseCancel }),
      // The chosen carrier rate (from /api/shipping/rates) becomes the Stripe
      // shipping line so the buyer pays it with the order.
      ...(shipCents > 0
        ? {
            shipping_options: [{
              shipping_rate_data: {
                type: 'fixed_amount' as const,
                display_name: shipLabel,
                fixed_amount: { amount: shipCents, currency: 'usd' }
              }
            }]
          }
        : {}),
      // Skip re-collecting the address when the storefront already captured it
      // (that address is what the rate was quoted against, and it's on the order).
      ...(providedAddress ? {} : { shipping_address_collection: { allowed_countries: ['US'] } }),
      phone_number_collection: { enabled: !providedAddress },
      metadata: { orderId: order.id, orderNumber, source: storefront },
      // This is the bridge to ITP's existing webhook: payment_intent.succeeded ->
      // handleCheckoutOrderPayment marks the order paid + emails the buyer.
      payment_intent_data: {
        description: `Order ${orderNumber} (${storefront})`,
        metadata: { orderId: order.id, orderNumber, userId: '', itcCreditAmount: '0', itcCreditUSD: '0' }
      }
    })

    await supabase
      .from('orders')
      .update({ metadata: { ...order.metadata, stripe_session_id: session.id } })
      .eq('id', order.id)

    req.log?.info({
      orderId: order.id,
      orderNumber,
      storefront,
      amount: subtotalCents / 100,
      itemCount: lines.length,
      sessionId: session.id
    }, 'storefront checkout session created')

    if (useEmbedded) {
      // client_secret mounts Stripe's Embedded Checkout on the storefront's own
      // page; the publishable key is public by design and pairs with it.
      return res.json({
        clientSecret: session.client_secret,
        publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
        orderId: order.id,
        orderNumber,
        sessionId: session.id
      })
    }
    return res.json({ url: session.url, orderId: order.id, orderNumber, sessionId: session.id })
  } catch (error: any) {
    req.log?.error({ err: error }, 'storefront checkout failed')
    return res.status(500).json({ error: 'Failed to create checkout', message: error.message })
  }
})

// POST /api/storefront/products — a trusted creator storefront (Darrell V2
// Merch Studio) publishes a designed product INTO ITP. Requires a
// creator-mapped key (STOREFRONT_CREATOR_KEYS); the legacy unscoped key is
// rejected because there is no creator to own the product.
//
// multipart/form-data:
//   front_print  PNG file, REQUIRED — print-ready front art (300 DPI at print
//                size, transparent bg; the studio enforces DPI before publish)
//   back_print   PNG file, optional — print-ready back art (adds the
//                extra-location upcharge to cost_price)
//   mockups      up to 10 images (png/jpg/webp) — per-color composites shown
//                in the review queue and on /shop
//   name         REQUIRED
//   retailPrice  REQUIRED, dollars ("24.99"); must beat cost or publish fails
//   description  optional
//   colors       optional — JSON array or CSV ("Black,White")
//   sizes        optional — JSON array or CSV ("S,M,L,XL,2XL")
//   placement    optional — JSON blob of designer transforms (stored verbatim).
//                For a 3D-print lane, placement.print3d ({ material, color_mode,
//                magnet_sockets, size_tier, stl_url, glb_url, ... }) is lifted
//                into metadata.print3d — see model_file below.
//   model_file   optional — a 3D-print mesh (.stl or .glb) for a 3D-print
//                product (categorySlug '3d-prints'). Saved to ITP's PRIVATE
//                bucket and recorded as a gs:// reference in
//                metadata.print3d.stl_url / glb_url (by extension), taking
//                precedence over any URL already present in placement.print3d.
//                The reply's files.model is a 60-minute link to check it.
//   externalRef  optional — the storefront's draft id, echoed for reconciliation
//
// The product is created AS the mapped creator: created_by_user_id=<creator>,
// is_user_generated=true, status='pending_approval',
// cost_price=$12 base (+$5 back upcharge; env-tunable). Files land in ITP GCS
// storage; the product lands in the existing admin approval queue
// (metadata.user_submitted + status='pending_approval'), and on approval goes
// live on the creator's scoped /catalog.
router.post('/products', requireStorefrontSecret, (req: Request, res: Response, next) => {
  upload.fields([
    { name: 'front_print', maxCount: 1 },
    { name: 'back_print', maxCount: 1 },
    { name: 'mockups', maxCount: 10 },
    { name: 'model_file', maxCount: 1 }
  ])(req, res, (err: any) => {
    if (err) return res.status(400).json({ error: 'Upload failed', message: err.message })
    next()
  })
}, async (req: Request, res: Response): Promise<any> => {
  try {
    const creatorUserId = req.storefront?.creatorUserId
    const vendor = req.storefront?.vendor || 'storefront'
    if (!creatorUserId) {
      return res.status(403).json({ error: 'This storefront key has no creator mapping — product publishing requires a creator-scoped key' })
    }

    const files = (req.files || {}) as { [field: string]: Express.Multer.File[] }
    const frontPrint = files.front_print?.[0]
    const backPrint = files.back_print?.[0]
    const mockupFiles = files.mockups || []
    const modelFile = files.model_file?.[0]

    if (!frontPrint) {
      return res.status(400).json({ error: 'front_print PNG is required' })
    }

    const name = (typeof req.body.name === 'string' ? req.body.name : '').trim()
    if (!name) {
      return res.status(400).json({ error: 'name is required' })
    }

    const retailUsd = Number(req.body.retailPrice ?? (Number(req.body.retailPriceCents) / 100))
    if (!Number.isFinite(retailUsd) || retailUsd <= 0) {
      return res.status(400).json({ error: 'retailPrice (dollars) is required' })
    }

    const garmentType = (typeof req.body.garmentType === 'string' && req.body.garmentType.trim())
      ? req.body.garmentType.trim()
      : null
    const garmentLabel = (typeof req.body.garmentLabel === 'string' && req.body.garmentLabel.trim())
      ? req.body.garmentLabel.trim()
      : null
    const categorySlug = (typeof req.body.categorySlug === 'string' && req.body.categorySlug.trim())
      ? req.body.categorySlug.trim()
      : null

    const rawExpectedCost = req.body.expectedCostUsd
    const expectedCostUsd = (rawExpectedCost !== undefined && rawExpectedCost !== null && rawExpectedCost !== '')
      ? Number(rawExpectedCost)
      : null

    if (expectedCostUsd !== null && (isNaN(expectedCostUsd) || !Number.isFinite(expectedCostUsd))) {
      return res.status(400).json({ error: 'expectedCostUsd must be a valid number' })
    }

    // D1 cost: base + extra-location upcharge when a back print ships.
    // Base cost is resolved from environment variables based on garmentType, falling back to BASE_COST_USD.
    let baseCost = BASE_COST_USD
    if (garmentType) {
      const envVarName = `STOREFRONT_${garmentType.toUpperCase().replace(/[- ]/g, '_')}_BASE_COST_USD`
      const envValue = process.env[envVarName]
      if (envValue) {
        const parsedCost = Number(envValue)
        if (Number.isFinite(parsedCost) && parsedCost > 0) {
          baseCost = parsedCost
        }
      }
    }

    const costUsd = baseCost + (backPrint ? BACK_PRINT_UPCHARGE_USD : 0)

    // Verify expectedCostUsd matches calculated cost if provided (compare in cents to avoid floats)
    if (expectedCostUsd !== null) {
      const expectedCents = Math.round(expectedCostUsd * 100)
      const calculatedCents = Math.round(costUsd * 100)
      if (expectedCents !== calculatedCents) {
        return res.status(400).json({
          error: `Expected cost ($${expectedCostUsd.toFixed(2)}) does not match calculated cost ($${costUsd.toFixed(2)})`,
          calculatedCostUsd: costUsd,
          expectedCostUsd
        })
      }
    }

    if (retailUsd <= costUsd) {
      return res.status(400).json({
        error: `Retail price must exceed base cost ($${costUsd.toFixed(2)})`,
        costUsd,
        retailUsd
      })
    }

    const description = (typeof req.body.description === 'string' && req.body.description.trim())
      ? req.body.description.trim()
      : null
    const colors = parseListField(req.body.colors)
    const sizes = parseListField(req.body.sizes)
    const externalRef = (typeof req.body.externalRef === 'string' && req.body.externalRef.trim())
      ? req.body.externalRef.trim()
      : null
    // SEO metadata fields (optional — Merch Studio "Write the listing for me").
    // Populates existing meta_title / meta_description / search_keywords columns
    // (20260706_product_seo_columns.sql) + the new alt_text column
    // (20260714_product_alt_text.sql). Stored flat so product pages read them
    // directly; keywords join to comma-separated search_keywords string.
    const seoTitle = (typeof req.body.seoTitle === 'string' && req.body.seoTitle.trim())
      ? req.body.seoTitle.trim().slice(0, 200)
      : null
    const metaDescription = (typeof req.body.metaDescription === 'string' && req.body.metaDescription.trim())
      ? req.body.metaDescription.trim().slice(0, 320)
      : null
    const keywords = parseListField(req.body.keywords, 30)
    const customSlug = (typeof req.body.customSlug === 'string' && req.body.customSlug.trim())
      ? req.body.customSlug.trim().slice(0, 100)
      : null
    const altText = (typeof req.body.altText === 'string' && req.body.altText.trim())
      ? req.body.altText.trim().slice(0, 200)
      : null

    let placement: any = null
    if (typeof req.body.placement === 'string' && req.body.placement.trim()) {
      try { placement = JSON.parse(req.body.placement) } catch { /* stored as null; not fatal */ }
    }

    // Store print files + mockups in ITP storage (GCS) — ITP owns everything
    // after Publish. The print files are the creator's art at press
    // resolution, so they go to the PRIVATE bucket and are recorded in
    // product_print_files (service role only) once the product exists. The
    // public products row never carries a link to them (task b312de9c).
    const batchId = nanoid(10)
    const basePath = `merch-studio/${vendor}/${batchId}`
    const printRefs: PrintFileRefs = {
      bucket: PRINT_FILES_BUCKET,
      front: await storePrintFile(frontPrint.buffer, printFilePath(vendor, batchId, 'front')),
      back: backPrint ? await storePrintFile(backPrint.buffer, printFilePath(vendor, batchId, 'back')) : null,
    }
    const mockupUrls: string[] = []
    for (let i = 0; i < mockupFiles.length; i++) {
      const f = mockupFiles[i]
      const ext = f.mimetype === 'image/jpeg' ? 'jpg' : f.mimetype === 'image/webp' ? 'webp' : 'png'
      const uploaded = await uploadImageFromBuffer(f.buffer, `${basePath}/mockup-${i + 1}.${ext}`, f.mimetype)
      mockupUrls.push(uploaded.publicUrl)
    }

    // 3D-print spec: placement.print3d (sent by the print3d lane) plus the
    // mesh file, when uploaded, taking precedence over any URL placement
    // already carried (placement's may be a short-lived signed url from the
    // sender's own storage).
    const placementPrint3d = (placement && typeof placement === 'object' && placement.print3d && typeof placement.print3d === 'object')
      ? placement.print3d as Record<string, unknown>
      : null
    // The mesh is the print-ready deliverable, so it goes to the PRIVATE
    // bucket like the print files; the row stores its gs:// reference and the
    // print bridge signs it per pull (task 1417e863).
    let modelUpload: { ref: string; ext: 'stl' | 'glb' } | null = null
    if (modelFile) {
      const modelExt = (modelFile.originalname.split('.').pop() || '').toLowerCase() === 'glb' ? 'glb' : 'stl'
      const ref = await storeModelFile(modelFile.buffer, printModelFilePath(vendor, batchId, modelExt), modelExt)
      modelUpload = { ref, ext: modelExt }
    }
    const print3d = (placementPrint3d || modelUpload) ? {
      material: (typeof placementPrint3d?.material === 'string' && placementPrint3d.material) || 'PLA',
      color_mode: placementPrint3d?.color_mode === 'color4' ? 'color4' : 'grey',
      magnet_sockets: typeof placementPrint3d?.magnet_sockets === 'number' ? placementPrint3d.magnet_sockets : 2,
      size_tier: typeof placementPrint3d?.size_tier === 'string' ? placementPrint3d.size_tier : null,
      stl_url: modelUpload?.ext === 'stl'
        ? modelUpload.ref
        : (typeof placementPrint3d?.stl_url === 'string' ? placementPrint3d.stl_url : null),
      glb_url: modelUpload?.ext === 'glb'
        ? modelUpload.ref
        : (typeof placementPrint3d?.glb_url === 'string' ? placementPrint3d.glb_url : null),
    } : null

    // Resolve the category dynamically. Fall back to 'shirts' if not specified.
    const resolvedCategorySlug = (categorySlug && categorySlug.toLowerCase()) || 'shirts'
    const resolvedCategoryName = resolvedCategorySlug
      .split('-')
      .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')

    let categoryId: string | null = null
    const { data: existingCategory } = await supabase
      .from('product_categories')
      .select('id')
      .eq('slug', resolvedCategorySlug)
      .maybeSingle()
    if (existingCategory) {
      categoryId = existingCategory.id
    } else {
      const { data: newCategory } = await supabase
        .from('product_categories')
        .insert({ slug: resolvedCategorySlug, name: resolvedCategoryName })
        .select('id')
        .single()
      categoryId = newCategory?.id ?? null
    }

    // Unique slug — prefer the Merch Studio custom slug when provided, otherwise
    // auto-generate from name (same pattern as the AI product flows).
    const slugCandidate = customSlug ? slugify(customSlug) : slugify(name)
    const { data: existingProducts } = await supabase
      .from('products')
      .select('slug')
      .like('slug', `${slugCandidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}%`)
    const uniqueSlug = generateUniqueSlug(slugCandidate, existingProducts?.map((p: any) => p.slug).filter(Boolean) || [])

    // The creator's public name, for the "Design by ..." credit on the ITP
    // product page (backend/shared/creator-product.ts). Display/full name only:
    // a bare username reads as a typo on a credit line.
    const { data: creatorProfile } = await supabase
      .from('user_profiles')
      .select('display_name, full_name')
      .eq('id', creatorUserId)
      .maybeSingle()
    const creatorName = [creatorProfile?.display_name, creatorProfile?.full_name]
      .map(v => (typeof v === 'string' ? v.trim() : ''))
      .find(Boolean) || null

    const hasBack = !!printRefs.back
    const printLocations = hasBack ? ['front_image', 'back_image'] : ['front_image']

    const { data: product, error: productError } = await supabase
      .from('products')
      .insert({
        category_id: categoryId,
        name,
        slug: uniqueSlug,
        description: description || `${name} — custom ${garmentLabel || 'shirt'}`,
        price: retailUsd,
        cost_price: costUsd,
        status: 'pending_approval', // lands in the existing admin approval queue
        is_active: true, // sellable gate is status+is_active; status holds it back until approval
        // Mockups only: the print file is never a public picture. With no
        // mockups the approval gate holds the product as incomplete anyway.
        images: mockupUrls,
        category: resolvedCategorySlug,
        print_locations: printLocations,
        ...(sizes.length ? { sizes } : {}),
        ...(colors.length ? { colors } : {}),
        ...(seoTitle ? { meta_title: seoTitle } : {}),
        ...(metaDescription ? { meta_description: metaDescription } : {}),
        ...(keywords.length ? { search_keywords: keywords.join(', ') } : {}),
        ...(altText ? { alt_text: altText } : {}),
        is_user_generated: true,
        created_by_user_id: creatorUserId,
        metadata: {
          user_submitted: true, // approval-queue filter key
          creator_id: creatorUserId,
          ...(creatorName ? { creator_name: creatorName } : {}),
          source: 'merch-studio',
          storefront_vendor: vendor,
          external_ref: externalRef,
          placement,
          ...(print3d ? { print3d } : {}),
          // Direct-print product: the uploaded 300-DPI transparent PNG IS the
          // print-ready deliverable. The row says only WHICH placements have
          // one; the files are private (services/print-files.ts). The
          // approval completeness gate skips AI-generation artifacts
          // (halftone, DTF) for products with print files.
          print_file_placements: placementsOf(printRefs),
          mockup_url: mockupUrls[0] || null,
          assets: {
            mockups: mockupUrls,
          },
          cost_breakdown: {
            base_usd: baseCost,
            back_upcharge_usd: hasBack ? BACK_PRINT_UPCHARGE_USD : 0,
          },
          submitted_at: new Date().toISOString(),
          garment_type: garmentType,
          garment_label: garmentLabel,
        },
      })
      .select('id, slug, status')
      .single()

    if (productError) {
      req.log?.error({ err: productError, vendor }, 'storefront: product create failed')
      return res.status(500).json({ error: 'Failed to create product', message: productError.message })
    }

    // A product the press floor cannot find the art for must not exist: undo
    // the row so the storefront's retry starts clean.
    try {
      await savePrintFileRefs(product.id, printRefs)
    } catch (refsError: any) {
      req.log?.error({ err: refsError, productId: product.id, vendor }, 'storefront: print file record failed, product removed')
      await supabase.from('products').delete().eq('id', product.id)
      return res.status(500).json({ error: 'Failed to create product', message: 'Could not record the print files' })
    }

    req.log?.info({
      productId: product.id,
      vendor,
      creatorUserId,
      retailUsd,
      costUsd,
      backPrint: hasBack,
      mockups: mockupUrls.length,
      modelFile: !!modelUpload
    }, 'storefront: creator product submitted for approval')

    // The publishing storefront may check what it sent: short-lived links,
    // never stored anywhere.
    const signedPrints = await signPrintFileRefs(printRefs, 60)
    const signedModel = modelUpload ? await signModelFileRef(modelUpload.ref, { ttlMinutes: 60 }) : null

    return res.status(201).json({
      productId: product.id,
      slug: product.slug,
      status: product.status, // 'pending_approval'
      name,
      retailUsd,
      costUsd,
      files: {
        ...signedPrints,
        ...(signedModel ? { model: signedModel } : {}),
        mockups: mockupUrls,
      },
      ...(print3d ? { print3d } : {}),
    })
  } catch (error: any) {
    req.log?.error({ err: error }, 'storefront: product create crashed')
    return res.status(500).json({ error: 'Failed to create product', message: error.message })
  }
})

// GET /api/storefront/products/status — creator-scoped review-status pull, so an
// external storefront can reconcile its local design records with ITP's approval
// pipeline. The /catalog only lists SELLABLE products, so an approval is visible
// there but a REJECTION never is — this endpoint reports both, keyed by product
// id + the externalRef the storefront sent at publish time.
//
// Requires a creator-mapped key (same 403 rule as POST /products — the legacy
// unscoped key has no creator whose products it could report on).
//
// Query: ?ids=<csv of product uuids> narrows the report (max 200); without it,
// every product this vendor published (metadata.storefront_vendor) is returned,
// newest first (max 500).
//
// Response: { vendor, products: [{ productId, externalRef, status,
// rejectionReason, rawStatus }] } where `status` collapses ITP internals to the
// storefront contract:
//   'active'           — approved AND sellable (status 'active' + is_active)
//   'rejected'         — sent back (reason from metadata.rejection_reason)
//   'pending_approval' — anything else (in queue, incomplete, deactivated)
router.get('/products/status', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  try {
    const creatorUserId = req.storefront?.creatorUserId
    const vendor = req.storefront?.vendor || 'storefront'
    if (!creatorUserId) {
      return res.status(403).json({ error: 'This storefront key has no creator mapping — status reporting requires a creator-scoped key' })
    }

    const ids = (typeof req.query.ids === 'string' ? req.query.ids : '')
      .split(',')
      .map(s => s.trim())
      .filter(s => UUID_RE.test(s))
      .slice(0, 200)

    let query = supabase
      .from('products')
      .select('id, status, is_active, metadata')
      .eq('created_by_user_id', creatorUserId)

    if (ids.length > 0) {
      query = query.in('id', ids)
    } else {
      query = query
        .eq('metadata->>storefront_vendor', vendor)
        .order('created_at', { ascending: false })
        .limit(500)
    }

    const { data, error } = await query
    if (error) {
      return res.status(500).json({ error: 'Failed to load product statuses', message: error.message })
    }

    const products = (data || []).map((p: any) => {
      const rejected = p.status === 'rejected'
      return {
        productId: p.id,
        externalRef: p.metadata?.external_ref ?? null,
        status: (p.status === 'active' && p.is_active !== false) ? 'active'
          : rejected ? 'rejected'
          : 'pending_approval',
        rawStatus: p.status,
        rejectionReason: rejected ? (p.metadata?.rejection_reason ?? null) : null,
      }
    })

    return res.json({ vendor, products })
  } catch (error: any) {
    req.log?.error({ err: error }, 'storefront: product status report failed')
    return res.status(500).json({ error: 'Failed to load product statuses', message: error.message })
  }
})

// POST /api/storefront/orders — an order a vendor site ALREADY took payment for
// (ZenTress Head Spa, task d2e4d280: its own Stripe platform charged the buyer,
// ITP's share as the application fee). Lands paid in normal order management
// with its print files, and a QR stand line queues the Earth builder. ITP
// re-prices every line and refuses a share that is not its own number
// (services/vendor-prepaid-orders.ts). Only vendors in STOREFRONT_PREPAID_VENDORS.
//
// Body: { externalRef, orderType: 'store' | 'spa', itpShareCents, shippingCents,
//         payment: { paymentIntentId, chargeId?, account?, livemode, amountCents },
//         customer: { name, email, shipping },
//         lines: [{ kind: 'shirt' | 'mug' | 'qr-stand' | 'metal', name?, quantity, size?, color?,
//                   backPrint?, printLocation?, retailCents?, frontPng?, backPng?, qr?: { link, caption, logoPng? } }] }
// Reply: { orderId, orderNumber, itpShareCents, duplicate }
router.post('/orders', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  try {
    const result = await createPrepaidVendorOrder({ vendor: req.storefront?.vendor || '', body: req.body }, req.log)
    return res.status(result.duplicate ? 200 : 201).json(result)
  } catch (error: any) {
    if (error instanceof PrepaidOrderError) {
      return res.status(error.status).json({ error: error.message, ...(error.detail || {}) })
    }
    req.log?.error({ err: error }, 'storefront prepaid order failed')
    return res.status(500).json({ error: 'Failed to record order' })
  }
})

// GET /api/storefront/orders/:externalRef — where ITP has a prepaid order the
// vendor sent (task cb187ff5), so the vendor's own order row moves on its own.
// Scoped to the key's vendor: one site can never read another's orders.
// Reply: { orderId, orderNumber, externalRef, stage, status, trackingNumber,
//          carrier, trackingUrl, shippedAt, deliveredAt, updatedAt }
//   stage: received | in_production | shipped | delivered | cancelled | on_hold
//   trackingUrl is null unless ITP knows the carrier (never a search link).
router.get('/orders/:externalRef', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  try {
    const order = await readPrepaidVendorOrder(req.storefront?.vendor || '', req.params.externalRef)
    if (!order) return res.status(404).json({ error: 'Order not found' })
    return res.json(order)
  } catch (error: any) {
    if (error instanceof PrepaidOrderError) return res.status(error.status).json({ error: error.message })
    req.log?.error({ err: error }, 'storefront prepaid order read failed')
    return res.status(500).json({ error: 'Failed to read order' })
  }
})

// GET /api/storefront/sales?since=<ISO>&limit=<n> — what this creator
// storefront's products sold (task edf62053). READ ONLY: one line per (order,
// product) with the storefront's own externalRef, quantity, what the buyer paid,
// the order's paid state (paid / disputed / refunded / cancelled) and what ITP
// booked to the creator account. The I AM Network reads it to pay each member
// their share; ITP's own creator margin booking is unchanged.
// since defaults to 120 days ago; limit to 1000 (max 2000). Orders whose last
// change is at or after `since` are listed, so a later refund shows up again.
// Scoped like /products/status: a creator-mapped key only, its own products.
router.get('/sales', requireStorefrontSecret, async (req: Request, res: Response): Promise<any> => {
  try {
    const creatorUserId = req.storefront?.creatorUserId
    const vendor = req.storefront?.vendor || 'storefront'
    if (!creatorUserId) {
      return res.status(403).json({ error: 'This storefront key has no creator mapping — sales reporting requires a creator-scoped key' })
    }
    const rawSince = typeof req.query.since === 'string' ? req.query.since : ''
    const sinceMs = rawSince ? Date.parse(rawSince) : Date.now() - 120 * 86_400_000
    if (!Number.isFinite(sinceMs)) return res.status(400).json({ error: 'since must be an ISO date' })
    const rawLimit = Number(req.query.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 2000) : 1000

    const sales = await listStorefrontSales({ creatorUserId, vendor, since: new Date(sinceMs).toISOString(), limit: limit + 1 })
    return res.json({ vendor, since: new Date(sinceMs).toISOString(), sales: sales.slice(0, limit), more: sales.length > limit })
  } catch (error: any) {
    req.log?.error({ err: error }, 'storefront: sales report failed')
    return res.status(500).json({ error: 'Failed to load sales', message: error.message })
  }
})

export default router
