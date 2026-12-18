import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { enhancePrompt } from './prompt-enhancer.js'
import { getModel } from './models.js'
import { runImageFlowMultiGenerate } from './worker-helpers.js'

vi.mock('./providers/replicate.js', () => ({
  runReplicate: vi.fn(async () => ({ imageUrls: ['https://example.com/p.png'] })),
}))

const FLUX = 'black-forest-labs/flux-2-pro'
const fetchMock = vi.fn()

/** One chat completion, the way OpenAI answers it. */
const answer = (content: string, finish_reason = 'stop') =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason }],
      usage: { prompt_tokens: 600, completion_tokens: 200 },
    }),
    { status: 200 }
  )

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('OPENAI_API_KEY', 'test-key')
})
afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('enhancePrompt', () => {
  it('asks a live model directly at OpenAI, thinking off, output capped well under the old 2,000', async () => {
    fetchMock.mockResolvedValueOnce(answer('{"enhanced":"A bold koi fish","rationale":"added style"}'))
    const r = await enhancePrompt({ prompt: 'koi fish', purpose: 'product', model: getModel(FLUX) })

    const [url, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(init.body)
    expect(url).toBe('https://api.openai.com/v1/chat/completions')
    expect(body.model).toBe('gpt-6-luna')
    expect(body.reasoning_effort).toBe('none')
    expect(body.max_completion_tokens).toBe(600)
    expect(r.enhanced).toBe('A bold koi fish')
    // 600 in at $0.10/M + 200 out at $0.50/M
    expect(r.costUsd).toBeCloseTo(0.00016, 8)
  })

  // The old model could spend its whole cap thinking and answer with nothing. That came back
  // as a rewrite of '' and the raw words were used without a line in the log.
  it('throws on an empty answer instead of passing it off as a rewrite', async () => {
    fetchMock.mockResolvedValueOnce(answer('', 'length'))
    await expect(enhancePrompt({ prompt: 'koi fish', purpose: 'product' })).rejects.toThrow('no usable rewrite (length)')
  })

  it('throws on an answer cut off at the cap, so half a prompt is never drawn', async () => {
    fetchMock.mockResolvedValueOnce(answer('{"enhanced":"A bold koi fish swimming thr', 'length'))
    await expect(enhancePrompt({ prompt: 'koi fish', purpose: 'product' })).rejects.toThrow('no usable rewrite (length)')
  })
})

describe('a standard picture', () => {
  it('is drawn from the rewrite, and the log says so', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    fetchMock.mockResolvedValueOnce(answer('{"enhanced":"A bold koi fish","rationale":""}'))
    const [r] = await runImageFlowMultiGenerate({ prompt: 'koi fish', modelIds: [FLUX] })
    expect(r.tailoredPrompt).toBe('A bold koi fish')
    expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(`prompt rewritten for ${FLUX}`)
  })

  it('falls back to the customer\'s own words, with a warning, when the rewrite is empty', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValueOnce(answer('', 'length'))
    const [r] = await runImageFlowMultiGenerate({ prompt: 'koi fish', modelIds: [FLUX] })
    expect(r.status).toBe('succeeded')
    expect(r.tailoredPrompt).toBe('koi fish')
    expect(warn.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('prompt enhance failed')
  })
})
