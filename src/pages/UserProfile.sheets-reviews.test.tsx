// @vitest-environment jsdom
// My Profile silent 400s (task 6ae98f5d). On every /account/profile load two
// Supabase reads asked for columns the live tables do not have, PostgREST
// answered 400 (42703), and the page swallowed both, so saved Imagination
// Sheets and written reviews never showed:
//   - imagination_sheets asked for preview_url; the column is thumbnail_url
//     (supabase/migrations/20251211_imagination_station.sql)
//   - reviews asked for comment; the live column is content (read from the live
//     schema 2026-11-09: id, user_id, product_id, rating, title, content,
//     is_approved, created_at; reviews_product_id_fkey -> products(id) exists,
//     so the product embed itself was never the problem)
// The fake below answers like PostgREST: an unknown column in a select is a
// 42703 error, not data. On the old file both reads fail and these tests go red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import UserProfile from './UserProfile'

const h = vi.hoisted(() => {
  const user = { id: 'user-1', wallet: { itcBalance: 1250 } }
  const PROFILE = {
    id: 'user-1',
    username: 'davidt',
    display_name: 'David Trinidad',
    avatar_url: null,
    cover_image_url: null,
    bio: null,
    location: null,
    website: null,
    role: 'admin',
    created_at: '2026-01-15T00:00:00Z',
    social_twitter: null,
    social_instagram: null,
    social_tiktok: null,
    show_designs: true,
    show_reviews: true,
    show_activity: true,
    allow_messages: false,
    is_public: true
  }
  // Live column sets (embeds are checked separately).
  const COLUMNS: Record<string, string[]> = {
    products: ['id', 'name', 'images', 'status', 'view_count', 'created_at', 'created_by_user_id'],
    imagination_sheets: ['id', 'user_id', 'name', 'print_type', 'sheet_width', 'sheet_height', 'canvas_state',
      'thumbnail_url', 'status', 'itc_spent', 'admin_notes', 'created_at', 'updated_at'],
    reviews: ['id', 'user_id', 'product_id', 'rating', 'title', 'content', 'is_approved', 'created_at'],
    itc_transactions: ['amount', 'user_id', 'type']
  }
  const ROWS: Record<string, Record<string, unknown>[]> = {
    // Newest first on purpose: the sheets are NEWER than the product, which is
    // exactly when the old Featured Designs would have shown a sheet.
    products: [{
      id: 'prod-1', name: 'Mystic Orb Tee', images: ['https://cdn.example/orb.png'], status: 'published',
      view_count: 4, created_at: '2026-10-01T00:00:00Z', product_assets: []
    }],
    imagination_sheets: [
      { id: 'sheet-1', name: 'DTF Sheet - 22.5" x 24"', thumbnail_url: 'https://cdn.example/sheet-1.png',
        print_type: 'dtf', status: 'draft', created_at: '2026-10-27T00:00:00Z', updated_at: '2026-10-27T00:00:00Z' },
      { id: 'sheet-2', name: 'UV DTF Sheet - 16" x 12"', thumbnail_url: null,
        print_type: 'uv_dtf', status: 'draft', created_at: '2026-10-20T00:00:00Z', updated_at: '2026-10-20T00:00:00Z' }
    ],
    reviews: [{
      id: 'rev-1', rating: 4, title: 'Great print', content: 'Colors held up after ten washes.',
      created_at: '2026-10-05T00:00:00Z', product_id: 'prod-1',
      product: { id: 'prod-1', name: 'Mystic Orb Tee', images: ['https://cdn.example/orb.png'] }
    }],
    itc_transactions: []
  }
  const selects: Record<string, string[]> = {}
  return { user, PROFILE, COLUMNS, ROWS, selects, apiGet: vi.fn(async () => ({ data: { orders: [] } })) }
})

vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock('../lib/api', () => ({ default: { get: h.apiGet } }))
vi.mock('../lib/supabase', () => {
  // Top-level select fields, embeds (`alias:table(...)` / `table(...)`) dropped.
  const fields = (select: string) => {
    const out: string[] = []
    let depth = 0, cur = ''
    for (const ch of select) {
      if (ch === '(') depth++
      if (ch === ')') depth--
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
      cur += ch
    }
    if (cur.trim()) out.push(cur.trim())
    return out.filter(f => !f.includes('('))
  }
  const query = (table: string) => {
    let select = '*'
    const q: any = {}
    q.select = (s: string) => {
      select = s
      ;(h.selects[table] ||= []).push(s)
      return q
    }
    for (const m of ['eq', 'in', 'order', 'limit']) q[m] = () => q
    q.single = () => Promise.resolve(
      table === 'user_profiles' || table === 'public_profiles'
        ? { data: h.PROFILE, error: null }
        : { data: null, error: null }
    )
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
      const known = h.COLUMNS[table]
      const missing = known ? fields(select).filter(f => f !== '*' && !known.includes(f)) : []
      const result = missing.length
        ? { data: null, error: { code: '42703', message: `column ${table}.${missing[0]} does not exist` }, count: null }
        : { data: h.ROWS[table] ?? [], error: null, count: (h.ROWS[table] ?? []).length }
      return Promise.resolve(result).then(ok, bad)
    }
    return q
  }
  return { supabase: { from: query } }
})

function renderProfile() {
  return render(
    <MemoryRouter initialEntries={['/account/profile']}>
      <Routes>
        <Route path="/account/profile" element={<UserProfile />} />
      </Routes>
    </MemoryRouter>
  )
}

const hrefs = (root: ParentNode) => Array.from(root.querySelectorAll('a')).map(a => a.getAttribute('href') || '')

describe('My Profile: saved sheets and written reviews load (task 6ae98f5d)', () => {
  let consoleError: ReturnType<typeof vi.spyOn>
  const loadErrors = () => consoleError.mock.calls
    .map((args: unknown[]) => args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    .filter((t: string) => /Error loading (imagination sheets|written reviews)|42703/.test(t))

  beforeEach(() => {
    for (const k of Object.keys(h.selects)) delete h.selects[k]
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    cleanup()
    consoleError.mockRestore()
  })

  it('reads the real columns: thumbnail_url for sheets, content for reviews, and gets no 42703', async () => {
    renderProfile()
    expect(await screen.findByRole('button', { name: /Overview/ })).toBeTruthy()

    expect(h.selects.imagination_sheets?.[0]).toContain('thumbnail_url')
    expect(h.selects.imagination_sheets?.[0]).not.toContain('preview_url')
    expect(h.selects.reviews?.[0]).toContain('content')
    expect(h.selects.reviews?.[0]).not.toMatch(/\bcomment\b/)
    expect(h.selects.reviews?.[0]).toContain('product:products(id, name, images)')
    expect(loadErrors()).toEqual([])
  })

  it('Overview: Featured Designs and Recent Activity show products only, linked to /product/<id>', async () => {
    const { container } = renderProfile()
    const featured = (await screen.findByText('Featured Designs')).closest('div.bg-white') as HTMLElement
    expect(hrefs(featured)).toEqual(['/product/prod-1'])
    expect(within(featured).getByAltText('Mystic Orb Tee')).toBeTruthy()

    const activity = screen.getByText('Recent Activity').closest('div.bg-white') as HTMLElement
    expect(within(activity).getByText('Mystic Orb Tee')).toBeTruthy()
    expect(within(activity).queryByText(/DTF Sheet/)).toBeNull()

    expect(hrefs(container).filter(href => /^\/product\/sheet-/.test(href))).toEqual([])
  })

  it('Designs tab: both saved sheets show, each opens its editor, never /product/<id>', async () => {
    const { container } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: /^\s*Designs\s*$/ }))

    expect(screen.getByText('DTF Sheet - 22.5" x 24"')).toBeTruthy()
    expect(screen.getByText('UV DTF Sheet - 16" x 12"')).toBeTruthy()
    const links = hrefs(container)
    expect(links).toContain('/imagination-station/sheet-1')
    expect(links).toContain('/imagination-station/sheet-2')
    expect(links.filter(href => /^\/product\/sheet-/.test(href))).toEqual([])

    // The sheet with a thumbnail shows it; the one without gets the drawn tile,
    // not a broken /placeholder-design.png.
    expect(screen.getByAltText('DTF Sheet - 22.5" x 24"').getAttribute('src')).toBe('https://cdn.example/sheet-1.png')
    expect(screen.queryByAltText('UV DTF Sheet - 16" x 12"')).toBeNull()
    expect(screen.getByText('No preview yet')).toBeTruthy()
    expect(container.querySelector('img[src="/placeholder-design.png"]')).toBeNull()

    // My Sheets filter counts both sheets.
    const mySheets = screen.getByRole('button', { name: /My Sheets/ })
    expect(mySheets.textContent).toContain('2')
  })

  it('Reviews tab: the written review lists with its product, title and text', async () => {
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: /^\s*Reviews\s*$/ }))

    expect(screen.getByText('Great print')).toBeTruthy()
    expect(screen.getByText('Colors held up after ten washes.')).toBeTruthy()
    expect(screen.getByText('Mystic Orb Tee')).toBeTruthy()
    expect(screen.queryByText('No reviews yet')).toBeNull()
  })

  it('a broken thumbnail falls back to the drawn tile', async () => {
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: /^\s*Designs\s*$/ }))
    const img = screen.getByAltText('DTF Sheet - 22.5" x 24"')
    await act(async () => { fireEvent.error(img) })
    expect(screen.queryByAltText('DTF Sheet - 22.5" x 24"')).toBeNull()
    expect(screen.getAllByText('No preview yet').length).toBe(2)
  })
})
