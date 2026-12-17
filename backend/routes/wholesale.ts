// Wholesale application, account lookup, and quick-reorder endpoints.
//
// WHY THIS EXISTS (Watchtower task 0af32316-5bf6-4df8-9f81-b842ed121c69):
// src/pages/WholesalePortal.tsx used to (a) drop every submitted application
// on the floor behind `alert('Application submitted!')`, (b) synthesize a
// fake 'ABC Retail Inc.' account + 3 fake orders for ANY user with the
// 'wholesale' role, and (c) leave the Quick Reorder button with no handler.
// This route makes all three real: applications persist to
// wholesale_applications and notify admins; the account lookup reads
// user_profiles + real `orders`; reorder replays the most recent real order.
// The admin routes at the bottom approve or decline an application (task 5f977c5a).
//
// Tiered pricing itself lives in backend/services/order-pricing.ts
// (WHOLESALE_TIER_DISCOUNT_RATES) — that's the server-authoritative source
// checkout actually charges from, reused here only for display.

import { Router, Request, Response } from 'express'
import { supabase } from '../lib/supabase.js'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireAdmin } from '../middleware/requireAdmin.js'
import { invalidateCachedRole } from '../lib/role-cache.js'
import { sendNewWholesaleApplicationEmail, sendWholesaleApprovedEmail, sendWholesaleDeclinedEmail } from '../utils/email.js'
import { WHOLESALE_TIER_DISCOUNT_RATES } from '../services/order-pricing.js'

const router = Router()

// Orders that don't represent a real completed purchase (e.g. an abandoned
// or cancelled checkout) shouldn't count toward wholesale order history.
const EXCLUDED_ORDER_STATUSES = ['cancelled']

// -----------------------------------------------------------------------
// POST /api/wholesale/apply — submit a wholesale application
// -----------------------------------------------------------------------
router.post('/apply', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user!.sub
    const {
      companyName,
      businessType,
      taxId,
      contactFirstName,
      contactLastName,
      contactPhone,
      address,
      message
    } = req.body || {}

    if (!companyName || typeof companyName !== 'string' || !companyName.trim()) {
      return res.status(400).json({ error: 'Company name is required' })
    }
    if (!businessType || typeof businessType !== 'string' || !businessType.trim()) {
      return res.status(400).json({ error: 'Business type is required' })
    }

    const contactEmail = req.user!.email
    if (!contactEmail) {
      return res.status(400).json({ error: 'No verified email on this account' })
    }

    const { data: application, error: insertError } = await supabase
      .from('wholesale_applications')
      .insert({
        user_id: userId,
        company_name: companyName.trim(),
        business_type: businessType.trim(),
        tax_id: taxId || null,
        contact_first_name: contactFirstName || null,
        contact_last_name: contactLastName || null,
        contact_email: contactEmail,
        contact_phone: contactPhone || null,
        address: address || {},
        message: message || null,
        status: 'pending'
      })
      .select()
      .single()

    if (insertError) {
      req.log?.error({ err: insertError, userId }, 'Failed to insert wholesale application')
      throw insertError
    }

    // Admin dashboard alert — best-effort, doesn't fail the submission.
    try {
      await supabase.from('admin_notifications').insert({
        type: 'wholesale_application',
        title: `New Wholesale Application: ${companyName.trim()}`,
        message: `Business type: ${businessType.trim()}\nContact: ${contactEmail}`,
        user_id: userId
      })
    } catch (notifyError) {
      req.log?.error({ err: notifyError }, 'Failed to write admin_notifications row for wholesale application')
    }

    // Admin email — same best-effort treatment as every other notification
    // path in backend/utils/email.ts (never blocks the user-facing response).
    try {
      await sendNewWholesaleApplicationEmail(application.id, companyName.trim(), businessType.trim(), contactEmail)
    } catch (emailError) {
      req.log?.error({ err: emailError }, 'Failed to send wholesale application admin email')
    }

    res.status(201).json({
      success: true,
      applicationId: application.id,
      message: 'Your application has been submitted. We will review it within 2-3 business days.'
    })
  } catch (error: any) {
    req.log?.error({ err: error }, 'Error submitting wholesale application')
    res.status(500).json({ error: 'Failed to submit application', details: error.message })
  }
})

// -----------------------------------------------------------------------
// GET /api/wholesale/account — real account status for the signed-in user
// -----------------------------------------------------------------------
router.get('/account', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user!.sub

    const { data: profile, error: profileError } = await supabase
      .from('user_profiles')
      .select('role, company_name, business_type, tax_id, wholesale_status, wholesale_tier, credit_limit, payment_terms, first_name, last_name, email, shipping_phone')
      .eq('id', userId)
      .single()

    if (profileError) {
      req.log?.error({ err: profileError, userId }, 'Failed to load user_profiles for wholesale account lookup')
      throw profileError
    }

    const isApprovedWholesale = profile?.role === 'wholesale' && profile?.wholesale_status === 'approved'

    if (!isApprovedWholesale) {
      // Not (yet) an approved wholesale account — surface their most recent
      // application, if any, so the portal can show a real pending/rejected
      // state instead of always defaulting to the application form.
      const { data: latestApplication } = await supabase
        .from('wholesale_applications')
        .select('id, company_name, business_type, status, created_at, rejection_reason')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (!latestApplication) {
        return res.json({ status: 'not_applied' })
      }
      return res.json({ status: latestApplication.status, application: latestApplication })
    }

    // Approved — pull real order history instead of the old hardcoded ones.
    const { data: orders, error: ordersError } = await supabase
      .from('orders')
      .select('id, order_number, total, status, created_at')
      .eq('user_id', userId)
      .not('status', 'in', `(${EXCLUDED_ORDER_STATUSES.join(',')})`)
      .order('created_at', { ascending: false })

    if (ordersError) {
      req.log?.error({ err: ordersError, userId }, 'Failed to load orders for wholesale account')
      throw ordersError
    }

    const totalOrders = orders?.length || 0
    const totalSpent = (orders || []).reduce((sum, o) => sum + (Number(o.total) || 0), 0)
    const averageOrderValue = totalOrders > 0 ? totalSpent / totalOrders : 0
    const lastOrderDate = orders?.[0]?.created_at || null
    const tier = (profile.wholesale_tier || 'bronze') as string
    const discountRate = WHOLESALE_TIER_DISCOUNT_RATES[tier] ?? WHOLESALE_TIER_DISCOUNT_RATES.bronze

    res.json({
      status: 'approved',
      account: {
        companyName: profile.company_name || `${profile.first_name || ''} ${profile.last_name || ''}`.trim() || 'Your Company',
        businessType: profile.business_type || null,
        taxId: profile.tax_id || null,
        tier,
        discountRate,
        creditLimit: Number(profile.credit_limit) || 0,
        // 0 is a real answer (due at checkout), so only a missing value falls back.
        paymentTerms: profile.payment_terms ?? 30,
        totalOrders,
        totalSpent,
        averageOrderValue,
        lastOrderDate,
        contactEmail: profile.email,
        contactPhone: profile.shipping_phone || null,
        recentOrders: (orders || []).slice(0, 3).map(o => ({
          id: o.id,
          orderNumber: o.order_number,
          total: Number(o.total) || 0,
          status: o.status,
          date: o.created_at
        }))
      }
    })
  } catch (error: any) {
    req.log?.error({ err: error }, 'Error loading wholesale account')
    res.status(500).json({ error: 'Failed to load wholesale account', details: error.message })
  }
})

// -----------------------------------------------------------------------
// POST /api/wholesale/reorder — replay the caller's most recent real order
// -----------------------------------------------------------------------
router.post('/reorder', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user!.sub

    const { data: profile, error: profileError } = await supabase
      .from('user_profiles')
      .select('role, wholesale_status')
      .eq('id', userId)
      .single()
    if (profileError) throw profileError
    if (profile?.role !== 'wholesale' || profile?.wholesale_status !== 'approved') {
      return res.status(403).json({ error: 'Wholesale account required' })
    }

    const { data: lastOrder, error: orderError } = await supabase
      .from('orders')
      .select('id')
      .eq('user_id', userId)
      .not('status', 'in', `(${EXCLUDED_ORDER_STATUSES.join(',')})`)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (orderError) throw orderError
    if (!lastOrder) {
      return res.status(404).json({ error: 'No previous orders to reorder' })
    }

    const { data: orderItems, error: itemsError } = await supabase
      .from('order_items')
      .select('product_id, quantity, metadata')
      .eq('order_id', lastOrder.id)

    if (itemsError) throw itemsError

    const productIds = Array.from(new Set((orderItems || []).map(i => i.product_id).filter(Boolean)))
    const productMap = new Map<string, any>()
    if (productIds.length > 0) {
      const { data: products, error: productsError } = await supabase
        .from('products')
        .select('id, name, description, price, images, category, is_active, metadata, sizes, colors')
        .in('id', productIds)
      if (productsError) throw productsError
      for (const p of products || []) productMap.set(p.id, p)
    }

    const items = (orderItems || [])
      .filter(item => item.product_id && productMap.has(item.product_id))
      .map(item => {
        const p = productMap.get(item.product_id)
        return {
          product: {
            id: p.id,
            name: p.name,
            description: p.description || '',
            price: p.price || 0,
            images: p.images || [],
            category: p.category,
            inStock: p.is_active !== false,
            metadata: p.metadata || {},
            sizes: p.sizes || [],
            colors: p.colors || []
          },
          quantity: item.quantity || 1,
          // Checkout saves the size and colour here (routes/stripe.ts replaceOrderItems).
          selectedSize: item.metadata?.size ?? undefined,
          selectedColor: item.metadata?.color ?? undefined
        }
      })

    const skipped = (orderItems?.length || 0) - items.length

    res.json({ items, skipped })
  } catch (error: any) {
    req.log?.error({ err: error }, 'Error building wholesale reorder')
    res.status(500).json({ error: 'Failed to build reorder', details: error.message })
  }
})

// -----------------------------------------------------------------------
// Admin: read applications, then approve or decline each one
// -----------------------------------------------------------------------
const APPLICATION_STATUSES = ['pending', 'approved', 'rejected']
const APPLICATION_COLUMNS =
  'id, user_id, company_name, business_type, tax_id, contact_first_name, contact_last_name, contact_email, contact_phone, message, status, reviewed_at, rejection_reason, created_at'

// An account has one role. Approving swaps it for 'wholesale', so only accounts
// with no other job can be approved: an admin or a vendor would lose their access.
const APPROVABLE_ROLES = ['customer', 'wholesale']

const ALREADY_REVIEWED = 'This application was already answered. Refresh to see the latest.'

/** GET /api/wholesale/admin/applications?status=pending|approved|rejected */
router.get('/admin/applications', requireAuth, requireAdmin, async (req: Request, res: Response): Promise<any> => {
  const status = String(req.query.status || 'pending')
  if (!APPLICATION_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of ${APPLICATION_STATUSES.join(', ')}` })
  }
  try {
    const { data: applications, error } = await supabase
      .from('wholesale_applications')
      .select(APPLICATION_COLUMNS)
      .eq('status', status)
      // Waiting: whoever has waited longest is first. Answered: newest first.
      .order('created_at', { ascending: status === 'pending' })
      .limit(200)
    if (error) throw error

    const userIds = Array.from(new Set((applications || []).map(a => a.user_id).filter(Boolean)))
    const accounts = new Map<string, any>()
    if (userIds.length > 0) {
      const { data: profiles, error: profilesError } = await supabase
        .from('user_profiles')
        .select('id, role, wholesale_tier, credit_limit, payment_terms')
        .in('id', userIds)
      if (profilesError) throw profilesError
      for (const p of profiles || []) accounts.set(p.id, p)
    }

    res.json({
      applications: (applications || []).map(a => {
        const account = accounts.get(a.user_id)
        const role = account ? account.role || 'customer' : null
        return {
          ...a,
          account: account && {
            role,
            tier: account.wholesale_tier,
            creditLimit: Number(account.credit_limit) || 0,
            paymentTerms: account.payment_terms
          },
          canApprove: APPROVABLE_ROLES.includes(role)
        }
      })
    })
  } catch (error: any) {
    req.log?.error({ err: error }, 'Error listing wholesale applications')
    res.status(500).json({ error: 'Failed to load wholesale applications', details: error.message })
  }
})

/**
 * POST /api/wholesale/admin/applications/:id/approve  { tier, creditLimit, paymentTerms }
 *
 * All three come from the admin. A missing one is a 400, never a default: credit is
 * the shop's money.
 */
router.post('/admin/applications/:id/approve', requireAuth, requireAdmin, async (req: Request, res: Response): Promise<any> => {
  const { tier, creditLimit, paymentTerms } = req.body || {}
  if (typeof tier !== 'string' || !Object.keys(WHOLESALE_TIER_DISCOUNT_RATES).includes(tier)) {
    return res.status(400).json({ error: `Pick a tier: ${Object.keys(WHOLESALE_TIER_DISCOUNT_RATES).join(', ')}` })
  }
  if (typeof creditLimit !== 'number' || !Number.isFinite(creditLimit) || creditLimit < 0) {
    return res.status(400).json({ error: 'Type a credit limit in dollars. Use 0 for no credit.' })
  }
  if (!Number.isInteger(paymentTerms) || paymentTerms < 0 || paymentTerms > 365) {
    return res.status(400).json({ error: 'Payment terms must be a whole number of days. Use 0 for due at checkout.' })
  }

  try {
    const adminId = req.user!.sub
    const application = await loadPendingApplication(req.params.id, res)
    if (!application) return

    const { data: profile, error: profileError } = await supabase
      .from('user_profiles')
      .select('id, role')
      .eq('id', application.user_id)
      .maybeSingle()
    if (profileError) throw profileError
    if (!profile) return res.status(409).json({ error: 'The account behind this application no longer exists.' })
    const previousRole = profile.role || 'customer'
    if (!APPROVABLE_ROLES.includes(previousRole)) {
      return res.status(409).json({
        error: `This account is a ${previousRole}, and approving would take that access away. Ask them to apply from a separate account.`
      })
    }

    // Claim first, only if it is still waiting, so two clicks can't answer it twice.
    // By person, not by id: a second application they sent meanwhile is answered too.
    const { data: claimed, error: claimError } = await supabase
      .from('wholesale_applications')
      .update({ status: 'approved', reviewed_by: adminId, reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('user_id', application.user_id)
      .eq('status', 'pending')
      .select('id')
    if (claimError) throw claimError
    if (!claimed?.length) return res.status(409).json({ error: ALREADY_REVIEWED })

    const { data: updated, error: updateError } = await supabase
      .from('user_profiles')
      .update({
        role: 'wholesale',
        wholesale_status: 'approved',
        wholesale_tier: tier,
        credit_limit: creditLimit,
        payment_terms: paymentTerms,
        company_name: application.company_name,
        business_type: application.business_type,
        ...(application.tax_id ? { tax_id: application.tax_id } : {})
      })
      .eq('id', application.user_id)
      .select('id')
    if (updateError || !updated?.length) {
      // Put it back on the waiting list: "approved" with no account behind it would
      // leave the applicant with neither the form nor the dashboard.
      const { error: putBackError } = await supabase
        .from('wholesale_applications')
        .update({ status: 'pending', reviewed_by: null, reviewed_at: null })
        .in('id', claimed.map(c => c.id))
      if (putBackError) req.log?.error({ err: putBackError, applicationId: application.id }, 'Wholesale application stuck on approved with no account')
      throw updateError || new Error('The account could not be updated')
    }
    invalidateCachedRole(application.user_id)

    await recordReview(req, 'WHOLESALE_APPROVED', application, {
      previous_role: previousRole, tier, credit_limit: creditLimit, payment_terms: paymentTerms
    })
    const emailed = await emailApplicant(req, () =>
      sendWholesaleApprovedEmail(application.contact_email, {
        companyName: application.company_name,
        firstName: application.contact_first_name,
        tier,
        discountRate: WHOLESALE_TIER_DISCOUNT_RATES[tier],
        creditLimit,
        paymentTerms
      })
    )
    res.json({ ok: true, status: 'approved', emailed })
  } catch (error: any) {
    req.log?.error({ err: error, applicationId: req.params.id }, 'Error approving wholesale application')
    res.status(500).json({ error: 'Could not approve this application. Please try again.', details: error.message })
  }
})

/** POST /api/wholesale/admin/applications/:id/decline  { reason } — the applicant reads the reason. */
router.post('/admin/applications/:id/decline', requireAuth, requireAdmin, async (req: Request, res: Response): Promise<any> => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
  if (!reason) return res.status(400).json({ error: 'Type a reason. The applicant will read it.' })
  if (reason.length > 1000) return res.status(400).json({ error: 'Keep the reason under 1,000 characters.' })

  try {
    const application = await loadPendingApplication(req.params.id, res)
    if (!application) return

    const { data: claimed, error: claimError } = await supabase
      .from('wholesale_applications')
      .update({
        status: 'rejected',
        rejection_reason: reason,
        reviewed_by: req.user!.sub,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq('id', application.id)
      .eq('status', 'pending')
      .select('id')
    if (claimError) throw claimError
    if (!claimed?.length) return res.status(409).json({ error: ALREADY_REVIEWED })

    await recordReview(req, 'WHOLESALE_DECLINED', application, { reason })
    const emailed = await emailApplicant(req, () =>
      sendWholesaleDeclinedEmail(application.contact_email, {
        companyName: application.company_name,
        firstName: application.contact_first_name,
        reason
      })
    )
    res.json({ ok: true, status: 'rejected', emailed })
  } catch (error: any) {
    req.log?.error({ err: error, applicationId: req.params.id }, 'Error declining wholesale application')
    res.status(500).json({ error: 'Could not decline this application. Please try again.', details: error.message })
  }
})

/** The application if it is still waiting. Otherwise answers the request itself and returns null. */
async function loadPendingApplication(id: string, res: Response): Promise<any | null> {
  const { data: application, error } = await supabase
    .from('wholesale_applications')
    .select(APPLICATION_COLUMNS)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!application) {
    res.status(404).json({ error: 'Application not found' })
    return null
  }
  if (application.status !== 'pending') {
    res.status(409).json({ error: ALREADY_REVIEWED })
    return null
  }
  return application
}

/** Who decided what, on the admin Audit tab. The decision stands if this write fails. */
async function recordReview(req: Request, action: string, application: any, changes: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from('audit_logs').insert({
    user_id: req.user!.sub,
    action,
    entity: 'User',
    entity_id: application.user_id,
    changes: { application_id: application.id, company_name: application.company_name, ...changes },
    ip_address: req.ip ?? null,
    user_agent: req.get('user-agent') ?? null
  })
  if (error) req.log?.error({ err: error }, 'Failed to write audit log for wholesale review')
}

/** True when the email went out. The admin is told when it did not, so they can write themselves. */
async function emailApplicant(req: Request, send: () => Promise<boolean>): Promise<boolean> {
  try {
    return await send()
  } catch (error) {
    req.log?.error({ err: error }, 'Failed to email wholesale applicant')
    return false
  }
}

export default router
