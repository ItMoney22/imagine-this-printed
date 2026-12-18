// Step Flow reducer — the single state machine StepFlowBuilder and every step
// component read from. Design intent (docs/plans/2026-09-01-imagine-studio-
// step-flow-plan.md, "Track C"): "server step_flow.approvals is the source of
// truth after every write; a step is reachable only when the previous
// approval is stamped." In practice that means every write a step component
// makes is followed by a fresh `GET /:id/step` + a HYDRATE dispatch — this
// reducer never hand-rolls an optimistic update to step_flow itself.
//
// Two edges in the chain (design→garments, mockups→listing) don't have a
// dedicated "stamp this approval" route in the shared contract table
// (only garments→mockups via POST .../step/garments and listing→etsy via
// POST .../step/publish explicitly say they stamp an approval). For those two
// this reducer uses a concrete, resumable signal instead of an approval
// string: a no-bg asset existing (rembg landed) gates Garments, and "every
// fired shot is approved or explicitly skipped" gates Listing — a bare
// `failed` status does NOT count on its own; the admin has to hit Skip
// (which persists server-side via ShotState.skipped) so nothing silently
// ships without that shot.
//
// design→garments is a NOBG-ONLY gate — it deliberately does NOT also accept
// approvals.design as a fallback. The backend stamps approvals.design at
// select-design time, BEFORE the rembg job that strips the background even
// starts, so trusting that stamp would unlock Garments (and let color-advice
// measure the artwork) while "Removing the background…" is still running —
// the color scoring would run against the solid-background source instead of
// the transparent print file. mockups→listing keeps its approvals.mockups
// fallback, in case the backend ends up stamping it after all.
import type {
  CastingDecision,
  ColorAdvice,
  DesignCandidate,
  InspirationAnalysis,
  InspirationBreakdown,
  InspirationChoices,
  InspirationQuestion,
  LetteringStyleId,
  PrintAdvice,
  PrintFile,
  PrintFileOptions,
  SelectedInspiration,
  SelectedPhrase,
  ShotKey,
  ShotState,
  StepFlowAsset,
  StepFlowGarmentId,
  StepFlowGetResponse,
  StepFlowJob,
  StepFlowMeta,
  StepFlowProductKind,
  StepFlowProductSnapshot,
  StepId,
  SuggestedPrintOptions,
} from './types'
import { STEP_ORDER } from './types'

// Re-exported so step components can pull everything they need (reducer
// state/actions AND the wire types they render) from this one module.
export type {
  CastingDecision,
  ColorAdvice,
  DesignCandidate,
  InspirationAnalysis,
  InspirationBreakdown,
  InspirationChoices,
  InspirationQuestion,
  LetteringStyleId,
  PrintAdvice,
  PrintFile,
  PrintFileOptions,
  SelectedInspiration,
  SelectedPhrase,
  ShotKey,
  ShotState,
  StepFlowAsset,
  StepFlowGetResponse,
  StepFlowJob,
  StepFlowMeta,
  StepFlowProductKind,
  StepFlowProductSnapshot,
  StepId,
  SuggestedPrintOptions,
}

export interface StepFlowState {
  step: StepId
  productId: string | null
  product: StepFlowProductSnapshot | null
  assets: StepFlowAsset[]
  jobs: StepFlowJob[]
  stepFlow: StepFlowMeta | null
  /** Idea textarea draft, before a brief/product exists. */
  idea: string
  /** The phrase chosen on the Idea step (a Mrs. Imagine chip, or typed by
   *  hand) — carried into `stepFlow.brief(idea, phrase)`. Null means no
   *  phrase was added. This is the pre-brief selection only; once a brief
   *  comes back, the phrase that was actually baked into the design lives on
   *  `stepFlow.brief.phrase` instead (see DesignStep's Tweak, which reads it
   *  off the existing brief so a re-brief carries the same phrase forward). */
  phrase: SelectedPhrase | null
  /** The inspiration reference pinned on the Idea step (an uploaded/pasted
   *  image Mrs. Imagine broke down, plus the admin's keep/change choices) —
   *  carried into `stepFlow.brief(idea, phrase, inspiration)` and
   *  `createStepFlowProduct`. Null means the idea wasn't started from a
   *  reference image. Restored on HYDRATE from `stepFlow.brief.inspiration`
   *  so a resumed draft still shows its "Inspired by" chip. */
  inspiration: SelectedInspiration | null
  /** Garment (tee/hoodie) vs. metal print (design doc §14) — set from the
   *  Idea step's product-kind chip row before a product exists, and
   *  reconciled from the server on every HYDRATE (`step_flow.productKind`,
   *  or `brief.productKind` for an older/plain response) so a resumed metal
   *  draft branches Design/Garments/Mockups correctly. Defaults to
   *  'garment' — every product created before this field existed reads the
   *  same as it always has. */
  productKind: StepFlowProductKind
  /** Garment the flow was SEEDED with, when it started from one of Mrs.
   *  Imagine's scout picks (`?kind=` on the builder URL). The Idea step's
   *  chip row is local UI state, so without this a pick for a hoodie would
   *  open on the tee chip and quietly become a tee. Null for a flow David
   *  started himself — the chip then defaults the way it always has. */
  seedGarment: StepFlowGarmentId | null
  /** The stops THIS lane runs, in order (types.ts: ADMIN_STEP_ORDER /
   *  CUSTOMER_STEP_ORDER). Reachability and "how far can we jump" are
   *  answered against this, not against a module-level constant — otherwise
   *  the customer lane, which has no Etsy stop, would resolve its furthest
   *  reachable step to `etsy` the moment the listing was approved and land
   *  the builder on a step it cannot render. */
  steps: StepId[]
  loading: boolean
  error: string | null
}

export const initialStepFlowState: StepFlowState = {
  step: 'idea',
  productId: null,
  product: null,
  assets: [],
  jobs: [],
  stepFlow: null,
  idea: '',
  phrase: null,
  inspiration: null,
  productKind: 'garment',
  seedGarment: null,
  steps: STEP_ORDER,
  loading: false,
  error: null,
}

/** Seed state for a lane — `useReducer(stepFlowReducer, lane.steps, initialStateFor)`. */
export const initialStateFor = (steps: StepId[]): StepFlowState => ({ ...initialStepFlowState, steps })

export type StepFlowAction =
  | { type: 'RESET' }
  | { type: 'SET_IDEA'; idea: string }
  | { type: 'SET_PHRASE'; phrase: SelectedPhrase | null }
  | { type: 'SET_INSPIRATION'; inspiration: SelectedInspiration | null }
  | { type: 'SET_PRODUCT_KIND'; productKind: StepFlowProductKind }
  /** Open the flow on a Mrs. Imagine scout pick: her idea text, and the
   *  product she pitched it for. Never touches a loaded product — seeding
   *  only makes sense before anything exists (StepFlowBuilder guards on
   *  productId), so this is a pre-brief convenience, not a state change the
   *  server ever sees. */
  | { type: 'SEED'; idea: string; productKind: StepFlowProductKind; garment?: StepFlowGarmentId | null }
  | { type: 'PRODUCT_CREATED'; productId: string }
  /** advance:true jumps the visible step to the furthest one now reachable
   *  (an initial resume load, or right after the admin's own write/approve).
   *  advance:false (the default — background polling) only ever refreshes the
   *  data in place; it never pulls the admin forward or pushes them back. */
  | { type: 'HYDRATE'; response: StepFlowGetResponse; advance?: boolean }
  | { type: 'GO_TO_STEP'; step: StepId }
  | { type: 'SET_LOADING'; loading: boolean }
  | { type: 'SET_ERROR'; error: string | null }

// ---------------------------------------------------------------------------
// Selectors / gating — pure functions so they're independently testable.
// ---------------------------------------------------------------------------

export function getApprovals(state: Pick<StepFlowState, 'stepFlow'>) {
  return state.stepFlow?.approvals ?? {}
}

/** Newest `kind:'nobg'` asset (the rembg output), or null if it hasn't landed. */
export function getNobgAsset(state: Pick<StepFlowState, 'assets'>): StepFlowAsset | null {
  const nobg = state.assets.filter((a) => a.kind === 'nobg' && a.url)
  if (nobg.length === 0) return null
  return [...nobg].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0]
}

/** The generated "takes" the Design step picks from (kind:'source', asset_role:'design'). */
export function getDesignCandidates(state: Pick<StepFlowState, 'assets'>): DesignCandidate[] {
  return state.assets
    .filter((a) => a.kind === 'source' && a.asset_role === 'design' && a.url)
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
    .map((a) => ({
      assetId: a.id,
      url: a.url as string,
      label: a.metadata?.model_name,
      // model_id, NOT model_name: every generator writes model_id, only some
      // write model_name, so reading the friendly name alone left the Design
      // step with no provenance at all for most takes (David 2026-09-11: "i
      // have no clue what generated the main designs").
      engine: typeof a.metadata?.model_id === 'string' ? a.metadata.model_id : undefined,
    }))
}

/** Job types the Design step's own generation (single-model and the
 *  admin/creator multi-model fan-out) runs under. */
const DESIGN_JOB_TYPES = new Set(['replicate_image', 'replicate_image_v2'])

/**
 * The newest design-generation job that failed outright — used to offer a
 * rephrase path when there is NO successful take to show for it (`
 * getDesignCandidates` came back empty). Without this, a first-attempt
 * refusal (the image model's own safety filter, not a server/network error)
 * left the Design step showing the generic "No design on this product yet"
 * panel with no explanation and, since Tweak is only offered once a
 * candidate exists to tweak from, no way to even retry with different wording.
 */
export function getFailedDesignJob(state: Pick<StepFlowState, 'jobs'>): StepFlowJob | undefined {
  return [...state.jobs]
    .filter((j) => DESIGN_JOB_TYPES.has(j.type) && j.status === 'failed')
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0]
}

/**
 * Replicate's content-safety refusal — documented in this codebase as error
 * code E005 (see docs/FLUX2_SINGLE_CALL_GRADING_REPORT.md and
 * scripts/ab-mockup-flux2.mjs's "flagged as sensitive (E005)") — surfaces as
 * ordinary prose inside `job.error`, not a structured field: e.g. `replicate
 * black-forest-labs/flux-2-pro failed: NSFW content detected in the
 * generated image` or `...flagged as sensitive (E005)`. Matched loosely on
 * purpose and kept provider-agnostic (also covers OpenAI-style "content
 * policy" refusals) — providers reword this without warning, a false
 * negative here just falls back to the generic failure panel, but a false
 * positive would wrongly tell someone their idea was flagged.
 */
export function isSensitivePromptError(message: string | null | undefined): boolean {
  if (!message) return false
  return /e005|flagged as sensitive|sensitive content|nsfw|content polic|safety system|content moderation/i.test(message)
}

// A handful of generically high-risk words worth stripping outright — never
// an attempt to guess what specifically tripped a given refusal.
const GENERICALLY_RISKY_WORDS = /\b(gun|knife|blood|gore|nude|naked|sexy|violent|weapon|drugs?|kill(?:ing)?)\b/gi

/**
 * A generic, non-judgemental first pass at softening a design prompt the
 * image model's safety filter refused (Replicate's E005 / an NSFW-worded
 * refusal). Deliberately does NOT try to guess what specifically tripped the
 * refusal — providers' safety filters false-positive on plenty of ordinary
 * prompts (see FANOUT_EXCLUDE / the flux-2-pro E005 notes in
 * backend/services/image-flow) — it only strips a short list of generically
 * risky words and appends a neutral "wholesome, family-friendly" framing
 * clause that nudges the SAME idea toward a safer read. This is a starting
 * point loaded into an editable textarea, never applied silently — the
 * user's own rewrite is still the real fix for anything this doesn't catch.
 */
export function softenDesignPrompt(prompt: string): string {
  const stripped = prompt.replace(GENERICALLY_RISKY_WORDS, '').replace(/\s{2,}/g, ' ').trim()
  const base = stripped || prompt.trim()
  if (/wholesome|family[- ]friendly/i.test(base)) return base
  return `${base}, wholesome and family-friendly, non-offensive, playful cartoon style`
}

function jobStatusToShotStatus(status: StepFlowJob['status']): ShotState['status'] | null {
  switch (status) {
    case 'succeeded':
      return 'done'
    case 'failed':
      return 'failed'
    case 'running':
      return 'running'
    case 'queued':
      return 'queued'
    default:
      return null
  }
}

/** Backfill a shot's `url` from the assets array when only an `assetId` is set. */
export function resolveShotUrl(shot: ShotState, assets: StepFlowAsset[]): string | undefined {
  if (shot.url) return shot.url
  if (shot.assetId) return assets.find((a) => a.id === shot.assetId)?.url ?? undefined
  return undefined
}

/**
 * Merge `step_flow.shots` with the `assets`/`jobs` GET /:id/step also returns:
 * backfill a missing `url` from the matching asset, and prefer a fresher
 * status read straight off the shot's own job row when one exists (covers the
 * gap between a worker finishing a job and the next server-side step_flow
 * write re-deriving shots[key].status).
 */
export function mergeShots(
  shots: Partial<Record<ShotKey, ShotState>> | undefined,
  assets: StepFlowAsset[],
  jobs: StepFlowJob[]
): Partial<Record<ShotKey, ShotState>> {
  const out: Partial<Record<ShotKey, ShotState>> = {}
  for (const key of Object.keys(shots ?? {}) as ShotKey[]) {
    const shot = shots?.[key]
    if (!shot) continue
    const job = shot.jobId ? jobs.find((j) => j.id === shot.jobId) : undefined
    const derivedStatus = job ? jobStatusToShotStatus(job.status) : null
    out[key] = {
      ...shot,
      url: resolveShotUrl(shot, assets),
      status: derivedStatus ?? shot.status,
      error: job?.status === 'failed' ? job.error ?? shot.error : shot.error,
    }
  }
  return out
}

export function getShots(
  state: Pick<StepFlowState, 'stepFlow' | 'assets' | 'jobs'>
): Partial<Record<ShotKey, ShotState>> {
  return mergeShots(state.stepFlow?.shots, state.assets, state.jobs)
}

/** True once every fired shot is explicitly settled — approved, or skipped
 *  (the server's persisted ShotState.skipped flag). A bare `failed` status
 *  does NOT count on its own: a failed shot blocks the flow until the admin
 *  hits Skip, so nothing silently ships without that shot. */
export function areMockupsResolved(state: Pick<StepFlowState, 'stepFlow' | 'assets' | 'jobs'>): boolean {
  const shots = getShots(state)
  const entries = Object.values(shots).filter((s): s is ShotState => !!s)
  if (entries.length === 0) return false
  return entries.every((s) => s.approved || s.skipped === true)
}

/** The job types this flow actually queues — filters out any stray row from
 *  another feature so it can never keep the poll loop alive. The backend
 *  inserts the background-removal job as type 'replicate_rembg' (see
 *  backend/routes/admin/ai-products-step-flow.ts and DesignStep.tsx's own
 *  'replicate_rembg' filter) — 'replicate_remove_bg' was never actually
 *  produced, so without 'replicate_rembg' here polling stopped mid-rembg and
 *  the Design step sat on "Removing the background…" forever even after the
 *  server finished. Both names are kept — 'replicate_remove_bg' costs nothing
 *  to leave in case some path still emits it. */
const FLOW_JOB_TYPES = new Set([
  'replicate_image_v2',
  'replicate_remove_bg',
  'replicate_rembg',
  'replicate_mockup_v2',
  'step_flow_model_shot',
])

/**
 * Where the ITC for a failed picture is: 'coming' until the server has settled
 * the charge, then 'back'. Null when none was taken for it (the admin lane), or
 * when the server could not tell. A refund waits for every picture the same
 * charge paid for, so a failed card can read 'coming' while the rest render.
 */
export function failedPictureRefund(job: StepFlowJob | undefined): 'coming' | 'back' | null {
  if (job?.status !== 'failed' || !job.input?.itc_charge_id) return null
  const outcome = job.input.itc_charge_settled?.outcome
  if (!outcome) return 'coming'
  return outcome === 'refunded' || outcome === 'already_refunded' ? 'back' : null
}

/** Changes whenever this build spends ITC or gets some back. */
export function itcMoves(jobs: StepFlowJob[]): string {
  return jobs
    .filter((j) => j.input?.itc_charge_id)
    .map((j) => `${j.id}${j.input?.itc_charge_settled ? ':settled' : ''}`)
    .sort()
    .join()
}

/** A refund lands within seconds. Past this the page stops asking, so one that
 *  cannot land does not keep it polling for as long as the tab is open. */
const REFUND_WAIT_MS = 10 * 60 * 1000

/** True while any job or shot is still in flight, or a failed one's ITC is on
 *  its way back — the poll loop's condition. */
export function hasNonTerminalWork(state: Pick<StepFlowState, 'stepFlow' | 'assets' | 'jobs'>): boolean {
  if (state.jobs.some((j) => FLOW_JOB_TYPES.has(j.type) && (j.status === 'queued' || j.status === 'running'))) return true
  if (state.jobs.some((j) => failedPictureRefund(j) === 'coming' && Date.now() - Date.parse(j.updated_at) < REFUND_WAIT_MS)) return true
  const shots = getShots(state)
  // `details` is rendered synchronously by the server once the `product`
  // shot lands an asset (see plan "Job conventions") — it has no job row of
  // its own. If `product` failed, `details` is orphaned: stuck `queued`
  // forever with nothing that will ever resolve it, so it must not keep the
  // poll loop running (MockupStep's Skip button is what clears it for good).
  const productFailed = shots.product?.status === 'failed'
  return Object.entries(shots).some(([key, s]) => {
    if (!s) return false
    if (key === 'details' && productFailed) return false
    return s.status === 'queued' || s.status === 'running'
  })
}

/**
 * Reachability, step by step. `idea` is always reachable; every later step
 * needs its predecessor's exit condition. `design`, `garments` and `listing`
 * don't have a documented approval stamp in the shared contract (see file
 * header): `design` uses the nobg asset alone (no approval fallback — it's
 * stamped too early to trust), `garments` and `listing` use a concrete
 * fallback signal alongside the approval string.
 *
 * Metal prints (design doc §14) are the one exception to the `design` rule:
 * `select-design` never queues rembg for a metal product — no nobg asset
 * will EVER exist — so waiting on it would strand a metal draft on the
 * Design step forever. There the backend's `approvals.design` stamp IS
 * trustworthy (nothing async is still running underneath it), so metal uses
 * it directly instead of the nobg-asset signal.
 */
export function canReachStep(
  state: Pick<StepFlowState, 'productId' | 'stepFlow' | 'assets' | 'jobs' | 'productKind'> & { steps?: StepId[] },
  step: StepId
): boolean {
  const order = state.steps ?? STEP_ORDER
  const idx = order.indexOf(step)
  // A step this lane doesn't run is never reachable — the customer lane's
  // Etsy stop, which has no route behind it either.
  if (idx < 0) return false
  if (idx === 0) return true
  const approvals = getApprovals(state)
  switch (order[idx - 1]) {
    case 'idea':
      return !!state.productId
    case 'design':
      if (state.productKind === 'metal') return !!approvals.design
      // No approvals.design fallback — see the file header. The nobg asset
      // landing is the only trustworthy signal that the background has
      // actually been stripped.
      return getNobgAsset(state) !== null
    case 'garments':
      return !!approvals.garments || !!state.stepFlow?.garment || !!state.stepFlow?.sizes?.length
    case 'mockups':
      return !!approvals.mockups || areMockupsResolved(state)
    case 'listing':
      return !!approvals.listing
    default:
      return false
  }
}

export function furthestReachableStep(
  state: Pick<StepFlowState, 'productId' | 'stepFlow' | 'assets' | 'jobs' | 'productKind'> & { steps?: StepId[] }
): StepId {
  let result: StepId = 'idea'
  for (const step of state.steps ?? STEP_ORDER) {
    if (canReachStep(state, step)) result = step
    else break
  }
  return result
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export function stepFlowReducer(state: StepFlowState, action: StepFlowAction): StepFlowState {
  switch (action.type) {
    // Keeps the lane's step list. Losing it here would silently hand a
    // customer the staff flow (Etsy hex and all) the moment they started a
    // second build without reloading the page.
    case 'RESET':
      return { ...initialStepFlowState, steps: state.steps }

    case 'SET_IDEA':
      return { ...state, idea: action.idea }

    case 'SET_PHRASE':
      return { ...state, phrase: action.phrase }

    case 'SET_INSPIRATION':
      return { ...state, inspiration: action.inspiration }

    case 'SET_PRODUCT_KIND':
      return { ...state, productKind: action.productKind }

    case 'SEED':
      return {
        ...state,
        idea: action.idea,
        productKind: action.productKind,
        seedGarment: action.garment ?? null,
      }

    case 'PRODUCT_CREATED': {
      const next = { ...state, productId: action.productId, loading: false, error: null }
      return { ...next, step: furthestReachableStep(next) }
    }

    case 'HYDRATE': {
      const next: StepFlowState = {
        ...state,
        productId: action.response.product?.id ?? state.productId,
        product: action.response.product,
        assets: action.response.assets ?? [],
        jobs: action.response.jobs ?? [],
        stepFlow: action.response.step_flow,
        // Resume-by-productId: a draft born from an inspiration upload has
        // its reference pinned on the brief — restore it into UI state so
        // the "Inspired by" chip reappears instead of the admin losing track
        // of what the idea was started from.
        inspiration: action.response.step_flow?.brief?.inspiration ?? state.inspiration,
        // Same resume treatment as inspiration above, for the phrase (+ its
        // lettering style) that was actually baked into the design — a
        // draft resumed past the Idea step still shows what text/style was
        // rendered if the admin navigates back to review it.
        phrase: action.response.step_flow?.brief?.phrase ?? state.phrase,
        // Metal vs. garment (design doc §14) — prefer the top-level
        // `step_flow.productKind` GET /:id/step returns; fall back to
        // `brief.productKind` for a response that only carries it there;
        // otherwise keep whatever the Idea step's chip already set.
        productKind: action.response.step_flow?.productKind ?? action.response.step_flow?.brief?.productKind ?? state.productKind,
        loading: false,
        error: null,
      }
      if (action.advance) {
        return { ...next, step: furthestReachableStep(next) }
      }
      // Passive/poll refresh: never leave the admin stranded on a step that
      // just became unreachable (shouldn't normally happen), but otherwise
      // leave their place in the flow alone — new shot statuses update the
      // cards in place without yanking the view forward or back.
      return { ...next, step: canReachStep(next, state.step) ? state.step : furthestReachableStep(next) }
    }

    case 'GO_TO_STEP':
      return canReachStep(state, action.step) ? { ...state, step: action.step } : state

    case 'SET_LOADING':
      return { ...state, loading: action.loading }

    case 'SET_ERROR':
      return { ...state, error: action.error, loading: false }

    default:
      return state
  }
}
