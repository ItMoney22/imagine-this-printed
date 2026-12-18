// The model behind the shop's chat and writing lanes, called direct at OpenAI on OPENAI_API_KEY.
//
// These lanes ran on two Gemini 2.5 models through OpenRouter until every provider stopped
// serving them; the store chat then answered each message with an error (found 2026-12-18,
// task bb494625). gpt-6-luna reads pictures and calls tools, at $0.10 in and $0.50 out per
// million tokens (OpenAI's pricing page, 2026-12-18).

import type OpenAI from 'openai'

export const BRAIN_MODEL = process.env.OPENAI_TEXT_MODEL || 'gpt-6-luna'

/** Second try for the lanes that read a picture: dearer, and the house vision model. */
export const VISION_FALLBACK_MODEL = process.env.OPENAI_VISION_MODEL || 'gpt-5.6-terra'

/**
 * The length and temperature settings `model` accepts.
 *
 * gpt-6 models refuse tools and any temperature unless thinking is off. Thinking is also billed
 * as output and counts against the cap, so a short cap can come back empty. gpt-5 and o-series
 * models refuse max_tokens and any temperature.
 */
export function brainSettings(model: string, opts: { maxTokens?: number; temperature?: number } = {}) {
  const { maxTokens, temperature } = opts
  if (/^gpt-6/.test(model)) {
    // The installed SDK's type is older than 'none'; OpenAI takes it.
    const off = 'none' as string as OpenAI.ReasoningEffort
    return { reasoning_effort: off, max_completion_tokens: maxTokens, temperature }
  }
  if (/^(o[1-9]|gpt-5)/.test(model)) return { max_completion_tokens: maxTokens }
  return { max_tokens: maxTokens, temperature }
}

/** For words that land where bold does not render, so the reader would see the asterisks. */
export const withoutBold = (text: string) => text.replace(/\*\*(.+?)\*\*/g, '$1')
