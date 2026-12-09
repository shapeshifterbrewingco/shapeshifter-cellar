// How much of a beer in tank is already in the cold store, from the Sales App,
// so the brewers can see how urgent the pack is. Only for rebrews: a beer with
// no Sales App SKU, or a SKU that has never been sold, gets nothing and the
// card shows no stock section.
//
// On hand and cover come from the Sales App's own calculation (copied in
// planner/sales-app/), so the figures match its Stock page.

import { loadStockInputs, computeStockRows, makeFlags } from '@/lib/planner/sales-app/stock'
import { brandOf, brandMatches, splitsFormatFor } from '@/lib/planner/sales-app/splits'
import { adelaideNow, dayKey } from '@/lib/planner/google'
import type { TankDashboardData } from '@/types'

export interface TankStockRow {
  sku: string
  /** "24pk", "50 L" */
  format: string
  /** Cartons or kegs on hand. Negative means orders taken against stock not yet packed. */
  onHand: number
  /** One short line for a card: "42 × 24pk · 3 wk", "24pk out", "24pk 12 owed" */
  line: string
  /** urgent: out or under 2 weeks. low: 2-4 weeks. ok: 4+ weeks or not selling. */
  tone: 'urgent' | 'low' | 'ok'
  /** Average sold a week over the last 8 weeks (or weeks on sale) */
  perWeek: number
  /** When it runs out at that rate, YYYY-MM-DD. Null when out already or not selling. */
  runOut: string | null
}

export interface TankStock {
  rows: TankStockRow[]
  /** The most urgent row's tone, for colouring a heading */
  tone: TankStockRow['tone']
}

type Col = { code: string; name: string }
type Row = {
  code: string; name: string; soh: number | null; owed: number; perWeek: number
  weeks: number | null; runOut: Date | null; band: string
}

const SHORT: Record<string, string> = { '24PK': '24pk', '16PK': '16pk', '50L': '50 L', '30L': '30 L', '20L': '20 L' }
const ORDER = ['24PK', '16PK', '50L', '30L', '20L']
const TONE_RANK = { urgent: 0, low: 1, ok: 2 } as const

type Snapshot = { columns: Col[]; rows: Map<string, Row>; lastSold: Map<string, string>; isRetired: (brand: string) => boolean }

// The Sales App sheet changes through the day and the Cellar page reloads every
// minute. A full read takes 4-5 seconds, so once there is a copy the page gets
// it straight away and a stale one is refreshed in the background.
let cache: { at: number; snap: Snapshot | null } | null = null
let inflight: Promise<void> | null = null
const TEN_MINUTES = 10 * 60_000
const FIRST_READ_WAIT = 3000

/** The read in progress, if any. Pass to `after()` so it finishes once the page has gone out. */
export function stockRefresh(): Promise<void> | null {
  return inflight
}

async function snapshot(): Promise<Snapshot | null> {
  if (cache && Date.now() - cache.at < TEN_MINUTES) return cache.snap
  if (!inflight) inflight = read().finally(() => { inflight = null })
  if (cache?.snap) return cache.snap
  // No copy yet: wait a little, and if the sheet is slow show the cards without stock this time
  const pending = inflight
  await Promise.race([pending, new Promise((r) => setTimeout(r, FIRST_READ_WAIT))])
  return cache?.snap ?? null
}

async function read(): Promise<void> {
  try {
    const today = adelaideNow()
    const inputs = await loadStockInputs(today)
    const rows = (computeStockRows as (args: unknown) => Row[])({ ...inputs, packs: [], schedule: [], windowWeeks: 8, today })
    // Last sale per SKU: a SKU never sold is a beer that has not been made yet
    const lastSold = new Map<string, string>()
    for (const l of inputs.lines as { sku: string; order_date: string }[]) {
      const d = l.order_date || '0000'
      if (!lastSold.has(l.sku) || d > lastSold.get(l.sku)!) lastSold.set(l.sku, d)
    }
    const { isRetired } = makeFlags({ ...inputs, today })
    cache = { at: Date.now(), snap: { columns: inputs.columns as Col[], rows: new Map(rows.map((r) => [r.code, r])), lastSold, isRetired } }
  } catch (err) {
    console.error('[tank-stock] Sales App stock not read:', err instanceof Error ? err.message : err)
    // Keep showing the last good read; try again in a minute
    cache = { at: Date.now() - TEN_MINUTES + 60_000, snap: cache?.snap ?? null }
  }
}

function toneOf(band: string): TankStockRow['tone'] {
  if (band === 'out' || band === 'dormant' || band === 'red' || band === 'amber') return 'urgent'
  if (band === 'yellow') return 'low'
  return 'ok'
}

function coverText(r: Row, fmt: string): string {
  const soh = r.soh ?? 0
  if (soh < 0) return `${fmt} ${-soh} owed`
  if (soh === 0) return `${fmt} out`
  const head = `${soh} × ${fmt}`
  if (r.weeks == null) return `${head} · not selling`
  if (r.weeks < 1) return `${head} · <1 wk`
  if (r.weeks >= 52) return `${head} · 52+ wk`
  return `${head} · ${Math.floor(r.weeks)} wk`
}

/** The one SKU per pack format a beer belongs to, out of those that have sold before. */
function skusFor(snap: Snapshot, beerName: string, style: string | null): Col[] {
  const key = brandOf(beerName)
  if (!key) return []
  const sold = snap.columns.filter((c) => snap.lastSold.has(c.code) && snap.rows.get(c.code)?.soh != null && brandMatches(brandOf(c.name), key))
  // A retired recipe under the same name (Party Shirt Session Hazy beside the Hazy Pale) is not this beer,
  // unless every SKU it has is retired
  const live = sold.filter((c) => !snap.isRetired(brandOf(c.name)))
  const hits = live.length ? live : sold
  const byFormat = new Map<string, Col[]>()
  for (const c of hits) {
    const f = splitsFormatFor(c)
    byFormat.set(f, [...(byFormat.get(f) ?? []), c])
  }
  const want = (style ?? '').trim().toLowerCase()
  const out: Col[] = []
  for (const f of ORDER) {
    const list = byFormat.get(f)
    if (!list?.length) continue
    // Several SKUs share the name (an old recipe and its replacement): the style, then the one sold most recently
    const styled = want ? list.filter((c) => c.name.toLowerCase().includes(want)) : []
    const pick = styled.length === 1 ? styled[0]
      : [...list].sort((a, b) => snap.lastSold.get(b.code)!.localeCompare(snap.lastSold.get(a.code)!))[0]
    out.push(pick)
  }
  return out
}

/** Stock on hand for each beer in tank that has been made before, by tank id. */
export async function stockByTank(tanks: TankDashboardData[]): Promise<Map<string, TankStock>> {
  const result = new Map<string, TankStock>()
  if (!tanks.some((t) => t.brew)) return result
  const snap = await snapshot()
  if (!snap) return result
  for (const t of tanks) {
    if (!t.brew) continue
    const rows: TankStockRow[] = skusFor(snap, t.brew.beer_name, t.brew.style ?? null).map((c) => {
      const r = snap.rows.get(c.code)!
      const fmt = SHORT[splitsFormatFor(c)] ?? splitsFormatFor(c)
      return {
        sku: c.code,
        format: fmt,
        onHand: r.soh ?? 0,
        line: coverText(r, fmt),
        tone: toneOf(r.band),
        perWeek: Math.round(r.perWeek * 10) / 10,
        runOut: r.runOut && (r.soh ?? 0) > 0 ? dayKey(r.runOut) : null,
      }
    })
    if (!rows.length) continue
    const tone = rows.reduce<TankStockRow['tone']>((m, r) => (TONE_RANK[r.tone] < TONE_RANK[m] ? r.tone : m), 'ok')
    result.set(t.tank.id, { rows, tone })
  }
  return result
}
