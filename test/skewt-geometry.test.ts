import { describe, expect, it } from 'vitest';
import {
  CONTEXT_VIEW,
  DEFAULT_FIT_VIEW,
  FIT_MIN_PRESSURE_SPAN,
  FIT_TEMPERATURE_PAD,
  chooseStep,
  collectFitPoints,
  computeFitView,
  contextViewForPoints,
  cornerRange,
  createTransform,
  findBoxSpot,
  fitViewToPoints,
  logSpaced,
  perpendicularSpacing,
  skewedTemperature,
  stepTicks,
} from '../src/skewt/geometry';
import type { FitPoint } from '../src/skewt/geometry';
import { isaPressure, potentialTemperature } from '../src/thermo';
import type { SkewTSeries, SkewTView, Sounding, SoundingLevel } from '../src/types';

interface LevelSpec {
  p: number;
  t: number;
  raw?: number;
  td?: number | null;
  included?: boolean;
}

function level(spec: LevelSpec, i: number): SoundingLevel {
  const included = spec.included ?? true;
  return {
    time: 1_700_000_000_000 + i * 20_000,
    pressure: spec.p,
    altitude: 0,
    pressureAltitude: 0,
    temperature: spec.t,
    rawTemperature: spec.raw ?? spec.t,
    relativeHumidity: null,
    dewpoint: spec.td === undefined ? spec.t - 8 : spec.td,
    mixingRatio: null,
    potentialTemperature: potentialTemperature(spec.p, spec.t),
    elapsed: i * 20,
    phase: 'descent',
    verticalSpeed: -1.5,
    groundSpeed: null,
    included,
    excludeReason: included ? null : 'ground-after',
  };
}

function series(specs: LevelSpec[], visible = true, id = 'a.igc'): SkewTSeries {
  const sounding: Sounding = {
    id,
    label: id,
    fileName: id,
    logger: 'leaf',
    startTime: 0,
    endTime: 0,
    takeoffTime: null,
    landingTime: null,
    timezoneOffsetHours: null,
    rhSensorTemperatureOffset: 3,
    levels: specs.map(level),
    track: [],
    winds: [],
    stats: {
      levelCount: specs.length,
      minPressure: 0,
      maxPressure: 0,
      minAltitude: 0,
      maxAltitude: 0,
      durationSeconds: 0,
      meanLapseRate: null,
      layers: [],
      inversions: [],
      freezingLevels: [],
      lcl: null,
      triggerTemperature: null,
    },
    warnings: [],
  };
  return { sounding, color: '#000', visible };
}

/** A Leaf-like winter descent: 838 → 900 hPa, inversion aloft, dry air. */
const sample = series([
  { p: 838.3, t: -1.7, raw: -0.4, td: -9.0 },
  { p: 845, t: 0.4, td: -7.5 },
  { p: 852, t: 2.2, td: -6.1 },
  { p: 861, t: 1.1, td: -5.2 },
  { p: 874, t: 3.5, td: -4.4 },
  { p: 889, t: 5.6, td: -3.9 },
  { p: 900, t: 7.1, raw: 8.4, td: -3.3 },
  { p: 905, t: 14, td: 2, included: false }, // on the ground, warm: must be ignored
]);

function expectInside(view: SkewTView, skew: number, aspect: number, pts: Array<{ t: number; p: number }>): void {
  const W = 600 * aspect;
  const H = 600;
  const tr = createTransform(view, skew, W, H);
  for (const q of pts) {
    const x = tr.x(q.t, q.p);
    const y = tr.y(q.p);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x).toBeLessThanOrEqual(W);
    expect(y).toBeGreaterThanOrEqual(0);
    expect(y).toBeLessThanOrEqual(H);
  }
}

describe('createTransform', () => {
  const view: SkewTView = { pMax: 900, pMin: 830, tMin: -4, tMax: 8 };

  it('matches the research reference values', () => {
    const tr = createTransform(view, 40, 600, 600);
    expect(tr.x(0, 850)).toBeCloseTo(314.3168, 3);
    expect(tr.y(850)).toBeCloseTo(176.4426, 3);
    expect(tr.width).toBe(600);
    expect(tr.height).toBe(600);
  });

  it('maps the view edges to the plot edges', () => {
    const tr = createTransform(view, 40, 500, 400);
    expect(tr.y(view.pMax)).toBeCloseTo(400, 9);
    expect(tr.y(view.pMin)).toBeCloseTo(0, 9);
    expect(tr.x(view.tMin, view.pMax)).toBeCloseTo(0, 9);
    expect(tr.x(view.tMax, view.pMax)).toBeCloseTo(500, 9);
  });

  it.each([
    [0, 850, 40],
    [-3.2, 899, 40],
    [7.7, 831, 40],
    [12, 700, 0],
    [-25, 500, 80],
  ])('round-trips invert(x(%f, %f), y) with skew %f', (t, p, skew) => {
    const tr = createTransform({ pMax: 1050, pMin: 450, tMin: -30, tMax: 25 }, skew, 640, 480);
    const back = tr.invert(tr.x(t, p), tr.y(p));
    expect(back.t).toBeCloseTo(t, 9);
    expect(back.p).toBeCloseTo(p, 9);
  });

  it('round-trips pixels too', () => {
    const tr = createTransform(view, 40, 600, 600);
    const { t, p } = tr.invert(123, 456);
    expect(tr.x(t, p)).toBeCloseTo(123, 9);
    expect(tr.y(p)).toBeCloseTo(456, 9);
  });

  it('skews isotherms to the right with height, warmer to the right', () => {
    const tr = createTransform(view, 40, 600, 600);
    expect(tr.x(1, 870)).toBeGreaterThan(tr.x(0, 870));
    // Same temperature higher up (lower pressure) sits further right ...
    expect(tr.x(0, 840)).toBeGreaterThan(tr.x(0, 890));
    // ... and higher up is nearer the top of the SVG (smaller y).
    expect(tr.y(840)).toBeLessThan(tr.y(890));
    // Without skew the isotherms are vertical (emagram).
    const em = createTransform(view, 0, 600, 600);
    expect(em.x(0, 840)).toBeCloseTo(em.x(0, 890), 9);
  });

  it('skewedTemperature is constant along an isotherm and equals the bottom-edge temperature', () => {
    expect(skewedTemperature(0, 900, 900, 40)).toBe(0);
    const tr = createTransform(view, 40, 600, 600);
    const u = skewedTemperature(-2, 850, view.pMax, 40);
    expect(tr.x(u, view.pMax)).toBeCloseTo(tr.x(-2, 850), 9);
  });
});

describe('computeFitView', () => {
  it('pads and rounds pressure outward to 10 hPa', () => {
    const v = computeFitView([sample], 40, 1.2);
    expect(v.pMax % 10).toBe(0);
    expect(v.pMin % 10).toBe(0);
    expect(v.pMax).toBeGreaterThanOrEqual(900 + 10);
    expect(v.pMin).toBeLessThanOrEqual(838.3 - 10);
    expect(v.pMax).toBe(910);
    expect(v.pMin).toBe(820);
    expect(Number.isInteger(v.tMin) && Number.isInteger(v.tMax)).toBe(true);
  });

  it('keeps every included point (temperature, raw temperature, dewpoint) inside after skew', () => {
    for (const aspect of [0.6, 1, 1.6, 2.5]) {
      for (const skew of [0, 20, 40, 80]) {
        const v = computeFitView([sample], skew, aspect, true);
        const pts = collectFitPoints([sample], true);
        expect(pts.length).toBe(7 * 3);
        expectInside(v, skew, aspect, pts);
      }
    }
  });

  it('includes the dewpoint only when it is shown', () => {
    const withTd = computeFitView([sample], 40, 1, true);
    const withoutTd = computeFitView([sample], 40, 1, false);
    expect(withTd.tMin).toBeLessThan(withoutTd.tMin);
    // Coldest dewpoint (−9.0 at 838.3 hPa) is at least the pad inside the left edge.
    const u = skewedTemperature(-9, 838.3, withTd.pMax, 40);
    expect(u - withTd.tMin).toBeGreaterThanOrEqual(FIT_TEMPERATURE_PAD);
  });

  it('includes the logged temperature only when it is shown', () => {
    expect(collectFitPoints([sample], true, true)).toHaveLength(7 * 3);
    expect(collectFitPoints([sample], true, false)).toHaveLength(7 * 2);
    // The warmest point is the logged 8.4 °C at 900 hPa: hiding it narrows the view.
    const withRaw = computeFitView([sample], 40, 1, true, true);
    const withoutRaw = computeFitView([sample], 40, 1, true, false);
    expect(withoutRaw.tMax).toBeLessThan(withRaw.tMax);
    expectInside(withoutRaw, 40, 1, collectFitPoints([sample], true, false));
  });

  it('pads the warmest skewed temperature by FIT_TEMPERATURE_PAD', () => {
    const v = computeFitView([sample], 40, 1, true);
    const warm = Math.max(...collectFitPoints([sample], true).map((q) => skewedTemperature(q.t, q.p, v.pMax, 40)));
    expect(v.tMax - warm).toBeGreaterThanOrEqual(FIT_TEMPERATURE_PAD);
    expect(v.tMax - warm).toBeLessThan(FIT_TEMPERATURE_PAD + 1 + 1e-9);
  });

  it('ignores excluded levels and hidden series', () => {
    const v = computeFitView([sample], 40, 1);
    expect(v.pMax).toBeLessThan(920);
    const hidden = series([{ p: 600, t: -20 }], false, 'b.igc');
    expect(computeFitView([sample, hidden], 40, 1)).toEqual(v);
  });

  it('enforces a minimum pressure span', () => {
    const flat = series([
      { p: 951, t: 5 },
      { p: 953, t: 5.2 },
    ]);
    const v = computeFitView([flat], 40, 1);
    expect(v.pMax - v.pMin).toBeGreaterThanOrEqual(FIT_MIN_PRESSURE_SPAN);
    expect(v.pMax).toBeGreaterThanOrEqual(963);
    expect(v.pMin).toBeLessThanOrEqual(941);
    expectInside(v, 40, 1, collectFitPoints([flat]));
  });

  it('never lets isotherms be flatter than 45° on screen', () => {
    const narrow = series([
      { p: 900, t: 5, td: 4 },
      { p: 890, t: 4.5, td: 3.5 },
    ]);
    for (const aspect of [1, 2, 3]) {
      const v = computeFitView([narrow], 40, aspect);
      const W = 400 * aspect;
      const H = 400;
      const sx = W / (v.tMax - v.tMin);
      const sy = H / Math.log(v.pMax / v.pMin);
      expect(sy / (sx * 40)).toBeGreaterThanOrEqual(1 - 1e-9);
    }
  });

  it('spans several flights', () => {
    const other = series(
      [
        { p: 800, t: -5, td: -12 },
        { p: 860, t: 2, td: -6 },
      ],
      true,
      'b.igc',
    );
    const v = computeFitView([sample, other], 40, 1.3);
    expect(v.pMin).toBeLessThanOrEqual(790);
    expect(v.pMax).toBeGreaterThanOrEqual(910);
    expectInside(v, 40, 1.3, collectFitPoints([sample, other]));
  });

  it('returns a sensible default with nothing to fit', () => {
    expect(computeFitView([], 40, 1)).toEqual(DEFAULT_FIT_VIEW);
    expect(computeFitView([series([{ p: 900, t: 1, included: false }])], 40, 1)).toEqual(DEFAULT_FIT_VIEW);
    expect(DEFAULT_FIT_VIEW).toEqual({ pMax: 1000, pMin: 850, tMin: -10, tMax: 20 });
    expect(fitViewToPoints([{ t: NaN, p: 900 }], 40, 1)).toEqual(DEFAULT_FIT_VIEW);
  });

  it('survives a degenerate aspect', () => {
    const v = computeFitView([sample], 40, Number.NaN);
    expect(Number.isFinite(v.tMin) && Number.isFinite(v.tMax)).toBe(true);
    expect(v.tMax).toBeGreaterThan(v.tMin);
  });
});

describe('CONTEXT_VIEW', () => {
  it('covers roughly 1050–500 hPa and −30..+30 °C', () => {
    expect(CONTEXT_VIEW.pMax).toBe(1050);
    expect(CONTEXT_VIEW.pMin).toBe(500);
    expect(CONTEXT_VIEW.tMin).toBeLessThanOrEqual(-25);
    expect(CONTEXT_VIEW.tMax).toBeGreaterThanOrEqual(25);
  });
});

describe('contextViewForPoints', () => {
  /** T and Td every 100 m from base to top, with a constant lapse rate (°C/km) and spread. */
  function profile(t0: number, base: number, top: number, lapse: number, spread: number): FitPoint[] {
    const out: FitPoint[] = [];
    for (let h = base; h <= top; h += 100) {
      const t = t0 - (lapse * (h - base)) / 1000;
      out.push({ t, p: isaPressure(h) }, { t: t - spread, p: isaPressure(h) });
    }
    return out;
  }

  it('keeps the standard window for the winter samples', () => {
    expect(contextViewForPoints(collectFitPoints([sample]), 40)).toEqual(CONTEXT_VIEW);
    expect(contextViewForPoints([], 40)).toEqual(CONTEXT_VIEW);
  });

  it('moves right for a warm summer profile instead of clipping it', () => {
    // The review case: 30 °C at 1000 m, 8 °C/km to 3500 m, Td = T − 15.
    const pts = profile(30, 1000, 3500, 8, 15);
    const v = contextViewForPoints(pts, 40);
    expect(v.pMax).toBe(CONTEXT_VIEW.pMax);
    expect(v.pMin).toBe(CONTEXT_VIEW.pMin);
    expect(v.tMax - v.tMin).toBe(CONTEXT_VIEW.tMax - CONTEXT_VIEW.tMin);
    expect(Math.abs(v.tMin % 10)).toBe(0);
    expect(v.tMax).toBeGreaterThan(CONTEXT_VIEW.tMax);
    expectInside(v, 40, 1, pts);
  });

  it('moves left for a very cold profile', () => {
    const pts = profile(-28, 500, 3000, 6, 4);
    const v = contextViewForPoints(pts, 40);
    expect(v.tMin).toBeLessThan(CONTEXT_VIEW.tMin);
    expect(v.tMax - v.tMin).toBe(60);
    expectInside(v, 40, 1, pts);
  });

  it('widens in 10 °C steps when the data span more than the window', () => {
    const pts = [...profile(38, 200, 1000, 9, 0), ...profile(-30, 4500, 5000, 6, 25)];
    const v = contextViewForPoints(pts, 40);
    expect(v.tMax - v.tMin).toBeGreaterThan(60);
    expect(Math.abs(v.tMin % 10)).toBe(0);
    expect(Math.abs(v.tMax % 10)).toBe(0);
    expectInside(v, 40, 1, pts);
  });

  it('ignores points outside the context pressure range', () => {
    expect(contextViewForPoints([{ t: 60, p: 400 }, { t: Number.NaN, p: 900 }], 40)).toEqual(CONTEXT_VIEW);
  });
});

describe('findBoxSpot', () => {
  it('prefers the top left when every corner is empty', () => {
    expect(findBoxSpot([], 600, 500, 150, 120, 6)).toEqual({ x: 6, y: 6, corner: 'tl', covered: 0 });
  });

  it('avoids the corners the data run through', () => {
    // A profile from bottom left to top right, as a skew-T usually looks.
    const diagonal: Array<[number, number]> = [];
    for (let i = 0; i <= 100; i++) diagonal.push([6 * i, 500 - 5 * i]);
    expect(findBoxSpot(diagonal, 600, 500, 150, 120, 6).corner).toBe('tl');
    const topLeftBusy: Array<[number, number]> = [...diagonal, [50, 50], [60, 60]];
    const spot = findBoxSpot(topLeftBusy, 600, 500, 150, 120, 6);
    expect(spot).toEqual({ x: 444, y: 374, corner: 'br', covered: 0 });
  });

  it('slides along an edge when every corner is taken', () => {
    const pts: Array<[number, number]> = [];
    // Data hugging all four corners; the middle of the top edge is free.
    const corners: Array<[number, number]> = [[60, 60], [540, 60], [540, 440], [60, 440]];
    for (const [cx, cy] of corners) {
      for (let k = -20; k <= 20; k += 5) pts.push([cx + k, cy + k]);
    }
    const spot = findBoxSpot(pts, 600, 500, 150, 120, 6);
    expect(spot.covered).toBe(0);
    expect(spot.x).toBeGreaterThan(80);
    expect(spot.x + 150).toBeLessThan(520);
  });

  it('reports what it covers when nothing is free', () => {
    const pts: Array<[number, number]> = [];
    for (let x = 0; x <= 600; x += 10) for (let y = 0; y <= 500; y += 10) pts.push([x, y]);
    expect(findBoxSpot(pts, 600, 500, 150, 120, 6).covered).toBeGreaterThan(0);
  });
});

describe('grid helpers', () => {
  it('logSpaced spans both ends evenly in ln p', () => {
    const ps = logSpaced(1000, 500, 5);
    expect(ps).toHaveLength(5);
    expect(ps[0]).toBeCloseTo(1000, 9);
    expect(ps[4]).toBeCloseTo(500, 9);
    const r = ps.slice(1).map((p, i) => Math.log(ps[i]! / p));
    for (const x of r) expect(x).toBeCloseTo(Math.log(2) / 4, 9);
    expect(logSpaced(900, 800, 1)).toHaveLength(2);
  });

  it('stepTicks returns clean multiples inside the range', () => {
    expect(stepTicks(822, 905, 10)).toEqual([830, 840, 850, 860, 870, 880, 890, 900]);
    expect(stepTicks(-2.5, 2.5, 0.5)).toEqual([-2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.5]);
    expect(stepTicks(0.1, 0.35, 0.1)).toEqual([0.1, 0.2, 0.3]);
    expect(stepTicks(5, 1, 1)).toEqual([]);
    expect(stepTicks(0, 1, 0)).toEqual([]);
  });

  it('chooseStep thins lines below the pixel threshold, honouring the minimum step', () => {
    const px = (s: number): number => s * 5; // 5 px per unit
    expect(chooseStep([1, 2, 5, 10], 1, px, 12)).toBe(5);
    expect(chooseStep([1, 2, 5, 10], 1, px, 4)).toBe(1);
    expect(chooseStep([1, 2, 5, 10], 10, px, 4)).toBe(10);
    expect(chooseStep([1, 2, 5, 10], 1, px, 1000)).toBe(10);
  });

  it('perpendicularSpacing shrinks with slant', () => {
    expect(perpendicularSpacing(10, 0)).toBe(10);
    expect(perpendicularSpacing(10, 1)).toBeCloseTo(10 / Math.SQRT2, 9);
    expect(perpendicularSpacing(-10, 1)).toBeCloseTo(10 / Math.SQRT2, 9);
  });

  it('cornerRange brackets θ over the view', () => {
    const view: SkewTView = { pMax: 1000, pMin: 800, tMin: 0, tMax: 10 };
    const r = cornerRange(view, 40, (t, p) => potentialTemperature(p, t));
    expect(r.min).toBeCloseTo(potentialTemperature(1000, 0), 9);
    const shift = 40 * Math.log(1000 / 800);
    expect(r.max).toBeCloseTo(potentialTemperature(800, 10 - shift), 9);
  });
});
