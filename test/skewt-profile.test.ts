import { describe, expect, it } from 'vitest';
import { HOVER_GAP_FACTOR, bracketGap, coversPressure, pressureIndex, profileRuns } from '../src/skewt/profile';
import { isaPressure } from '../src/thermo';
import type { ExcludeReason, SoundingLevel } from '../src/types';

function level(altitude: number, i: number, reason: ExcludeReason | null = null, temperature = 10 - altitude / 150): SoundingLevel {
  const pressure = isaPressure(altitude);
  return {
    time: 1_700_000_000_000 + i * 20_000,
    pressure,
    altitude,
    pressureAltitude: altitude,
    temperature,
    rawTemperature: temperature,
    relativeHumidity: 50,
    dewpoint: temperature - 8,
    mixingRatio: null,
    potentialTemperature: 280,
    elapsed: i * 20,
    phase: 'ascent',
    verticalSpeed: 1,
    groundSpeed: null,
    included: reason === null,
    excludeReason: reason,
  };
}

/** Levels every `step` m from a to b (either direction), all with `reason`. */
function leg(a: number, b: number, step: number, reason: ExcludeReason | null, start: number): SoundingLevel[] {
  const out: SoundingLevel[] = [];
  const n = Math.round(Math.abs(b - a) / step);
  for (let k = 0; k <= n; k++) out.push(level(a + Math.sign(b - a) * k * step, start + k, reason));
  return out;
}

describe('profileRuns', () => {
  it('keeps an uninterrupted profile as one run', () => {
    const levels = leg(1000, 2000, 100, null, 0);
    const runs = profileRuns(levels);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toHaveLength(levels.length);
  });

  it('splits where the phase filter removed a glide between two climbs', () => {
    // The review case: climb 1000→2500 m, glide 2500→1500 m excluded, climb 1600→2800 m.
    const climb1 = leg(1000, 2500, 100, null, 0);
    const glide = leg(2400, 1500, 100, 'phase-filter', 100);
    const climb2 = leg(1600, 2800, 100, null, 200);
    const runs = profileRuns([...climb1, ...glide, ...climb2]);
    expect(runs).toHaveLength(2);
    expect(runs[0]!.at(-1)!.altitude).toBe(2500);
    expect(runs[1]![0]!.altitude).toBe(1600);
  });

  it('drops excluded levels at either end without splitting', () => {
    const levels = [...leg(900, 950, 50, 'ground-before', 0), ...leg(1000, 1500, 100, null, 10), ...leg(1400, 1300, 100, 'ground-after', 20)];
    const runs = profileRuns(levels);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.every((l) => l.included)).toBe(true);
  });

  it('bridges a single invalid reading but not two in a row', () => {
    const a = leg(1000, 1200, 100, null, 0);
    const b = leg(1400, 1600, 100, null, 10);
    expect(profileRuns([...a, level(1300, 5, 'invalid'), ...b])).toHaveLength(1);
    expect(profileRuns([...a, level(1300, 5, 'invalid'), level(1350, 6, 'invalid'), ...b])).toHaveLength(2);
    // A single level excluded for any other reason is a deliberate hole.
    expect(profileRuns([...a, level(1300, 5, 'phase-filter'), ...b])).toHaveLength(2);
  });

  it('skips included levels that cannot be plotted', () => {
    const levels = leg(1000, 1300, 100, null, 0);
    levels[1] = { ...levels[1]!, temperature: Number.NaN };
    const runs = profileRuns(levels);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toHaveLength(3);
  });

  it('returns nothing without included levels', () => {
    expect(profileRuns([])).toEqual([]);
    expect(profileRuns(leg(1000, 1200, 100, 'phase-filter', 0))).toEqual([]);
  });
});

describe('pressure index and hover coverage', () => {
  it('measures the typical spacing as the median ln-pressure gap', () => {
    const idx = pressureIndex(leg(1000, 2000, 100, null, 0));
    expect(idx.sorted[0]).toBeCloseTo(isaPressure(2000), 9);
    expect(idx.typicalGap).toBeCloseTo(Math.log(isaPressure(1500) / isaPressure(1600)), 2);
  });

  it('brackets a pressure between its neighbouring levels', () => {
    const idx = pressureIndex(leg(1000, 1200, 100, null, 0));
    const p = isaPressure(1150);
    expect(bracketGap(idx, p)).toBeCloseTo(Math.log(isaPressure(1100) / isaPressure(1200)), 9);
    expect(bracketGap(idx, isaPressure(1100))).toBe(0);
    expect(bracketGap(idx, isaPressure(900))).toBeNull();
    expect(bracketGap(idx, isaPressure(1300))).toBeNull();
    expect(bracketGap(pressureIndex([]), 900)).toBeNull();
  });

  it('covers sparse but even levels everywhere inside their range', () => {
    // A quick descent: levels 150 m apart, so the cursor is often far from a level.
    const idx = pressureIndex(leg(2500, 1000, 150, null, 0));
    for (let h = 1000; h <= 2500; h += 25) expect(coversPressure(idx, isaPressure(h))).toBe(true);
  });

  it('does not cover a hole in the profile', () => {
    // The review case: levels at 1000–1500 m and 2500–3000 m; the cursor at 2000 m.
    const idx = pressureIndex([...leg(1000, 1500, 50, null, 0), ...leg(2500, 3000, 50, null, 20)]);
    expect(coversPressure(idx, isaPressure(2000))).toBe(false);
    expect(coversPressure(idx, isaPressure(1225))).toBe(true);
    expect(coversPressure(idx, isaPressure(2760))).toBe(true);
    expect(coversPressure(idx, isaPressure(3100))).toBe(false);
  });

  it('allows gaps up to the factor times the typical spacing', () => {
    const below = leg(1000, 1500, 50, null, 0);
    const near = [...below, ...leg(1500 + 50 * HOVER_GAP_FACTOR - 10, 2000, 50, null, 20)];
    const far = [...below, ...leg(1500 + 50 * HOVER_GAP_FACTOR + 40, 2000, 50, null, 20)];
    expect(coversPressure(pressureIndex(near), isaPressure(1560))).toBe(true);
    expect(coversPressure(pressureIndex(far), isaPressure(1560))).toBe(false);
  });

  it('handles one or two levels', () => {
    const one = pressureIndex([level(1000, 0)]);
    expect(one.typicalGap).toBe(0);
    expect(coversPressure(one, isaPressure(1000))).toBe(true);
    expect(coversPressure(one, isaPressure(1010))).toBe(false);
    const two = pressureIndex([level(1000, 0), level(1600, 1)]);
    expect(coversPressure(two, isaPressure(1300))).toBe(true);
  });
});
