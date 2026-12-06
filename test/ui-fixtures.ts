// Synthetic data for UI helper tests (not a test file itself).

import type { IgcFile, Sounding, SoundingLevel, SoundingStats } from '../src/types';
import { G, Rd, ZERO_C, isaAltitude, mixingRatio, potentialTemperature, saturationVaporPressure } from '../src/thermo';

export const T0_MS = Date.UTC(2026, 11, 3, 18, 47, 0);

export function makeLevel(fields: Partial<SoundingLevel> & { pressure: number; temperature: number }): SoundingLevel {
  const { pressure, temperature } = fields;
  const pressureAltitude = fields.pressureAltitude ?? isaAltitude(pressure);
  const dewpoint = fields.dewpoint === undefined ? temperature - 5 : fields.dewpoint;
  return {
    time: T0_MS,
    altitude: pressureAltitude + 50,
    pressureAltitude,
    rawTemperature: temperature,
    relativeHumidity: dewpoint === null ? null : 60,
    dewpoint,
    mixingRatio: dewpoint === null ? null : 1000 * mixingRatio(saturationVaporPressure(dewpoint), pressure),
    potentialTemperature: potentialTemperature(pressure, temperature),
    elapsed: 0,
    phase: 'descent',
    verticalSpeed: -1.5,
    groundSpeed: 8,
    included: true,
    excludeReason: null,
    ...fields,
  };
}

/**
 * A hydrostatically consistent profile with a constant lapse rate (°C/km),
 * from `bottomP` upward in `stepM` metre layers, listed in descent (time) order:
 * top first. Heights use the same mean-temperature hypsometric step as the UI.
 */
export function linearProfile(opts: {
  lapseCPerKm: number;
  bottomP?: number;
  bottomT?: number;
  depthM?: number;
  stepM?: number;
  bottomAltitude?: number;
  dewpointDepression?: number | null;
}): SoundingLevel[] {
  const { lapseCPerKm, bottomP = 900, bottomT = 10, depthM = 600, stepM = 30, bottomAltitude = 1000 } = opts;
  const dd = opts.dewpointDepression === undefined ? 5 : opts.dewpointDepression;
  const levels: SoundingLevel[] = [];
  let p = bottomP;
  let t = bottomT;
  const n = Math.round(depthM / stepM);
  for (let i = 0; i <= n; i++) {
    levels.push(
      makeLevel({
        pressure: p,
        temperature: t,
        altitude: bottomAltitude + i * stepM,
        dewpoint: dd === null ? null : t - dd,
        time: T0_MS + (n - i) * 20_000,
        elapsed: (n - i) * 20,
      }),
    );
    const tNext = t - (lapseCPerKm * stepM) / 1000;
    const meanK = (t + tNext) / 2 + ZERO_C;
    p = p * Math.exp((-G * stepM) / (Rd * meanK));
    t = tNext;
  }
  return levels.reverse();
}

function emptyStats(levels: readonly SoundingLevel[]): SoundingStats {
  const inc = levels.filter((l) => l.included);
  const ps = inc.map((l) => l.pressure);
  const zs = inc.map((l) => l.altitude);
  return {
    levelCount: inc.length,
    minPressure: Math.min(...ps),
    maxPressure: Math.max(...ps),
    minAltitude: Math.min(...zs),
    maxAltitude: Math.max(...zs),
    durationSeconds: 300,
    meanLapseRate: null,
    layers: [],
    inversions: [],
    freezingLevels: [],
    lcl: null,
    triggerTemperature: null,
  };
}

export function makeSounding(id: string, levels: SoundingLevel[], overrides: Partial<Sounding> = {}): Sounding {
  return {
    id,
    label: `11:47 · ${id.replace(/\.igc$/i, '')}`,
    fileName: id,
    logger: 'leaf',
    startTime: T0_MS,
    endTime: T0_MS + 300_000,
    takeoffTime: T0_MS + 10_000,
    landingTime: T0_MS + 290_000,
    timezoneOffsetHours: -7,
    rhSensorTemperatureOffset: 3,
    levels,
    track: [],
    winds: [],
    stats: emptyStats(levels),
    warnings: [],
    ...overrides,
  };
}

export function makeIgc(fileName: string, fixCount = 10, startMs = T0_MS): IgcFile {
  return {
    fileName,
    loggerId: 'XLVLeaf1',
    header: { date: Date.UTC(2026, 11, 3), raw: {}, timezoneOffsetHours: -7 },
    iExtensions: [],
    jExtensions: [],
    fixes: Array.from({ length: fixCount }, (_, i) => ({
      time: startMs + i * 1000,
      lat: 46.8,
      lon: -113.9,
      valid: true,
      pressureAltitude: 1400 - i,
      gnssAltitude: 1420 - i,
      extensions: {},
    })),
    kRecords: [],
    warnings: [],
  };
}
