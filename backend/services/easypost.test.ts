import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { buyLabel, createShipment, isQuotableRate, labelTrackingStatus, quoteRates, refundLabel } from './shippo.js'
import { fetchLiveTracking } from './shipment-tracking.js'

// With EASYPOST_API_KEY set, every ITP shipping path goes to EasyPost (faked here at fetch), in the shapes ITP already reads.
const from = { name: 'Imagine This Printed', street1: '640 Goodyear Ave', city: 'Rockmart', state: 'GA', zip: '30153', country: 'US' }
const to = { name: 'Pat Buyer', street1: '1 Main St', city: 'Atlanta', state: 'GA', zip: '30303', country: 'US' }
const rate = (carrier: string, service: string, amount: string, delivery_days: number | null = 3) =>
  ({ id: `rate_${carrier}_${service}`, carrier, service, rate: amount, currency: 'USD', delivery_days, est_delivery_days: 4 })
const bought = {
  id: 'shp_1', tracking_code: '9400', refund_status: null, selected_rate: { carrier: 'USPS' },
  postage_label: { label_url: 'https://easypost-files.s3.us-west-2.amazonaws.com/l.pdf' },
  tracker: { status: 'pre_transit', public_url: 'https://track.easypost.com/x', est_delivery_date: '2026-12-28T00:00:00Z' }
}

let calls: Array<{ url: string; method: string; auth: string; body: any }> = []
let reply: (url: string, method: string) => { status: number; json: any }
const realFetch = globalThis.fetch

beforeEach(() => {
  calls = []
  process.env.EASYPOST_API_KEY = 'ep_fake'
  process.env.SHIPPO_API_TOKEN = 'shippo_test_fake'
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const method = init?.method || 'GET'
    calls.push({ url: String(url), method, auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : null })
    const r = reply(String(url), method)
    return new Response(JSON.stringify(r.json), { status: r.status })
  }) as any
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.EASYPOST_API_KEY
  delete process.env.SHIPPO_API_TOKEN
})

describe('rates', () => {
  it('asks EasyPost, in ounces, and quotes USPS + UPS under ITP’s own service tokens with the 5% cut', async () => {
    reply = () => ({ status: 201, json: { id: 'shp_1', rates: [
      rate('USPS', 'GroundAdvantage', '5.58', null), rate('USPS', 'Priority', '9.10', 2), rate('UPSDAP', 'Ground', '8.00'),
      rate('UPSDAP', '2ndDayAir', '15.00', 2), rate('FedExDefault', 'FEDEX_GROUND', '4.00'), rate('USPS', 'LibraryMail', '3.00')
    ] } })
    const q = await quoteRates({ addressFrom: from, addressTo: to, weightLb: 1.5 })
    expect(q.source).toBe('easypost')
    expect(q.rates.map(r => [r.provider, r.service, r.chargeCents, r.estimatedDays])).toEqual([
      ['USPS', 'usps_ground_advantage', 586, 4], ['USPS', 'usps_priority', 956, 2], ['UPS', 'ups_ground', 840, 3], ['UPS', 'ups_second_day_air', 1575, 2]
    ])
    expect(q.rates[0].id).toBe('shp_1/rate_USPS_GroundAdvantage')
    expect(calls[0]).toMatchObject({ url: 'https://api.easypost.com/v2/shipments', auth: `Basic ${Buffer.from('ep_fake:').toString('base64')}` })
    expect(calls[0].body.shipment.parcel).toEqual({ length: 10, width: 8, height: 4, weight: 24 })
    expect(calls[0].body.shipment.options.label_format).toBe('PDF')
  })

  it('an unknown service that only sounds right is not quoted', () => {
    expect(isQuotableRate({ provider: 'FedEx', servicelevel: { token: 'other_fedex_ground' } })).toBe(false)
    expect(isQuotableRate({ provider: 'USPS', servicelevel: { token: 'other_usps_librarymail' } })).toBe(false)
  })

  it('falls back to estimates when EasyPost is down, and says why a shipment failed', async () => {
    reply = () => ({ status: 422, json: { error: { message: 'Invalid address', errors: [{ field: 'zip', message: 'bad zip' }] } } })
    expect((await quoteRates({ addressFrom: from, addressTo: to, weightLb: 1 })).source).toBe('estimate')
    expect(await createShipment({ addressFrom: from, addressTo: to, weightLb: 1 })).toEqual({ ok: false, status: 422, detail: 'Invalid address; bad zip' })
  })
})

describe('labels', () => {
  it('buys the exact rate and hands back the label', async () => {
    reply = () => ({ status: 200, json: bought })
    const r = await buyLabel('shp_1/rate_9')
    expect(r.ok && r.transaction).toMatchObject({ object_id: 'shp_1', label_url: bought.postage_label.label_url, tracking_number: '9400', tracking_url_provider: expect.stringMatching(/^https:\/\/(tools\.usps\.com|www\.ups\.com)/) })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ url: 'https://api.easypost.com/v2/shipments/shp_1/buy', body: { rate: { id: 'rate_9' } } })
  })

  it('a lost answer reads the shipment back, never buys again', async () => {
    reply = (_u, method) => { if (method === 'POST') throw new Error('timeout'); return { status: 200, json: bought } }
    const r = await buyLabel('shp_1/rate_9')
    expect(r.ok && r.transaction.tracking_number).toBe('9400')
    expect(calls.map(c => c.method)).toEqual(['POST', 'GET'])
  })

  it('a refused purchase gives the reason; an old Shippo rate is refused before any call', async () => {
    reply = (_u, method) => (method === 'POST' ? { status: 402, json: { error: { message: 'Insufficient funds' } } } : { status: 200, json: { id: 'shp_1', postage_label: null } })
    expect(await buyLabel('shp_1/rate_9')).toEqual({ ok: false, status: 402, error: 'Insufficient funds' })
    calls = []
    expect((await buyLabel('b8f3shipporate')).ok).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe('refunds go back to whoever sold the label', () => {
  it('an EasyPost label', async () => {
    reply = (_u, method) => ({ status: 200, json: method === 'POST' ? { ...bought, refund_status: 'submitted' } : bought })
    expect(await labelTrackingStatus('shp_1')).toBe('PRE_TRANSIT')
    expect(await refundLabel('shp_1')).toEqual({ ok: true, refund: { id: 'shp_1', status: 'PENDING' } })
    expect(calls[1].url).toBe('https://api.easypost.com/v2/shipments/shp_1/refund')
  })

  it('an older Shippo label still goes to Shippo, and says so when that token is gone', async () => {
    reply = () => ({ status: 201, json: { object_id: 'rf_1', status: 'QUEUED' } })
    expect(await refundLabel('tx_old')).toEqual({ ok: true, refund: { id: 'rf_1', status: 'QUEUED' } })
    expect(calls[0].url).toBe('https://api.goshippo.com/refunds/')
    delete process.env.SHIPPO_API_TOKEN
    expect((await refundLabel('tx_old')).ok).toBe(false)
    expect(calls).toHaveLength(1)
  })
})

describe('tracking', () => {
  const tracker = {
    status: 'out_for_delivery', est_delivery_date: '2026-12-28T00:00:00Z', carrier_detail: { service: 'Ground Advantage' },
    tracking_details: [
      { status: 'pre_transit', message: 'Label created', datetime: '2026-12-24T10:00:00Z', tracking_location: { city: null, state: null, country: 'US' } },
      { status: 'out_for_delivery', message: 'Out for delivery', datetime: '2026-12-26T10:00:00Z', tracking_location: { city: 'Atlanta', state: 'GA', country: 'US' } }
    ]
  }
  it('reads the tracker EasyPost already has', async () => {
    reply = () => ({ status: 200, json: { trackers: [tracker] } })
    const r = await fetchLiveTracking('9400111899223197428490', 'USPS')
    expect(r.ok && r.tracking).toMatchObject({ status: 'out_for_delivery', location: 'Atlanta, GA', statusDetail: 'Out for delivery', service: 'Ground Advantage' })
    expect(calls.map(c => c.method)).toEqual(['GET'])
  })
  it('adds a tracker only for a number it has never seen', async () => {
    reply = (_u, method) => ({ status: 200, json: method === 'GET' ? { trackers: [] } : tracker })
    expect((await fetchLiveTracking('1ZB8F618YN62290045', 'UPS Ground')).ok).toBe(true)
    expect(calls[1]).toMatchObject({ method: 'POST', body: { tracker: { tracking_code: '1ZB8F618YN62290045', carrier: 'UPS' } } })
  })
})
