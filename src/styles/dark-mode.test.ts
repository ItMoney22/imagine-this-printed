// @vitest-environment node
import { readFileSync } from 'node:fs'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import { expect, it } from 'vitest'

// The site is light only. Without darkMode: 'class' in tailwind.config.js, every dark: style follows the visitor's
// phone, and on a phone set to dark the Manage order buttons were dark words on dark boxes (task 47f27833).
// Tailwind reads this file too: a class name written here would ship in the site's stylesheet.
it('no style follows the phone into dark mode', async () => {
  const from = 'src/index.css'
  const { css } = await postcss([tailwindcss('./tailwind.config.js')]).process(readFileSync(from, 'utf8'), { from })
  expect(css).toContain(':is(.dark *)')
  expect(css).not.toContain('prefers-color-scheme')
}, 30000)
