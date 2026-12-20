// POST /api/profile/update through the real router (task 9e690330).
//
// Until 2026-12-20 the route wrote user_profiles.social_twitter and
// social_instagram, two columns the live table did not have, so PostgREST
// answered PGRST204 and every customer's Save on Edit Profile was a 500. The
// stand-in database below knows the live table's real columns and refuses any
// other, the way PostgREST does. If the route starts writing a column the live
// table lacks, these tests fail.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import express from 'express'

type Row = Record<string, any>
const { rows, columns } = vi.hoisted(() => ({
  rows: [] as Record<string, any>[],
  columns: new Set<string>(),
}))

// Read from the live schema 2026-12-16 (same read as wholesale.account.test.ts).
const LIVE_USER_PROFILES = `id user_id username display_name first_name last_name bio profile_image location website
  social_links is_public show_order_history show_designs show_models role points itc_balance stripe_account_id
  company_name business_type tax_id wholesale_status wholesale_tier credit_limit payment_terms joined_date
  created_at updated_at avatar_url email_verified metadata preferences email full_name referral_code
  cover_image_url show_activity allow_messages social_tiktok show_reviews shipping_address_line1
  shipping_address_line2 shipping_city shipping_state shipping_zip shipping_country shipping_phone referred_by
  welcome_email_sent_at`.split(/\s+/)

// The columns the fix migration adds, read from the file itself so the list
// cannot claim a column no migration creates.
const MIGRATION = readFileSync(fileURLToPath(new URL(
  '../../supabase/migrations/20261220010000_user_profiles_social_twitter_instagram.sql', import.meta.url)), 'utf8')
const ADDED = [...MIGRATION.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)].map(m => m[1])

function query(table: string) {
  let values: Row | null = null
  let id: unknown
  let one = false
  const run = () => {
    if (table !== 'user_profiles') return { data: null, error: { code: '42P01', message: `no table ${table}` } }
    const unknown = Object.keys(values ?? {}).find(c => !columns.has(c))
    if (unknown) {
      return {
        data: null,
        error: { code: 'PGRST204', message: `Could not find the '${unknown}' column of 'user_profiles' in the schema cache` },
      }
    }
    const hit = rows.filter(r => r.id === id)
    if (values) for (const r of hit) Object.assign(r, values)
    if (one && hit.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    return { data: one ? { ...hit[0] } : hit, error: null }
  }
  const builder: any = {
    update: (v: Row) => { values = v; return builder },
    eq: (_c: string, v: unknown) => { id = v; return builder },
    select: () => builder,
    single: () => { one = true; return builder },
    then: (ok: any, bad: any) => Promise.resolve(run()).then(ok, bad),
  }
  return builder
}

vi.mock('../lib/supabase.js', () => ({ supabase: { from: (t: string) => query(t) } }))
vi.mock('../services/gcs-storage.js', () => ({ uploadFile: vi.fn() }))
vi.mock('../middleware/supabaseAuth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { id: 'cust-1', sub: 'cust-1' }; next() },
}))

const { default: router } = await import('./user.js')

let server: Server
let base = ''

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/profile', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close() })

beforeEach(() => {
  rows.length = 0
  rows.push({ id: 'cust-1', username: 'shopper', display_name: 'Shopper' })
  columns.clear()
  for (const c of [...LIVE_USER_PROFILES, ...ADDED]) columns.add(c)
})

const save = (body: Row) => fetch(`${base}/api/profile/update`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

// What src/pages/ProfileEdit.tsx (/account/profile/edit) sends, empty links included.
const PAGE_BODY = {
  username: 'shopper', displayName: 'Shopper Two', bio: '', location: '', website: '',
  socialTwitter: '', socialInstagram: '', isPublic: true, showDesigns: true,
  shippingAddressLine1: '1 Main St', shippingAddressLine2: '', shippingCity: 'Atlanta', shippingState: 'GA',
  shippingZip: '30301', shippingCountry: 'US', shippingPhone: '', avatarUrl: 'https://example.test/a.jpg',
}

// What src/components/profile/ProfileEditPanel.tsx (My Profile) sends.
const PANEL_BODY = {
  display_name: 'Shopper Three', username: 'shopper', bio: 'hi', location: '', website: '',
  avatar_url: 'https://example.test/b.jpg', cover_image_url: null,
  social_twitter: null, social_instagram: null, social_tiktok: null,
  show_designs: true, show_reviews: true, show_activity: true, allow_messages: true,
}

describe('POST /api/profile/update', () => {
  it('the fix migration adds exactly the two columns the save was missing', () => {
    expect(ADDED.sort()).toEqual(['social_instagram', 'social_twitter'])
    expect(LIVE_USER_PROFILES).not.toContain('social_twitter')
  })

  it('saves the Edit Profile page, photo and shipping address included', async () => {
    const res = await save(PAGE_BODY)
    expect(res.status).toBe(200)
    expect((await res.json()).ok).toBe(true)
    expect(rows[0]).toMatchObject({
      display_name: 'Shopper Two', avatar_url: 'https://example.test/a.jpg',
      shipping_address_line1: '1 Main St', shipping_city: 'Atlanta', shipping_zip: '30301',
    })
  })

  it('saves the My Profile panel', async () => {
    const res = await save(PANEL_BODY)
    expect(res.status).toBe(200)
    expect(rows[0]).toMatchObject({ display_name: 'Shopper Three', avatar_url: 'https://example.test/b.jpg' })
  })

  it('every column the save writes exists on the live table', async () => {
    const written = new Set<string>()
    const spy = vi.spyOn(columns, 'has').mockImplementation(c => { written.add(c); return true })
    await save({ ...PAGE_BODY, ...PANEL_BODY })
    spy.mockRestore()
    const live = new Set([...LIVE_USER_PROFILES, ...ADDED])
    expect([...written].filter(c => !live.has(c))).toEqual([])
  })

  it('without the migration it is the 500 customers saw', async () => {
    for (const c of ADDED) columns.delete(c)
    const res = await save(PAGE_BODY)
    expect(res.status).toBe(500)
    expect((await res.json()).error).toMatch(/social_(twitter|instagram)/)
    expect(rows[0].shipping_city).toBeUndefined()
  })
})
