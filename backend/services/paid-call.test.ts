import { describe, it, expect, vi, beforeEach } from 'vitest'

// backend/services/paid-call.ts: the room / wall shot and voice lines were free (money audit
// 2026-11-27, ITP P3 + P4). They are now paid first, refunded if the vendor call fails, and
// refused with a plain message when the wallet is short, before any vendor call.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

let balance: number
const deductITC = vi.fn(async (_u: string, amount: number, _reason: string) => {
  if (balance < amount) throw new Error('Insufficient ITC balance')
  balance -= amount
})
const refundITC = vi.fn(async (_u: string, amount: number, _reason: string) => {
  balance += amount
})
const getPricing = vi.fn(async (_k: string): Promise<any> => null)
vi.mock('./imagination-pricing.js', () => ({ pricingService: { deductITC, refundITC, getPricing } }))

const generateVoiceResponse = vi.fn(async (_t: string, _o?: any) => 'data:audio/mpeg;base64,AAAA')
vi.mock('./voiceGenerator.js', () => ({ generateVoiceResponse }))

const { payThenRun, featurePrice, speakPaid, NotEnoughItc } = await import('./paid-call')

beforeEach(() => {
  balance = 100
  deductITC.mockClear()
  refundITC.mockClear()
  getPricing.mockReset()
  getPricing.mockResolvedValue(null)
  generateVoiceResponse.mockReset()
  generateVoiceResponse.mockResolvedValue('data:audio/mpeg;base64,AAAA')
})

describe('payThenRun', () => {
  it('charges, then runs', async () => {
    const run = vi.fn(async () => 'ok')
    expect(await payThenRun('u', 5, 'room_mockup', run)).toBe('ok')
    expect(balance).toBe(95)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('refunds when the vendor call fails', async () => {
    await expect(payThenRun('u', 5, 'room_mockup', async () => { throw new Error('vendor down') })).rejects.toThrow('vendor down')
    expect(balance).toBe(100)
    expect(refundITC).toHaveBeenCalledWith('u', 5, 'room_mockup')
  })

  it('refuses a short wallet without calling the vendor', async () => {
    balance = 4
    const run = vi.fn(async () => 'ok')
    const err = await payThenRun('u', 5, 'room_mockup', run).catch((e) => e)
    expect(err).toBeInstanceOf(NotEnoughItc)
    expect(err.status).toBe(402)
    expect(err.cost).toBe(5)
    expect(err.message).toMatch(/5 ITC/)
    expect(run).not.toHaveBeenCalled()
    expect(balance).toBe(4)
  })
})

describe('featurePrice', () => {
  it('uses the list price when the price row is missing, or the floor where there is none', async () => {
    expect(await featurePrice('room_mockup')).toBe(10)
    expect(await featurePrice('voice_line')).toBe(2)
  })

  it('never goes under the floor, even in a promo', async () => {
    getPricing.mockResolvedValue({ current_cost: 0 })
    expect(await featurePrice('room_mockup')).toBe(5)
  })

  it('keeps a higher database price', async () => {
    getPricing.mockResolvedValue({ current_cost: 12 })
    expect(await featurePrice('room_mockup')).toBe(12)
  })
})

describe('speakPaid', () => {
  it('charges 2 ITC per started 10 seconds of speech, then speaks', async () => {
    const r = await speakPaid('u', 'a'.repeat(200))
    expect(r).toEqual({ audioUrl: 'data:audio/mpeg;base64,AAAA', cost: 4 })
    expect(balance).toBe(96)
  })

  it('refunds when the voice fails', async () => {
    generateVoiceResponse.mockRejectedValue(new Error('tts down'))
    await expect(speakPaid('u', 'hello')).rejects.toThrow('tts down')
    expect(balance).toBe(100)
  })

  it('stays silent and free when the wallet is short', async () => {
    balance = 1
    await expect(speakPaid('u', 'hello')).rejects.toBeInstanceOf(NotEnoughItc)
    expect(generateVoiceResponse).not.toHaveBeenCalled()
    expect(balance).toBe(1)
  })
})
