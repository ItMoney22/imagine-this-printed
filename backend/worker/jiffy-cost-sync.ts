// ---------------------------------------------------------------------------
// Monthly Jiffy blank-cost sync (Watchtower 213c2183, follow-up to 767f74d4).
//
// Supplier prices move; a stale cost table is a silent margin leak. This runs
// the same commands a person ran by hand, once a month, in this order:
//
//   1. scripts/sync-jiffy-costs.ts --colors all     costs -> blank_variant_costs
//   2. scripts/reprice-catalog-variants.ts          costs -> variant price stamps
//   3. scripts/jiffy-capture.ts                     Jiffy -> data/jiffy-blank-costs.json
//   4. scripts/seed-blanks.ts                       capture -> blank-line product prices
//   5. negative-margin check (services/negative-margin.ts)
//   6. capture diff (shared/blank-cost-diff.ts): any colour that moved >5%, any size dropped
//
// The scripts are run as child processes, unchanged, so the manual commands
// and the worker can never drift apart. A failed step stops the steps that
// depend on it (a failed sync must not reprice off stale costs; a failed
// capture must not seed blanks off yesterday's file) and is reported.
//
// REPORTING TARGET (decided 2026-10-12): the admin bell (admin_notifications,
// type health_alert) + an email to ADMIN_ALERT_EMAIL + the worker log. Same
// channels as the image-credit pause, minus the phone pings -- a monthly price
// finding is not an outage. Nothing is sent when the run is clean.
//
// ONCE A MONTH, ACROSS RESTARTS AND INSTANCES: the claim is a row in
// admin_settings keyed jiffy_cost_sync:YYYY-MM (key is the primary key, so one
// process wins the insert). A failed run is retried after RETRY_AFTER_HOURS, up
// to MAX_ATTEMPTS.
//
// Kill switches: JIFFY_COST_SYNC_ENABLED=false stops the clock.
// JIFFY_COST_SYNC_APPLY=false runs everything as --dry-run (reprice + seed
// write nothing) and still reports.
// ---------------------------------------------------------------------------

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { supabase } from '../lib/supabase.js'
import { sendEmail } from '../utils/email.js'
import { loadVariantCosts, type CostIndex } from '../services/variant-cost-resolver.js'
import {
  findNegativeMargins,
  worstPerListing,
  type MarginProductRow,
  type NegativeMargin,
} from '../services/negative-margin.js'
import {
  diffBlankCosts,
  hasBlankCostFindings,
  COST_MOVE_ALERT_PCT,
  type BlankCostDiff,
  type BlankCostFile,
} from '../shared/blank-cost-diff.js'
import { isBlankGarmentMeta } from '../shared/blank-pricing.js'

export const SYNC_KEY_PREFIX = 'jiffy_cost_sync:'
export const MAX_ATTEMPTS = 3
export const RETRY_AFTER_HOURS = 6
const TICK_MS = 60 * 60 * 1000
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000
const STEP_TIMEOUT_MS = 30 * 60 * 1000
/** A 'running' row older than this belongs to a process that died mid-run. */
const STALE_RUNNING_MS = 4 * 60 * 60 * 1000
const APPAREL_CATEGORIES = ['shirts', 't-shirts', 'hoodies', 'apparel']

// --------------------------------------------------------------------------
// Schedule
// --------------------------------------------------------------------------

export function monthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
}

/** Day of month (UTC) the run becomes due. 1..28 so every month has one. */
export function syncDay(env: NodeJS.ProcessEnv = process.env): number {
  const n = Math.floor(Number(env.JIFFY_COST_SYNC_DAY))
  return Number.isFinite(n) && n >= 1 && n <= 28 ? n : 1
}

export interface SyncRecord {
  status: 'running' | 'done' | 'failed'
  attempts: number
  started_at: string
  finished_at?: string
  summary?: string
}

/** Is a run due, given this month's row (or none)? Pure. */
export function isDue(now: Date, row: { value: SyncRecord } | null, day = syncDay()): 'claim' | 'retry' | null {
  if (now.getUTCDate() < day) return null
  if (!row) return 'claim'
  const v = row.value
  if (v.status === 'done') return null
  if (v.attempts >= MAX_ATTEMPTS) return null
  if (v.status === 'running') {
    // A run that died mid-flight (deploy, crash) must not block the month forever.
    const started = Date.parse(v.started_at)
    return Number.isFinite(started) && now.getTime() - started > STALE_RUNNING_MS ? 'retry' : null
  }
  const finished = Date.parse(v.finished_at ?? v.started_at)
  return Number.isFinite(finished) && now.getTime() - finished >= RETRY_AFTER_HOURS * 3_600_000 ? 'retry' : null
}

// --------------------------------------------------------------------------
// Steps
// --------------------------------------------------------------------------

export interface StepSpec {
  name: string
  script: string
  args: string[]
  /** Names of steps that must have passed. */
  needs: string[]
}

export function buildSteps(apply: boolean): StepSpec[] {
  const dry = apply ? [] : ['--dry-run']
  return [
    { name: 'sync-costs', script: 'sync-jiffy-costs.ts', args: ['--colors', 'all', ...dry], needs: [] },
    { name: 'reprice', script: 'reprice-catalog-variants.ts', args: [...dry], needs: ['sync-costs'] },
    { name: 'capture', script: 'jiffy-capture.ts', args: [], needs: [] },
    { name: 'seed-blanks', script: 'seed-blanks.ts', args: [...dry], needs: ['capture'] },
  ]
}

export interface StepResult {
  name: string
  status: 'ok' | 'failed' | 'skipped'
  detail: string
}

export type RunStep = (spec: StepSpec) => Promise<{ ok: boolean; tail: string }>

/** Run the steps in order, skipping any whose prerequisites failed. */
export async function runSteps(specs: StepSpec[], run: RunStep): Promise<StepResult[]> {
  const results: StepResult[] = []
  const passed = new Set<string>()
  for (const spec of specs) {
    const blocked = spec.needs.filter((n) => !passed.has(n))
    if (blocked.length) {
      results.push({ name: spec.name, status: 'skipped', detail: `needs ${blocked.join(', ')}` })
      continue
    }
    try {
      const r = await run(spec)
      results.push({ name: spec.name, status: r.ok ? 'ok' : 'failed', detail: r.tail })
      if (r.ok) passed.add(spec.name)
    } catch (e) {
      results.push({ name: spec.name, status: 'failed', detail: e instanceof Error ? e.message : String(e) })
    }
  }
  return results
}

export function backendRoot(from = fileURLToPath(import.meta.url)): string {
  let dir = path.dirname(from)
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'scripts'))) return dir
    dir = path.dirname(dir)
  }
  throw new Error('could not find the backend root (package.json + scripts/)')
}

/** Real step runner: `node --import tsx scripts/<script> ...`, same as `npx tsx` by hand. */
export const spawnStep: RunStep = (spec) =>
  new Promise((resolve) => {
    const root = backendRoot()
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(root, 'scripts', spec.script), ...spec.args],
      { cwd: root, env: process.env }
    )
    let out = ''
    const keep = (b: Buffer) => {
      out = (out + b.toString()).slice(-4000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => child.kill('SIGKILL'), STEP_TIMEOUT_MS)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, tail: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const lines = out.trim().split('\n').filter(Boolean)
      resolve({ ok: code === 0, tail: (code === 0 ? lines.slice(-1) : lines.slice(-3)).join(' | ').slice(0, 400) })
    })
  })

// --------------------------------------------------------------------------
// Report
// --------------------------------------------------------------------------

export interface SyncReport {
  steps: StepResult[]
  negatives: NegativeMargin[]
  diff: BlankCostDiff | null
  applied: boolean
}

export function reportNeedsAlert(r: SyncReport): boolean {
  return (
    r.steps.some((s) => s.status !== 'ok') ||
    r.negatives.length > 0 ||
    (r.diff !== null && hasBlankCostFindings(r.diff))
  )
}

export function formatReport(r: SyncReport): { subject: string; text: string } {
  const lines: string[] = []
  const failed = r.steps.filter((s) => s.status !== 'ok')
  const listings = worstPerListing(r.negatives)

  if (failed.length) {
    lines.push('STEPS THAT DID NOT RUN CLEAN:')
    for (const s of failed) lines.push(`  - ${s.name}: ${s.status}${s.detail ? ` (${s.detail})` : ''}`)
  }
  if (listings.length) {
    lines.push(`NEGATIVE MARGIN - ${listings.length} listing(s) now sell below their blank cost:`)
    for (const n of listings.slice(0, 15)) {
      lines.push(
        `  - ${n.name}: ${n.tier} ${n.size}${n.color ? ` ${n.color}` : ''} sells $${n.price.toFixed(2)}, blank $${n.cost.toFixed(2)} (${n.margin.toFixed(2)})`
      )
    }
    if (listings.length > 15) lines.push(`  ...and ${listings.length - 15} more`)
  }
  if (r.diff) {
    if (r.diff.moves.length) {
      lines.push(`COST MOVED > ${COST_MOVE_ALERT_PCT}% - ${r.diff.moves.length} colour x size:`)
      for (const m of r.diff.moves.slice(0, 15)) {
        lines.push(`  - ${m.tier} ${m.color} ${m.size}: $${m.from.toFixed(2)} -> $${m.to.toFixed(2)} (${m.pct > 0 ? '+' : ''}${m.pct}%)`)
      }
      if (r.diff.moves.length > 15) lines.push(`  ...and ${r.diff.moves.length - 15} more`)
    }
    if (r.diff.droppedColors.length) {
      lines.push(`COLOURS JIFFY DROPPED: ${r.diff.droppedColors.map((d) => `${d.tier}/${d.color}`).join(', ')}`)
    }
    if (r.diff.dropped.length) {
      lines.push(`SIZES JIFFY DROPPED - ${r.diff.dropped.length}:`)
      for (const d of r.diff.dropped.slice(0, 15)) lines.push(`  - ${d.tier} ${d.color} ${d.size} (was $${d.lastCost.toFixed(2)})`)
      if (r.diff.dropped.length > 15) lines.push(`  ...and ${r.diff.dropped.length - 15} more`)
    }
  }
  if (!r.applied) lines.push('(dry run: JIFFY_COST_SYNC_APPLY=false, nothing was written)')

  const bits: string[] = []
  if (failed.length) bits.push(`${failed.length} step(s) failed`)
  if (listings.length) bits.push(`${listings.length} negative-margin listing(s)`)
  if (r.diff && r.diff.moves.length) bits.push(`${r.diff.moves.length} cost move(s)`)
  if (r.diff && (r.diff.dropped.length || r.diff.droppedColors.length)) bits.push('Jiffy dropped sizes/colours')
  return { subject: `Jiffy monthly cost sync: ${bits.join(', ') || 'clean'}`, text: lines.join('\n') }
}

// --------------------------------------------------------------------------
// One run
// --------------------------------------------------------------------------

export interface SyncDeps {
  runStep: RunStep
  loadMarginInputs(): Promise<{ products: MarginProductRow[]; index: CostIndex }>
  readCapture(): BlankCostFile | null
  alert(subject: string, text: string): Promise<void>
}

export async function runJiffyCostSync(
  deps: SyncDeps,
  apply = true
): Promise<{ report: SyncReport; summary: string; ok: boolean }> {
  const before = deps.readCapture()
  const steps = await runSteps(buildSteps(apply), deps.runStep)
  const byName = new Map(steps.map((s) => [s.name, s]))

  let negatives: NegativeMargin[] = []
  try {
    const { products, index } = await deps.loadMarginInputs()
    negatives = findNegativeMargins(products, index)
  } catch (e) {
    steps.push({ name: 'margin-check', status: 'failed', detail: e instanceof Error ? e.message : String(e) })
  }

  let diff: BlankCostDiff | null = null
  if (byName.get('capture')?.status === 'ok') {
    const after = deps.readCapture()
    if (after) diff = diffBlankCosts(before, after)
  }

  const report: SyncReport = { steps, negatives, diff, applied: apply }
  const { subject, text } = formatReport(report)
  if (reportNeedsAlert(report)) {
    console.error(`[jiffy-cost-sync] ${subject}\n${text}`)
    try {
      await deps.alert(subject, text)
    } catch (e) {
      console.error('[jiffy-cost-sync] alert failed:', e)
    }
  } else {
    console.log('[jiffy-cost-sync] clean - costs synced, no negative margins, no cost moves over 5%')
  }
  const ok = steps.every((s) => s.status === 'ok')
  return { report, summary: subject, ok }
}

// --------------------------------------------------------------------------
// Wiring (real deps) + clock
// --------------------------------------------------------------------------

const captureFile = () => path.join(backendRoot(), 'data', 'jiffy-blank-costs.json')

export const realDeps: SyncDeps = {
  runStep: spawnStep,
  async loadMarginInputs() {
    const { index } = await loadVariantCosts()
    const { data, error } = await supabase
      .from('products')
      .select('id, name, category, price, metadata')
      .in('category', APPAREL_CATEGORIES)
      .eq('status', 'active')
    if (error) throw new Error(`could not load products: ${error.message}`)
    const products = ((data || []) as MarginProductRow[]).filter((p) => !isBlankGarmentMeta(p.metadata ?? null))
    return { products, index }
  },
  readCapture() {
    try {
      return JSON.parse(fs.readFileSync(captureFile(), 'utf8')) as BlankCostFile
    } catch {
      return null
    }
  },
  async alert(subject, text) {
    const { error } = await supabase.from('admin_notifications').insert({
      type: 'health_alert',
      title: subject,
      message: text.slice(0, 1500),
    })
    if (error) console.error('[jiffy-cost-sync] bell failed:', error.message)
    const html = `<pre style="font-family:ui-monospace,monospace;font-size:13px">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`
    await sendEmail({
      to: process.env.ADMIN_ALERT_EMAIL || 'wecare@imaginethisprinted.com',
      subject,
      htmlContent: html,
    })
  },
}

/** Claim this month's run. True only for the one process that wins. */
export async function claimMonth(
  db: { from(t: string): any },
  now: Date,
  how: 'claim' | 'retry',
  prior: SyncRecord | null
): Promise<boolean> {
  const key = SYNC_KEY_PREFIX + monthKey(now)
  const value: SyncRecord = { status: 'running', attempts: (prior?.attempts ?? 0) + 1, started_at: now.toISOString() }
  if (how === 'claim') {
    const { error } = await db.from('admin_settings').insert({ key, value, updated_at: now.toISOString() })
    return !error
  }
  // Retry: only the process that still sees the row it read may take it.
  const { data } = await db
    .from('admin_settings')
    .update({ value, updated_at: now.toISOString() })
    .eq('key', key)
    .eq('value->>status', prior?.status ?? 'failed')
    .eq('value->>attempts', String(prior?.attempts ?? 0))
    .select('key')
  return !!data?.length
}

export async function tickJiffyCostSync(now = new Date()): Promise<void> {
  const key = SYNC_KEY_PREFIX + monthKey(now)
  const { data: row, error } = await supabase.from('admin_settings').select('key, value').eq('key', key).maybeSingle()
  if (error) {
    console.error('[jiffy-cost-sync] could not read schedule row:', error.message)
    return
  }
  const prior = (row?.value as SyncRecord | undefined) ?? null
  const due = isDue(now, row ? { value: row.value as SyncRecord } : null)
  if (!due) return
  if (!(await claimMonth(supabase, now, due, prior))) return

  const apply = process.env.JIFFY_COST_SYNC_APPLY !== 'false'
  const attempts = (prior?.attempts ?? 0) + 1
  console.log(`[jiffy-cost-sync] monthly run ${monthKey(now)} (attempt ${attempts}, ${apply ? 'applying' : 'DRY RUN'})`)
  let result: Awaited<ReturnType<typeof runJiffyCostSync>> | null = null
  let crash: string | null = null
  try {
    result = await runJiffyCostSync(realDeps, apply)
  } catch (e) {
    crash = e instanceof Error ? e.message : String(e)
    console.error('[jiffy-cost-sync] run crashed:', crash)
  }

  const finished = new Date().toISOString()
  const value: SyncRecord = {
    status: result?.ok ? 'done' : 'failed',
    attempts,
    started_at: now.toISOString(),
    finished_at: finished,
    summary: crash ?? result?.summary,
  }
  await supabase.from('admin_settings').update({ value, updated_at: finished }).eq('key', key)
}

export function startJiffyCostSync(): void {
  if (process.env.JIFFY_COST_SYNC_ENABLED === 'false') {
    console.log('[jiffy-cost-sync] disabled (JIFFY_COST_SYNC_ENABLED=false)')
    return
  }
  console.log(
    `[jiffy-cost-sync] monthly Jiffy cost sync armed - due from day ${syncDay()} (UTC), ` +
      `${process.env.JIFFY_COST_SYNC_APPLY === 'false' ? 'DRY RUN' : 'applying'}`
  )
  const tick = () => {
    void tickJiffyCostSync().catch((e) => console.error('[jiffy-cost-sync] tick failed:', e))
  }
  setInterval(tick, TICK_MS)
  setTimeout(tick, FIRST_RUN_DELAY_MS)
}
