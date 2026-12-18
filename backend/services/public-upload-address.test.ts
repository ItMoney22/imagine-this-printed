// The four upload helpers hand back an address that never dies (task 8d33af00).
//
// They used to hand back a one-year signed link, and callers store whatever they
// get. Deleting one storage key on 2026-11-09 killed 1,468 stored photo links at
// once. The photo bucket answers anyone, so the plain address is all it takes.
//
// This runs Google's real storage client with a throwaway key: only the upload
// itself is stubbed, so every signature below is one the real signer made.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { File } from '@google-cloud/storage'
import { stampedUrl } from './public-file-url.js'

const PUBLIC = 'imagine-this-printed-main'
const PRIVATE = 'imagine-this-printed-products'
const HOST = 'https://storage.googleapis.com'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`
const SIGNED = /[?&](GoogleAccessId|Expires|Signature|X-Goog-[A-Za-z]+)=/

vi.mock('node-fetch', () => ({
  default: async () => ({ ok: true, buffer: async () => PNG, headers: { get: () => 'image/png' } }),
}))

let gcs: typeof import('./google-cloud-storage.js')
let store: typeof import('./gcs-storage.js')
const save = vi.spyOn(File.prototype, 'save').mockImplementation(async () => undefined as any)
const savedTo = () => save.mock.contexts.map((f: any) => `${f.bucket.name}/${f.name}`)

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  process.env.GCS_PROJECT_ID = 'test-project'
  process.env.GCS_BUCKET_NAME = PUBLIC
  process.env.GCS_CREDENTIALS = JSON.stringify({ client_email: 'uploader@test.iam.gserviceaccount.com', private_key: privateKey })
  delete process.env.GCS_CREDENTIALS_PATH
  gcs = await import('./google-cloud-storage.js')
  store = await import('./gcs-storage.js')
})

beforeEach(() => save.mockClear())

describe('each upload helper returns the plain address', () => {
  it('uploadImageFromUrl', async () => {
    const out = await gcs.uploadImageFromUrl('https://replicate.delivery/x.png', 'mockups/tee/flat_lay/tee-1.png')
    expect(out).toEqual({ publicUrl: `${HOST}/${PUBLIC}/mockups/tee/flat_lay/tee-1.png`, path: 'mockups/tee/flat_lay/tee-1.png' })
    expect(savedTo()).toEqual([`${PUBLIC}/mockups/tee/flat_lay/tee-1.png`])
  })

  it('uploadImageFromBase64', async () => {
    const out = await gcs.uploadImageFromBase64(DATA_URL, 'mockups/shirts/1.png')
    expect(out).toEqual({ publicUrl: `${HOST}/${PUBLIC}/mockups/shirts/1.png`, path: 'mockups/shirts/1.png' })
    expect(savedTo()).toEqual([`${PUBLIC}/mockups/shirts/1.png`])
  })

  it('uploadImageFromBuffer', async () => {
    const out = await gcs.uploadImageFromBuffer(PNG, 'products/abc.png', 'image/png')
    expect(out).toEqual({ publicUrl: `${HOST}/${PUBLIC}/products/abc.png`, path: 'products/abc.png' })
    expect(savedTo()).toEqual([`${PUBLIC}/products/abc.png`])
  })

  it('uploadFile, and the two that go through it', async () => {
    const avatar = await store.uploadFile(PNG, { userId: 'u1', folder: 'avatars', filename: '1.png' })
    expect(avatar).toEqual({ publicUrl: `${HOST}/${PUBLIC}/users/u1/avatars/1.png`, gcsPath: 'users/u1/avatars/1.png', filename: '1.png' })
    const thumb = await store.uploadFromDataUrl(DATA_URL, { userId: 'u1', folder: 'thumbnails', filename: 't.png' })
    expect(thumb.publicUrl).toBe(`${HOST}/${PUBLIC}/users/u1/thumbnails/t.png`)
    const temp = await store.uploadFile(PNG, { userId: 'u1', folder: 'temp', filename: 'd.png' })
    expect(temp.publicUrl).toBe(`${HOST}/${PUBLIC}/temp/designs/d.png`)
    expect(store.getPublicUrl(avatar.gcsPath)).toBe(avatar.publicUrl)
  })
})

describe('the address is the one Google itself writes', () => {
  // A customer's own file name lands in the path (imagination-station uploads).
  // The links already stored kept the signer's spelling, so a new one must match
  // it letter for letter or the same file reads as two different photos.
  const odd = "imagination-station/u1/9f-Mom & Dad's (final) #1 100%? +é*!.png"

  it.each(['uploadImageFromBuffer', 'uploadFile'] as const)('%s percent-encodes every segment', async (helper) => {
    const name = odd.split('/').pop()!
    const { url, path } = helper === 'uploadFile'
      ? await store.uploadFile(PNG, { userId: 'u1', folder: 'uploads', filename: name }).then((r) => ({ url: r.publicUrl, path: r.gcsPath }))
      : await gcs.uploadImageFromBuffer(PNG, odd).then((r) => ({ url: r.publicUrl, path: r.path }))
    expect(url).toBe((await gcs.getSignedUrl(path)).split('?')[0])
    expect(new URL(url).search + new URL(url).hash).toBe('')
    expect(gcs.extractPathFromSignedUrl(url)).toBe(path)
  })
})

describe('the stamp for a file saved over an older one', () => {
  it('is new every time, even twice in one millisecond, and keeps the path', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1797533420813)
    const plain = `${HOST}/${PUBLIC}/3d-models/m1/concept.png`
    const made = Array.from({ length: 50 }, () => stampedUrl(plain))
    vi.mocked(Date.now).mockRestore()
    expect(new Set(made).size).toBe(50)
    expect(made.every((u) => u.startsWith(`${plain}?v=`) && gcs.extractPathFromSignedUrl(u) === '3d-models/m1/concept.png')).toBe(true)
    expect(stampedUrl(`${plain}?a=1`)).toMatch(/\?a=1&v=\d+$/)
  })
})

describe('what still signs', () => {
  it('getSignedUrl, generateSignedUrl and the private bucket', async () => {
    const short = await gcs.getSignedUrl('tryon/u1/a.png', 60)
    expect(short).toMatch(SIGNED)
    expect(short.startsWith(`${HOST}/${PUBLIC}/tryon/u1/a.png?`)).toBe(true)
    const mins = (Number(new URL(short).searchParams.get('Expires')) * 1000 - Date.now()) / 60_000
    expect(mins).toBeGreaterThan(58)
    expect(mins).toBeLessThan(61)

    expect(await store.generateSignedUrl('users/name-prints/a.stl', 24)).toMatch(/X-Goog-Expires=86400/)

    const press = await gcs.signObjectInBucket(PRIVATE, 'print-ready/a.png', 15, 'press.png')
    expect(press).toMatch(SIGNED)
    expect(press.startsWith(`${HOST}/${PRIVATE}/print-ready/a.png?`)).toBe(true)
    expect(press).toContain('response-content-disposition=')

    // A private save still answers with the path and nothing that opens.
    expect(await gcs.uploadBufferToBucket(PRIVATE, PNG, 'print-ready/a.png')).toBe('print-ready/a.png')
    expect(savedTo()).toEqual([`${PRIVATE}/print-ready/a.png`])
  })
})
