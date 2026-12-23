// EasyPost (EASYPOST_API_KEY, server-only): ITP's carrier account since 2026-12-23 (David: "change ITP to this").
// services/shippo.ts hands every new rate, label, refund and tracking read to this file when the key is set. Answers
// come back in the shape the rest of ITP already reads (object_id, servicelevel.token, label_url...), and services keep
// ITP's own tokens (usps_ground_advantage, ups_ground...) because signed quotes and saved orders carry them.
import { resolveCarrier } from '../utils/carrier-tracking.js'
import type { ShippoAddress } from './shippo.js'

export const EASYPOST_BASE_URL = 'https://api.easypost.com/v2'

const key = () => process.env.EASYPOST_API_KEY || ''
export const easypostConfigured = () => !!key()
/** EasyPost shipment ids start shp_; a label bought on Shippo has a bare hex id. */
export const isEasypostId = (id: string) => id.startsWith('shp_')
export const easypostAuth = (k: string = key()) => `Basic ${Buffer.from(`${k}:`).toString('base64')}`

const call = (method: 'GET' | 'POST', path: string, body?: unknown) =>
  fetch(`${EASYPOST_BASE_URL}${path}`, {
    method,
    headers: { Authorization: easypostAuth(), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000)
  })

const errorOf = (json: any, fallback: string): string => {
  const e = json?.error
  const details = (Array.isArray(e?.errors) ? e.errors : []).map((d: any) => (typeof d === 'string' ? d : d?.message)).filter(Boolean)
  return [typeof e?.message === 'string' ? e.message : '', ...details].filter(Boolean).join('; ') || fallback
}

/** EasyPost's carrier + service names to ITP's token and the name a buyer sees. UPSDAP is EasyPost's own UPS account. */
const SERVICES: Record<string, { token: string; name: string }> = {
  'usps:groundadvantage': { token: 'usps_ground_advantage', name: 'Ground Advantage' },
  'usps:priority': { token: 'usps_priority', name: 'Priority Mail' },
  'usps:express': { token: 'usps_priority_express', name: 'Priority Mail Express' },
  'ups:ground': { token: 'ups_ground', name: 'Ground' },
  'ups:2nddayair': { token: 'ups_second_day_air', name: '2nd Day Air' },
  'ups:nextdayairsaver': { token: 'ups_next_day_air_saver', name: 'Next Day Air Saver' },
  'ups:nextdayair': { token: 'ups_next_day_air', name: 'Next Day Air' }
}
const squash = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** One EasyPost rate in ITP's rate shape. The id carries the shipment too: buying needs both. */
export function toRate(rate: any, shipmentId: string) {
  const raw = squash(rate?.carrier)
  const carrier = raw === 'upsdap' ? 'ups' : raw
  const known = SERVICES[`${carrier}:${squash(rate?.service)}`]
  return {
    object_id: `${shipmentId}/${rate?.id}`,
    provider: carrier === 'ups' ? 'UPS' : carrier === 'usps' ? 'USPS' : String(rate?.carrier || ''),
    servicelevel: known ?? { token: `other_${carrier}_${squash(rate?.service)}`, name: String(rate?.service || '') },
    amount: String(rate?.rate ?? ''),
    currency: rate?.currency || 'USD',
    estimated_days: rate?.delivery_days ?? rate?.est_delivery_days ?? null
  }
}
export const QUOTABLE_SERVICES = new Set(Object.values(SERVICES).map(s => s.token))

export async function createEasypostShipment(input: {
  addressFrom: ShippoAddress
  addressTo: ShippoAddress
  parcel: { length: string; width: string; height: string }
  weightLb: number
  reference?: string
}): Promise<{ ok: true; rates: any[] } | { ok: false; status: number; detail: string }> {
  const res = await call('POST', '/shipments', {
    shipment: {
      from_address: input.addressFrom,
      to_address: input.addressTo,
      // EasyPost weighs in OUNCES.
      parcel: {
        length: Number(input.parcel.length),
        width: Number(input.parcel.width),
        height: Number(input.parcel.height),
        weight: Math.max(0.1, Math.round(input.weightLb * 160) / 10)
      },
      options: { label_format: 'PDF' },
      ...(input.reference ? { reference: input.reference.slice(0, 100) } : {})
    }
  })
  const json = await res.json().catch(() => ({})) as any
  if (!res.ok || !json?.id) return { ok: false, status: res.status, detail: errorOf(json, res.statusText || 'no shipment came back') }
  return { ok: true, rates: (Array.isArray(json.rates) ? json.rates : []).map((r: any) => toRate(r, json.id)) }
}

/** The bought label in ITP's transaction shape, or null while the shipment has none. */
const transactionOf = (s: any) => {
  const url = s?.postage_label?.label_pdf_url || s?.postage_label?.label_url
  return url
    ? {
        object_id: s.id as string,
        status: 'SUCCESS',
        label_url: url as string,
        tracking_number: s.tracking_code || null,
        // The carrier's own page. EasyPost's (tracker.public_url) carries its name, and customers never see our supplier.
        tracking_url_provider: s.tracking_code ? resolveCarrier(s.tracking_code, s.selected_rate?.carrier).trackingUrl : null,
        eta: s.tracker?.est_delivery_date || null
      }
    : null
}

const readShipment = async (id: string): Promise<any | null> => {
  try {
    const res = await call('GET', `/shipments/${encodeURIComponent(id)}`)
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

/**
 * Buys one rate: a real charge on ITP's EasyPost wallet. When the answer is lost or is an error, the shipment is read
 * back first: if it already has a label, that label is the answer, so a paid label is never dropped or bought twice.
 */
export async function buyEasypostLabel(rateId: string):
  Promise<{ ok: true; transaction: any } | { ok: false; status: number; error: string }> {
  const [shipmentId, rate] = rateId.split('/')
  if (!isEasypostId(shipmentId) || !rate) return { ok: false, status: 400, error: 'That rate is from before the carrier change. Get fresh rates and try again.' }
  let status = 0
  let error = ''
  try {
    const res = await call('POST', `/shipments/${encodeURIComponent(shipmentId)}/buy`, { rate: { id: rate } })
    status = res.status
    const json = await res.json().catch(() => ({})) as any
    const bought = res.ok ? transactionOf(json) : null
    if (bought) return { ok: true, transaction: bought }
    error = errorOf(json, `EasyPost could not purchase the label (${res.status})`)
  } catch (err) {
    error = `EasyPost did not answer, so check its dashboard before buying again: ${(err as Error)?.message || String(err)}`
  }
  const already = transactionOf(await readShipment(shipmentId))
  return already ? { ok: true, transaction: already } : { ok: false, status, error }
}

const TRACKER_TO_ITP: Record<string, string> = {
  pre_transit: 'PRE_TRANSIT',
  in_transit: 'TRANSIT',
  out_for_delivery: 'TRANSIT',
  available_for_pickup: 'TRANSIT',
  delivered: 'DELIVERED',
  return_to_sender: 'RETURNED',
  failure: 'FAILURE'
}

/** Whether the carrier has the box yet, in the words order-refunds.ts reads. Free. */
export async function easypostLabelStatus(shipmentId: string): Promise<string | null> {
  const s = await readShipment(shipmentId)
  return s ? TRACKER_TO_ITP[String(s.tracker?.status || '')] ?? 'UNKNOWN' : null
}

const REFUND_TO_ITP: Record<string, string> = { submitted: 'PENDING', refunded: 'SUCCESS', rejected: 'ERROR' }

export async function refundEasypostLabel(shipmentId: string):
  Promise<{ ok: true; refund: { id: string | null; status: string } } | { ok: false; status: number; error: string }> {
  try {
    const res = await call('POST', `/shipments/${encodeURIComponent(shipmentId)}/refund`)
    const json = await res.json().catch(() => ({})) as any
    const status = REFUND_TO_ITP[String(json?.refund_status || '')]
    if (!res.ok || !status) return { ok: false, status: res.status, error: errorOf(json, `EasyPost could not refund the label (${res.status})`) }
    return { ok: true, refund: { id: shipmentId, status } }
  } catch (err) {
    return { ok: false, status: 0, error: `EasyPost refund request failed: ${(err as Error)?.message || String(err)}` }
  }
}
