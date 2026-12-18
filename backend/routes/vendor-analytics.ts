import { Router, Request, Response } from 'express'
import { supabase } from '../lib/supabase.js'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireVendorOrAdmin } from '../middleware/requireVendorOrAdmin.js'
import { ITC_TO_USD_RATE } from '../config/itc-pricing.js'
import { loadVendorEarnings } from '../services/vendor-earnings.js'
import { isVendorShare, VENDOR_SHARE_PERCENT } from '../shared/vendor-share.js'
import { payoutsReady } from '../services/store-reminders.js'
import { MINIMUM_CASHOUT_ITC } from '../services/stripe-connect.js'

const router = Router()

/**
 * GET /api/vendor/analytics — real sales numbers for the signed-in vendor.
 * Replaces the hardcoded mock in VendorDashboard (totalSales: 542.30 forever).
 * Service-role queries because RLS (correctly) hides other customers' orders
 * from vendors; this aggregates only the vendor's own product line items.
 */
router.get('/analytics', requireAuth, requireVendorOrAdmin, async (req: Request, res: Response): Promise<any> => {
  try {
    const vendorId = req.user!.sub

    const { data: products, error: pErr } = await supabase
      .from('products')
      .select('id')
      .eq('vendor_id', vendorId)
    if (pErr) return res.status(500).json({ error: pErr.message })

    const productIds = (products || []).map((p: any) => p.id)
    const commissionRate = VENDOR_SHARE_PERCENT
    if (productIds.length === 0) {
      return res.json({ totalSales: 0, thisMonth: 0, earned: 0, orderCount: 0, commissionRate })
    }

    const { data: items, error: iErr } = await supabase
      .from('order_items')
      .select('order_id, subtotal')
      .in('product_id', productIds)
    if (iErr) return res.status(500).json({ error: iErr.message })

    const orderIds = [...new Set((items || []).map((i: any) => i.order_id))]
    const paidOrders = new Map<string, string>() // order id -> created_at
    if (orderIds.length > 0) {
      const { data: orders } = await supabase
        .from('orders')
        .select('id, created_at')
        .in('id', orderIds)
        .eq('payment_status', 'paid')
        .neq('status', 'cancelled')
      for (const o of orders || []) paidOrders.set(o.id, o.created_at)
    }

    const monthStart = new Date()
    monthStart.setDate(1)
    monthStart.setHours(0, 0, 0, 0)

    let totalSales = 0
    let thisMonth = 0
    const countedOrders = new Set<string>()
    for (const it of items || []) {
      const createdAt = paidOrders.get(it.order_id)
      if (!createdAt) continue // unpaid/draft orders don't count
      const amount = Number(it.subtotal) || 0
      totalSales += amount
      if (new Date(createdAt) >= monthStart) thisMonth += amount
      countedOrders.add(it.order_id)
    }

    // What was really paid into their Wallet for these products (services/vendor-share.ts), not a percent of the sales.
    const { data: shares, error: sErr } = await supabase
      .from('user_product_royalties')
      .select('amount_cents, metadata')
      .eq('user_id', vendorId)
      .eq('status', 'credited')
    if (sErr) return res.status(500).json({ error: sErr.message })
    const earnedCents = (shares || []).filter(isVendorShare).reduce((sum: number, r: any) => sum + (Number(r.amount_cents) || 0), 0)

    return res.json({
      totalSales: Math.round(totalSales * 100) / 100,
      thisMonth: Math.round(thisMonth * 100) / 100,
      earned: earnedCents / 100,
      orderCount: countedOrders.size,
      commissionRate,
    })
  } catch (error: any) {
    req.log?.error?.({ err: error }, '[vendor-analytics] failed')
    return res.status(500).json({ error: error.message || 'analytics failed' })
  }
})

/**
 * GET /api/vendor/payouts: the signed-in person's own sales, earnings and cash-outs (services/vendor-earnings.ts).
 * No role check: it only ever reads the caller's own rows.
 */
router.get('/payouts', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const { stores, wallet, ...money } = await loadVendorEarnings(req.user!.sub)
    return res.json({
      ...money,
      wallet: { ...wallet, minimumCents: Math.round(MINIMUM_CASHOUT_ITC * ITC_TO_USD_RATE * 100) },
      stores: await Promise.all(stores.map(async s => ({
        slug: s.slug,
        name: s.name,
        status: s.status,
        feePercent: Number(s.fee_percent),
        hasAccount: !!s.stripe_account_id,
        payoutsReady: await payoutsReady(s.stripe_account_id)
      })))
    })
  } catch (error: any) {
    req.log?.error?.({ err: error }, '[vendor-payouts] failed')
    return res.status(500).json({ error: 'Your payouts did not load. Try again.' })
  }
})

export default router
