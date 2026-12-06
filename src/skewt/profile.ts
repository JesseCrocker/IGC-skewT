// Pure helpers that pick and index the levels a skew-T profile is drawn from.
// No DOM access; unit-tested in test/skewt-profile.test.ts.

import type { SoundingLevel } from '../types';

/** A cursor inside a series' pressure range reads that series' nearest level only
 * if the levels around the cursor are at most this many times the series'
 * typical level spacing apart; a wider gap is a hole in the profile. */
export const HOVER_GAP_FACTOR = 3;

export function isPlottable(l: SoundingLevel): boolean {
  return l.pressure > 0 && Number.isFinite(l.pressure) && Number.isFinite(l.temperature);
}

/**
 * Included, plottable levels in time order, split into runs wherever excluded
 * levels interrupt them, so a profile line is never drawn straight across a
 * layer that was left out (a glide removed by the phase filter, say). A single
 * 'invalid' level on its own is a glitched reading, not a hole in the profile,
 * and does not split the line.
 */
export function profileRuns(levels: readonly SoundingLevel[]): SoundingLevel[][] {
  const runs: SoundingLevel[][] = [];
  let run: SoundingLevel[] = [];
  let gap: SoundingLevel[] = [];
  for (const l of levels) {
    if (!l.included) {
      gap.push(l);
      continue;
    }
    if (!isPlottable(l)) continue;
    if (run.length > 0 && splitsProfile(gap)) {
      runs.push(run);
      run = [];
    }
    gap = [];
    run.push(l);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

function splitsProfile(gap: readonly SoundingLevel[]): boolean {
  if (gap.length === 0) return false;
  return !(gap.length === 1 && (gap[0]!.excludeReason ?? 'invalid') === 'invalid');
}

/** A series' level pressures sorted ascending, with its typical spacing. */
export interface PressureIndex {
  sorted: number[];
  /** Median ln-pressure distance between pressure-adjacent levels (0 with fewer than two distinct levels). */
  typicalGap: number;
}

export function pressureIndex(levels: readonly SoundingLevel[]): PressureIndex {
  const sorted = levels
    .map((l) => l.pressure)
    .filter((p) => p > 0 && Number.isFinite(p))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const g = Math.log(sorted[i]! / sorted[i - 1]!);
    if (g > 0) gaps.push(g);
  }
  gaps.sort((a, b) => a - b);
  const m = gaps.length >> 1;
  const typicalGap = gaps.length === 0 ? 0 : gaps.length % 2 ? gaps[m]! : (gaps[m - 1]! + gaps[m]!) / 2;
  return { sorted, typicalGap };
}

/** ln-pressure distance between the two levels that bracket `p` (0 on a level),
 * or null when `p` is outside the levels' pressure range. */
export function bracketGap(index: PressureIndex, p: number): number | null {
  const s = index.sorted;
  const n = s.length;
  if (n === 0 || !(p >= s[0]! && p <= s[n - 1]!)) return null;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid]! < p) lo = mid + 1;
    else hi = mid;
  }
  // s[lo] is the first pressure >= p.
  if (s[lo] === p || lo === 0) return 0;
  return Math.log(s[lo]! / s[lo - 1]!);
}

/** True when `p` lies within the series' profile: inside its pressure range and
 * not in a gap wider than HOVER_GAP_FACTOR typical level spacings. */
export function coversPressure(index: PressureIndex, p: number, factor = HOVER_GAP_FACTOR): boolean {
  const gap = bracketGap(index, p);
  return gap !== null && gap <= factor * index.typicalGap;
}
