import { Router, Request, Response } from 'express'
import { supabase } from '../lib/supabase.js'
import { normalizeProduct } from '../services/ai-product.js'
import { chargeStamp } from '../services/itc-charge-refund.js'
import { slugify, generateUniqueSlug } from '../utils/slugify.js'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { getPrediction, GHOST_MANNEQUIN_SUPPORTED_CATEGORIES, GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES } from '../services/replicate.js'
import { sendEmail } from '../utils/email.js'
import { isCreatorProductMeta } from '../shared/creator-product.js'

const router = Router()

// Cost in ITC to generate a design
const GENERATION_COST_ITC = 50

// How many times a refund re-reads a balance that moved under it before it gives up.
const REFUND_WRITE_ATTEMPTS = 3

// How many times a charge re-reads a balance that moved under it before it gives up.
const CHARGE_WRITE_ATTEMPTS = 3

/**
 * Add the generation cost back to whatever is in the wallet now, under the optimistic lock
 * routes/tryon.ts uses. The model call takes seconds and the wallet can move while it runs,
 * so writing back the balance read before it (as /variations does) would erase that spend.
 */
async function addBackGenerationCost(userId: string): Promise<number> {
  for (let attempt = 0; attempt < REFUND_WRITE_ATTEMPTS; attempt++) {
    const { data: wallet, error: readError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()
    if (readError || !wallet) throw new Error(readError?.message ?? 'wallet not found')

    const balanceAfter = Number(wallet.itc_balance) + GENERATION_COST_ITC
    const { data: written, error: writeError } = await supabase
      .from('user_wallets')
      .update({ itc_balance: balanceAfter })
      .eq('user_id', userId)
      .eq('itc_balance', wallet.itc_balance) // optimistic lock
      .select('itc_balance')
    if (writeError) throw new Error(writeError.message)
    if (written?.length) return balanceAfter
  }
  throw new Error('the balance kept moving')
}

/**
 * Give back a /create charge the customer got nothing for, with a ledger row naming the charge
 * in metadata.refunded_transaction_id (the key itc_transactions_one_refund_per_debit enforces).
 * refund_itc_for_debit() is not used because it refuses design_generation debits. Never throws:
 * the route still has to answer the customer, and these log lines are the only record of a miss.
 */
async function refundGenerationCharge(userId: string, debitId: string | null): Promise<void> {
  let balanceAfter: number | null = null
  try {
    balanceAfter = await addBackGenerationCost(userId)
    const { error: ledgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'refund',
      amount: GENERATION_COST_ITC,
      balance_after: balanceAfter,
      reference: 'design_generation_refund',
      metadata: {
        refunded_transaction_id: debitId,
        description: 'Refund: design generation failed',
      },
    })
    if (ledgerError) throw new Error(ledgerError.message)
    console.log('[user-products] 💸 ITC refunded:', { userId, amount: GENERATION_COST_ITC, debitId, balanceAfter })
  } catch (error: any) {
    const line = balanceAfter === null
      ? `[user-products] 🚨 ITC REFUND FAILED, customer is owed ${GENERATION_COST_ITC} ITC:`
      : '[user-products] ⚠️ ITC refunded but the ledger row failed:'
    console.error(line, { userId, debitId, balanceAfter, reason: error.message })
  }
}

type WalletTake =
  | { outcome: 'taken'; balanceAfter: number }
  | { outcome: 'short'; current: number }
  | { outcome: 'moving' }
  | { outcome: 'failed'; reason: string }

/**
 * Take a charge under the same optimistic lock as addBackGenerationCost, so a credit that lands
 * after the route read the balance survives instead of being written over. A miss reads again
 * rather than failing: a refund landing is no reason to refuse a paid click. Every re-read checks
 * the balance afresh, because a spend can land in the gap too and the database does not stop a
 * wallet going negative (decrement_itc and its CHECK are recorded as never applied).
 */
async function takeFromWallet(userId: string, readBalance: number, cost: number): Promise<WalletTake> {
  let balance = readBalance
  for (let attempt = 0; attempt < CHARGE_WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const { data: wallet, error: readError } = await supabase
        .from('user_wallets')
        .select('itc_balance')
        .eq('user_id', userId)
        .single()
      if (readError || !wallet) return { outcome: 'failed', reason: readError?.message ?? 'wallet not found' }
      balance = wallet.itc_balance
      if (Number(balance) < cost) return { outcome: 'short', current: Number(balance) }
    }

    const balanceAfter = Number(balance) - cost
    const { data: written, error: writeError } = await supabase
      .from('user_wallets')
      .update({ itc_balance: balanceAfter })
      .eq('user_id', userId)
      .eq('itc_balance', balance) // optimistic lock
      .select('itc_balance')
    if (writeError) return { outcome: 'failed', reason: writeError.message }
    if (written?.length) return { outcome: 'taken', balanceAfter }
  }
  console.error('[user-products] ⚠️ ITC charge refused, the balance kept moving:', { userId, cost })
  return { outcome: 'moving' }
}

/** Answer a charge that took nothing. */
function refuseCharge(res: Response, take: Exclude<WalletTake, { outcome: 'taken' }>, cost: number) {
  if (take.outcome === 'short') {
    return res.status(402).json({
      error: 'Insufficient ITC credits',
      required: cost,
      current: take.current,
      message: `You need ${cost} ITC credits to generate a design. Current balance: ${take.current} ITC`
    })
  }
  if (take.outcome === 'moving') {
    return res.status(409).json({ error: 'Your balance changed while we were charging it. Nothing was taken, please try again.' })
  }
  console.error('[user-products] ❌ Failed to deduct ITC credits:', take.reason)
  return res.status(500).json({ error: 'Failed to process payment' })
}

/**
 * POST /api/user-products/create
 * Create a user-submitted product using the AI Product Builder
 * Product goes to pending_approval status, needs admin approval
 *
 * Requires 50 ITC credits per generation to prevent abuse. Every failure after the charge
 * gives the 50 back; only a queued image job keeps it.
 */
router.post('/create', requireAuth, async (req: Request, res: Response): Promise<any> => {
  // Open from the moment the 50 ITC is taken until it is settled either way. Clearing it before
  // paying means a path that refunds and then throws cannot pay again from the catch.
  let openCharge: { userId: string; debitId: string | null } | null = null
  const refundOpenCharge = async () => {
    const charge = openCharge
    openCharge = null
    if (charge) await refundGenerationCharge(charge.userId, charge.debitId)
  }

  try {
    const userId = req.user?.sub
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    const {
      prompt,
      imageStyle,
      shirtColor = 'black',
      printStyle = 'dtf',
      productType = 'tshirt',
      printPlacement = 'front-center',
      modelId = 'google/imagen-4-ultra'
    } = req.body

    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ error: 'Prompt is required' })
    }

    console.log('[user-products] 🚀 User creating product:', { userId, prompt: prompt.substring(0, 50) })

    // ============================================
    // ITC Credit Check and Deduction
    // ============================================

    // Step 0a: Check user's ITC balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('id, itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      console.error('[user-products] ❌ Wallet not found for user:', userId)
      return res.status(402).json({
        error: 'Wallet not found',
        required: GENERATION_COST_ITC,
        current: 0,
        message: 'Please set up your wallet before creating designs'
      })
    }

    if (wallet.itc_balance < GENERATION_COST_ITC) {
      console.log('[user-products] ⚠️ Insufficient ITC credits:', {
        userId,
        balance: wallet.itc_balance,
        required: GENERATION_COST_ITC
      })
      return res.status(402).json({
        error: 'Insufficient ITC credits',
        required: GENERATION_COST_ITC,
        current: wallet.itc_balance,
        message: `You need ${GENERATION_COST_ITC} ITC credits to generate a design. Current balance: ${wallet.itc_balance} ITC`
      })
    }

    // Step 0b: Deduct ITC credits BEFORE generation starts
    const take = await takeFromWallet(userId, wallet.itc_balance, GENERATION_COST_ITC)
    if (take.outcome !== 'taken') return refuseCharge(res, take, GENERATION_COST_ITC)
    const newBalance = take.balanceAfter
    openCharge = { userId, debitId: null }

    // Step 0c: Log the transaction
    const { data: chargeRow, error: txError } = await supabase
      .from('itc_transactions')
      .insert({
        user_id: userId,
        type: 'usage',
        amount: -GENERATION_COST_ITC,
        balance_after: newBalance,
        reference: 'design_generation',
        metadata: {
          reason: 'Design generation',
          description: `Design generation: ${prompt.substring(0, 50)}...`,
          prompt_preview: prompt.substring(0, 100),
          product_type: productType,
        }
      })
      .select('id')
      .single()

    if (txError) {
      console.error('[user-products] ⚠️ Failed to log transaction (non-blocking):', txError)
      // Non-blocking - continue even if transaction logging fails
    }
    const chargeId: string | null = chargeRow?.id ?? null
    openCharge.debitId = chargeId

    console.log('[user-products] 💰 ITC deducted:', {
      userId,
      amount: GENERATION_COST_ITC,
      newBalance
    })

    // Step 1: Normalize with GPT (same as admin flow)
    const normalized = await normalizeProduct({
      prompt,
      priceTarget: 2500, // $25 default
      mockupStyle: 'realistic',
      background: 'transparent',
      tone: 'casual',
      imageStyle,
      productType,
      shirtColor,
      printPlacement,
    })

    // Step 2: Upsert category
    const { data: category, error: catError } = await supabase
      .from('product_categories')
      .upsert({
        slug: normalized.category_slug,
        name: normalized.category_name,
      }, {
        onConflict: 'slug',
      })
      .select()
      .single()

    if (catError) {
      console.error('[user-products] ❌ Category error:', catError)
      await refundOpenCharge()
      return res.status(500).json({ error: 'Failed to create category' })
    }

    // Step 3: Generate unique slug
    const baseSlug = slugify(normalized.title)
    const { data: existingProducts } = await supabase
      .from('products')
      .select('slug')
      .like('slug', `${baseSlug}%`)

    const existingSlugs = existingProducts?.map((p: any) => p.slug).filter(Boolean) || []
    const uniqueSlug = generateUniqueSlug(baseSlug, existingSlugs)

    // Step 4: Create product with USER-SUBMITTED metadata
    // Defensive: GPT sometimes returns dollars in suggested_price_cents instead of cents.
    // If the value is < 100 (e.g., 25), assume it's already dollars and skip the /100 divide.
    // This prevents storing $0.25 for what should be $25.
    const rawPrice = normalized.suggested_price_cents
    const priceDollars = rawPrice < 100 ? rawPrice : rawPrice / 100

    // T-shirt multi-select print placements → products.print_locations. Keep only
    // known values; shirts MUST carry >= 1 (DB CHECK products_print_locations_valid),
    // so default to front print when a shirt comes in with none. Mirrors the admin
    // AI-product path in backend/routes/admin/ai-products.ts.
    const VALID_PRINT_LOCATIONS = ['front_image', 'back_image', 'pocket']
    const requestedPrintLocations: string[] = Array.from(
      new Set(
        (Array.isArray((req.body as any).print_locations) ? (req.body as any).print_locations : [])
          .filter((v: unknown): v is string => typeof v === 'string' && VALID_PRINT_LOCATIONS.includes(v))
      )
    )
    const printLocations =
      normalized.category_slug === 'shirts' && requestedPrintLocations.length === 0
        ? ['front_image']
        : requestedPrintLocations

    const { data: product, error: productError } = await supabase
      .from('products')
      .insert({
        category_id: category.id,
        name: normalized.title,
        slug: uniqueSlug,
        description: normalized.description,
        price: priceDollars,
        status: 'pending_approval', // User products need admin approval
        images: [],
        category: normalized.category_slug,
        print_locations: printLocations,
        // Use proper columns for user-generated tracking (for royalties)
        is_user_generated: true,
        created_by_user_id: userId,
        metadata: {
          ai_generated: true,
          user_submitted: true, // Mark as user-submitted
          creator_id: userId, // Track who created it
          original_prompt: prompt,
          image_prompt: normalized.image_prompt,
          mockup_style: 'realistic',
          background: 'transparent',
          tone: 'casual',
          image_style: imageStyle,
          // DTF Print Settings
          product_type: productType,
          shirt_color: shirtColor,
          print_placement: printPlacement,
          print_style: printStyle,
          model_id: modelId,
          // Royalty settings — 15% platform-wide (matches Metal Art, 3D, and
          // the Creator Hub "every sale pays you 15%" promise; was 10% here only).
          creator_royalty_percent: 15,
          submitted_at: new Date().toISOString(),
        },
      })
      .select()
      .single()

    if (productError) {
      console.error('[user-products] ❌ Product error:', productError)
      await refundOpenCharge()
      return res.status(500).json({ error: 'Failed to create product', details: productError.message })
    }

    console.log('[user-products] ✅ Product created:', product.id)

    // Step 5: Create tags
    if (normalized.tags.length > 0) {
      await supabase
        .from('product_tags')
        .insert(normalized.tags.map(tag => ({
          product_id: product.id,
          tag,
        })))
    }

    // Step 6: Create image generation job
    const { data: createdJobs, error: jobsError } = await supabase
      .from('ai_jobs')
      .insert({
        product_id: product.id,
        type: 'replicate_image',
        status: 'queued',
        input: {
          prompt: normalized.image_prompt,
          width: 1024,
          height: 1024,
          background: 'transparent',
          productType,
          shirtColor,
          printPlacement,
          printStyle,
          imageStyle,
          modelId,
          // The worker refunds this charge if the image fails for good.
          ...chargeStamp(chargeId, 1),
        },
      })
      .select()

    if (jobsError) {
      // No job means no image ever comes: the page would sit at 90% on a charge that bought nothing.
      console.error('[user-products] ❌ Jobs error:', jobsError)
      await refundOpenCharge()
      return res.status(500).json({ error: 'Failed to start your design' })
    }

    // The job is queued, so the 50 ITC bought what it was for.
    openCharge = null

    console.log('[user-products] ✅ Image generation job created')

    res.json({
      productId: product.id,
      product: {
        ...product,
        normalized,
      },
      jobs: createdJobs,
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    await refundOpenCharge()
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/user-products/:id/status
 * Get status of a user's product (checks ownership)
 */
router.get('/:id/status', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    // Get product and verify ownership
    const { data: product, error: productError } = await supabase
      .from('products')
      .select('*')
      .eq('id', id)
      .single()

    if (productError || !product) {
      return res.status(404).json({ error: 'Product not found' })
    }

    // Verify user owns this product or is admin
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('role')
      .eq('id', userId)
      .single()

    const isOwner = product.metadata?.creator_id === userId
    const isAdmin = profile?.role === 'admin' || profile?.role === 'manager'

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'Access denied' })
    }

    // Get assets
    const { data: assets } = await supabase
      .from('product_assets')
      .select('*')
      .eq('product_id', id)
      .order('display_order', { ascending: true })

    // Get jobs and poll Replicate for status updates
    const { data: jobs } = await supabase
      .from('ai_jobs')
      .select('*')
      .eq('product_id', id)
      .order('created_at', { ascending: true })

    // Poll Replicate for running jobs
    if (jobs && jobs.length > 0) {
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i]
        if ((job.status === 'queued' || job.status === 'running') && job.prediction_id) {
          try {
            const prediction = await getPrediction(job.prediction_id)

            let newStatus = job.status
            let output = job.output
            let error = job.error

            if (prediction.status === 'succeeded') {
              newStatus = 'succeeded'
              output = prediction.output
            } else if (prediction.status === 'failed' || prediction.status === 'canceled') {
              newStatus = 'failed'
              error = prediction.error
            } else if (prediction.status === 'processing' || prediction.status === 'starting') {
              newStatus = 'running'
            }

            if (newStatus !== job.status) {
              const { data: updatedJob } = await supabase
                .from('ai_jobs')
                .update({
                  status: newStatus,
                  output: output,
                  error: error,
                  updated_at: new Date().toISOString()
                })
                .eq('id', job.id)
                .select()
                .single()

              if (updatedJob) {
                jobs[i] = updatedJob
              }
            }
          } catch (err: any) {
            console.error('[user-products] ⚠️ Failed to sync job with Replicate:', err.message)
          }
        }
      }
    }

    res.json({
      product,
      assets: assets || [],
      jobs: jobs || [],
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/user-products/:id/select-image
 * Select an image and trigger mockup generation
 */
router.post('/:id/select-image', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params
    const { selectedAssetId } = req.body

    if (!selectedAssetId) {
      return res.status(400).json({ error: 'selectedAssetId is required' })
    }

    // Verify ownership
    const { data: product } = await supabase
      .from('products')
      .select('metadata, category')
      .eq('id', id)
      .single()

    if (!product || product.metadata?.creator_id !== userId) {
      return res.status(403).json({ error: 'Access denied' })
    }

    // Get the selected asset
    const { data: selectedAsset, error: assetError } = await supabase
      .from('product_assets')
      .select('*')
      .eq('id', selectedAssetId)
      .eq('product_id', id)
      .single()

    if (assetError || !selectedAsset) {
      return res.status(404).json({ error: 'Selected asset not found' })
    }

    // Mark as primary
    await supabase
      .from('product_assets')
      .update({
        is_primary: true,
        asset_role: 'design',
        display_order: 1,
        metadata: {
          ...selectedAsset.metadata,
          is_selected: true,
          selected_at: new Date().toISOString()
        }
      })
      .eq('id', selectedAssetId)

    // Delete non-selected images
    await supabase
      .from('product_assets')
      .delete()
      .eq('product_id', id)
      .in('kind', ['source', 'dtf'])
      .neq('id', selectedAssetId)

    // Get image job for DTF settings
    const { data: imageJob } = await supabase
      .from('ai_jobs')
      .select('input')
      .eq('product_id', id)
      .eq('type', 'replicate_image')
      .single()

    // Create mockup jobs (flat_lay + ghost_mannequin for garments + mr_imagine)
    const baseInput = {
      product_type: product.category || 'shirts',
      productType: imageJob?.input?.productType || 'tshirt',
      shirtColor: imageJob?.input?.shirtColor || 'black',
      printPlacement: imageJob?.input?.printPlacement || 'front-center',
      selected_asset_id: selectedAssetId,
    }

    const mockupJobs: any[] = [
      {
        product_id: id,
        type: 'replicate_mockup',
        status: 'queued',
        input: { ...baseInput, template: 'flat_lay' },
      },
    ]

    // Add ghost mannequin job only for supported garment types
    // Uses same replicate_mockup job type with template: 'ghost_mannequin'
    const productCategory = product.category || 'shirts'
    const productType = imageJob?.input?.productType || 'tshirt'
    if (GHOST_MANNEQUIN_SUPPORTED_CATEGORIES.includes(productCategory) ||
        GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES.includes(productType)) {
      mockupJobs.push({
        product_id: id,
        type: 'replicate_mockup',
        status: 'queued',
        input: { ...baseInput, template: 'ghost_mannequin' },
      })
      console.log('[user-products] 👻 Adding ghost mannequin job for garment type:', productType)
    }

    // Always add Mr. Imagine mockup
    mockupJobs.push({
      product_id: id,
      type: 'replicate_mockup',
      status: 'queued',
      input: { ...baseInput, template: 'mr_imagine' },
    })

    const { data: createdJobs, error: jobError } = await supabase
      .from('ai_jobs')
      .insert(mockupJobs)
      .select()

    if (jobError) {
      console.error('[user-products] ❌ Mockup job error:', jobError)
      return res.status(500).json({ error: 'Failed to create mockup jobs' })
    }

    console.log('[user-products] ✅ Mockup jobs created')

    res.json({
      message: 'Image selected and mockup generation started',
      selectedAsset,
      mockupJobs: createdJobs
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

// Cost for design variations (discounted from full generation)
const VARIATION_COST_ITC = 25

/**
 * POST /api/user-products/:id/variations
 * Generate design variations from an existing product
 * Costs 25 ITC per batch of 3 variations (discounted from 50)
 */
router.post('/:id/variations', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params
    const { variationType = 'style' } = req.body // style, color, composition

    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    // Get product and verify ownership
    const { data: product } = await supabase
      .from('products')
      .select('*, metadata')
      .eq('id', id)
      .single()

    if (!product || product.metadata?.creator_id !== userId) {
      return res.status(403).json({ error: 'Access denied' })
    }

    // Check ITC balance
    const { data: wallet } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (!wallet || wallet.itc_balance < VARIATION_COST_ITC) {
      return res.status(402).json({
        error: 'Insufficient ITC credits',
        required: VARIATION_COST_ITC,
        current: wallet?.itc_balance || 0
      })
    }

    // Deduct credits
    const take = await takeFromWallet(userId, wallet.itc_balance, VARIATION_COST_ITC)
    if (take.outcome !== 'taken') return refuseCharge(res, take, VARIATION_COST_ITC)
    const newBalance = take.balanceAfter

    // Log transaction (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    const { data: variationCharge, error: varTxError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'usage',
      amount: -VARIATION_COST_ITC,
      balance_after: newBalance,
      reference: 'design_variation',
      metadata: { product_id: id, variation_type: variationType, description: `Design variations (${variationType}) for product` }
    }).select('id').single()
    if (varTxError) console.error('[user-products] ⚠️ variation ledger insert failed:', varTxError.message)

    // Get original prompt
    const originalPrompt = product.metadata?.original_prompt || product.metadata?.image_prompt || product.description

    // Generate variation prompts based on type
    const variationPrompts: string[] = []
    const baseStyle = product.metadata?.image_style || 'realistic'

    switch (variationType) {
      case 'color':
        variationPrompts.push(
          `${originalPrompt}, with vibrant neon colors`,
          `${originalPrompt}, in warm sunset tones`,
          `${originalPrompt}, with cool blue and purple palette`
        )
        break
      case 'composition':
        variationPrompts.push(
          `${originalPrompt}, close-up detailed view`,
          `${originalPrompt}, zoomed out with more background`,
          `${originalPrompt}, dynamic angle perspective`
        )
        break
      case 'style':
      default:
        variationPrompts.push(
          `${originalPrompt}, ${baseStyle === 'realistic' ? 'bold graphic art style' : 'hyper-realistic photo style'}`,
          `${originalPrompt}, retro vintage aesthetic`,
          `${originalPrompt}, minimalist clean design`
        )
    }

    // Create variation jobs
    const jobsToCreate = variationPrompts.map((prompt, idx) => ({
      product_id: id,
      type: 'replicate_image',
      status: 'queued',
      input: {
        prompt,
        width: 1024,
        height: 1024,
        background: 'transparent',
        productType: product.metadata?.product_type || 'tshirt',
        shirtColor: product.metadata?.shirt_color || 'black',
        printPlacement: product.metadata?.print_placement || 'front-center',
        printStyle: product.metadata?.print_style || 'dtf',
        imageStyle: product.metadata?.image_style || 'realistic',
        modelId: product.metadata?.model_id || 'black-forest-labs/flux-2-pro',
        is_variation: true,
        variation_index: idx,
        variation_type: variationType,
        original_prompt: originalPrompt,
        // One charge across all of them: the worker refunds the share that fails for good.
        ...chargeStamp(variationCharge?.id ?? null, variationPrompts.length),
      },
    }))

    const { data: createdJobs, error: jobsError } = await supabase
      .from('ai_jobs')
      .insert(jobsToCreate)
      .select()

    if (jobsError) {
      console.error('[user-products] ❌ Variation jobs error:', jobsError)
      // Refund on failure
      await supabase
        .from('user_wallets')
        .update({ itc_balance: wallet.itc_balance })
        .eq('user_id', userId)
      return res.status(500).json({ error: 'Failed to create variation jobs' })
    }

    console.log('[user-products] ✅ Variation jobs created:', createdJobs?.length)

    res.json({
      message: `${variationPrompts.length} variations queued`,
      jobs: createdJobs,
      cost: VARIATION_COST_ITC,
      newBalance,
      variationType
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Variation error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/user-products/:id/submit-for-approval
 * Submit completed product for admin approval
 */
router.post('/:id/submit-for-approval', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    // Verify ownership
    const { data: product } = await supabase
      .from('products')
      .select('*, metadata')
      .eq('id', id)
      .single()

    if (!product || product.metadata?.creator_id !== userId) {
      return res.status(403).json({ error: 'Access denied' })
    }

    // Verify product has images
    const { data: assets } = await supabase
      .from('product_assets')
      .select('id')
      .eq('product_id', id)
      .eq('is_primary', true)

    if (!assets || assets.length === 0) {
      return res.status(400).json({ error: 'Product must have a selected image before submission' })
    }

    // Update status to pending_approval
    const { error: updateError } = await supabase
      .from('products')
      .update({
        status: 'pending_approval',
        metadata: {
          ...product.metadata,
          submitted_for_approval_at: new Date().toISOString(),
        }
      })
      .eq('id', id)

    if (updateError) {
      return res.status(500).json({ error: 'Failed to submit for approval' })
    }

    console.log('[user-products] ✅ Product submitted for approval:', id)

    res.json({ message: 'Product submitted for approval' })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/user-products/my-products
 * Get all products created by the current user
 */
router.get('/my-products', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    // Query using proper FK column instead of JSON metadata
    const { data: products, error } = await supabase
      .from('products')
      .select('*, product_assets(url, kind, is_primary)')
      .eq('created_by_user_id', userId)
      .order('created_at', { ascending: false })

    if (error) {
      return res.status(500).json({ error: 'Failed to fetch products' })
    }

    res.json({ products: products || [] })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/user-products/my-earnings
 * Get earnings summary for the current user
 */
router.get('/my-earnings', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    // Get user's products
    const { data: products } = await supabase
      .from('products')
      .select('id, name, price, status')
      .eq('metadata->>creator_id', userId)

    if (!products || products.length === 0) {
      return res.json({
        totalEarnings: 0,
        pendingEarnings: 0,
        paidEarnings: 0,
        productCount: 0,
        salesCount: 0,
      })
    }

    const productIds = products.map(p => p.id)

    // Get sales from order_items where product is user's
    const { data: sales } = await supabase
      .from('order_items')
      .select('quantity, unit_price, order_id')
      .in('product_id', productIds)

    // Get creator royalties. LIVE table is user_product_royalties (keyed by
    // user_id); status lifecycle is pending -> credited (ITC auto-credited to
    // the wallet on sale). The old code queried a nonexistent `creator_royalties`
    // table by `creator_id` filtering status 'paid' — so earnings always read $0.
    const { data: royalties } = await supabase
      .from('user_product_royalties')
      .select('*')
      .eq('user_id', userId)

    const totalEarnings = royalties?.reduce((sum, r) => sum + (r.amount_cents || 0), 0) || 0
    const pendingEarnings = royalties?.filter(r => r.status === 'pending').reduce((sum, r) => sum + (r.amount_cents || 0), 0) || 0
    const paidEarnings = royalties?.filter(r => r.status === 'credited').reduce((sum, r) => sum + (r.amount_cents || 0), 0) || 0

    res.json({
      totalEarnings: totalEarnings / 100,
      pendingEarnings: pendingEarnings / 100,
      paidEarnings: paidEarnings / 100,
      productCount: products.length,
      salesCount: sales?.length || 0,
      products: products.map(p => ({
        id: p.id,
        name: p.name,
        price: p.price,
        status: p.status,
      })),
      royalties: royalties || [],
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

// ==============================================
// DESIGN SESSIONS (Drafts & History)
// ==============================================

/**
 * GET /api/user-products/design-sessions
 * Get all design sessions for current user
 */
router.get('/design-sessions', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    const { data: sessions, error } = await supabase
      .from('user_design_sessions')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(50)

    if (error) {
      console.error('[user-products] ❌ Design sessions error:', error)
      return res.status(500).json({ error: 'Failed to fetch design sessions' })
    }

    res.json({ sessions: sessions || [] })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/user-products/design-sessions/drafts
 * Get only draft sessions (in-progress)
 */
router.get('/design-sessions/drafts', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    const { data: drafts, error } = await supabase
      .from('user_design_sessions')
      .select('*')
      .eq('user_id', userId)
      .in('status', ['draft', 'generating'])
      .order('updated_at', { ascending: false })
      .limit(10)

    if (error) {
      return res.status(500).json({ error: 'Failed to fetch drafts' })
    }

    res.json({ drafts: drafts || [] })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/user-products/design-sessions/:id
 * Get a specific design session
 */
router.get('/design-sessions/:id', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    const { data: session, error } = await supabase
      .from('user_design_sessions')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .single()

    if (error || !session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    res.json({ session })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/user-products/design-sessions
 * Create a new design session (draft)
 */
router.post('/design-sessions', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { prompt, style, color, product_type, step = 'welcome' } = req.body

    const { data: session, error } = await supabase
      .from('user_design_sessions')
      .insert({
        user_id: userId,
        status: 'draft',
        prompt,
        style,
        color,
        product_type: product_type || 't-shirt',
        step,
        conversation_history: [],
        generated_images: [],
      })
      .select()
      .single()

    if (error) {
      console.error('[user-products] ❌ Create session error:', error)
      return res.status(500).json({ error: 'Failed to create session' })
    }

    console.log('[user-products] ✅ Design session created:', session.id)
    res.json({ session })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * PATCH /api/user-products/design-sessions/:id
 * Update a design session (save draft progress)
 */
router.patch('/design-sessions/:id', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params
    const { prompt, style, color, product_type, step, status, conversation_history, generated_images, selected_image_url, product_id } = req.body

    // Build update object with only provided fields
    const updates: Record<string, any> = { updated_at: new Date().toISOString() }
    if (prompt !== undefined) updates.prompt = prompt
    if (style !== undefined) updates.style = style
    if (color !== undefined) updates.color = color
    if (product_type !== undefined) updates.product_type = product_type
    if (step !== undefined) updates.step = step
    if (status !== undefined) updates.status = status
    if (conversation_history !== undefined) updates.conversation_history = conversation_history
    if (generated_images !== undefined) updates.generated_images = generated_images
    if (selected_image_url !== undefined) updates.selected_image_url = selected_image_url
    if (product_id !== undefined) updates.product_id = product_id

    const { data: session, error } = await supabase
      .from('user_design_sessions')
      .update(updates)
      .eq('id', id)
      .eq('user_id', userId)
      .select()
      .single()

    if (error) {
      console.error('[user-products] ❌ Update session error:', error)
      return res.status(500).json({ error: 'Failed to update session' })
    }

    if (!session) {
      return res.status(404).json({ error: 'Session not found' })
    }

    res.json({ session })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * DELETE /api/user-products/design-sessions/:id
 * Delete a design session
 */
router.delete('/design-sessions/:id', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    const { error } = await supabase
      .from('user_design_sessions')
      .delete()
      .eq('id', id)
      .eq('user_id', userId)

    if (error) {
      console.error('[user-products] ❌ Delete session error:', error)
      return res.status(500).json({ error: 'Failed to delete session' })
    }

    res.json({ message: 'Session deleted' })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * POST /api/user-products/design-sessions/:id/remix
 * Create a new session from an existing one (remix)
 */
router.post('/design-sessions/:id/remix', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { id } = req.params

    // Get original session
    const { data: original, error: fetchError } = await supabase
      .from('user_design_sessions')
      .select('*')
      .eq('id', id)
      .eq('user_id', userId)
      .single()

    if (fetchError || !original) {
      return res.status(404).json({ error: 'Original session not found' })
    }

    // Create new session with same prompt but reset status
    const { data: session, error } = await supabase
      .from('user_design_sessions')
      .insert({
        user_id: userId,
        status: 'draft',
        prompt: original.prompt,
        style: original.style,
        color: original.color,
        product_type: original.product_type,
        step: 'prompt', // Start at prompt step with pre-filled prompt
        conversation_history: [],
        generated_images: [],
      })
      .select()
      .single()

    if (error) {
      console.error('[user-products] ❌ Remix session error:', error)
      return res.status(500).json({ error: 'Failed to remix session' })
    }

    console.log('[user-products] ✅ Session remixed:', original.id, '->', session.id)
    res.json({ session, original_id: id })
  } catch (error: any) {
    console.error('[user-products] ❌ Error:', error)
    res.status(500).json({ error: error.message })
  }
})

// ============================================
// Creator Analytics Endpoint
// ============================================

/**
 * GET /api/user-products/creator-analytics
 * Get analytics for the creator's designs
 * - Total designs created
 * - Total sales
 * - Total ITC earned from royalties
 * - Best selling design
 * - Monthly trends
 */
router.get('/creator-analytics', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    console.log('[user-products] 📊 Fetching creator analytics for:', userId)

    // Get total designs created (from products table using proper FK)
    const { count: totalDesigns } = await supabase
      .from('products')
      .select('*', { count: 'exact', head: true })
      .eq('created_by_user_id', userId)

    // Get all user's products for sales analysis
    const { data: userProducts } = await supabase
      .from('products')
      .select('id, name, images, created_at, status, view_count')
      .eq('created_by_user_id', userId)
      .order('created_at', { ascending: false })

    const productIds = userProducts?.map(p => p.id) || []

    // Get sales data from order_items that reference user's products
    let totalSales = 0
    let totalRevenue = 0
    let bestSellingProduct = null
    const productSales: Record<string, number> = {}

    if (productIds.length > 0) {
      // Query order_items for products created by this user
      const { data: orderItems } = await supabase
        .from('order_items')
        .select('product_id, quantity, unit_price')
        .in('product_id', productIds)

      if (orderItems) {
        for (const item of orderItems) {
          totalSales += item.quantity
          totalRevenue += item.unit_price * item.quantity
          productSales[item.product_id] = (productSales[item.product_id] || 0) + item.quantity
        }

        // Find best selling product
        const bestProductId = Object.entries(productSales)
          .sort(([, a], [, b]) => b - a)[0]?.[0]

        if (bestProductId) {
          bestSellingProduct = userProducts?.find(p => p.id === bestProductId) || null
          if (bestSellingProduct) {
            bestSellingProduct = {
              ...bestSellingProduct,
              totalSold: productSales[bestProductId]
            }
          }
        }
      }
    }

    // Get ITC royalty transactions
    const { data: royaltyTransactions } = await supabase
      .from('itc_transactions')
      .select('amount, created_at')
      .eq('user_id', userId)
      .eq('type', 'royalty')

    const totalRoyalties = royaltyTransactions?.reduce((sum, t) => sum + t.amount, 0) || 0

    // Calculate monthly trends (last 6 months)
    const monthlyTrends: { month: string; designs: number; sales: number; royalties: number }[] = []
    const now = new Date()

    for (let i = 5; i >= 0; i--) {
      const monthStart = new Date(now.getFullYear(), now.getMonth() - i, 1)
      const monthEnd = new Date(now.getFullYear(), now.getMonth() - i + 1, 0)
      const monthKey = monthStart.toLocaleDateString('en-US', { month: 'short', year: '2-digit' })

      // Count designs in this month
      const designsInMonth = userProducts?.filter(p => {
        const created = new Date(p.created_at)
        return created >= monthStart && created <= monthEnd
      }).length || 0

      // Count royalties in this month
      const royaltiesInMonth = royaltyTransactions?.filter(t => {
        const created = new Date(t.created_at)
        return created >= monthStart && created <= monthEnd
      }).reduce((sum, t) => sum + t.amount, 0) || 0

      monthlyTrends.push({
        month: monthKey,
        designs: designsInMonth,
        sales: 0, // Would need order dates to calculate accurately
        royalties: royaltiesInMonth
      })
    }

    // Calculate royalty percentage (15% platform-wide)
    const royaltyRate = 0.15
    const potentialRoyalties = totalRevenue * royaltyRate

    const analytics = {
      totalDesigns: totalDesigns || 0,
      totalSales,
      totalRevenue,
      totalRoyalties,
      royaltyRate: '15%',
      bestSellingProduct,
      monthlyTrends,
      recentDesigns: userProducts?.slice(0, 5) || [],
      designsByStatus: {
        approved: userProducts?.filter(p => p.status === 'approved').length || 0,
        pending: userProducts?.filter(p => p.status === 'pending_approval').length || 0,
        rejected: userProducts?.filter(p => p.status === 'rejected').length || 0
      }
    }

    console.log('[user-products] ✅ Analytics:', {
      designs: analytics.totalDesigns,
      sales: analytics.totalSales,
      royalties: analytics.totalRoyalties
    })

    res.json(analytics)
  } catch (error: any) {
    console.error('[user-products] ❌ Analytics error:', error)
    res.status(500).json({ error: error.message })
  }
})

// Cost in ITC to download a design
const DOWNLOAD_COST_ITC = 100

/**
 * POST /api/user-products/download
 * Purchase download rights for a design for 100 ITC
 * Returns the high-res image URL for download
 */
router.post('/download', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' })
    }

    const { designId, imageUrl } = req.body

    if (!designId || !imageUrl) {
      return res.status(400).json({ error: 'Design ID and image URL are required' })
    }

    console.log('[user-products] 📥 Download request:', { userId, designId })

    // Verify the user owns this design. Creator designs live in `products`
    // (is_user_generated + created_by_user_id), written by both the
    // AI Product Builder (/create above) and Creator Studio — vendor_products
    // has no writer for this data and was the wrong table.
    const { data: design, error: designError } = await supabase
      .from('products')
      .select('id, name, images, metadata, created_by_user_id')
      .eq('id', designId)
      .single()

    if (designError || !design) {
      return res.status(404).json({ error: 'Design not found' })
    }

    // Check if the design belongs to the user. created_by_user_id is the
    // authoritative column; metadata.creator_id is kept as a fallback since
    // it's written alongside it on every creator-product insert.
    if (design.created_by_user_id !== userId && design.metadata?.creator_id !== userId) {
      return res.status(403).json({ error: 'You can only download your own designs' })
    }

    // Check user's ITC balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('id, itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      return res.status(402).json({
        error: 'Wallet not found',
        required: DOWNLOAD_COST_ITC,
        current: 0
      })
    }

    if (wallet.itc_balance < DOWNLOAD_COST_ITC) {
      return res.status(402).json({
        error: 'Insufficient ITC credits',
        required: DOWNLOAD_COST_ITC,
        current: wallet.itc_balance,
        message: `You need ${DOWNLOAD_COST_ITC} ITC credits to download. Current balance: ${wallet.itc_balance} ITC`
      })
    }

    // Deduct ITC credits
    const newBalance = wallet.itc_balance - DOWNLOAD_COST_ITC
    const { error: deductError } = await supabase
      .from('user_wallets')
      .update({ itc_balance: newBalance })
      .eq('user_id', userId)

    if (deductError) {
      console.error('[user-products] ❌ Failed to deduct ITC credits:', deductError)
      return res.status(500).json({ error: 'Failed to process payment' })
    }

    // Log the transaction (itc_transactions live schema: type/amount/balance_after/reference/metadata)
    const { error: dlTxError } = await supabase
      .from('itc_transactions')
      .insert({
        user_id: userId,
        type: 'usage',
        amount: -DOWNLOAD_COST_ITC,
        balance_after: newBalance,
        reference: 'design_download',
        metadata: { designId, designName: design.name, description: `Design download: ${design.name}` }
      })
    if (dlTxError) console.error('[user-products] ⚠️ download ledger insert failed:', dlTxError.message)

    console.log('[user-products] ✅ Download authorized:', { userId, designId, newBalance })

    // Return the image URL for download
    res.json({
      success: true,
      downloadUrl: imageUrl,
      newBalance,
      message: `Download authorized! ${DOWNLOAD_COST_ITC} ITC has been deducted.`
    })
  } catch (error: any) {
    console.error('[user-products] ❌ Download error:', error)
    res.status(500).json({ error: error.message })
  }
})

// ---------------------------------------------------------------------------
// Customer-facing DIGITAL download product (clean design + halftone + DTF).
// Paid in ITC; entitlement recorded as a completed digital order (reuses the
// orders table — no new schema). The clean/halftone/DTF deliverables are only
// returned to a buyer who owns the digital version.
// ---------------------------------------------------------------------------
const ITC_PER_USD = 100

function digitalDeliverables(product: any): { kind: string; label: string; url: string }[] {
  // A creator's own apparel never sells its print file as a download: it
  // undercut the shirt and handed out the art (David 2026-10-07, Darrell's
  // "Walk By Faith"). No deliverables = buy-digital refuses, download 403s.
  if (isCreatorProductMeta(product?.metadata)) return []
  const a = product?.metadata?.assets && typeof product.metadata.assets === 'object' ? product.metadata.assets : {}
  const out: { kind: string; label: string; url: string }[] = []
  if (a.clean) out.push({ kind: 'design', label: 'Design — clean art (PNG)', url: a.clean })
  if (a.halftone) out.push({ kind: 'halftone', label: 'Halftone version (PNG)', url: a.halftone })
  if (a.dtf) out.push({ kind: 'dtf', label: 'DTF print-ready (PNG)', url: a.dtf })
  return out
}

async function hasDigitalEntitlement(userId: string, productId: string): Promise<boolean> {
  const { data } = await supabase
    .from('orders')
    .select('metadata, payment_status, payment_method')
    .eq('user_id', userId)
    .eq('payment_method', 'itc_digital')
    .eq('payment_status', 'paid')
  return (data || []).some((o: any) =>
    Array.isArray(o.metadata?.items) &&
    o.metadata.items.some((it: any) => it.product_id === productId && it.digital)
  )
}

/** GET /api/user-products/:productId/digital-download — entitled buyers get the bundle URLs. */
router.get('/:productId/digital-download', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    const { productId } = req.params
    const { data: product } = await supabase
      .from('products').select('id, name, metadata').eq('id', productId).single()
    if (!product) return res.status(404).json({ error: 'Product not found' })
    const owned = await hasDigitalEntitlement(userId, productId)
    if (!owned) return res.status(403).json({ error: 'Purchase the digital version to download', owned: false })
    return res.json({ owned: true, deliverables: digitalDeliverables(product) })
  } catch (e: any) {
    res.status(500).json({ error: e.message })
  }
})

/** POST /api/user-products/:productId/buy-digital — pay digital_price in ITC, unlock the bundle. */
router.post('/:productId/buy-digital', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const userEmail = req.user?.email
    if (!userId) return res.status(401).json({ error: 'Authentication required' })
    const { productId } = req.params

    const { data: product, error: pErr } = await supabase
      .from('products').select('id, name, digital_price, metadata').eq('id', productId).single()
    if (pErr || !product) return res.status(404).json({ error: 'Product not found' })

    const deliverables = digitalDeliverables(product)
    if (deliverables.length === 0) return res.status(400).json({ error: 'This product has no digital download' })

    // Idempotent: if already owned, just return the bundle (no double-charge).
    if (await hasDigitalEntitlement(userId, productId)) {
      return res.json({ success: true, alreadyOwned: true, deliverables })
    }

    const priceUsd = Number(product.digital_price) || 0
    if (priceUsd <= 0) return res.status(400).json({ error: 'Digital version is not available for purchase' })
    const costItc = Math.round(priceUsd * ITC_PER_USD)

    const { data: wallet, error: wErr } = await supabase
      .from('user_wallets').select('itc_balance').eq('user_id', userId).single()
    if (wErr || !wallet) return res.status(402).json({ error: 'Wallet not found' })
    if ((wallet.itc_balance || 0) < costItc) {
      return res.status(402).json({ error: 'Insufficient ITC', required: costItc, current: wallet.itc_balance || 0 })
    }
    const newBalance = (wallet.itc_balance || 0) - costItc
    const { error: dErr } = await supabase
      .from('user_wallets').update({ itc_balance: newBalance }).eq('user_id', userId)
    if (dErr) return res.status(500).json({ error: 'Failed to process payment' })

    // Ledger (live itc_transactions shape).
    const { error: txErr } = await supabase.from('itc_transactions').insert({
      user_id: userId, type: 'usage', amount: -costItc, balance_after: newBalance,
      reference: `digital_purchase:${productId}`,
      metadata: { product_id: productId, product_name: product.name, usd_value: priceUsd, kind: 'digital_download' }
    })
    if (txErr) console.error('[user-products] ⚠️ digital purchase ledger insert failed:', txErr.message)

    // Entitlement = a completed digital order (reuses orders; no new table).
    const orderNumber = `ITP-DIG-${Date.now().toString(36).toUpperCase()}`
    const { error: oErr } = await supabase.from('orders').insert({
      order_number: orderNumber,
      user_id: userId,
      customer_email: userEmail || null,
      subtotal: priceUsd, total: priceUsd, currency: 'ITC',
      status: 'completed', payment_status: 'paid', fulfillment_status: 'fulfilled',
      payment_method: 'itc_digital',
      metadata: { digital: true, itc_amount: costItc, items: [{ product_id: productId, name: product.name, digital: true, price: priceUsd }] }
    })
    if (oErr) console.error('[user-products] ⚠️ digital order insert failed:', oErr.message)

    return res.json({ success: true, deliverables, newBalance, message: `Unlocked! ${costItc} ITC deducted.` })
  } catch (e: any) {
    res.status(500).json({ error: e.message })
  }
})

export default router
