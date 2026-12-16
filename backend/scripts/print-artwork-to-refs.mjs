#!/usr/bin/env node
// Turn the links in products.metadata.print_artwork and print_upscale into gs:// references
// (Watchtower task cca4a8a3, 2026-11-04).
//
// products.metadata is public once a product is active, so a link stored there is a working link to
// the file. Readers sign a reference per read (services/private-files.ts), and the code before this
// task cannot, so run this only AFTER that code is live: a converted row shows dead art on old code.
//
// Rules are in lib/private-move-rules.mjs (artworkRefs). A reference to a file in the public bucket
// protects nothing, because that bucket answers any plain path. So a source file nothing else needs
// goes to the private bucket at the same path; a source something else needs stays public and keeps
// its bucket in the reference.
//
// For each source: copy, check size + md5, rewrite the rows, then with --delete-public scan every text
// column and delete only if nothing still points at the public file. The main bucket keeps deleted
// objects 7 days:
//   gcloud storage restore gs://imagine-this-printed-main/<path>#<generation>
//
// Only the two metadata keys are written, merged under a row lock, so a step flow save in the same
// moment keeps its own keys. No product_assets write, so no gallery rebuild. Idempotent, dry run
// unless --apply. Never prints a signed link.
//
// Usage (from backend/):
//   node scripts/print-artwork-to-refs.mjs --env <path to backend/.env>
//        [--apply --before <rows-before.json>] [--delete-public]
import fs from 'node:fs'
import dotenv from 'dotenv'
import pg from 'pg'
import { Storage } from '@google-cloud/storage'
import { artworkRefs, namesPublicFile } from './lib/private-move-rules.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

// override:true: an inherited shell env must not shadow backend/.env (see import-designs.mjs).
dotenv.config({ path: opt('--env') || '.env', override: true })

const APPLY = flag('--apply')
const DELETE_PUBLIC = flag('--delete-public')
const BEFORE = opt('--before')
const PUBLIC_BUCKET = process.env.GCS_BUCKET_NAME || 'imagine-this-printed-main'
const PRIVATE_BUCKET = process.env.PRINT_FILES_BUCKET || 'imagine-this-printed-products'

if (APPLY && !BEFORE) throw new Error('--apply needs --before <file>: the rows have to be restorable')
if (DELETE_PUBLIC && !APPLY) throw new Error('--delete-public needs --apply')

const storage = new Storage({
  projectId: process.env.GCS_PROJECT_ID,
  credentials: process.env.GCS_CREDENTIALS ? JSON.parse(process.env.GCS_CREDENTIALS) : undefined,
})

/**
 * Everything that names a file, by its bare path: some columns store it with no
 * bucket. Other columns come back as "table.column" -> rows; products.metadata
 * comes back as rows, for the caller to judge with namesPublicFile.
 */
async function referencesTo(db, path) {
  const needles = [...new Set([path, encodeURI(path)])].map((p) => `%${p}%`)
  const { rows: columns } = await db.query(`
    select c.table_name, c.column_name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')`)
  const found = {}
  for (const { table_name: table, column_name: column } of columns) {
    if (table === 'products' && column === 'metadata') continue
    const { rows } = await db.query(`select count(*)::int n from "${table}" where "${column}"::text like any($1)`, [needles])
    if (rows[0].n) found[`${table}.${column}`] = rows[0].n
  }
  const { rows } = await db.query(`select id, metadata from products where metadata::text like any($1)`, [needles])
  return { found, metadataRows: rows }
}

/** Sources something other than the two rewritten fields needs, so they must stay public. */
async function sharedSources(db, products) {
  const shared = new Set()
  const none = new Set()
  const candidates = new Set(products.flatMap((p) => artworkRefs(p.metadata, PUBLIC_BUCKET, PRIVATE_BUCKET, none).moves))
  for (const path of candidates) {
    const { found, metadataRows } = await referencesTo(db, path)
    const elsewhere = metadataRows.some((row) => {
      if (!products.some((p) => p.id === row.id)) return true
      return namesPublicFile(artworkRefs(row.metadata, PUBLIC_BUCKET, PRIVATE_BUCKET, none).metadata, path, PRIVATE_BUCKET)
    })
    if (Object.keys(found).length || elsewhere) {
      shared.add(path)
      console.log(`  shared, stays public: ${path} ${JSON.stringify(found)}`)
    }
  }
  return shared
}

async function copyVerified(path) {
  const source = storage.bucket(PUBLIC_BUCKET).file(path)
  const target = storage.bucket(PRIVATE_BUCKET).file(path)
  const [from] = await source.getMetadata()
  const [exists] = await target.exists()
  if (!exists) await source.copy(target)
  const [to] = await target.getMetadata()
  if (to.md5Hash !== from.md5Hash || String(to.size) !== String(from.size)) {
    throw new Error(`copy of ${path} does not match its source`)
  }
  console.log(`  private copy ok: ${path} (${from.size} bytes)`)
}

async function main() {
  const url = new URL(process.env.DATABASE_URL)
  url.searchParams.delete('sslmode') // the pooler's chain is self-signed, see setup-email-system.ts
  const db = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: false }, statement_timeout: 60_000 })
  await db.connect()
  try {
    const { rows: all } = await db.query(`select id, status, metadata from products where metadata ? 'print_artwork' or metadata ? 'print_upscale'`)
    const none = new Set()
    const products = all.filter((p) => {
      const next = artworkRefs(p.metadata, PUBLIC_BUCKET, PRIVATE_BUCKET, none).metadata
      return JSON.stringify(next) !== JSON.stringify(p.metadata)
    })
    console.log(`${products.length} of ${all.length} rows have links to convert`)

    const shared = await sharedSources(db, products)
    const moves = [...new Set(products.flatMap((p) => artworkRefs(p.metadata, PUBLIC_BUCKET, PRIVATE_BUCKET, shared).moves))]
    for (const p of products) console.log(`  ${p.id} ${p.status}`)
    console.log(`${moves.length} source files go private, ${shared.size} stay public`)
    if (!APPLY) { console.log('dry run: nothing changed'); return }

    for (const path of moves) await copyVerified(path)

    fs.writeFileSync(BEFORE, JSON.stringify(products.map((p) => ({
      id: p.id, print_artwork: p.metadata.print_artwork, print_upscale: p.metadata.print_upscale,
    })), null, 2))

    await db.query('begin')
    try {
      for (const { id } of products) {
        const { rows } = await db.query('select metadata from products where id = $1 for update', [id])
        const { metadata: next } = artworkRefs(rows[0].metadata, PUBLIC_BUCKET, PRIVATE_BUCKET, shared)
        const patch = {}
        for (const key of ['print_artwork', 'print_upscale']) if (key in next) patch[key] = next[key]
        await db.query('update products set metadata = metadata || $2::jsonb where id = $1', [id, JSON.stringify(patch)])
      }
      await db.query('commit')
    } catch (e) { await db.query('rollback'); throw e }
    console.log(`${products.length} rows converted`)

    if (!DELETE_PUBLIC) return
    for (const path of moves) {
      const { found, metadataRows } = await referencesTo(db, path)
      const inMetadata = metadataRows.filter((row) => namesPublicFile(row.metadata, path, PRIVATE_BUCKET))
      if (Object.keys(found).length || inMetadata.length) {
        console.log(`  NOT deleted, still referenced: ${path} ${JSON.stringify(found)} metadata rows ${inMetadata.length}`)
        process.exitCode = 1
        continue
      }
      await storage.bucket(PUBLIC_BUCKET).file(path).delete()
      console.log(`  deleted public copy: ${path}`)
    }
  } finally {
    await db.end()
  }
}

main().catch((e) => { console.error(e.message); process.exit(1) })
