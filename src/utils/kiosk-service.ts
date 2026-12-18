import { supabase } from '../lib/supabase'
import { API_BASE, apiFetch } from '../lib/api'
import type {
  Kiosk,
  KioskSettings,
  KioskOrder,
  KioskReport,
  KioskSale,
  Product,
  CartItem
} from '../types'

function mapKioskRow(row: any): Kiosk {
  return {
    id: row.id,
    name: row.name,
    vendorId: row.vendor_id,
    kioskUserId: row.kiosk_user_id,
    location: row.location,
    isActive: row.is_active,
    commissionRate: row.commission_rate,
    partnerCommissionRate: row.partner_commission_rate,
    accessUrl: row.access_url,
    createdAt: row.created_at,
    lastActivity: row.last_activity,
    totalSales: row.total_sales,
    totalOrders: row.total_orders,
    settings: row.settings as KioskSettings
  }
}

function mapProductRow(row: any): Product {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    price: row.price,
    images: row.images || [],
    category: row.category,
    inStock: row.in_stock,
    vendorId: row.vendor_id,
    approved: row.approved,
    createdAt: row.created_at
  }
}

async function parseJsonError(res: Response, fallback: string): Promise<never> {
  const body = await res.json().catch(() => ({}))
  throw new Error(body.error || fallback)
}

export type KioskListing = Omit<Kiosk, 'kioskUserId' | 'accessUrl' | 'settings'>

const sum = (cents: number[]) => cents.reduce((total, n) => total + n, 0)

/** Sales in groups, keyed by whatever `keyOf` says, in the order each group first appears. */
function groupSales<K>(sales: KioskSale[], keyOf: (sale: KioskSale) => K): Array<{ key: K; orders: number; cents: number }> {
  const groups = new Map<K, KioskSale[]>()
  for (const sale of sales) groups.set(keyOf(sale), [...(groups.get(keyOf(sale)) || []), sale])
  return [...groups].map(([key, own]) => ({ key, orders: own.length, cents: sum(own.map(sale => sale.totalCents)) }))
}

/** Every figure on the kiosk pages, added up from the sales themselves. The hour is the viewer's own clock. */
export function summarizeKioskSales(sales: KioskSale[]) {
  const totalCents = sum(sales.map(sale => sale.totalCents))
  const products = new Map<string, { key: string; name: string; quantity: number; cents: number }>()
  for (const item of sales.flatMap(sale => sale.items)) {
    const key = item.productId ?? `name:${item.name}`
    const seen = products.get(key) || { key, name: item.name, quantity: 0, cents: 0 }
    products.set(key, { ...seen, quantity: seen.quantity + item.quantity, cents: seen.cents + item.cents })
  }
  return {
    totalCents,
    orders: sales.length,
    averageCents: sales.length ? Math.round(totalCents / sales.length) : 0,
    byPayment: groupSales(sales, sale => sale.paymentMethod).sort((a, b) => b.cents - a.cents),
    byHour: groupSales(sales, sale => new Date(sale.date).getHours()).sort((a, b) => a.key - b.key),
    topProducts: [...products.values()].sort((a, b) => b.cents - a.cents),
    split: {
      vendorCents: sum(sales.map(sale => sale.split.vendorCents)),
      platformCents: sum(sales.map(sale => sale.split.platformCents)),
      partnerCents: sum(sales.map(sale => sale.split.partnerCents)),
    },
  }
}

export class KioskService {
  // Direct Supabase lookup by kiosk ID, RLS-gated: vendors see their own
  // kiosks ("Vendors can manage their own kiosks" — auth.uid() = vendor_id),
  // everyone else gets nothing. The public "any active kiosk is readable"
  // policy this used to rely on was dropped in
  // supabase/migrations/20260728_kiosk_device_sessions.sql — it let the
  // public anon key read every kiosk's commission rates and settings.
  //
  // The kiosk TERMINAL flow does not call this anymore — KioskAuthContext
  // gets kiosk data back from POST /api/kiosk/session instead, gated by a
  // per-device secret rather than a guessable URL id. This stays for
  // admin/vendor tooling (e.g. a future KioskManagement detail view).
  async getKiosk(kioskId: string): Promise<Kiosk | null> {
    try {
      const { data, error } = await supabase.from('kiosks').select('*').eq('id', kioskId).maybeSingle()
      if (error || !data) return null
      return mapKioskRow(data)
    } catch (error) {
      console.error('Error fetching kiosk:', error)
      return null
    }
  }

  // Vendor's sellable catalog, for admin/preview contexts. Safe as a direct
  // client query: `products` already grants public SELECT for
  // approved+active rows (same policy the main storefront uses), so this
  // exposes nothing a shopper couldn't already see in the catalog.
  //
  // The real kiosk terminal flow uses getSessionProducts() below instead,
  // which resolves the vendor from the authenticated session server-side —
  // never from a client-supplied vendorId.
  async getVendorProducts(vendorId: string): Promise<Product[]> {
    try {
      const { data, error } = await supabase
        .from('products')
        .select('id, name, description, price, images, category, in_stock, vendor_id, approved, created_at')
        .eq('vendor_id', vendorId)
        .eq('approved', true)
        .eq('status', 'active')
        .eq('in_stock', true)
      if (error || !data) return []
      return data.map(mapProductRow)
    } catch (error) {
      console.error('Error fetching vendor products:', error)
      return []
    }
  }

  // ---------------------------------------------------------------------
  // Authenticated kiosk-terminal operations. Each requires the session
  // token issued by POST /api/kiosk/session (see KioskAuthContext.tsx). The
  // backend (backend/routes/kiosk.ts) resolves kioskId/vendorId from that
  // session, never from anything the client sends — a compromised kiosk
  // can only ever act as itself.

  async getSessionProducts(sessionToken: string): Promise<Product[]> {
    try {
      const res = await fetch(`${API_BASE}/api/kiosk/products`, {
        headers: { Authorization: `Bearer ${sessionToken}` }
      })
      if (!res.ok) return []
      return await res.json()
    } catch (error) {
      console.error('Error fetching session products:', error)
      return []
    }
  }

  // Creates a REAL order + order_items row in Supabase. This replaces the
  // old mock that only console.logged — the actual bug this task fixes is
  // that a customer paying cash at a kiosk left zero record anywhere.
  async createKioskOrder(sessionToken: string, order: {
    items: CartItem[]
    paymentMethod: 'card' | 'cash' | 'itc_wallet'
    customerName?: string
    customerEmail?: string
    customerPhone?: string
  }): Promise<KioskOrder> {
    const res = await fetch(`${API_BASE}/api/kiosk/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(order)
    })
    if (!res.ok) return parseJsonError(res, 'Failed to create kiosk order')
    return res.json()
  }

  async completeKioskOrder(sessionToken: string, orderId: string, paymentData: { paymentIntentId?: string }): Promise<KioskOrder> {
    const res = await fetch(`${API_BASE}/api/kiosk/orders/${orderId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
      body: JSON.stringify(paymentData)
    })
    if (!res.ok) return parseJsonError(res, 'Failed to complete kiosk order')
    return res.json()
  }

  // Cash is the only payment a kiosk can take. Card and ITC used to be pretended here, which marked an order paid with no
  // money taken; they come back when a real card reader and a real Wallet charge are behind them.
  async processCashPayment(
    amount: number,
    receivedAmount: number,
    kioskId: string
  ): Promise<{ success: boolean; change: number; receiptId: string }> {
    try {
      if (receivedAmount < amount) {
        throw new Error('Insufficient cash received')
      }

      const change = receivedAmount - amount
      const receiptId = `cash_${kioskId}_${Date.now()}`

      return {
        success: true,
        change,
        receiptId
      }
    } catch (error) {
      console.error('Error processing cash payment:', error)
      throw error
    }
  }

  // ---------------------------------------------------------------------
  // What the signed-in person's kiosks sold. Throws when it can't be read: never zeros for a failure.

  async getReport(): Promise<KioskReport> {
    const report: KioskReport = await apiFetch('/api/kiosk/report')
    if (!Array.isArray(report?.kiosks) || !Array.isArray(report.sales)) throw new Error('The kiosk report came back empty')
    return report
  }

  /** The kiosks with what each one sold, for KioskManagement.tsx. */
  async getAllKiosks(): Promise<KioskListing[]> {
    const { kiosks, sales } = await this.getReport()
    return kiosks.map(kiosk => {
      const { totalCents, orders } = summarizeKioskSales(sales.filter(sale => sale.kioskId === kiosk.id))
      return { ...kiosk, totalSales: totalCents / 100, totalOrders: orders }
    })
  }

  // Create new kiosk (admin function) — still mock: nothing is saved (card 31ecb7b9).
  async createKiosk(kioskData: Partial<Kiosk>): Promise<Kiosk> {
    try {
      const kioskId = `kiosk_${Date.now()}`
      const kioskUserId = `kiosk_user_${Date.now()}`

      const newKiosk: Kiosk = {
        id: kioskId,
        name: kioskData.name || 'New Kiosk',
        vendorId: kioskData.vendorId || '',
        kioskUserId,
        location: kioskData.location || '',
        isActive: true,
        commissionRate: kioskData.commissionRate,
        partnerCommissionRate: kioskData.partnerCommissionRate,
        accessUrl: `${window.location.origin}/kiosk/${kioskId}`,
        createdAt: new Date().toISOString(),
        totalSales: 0,
        totalOrders: 0,
        settings: kioskData.settings || {
          allowCash: true,
          allowStripeTerminal: true,
          allowITCWallet: true,
          requireCustomerInfo: false,
          touchOptimized: true,
          kioskMode: true,
          autoLoginEnabled: true,
          sessionTimeout: 30,
          primaryColor: '#6B46C1',
          welcomeMessage: 'Welcome! Browse and order custom prints'
        }
      }

      console.log('Created new kiosk:', newKiosk)

      return newKiosk
    } catch (error) {
      console.error('Error creating kiosk:', error)
      throw new Error('Failed to create kiosk')
    }
  }

  // Update kiosk settings (admin function) — still mock: nothing is saved (card 31ecb7b9).
  async updateKioskSettings(kioskId: string, settings: Partial<KioskSettings>): Promise<Kiosk> {
    try {
      const updatedKiosk = await this.getKiosk(kioskId)
      if (!updatedKiosk) {
        throw new Error('Kiosk not found')
      }

      updatedKiosk.settings = { ...updatedKiosk.settings, ...settings }

      console.log('Updated kiosk settings:', updatedKiosk)
      return updatedKiosk
    } catch (error) {
      console.error('Error updating kiosk settings:', error)
      throw new Error('Failed to update kiosk settings')
    }
  }

  // Generate kiosk access URL or PWA manifest
  generateKioskAccess(kioskId: string): { url: string; pwaManifest: any; qrCode: string } {
    const url = `${window.location.origin}/kiosk/${kioskId}`

    const pwaManifest = {
      name: `Kiosk ${kioskId}`,
      short_name: 'Kiosk',
      description: 'Point of Sale Kiosk',
      start_url: `/kiosk/${kioskId}`,
      display: 'fullscreen',
      orientation: 'landscape',
      theme_color: '#6B46C1',
      background_color: '#FFFFFF',
      icons: [
        {
          src: '/kiosk-icon-192.png',
          sizes: '192x192',
          type: 'image/png'
        },
        {
          src: '/kiosk-icon-512.png',
          sizes: '512x512',
          type: 'image/png'
        }
      ]
    }

    const qrCode = `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text x='50' y='50' text-anchor='middle' font-size='8'>QR Code for ${url}</text></svg>`

    return { url, pwaManifest, qrCode }
  }
}

export const kioskService = new KioskService()
