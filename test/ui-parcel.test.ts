import { describe, expect, it } from 'vitest';
import {
  buildParcelSpec,
  defaultSurfaceTemperature,
  parcelStart,
  parseSurfaceTemperature,
  summarizeParcel,
} from '../src/ui/parcel';
import { linearProfile, makeLevel, makeSounding } from './ui-fixtures';

describe('parcelStart', () => {
  const a = makeSounding('a.igc', linearProfile({ lapseCPerKm: 6.5, bottomP: 900 }));
  const b = makeSounding('b.igc', linearProfile({ lapseCPerKm: 6.5, bottomP: 880 }));

  it('uses the lowest included level of the first visible flight', () => {
    const start = parcelStart([
      { sounding: a, visible: false },
      { sounding: b, visible: true },
    ]);
    expect(start?.sounding.id).toBe('b.igc');
    expect(start?.level.pressure).toBeCloseTo(880, 9);
  });

  it('skips excluded levels and returns null when nothing is visible', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5, bottomP: 900 });
    const bottom = levels[levels.length - 1]!;
    const c = makeSounding('c.igc', [...levels.slice(0, -1), { ...bottom, included: false }]);
    expect(parcelStart([{ sounding: c, visible: true }])?.level.pressure).toBeLessThan(900);
    expect(parcelStart([{ sounding: a, visible: false }])).toBeNull();
  });
});

describe('defaultSurfaceTemperature', () => {
  it('starts warmer than the measured air, on a 0.5 °C step', () => {
    const at = (t: number) =>
      defaultSurfaceTemperature({ sounding: makeSounding('a.igc', []), level: makeLevel({ pressure: 900, temperature: t }) });
    expect(at(-1.4)).toBe(0);
    expect(at(7.5)).toBe(8.5);
    expect(at(7.6)).toBe(9);
    expect(defaultSurfaceTemperature(null)).toBeNull();
  });
});

describe('buildParcelSpec', () => {
  it('takes the dewpoint from the start level, never above the parcel temperature', () => {
    const level = makeLevel({ pressure: 900, temperature: 8, dewpoint: 2 });
    expect(buildParcelSpec(level, 14)).toEqual({ pressure: 900, temperature: 14, dewpoint: 2 });
    expect(buildParcelSpec(level, 0).dewpoint).toBe(0);
  });

  it('lifts a dry parcel when the level has no humidity', () => {
    const level = makeLevel({ pressure: 900, temperature: 8, dewpoint: null });
    expect(buildParcelSpec(level, 14).dewpoint).toBe(-26);
  });
});

describe('summarizeParcel', () => {
  // 1 km deep, 6.5 °C/km environment, dry air (LCL far above).
  const levels = linearProfile({ lapseCPerKm: 6.5, bottomT: 10, depthM: 1000, stepM: 25, bottomAltitude: 1000, dewpointDepression: 20 });
  const bottom = levels[levels.length - 1]!;

  it('finds the thermal top where the dry parcel meets the environment', () => {
    // 2 °C excess shrinking by ≈(9.8 − 6.5) °C/km → top ≈ 600 m above the start.
    const s = summarizeParcel(buildParcelSpec(bottom, 12), levels)!;
    expect(s.thermalTop.kind).toBe('reached');
    if (s.thermalTop.kind === 'reached') {
      expect(s.thermalTop.altitude - bottom.altitude).toBeGreaterThan(560);
      expect(s.thermalTop.altitude - bottom.altitude).toBeLessThan(660);
    }
    expect(s.lcl.extrapolated).toBe(true);
    expect(s.lcl.altitude).toBeGreaterThan(2000);
  });

  it('reports a top above the data for a very warm parcel', () => {
    const s = summarizeParcel(buildParcelSpec(bottom, 25), levels)!;
    expect(s.thermalTop.kind).toBe('above-data');
  });

  it('reports no thermal when the parcel starts colder than the air', () => {
    const s = summarizeParcel(buildParcelSpec(bottom, 5), levels)!;
    expect(s.thermalTop.kind).toBe('none');
    expect(s.cumulus).toBe('no');
  });
});

describe('summarizeParcel cumulus verdict', () => {
  it('says no cumulus when the thermal stops below the LCL', () => {
    // Dry air: LCL ≈ 2.5 km up, thermal top ≈ 600 m up.
    const levels = linearProfile({ lapseCPerKm: 6.5, bottomT: 10, depthM: 1000, stepM: 25, dewpointDepression: 20 });
    const s = summarizeParcel(buildParcelSpec(levels[levels.length - 1]!, 12), levels)!;
    expect(s.thermalTop.kind).toBe('reached');
    expect(s.cumulus).toBe('no');
  });

  it('says no cumulus when the measured air cannot leave a stable start', () => {
    // Inversion at the start: lifting the measured air makes it colder than its surroundings at once.
    const levels = linearProfile({ lapseCPerKm: -8, bottomT: -1.4, depthM: 330, stepM: 15, dewpointDepression: 2.4 });
    const bottom = levels[levels.length - 1]!;
    const s = summarizeParcel(buildParcelSpec(bottom, bottom.temperature), levels)!;
    expect(s.lcl.extrapolated).toBe(false);
    expect(s.cumulus).toBe('no');
  });

  it('says cumulus when the parcel is still buoyant at an LCL inside the data', () => {
    // Nearly dry-adiabatic air, small spread: LCL ≈ 375 m up, parcel buoyant past it.
    const levels = linearProfile({ lapseCPerKm: 9, bottomT: 10, depthM: 1000, stepM: 25, dewpointDepression: 2 });
    const s = summarizeParcel(buildParcelSpec(levels[levels.length - 1]!, 11), levels)!;
    expect(s.thermalTop.kind).toBe('above-data');
    expect(s.lcl.extrapolated).toBe(false);
    expect(s.cumulus).toBe('yes');
  });

  it('says cumulus when the thermal stops above its LCL', () => {
    const base = linearProfile({ lapseCPerKm: 9, bottomT: 10, depthM: 1000, stepM: 25, dewpointDepression: 2 });
    const bottomAltitude = base[base.length - 1]!.altitude;
    // A strong inversion 700 m up caps the cloud.
    const levels = base.map((l) => (l.altitude > bottomAltitude + 700 ? { ...l, temperature: l.temperature + 10 } : l));
    const s = summarizeParcel(buildParcelSpec(levels[levels.length - 1]!, 11), levels)!;
    expect(s.thermalTop.kind).toBe('reached');
    expect(s.cumulus).toBe('yes');
  });

  it('cannot tell when the parcel is buoyant at the top and the LCL is above the data', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5, bottomT: 10, depthM: 1000, stepM: 25, dewpointDepression: 20 });
    const s = summarizeParcel(buildParcelSpec(levels[levels.length - 1]!, 25), levels)!;
    expect(s.thermalTop.kind).toBe('above-data');
    expect(s.lcl.extrapolated).toBe(true);
    expect(s.cumulus).toBe('unknown');
  });
});

describe('parseSurfaceTemperature', () => {
  it('accepts numbers inside the allowed range', () => {
    expect(parseSurfaceTemperature('6')).toEqual({ kind: 'valid', value: 6 });
    expect(parseSurfaceTemperature(' -4.5 ')).toEqual({ kind: 'valid', value: -4.5 });
    expect(parseSurfaceTemperature('-40')).toEqual({ kind: 'valid', value: -40 });
    expect(parseSurfaceTemperature('50')).toEqual({ kind: 'valid', value: 50 });
  });

  it('rejects values outside the range instead of keeping a typed prefix', () => {
    expect(parseSurfaceTemperature('60').kind).toBe('invalid');
    expect(parseSurfaceTemperature('-45').kind).toBe('invalid');
    expect(parseSurfaceTemperature('75').kind).toBe('invalid');
    expect(parseSurfaceTemperature('abc').kind).toBe('invalid');
  });

  it('tells a cleared field from unparsable text the number input reports as empty', () => {
    expect(parseSurfaceTemperature('')).toEqual({ kind: 'empty' });
    expect(parseSurfaceTemperature('  ')).toEqual({ kind: 'empty' });
    expect(parseSurfaceTemperature('', true)).toEqual({ kind: 'invalid' });
  });
});
