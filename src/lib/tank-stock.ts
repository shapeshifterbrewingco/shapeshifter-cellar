// How much of a beer in tank is already in the cold store, from the Sales App,
// so the brewers can see how urgent the pack is. Only for rebrews: a beer with
// no Sales App SKU, or a SKU that has never been sold, gets nothing and the
// card shows no stock section.
//
// On hand comes from the Sales App's own calculation (copied in
// planner/sales-app/), so the figures match its Stock page.

import { loadStockInputs, computeStockRows, makeFlags } from '@/lib/planner/sales-app/stock'
import { brandOf, brandMatches, splitsFormatFor } from '@/lib/planner/sales-app/splits'
import { adelaideNow } from '@/lib/planner/google'
import type { TankDashboardData } from '@/types'

export interface TankStockRow {
  sku: string
  /** "24pk", "50 L" */
  format: string
  /** Cartons or kegs on hand now. Negative means orders taken against stock not yet packed. */
  onHand: number
}

export interface TankStock {
  rows: TankStockRow[]
}

type Col = { code: string; name: string }
type Row = { code: string; soh: number | null }

const SHORT: Record<string, string> = { '24PK': '24pk', '16PK': '16pk', '50L': '50 L', '30L': '30 L', '20L': '20 L' }
const ORDER = ['24PK', '16PK', '50L', '30L', '20L']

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
    const rows: TankStockRow[] = skusFor(snap, t.brew.beer_name, t.brew.style ?? null).map((c) => ({
      sku: c.code,
      format: SHORT[splitsFormatFor(c)] ?? splitsFormatFor(c),
      onHand: snap.rows.get(c.code)!.soh ?? 0,
    }))
    if (!rows.length) continue
    result.set(t.tank.id, { rows })
  }
  return result
}
