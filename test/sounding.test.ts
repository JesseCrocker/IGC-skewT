import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseIgc } from '../src/igc/parser';
import {
  DEFAULT_SOUNDING_OPTIONS,
  altitudeAtPressure,
  buildSounding,
  classifyLayer,
  computeStats,
  detectLogger,
  detectTakeoffLanding,
  lagCorrect,
} from '../src/sounding';
import { dryParcelThickness, isaAltitude, isaPressure, lcl, potentialTemperature, triggerTemperature } from '../src/thermo';
import type { IgcFile, SoundingLevel } from '../src/types';

// ---------------------------------------------------------------------------
// Synthetic IGC builders
// ---------------------------------------------------------------------------

const BASE = Date.UTC(2026, 11, 3, 18, 0, 0);

interface FixSpec {
  t: number; // seconds after BASE
  pa: number | null;
  gnss?: number | null;
  north?: number; // metres north of the start point
  east?: number; // metres east of the start point
  gsp?: number; // km/h
  wdi?: number;
  wsp?: number;
}

interface KSpec {
  t: number;
  oat?: number;
  hum?: number;
}

const pad = (n: number, w: number): string => String(Math.round(n)).padStart(w, '0');
const fmtOat = (v: number): string => (v < 0 ? '-' + Math.abs(v).toFixed(1).padStart(5, '0') : v.toFixed(1).padStart(6, '0'));

function makeIgc(
  fixes: FixSpec[],
  ks: KSpec[] = [],
  opts: { loggerId?: string; loggerType?: string; iCodes?: string[]; tz?: number; fileName?: string } = {},
): IgcFile {
  const iCodes = opts.iCodes ?? ['GSP', 'WDI', 'WSP'];
  return {
    fileName: opts.fileName ?? 'synthetic.igc',
    loggerId: opts.loggerId ?? 'XLVLeaf1',
    header: {
      date: Date.UTC(2026, 11, 3),
      loggerType: opts.loggerType,
      timezoneOffsetHours: opts.tz,
      raw: {},
    },
    iExtensions: iCodes.map((code, i) => ({ code, start: 36 + 3 * i, end: 38 + 3 * i })),
    jExtensions: [
      { code: 'OAT', start: 8, end: 13 },
      { code: 'HUM', start: 14, end: 18 },
    ],
    fixes: fixes.map((f) => {
      const ext: Record<string, string> = {};
      if (iCodes.includes('GSP')) ext.GSP = pad(f.gsp ?? 0, 3);
      if (iCodes.includes('WDI')) ext.WDI = pad(f.wdi ?? 0, 3);
      if (iCodes.includes('WSP')) ext.WSP = pad(f.wsp ?? 0, 3);
      return {
        time: BASE + f.t * 1000,
        lat: 46.8 + (f.north ?? 0) / 111_195,
        lon: -114 + (f.east ?? 0) / (111_195 * Math.cos((46.8 * Math.PI) / 180)),
        valid: true,
        pressureAltitude: f.pa,
        gnssAltitude: f.gnss === undefined ? (f.pa === null ? null : f.pa - 15) : f.gnss,
        extensions: ext,
      };
    }),
    kRecords: ks.map((k) => {
      const ext: Record<string, string> = {};
      if (k.oat !== undefined) ext.OAT = fmtOat(k.oat);
      if (k.hum !== undefined) ext.HUM = k.hum.toFixed(1).padStart(5, '0');
      return { time: BASE + k.t * 1000, extensions: ext };
    }),
    warnings: [],
  };
}

interface Phase {
  secs: number;
  gsp: number; // km/h
  vs: number; // m/s
}

/** 1 Hz track through consecutive phases, starting at pressure altitude pa0. */
function track(pa0: number, phases: Phase[], wind?: { wdi: number; wsp: number }): FixSpec[] {
  const out: FixSpec[] = [];
  let t = 0;
  let pa = pa0;
  let north = 0;
  for (const ph of phases) {
    for (let i = 0; i < ph.secs; i++) {
      out.push({ t, pa: Math.round(pa), north, gsp: ph.gsp, ...(wind ?? {}) });
      t++;
      pa += ph.vs;
      north += ph.gsp / 3.6;
    }
  }
  out.push({ t, pa: Math.round(pa), north, gsp: 0, ...(wind ?? {}) });
  return out;
}

interface Move {
  secs: number;
  /** Velocity at second i of the move, m/s. */
  v: (i: number) => { east?: number; north?: number; up?: number };
}

/** 1 Hz track through consecutive moves (positions integrated from velocities), starting at pa0. */
function flyPath(pa0: number, moves: Move[]): FixSpec[] {
  const out: FixSpec[] = [];
  let t = 0;
  let pa = pa0;
  let north = 0;
  let east = 0;
  for (const m of moves) {
    for (let i = 0; i < m.secs; i++) {
      const v = m.v(i);
      const gsp = Math.hypot(v.east ?? 0, v.north ?? 0) * 3.6;
      out.push({ t, pa: Math.round(pa), north, east, gsp });
      t++;
      pa += v.up ?? 0;
      north += v.north ?? 0;
      east += v.east ?? 0;
    }
  }
  out.push({ t, pa: Math.round(pa), north, east, gsp: 0 });
  return out;
}

const ground = (secs: number): Move => ({ secs, v: () => ({}) });
const glide = (secs: number): Move => ({ secs, v: () => ({ north: 10, up: -1.2 }) });
/** Straight and steadily up: a cable car. */
const cableCar = (secs: number): Move => ({ secs, v: () => ({ north: 4, up: 5 }) });
/** Circling at 10 m/s on a 40 m radius in lift that never lets the glider sink. */
const thermal = (secs: number): Move => ({
  secs,
  v: (i) => ({ east: 10 * Math.cos(i / 4), north: 10 * Math.sin(i / 4), up: 1.5 }),
});
/** Hovering into wind: slow enough to look stationary, but bobbing ±amp m and drifting ±20 m. */
const hover = (secs: number, amp: number): Move => ({
  secs,
  v: (i) => ({
    north: 20 * ((2 * Math.PI) / 150) * Math.cos((2 * Math.PI * i) / 150),
    up: amp * ((2 * Math.PI) / 120) * Math.cos((2 * Math.PI * i) / 120),
  }),
});

const hhmmss = (t: number): string => {
  const d = new Date(BASE + t * 1000);
  return [d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].map((v) => String(v).padStart(2, '0')).join('');
};
const signed = (v: number, w: number): string => (v < 0 ? '-' + pad(-v, w - 1) : pad(v, w));

/**
 * The same flight as IGC text, for tests that go through the parser. B-record
 * extensions are 3 digits each (GSP km/h, OAT whole °C); `zeroPa` writes the
 * IGC "not recorded" filler 00000 in place of pressure altitude.
 */
function igcText(
  fixes: Array<FixSpec & { oat?: number }>,
  ks: KSpec[],
  o: { iCodes?: string[]; kRecords?: boolean; zeroPa?: boolean } = {},
): string {
  const iCodes = o.iCodes ?? ['GSP'];
  const lines = ['AXCT001', 'HFDTE031226'];
  lines.push(`I${pad(iCodes.length, 2)}` + iCodes.map((c, i) => `${pad(36 + 3 * i, 2)}${pad(38 + 3 * i, 2)}${c}`).join(''));
  if (o.kRecords ?? true) lines.push('J020813OAT1418HUM');
  const kAt = new Map(ks.map((k) => [k.t, k]));
  for (const f of fixes) {
    const lat = 46.8 + (f.north ?? 0) / 111_195;
    const latMin = (lat - Math.floor(lat)) * 60;
    const gnss = f.gnss === undefined ? (f.pa ?? 0) - 15 : (f.gnss ?? 0);
    const ext = iCodes.map((c) => (c === 'GSP' ? pad(f.gsp ?? 0, 3) : c === 'OAT' ? signed(f.oat ?? 0, 3) : '000')).join('');
    lines.push(
      `B${hhmmss(f.t)}${pad(Math.floor(lat), 2)}${pad(latMin * 1000, 5)}N11400000WA` +
        `${o.zeroPa ? '00000' : signed(f.pa ?? 0, 5)}${signed(gnss, 5)}${ext}`,
    );
    const k = kAt.get(f.t);
    if (k && k.oat !== undefined) lines.push(`K${hhmmss(f.t)}${fmtOat(k.oat)}${(k.hum ?? 50).toFixed(1).padStart(5, '0')}`);
  }
  return lines.join('\r\n');
}

/** K records every 20 s over [0, end] with a temperature function of time. */
function kEvery20(end: number, temp: (t: number) => number, hum = 60): KSpec[] {
  const out: KSpec[] = [];
  for (let t = 0; t <= end; t += 20) out.push({ t, oat: Math.round(temp(t) * 10) / 10, hum });
  return out;
}

const SAMPLE_DIR = join(import.meta.dirname, '..', 'sample-data', '2026-12-03 leaf');
const sampleFiles = readdirSync(SAMPLE_DIR)
  .filter((f) => f.endsWith('.igc'))
  .sort();
const loadSample = (f: string): IgcFile => parseIgc(readFileSync(join(SAMPLE_DIR, f), 'utf8'), f);

// ---------------------------------------------------------------------------

describe('detectLogger', () => {
  it('recognises a Leaf by its XLV A record or by HFFTY', () => {
    expect(detectLogger(makeIgc(track(1000, [{ secs: 5, gsp: 0, vs: 0 }])))).toBe('leaf');
    expect(
      detectLogger(makeIgc(track(1000, [{ secs: 5, gsp: 0, vs: 0 }]), [], { loggerId: 'XXX123', loggerType: 'Leaf:3C:DC' })),
    ).toBe('leaf');
    expect(detectLogger(makeIgc(track(1000, [{ secs: 5, gsp: 0, vs: 0 }]), [], { loggerId: 'XCTabc' }))).toBe('unknown');
  });

  it('detects the sample files as Leaf', () => {
    for (const f of sampleFiles) expect(detectLogger(loadSample(f))).toBe('leaf');
  });
});

describe('lagCorrect', () => {
  it('is the identity (a copy) for tau = 0', () => {
    const t = [0, 20_000, 40_000, 61_000];
    const T = [1, 1.5, 2.2, 1.9];
    const out = lagCorrect(t, T, 0);
    expect(out).toEqual(T);
    expect(out).not.toBe(T);
    expect(lagCorrect([0], [3], 60)).toEqual([3]);
    expect(lagCorrect([], [], 60)).toEqual([]);
  });

  it('recovers the ambient temperature of a simulated first-order sensor', () => {
    // Heat-soaked sensor (starts 4 °C warm) descending through an inversion
    // (ambient cooling 0.01 °C/s), sampled every 20-21 s like Leaf K records.
    const tau = 45;
    const ambient = (t: number): number => 2 - 0.01 * t;
    let ts = ambient(0) + 4;
    const dt = 0.05;
    const times: number[] = [];
    const sensor: number[] = [];
    let next = 0;
    for (let t = 0; t <= 400 + 1e-9; t += dt) {
      if (t >= next - 1e-9) {
        times.push(Math.round(next * 1000));
        sensor.push(ts);
        next += times.length % 3 === 0 ? 21 : 20;
      }
      ts += (dt * (ambient(t + dt / 2) - ts)) / tau;
    }
    const corrected = lagCorrect(times, sensor, tau);
    let maxRaw = 0;
    let maxCorrected = 0;
    times.forEach((tm, i) => {
      const t = tm / 1000;
      if (t < 60 || t > 400 - 45) return; // full two-sided window, soak mostly decayed
      maxRaw = Math.max(maxRaw, Math.abs(sensor[i]! - ambient(t)));
      maxCorrected = Math.max(maxCorrected, Math.abs(corrected[i]! - ambient(t)));
    });
    expect(maxRaw).toBeGreaterThan(0.6); // the lag error is large…
    expect(maxCorrected).toBeLessThan(0.15); // …and the correction removes it
    // Steady ramp: the first-order lag is exactly removed.
    const last = sensor.length - 3;
    expect(corrected[last]!).toBeCloseTo(ambient(times[last]! / 1000), 1);
  });

  it('is exact for a linear ramp, including the series ends', () => {
    const times = [0, 20_000, 40_000, 60_000, 80_000];
    const T = times.map((t) => 1 + 0.02 * (t / 1000));
    const out = lagCorrect(times, T, 30);
    out.forEach((v, i) => expect(v).toBeCloseTo(T[i]! + 30 * 0.02, 10));
  });
});

describe('detectTakeoffLanding', () => {
  const flight: Phase[] = [
    { secs: 60, gsp: 0, vs: 0 }, // waiting on launch
    { secs: 300, gsp: 35, vs: -1.5 }, // gliding down
    { secs: 60, gsp: 0, vs: 0 }, // standing in the landing field
  ];

  it('finds takeoff at the end of the launch wait and landing at touchdown', () => {
    const { takeoff, landing } = detectTakeoffLanding(makeIgc(track(1500, flight)));
    expect((takeoff! - BASE) / 1000).toBeGreaterThanOrEqual(55);
    expect((takeoff! - BASE) / 1000).toBeLessThanOrEqual(62);
    expect((landing! - BASE) / 1000).toBeGreaterThanOrEqual(355);
    expect((landing! - BASE) / 1000).toBeLessThanOrEqual(364);
  });

  it('uses the first fix when the log starts in the air (Leaf auto-start)', () => {
    const { takeoff } = detectTakeoffLanding(makeIgc(track(1500, flight.slice(1))));
    expect(takeoff).toBe(BASE);
  });

  it('returns a null landing when the log ends in flight, and nulls when never flying', () => {
    expect(detectTakeoffLanding(makeIgc(track(1500, flight.slice(0, 2)))).landing).toBeNull();
    expect(detectTakeoffLanding(makeIgc(track(1500, [{ secs: 300, gsp: 0, vs: 0 }])))).toEqual({
      takeoff: null,
      landing: null,
    });
  });

  it('accepts a short final stop when the logger switched itself off', () => {
    // Leaf auto-stop ends the log after 15 quiet seconds; smoothing leaves < 15 s of "stationary".
    const { landing } = detectTakeoffLanding(makeIgc(track(1500, [flight[1]!, { secs: 15, gsp: 0, vs: 0 }])));
    expect((landing! - BASE) / 1000).toBeGreaterThanOrEqual(296);
    expect((landing! - BASE) / 1000).toBeLessThanOrEqual(302);
  });

  it('does not count walking to launch as flying', () => {
    const fixes = track(1500, [{ secs: 30, gsp: 0, vs: 0 }, { secs: 180, gsp: 4, vs: 0.05 }, ...flight.slice(1)]);
    const { takeoff } = detectTakeoffLanding(makeIgc(fixes));
    expect((takeoff! - BASE) / 1000).toBeGreaterThanOrEqual(200);
    expect((takeoff! - BASE) / 1000).toBeLessThanOrEqual(212);
  });

  it('puts landing at touchdown even with a ground roll / kiting at 13 km/h afterwards', () => {
    const fixes = track(1500, [flight[1]!, { secs: 40, gsp: 13, vs: 0 }, { secs: 40, gsp: 0, vs: 0 }]);
    const { landing } = detectTakeoffLanding(makeIgc(fixes));
    expect((landing! - BASE) / 1000).toBeGreaterThanOrEqual(296);
    expect((landing! - BASE) / 1000).toBeLessThanOrEqual(302);
  });

  it('derives ground speed from positions when there is no GSP extension', () => {
    const { takeoff, landing } = detectTakeoffLanding(makeIgc(track(1500, flight), [], { iCodes: [] }));
    expect((takeoff! - BASE) / 1000).toBeGreaterThanOrEqual(55);
    expect((takeoff! - BASE) / 1000).toBeLessThanOrEqual(62);
    expect((landing! - BASE) / 1000).toBeGreaterThanOrEqual(355);
    expect((landing! - BASE) / 1000).toBeLessThanOrEqual(364);
  });

  it('finds takeoff at the first fix and the visible touchdown in the sample flights', () => {
    // Touchdown windows read off the barogram (pressure altitude reaches the field, GSP collapses).
    const expected: Record<string, [number, number]> = {
      '2026-12-03-XLV-000-01.igc': [270, 285],
      '2026-12-03-XLV-000-02.igc': [226, 240],
      '2026-12-03-XLV-000-03.igc': [318, 332],
      '2026-12-03-XLV-000-04.igc': [230, 242],
    };
    for (const f of sampleFiles) {
      const igc = loadSample(f);
      const { takeoff, landing } = detectTakeoffLanding(igc);
      expect(takeoff).toBe(igc.fixes[0]!.time);
      const [lo, hi] = expected[f]!;
      const s = (landing! - igc.fixes[0]!.time) / 1000;
      expect(s, f).toBeGreaterThanOrEqual(lo);
      expect(s, f).toBeLessThanOrEqual(hi);
    }
  });
});

describe('ground stops between flying segments', () => {
  const levelsIn = (s: ReturnType<typeof buildSounding>, from: number, to: number): SoundingLevel[] =>
    s.levels.filter((l) => l.time >= BASE + from * 1000 && l.time < BASE + to * 1000);
  const temp = (t: number): number => 2 - 0.004 * t;

  it('takes off at the real launch after a cable car ride and a wait at the top', () => {
    // 0-300 ground, 300-540 cable car, 540-1440 waiting at launch, 1440-2040 glide, landing.
    const fixes = flyPath(1000, [ground(300), cableCar(240), ground(900), glide(600), ground(120)]);
    const s = buildSounding(makeIgc(fixes, kEvery20(2160, temp)));
    expect((s.takeoffTime! - BASE) / 1000).toBeGreaterThanOrEqual(1430);
    expect((s.takeoffTime! - BASE) / 1000).toBeLessThanOrEqual(1442);
    expect((s.landingTime! - BASE) / 1000).toBeGreaterThanOrEqual(2030);
    expect((s.landingTime! - BASE) / 1000).toBeLessThanOrEqual(2045);
    expect(levelsIn(s, 0, 1430).every((l) => l.excludeReason === 'ground-before')).toBe(true);
    expect(levelsIn(s, 1440, 1500).every((l) => l.excludeReason === 'trim-start')).toBe(true);
    expect(levelsIn(s, 1500, 2030).every((l) => l.included)).toBe(true);
    expect(s.warnings.some((w) => /cable car ride/.test(w))).toBe(true);
  });

  it('excludes a top-landing, restarts lag correction and re-applies the trim after the relaunch', () => {
    // 0-120 ground, 120-720 thermal, 720-1620 top-landed, 1620-2220 glide, landing.
    const fixes = flyPath(1000, [ground(120), thermal(600), ground(900), glide(600), ground(120)]);
    // The sensor warms up to 12 °C while parked; that must not leak into the flying legs.
    const ks = kEvery20(2340, (t) => (t >= 740 && t < 1600 ? 12 : temp(t)));
    const s = buildSounding(makeIgc(fixes, ks), { lagTimeConstant: 30 });
    expect((s.takeoffTime! - BASE) / 1000).toBeLessThanOrEqual(122);
    expect((s.landingTime! - BASE) / 1000).toBeGreaterThanOrEqual(2210);
    expect(levelsIn(s, 740, 1600).every((l) => l.excludeReason === 'ground-after')).toBe(true);
    expect(levelsIn(s, 1620, 1680).every((l) => l.excludeReason === 'trim-start')).toBe(true);
    expect(levelsIn(s, 200, 700).every((l) => l.included)).toBe(true);
    expect(levelsIn(s, 1680, 2200).every((l) => l.included)).toBe(true);
    for (const l of [...levelsIn(s, 120, 720), ...levelsIn(s, 1620, 2220)]) {
      expect(Math.abs(l.temperature - l.rawTemperature)).toBeLessThan(0.3);
    }
    expect(s.warnings.some((w) => /stood still on the ground for 15 min/.test(w))).toBe(true);
    // Airborne time leaves out the stop.
    expect(s.stats.durationSeconds).toBeGreaterThan(1190);
    expect(s.stats.durationSeconds).toBeLessThan(1215);
  });

  it('keeps a pilot hovering in lift as flight, but not a logger standing still at the same spot', () => {
    const moves = (amp: number): Move[] => [ground(120), thermal(300), hover(300, amp), glide(400), ground(120)];
    const s = buildSounding(makeIgc(flyPath(1000, moves(5)), kEvery20(1240, temp)));
    expect(levelsIn(s, 440, 720).every((l) => l.included)).toBe(true);
    expect(s.warnings.some((w) => /stood still/.test(w))).toBe(false);
    expect((s.landingTime! - BASE) / 1000).toBeGreaterThanOrEqual(1110);
    // Same track without the bobbing: one altitude to the metre for 5 min is a stop on the ground.
    const still = buildSounding(makeIgc(flyPath(1000, moves(0)), kEvery20(1240, temp)));
    expect(levelsIn(still, 440, 720).every((l) => l.excludeReason === 'ground-after')).toBe(true);
  });
});

describe('dewpoint from Leaf humidity', () => {
  const fixes = track(1442, [{ secs: 120, gsp: 35, vs: 0 }]);
  const ks: KSpec[] = [{ t: 60, oat: 4.4, hum: 46.8 }];

  it('uses OAT + 3 °C as the humidity sensor temperature on a Leaf', () => {
    const s = buildSounding(makeIgc(fixes, ks), { trimStartSeconds: 0 });
    const l = s.levels[0]!;
    // e = 0.468 · es(7.4 °C) = 4.8169 hPa → Td = −3.238 °C (Bolton); w at 851.6 hPa = 3.538 g/kg.
    expect(s.rhSensorTemperatureOffset).toBe(3);
    expect(l.pressure).toBeCloseTo(851.5954, 3);
    expect(l.dewpoint!).toBeCloseTo(-3.2379, 3);
    expect(l.mixingRatio!).toBeCloseTo(3.538, 2);
    expect(l.relativeHumidity).toBe(46.8);
  });

  it('honours an explicit offset and uses 0 for unknown loggers (with a warning)', () => {
    const zero = buildSounding(makeIgc(fixes, ks), { trimStartSeconds: 0, rhSensorTemperatureOffset: 0 });
    expect(zero.levels[0]!.dewpoint!).toBeCloseTo(-5.9903, 3);
    const other = buildSounding(makeIgc(fixes, ks, { loggerId: 'XCT001' }), { trimStartSeconds: 0 });
    expect(other.rhSensorTemperatureOffset).toBe(0);
    expect(other.levels[0]!.dewpoint!).toBeCloseTo(-5.9903, 3);
    expect(other.warnings.some((w) => /Unknown logger/.test(w))).toBe(true);
  });

  it('matches the first K record of sample flight 1', () => {
    const s = buildSounding(loadSample('2026-12-03-XLV-000-01.igc'));
    expect(s.levels[0]!.rawTemperature).toBe(4.4);
    expect(s.levels[0]!.dewpoint!).toBeCloseTo(-3.2379, 3);
  });

  it('does not lag-correct the dewpoint', () => {
    const igc = loadSample('2026-12-03-XLV-000-02.igc');
    const raw = buildSounding(igc, { lagTimeConstant: 0 });
    const corrected = buildSounding(igc, { lagTimeConstant: 90 });
    corrected.levels.forEach((l, i) => expect(l.dewpoint).toBe(raw.levels[i]!.dewpoint));
    expect(corrected.levels.some((l, i) => Math.abs(l.temperature - raw.levels[i]!.temperature) > 0.5)).toBe(true);
  });
});

describe('exclusion flags', () => {
  // 60 s on launch, 300 s glide, 60 s on the landing field; K every 20 s.
  const fixes = track(1500, [
    { secs: 60, gsp: 0, vs: 0 },
    { secs: 300, gsp: 35, vs: -1.5 },
    { secs: 60, gsp: 0, vs: 0 },
  ]);
  const ks = kEvery20(420, (t) => 1 + 0.002 * t);
  ks[10] = { t: 200, oat: 99, hum: 60 }; // implausible value
  const igc = makeIgc(fixes, ks);

  it('marks ground, trim, invalid and phase exclusions', () => {
    const s = buildSounding(igc, { trimStartSeconds: 60, lagTimeConstant: 0 });
    const reason = (t: number): string | null => s.levels.find((l) => l.time === BASE + t * 1000)!.excludeReason;
    expect(reason(0)).toBe('ground-before');
    expect(reason(40)).toBe('ground-before');
    expect(reason(60)).toBe('trim-start');
    expect(reason(100)).toBe('trim-start');
    expect(reason(120)).toBeNull();
    expect(reason(200)).toBe('invalid');
    expect(reason(340)).toBeNull();
    expect(reason(380)).toBe('ground-after');
    expect(reason(420)).toBe('ground-after');
    for (const l of s.levels) expect(l.included).toBe(l.excludeReason === null);
    // Takeoff is at ~60 s (±5 s of speed smoothing), so this level is ~60 s into the flight.
    expect(Math.abs(s.levels.find((l) => l.time === BASE + 120_000)!.elapsed - 60)).toBeLessThanOrEqual(6);
    expect(s.levels.find((l) => l.time === BASE + 120_000)!.phase).toBe('descent');
  });

  it('keeps ground samples when excludeGround is off and filters phases', () => {
    const s = buildSounding(igc, { excludeGround: false, trimStartSeconds: 0 });
    expect(s.levels.find((l) => l.time === BASE)!.excludeReason).toBeNull();
    const ascentOnly = buildSounding(igc, { phases: ['ascent'], trimStartSeconds: 0 });
    const r = ascentOnly.levels.find((l) => l.time === BASE + 200_000 - 20_000)!;
    expect(r.excludeReason).toBe('phase-filter');
    expect(ascentOnly.levels.filter((l) => l.included)).toHaveLength(0);
    expect(ascentOnly.warnings.some((w) => /No temperature levels remain/.test(w))).toBe(true);
  });

  it('lag-corrects only within the airborne segment', () => {
    const s = buildSounding(igc, { lagTimeConstant: 60, trimStartSeconds: 0 });
    // Ground samples form their own series, so the airborne slope (0.002 °C/s)
    // is recovered at the first airborne sample without mixing in ground data.
    const first = s.levels.find((l) => l.time === BASE + 60_000)!;
    expect(first.temperature - first.rawTemperature).toBeCloseTo(60 * 0.002, 1);
  });
});

// ---------------------------------------------------------------------------
// Statistics on synthetic levels
// ---------------------------------------------------------------------------

function level(pa: number, t: number, td: number | null = t - 5, included = true): SoundingLevel {
  const p = isaPressure(pa);
  return {
    time: BASE + pa * 1000,
    pressure: p,
    altitude: pa - 20,
    pressureAltitude: pa,
    temperature: t,
    rawTemperature: t,
    relativeHumidity: null,
    dewpoint: td,
    mixingRatio: null,
    potentialTemperature: potentialTemperature(p, t),
    elapsed: 100,
    phase: 'descent',
    verticalSpeed: -1.5,
    groundSpeed: 10,
    included,
    excludeReason: included ? null : 'trim-start',
  };
}

/** Levels every 40 m (one per stats bin) from 1000 to `top` m with T(z). */
function profile(top: number, temp: (pa: number) => number): SoundingLevel[] {
  const out: SoundingLevel[] = [];
  for (let pa = 1010; pa <= top; pa += 40) out.push(level(pa, temp(pa)));
  return out;
}

describe('computeStats', () => {
  it('recovers a known lapse rate and classifies it', () => {
    // 4 °C/km in pressure-altitude terms ≈ 3.9 °C/km in real (hypsometric) height at these temperatures.
    const stable = computeStats(profile(1600, (z) => 5 - 0.004 * (z - 1000)));
    expect(stable.meanLapseRate!).toBeGreaterThan(3.7);
    expect(stable.meanLapseRate!).toBeLessThan(4.3);
    expect(stable.layers.every((l) => l.stability === 'stable')).toBe(true);
    expect(stable.inversions).toEqual([]);
    // 560 m of profile in layers of at least 100 m (three 40 m bins), the last one absorbing the remainder.
    expect(stable.layers).toHaveLength(4);
    expect(stable.layers.every((l) => l.topAltitude - l.bottomAltitude >= 100)).toBe(true);

    const cond = computeStats(profile(1600, (z) => 5 - 0.008 * (z - 1000)));
    expect(cond.meanLapseRate!).toBeCloseTo(8, 0);
    expect(cond.layers.every((l) => l.stability === 'conditional')).toBe(true);
  });

  it('finds an inversion that reaches the top of the data (openTop)', () => {
    const s = computeStats(profile(1450, (z) => (z <= 1210 ? -1 : -1 + 0.015 * (z - 1210))));
    expect(s.inversions).toHaveLength(1);
    const inv = s.inversions[0]!;
    expect(inv.openTop).toBe(true);
    expect(inv.openBase).toBe(false);
    expect(inv.strength).toBeCloseTo(0.015 * 240, 5);
    expect(inv.basePressure).toBeCloseTo(isaPressure(1210), 3);
    expect(inv.baseAltitude).toBeCloseTo(1190, -1);
    expect(s.layers.at(-1)!.stability).toBe('inversion');
    // Trigger temperature: θ of the warmest-θ level brought down to the bottom pressure.
    const top = s.triggerTemperature!;
    expect(top.temperature).toBeCloseTo(triggerTemperature(potentialTemperature(isaPressure(1450), 2.6), isaPressure(1010)), 6);
    expect(top.pressure).toBeCloseTo(isaPressure(1010), 6);
  });

  it('merges inversion layers across a dip smaller than the sensor noise and flags openBase', () => {
    const temps = [0, 0.4, 0.3, 0.9, 1.2, 0.5, 0.0];
    const levels = temps.map((t, i) => level(1010 + 40 * i, t));
    const s = computeStats(levels);
    expect(s.inversions).toHaveLength(1);
    expect(s.inversions[0]!.openBase).toBe(true);
    expect(s.inversions[0]!.openTop).toBe(false);
    expect(s.inversions[0]!.strength).toBeCloseTo(1.2, 6);
  });

  it('ends an inversion at a real cooling layer, so a lower inversion is not swallowed by a stronger one above', () => {
    // +0.6 °C inversion, 280 m cooling at 3 °C/km (each 40 m step within the dip tolerance), then +1.44 °C.
    const temps = [0, 0.6, 0.48, 0.36, 0.24, 0.12, 0.0, -0.12, -0.24, 0.6, 1.2];
    const s = computeStats(temps.map((t, i) => level(1010 + 40 * i, t)));
    expect(s.inversions.map((i) => i.strength)).toEqual([expect.closeTo(0.6, 6), expect.closeTo(1.44, 6)]);
    // The layer list shows exactly the same inversions.
    const invLayers = s.layers.filter((l) => l.stability === 'inversion');
    expect(invLayers.map((l) => [l.bottomAltitude, l.topAltitude])).toEqual(
      s.inversions.map((i) => [i.baseAltitude, i.topAltitude]),
    );
  });

  it('still merges an isothermal stretch or a single noise dip into one inversion', () => {
    const iso = computeStats([0, 0.6, 0.6, 0.6, 0.6, 1.2].map((t, i) => level(1010 + 40 * i, t)));
    expect(iso.inversions).toHaveLength(1);
    expect(iso.inversions[0]!.strength).toBeCloseTo(1.2, 6);
    const dip = computeStats([0, 0.4, 0.3, 0.7, 1.0].map((t, i) => level(1010 + 40 * i, t)));
    expect(dip.inversions).toHaveLength(1);
    expect(dip.inversions[0]!.strength).toBeCloseTo(1.0, 6);
  });

  it('does not resolve layers thinner than the data supports', () => {
    // Stable 4 °C/km with ±0.1 °C wiggles: a single 40 m bin pair would read anywhere from -1 to +9 °C/km.
    const s = computeStats(profile(1600, (z) => 5 - 0.004 * (z - 1000) + (Math.round(z / 40) % 2 ? 0.1 : -0.1)));
    for (const l of s.layers) {
      if (l.stability !== 'inversion') expect(l.topAltitude - l.bottomAltitude).toBeGreaterThanOrEqual(100);
      if (l.stability === 'isothermal') expect(Math.abs(l.lapseRate)).toBeLessThan(3);
    }
    expect(s.layers.every((l) => l.stability === 'stable')).toBe(true);
  });

  it('raises thresholds for whole-degree temperatures', () => {
    // A 1 °C step is one quantum (noise), 2 °C is an inversion; layers are ≥ 1000 m, so 400 m is one layer.
    const temps = [5, 5, 6, 6, 5, 5, 4, 4, 6, 6, 5];
    const coarse = computeStats(temps.map((t, i) => level(1010 + 40 * i, t)), { temperatureResolution: 1 });
    expect(coarse.inversions.map((i) => i.strength)).toEqual([2]);
    expect(coarse.layers.filter((l) => l.stability !== 'inversion')).toHaveLength(2);
    const fine = computeStats(temps.map((t, i) => level(1010 + 40 * i, t)));
    expect(fine.inversions).toHaveLength(2);
  });

  it('ignores warming below the noise threshold', () => {
    const s = computeStats(profile(1300, (z) => 1 + 0.0005 * (z - 1000)));
    expect(s.inversions).toEqual([]);
    expect(s.layers.every((l) => l.stability === 'isothermal')).toBe(true);
  });

  it('interpolates freezing levels and the LCL', () => {
    const s = computeStats(profile(1500, (z) => 2 - 0.008 * (z - 1000)));
    expect(s.freezingLevels).toHaveLength(1);
    // T = 0 at 1250 m pressure altitude; display altitudes are PA − 20 m.
    expect(s.freezingLevels[0]!).toBeGreaterThan(1225);
    expect(s.freezingLevels[0]!).toBeLessThan(1237);
    const bottom = level(1010, 2 - 0.008 * 10);
    const ref = lcl(bottom.pressure, bottom.temperature, bottom.dewpoint!);
    expect(s.lcl!.pressure).toBeCloseTo(ref.pressure, 6);
    expect(s.lcl!.temperature).toBeCloseTo(ref.temperature, 6);
    // Above the data: the top level's altitude plus the parcel's own hypsometric
    // thickness (the Parcel panel's mapping), not ISA thickness.
    const top = level(1490, 2 - 0.008 * 490);
    expect(ref.pressure).toBeLessThan(top.pressure);
    const thickness = dryParcelThickness(bottom.pressure, bottom.temperature, bottom.dewpoint!, top.pressure, ref.pressure);
    expect(s.lcl!.altitude).toBeCloseTo(top.altitude + thickness, 6);
    expect(s.lcl!.altitude).toBeCloseTo(altitudeAtPressure(profile(1500, (z) => 2 - 0.008 * (z - 1000)), ref.pressure, {
      pressure: bottom.pressure,
      temperature: bottom.temperature,
      dewpoint: bottom.dewpoint!,
    })!.altitude, 6);
    // The sub-zero parcel column is denser than ISA (≈ 7 °C there), so ISA thickness would put it higher.
    expect(s.lcl!.altitude).toBeLessThan(isaAltitude(ref.pressure) - 20);
  });

  it('maps an LCL inside the data onto the measured levels', () => {
    const levels: SoundingLevel[] = [];
    for (let pa = 1010; pa <= 1500; pa += 40) levels.push(level(pa, 2 - 0.008 * (pa - 1000), 2 - 0.008 * (pa - 1000) - 1));
    const s = computeStats(levels);
    const ref = lcl(levels[0]!.pressure, levels[0]!.temperature, levels[0]!.dewpoint!);
    expect(ref.pressure).toBeGreaterThan(levels[levels.length - 1]!.pressure);
    // Display altitudes are PA − 20 m, and ln-p interpolation of PA is near exact over 40 m.
    expect(Math.abs(s.lcl!.altitude - (isaAltitude(ref.pressure) - 20))).toBeLessThan(0.5);
  });

  it('counts a bin at exactly 0 °C as a crossing only where the sign changes', () => {
    const at = (temps: number[]): number[] => computeStats(temps.map((t, i) => level(1010 + 40 * i, t))).freezingLevels;
    const mid = computeStats([level(1010, -1), level(1050, 0), level(1090, 1)]).layers[0]!.bottomAltitude + 40;
    expect(at([-1, 0, -1])).toEqual([]); // touches from below
    expect(at([1, 0, 1])).toEqual([]); // touches from above
    expect(at([-0.5, 0, 0.5])).toHaveLength(1);
    expect(at([-0.5, 0, 0.5])[0]!).toBeCloseTo(mid, -1);
    expect(at([0.5, 0, 0, -0.5])).toHaveLength(1);
    expect(at([-1, 0, 1, 0, -1])).toHaveLength(2);
  });

  it('uses included levels only and copes with nothing included', () => {
    const levels = profile(1400, (z) => 5 - 0.006 * (z - 1000));
    const withJunk = [...levels, level(1200, 40, null, false)];
    expect(computeStats(withJunk).inversions).toEqual([]);
    expect(computeStats(withJunk).levelCount).toBe(levels.length);
    const none = computeStats(levels.map((l) => ({ ...l, included: false })));
    expect(none.levelCount).toBe(0);
    expect(none.layers).toEqual([]);
    expect(none.meanLapseRate).toBeNull();
    expect(none.lcl).toBeNull();
    expect(none.triggerTemperature).toBeNull();
  });

  it('bins several passes through the same altitude with medians', () => {
    const levels = [level(1010, 1), level(1015, 1.2), level(1020, 5), level(1050, 0.6), level(1060, 0.8)];
    const s = computeStats(levels);
    expect(s.layers).toHaveLength(1); // two bins: [1000,1040) and [1040,1080)
    expect(s.levelCount).toBe(5);
  });
});

describe('classifyLayer', () => {
  it('only claims inversions and superadiabatic layers beyond sensor noise', () => {
    expect(classifyLayer(-4, 0.2, 50, 870, 0)).toBe('isothermal'); // +0.2 °C is noise
    expect(classifyLayer(-6, 0.3, 50, 870, 0)).toBe('inversion');
    expect(classifyLayer(0.5, -0.025, 50, 870, 0)).toBe('isothermal');
    expect(classifyLayer(4, -0.2, 50, 870, 0)).toBe('stable');
    expect(classifyLayer(8, -0.4, 50, 870, 0)).toBe('conditional');
    expect(classifyLayer(9.8, -0.49, 50, 870, 0)).toBe('unstable');
    expect(classifyLayer(15, -0.75, 50, 870, 0)).toBe('unstable'); // within noise of Γd for a 50 m layer
    expect(classifyLayer(17, -0.85, 50, 870, 0)).toBe('superadiabatic');
    expect(classifyLayer(12, -3.6, 300, 870, 0)).toBe('superadiabatic'); // thick layer: tighter margin
  });
});

describe('winds', () => {
  it('bins airborne wind estimates by 100 m with a circular mean, skipping the estimator warm-up', () => {
    const fixes: FixSpec[] = [];
    // 30 s on launch without an estimate.
    for (let t = 0; t < 30; t++) fixes.push({ t, pa: 1520, gsp: 0, north: 0 });
    // Glide 1520 → 1220 m at 1.5 m/s. The estimate appears at 50 s and converges from ~0 for 30 s (dropped);
    // then 350°/10° alternating at 18 km/h above 1400 m, 90° at 36 km/h below.
    for (let t = 30; t < 230; t++) {
      const pa = 1520 - 1.5 * (t - 30);
      const aloft = pa >= 1400 ? { wdi: t % 2 ? 350 : 10, wsp: 18 } : { wdi: 90, wsp: 36 };
      const est = t < 50 ? {} : t < 80 ? { wdi: 0, wsp: 2 } : aloft;
      fixes.push({ t, pa: Math.round(pa), gsp: 35, north: (t - 30) * 10, ...est });
    }
    // On the landing field with a bogus estimate that must be ignored.
    for (let t = 230; t < 270; t++) fixes.push({ t, pa: 1220, gsp: 0, wdi: 270, wsp: 50, north: 2000 });
    const s = buildSounding(makeIgc(fixes, [{ t: 100, oat: 0, hum: 50 }]));
    expect(s.winds.length).toBe(3);
    const [low, mid, top] = s.winds;
    // The 1400-1500 m bin also holds the warm-up fixes (1490-1445 m): skipped, or the speed would be lower.
    expect(top!.direction < 1 || top!.direction > 359).toBe(true);
    expect(top!.speed).toBeCloseTo(5, 6);
    for (const w of [low!, mid!]) {
      expect(w.direction).toBeCloseTo(90, 6);
      expect(w.speed).toBeCloseTo(10, 6);
      expect(w.count).toBeGreaterThanOrEqual(10);
    }
    expect(top!.altitude - mid!.altitude).toBeCloseTo(100, 6);
    expect(s.winds.every((w) => w.direction !== 270)).toBe(true);
  });

  it('restarts the warm-up when the estimate drops out', () => {
    const fixes: FixSpec[] = [];
    for (let t = 0; t < 300; t++) {
      // Valid from 0 s, lost at 150 s, back at 152 s at a new value: the first 30 s after that are skipped.
      const steady = { wdi: 180, wsp: 18 };
      const est = t < 150 ? steady : t < 152 ? {} : t < 182 ? { wdi: 0, wsp: 3 } : steady;
      fixes.push({ t, pa: Math.round(1800 - t), gsp: 35, north: t * 10, ...est });
    }
    const s = buildSounding(makeIgc(fixes, [{ t: 100, oat: 0, hum: 50 }]));
    expect(s.winds.length).toBeGreaterThan(0);
    expect(s.winds.every((w) => Math.abs(w.direction - 180) < 1e-6 && Math.abs(w.speed - 5) < 1e-6)).toBe(true);
  });
});

describe('buildSounding', () => {
  it('builds sane soundings from all four sample flights with the default options', () => {
    expect(sampleFiles).toHaveLength(4);
    for (const f of sampleFiles) {
      const igc = loadSample(f);
      const s = buildSounding(igc);
      expect(s.id).toBe(f);
      expect(s.fileName).toBe(f);
      expect(s.logger).toBe('leaf');
      expect(s.rhSensorTemperatureOffset).toBe(3);
      expect(s.timezoneOffsetHours).toBe(-7);
      expect(s.label).toMatch(/^\d\d:\d\d · 2026-12-03-XLV-000-0\d$/);
      expect(s.levels).toHaveLength(igc.kRecords.length);
      const inc = s.levels.filter((l) => l.included);
      expect(inc.length).toBeGreaterThanOrEqual(8);
      for (const l of inc) {
        expect(l.pressure).toBeGreaterThan(830);
        expect(l.pressure).toBeLessThan(910);
        expect(l.temperature).toBeGreaterThan(-5);
        expect(l.temperature).toBeLessThan(10);
        expect(l.dewpoint!).toBeLessThan(l.temperature + 0.5);
        expect(l.mixingRatio!).toBeGreaterThan(2);
        expect(l.mixingRatio!).toBeLessThan(5);
        expect(l.elapsed).toBeGreaterThanOrEqual(DEFAULT_SOUNDING_OPTIONS.trimStartSeconds);
      }
      expect(s.track.length).toBe(igc.fixes.length);
      expect(s.winds.length).toBeGreaterThan(0);
      for (const w of s.winds) {
        expect(w.direction).toBeGreaterThanOrEqual(0);
        expect(w.direction).toBeLessThan(360);
        expect(w.speed).toBeLessThan(5);
      }
      const st = s.stats;
      expect(st.levelCount).toBe(inc.length);
      expect(st.meanLapseRate).not.toBeNull();
      expect(Math.abs(st.meanLapseRate!)).toBeLessThan(15);
      expect(st.layers.every((l) => l.lapseRate < 15)).toBe(true);
      expect(st.lcl!.altitude).toBeGreaterThan(1000);
      expect(st.lcl!.altitude).toBeLessThan(2000);
      expect(st.triggerTemperature!.temperature).toBeGreaterThan(0);
      expect(st.triggerTemperature!.temperature).toBeLessThan(10);
      expect(st.durationSeconds).toBeGreaterThan(200);
      expect(st.durationSeconds).toBeLessThan(360);
      expect(s.warnings.some((w) => /did not record temperature/.test(w))).toBe(false);
    }
  });

  it('labels with local time from HFTZN, or UTC without it', () => {
    const s = buildSounding(loadSample('2026-12-03-XLV-000-01.igc'));
    expect(s.label).toBe('11:47 · 2026-12-03-XLV-000-01');
    const igc = makeIgc(track(1000, [{ secs: 30, gsp: 35, vs: -1 }]), [], { fileName: 'dir/x.IGC' });
    expect(buildSounding(igc).label).toBe('18:00 UTC · x');
  });

  it('shows the valley inversion of the morning flight with an open top', () => {
    const s = buildSounding(loadSample('2026-12-03-XLV-000-01.igc'));
    expect(s.stats.inversions.some((i) => i.openTop && i.strength > 1.5)).toBe(true);
  });

  it('judges heat soak on the samples the profile uses, so a longer trim clears the warning', () => {
    const soaked = (f: string, trim: number): boolean =>
      buildSounding(loadSample(f), { trimStartSeconds: trim }).warnings.some((w) => /heat soak/.test(w));
    // Flight 1 cools 1.3 °C in its first 22 s while descending 33 m; the default 60 s trim removes that.
    expect(soaked('2026-12-03-XLV-000-01.igc', 0)).toBe(true);
    expect(soaked('2026-12-03-XLV-000-01.igc', 60)).toBe(false);
    // Flight 2 still drops 1 °C in 20 s (36 m of descent) just after the default trim, but not after 120 s.
    expect(soaked('2026-12-03-XLV-000-02.igc', 60)).toBe(true);
    expect(soaked('2026-12-03-XLV-000-02.igc', 120)).toBe(false);
    for (const f of sampleFiles) expect(soaked(f, 180), f).toBe(false);
  });

  it('falls back to GNSS altitude when pressure altitude is the IGC "not recorded" filler 00000', () => {
    const flight = track(1500, [
      { secs: 60, gsp: 0, vs: 0 },
      { secs: 300, gsp: 35, vs: -1.5 },
      { secs: 60, gsp: 0, vs: 0 },
    ]);
    const igc = parseIgc(igcText(flight, kEvery20(420, (t) => 1 + 0.002 * t), { zeroPa: true }), 'no-baro.igc');
    expect(igc.fixes.every((f) => f.pressureAltitude === null)).toBe(true);
    const s = buildSounding(igc);
    expect((s.takeoffTime! - BASE) / 1000).toBeLessThanOrEqual(62);
    // Touchdown at 360 s; the ±10 m GNSS ground band (vs ±3 m for pressure altitude) moves it a few seconds earlier.
    expect((s.landingTime! - BASE) / 1000).toBeGreaterThanOrEqual(350);
    const inc = s.levels.filter((l) => l.included);
    expect(inc.length).toBeGreaterThanOrEqual(8);
    // Pressures follow the GNSS altitude (pa − 15 m), not 1013.25 hPa.
    for (const l of inc) expect(l.pressureAltitude).toBeGreaterThan(1000);
    expect(inc.some((l) => l.phase === 'descent')).toBe(true);
    expect(s.warnings.some((w) => /pressures are estimated from GNSS altitude/.test(w))).toBe(true);
    expect(s.warnings.some((w) => /No temperature levels remain/.test(w))).toBe(false);
  });

  it('reads OAT logged in the B records (LXNAV) when there are no K records', () => {
    const flight = track(1500, [
      { secs: 60, gsp: 0, vs: 0 },
      { secs: 300, gsp: 35, vs: -1.5 },
      { secs: 60, gsp: 0, vs: 0 },
    ]).map((f) => ({ ...f, oat: Math.round(1 - 0.0065 * ((f.pa ?? 0) - 1500)) }));
    const igc = parseIgc(igcText(flight, [], { iCodes: ['GSP', 'OAT'], kRecords: false }), 'lx.igc');
    const s = buildSounding(igc);
    expect(s.levels).toHaveLength(igc.fixes.length);
    expect(s.levels.filter((l) => l.included).length).toBeGreaterThan(200);
    expect(s.warnings.some((w) => /did not record temperature/.test(w))).toBe(false);
    expect(s.warnings.some((w) => /B records .*whole °C/.test(w))).toBe(true);
    expect(s.warnings.some((w) => /No humidity/.test(w))).toBe(true);
    // 450 m of whole-degree data is too shallow for more than one layer.
    expect(s.stats.layers).toHaveLength(1);
  });

  it('warns when the logger recorded no temperature', () => {
    const text = readFileSync(join(SAMPLE_DIR, '2026-12-03-XLV-000-01.igc'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('K') && !l.startsWith('J'))
      .join('\n');
    const s = buildSounding(parseIgc(text, 'no-temp.igc'));
    expect(s.levels).toEqual([]);
    expect(s.warnings.some((w) => /did not record temperature/.test(w))).toBe(true);
    expect(s.stats.levelCount).toBe(0);
    expect(s.takeoffTime).not.toBeNull();
  });

  it('decimates the track to at most 2000 points', () => {
    const s = buildSounding(makeIgc(track(3000, [{ secs: 5000, gsp: 35, vs: -0.3 }])));
    expect(s.track.length).toBeLessThanOrEqual(2000);
    expect(s.track.length).toBeGreaterThan(1500);
    expect(s.track[0]!.time).toBe(BASE);
  });
});
