// One llm_spend row per paid picture call the store makes (task 59895fbb).
//
// The store never wrote llm_spend and kept no vendor cost on its picture jobs
// (ai_jobs has no cost column; Flare Lab logged op, quality and size only), so
// the credit price table had to cost members' pictures from our own calls on
// the same settings. Now each paid call books what the vendor answered (token
// counts, a Replicate prediction's numbers) at
//   POST https://davidtrinidad.com/api/sifu/app-spend
// with the store's Sifu app token (SIFU_APP_TOKEN, the vault's
// SIFU_APP_TOKEN_IMAGINE_THIS_PRINTED). davidtrinidad.com prices it with its
// one meter (src/lib/llm-meter.ts there); the store holds no price for the books.
//
// The row's caller is "app:imagine-this-printed/<action>", quality and size in
// its detail. Privacy: nothing here takes a name, a prompt or a member's words.
// Only the action, the model, a quality, a WIDTHxHEIGHT size, counts, short
// codes and the vendor's own job id are sent, and the door refuses anything else.
//
// Book the call the moment it returns, before anything else can fail. It never
// throws: 8 seconds at most, then the job goes on without its row (logged).
// No SIFU_APP_TOKEN (tests, a local run without one) = nothing sent.

const APP = 'imagine-this-printed'
const spendUrl = () => process.env.SIFU_SPEND_URL || 'https://davidtrinidad.com/api/sifu/app-spend'

export type ImageUsage = {
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: { text_tokens?: number; image_tokens?: number }
}

/** What Replicate's SDK hands the progress callback: only these fields are ever read. */
export type ReplicatePredictionLike = {
  id?: string
  status?: string
  model?: string
  created_at?: string
  metrics?: Record<string, unknown>
}

export type AppSpend = {
  /** The action, lower case with dashes, e.g. "flare-sticker", "bg-removal-designer". */
  action: string
  model: string
  quality?: string | null
  size?: string | null
  ref?: string | null
} & (
  | { kind: 'openai-image'; usage?: ImageUsage | null; images?: number }
  | { kind: 'replicate'; prediction: ReplicatePredictionLike }
)

export type SpendBooked = { ok: true; id: number | null; usd: number } | { ok: false; status: number | null; error: string }

/** Lower-case dashes, at most 48 characters: the shape the door takes for an action. Exported for tests. */
export function spendAction(...parts: Array<string | null | undefined>): string {
  return parts
    .filter(Boolean)
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '') || 'image'
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/** Only the counts of an images answer's usage block. Exported for tests. */
export function usageCounts(usage: ImageUsage | null | undefined): ImageUsage | null {
  if (!usage || typeof usage.output_tokens !== 'number') return null
  return {
    input_tokens: num(usage.input_tokens),
    output_tokens: num(usage.output_tokens),
    input_tokens_details: { text_tokens: num(usage.input_tokens_details?.text_tokens), image_tokens: num(usage.input_tokens_details?.image_tokens) },
  }
}

/** A prediction's id, status, model and numeric metrics: never its input, which holds the prompt. Exported for tests. */
export function predictionCodes(p: ReplicatePredictionLike): ReplicatePredictionLike {
  const metrics: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(p.metrics ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) metrics[k] = v
  }
  return { id: p.id, status: p.status, model: p.model, created_at: p.created_at, metrics }
}

/** The body sent for one paid call. Exported for tests. */
export function spendBody(spend: AppSpend): Record<string, unknown> {
  const base = {
    app: APP,
    action: spendAction(spend.action),
    kind: spend.kind,
    model: spend.model,
    quality: spend.quality ?? null,
    size: spend.size ?? null,
    ref: spend.ref ?? null,
  }
  if (spend.kind === 'openai-image') return { ...base, usage: usageCounts(spend.usage), images: spend.images ?? 1 }
  return { ...base, prediction: predictionCodes(spend.prediction) }
}

/** Book one paid call. Never throws. */
export async function meterAppSpend(spend: AppSpend, fetchImpl: typeof fetch = fetch): Promise<SpendBooked> {
  const token = process.env.SIFU_APP_TOKEN?.trim()
  if (!token) return { ok: false, status: null, error: 'no_app_token' }
  try {
    const res = await fetchImpl(spendUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sifu-app-token': token },
      body: JSON.stringify(spendBody(spend)),
      signal: AbortSignal.timeout(8_000),
    })
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; id?: number; usd?: number; error?: string }
    if (res.ok && body.ok) return { ok: true, id: typeof body.id === 'number' ? body.id : null, usd: Number(body.usd) || 0 }
    console.warn(`[spend-meter] ${spend.action} was not booked: ${res.status} ${body.error ?? ''}`.trim())
    return { ok: false, status: res.status, error: body.error ?? 'refused' }
  } catch (err: any) {
    console.warn(`[spend-meter] ${spend.action} was not booked: ${err?.name || 'error'}`)
    return { ok: false, status: null, error: 'unreachable' }
  }
}
