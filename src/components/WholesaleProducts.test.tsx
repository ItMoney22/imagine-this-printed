// @vitest-environment jsdom
// The wholesale Products tab (task 7bb63cbd): it showed one shirt typed into the page,
// at a price the checkout did not charge, with five controls that did nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom'

const db = vi.hoisted(() => ({ rows: [] as any[], error: null as any, filters: [] as string[], reads: [] as number[][] }))
vi.mock('../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => { db.filters.push(`${table}.${c}=${v}`); return q },
        or: (f: string) => { db.filters.push(f); return q },
        order: () => q,
        range: async (from: number, to: number) => { db.reads.push([from, to]); return db.error ? { data: null, error: db.error } : { data: db.rows.slice(from, to + 1), error: null } },
      }
      return q
    },
  },
}))

const { default: WholesaleProducts } = await import('./WholesaleProducts')

const row = (id: string, name: string, price: number, more: any = {}) => ({ id, name, price, description: '', category: 'shirts', images: [`/${id}.webp`], is_active: true, metadata: {}, sizes: [], colors: [], ...more })
const BLANK = { garment: { blank: true, pricing: { default: { S: 3.44, '2XL': 7.97 }, by_color: { White: { S: 3.21 } } } } }
const catalog = () => [
  row('tee', 'Lion Tee', 25),
  row('hoodie', 'Wolf Hoodie', 44.99, { category: 'hoodies', description: 'A warm one' }),
  row('pair', 'Alien Tee', 24.99, { metadata: { isThreeForTwentyFive: true } }),
  row('metal', 'Orbit Print', 8.95, { category: 'metal-art', sizes: ['4x6', '8x10'] }),
  row('blank', 'Heavy Cotton Tee', 3.21, { metadata: BLANK }),
  row('faith', 'Walk By Faith', 24.99, { metadata: { source: 'merch-studio' } }),
]
const ProductPage = () => <p>product page {useParams().id}</p>
const open = (tier = 'silver', discountRate = 0.25) => render(
  <MemoryRouter initialEntries={['/wholesale']}>
    <Routes>
      <Route path="/wholesale" element={<WholesaleProducts tier={tier} discountRate={discountRate} />} />
      <Route path="/product/:id" element={<ProductPage />} />
    </Routes>
  </MemoryRouter>
)
const card = (name: string) => screen.getByRole('link', { name: new RegExp(name) })
const names = () => screen.getAllByRole('listitem').map(li => within(li).getByRole('img').getAttribute('alt'))

beforeEach(() => Object.assign(db, { rows: catalog(), error: null, filters: [], reads: [] }))
afterEach(cleanup)

describe('the wholesale Products tab', () => {
  it('lists published products only, at the tier price the server sent', async () => {
    open()
    await screen.findAllByRole('listitem')
    expect(names()).toEqual(['Lion Tee', 'Wolf Hoodie', 'Alien Tee', 'Orbit Print', 'Heavy Cotton Tee', 'Walk By Faith'])
    expect(db.filters).toEqual(['products.status=active', 'products.is_active=true', expect.stringContaining('approved_by_admin')])
    expect(card('Lion Tee').textContent).toMatch(/\$18\.75\$25\.00Your Silver price/)
    expect(card('Wolf Hoodie').textContent).toMatch(/\$33\.74\$44\.99/)
    expect(card('Orbit Print').textContent).toMatch(/from\$6\.71\$8\.95/)
    expect(document.body.textContent).toContain('Silver prices, 25% off')
  })

  it('a 2 for $25 shirt shows what checkout charges for one and for two', async () => {
    open()
    await screen.findAllByRole('listitem')
    expect(card('Alien Tee').textContent).toMatch(/\$18\.75\$25\.00.*2 for \$18\.75/)
  })

  it('a blank tee and a creator shirt keep their own price', async () => {
    open('platinum', 0.45)
    await screen.findAllByRole('listitem')
    expect(card('Lion Tee').textContent).toContain('$13.75')
    expect(card('Heavy Cotton Tee').textContent).toMatch(/from\$3\.21Regular price/)
    expect(card('Walk By Faith').textContent).toMatch(/\$24\.99Regular price/)
  })

  it('a product opens its product page', async () => {
    open()
    await screen.findAllByRole('listitem')
    fireEvent.click(card('Wolf Hoodie'))
    expect(screen.getByText('product page hoodie')).toBeTruthy()
  })

  it('category, sort and search each change the list', async () => {
    open()
    await screen.findAllByRole('listitem')
    fireEvent.click(screen.getByRole('button', { name: /^Hoodies/ }))
    expect(names()).toEqual(['Wolf Hoodie'])
    fireEvent.click(screen.getByRole('button', { name: /^Blank Tees/ }))
    expect(names()).toEqual(['Heavy Cotton Tee'])
    expect(screen.queryByRole('button', { name: /^Tumblers/ })).toBeNull() // nothing in it
    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    const sort = screen.getByLabelText('Sort')
    fireEvent.change(sort, { target: { value: 'price-low' } })
    // By what this buyer pays: Walk By Faith (24.99) lands above the $25 tees (18.75).
    expect(names()).toEqual(['Heavy Cotton Tee', 'Orbit Print', 'Lion Tee', 'Alien Tee', 'Walk By Faith', 'Wolf Hoodie'])
    fireEvent.change(sort, { target: { value: 'price-high' } })
    expect(names()[0]).toBe('Wolf Hoodie')
    fireEvent.change(sort, { target: { value: 'name' } })
    expect(names()[0]).toBe('Alien Tee')
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: ' WARM ' } })
    expect(names()).toEqual(['Wolf Hoodie'])
    expect(screen.getByRole('status').textContent).toBe('1 product')
  })

  it('a search with no match offers the way back', async () => {
    open()
    await screen.findAllByRole('listitem')
    fireEvent.change(screen.getByLabelText('Search products'), { target: { value: 'zebra' } })
    expect(screen.getByText('Nothing matches "zebra".')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }))
    expect(names()).toHaveLength(6)
  })

  it('shows 24, then the rest, and reads past 1,000', async () => {
    db.rows = Array.from({ length: 1030 }, (_, i) => row(`p${i}`, `Tee ${i}`, 25))
    open()
    expect(await screen.findAllByRole('listitem')).toHaveLength(24)
    expect(screen.getByRole('status').textContent).toBe('1030 products')
    expect(db.reads).toEqual([[0, 999], [1000, 1999]])
    fireEvent.click(screen.getByRole('button', { name: 'Show 24 more' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(48)
  })

  it('a failed read says so and can be tried again', async () => {
    db.error = new Error('HTTP 500')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    open()
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not load/)
    expect(document.body.textContent).not.toMatch(/\$|500/)
    db.error = null
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findAllByRole('listitem')).toHaveLength(6)
    log.mockRestore()
  })
})
