// Tests for the OpenAI-direct image provider's model chain.
//
// WHY A CHAIN AT ALL
// OpenAI ships image models faster than this account gets access to them
// (gpt-image-2.5 landed while the code still hardcoded gpt-image-2, which had
// itself replaced gpt-image-1 the same way). Every house pipeline — the Step
// Flow's on-person shots, the admin product builder, Imagination Station's
// premium tier, the metal mockups — comes through these two functions, so the
// preference order lives here once instead of in each of them.
//
// The two properties that matter are opposites of each other:
//   1. a model this account cannot see must fall through to the next one, so a
//      newly-announced model can be made the default before access lands, and
//   2. any OTHER failure must NOT fall through — a moderation block or a rate
//      limit re-sent down the chain is the same rejected prompt paid for three
//      times.

import { describe, it, expect, beforeEach, vi } from 'vitest'

process.env.OPENAI_API_KEY ||= 'test-key'

const generate = vi.fn()
const edit = vi.fn()

vi.mock('openai', () => {
  class FakeOpenAI {
    images = { generate, edit }
  }
  return {
    default: FakeOpenAI,
    toFile: async (buf: any, name: string, o: any) => ({ buf, name, ...o }),
  }
})

vi.mock('../../google-cloud-storage.js', () => ({
  uploadImageFromBase64: async (_data: string, path: string) => ({ publicUrl: `https://cdn.test/${path}` }),
}))

const {
  runOpenAIImage,
  editOpenAIImage,
  editOpenAIImageMany,
  resolveModelChain,
  chainForQuality,
  probeOpenAIImageCredit,
  isModelUnavailable,
  clearModelAvailabilityCache,
  paramsForModel,
  DEFAULT_OPENAI_IMAGE_CHAIN,
  OPENAI_IMAGE_BUDGET_MODEL,
  OPENAI_IMAGE_PRECISION_MODEL,
} = await import('./openai-image.js')

/** An OpenAI "this account can't use that model" rejection. */
function modelMissing(model: string): any {
  const err: any = new Error(`The model \`${model}\` does not exist or you do not have access to it.`)
  err.status = 404
  err.error = { code: 'model_not_found', message: err.message }
  return err
}

/** A content-filter rejection that happens to name the model — the trap the old predicate fell into. */
function moderationBlocked(model: string): any {
  const err: any = new Error(`Your request was rejected by the safety system (model: ${model}).`)
  err.status = 400
  err.error = { code: 'moderation_blocked', message: err.message }
  return err
}

const ok = { data: [{ b64_json: 'aGVsbG8=' }] }

beforeEach(() => {
  generate.mockReset()
  edit.mockReset()
  clearModelAvailabilityCache()
  global.fetch = vi.fn(async () => ({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
    headers: { get: () => 'image/png' },
  })) as any
})

describe('the default chain', () => {
  it('leads with GPT Image 2.6 Flare and keeps the older models behind it', () => {
    // 2.6 is the same price as 2.5 at high and about twice as fast; the three
    // behind it are what this account was already using, so losing 2.6 access
    // degrades instead of breaking.
    expect(DEFAULT_OPENAI_IMAGE_CHAIN).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-1'])
  })

  it('names the precision model for the call sites that want detail over speed', () => {
    expect(OPENAI_IMAGE_PRECISION_MODEL).toBe('gpt-image-2.5-sunburst')
  })
})

describe('resolveModelChain', () => {
  it('puts a pinned model first and keeps the rest as fallbacks', () => {
    expect(resolveModelChain('gpt-image-2.5-sunburst', ['a', 'b'])).toEqual(['gpt-image-2.5-sunburst', 'a', 'b'])
  })

  it('does not repeat a pinned model that is already in the chain', () => {
    expect(resolveModelChain('b', ['a', 'b', 'c'])).toEqual(['b', 'a', 'c'])
  })

  it('falls back to the configured chain when nothing is pinned', () => {
    expect(resolveModelChain(undefined, ['a', 'b'])).toEqual(['a', 'b'])
  })
})

describe('chainForQuality', () => {
  const chain = [...DEFAULT_OPENAI_IMAGE_CHAIN]

  it('keeps 2.6 first at high and above, and when no quality is named', () => {
    for (const q of ['high', 'xhigh', 'max', undefined] as const) {
      expect(chainForQuality(q, undefined, chain)[0]).toBe('gpt-image-2.6-flare')
    }
  })

  it('keeps low and medium on 2.5, where 2.6 bills about three times as much', () => {
    expect(OPENAI_IMAGE_BUDGET_MODEL).toBe('gpt-image-2.5-flare')
    for (const q of ['low', 'medium'] as const) {
      expect(chainForQuality(q, undefined, chain)).toEqual(['gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-1', 'gpt-image-2.6-flare'])
    }
  })

  it('treats auto as unmeasured, so it stays off 2.6 too', () => {
    expect(chainForQuality('auto', undefined, chain)[0]).toBe('gpt-image-2.5-flare')
  })

  it('lets a pin win at any quality: naming a model is deliberate', () => {
    expect(chainForQuality('medium', 'gpt-image-2.6-flare', chain)[0]).toBe('gpt-image-2.6-flare')
    expect(chainForQuality('high', 'gpt-image-2.5-flare', chain)[0]).toBe('gpt-image-2.5-flare')
  })
})

describe('isModelUnavailable', () => {
  it('is true for a model this account cannot see', () => {
    expect(isModelUnavailable(modelMissing('gpt-image-2.5-flare'))).toBe(true)
  })

  it('is FALSE for a moderation block that merely names the model', () => {
    // The old predicate matched the literal string "gpt-image-2" anywhere in
    // the message, so a safety rejection quoting the model sent the same
    // prompt down the chain and paid for it again.
    expect(isModelUnavailable(moderationBlocked('gpt-image-2.5-flare'))).toBe(false)
  })

  it('is false for a rate limit', () => {
    const err: any = new Error('Rate limit reached')
    err.status = 429
    expect(isModelUnavailable(err)).toBe(false)
  })
})

describe('runOpenAIImage', () => {
  it('generates with the head of the chain and reports which model ran', async () => {
    generate.mockResolvedValueOnce(ok)

    const r = await runOpenAIImage({ prompt: 'a cat' })

    expect(generate).toHaveBeenCalledTimes(1)
    expect(generate.mock.calls[0][0].model).toBe('gpt-image-2.6-flare')
    expect(r.modelId).toBe('openai/gpt-image-2.6-flare')
  })

  it('never sends complexity: its default costs the same and low garbled the page', async () => {
    generate.mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'a cat', quality: 'high' })
    expect(generate.mock.calls[0][0]).not.toHaveProperty('complexity')
  })

  it('runs a medium call on 2.5, where 2.6 would bill about three times as much', async () => {
    generate.mockResolvedValueOnce(ok)

    const r = await runOpenAIImage({ prompt: 'a cat', quality: 'medium' })

    expect(generate.mock.calls[0][0]).toMatchObject({ model: 'gpt-image-2.5-flare', quality: 'medium' })
    expect(r.modelId).toBe('openai/gpt-image-2.5-flare')
  })

  it('walks to the next model when the first is not available to this account', async () => {
    generate.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)

    const r = await runOpenAIImage({ prompt: 'a cat' })

    expect(generate.mock.calls.map((c: any[]) => c[0].model)).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.5-flare'])
    expect(r.modelId).toBe('openai/gpt-image-2.5-flare')
  })

  it('does NOT retry a moderation block down the chain', async () => {
    generate.mockRejectedValueOnce(moderationBlocked('gpt-image-2.6-flare'))

    await expect(runOpenAIImage({ prompt: 'a cat' })).rejects.toThrow(/safety system/)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('throws the last error when no model in the chain is available', async () => {
    generate
      .mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare'))
      .mockRejectedValueOnce(modelMissing('gpt-image-2.5-flare'))
      .mockRejectedValueOnce(modelMissing('gpt-image-2'))
      .mockRejectedValueOnce(modelMissing('gpt-image-1'))

    await expect(runOpenAIImage({ prompt: 'a cat' })).rejects.toThrow(/gpt-image-1/)
    expect(generate).toHaveBeenCalledTimes(4)
  })

  it('honours a pinned model', async () => {
    generate.mockResolvedValueOnce(ok)

    const r = await runOpenAIImage({ prompt: 'a cat', model: 'gpt-image-2.5-sunburst' })

    expect(generate.mock.calls[0][0].model).toBe('gpt-image-2.5-sunburst')
    expect(r.modelId).toBe('openai/gpt-image-2.5-sunburst')
  })

  it('passes the xhigh tier straight through on 2.6', async () => {
    generate.mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'a cat', quality: 'xhigh' })
    expect(generate.mock.calls[0][0]).toMatchObject({ model: 'gpt-image-2.6-flare', quality: 'xhigh' })
  })

  it('passes a custom resolution straight through on 2.6', async () => {
    generate.mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'a cat', size: '1536x864' })
    expect(generate.mock.calls[0][0]).toMatchObject({ model: 'gpt-image-2.6-flare', size: '1536x864' })
  })
})

describe('editOpenAIImage', () => {
  it('edits with the head of the chain', async () => {
    edit.mockResolvedValueOnce(ok)

    const r = await editOpenAIImage({ sourceUrl: 'https://cdn/a.png', prompt: 'put it on a shirt' })

    expect(edit.mock.calls[0][0].model).toBe('gpt-image-2.6-flare')
    expect(r.modelId).toBe('openai/gpt-image-2.6-flare')
    expect(edit.mock.calls[0][0]).not.toHaveProperty('complexity')
  })

  it('keeps a medium edit on 2.5: the room mockup picked medium to be cheap', async () => {
    edit.mockResolvedValueOnce(ok)

    const r = await editOpenAIImage({ sourceUrl: 'https://cdn/a.png', prompt: 'hang it on a wall', quality: 'medium' })

    expect(edit.mock.calls[0][0]).toMatchObject({ model: 'gpt-image-2.5-flare', quality: 'medium' })
    expect(r.modelId).toBe('openai/gpt-image-2.5-flare')
  })

  it('falls through on an unavailable model, carrying the same inputs', async () => {
    edit.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)

    const r = await editOpenAIImage({
      sourceUrl: 'https://cdn/a.png',
      refUrls: ['https://cdn/b.png'],
      prompt: 'composite',
    })

    expect(r.modelId).toBe('openai/gpt-image-2.5-flare')
    // Both reference images survive the retry — a fallback that dropped the
    // second input would silently stop compositing.
    expect(edit.mock.calls[1][0].image).toHaveLength(2)
  })

  it('does NOT retry a moderation block down the chain', async () => {
    edit.mockRejectedValueOnce(moderationBlocked('gpt-image-2.6-flare'))

    await expect(
      editOpenAIImage({ sourceUrl: 'https://cdn/a.png', prompt: 'x' })
    ).rejects.toThrow(/safety system/)
    expect(edit).toHaveBeenCalledTimes(1)
  })

  it('fetches each source image only once, no matter how far it falls back', async () => {
    // The files are read before the first attempt and reused. Re-fetching per
    // attempt would triple the egress on every fallback.
    edit.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)

    await editOpenAIImage({ sourceUrl: 'https://cdn/a.png', prompt: 'x' })

    expect((global.fetch as any).mock.calls).toHaveLength(1)
  })
})

describe('the unavailable-model cache', () => {
  it('stops re-probing a model this key cannot use', async () => {
    // The whole point: leading the chain with a model the account lacks must
    // not add a wasted round-trip to every render for the rest of the day.
    generate.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'one' })
    expect(generate.mock.calls.map((c: any[]) => c[0].model)).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.5-flare'])

    generate.mockResolvedValueOnce(ok)
    const second = await runOpenAIImage({ prompt: 'two' })

    // Second call skips the known-missing head entirely.
    expect(generate.mock.calls.slice(2).map((c: any[]) => c[0].model)).toEqual(['gpt-image-2.5-flare'])
    expect(second.modelId).toBe('openai/gpt-image-2.5-flare')
  })

  it('forgets the note as soon as the model answers again', async () => {
    generate.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'one' })

    // Access lands. A pinned call proves it works, which must clear the note.
    generate.mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'two', model: 'gpt-image-2.6-flare' })

    generate.mockResolvedValueOnce(ok)
    const third = await runOpenAIImage({ prompt: 'three' })
    expect(third.modelId).toBe('openai/gpt-image-2.6-flare')
  })

  it('still makes one real call when every model is cached unavailable', async () => {
    // Stale local bookkeeping must never be the thing that fails a render —
    // the real API error is always more informative than our own cache.
    generate
      .mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare'))
      .mockRejectedValueOnce(modelMissing('gpt-image-2.5-flare'))
      .mockRejectedValueOnce(modelMissing('gpt-image-2'))
      .mockRejectedValueOnce(modelMissing('gpt-image-1'))
    await expect(runOpenAIImage({ prompt: 'one' })).rejects.toThrow()

    generate.mockRejectedValueOnce(modelMissing('gpt-image-1'))
    await expect(runOpenAIImage({ prompt: 'two' })).rejects.toThrow(/gpt-image-1/)
    expect(generate.mock.calls.slice(4).map((c: any[]) => c[0].model)).toEqual(['gpt-image-1'])
  })

  it('shares the cache with the edit path', async () => {
    generate.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValueOnce(ok)
    await runOpenAIImage({ prompt: 'warm the cache' })

    edit.mockResolvedValueOnce(ok)
    const r = await editOpenAIImage({ sourceUrl: 'https://cdn/a.png', prompt: 'x' })

    expect(edit.mock.calls.map((c: any[]) => c[0].model)).toEqual(['gpt-image-2.5-flare'])
    expect(r.modelId).toBe('openai/gpt-image-2.5-flare')
  })
})

describe('paramsForModel', () => {
  it('strips input_fidelity for every model but gpt-image-1.x (2.5-flare 400s on it, live 2026-09-24)', () => {
    const p = { prompt: 'x', input_fidelity: 'high' }
    expect(paramsForModel('gpt-image-2.6-flare', p)).not.toHaveProperty('input_fidelity')
    expect(paramsForModel('gpt-image-2.5-flare', p)).not.toHaveProperty('input_fidelity')
    expect(paramsForModel('gpt-image-2', p)).not.toHaveProperty('input_fidelity')
    expect(paramsForModel('gpt-image-1.5', p)).toHaveProperty('input_fidelity', 'high')
    expect(paramsForModel('gpt-image-1', p)).toHaveProperty('input_fidelity', 'high')
  })

  it('leaves a 2.5 or 2.6 request untouched', () => {
    // Team plates ask for 1232x1536 and the large canvas for 2560 square: a 2.6
    // that fell into the downgrade would quietly snap both to a standard frame.
    const p = { quality: 'max', size: '1536x864' }
    expect(paramsForModel('gpt-image-2.5-flare', p)).toEqual(p)
    expect(paramsForModel('gpt-image-2.6-flare', p)).toEqual(p)
  })

  it('downgrades the 2.5-only quality tiers for an older model', () => {
    // Otherwise a fallback turns into a hard 400 and the render just fails.
    expect(paramsForModel('gpt-image-2', { quality: 'xhigh' }).quality).toBe('high')
    expect(paramsForModel('gpt-image-2', { quality: 'max' }).quality).toBe('high')
  })

  it('keeps an ordinary quality as-is', () => {
    expect(paramsForModel('gpt-image-2', { quality: 'high' }).quality).toBe('high')
    expect(paramsForModel('gpt-image-1', { quality: 'low' }).quality).toBe('low')
  })

  it('snaps a free-form size to the nearest standard frame, keeping orientation', () => {
    // A landscape request must never come back portrait.
    expect(paramsForModel('gpt-image-2', { size: '1536x864' }).size).toBe('1536x1024')
    expect(paramsForModel('gpt-image-2', { size: '864x1536' }).size).toBe('1024x1536')
    expect(paramsForModel('gpt-image-2', { size: '2048x2048' }).size).toBe('1024x1024')
  })

  it('leaves the standard sizes alone', () => {
    for (const size of ['1024x1024', '1536x1024', '1024x1536', 'auto']) {
      expect(paramsForModel('gpt-image-2', { size }).size).toBe(size)
    }
  })

  it('applies the downgrade on the model that actually runs, not the one asked for', async () => {
    generate
      .mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare'))
      .mockRejectedValueOnce(modelMissing('gpt-image-2.5-flare'))
      .mockResolvedValueOnce(ok)

    await runOpenAIImage({ prompt: 'a cat', quality: 'max', size: '1536x864' })

    expect(generate.mock.calls[0][0]).toMatchObject({ quality: 'max', size: '1536x864' })
    expect(generate.mock.calls[1][0]).toMatchObject({ quality: 'max', size: '1536x864' })
    expect(generate.mock.calls[2][0]).toMatchObject({ model: 'gpt-image-2', quality: 'high', size: '1536x1024' })
  })
})

describe('probeOpenAIImageCredit', () => {
  it('checks the wallet with the cheap model: 2.6 at low bills about 2.6x as much', async () => {
    generate.mockResolvedValueOnce(ok)

    const r = await probeOpenAIImageCredit()

    expect(generate.mock.calls[0][0]).toMatchObject({ model: 'gpt-image-2.5-flare', quality: 'low' })
    expect(r.outcome).toBe('ok')
  })
})

describe('llm_spend booking (task 59895fbb)', () => {
  const USAGE = { input_tokens: 900, output_tokens: 6000, input_tokens_details: { text_tokens: 100, image_tokens: 800 } }
  /** The spend door as the only fetch that matters; the edit-source fetch still answers a PNG. */
  function door() {
    const booked: any[] = []
    global.fetch = vi.fn(async (url: any, init?: any) => {
      if (String(url).endsWith('/api/sifu/app-spend')) {
        booked.push({ headers: init.headers, body: JSON.parse(init.body) })
        return { ok: true, status: 201, json: async () => ({ ok: true, id: 7, usd: 0.19 }) }
      }
      return { ok: true, headers: { get: () => 'image/png' }, arrayBuffer: async () => new ArrayBuffer(4) }
    }) as any
    return booked
  }

  it('books one generate under its action, with the model that actually ran and what it was sent', async () => {
    process.env.SIFU_APP_TOKEN = 'fixture-itp-token'
    try {
      const booked = door()
      generate.mockRejectedValueOnce(modelMissing('gpt-image-2.6-flare')).mockResolvedValue({ ...ok, usage: USAGE })
      await runOpenAIImage({ prompt: 'A shirt for Maria Lopez', quality: 'xhigh', size: '2048x1152', spendAction: 'imagination-premium' })
      expect(booked).toHaveLength(1)
      expect(booked[0].headers['x-sifu-app-token']).toBe('fixture-itp-token')
      expect(booked[0].body).toEqual({
        app: 'imagine-this-printed',
        action: 'imagination-premium',
        kind: 'openai-image',
        model: 'gpt-image-2.5-flare',
        quality: 'xhigh',
        size: '2048x1152',
        ref: null,
        usage: USAGE,
        images: 1,
      })
      expect(JSON.stringify(booked[0].body)).not.toMatch(/Maria|Lopez|shirt/)
    } finally {
      delete process.env.SIFU_APP_TOKEN
    }
  })

  it('books an edit with its n variations once, under image-edit by default, downgraded params as sent', async () => {
    process.env.SIFU_APP_TOKEN = 'fixture-itp-token'
    try {
      const booked = door()
      edit.mockResolvedValue({ data: [{ b64_json: 'aGVsbG8=' }, { b64_json: 'aGVsbG8=' }], usage: USAGE })
      await editOpenAIImageMany({ sourceUrl: 'https://cdn.test/a.png', prompt: 'p', quality: 'max', size: '2048x1152', model: 'gpt-image-2', n: 2 })
      expect(booked).toHaveLength(1)
      expect(booked[0].body).toMatchObject({ action: 'image-edit', model: 'gpt-image-2', quality: 'high', size: '1536x1024', images: 2 })
    } finally {
      delete process.env.SIFU_APP_TOKEN
    }
  })

  it('a refused call books nothing, and no app token sends nothing', async () => {
    process.env.SIFU_APP_TOKEN = 'fixture-itp-token'
    let booked = door()
    generate.mockRejectedValue(moderationBlocked('gpt-image-2.6-flare'))
    await expect(runOpenAIImage({ prompt: 'p' })).rejects.toThrow()
    expect(booked).toHaveLength(0)
    delete process.env.SIFU_APP_TOKEN
    booked = door()
    generate.mockReset()
    generate.mockResolvedValue({ ...ok, usage: USAGE })
    await runOpenAIImage({ prompt: 'p' })
    expect(booked).toHaveLength(0)
  })
})
