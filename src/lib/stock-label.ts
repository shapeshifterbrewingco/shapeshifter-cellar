import type { TankStockRow } from '@/lib/tank-stock'

/** "9 ctns", "18 kegs", "none", "12 owed". Worded as a count on hand, unlike the Splits' "109 × 24pk". */
export function stockQty(r: TankStockRow): string {
  if (r.onHand < 0) return `${-r.onHand} owed`
  if (r.onHand === 0) return 'none'
  const keg = r.format.endsWith(' L')
  return `${r.onHand} ${keg ? (r.onHand === 1 ? 'keg' : 'kegs') : (r.onHand === 1 ? 'ctn' : 'ctns')}`
}
