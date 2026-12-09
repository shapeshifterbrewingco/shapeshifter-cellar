import type { TankStockRow } from '@/lib/tank-stock'

/** "67 × 24pk", "20 × 50 L", "24pk none", "24pk 3 owed": the same shape as the Splits lines. */
export function stockLabel(r: TankStockRow): string {
  if (r.onHand < 0) return `${r.format} ${-r.onHand} owed`
  if (r.onHand === 0) return `${r.format} none`
  return `${r.onHand} × ${r.format}`
}
