// Prepaid vendor orders (task d2e4d280, ZenTress Head Spa's merch): ITP's own
// price for every line, the share it refuses to be short-changed on, and what
// lands on the order the press reads.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const tables: Record<string, any[]> = { orders: [], order_items: [], qr_stand_builds: [] }
const uploads: string[] = []

vi.mock('../lib/supabase.js', () => {
  const from = (table: string) => {
    const filters: Array<(r: any) => boolean> = []
    const q: any = {
      select: () => q,
      eq: (col: string, val: any) => {
        filters.push((r) => {
          if (col.startsWith('metadata->>')) return String(r.metadata?.[col.slice(11)]) === String(val)
          return r[col] === val
        })
        return q
      },
      order: () => q,
      limit: async () => ({ data: tables[table].filter((r) => filters.every((f) => f(r))), error: null }),
      insert: (rows: any) => {
        const list = (Array.isArray(rows) ? rows : [rows]).map((r) => ({ id: `${table}-${tables[table].length + 1}`, created_at: 'now', ...r }))
        tables[table].push(...list)
        const res = { data: list, error: null }
        return { select: () => ({ single: async () => ({ data: list[0], error: null }) }), then: (ok: any) => ok(res) }
      },
      delete: () => ({ eq: async (col: string, val: any) => { tables[table] = tables[table].filter((r) => r[col] !== val); return { error: null } } }),
      then: (ok: any) => ok({ data: tables[table].filter((r) => filters.every((f) => f(r))), error: null }),
    }
    return q
  }
  return { supabase: { from } }
})
vi.mock('./google-cloud-storage.js', () => ({
  uploadImageFromBuffer: async (_b: Buffer, path: string) => { uploads.push(path); return { publicUrl: `https://x/${path}`, path } },
  uploadBufferToBucket: async (_bucket: string, _b: Buffer, path: string) => { uploads.push(path); return path },
  signObjectInBucket: async () => 'https://signed',
  getSignedUrl: async () => 'https://signed',
}))

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const { priceVendorOrder, vendorPricingRules, itpUnitCents } = await import('../shared/vendor-order-pricing.js')
const { createPrepaidVendorOrder, readPrepaidVendorOrder, vendorOrderStage, vendorTrackingUrl, PrepaidOrderError } = await import('./vendor-prepaid-orders.js')

// A real 1x1 PNG, so the stand logo goes through sharp for real.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const shirt = (over: Record<string, any> = {}) => ({ kind: 'shirt', name: 'ZenTress Tee', quantity: 1, size: 'M', color: 'Black', printLocation: 'left chest', frontPng: PNG, ...over })
const mug = (over: Record<string, any> = {}) => ({ kind: 'mug', name: 'ZenTress Mug', quantity: 1, frontPng: PNG, ...over })
const stand = (over: Record<string, any> = {}) => ({ kind: 'qr-stand', quantity: 1, qr: { link: 'zentressheadspa.com/book', caption: 'Review Us', logoPng: PNG }, ...over })
const body = (lines: any[], over: Record<string, any> = {}) => ({
  externalRef: 'zt-order-1',
  orderType: 'spa',
  shippingCents: 500,
  payment: { paymentIntentId: 'pi_test123', livemode: false, amountCents: 99999 },
  customer: { name: 'ZenTress Head Spa', email: 'info@zentressheadspa.com', shipping: { address: '1 Main St', city: 'Atlanta', state: 'GA', zip: '30301' } },
  lines,
  ...over,
})
const share = (lines: any[], type: 'spa' | 'store', ship = 500) => priceVendorOrder(lines, type, ship).itpShareCents

beforeEach(() => {
  for (const k of Object.keys(tables)) tables[k] = []
  uploads.length = 0
  process.env.STOREFRONT_PREPAID_VENDORS = 'zentress'
  process.env.STOREFRONT_ACCEPT_TEST_ORDERS = '1'
  delete process.env.STOREFRONT_BASE_COST_USD
  delete process.env.STOREFRONT_MUG_BASE_COST_USD
  delete process.env.STOREFRONT_CREATOR_FEE_PERCENT
})

describe('ITP pricing for a vendor order', () => {
  const rules = vendorPricingRules()
  const unit = (line: any, type: 'spa' | 'store' = 'spa') => itpUnitCents(line, type, rules)

  it('shirt: $12 base, +$5 back, +$2.50 at 2XL and up, $14 floor for the spa', () => {
    expect(unit({ kind: 'shirt', quantity: 1, size: 'M' }, 'store')).toBe(1200)
    expect(unit({ kind: 'shirt', quantity: 1, size: 'M', backPrint: true }, 'store')).toBe(1700)
    expect(unit({ kind: 'shirt', quantity: 1, size: '2XL' }, 'store')).toBe(1450)
    expect(unit({ kind: 'shirt', quantity: 1, size: '3XL', backPrint: true }, 'store')).toBe(1950)
    expect(unit({ kind: 'shirt', quantity: 1, size: 'M' })).toBe(1400)
    expect(unit({ kind: 'shirt', quantity: 1, size: '2XL' })).toBe(1450)
    expect(unit({ kind: 'shirt', quantity: 1, size: 'L', backPrint: true })).toBe(1700)
  })

  it('mug $8, stand $17.95', () => {
    expect(unit({ kind: 'mug', quantity: 1 })).toBe(800)
    expect(unit({ kind: 'qr-stand', quantity: 1 })).toBe(1795)
  })

  it('store lines add 3% of retail; the stand and spa orders never do', () => {
    const p = priceVendorOrder(
      [{ kind: 'shirt', quantity: 2, size: 'M', retailCents: 2500 }, { kind: 'mug', quantity: 1, retailCents: 1600 }],
      'store',
      500
    )
    expect(p.itemsCents).toBe(2 * 1200 + 800)
    expect(p.feeCents).toBe(150 + 48)
    expect(p.itpShareCents).toBe(3200 + 198 + 500)
    expect(priceVendorOrder([{ kind: 'shirt', quantity: 1, size: 'M' }], 'spa', 0).feeCents).toBe(0)
  })

  it('refuses a store price under ITP cost', () => {
    expect(() => priceVendorOrder([{ kind: 'mug', quantity: 1, retailCents: 800 }], 'store', 0)).toThrow(/below ITP cost/)
    expect(() => priceVendorOrder([{ kind: 'shirt', quantity: 1, size: 'M' }], 'store', 0)).toThrow(/retail price/)
  })
})

describe('POST /api/storefront/orders (createPrepaidVendorOrder)', () => {
  it('records a paid spa order: shirt, mug and stand at ITP prices, art in the private bucket, stand queued', async () => {
    const lines = [shirt({ size: '2XL', backPrint: true, backPng: PNG }), mug({ quantity: 2 }), stand()]
    const res = await createPrepaidVendorOrder({ vendor: 'zentress', body: body(lines, { itpShareCents: share(lines, 'spa') }) })
    expect(res.duplicate).toBe(false)
    expect(res.itpShareCents).toBe(1950 + 1600 + 1795 + 500)

    const order = tables.orders[0]
    expect(order.payment_status).toBe('paid')
    expect(order.status).toBe('processing')
    expect(order.source).toBe('zentress')
    expect(order.total).toBe(58.45)
    expect(order.metadata.external_ref).toBe('zt-order-1')
    expect(order.metadata.test_mode).toBe(true)
    expect(order.notes).toMatch(/TEST ORDER/)

    const [s, m, q] = tables.order_items
    expect([s.unit_price, m.unit_price, q.unit_price]).toEqual([19.5, 8, 17.95])
    expect(m.subtotal).toBe(16)
    expect(s.metadata.print_file_refs.front).toMatch(/^print-files\/vendor-orders\/zentress\/.+\/line-0-front\.png$/)
    expect(s.metadata.print_file_refs.back).toMatch(/line-0-back\.png$/)
    expect(s.metadata).toMatchObject({ size: '2XL', color: 'Black', print_location: 'left chest', back_print: true })
    expect(q.metadata.qr_stand).toMatchObject({ line_index: 2, link: 'https://zentressheadspa.com/book', caption: 'Review Us' })
    expect(q.metadata.qr_stand.logo_path).toMatch(/^qr-stand-logos\/[0-9a-f-]{36}\.png$/)
    expect(uploads).toContain(q.metadata.qr_stand.logo_path)
    expect(tables.qr_stand_builds).toHaveLength(1)
    expect(tables.qr_stand_builds[0]).toMatchObject({ link: 'https://zentressheadspa.com/book', caption: 'Review Us' })
  })

  it('a store order keeps the retail and ITP fee on each line', async () => {
    const lines = [shirt({ retailCents: 2500 }), mug({ retailCents: 1600 })]
    await createPrepaidVendorOrder({ vendor: 'zentress', body: body(lines, { orderType: 'store', itpShareCents: share(lines, 'store') }) })
    const [s, m] = tables.order_items
    expect(s).toMatchObject({ unit_price: 12, metadata: { retail_unit_cents: 2500, itp_fee_cents: 75 } })
    expect(m).toMatchObject({ unit_price: 8, metadata: { retail_unit_cents: 1600, itp_fee_cents: 48 } })
    expect(tables.orders[0].metadata.itp_share).toEqual({ items_cents: 2000, fee_cents: 123, shipping_cents: 500, total_cents: 2623 })
  })

  it('refuses a share that is not ITP\'s number, and says what ITP\'s is', async () => {
    const lines = [shirt()]
    const err = await createPrepaidVendorOrder({ vendor: 'zentress', body: body(lines, { itpShareCents: 1399 + 500 }) }).catch((e) => e)
    expect(err).toBeInstanceOf(PrepaidOrderError)
    expect(err.status).toBe(409)
    expect(err.detail).toEqual({ itpShareCents: 1900, claimedCents: 1899 })
    expect(tables.orders).toHaveLength(0)
  })

  it('refuses a Stripe test payment unless the box accepts test orders', async () => {
    delete process.env.STOREFRONT_ACCEPT_TEST_ORDERS
    const lines = [mug()]
    const err = await createPrepaidVendorOrder({ vendor: 'zentress', body: body(lines, { itpShareCents: share(lines, 'spa') }) }).catch((e) => e)
    expect(err.status).toBe(422)
    const live = body(lines, { itpShareCents: share(lines, 'spa'), payment: { paymentIntentId: 'pi_live1', livemode: true, amountCents: 1300 } })
    const ok = await createPrepaidVendorOrder({ vendor: 'zentress', body: live })
    expect(ok.duplicate).toBe(false)
    expect(tables.orders[0].notes).toBeNull()
  })

  it('only vendors switched on may send prepaid orders', async () => {
    const lines = [mug()]
    const err = await createPrepaidVendorOrder({ vendor: 'darrell', body: body(lines, { itpShareCents: share(lines, 'spa') }) }).catch((e) => e)
    expect(err.status).toBe(403)
  })

  it('the same site order twice is one ITP order', async () => {
    const lines = [mug()]
    const b = body(lines, { itpShareCents: share(lines, 'spa') })
    const first = await createPrepaidVendorOrder({ vendor: 'zentress', body: b })
    const again = await createPrepaidVendorOrder({ vendor: 'zentress', body: b })
    expect(again).toMatchObject({ duplicate: true, orderId: first.orderId, itpShareCents: 1300 })
    expect(tables.orders).toHaveLength(1)
  })

  it('checks the stand the way the order page does, and keeps it out of a store order', async () => {
    const tooLong = [stand({ qr: { link: 'https://zentressheadspa.com/' + 'x'.repeat(60), caption: 'Review Us' } })]
    expect((await createPrepaidVendorOrder({ vendor: 'zentress', body: body(tooLong, { itpShareCents: 2295 }) }).catch((e) => e)).message).toMatch(/shorter link/)
    const inStore = [stand()]
    expect((await createPrepaidVendorOrder({ vendor: 'zentress', body: body(inStore, { orderType: 'store', itpShareCents: 2295 }) }).catch((e) => e)).message).toMatch(/not sold in its store/)
  })

  it('needs PNG art for shirts and mugs, and the back print when there is one', async () => {
    const noArt = [mug({ frontPng: undefined })]
    expect((await createPrepaidVendorOrder({ vendor: 'zentress', body: body(noArt, { itpShareCents: 1300 }) }).catch((e) => e)).message).toMatch(/front print is required/)
    const jpeg = [mug({ frontPng: Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64') })]
    expect((await createPrepaidVendorOrder({ vendor: 'zentress', body: body(jpeg, { itpShareCents: 1300 }) }).catch((e) => e)).message).toMatch(/must be a PNG/)
    const noBack = [shirt({ backPrint: true })]
    expect((await createPrepaidVendorOrder({ vendor: 'zentress', body: body(noBack, { itpShareCents: 2200 }) }).catch((e) => e)).message).toMatch(/back print is required/)
  })
})

// ITW task f496f876: the I AM Network's living metal prints come in as a store
// order with one metal line, at ITP's own panel price, the same ITP share the
// network computed (ITW src/server/iam/metal-prints.ts metalSplit) to the cent.
describe('a metal print line (I AM Network)', () => {
  const metal = (over: Record<string, any> = {}) => ({ kind: 'metal', name: 'I AM living metal print 8 × 10 in', quantity: 1, size: '8x10', printLocation: 'landscape', retailCents: 2095, frontPng: PNG, ...over })

  it('is priced at the panel: 4x6 $8.95, 8x10 $16.95; any other size is refused', () => {
    const rules = vendorPricingRules()
    expect(itpUnitCents({ kind: 'metal', quantity: 1, size: '4x6' }, 'store', rules)).toBe(895)
    expect(itpUnitCents({ kind: 'metal', quantity: 1, size: '8x10' }, 'store', rules)).toBe(1695)
    expect(() => itpUnitCents({ kind: 'metal', quantity: 1, size: '5x7' }, 'store', rules)).toThrow(/4x6 or 8x10/)
  })

  it('the network\'s share matches ITP\'s to the cent: 8x10 at $20.95 + $8.95 shipping = $26.53', () => {
    expect(share([metal()], 'store', 895)).toBe(2653)
    expect(share([metal({ size: '4x6', retailCents: 1295 })], 'store', 895)).toBe(1829)
  })

  it('lands paid with its print file, its size and the metal-art category on the line', async () => {
    process.env.STOREFRONT_PREPAID_VENDORS = 'zentress,iamnetwork'
    const lines = [metal()]
    const result = await createPrepaidVendorOrder({
      vendor: 'iamnetwork',
      body: body(lines, { externalRef: 'iam-print-1', orderType: 'store', shippingCents: 895, itpShareCents: 2653, payment: { paymentIntentId: 'pi_test9', livemode: false, amountCents: 2990 } }),
    })
    expect(result).toMatchObject({ duplicate: false, itpShareCents: 2653 })
    expect(tables.orders[0]).toMatchObject({ source: 'iamnetwork', payment_status: 'paid', shipping_amount: 8.95 })
    expect(tables.order_items[0]).toMatchObject({
      product_name: 'I AM living metal print 8 × 10 in',
      unit_price: 16.95,
      metadata: { vendor_line_kind: 'metal', size: '8x10', category: 'metal-art', metal_size: '8x10', print_location: 'landscape', retail_unit_cents: 2095, itp_fee_cents: 63 },
    })
    expect(tables.order_items[0].metadata.print_file_refs.front).toBeTruthy()
    expect(uploads.some((u) => u.includes('vendor-orders/iamnetwork/'))).toBe(true)
  })

  it('refuses a size that is not pressed and a metal line with no art', async () => {
    process.env.STOREFRONT_PREPAID_VENDORS = 'iamnetwork'
    const bad = await createPrepaidVendorOrder({ vendor: 'iamnetwork', body: body([metal({ size: '11x14' })], { orderType: 'store', itpShareCents: 1 }) }).catch((e) => e)
    expect(bad.message).toMatch(/4x6 or 8x10/)
    const noArt = await createPrepaidVendorOrder({ vendor: 'iamnetwork', body: body([metal({ frontPng: undefined })], { orderType: 'store', itpShareCents: 2653 }) }).catch((e) => e)
    expect(noArt.message).toMatch(/front print is required/)
    expect(tables.orders).toHaveLength(0)
  })
})

// Task ac55c053: David priced a partner's I AM shirt at $12, which IS ITP's own
// price (ITW card c2d08c17, option A). The 3% on it comes out of I AM's pocket,
// so the door takes the line and a payment short by that 3%, from I AM only.
describe('a shirt I AM sells its partner at ITP\'s own price', () => {
  const partnerTee = (over: Record<string, any> = {}) => shirt({ name: 'I AM Tee', retailCents: 1200, ...over })
  const send = (lines: any[], paid: number, shareCents: number, over: Record<string, any> = {}) =>
    createPrepaidVendorOrder({
      vendor: 'iamnetwork',
      body: body(lines, { orderType: 'store', shippingCents: 750, itpShareCents: shareCents, payment: { paymentIntentId: 'pi_partner1', livemode: false, amountCents: paid }, ...over }),
    })
  const refusal = async (p: Promise<unknown>) => {
    const err: any = await p.catch((e) => e)
    expect(err).toBeInstanceOf(PrepaidOrderError)
    expect(tables.orders).toHaveLength(0)
    return [err.status, err.message]
  }
  beforeEach(() => { process.env.STOREFRONT_PREPAID_VENDORS = 'zentress,iamnetwork' })

  it('takes one M at $12: $19.50 paid, ITP still owed $19.86', async () => {
    expect(await send([partnerTee()], 1950, 1986)).toMatchObject({ duplicate: false, itpShareCents: 1986 })
    expect(tables.orders[0]).toMatchObject({ source: 'iamnetwork', payment_status: 'paid', total: 19.86, shipping_amount: 7.5 })
    expect(tables.orders[0].metadata.itp_share).toEqual({ items_cents: 1200, fee_cents: 36, shipping_cents: 750, total_cents: 1986 })
    expect(tables.orders[0].metadata.external_payment.amount_cents).toBe(1950)
    expect(tables.order_items[0]).toMatchObject({ unit_price: 12, metadata: { retail_unit_cents: 1200, itp_fee_cents: 36 } })
  })

  it('takes a mix with a 2XL at $15: $36.00 paid, ITP owed $36.31', async () => {
    const lines = [partnerTee(), partnerTee({ size: '2XL', retailCents: 1500 })]
    expect(await send(lines, 3600, 3631, { shippingCents: 900 })).toMatchObject({ duplicate: false, itpShareCents: 3631 })
    expect(tables.order_items.map((i) => i.metadata.itp_fee_cents)).toEqual([36, 45])
  })

  it('refuses a shirt a cent under ITP\'s price, and one between that price and price + 3%', async () => {
    expect(await refusal(send([partnerTee({ retailCents: 1199 })], 1949, 1986))).toEqual([400, 'retail price below ITP cost'])
    expect(await refusal(send([partnerTee({ retailCents: 1201 })], 1951, 1986))).toEqual([400, 'retail price below ITP cost'])
    expect(await refusal(send([partnerTee({ size: '2XL', retailCents: 1200 })], 1950, 2236))).toEqual([400, 'retail price below ITP cost'])
  })

  it('refuses a payment short by a cent more than the 3% on the $12 shirts', async () => {
    expect(await refusal(send([partnerTee()], 1949, 1986))).toEqual([409, 'The payment is smaller than ITP share'])
    // The 2XL at $15 covers its own 3%, so its 45 cents is not part of what may be missing.
    const mixed = [partnerTee(), partnerTee({ size: '2XL', retailCents: 1500 })]
    expect(await refusal(send(mixed, 3631 - 37, 3631, { shippingCents: 900 }))).toEqual([409, 'The payment is smaller than ITP share'])
  })

  it('a member shirt, sold above ITP\'s price, must still be paid in full', async () => {
    expect(await refusal(send([partnerTee({ retailCents: 1500 })], 1994, 1995))).toEqual([409, 'The payment is smaller than ITP share'])
    expect(await send([partnerTee({ retailCents: 1500 })], 2250, 1995)).toMatchObject({ itpShareCents: 1995 })
  })

  it('ITP\'s share must still be ITP\'s number: the 3% can be owed, not left out', async () => {
    expect(await refusal(send([partnerTee()], 1950, 1950))).toEqual([409, 'ITP share does not match ITP pricing'])
  })

  it('no other vendor gets it, and no other line kind does', async () => {
    const zentress = createPrepaidVendorOrder({
      vendor: 'zentress',
      body: body([partnerTee()], { orderType: 'store', shippingCents: 750, itpShareCents: 1986, payment: { paymentIntentId: 'pi_zt', livemode: false, amountCents: 1950 } }),
    })
    expect(await refusal(zentress)).toEqual([400, 'retail price below ITP cost'])
    expect(await refusal(send([mug({ retailCents: 800 })], 1550, 1574))).toEqual([400, 'retail price below ITP cost'])
    const metal = { kind: 'metal', quantity: 1, size: '8x10', retailCents: 1695, frontPng: PNG }
    expect(await refusal(send([metal], 2445, 2496))).toEqual([400, 'retail price below ITP cost'])
    // A spa order carries no 3%, so nothing may be missing from it.
    expect(await refusal(send([partnerTee()], 2149, 2150, { orderType: 'spa' }))).toEqual([409, 'The payment is smaller than ITP share'])
  })
})

// Task cb187ff5: the vendor site reads its order back, so its own row moves
// from "submitted" on its own: ITP's stage, and tracking only when it is real.
describe('reading a prepaid order back', () => {
  const place = async (vendorRef = 'zt-order-1') => {
    const lines = [mug()]
    const placed = await createPrepaidVendorOrder({ vendor: 'zentress', body: body(lines, { externalRef: vendorRef, itpShareCents: share(lines, 'spa') }) })
    return tables.orders.find((o) => o.id === placed.orderId)!
  }

  it('collapses ITP statuses to the stages a site shows', () => {
    const stage = (status: string | null, extra: Record<string, any> = {}) => vendorOrderStage({ status, ...extra })
    expect(stage('processing')).toBe('received')
    expect(stage('paid')).toBe('received')
    expect(stage('printed')).toBe('in_production')
    expect(stage('processing', { printStatus: 'printing' })).toBe('in_production')
    expect(stage('processing', { standPrintSent: true })).toBe('in_production')
    expect(stage('shipped')).toBe('shipped')
    expect(stage('delivered')).toBe('delivered')
    expect(stage('completed')).toBe('delivered')
    expect(stage('cancelled')).toBe('cancelled')
    expect(stage('refunded')).toBe('cancelled')
    expect(stage('on_hold')).toBe('on_hold')
  })

  it('a new order reads back as received, with no tracking', async () => {
    const order = await place()
    const read = await readPrepaidVendorOrder('zentress', 'zt-order-1')
    expect(read).toMatchObject({ orderId: order.id, orderNumber: order.order_number, externalRef: 'zt-order-1', stage: 'received', status: 'processing' })
    expect(read).toMatchObject({ trackingNumber: null, carrier: null, trackingUrl: null })
  })

  it('a shipped order reads back with its tracking and the carrier\'s own link', async () => {
    const order = await place()
    Object.assign(order, { status: 'shipped', tracking_number: ' 9400111899223197428490 ', tracking_company: 'USPS', shipped_at: '2026-10-28T12:00:00Z' })
    const read = await readPrepaidVendorOrder('zentress', 'zt-order-1')
    expect(read).toMatchObject({ stage: 'shipped', trackingNumber: '9400111899223197428490', carrier: 'USPS', shippedAt: '2026-10-28T12:00:00Z' })
    expect(read!.trackingUrl).toMatch(/^https:\/\/tools\.usps\.com\/.*9400111899223197428490/)
  })

  it('a bought label\'s own tracking link wins', () => {
    const url = vendorTrackingUrl({ tracking_number: '1Z999AA10123456784', tracking_company: 'UPS', metadata: { shipping_label: { tracking_url: 'https://track.goshippo.com/x' } } })
    expect(url).toBe('https://track.goshippo.com/x')
  })

  it('never hands back a search link for a carrier ITP cannot name', async () => {
    const order = await place()
    Object.assign(order, { status: 'shipped', tracking_number: 'ABC123', tracking_company: "Bob's Courier" })
    const read = await readPrepaidVendorOrder('zentress', 'zt-order-1')
    expect(read).toMatchObject({ trackingNumber: 'ABC123', carrier: "Bob's Courier", trackingUrl: null })
  })

  it('a stand sent to the 3D printer reads as in production', async () => {
    const order = await place()
    tables.qr_stand_builds.push({ id: 'b1', order_id: order.id, line_index: 0, print_status: 'sent', created_at: '2026-10-28' })
    expect((await readPrepaidVendorOrder('zentress', 'zt-order-1'))!.stage).toBe('in_production')
  })

  it('only the vendor that sent the order can read it, and an unknown order is null', async () => {
    await place()
    expect(await readPrepaidVendorOrder('zentress', 'zt-nope')).toBeNull()
    expect((await readPrepaidVendorOrder('darrell', 'zt-order-1').catch((e) => e)).status).toBe(403)
    process.env.STOREFRONT_PREPAID_VENDORS = 'zentress,darrell'
    expect(await readPrepaidVendorOrder('darrell', 'zt-order-1')).toBeNull()
    expect((await readPrepaidVendorOrder('zentress', '  ').catch((e) => e)).status).toBe(400)
  })
})
