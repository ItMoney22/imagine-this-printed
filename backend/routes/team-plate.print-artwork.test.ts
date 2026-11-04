import { beforeEach, describe, expect, it, vi } from 'vitest'

// GET /api/team-plate/:productId/print-artwork (task cca4a8a3) hands out links to
// the press files, so the guard IS the feature. requireAdmin runs for real here:
// only the token check ahead of it and the role lookup under it are stood in for.

process.env.SUPABASE_URL ||= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key'

const PRIVATE = 'imagine-this-printed-products'
const FRONT = `gs://${PRIVATE}/print-ready/p1/front.png`
const BACK = `gs://${PRIVATE}/print-ready/p1/back.png`

let product: any = null
const roles: Record<string, string> = { 'admin-1': 'admin', 'shopper-1': 'customer', 'vendor-1': 'vendor', 'manager-1': 'manager' }

const sign = vi.fn(async (_bucket: string, path: string) => `https://signed.test/${path}?Signature=fresh`)

vi.mock('../lib/supabase.js', () => ({
  supabase: {
    from: () => {
      const chain: any = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: product, error: null }) }
      return chain
    },
  },
}))
vi.mock('../middleware/supabaseAuth.js', () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!req.signedInAs) return res.status(401).json({ error: 'Unauthorized' })
    req.user = { sub: req.signedInAs }
    next()
  },
}))
vi.mock('../lib/role-cache.js', () => ({ getCachedRole: async (id: string) => roles[id] ?? null }))
vi.mock('../services/google-cloud-storage.js', () => ({
  signObjectInBucket: (...a: any[]) => (sign as any)(...a),
  uploadBufferToBucket: vi.fn(),
}))
vi.mock('../services/gcs-storage.js', () => ({ uploadFile: vi.fn() }))
vi.mock('../services/team-plate/plate-store.js', () => ({ realDeps: {}, renderOrGetCached: vi.fn() }))
vi.mock('../services/lettering-check.js', () => ({ readLettering: vi.fn() }))
vi.mock('../services/team-plate/authoring.js', () => ({
  borderBackground: vi.fn(), deriveZonesAndDistress: vi.fn(), erasePlate: vi.fn(), eyedropColours: vi.fn(),
}))

const { default: router } = await import('./team-plate.js')

function makeRes() {
  const res: any = { statusCode: 200, body: undefined }
  res.status = (c: number) => { res.statusCode = c; return res }
  res.json = (b: any) => { res.body = b; return res }
  return res
}

/** Runs the route's whole chain in order, stopping where a guard answers. */
async function get(signedInAs: string | null, productId = 'p1') {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:productId/print-artwork' && l.route?.methods?.get)
  expect(layer, 'route is registered').toBeTruthy()
  const req: any = { params: { productId }, signedInAs }
  const res = makeRes()
  for (const { handle } of layer.route.stack) {
    let advanced = false
    await handle(req, res, () => { advanced = true })
    if (!advanced) break
  }
  return res
}

beforeEach(() => {
  sign.mockClear()
  product = { id: 'p1', name: 'Tee', metadata: { print_artwork: { front_image: FRONT, back_image: BACK } } }
})

describe('GET /:productId/print-artwork', () => {
  it('gives an admin fresh links to both press files', async () => {
    const res = await get('admin-1')
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      front_image: 'https://signed.test/print-ready/p1/front.png?Signature=fresh',
      back_image: 'https://signed.test/print-ready/p1/back.png?Signature=fresh',
    })
  })

  it.each([['shopper-1'], ['vendor-1'], ['manager-1']])('refuses %s and signs nothing', async (who) => {
    const res = await get(who)
    expect(res.statusCode).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('signed.test')
    expect(sign).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller and signs nothing', async () => {
    const res = await get(null)
    expect(res.statusCode).toBe(401)
    expect(sign).not.toHaveBeenCalled()
  })

  it('answers 404 for a product that is not there', async () => {
    product = null
    expect((await get('admin-1')).statusCode).toBe(404)
  })

  it('never hands back a gs:// value: a file it cannot sign comes back null', async () => {
    sign.mockRejectedValueOnce(new Error('signing is down'))
    const res = await get('admin-1')
    expect(res.statusCode).toBe(200)
    expect(JSON.stringify(res.body)).not.toContain('gs://')
    expect(res.body.front_image).toBeNull()
  })

  it('passes an older stored link through, so the page works before the rows are converted', async () => {
    product.metadata.print_artwork = { back_image: 'https://cdn.example/back.png' }
    const res = await get('admin-1')
    expect(res.body).toEqual({ front_image: null, back_image: 'https://cdn.example/back.png' })
    expect(sign).not.toHaveBeenCalled()
  })

  it('answers nulls for a product with no artwork tagged', async () => {
    product.metadata = {}
    expect((await get('admin-1')).body).toEqual({ front_image: null, back_image: null })
  })
})
