import { describe, expect, it } from 'vitest';
import type { Inversion, SoundingLevel, SoundingStats } from '../src/types';
import { freezingCrossings, freezingLevelSummary, meanLapseStability, unheatedCumulus } from '../src/ui/stats';
import { linearProfile, makeSounding } from './ui-fixtures';

const NB = ' ';

function inversion(fields: Partial<Inversion>): Inversion {
  return {
    basePressure: 880,
    topPressure: 860,
    baseAltitude: 1150,
    topAltitude: 1340,
    strength: 3,
    openTop: false,
    openBase: false,
    ...fields,
  };
}

function withStats(levels: SoundingLevel[], stats: Partial<SoundingStats>) {
  const base = makeSounding('a.igc', levels);
  return makeSounding('a.igc', levels, { stats: { ...base.stats, ...stats } });
}

describe('freezingCrossings', () => {
  it('tags crossings inside an inversion, where it warms through 0 °C going up', () => {
    const crossings = freezingCrossings({
      freezingLevels: [1105, 1182, 1340],
      inversions: [inversion({ baseAltitude: 1164, topAltitude: 1340 })],
    });
    expect(crossings).toEqual([
      { altitude: 1105, inInversion: false },
      { altitude: 1182, inInversion: true },
      { altitude: 1340, inInversion: true },
    ]);
  });
});

describe('freezingLevelSummary', () => {
  const cold = linearProfile({ lapseCPerKm: -5, bottomT: -2, depthM: 300 });
  const warm = linearProfile({ lapseCPerKm: 6.5, bottomT: 8, depthM: 300 });

  it('does not call a 0 °C crossing in an inversion the freezing level', () => {
    const s = withStats(cold, { freezingLevels: [1258], inversions: [inversion({ baseAltitude: 1137, topAltitude: 1340 })] });
    expect(freezingLevelSummary(s, 'm')).toEqual({
      label: '0 °C crossing',
      value: `1,258${NB}m`,
      sub: 'In an inversion: below freezing beneath, warmer above',
    });
  });

  it('reports the cooling crossing as the freezing level and mentions the inverted one', () => {
    const s = withStats(cold, {
      freezingLevels: [1105, 1182],
      inversions: [inversion({ baseAltitude: 1164, topAltitude: 1300 })],
    });
    expect(freezingLevelSummary(s, 'm')).toEqual({
      label: 'Freezing level',
      value: `1,105${NB}m`,
      sub: `Also 0 °C at 1,182${NB}m in an inversion (warmer above)`,
    });
  });

  it('says on which side of the data 0 °C lies only when the profile ends agree', () => {
    expect(freezingLevelSummary(withStats(cold, {}), 'm').value).toBe('Below data');
    expect(freezingLevelSummary(withStats(warm, {}), 'm').value).toBe('Above data');
    // Warming at the top of an all-sub-freezing profile: 0 °C may well be above the data too.
    const openTop = withStats(cold, { inversions: [inversion({ openTop: true })] });
    expect(freezingLevelSummary(openTop, 'm')).toMatchObject({ value: 'None in data' });
    const openBase = withStats(warm, { inversions: [inversion({ openBase: true })] });
    expect(freezingLevelSummary(openBase, 'm')).toMatchObject({ value: 'None in data' });
  });

  it('places a profile that only touches 0 °C on its side of the data', () => {
    const touch = (temps: number[]) =>
      withStats(
        cold.slice(0, temps.length).map((l, i) => ({ ...l, temperature: temps[i]! })),
        { freezingLevels: [] },
      );
    expect(freezingLevelSummary(touch([-1, 0, -1]), 'm')).toEqual({
      label: 'Freezing level',
      value: 'Below data',
      sub: 'Touches 0 °C without crossing it',
    });
    expect(freezingLevelSummary(touch([1, 0, 1]), 'm')).toMatchObject({ value: 'Above data' });
  });
});

describe('meanLapseStability', () => {
  const levels = linearProfile({ lapseCPerKm: 6.5, bottomT: 5, depthM: 600 });
  const classOf = (meanLapseRate: number | null) => meanLapseStability(withStats(levels, { meanLapseRate }));

  it('names the sign: a negative lapse rate warms with height', () => {
    expect(classOf(-8.8)).toBe('inversion');
    expect(classOf(0.5)).toBe('isothermal');
    expect(classOf(3)).toBe('stable');
    expect(classOf(8)).toBe('conditional');
    expect(classOf(9.8)).toBe('unstable');
    expect(classOf(14)).toBe('superadiabatic');
    expect(classOf(null)).toBeNull();
  });
});

describe('unheatedCumulus', () => {
  it('flags an LCL that the measured surface air cannot rise to', () => {
    const levels = linearProfile({ lapseCPerKm: -8, bottomT: -1.4, depthM: 330, stepM: 15, dewpointDepression: 2.4 });
    expect(unheatedCumulus(makeSounding('a.igc', levels))).toBe('no');
  });

  it('accepts it when the surface air is buoyant up to its LCL', () => {
    const levels = linearProfile({ lapseCPerKm: 12, bottomT: 10, depthM: 800, stepM: 20, dewpointDepression: 2 });
    expect(unheatedCumulus(makeSounding('a.igc', levels))).toBe('yes');
  });

  it('has no verdict without humidity', () => {
    const levels = linearProfile({ lapseCPerKm: 6.5, dewpointDepression: null });
    expect(unheatedCumulus(makeSounding('a.igc', levels))).toBeNull();
  });
});
