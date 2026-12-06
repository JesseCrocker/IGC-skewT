// Time-series companion chart for the skew-T: altitude (barogram) and
// temperature against seconds since takeoff, two stacked SVG panels sharing x.
//
// Its job is to make the sensor's behaviour visible: the logged OAT (hollow
// markers) heat-soaking down for the first minutes of a flight, the lag-corrected
// temperature (solid) and dewpoint (dashed) the skew-T plots, and the periods
// the sounding excludes (ground, start trim, phase filter), drawn faint and
// shaded. Flights overlay because x is relative to each flight's own takeoff.

import { extent, line, scaleLinear, select } from 'd3';
import type { ScaleLinear, Selection } from 'd3';
import { M_PER_FT } from '../thermo';
import type { ExcludeReason, SeriesTime, SkewTSeries, Sounding } from '../types';
import './timeseries.css';

export type AltitudeUnit = 'm' | 'ft';

export interface TimeSeriesOptions {
  altitudeUnit?: AltitudeUnit;
}

export interface TimeSeriesHover {
  seriesId: string;
  /** UTC ms of the hovered sample. */
  time: number;
  /** Every flight the tooltip lists at this point, the hovered one first. */
  hits: SeriesTime[];
}

/** A time span in seconds relative to a flight's origin (takeoff, else log start). */
export interface Span {
  start: number;
  end: number;
}

export interface ElapsedInterval extends Span {
  reason: ExcludeReason;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** UTC ms that x = 0 refers to for a flight: takeoff, or the first fix when takeoff is unknown. */
export function seriesOrigin(s: Pick<Sounding, 'takeoffTime' | 'startTime'>): number {
  return s.takeoffTime ?? s.startTime;
}

type IntervalSource = Pick<Sounding, 'levels' | 'track' | 'takeoffTime' | 'landingTime' | 'startTime' | 'endTime'>;

/**
 * Runs of excluded levels as spans of seconds since the flight origin.
 *
 * Consecutive excluded levels with the same reason form one span. A span edge
 * between two levels sits at their midpoint, except where takeoff or landing
 * falls between them and the edge is a ground/trim transition: then the edge is
 * the takeoff/landing time itself. Ground runs at either end of the log extend
 * to the log's first/last fix; other runs at the ends extend half a sample gap.
 */
export function excludedIntervals(s: IntervalSource): ElapsedInterval[] {
  const levels = s.levels;
  const n = levels.length;
  const first = levels[0];
  const last = levels[n - 1];
  if (!first || !last) return [];

  const origin = seriesOrigin(s);
  const tStart = Math.min(s.startTime, s.track[0]?.time ?? Infinity, first.time);
  const tEnd = Math.max(s.endTime, s.track[s.track.length - 1]?.time ?? -Infinity, last.time);
  const reasonAt = (i: number): ExcludeReason | null => {
    const l = levels[i]!;
    return l.included ? null : (l.excludeReason ?? 'invalid');
  };
  const between = (t: number | null, a: number, b: number): t is number => t !== null && t >= a && t <= b;

  // Edge between level i-1 and level i.
  const boundary = (i: number): number => {
    const a = levels[i - 1]!.time;
    const b = levels[i]!.time;
    const ra = reasonAt(i - 1);
    const rb = reasonAt(i);
    if (between(s.takeoffTime, a, b) && (ra === 'ground-before' || rb === 'ground-before' || rb === 'trim-start')) {
      return s.takeoffTime;
    }
    if (between(s.landingTime, a, b) && (ra === 'ground-after' || rb === 'ground-after')) return s.landingTime;
    return (a + b) / 2;
  };
  const firstGap = n > 1 ? levels[1]!.time - first.time : 0;
  const lastGap = n > 1 ? last.time - levels[n - 2]!.time : 0;
  const startEdge = (r: ExcludeReason): number => {
    if (r === 'ground-before') return tStart;
    if (r === 'trim-start' && between(s.takeoffTime, tStart, first.time)) return s.takeoffTime;
    return Math.max(tStart, first.time - firstGap / 2);
  };
  const endEdge = (r: ExcludeReason): number =>
    r === 'ground-after' ? tEnd : Math.min(tEnd, last.time + lastGap / 2);

  const out: ElapsedInterval[] = [];
  for (let i = 0; i < n; ) {
    const r = reasonAt(i);
    if (r === null) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && reasonAt(j + 1) === r) j++;
    const start = i === 0 ? startEdge(r) : boundary(i);
    const end = j === n - 1 ? endEdge(r) : boundary(j + 1);
    if (end > start) out.push({ start: (start - origin) / 1000, end: (end - origin) / 1000, reason: r });
    i = j + 1;
  }
  return out;
}

/** The parts of [lo, hi] not covered by any of `spans` (which may overlap or be unsorted). */
export function complementSpans(spans: readonly Span[], lo: number, hi: number): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  let cursor = lo;
  for (const s of sorted) {
    if (s.end <= cursor) continue;
    if (s.start >= hi) break;
    if (s.start > cursor) out.push({ start: cursor, end: s.start });
    cursor = Math.max(cursor, s.end);
    if (cursor >= hi) break;
  }
  if (cursor < hi) out.push({ start: cursor, end: hi });
  return out;
}

/** Index of the value nearest to x in an ascending array; -1 when empty. Ties go to the earlier index. */
export function nearestIndex(sorted: readonly number[], x: number): number {
  const n = sorted.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  // lo is the first index with sorted[lo] >= x (or n-1).
  if (lo > 0 && Math.abs(x - sorted[lo - 1]!) <= Math.abs(sorted[lo]! - x)) return lo - 1;
  return lo;
}

/** Linear interpolation of ys at x over ascending xs; null outside [xs[0], xs[n-1]]. */
export function interpolateSorted(xs: readonly number[], ys: readonly number[], x: number): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n === 0 || x < xs[0]! || x > xs[n - 1]!) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= x) lo = mid;
    else hi = mid;
  }
  const x0 = xs[lo]!;
  const x1 = xs[hi]!;
  if (x1 === x0) return ys[lo]!;
  return ys[lo]! + ((ys[hi]! - ys[lo]!) * (x - x0)) / (x1 - x0);
}

const TICK_STEPS_S = [5, 10, 15, 20, 30, 60, 120, 180, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200];

/** Smallest "clock-friendly" tick step (s) giving at most `maxTicks` intervals across `spanSeconds`. */
export function elapsedTickStep(spanSeconds: number, maxTicks: number): number {
  const target = Math.max(1, maxTicks);
  for (const step of TICK_STEPS_S) if (spanSeconds / step <= target) return step;
  return TICK_STEPS_S[TICK_STEPS_S.length - 1]!;
}

/** Multiples of `step` within [lo, hi]. */
export function elapsedTicks(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  if (!(step > 0) || !(hi >= lo)) return out;
  for (let k = Math.ceil(lo / step); k * step <= hi; k++) out.push(k * step === 0 ? 0 : k * step);
  return out;
}

export type ElapsedStyle = 'm:ss' | 'h:mm';

const MINUS = '−';
const pad2 = (v: number): string => String(v).padStart(2, '0');

/**
 * Format seconds as a clock duration with a typographic minus: "m:ss" ("2:05",
 * "−0:30"; becomes "h:mm:ss" from one hour) or "h:mm" ("1:05"). `plus` adds "+"
 * to positive values.
 */
export function formatElapsed(seconds: number, style: ElapsedStyle = 'm:ss', plus = false): string {
  const unit = style === 'h:mm' ? 60 : 1;
  const total = Math.round(Math.abs(seconds) / unit);
  const sign = total === 0 ? '' : seconds < 0 ? MINUS : plus ? '+' : '';
  if (style === 'h:mm') return `${sign}${Math.floor(total / 60)}:${pad2(total % 60)}`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${sign}${h}:${pad2(m)}:${pad2(s)}` : `${sign}${m}:${pad2(s)}`;
}

// ---------------------------------------------------------------------------
// Chart
// ---------------------------------------------------------------------------

const DEFAULT_HEIGHT = 240;
const MIN_WIDTH = 200;
const MIN_HEIGHT = 150;
const MIN_MARGIN_LEFT = 30;
const MARGIN_RIGHT = 12;
const ROW = 16; // header / middle text rows
const AXIS_ROW = 20;
const LANE_H = 3;
const LANE_GAP = 2;
const FONT_PX = 10;
/** Samples within this many seconds of the cursor are shown for the other flights. */
const MIN_SNAP_SECONDS = 30;

const REASON_LABEL: Record<ExcludeReason, string> = {
  'ground-before': 'ground',
  'ground-after': 'ground',
  'trim-start': 'trim',
  'phase-filter': 'phase filter',
  invalid: 'invalid',
};

/** One hoverable sample: a K-record level, or a track point when the log has no temperature. */
interface SnapPoint {
  x: number; // s since origin
  time: number; // UTC ms
  alt: number | null; // m, on the barogram
  t: number | null; // °C, plotted (lag-corrected) temperature
  raw: number | null; // °C, as logged
  td: number | null; // °C
  included: boolean;
}

interface Prepared {
  index: number;
  id: string;
  color: string;
  label: string;
  tz: number | null;
  origin: number;
  hasTakeoff: boolean;
  track: Array<{ x: number; alt: number }>;
  points: SnapPoint[];
  pointX: number[];
  hasTemperature: boolean;
  excluded: ElapsedInterval[];
  included: Span[];
  x0: number;
  x1: number;
}

interface Layout {
  width: number;
  height: number;
  left: number;
  right: number;
  altTop: number;
  altBottom: number;
  midTop: number;
  tempTop: number;
  tempBottom: number;
  axisY: number;
}

interface Frame {
  layout: Layout;
  x: ScaleLinear<number, number>;
  alt: ScaleLinear<number, number>;
  temp: ScaleLinear<number, number> | null;
  altFactor: number; // metres → display unit
  altUnit: AltitudeUnit;
  snapSeconds: number;
}

interface Active {
  seriesId: string;
  time: number;
  source: 'pointer' | 'keyboard';
}

interface Hit {
  s: Prepared;
  p: SnapPoint;
}

type SvgSel = Selection<SVGSVGElement, unknown, null, undefined>;
type GSel = Selection<SVGGElement, unknown, null, undefined>;

let instanceCount = 0;

const textWidth = (text: string, px = FONT_PX): number => text.length * px * 0.6;

function formatTemp(v: number): string {
  const s = v.toFixed(1);
  const z = Number(s) === 0 ? '0.0' : s;
  return z.startsWith('-') ? MINUS + z.slice(1) : z;
}

function formatAltitude(m: number, unit: AltitudeUnit): string {
  const v = Math.round(unit === 'ft' ? m / M_PER_FT : m);
  const s = Math.abs(v).toLocaleString('en-US');
  return `${v < 0 ? MINUS : ''}${s} ${unit}`;
}

function clockTime(time: number, tz: number | null): string {
  const d = new Date(time + (tz ?? 0) * 3_600_000);
  const hms = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  return tz === null ? `${hms} UTC` : hms;
}

function finite(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

interface YTick {
  y: number;
  label: string;
}

/** Linear scale over `values` padded by 6 % (at least `minPad` in total). */
function valueScale(values: number[], range: [number, number], minPad: number): ScaleLinear<number, number> {
  const [vMin, vMax] = extent(values);
  let lo = vMin ?? 0;
  let hi = vMax ?? 1;
  const pad = Math.max(minPad / 2, (hi - lo) * 0.06);
  lo -= pad;
  hi += pad;
  return scaleLinear().domain([lo, hi]).range(range);
}

/**
 * Ticks for a y scale sized to its pixel height; the topmost label carries the
 * unit. The domain is deliberately not niced: with the 2–4 ticks a compact
 * panel affords, nice() can double the span and flatten the data.
 */
function yTicks(scale: ScaleLinear<number, number>, top: number, bottom: number, specifier: string, unit: string): YTick[] {
  const count = Math.max(3, Math.floor((bottom - top) / 28));
  const fmt = scale.tickFormat(count, specifier);
  const ticks = scale
    .ticks(count)
    .map((v) => ({ y: scale(v), label: fmt(v) }))
    .filter((t) => t.y >= top - 0.5 && t.y <= bottom + 0.5);
  let topIndex = -1;
  ticks.forEach((t, i) => {
    if (topIndex < 0 || t.y < ticks[topIndex]!.y) topIndex = i;
  });
  const topTick = ticks[topIndex];
  if (topTick) topTick.label = `${topTick.label} ${unit}`;
  return ticks;
}

function drawYAxis(g: GSel, ticks: readonly YTick[], L: Layout): void {
  for (const t of ticks) {
    g.append('line').attr('x1', L.left).attr('x2', L.right).attr('y1', t.y).attr('y2', t.y);
    g.append('text')
      .attr('class', 'ts-tick')
      .attr('x', L.left - 6)
      .attr('y', t.y)
      .attr('dy', '0.32em')
      .attr('text-anchor', 'end')
      .text(t.label);
  }
}

function prepare(series: SkewTSeries, index: number): Prepared {
  const s = series.sounding;
  const origin = seriesOrigin(s);
  const toX = (t: number): number => (t - origin) / 1000;
  const track = s.track
    .map((p) => ({ x: toX(p.time), alt: finite(p.altitude) ? p.altitude : p.pressureAltitude }))
    .filter((p) => finite(p.alt));
  const trackX = track.map((p) => p.x);
  const trackAlt = track.map((p) => p.alt);
  const altAt = (x: number, fallback: number | null): number | null =>
    interpolateSorted(trackX, trackAlt, x) ?? fallback;

  const levels = [...s.levels].sort((a, b) => a.time - b.time);
  const points: SnapPoint[] =
    levels.length > 0
      ? levels.map((l) => {
          const x = toX(l.time);
          return {
            x,
            time: l.time,
            alt: altAt(x, finite(l.altitude) ? l.altitude : null),
            t: finite(l.temperature) ? l.temperature : null,
            raw: finite(l.rawTemperature) ? l.rawTemperature : null,
            td: finite(l.dewpoint) ? l.dewpoint : null,
            included: l.included,
          };
        })
      : s.track.map((p) => ({
          x: toX(p.time),
          time: p.time,
          alt: finite(p.altitude) ? p.altitude : finite(p.pressureAltitude) ? p.pressureAltitude : null,
          t: null,
          raw: null,
          td: null,
          included: true,
        }));

  const [x0 = 0, x1 = 0] = extent([...trackX, ...points.map((p) => p.x)]);
  const excluded = excludedIntervals({ ...s, levels });
  return {
    index,
    id: s.id,
    color: series.color,
    label: s.label,
    tz: s.timezoneOffsetHours,
    origin,
    hasTakeoff: s.takeoffTime !== null,
    track,
    points,
    pointX: points.map((p) => p.x),
    hasTemperature: points.some((p) => p.t !== null || p.raw !== null),
    excluded,
    included: complementSpans(excluded, x0, x1),
    x0,
    x1,
  };
}

/**
 * Two stacked panels sharing an x axis of seconds since takeoff: altitude from
 * `sounding.track`, and temperature (logged OAT markers, plotted temperature
 * line, dashed dewpoint) from `sounding.levels`, one colour per flight.
 */
export class TimeSeries {
  private readonly root: HTMLDivElement;
  private readonly svg: SvgSel;
  private readonly tooltip: HTMLDivElement;
  private readonly live: HTMLDivElement;
  private readonly uid: string;
  private readonly listeners = new Set<(h: TimeSeriesHover | null) => void>();
  private readonly observer: ResizeObserver | null;
  private options: Required<TimeSeriesOptions>;
  private prepared: Prepared[] = [];
  private frame: Frame | null = null;
  private hoverLayer: GSel | null = null;
  private active: Active | null = null;
  private external: SeriesTime | null = null;
  private lastEmitKey: string | null = null;
  private rafId = 0;
  private destroyed = false;

  constructor(container: HTMLElement, options?: TimeSeriesOptions) {
    this.options = { altitudeUnit: options?.altitudeUnit ?? 'm' };
    this.uid = `ts${++instanceCount}`;

    this.root = document.createElement('div');
    this.root.className = 'ts-chart';
    container.appendChild(this.root);

    this.svg = select(this.root)
      .append('svg')
      .attr('class', 'ts-svg')
      .attr('role', 'img')
      .attr('tabindex', 0);
    this.tooltip = document.createElement('div');
    this.tooltip.className = 'ts-tooltip';
    this.tooltip.setAttribute('aria-hidden', 'true');
    this.tooltip.hidden = true;
    this.root.appendChild(this.tooltip);
    this.live = document.createElement('div');
    this.live.className = 'ts-sr-only';
    this.live.setAttribute('aria-live', 'polite');
    this.root.appendChild(this.live);

    const el = this.svg.node()!;
    el.addEventListener('pointerdown', this.onPointer);
    el.addEventListener('pointermove', this.onPointer);
    el.addEventListener('pointerleave', this.onPointerLeave);
    el.addEventListener('pointercancel', this.onPointerCancel);
    el.addEventListener('keydown', this.onKeyDown);
    el.addEventListener('focus', this.onFocus);
    el.addEventListener('blur', this.onBlur);
    // Capture phase: runs before the skew-T's own pointerdown, so a tap there
    // clears this chart's touch readout before the skew-T links back to it.
    document.addEventListener('pointerdown', this.onDocumentPointerDown, true);

    this.observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.scheduleRender());
    this.observer?.observe(this.root);
    this.render();
  }

  setSeries(series: readonly SkewTSeries[]): void {
    this.prepared = series.filter((s) => s.visible).map((s, i) => prepare(s, i));
    this.render();
    const active = this.active;
    if (active && !this.prepared.some((p) => p.id === active.seriesId)) this.setActive(null);
  }

  setOptions(options: TimeSeriesOptions): void {
    this.options = { altitudeUnit: options.altitudeUnit ?? this.options.altitudeUnit };
    this.render();
  }

  /** Show the cursor at one flight's sample (e.g. the level hovered on the skew-T); null clears. */
  highlight(target: SeriesTime | null): void {
    this.external = target && Number.isFinite(target.time) ? { seriesId: target.seriesId, time: target.time } : null;
    // A highlight from the other chart replaces a readout left by a lifted
    // finger (it would otherwise take priority). Silently: telling listeners
    // would clear the readout the other chart has just filled.
    if (this.external !== null && this.active?.source === 'pointer') {
      this.active = null;
      this.lastEmitKey = null;
    }
    this.drawHover();
  }

  onHover(cb: (h: TimeSeriesHover | null) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  resize(): void {
    this.render();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.observer?.disconnect();
    const el = this.svg.node()!;
    el.removeEventListener('pointerdown', this.onPointer);
    el.removeEventListener('pointermove', this.onPointer);
    el.removeEventListener('pointerleave', this.onPointerLeave);
    el.removeEventListener('pointercancel', this.onPointerCancel);
    el.removeEventListener('keydown', this.onKeyDown);
    el.removeEventListener('focus', this.onFocus);
    el.removeEventListener('blur', this.onBlur);
    document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
    this.listeners.clear();
    this.root.remove();
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  private scheduleRender(): void {
    if (this.rafId || this.destroyed) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.render();
    });
  }

  /** Vertical layout; `left` is filled in once the y tick labels are known. */
  private computeLayout(width: number, height: number, hasTemp: boolean, seriesCount: number): Layout {
    const lanes = seriesCount > 1 ? seriesCount * (LANE_H + LANE_GAP) + 8 : 0;
    const midH = hasTemp ? Math.max(ROW, lanes) : 0;
    const plots = Math.max(40, height - ROW - midH - AXIS_ROW);
    const altH = hasTemp ? Math.round(plots * 0.4) : plots;
    const altTop = ROW;
    const altBottom = altTop + altH;
    const midTop = altBottom;
    const tempTop = midTop + midH;
    const tempBottom = hasTemp ? altTop + plots + midH : altBottom;
    return {
      width,
      height,
      left: MIN_MARGIN_LEFT,
      right: width - MARGIN_RIGHT,
      altTop,
      altBottom,
      midTop,
      tempTop,
      tempBottom,
      axisY: tempBottom,
    };
  }

  private render(): void {
    // A collapsed or hidden host has no width; the ResizeObserver redraws once it is shown.
    if (this.destroyed || this.root.clientWidth === 0) return;
    const width = Math.max(MIN_WIDTH, this.root.clientWidth);
    const height = Math.max(MIN_HEIGHT, this.root.clientHeight || DEFAULT_HEIGHT);
    const svg = this.svg;
    svg.attr('width', width).attr('height', height).attr('viewBox', `0 0 ${width} ${height}`);
    svg.style('height', `${height}px`);
    svg.selectAll('*').remove();
    this.hoverLayer = null;
    this.frame = null;

    const series = this.prepared.filter((s) => s.track.length > 0 || s.points.length > 0);
    svg.attr('aria-label', this.describe(series));
    if (series.length === 0) {
      svg
        .append('text')
        .attr('class', 'ts-empty')
        .attr('x', width / 2)
        .attr('y', height / 2)
        .attr('text-anchor', 'middle')
        .text('No flight selected');
      this.drawHover();
      return;
    }

    const hasTemp = series.some((s) => s.hasTemperature);
    const L = this.computeLayout(width, height, hasTemp, series.length);
    const altUnit = this.options.altitudeUnit;
    const altFactor = altUnit === 'ft' ? 1 / M_PER_FT : 1;

    // Scales ---------------------------------------------------------------
    const alts = series.flatMap((s) =>
      s.track.length > 0 ? s.track.map((p) => p.alt) : s.points.map((p) => p.alt).filter(finite),
    );
    const altScale = valueScale(
      alts.map((a) => a * altFactor),
      [L.altBottom, L.altTop],
      altUnit === 'ft' ? 30 : 10,
    );
    const altTicks = yTicks(altScale, L.altTop, L.altBottom, ',~f', altUnit);

    let temp: ScaleLinear<number, number> | null = null;
    let tempTicks: YTick[] = [];
    if (hasTemp) {
      const temps = series.flatMap((s) => s.points.flatMap((p) => [p.t, p.raw, p.td].filter(finite)));
      temp = valueScale(temps, [L.tempBottom, L.tempTop], 1);
      tempTicks = yTicks(temp, L.tempTop, L.tempBottom, '~f', '°C');
    }
    L.left = Math.max(MIN_MARGIN_LEFT, ...[...altTicks, ...tempTicks].map((t) => textWidth(t.label) + 10));

    const xLo = Math.min(...series.map((s) => s.x0));
    const xHi = Math.max(...series.map((s) => s.x1));
    const x = scaleLinear()
      .domain(xHi > xLo ? [xLo, xHi] : [xLo - 30, xLo + 30])
      .range([L.left, L.right]);

    const pxPerSecond = (L.right - L.left) / Math.max(1, x.domain()[1]! - x.domain()[0]!);
    const frame: Frame = {
      layout: L,
      x,
      alt: altScale,
      temp,
      altFactor,
      altUnit,
      snapSeconds: Math.max(MIN_SNAP_SECONDS, 16 / pxPerSecond),
    };
    this.frame = frame;

    // Clip paths -------------------------------------------------------------
    const defs = svg.append('defs');
    const clipId = (name: string): string => `${this.uid}-${name}`;
    const plotClip = (name: string, top: number, bottom: number): void => {
      defs
        .append('clipPath')
        .attr('id', clipId(name))
        .append('rect')
        .attr('x', L.left)
        .attr('y', top - 3)
        .attr('width', L.right - L.left)
        .attr('height', bottom - top + 6);
    };
    plotClip('alt', L.altTop, L.altBottom);
    if (temp) plotClip('temp', L.tempTop, L.tempBottom);
    for (const s of series) {
      if (s.excluded.length === 0) continue;
      const cp = defs.append('clipPath').attr('id', clipId(`inc${s.index}`));
      for (const span of s.included) {
        cp.append('rect')
          .attr('x', x(span.start))
          .attr('y', 0)
          .attr('width', Math.max(0, x(span.end) - x(span.start)))
          .attr('height', height);
      }
    }

    const single = series.length === 1 ? series[0]! : null;

    // Excluded shading (single flight: full height bands) --------------------
    const back = svg.append('g').attr('class', 'ts-back');
    if (single) {
      for (const iv of single.excluded) {
        const x0 = Math.max(L.left, x(iv.start));
        const x1 = Math.min(L.right, x(iv.end));
        if (x1 <= x0) continue;
        back
          .append('rect')
          .attr('class', 'ts-band')
          .attr('x', x0)
          .attr('y', L.altTop)
          .attr('width', x1 - x0)
          .attr('height', L.tempBottom - L.altTop);
        const label = REASON_LABEL[iv.reason];
        if (temp && x1 - x0 >= textWidth(label) + 8) {
          back
            .append('text')
            .attr('class', 'ts-band-label')
            .attr('x', (x0 + x1) / 2)
            .attr('y', L.midTop + (L.tempTop - L.midTop) / 2)
            .attr('dy', '0.35em')
            .attr('text-anchor', 'middle')
            .text(label);
        }
      }
    }

    // Grid & axes ------------------------------------------------------------
    const grid = svg.append('g').attr('class', 'ts-grid');
    const span = x.domain()[1]! - x.domain()[0]!;
    const step = elapsedTickStep(span, Math.max(2, Math.floor((L.right - L.left) / 56)));
    const xTicks = elapsedTicks(x.domain()[0]!, x.domain()[1]!, step);
    const maxAbs = Math.max(Math.abs(x.domain()[0]!), Math.abs(x.domain()[1]!));
    const style: ElapsedStyle = maxAbs >= 3600 && step % 60 === 0 ? 'h:mm' : 'm:ss';

    const panels: Array<[number, number]> = [[L.altTop, L.altBottom]];
    if (temp) panels.push([L.tempTop, L.tempBottom]);
    for (const [top, bottom] of panels) {
      for (const t of xTicks) {
        grid.append('line').attr('x1', x(t)).attr('x2', x(t)).attr('y1', top).attr('y2', bottom);
      }
    }
    drawYAxis(grid, altTicks, L);
    if (temp) {
      drawYAxis(grid, tempTicks, L);
      const [tLo, tHi] = temp.domain() as [number, number];
      if (tLo < 0 && tHi > 0) {
        grid
          .append('line')
          .attr('class', 'ts-zero')
          .attr('x1', L.left)
          .attr('x2', L.right)
          .attr('y1', temp(0))
          .attr('y2', temp(0));
      }
    }
    for (const [, bottom] of panels) {
      grid.append('line').attr('class', 'ts-rule').attr('x1', L.left).attr('x2', L.right).attr('y1', bottom).attr('y2', bottom);
    }

    // x axis labels with the caption at the right end.
    const anyTakeoff = series.some((s) => s.hasTakeoff);
    const caption = `${anyTakeoff ? 'since takeoff' : 'since log start'} (${style})`;
    const axis = svg.append('g').attr('class', 'ts-axis');
    const captionLeft = L.right - textWidth(caption);
    axis
      .append('text')
      .attr('class', 'ts-caption')
      .attr('x', L.right)
      .attr('y', L.axisY + 14)
      .attr('text-anchor', 'end')
      .text(caption);
    let lastRight = -Infinity;
    for (const t of xTicks) {
      const label = formatElapsed(t, style);
      const w = textWidth(label);
      const cx = x(t);
      if (cx - w / 2 < lastRight + 6 || cx + w / 2 > captionLeft - 8) continue;
      axis
        .append('text')
        .attr('x', cx)
        .attr('y', L.axisY + 14)
        .attr('text-anchor', 'middle')
        .text(label);
      lastRight = cx + w / 2;
    }

    // Line-style key, right-aligned in the top row; it has priority over the takeoff label.
    const keyLeft = this.drawKey(svg, series, L);

    // Takeoff marker (x = 0 is every flight's takeoff).
    const [d0, d1] = x.domain() as [number, number];
    if (anyTakeoff && d0 < 0 && d1 > 0) {
      const tx = x(0);
      svg
        .append('line')
        .attr('class', 'ts-takeoff')
        .attr('x1', tx)
        .attr('x2', tx)
        .attr('y1', L.altTop - 6)
        .attr('y2', L.tempBottom);
      const label = 'takeoff';
      if (tx + 4 + textWidth(label) < keyLeft - 10) {
        svg
          .append('text')
          .attr('x', tx + 4)
          .attr('y', L.altTop - 5)
          .text(label);
      }
    }

    // Multi-flight excluded lanes in the middle row.
    if (!single && temp) {
      const lanes = svg.append('g').attr('class', 'ts-lanes');
      const laneTop = L.midTop + (L.tempTop - L.midTop - series.length * (LANE_H + LANE_GAP) + LANE_GAP) / 2;
      series.forEach((s, i) => {
        const y = laneTop + i * (LANE_H + LANE_GAP);
        lanes
          .append('line')
          .attr('class', 'ts-lane-track')
          .attr('x1', x(s.x0))
          .attr('x2', x(s.x1))
          .attr('y1', y + LANE_H / 2)
          .attr('y2', y + LANE_H / 2);
        for (const iv of s.excluded) {
          lanes
            .append('rect')
            .attr('class', 'ts-lane')
            .attr('x', x(iv.start))
            .attr('y', y)
            .attr('width', Math.max(1, x(iv.end) - x(iv.start)))
            .attr('height', LANE_H)
            .attr('rx', 1)
            .attr('fill', s.color);
        }
      });
    }

    // Data -------------------------------------------------------------------
    const altLayer = svg.append('g').attr('clip-path', `url(#${clipId('alt')})`);
    const tempLayer = temp ? svg.append('g').attr('clip-path', `url(#${clipId('temp')})`) : null;
    const altLine = line<{ x: number; alt: number }>()
      .x((p) => x(p.x))
      .y((p) => altScale(p.alt * altFactor));
    const pointAltLine = line<SnapPoint>()
      .defined((p) => p.alt !== null)
      .x((p) => x(p.x))
      .y((p) => altScale((p.alt ?? 0) * altFactor));

    for (const s of series) {
      const incClip = s.excluded.length > 0 ? `url(#${clipId(`inc${s.index}`)})` : null;
      // Draw a path faint everywhere and solid inside the included spans.
      const twoTone = (layer: GSel, d: string | null, cls: string): void => {
        if (!d) return;
        if (incClip) {
          layer.append('path').attr('class', `${cls} ts-faint`).attr('d', d).attr('stroke', s.color);
          layer.append('g').attr('clip-path', incClip).append('path').attr('class', cls).attr('d', d).attr('stroke', s.color);
        } else {
          layer.append('path').attr('class', cls).attr('d', d).attr('stroke', s.color);
        }
      };
      twoTone(altLayer, s.track.length > 0 ? altLine(s.track) : pointAltLine(s.points), 'ts-alt');

      if (tempLayer && temp && s.hasTemperature) {
        const tScale = temp;
        const tdLine = line<SnapPoint>()
          .defined((p) => p.td !== null)
          .x((p) => x(p.x))
          .y((p) => tScale(p.td ?? 0));
        const tLine = line<SnapPoint>()
          .defined((p) => p.t !== null)
          .x((p) => x(p.x))
          .y((p) => tScale(p.t ?? 0));
        twoTone(tempLayer, tdLine(s.points), 'ts-dew');
        const raw = tempLayer.append('g').attr('class', 'ts-raw').attr('stroke', s.color);
        for (const p of s.points) {
          if (p.raw === null) continue;
          raw
            .append('circle')
            .attr('class', p.included ? null : 'ts-out')
            .attr('cx', x(p.x))
            .attr('cy', tScale(p.raw))
            .attr('r', 3);
        }
        twoTone(tempLayer, tLine(s.points), 'ts-temp');
      }
    }

    // Hover layer and the pointer overlay ------------------------------------
    this.hoverLayer = svg.append('g').attr('class', 'ts-hover').attr('pointer-events', 'none');
    svg
      .append('rect')
      .attr('class', 'ts-overlay')
      .attr('x', L.left)
      .attr('y', L.altTop)
      .attr('width', L.right - L.left)
      .attr('height', L.tempBottom - L.altTop);
    this.drawHover();
  }

  /** Draw the line-style key right-aligned in the top row; returns its left edge. */
  private drawKey(svg: SvgSel, series: Prepared[], L: Layout): number {
    const hasTemp = series.some((s) => s.hasTemperature);
    const corrected = series.some((s) =>
      s.points.some((p) => p.t !== null && p.raw !== null && Math.abs(p.t - p.raw) > 1e-6),
    );
    const anyExcluded = series.some((s) => s.excluded.length > 0);
    type Glyph = 'ring' | 'line' | 'dash' | 'band' | 'lane';
    const items: Array<{ glyph: Glyph; label: string; short: string }> = [];
    if (hasTemp) {
      items.push(corrected ? { glyph: 'ring', label: 'logged', short: 'logged' } : { glyph: 'ring', label: 'samples', short: 'samples' });
      items.push(
        corrected
          ? { glyph: 'line', label: 'lag-corrected', short: 'corrected' }
          : { glyph: 'line', label: 'temperature', short: 'temp' },
      );
      items.push({ glyph: 'dash', label: 'dewpoint', short: 'dewpoint' });
    }
    if (anyExcluded) items.push({ glyph: series.length > 1 ? 'lane' : 'band', label: 'excluded', short: 'excluded' });

    const GLYPH_W = 14;
    const GAP = 12;
    const total = (labels: string[]): number =>
      labels.reduce((a, l) => a + GLYPH_W + 4 + textWidth(l), 0) + GAP * Math.max(0, labels.length - 1);
    const room = L.right - L.left;
    // Full labels, then short labels, then drop items from the end until it fits.
    let labels = items.map((it) => it.label);
    if (total(labels) > room) labels = items.map((it) => it.short);
    while (labels.length > 0 && total(labels) > room) labels.pop();
    if (labels.length === 0) return L.right;

    const key = svg.append('g').attr('class', 'ts-key');
    const y = L.altTop - 8;
    const keyLeft = L.right - total(labels);
    let cx = keyLeft;
    labels.forEach((label, i) => {
      const it = items[i]!;
      const g = key.append('g').attr('transform', `translate(${cx},${y})`);
      switch (it.glyph) {
        case 'ring':
          g.append('circle').attr('class', 'ts-key-ring').attr('cx', GLYPH_W / 2).attr('cy', 0).attr('r', 3);
          break;
        case 'line':
          g.append('line').attr('class', 'ts-key-line').attr('x1', 0).attr('x2', GLYPH_W).attr('y1', 0).attr('y2', 0);
          break;
        case 'dash':
          g.append('line').attr('class', 'ts-key-dash').attr('x1', 0).attr('x2', GLYPH_W).attr('y1', 0).attr('y2', 0);
          break;
        case 'band':
          g.append('rect').attr('class', 'ts-band ts-key-band').attr('x', 0).attr('y', -5).attr('width', GLYPH_W).attr('height', 10);
          break;
        case 'lane':
          g.append('rect').attr('class', 'ts-key-lane').attr('x', 0).attr('y', -LANE_H / 2).attr('width', GLYPH_W).attr('height', LANE_H).attr('rx', 1);
          break;
      }
      g.append('text').attr('x', GLYPH_W + 4).attr('y', 0).attr('dy', '0.32em').text(label);
      cx += GLYPH_W + 4 + textWidth(label) + GAP;
    });
    return keyLeft;
  }

  private describe(series: Prepared[]): string {
    if (series.length === 0) return 'Altitude and temperature time series: no flight selected.';
    const flights = series.length === 1 ? `flight ${series[0]!.label}` : `${series.length} flights`;
    return (
      `Altitude and temperature against time since takeoff for ${flights}: ` +
      'logged temperature as hollow markers, plotted temperature as a solid line, dewpoint dashed, ' +
      'excluded periods shaded. Use the arrow keys to step through samples.'
    );
  }

  // -------------------------------------------------------------------------
  // Hover
  // -------------------------------------------------------------------------

  /** Resolve the current hover state to hits: the primary one first. */
  private resolveHover(): { hits: Hit[]; cursorX: number; showTooltip: boolean } | null {
    const f = this.frame;
    if (!f) return null;
    if (this.active) {
      const s = this.prepared.find((p) => p.id === this.active!.seriesId);
      if (s) {
        const i = nearestIndex(
          s.points.map((p) => p.time),
          this.active.time,
        );
        const p = s.points[i];
        if (p) {
          const hits: Hit[] = [{ s, p }];
          for (const o of this.prepared) {
            if (o === s) continue;
            const q = o.points[nearestIndex(o.pointX, p.x)];
            if (q && Math.abs(q.x - p.x) <= f.snapSeconds) hits.push({ s: o, p: q });
          }
          return { hits, cursorX: p.x, showTooltip: true };
        }
      }
    }
    if (this.external !== null) {
      const { seriesId, time: t } = this.external;
      // The named flight (overlapping logs, e.g. two pilots on the same day, must not be confused).
      const best = this.prepared.find((s) => s.id === seriesId) ?? null;
      let bestDist = Infinity;
      if (best) {
        const a = best.origin + best.x0 * 1000;
        const b = best.origin + best.x1 * 1000;
        bestDist = t < a ? a - t : t > b ? t - b : 0;
      }
      if (best && bestDist <= f.snapSeconds * 1000) {
        const x = (t - best.origin) / 1000;
        const p = best.points[nearestIndex(best.pointX, x)];
        if (p && Math.abs(p.x - x) <= f.snapSeconds) return { hits: [{ s: best, p }], cursorX: p.x, showTooltip: false };
        return { hits: [], cursorX: x, showTooltip: false };
      }
    }
    return null;
  }

  private drawHover(): void {
    const layer = this.hoverLayer;
    const f = this.frame;
    layer?.selectAll('*').remove();
    const state = this.resolveHover();
    if (!layer || !f || !state) {
      this.tooltip.hidden = true;
      return;
    }
    const L = f.layout;
    const cx = f.x(state.cursorX);
    if (cx < L.left - 0.5 || cx > L.right + 0.5) {
      this.tooltip.hidden = true;
      return;
    }
    layer
      .append('line')
      .attr('class', 'ts-cursor')
      .attr('x1', cx)
      .attr('x2', cx)
      .attr('y1', L.altTop)
      .attr('y2', L.tempBottom);

    const dot = (x: number, y: number, r: number, color: string): void => {
      if (y < L.altTop - 4 || y > L.tempBottom + 4) return;
      layer.append('circle').attr('class', 'ts-dot').attr('cx', x).attr('cy', y).attr('r', r).attr('fill', color);
    };
    // Draw secondary flights first so the primary one sits on top.
    for (const { s, p } of [...state.hits].reverse()) {
      const px = f.x(p.x);
      if (p.alt !== null) dot(px, f.alt(p.alt * f.altFactor), 4, s.color);
      if (f.temp) {
        if (p.td !== null) dot(px, f.temp(p.td), 3.5, s.color);
        if (p.t !== null) dot(px, f.temp(p.t), 4, s.color);
      }
    }

    if (state.showTooltip && state.hits.length > 0) this.showTooltip(state.hits, cx);
    else this.tooltip.hidden = true;
  }

  private showTooltip(hits: Hit[], cx: number): void {
    const f = this.frame!;
    const tt = this.tooltip;
    tt.replaceChildren();
    const primary = hits[0]!;
    const head = document.createElement('div');
    head.className = 'ts-tt-head';
    const origin = primary.s.hasTakeoff ? 'after takeoff' : 'after log start';
    const clock = hits.length === 1 ? ` · ${clockTime(primary.p.time, primary.s.tz)}` : '';
    head.textContent = `${formatElapsed(primary.p.x, 'm:ss', true)} ${origin}${clock}`;
    tt.appendChild(head);

    for (const { s, p } of hits) {
      const row = document.createElement('div');
      row.className = s === primary.s ? 'ts-tt-row ts-tt-primary' : 'ts-tt-row';
      const key = document.createElement('span');
      key.className = 'ts-tt-key';
      key.style.background = s.color;
      row.appendChild(key);
      const value = document.createElement('span');
      value.className = 'ts-tt-value';
      const details: string[] = [];
      if (p.t !== null) {
        value.textContent = `${formatTemp(p.t)} °C`;
        if (p.raw !== null && Math.abs(p.raw - p.t) >= 0.05) details.push(`logged ${formatTemp(p.raw)}`);
        if (p.td !== null) details.push(`Td ${formatTemp(p.td)}`);
        if (p.alt !== null) details.push(formatAltitude(p.alt, f.altUnit));
      } else if (p.alt !== null) {
        value.textContent = formatAltitude(p.alt, f.altUnit);
      }
      if (!p.included) details.push('excluded');
      row.appendChild(value);
      const detail = document.createElement('span');
      detail.className = 'ts-tt-detail';
      detail.textContent = details.join(' · ');
      row.appendChild(detail);
      if (hits.length > 1) {
        const label = document.createElement('span');
        label.className = 'ts-tt-label';
        label.textContent = s.label;
        row.appendChild(label);
      }
      tt.appendChild(row);
    }

    tt.hidden = false;
    const L = f.layout;
    const w = tt.offsetWidth;
    let left = cx + 12;
    if (left + w > L.width - 2) left = Math.max(2, cx - 12 - w);
    tt.style.left = `${left}px`;
    tt.style.top = `${L.altTop}px`;
  }

  /** Nearest flight/sample to a pointer position in SVG pixels. */
  private hitAt(px: number, py: number): Hit | null {
    const f = this.frame;
    if (!f) return null;
    const L = f.layout;
    const xSec = f.x.invert(px);
    const inAlt = py >= L.altTop && py <= L.altBottom;
    const inTemp = f.temp !== null && py >= L.tempTop && py <= L.tempBottom;
    let best: Hit | null = null;
    let bestD = Infinity;
    for (const s of this.prepared) {
      const p = s.points[nearestIndex(s.pointX, xSec)];
      if (!p) continue;
      const dx = f.x(p.x) - px;
      let dy = 0;
      if (inAlt && p.alt !== null) dy = f.alt(p.alt * f.altFactor) - py;
      else if (inTemp && f.temp) {
        const ys = [p.t, p.raw, p.td].filter((v): v is number => v !== null).map((v) => Math.abs(f.temp!(v) - py));
        dy = ys.length ? Math.min(...ys) : 0;
      }
      // Horizontal distance counts less: readers aim at a time, not at a line.
      const d = Math.hypot(dx * 0.5, dy);
      if (d < bestD) {
        bestD = d;
        best = { s, p };
      }
    }
    return best;
  }

  private setActive(next: Active | null): void {
    this.active = next;
    this.drawHover();
    const key = next ? `${next.seriesId}|${next.time}` : null;
    if (key === this.lastEmitKey) return;
    this.lastEmitKey = key;
    let payload: TimeSeriesHover | null = null;
    if (next) {
      const hits = this.resolveHover()?.hits.map(({ s, p }) => ({ seriesId: s.id, time: p.time })) ?? [];
      if (hits[0]?.seriesId !== next.seriesId) hits.unshift({ seriesId: next.seriesId, time: next.time });
      payload = { seriesId: next.seriesId, time: next.time, hits };
    }
    for (const cb of this.listeners) cb(payload);
  }

  private readonly onPointer = (e: PointerEvent): void => {
    const f = this.frame;
    if (!f) return;
    if (e.pointerType === 'touch' && e.type === 'pointermove' && e.buttons === 0) return;
    const rect = this.svg.node()!.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const L = f.layout;
    const inside = px >= L.left - 8 && px <= L.right + 8 && py >= L.altTop - 8 && py <= L.tempBottom + 8;
    if (!inside) {
      if (this.active?.source === 'pointer' && e.pointerType !== 'touch') this.setActive(null);
      return;
    }
    const hit = this.hitAt(Math.min(L.right, Math.max(L.left, px)), py);
    if (hit) this.setActive({ seriesId: hit.s.id, time: hit.p.time, source: 'pointer' });
  };

  private readonly onPointerLeave = (e: PointerEvent): void => {
    // On touch the readout stays after the finger lifts; a mouse leaving clears it.
    if (e.pointerType !== 'touch' && this.active?.source === 'pointer') this.setActive(null);
  };

  private readonly onPointerCancel = (): void => {
    // The browser took the gesture (vertical scroll).
    if (this.active?.source === 'pointer') this.setActive(null);
  };

  private readonly onDocumentPointerDown = (e: PointerEvent): void => {
    // A touch readout stays after the finger lifts, until the next tap elsewhere.
    if (this.active?.source === 'pointer' && !(e.target instanceof Node && this.root.contains(e.target))) {
      this.setActive(null);
    }
  };

  private readonly onFocus = (): void => {
    if (this.active || this.prepared.length === 0) return;
    const s = this.prepared[0]!;
    const i = s.points.findIndex((p) => p.included && p.x >= 0);
    const p = s.points[i >= 0 ? i : 0];
    if (p) this.setKeyboard(s, p);
  };

  private readonly onBlur = (): void => {
    if (this.active?.source === 'keyboard') this.setActive(null);
  };

  private setKeyboard(s: Prepared, p: SnapPoint): void {
    this.setActive({ seriesId: s.id, time: p.time, source: 'keyboard' });
    const f = this.frame;
    const parts = [`${s.label}, ${formatElapsed(p.x, 'm:ss', true)} ${s.hasTakeoff ? 'after takeoff' : 'after log start'}`];
    if (p.t !== null) parts.push(`temperature ${formatTemp(p.t)} °C`);
    if (p.raw !== null && p.t !== null && Math.abs(p.raw - p.t) >= 0.05) parts.push(`logged ${formatTemp(p.raw)} °C`);
    if (p.td !== null) parts.push(`dewpoint ${formatTemp(p.td)} °C`);
    if (p.alt !== null && f) parts.push(`altitude ${formatAltitude(p.alt, f.altUnit)}`);
    if (!p.included) parts.push('excluded from the sounding');
    this.live.textContent = parts.join(', ');
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (this.prepared.length === 0) return;
    const cur = this.active ? this.prepared.find((s) => s.id === this.active!.seriesId) : undefined;
    const s = cur ?? this.prepared[0]!;
    const i = this.active ? nearestIndex(s.points.map((p) => p.time), this.active.time) : 0;
    const go = (series: Prepared, idx: number): void => {
      const p = series.points[Math.max(0, Math.min(series.points.length - 1, idx))];
      if (p) this.setKeyboard(series, p);
      e.preventDefault();
    };
    switch (e.key) {
      case 'ArrowLeft':
        go(s, i - 1);
        break;
      case 'ArrowRight':
        go(s, i + 1);
        break;
      case 'Home':
        go(s, 0);
        break;
      case 'End':
        go(s, s.points.length - 1);
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        const n = this.prepared.length;
        const k = (s.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        const o = this.prepared[k]!;
        const x = s.points[i]?.x ?? 0;
        go(o, nearestIndex(o.pointX, x));
        break;
      }
      case 'Escape':
        if (this.active) {
          this.setActive(null);
          this.live.textContent = '';
          e.preventDefault();
        }
        break;
      default:
        break;
    }
  };
}
