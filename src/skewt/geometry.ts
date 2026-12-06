// Pure skew-T log-P geometry: the coordinate transform, the automatic "fit"
// and "context" views and the grid-density helpers. No DOM access, so everything here is
// unit-tested in test/skewt-geometry.test.ts.
//
// Coordinates (plot-area pixels, SVG orientation, y grows downward):
//   λ(p) = ln(pMax / p)                      0 at the bottom edge, grows upward
//   x(T, p) = sx · (T − tMin + skew · λ(p))  sx = width / (tMax − tMin)
//   y(p)    = height − sy · λ(p)             sy = height / ln(pMax / pMin)
// so the bottom edge reads true temperatures and isotherms lean to the right
// with height by `skew` °C per unit of ln p.

import type { SkewTSeries, SkewTView } from '../types';

export interface SkewTTransform {
  x(tC: number, p: number): number;
  y(p: number): number;
  invert(px: number, py: number): { t: number; p: number };
  width: number;
  height: number;
}

export function createTransform(view: SkewTView, skew: number, width: number, height: number): SkewTTransform {
  const lnSpan = Math.log(view.pMax / view.pMin);
  const sx = width / (view.tMax - view.tMin);
  const sy = height / lnSpan;
  const lam = (p: number): number => Math.log(view.pMax / p);
  return {
    x: (tC, p) => sx * (tC - view.tMin + skew * lam(p)),
    y: (p) => height - sy * lam(p),
    invert: (px, py) => {
      const l = sy > 0 ? (height - py) / sy : 0;
      return { p: view.pMax * Math.exp(-l), t: (sx > 0 ? px / sx : 0) + view.tMin - skew * l };
    },
    width,
    height,
  };
}

/** Temperature (°C) of the bottom-edge isotherm that passes through (t, p): the
 * x coordinate in degrees. Constant along an isotherm, increasing to the right. */
export function skewedTemperature(tC: number, p: number, pMax: number, skew: number): number {
  return tC + skew * Math.log(pMax / p);
}

/** `n` (≥ 2) pressures from p0 to p1 inclusive, evenly spaced in ln p. */
export function logSpaced(p0: number, p1: number, n: number): number[] {
  const count = Math.max(2, Math.round(n));
  const a = Math.log(p0);
  const b = Math.log(p1);
  return Array.from({ length: count }, (_, i) => Math.exp(a + ((b - a) * i) / (count - 1)));
}

/** Multiples of `step` within [lo, hi] (inclusive, tolerant of float noise), ascending. */
export function stepTicks(lo: number, hi: number, step: number): number[] {
  if (!(step > 0) || !Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) return [];
  const eps = step * 1e-9;
  const first = Math.ceil((lo - eps) / step);
  const last = Math.floor((hi + eps) / step);
  const out: number[] = [];
  for (let k = first; k <= last && out.length < 10_000; k++) out.push(Math.round(k * step * 1e9) / 1e9);
  return out;
}

/**
 * Smallest candidate step ≥ `minStep` whose on-screen spacing (`pxForStep`)
 * reaches `minPx`; the largest candidate when none does. Used to thin grid
 * lines and labels so they never crowd closer than ~12 px.
 */
export function chooseStep(
  candidates: readonly number[],
  minStep: number,
  pxForStep: (step: number) => number,
  minPx: number,
): number {
  const usable = candidates.filter((c) => c >= minStep - 1e-12).sort((a, b) => a - b);
  if (usable.length === 0) return minStep;
  for (const c of usable) if (pxForStep(c) >= minPx) return c;
  return usable[usable.length - 1]!;
}

/** Perpendicular distance between parallel-ish lines that are `horizontalPx`
 * apart along x and have screen slope `dxPerDy` (0 = vertical). */
export function perpendicularSpacing(horizontalPx: number, dxPerDy: number): number {
  return Math.abs(horizontalPx) / Math.sqrt(1 + dxPerDy * dxPerDy);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/** Context view: the lower troposphere, for judging the flight against a "normal" chart. */
export const CONTEXT_VIEW: SkewTView = { pMax: 1050, pMin: 500, tMin: -30, tMax: 30 };

/** View returned by the fit when there is nothing to fit. */
export const DEFAULT_FIT_VIEW: SkewTView = { pMax: 1000, pMin: 850, tMin: -10, tMax: 20 };

/** hPa added beyond the data at top and bottom before rounding. */
export const FIT_PRESSURE_PAD = 10;
/** Pressure bounds are rounded outward to multiples of this (hPa). */
export const FIT_PRESSURE_ROUND = 10;
/** Smallest pressure span of a fitted view (hPa). */
export const FIT_MIN_PRESSURE_SPAN = 60;
/** °C added left of the coldest and right of the warmest point, along the skewed axis.
 * Kept small: every extra degree of span squeezes the angle between isotherms and
 * adiabats, which is what makes stable and unstable layers look different. */
export const FIT_TEMPERATURE_PAD = 2;
/** Smallest temperature span of a fitted view (°C). */
export const FIT_MIN_TEMPERATURE_SPAN = 8;

export interface FitPoint {
  t: number; // °C
  p: number; // hPa
}

/** Points a fitted view must contain: every included level of every visible
 * series (plotted temperature, plus logged temperature and dewpoint when shown). */
export function collectFitPoints(series: readonly SkewTSeries[], showDewpoint = true, showRaw = true): FitPoint[] {
  const out: FitPoint[] = [];
  for (const s of series) {
    if (!s.visible) continue;
    for (const l of s.sounding.levels) {
      if (!l.included || !(l.pressure > 0)) continue;
      if (Number.isFinite(l.temperature)) out.push({ t: l.temperature, p: l.pressure });
      if (showRaw && Number.isFinite(l.rawTemperature)) out.push({ t: l.rawTemperature, p: l.pressure });
      if (showDewpoint && l.dewpoint !== null && Number.isFinite(l.dewpoint)) out.push({ t: l.dewpoint, p: l.pressure });
    }
  }
  return out;
}

/**
 * Smallest tidy view containing `points` once skewed:
 * - pressure: data range ± FIT_PRESSURE_PAD, rounded outward to FIT_PRESSURE_ROUND,
 *   widened alternately at bottom and top to at least FIT_MIN_PRESSURE_SPAN;
 * - temperature: measured along the skewed axis (so nothing is clipped at any
 *   height), ± FIT_TEMPERATURE_PAD, at least FIT_MIN_TEMPERATURE_SPAN and wide
 *   enough that isotherms are never flatter than 45° on screen for the given
 *   plot aspect (width / height); rounded outward to whole °C.
 */
export function fitViewToPoints(points: readonly FitPoint[], skew: number, aspect: number): SkewTView {
  const pts = points.filter((q) => Number.isFinite(q.t) && Number.isFinite(q.p) && q.p > 0);
  if (pts.length === 0) return { ...DEFAULT_FIT_VIEW };

  let lo = Infinity;
  let hi = -Infinity;
  for (const q of pts) {
    lo = Math.min(lo, q.p);
    hi = Math.max(hi, q.p);
  }
  const r = FIT_PRESSURE_ROUND;
  let pMax = Math.ceil((hi + FIT_PRESSURE_PAD) / r) * r;
  let pMin = Math.max(r, Math.floor((lo - FIT_PRESSURE_PAD) / r) * r);
  for (let bottom = true; pMax - pMin < FIT_MIN_PRESSURE_SPAN; bottom = !bottom) {
    if (bottom || pMin - r < r) pMax += r;
    else pMin -= r;
  }

  let uLo = Infinity;
  let uHi = -Infinity;
  for (const q of pts) {
    const u = skewedTemperature(q.t, q.p, pMax, skew);
    uLo = Math.min(uLo, u);
    uHi = Math.max(uHi, u);
  }
  uLo -= FIT_TEMPERATURE_PAD;
  uHi += FIT_TEMPERATURE_PAD;
  // tan(isotherm angle) = sy / (sx·skew) = span / (aspect · ln(pMax/pMin) · skew) ≥ 1.
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const minSpan = Math.max(FIT_MIN_TEMPERATURE_SPAN, a * Math.log(pMax / pMin) * Math.abs(skew));
  const span = uHi - uLo;
  if (span < minSpan) {
    const grow = (minSpan - span) / 2;
    uLo -= grow;
    uHi += grow;
  }
  return { pMax, pMin, tMin: Math.floor(uLo), tMax: Math.ceil(uHi) };
}

export function computeFitView(
  series: readonly SkewTSeries[],
  skew: number,
  aspect: number,
  showDewpoint = true,
  showRaw = true,
): SkewTView {
  return fitViewToPoints(collectFitPoints(series, showDewpoint, showRaw), skew, aspect);
}

/** The context view's temperature window moves and grows in steps of this many °C. */
export const CONTEXT_TEMPERATURE_STEP = 10;

/**
 * Context view for `points`: CONTEXT_VIEW's pressure range and 60 °C width,
 * shifted in CONTEXT_TEMPERATURE_STEP steps (and widened only if the data span
 * more than that) so every point inside the pressure range, padded by
 * FIT_TEMPERATURE_PAD along the skewed axis, stays on the chart. A warm summer
 * profile moves the window right instead of running off the edge.
 */
export function contextViewForPoints(points: readonly FitPoint[], skew: number): SkewTView {
  const { pMax, pMin } = CONTEXT_VIEW;
  let uLo = Infinity;
  let uHi = -Infinity;
  for (const q of points) {
    if (!Number.isFinite(q.t) || !(q.p >= pMin && q.p <= pMax)) continue;
    const u = skewedTemperature(q.t, q.p, pMax, skew);
    uLo = Math.min(uLo, u);
    uHi = Math.max(uHi, u);
  }
  if (!Number.isFinite(uLo) || !Number.isFinite(uHi)) return { ...CONTEXT_VIEW };
  uLo -= FIT_TEMPERATURE_PAD;
  uHi += FIT_TEMPERATURE_PAD;
  const step = CONTEXT_TEMPERATURE_STEP;
  let { tMin, tMax } = CONTEXT_VIEW;
  if (uHi > tMax) {
    const shift = Math.ceil((uHi - tMax) / step) * step;
    tMin += shift;
    tMax += shift;
  } else if (uLo < tMin) {
    const shift = Math.ceil((tMin - uLo) / step) * step;
    tMin -= shift;
    tMax -= shift;
  }
  tMin = Math.min(tMin, Math.floor(uLo / step) * step);
  tMax = Math.max(tMax, Math.ceil(uHi / step) * step);
  return { pMax, pMin, tMin, tMax };
}

/** Range of a quantity that is monotonic in temperature at fixed pressure and in
 * pressure at fixed skewed temperature (θ, θw, saturation mixing ratio) over the
 * view: its extremes lie at the four corners. */
export function cornerRange(
  view: SkewTView,
  skew: number,
  f: (tC: number, p: number) => number,
): { min: number; max: number } {
  const shift = skew * Math.log(view.pMax / view.pMin);
  const v = [
    f(view.tMin, view.pMax),
    f(view.tMax, view.pMax),
    f(view.tMin - shift, view.pMin),
    f(view.tMax - shift, view.pMin),
  ].filter(Number.isFinite);
  return { min: Math.min(...v), max: Math.max(...v) };
}

// ---------------------------------------------------------------------------
// Key placement
// ---------------------------------------------------------------------------

export type Corner = 'tl' | 'tr' | 'br' | 'bl';

/** Where a box goes on the plot: top-left position, the corner it is anchored
 * to (the nearest), and how many of the data points it covers. */
export interface BoxSpot {
  x: number;
  y: number;
  corner: Corner;
  covered: number;
}

/** Positions tried along each edge between the corners. */
const EDGE_STEPS = 8;

/**
 * The spot `inset` px inside the plot frame where a `boxW` × `boxH` box covers
 * the fewest `points` (plot pixels sampled along the drawn data). The corners
 * are tried first (top left, top right, bottom right, bottom left) and win
 * ties; then positions sliding along the four edges.
 */
export function findBoxSpot(
  points: ReadonlyArray<readonly [number, number]>,
  plotW: number,
  plotH: number,
  boxW: number,
  boxH: number,
  inset: number,
): BoxSpot {
  const xMax = Math.max(inset, plotW - inset - boxW);
  const yMax = Math.max(inset, plotH - inset - boxH);
  const candidates: Array<[number, number]> = [
    [inset, inset],
    [xMax, inset],
    [xMax, yMax],
    [inset, yMax],
  ];
  for (let k = 1; k < EDGE_STEPS; k++) {
    const x = inset + ((xMax - inset) * k) / EDGE_STEPS;
    const y = inset + ((yMax - inset) * k) / EDGE_STEPS;
    candidates.push([x, inset], [x, yMax], [inset, y], [xMax, y]);
  }
  let best: BoxSpot | null = null;
  for (const [x0, y0] of candidates) {
    let covered = 0;
    for (const [x, y] of points) if (x >= x0 && x <= x0 + boxW && y >= y0 && y <= y0 + boxH) covered++;
    if (best && covered >= best.covered) continue;
    const corner = `${y0 + boxH / 2 <= plotH / 2 ? 't' : 'b'}${x0 + boxW / 2 <= plotW / 2 ? 'l' : 'r'}` as Corner;
    best = { x: x0, y: y0, corner, covered };
    if (covered === 0) break;
  }
  return best!;
}
