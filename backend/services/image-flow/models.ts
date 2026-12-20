// Image-flow model registry.
// Ported from david-trinidad-com (Watchtower) at src/modules/image-flow/lib/models.ts
// with ITP additions: openai/gpt-image-2 (default for ITP product builder).

// 'openai' models run against the OpenAI API directly (David 2026-08-20:
// house designs are OpenAI-direct — no Replicate markup, no shared queue, no
// burst-1 rate limit). Dispatch happens in worker-helpers.runRegisteredModel.
export type Provider = 'replicate' | 'openai'

export type ModelTier =
  | 'draft'
  | 'workhorse'
  | 'hero'
  | 'text-in-image'
  | 'vector'
  | 'edit'
  | 'mockup'
  | 'upscale'
  | 'bg'

export type Strength =
  | 'fast-draft'
  | 'photoreal-people'
  | 'photoreal-product'
  | 'stylized'
  | 'concept-art'
  | 'text-in-image'
  | 'logo-vector'
  | 'edit'
  | 'multi-image'
  | 'bg-remove'
  | 'bg-replace'

export interface NativeParam {
  key: string
  label: string
  kind: 'select' | 'number' | 'text' | 'boolean'
  options?: { value: string; label: string }[]
  default?: string | number | boolean
  min?: number
  max?: number
  description?: string
  placeholder?: string
  group?: 'basic' | 'advanced'
}

export interface ImageModel {
  id: string
  provider: Provider
  tier: ModelTier
  label: string
  costPerImageUsd: number
  approxSeconds: number
  strengths: Strength[]
  /** True if model accepts both text-only (generate) and image+text (edit) inputs through the same endpoint. */
  unifiedGenAndEdit?: boolean
  /** Too dear for a customer's 15 ITC picture: pickFanOutModels skips it. An admin can still cast it by id. */
  adminCastOnly?: boolean
  notes?: string
  promptCraft?: string
  nativeParams?: NativeParam[]
}

export const MODELS: ImageModel[] = [
  // --- DRAFT ---
  {
    id: 'prunaai/z-image-turbo',
    provider: 'replicate',
    tier: 'draft',
    label: 'Z-Image Turbo',
    costPerImageUsd: 0.005,
    approxSeconds: 1,
    strengths: ['fast-draft', 'text-in-image'],
    notes: 'Default draft. EN+CN bilingual text. Sub-second.',
    promptCraft:
      "Short comma-separated keywords, <25 words. Skip cinematic prose. For text, wrap it in double quotes: 'poster that says \"HELLO\"'. EN or CN both work.",
  },
  {
    id: 'black-forest-labs/flux-schnell',
    provider: 'replicate',
    tier: 'draft',
    label: 'Flux Schnell',
    costPerImageUsd: 0.003,
    approxSeconds: 1,
    strengths: ['fast-draft'],
    notes: 'Fallback draft.',
    promptCraft:
      'Terse, concrete, <20 words. Subject + 2–3 descriptors + style keyword. Schnell ignores over-long prompts — keep it punchy.',
  },

  // --- WORKHORSE ---
  {
    id: 'black-forest-labs/flux-2-pro',
    provider: 'replicate',
    tier: 'workhorse',
    label: 'Flux 2 Pro',
    // Billed per megapixel: $0.015/MP in + $0.015/MP out. A 1 MP text-to-image
    // run is ~$0.015 (what this field represents — the router uses it for pure
    // generation scoring and the cost gate); add ~$0.015 per 1 MP reference
    // image, so a single-reference edit lands near $0.03. Replaces
    // flux-1.1-pro-ultra ($0.06/image flat) at 75% less for generation.
    costPerImageUsd: 0.015,
    approxSeconds: 8,
    strengths: [
      'photoreal-people',
      'photoreal-product',
      'text-in-image',
      'edit',
      'multi-image',
    ],
    unifiedGenAndEdit: true,
    notes:
      'BFL FLUX.2 [pro]. One endpoint for text-to-image and reference-driven edits — up to 8 `input_images` (9 MP total input cap) with character/product consistency. Cheapest credible hero-grade generator in the roster. NOT to be confused with FLUX.2 [flex] ($0.06/MP), which we deliberately do not carry.',
    promptCraft:
      'Handles narrative prose — describe the scene as a photograph or cinematic frame, subject first, then action, style, context. For text, put the exact string in double quotes. 60–120 words. With references, address them by index ("the graphic in image 1"). CRITICAL: this model has NO negative_prompt and BFL warns that naming something to exclude ("no wearer", "not a mannequin") can make it appear — always state what you DO want instead.',
  },
  {
    id: 'black-forest-labs/flux-1.1-pro',
    provider: 'replicate',
    tier: 'workhorse',
    label: 'Flux 1.1 Pro',
    costPerImageUsd: 0.04,
    approxSeconds: 4,
    strengths: ['photoreal-people', 'stylized'],
    promptCraft:
      'Balanced — blend photographic specs with style descriptors. Lead with subject, then lighting, then style. 40–100 words.',
  },
  {
    id: 'recraft-ai/recraft-v4',
    provider: 'replicate',
    tier: 'workhorse',
    label: 'Recraft V4',
    costPerImageUsd: 0.04,
    approxSeconds: 10,
    strengths: ['stylized', 'text-in-image'],
    promptCraft:
      "Specify the illustration style explicitly: 'in flat vector style', 'isometric 3D'. Strong at typography — text in double quotes renders crisply.",
  },

  // --- HERO ---
  {
    id: 'black-forest-labs/flux-1.1-pro-ultra',
    provider: 'replicate',
    tier: 'hero',
    label: 'Flux 1.1 Pro Ultra',
    costPerImageUsd: 0.06,
    approxSeconds: 10,
    strengths: ['stylized', 'photoreal-product'],
    promptCraft:
      "Premium hero output — full cinematic prose (80–150 words). Specify composition, lighting, materials, mood.",
  },
  {
    id: 'black-forest-labs/flux-2-max',
    provider: 'replicate',
    tier: 'hero',
    label: 'Flux 2 Max',
    costPerImageUsd: 0.07,
    approxSeconds: 12,
    strengths: ['photoreal-product', 'edit', 'multi-image'],
    notes: 'BFL flagship. Multi-reference (up to 8).',
    promptCraft:
      "Up to 8 reference images. Call refs by role ('reference 1 = the jacket'). Otherwise cinematic prose like Flux Ultra.",
  },
  {
    id: 'wan-video/wan-2.7-image-pro',
    provider: 'replicate',
    tier: 'hero',
    label: 'Wan 2.7 Image Pro',
    // $0.03 flat per image on Replicate's page (read 2026-12-19, task b808194f); it said 0.08 here.
    costPerImageUsd: 0.03,
    approxSeconds: 30,
    strengths: ['photoreal-product', 'stylized', 'edit', 'multi-image', 'text-in-image'],
    unifiedGenAndEdit: true,
    notes: 'Alibaba Wan 2.7 Pro — up to 4K, thinking mode, multi-image editing (up to 9 refs).',
    promptCraft:
      "Detailed prose works well. Specify subject, composition, lighting, and quality cues. For text in image, wrap in double quotes. Slow but high-fidelity — best for hero / product shots that need fine detail.",
  },
  {
    id: 'xai/grok-imagine-image',
    provider: 'replicate',
    tier: 'hero',
    label: 'Grok Imagine',
    costPerImageUsd: 0.02,
    approxSeconds: 4,
    strengths: ['stylized', 'text-in-image', 'concept-art'],
    notes: 'xAI Grok Imagine — top-6 ELO on Artificial Analysis Image Arena.',
    promptCraft:
      'Rewards bold, stylized, slightly weird prompts. Lead with mood/style, then subject. For text, wrap in double quotes. Cinematic prose works well.',
  },
  {
    id: 'xai/grok-imagine-image-quality',
    provider: 'replicate',
    tier: 'hero',
    label: 'Grok Imagine Quality',
    costPerImageUsd: 0.05,
    approxSeconds: 8,
    strengths: ['stylized', 'text-in-image', 'concept-art', 'photoreal-people'],
    notes:
      "xAI's higher-quality Grok Imagine tier — sharper detail and better text rendering than standard ($0.05/image at 1k on Replicate). Registered 2026-07-31 on David's ask; same input contract as standard.",
    promptCraft:
      'Same craft as Grok Imagine: bold stylized prompts, mood/style first, text wrapped in double quotes. Use over standard when lettering fidelity or fine detail matters.',
  },
  {
    id: 'bytedance/seedream-4.5',
    provider: 'replicate',
    tier: 'hero',
    label: 'Seedream 4.5',
    // $0.04 per image on Replicate's page (read 2026-12-19, task b808194f).
    costPerImageUsd: 0.04,
    approxSeconds: 8,
    strengths: ['stylized', 'photoreal-product', 'text-in-image'],
    notes: 'ByteDance Seedream 4.5 — strong all-rounder for bold graphic + illustrative work.',
    promptCraft:
      'Handles rich descriptive prose. Lead with subject, then art style, then mood. Great with bold graphic / illustrative looks.',
  },
  {
    id: 'leonardoai/lucid-origin',
    provider: 'replicate',
    tier: 'hero',
    label: 'Lucid Origin',
    costPerImageUsd: 0.04,
    approxSeconds: 10,
    strengths: ['stylized', 'concept-art', 'photoreal-people'],
    notes: 'Leonardo Lucid Origin — sharp, vivid, excellent for illustrative + concept art.',
    promptCraft:
      'Describe subject + art direction + lighting. Strong on vivid stylized and concept work.',
  },

  // --- TEXT-IN-IMAGE ---
  {
    // In for v3 Turbo on customer pictures (task b808194f, 2026-12-19): same $0.03, and on 8 new
    // word prompts x 2 pictures it spelled 14 of 16 right where v3 Turbo got 4 of 16. Solid
    // background on 16 of 16 (v3 Turbo 15). Draws 2048 px; takes `resolution`, not aspect_ratio,
    // and has no image input. It draws the art smaller in the frame than v3 does.
    id: 'ideogram-ai/ideogram-v4-turbo',
    provider: 'replicate',
    tier: 'text-in-image',
    label: 'Ideogram v4 Turbo',
    costPerImageUsd: 0.03,
    approxSeconds: 9,
    strengths: ['text-in-image'],
    promptCraft:
      "Text king. Put exact headline in double quotes at the top. Then describe the visual. Specify font vibe (serif, sans, script).",
  },
  {
    // Was the customer word engine 2026-12-19 (task fc7f2a41) until v4 Turbo out-spelled it.
    // Kept so an admin can still cast it by id and old jobs still find it.
    id: 'ideogram-ai/ideogram-v3-turbo',
    provider: 'replicate',
    tier: 'text-in-image',
    label: 'Ideogram v3 Turbo',
    adminCastOnly: true,
    costPerImageUsd: 0.03,
    approxSeconds: 8,
    strengths: ['text-in-image'],
    promptCraft:
      "Text king. Put exact headline in double quotes at the top. Then describe the visual. Specify font vibe (serif, sans, script).",
  },
  {
    id: 'ideogram-ai/ideogram-v3-quality',
    provider: 'replicate',
    tier: 'text-in-image',
    label: 'Ideogram v3 Quality',
    adminCastOnly: true,
    costPerImageUsd: 0.09,
    approxSeconds: 8,
    strengths: ['text-in-image'],
    promptCraft:
      "Text king. Put exact headline in double quotes at the top. Then describe the visual. Specify font vibe (serif, sans, script).",
  },

  // --- VECTOR ---
  {
    id: 'recraft-ai/recraft-v3',
    provider: 'replicate',
    tier: 'vector',
    label: 'Recraft V3 SVG',
    costPerImageUsd: 0.08,
    approxSeconds: 15,
    strengths: ['logo-vector'],
    promptCraft:
      "Flat-vector language. Under 40 words. Specify subject, style ('flat vector', 'line art'), color count, background color.",
  },

  // --- EDIT (default tier for ITP admin product builder) ---
  {
    // The id is the STORED key — products and ai_jobs rows all over the
    // database record `openai/gpt-image-2`, so it stays put even though the
    // provider now leads with GPT Image 2.6. What actually runs is the chain in
    // providers/openai-image.ts (2.6-flare -> 2.5-flare -> 2 -> 1, first one this key can
    // see); the returned modelId always names the model that really answered.
    id: 'openai/gpt-image-2',
    // OpenAI-direct since 2026-08-20 (was Replicate's hosted copy). The cost
    // figure stays the medium-quality number the routed cost gate was tuned
    // against; the house pipeline calls quality 'high' explicitly and wears
    // the real ~$0.17 without consulting the gate.
    provider: 'openai',
    tier: 'edit',
    label: 'GPT Image (2.6 at high quality, else 2.5)',
    costPerImageUsd: 0.04,
    approxSeconds: 25,
    strengths: ['edit', 'multi-image', 'photoreal-product', 'photoreal-people', 'text-in-image'],
    unifiedGenAndEdit: true,
    notes:
      'OpenAI GPT Image, newest-first: gpt-image-2.6-flare at quality high and up, gpt-image-2.5-flare below that (2.6 bills about 3x at low and medium), falling back to gpt-image-2 (Apr 21, 2026) then gpt-image-1 depending on what this API key can see. Single endpoint serves both text-to-image and image edits. Accepts up to 10 input images for compositing — used for Mr. Imagine character + design fusion. GPT Image 2.5 adds the xhigh/max quality tiers and arbitrary WIDTHxHEIGHT sizes; set OPENAI_IMAGE_MODELS to change the order without a deploy.',
    promptCraft:
      "Instruction-style edits. State both what changes AND what stays the same. For multi-image compositing, describe each input by role: 'Input 1 is the character, input 2 is the design — apply the design to the character\\'s shirt.' For pure generation (no input images), write 40–120 words of clear scene description.",
    nativeParams: [
      {
        key: 'aspect_ratio',
        label: 'Aspect ratio',
        kind: 'select',
        options: [
          { value: '1:1', label: '1:1 square' },
          { value: '3:2', label: '3:2 landscape' },
          { value: '2:3', label: '2:3 portrait' },
        ],
        default: '1:1',
        group: 'basic',
      },
      {
        key: 'quality',
        label: 'Quality',
        kind: 'select',
        options: [
          { value: 'low', label: 'Low (fastest)' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
          // GPT Image 2.5 only. On an older model these fall back to 'high'
          // rather than erroring — see houseOpenAIQuality in worker-helpers.ts.
          { value: 'xhigh', label: 'Extra high (2.5)' },
          { value: 'max', label: 'Max (2.5, slowest)' },
          { value: 'auto', label: 'Auto' },
        ],
        default: 'high',
        group: 'basic',
      },
      {
        key: 'output_format',
        label: 'Output format',
        kind: 'select',
        options: [
          { value: 'png', label: 'PNG' },
          { value: 'webp', label: 'WebP' },
          { value: 'jpeg', label: 'JPEG' },
        ],
        default: 'png',
        group: 'basic',
      },
      {
        key: 'background',
        label: 'Background',
        kind: 'select',
        options: [
          { value: 'auto', label: 'Auto' },
          { value: 'opaque', label: 'Opaque' },
        ],
        default: 'auto',
        group: 'advanced',
      },
      {
        key: 'moderation',
        label: 'Moderation',
        kind: 'select',
        options: [
          { value: 'auto', label: 'Auto (default)' },
          { value: 'low', label: 'Low (more permissive)' },
        ],
        default: 'auto',
        group: 'advanced',
      },
    ],
  },
  // --- MOCKUP (apparel-on-model rendering) ---
  {
    id: 'google/nano-banana-2-lite',
    provider: 'replicate',
    tier: 'mockup',
    unifiedGenAndEdit: true,
    label: 'Nano Banana 2 Lite',
    costPerImageUsd: 0.034,
    approxSeconds: 5,
    strengths: ['edit', 'multi-image', 'photoreal-product'],
    notes:
      'Gemini 3.1 Flash-Lite Image — the default compositor for every garment mockup (flat lay, ghost mannequin, character fusion, on-model try-on). ' +
      'Replaced google/nano-banana v1 on 2026-07-26 after a 5-shot-per-arm A/B on the real composite prompts: 12.8% cheaper ($0.034 vs $0.039), ' +
      '2.07x faster (4.35s vs 9.02s avg predict), zero wearer-drift regressions, and BETTER design fidelity — v1 kept flattening the outline ' +
      'strokes and arch on varsity lettering that lite reproduces. Accepts up to 14 reference images. ' +
      'CAVEAT: outputs 1K (~1MP) and ALWAYS returns JPEG regardless of output_format — sniff magic bytes, never trust the .png delivery URL or its content-type header.',
    promptCraft:
      "Multi-image input. For mockups, supply [character?, design] image_input array; describe the garment, color, and where the print sits. Keep instructions concrete.",
  },
  {
    id: 'google/nano-banana',
    provider: 'replicate',
    tier: 'mockup',
    unifiedGenAndEdit: true, // also serves the Refine edit toggle (Replicate Gemini edit, replaces the dead fal Gemini)
    label: 'Nano Banana',
    costPerImageUsd: 0.039,
    approxSeconds: 8,
    strengths: ['edit', 'multi-image', 'photoreal-product'],
    notes: 'Gemini 2.5 Flash Image — superseded as the mockup default by nano-banana-2-lite (pricier and ~2x slower for equal-or-worse design fidelity). Kept registered because it is still the user-selectable Replicate "Gemini" option in the Refine editor, and it emits true PNG.',
    promptCraft:
      "Multi-image input. For mockups, supply [character?, design] image_input array; describe the garment, color, and where the print sits. Keep instructions concrete.",
  },

  // --- UPSCALE ---
  {
    id: 'recraft-ai/recraft-crisp-upscale',
    provider: 'replicate',
    tier: 'upscale',
    label: 'Recraft Crisp Upscale',
    costPerImageUsd: 0.006,
    approxSeconds: 6,
    strengths: ['photoreal-product', 'stylized'],
    notes: 'Top-rated upscaler for graphic design + illustration content per 2026 benchmarks. Cheapest of the field. Strong text preservation.',
    promptCraft: 'No prompt needed — pass the source image only.',
  },

  // --- BG ---
  {
    id: '851-labs/background-remover',
    provider: 'replicate',
    tier: 'bg',
    label: 'Background Remover (851-labs)',
    costPerImageUsd: 0.002,
    approxSeconds: 2,
    strengths: ['bg-remove'],
    notes: 'Replaces the dead fal Bria remover — same model backend/services/replicate.ts already uses for the sync remover path.',
    promptCraft: 'No prompt needed.',
  },
]

/**
 * Engines their vendor has shut down. Everything that CHOOSES an engine reads MODELS
 * (pickFanOutModels, the router, the admin model lists), so nothing here is ever picked.
 * getModel() still finds them, because old pictures and jobs store their ids.
 *
 * Imagen 4: Google shut it down 2026-08-17. Replicate answers 422 "discontinued by its
 * provider", and both model pages 404 (read 2026-12-18).
 */
export const RETIRED_MODELS: ImageModel[] = [
  {
    id: 'google/imagen-4-fast',
    provider: 'replicate',
    tier: 'workhorse',
    label: 'Imagen 4 Fast',
    costPerImageUsd: 0.02,
    approxSeconds: 3,
    strengths: ['photoreal-people', 'photoreal-product'],
    promptCraft:
      "Photography-first. Specify camera/lens (e.g. 'shot on 50mm', 'f/1.8'), lighting, and subject detail. Avoid illustrative prose.",
  },
  {
    id: 'google/imagen-4-ultra',
    provider: 'replicate',
    tier: 'hero',
    label: 'Imagen 4 Ultra',
    costPerImageUsd: 0.06,
    approxSeconds: 8,
    strengths: ['photoreal-people', 'photoreal-product'],
    promptCraft:
      "Portrait and product king. Specify subject, lens, lighting, background — in that order. Avoid illustrative language.",
  },
]

export const COST_GATE_THRESHOLD_USD = 0.1

export const PURPOSE_ENUM = [
  'product',
  'product-edit',
  'mockup',
  'hero',
  'banner',
  'gallery',
  'thumbnail',
  'avatar',
  'logo',
  'icon',
  'background',
  'social-post',
  'email-header',
  'blog-cover',
  'concept',
  'reference',
] as const

export type Purpose = (typeof PURPOSE_ENUM)[number]

export function getModel(id: string): ImageModel | undefined {
  return MODELS.find((m) => m.id === id) ?? RETIRED_MODELS.find((m) => m.id === id)
}

/**
 * Customer-facing brand names. We never expose the underlying vendor/model to
 * end users — every result is branded as an "Imagine" engine. (Admin tooling
 * can still show the real labels via model.label.)
 */
const BRAND_NAMES: Record<string, string> = {
  'black-forest-labs/flux-1.1-pro-ultra': 'Imagine Ultra',
  'black-forest-labs/flux-2-max': 'Imagine Max',
  'black-forest-labs/flux-2-pro': 'Imagine Pro',
  'black-forest-labs/flux-1.1-pro': 'Imagine Core',
  'xai/grok-imagine-image': 'Imagine Spark',
  'recraft-ai/recraft-v4': 'Imagine Vector',
  'wan-video/wan-2.7-image-pro': 'Imagine HiFi',
  'ideogram-ai/ideogram-v4-turbo': 'Imagine Type',
  'ideogram-ai/ideogram-v3-turbo': 'Imagine Type',
  'ideogram-ai/ideogram-v3-quality': 'Imagine Type',
  'bytedance/seedream-4.5': 'Imagine Dream',
  'leonardoai/lucid-origin': 'Imagine Lucid',
  'google/imagen-4-fast': 'Imagine Photo',
  'google/imagen-4-ultra': 'Imagine Photo+',
  'openai/gpt-image-2': 'Imagine Premium',
  'black-forest-labs/flux-schnell': 'Imagine Quick',
  'prunaai/z-image-turbo': 'Imagine Quick',
}

/** Branded, customer-safe display name for a model id (never the vendor name). */
export function brandFor(modelId: string): string {
  return BRAND_NAMES[modelId] || 'Imagine Engine'
}

export function modelsByTier(tier: ModelTier): ImageModel[] {
  return MODELS.filter((m) => m.tier === tier)
}

export function requiresCostGate(model: ImageModel): boolean {
  return model.costPerImageUsd > COST_GATE_THRESHOLD_USD
}

/** ITP defaults — admin product builder uses gpt-image-2 for everything. */
export const DEFAULT_GENERATE_MODEL = 'openai/gpt-image-2'
export const DEFAULT_EDIT_MODEL = 'openai/gpt-image-2'
export const DEFAULT_MOCKUP_MODEL = 'google/nano-banana-2-lite'
// Merge note: main still pointed background removal at fal.ai; the fal key is
// dead and this branch already moved every image path to Replicate, so the
// Replicate remover wins here while main's newer nano-banana-2-lite compositor
// is kept.
export const DEFAULT_BG_REMOVE_MODEL = '851-labs/background-remover'
export const DEFAULT_UPSCALE_MODEL = 'recraft-ai/recraft-crisp-upscale'

/**
 * Legacy multi-model roster. Since 2026-08-20 the HOUSE product builder no
 * longer fans out across vendors — David: "the stuff we are selling should be
 * true to openai" — it pins N takes of gpt-image-2 via houseDesignRoster().
 * This list remains for creator-studio and any job that doesn't pass modelIds.
 */
export const ADMIN_MULTI_MODEL_IDS = [
  'recraft-ai/recraft-v4',
  'xai/grok-imagine-image',
  'google/imagen-4-ultra',
  'wan-video/wan-2.7-image-pro',
]

/**
 * House design generation roster: HOUSE_DESIGN_VARIANTS (default 3) takes of
 * gpt-image-2, OpenAI-direct. Each take gets its own enhanced prompt in
 * runImageFlowMultiGenerate, so the variants genuinely differ and the admin
 * still picks a favorite. Clamped 1..6 — beyond that is spend, not choice.
 */
export function houseDesignRoster(): string[] {
  const n = Math.min(6, Math.max(1, Number(process.env.HOUSE_DESIGN_VARIANTS) || 3))
  return Array.from({ length: n }, () => DEFAULT_GENERATE_MODEL)
}

/** User-selectable edit models for the refine step. */
export const ADMIN_EDIT_MODEL_OPTIONS = [
  {
    id: 'openai/gpt-image-2',
    label: 'GPT Image 2',
    description: 'Highest quality, slower (~25s), higher cost. Best at preserving identity and following complex instructions.',
    approxSeconds: 25,
    costPerImageUsd: 0.04,
  },
  {
    id: 'google/nano-banana',
    label: 'Nano Banana',
    description: 'Fast Gemini 2.5 Flash Image edit. Strong at multi-image compositing and identity-preserving edits.',
    approxSeconds: 8,
    costPerImageUsd: 0.039,
  },
] as const
