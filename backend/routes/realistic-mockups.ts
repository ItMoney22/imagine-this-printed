/**
 * Realistic Mockup Generation API Routes
 * Handles AI-powered realistic mockup generation with ITP Enhance Engine virtual try-on
 */

import express, { Request, Response } from 'express'
import { supabase } from '../lib/supabase.js'
import * as gcsStorage from '../services/gcs-storage.js'
import { sniffImageContentType, extForImageContentType } from '../services/google-cloud-storage.js'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { addToWallet, takeFromWallet, refuseCharge } from '../services/itc-wallet.js'
import Replicate from 'replicate'
import { scrubEngineErrors, scrubEngineText } from '../middleware/engine-error-scrub.js'

const router = express.Router()
router.use(scrubEngineErrors)

// Initialize Replicate client
const replicate = new Replicate({
  auth: process.env.REPLICATE_API_TOKEN!
})

interface MockupGenerationRequest {
  designImageUrl: string // data URL or public URL
  designElements: any[] // Konva elements
  productTemplate: 'shirts' | 'hoodies' | 'tumblers'
  modelDescription: {
    garmentColor: string
    shirtType?: string
    gender: string
    ethnicity: string
    hairColor: string
    eyeColor: string
    bodyType: string
    additionalDetails?: string
  }
}

/**
 * POST /api/realistic-mockups/generate
 * Generate realistic mockup using ITP Enhance Engine virtual try-on
 */
router.post('/generate', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub

    if (!userId) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' })
    }

    const {
      designImageUrl,
      designElements,
      productTemplate,
      modelDescription
    } = req.body as MockupGenerationRequest

    // Validate required fields
    if (!designImageUrl || !productTemplate || !modelDescription) {
      return res.status(400).json({
        ok: false,
        error: 'Missing required fields: designImageUrl, productTemplate, modelDescription'
      })
    }

    // Check user's ITC balance
    const { data: wallet, error: walletError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (walletError || !wallet) {
      return res.status(500).json({ ok: false, error: 'Failed to fetch wallet balance' })
    }

    const GENERATION_COST = 25

    if (wallet.itc_balance < GENERATION_COST) {
      return res.status(402).json({
        ok: false,
        error: `Insufficient ITC balance. Required: ${GENERATION_COST}, Available: ${wallet.itc_balance}`
      })
    }

    // Create mockup_generations record
    const { data: generation, error: genError } = await supabase
      .from('mockup_generations')
      .insert({
        user_id: userId,
        design_snapshot: designElements,
        model_description: modelDescription,
        product_template: productTemplate,
        status: 'generating',
        generation_cost: GENERATION_COST
      })
      .select()
      .single()

    if (genError || !generation) {
      console.error('[realistic-mockups] Error creating generation:', genError)
      return res.status(500).json({ ok: false, error: 'Failed to create generation record' })
    }

    // Deduct ITC from wallet
    const site = 'realistic-mockups'
    const take = await takeFromWallet(supabase, userId, wallet.itc_balance, GENERATION_COST, { site })

    if (take.outcome !== 'taken') {
      // Rollback generation record
      await supabase
        .from('mockup_generations')
        .delete()
        .eq('id', generation.id)

      return refuseCharge(res, take, {
        site,
        envelope: { ok: false },
        short: (current) => ({
          status: 402,
          body: { error: `Insufficient ITC balance. Required: ${GENERATION_COST}, Available: ${current}` },
        }),
        failed: { error: 'Failed to deduct ITC' },
      })
    }
    const newBalance = take.balanceAfter

    // Log transaction
    const { error: wtErr } = await supabase
      .from('wallet_transactions')
      .insert({
        user_id: userId,
        transaction_type: 'mockup_generation',
        amount: -GENERATION_COST,
        balance_before: take.balanceBefore,
        balance_after: newBalance,
        reference_id: generation.id,
        reference_type: 'mockup',
        description: `Realistic mockup generation for ${productTemplate}`
      })
    if (wtErr) console.error('[realistic-mockups/generate] wallet_transactions insert failed:', wtErr.message)

    // Upload design to GCS temp storage. designImageUrl may be a base64 data
    // URL (canvas export from the product designer) OR an http(s) URL (e.g. a
    // finished design coming from the Imagination Station "Make a Product"
    // flow) — handle both so this endpoint matches its documented contract.
    let designGcsUrl: string
    try {
      const uploadOpts = {
        userId,
        folder: 'temp' as const,
        filename: `design_${generation.id}.png`
      }
      const uploadResult = designImageUrl.startsWith('data:')
        ? await gcsStorage.uploadFromDataUrl(designImageUrl, uploadOpts)
        : await gcsStorage.uploadFromUrl(designImageUrl, uploadOpts)
      designGcsUrl = uploadResult.publicUrl
    } catch (uploadError: any) {
      console.error('[realistic-mockups] GCS upload error:', uploadError)

      // Refund and mark as failed.
      const refund = await refundGeneration(userId, generation.id, { description: 'Auto-refund due to generation failure' })
      await supabase
        .from('mockup_generations')
        .update({ status: 'failed', error_message: 'Failed to upload design' })
        .eq('id', generation.id)

      // The ITC is still owed, and /discard pays it. Answer as if the render had started: the screen
      // then asks after this mockup, reads failed and not refunded, and offers the ITC back. An error
      // here would leave it without the id to ask with.
      if (refund.outcome === 'failed') {
        return res.json({ ok: true, generationId: generation.id, status: 'failed', cost: GENERATION_COST, newBalance })
      }

      return res.status(500).json({ ok: false, error: 'Failed to upload design to storage' })
    }

    // Start async generation process
    generateMockupAsync(generation.id, userId, designGcsUrl, modelDescription, productTemplate)
      .catch(error => {
        console.error('[realistic-mockups] Async generation error:', error)
      })

    // Return immediately with generation ID
    return res.json({
      ok: true,
      generationId: generation.id,
      status: 'generating',
      cost: GENERATION_COST,
      newBalance,
      estimatedTime: 45 // seconds
    })

  } catch (error: any) {
    console.error('[realistic-mockups] Generate error:', error)
    return res.status(500).json({ ok: false, error: error.message })
  }
})

/**
 * GET /api/realistic-mockups/:generationId/status
 * Check status of mockup generation
 */
router.get('/:generationId/status', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { generationId } = req.params

    const { data: generation, error } = await supabase
      .from('mockup_generations')
      .select('*')
      .eq('id', generationId)
      .eq('user_id', userId)
      .single()

    if (error || !generation) {
      return res.status(404).json({ ok: false, error: 'Generation not found' })
    }

    return res.json({
      ok: true,
      generationId: generation.id,
      status: generation.status,
      mockupUrl: generation.mockup_url,
      // The render runs after /generate has answered, so its failure only ever reaches
      // the customer here, inside a 200. null lets the screen's own line tell them they
      // were refunded.
      errorMessage: await scrubEngineText(req, generation.error_message, null),
      // false on a failed render means its refund failed too: the screen offers it back through /discard.
      refunded: generation.refunded,
      createdAt: generation.created_at
    })

  } catch (error: any) {
    console.error('[realistic-mockups] Get status error:', error)
    return res.status(500).json({ ok: false, error: error.message })
  }
})

/** Where a kept mockup lives. A path that is not in temp has nothing to keep, so it throws. */
function keptMockupPath(tempPath: string): string {
  if (!tempPath?.startsWith('temp/')) throw new Error(`not a temp mockup: ${tempPath}`)
  return tempPath.replace('temp/', 'mockups/')
}

/**
 * Answer a press on Keep for a row that is already kept, adding its gallery entry if it has none.
 * Both a second press and a press whose gallery entry failed to save land here, so the entry takes
 * the generation's own id: the primary key lets only one in.
 */
async function answerKept(res: Response, generation: any): Promise<any> {
  const answer = (mediaId: string) =>
    res.json({
      ok: true,
      mediaId,
      downloadUrl: generation.mockup_url,
      message: 'Mockup accepted and saved to your profile'
    })

  const { data: entry, error: entryError } = await supabase
    .from('user_media')
    .select('id')
    .eq('source_generation_id', generation.id)
    .limit(1)
    .maybeSingle()
  if (entry) return answer(entry.id)

  const { error: mediaError } = entryError ? { error: entryError } : await supabase
    .from('user_media')
    .insert({
      id: generation.id,
      user_id: generation.user_id,
      media_type: 'mockup',
      file_url: generation.mockup_url,
      gcs_path: generation.gcs_path,
      source_generation_id: generation.id,
      metadata: {
        productTemplate: generation.product_template,
        modelDescription: generation.model_description
      }
    })

  // 23505: another press added it first.
  if (mediaError && mediaError.code !== '23505') {
    console.error('[realistic-mockups] Media creation error:', mediaError)
    return res.status(500).json({ ok: false, error: 'Failed to create media record' })
  }
  return answer(generation.id)
}

/**
 * POST /api/realistic-mockups/:generationId/select
 * Accept mockup and move from temp to permanent storage
 *
 * Copy first, then the row, and only then does the temp file go: wherever this stops, the address in
 * the row still opens.
 */
router.post('/:generationId/select', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { generationId } = req.params

    const readGeneration = () => supabase
      .from('mockup_generations')
      .select('*')
      .eq('id', generationId)
      .eq('user_id', userId)
      .single()

    const { data: generation, error: genError } = await readGeneration()

    if (genError || !generation) {
      return res.status(404).json({ ok: false, error: 'Generation not found' })
    }

    if (generation.status === 'selected') return await answerKept(res, generation)

    if (generation.status !== 'completed' || generation.refunded) {
      return res.status(400).json({ ok: false, error: 'Mockup not ready for selection' })
    }

    const tempPath = generation.gcs_path
    let keptPath: string
    try {
      keptPath = keptMockupPath(tempPath)
      await gcsStorage.copyFile(tempPath, keptPath)
    } catch (copyError: any) {
      // Another press may have kept it already and taken the temp file away.
      const { data: now } = await readGeneration()
      if (now?.status === 'selected') return await answerKept(res, now)
      console.error('[realistic-mockups] Failed to copy mockup:', copyError)
      return res.status(500).json({ ok: false, error: 'Failed to move mockup to permanent storage' })
    }

    // A discard can land while the file is copying. One conditional write settles it: either this row
    // is still the customer's to keep, or it was refunded and stays that way.
    const { data: kept, error: keepError } = await supabase
      .from('mockup_generations')
      .update({
        status: 'selected',
        gcs_path: keptPath,
        mockup_url: gcsStorage.getPublicUrl(keptPath)
      })
      .eq('id', generationId)
      .eq('status', 'completed')
      .not('refunded', 'is', true)
      .select()

    if (keepError) {
      // It may have landed, so both files stay.
      console.error('[realistic-mockups] Failed to record kept mockup:', keepError.message)
      return res.status(500).json({ ok: false, error: 'Failed to save mockup, please try again' })
    }

    if (!kept?.length) {
      const { data: now } = await readGeneration()
      if (now?.status === 'selected') return await answerKept(res, now)
      // The copy stays behind on purpose: deleting it could take the picture from a press that kept it.
      return res.status(400).json({ ok: false, error: 'Mockup not ready for selection' })
    }

    await gcsStorage.deleteFile(tempPath).catch((deleteError: any) => {
      console.error('[realistic-mockups] Kept mockup left its temp file behind:', tempPath, deleteError?.message)
    })

    return await answerKept(res, kept[0])
  } catch (error: any) {
    console.error('[realistic-mockups] Select error:', error)
    return res.status(500).json({ ok: false, error: error.message })
  }
})

/**
 * POST /api/realistic-mockups/:generationId/discard
 * Reject mockup, delete from temp storage, and refund ITC
 */
router.post('/:generationId/discard', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const { generationId } = req.params

    // Get generation
    const { data: generation, error: genError } = await supabase
      .from('mockup_generations')
      .select('*')
      .eq('id', generationId)
      .eq('user_id', userId)
      .single()

    if (genError || !generation) {
      return res.status(404).json({ ok: false, error: 'Generation not found' })
    }

    // Check if already refunded or selected
    if (generation.refunded) {
      return res.status(400).json({ ok: false, error: 'Already refunded' })
    }

    if (generation.status === 'selected') {
      return res.status(400).json({ ok: false, error: 'Cannot refund selected mockup' })
    }

    // The job cannot be called back, so refunding now would hand over the finished picture for free.
    if (generation.status === 'generating') {
      return res.status(409).json({ ok: false, error: 'This mockup is still being made. You can discard it once it is ready.' })
    }

    // The claim comes first: two discards at once both pass the checks above, and only one may pay.
    const refund = await refundGeneration(userId!, generationId, {
      description: 'Mockup rejected - refund',
      claim: { status: 'discarded' },
      release: { status: generation.status },
    })
    if (refund.outcome === 'already') {
      return res.status(400).json({ ok: false, error: 'Already refunded' })
    }
    if (refund.outcome === 'failed') {
      return res.status(500).json({ ok: false, error: 'Could not refund this mockup, please try again' })
    }
    const REFUND_AMOUNT = refund.amount
    const newBalance = refund.balanceAfter

    // Delete temp file from GCS. Last, so a refund that failed leaves the mockup still there to keep.
    if (generation.gcs_path) {
      try {
        await gcsStorage.deleteFile(generation.gcs_path)
        console.log(`[realistic-mockups] Deleted temp mockup: ${generation.gcs_path}`)
      } catch (deleteError: any) {
        console.error('[realistic-mockups] Failed to delete temp file:', deleteError)
      }
    }

    return res.json({
      ok: true,
      refunded: true,
      refundAmount: REFUND_AMOUNT,
      newBalance,
      message: 'Mockup rejected and ITC refunded'
    })

  } catch (error: any) {
    console.error('[realistic-mockups] Discard error:', error)
    return res.status(500).json({ ok: false, error: error.message })
  }
})

/**
 * GET /api/realistic-mockups/gallery
 * Get user's mockup gallery
 */
router.get('/gallery', requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub
    const page = parseInt(req.query.page as string) || 1
    const limit = parseInt(req.query.limit as string) || 20
    const mediaType = req.query.type as string // 'mockup', 'design', 'upload', 'all'

    const offset = (page - 1) * limit

    // Build query
    let query = supabase
      .from('user_media')
      .select('*', { count: 'exact' })
      .eq('user_id', userId)

    if (mediaType && mediaType !== 'all') {
      query = query.eq('media_type', mediaType)
    }

    // Apply pagination
    query = query.range(offset, offset + limit - 1).order('created_at', { ascending: false })

    const { data: items, error, count } = await query

    if (error) {
      console.error('[realistic-mockups] Gallery fetch error:', error)
      return res.status(500).json({ ok: false, error: 'Failed to fetch gallery' })
    }

    return res.json({
      ok: true,
      items: items || [],
      pagination: {
        page,
        limit,
        total: count || 0,
        pages: Math.ceil((count || 0) / limit)
      }
    })

  } catch (error: any) {
    console.error('[realistic-mockups] Gallery error:', error)
    return res.status(500).json({ ok: false, error: error.message })
  }
})

/**
 * Async function to generate mockup with ITP Enhance Engine
 */
async function generateMockupAsync(
  generationId: string,
  userId: string,
  designUrl: string,
  modelDescription: any,
  productTemplate: string
): Promise<void> {
  try {
    console.log(`[Mockup ${generationId}] Starting generation with ITP Enhance Engine`)

    // Build prompt for virtual try-on
    const garmentDescription = buildGarmentDescription(modelDescription, productTemplate)

    console.log(`[Mockup ${generationId}] Garment description:`, garmentDescription)

    // Call Replicate ITP Enhance Engine API (Google image editing model) for virtual try-on.
    // 2026-07-26: unpinned from `google/nano-banana:858e567…` and moved to
    // nano-banana-2-lite — same [stock_model, design] composite shape, 12.8%
    // cheaper and ~2x faster on the A/B. Track the model, not a version hash.
    // Lite ignores output_format and returns JPEG; the upload below sniffs bytes.
    const itpEnhanceModel = "google/nano-banana-2-lite" // ITP Enhance Engine
    console.log(`[Mockup ${generationId}] Using ITP Enhance Engine model:`, itpEnhanceModel)

    // Build prompt for ITP Enhance Engine to perform virtual try-on
    const stockModelUrl = await getStockModelUrlWithFallback(modelDescription)
    const prompt = `Professional product photography of a front-facing full body ${modelDescription.gender} model wearing a ${modelDescription.garmentColor} ${garmentDescription}. The model is ${modelDescription.ethnicity} with ${modelDescription.bodyType} body type, facing directly towards the camera in a straight-on front view. Apply the custom graphic design from the reference images seamlessly onto the ${garmentDescription}. Show the complete garment from shoulders to waist with realistic fabric texture, proper lighting, and natural shadows. Front view only, full torso view, not turned to the side, not just a headshot. High quality professional fashion photography.`

    console.log(`[Mockup ${generationId}] Prompt:`, prompt)
    console.log(`[Mockup ${generationId}] Stock model URL:`, stockModelUrl)
    console.log(`[Mockup ${generationId}] Design URL:`, designUrl)

    const output = await replicate.run(
      itpEnhanceModel as any,
      {
        input: {
          prompt: prompt,
          image_input: [stockModelUrl, designUrl],
          output_format: "png",
          aspect_ratio: "3:4"
        }
      }
    )

    // Update prediction ID
    await supabase
      .from('mockup_generations')
      .update({ replicate_prediction_id: String((output as any)?.id || 'unknown') })
      .eq('id', generationId)

    // Handle ITP Enhance Engine output (async iterator or direct response)
    let outputUrl: string | null = null

    if (typeof output === 'string') {
      outputUrl = output
    } else if (Array.isArray(output) && output.length > 0) {
      outputUrl = output[0]
    } else if (output && typeof output === 'object' && Symbol.asyncIterator in output) {
      // Handle async iterator
      console.log(`[Mockup ${generationId}] Processing async iterator output`)
      const outputs: string[] = []
      for await (const item of output as AsyncIterable<any>) {
        if (typeof item === 'string') {
          outputs.push(item)
        } else if (item && typeof item === 'object') {
          // Check if it's a FileOutput object
          if ('url' in item) {
            outputs.push(item.url)
          } else if ('toString' in item) {
            outputs.push(item.toString())
          }
        }
      }
      if (outputs.length > 0) {
        // If first chunk looks like binary data (starts with PNG header bytes), concatenate all chunks
        const firstChunk = outputs[0]
        if (firstChunk && firstChunk.match(/^137,80,78,71/)) {
          console.log(`[Mockup ${generationId}] Detected chunked binary data, concatenating ${outputs.length} chunks...`)
          outputUrl = outputs.join(',')
        } else {
          // It's a URL or single-chunk response
          outputUrl = outputs[0]
        }
      }
    }

    if (!outputUrl || typeof outputUrl !== 'string') {
      throw new Error('No valid output from ITP Enhance Engine')
    }

    console.log(`[Mockup ${generationId}] Generation complete from Replicate:`, outputUrl.substring(0, 100) + '...')

    // Download result or convert binary data to buffer
    let buffer: Buffer

    if (outputUrl.startsWith('http://') || outputUrl.startsWith('https://')) {
      // It's a URL - download it
      console.log(`[Mockup ${generationId}] 🔗 Detected URL output, downloading...`)
      const response = await fetch(outputUrl)
      if (!response.ok) {
        throw new Error(`Failed to download result: ${response.statusText}`)
      }
      buffer = Buffer.from(await response.arrayBuffer())
    } else {
      // It's raw binary data - convert to Buffer
      console.log(`[Mockup ${generationId}] 🔧 Detected binary data, converting to Buffer...`)
      const byteArray = outputUrl.split(',').map(b => parseInt(b.trim()))
      buffer = Buffer.from(byteArray)
      console.log(`[Mockup ${generationId}] 📦 Buffer size:`, buffer.length, 'bytes')
    }

    // Sniff the real bytes — lite returns JPEG from a .png URL (see helper docs).
    const mockupContentType = sniffImageContentType(buffer) || 'image/png'
    const uploadResult = await gcsStorage.uploadFile(buffer, {
      userId,
      folder: 'temp',
      filename: `mockup_${generationId}.${extForImageContentType(mockupContentType)}`,
      contentType: mockupContentType,
      metadata: {
        generationId
      }
    })

    // Update generation record
    await supabase
      .from('mockup_generations')
      .update({
        status: 'completed',
        mockup_url: uploadResult.publicUrl,
        gcs_path: uploadResult.gcsPath
      })
      .eq('id', generationId)

    console.log(`[Mockup ${generationId}] Upload to GCS complete:`, uploadResult.publicUrl)

  } catch (error: any) {
    console.error(`[Mockup ${generationId}] Generation failed:`, error)

    await refundGeneration(userId, generationId, { description: 'Auto-refund due to generation failure' })

    // Update as failed
    await supabase
      .from('mockup_generations')
      .update({
        status: 'failed',
        error_message: error.message
      })
      .eq('id', generationId)
  }
}

/**
 * Build garment description for ITP Enhance Engine
 */
function buildGarmentDescription(modelDescription: any, productTemplate: string): string {
  const { garmentColor, shirtType } = modelDescription

  let garmentType = ''
  if (productTemplate === 'shirts') {
    garmentType = shirtType || 'crew neck t-shirt'
  } else if (productTemplate === 'hoodies') {
    garmentType = 'hoodie'
  } else {
    garmentType = 'tank top'
  }

  // Simple description for the garment
  return `${garmentColor} ${garmentType}`
}

/**
 * Get stock model image URL based on description
 * Falls back to generic models if specific combination not available
 * Validates URLs to ensure they exist before passing to Replicate
 */
async function getStockModelUrlWithFallback(modelDescription: any): Promise<string> {
  const { gender, ethnicity, bodyType } = modelDescription

  // Map to stock photo filename pattern
  const photoKey = `${gender}-${ethnicity}-${bodyType}`.toLowerCase()

  // Primary URL
  const primaryUrl = `https://storage.googleapis.com/imagine-this-printed-media/stock-models/${photoKey}.jpg`

  // Fallback URLs in order of preference
  const fallbackUrls = [
    primaryUrl,
    `https://storage.googleapis.com/imagine-this-printed-media/stock-models/${gender}-caucasian-athletic.jpg`,
    `https://storage.googleapis.com/imagine-this-printed-media/stock-models/${gender}-caucasian-slim.jpg`,
    `https://storage.googleapis.com/imagine-this-printed-media/stock-models/female-caucasian-athletic.jpg`,
    `https://storage.googleapis.com/imagine-this-printed-media/stock-models/male-caucasian-athletic.jpg`
  ]

  console.log('[Stock Model] Trying primary URL:', primaryUrl)
  console.log('[Stock Model] Fallback chain:', fallbackUrls)

  // Check each URL and return first valid one
  for (const url of fallbackUrls) {
    try {
      console.log('[Stock Model] Validating URL:', url)
      const response = await fetch(url, { method: 'HEAD' })
      if (response.ok) {
        console.log('[Stock Model] ✅ Using valid URL:', url)
        return url
      } else {
        console.log('[Stock Model] ❌ URL returned status:', response.status)
      }
    } catch (error) {
      console.log('[Stock Model] ❌ URL check failed:', error)
      // Continue to next fallback
    }
  }

  // If all fail, return primary URL anyway and let Replicate handle the error
  console.log('[Stock Model] ⚠️ No valid URLs found in fallback chain, using primary:', primaryUrl)
  console.log('[Stock Model] 🚧 Stock model may not exist yet - check generate-stock-models script status')
  return primaryUrl
}

type GenerationRefund =
  | { outcome: 'refunded'; amount: number; balanceAfter: number }
  | { outcome: 'already' }
  | { outcome: 'failed' }

/**
 * Give a generation's cost back, once. Setting refunded is the claim: it is one conditional write, so
 * of any number of callers (two discards, a discard and a failing render) exactly one gets the row
 * back and moves money. The price comes from the row, so it cannot drift from what was charged.
 *
 * IS NOT TRUE, not = false: the table is not in the migrations, so its default cannot be checked here,
 * and a NULL would never match. A refund that could not land lets go, so /discard can pay it later: a
 * completed mockup the customer does not want, or a failed render whose own refund did not land.
 */
async function refundGeneration(
  userId: string,
  generationId: string,
  { description, claim = {}, release = {} }: { description: string; claim?: Record<string, unknown>; release?: Record<string, unknown> }
): Promise<GenerationRefund> {
  const { data: claimed, error: claimError } = await supabase
    .from('mockup_generations')
    .update({ refunded: true, ...claim })
    .eq('id', generationId)
    .eq('user_id', userId)
    .not('refunded', 'is', true)
    .neq('status', 'selected')
    .select('generation_cost')

  if (claimError) {
    console.error('[realistic-mockups/refund] claim failed:', claimError.message)
    return { outcome: 'failed' }
  }
  if (!claimed?.length) return { outcome: 'already' }

  const amount = Number(claimed[0].generation_cost)
  const back = await addToWallet(supabase, userId, amount, { site: 'realistic-mockups/refund' })
  if (back.outcome !== 'added') {
    if (!back.maybeLanded) {
      const { error: releaseError } = await supabase
        .from('mockup_generations')
        .update({ refunded: false, ...release })
        .eq('id', generationId)
      if (releaseError) console.error('[realistic-mockups/refund] ⚠️ claim stuck on:', { generationId, reason: releaseError.message })
    }
    return { outcome: 'failed' }
  }

  const { error: wtErr } = await supabase
    .from('wallet_transactions')
    .insert({
      user_id: userId,
      transaction_type: 'mockup_refund',
      amount,
      balance_before: back.balanceBefore,
      balance_after: back.balanceAfter,
      reference_id: generationId,
      reference_type: 'mockup',
      description
    })
  if (wtErr) console.error('[realistic-mockups/refund] wallet_transactions insert failed:', wtErr.message)

  return { outcome: 'refunded', amount, balanceAfter: back.balanceAfter }
}

export default router
