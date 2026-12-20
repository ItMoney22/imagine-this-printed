// @vitest-environment jsdom
// A cart line reads what the cart charges for it (task be482fb6). The line used to floor the size
// delta at 0, so a youth tee + Soft Ring-Spun read $28.00 over a $25.00 Subtotal: the total takes the
// $3.00 youth discount (CartContext nonEligibleYouthDiscount), the line did not. The 2 for $25 deal
// never takes the youth discount, so a bundled youth line must not either. Real CartProvider, seeded
// the way a returning shopper's cart loads (localStorage), so the Subtotal is the real calculator's.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../components/product/YouMayAlsoLike', () => ({ YouMayAlsoLike: () => null }))

const { CartProvider } = await import('../context/CartContext')
const { default: Cart } = await import('./Cart')

// The live rows' pricing fields (2026-12-19).
const thanksgiving = { id: 'thanks', slug: 'thanksgiving-stuffed-unbuttoned-tee', name: 'Funny Thanksgiving T-Shirt', description: '', price: 25, images: [], category: 'shirts', inStock: true, metadata: { product_type: 'tshirt' } }
const lion = { id: 'lion', slug: 'roar-to-the-skies-lion-tee', name: 'Roar to the Skies Lion Tee', description: '', price: 25, images: [], category: 'shirts', inStock: true, metadata: { product_type: 'tshirt', isThreeForTwentyFive: true } }

function renderCart(item: Record<string, unknown>) {
  window.localStorage.setItem('itp_cart_v1', JSON.stringify({ items: [{ id: 'line-1', quantity: 1, selectedColor: 'white', printLocation: 'front', ...item }] }))
  render(<MemoryRouter><CartProvider><Cart /></CartProvider></MemoryRouter>)
  const li = screen.getByRole('button', { name: 'Remove' }).closest('li')!
  const line = li.querySelector('p.font-semibold')!.textContent
  const subtotal = screen.getByText('Subtotal').nextElementSibling!.textContent
  return { line, subtotal, chips: li.textContent }
}

afterEach(() => { cleanup(); window.localStorage.clear() })

describe('cart line price by size', () => {
  it('a youth tee + Soft Ring-Spun line reads $25.00, the Subtotal it is charged', () => {
    const r = renderCart({ product: thanksgiving, selectedSize: 'YM', selectedTier: 'soft' })
    expect(r.subtotal).toBe('$25.00')
    expect(r.line).toBe('$25.00')
    expect(r.chips).toContain('YM (-$3.00)')
  })

  it('2XL + Soft Ring-Spun still reads $30.50 and M + Soft $28.00, each its Subtotal', () => {
    expect(renderCart({ product: thanksgiving, selectedSize: '2XL', selectedTier: 'soft' })).toMatchObject({ line: '$30.50', subtotal: '$30.50' })
    cleanup(); window.localStorage.clear()
    expect(renderCart({ product: thanksgiving, selectedSize: 'M', selectedTier: 'soft' })).toMatchObject({ line: '$28.00', subtotal: '$28.00' })
  })

  it('a 2 for $25 youth tee takes no youth discount on the line, matching what it is charged', () => {
    const r = renderCart({ product: lion, selectedSize: 'YM', selectedTier: 'soft' })
    expect(r).toMatchObject({ line: '$28.00', subtotal: '$28.00' })
    expect(r.chips).not.toContain('-$3.00')
    cleanup(); window.localStorage.clear()
    expect(renderCart({ product: lion, selectedSize: 'YM' })).toMatchObject({ line: '$25.00', subtotal: '$25.00' })
  })
})
