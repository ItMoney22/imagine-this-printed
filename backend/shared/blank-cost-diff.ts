// ---------------------------------------------------------------------------
// What changed between two captures of Jiffy's blank prices
// (backend/data/jiffy-blank-costs.json, written by scripts/jiffy-capture.ts).
//
// David 2026-10-08: "Monthly sync = schedule those two, alert on any colour
// whose cost moved > 5% or any size Jiffy dropped."
//
// Pure: takes two parsed files, returns the findings. No I/O, no clock.
// ---------------------------------------------------------------------------

/** The shape jiffy-capture.ts writes. Declared here because importing the script would run it. */
export interface BlankCostFile {
  capturedAt?: string
  tiers: Record<
    string,
    { colors: Record<string, Record<string, number>>; notCarried?: string[] }
  >
}

/** A colour whose cost for some size moved by more than the threshold. */
export interface CostMove {
  tier: string
  color: string
  size: string
  from: number
  to: number
  pct: number
}

/** A colour x size Jiffy carried last capture and no longer lists. */
export interface DroppedSize {
  tier: string
  color: string
  size: string
  lastCost: number
}

export interface BlankCostDiff {
  moves: CostMove[]
  dropped: DroppedSize[]
  /** Whole colours that vanished from a tier (every size gone). */
  droppedColors: Array<{ tier: string; color: string }>
}

export const COST_MOVE_ALERT_PCT = 5

const round1 = (n: number) => Math.round(n * 10) / 10

export function diffBlankCosts(
  before: BlankCostFile | null | undefined,
  after: BlankCostFile,
  thresholdPct: number = COST_MOVE_ALERT_PCT
): BlankCostDiff {
  const out: BlankCostDiff = { moves: [], dropped: [], droppedColors: [] }
  if (!before) return out

  for (const [tier, prev] of Object.entries(before.tiers ?? {})) {
    const next = after.tiers?.[tier]
    for (const [color, sizes] of Object.entries(prev.colors ?? {})) {
      const nextSizes = next?.colors?.[color]
      if (!nextSizes || Object.keys(nextSizes).length === 0) {
        if (Object.keys(sizes).length > 0) out.droppedColors.push({ tier, color })
        continue
      }
      for (const [size, was] of Object.entries(sizes)) {
        const now = nextSizes[size]
        if (now === undefined) {
          out.dropped.push({ tier, color, size, lastCost: was })
          continue
        }
        if (!(was > 0)) continue
        const pct = ((now - was) / was) * 100
        if (Math.abs(pct) > thresholdPct) {
          out.moves.push({ tier, color, size, from: was, to: now, pct: round1(pct) })
        }
      }
    }
  }
  return out
}

export function hasBlankCostFindings(d: BlankCostDiff): boolean {
  return d.moves.length > 0 || d.dropped.length > 0 || d.droppedColors.length > 0
}
