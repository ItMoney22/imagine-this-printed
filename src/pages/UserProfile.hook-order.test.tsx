// @vitest-environment jsdom
// My Profile crash (task e04ad2b2): UserProfile called useMemo (headerProfile)
// AFTER its `if (isLoading)` and `if (error || !profile)` early returns, so the
// loading render ran one hook fewer than the loaded render and React threw #310
// ("Rendered more hooks than during the previous render") for every signed-in
// user on /account/profile. These tests drive the real page from loading to
// loaded and fail on the old code.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import UserProfile from './UserProfile'

const h = vi.hoisted(() => {
  // A stable user object: the page's load effect depends on `user`, so a new
  // object per render would refire the load forever.
  const user = { id: 'user-1', wallet: { itcBalance: 1250 } }
  let release: (value: unknown) => void = () => {}
  let profileGate: Promise<unknown> = Promise.resolve()
  return {
    user,
    get profileGate() { return profileGate },
    holdProfile(): void {
      profileGate = new Promise(resolve => { release = resolve })
    },
    releaseProfile(value: unknown): void { release(value) },
    apiGet: vi.fn(async () => ({ data: { orders: [] } }))
  }
})

vi.mock('../context/SupabaseAuthContext', () => ({ useAuth: () => ({ user: h.user }) }))
vi.mock('../lib/api', () => ({ default: { get: h.apiGet } }))
vi.mock('../lib/supabase', () => {
  // Chainable query: every filter returns the query; awaiting it gives an empty
  // list. `.single()` on a profile table waits on the test's gate, which is what
  // keeps the first render in the loading state until the test lets it go.
  const query = (table: string) => {
    const q: any = {}
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) q[m] = () => q
    q.single = () =>
      table === 'user_profiles' || table === 'public_profiles'
        ? h.profileGate
        : Promise.resolve({ data: null, error: null })
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, count: 0 }).then(ok, bad)
    return q
  }
  return { supabase: { from: query } }
})

const PROFILE = {
  id: 'user-1',
  username: 'davidt',
  display_name: 'David Trinidad',
  avatar_url: null,
  cover_image_url: null,
  bio: 'Prints things.',
  location: 'Rockmart, GA',
  website: null,
  role: 'admin',
  created_at: '2026-01-15T00:00:00Z',
  social_twitter: null,
  social_instagram: null,
  social_tiktok: null,
  show_designs: true,
  show_reviews: true,
  show_activity: false,
  allow_messages: false,
  is_public: true
}

const HOOK_ORDER = /Rendered (more|fewer) hooks|Minified React error #310|change in the order of Hooks/i

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/account/profile" element={<UserProfile />} />
        <Route path="/profile/:username" element={<UserProfile />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('UserProfile hook order (React #310)', () => {
  let consoleError: ReturnType<typeof vi.spyOn>
  const windowErrors: string[] = []
  const onWindowError = (e: ErrorEvent) => { windowErrors.push(String(e.error?.message ?? e.message)) }

  const hookOrderErrors = () => [
    ...consoleError.mock.calls.map((args: unknown[]) => args.map(a => (a instanceof Error ? a.message : String(a))).join(' ')),
    ...windowErrors
  ].filter(text => HOOK_ORDER.test(text))

  beforeEach(() => {
    h.holdProfile()
    h.apiGet.mockClear()
    windowErrors.length = 0
    window.addEventListener('error', onWindowError)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    window.removeEventListener('error', onWindowError)
    consoleError.mockRestore()
  })

  it('/account/profile: loading render, then the loaded profile, with no hook-order error', async () => {
    const { container } = renderAt('/account/profile')

    // First render: the loading skeleton, no profile yet.
    expect(container.querySelector('.animate-pulse')).toBeTruthy()
    expect(screen.queryByText('David Trinidad')).toBeNull()

    // Second render: the profile arrives. The old code threw #310 here.
    await act(async () => { h.releaseProfile({ data: PROFILE, error: null }) })

    // The header got the mapped profile (headerProfile): name, handle, location, bio.
    expect((await screen.findAllByText('David Trinidad')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('@davidt').length).toBeGreaterThan(0)
    expect(screen.getByText('Rockmart, GA')).toBeTruthy()
    expect(screen.getByText('Prints things.')).toBeTruthy()
    // Own profile: tabs and the owner's quick links are on the page.
    expect(screen.getByRole('button', { name: /Overview/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Orders/ })).toBeTruthy()
    expect(screen.getByText('View Wallet')).toBeTruthy()
    expect(container.querySelector('.animate-pulse')).toBeNull()

    expect(hookOrderErrors()).toEqual([])
  })

  it('/profile/:username: the public page also goes loading -> loaded cleanly', async () => {
    renderAt('/profile/davidt')
    await act(async () => { h.releaseProfile({ data: PROFILE, error: null }) })

    expect((await screen.findAllByText('David Trinidad')).length).toBeGreaterThan(0)
    expect(hookOrderErrors()).toEqual([])
  })

  it('loading -> error shows the error card, not a crash', async () => {
    renderAt('/account/profile')
    await act(async () => { h.releaseProfile({ data: null, error: { message: 'boom' } }) })

    expect(await screen.findByText('Something went wrong')).toBeTruthy()
    expect(hookOrderErrors()).toEqual([])
  })
})
