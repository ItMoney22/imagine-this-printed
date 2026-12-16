// OpenAI-direct image provider. The canonical "gpt-image flow" used everywhere
// we'd otherwise pay Replicate's margin + queue latency for GPT image work: the
// Imagination Station PREMIUM tier (generate), the admin product builder
// (one-shot generate + refine/edit), the metal mockups, and the Step Flow's
// on-person shots.
//
// Direct OpenAI is cheaper (no Replicate markup), dodges Replicate's <$5
// burst-1 rate limit entirely, and gpt-image returns base64 which we upload to
// GCS and hand back as a signed URL — same shape as the other providers.
//
// MODEL CHAIN, NOT A HARDCODED MODEL
// OpenAI ships image models faster than this account gets access to them: this
// file has already been rewritten once for gpt-image-1 -> gpt-image-2, and
// gpt-image-2.5 (2026-09) makes three. So the preference order is data, not
// control flow — every house pipeline comes through the two functions below,
// and each one walks the chain until a model this account can actually see
// answers. Making a just-announced model the default is therefore safe before
// access lands: it falls through, and the log line says which model ran.
//
// The chain is ONLY walked for "this account cannot use that model" errors.
// A moderation block or a rate limit is re-raised immediately — sending a
// rejected prompt down the chain just pays for the same rejection three times.

import OpenAI, { toFile } from 'openai'
import { uploadImageFromBase64 } from '../../google-cloud-storage.js'
import { ProviderOutOfCreditError, isOpenAIOutOfCredit, type CreditProbeResult } from '../../provider-credit.js'
import { meterAppSpend } from '../../spend-meter.js'

export { isOpenAIOutOfCredit }

// Lazy: the OpenAI SDK throws at construction when the key is unset, and this
// module is now in the import graph of worker-helpers (every worker/test that
// never touches OpenAI). Only a call site that actually generates should need
// the key.
let _client: OpenAI | null = null
function client(): OpenAI {
  if (!_client) _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  return _client
}

/**
 * `xhigh` and `max` are GPT Image 2.5 additions. They cost more and take
 * longer; nothing defaults to them, but a call site that needs the detail (a
 * print-resolution design, a hero shot) can now ask without a code change.
 */
type Quality = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto'
type Background = 'opaque' | 'transparent' | 'auto'
/**
 * The three named sizes every gpt-image model supports, plus any
 * `WIDTHxHEIGHT` string — GPT Image 2.5 accepts arbitrary dimensions as long as
 * both sides are multiples of 16 and the aspect ratio stays between 1:3 and
 * 3:1. The loose arm is deliberately `(string & {})` so the three literals
 * still autocomplete.
 */
type ImageSize = '1024x1024' | '1536x1024' | '1024x1536' | 'auto' | (string & {})

/**
 * Preference order, best-first. 2.6 Flare leads: the same price as 2.5 at
 * quality high and about twice as fast (bake-off ab95e18d, 2026-11-04). The
 * models behind it are what this account was already running, so if 2.6 is not
 * on the key every pipeline quietly degrades to what it had yesterday instead
 * of failing.
 *
 * `complexity` is deliberately never sent: its default costs the same as low,
 * and low garbled a dense page 2 of 2 times in that bake-off.
 */
export const DEFAULT_OPENAI_IMAGE_CHAIN = ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-1'] as const

/**
 * What a low or medium call runs on. 2.6 only matches 2.5's price at high and
 * above: at medium it bills 3.3x the output tokens at the same size (real calls
 * in llm_spend, 2026-11-05), so a lane that picked medium to be cheap would lose
 * exactly that by moving.
 */
export const OPENAI_IMAGE_BUDGET_MODEL = 'gpt-image-2.5-flare'

/**
 * The precision half of the 2.5 pair — slower, aimed at detailed creative work.
 * Named here rather than sprinkled through call sites so there is one place to
 * change when the next one ships. Not a default: the on-person shot already
 * takes minutes, and Sunburst would make that worse.
 */
export const OPENAI_IMAGE_PRECISION_MODEL = 'gpt-image-2.5-sunburst'

/** `OPENAI_IMAGE_MODELS=a,b,c` overrides the order without a deploy. */
function parseChain(raw: string | undefined): string[] {
  const parsed = (raw || '').split(',').map((s) => s.trim()).filter(Boolean)
  return parsed.length ? parsed : [...DEFAULT_OPENAI_IMAGE_CHAIN]
}

export const OPENAI_IMAGE_MODEL_CHAIN: string[] = parseChain(process.env.OPENAI_IMAGE_MODELS)

/** The order to try for one call: a pinned model first, then the rest as fallbacks. */
export function resolveModelChain(pinned?: string, chain: string[] = OPENAI_IMAGE_MODEL_CHAIN): string[] {
  if (!pinned) return [...chain]
  return [pinned, ...chain.filter((m) => m !== pinned)]
}

const FULL_PRICE_TIERS: ReadonlySet<string> = new Set(['high', 'xhigh', 'max'])

/**
 * The order to try for a call at this quality. An unpinned low or medium call
 * sends 2.6 to the back of the line, so it runs on OPENAI_IMAGE_BUDGET_MODEL and
 * only reaches 2.6 if everything older is gone. `undefined` is high, the default
 * both run functions apply. A pin always wins: naming a model is deliberate.
 */
export function chainForQuality(
  quality: Quality | undefined,
  pinned?: string,
  chain: string[] = OPENAI_IMAGE_MODEL_CHAIN
): string[] {
  const ordered = resolveModelChain(pinned, chain)
  if (pinned || FULL_PRICE_TIERS.has(quality ?? 'high')) return ordered
  const isGpt26 = (m: string) => /gpt-image-2\.6/.test(m)
  return [...ordered.filter((m) => !isGpt26(m)), ...ordered.filter(isGpt26)]
}

/**
 * True only for "this account cannot use that model".
 *
 * The predicate this replaced matched the literal string `gpt-image-2` anywhere
 * in the message, which meant any error that happened to quote the model name —
 * a safety rejection, most obviously — was treated as a missing model and sent
 * the same prompt down the chain to be paid for again. Availability is a 404
 * (`model_not_found`), so that is what is matched.
 */
export function isModelUnavailable(err: any): boolean {
  const status = err?.status ?? err?.response?.status
  const code = err?.error?.code || err?.code || ''
  if (code === 'model_not_found') return true
  if (status && status !== 404) return false
  const msg = err?.error?.message || err?.message || ''
  return /does not exist|do not have access|model.*not.*found|invalid model|unknown model/i.test(msg)
}

/** True from GPT Image 2.5 on, which is what gained xhigh/max and free-form sizes. */
function takesFreeFormParams(model: string): boolean {
  return /gpt-image-2\.[5-9]/.test(model)
}

/**
 * Re-shape one request for the model that is actually about to run.
 *
 * The chain means a request built for GPT Image 2.5 or 2.6 can end up at GPT Image 2,
 * which rejects both of 2.5's additions — the `xhigh`/`max` quality tiers and
 * arbitrary `WIDTHxHEIGHT` sizes. Downgrading here keeps the fallback a
 * DEGRADE (a slightly less detailed image at a standard size) instead of a
 * hard failure, which is the whole promise the chain makes to its callers.
 */
export function paramsForModel(model: string, params: Record<string, unknown>): Record<string, unknown> {
  // input_fidelity is a gpt-image-1.x parameter. gpt-image-2 ignores it, and
  // gpt-image-2.5-flare REJECTS it outright — verified live 2026-09-24:
  // 400 invalid_input_fidelity_model (a third-party write-up claimed 2.5
  // honoured it; the API says otherwise). Strip it everywhere else.
  if ('input_fidelity' in params && !/^gpt-image-1/.test(model)) {
    const { input_fidelity: _dropped, ...rest } = params
    params = rest
  }
  if (takesFreeFormParams(model)) return params
  const out = { ...params }

  if (out.quality === 'xhigh' || out.quality === 'max') out.quality = 'high'

  const size = typeof out.size === 'string' ? out.size : ''
  const NAMED = ['1024x1024', '1536x1024', '1024x1536', 'auto']
  if (size && !NAMED.includes(size)) {
    const [w, h] = size.split('x').map(Number)
    // Nearest standard frame in the same orientation — a landscape request must
    // not silently come back portrait.
    out.size = !w || !h ? '1024x1024' : w > h ? '1536x1024' : h > w ? '1024x1536' : '1024x1024'
  }
  return out
}

/**
 * Models this key has been told it cannot use, and when we were told.
 *
 * Without this, leading the chain with a model the account lacks would add a
 * wasted 404 round-trip to EVERY image call in the system — on pipelines that
 * already take minutes and that this repo is actively trying to make faster.
 * Verified live 2026-09-09: this key sees gpt-image-1/1.5/2 but not 2.5, so
 * that is the live path, not a hypothetical one.
 *
 * The entry EXPIRES rather than being permanent, so a long-running worker picks
 * up newly-granted access on its own — access lands on OpenAI's side with no
 * deploy on ours, and nobody should have to remember to restart a worker to
 * benefit from it.
 */
const unavailableUntil = new Map<string, number>()
const UNAVAILABLE_TTL_MS = 6 * 60 * 60 * 1000

/** Exposed for tests; also handy from a REPL after an access change. */
export function clearModelAvailabilityCache(): void {
  unavailableUntil.clear()
}

function isKnownUnavailable(model: string, now: number): boolean {
  const until = unavailableUntil.get(model)
  if (until === undefined) return false
  if (until > now) return true
  unavailableUntil.delete(model)
  return false
}

/**
 * Walk the chain until a model answers. `call` is invoked once per model, so it
 * must be cheap to re-run — every caller below prepares its inputs (including
 * fetching source images) BEFORE handing the closure over.
 */
async function withModelChain<T>(
  chain: string[],
  call: (model: string) => Promise<T>,
  /**
   * A model the caller named explicitly. Always tried, even if it is cached as
   * unavailable: pinning is a deliberate act — typically the way someone checks
   * whether access has landed — and a cache that could not be challenged would
   * only clear itself on a TTL or a restart.
   */
  pinned?: string
): Promise<{ res: T; usedModel: string }> {
  const now = Date.now()
  // Never skip the last model either: if every entry is cached-unavailable (a
  // bad OPENAI_IMAGE_MODELS, or a key that lost access entirely) we still make
  // one real call and surface the real API error, rather than failing on stale
  // local bookkeeping.
  const live = chain.filter((m, i) => m === pinned || i === chain.length - 1 || !isKnownUnavailable(m, now))
  let lastErr: any
  for (const model of live) {
    try {
      const res = await call(model)
      // Answered — so any stale "unavailable" note about it is wrong.
      unavailableUntil.delete(model)
      return { res, usedModel: model }
    } catch (err: any) {
      // An empty wallet fails every model on the key alike, so it is never a
      // reason to walk the chain. Typed, so the job worker pauses the queue
      // instead of failing the job (task dbce13a8).
      if (isOpenAIOutOfCredit(err)) {
        throw new ProviderOutOfCreditError('openai', err?.message || 'OpenAI: no credits remaining', { status: err?.status, cause: err })
      }
      if (!isModelUnavailable(err)) throw err
      if (!unavailableUntil.has(model)) {
        console.warn(`[openai-image] ${model} is not available on this key — falling back (rechecking in 6h)`)
      }
      unavailableUntil.set(model, Date.now() + UNAVAILABLE_TTL_MS)
      lastErr = err
    }
  }
  throw lastErr ?? new Error('no OpenAI image model configured')
}

/**
 * Book one answered call into llm_spend (task 59895fbb): the model that ran, the
 * quality and size it was actually sent (after paramsForModel), its token counts.
 * Called the moment the chain returns, before the picture is read or stored, so
 * a store or upload failure after it still leaves the paid call on the books.
 */
async function bookImageCall(action: string, usedModel: string, base: Record<string, unknown>, res: any): Promise<void> {
  const sent = paramsForModel(usedModel, base)
  const images = Array.isArray(res?.data) && res.data.length > 0 ? res.data.length : Number(sent.n) || 1
  await meterAppSpend({
    action,
    kind: 'openai-image',
    model: usedModel,
    quality: typeof sent.quality === 'string' ? sent.quality : null,
    size: typeof sent.size === 'string' ? sent.size : null,
    usage: res?.usage,
    images,
  })
}

function rand(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 8)}`
}

async function persistB64(b64: string, objectPath?: string, userId?: string): Promise<string> {
  const path = objectPath || `users/${userId || 'anon'}/ai-generated/premium-${rand()}.png`
  const { publicUrl } = await uploadImageFromBase64(`data:image/png;base64,${b64}`, path)
  return publicUrl
}

export interface OpenAIImageOpts {
  prompt: string
  userId?: string
  /** Custom GCS object path; defaults to users/<userId>/ai-generated/...  */
  objectPath?: string
  background?: Background
  size?: ImageSize
  quality?: Quality
  /**
   * OpenAI content filter strictness. The standard ('auto') filter
   * false-positives on benign stylized design work (verified live 2026-08-20:
   * it blocked an edit referencing our own mascot PNG). House pipelines pass
   * 'low'; consumer-facing paths keep the default.
   */
  moderation?: 'auto' | 'low'
  /** Try this model first (e.g. OPENAI_IMAGE_PRECISION_MODEL); the chain stays as the fallback. */
  model?: string
  /** The llm_spend action this call books under (app:imagine-this-printed/<action>). Default 'image-generate'. */
  spendAction?: string
}

/** Text-to-image, walking the model chain (see the header). */
export async function runOpenAIImage(opts: OpenAIImageOpts): Promise<{ url: string; modelId: string }> {
  const base = {
    prompt: opts.prompt,
    n: 1,
    size: opts.size || '1024x1024',
    quality: opts.quality || 'high',
    background: opts.background || 'opaque',
    output_format: 'png',
    ...(opts.moderation ? { moderation: opts.moderation } : {}),
  }
  const { res, usedModel } = await withModelChain(
    chainForQuality(opts.quality, opts.model),
    (model) => client().images.generate({ model, ...paramsForModel(model, base) } as any),
    opts.model
  )
  await bookImageCall(opts.spendAction || 'image-generate', usedModel, base, res)
  const b64 = (res as any).data?.[0]?.b64_json
  if (!b64) throw new Error(`${usedModel}: no image returned`)
  const url = await persistB64(b64, opts.objectPath, opts.userId)
  return { url, modelId: `openai/${usedModel}` }
}

/**
 * Has the wallet been topped up? The image queue's resume check while it is
 * paused on an OpenAI no-credits error (services/image-credit-outage.ts runs it
 * every few minutes). One low-quality square on the same key and chain the
 * real work uses: a refused call costs nothing, so only the probe that finds
 * credit back is billed, and nothing is stored. Only a rendered image counts as
 * "back"; anything else that is not a credit refusal is inconclusive.
 */
export async function probeOpenAIImageCredit(): Promise<CreditProbeResult> {
  if (!process.env.OPENAI_API_KEY) return { outcome: 'inconclusive', detail: 'OPENAI_API_KEY missing' }
  const base = { prompt: 'a plain light grey square', n: 1, size: '1024x1024', quality: 'low', output_format: 'png' }
  try {
    const { res, usedModel } = await withModelChain(
      chainForQuality('low'),
      (model) => client().images.generate({ model, ...paramsForModel(model, base) } as any)
    )
    await bookImageCall('credit-probe', usedModel, base, res)
    return { outcome: 'ok', detail: `${usedModel} rendered a test image` }
  } catch (err: any) {
    if (err instanceof ProviderOutOfCreditError) return { outcome: 'out_of_credit', detail: err.message.slice(0, 200) }
    return { outcome: 'inconclusive', detail: String(err?.message || err).slice(0, 200) }
  }
}

export interface OpenAIEditOpts {
  /** Source image (the design to edit). */
  sourceUrl: string
  /** Optional extra reference images (multi-image compositing). */
  refUrls?: string[]
  prompt: string
  userId?: string
  objectPath?: string
  /** Edits omit background by default so the source's background is preserved. */
  background?: Background
  size?: ImageSize
  quality?: Quality
  /** See OpenAIImageOpts.moderation. */
  moderation?: 'auto' | 'low'
  /** Try this model first (e.g. OPENAI_IMAGE_PRECISION_MODEL); the chain stays as the fallback. */
  model?: string
  /**
   * Inpainting mask: a PNG the SAME size as the source whose fully transparent
   * pixels mark where the model may paint. OpenAI applies it to the first image
   * only, so callers pass no refUrls alongside it (flare-studio.ts enforces).
   */
  mask?: Buffer
  /**
   * The source's bytes when the caller already has them (a mask must match the
   * source exactly, so the masked path hands over the PNG it measured).
   */
  sourceBuffer?: Buffer
  /**
   * How hard the model holds the input's detail — gpt-image-1.x ONLY.
   * paramsForModel strips it for every other model (2.5-flare rejects it).
   */
  inputFidelity?: 'high' | 'low'
  /** Variations in one call (1-10 on the API; callers cap lower). */
  n?: number
  /** The llm_spend action this call books under (app:imagine-this-printed/<action>). Default 'image-edit'. */
  spendAction?: string
}

async function urlToFile(url: string, idx: number): Promise<any> {
  const resp = await fetch(url)
  if (!resp.ok) throw new Error(`edit source fetch ${resp.status}`)
  const buf = Buffer.from(await resp.arrayBuffer())
  const ct = resp.headers.get('content-type') || 'image/png'
  const ext = ct.includes('jpeg') ? 'jpg' : ct.includes('webp') ? 'webp' : 'png'
  return toFile(buf, `edit-src-${idx}.${ext}`, { type: ct })
}

/** Image+prompt edit / compositing, walking the model chain (see the header). */
export async function editOpenAIImage(opts: OpenAIEditOpts): Promise<{ url: string; path: string; modelId: string }> {
  const [first] = await editOpenAIImageMany({ ...opts, n: 1 })
  return first
}

/**
 * The full edit surface: mask, reference images and n variations. Every output is
 * stored; with n > 1 the objectPath (when given) gets a -<i> suffix per image.
 */
export async function editOpenAIImageMany(
  opts: OpenAIEditOpts
): Promise<Array<{ url: string; path: string; modelId: string }>> {
  const urls = [opts.sourceUrl, ...(opts.refUrls ?? [])]
  // Fetched ONCE, ahead of the chain: a fallback that re-downloaded every
  // reference image would triple the egress on a compositing call.
  const files = await Promise.all(
    urls.map((u, i) =>
      i === 0 && opts.sourceBuffer
        ? toFile(opts.sourceBuffer, 'edit-src-0.png', { type: 'image/png' })
        : urlToFile(u, i)
    )
  )
  const n = Math.max(1, Math.min(10, Math.floor(opts.n ?? 1)))
  const base: Record<string, unknown> = {
    image: files.length === 1 ? files[0] : files,
    prompt: opts.prompt,
    n,
    size: opts.size || '1024x1024',
    quality: opts.quality || 'high',
  }
  if (opts.background) base.background = opts.background
  if (opts.moderation) base.moderation = opts.moderation
  if (opts.inputFidelity) base.input_fidelity = opts.inputFidelity
  if (opts.mask) base.mask = await toFile(opts.mask, 'mask.png', { type: 'image/png' })

  const { res, usedModel } = await withModelChain(
    chainForQuality(opts.quality, opts.model),
    (model) => client().images.edit({ model, ...paramsForModel(model, base) } as any),
    opts.model
  )
  await bookImageCall(opts.spendAction || 'image-edit', usedModel, base, res)
  const data: any[] = (res as any).data ?? []
  const b64s = data.map((d) => d?.b64_json).filter(Boolean) as string[]
  if (b64s.length === 0) throw new Error(`${usedModel} edit: no image returned`)
  const stamp = rand()
  return Promise.all(
    b64s.map(async (b64, i) => {
      const fallback = `users/${opts.userId || 'anon'}/edited/edit-${stamp}${b64s.length > 1 ? `-${i}` : ''}.png`
      const path = opts.objectPath
        ? b64s.length > 1
          ? opts.objectPath.replace(/(\.png)?$/, `-${i}.png`)
          : opts.objectPath
        : fallback
      const { publicUrl } = await uploadImageFromBase64(`data:image/png;base64,${b64}`, path)
      return { url: publicUrl, path, modelId: `openai/${usedModel}` }
    })
  )
}
