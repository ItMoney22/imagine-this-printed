// One llm_spend row per paid picture call (task 59895fbb): what the store sends, and the 851-labs cut's booking.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { meterAppSpend, predictionCodes, spendAction, spendBody, usageCounts } from './spend-meter.js'
import { BG_REMOVER_MODEL, segmentAndBook } from './background-removal.js'

const realFetch = global.fetch
afterEach(() => {
  global.fetch = realFetch
  delete process.env.SIFU_APP_TOKEN
  delete process.env.SIFU_SPEND_URL
})

function door() {
  const booked: any[] = []
  global.fetch = vi.fn(async (url: any, init?: any) => {
    booked.push({ url: String(url), body: JSON.parse(init.body) })
    return { ok: true, status: 201, json: async () => ({ ok: true, id: 9, usd: 0.0024 }) }
  }) as any
  return booked
}

const DONE = {
  id: 'pred123abc',
  status: 'succeeded',
  model: BG_REMOVER_MODEL,
  created_at: '2026-11-18T18:00:00Z',
  input: { image: 'https://cdn.test/maria-lopez.png', prompt: 'Maria Lopez' },
  metrics: { predict_time: 2.4, note: 'Maria Lopez' },
}

describe('spend-meter', () => {
  it('shapes an action the door takes', () => {
    expect(spendAction('bg-removal', 'designer/remove-background')).toBe('bg-removal-designer-remove-background')
    expect(spendAction('flare', 'sticker')).toBe('flare-sticker')
    expect(spendAction('X'.repeat(80)).length).toBeLessThanOrEqual(48)
    expect(spendAction('')).toBe('image')
  })

  it('sends only counts, numbers and fixed fields: never a prompt, an input or a name', () => {
    expect(usageCounts({ input_tokens: 1, output_tokens: 2, prompt: 'Maria' } as any)).toEqual({
      input_tokens: 1,
      output_tokens: 2,
      input_tokens_details: { text_tokens: undefined, image_tokens: undefined },
    })
    expect(usageCounts({ input_tokens: 1 })).toBeNull()
    expect(predictionCodes(DONE)).toEqual({ id: 'pred123abc', status: 'succeeded', model: BG_REMOVER_MODEL, created_at: '2026-11-18T18:00:00Z', metrics: { predict_time: 2.4 } })
    const body = spendBody({ action: 'bg-removal-designer', kind: 'replicate', model: BG_REMOVER_MODEL, prediction: DONE })
    expect(body.app).toBe('imagine-this-printed')
    expect(JSON.stringify(body)).not.toMatch(/Maria|Lopez/)
  })

  it('no app token = nothing sent; a door that is down never throws', async () => {
    const booked = door()
    expect(await meterAppSpend({ action: 'a', kind: 'openai-image', model: 'm' })).toEqual({ ok: false, status: null, error: 'no_app_token' })
    expect(booked).toHaveLength(0)
    process.env.SIFU_APP_TOKEN = 't'
    global.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as any
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await meterAppSpend({ action: 'a', kind: 'openai-image', model: 'm' })).toEqual({ ok: false, status: null, error: 'unreachable' })
    warn.mockRestore()
  })
})

describe('segmentAndBook (background-removal.ts)', () => {
  it('books the finished 851-labs prediction once, under bg-removal-<label>', async () => {
    process.env.SIFU_APP_TOKEN = 't'
    const booked = door()
    const run = vi.fn(async (_url: string, opts: any) => {
      opts.onPrediction({ ...DONE, status: 'starting', metrics: {} })
      opts.onPrediction({ ...DONE, status: 'processing', metrics: {} })
      opts.onPrediction(DONE)
      return 'https://replicate.test/mask.png'
    })
    expect(await segmentAndBook('https://cdn.test/a.png', 'worker/rembg', run as any)).toBe('https://replicate.test/mask.png')
    expect(booked).toHaveLength(1)
    expect(booked[0].url).toBe('https://davidtrinidad.com/api/sifu/app-spend')
    expect(booked[0].body).toEqual({
      app: 'imagine-this-printed',
      action: 'bg-removal-worker-rembg',
      kind: 'replicate',
      model: BG_REMOVER_MODEL,
      quality: null,
      size: null,
      ref: null,
      prediction: predictionCodes(DONE),
    })
  })

  it('a failed run is still booked (GPU seconds bill) and its error still reaches the caller; no prediction = no booking', async () => {
    process.env.SIFU_APP_TOKEN = 't'
    let booked = door()
    const failing = vi.fn(async (_url: string, opts: any) => {
      opts.onPrediction({ ...DONE, status: 'failed' })
      throw new Error('Prediction failed: bad image')
    })
    await expect(segmentAndBook('https://cdn.test/a.png', 'bg', failing as any)).rejects.toThrow('bad image')
    expect(booked).toHaveLength(1)
    expect(booked[0].body.prediction.status).toBe('failed')
    booked = door()
    const refused = vi.fn(async () => {
      throw new Error('402')
    })
    await expect(segmentAndBook('https://cdn.test/a.png', 'bg', refused as any)).rejects.toThrow('402')
    expect(booked).toHaveLength(0)
  })
})
