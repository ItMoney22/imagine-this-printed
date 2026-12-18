import { supabase } from '../lib/supabase.js'
import { generateMockup, upscaleImage, getPrediction, probeReplicateCredit, GHOST_MANNEQUIN_SUPPORTED_CATEGORIES, GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES } from '../services/replicate.js'
import { probeOpenAIImageCredit } from '../services/image-flow/providers/openai-image.js'
import { createImageCreditGate, makeOutageAlertSender } from '../services/image-credit-outage.js'
import { creditProviderOf } from '../services/provider-credit.js'
import { sendEmail } from '../utils/email.js'
import { runImageFlowGenerate, runImageFlowMockup, runImageFlowMultiGenerate, type MockupTemplate } from '../services/image-flow/worker-helpers.js'
import { renderPrintTrueMockup, supportsPrintTrue } from '../services/print-true-mockup.js'
import { getGarment, normalizeGarment } from '../shared/catalog-capability.js'
import { verifyWithOneRetry, type MockupCheck } from '../services/mockup-qa.js'
import { uploadImageFromUrl, uploadImageFromBase64, uploadImageFromBuffer } from '../services/google-cloud-storage.js'
import { stampedUrl } from '../services/public-file-url.js'
import { removeBackgroundToBuffer } from '../services/background-removal.js'
import { optimizeForDTF, type DTFOptimizationOptions } from '../services/dtf-optimizer.js'
import { buildConceptPrompt, buildAnglePrompt, getAngleOrder, TOY_MODE_CLAUSE, COLOR4_CLAUSE, type Style3D } from '../services/nano-banana-3d.js'
import { generate3DModel } from '../services/trellis-client.js'
import { generateTripo3D, SIZE_TIERS, type PrintSizeTier } from '../services/tripo3d.js'
import { convertGlbToStl } from '../services/glb-to-stl.js'
import { modelFilePath, storeModelFile, storeModelFileFromUrl } from '../services/model-files.js'
import { addWatermark } from '../services/watermark.js'
import { extractPalette } from '../services/print-palette.js'
import { sweepLowStockBlanks } from '../services/blank-inventory.js'
import { monitorHealthAndOrders } from '../services/order-monitor.js'
import { sweepMissingSeoPacks } from '../services/seo-pack.js'
import { claimOnce } from '../lib/webhook-helpers.js'
import { settleFailedPaidJobs } from '../services/itc-charge-refund.js'
import { retryOwedRoyalties } from '../services/creator-margins.js'
import { addToWallet, takeFromWallet } from '../services/itc-wallet.js'
import sharp from 'sharp'
import Replicate from 'replicate'

// Initialize Replicate client for NanoBanana
const replicate = new Replicate({ auth: process.env.REPLICATE_API_TOKEN })

const POLL_INTERVAL = 5000 // 5 seconds

// Every job type that bills Tripo. The 12-minute sweep skips these and the 30-minute ceiling ends
// them, so both read this one list: the sweep once named only the old type, which put the live one
// back in the queue and paid Tripo twice for one job. The routes queue only the _v2 type today; the
// old one stays because the worker still runs it.
const TRIPO_JOB_TYPES = ['3d_model_tripo', '3d_model_tripo_v2']

// In-flight guard: prevents overlapping processQueuedJobs() invocations. Jobs
// like Tripo3D (2-10 min) or Replicate (up to minutes) routinely outlast the
// 5s POLL_INTERVAL, so without this a slow-running tick and the next tick's
// timer fire concurrently and can both grab the same batch of queued jobs
// (see etsy-jobs-worker.ts's `running` flag for the same pattern).
let processingQueue = false

// Out-of-credit pause (task dbce13a8, services/image-credit-outage.ts). A
// Replicate 402 or an empty OpenAI wallet blocks the job instead of failing it,
// holds every queued job that needs the same provider, sends ONE alert per
// outage, and resumes on its own when the probe finds credit again. Exported
// because processMockupJob / processRemoveBgJob also run inline in the API
// process (Step Flow), and their failure paths go through the same gate.
export const imageCreditGate = createImageCreditGate({
  db: supabase,
  now: () => new Date(),
  sendAlert: makeOutageAlertSender({ db: supabase, sendEmail }),
  probe: (provider) => (provider === 'replicate' ? probeReplicateCredit() : probeOpenAIImageCredit()),
})

// Helper to update job progress message (visible to admin in real-time)
async function updateJobProgress(jobId: string, message: string, step?: number, totalSteps?: number) {
  const progress: any = {
    message,
    updated_at: new Date().toISOString(),
  }
  if (step !== undefined) progress.step = step
  if (totalSteps !== undefined) progress.total_steps = totalSteps

  // First fetch existing output to merge with progress
  const { data: existingJob } = await supabase
    .from('ai_jobs')
    .select('output')
    .eq('id', jobId)
    .single()

  const mergedOutput = { ...(existingJob?.output || {}), ...progress }

  await supabase
    .from('ai_jobs')
    .update({
      output: mergedOutput,
      updated_at: new Date().toISOString(),
    })
    .eq('id', jobId)

  console.log(`[worker] 📝 Progress: ${message}`)
}

export async function processQueuedJobs() {
  if (processingQueue) {
    console.log('[worker] ⏭️ Skipping tick — previous processQueuedJobs() still in flight')
    return
  }
  processingQueue = true
  try {
    // Recover orphaned 'running' jobs: only when they've been stuck >12 min with no
    // updates AND aren't Tripo jobs. Putting one back runs it from the top, and Tripo
    // bills that second run whether or not the first is still going. A Tripo job that
    // really died is the 30-minute ceiling's, below. The list sits in the query, not
    // the JS filter under it: after .limit(20), silent Tripo jobs would fill the batch.
    //
    // Step Flow (2026-09-02, Track B) ALSO pre-claims jobs as 'running' at
    // insert time — see services/step-flow/shots.ts's queueMockupJob/
    // queueModelShot — and renders them inline in the API process via
    // processMockupJob, tagging them with `input.stepKey`. Those rows have no
    // `prediction_id` either, so without this exclusion a slow render (QA
    // retry, cold Replicate model, ...) crossing the 12-min mark would get
    // reset to 'queued' by THIS sweep and then picked up a second time by
    // the production worker's polling loop — a double render racing the
    // inline one still finishing in the API. Selecting `input` and filtering
    // in JS (rather than a `.filter('input->>stepKey', 'is', null)` Postgrest
    // path expression) is the simplest option that doesn't depend on getting
    // JSON-path query syntax exactly right; the stuck-row batch is capped at
    // 20 so the extra column costs nothing.
    const twelveMinAgo = new Date(Date.now() - 12 * 60 * 1000).toISOString()
    const { data: stuckCandidates } = await supabase
      .from('ai_jobs')
      .select('id, type, updated_at, input')
      .eq('status', 'running')
      .is('prediction_id', null)
      .lt('updated_at', twelveMinAgo)
      .not('type', 'in', `(${TRIPO_JOB_TYPES.join(',')})`)
      .limit(20)
    const stuck = (stuckCandidates || []).filter((j: any) => !j.input?.stepKey)
    if (stuck.length > 0) {
      console.log('[worker] 🔁 Resetting', stuck.length, 'stuck running jobs to queued')
      for (const j of stuck) {
        await supabase
          .from('ai_jobs')
          .update({ status: 'queued', updated_at: new Date().toISOString() })
          .eq('id', j.id)
      }
    }

    // Hard 30-min ceiling for 3D Tripo jobs. The 12-min sweep above intentionally
    // skips these because a second run is a second Tripo bill, but a task that dies
    // mid-flight can squat in 'running' indefinitely. Past 30 min, mark FAILED
    // (not requeued) so we don't re-pay for a generation that may still land,
    // and give the customer's ITC back. User can manually retry from the UI.
    // (The fal.ai provider fallback this used to guard against was removed
    //  2026-07-28, Watchtower 5aeeab4f — Tripo is now the only 3D provider.)
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    const { data: hung3d } = await supabase
      .from('ai_jobs')
      .select('id, input')
      .eq('status', 'running')
      .in('type', TRIPO_JOB_TYPES)
      .lt('updated_at', thirtyMinAgo)
      .limit(20)
    if (hung3d && hung3d.length > 0) {
      console.warn('[worker] ⏱️ Failing', hung3d.length, '3D Tripo jobs stuck >30 min')
      for (const j of hung3d) await failHungTripoJob(j, thirtyMinAgo)
    }

    // (Auto-retry sweep removed — was looping on slow 3D generations and
    //  re-paying for each loop. tripo3d.ts now does one bounded, pre-submit-only
    //  retry internally. User can manually retry from the UI if needed.)

    // Credit pause: probe any paused provider that is due, put recovered jobs
    // back in the queue, and learn which providers are still dry. A failure
    // here must not stop the queue — the worst case is one more 402, which the
    // job's own failure path turns into a block.
    try {
      await imageCreditGate.tick()
    } catch (err: any) {
      console.error('[worker] ❌ Credit pause check failed:', err?.message || err)
    }

    // Fetch queued jobs (not started yet)
    const { data: queuedJobs, error: queuedError } = await supabase
      .from('ai_jobs')
      .select('*')
      .eq('status', 'queued')
      .order('created_at', { ascending: true })
      .limit(10)

    if (queuedError) {
      console.error('[worker] ❌ Error fetching queued jobs:', queuedError)
    }

    if (queuedJobs && queuedJobs.length > 0) {
      console.log('[worker] 📋 Processing', queuedJobs.length, 'queued jobs:', queuedJobs.map(j => ({ id: j.id.substring(0, 8), type: j.type, template: j.input?.template })))
      for (const job of queuedJobs) {
        // Paused provider: hold the job instead of spending a call that can
        // only come back 402. Re-checked per job because a job earlier in this
        // same batch may be the one that just found the account empty.
        const dryProvider = imageCreditGate.dryProviderFor(job)
        if (dryProvider) {
          await imageCreditGate.hold(job, dryProvider)
          continue
        }
        try {
          await startJob(job)
        } catch (error: any) {
          if (await imageCreditGate.handleFailure(job, error)) continue
          console.error('[worker] ❌ Error starting job:', job.id, error)
          await supabase
            .from('ai_jobs')
            .update({
              status: 'failed',
              error: error.message,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id)
        }
      }
    }

    // Fetch running jobs (need to poll Replicate)
    const { data: runningJobs, error: runningError } = await supabase
      .from('ai_jobs')
      .select('*')
      .eq('status', 'running')
      .not('prediction_id', 'is', null)
      .order('created_at', { ascending: true })

    if (runningError) {
      console.error('[worker] ❌ Error fetching running jobs:', runningError)
    }

    if (runningJobs && runningJobs.length > 0) {
      console.log('[worker] 🔍 Checking', runningJobs.length, 'running jobs')
      for (const job of runningJobs) {
        try {
          await checkJobStatus(job)
        } catch (error: any) {
          console.error('[worker] ❌ Error checking job:', job.id, error)
        }
      }
    }

    // Last, so a paid image job that failed on this tick gets its ITC back on this tick.
    // A failure here must not stop the queue: the sweep runs again in five seconds.
    try {
      await settleFailedPaidJobs(supabase)
    } catch (err: any) {
      console.error('[worker] ❌ Paid job refund sweep failed:', err?.message || err)
    }
  } catch (error) {
    console.error('[worker] ❌ Worker error:', error)
  } finally {
    processingQueue = false
  }
}

// Helper to get product slug for organized folder structure
async function getProductSlug(productId: string): Promise<string> {
  const { data: product } = await supabase
    .from('products')
    .select('slug, name')
    .eq('id', productId)
    .single()

  // Use slug if available, otherwise create from name or use id
  if (product?.slug) return product.slug
  if (product?.name) {
    return product.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
  }
  return productId.substring(0, 8) // Fallback to short ID
}

// Helper to apply DTF optimization and upload optimized PNG
async function optimizeAndUploadDTF(
  sourceUrl: string,
  productSlug: string,
  options: DTFOptimizationOptions
): Promise<{ publicUrl: string; path: string }> {
  console.log('[worker] 🎨 Applying DTF optimization:', options)

  // Apply DTF optimization
  const optimizedBuffer = await optimizeForDTF(sourceUrl, options)

  // Upload optimized PNG to GCS
  const timestamp = Date.now()
  const styleSlug = options.printStyle === 'clean' ? '' : `-${options.printStyle}`
  const filename = `${productSlug}-dtf-${options.shirtColor}${styleSlug}-${timestamp}.png`
  const gcsPath = `graphics/${productSlug}/dtf-optimized/${filename}`

  console.log('[worker] 📤 Uploading DTF-optimized PNG to GCS:', gcsPath)

  // Upload buffer directly to GCS
  const { publicUrl, path } = await uploadImageFromBuffer(optimizedBuffer, gcsPath, 'image/png')

  console.log('[worker] ✅ DTF-optimized PNG uploaded:', publicUrl)

  return { publicUrl, path }
}

/**
 * Atomically claims a queued ai_jobs row by flipping it to 'running' — but
 * ONLY if it is still 'queued'. A SELECT-then-UPDATE is not a claim: two
 * overlapping processQueuedJobs() ticks (or two worker processes/deploys) can
 * both read status='queued' for the same row and both proceed. The
 * `.eq('status', 'queued')` guard means only ONE caller's UPDATE actually
 * matches the row; claimOnce() (backend/lib/webhook-helpers.ts) reports zero
 * rows back as a lost race.
 *
 * `db` is injected (rather than importing the `supabase` singleton directly)
 * so this can be unit-tested against a fake in-memory client without
 * standing up Supabase — see ai-jobs-worker.claim.test.ts.
 */
export async function claimQueuedJob(
  db: { from: (table: string) => any },
  jobId: string
): Promise<import('../lib/webhook-helpers.js').ClaimOutcome<{ id: string }>> {
  return claimOnce(
    db
      .from('ai_jobs')
      .update({
        status: 'running',
        updated_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .eq('status', 'queued')
      .select('id')
  )
}

/**
 * Renders one 'replicate_mockup' / 'replicate_mockup_v2' job to completion:
 * resolves the source/DTF/nobg art, calls the mockup model (+ QA retry),
 * uploads to GCS, writes the product_assets row (honouring input.mockupRole
 * pinning), and marks the ai_jobs row succeeded/failed.
 *
 * Extracted verbatim from the worker's polling-loop branch (2026-09-02,
 * Step Flow Track B) so it can ALSO be called directly, inline, right after
 * a job is inserted pre-claimed as 'running' (see services/step-flow/shots.ts) —
 * the same fix already applied to design jobs via processImageJobInline in
 * routes/admin/ai-products.ts. `startJob` below now just calls this. Same
 * logs, same DB writes, same error handling as before the extraction —
 * behaviour-preserving; the ONLY caller-visible difference is that this can
 * now be awaited/invoked without going through claimQueuedJob first, so
 * callers that pre-claim their own job row (status already 'running') must
 * do so BEFORE calling this. Importing this module has no side effects —
 * `startWorker()` (bottom of this file) is only ever invoked from
 * backend/worker/index.ts, never at module scope.
 */
export async function processMockupJob(job: any): Promise<void> {
  // Check if source image job exists and its status. Match both the legacy
  // 'replicate_image' and the admin-builder 'replicate_image_v2' types so the
  // mockup actually waits for the design to finish instead of racing ahead.
  const { data: sourceImageJob } = await supabase
    .from('ai_jobs')
    .select('status')
    .eq('product_id', job.product_id)
    .in('type', ['replicate_image', 'replicate_image_v2'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  // If source image job exists but hasn't completed, wait for it
  if (sourceImageJob && sourceImageJob.status !== 'succeeded' && sourceImageJob.status !== 'failed') {
    // Reset to queued, will try again next cycle
    await supabase
      .from('ai_jobs')
      .update({
        status: 'queued',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
    console.log('[worker] ⏳ Source image job still processing (status:', sourceImageJob.status, '), will retry...')
    return
  }

  // If no source image job exists, check if product has a source asset directly
  // This handles manually uploaded products or products from Imagination Station
  if (!sourceImageJob) {
    const { data: sourceAsset } = await supabase
      .from('product_assets')
      .select('url')
      .eq('product_id', job.product_id)
      .eq('kind', 'source')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (!sourceAsset) {
      // Also check for products.images array as fallback
      const { data: product } = await supabase
        .from('products')
        .select('images')
        .eq('id', job.product_id)
        .single()

      if (!product?.images?.length) {
        console.error('[worker] ❌ No source image job and no source asset found for product')
        await supabase
          .from('ai_jobs')
          .update({
            status: 'failed',
            error: 'No source image available for mockup generation',
            updated_at: new Date().toISOString(),
          })
          .eq('id', job.id)
        return
      }
      console.log('[worker] 📸 No source image job, but product has images array - proceeding with mockup')
    } else {
      console.log('[worker] 📸 No source image job, but found source asset - proceeding with mockup')
    }
  }

  // Check if background removal job exists (optional)
  const { data: rembgJob } = await supabase
    .from('ai_jobs')
    .select('status')
    .eq('product_id', job.product_id)
    .eq('type', 'replicate_rembg')
    .single()

  // If background removal job exists and is still running, wait for it
  // BUT if it failed, proceed anyway (we'll use source image for mockup).
  // 'blocked' (paused on provider credit) is still coming, so it waits too —
  // otherwise the mockup would render from the uncut source.
  if (rembgJob && (rembgJob.status === 'queued' || rembgJob.status === 'running' || rembgJob.status === 'blocked')) {
    // Reset to queued, will try again next cycle
    await supabase
      .from('ai_jobs')
      .update({
        status: 'queued',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
    console.log('[worker] ⏳ Background removal job is still processing (status:', rembgJob.status, '), will retry...')
    return
  }

  // If rembg job failed, log it but proceed with mockup using source image
  if (rembgJob && rembgJob.status === 'failed') {
    console.log('[worker] ⚠️ Background removal failed, will use source image for mockup')
  }

  // Priority order: explicit design_url > Selected asset > DTF-optimized >
  // no-background > source
  let garmentImageUrl: string | undefined

  // An explicit artwork URL beats everything. This is how a two-sided
  // product's BACK shot gets the back plate instead of the front design —
  // every other branch below answers "what is this product's design", and a
  // product with a front and a back has two of them.
  if (typeof job.input?.design_url === 'string' && job.input.design_url) {
    garmentImageUrl = job.input.design_url
    console.log('[worker] 🎯 Using explicit design_url for mockup:', garmentImageUrl)
  }

  // If user selected a specific asset, use that one
  if (!garmentImageUrl && job.input?.selected_asset_id) {
    console.log('[worker] 🎯 Using user-selected asset:', job.input.selected_asset_id)

    // Get the selected asset
    const { data: selectedAsset } = await supabase
      .from('product_assets')
      .select('url')
      .eq('id', job.input.selected_asset_id)
      .single()

    if (selectedAsset) {
      garmentImageUrl = selectedAsset.url
      console.log('[worker] ✅ Using selected image for mockup:', garmentImageUrl)
    } else {
      console.error('[worker] ❌ Selected asset not found, falling back to default priority')
    }
  }

  // If no selected asset or not found, fall back to priority order
  if (!garmentImageUrl) {
    // Try DTF-optimized asset first (if DTF optimization was done)
    const { data: dtfAsset } = await supabase
      .from('product_assets')
      .select('url')
      .eq('product_id', job.product_id)
      .eq('kind', 'dtf')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (dtfAsset) {
      garmentImageUrl = dtfAsset.url
      console.log('[worker] 🎨 Using DTF-optimized image for mockup:', garmentImageUrl)
    }
  }

  if (!garmentImageUrl) {
    // Try to get the no-background asset (if background removal was done).
    // Excludes nobg_back (the back-plate cut, ai-products-step-flow.ts's
    // ensureBackArtworkAsset) — a two-sided product now has two nobg rows,
    // and this fallback (no explicit design_url/selected_asset_id given)
    // means "the" front design, not whichever cut happens to be newest.
    // .single() would also throw once a second row exists, which is the
    // more urgent reason this can't stay unfiltered.
    const { data: nobgAsset } = await supabase
      .from('product_assets')
      .select('url')
      .eq('product_id', job.product_id)
      .eq('kind', 'nobg')
      .neq('asset_role', 'nobg_back')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (nobgAsset) {
      garmentImageUrl = nobgAsset.url
      console.log('[worker] 📸 Using no-background image for mockup:', garmentImageUrl)
    }
  }

  if (!garmentImageUrl) {
    // Get the most recent source image (for "Skip to Mockups" workflow)
    const { data: sourceAsset } = await supabase
      .from('product_assets')
      .select('url')
      .eq('product_id', job.product_id)
      .eq('kind', 'source')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    if (sourceAsset) {
      garmentImageUrl = sourceAsset.url
      console.log('[worker] 📸 Using source image for mockup (no optimization):', garmentImageUrl)
    }
  }

  // Final fallback: use products.images array (for manually created products)
  if (!garmentImageUrl) {
    const { data: product } = await supabase
      .from('products')
      .select('images')
      .eq('id', job.product_id)
      .single()

    if (product?.images?.length) {
      garmentImageUrl = product.images[0]
      console.log('[worker] 📸 Using product.images[0] for mockup:', garmentImageUrl)
    } else {
      console.error('[worker] ❌ No source image found anywhere!')
      await supabase
        .from('ai_jobs')
        .update({
          status: 'failed',
          error: 'No source image available for mockup generation',
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
      return
    }
  }

  // If garmentImageUrl is a base64 data URL, upload to GCS first
  // (Gemini and other APIs require HTTP(S) URLs)
  if (garmentImageUrl && garmentImageUrl.startsWith('data:')) {
    console.log('[worker] 📤 Converting base64 image to GCS URL...')
    try {
      const productSlug = await getProductSlug(job.product_id)
      const uploadResult = await uploadImageFromBase64(
        garmentImageUrl,
        `products/${productSlug}/source-${Date.now()}.png`
      )
      console.log('[worker] ✅ Base64 converted to GCS URL:', uploadResult.publicUrl.substring(0, 80) + '...')
      garmentImageUrl = uploadResult.publicUrl

      // Also update the product's images array to use the permanent URL
      const { data: product } = await supabase
        .from('products')
        .select('images')
        .eq('id', job.product_id)
        .single()

      if (product?.images?.length && product.images[0].startsWith('data:')) {
        await supabase
          .from('products')
          .update({ images: [uploadResult.publicUrl, ...product.images.slice(1)] })
          .eq('id', job.product_id)
        console.log('[worker] ✅ Updated product.images with permanent GCS URL')
      }
    } catch (uploadError: any) {
      console.error('[worker] ❌ Failed to upload base64 image:', uploadError.message)
      await supabase
        .from('ai_jobs')
        .update({
          status: 'failed',
          error: `Failed to upload source image: ${uploadError.message}`,
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
      return
    }
  }

  // Store template info in job metadata for organized upload later
  await supabase
    .from('ai_jobs')
    .update({
      input: {
        ...job.input,
        garment_image_url: garmentImageUrl, // Store for reference
      },
    })
    .eq('id', job.id)

  // Get DTF settings from original image generation job. Match BOTH the
  // legacy 'replicate_image' and the admin-builder 'replicate_image_v2' — a
  // stale 'replicate_image'-only filter is why shirt color used to default to
  // black even when the user picked white.
  const { data: imageJob } = await supabase
    .from('ai_jobs')
    .select('input')
    .eq('product_id', job.product_id)
    .in('type', ['replicate_image', 'replicate_image_v2'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  // Authoritative DTF settings live on the product row's metadata (written by
  // every create path, including one-shot/bulk which create no image job at
  // all). job.input carries the route-resolved values forward; the image job
  // is the last structured fallback before hard defaults.
  const { data: mockupProduct } = await supabase
    .from('products')
    .select('metadata')
    .eq('id', job.product_id)
    .single()
  const productMeta = (mockupProduct?.metadata as any) || {}

  // Job-first for the garment color (Step Flow, David 2026-09-01): a
  // `color:<id>` run asks for THIS render in another color, so the job's
  // shirtColor outranks the product's primary. Every pre-existing caller
  // copies metadata.shirt_color into input.shirtColor anyway, so this is
  // behaviour-preserving for them. (Smoke 2026-09-01: metadata-first rendered
  // the "white" variant in black.)
  const shirtColor = job.input?.shirtColor || productMeta.shirt_color || imageJob?.input?.shirtColor || 'black'
  const productType = productMeta.product_type || job.input?.productType || imageJob?.input?.productType || 'tshirt'
  // Placement is the ONE setting where THIS JOB outranks the product default.
  // The product's print_placement describes what the product IS; a mockup job
  // that names a placement is asking for a specific RENDER of it — that is how
  // the pocket-scale shot is requested for a front-center product.
  //
  // Metadata-first here silently discarded that: the pocket job rendered at
  // front scale, was therefore tagged mockup_flat_lay, and DELETED the real
  // front flat_lay via the replace-by-role write. Caught on a live build
  // 2026-08-09 — the job was created, ran, cost a render, and left no trace.
  //
  // Safe for every other job: baseInput.printPlacement is itself derived from
  // productMeta.print_placement at fan-out, so the two agree unless a job
  // deliberately overrode it.
  const printPlacement = job.input?.printPlacement || productMeta.print_placement || imageJob?.input?.printPlacement || 'front-center'
  // Physical print width in inches — feeds the explicit scale language in
  // the mockup prompt and the QA coverage gate. Job-first for the same
  // reason as placement above.
  const printSizeInches = Number(job.input?.printSizeInches) || Number(productMeta.print_size_inches) || 11
  const productCategory = job.input?.product_type || 'shirts'

  console.log('[worker] 🎨 MOCKUP COLOR RESOLVE:', JSON.stringify({
    template: job.input?.template,
    product_id: job.product_id,
    resolved_shirtColor: shirtColor,
    meta_shirt_color: productMeta.shirt_color ?? null,
    job_input_shirtColor: job.input?.shirtColor ?? null,
    imageJob_shirtColor: imageJob?.input?.shirtColor ?? null,
  }))

  // Get template type - determines which mockup style to generate
  const template = job.input?.template || 'flat_lay'
  const templateName = template === 'mr_imagine' ? 'Mr. Imagine mascot' :
                       template === 'flat_lay' ? 'professional flat lay' :
                       template === 'ghost_mannequin' ? 'ghost mannequin' :
                       template === 'metal_shelf' ? 'metal print shelf scene' :
                       template === 'metal_wall' ? 'metal print wall scene' : template

  await updateJobProgress(job.id, `🎭 Generating ${templateName} mockup with Replicate AI...`, 1, 3)
  console.log('[worker] 🎭 Starting Replicate mockup generation for template:', template)

  let mockupImageUrl: string | undefined
  // Placeholder only — overwritten below by the model the pipeline actually
  // used (mockupResult.modelId). Kept in sync with image-flow's mockup default.
  let mockupModelId: string = 'google/nano-banana-2-lite'
  // Declared out here (not inside the try) because the QA retry below needs
  // the same character base to re-render mr_imagine with.
  let characterImageUrl: string | undefined

  try {
    // Template routing (see worker-helpers.runImageFlowMockup):
    //   - mr_imagine        → single call to google/nano-banana-2-lite with [character, design]
    //   - flat_lay          → 2-step: google/imagen-4-fast (empty garment) → google/nano-banana-2-lite (composite)
    //   - ghost_mannequin   → 2-step: google/imagen-4-fast (empty garment) → google/nano-banana-2-lite (composite)
    // The 2-step path exists specifically to defeat Money's recurring
    // "all three mockups come back as Mr. Imagine" bug — gpt-image-2 used
    // to handle both halves and kept hallucinating the mascot.
    //
    // DEFAULT (2026-08-16): a single black-forest-labs/flux-2-pro call
    // collapses flat_lay + ghost_mannequin into ONE call that takes the
    // design (and optionally a blank-garment photo) as reference images —
    // ~$0.03/mockup vs ~$0.054, one round-trip instead of two. It falls
    // back to the 2-step chain on any error, so a refusal costs latency,
    // never a failed job. It stayed opt-in until a 40-job real-batch grade
    // (Watchtower task 6456344b) showed 0 wearer/mascot hallucinations and
    // 0 E005 refusals — see docs/FLUX2_SINGLE_CALL_GRADING_REPORT.md.
    // Set MOCKUP_FLUX2_SINGLE_CALL=false on the worker to force the old
    // chain. mockupResult.modelId records which path actually produced the
    // image, so product_assets.metadata.model_id is the audit trail.
    if (template === 'mr_imagine') {
      const siteUrl = process.env.FRONTEND_URL || process.env.APP_ORIGIN || 'https://imaginethisprinted.com'
      const side = printPlacement === 'back-only' ? 'back' : 'front'
      const colorKey = shirtColor === 'grey' ? 'gray' : shirtColor
      // Path mirrors the legacy MR_IMAGINE_MOCKUPS map in services/replicate.ts.
      const path = `/mr-imagine/mockups/mr-imagine-${productType}-${colorKey}-${side}.png`
      characterImageUrl = `${siteUrl}${path}`
      console.log('[worker] 🎭 mr_imagine character asset (colorKey=' + colorKey + '):', characterImageUrl)
    }

    console.log('[worker] 🎭 Generating', template, 'via image-flow (Imagen 4 Fast + Nano Banana 2 Lite for flat_lay/ghost_mannequin, Nano Banana 2 Lite for mr_imagine)')
    await updateJobProgress(job.id, `🎭 Generating ${templateName} mockup...`, 1, 3)

    // PRINT-TRUE ON REQUEST ONLY. Generating the garment EMPTY with Flare and
    // compositing the real print is the higher-fidelity path (nothing redraws
    // the artwork), but it is an OpenAI image at 'high' — roughly $0.17 a card
    // against ~$0.03 for the flux render, on the product, the hanger and EVERY
    // colour. It used to run first on every garment mockup.
    //
    // David 2026-09-11, twice, the second time after the bill: "i said the
    // mockups on flux 2 pro are okay ... this way that you are doing things is
    // costing me so much money". So flux is the default and Flare is the
    // button ("Retry with Flare"), which is exactly what he asked for.
    //
    // When it IS asked for, a failure surfaces as a failure — see the throws
    // below. Best-effort is right for a default and useless as an answer to
    // "do it with Flare".
    const forcedPrintTrue = job.input?.engine === 'print-true'
    if (forcedPrintTrue && !supportsPrintTrue(template)) {
      throw new Error(`Flare can't render the "${template}" shot — it only re-renders a plain garment`)
    }
    if (forcedPrintTrue && supportsPrintTrue(template) && garmentImageUrl) {
      const garmentId = normalizeGarment(productType) ?? 'tshirt'
      const colorLabel = String(shirtColor || 'black').toLowerCase()
      try {
        const res = await fetch(garmentImageUrl)
        if (!res.ok) throw new Error(`design fetch ${res.status}`)
        const printTrue = await renderPrintTrueMockup({
          design: Buffer.from(await res.arrayBuffer()),
          garmentNoun: getGarment(garmentId)?.noun ?? 'crew neck t-shirt',
          colorLabel,
          template,
          garment: garmentId,
        })
        if (printTrue) {
          const up = await uploadImageFromBuffer(
            printTrue.buffer,
            `mockups/print-true-${job.product_id}-${template}-${Date.now()}.png`,
            'image/png'
          )
          mockupImageUrl = up.publicUrl
          mockupModelId = printTrue.modelId
          console.log('[worker] ✅', template, 'PRINT-TRUE via', printTrue.modelId, ':', mockupImageUrl.substring(0, 80) + '...')
        }
      } catch (err: any) {
        // An empty wallet is not a Flare failure — keep it typed so the job pauses.
        if (creditProviderOf(err)) throw err
        if (forcedPrintTrue) throw new Error(`Flare couldn't render this shot: ${err?.message || err}`)
        console.warn('[worker] print-true mockup failed, using the generative render:', err?.message || err)
      }
    }

    if (!mockupImageUrl && forcedPrintTrue) {
      // renderPrintTrueMockup returns null (rather than throwing) when it
      // declines the job — an unusable design cutout, most often. Same rule:
      // say so instead of handing back a flux render the admin did not ask for.
      throw new Error("Flare couldn't render this shot — the print file wasn't usable as a cutout")
    }

    if (!mockupImageUrl) {
    const mockupResult = await runImageFlowMockup({
      template: template as MockupTemplate,
      designImageUrl: garmentImageUrl!,
      productType: productType as 'tshirt' | 'hoodie' | 'tank',
      shirtColor: shirtColor as 'black' | 'white' | 'gray' | 'grey',
      characterImageUrl,
      printPlacement: printPlacement as any,
      printSizeInches,
      // Metal templates: physical panel size for the scale anchors. Job-first
      // (2026-09-02, Track B metal prints lane) — mirrors the shirtColor
      // resolution above: the Step Flow Sizes step can queue MULTIPLE
      // scene:<size> shots for the SAME product (a 4x6 desk scene + an 8x10
      // wall scene in the same batch), so THIS job's requested size must win
      // over the product's canonical metadata.metal_size (which the sizes
      // route sets to the LARGEST selected size) — otherwise every scene
      // would render at the same (largest) scale.
      metalSize: (job.input?.metalSize || productMeta.metal_size) as any,
    })

    mockupImageUrl = mockupResult.url
    mockupModelId = mockupResult.modelId
    console.log('[worker] ✅', template, 'generated via', mockupResult.modelId, ':', mockupImageUrl.substring(0, 80) + '...')
    }
  } catch (mockupError: any) {
    // Out of credit: blocked (not failed), queue paused, one alert — see imageCreditGate.
    if (await imageCreditGate.handleFailure(job, mockupError)) return
    console.error('[worker] ❌ Mockup generation failed:', mockupError.message)
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: mockupError.message || 'Mockup generation failed',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
    return
  }

  console.log('[worker] ✅ Replicate mockup generated successfully')

  // QA — David 2026-08-09: the shirt must be true to the design, and the
  // print must not cover the whole shirt unless that was asked for. Compares
  // the render against the source art and buys ONE corrective re-render.
  //
  // A shot that fails twice is KEPT and flagged, never discarded: a flagged
  // mockup an admin can look at beats a product with no mockup at all. QA
  // being unavailable is likewise a pass — see services/mockup-qa.ts.
  let mockupCheck: MockupCheck = { ok: true }
  if (garmentImageUrl) {
    await updateJobProgress(job.id, `🔍 Checking the ${templateName} against the design...`, 2, 4)
    const verified = await verifyWithOneRetry(
      garmentImageUrl,
      mockupImageUrl,
      printPlacement,
      async (reason) => {
        console.warn(`[worker] 🔁 re-rendering ${template} mockup — QA said: ${reason}`)
        await updateJobProgress(job.id, `🔁 Mockup came back wrong (${reason}) — re-rendering...`, 2, 4)
        try {
          const retry = await runImageFlowMockup({
            template: template as MockupTemplate,
            designImageUrl: garmentImageUrl!,
            productType: productType as 'tshirt' | 'hoodie' | 'tank',
            shirtColor: shirtColor as 'black' | 'white' | 'gray' | 'grey',
            characterImageUrl,
            printPlacement: printPlacement as any,
            printSizeInches,
            // Job-first — see the comment on the primary call above.
            metalSize: (job.input?.metalSize || productMeta.metal_size) as any,
            // Tell the model what to fix rather than re-rolling blind.
            retryNote: reason,
          } as any)
          return retry.url || null
        } catch (e: any) {
          // A failed retry must not fail the job — we still have shot one.
          console.error('[worker] ❌ mockup re-render failed:', e?.message)
          return null
        }
      },
      `${template} (${job.product_id})`,
      printSizeInches
    )
    mockupImageUrl = verified.url
    mockupCheck = verified.check
    if (!mockupCheck.ok) {
      console.warn(`[worker] ⚠️ ${template} mockup landing FLAGGED (${mockupCheck.failed}): ${mockupCheck.reason}`)
    }
  }

  await updateJobProgress(job.id, `📤 Uploading ${templateName} mockup to cloud storage...`, 3, 4)

  // Upload the mockup image to GCS (from Replicate URL)
  const productSlug = await getProductSlug(job.product_id)
  const timestamp = Date.now()
  const filename = `${productSlug}-${template}-${timestamp}.png`
  const gcsPath = `mockups/${productSlug}/${template}/${filename}`

  console.log('[worker] 📤 Uploading mockup to GCS:', gcsPath)

  const { publicUrl, path } = await uploadImageFromUrl(mockupImageUrl, gcsPath)

  console.log('[worker] ✅ Mockup uploaded to GCS:', publicUrl)

  // Determine asset_role and display_order based on template
  // Ghost mannequin is PRIMARY (display first), then flat_lay, mr_imagine
  // Order: ghost_mannequin(1) PRIMARY -> flat_lay(2) -> mr_imagine(3) -> pocket(4)
  //
  // A pocket shot is the SAME template rendered at a smaller print scale, so
  // it must NOT inherit the template's role: the delete-by-role below would
  // make the pocket shot evict the front shot (and then the next front run
  // evict the pocket), leaving one survivor forever. Placement is part of the
  // identity of a mockup, not just its prompt.
  const isPocketShot = printPlacement === 'left-pocket'
  // A fan-out can pin the role explicitly (input.mockupRole) — that is how
  // the two-sided product's back view lands as mockup_back instead of
  // fighting the front flat lay for the mockup_flat_lay slot.
  const explicitRole = typeof job.input?.mockupRole === 'string' && job.input.mockupRole.startsWith('mockup_')
    ? job.input.mockupRole
    : null
  const assetRole = explicitRole ??
                    (isPocketShot ? 'mockup_pocket' :
                    template === 'flat_lay' ? 'mockup_flat_lay' :
                    template === 'mr_imagine' ? 'mockup_mr_imagine' :
                    template === 'ghost_mannequin' ? 'mockup_ghost_mannequin' :
                    'mockup_flat_lay')
  const displayOrder = assetRole === 'mockup_back' ? 4 :
                       isPocketShot ? 4 :
                       template === 'ghost_mannequin' ? 1 :
                       template === 'flat_lay' ? 2 :
                       template === 'mr_imagine' ? 3 :
                       2
  // Never let a pocket render (or an explicitly-roled extra view like the
  // back shot) become the hero image — the hero stays the front ghost.
  const isPrimary = !isPocketShot && !explicitRole && template === 'ghost_mannequin'

  // If this is the primary image (ghost mannequin), unset any existing primary images first
  if (isPrimary) {
    console.log('[worker] 🌟 Ghost mannequin mockup will be set as PRIMARY image')
    await supabase
      .from('product_assets')
      .update({ is_primary: false })
      .eq('product_id', job.product_id)
      .eq('is_primary', true)
  }

  // One asset per mockup role, ever — replace any prior asset for this role
  // (kills the "duplicate Mr. Imagine mockups" accumulation when mockups re-run).
  await supabase
    .from('product_assets')
    .delete()
    .eq('product_id', job.product_id)
    .eq('asset_role', assetRole)

  // Save to product_assets — record the model that actually produced the
  // final image (mockupResult.modelId), not a hardcoded value. The
  // 2-step pipeline returns the composite model (google/nano-banana-2-lite)
  // for flat_lay/ghost_mannequin; mr_imagine also returns it.
  const { error: assetError } = await supabase
    .from('product_assets')
    .insert({
      product_id: job.product_id,
      kind: 'mockup',
      path: path,
      url: publicUrl,
      width: 1024,
      height: 1024,
      asset_role: assetRole,
      is_primary: isPrimary,
      display_order: displayOrder,
      metadata: {
        template: template,
        generated_with: 'image-flow',
        model_id: mockupModelId,
        generated_at: new Date().toISOString(),
        printPlacement,
        // QA verdict rides WITH the asset so a flagged mockup stays
        // identifiable after the job row is gone. qa_ok:false means it
        // failed twice and a human should look at it.
        qa_ok: mockupCheck.ok,
        ...(mockupCheck.ok ? {} : { qa_failed: mockupCheck.failed, qa_reason: mockupCheck.reason }),
        ...(mockupCheck.retried ? { qa_retried: true } : {}),
      },
    })

  if (assetError) {
    console.error('[worker] ❌ Error saving mockup asset:', assetError)
    throw assetError
  }

  // Update job as succeeded
  await supabase
    .from('ai_jobs')
    .update({
      status: 'succeeded',
      output: { url: publicUrl, gcs_path: path },
      updated_at: new Date().toISOString(),
    })
    .eq('id', job.id)

  console.log('[worker] ✅ Mockup job completed:', job.id, publicUrl)
}

/**
 * Renders one 'replicate_rembg' job to completion: resolves the selected
 * (or most recent source) asset, strips the background via Replicate's
 * 851-labs model, uploads the transparent PNG to GCS, and writes the
 * product_assets row (kind:'nobg'). Marks the ai_jobs row
 * succeeded/failed exactly as before.
 *
 * Extracted verbatim from the worker's polling-loop branch (2026-09-02,
 * Step Flow scope addition) so POST /:id/step/select-design
 * (routes/admin/ai-products-step-flow.ts) can call it directly, inline,
 * right after inserting the job pre-claimed as 'running' — same fix as
 * processMockupJob above and processImageJobInline in
 * routes/admin/ai-products.ts. `startJob` below now just calls this.
 * Job type stays 'replicate_rembg' — the frontend filters on it.
 */
export async function processRemoveBgJob(job: any): Promise<void> {
  // Remove background from source image
  await updateJobProgress(job.id, '🔍 Locating selected design image...', 1, 3)
  // If user selected a specific asset, use that one; otherwise get the most
  // recent source image. `asset_role` rides along so the cut this produces
  // can be tagged back → nobg_back instead of every nobg row looking the
  // same (see the insert below and ai-products-step-flow.ts's
  // ensureBackArtworkAsset, which is what queues a back-artwork job).
  let sourceAsset: { url: string; asset_role?: string | null } | null = null

  if (job.input?.selected_asset_id) {
    console.log('[worker] 🎯 Using user-selected asset for background removal:', job.input.selected_asset_id)

    const { data: selectedAsset } = await supabase
      .from('product_assets')
      .select('url, asset_role')
      .eq('id', job.input.selected_asset_id)
      .single()

    if (selectedAsset) {
      sourceAsset = selectedAsset
      console.log('[worker] ✅ Found selected asset:', selectedAsset.url)
    } else {
      console.warn('[worker] ⚠️ Selected asset not found, falling back to most recent source')
    }
  }

  // Fallback: get the most recent source image. Excludes the back plate
  // (design_back) — a caller that didn't say which asset it wanted almost
  // always means "the" (front) design, and letting a newer back upload win
  // here would silently cut the wrong side.
  if (!sourceAsset) {
    const { data: fallbackAsset } = await supabase
      .from('product_assets')
      .select('url, asset_role')
      .eq('product_id', job.product_id)
      .eq('kind', 'source')
      .neq('asset_role', 'design_back')
      .order('created_at', { ascending: false })
      .limit(1)
      .single()

    sourceAsset = fallbackAsset
  }

  if (!sourceAsset) {
    console.error('[worker] ❌ Source image not found for background removal!')
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: 'Source image asset not found',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
    return
  }

  try {
    // Which tool strips the background is decided in one place for the whole
    // site (services/background-removal.ts): a colour key for our solid
    // shirt-colour fields, AI segmentation only for photographic sources.
    // Getting this wrong is what deleted the cherry-blossom branch.
    await updateJobProgress(job.id, '✂️ Removing background...', 2, 3)

    // Generate organized path for GCS
    const productSlug = await getProductSlug(job.product_id)
    const timestamp = Date.now()
    const filename = `${productSlug}-transparent-${timestamp}.png`
    const gcsPath = `graphics/${productSlug}/transparent/${filename}`

    const removal = await removeBackgroundToBuffer(sourceAsset.url, 'worker/rembg')
    const dims = await sharp(removal.buffer).metadata()
    await updateJobProgress(job.id, '📤 Uploading transparent PNG to cloud storage...', 3, 3)
    const { publicUrl, path } = await uploadImageFromBuffer(removal.buffer, gcsPath, 'image/png')

    console.log('[worker] ✅ No-background image uploaded to GCS:', publicUrl)

    // The cut of a back-plate source (asset_role:'design_back', see
    // ensureBackArtworkAsset in ai-products-step-flow.ts) gets its own
    // 'nobg_back' role instead of the usual 'auxiliary' — every "the nobg
    // asset for this product" query elsewhere assumes exactly one row per
    // product, and a second indistinguishable 'auxiliary' row would make
    // those queries throw (.single()) or silently pick either side.
    const isBackCut = sourceAsset.asset_role === 'design_back'

    // Save to product_assets
    const { error: assetError } = await supabase
      .from('product_assets')
      .insert({
        product_id: job.product_id,
        kind: 'nobg',
        path: path,
        url: publicUrl,
        width: dims.width ?? 1024,
        height: dims.height ?? 1024,
        // Which tool actually cut this file. The colour key is the right one
        // for our solid fields; AI segmentation is a FALLBACK that silently
        // deletes artwork detached from the main subject, and until this was
        // recorded there was no way to tell after the fact which one ran on a
        // given design - the Beam Me Up cut looked wrong and could not be
        // traced. Anything that reads 'ai-segmentation' on a solid-field
        // design is a bug worth chasing, not a normal result.
        metadata: {
          bg_removal_method: removal.method,
          bg_removal_field: removal.background,
          side: isBackCut ? 'back' : 'front',
        },
        asset_role: isBackCut ? 'nobg_back' : 'auxiliary',
        is_primary: false,
        display_order: 99,
      })

    if (assetError) {
      console.error('[worker] ❌ Error saving asset:', assetError)
      throw assetError
    }

    // Update job as succeeded
    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: { url: publicUrl, gcs_path: path },
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

    console.log('[worker] ✅ Background removal completed:', job.id, publicUrl)
  } catch (error: any) {
    if (await imageCreditGate.handleFailure(job, error)) return
    console.error('[worker] ❌ Background removal failed:', error.message)
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: error.message,
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
  }
}

async function startJob(job: any) {
  console.log('[worker] 🔄 Starting job:', job.id, job.type)

  const claim = await claimQueuedJob(supabase, job.id)

  if (claim.error) {
    console.error('[worker] ❌ Claim query failed for job:', job.id, claim.error)
    throw claim.error
  }

  if (!claim.claimed) {
    console.warn('[worker] ⚠️ Lost claim race for job', job.id, '— already claimed by another process/tick, skipping to avoid duplicate paid generation')
    return
  }

  if (job.type === 'replicate_image' || job.type === 'replicate_image_v2') {
    const promptInput = job.input?.prompt
    if (!promptInput) {
      throw new Error('replicate_image job missing input.prompt')
    }

    const productSlug = await getProductSlug(job.product_id)
    const isMulti = job.input?.multiModel === true

    if (isMulti) {
      // Fan out to all admin models in parallel; user picks the best in the wizard.
      // gpt-image-2 is reserved for editing (slower / pricier).
      console.log('[worker] 🆕 NEW MULTI-MODEL FAN-OUT — job:', job.id)
      await updateJobProgress(job.id, '🎨 Generating with 4 models in parallel (Recraft V4, Grok Imagine, Imagen 4 Ultra, Wan 2.7 Pro)...', 1, 3)

      // Look up product category so DTF-aware prompt wrapping can kick in for garments.
      const { data: productRow } = await supabase
        .from('products')
        .select('category')
        .eq('id', job.product_id)
        .single()

      const results = await runImageFlowMultiGenerate({
        prompt: promptInput,
        // A pinned roster (the house gpt-image-2 takes) rides in on the job;
        // absent it, pickFanOutModels keeps the creator multi-vendor behavior.
        modelIds: (job.input?.modelIds as string[] | undefined) ?? undefined,
        category: productRow?.category ?? job.input?.category,
        shirtColor: job.input?.shirtColor,
        printStyle: job.input?.printStyle,
      })

      const succeeded = results.filter(r => r.status === 'succeeded' && r.url)
      console.log('[worker] 🎨 Multi-model results:', results.map(r => `${r.modelLabel}=${r.status}`).join(', '))

      if (succeeded.length === 0) {
        const errs = results.map(r => `${r.modelLabel}: ${r.error}`).join('; ')
        throw new Error(`All 4 models failed: ${errs}`)
      }

      await updateJobProgress(job.id, `📤 Uploading ${succeeded.length} variants to cloud storage...`, 2, 3)

      // Upload each successful variant + insert asset row
      for (const r of succeeded) {
        try {
          const ts = Date.now()
          const safeModel = r.modelId.replace(/[^a-z0-9]+/gi, '-').toLowerCase()
          const filename = `${productSlug}-${safeModel}-${ts}.png`
          const gcsPath = `graphics/${productSlug}/original/${filename}`
          const { publicUrl, path: storagePath } = await uploadImageFromUrl(r.url!, gcsPath)

          await supabase.from('product_assets').insert({
            product_id: job.product_id,
            kind: 'source',
            path: storagePath,
            url: publicUrl,
            width: 1024,
            height: 1024,
            asset_role: 'design',
            is_primary: false,
            display_order: 99,
            metadata: {
              // The model that actually answered. `openai/gpt-image-2` is a
              // chain (2.5-flare -> 2 -> 1), so recording the key told the
              // Step Flow "gpt-image-2" no matter which model drew the design.
              model_id: r.resolvedModelId ?? r.modelId,
              model_name: r.modelLabel,
              model_key: r.modelId,
              provider: 'replicate',
              original_prompt: promptInput,
              multi_model: true,
              generated_at: new Date().toISOString(),
            },
          })
          console.log('[worker] ✅ Saved variant:', r.modelLabel, publicUrl)
        } catch (e: any) {
          console.error('[worker] ❌ Failed to save variant', r.modelLabel, e.message)
        }
      }

      await updateJobProgress(job.id, `✅ ${succeeded.length}/${results.length} variants ready — pick your favorite`, 3, 3)
      await supabase
        .from('ai_jobs')
        .update({
          status: 'succeeded',
          output: {
            multiModel: true,
            results: results.map(r => ({
              modelId: r.modelId,
              modelLabel: r.modelLabel,
              status: r.status,
              error: r.error ?? null,
            })),
          },
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)

      console.log('[worker] ✅ Multi-model generation completed:', job.id, succeeded.length, '/', results.length)
    } else {
      // Single-model path (default for non-admin callers).
      await updateJobProgress(job.id, '🎨 Generating design with GPT Image 2...', 1, 3)

      const { url: temporaryUrl, modelId: usedModelId } = await runImageFlowGenerate({
        prompt: promptInput,
        modelId: job.input?.modelId,
      })

      const ts = Date.now()
      const filename = `${productSlug}-${ts}.png`
      const gcsPath = `graphics/${productSlug}/original/${filename}`

      await updateJobProgress(job.id, '📤 Uploading design to cloud storage...', 2, 3)
      const { publicUrl, path: storagePath } = await uploadImageFromUrl(temporaryUrl, gcsPath)

      const { error: assetError } = await supabase.from('product_assets').insert({
        product_id: job.product_id,
        kind: 'source',
        path: storagePath,
        url: publicUrl,
        width: 1024,
        height: 1024,
        asset_role: 'design',
        is_primary: false,
        display_order: 99,
        metadata: {
          model_id: usedModelId,
          provider: 'replicate',
          original_prompt: promptInput,
          generated_at: new Date().toISOString(),
        },
      })

      if (assetError) {
        console.error('[worker] ❌ Error saving design asset:', assetError)
        throw assetError
      }

      // Apply DTF optimization if DTF parameters are present
      if (job.input?.shirtColor || job.input?.printStyle) {
        try {
          const dtfOptions: DTFOptimizationOptions = {
            shirtColor: job.input.shirtColor || 'black',
            printStyle: job.input.printStyle || 'clean',
          }
          const { publicUrl: dtfUrl, path: dtfPath } = await optimizeAndUploadDTF(
            publicUrl,
            productSlug,
            dtfOptions
          )
          await supabase.from('product_assets').insert({
            product_id: job.product_id,
            kind: 'dtf',
            path: dtfPath,
            url: dtfUrl,
            width: 1024,
            height: 1024,
            asset_role: 'design',
            is_primary: false,
            display_order: 99,
            metadata: {
              model_id: usedModelId,
              shirt_color: dtfOptions.shirtColor,
              print_style: dtfOptions.printStyle,
              optimized_at: new Date().toISOString(),
            },
          })
          console.log('[worker] ✅ DTF-optimized asset saved:', dtfUrl)
        } catch (dtfError: any) {
          console.error('[worker] ❌ DTF optimization failed:', dtfError.message)
        }
      }

      await updateJobProgress(job.id, '✅ Design generated', 3, 3)
      await supabase
        .from('ai_jobs')
        .update({
          status: 'succeeded',
          output: { url: publicUrl, gcs_path: storagePath, model_id: usedModelId },
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)

      console.log('[worker] ✅ Design generation completed:', job.id, publicUrl)
    }
  } else if (job.type === 'replicate_rembg') {
    await processRemoveBgJob(job)
  } else if (job.type === 'replicate_mockup' || job.type === 'replicate_mockup_v2') {
    await processMockupJob(job)
  } else if (job.type === 'ghost_mannequin') {
    // Generate ghost mannequin mockup using ITP Enhance Engine
    await updateJobProgress(job.id, '👻 Starting ghost mannequin mockup generation...', 1, 4)
    console.log('[worker] 👻 Starting ghost mannequin generation for product:', job.product_id)

    // Check if product type supports ghost mannequin
    const productType = job.input?.productType || 'tshirt'
    const productCategory = job.input?.product_type || 'shirts'

    if (!GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES.includes(productType) &&
        !GHOST_MANNEQUIN_SUPPORTED_CATEGORIES.includes(productCategory)) {
      console.log('[worker] ⏭️ Skipping ghost mannequin - unsupported product type:', productType, productCategory)
      await supabase
        .from('ai_jobs')
        .update({
          status: 'skipped',
          error: `Ghost mannequin not supported for product type: ${productType}`,
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
      return
    }

    // Get the design image (same priority as regular mockups)
    let designImageUrl: string | undefined

    // If user selected a specific asset, use that one
    if (job.input?.selected_asset_id) {
      const { data: selectedAsset } = await supabase
        .from('product_assets')
        .select('url')
        .eq('id', job.input.selected_asset_id)
        .single()

      if (selectedAsset) {
        designImageUrl = selectedAsset.url
        console.log('[worker] 👻 Using selected image for ghost mannequin:', designImageUrl)
      }
    }

    // Fallback priority: DTF > nobg > source
    if (!designImageUrl) {
      const { data: dtfAsset } = await supabase
        .from('product_assets')
        .select('url')
        .eq('product_id', job.product_id)
        .eq('kind', 'dtf')
        .order('created_at', { ascending: false })
        .limit(1)
        .single()

      if (dtfAsset) {
        designImageUrl = dtfAsset.url
        console.log('[worker] 👻 Using DTF image for ghost mannequin:', designImageUrl)
      }
    }

    if (!designImageUrl) {
      // Excludes nobg_back — see the identical fallback in processMockupJob
      // above for why an unfiltered .single() breaks once a two-sided
      // product has both a front and a back cut.
      const { data: nobgAsset } = await supabase
        .from('product_assets')
        .select('url')
        .eq('product_id', job.product_id)
        .eq('kind', 'nobg')
        .neq('asset_role', 'nobg_back')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (nobgAsset) {
        designImageUrl = nobgAsset.url
        console.log('[worker] 👻 Using no-background image for ghost mannequin:', designImageUrl)
      }
    }

    if (!designImageUrl) {
      const { data: sourceAsset } = await supabase
        .from('product_assets')
        .select('url')
        .eq('product_id', job.product_id)
        .eq('kind', 'source')
        .order('created_at', { ascending: false })
        .limit(1)
        .single()

      if (!sourceAsset) {
        console.error('[worker] ❌ No source image found for ghost mannequin!')
        await supabase
          .from('ai_jobs')
          .update({
            status: 'failed',
            error: 'Source image asset not found',
            updated_at: new Date().toISOString(),
          })
          .eq('id', job.id)
        return
      }

      designImageUrl = sourceAsset.url
      console.log('[worker] 👻 Using source image for ghost mannequin:', designImageUrl)
    }

    // Generate ghost mannequin via image-flow (gpt-image-2)
    const shirtColor = job.input?.shirtColor || 'black'
    await updateJobProgress(job.id, '🎨 Rendering invisible mannequin effect with GPT Image 2...', 2, 4)

    try {
      const result = await runImageFlowMockup({
        template: 'ghost_mannequin',
        designImageUrl: designImageUrl!, // Safe: we would have returned early if not set
        productType: productType as 'tshirt' | 'hoodie' | 'tank',
        shirtColor: shirtColor as 'black' | 'white' | 'gray',
      })

      if (!result.url) {
        throw new Error('Ghost mannequin generation returned no URL')
      }

      // Upload to GCS
      await updateJobProgress(job.id, '📤 Uploading ghost mannequin mockup to cloud storage...', 3, 4)
      const productSlug = await getProductSlug(job.product_id)
      const timestamp = Date.now()
      const filename = `${productSlug}-ghost-mannequin-${timestamp}.png`
      const gcsPath = `mockups/${productSlug}/ghost-mannequin/${filename}`

      console.log('[worker] 📤 Uploading ghost mannequin to GCS:', gcsPath)

      const { publicUrl, path } = await uploadImageFromUrl(result.url, gcsPath)

      console.log('[worker] ✅ Ghost mannequin uploaded to GCS:', publicUrl)

      // Save to product_assets with display_order 3 (between flat_lay:2 and mr_imagine:4)
      const { error: assetError } = await supabase
        .from('product_assets')
        .insert({
          product_id: job.product_id,
          kind: 'mockup',
          path: path,
          url: publicUrl,
          width: 1024,
          height: 1024,
          asset_role: 'mockup_ghost_mannequin',
          is_primary: false,
          display_order: 3,
          metadata: {
            template: 'ghost_mannequin',
            generated_with: 'itp-enhance',
            generated_at: new Date().toISOString(),
            productType: productType,
            shirtColor: shirtColor,
          },
        })

      if (assetError) {
        console.error('[worker] ❌ Error saving ghost mannequin asset:', assetError)
        throw assetError
      }

      // Update job as succeeded
      await supabase
        .from('ai_jobs')
        .update({
          status: 'succeeded',
          output: { url: publicUrl, gcs_path: path },
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)

      console.log('[worker] 👻 Ghost mannequin job completed:', job.id, publicUrl)
    } catch (error: any) {
      if (await imageCreditGate.handleFailure(job, error)) return
      console.error('[worker] ❌ Ghost mannequin generation failed:', error.message)
      await supabase
        .from('ai_jobs')
        .update({
          status: 'failed',
          error: error.message,
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
    }
  } else if (job.type === 'replicate_upscale') {
    // Upscale the most recent source or nobg image
    const { data: assets } = await supabase
      .from('product_assets')
      .select('url, kind')
      .eq('product_id', job.product_id)
      .in('kind', ['source', 'nobg'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (!assets || assets.length === 0) {
      console.error('[worker] ❌ No source or nobg image found for upscaling!')
      await supabase
        .from('ai_jobs')
        .update({
          status: 'failed',
          error: 'No source or nobg image found for upscaling',
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
      return
    }

    const imageToUpscale = assets[0].url
    console.log('[worker] 📈 Upscaling image:', imageToUpscale)

    const prediction = await upscaleImage(imageToUpscale)

    // Update job with prediction ID
    await supabase
      .from('ai_jobs')
      .update({
        prediction_id: prediction.id,
        output: { prediction_id: prediction.id },
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

    console.log('[worker] ✅ Image upscale started:', prediction.id)
  } else if (job.type === '3d_model_concept') {
    // Generate 3D figurine concept image using NanoBanana
    await process3DModelConcept(job)
  } else if (job.type === '3d_model_angles') {
    // Generate 4 angle views for 3D model
    await process3DModelAngles(job)
  } else if (job.type === '3d_model_trellis') {
    // Legacy: TRELLIS (kept for in-flight jobs from before the Tripo3D switch)
    await process3DModelTrellis(job)
  } else if (TRIPO_JOB_TYPES.includes(job.type)) {
    // Tripo3D v2.5 — size-tier driven, image-to-3D in one shot
    await process3DModelTripo(job)
  }
}

// ITC costs for 3D model generation (with fallbacks)
const ITC_3D_COSTS = {
  concept: 20,
  angles: 30,
  convert: 50
}

const JOB_CHARGE_REFERENCE = '3d_model'
const JOB_REFUND_REFERENCE = '3d_model_refund'

/**
 * What this job has paid and been paid back, from the ledger. The 12-minute sweep at the top of
 * processQueuedJobs puts a stuck job back in the queue and it runs from the top again, so a job whose
 * worker died mid-run reaches its charge a second time. Null means the ledger could not be read.
 * `owed` is the ITC still standing paid: charges are negative on the ledger and refunds positive.
 */
async function jobLedger(
  userId: string,
  jobId: string,
): Promise<{ charges: number; refunds: number; owed: number } | null> {
  const { data, error } = await supabase
    .from('itc_transactions')
    .select('reference, amount')
    .eq('user_id', userId)
    .eq('metadata->>job_id', jobId)
    .in('reference', [JOB_CHARGE_REFERENCE, JOB_REFUND_REFERENCE])
  if (error || !data) {
    console.error('[worker] ❌ Could not read the ledger for job:', jobId, error?.message)
    return null
  }
  const charges = data.filter((row: any) => row.reference === JOB_CHARGE_REFERENCE).length
  const owed = -data.reduce((sum: number, row: any) => sum + Number(row.amount), 0)
  return { charges, refunds: data.length - charges, owed }
}

/**
 * Deduct ITC from user's wallet, once per job. True means this job stands paid for.
 *
 * Default retry on the charge, not one try: claimQueuedJob is one atomic write, so only one run of a
 * job gets here at a time and there is nobody for a retry to double-charge. A job the customer is
 * waiting on should not fail because a refund landed in the gap.
 */
async function deductItc(jobId: string, userId: string, amount: number, description: string): Promise<boolean> {
  let balanceAfter: number
  try {
    const paid = await jobLedger(userId, jobId)
    if (!paid) return false
    if (paid.charges > paid.refunds) {
      console.log('[worker] ⏭️ Job already paid for, not charging again:', jobId)
      return true
    }

    // Get current balance
    const { data: wallet, error: fetchError } = await supabase
      .from('user_wallets')
      .select('itc_balance')
      .eq('user_id', userId)
      .single()

    if (fetchError || !wallet || wallet.itc_balance < amount) {
      console.error('[worker] ❌ Insufficient ITC balance for', description)
      return false
    }

    // Deduct ITC
    const take = await takeFromWallet(supabase, userId, wallet.itc_balance, amount, { site: 'worker/3d-model' })
    if (take.outcome !== 'taken') {
      console.error('[worker] ❌ ITC charge refused for', description, take)
      return false
    }
    balanceAfter = take.balanceAfter
  } catch (error: any) {
    console.error('[worker] ❌ ITC deduction error:', error.message)
    return false
  }

  // The ITC is gone by here. Whatever happens to the ledger row, this job has paid.
  try {
    // Log transaction — live itc_transactions schema is
    // (user_id, type, amount, reference, balance_after, metadata, created_at).
    // The old insert wrote description/reference_type (nonexistent cols) with
    // the error swallowed, so every 3D-model charge silently skipped the ledger.
    const { error: ledgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'debit',
      amount: -amount,
      balance_after: balanceAfter,
      reference: JOB_CHARGE_REFERENCE,
      metadata: { source: '3d_model', job_id: jobId, description: `3D Model: ${description}`, status: 'completed' }
    })
    if (ledgerError) console.error('[worker] ❌ ITC deduct ledger insert failed:', ledgerError.message)
  } catch (error: any) {
    console.error('[worker] ❌ ITC deduct ledger insert threw:', error.message)
  }

  console.log('[worker] 💰 Deducted', amount, 'ITC for', description)
  return true
}

/**
 * Refund ITC to user's wallet on failure. Only ever called for a job that stands paid for, and pays
 * once per charge: a run that lost its ledger row still gets its money back, a second run does not.
 */
async function refundItc(jobId: string, userId: string, amount: number, description: string): Promise<void> {
  try {
    const paid = await jobLedger(userId, jobId)
    if (paid && paid.refunds > 0 && paid.refunds >= paid.charges) return

    const back = await addToWallet(supabase, userId, amount, { site: 'worker/3d-model' })
    if (back.outcome !== 'added') return

    const { error: refundLedgerError } = await supabase.from('itc_transactions').insert({
      user_id: userId,
      type: 'credit',
      amount: amount,
      balance_after: back.balanceAfter,
      reference: JOB_REFUND_REFERENCE,
      metadata: { source: '3d_model', job_id: jobId, description: `Refund: ${description}`, status: 'refund' }
    })
    if (refundLedgerError) console.error('[worker] ❌ ITC refund ledger insert failed:', refundLedgerError.message)

    console.log('[worker] 💸 Refunded', amount, 'ITC for', description)
  } catch (error: any) {
    console.error('[worker] ❌ ITC refund error:', error.message)
  }
}

const HUNG_JOB_MESSAGE = 'Generation timed out after 30 minutes. The 3D service may be backed up — please try again.'

/**
 * End a Tripo job past the 30-minute ceiling and give back what it paid.
 *
 * The ledger decides what is owed, not the job: refundItc pays when it finds no ledger rows, because
 * its other callers have just watched the charge land, and a job can hang before its charge. A ledger
 * that cannot be read writes nothing, so the next tick tries again.
 *
 * The failed write is the claim. It lands only on a job still running and still past the ceiling, so
 * two workers cannot both pay, and a job that woke up or finished in the gap is left alone. Nothing
 * looks at a failed job again, so a refund that does not land stays logged and owed by hand. It is not
 * tried twice on purpose: a wallet write whose reply was lost may already have paid.
 */
async function failHungTripoJob(job: any, pastCeiling: string): Promise<void> {
  const { model_id: modelId, user_id: userId } = job.input ?? {}

  const paid = userId ? await jobLedger(userId, job.id) : { charges: 0, refunds: 0, owed: 0 }
  if (!paid) return

  const { claimed } = await claimOnce(
    supabase
      .from('ai_jobs')
      .update({ status: 'failed', error: HUNG_JOB_MESSAGE, updated_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('status', 'running')
      .lt('updated_at', pastCeiling)
      .select('id')
  )
  if (!claimed) return

  if (paid.owed > 0) await refundItc(job.id, userId, paid.owed, '3D conversion timed out')

  // The customer's screen reads the model, and only a failed model can be retried.
  await supabase
    .from('user_3d_models')
    .update({ status: 'failed', error_message: HUNG_JOB_MESSAGE, updated_at: new Date().toISOString() })
    .eq('id', modelId)
    .neq('status', 'ready')
}

/**
 * Process 3D model concept generation job
 *
 * Uses openai/gpt-image-2 on Replicate for both the fresh text-to-image path
 * and the remix image-to-image path (when input.source_image_url is present).
 *
 * gpt-image-2 input schema:
 *   prompt           string
 *   quality          'low' | 'medium' | 'high' | 'auto'
 *   aspect_ratio     '1:1' | ...
 *   output_format    'png' | 'webp' | 'jpeg'
 *   background       'auto' | 'opaque'
 *   input_images?    string[]   — present for remix/i2i path
 *   number_of_images number     — we always request 1
 *
 * Output is an array of image URLs (same shape the existing extraction handles).
 */
async function process3DModelConcept(job: any) {
  const { model_id, user_id, prompt, style, source_image_url } = job.input
  const isRemix = !!source_image_url
  console.log('[worker] 🎨 Starting 3D concept generation for model:', model_id, isRemix ? '(remix)' : '(fresh)')
  let charged = false

  try {
    // Deduct ITC
    charged = await deductItc(job.id, user_id, ITC_3D_COSTS.concept, isRemix ? 'Concept remix' : 'Concept generation')
    if (!charged) {
      throw new Error('Insufficient ITC balance')
    }

    // Update model status
    await supabase
      .from('user_3d_models')
      .update({ status: 'generating_concept', updated_at: new Date().toISOString() })
      .eq('id', model_id)

    await updateJobProgress(job.id, `🎨 ${isRemix ? 'Remixing' : 'Generating'} 3D figurine concept with gpt-image-2...`, 1, 3)

    // Check if this is a toy-creator job so we can apply toy-optimized prompt language
    const { data: modelRow } = await supabase
      .from('user_3d_models')
      .select('metadata')
      .eq('id', model_id)
      .single()
    const toyMode = (modelRow?.metadata as any)?.source === 'toy_creator'
    const colorMode: 'grey' | 'color4' = (modelRow?.metadata as any)?.color_mode === 'color4' ? 'color4' : 'grey'

    // Build the prompt sent to gpt-image-2.
    // Remix path: use a preservation-framed instruction so the model edits the
    //   source image rather than generating from scratch.  Toy/color4 safety
    //   clauses are appended identically on both paths.
    // Fresh path: use the full t2i buildConceptPrompt framing.
    let finalPrompt: string
    if (isRemix) {
      const clauses: string[] = [
        `Edit the provided character concept image. Requested change: ${prompt}. Keep everything else IDENTICAL to the original character — same overall creature, same pose, same style, same proportions`
      ]
      if (toyMode) clauses.push(TOY_MODE_CLAUSE)
      if (colorMode === 'color4') clauses.push(COLOR4_CLAUSE)
      finalPrompt = clauses.join('. ')
    } else {
      finalPrompt = buildConceptPrompt(prompt, style as Style3D, { toyMode, colorMode })
    }

    console.log('[worker] 📝 Concept prompt (toyMode=' + toyMode + ', colorMode=' + colorMode + ', remix=' + isRemix + '):', finalPrompt.substring(0, 120) + '...')

    // Build gpt-image-2 input — conditionally include input_images for remix
    const replicateInput: Record<string, any> = {
      prompt: finalPrompt,
      quality: 'high',
      aspect_ratio: '1:1',
      output_format: 'png',
      background: 'auto',
      number_of_images: 1,
    }
    if (isRemix) {
      replicateInput.input_images = [source_image_url]
    }

    console.log('[worker] 🚀 Creating gpt-image-2 prediction...')

    let prediction = await replicate.predictions.create({
      model: 'openai/gpt-image-2',
      input: replicateInput
    })

    console.log('[worker] ⏳ Prediction created:', prediction.id, 'status:', prediction.status)

    // Wait for the prediction to complete
    prediction = await replicate.wait(prediction)

    console.log('[worker] ✅ Prediction completed:', prediction.id, 'status:', prediction.status)
    console.log('[worker] 🔍 gpt-image-2 output:', JSON.stringify(prediction.output).substring(0, 500))

    if (prediction.status === 'failed') {
      throw new Error(`gpt-image-2 prediction failed: ${prediction.error || 'Unknown error'}`)
    }

    if (prediction.status === 'canceled') {
      throw new Error('gpt-image-2 prediction was canceled')
    }

    // Extract URL from output.
    // gpt-image-2 returns an array of image URLs; fall back to string/object
    // shapes for forward-compatibility with any schema variation.
    let imageUrl: string
    const output = prediction.output

    if (Array.isArray(output) && output.length > 0) {
      imageUrl = output[0] as string
    } else if (typeof output === 'string') {
      imageUrl = output
    } else if (output && typeof output === 'object') {
      const obj = output as Record<string, any>
      imageUrl = obj.url || obj.image || obj.output
      if (!imageUrl) {
        const values = Object.values(obj)
        const urlValue = values.find(v => typeof v === 'string' && v.startsWith('http'))
        imageUrl = urlValue as string
      }
    } else {
      throw new Error(`Unexpected output format from gpt-image-2: ${JSON.stringify(output).substring(0, 200)}`)
    }

    if (!imageUrl) {
      throw new Error(`No image URL in gpt-image-2 output: ${JSON.stringify(output).substring(0, 200)}`)
    }

    console.log('[worker] 📸 Concept image generated:', imageUrl.substring(0, 80) + '...')

    await updateJobProgress(job.id, '🔒 Adding watermark to concept image...', 2, 3)

    // Add watermark to protect the image
    const watermarkedBuffer = await addWatermark(imageUrl)

    await updateJobProgress(job.id, '📤 Uploading concept image...', 3, 3)

    // Upload watermarked image to GCS
    // One fixed name per model: a retry saves over it, so the address is stamped.
    const gcsPath = `3d-models/${model_id}/concept.png`
    const publicUrl = stampedUrl((await uploadImageFromBuffer(watermarkedBuffer, gcsPath, 'image/png')).publicUrl)

    console.log('[worker] ✅ Watermarked concept uploaded to GCS:', publicUrl)

    // Extract the ≤4-color palette from the ORIGINAL (un-watermarked) concept.
    // This is what the AMS filament plan and matched paint kits key off later
    // (print-bridge queue + notifyWorkers). Never blocks the job — null on any
    // failure, and the metadata merge is skipped if the palette is absent.
    const palette = await extractPalette(imageUrl)
    let paletteMeta: Record<string, any> | undefined
    if (palette && palette.length > 0) {
      const { data: existingRow } = await supabase
        .from('user_3d_models')
        .select('metadata')
        .eq('id', model_id)
        .single()
      paletteMeta = { ...(existingRow?.metadata ?? {}), palette }
      console.log('[worker] 🎨 Palette extracted:', palette.map(p => p.hex).join(' '))
    }

    // Update model with concept image
    await supabase
      .from('user_3d_models')
      .update({
        concept_image_url: publicUrl,
        status: 'awaiting_approval',
        itc_charged: ITC_3D_COSTS.concept,
        ...(paletteMeta ? { metadata: paletteMeta } : {}),
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as succeeded — record the generating model in metadata
    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: { concept_url: publicUrl, model: 'openai/gpt-image-2' },
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)

    console.log('[worker] ✅ 3D concept job completed:', model_id, isRemix ? '(remix)' : '')
  } catch (error: any) {
    console.error('[worker] ❌ 3D concept generation failed:', error.message)

    // Refund ITC on failure. A refused charge took nothing, so it is owed nothing: this catch used to
    // pay a short wallet the price of the job it could not afford.
    if (charged) await refundItc(job.id, user_id, ITC_3D_COSTS.concept, isRemix ? 'Concept remix failed' : 'Concept generation failed')

    // Update model status
    await supabase
      .from('user_3d_models')
      .update({
        status: 'failed',
        error_message: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as failed
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)
  }
}

/**
 * Process 3D model angle views generation job
 */
async function process3DModelAngles(job: any) {
  const { model_id, user_id, style, concept_image_url } = job.input
  console.log('[worker] 🔄 Starting 3D angle generation for model:', model_id)
  let charged = false

  try {
    // Deduct ITC
    charged = await deductItc(job.id, user_id, ITC_3D_COSTS.angles, 'Multi-view generation')
    if (!charged) {
      throw new Error('Insufficient ITC balance')
    }

    // Get current model to access itc_charged
    const { data: model } = await supabase
      .from('user_3d_models')
      .select('itc_charged')
      .eq('id', model_id)
      .single()

    const angles = getAngleOrder() // ['front', 'back', 'left', 'right']
    const angleImages: Record<string, string> = {}

    for (let i = 0; i < angles.length; i++) {
      const angle = angles[i]
      await updateJobProgress(job.id, `🎨 Generating ${angle} view (${i + 1}/${angles.length})...`, i + 1, angles.length + 1)

      // Build angle prompt
      const anglePrompt = buildAnglePrompt(style as Style3D, angle as any)
      console.log(`[worker] 📝 ${angle} prompt:`, anglePrompt.substring(0, 80) + '...')

      // Generate with NanoBanana image-to-image using predictions API
      let prediction = await replicate.predictions.create({
        model: 'google/nano-banana',
        input: {
          prompt: anglePrompt,
          image_input: [concept_image_url],
          aspect_ratio: '1:1',
          output_format: 'png'
        }
      })

      console.log(`[worker] ⏳ ${angle} prediction created:`, prediction.id)

      // Wait for completion
      prediction = await replicate.wait(prediction)

      console.log(`[worker] ✅ ${angle} prediction completed:`, prediction.status)

      if (prediction.status === 'failed') {
        throw new Error(`${angle} view generation failed: ${prediction.error || 'Unknown error'}`)
      }

      // Extract URL from output
      let imageUrl: string
      const output = prediction.output

      if (typeof output === 'string') {
        imageUrl = output
      } else if (Array.isArray(output) && output.length > 0) {
        imageUrl = output[0] as string
      } else if (output && typeof output === 'object') {
        const obj = output as Record<string, any>
        imageUrl = obj.url || obj.image || obj.output
        if (!imageUrl) {
          const values = Object.values(obj)
          const urlValue = values.find(v => typeof v === 'string' && v.startsWith('http'))
          imageUrl = urlValue as string
        }
      } else {
        throw new Error(`Unexpected output format for ${angle} view: ${JSON.stringify(output).substring(0, 100)}`)
      }

      if (!imageUrl) {
        throw new Error(`No image URL for ${angle} view: ${JSON.stringify(output).substring(0, 100)}`)
      }

      // Add watermark to protect the image
      const watermarkedBuffer = await addWatermark(imageUrl)

      // Upload watermarked image to GCS
      const gcsPath = `3d-models/${model_id}/${angle}.png`
      const publicUrl = stampedUrl((await uploadImageFromBuffer(watermarkedBuffer, gcsPath, 'image/png')).publicUrl)

      angleImages[angle] = publicUrl
      console.log(`[worker] ✅ ${angle} view (watermarked) uploaded:`, publicUrl.substring(0, 60) + '...')
    }

    await updateJobProgress(job.id, '✅ All angle views generated', angles.length + 1, angles.length + 1)

    // Update model with angle images
    await supabase
      .from('user_3d_models')
      .update({
        angle_images: angleImages,
        itc_charged: (model?.itc_charged || 0) + ITC_3D_COSTS.angles,
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as succeeded
    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: { angle_images: angleImages },
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)

    console.log('[worker] ✅ 3D angles job completed:', model_id)
  } catch (error: any) {
    console.error('[worker] ❌ 3D angle generation failed:', error.message)

    // Refund ITC on failure, only if it was taken
    if (charged) await refundItc(job.id, user_id, ITC_3D_COSTS.angles, 'Angle generation failed')

    // Update model status
    await supabase
      .from('user_3d_models')
      .update({
        status: 'failed',
        error_message: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as failed
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)
  }
}

/**
 * Process 3D model TRELLIS conversion job
 */
async function process3DModelTrellis(job: any) {
  const { model_id, user_id, angle_images } = job.input
  console.log('[worker] 🎲 Starting TRELLIS 3D conversion for model:', model_id)
  let charged = false

  try {
    // Deduct ITC
    charged = await deductItc(job.id, user_id, ITC_3D_COSTS.convert, '3D conversion')
    if (!charged) {
      throw new Error('Insufficient ITC balance')
    }

    // Get current model to access itc_charged
    const { data: model } = await supabase
      .from('user_3d_models')
      .select('itc_charged')
      .eq('id', model_id)
      .single()

    await updateJobProgress(job.id, '🎲 Converting images to 3D model with TRELLIS...', 1, 3)

    // Prepare images for TRELLIS (order: front, back, left, right)
    const images = [
      angle_images.front,
      angle_images.back,
      angle_images.left,
      angle_images.right
    ]

    // Call TRELLIS for multi-view 3D generation
    const { glbUrl, processingTime } = await generate3DModel({
      images,
      meshFormat: 'glb',
      textureResolution: 1024 // TRELLIS supports 512-2048
    })

    console.log('[worker] ✅ TRELLIS GLB generated in', processingTime.toFixed(2), 'seconds')

    await updateJobProgress(job.id, '📤 Uploading GLB and converting to STL...', 2, 3)

    // Save the GLB to the PRIVATE bucket: it is a paid deliverable. The row
    // keeps a gs:// reference; links are signed on read (task 1417e863).
    const glbRef = await storeModelFileFromUrl(glbUrl, modelFilePath(model_id, 'glb'), 'glb')

    console.log('[worker] ✅ GLB saved:', glbRef)

    // Convert GLB to STL. Legacy TRELLIS path doesn't carry a size tier; default
    // to 100mm (matches the "small" tier on the modern Tripo flow) and apply the
    // same Z-up + ground-on-buildplate transforms.
    await updateJobProgress(job.id, '🔧 Converting GLB to STL for 3D printing...', 3, 3)

    const { stlBuffer, triangleCount } = await convertGlbToStl(glbUrl, {
      targetHeightMm: 100,
      yUpToZUp: true,
      centerAndGround: true,
    })

    console.log('[worker] ✅ STL converted:', triangleCount, 'triangles')

    const stlRef = await storeModelFile(stlBuffer, modelFilePath(model_id, 'stl'), 'stl')

    console.log('[worker] ✅ STL saved:', stlRef)

    // Update model with 3D files
    await supabase
      .from('user_3d_models')
      .update({
        glb_url: glbRef,
        stl_url: stlRef,
        status: 'ready',
        itc_charged: (model?.itc_charged || 0) + ITC_3D_COSTS.convert,
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as succeeded
    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: {
          glb_url: glbRef,
          stl_url: stlRef,
          processing_time: processingTime,
          triangle_count: triangleCount
        },
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)

    console.log('[worker] ✅ 3D TRELLIS job completed:', model_id)
  } catch (error: any) {
    console.error('[worker] ❌ TRELLIS conversion failed:', error.message)

    // Refund ITC on failure, only if it was taken
    if (charged) await refundItc(job.id, user_id, ITC_3D_COSTS.convert, '3D conversion failed')

    // Update model status
    await supabase
      .from('user_3d_models')
      .update({
        status: 'failed',
        error_message: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', model_id)

    // Mark job as failed
    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: error.message,
        updated_at: new Date().toISOString()
      })
      .eq('id', job.id)
  }
}

/**
 * Tripo3D v2.5 — single-image to 3D, with size-tier driven quality.
 * Replaces the legacy concept→angles→TRELLIS pipeline. Faster + cleaner meshes.
 */
async function process3DModelTripo(job: any) {
  const { model_id, user_id, source_image_url, size_tier } = job.input as {
    model_id: string
    user_id: string
    source_image_url: string
    size_tier: PrintSizeTier
  }

  const tier = SIZE_TIERS[size_tier] || SIZE_TIERS.small
  console.log('[worker] 🎲 Tripo3D job —', tier.label, 'tier — model:', model_id)
  let charged = false

  try {
    charged = await deductItc(job.id, user_id, tier.itcCost, `3D ${tier.label} conversion`)
    if (!charged) throw new Error('Insufficient ITC balance')

    const { data: model } = await supabase
      .from('user_3d_models')
      .select('itc_charged, metadata')
      .eq('id', model_id)
      .single()

    await updateJobProgress(job.id, `🎲 Tripo3D ${tier.label} — generating mesh (~${tier.approxSeconds}s)...`, 1, 4)

    // Generate via Tripo3D
    const { glbUrl: tripoGlbUrl, processingTimeSec, modelMetadata, rendererPreviewUrl } = await generateTripo3D({
      imageUrl: source_image_url,
      tier: size_tier,
      orientation: 'align_image',
    })

    console.log('[worker] ✅ Tripo3D mesh ready in', processingTimeSec.toFixed(1) + 's')

    // Save the GLB to the PRIVATE bucket: it is a paid deliverable. The row
    // keeps a gs:// reference; links are signed on read (task 1417e863).
    // Tripo V3 output links expire after 5 minutes, so the GLB and the
    // preview image are copied right away.
    await updateJobProgress(job.id, '📤 Uploading GLB to cloud storage...', 2, 4)
    const glbRef = await storeModelFileFromUrl(tripoGlbUrl, modelFilePath(model_id, 'glb'), 'glb')
    let previewPublicUrl: string | undefined
    if (rendererPreviewUrl) {
      try {
        previewPublicUrl = stampedUrl((await uploadImageFromUrl(rendererPreviewUrl, `3d-models/${model_id}/tripo-preview`)).publicUrl)
      } catch (previewErr: any) {
        console.warn('[worker] ⚠️ Tripo preview not kept:', previewErr?.message)
      }
    }

    // Convert to STL (print-ready). Pass tier height + Bambu-friendly options
    // so the STL imports at the right size, oriented Z-up, sitting on the build plate.
    await updateJobProgress(job.id, '🔧 Converting to STL for 3D printing...', 3, 4)
    const { stlBuffer, triangleCount } = await convertGlbToStl(tripoGlbUrl, {
      targetHeightMm: tier.printHeightMm,
      yUpToZUp: true,
      centerAndGround: true,
    })
    const stlRef = await storeModelFile(stlBuffer, modelFilePath(model_id, 'stl'), 'stl')

    console.log('[worker] ✅ STL ready —', triangleCount, 'triangles')

    await updateJobProgress(job.id, '✅ Print-ready mesh complete', 4, 4)

    // Update model row with full result + print metadata.
    // Try the rich update first; fall back to a minimal one if optional columns are missing.
    const updatedAt = new Date().toISOString()
    const richUpdate = await supabase
      .from('user_3d_models')
      .update({
        glb_url: glbRef,
        stl_url: stlRef,
        status: 'ready',
        size_tier,
        print_height_mm: tier.printHeightMm,
        print_price_usd: tier.printPriceUsd,
        triangle_count: triangleCount,
        itc_charged: (model?.itc_charged || 0) + tier.itcCost,
        metadata: {
          // Preserve create-time metadata (color_mode/source/toy_parts). The
          // previous wholesale overwrite dropped color_mode, silently breaking
          // color4 toy pricing on the downstream /promote and /order reads.
          ...(model?.metadata ?? {}),
          provider: modelMetadata.provider,
          face_limit: modelMetadata.faceLimit,
          texture: modelMetadata.texture,
          quad: modelMetadata.quad,
          auto_sized: modelMetadata.autoSized,
          tripo_model: modelMetadata.model,
          ...(modelMetadata.creditsConsumed !== undefined ? { tripo_credits: modelMetadata.creditsConsumed } : {}),
          // V3 has one model download (it is the PBR model when textured): our private copy.
          pbr_url: modelMetadata.texture !== 'none' ? glbRef : null,
          preview_url: previewPublicUrl ?? null,
          processing_time_sec: processingTimeSec,
        },
        updated_at: updatedAt,
      })
      .eq('id', model_id)
    if (richUpdate.error) {
      console.warn('[worker] tier columns missing on row — minimal update:', richUpdate.error.message)
      await supabase
        .from('user_3d_models')
        .update({
          glb_url: glbRef,
          stl_url: stlRef,
          status: 'ready',
          itc_charged: (model?.itc_charged || 0) + tier.itcCost,
          updated_at: updatedAt,
        })
        .eq('id', model_id)
    }

    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: {
          glb_url: glbRef,
          stl_url: stlRef,
          tier: size_tier,
          print_height_mm: tier.printHeightMm,
          triangle_count: triangleCount,
          processing_time_sec: processingTimeSec,
        },
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

    console.log('[worker] ✅ Tripo3D job completed:', model_id)
  } catch (error: any) {
    console.error('[worker] ❌ Tripo3D conversion failed:', error.message)
    // Whoever moves the job off 'running' pays it: this run, or the 30-minute ceiling ending it at
    // the same moment. Paying first would not do, both would read a ledger with no refund on it. A
    // write that failed claimed nothing, so this run still pays, and the ledger stops the ceiling.
    const claim = await claimOnce(
      supabase
        .from('ai_jobs')
        .update({
          status: 'failed',
          error: error.message,
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)
        .eq('status', 'running')
        .select('id')
    )
    if (charged && (claim.claimed || claim.error)) {
      await refundItc(job.id, user_id, tier.itcCost, `3D ${tier.label} conversion failed`)
    }
    await supabase
      .from('user_3d_models')
      .update({
        status: 'failed',
        error_message: error.message,
        updated_at: new Date().toISOString(),
      })
      .eq('id', model_id)
  }
}

async function checkJobStatus(job: any) {
  if (!job.prediction_id) return

  console.log('[worker] 🔍 Checking job:', job.id, 'prediction:', job.prediction_id)

  // Check if this is a multi-model job
  if (job.prediction_id.startsWith('multi-model-') && job.output?.isMultiModel) {
    console.log('[worker] 🎨 Multi-model job detected, checking async predictions')

    // Get async predictions that haven't been processed yet
    const asyncOutputs = job.output.outputs.filter((o: any) => !o.isSynchronous && o.predictionId)

    if (asyncOutputs.length === 0) {
      console.log('[worker] ✅ All multi-model outputs processed (synchronous only or all async complete)')

      // Mark job as succeeded if all outputs are done
      await supabase
        .from('ai_jobs')
        .update({
          status: 'succeeded',
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id)

      return
    }

    // Check each async prediction
    let allCompleted = true
    const updatedOutputs = [...job.output.outputs]

    for (let i = 0; i < updatedOutputs.length; i++) {
      const modelOutput = updatedOutputs[i]

      if (!modelOutput.isSynchronous && modelOutput.predictionId && modelOutput.status !== 'succeeded') {
        try {
          console.log(`[worker] 🔍 Checking async prediction for ${modelOutput.modelName}:`, modelOutput.predictionId)

          const prediction = await getPrediction(modelOutput.predictionId)

          if (prediction.status === 'succeeded') {
            console.log(`[worker] ✅ Async prediction succeeded for ${modelOutput.modelName}`)

            // Get the output URL
            let replicateUrl: string
            if (Array.isArray(prediction.output)) {
              replicateUrl = prediction.output[0]
            } else {
              replicateUrl = prediction.output
            }

            if (!replicateUrl) {
              console.error(`[worker] ❌ No output URL for ${modelOutput.modelName}`)
              updatedOutputs[i].status = 'failed'
              updatedOutputs[i].error = 'No output URL in prediction'
              continue
            }

            console.log(`[worker] 📸 ${modelOutput.modelName} output URL:`, replicateUrl)

            // Upload to GCS
            const productSlug = await getProductSlug(job.product_id)
            const timestamp = Date.now()
            const modelSlug = modelOutput.modelName.toLowerCase().replace(/\s+/g, '-')
            const filename = `${productSlug}-${modelSlug}-${timestamp}.png`
            const gcsPath = `graphics/${productSlug}/original/${filename}`

            console.log(`[worker] 📤 Uploading ${modelOutput.modelName} image to GCS:`, gcsPath)

            const { publicUrl, path } = await uploadImageFromUrl(replicateUrl, gcsPath)

            console.log(`[worker] ✅ ${modelOutput.modelName} image uploaded to GCS:`, publicUrl)

            // Save to product_assets with model metadata
            const { error: assetError } = await supabase
              .from('product_assets')
              .insert({
                product_id: job.product_id,
                kind: 'source',
                path: path,
                url: publicUrl,
                width: (prediction as any).output_width || 1024,
                height: (prediction as any).output_height || 1024,
                asset_role: 'design',
                is_primary: false,
                display_order: 99,
                metadata: {
                  model_id: modelOutput.modelId,
                  model_name: modelOutput.modelName,
                  generated_at: new Date().toISOString(),
                },
              })

            if (assetError) {
              console.error(`[worker] ❌ Error saving ${modelOutput.modelName} asset:`, assetError)
              updatedOutputs[i].status = 'failed'
              updatedOutputs[i].error = assetError.message
            } else {
              console.log(`[worker] ✅ Saved asset for ${modelOutput.modelName}:`, publicUrl)
              updatedOutputs[i].status = 'succeeded'
              updatedOutputs[i].url = publicUrl
              updatedOutputs[i].gcs_path = path

              // Apply DTF optimization if DTF parameters are present
              if (job.input?.shirtColor || job.input?.printStyle) {
                try {
                  const dtfOptions: DTFOptimizationOptions = {
                    shirtColor: job.input.shirtColor || 'black',
                    printStyle: job.input.printStyle || 'clean',
                  }

                  const { publicUrl: dtfUrl, path: dtfPath } = await optimizeAndUploadDTF(
                    publicUrl,
                    productSlug,
                    dtfOptions
                  )

                  // Save DTF-optimized asset
                  await supabase
                    .from('product_assets')
                    .insert({
                      product_id: job.product_id,
                      kind: 'dtf',
                      path: dtfPath,
                      url: dtfUrl,
                      width: (prediction as any).output_width || 1024,
                      height: (prediction as any).output_height || 1024,
                      asset_role: 'design',
                      is_primary: false,
                      display_order: 99,
                      metadata: {
                        model_id: modelOutput.modelId,
                        model_name: modelOutput.modelName,
                        shirt_color: dtfOptions.shirtColor,
                        print_style: dtfOptions.printStyle,
                        optimized_at: new Date().toISOString(),
                      },
                    })

                  console.log(`[worker] ✅ DTF-optimized asset saved for ${modelOutput.modelName}:`, dtfUrl)
                  updatedOutputs[i].dtf_url = dtfUrl
                } catch (dtfError: any) {
                  console.error('[worker] ❌ DTF optimization failed:', dtfError.message)
                  // Don't fail the job, just log the error
                }
              }
            }

          } else if (prediction.status === 'failed') {
            console.error(`[worker] ❌ ${modelOutput.modelName} prediction failed:`, prediction.error)
            updatedOutputs[i].status = 'failed'
            updatedOutputs[i].error = prediction.error?.toString() || 'Prediction failed'

          } else if (prediction.status === 'canceled') {
            console.warn(`[worker] ⚠️ ${modelOutput.modelName} prediction canceled`)
            updatedOutputs[i].status = 'failed'
            updatedOutputs[i].error = 'Prediction was canceled'

          } else {
            console.log(`[worker] ⏳ ${modelOutput.modelName} still processing:`, prediction.status)
            allCompleted = false
          }

        } catch (error: any) {
          console.error(`[worker] ❌ Error checking ${modelOutput.modelName} prediction:`, error.message)
          allCompleted = false
        }
      }
    }

    // Update job with latest output statuses
    await supabase
      .from('ai_jobs')
      .update({
        output: {
          isMultiModel: true,
          outputs: updatedOutputs,
        },
        status: allCompleted ? 'succeeded' : 'running',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

    if (allCompleted) {
      console.log('[worker] ✅ All multi-model outputs completed')
      // NOTE: Mockup jobs are now created by the /select-image endpoint when user selects their favorite image.
      // This ensures:
      // 1. User can choose which image they like before mockup generation
      // 2. Non-selected images are deleted
      // 3. Both flat_lay and mr_imagine mockups are created
      console.log('[worker] 🎨 Ready for user selection - mockups will be created via /select-image endpoint')
    }

    return
  }

  // Legacy single-prediction handling (for old jobs or non-multi-model jobs)
  console.log('[worker] 🔍 Checking single prediction:', job.prediction_id)

  const prediction = await getPrediction(job.prediction_id)

  if (prediction.status === 'succeeded') {
    console.log('[worker] ✅ Prediction succeeded:', job.prediction_id)

    // Get the output URL - Replicate returns array of URLs
    // For mockups, ITP Enhance Engine returns multiple variations - only use the first one
    let replicateUrl: string

    if (Array.isArray(prediction.output)) {
      console.log(`[worker] 📊 Prediction returned ${prediction.output.length} outputs`)
      replicateUrl = prediction.output[0]
    } else {
      replicateUrl = prediction.output
    }

    if (!replicateUrl) {
      throw new Error('No output URL in prediction')
    }

    console.log(`[worker] 📸 Using first output URL for ${job.type}:`, replicateUrl)

    // Determine asset kind based on job type
    const assetKind = job.type === 'replicate_image' ? 'source' :
      job.type === 'replicate_rembg' ? 'nobg' :
        job.type === 'replicate_upscale' ? 'upscaled' :
          'mockup'

    // Get product slug for organized folder structure
    const productSlug = await getProductSlug(job.product_id)
    const timestamp = Date.now()

    // Generate organized path based on asset type
    let gcsPath: string
    let filename: string

    if (assetKind === 'source') {
      // graphics/{slug}/original/
      filename = `${productSlug}-original-${timestamp}.png`
      gcsPath = `graphics/${productSlug}/original/${filename}`
    } else if (assetKind === 'nobg') {
      // graphics/{slug}/transparent/
      filename = `${productSlug}-transparent-${timestamp}.png`
      gcsPath = `graphics/${productSlug}/transparent/${filename}`
    } else if (assetKind === 'upscaled') {
      // upscaled/{slug}/
      filename = `${productSlug}-upscaled-${timestamp}.png`
      gcsPath = `upscaled/${productSlug}/${filename}`
    } else {
      // mockups/{slug}/{template}/
      const template = job.input?.template || 'default'
      filename = `${productSlug}-${template}-${timestamp}.png`
      gcsPath = `mockups/${productSlug}/${template}/${filename}`
    }

    console.log('[worker] 📤 Uploading image to GCS:', gcsPath)

    // Upload to Google Cloud Storage
    const { publicUrl, path } = await uploadImageFromUrl(replicateUrl, gcsPath)

    console.log('[worker] ✅ Image uploaded to GCS:', publicUrl)

    // Determine asset_role and display_order based on kind
    let legacyAssetRole: string
    let legacyDisplayOrder: number
    if (assetKind === 'source') {
      legacyAssetRole = 'design'
      legacyDisplayOrder = 99
    } else if (assetKind === 'mockup') {
      const template = job.input?.template || 'flat_lay'
      // Placement is part of a mockup's identity here too — this is the path
      // flat_lay and mr_imagine actually take (the handler above only sees
      // ghost_mannequin). Without this, the pocket render is written as
      // mockup_flat_lay and the delete-by-role below EVICTS the real front
      // flat_lay. Observed on a live build 2026-08-09: the pocket job ran,
      // succeeded, cost a render, and the only visible effect was the front
      // mockup being silently replaced.
      const legacyIsPocket = job.input?.printPlacement === 'left-pocket'
      legacyAssetRole = legacyIsPocket ? 'mockup_pocket'
        : template === 'mr_imagine' ? 'mockup_mr_imagine'
        : 'mockup_flat_lay'
      legacyDisplayOrder = legacyIsPocket ? 4 : template === 'mr_imagine' ? 3 : 2
    } else {
      legacyAssetRole = 'auxiliary'
      legacyDisplayOrder = 99
    }

    // One asset per mockup role, ever — replace any prior asset for this role
    if (assetKind === 'mockup') {
      await supabase
        .from('product_assets')
        .delete()
        .eq('product_id', job.product_id)
        .eq('asset_role', legacyAssetRole)
    }

    // QA this path too — it produces flat_lay and mr_imagine, i.e. MOST
    // mockups. It cannot buy a retry (a re-render here means submitting a whole
    // new Replicate prediction, which this polling handler has no way to await),
    // so the rerender hook returns null and verifyWithOneRetry keeps the shot
    // FLAGGED instead. A verdict with no retry still beats no verdict.
    let legacyCheck: MockupCheck = { ok: true }
    if (assetKind === 'mockup') {
      const { data: designAsset } = await supabase
        .from('product_assets')
        .select('url')
        .eq('product_id', job.product_id)
        .eq('kind', 'source')
        .neq('asset_role', 'design_halftone')
        .order('display_order', { ascending: true })
        .limit(1)
        .maybeSingle()
      const designUrl = (designAsset as any)?.url
      if (designUrl) {
        const verified = await verifyWithOneRetry(
          designUrl,
          publicUrl,
          job.input?.printPlacement,
          async () => null,
          `${job.input?.template ?? 'mockup'} (legacy path, ${job.product_id})`
        )
        legacyCheck = verified.check
        if (!legacyCheck.ok) {
          console.warn(`[worker] ⚠️ legacy mockup FLAGGED (${legacyCheck.failed}): ${legacyCheck.reason}`)
        }
      }
    }

    // Save to product_assets with GCS URL
    const { error: assetError } = await supabase
      .from('product_assets')
      .insert({
        product_id: job.product_id,
        kind: assetKind,
        path: path,
        url: publicUrl,
        width: (prediction as any).output_width || 1024,
        height: (prediction as any).output_height || 1024,
        asset_role: legacyAssetRole,
        is_primary: false,
        display_order: legacyDisplayOrder,
        ...(assetKind === 'mockup' ? {
          metadata: {
            template: job.input?.template ?? null,
            generated_with: 'replicate-prediction',
            generated_at: new Date().toISOString(),
            printPlacement: job.input?.printPlacement ?? null,
            qa_ok: legacyCheck.ok,
            ...(legacyCheck.ok ? {} : { qa_failed: legacyCheck.failed, qa_reason: legacyCheck.reason }),
          },
        } : {}),
      })

    if (assetError) {
      console.error('[worker] ❌ Error saving asset:', assetError)
      throw assetError
    }

    // Update job as succeeded
    await supabase
      .from('ai_jobs')
      .update({
        status: 'succeeded',
        output: { url: publicUrl, gcs_path: path, replicate_url: replicateUrl, prediction: prediction },
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

    console.log('[worker] ✅ Job completed:', job.id, assetKind, publicUrl)

  } else if (prediction.status === 'failed') {
    console.error('[worker] ❌ Prediction failed:', job.prediction_id, prediction.error)

    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: prediction.error?.toString() || 'Prediction failed',
        output: { prediction },
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

  } else if (prediction.status === 'canceled') {
    console.warn('[worker] ⚠️ Prediction canceled:', job.prediction_id)

    await supabase
      .from('ai_jobs')
      .update({
        status: 'failed',
        error: 'Prediction was canceled',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)

  } else {
    // Still processing (starting, processing)
    console.log('[worker] ⏳ Prediction still processing:', prediction.status)
  }
}

// Cleanup interval: 1 hour
const CLEANUP_INTERVAL = 60 * 60 * 1000

// Delete incomplete orders older than 10 days
async function cleanupIncompleteOrders() {
  console.log('[worker] 🧹 Running cleanup for incomplete orders...')
  try {
    // Calculate date 10 days ago
    const tenDaysAgo = new Date()
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10)

    // Find and delete orders with pending payment status older than 10 days
    const { data: oldOrders, error: fetchError } = await supabase
      .from('orders')
      .select('id, order_number, created_at')
      .eq('payment_status', 'pending')
      .lt('created_at', tenDaysAgo.toISOString())

    if (fetchError) {
      console.error('[worker] Error fetching old orders:', fetchError)
      return
    }

    if (!oldOrders || oldOrders.length === 0) {
      console.log('[worker] No incomplete orders to clean up')
      return
    }

    console.log(`[worker] Found ${oldOrders.length} incomplete orders to delete`)

    // Delete the orders
    const { error: deleteError } = await supabase
      .from('orders')
      .delete()
      .in('id', oldOrders.map(o => o.id))

    if (deleteError) {
      console.error('[worker] Error deleting old orders:', deleteError)
      return
    }

    console.log(`[worker] ✅ Cleaned up ${oldOrders.length} incomplete orders older than 10 days`)

    // Log to audit
    await supabase.from('audit_logs').insert({
      action: 'cleanup_incomplete_orders',
      metadata: {
        deleted_count: oldOrders.length,
        order_numbers: oldOrders.map(o => o.order_number),
        cleanup_date: new Date().toISOString()
      }
    })
  } catch (error) {
    console.error('[worker] Error in cleanup:', error)
  }
}

// Delete expired design sessions (drafts) older than 14 days
async function cleanupExpiredDesignSessions() {
  console.log('[worker] 🧹 Running cleanup for expired design sessions...')
  try {
    const fourteenDaysAgo = new Date()
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14)

    const { data: expiredSessions, error: fetchError } = await supabase
      .from('design_sessions')
      .select('id')
      .lt('updated_at', fourteenDaysAgo.toISOString())

    if (fetchError) {
      console.error('[worker] Error fetching expired sessions:', fetchError)
      return
    }

    if (!expiredSessions || expiredSessions.length === 0) {
      console.log('[worker] No expired design sessions to clean up')
      return
    }

    const { error: deleteError } = await supabase
      .from('design_sessions')
      .delete()
      .in('id', expiredSessions.map(s => s.id))

    if (deleteError) {
      console.error('[worker] Error deleting expired sessions:', deleteError)
      return
    }

    console.log(`[worker] ✅ Cleaned up ${expiredSessions.length} expired design sessions`)
  } catch (error) {
    console.error('[worker] Error in session cleanup:', error)
  }
}

// Runs each cleanup sweep in its own try/catch so one throwing doesn't skip
// the rest, and so a bug regressing a sweep's own internal error handling
// can't take the setInterval/setTimeout callback (and therefore the process,
// under Node 20's --unhandled-rejections=throw default) down with it.
// monitorHealthAndOrders is deliberately NOT wrapped here — it already has its
// own top-level try/catch (backend/services/order-monitor.ts) that logs and
// swallows everything, so wrapping it again would be redundant.
export async function runCleanupSweeps() {
  try {
    await cleanupIncompleteOrders()
  } catch (error) {
    console.error('[worker] ❌ cleanupIncompleteOrders threw:', error)
  }
  try {
    await cleanupExpiredDesignSessions()
  } catch (error) {
    console.error('[worker] ❌ cleanupExpiredDesignSessions threw:', error)
  }
  try {
    await retryOwedRoyalties(console)
  } catch (error) {
    console.error('[worker] ❌ retryOwedRoyalties threw:', error)
  }
  try {
    await sweepLowStockBlanks()
  } catch (error) {
    console.error('[worker] ❌ sweepLowStockBlanks threw:', error)
  }
  await monitorHealthAndOrders()
  try {
    await sweepMissingSeoPacks()
  } catch (error) {
    console.error('[worker] ❌ sweepMissingSeoPacks threw:', error)
  }
}

export function startWorker() {
  console.log('[worker] 🚀 Starting AI jobs worker')

  // AI job processing (every 5 seconds)
  setInterval(async () => {
    try {
      await processQueuedJobs()
    } catch (error) {
      console.error('[worker] ❌ Uncaught error from processQueuedJobs interval:', error)
    }
  }, POLL_INTERVAL)

  // Cleanup tasks (every hour)
  setInterval(async () => {
    try {
      await runCleanupSweeps()
    } catch (error) {
      console.error('[worker] ❌ Uncaught error from cleanup interval:', error)
    }
  }, CLEANUP_INTERVAL)

  // Process immediately on start
  processQueuedJobs().catch((error) => {
    console.error('[worker] ❌ Uncaught error from initial processQueuedJobs:', error)
  })

  // Run cleanup once on start (delayed by 1 minute to let server fully start)
  setTimeout(() => {
    runCleanupSweeps().catch((error) => {
      console.error('[worker] ❌ Uncaught error from startup cleanup:', error)
    })
  }, 60000)
}
