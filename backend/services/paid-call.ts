/**
 * Pay first, then call the vendor; refund if the call fails (money audit 2026-11-27, ITP P3 + P4).
 * The room / wall shot and Mr. Imagine's voice lines were free. Prices come from
 * imagination_pricing when a row exists, never under the no-loss floor (config/itc-pricing.ts).
 */
import { pricingService } from './imagination-pricing.js'
import { generateVoiceResponse } from './voiceGenerator.js'
import { LIST_ITC, floorCost, voiceLineItc, type FloorFeature } from '../config/itc-pricing.js'

export class NotEnoughItc extends Error {
  readonly status = 402
  readonly code = 'itc_needed'
  constructor(readonly cost: number) {
    super(`This needs ${cost} ITC and your wallet is a little short. Add ITC from your wallet and try again.`)
    this.name = 'NotEnoughItc'
  }
}

/** The price of `feature` today: its imagination_pricing row (David's list price when there is none), lifted to the floor. */
export async function featurePrice(feature: FloorFeature): Promise<number> {
  const row = await pricingService.getPricing(feature).catch(() => null)
  return floorCost(feature, row?.current_cost ?? LIST_ITC[feature])
}

export async function payThenRun<T>(userId: string, cost: number, reason: string, run: () => Promise<T>): Promise<T> {
  try {
    await pricingService.deductITC(userId, cost, reason)
  } catch (e: any) {
    if (/insufficient/i.test(String(e?.message))) throw new NotEnoughItc(cost)
    throw e
  }
  try {
    return await run()
  } catch (e) {
    await pricingService.refundITC(userId, cost, reason)
    throw e
  }
}

/** Mr. Imagine (or a persona) reads `text` out loud, paid per started 10 seconds. */
export async function speakPaid(
  userId: string,
  text: string,
  options: Parameters<typeof generateVoiceResponse>[1] = {}
): Promise<{ audioUrl: string; cost: number }> {
  const cost = voiceLineItc(text)
  const audioUrl = await payThenRun(userId, cost, 'voice_line', () => generateVoiceResponse(text, options))
  return { audioUrl, cost }
}
