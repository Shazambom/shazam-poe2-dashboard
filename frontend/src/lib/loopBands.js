// Which loops the Arbitrage page surfaces. A long list is cut to its standouts: the loops at least 1σ better than the
// mean on the sorted column, each with a band (1-4) for how far. A list under MIN_LOOPS_TO_BAND is shown whole: a
// handful of values has no meaningful spread, and on a league's first day it hid 3 of the 4 loops there were.
export const MIN_LOOPS_TO_BAND = 10

// `acc(route)` is the sorted column's number; `desc` says higher is better. Returns [{ r, band }], or null when
// everything should show (too few loops, no spread, or nothing clears 1σ).
export function standouts(routes, acc, desc) {
  if (routes.length < MIN_LOOPS_TO_BAND) return null
  const vals = routes.map(acc).filter(Number.isFinite)
  if (vals.length < 3) return null
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length)
  if (!(sd > 0)) return null
  // σ better-than-mean: +ve = better. Non-finite (∞ velocity / free gold) counts as top-tier.
  const sig = (r) => {
    const v = acc(r)
    if (!Number.isFinite(v)) return (v > 0) === desc ? 9 : -9
    return (desc ? v - mean : mean - v) / sd
  }
  const kept = routes.filter(r => sig(r) >= 1)
  if (!kept.length) return null
  return kept.map(r => ({ r, band: Math.min(4, Math.max(1, Math.floor(sig(r)))) }))
}
