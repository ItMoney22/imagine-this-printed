// @vitest-environment jsdom
// 2 for $25 cart lines add up to the Subtotal (task 17982cfa). The cart pools bundle units across lines
// (CartContext calculateTotal: every 2 eligible units = $25), but each line read list price x quantity,
// so 2 x Roar to the Skies Lion Tee showed $50.00 over a $25.00 Subtotal. Bundle lines now show their
// share of the deal and say "2 for $25"; every other line is unchanged. Real CartProvider, seeded the way
// a returning shopper's cart loads (localStorage), so the Subtotal is the real calculator's.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { bundleLineSharesCents, bundleTotalCents, BUNDLE_DEAL } from '../../backend/shared/promos'

vi.mock('../components/product/YouMayAlsoLike', () => ({ YouMayAlsoLike: () => null }))

const { CartProvider } = await import('../context/CartContext')
const { default: Cart } = await import('./Cart')

// The live rows' pricing fields (2026-12-19).
const thanksgiving = { id: 'thanks', slug: 'thanksgiving-stuffed-unbuttoned-tee', name: 'Funny Thanksgiving T-Shirt', description: '', price: 25, images: [], category: 'shirts', inStock: true, metadata: { product_type: 'tshirt' } }
const lion = { id: 'lion', slug: 'roar-to-the-skies-lion-tee', name: 'Roar to the Skies Lion Tee', description: '', price: 25, images: [], category: 'shirts', inStock: true, metadata: { product_type: 'tshirt', isThreeForTwentyFive: true } }

function renderCart(items: Record<string, unknown>[]) {
  window.localStorage.setItem('itp_cart_v1', JSON.stringify({
    items: items.map((item, i) => ({ id: `line-${i + 1}`, quantity: 1, selectedColor: 'white', printLocation: 'front', ...item })),
  }))
  render(<MemoryRouter><CartProvider><Cart /></CartProvider></MemoryRouter>)
  const lis = screen.getAllByRole('button', { name: 'Remove' }).map((b) => b.closest('li')!)
  const lines = lis.map((li) => li.querySelector('p.font-semibold')!.textContent!)
  const sum = lines.reduce((s, t) => s + Math.round(Number(t.replace('$', '')) * 100), 0)
  const subtotal = screen.getByText('Subtotal').nextElementSibling!.textContent
  return { lines, sum: `$${(sum / 100).toFixed(2)}`, subtotal, chips: lis.map((li) => li.textContent) }
}

afterEach(() => { cleanup(); window.localStorage.clear() })

describe('2 for $25 cart lines', () => {
  it('2 x Roar to the Skies Lion Tee on one line reads $25.00, the Subtotal, and says 2 for $25', () => {
    const r = renderCart([{ product: lion, selectedSize: 'M', quantity: 2 }])
    expect(r.subtotal).toBe('$25.00')
    expect(r.lines).toEqual(['$25.00'])
    expect(r.chips[0]).toContain('2 for $25')
  })

  it('two bundle lines at qty 1 each read $12.50 and add up to the $25.00 Subtotal', () => {
    const r = renderCart([{ product: lion, selectedSize: 'M' }, { product: lion, selectedSize: 'L' }])
    expect(r).toMatchObject({ lines: ['$12.50', '$12.50'], sum: '$25.00', subtotal: '$25.00' })
  })

  it('an odd unit out pays the deal price, and 2XL / tier extras stay on their own line', () => {
    const r = renderCart([{ product: lion, selectedSize: 'M', quantity: 2 }, { product: lion, selectedSize: '2XL', selectedTier: 'soft' }])
    expect(r.subtotal).toBe('$55.50')
    expect(r).toMatchObject({ lines: ['$25.00', '$30.50'], sum: '$55.50' })
  })

  it('a non-bundle line keeps its plain price x quantity and no deal note, beside a bundle line', () => {
    const r = renderCart([{ product: thanksgiving, selectedSize: 'M', selectedTier: 'soft', quantity: 2 }, { product: lion, selectedSize: 'M', quantity: 2 }])
    expect(r).toMatchObject({ lines: ['$56.00', '$25.00'], sum: '$81.00', subtotal: '$81.00' })
    expect(r.chips[0]).not.toContain('2 for $25')
  })

  it('a single bundle tee still reads $25.00 over a $25.00 Subtotal', () => {
    expect(renderCart([{ product: lion, selectedSize: 'M' }])).toMatchObject({ lines: ['$25.00'], subtotal: '$25.00' })
  })
})

describe('bundleLineSharesCents', () => {
  it('always sums to bundleTotalCents', () => {
    for (const qtys of [[2], [1, 1], [3], [2, 1], [0, 3, 0, 2], [1, 1, 1], [5, 0, 4]]) {
      const total = qtys.reduce((a, b) => a + b, 0)
      const shares = bundleLineSharesCents(qtys, BUNDLE_DEAL.priceCents)
      expect(shares.reduce((a, b) => a + b, 0)).toBe(bundleTotalCents(total, BUNDLE_DEAL.priceCents))
      qtys.forEach((q, i) => { if (q === 0) expect(shares[i]).toBe(0) })
    }
  })
})
