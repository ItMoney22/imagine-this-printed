// @vitest-environment jsdom
// Profile links on the public page (task 0e0a201e). The save writes Twitter /
// Instagram into user_profiles.social_links and the public page reads the
// public_profiles view, which carries social_links (not social_twitter /
// social_instagram). The page used to build its links from those two columns,
// so a saved link never showed. This drives the real page with a public row.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import UserProfile from './UserProfile'

const h = vi.hoisted(() => ({ row: null as unknown, user: { id: 'viewer-1' } }))

vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock('../lib/api', () => ({ default: { get: vi.fn(async () => ({ data: { orders: [] } })) } }))
vi.mock('../lib/supabase', () => {
  const query = (table: string) => {
    const q: any = {}
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) q[m] = () => q
    q.single = () => Promise.resolve(
      table === 'user_profiles' || table === 'public_profiles' ? { data: h.row, error: null } : { data: null, error: null })
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, count: 0 }).then(ok, bad)
    return q
  }
  return { supabase: { from: query } }
})

// The shape public_profiles returns: social_links + social_tiktok, no social_twitter.
const PUBLIC_ROW = {
  id: 'maker-1', username: 'maker', display_name: 'Maker', avatar_url: null, cover_image_url: null,
  bio: '', location: '', website: '', role: 'customer', created_at: '2026-01-01T00:00:00Z',
  social_links: { twitter: 'https://x.com/maker', instagram: 'https://instagram.com/maker', linkedin: 'https://li/maker' },
  social_tiktok: null, is_public: true, show_designs: true, show_reviews: true, show_activity: false, allow_messages: false,
}

async function renderPublic(row: unknown) {
  h.row = row
  const view = render(
    <MemoryRouter initialEntries={['/profile/maker']}>
      <Routes><Route path="/profile/:username" element={<UserProfile />} /></Routes>
    </MemoryRouter>
  )
  await act(async () => {})
  await view.findAllByText('Maker')
  return view
}

describe('public profile shows the links saved in social_links', () => {
  afterEach(() => cleanup())

  it('Twitter and Instagram from social_links render as links', async () => {
    const { container } = await renderPublic(PUBLIC_ROW)
    expect(container.querySelector('a[href="https://x.com/maker"]')).toBeTruthy()
    expect(container.querySelector('a[href="https://instagram.com/maker"]')).toBeTruthy()
  })

  it('LinkedIn from social_links renders as a link (task 8e4f8cf8)', async () => {
    const { container } = await renderPublic({ ...PUBLIC_ROW, social_links: { linkedin: 'https://linkedin.com/in/maker' } })
    expect(container.querySelector('a[href="https://linkedin.com/in/maker"]')).toBeTruthy()
    cleanup()
    const b = await renderPublic({ ...PUBLIC_ROW, social_links: { linkedin: 'linkedin.com/in/bare' } })
    expect(b.container.querySelector('a[href="https://linkedin.com/in/bare"]')).toBeTruthy()
  })

  it('TikTok shows from social_links, or from the older social_tiktok column', async () => {
    const a = await renderPublic({ ...PUBLIC_ROW, social_links: { tiktok: 'https://tiktok.com/@a' } })
    expect(a.container.querySelector('a[href="https://tiktok.com/@a"]')).toBeTruthy()
    cleanup()
    const b = await renderPublic({ ...PUBLIC_ROW, social_links: {}, social_tiktok: 'https://tiktok.com/@b' })
    expect(b.container.querySelector('a[href="https://tiktok.com/@b"]')).toBeTruthy()
  })

  it('X, Instagram and TikTok typed with no https:// open the outside site (task fc729f42)', async () => {
    const { container } = await renderPublic({ ...PUBLIC_ROW, social_links: {
      twitter: 'twitter.com/name', instagram: 'instagram.com/name', tiktok: 'tiktok.com/@name' } })
    expect(container.querySelector('a[href="https://twitter.com/name"]')).toBeTruthy()
    expect(container.querySelector('a[href="https://instagram.com/name"]')).toBeTruthy()
    expect(container.querySelector('a[href="https://tiktok.com/@name"]')).toBeTruthy()
    expect(container.querySelector('a[href^="twitter.com"], a[href^="instagram.com"], a[href^="tiktok.com"]')).toBeNull()
    cleanup()
    const b = await renderPublic({ ...PUBLIC_ROW, social_links: {}, social_tiktok: 'tiktok.com/@old' })
    expect(b.container.querySelector('a[href="https://tiktok.com/@old"]')).toBeTruthy()
  })

  it('X, Instagram and TikTok already starting with https:// are unchanged (task fc729f42)', async () => {
    const { container } = await renderPublic({ ...PUBLIC_ROW, social_links: {
      twitter: 'https://x.com/name', instagram: 'https://www.instagram.com/name', tiktok: 'https://www.tiktok.com/@name' } })
    expect(container.querySelector('a[href="https://x.com/name"]')).toBeTruthy()
    expect(container.querySelector('a[href="https://www.instagram.com/name"]')).toBeTruthy()
    expect(container.querySelector('a[href="https://www.tiktok.com/@name"]')).toBeTruthy()
  })

  it('no links stored: no link icons, no crash', async () => {
    const { container } = await renderPublic({ ...PUBLIC_ROW, social_links: null })
    expect(container.querySelector('a[href*="x.com"]')).toBeNull()
  })
})
