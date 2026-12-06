// Small pure calculations behind the hover readout and parcel panel.

import type { SoundingLevel, WindLevel } from '../types';
import { G, Rd, ZERO_C, rhFromDewpoint } from '../thermo';

/** Included levels ordered bottom → top (decreasing pressure). */
export function includedLevelsByPressure(levels: readonly SoundingLevel[]): SoundingLevel[] {
  return levels.filter((l) => l.included).sort((a, b) => b.pressure - a.pressure);
}

/** Hypsometric thickness (m) between two levels, using their mean temperature. */
function layerThickness(lower: SoundingLevel, upper: SoundingLevel): number {
  const meanK = (lower.temperature + upper.temperature) / 2 + ZERO_C;
  return ((Rd * meanK) / G) * Math.log(lower.pressure / upper.pressure);
}

/**
 * Local environmental lapse rate (°C/km, positive = cooling with height) around
 * `target`: least-squares slope of T against height over the included levels
 * nearest to it, widened until the window spans at least `minSpanM` metres so a
 * single 0.1 °C quantisation step cannot dominate. Heights come from the
 * hypsometric equation (pressure is far more precise than GNSS altitude).
 * Returns null when the target is not an included level or there is too little data.
 */
export function localLapseRate(
  levels: readonly SoundingLevel[],
  target: SoundingLevel,
  minSpanM = 60,
): number | null {
  const sorted = includedLevelsByPressure(levels);
  const idx = sorted.findIndex((l) => l.time === target.time);
  if (idx < 0 || sorted.length < 2) return null;

  const z: number[] = [0];
  for (let i = 1; i < sorted.length; i++) z.push(z[i - 1]! + layerThickness(sorted[i - 1]!, sorted[i]!));

  let lo = idx;
  let hi = idx;
  const span = (): number => z[hi]! - z[lo]!;
  while (span() < minSpanM && (lo > 0 || hi < sorted.length - 1)) {
    if (hi < sorted.length - 1) hi++;
    if (span() < minSpanM && lo > 0) lo--;
  }
  if (hi - lo < 1 || span() < 5) return null;

  let n = 0;
  let sz = 0;
  let st = 0;
  for (let i = lo; i <= hi; i++) {
    n++;
    sz += z[i]!;
    st += sorted[i]!.temperature;
  }
  const mz = sz / n;
  const mt = st / n;
  let cov = 0;
  let varZ = 0;
  for (let i = lo; i <= hi; i++) {
    const dz = z[i]! - mz;
    cov += dz * (sorted[i]!.temperature - mt);
    varZ += dz * dz;
  }
  if (varZ === 0) return null;
  return (-cov / varZ) * 1000;
}

/** Level nearest in time (any inclusion state), or null for an empty list. */
export function nearestLevelByTime(levels: readonly SoundingLevel[], time: number): SoundingLevel | null {
  let best: SoundingLevel | null = null;
  let bestDt = Infinity;
  for (const l of levels) {
    const dt = Math.abs(l.time - time);
    if (dt < bestDt) {
      bestDt = dt;
      best = l;
    }
  }
  return best;
}

/**
 * Relative humidity of the air (%) from the plotted temperature and dewpoint.
 * This differs from the logged value for loggers whose RH refers to a warmer
 * sensor chip (Leaf: OAT + 3 °C).
 */
export function airRelativeHumidity(level: SoundingLevel): number | null {
  if (level.dewpoint === null) return null;
  return Math.min(100, rhFromDewpoint(level.temperature, level.dewpoint));
}

// Shared with the Stats LCL (src/sounding.ts), so both map a pressure to the same height.
export { altitudeAtPressure } from '../sounding';

/**
 * The wind bin containing pressure `p`: the nearest valid bin in ln p, within
 * half the spacing between bins (the same rule the skew-T uses for its barbs).
 * Null when there is no wind estimate at that height.
 */
export function windAtPressure(winds: readonly WindLevel[], p: number): WindLevel | null {
  const valid = winds
    .filter((w) => w.pressure > 0 && Number.isFinite(w.pressure) && Number.isFinite(w.direction) && Number.isFinite(w.speed) && w.speed >= 0)
    .sort((a, b) => b.pressure - a.pressure);
  let best: WindLevel | null = null;
  let bestD = Infinity;
  let minGap = Infinity;
  valid.forEach((w, i) => {
    const d = Math.abs(Math.log(w.pressure / p));
    if (d < bestD) {
      bestD = d;
      best = w;
    }
    const next = valid[i + 1];
    if (next) minGap = Math.min(minGap, Math.log(w.pressure / next.pressure));
  });
  const tolerance = Number.isFinite(minGap) && minGap > 0 ? minGap / 2 + 1e-9 : 0.006;
  return bestD <= tolerance ? best : null;
}

/**
 * Readout rows in flight-list order (so columns do not jump between charts),
 * with the index of the primary row: the flight under the pointer, or 0 when
 * it is not among them.
 */
export function rowsInListOrder<R extends { flight: { id: string } }>(
  rows: readonly R[],
  listOrder: ReadonlyArray<{ id: string }>,
  primaryId: string | null,
): { rows: R[]; primary: number } {
  const rank = new Map(listOrder.map((f, i) => [f.id, i]));
  const rankOf = (r: R): number => rank.get(r.flight.id) ?? listOrder.length;
  const sorted = [...rows].sort((a, b) => rankOf(a) - rankOf(b));
  const primary = primaryId === null ? -1 : sorted.findIndex((r) => r.flight.id === primaryId);
  return { rows: sorted, primary: Math.max(0, primary) };
}
