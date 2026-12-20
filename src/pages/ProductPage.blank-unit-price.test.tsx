// @vitest-environment jsdom
// ProductPage "Unit price with this blank" (task 7c9ec8a9): the line under the
// Shirt Quality cards adds the picked size's own price, so it reads what the
// cart charges. Seen live 2026-12-18: 2XL + Soft Ring-Spun read $28.00 while
// the cart charged $30.50.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ProductPage from './ProductPage'

const h = vi.hoisted(() => ({ find: vi.fn() }))

vi.mock('../lib/product-link', () => ({ findProductByKey: h.find }))
vi.mock('../lib/supabase', () => {
  const q = { select: () => q, eq: () => q, in: async () => ({ data: [], error: null }) }
  return { supabase: { from: () => q } }
})
vi.mock('../context/CartContext', () => ({ useCart: () => ({ addToCart: vi.fn() }) }))
vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('../hooks/useToast', () => {
  const toast = { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }
  return { useToast: () => toast }
})
vi.mock('../components/VirtualTryOn', () => ({ default: () => null }))
vi.mock('../components/product/YouMayAlsoLike', () => ({ YouMayAlsoLike: () => null }))
vi.mock('../components/reviews/RealReviews', () => ({ ProductSocialProof: () => null }))
vi.mock('../components/ProtectedImage', () => ({ default: () => null }))

// The live row's pricing fields (thanksgiving-stuffed-unbuttoned-tee, read 2026-12-19).
const ROW = {
  id: 'eebf084e-34e9-412f-9be4-c206f4a5c828',
  slug: 'thanksgiving-stuffed-unbuttoned-tee',
  name: 'Funny Thanksgiving T-Shirt | Relaxed Fit Tee',
  description: 'A tee.',
  price: 25,
  category: 'shirts',
  images: [],
  metadata: { print_placement: 'front-center' },
  sizes: ['S', 'M', 'L', 'XL', '2XL', '3XL', '4XL', 'YXS', 'YS', 'YM', 'YL', 'YXL'],
  colors: ['#FFFFFF'],
  status: 'active',
  approved: true
}

async function unitLineFor(size: string): Promise<string> {
  h.find.mockResolvedValue({ row: ROW, replaced: false })
  render(
    <MemoryRouter initialEntries={[`/product/${ROW.slug}`]}>
      <Routes>
        <Route path="/product/:id" element={<ProductPage />} />
      </Routes>
    </MemoryRouter>
  )
  await screen.findByRole('heading', { level: 1, name: /Funny Thanksgiving/ })
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${size}\\b`) }))
  fireEvent.click(screen.getByRole('button', { name: /Soft Ring-Spun/ }))
  return screen.getByText(/Unit price with this blank/).textContent ?? ''
}

afterEach(cleanup)

describe('ProductPage unit price with a better blank', () => {
  it('2XL + Soft Ring-Spun reads $30.50, what the cart charges', async () => {
    expect(await unitLineFor('2XL')).toContain('$30.50')
  })

  it('YM + Soft Ring-Spun takes the youth $3.00 off', async () => {
    expect(await unitLineFor('YM')).toContain('$25.00')
  })

  it('M + Soft Ring-Spun still reads $28.00', async () => {
    expect(await unitLineFor('M')).toContain('$28.00')
  })
})
