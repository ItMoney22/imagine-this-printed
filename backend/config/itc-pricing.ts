// ITC (Imagine This Coin) Pricing Configuration

export interface ITCPackage {
  itcAmount: number
  priceUSD: number
  popular?: boolean
  bonusPercent?: number
}

// ITC to USD exchange rate — THE canonical rate for the whole app (1 ITC = $0.01 USD).
//
// This used to be 0.10 here (buy side) while every redemption path — wallet
// cashout (backend/routes/wallet.ts, backend/services/stripe-connect.ts),
// store-credit conversion (wallet.ts /itc-to-credit), ITC applied at checkout
// (backend/services/order-pricing.ts: "1 ITC = $0.01 = 1 cent"), and the
// full-ITC order payment path all independently used 0.01. A customer buying
// ITC paid 10x more per token than any redemption path would ever give back —
// a real discrepancy (Wallet page showed 50 ITC as $0.50 while selling 50 ITC
// for $5.00). 0.01 is authoritative here because it's already load-bearing in
// five independent money-moving call sites (cashouts, real USD payouts);
// changing THAT side instead would have silently 10x'd every historical ITC
// balance's redemption value. Fixing the buy side (this rate + the packages
// below) is the only change with a safe, contained blast radius.
export const ITC_TO_USD_RATE = 0.01

// Predefined ITC packages with volume discounts. itcAmount is derived so that
// itcAmount * ITC_TO_USD_RATE (minus the bonus discount) equals priceUSD —
// i.e. buying a package and immediately cashing it back out only costs the
// platform's cashout fee, not 90% of the purchase.
export const ITC_PACKAGES: ITCPackage[] = [
  {
    itcAmount: 500,
    priceUSD: 5.00,
    bonusPercent: 0
  },
  {
    itcAmount: 1000,
    priceUSD: 10.00,
    bonusPercent: 0
  },
  {
    itcAmount: 2500,
    priceUSD: 22.50, // 10% discount
    bonusPercent: 10,
    popular: true
  },
  {
    itcAmount: 5000,
    priceUSD: 40.00, // 20% discount
    bonusPercent: 20
  },
  {
    itcAmount: 10000,
    priceUSD: 70.00, // 30% discount
    bonusPercent: 30
  }
]

// Calculate ITC amount from USD
export function calculateITCFromUSD(usdAmount: number): number {
  return Math.floor(usdAmount / ITC_TO_USD_RATE)
}

// Calculate USD from ITC amount
export function calculateUSDFromITC(itcAmount: number): number {
  return itcAmount * ITC_TO_USD_RATE
}

// Find the best matching package for a given USD amount
export function findPackageByUSD(usdAmount: number): ITCPackage | null {
  return ITC_PACKAGES.find(pkg => pkg.priceUSD === usdAmount) || null
}

// Find package by ITC amount
export function findPackageByITC(itcAmount: number): ITCPackage | null {
  return ITC_PACKAGES.find(pkg => pkg.itcAmount === itcAmount) || null
}

// Validate if amount is a valid package amount
export function isValidPackageAmount(usdAmount: number): boolean {
  return ITC_PACKAGES.some(pkg => pkg.priceUSD === usdAmount)
}

// Get all package amounts for validation
export function getValidPackageAmounts(): number[] {
  return ITC_PACKAGES.map(pkg => pkg.priceUSD)
}

// ---------------------------------------------------------------------------
// No-loss floor prices (money audit 2026-11-27, ITP lines P2-P5; David: "make sure we
// don't lose money at all"). ITC bought in the deepest pack is worth the least real money:
// 10,000 ITC for $70, less Stripe's 2.9% + 30c, is 0.6767 cents an ITC. A price must cover
// the worst vendor cost x 1.2 even then: ceil(cost x 1.2 / net dollars per ITC).
// ITC stays at 1 cent and the packs stay as they are (David 2026-12-19, card 029fb6f3, option A);
// the floor follows ITC_PACKAGES, so a later re-cut moves it by itself.
// ---------------------------------------------------------------------------
const STRIPE_PERCENT = 0.029
const STRIPE_FIXED_USD = 0.3

export const DEEPEST_PACK_NET_USD_PER_ITC = Math.min(
  ...ITC_PACKAGES.map((p) => (p.priceUSD * (1 - STRIPE_PERCENT) - STRIPE_FIXED_USD) / p.itcAmount)
)

/** The fewest ITC that still cover `worstCostUsd` x 1.2 at the deepest pack. */
export function noLossItc(worstCostUsd: number): number {
  // Round to 1e-9 first so float noise (0.0408 / 0.006767 = 6.029...) can't add a whole ITC.
  return Math.ceil(Math.round(((worstCostUsd * 1.2) / DEEPEST_PACK_NET_USD_PER_ITC) * 1e9) / 1e9)
}

/** David 2026-12-19: every credit price also keeps at least 20% of what its ITC sold for at the deepest pack. */
export const MIN_MARGIN = 0.2

export const DEEPEST_PACK_USD_PER_ITC = Math.min(...ITC_PACKAGES.map((p) => p.priceUSD / p.itcAmount))

/** The share of the ITC's sale price we keep at the deepest pack, before Stripe's cut (0.2 = 20%). */
export function marginAtDeepestPack(itc: number, costUsd: number): number {
  return 1 - costUsd / (itc * DEEPEST_PACK_USD_PER_ITC)
}

/** The fewest ITC that pass both rules: no loss after Stripe, and MIN_MARGIN. */
export function floorItc(worstCostUsd: number): number {
  const margin = Math.ceil(Math.round((worstCostUsd / (1 - MIN_MARGIN) / DEEPEST_PACK_USD_PER_ITC) * 1e9) / 1e9)
  return Math.max(noLossItc(worstCostUsd), margin)
}

/** Worst vendor cost per use, read 2026-11-27 (money-audit-20261127.md); try-on 2026-12-18. */
export const FLOOR_WORST_COST_USD = {
  reimagine_standard: 0.034, // google/nano-banana-2-lite on Replicate, an image
  room_mockup: 0.026, // gpt-image edit, medium (card 029fb6f3 sheet)
  voice_line: 0.008, // Gemini 3.8 Flash TTS per started 10 s, p90 at the 2027-01-01 price
  '3d_convert': 0.5, // Tripo v3.1 image to model, HD texture
  tryon_standard: 0.075, // FASHN try-on, 1 credit at the on-demand price
  tryon_premium: 0.15, // FASHN try-on, 2 poses = 2 credits
} as const

export type FloorFeature = keyof typeof FLOOR_WORST_COST_USD

export const FLOOR_ITC = Object.fromEntries(
  Object.entries(FLOOR_WORST_COST_USD).map(([k, cost]) => [k, floorItc(cost)])
) as Record<FloorFeature, number>

/** David's price where it is above the floor, for when the database row can't be read (card 029fb6f3, 2026-12-19). */
export const LIST_ITC: Partial<Record<FloorFeature, number>> = { room_mockup: 10 }

/** A database price (or a promo's 0) never lands under the floor. */
export function floorCost(feature: FloorFeature, dbCost: number | null | undefined): number {
  const n = Number(dbCost)
  return Number.isFinite(n) && n > FLOOR_ITC[feature] ? n : FLOOR_ITC[feature]
}

/** 10 seconds of speech, counted generously as 125 characters (12.5 a second). */
export const VOICE_CHARS_PER_10S = 125

/** A voice line costs FLOOR_ITC.voice_line per started 10 seconds. */
export function voiceLineItc(text: string): number {
  return Math.max(1, Math.ceil((text || '').length / VOICE_CHARS_PER_10S)) * FLOOR_ITC.voice_line
}
