import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { BRAIN_MODEL, brainSettings, withoutBold } from './openai-brain.js'

const BACKEND = fileURLToPath(new URL('..', import.meta.url))

// The -lite model is a different one and is still served.
const SHUT_DOWN = /google\/gemini-2\.5-(flash|pro)(?![\w-])/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return ['node_modules', 'dist'].includes(entry.name) ? [] : sourceFiles(path)
    return /\.(ts|js|mjs|cjs|json|toml)$|^\.env\.example$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : []
  })
}

describe('models that were shut down', () => {
  it('are not named anywhere in the backend', () => {
    const files = sourceFiles(BACKEND)
    expect(files.length).toBeGreaterThan(200)

    const named = files.filter((f) => SHUT_DOWN.test(readFileSync(f, 'utf8'))).map((f) => relative(BACKEND, f))
    expect(named).toEqual([])
  })

  it.each([
    ['google/gemini-2.5-flash', true],
    ['google/gemini-2.5-flash:online', true],
    ['google/gemini-2.5-pro', true],
    ['google/gemini-2.5-flash-lite', false],
  ])('%s counts as shut down: %s', (model, dead) => {
    expect(SHUT_DOWN.test(`model: '${model}',`)).toBe(dead)
  })
})

describe('brainSettings', () => {
  it('turns thinking off for the shop model, which refuses tools and temperature otherwise', () => {
    expect(BRAIN_MODEL).toBe('gpt-6-luna')
    expect(brainSettings(BRAIN_MODEL, { maxTokens: 500, temperature: 0.8 })).toEqual({
      reasoning_effort: 'none',
      max_completion_tokens: 500,
      temperature: 0.8,
    })
  })

  it('sends a gpt-5 model no temperature and no max_tokens', () => {
    expect(brainSettings('gpt-5.6-terra', { maxTokens: 900, temperature: 0.6 })).toEqual({ max_completion_tokens: 900 })
  })
})

it('withoutBold keeps the words and drops the asterisks', () => {
  expect(withoutBold('Check **My Orders** or **email** us. 5 * 3')).toBe('Check My Orders or email us. 5 * 3')
})
