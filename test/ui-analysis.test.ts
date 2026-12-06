import { describe, expect, it } from 'vitest';
import {
  airRelativeHumidity,
  altitudeAtPressure,
  includedLevelsByPressure,
  localLapseRate,
  nearestLevelByTime,
  rowsInListOrder,
  windAtPressure,
} from '../src/ui/analysis';
import { T0_MS, linearProfile, makeLevel } from './ui-fixtures';

describe('localLapseRate', () => {
  it('recovers a constant lapse rate anywhere in the profile', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5 });
    for (const target of [levels[0]!, levels[10]!, levels[levels.length - 1]!]) {
      expect(localLapseRate(levels, target)).toBeCloseTo(6.5, 6);
    }
  });

  it('reports inversions as negative lapse rates', () => {
    const levels = linearProfile({ lapseCPerKm: -4 });
    expect(localLapseRate(levels, levels[5]!)).toBeCloseTo(-4, 6);
  });

  it('ignores excluded levels and returns null for excluded targets', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5 });
    const bad = { ...levels[3]!, temperature: 40, included: false };
    const mixed = [...levels.slice(0, 3), bad, ...levels.slice(4)];
    expect(localLapseRate(mixed, levels[4]!)).toBeCloseTo(6.5, 4); // 60 m gap: mean-T step differs by ~1e-6
    expect(localLapseRate(mixed, bad)).toBeNull();
  });

  it('needs at least two levels', () => {
    const one = [makeLevel({ pressure: 900, temperature: 5 })];
    expect(localLapseRate(one, one[0]!)).toBeNull();
  });
});

describe('nearestLevelByTime', () => {
  it('finds the closest level in time', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5 });
    expect(nearestLevelByTime(levels, T0_MS + 41_000)?.time).toBe(T0_MS + 40_000);
    expect(nearestLevelByTime([], T0_MS)).toBeNull();
  });
});

describe('airRelativeHumidity', () => {
  it('is 100 % at saturation and null without dewpoint', () => {
    expect(airRelativeHumidity(makeLevel({ pressure: 900, temperature: 5, dewpoint: 5 }))).toBeCloseTo(100, 9);
    expect(airRelativeHumidity(makeLevel({ pressure: 900, temperature: 5, dewpoint: null }))).toBeNull();
    const rh = airRelativeHumidity(makeLevel({ pressure: 900, temperature: 10, dewpoint: 0 }))!;
    expect(rh).toBeGreaterThan(45);
    expect(rh).toBeLessThan(55);
  });
});

describe('altitudeAtPressure', () => {
  const levels = linearProfile({ lapseCPerKm: 6.5, bottomAltitude: 1000, depthM: 600, stepM: 30 });
  const sorted = includedLevelsByPressure(levels);

  it('interpolates inside the data', () => {
    const a = sorted[2]!;
    const b = sorted[3]!;
    const mid = Math.sqrt(a.pressure * b.pressure); // halfway in ln p
    const r = altitudeAtPressure(levels, mid)!;
    expect(r.extrapolated).toBe(false);
    expect(r.altitude).toBeCloseTo((a.altitude + b.altitude) / 2, 6);
    expect(altitudeAtPressure(levels, a.pressure)!.altitude).toBeCloseTo(a.altitude, 6);
  });

  it('extrapolates outside the data with the ISA curve', () => {
    const top = sorted[sorted.length - 1]!;
    const r = altitudeAtPressure(levels, top.pressure - 20)!;
    expect(r.extrapolated).toBe(true);
    expect(r.altitude).toBeGreaterThan(top.altitude + 150);
    expect(r.altitude).toBeLessThan(top.altitude + 250);
  });

  it('returns null without included levels', () => {
    expect(altitudeAtPressure([], 900)).toBeNull();
  });
});

describe('rowsInListOrder', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const row = (id: string) => ({ flight: { id } });

  it('orders rows like the flight list and points at the primary flight', () => {
    const out = rowsInListOrder([row('c'), row('a')], list, 'c');
    expect(out.rows.map((r) => r.flight.id)).toEqual(['a', 'c']);
    expect(out.primary).toBe(1);
  });

  it('falls back to the first row when the primary flight is missing or unknown', () => {
    expect(rowsInListOrder([row('b')], list, null).primary).toBe(0);
    expect(rowsInListOrder([row('b')], list, 'z').primary).toBe(0);
    expect(rowsInListOrder([], list, 'a')).toEqual({ rows: [], primary: 0 });
  });
});

describe('windAtPressure', () => {
  const wind = (pressure: number, speed = 5) => ({ pressure, altitude: 0, direction: 250, speed, count: 3 });
  const winds = [wind(880), wind(900), wind(890), wind(870, NaN)];

  it('returns the bin containing the pressure', () => {
    expect(windAtPressure(winds, 891)?.pressure).toBe(890);
    expect(windAtPressure(winds, 898)?.pressure).toBe(900);
  });

  it('returns null away from every bin and skips invalid bins', () => {
    expect(windAtPressure(winds, 850)).toBeNull();
    expect(windAtPressure(winds, 870)).toBeNull();
    expect(windAtPressure([], 900)).toBeNull();
  });
});
