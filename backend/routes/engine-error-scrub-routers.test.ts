// A failed call goes through each real router here, with the real auth middleware and
// a really signed token, so taking router.use(scrubEngineErrors) out of any one of them
// turns its own tests red, and an admin only reads as one if that router's auth put the
// id where the scrub looks for it (task dd4f4e9c).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'

const SUPABASE_URL = 'https://test-project.supabase.co'
const JWT_SECRET = 'test-only-secret-do-not-use-in-prod-0123456789'
process.env.SUPABASE_URL = SUPABASE_URL
process.env.SUPABASE_JWT_SECRET = JWT_SECRET

const engines = vi.hoisted(() => ({
  brain: vi.fn(),
  replicateRun: vi.fn(),
  speak: vi.fn(),
  transcribe: vi.fn(),
  generateDesigns: vi.fn(),
  normalize: vi.fn(),
}))

// Rows by table. `explode` makes the next query throw, for a route whose catch block
// answers whatever was thrown.
const db = vi.hoisted(() => ({ rows: {} as Record<string, unknown>, explode: null as Error | null }))

// Roles are keyed on the id, so an admin only reads as one if the scrub looks the user
// up the way the router's auth really sets it.
vi.mock('../lib/role-cache.js', () => ({
  getCachedRole: async (id: string) => (id === 'admin-1' ? 'admin' : 'customer'),
}))

vi.mock('../lib/supabase.js', () => {
  const query = (table: string) => {
    const result = () => ({ data: db.rows[table] ?? null, error: null })
    const chain: any = new Proxy(
      {},
      {
        get: (_target, key) => {
          // A list read, or a write that reads back what it changed (the locked wallet write), answers rows.
          if (key === 'then') return (done: (value: unknown) => void) => done({ ...result(), data: [result().data].flat().filter(Boolean) })
          if (key === 'single' || key === 'maybeSingle') return async () => result()
          return () => chain
        },
      },
    )
    return chain
  }
  return {
    supabase: {
      from: (table: string) => {
        if (db.explode) throw db.explode
        return query(table)
      },
    },
  }
})

vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }))
// A spoken line is paid before the voice is asked for and given back when it fails (services/paid-call.ts).
const paid = vi.hoisted(() => ({ deductITC: vi.fn(async () => {}), refundITC: vi.fn(async () => {}) }))
vi.mock('../services/imagination-pricing.js', () => ({ pricingService: { getPricing: async () => null, ...paid } }))
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: engines.brain } }
  },
}))
vi.mock('replicate', () => ({
  default: class {
    run = engines.replicateRun
  },
}))
vi.mock('../services/voiceGenerator.js', () => ({
  generateVoiceResponse: engines.speak,
  isPersona: () => false,
  PERSONAS: {},
}))
vi.mock('../services/transcribe.js', () => ({ transcribeAudio: engines.transcribe }))
vi.mock('../services/replicate.js', () => ({
  generateProductImage: engines.generateDesigns,
  getPrediction: vi.fn(),
  GHOST_MANNEQUIN_SUPPORTED_CATEGORIES: [],
  GHOST_MANNEQUIN_SUPPORTED_PRODUCT_TYPES: [],
}))
vi.mock('../services/ai-product.js', () => ({ normalizeProduct: engines.normalize }))
vi.mock('../services/google-cloud-storage.js', () => ({
  uploadImageFromBuffer: async () => ({ publicUrl: 'https://cdn.test/clip.webm' }),
  uploadImageFromUrl: async () => ({ publicUrl: 'https://cdn.test/out.png' }),
  sniffImageContentType: () => 'image/png',
  extForImageContentType: () => 'png',
}))
vi.mock('../services/gcs-storage.js', () => ({ uploadFile: vi.fn() }))
vi.mock('../services/background-removal.js', () => ({ removeBackgroundToBuffer: vi.fn() }))
vi.mock('../utils/storage.js', () => ({
  uploadFromBuffer: async () => 'https://cdn.test/clip.webm',
  downloadImage: vi.fn(),
}))
vi.mock('../utils/wallet-logger.js', () => ({ logItcTransaction: vi.fn() }))
vi.mock('../utils/email.js', () => ({
  sendEmail: vi.fn(),
  sendNewSupportTicketEmail: vi.fn(),
  sendTicketConfirmationEmail: vi.fn(),
}))
vi.mock('./admin/support.js', () => ({ createNotification: vi.fn(), checkAgentAvailability: vi.fn() }))
vi.mock('../services/support-ping.js', () => ({ pingChristinaAboutTicket: vi.fn() }))
vi.mock('../services/live-chat.js', () => ({ startLiveChat: vi.fn() }))

const { jose } = await import('../lib/jose.js')
const { ENGINE_FAILED_LINE } = await import('../middleware/engine-error-scrub.js')

const mounts: Array<[string, () => Promise<{ default: express.Router }>]> = [
  ['/api/ai/voice', () => import('./ai/voice.js')],
  ['/api/ai/transcribe', () => import('./ai/transcribe.js')],
  ['/api/ai/chat', () => import('./ai/chat.js')],
  ['/api/ai/design-assistant', () => import('./ai/design-assistant.js')],
  ['/api/ai/voice-chat', () => import('./ai/voice-chat.js')],
  ['/api/ai/mr-imagine', () => import('./ai/mr-imagine-chat.js')],
  ['/api/designer', () => import('./designer.js')],
  ['/api/realistic-mockups', () => import('./realistic-mockups.js')],
  ['/api/user-products', () => import('./user-products.js')],
]

const app = express()
app.use(express.json())

let server: Server
const tokens: Record<string, string> = {}

// Loading every router cold takes longer than a test's 5 s, so it happens once here.
beforeAll(async () => {
  for (const [path, load] of mounts) app.use(path, (await load()).default)
  server = app.listen(0)

  const { SignJWT } = await jose()
  for (const id of ['customer-1', 'admin-1']) {
    tokens[id] = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(`https://${new URL(SUPABASE_URL).host}/auth/v1`)
      .setSubject(id)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(JWT_SECRET))
  }
}, 60_000)

afterAll(() => {
  server.close()
})

type Reply = { status: number; body: any }

async function send(path: string, userId: string | null, init: RequestInit = {}): Promise<Reply> {
  const headers = new Headers(init.headers)
  if (userId) headers.set('authorization', `Bearer ${tokens[userId]}`)
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { ...init, headers })
  return { status: res.status, body: await res.json() }
}

const post = (path: string, userId: string | null, body: object) =>
  send(path, userId, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

function postAudio(path: string, userId: string): Promise<Reply> {
  const form = new FormData()
  form.append('audio', new Blob(['not really audio'], { type: 'audio/webm' }), 'clip.webm')
  return send(path, userId, { method: 'POST', body: form })
}

// Written out here rather than borrowed from namesEngine, so a hole in the scrub's own
// list can't also be a hole in the test.
const ENGINE = /gpt|openai|replicate|flux|flare|banana|gemini|google|openrouter|recraft/i

beforeEach(() => {
  Object.values(engines).forEach((engine) => engine.mockReset())
  db.explode = null
  db.rows = { user_wallets: { id: 'wallet-1', itc_balance: 500 } }
})

type FailedCall = {
  router: string
  raw: string
  field: string
  arm: (raw: string) => void
  call: (userId: string) => Promise<Reply>
}

const FAILED_CALLS: FailedCall[] = [
  {
    router: 'ai/voice',
    raw: 'Voice generation failed: Gemini TTS 429 on gemini-3.8-flash-tts: quota exceeded',
    field: 'error',
    arm: (raw) => engines.speak.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/voice/synthesize', userId, { text: 'hello there' }),
  },
  {
    router: 'ai/voice with no key',
    raw: 'Voice generation failed: GOOGLE_API_KEY is not configured',
    field: 'error',
    arm: (raw) => engines.speak.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/voice/synthesize', userId, { text: 'hello there' }),
  },
  {
    router: 'ai/transcribe',
    raw: 'Transcription failed: openai/gpt-4o-transcribe prediction failed',
    field: 'error',
    arm: (raw) => engines.transcribe.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => postAudio('/api/ai/transcribe', userId),
  },
  {
    router: 'ai/chat',
    raw: '404 No endpoints found for google/gemini-2.5-flash.',
    field: 'error',
    arm: (raw) => engines.brain.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/chat', userId, { message: 'where is my order' }),
  },
  {
    router: 'ai/design-assistant',
    raw: '402 Insufficient credits. Add more using https://openrouter.ai/settings/credits',
    field: 'error',
    arm: (raw) => engines.brain.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/design-assistant/chat', userId, { message: 'what colour' }),
  },
  {
    router: 'ai/voice-chat turn',
    raw: 'Transcription failed: Request to https://api.replicate.com/v1/predictions failed with status 500',
    field: 'details',
    arm: (raw) => engines.transcribe.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => postAudio('/api/ai/voice-chat', userId),
  },
  {
    router: 'ai/voice-chat designs',
    raw: 'black-forest-labs/flux-1.1-pro-ultra: out of credit',
    field: 'error',
    arm: (raw) => engines.generateDesigns.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/voice-chat/generate-designs', userId, { designConcept: 'a red fox' }),
  },
  {
    router: 'ai/mr-imagine-chat',
    raw: '404 The model `gpt-5.6-terra` does not exist',
    field: 'error',
    arm: (raw) => engines.brain.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/ai/mr-imagine/chat', userId, { message: 'a red fox' }),
  },
  {
    router: 'designer',
    raw: 'recraft-ai/recraft-crisp-upscale: prediction failed',
    field: 'detail',
    arm: (raw) => engines.replicateRun.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/designer/upscale-image', userId, { imageUrl: 'https://cdn.test/a.png' }),
  },
  {
    // Its render runs after the call answers, so this catch block can only ever say
    // what was thrown here. The render's own failure is the 200 case further down.
    router: 'realistic-mockups',
    raw: 'https://replicate.delivery/abc/out.png could not be fetched',
    field: 'error',
    arm: (raw) => {
      db.explode = new Error(raw)
    },
    call: (userId) => send('/api/realistic-mockups/gen-1/status', userId),
  },
  {
    router: 'user-products',
    raw: '429 You exceeded your current quota, see https://platform.openai.com/docs',
    field: 'error',
    arm: (raw) => engines.normalize.mockRejectedValueOnce(new Error(raw)),
    call: (userId) => post('/api/user-products/create', userId, { prompt: 'a red fox' }),
  },
]

describe.each(FAILED_CALLS)('a failed call on $router', ({ raw, field, arm, call }) => {
  it('reaches a customer with no engine word', async () => {
    arm(raw)

    const res = await call('customer-1')

    expect(res.status).toBe(500)
    expect(res.body[field]).toBe(ENGINE_FAILED_LINE)
    expect(JSON.stringify(res.body)).not.toMatch(ENGINE)
  })

  it('reaches an admin with the raw text', async () => {
    arm(raw)

    const res = await call('admin-1')

    expect(res.status).toBe(500)
    expect(res.body[field]).toBe(raw)
  })
})

// ai/chat is the one router here that serves people with no account.
describe('a failed chat from someone signed out', () => {
  const raw = '404 No endpoints found for google/gemini-2.5-flash.'

  it('reads as a customer', async () => {
    engines.brain.mockRejectedValueOnce(new Error(raw))

    const res = await post('/api/ai/chat', null, { message: 'where is my order' })

    expect(res).toEqual({ status: 500, body: { error: ENGINE_FAILED_LINE } })
  })

  it('cannot read as an admin by naming one in the body', async () => {
    engines.brain.mockRejectedValueOnce(new Error(raw))

    const res = await post('/api/ai/chat', null, { message: 'where is my order', userId: 'admin-1' })

    expect(res.body.error).toBe(ENGINE_FAILED_LINE)
  })
})

describe('a failure that names no engine', () => {
  it('still reaches a customer word for word', async () => {
    engines.speak.mockRejectedValueOnce(new Error('Text exceeds maximum length of 10,000 characters'))

    const res = await post('/api/ai/voice/synthesize', 'customer-1', { text: 'hello there' })

    expect(res).toEqual({ status: 500, body: { error: 'Text exceeds maximum length of 10,000 characters' } })
  })

  it('keeps the 402 a customer gets when out of ITC', async () => {
    db.rows.user_wallets = { id: 'wallet-1', itc_balance: 3 }

    const res = await post('/api/user-products/create', 'customer-1', { prompt: 'a red fox' })

    expect(res.status).toBe(402)
    expect(res.body.error).toBe('Insufficient ITC credits')
    expect(res.body.message).toBe('You need 50 ITC credits to generate a design. Current balance: 3 ITC')
  })
})

// These all answer 200, so the mount cannot see them.
describe('a mockup that failed after /generate answered', () => {
  const raw = 'google/nano-banana-2-lite: prediction failed'
  const status = (userId: string) => send('/api/realistic-mockups/gen-1/status', userId)

  beforeEach(() => {
    db.rows.mockup_generations = { id: 'gen-1', status: 'failed', mockup_url: null, error_message: raw }
  })

  it('sends a customer nothing, so the screen says they were refunded', async () => {
    const res = await status('customer-1')

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('failed')
    expect(res.body.errorMessage).toBeNull()
    expect(JSON.stringify(res.body)).not.toMatch(ENGINE)
  })

  it('sends an admin the raw text', async () => {
    const res = await status('admin-1')

    expect(res.body.errorMessage).toBe(raw)
  })

  it('leaves a line of our own alone', async () => {
    db.rows.mockup_generations = { id: 'gen-1', status: 'failed', error_message: 'Failed to upload design' }

    const res = await status('customer-1')

    expect(res.body.errorMessage).toBe('Failed to upload design')
  })
})

describe('a product job that failed', () => {
  const raw = 'black-forest-labs/flux-2-pro: NSFW content detected'
  const status = (userId: string) => send('/api/user-products/prod-1/status', userId)

  beforeEach(() => {
    db.rows.products = { id: 'prod-1', metadata: { creator_id: 'customer-1' } }
    db.rows.ai_jobs = [
      { id: 'job-1', type: 'replicate_image', status: 'failed', error: raw },
      { id: 'job-2', type: 'replicate_mockup', status: 'queued', error: null },
    ]
  })

  it('reaches its owner with no engine word and keeps the status the page polls on', async () => {
    db.rows.user_profiles = { role: 'customer' }

    const res = await status('customer-1')

    expect(res.status).toBe(200)
    expect(res.body.jobs.map((j: any) => [j.type, j.status])).toEqual([
      ['replicate_image', 'failed'],
      ['replicate_mockup', 'queued'],
    ])
    expect(res.body.jobs[0].error).toBe(ENGINE_FAILED_LINE)
    expect(res.body.jobs[1].error).toBeNull()
  })

  it('reaches an admin with the raw text', async () => {
    db.rows.user_profiles = { role: 'admin' }

    const res = await status('admin-1')

    expect(res.body.jobs[0].error).toBe(raw)
  })
})

describe('a design set where one model failed', () => {
  const raw = 'black-forest-labs/flux-1.1-pro-ultra: out of credit'
  const generate = (userId: string) =>
    post('/api/ai/voice-chat/generate-designs', userId, { designConcept: 'a red fox' })

  beforeEach(() => {
    engines.generateDesigns.mockResolvedValueOnce({
      outputs: [
        { modelId: 'a', modelName: 'one', status: 'succeeded', imageUrl: 'https://cdn.test/a.png' },
        { modelId: 'b', modelName: 'two', status: 'failed', error: raw },
      ],
    })
  })

  it('reaches a customer with no raw text, in the reply or kept for the next turn', async () => {
    const res = await generate('customer-1')
    const kept = await send('/api/ai/voice-chat/design-data', 'customer-1')

    expect(res.status).toBe(200)
    expect(res.body.designs).toHaveLength(2)
    expect(res.body.designs[0].imageUrl).toBe('https://cdn.test/a.png')
    expect(res.body.designs[1].error).toBe(ENGINE_FAILED_LINE)
    expect(kept.body.designData.generatedDesigns[1].error).toBe(ENGINE_FAILED_LINE)
  })

  it('reaches an admin with the raw text', async () => {
    const res = await generate('admin-1')

    expect(res.body.designs[1].error).toBe(raw)
  })
})
