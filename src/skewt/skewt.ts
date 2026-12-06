// Skew-T log-P renderer (SVG). Layers, bottom to top:
//   plot background · reference grid (isobars, isotherms, dry/moist adiabats,
//   mixing-ratio lines; clipped) · frame · axes · data (parcel, per-flight
//   profiles; clipped) · annotations (LCL) · wind barb strip · external
//   highlight · hover crosshair/readouts. A transparent HTML overlay above the
//   plot rect takes pointer input (mouse, pen, touch), and a collapsible HTML
//   key in the emptiest plot corner explains the line styles.
//
// The grid is redrawn only when the view, size or grid options change; the
// data layer only when the series or data options change. Colours come from
// the theme's CSS custom properties (see skewt.css); only flight colours are
// passed in.

import { line, pointer, select } from 'd3';
import type { Line, Selection } from 'd3';
import type {
  ParcelSpec,
  SeriesTime,
  SkewTHover,
  SkewTRenderOptions,
  SkewTSeries,
  SkewTView,
  SoundingLevel,
  WindLevel,
} from '../types';
import {
  KAPPA,
  KMH_PER_MS,
  KT_PER_MS,
  M_PER_FT,
  ZERO_C,
  dryAdiabatTemperature,
  isaAltitude,
  isaPressure,
  lcl,
  mixingRatio,
  moistAdiabat,
  moistLapseDTdp,
  parcelProfile,
  potentialTemperature,
  saturationMixingRatio,
  saturationVaporPressure,
  temperatureAtMixingRatio,
} from '../thermo';
import {
  CONTEXT_VIEW,
  chooseStep,
  collectFitPoints,
  contextViewForPoints,
  cornerRange,
  createTransform,
  findBoxSpot,
  fitViewToPoints,
  logSpaced,
  perpendicularSpacing,
  stepTicks,
} from './geometry';
import type { SkewTTransform } from './geometry';
import { barbParts, barbPath, barbReach, layoutBarbColumns } from './barbs';
import { coversPressure, isPlottable, pressureIndex, profileRuns } from './profile';
import type { PressureIndex } from './profile';
import './skewt.css';

export const DEFAULT_SKEWT_OPTIONS: SkewTRenderOptions = {
  mode: 'fit',
  view: null,
  skew: 40,
  showDryAdiabats: true,
  showMoistAdiabats: true,
  showMixingRatio: true,
  showDewpoint: true,
  showRawTemperature: true,
  showExcluded: false,
  showWind: true,
  parcel: null,
  altitudeUnit: 'm',
  windUnit: 'km/h',
  tooltip: false,
};

type G = Selection<SVGGElement, unknown, null, undefined>;
type Detail = 'fit' | 'context';
type XY = [number, number];

interface BarbStrip {
  x0: number; // left edge, plot coordinates
  width: number;
  length: number; // staff length, px
  /** One column per flight: station x relative to x0. */
  columns: Array<{ seriesId: string; x: number }>;
}

interface Layout {
  width: number;
  height: number;
  left: number; // plot origin x in the SVG
  axisRight: number; // width of the right (altitude) axis band
  plotW: number;
  plotH: number;
  barb: BarbStrip | null;
}

interface Match {
  series: SkewTSeries;
  level: SoundingLevel;
  /** Pixel distance from the cursor to this level's nearest drawn marker (vertical + ¼ horizontal). */
  score: number;
}

/** A series' plotted levels, indexed once per data change. */
interface SeriesProfile {
  /** Included, plottable levels in time order. */
  levels: SoundingLevel[];
  /** `levels` split where excluded levels leave a hole in the profile. */
  runs: SoundingLevel[][];
  pressures: PressureIndex;
}

/** What the data and grid layers actually drew, for the key and the export legend. */
interface Drawn {
  series: number;
  lagCorrected: boolean;
  dewpoint: boolean;
  raw: boolean;
  excluded: boolean;
  parcel: boolean;
  zeroIsotherm: boolean;
  dry: boolean;
  moist: boolean;
  mixing: boolean;
}

type KeyId =
  | 'temp'
  | 'dew'
  | 'raw'
  | 'excluded'
  | 'parcel'
  | 'isotherm'
  | 'zero'
  | 'dry'
  | 'moist'
  | 'mixing'
  | 'barb';

interface KeyItem {
  id: KeyId;
  label: string;
  note?: string;
  group: 'data' | 'reference';
}

interface PointerAnchor {
  px: number;
  py: number;
  touch: boolean;
}

/** The finger on the plot; `scrubbing` once a long press has claimed it from page scrolling. */
interface TouchState {
  id: number;
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout> | null;
  scrubbing: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MARGIN_TOP = 26;
const MARGIN_BOTTOM = 28;
// Left margin and right-axis band; narrower on phones so the plot keeps its width.
const MARGIN_LEFT = 46;
const AXIS_RIGHT = 50;
const MARGIN_LEFT_NARROW = 40;
const AXIS_RIGHT_NARROW = 44;
const NARROW_WIDTH = 480;
/** Padding (px) on each side of the wind barb strip. */
const BARB_PAD = 7;
/** Clear space (px) between the reach of neighbouring flights' barbs (covers the stroke). */
const BARB_CLEARANCE = 5;
/** Smallest station spacing, as a fraction of the staff length (calm winds). */
const BARB_MIN_GAP = 0.7;
const MIN_LINE_PX = 12;
const MIN_TICK_LABEL_PX = 16;
const CURVE_SAMPLES = 40;
const HOVER_TOLERANCE_PX = 14;
/** Hold (ms) before a touch on the plot scrubs instead of letting the page scroll. */
const LONG_PRESS_MS = 350;
/** Finger travel (px) that cancels a pending long press: the user is scrolling. */
const LONG_PRESS_SLOP_PX = 8;
/** Inset (px) of the key from the plot frame. */
const KEY_INSET = 6;
const KEY_MAX_W = 250;
const KEY_GLYPH_W = 24;
const KEY_GLYPH_H = 14;
const NO_DRAWN: Drawn = {
  series: 0,
  lagCorrected: false,
  dewpoint: false,
  raw: false,
  excluded: false,
  parcel: false,
  zeroIsotherm: false,
  dry: false,
  moist: false,
  mixing: false,
};
const ISA_NOTE =
  'ISA pressure altitude: height in the standard atmosphere (1013.25 hPa and 15 °C at sea level). ' +
  'True (GNSS) height differs with QNH and temperature, often by 100 m or more.';
const MINUS = '−';
/** Label intervals (°C) allowed for each isotherm interval, preferred first. */
const ISOTHERM_LABEL_STEPS: Readonly<Record<number, readonly number[]>> = {
  1: [1, 2, 5, 10, 20],
  2: [2, 4, 10, 20],
  5: [5, 10, 20, 50],
  10: [10, 20, 50],
  20: [20, 40, 100],
};
const MR_FIT = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24];
const MR_CONTEXT = [0.5, 1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24];
const KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Escape']);

let instanceCounter = 0;

export class SkewT {
  private readonly root: HTMLDivElement;
  private readonly overlay: HTMLDivElement;
  private readonly tooltip: HTMLDivElement;
  private readonly keyEl: HTMLDivElement;
  private readonly keyToggle: HTMLButtonElement;
  private readonly keyList: HTMLUListElement;
  private readonly svg: Selection<SVGSVGElement, unknown, null, undefined>;
  private readonly titleEl: Selection<SVGTitleElement, unknown, null, undefined>;
  private readonly descEl: Selection<SVGDescElement, unknown, null, undefined>;
  private readonly clipRect: Selection<SVGRectElement, unknown, null, undefined>;
  private readonly plotG: G;
  private readonly plotBg: Selection<SVGRectElement, unknown, null, undefined>;
  private readonly frame: Selection<SVGRectElement, unknown, null, undefined>;
  private readonly gridG: G;
  private readonly gridLabelG: G;
  private readonly axesG: G;
  private readonly dataG: G;
  private readonly annoG: G;
  private readonly windG: G;
  private readonly highlightG: G;
  private readonly hoverPlotG: G;
  private readonly hoverAxesG: G;
  private readonly clipId: string;
  private readonly listeners = new Set<(h: SkewTHover | null) => void>();
  private readonly resizeObserver: ResizeObserver | null = null;

  private options: SkewTRenderOptions;
  private series: readonly SkewTSeries[] = [];
  private profiles = new Map<SkewTSeries, SeriesProfile>();
  private dataVersion = 0;
  private view: SkewTView = { ...CONTEXT_VIEW };
  private transform: SkewTTransform | null = null;
  private layout: Layout | null = null;
  private bgKey = '';
  private dataKey = '';
  private highlightTargets: SeriesTime[] = [];
  private hoverActive = false;
  private stickyHover = false;
  private keyboardIndex: number | null = null;
  private touch: TouchState | null = null;
  private rafId = 0;
  private drawn: Drawn = { ...NO_DRAWN };
  /** Data layer outline in plot pixels, sampled every few px, for placing the key. */
  private dataSamples: XY[] = [];
  private keySignature = '';
  /** Key glyphs as rendered, reused by the export legend. */
  private keyEntries: Array<{ item: KeyItem; glyph: SVGSVGElement }> = [];
  /** null: follow the default (open unless the chart is phone-narrow). */
  private keyOpen: boolean | null = null;
  /** Moist adiabat temperatures (one array per θw, sampled at the view's curve pressures). */
  private moistCache: { key: string; curves: number[][] } | null = null;

  constructor(container: HTMLElement, options?: Partial<SkewTRenderOptions>) {
    this.options = { ...DEFAULT_SKEWT_OPTIONS, ...options };
    this.clipId = `skewt-clip-${++instanceCounter}`;

    this.root = document.createElement('div');
    this.root.className = 'skewt';
    container.appendChild(this.root);

    this.svg = select(this.root).append('svg').attr('class', 'skewt-svg').attr('role', 'img').attr('tabindex', '0');
    this.titleEl = this.svg.append<SVGTitleElement>('title');
    this.descEl = this.svg.append<SVGDescElement>('desc');
    this.clipRect = this.svg.append('defs').append('clipPath').attr('id', this.clipId).append('rect');
    const clip = `url(#${this.clipId})`;

    this.plotG = this.svg.append('g').attr('class', 'skewt-plot');
    this.plotBg = this.plotG.append('rect').attr('class', 'skewt-plot-bg');
    this.gridG = this.plotG.append('g').attr('class', 'skewt-grid').attr('clip-path', clip);
    this.gridLabelG = this.plotG.append('g').attr('class', 'skewt-grid-labels').attr('clip-path', clip);
    this.frame = this.plotG.append('rect').attr('class', 'skewt-frame');
    this.axesG = this.plotG.append('g').attr('class', 'skewt-axes');
    this.dataG = this.plotG.append('g').attr('class', 'skewt-data').attr('clip-path', clip);
    this.annoG = this.plotG.append('g').attr('class', 'skewt-annotations');
    this.windG = this.plotG.append('g').attr('class', 'skewt-wind');
    this.highlightG = this.plotG.append('g').attr('class', 'skewt-highlight').attr('clip-path', clip);
    const hoverG = this.plotG.append('g').attr('class', 'skewt-hover');
    this.hoverPlotG = hoverG.append('g').attr('clip-path', clip);
    this.hoverAxesG = hoverG.append('g');

    this.overlay = document.createElement('div');
    this.overlay.className = 'skewt-overlay';
    this.root.appendChild(this.overlay);
    this.keyEl = document.createElement('div');
    this.keyEl.className = 'skewt-key';
    this.keyEl.hidden = true;
    this.keyToggle = document.createElement('button');
    this.keyToggle.type = 'button';
    this.keyToggle.className = 'skewt-key-toggle';
    this.keyToggle.innerHTML =
      '<span>Key</span><svg class="skewt-key-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5"/></svg>';
    this.keyList = document.createElement('ul');
    this.keyList.className = 'skewt-key-list';
    this.keyList.id = `${this.clipId}-key`;
    this.keyList.setAttribute('aria-label', 'Chart key');
    this.keyToggle.setAttribute('aria-controls', this.keyList.id);
    this.keyEl.append(this.keyToggle, this.keyList);
    this.root.appendChild(this.keyEl);
    this.tooltip = document.createElement('div');
    this.tooltip.className = 'skewt-tooltip';
    this.tooltip.hidden = true;
    this.root.appendChild(this.tooltip);

    this.keyToggle.addEventListener('click', this.onKeyToggle);
    this.overlay.addEventListener('pointerdown', this.onPointerDown);
    this.overlay.addEventListener('pointermove', this.onPointerMove);
    this.overlay.addEventListener('pointerup', this.onPointerUp);
    this.overlay.addEventListener('pointerleave', this.onPointerLeave);
    this.overlay.addEventListener('pointercancel', this.onPointerCancel);
    // Non-passive so a long press can stop the page from scrolling while scrubbing.
    this.overlay.addEventListener('touchmove', this.onTouchMove, { passive: false });
    this.overlay.addEventListener('contextmenu', this.onContextMenu);
    this.svg.node()!.addEventListener('keydown', this.onKeyDown);
    this.svg.node()!.addEventListener('blur', this.onBlur);
    document.addEventListener('pointerdown', this.onDocumentPointerDown, true);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.rafId) return;
        this.rafId = requestAnimationFrame(() => {
          this.rafId = 0;
          this.render();
        });
      });
      this.resizeObserver.observe(this.root);
    }
    this.render();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  setSeries(series: readonly SkewTSeries[]): void {
    this.series = series.slice();
    this.profiles = new Map(this.series.map((s) => [s, buildProfile(s)]));
    this.dataVersion++;
    this.render();
  }

  setOptions(options: Partial<SkewTRenderOptions>): void {
    this.options = { ...this.options, ...options };
    this.render();
  }

  getOptions(): SkewTRenderOptions {
    return { ...this.options };
  }

  getView(): SkewTView {
    return { ...this.view };
  }

  /** Mark each flight's level nearest to the given time (e.g. the samples the time series is on); null clears. */
  highlight(targets: readonly SeriesTime[] | null): void {
    this.highlightTargets = (targets ?? []).filter((x) => Number.isFinite(x.time));
    this.drawHighlight();
  }

  onHover(cb: (h: SkewTHover | null) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  resize(): void {
    this.render();
  }

  toSVG(): string {
    this.render();
    const src = this.svg.node()!;
    const clone = src.cloneNode(true) as SVGSVGElement;
    inlineComputedStyles(src, clone);
    clone.querySelectorAll('.skewt-hover, .skewt-highlight, [data-export-remove]').forEach((n) => n.remove());
    clone.removeAttribute('tabindex');
    clone.removeAttribute('style');

    const width = this.layout?.width ?? 0;
    let height = this.layout?.height ?? 0;
    const textStyle = getComputedStyle(src.querySelector('text') ?? src);
    const font = textStyle.fontFamily || 'sans-serif';
    const bg = this.resolveBackground();
    const legend = this.buildExportLegend(width, font);
    if (legend) {
      legend.node.setAttribute('transform', `translate(0,${height})`);
      clone.appendChild(legend.node);
      height += legend.height;
    }
    const bgRect = document.createElementNS(SVG_NS, 'rect');
    bgRect.setAttribute('width', String(width));
    bgRect.setAttribute('height', String(height));
    bgRect.setAttribute('style', `fill:${bg}`);
    clone.insertBefore(bgRect, clone.querySelector('.skewt-plot'));

    clone.setAttribute('xmlns', SVG_NS);
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));
    clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
    clone.setAttribute('font-family', font);
    return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(clone)}\n`;
  }

  destroy(): void {
    this.resizeObserver?.disconnect();
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.endTouch();
    document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
    this.listeners.clear();
    this.root.remove();
  }

  // -------------------------------------------------------------------------
  // Render pipeline
  // -------------------------------------------------------------------------

  private render(): void {
    const width = this.root.clientWidth;
    if (width < 80) return;
    let height = this.root.clientHeight;
    // No height from the page's CSS: fall back to a sensible aspect.
    if (height < 80) height = Math.round(Math.min(720, Math.max(320, width * 0.9)));

    const layout = this.computeLayout(width, height);
    const view = this.computeView(layout);
    const o = this.options;
    const t = createTransform(view, o.skew, layout.plotW, layout.plotH);
    this.layout = layout;
    this.view = view;
    this.transform = t;

    this.svg.attr('width', width).attr('height', height);
    this.plotG.attr('transform', `translate(${layout.left},${MARGIN_TOP})`);
    this.clipRect.attr('width', layout.plotW).attr('height', layout.plotH);
    this.plotBg.attr('width', layout.plotW).attr('height', layout.plotH);
    this.frame.attr('width', layout.plotW).attr('height', layout.plotH);
    Object.assign(this.overlay.style, {
      left: `${layout.left}px`,
      top: `${MARGIN_TOP}px`,
      width: `${layout.plotW}px`,
      height: `${layout.plotH}px`,
    });

    const detail = this.detail(view);
    const bgKey = JSON.stringify([
      view,
      layout,
      o.skew,
      detail,
      o.showDryAdiabats,
      o.showMoistAdiabats,
      o.showMixingRatio,
      o.altitudeUnit,
    ]);
    const dataKey = JSON.stringify([
      view,
      layout,
      o.skew,
      o.altitudeUnit,
      this.dataVersion,
      o.showDewpoint,
      o.showRawTemperature,
      o.showExcluded,
      o.showWind,
      o.parcel,
    ]);
    if (bgKey !== this.bgKey) {
      this.bgKey = bgKey;
      this.drawBackground(t, view, layout, detail);
    }
    if (dataKey !== this.dataKey) {
      this.dataKey = dataKey;
      this.drawData(t, view, layout);
      this.drawWind(t, view, layout);
      this.updateAria();
      this.clearHover();
      this.keyboardIndex = null;
    }
    const keySignature = `${this.bgKey}|${this.dataKey}`;
    if (keySignature !== this.keySignature) {
      this.keySignature = keySignature;
      this.updateKey(layout);
    }
    this.drawHighlight();
  }

  private computeLayout(width: number, height: number): Layout {
    const narrow = width < NARROW_WIDTH;
    const left = narrow ? MARGIN_LEFT_NARROW : MARGIN_LEFT;
    const axisRight = narrow ? AXIS_RIGHT_NARROW : AXIS_RIGHT;
    const barb = this.options.showWind ? this.barbColumns(narrow ? 14 : 18) : null;
    const barbW = barb?.width ?? 0;
    const plotW = Math.max(40, width - left - axisRight - barbW);
    const plotH = Math.max(40, height - MARGIN_TOP - MARGIN_BOTTOM);
    return {
      width,
      height,
      left,
      axisRight,
      plotW,
      plotH,
      barb: barb ? { ...barb, x0: plotW + axisRight } : null,
    };
  }

  /**
   * One barb column per visible flight with wind, spaced by how far each
   * flight's barbs actually reach sideways, so neighbouring columns never run
   * into each other (a westerly's staff points at the next column to the left)
   * and calm or north-south winds keep the strip narrow.
   */
  private barbColumns(length: number): Omit<BarbStrip, 'x0'> | null {
    const flights = this.visibleSeries().flatMap((s) => {
      const winds = s.sounding.winds.filter(isValidWind).map((w) => ({ direction: w.direction, speedKt: w.speed * KT_PER_MS }));
      return winds.length > 0 ? [{ seriesId: s.sounding.id, reach: barbReach(winds, length) }] : [];
    });
    if (flights.length === 0) return null;
    const { x, width } = layoutBarbColumns(
      flights.map((f) => f.reach),
      BARB_PAD,
      BARB_CLEARANCE,
      BARB_MIN_GAP * length,
    );
    return { width: Math.ceil(width), length, columns: flights.map((f, j) => ({ seriesId: f.seriesId, x: round2(x[j]!) })) };
  }

  private computeView(layout: Layout): SkewTView {
    const o = this.options;
    const v = o.view;
    if (v && v.pMax > v.pMin && v.pMin > 0 && v.tMax > v.tMin) return { ...v };
    const points = collectFitPoints(this.series, o.showDewpoint, o.showRawTemperature);
    const parcel = o.parcel;
    if (parcel && Number.isFinite(parcel.temperature) && parcel.pressure > 0) {
      points.push({ t: parcel.temperature, p: parcel.pressure });
    }
    if (o.mode === 'context') return contextViewForPoints(points, o.skew);
    return fitViewToPoints(points, o.skew, layout.plotW / layout.plotH);
  }

  /** Grid density family: explicit views count as "fit" when they are zoomed in. */
  private detail(view: SkewTView): Detail {
    if (this.options.view) return view.pMax - view.pMin <= 250 ? 'fit' : 'context';
    return this.options.mode;
  }

  private visibleSeries(): SkewTSeries[] {
    return this.series.filter((s) => s.visible);
  }

  // -------------------------------------------------------------------------
  // Background: reference lines and axes
  // -------------------------------------------------------------------------

  private drawBackground(t: SkewTTransform, view: SkewTView, layout: Layout, detail: Detail): void {
    this.gridG.node()!.replaceChildren();
    this.gridLabelG.node()!.replaceChildren();
    this.axesG.node()!.replaceChildren();
    Object.assign(this.drawn, { zeroIsotherm: false, dry: false, moist: false, mixing: false });
    const { plotW: W, plotH: H } = layout;
    const K = this.options.skew;
    const lnSpan = Math.log(view.pMax / view.pMin);
    const sx = W / (view.tMax - view.tMin);
    const sy = H / lnSpan;
    const ps = logSpaced(view.pMax, view.pMin, CURVE_SAMPLES);
    const path = line<XY>();
    const curve = (temps: readonly number[]): string | null =>
      path(ps.map((p, i): XY => [t.x(temps[i] ?? NaN, p), t.y(p)]).filter(finiteXY));

    const isobarG = this.gridG.append('g').attr('class', 'skewt-isobars');
    const isoG = this.gridG.append('g').attr('class', 'skewt-isotherms');
    const dryG = this.gridG.append('g').attr('class', 'skewt-dry-adiabats');
    const moistG = this.gridG.append('g').attr('class', 'skewt-moist-adiabats');
    const mixG = this.gridG.append('g').attr('class', 'skewt-mixing-ratios');
    const zeroG = this.gridG.append('g');

    // Isobars + left axis (hPa).
    const pxForPressureStep = (s: number): number => sy * Math.log(view.pMax / (view.pMax - s));
    const isobarStep = chooseStep([5, 10, 20, 25, 50, 100, 200], detail === 'fit' ? 10 : 50, pxForPressureStep, MIN_LINE_PX);
    for (const p of stepTicks(view.pMin, view.pMax, isobarStep)) {
      if (p <= view.pMin || p >= view.pMax) continue;
      const y = t.y(p);
      isobarG.append('line').attr('class', 'skewt-isobar').attr('x1', 0).attr('x2', W).attr('y1', y).attr('y2', y);
    }
    const isobarLabelStep = chooseStep(
      multiplesOf([5, 10, 20, 25, 50, 100, 200, 500], isobarStep),
      isobarStep,
      pxForPressureStep,
      MIN_TICK_LABEL_PX,
    );
    const left = this.axesG.append('g').attr('class', 'skewt-axis skewt-axis-pressure');
    for (const p of stepTicks(view.pMin, view.pMax, isobarLabelStep)) {
      const y = t.y(p);
      left.append('line').attr('class', 'skewt-tick').attr('x1', -4).attr('x2', 0).attr('y1', y).attr('y2', y);
      left.append('text').attr('x', -7).attr('y', y).attr('text-anchor', 'end').attr('dominant-baseline', 'central').text(fmtInt(p));
    }
    left.append('text').attr('class', 'skewt-axis-title').attr('x', -7).attr('y', -12).attr('text-anchor', 'end').text('hPa');

    // Right axis: ISA pressure altitude.
    const unit = this.options.altitudeUnit;
    const mPerUnit = unit === 'ft' ? M_PER_FT : 1;
    const hBottom = isaAltitude(view.pMax) / mPerUnit;
    const hTop = isaAltitude(view.pMin) / mPerUnit;
    const yOfH = (h: number): number => t.y(isaPressure(h * mPerUnit));
    const altCandidates = unit === 'ft' ? [50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000] : [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
    const altMin = detail === 'fit' ? (unit === 'ft' ? 500 : 100) : unit === 'ft' ? 2000 : 1000;
    const altStep = chooseStep(altCandidates, altMin, (s) => yOfH(hBottom) - yOfH(hBottom + s), 18);
    const right = this.axesG.append('g').attr('class', 'skewt-axis skewt-axis-altitude');
    for (const h of stepTicks(hBottom, hTop, altStep)) {
      const y = yOfH(h);
      right.append('line').attr('class', 'skewt-tick').attr('x1', W).attr('x2', W + 4).attr('y1', y).attr('y2', y);
      right.append('text').attr('x', W + 7).attr('y', y).attr('dominant-baseline', 'central').text(fmtInt(h));
    }
    // Not true height: say so where the pointer can find it (the key repeats it for touch).
    const altTitle = right.append('g').attr('class', 'skewt-axis-title-group');
    altTitle.append('title').text(ISA_NOTE);
    altTitle.append('text').attr('class', 'skewt-axis-title').attr('x', W + 7).attr('y', -12).text(`${unit} ISA`);

    // Isotherms (0 °C emphasised) with labels along the bottom and top edges.
    const shift = K * lnSpan;
    const isoStep = chooseStep([1, 2, 5, 10, 20], detail === 'fit' ? 1 : 10, (s) => perpendicularSpacing(sx * s, (sx * K) / sy), MIN_LINE_PX);
    const tLo = Math.min(view.tMin, view.tMin - shift);
    const tHi = Math.max(view.tMax, view.tMax - shift);
    for (const T of stepTicks(tLo, tHi, isoStep)) {
      if (T === 0) this.drawn.zeroIsotherm = true;
      (T === 0 ? zeroG : isoG)
        .append('line')
        .attr('class', T === 0 ? 'skewt-isotherm is-zero' : 'skewt-isotherm')
        .attr('x1', t.x(T, view.pMax))
        .attr('y1', H)
        .attr('x2', t.x(T, view.pMin))
        .attr('y2', 0);
    }
    const isoLabelStep = chooseStep(ISOTHERM_LABEL_STEPS[isoStep] ?? [isoStep], isoStep, (s) => sx * s, 30);
    const isoLabels = this.axesG.append('g').attr('class', 'skewt-axis skewt-axis-temperature');
    const isoLabel = (T: number, x: number, y: number): void => {
      if (x < 10 || x > W - 10) return;
      isoLabels
        .append('text')
        .attr('class', T === 0 ? 'skewt-iso-label is-zero' : 'skewt-iso-label')
        .attr('x', x)
        .attr('y', y)
        .attr('text-anchor', 'middle')
        .attr('dominant-baseline', 'central')
        .text(fmtInt(T));
    };
    for (const T of stepTicks(view.tMin, view.tMax, isoLabelStep)) isoLabel(T, t.x(T, view.pMax), H + 14);
    for (const T of stepTicks(view.tMin - shift, view.tMax - shift, isoLabelStep)) isoLabel(T, t.x(T, view.pMin), -12);
    isoLabels.append('text').attr('class', 'skewt-axis-title').attr('x', W + 7).attr('y', H + 14).attr('dominant-baseline', 'central').text('°C');

    // Geometry at the centre of the view, used to estimate on-screen spacing.
    const pc = Math.sqrt(view.pMax * view.pMin);
    const tMidK = (view.tMin + view.tMax) / 2 - K * Math.log(view.pMax / pc) + ZERO_C;

    if (this.options.showDryAdiabats) {
      const range = cornerRange(view, K, (tc, p) => potentialTemperature(p, tc) - ZERO_C);
      const slope = (sx * (K - KAPPA * tMidK)) / sy;
      const step = chooseStep(
        [1, 2, 5, 10, 20],
        detail === 'fit' ? 1 : 10,
        (s) => perpendicularSpacing(sx * s * Math.pow(pc / 1000, KAPPA), slope),
        MIN_LINE_PX,
      );
      for (const thetaC of stepTicks(range.min, range.max, step)) {
        const d = curve(ps.map((p) => dryAdiabatTemperature(thetaC + ZERO_C, p)));
        if (!d) continue;
        dryG.append('path').attr('class', 'skewt-dry').attr('d', d);
        this.drawn.dry = true;
      }
    }

    if (this.options.showMoistAdiabats) {
      const slope = (sx * (K - pc * moistLapseDTdp(pc, tMidK))) / sy;
      const step = chooseStep(
        [1, 2, 5, 10],
        detail === 'fit' ? 1 : 5,
        (s) => perpendicularSpacing(sx * s * 0.9, slope),
        MIN_LINE_PX,
      );
      for (const temps of this.moistCurves(view, K, step, ps)) {
        const d = curve(temps);
        if (!d) continue;
        moistG.append('path').attr('class', 'skewt-moist').attr('d', d);
        this.drawn.moist = true;
      }
    }

    if (this.options.showMixingRatio) {
      const range = cornerRange(view, K, (tc, p) => 1000 * saturationMixingRatio(p, tc));
      const values = (detail === 'fit' ? MR_FIT : MR_CONTEXT).filter((w) => w >= range.min && w <= range.max);
      const labelY = H - 8;
      const pLabel = t.invert(0, labelY).p;
      const pAbove = pLabel * 0.97;
      let lastX = -Infinity;
      let lastLabelRight = -Infinity;
      let unitShown = false;
      for (const w of values) {
        const x0 = t.x(temperatureAtMixingRatio(w, pLabel), pLabel);
        const x1 = t.x(temperatureAtMixingRatio(w, pAbove), pAbove);
        const slope = (x1 - x0) / (t.y(pAbove) - labelY);
        if (perpendicularSpacing(x0 - lastX, slope) < MIN_LINE_PX) continue;
        lastX = x0;
        const d = curve(ps.map((p) => temperatureAtMixingRatio(w, p)));
        if (d) {
          mixG.append('path').attr('class', 'skewt-mixing').attr('d', d);
          this.drawn.mixing = true;
        }
        const text = unitShown ? fmtNumber(w) : `${fmtNumber(w)} g/kg`;
        const textW = text.length * 5.6;
        const lx = unitShown ? x0 - textW / 2 : x0 + 3;
        if (lx < 4 || lx + textW > W - 4 || lx < lastLabelRight + 6) continue;
        this.gridLabelG
          .append('text')
          .attr('class', 'skewt-mixing-label')
          .attr('x', lx)
          .attr('y', labelY)
          .attr('dominant-baseline', 'central')
          .text(text);
        lastLabelRight = lx + textW;
        unitShown = true;
      }
    }
  }

  /** Moist adiabats labelled by θw (°C at 1000 hPa) every `step` across the view; cached per view. */
  private moistCurves(view: SkewTView, skew: number, step: number, ps: readonly number[]): number[][] {
    const key = JSON.stringify([view, skew, step, ps.length]);
    if (this.moistCache?.key === key) return this.moistCache.curves;
    const range = cornerRange(view, skew, (tc, p) => moistAdiabat(tc, p, [1000])[0] ?? NaN);
    const curves = stepTicks(range.min, range.max, step).map((thetaW) => moistAdiabat(thetaW, 1000, ps));
    this.moistCache = { key, curves };
    return curves;
  }

  // -------------------------------------------------------------------------
  // Data layer
  // -------------------------------------------------------------------------

  private drawData(t: SkewTTransform, view: SkewTView, layout: Layout): void {
    this.dataG.node()!.replaceChildren();
    this.annoG.node()!.replaceChildren();
    Object.assign(this.drawn, { series: 0, lagCorrected: false, dewpoint: false, raw: false, excluded: false, parcel: false });
    this.dataSamples = [];
    const o = this.options;
    if (o.parcel) this.drawParcel(o.parcel, t, view, layout);

    const tempXY = (l: SoundingLevel): XY => [t.x(l.temperature, l.pressure), t.y(l.pressure)];
    const rawXY = (l: SoundingLevel): XY => [t.x(l.rawTemperature, l.pressure), t.y(l.pressure)];
    const hasDew = (l: SoundingLevel): boolean => l.dewpoint !== null && Number.isFinite(l.dewpoint);
    const dewXY = (l: SoundingLevel): XY => [t.x(l.dewpoint ?? NaN, l.pressure), t.y(l.pressure)];
    const path = line<XY>();
    // One sub-path per run, so the line breaks where excluded levels leave a
    // hole; a level without the quantity (no dewpoint) breaks it too.
    const runsPath = (
      runs: readonly SoundingLevel[][],
      xy: (l: SoundingLevel) => XY,
      has: (l: SoundingLevel) => boolean = () => true,
    ): string => {
      let d = '';
      for (const run of runs) {
        let pts: XY[] = [];
        for (const l of run) {
          if (has(l)) {
            pts.push(xy(l));
            continue;
          }
          d += this.sampledPath(path, pts);
          pts = [];
        }
        d += this.sampledPath(path, pts);
      }
      return d;
    };

    for (const s of this.visibleSeries()) {
      const g = this.dataG
        .append('g')
        .attr('class', 'skewt-series')
        .attr('data-series-id', s.sounding.id)
        .style('color', s.color);
      if (o.showExcluded) {
        const ex = g.append('g').attr('class', 'skewt-excluded-levels');
        for (const l of s.sounding.levels) {
          if (l.included || !isPlottable(l)) continue;
          const [cx, cy] = tempXY(l);
          ex.append('circle').attr('class', 'skewt-excluded').attr('r', 3).attr('cx', cx).attr('cy', cy);
          this.dataSamples.push([cx, cy]);
          this.drawn.excluded = true;
        }
      }
      const { levels, runs } = this.profile(s);
      if (levels.length === 0) continue;
      this.drawn.series++;
      const lagCorrected = levels.some((l) => Math.abs(l.temperature - l.rawTemperature) > 0.05);
      if (lagCorrected) this.drawn.lagCorrected = true;
      if (o.showRawTemperature && lagCorrected && levels.every((l) => Number.isFinite(l.rawTemperature))) {
        g.append('path').attr('class', 'skewt-raw').attr('d', runsPath(runs, rawXY));
        this.drawn.raw = true;
      }
      if (o.showDewpoint) {
        const d = runsPath(runs, dewXY, hasDew);
        if (d) {
          g.append('path').attr('class', 'skewt-dewpoint').attr('d', d);
          this.drawn.dewpoint = true;
        }
      }
      g.append('path').attr('class', 'skewt-temp').attr('d', runsPath(runs, tempXY));
      const markers = g.append('g').attr('class', 'skewt-markers');
      for (const l of levels) {
        const [cx, cy] = tempXY(l);
        markers.append('circle').attr('class', 'skewt-marker').attr('r', 2.5).attr('cx', cx).attr('cy', cy);
      }
    }
  }

  /** Path data for a polyline ('' when empty), recording its outline for placing the key. */
  private sampledPath(path: Line<XY>, pts: readonly XY[]): string {
    if (pts.length === 0) return '';
    samplePolyline(pts, this.dataSamples);
    return path(pts) ?? '';
  }

  private drawParcel(parcel: ParcelSpec, t: SkewTTransform, view: SkewTView, layout: Layout): void {
    const p0 = parcel.pressure;
    const t0 = parcel.temperature;
    const td0 = Math.min(parcel.dewpoint, t0);
    if (![p0, t0, td0].every(Number.isFinite) || p0 <= view.pMin) return;
    const top = view.pMin;
    const l = lcl(p0, t0, td0);
    const ps = logSpaced(p0, top, 60);
    if (l.pressure < p0 && l.pressure > top) {
      ps.push(l.pressure);
      ps.sort((a, b) => b - a);
    }
    const temps = parcelProfile(p0, t0, td0, ps);
    const g = this.dataG.append('g').attr('class', 'skewt-parcel-group');
    const path = line<XY>();
    const pts = ps.map((p, i): XY => [t.x(temps[i] ?? NaN, p), t.y(p)]).filter(finiteXY);
    // Constant mixing-ratio guide from the parcel dewpoint up to the LCL.
    const w = 1000 * mixingRatio(saturationVaporPressure(td0), p0);
    const guideTop = Math.max(l.pressure, top);
    if (guideTop < p0) {
      const guide = logSpaced(p0, guideTop, 16).map((p): XY => [t.x(temperatureAtMixingRatio(w, p), p), t.y(p)]);
      g.append('path').attr('class', 'skewt-parcel-moisture').attr('d', this.sampledPath(path, guide.filter(finiteXY)));
    }
    g.append('path').attr('class', 'skewt-parcel').attr('d', this.sampledPath(path, pts));
    this.drawn.parcel = true;

    const W = layout.plotW;
    const alt = this.fmtAltitude(isaAltitude(l.pressure));
    if (l.pressure > top && l.pressure <= view.pMax) {
      const x = t.x(l.temperature, l.pressure);
      const y = t.y(l.pressure);
      g.append('line').attr('class', 'skewt-lcl-tick').attr('x1', x - 8).attr('x2', x + 8).attr('y1', y).attr('y2', y);
      const text = `LCL ${alt} ISA`; // same reference as the right axis
      const textW = text.length * 6.4;
      const right = x + 11 + textW <= W;
      sampleRect(right ? x + 11 : x - 11 - textW, y - 7, textW, 14, this.dataSamples);
      this.annoG
        .append('text')
        .attr('class', 'skewt-lcl-label')
        .attr('x', right ? x + 11 : x - 11)
        .attr('y', y)
        .attr('text-anchor', right ? 'start' : 'end')
        .attr('dominant-baseline', 'central')
        .text(text);
    } else if (l.pressure <= top) {
      const last = pts[pts.length - 1];
      const x = Math.min(W - 6, Math.max(6, last ? last[0] : W / 2));
      const textW = (alt.length + 7) * 6.4;
      sampleRect(x > W / 2 ? x - textW : x, 5, textW, 14, this.dataSamples);
      this.annoG
        .append('text')
        .attr('class', 'skewt-lcl-label')
        .attr('x', x)
        .attr('y', 12)
        .attr('text-anchor', x > W / 2 ? 'end' : 'start')
        .attr('dominant-baseline', 'central')
        .text(`LCL ${alt} ISA ↑`);
    }
  }

  private drawWind(t: SkewTTransform, view: SkewTView, layout: Layout): void {
    this.windG.node()!.replaceChildren();
    const b = layout.barb;
    if (!b) return;
    const windTitle = this.windG.append('g').attr('class', 'skewt-axis-title-group');
    windTitle
      .append('title')
      .text("Wind barbs in knots: the vario's own wind estimate, averaged per 100 m. It is one slowly updated fit, so neighbouring barbs are not independent.");
    windTitle
      .append('text')
      .attr('class', 'skewt-axis-title')
      .attr('x', b.x0 + b.width / 2)
      .attr('y', -12)
      .attr('text-anchor', 'middle')
      .text('kt');
    for (const col of b.columns) {
      const s = this.series.find((x) => x.visible && x.sounding.id === col.seriesId);
      if (!s) continue;
      const cx = b.x0 + col.x;
      const g = this.windG.append('g').attr('class', 'skewt-barbs').style('color', s.color);
      const winds = s.sounding.winds
        .filter((w) => isValidWind(w) && w.pressure <= view.pMax && w.pressure >= view.pMin)
        .sort((a, c) => c.pressure - a.pressure);
      let lastY = Infinity;
      for (const w of winds) {
        const y = t.y(w.pressure);
        if (lastY - y < b.length * 0.7) continue; // thin out crowded bins
        lastY = y;
        const kt = w.speed * KT_PER_MS;
        g.append('path')
          .attr('class', barbParts(kt).calm ? 'skewt-barb is-calm' : 'skewt-barb')
          .attr('transform', `translate(${cx},${round2(y)})`)
          .attr('d', barbPath(w.direction, kt, b.length));
      }
    }
  }

  private drawHighlight(): void {
    this.highlightG.node()!.replaceChildren();
    const t = this.transform;
    const layout = this.layout;
    if (this.highlightTargets.length === 0 || !t || !layout) return;
    const o = this.options;
    let crosshair = false;
    for (const { seriesId, time } of this.highlightTargets) {
      const s = this.visibleSeries().find((x) => x.sounding.id === seriesId);
      if (!s) continue;
      const levels = s.sounding.levels.filter((l) => (l.included || o.showExcluded) && isPlottable(l));
      const first = levels[0];
      const last = levels[levels.length - 1];
      if (!first || !last || time < first.time - 60_000 || time > last.time + 60_000) continue;
      let best = first;
      for (const l of levels) if (Math.abs(l.time - time) < Math.abs(best.time - time)) best = l;
      // One crosshair, through the first (primary) flight; the others just get markers.
      if (!crosshair) {
        const y = t.y(best.pressure);
        this.highlightG.append('line').attr('class', 'skewt-crosshair').attr('x1', 0).attr('x2', layout.plotW).attr('y1', y).attr('y2', y);
        crosshair = true;
      }
      this.appendLevelMarkers(this.highlightG, s, best, t);
    }
  }

  private appendLevelMarkers(g: G, s: SkewTSeries, l: SoundingLevel, t: SkewTTransform): void {
    const mg = g.append('g').style('color', s.color);
    const y = t.y(l.pressure);
    if (this.options.showDewpoint && l.dewpoint !== null && Number.isFinite(l.dewpoint)) {
      mg.append('circle').attr('class', 'skewt-hover-marker is-dewpoint').attr('r', 4.5).attr('cx', t.x(l.dewpoint, l.pressure)).attr('cy', y);
    }
    mg.append('circle').attr('class', 'skewt-hover-marker').attr('r', 5).attr('cx', t.x(l.temperature, l.pressure)).attr('cy', y);
  }

  // -------------------------------------------------------------------------
  // Hover
  // -------------------------------------------------------------------------

  // Touch: the overlay allows vertical page panning (touch-action: pan-y), so a
  // swipe over the chart scrolls the page. A tap reads the level and stays
  // until the next tap elsewhere; holding still for LONG_PRESS_MS claims the
  // touch so dragging then scrubs up and down the profile instead of scrolling.

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse') {
      try {
        this.overlay.setPointerCapture(e.pointerId);
      } catch {
        // Capture is best-effort (fails for synthetic events).
      }
    }
    if (e.pointerType === 'touch') {
      this.endTouch();
      const touch: TouchState = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: null, scrubbing: false };
      touch.timer = setTimeout(() => {
        touch.timer = null;
        touch.scrubbing = true;
        this.root.classList.add('is-scrubbing');
      }, LONG_PRESS_MS);
      this.touch = touch;
    }
    this.handlePointer(e);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const touch = this.touch;
    if (touch?.timer && e.pointerId === touch.id && Math.hypot(e.clientX - touch.x, e.clientY - touch.y) > LONG_PRESS_SLOP_PX) {
      // Moving before the long press: a pan (the browser takes vertical ones).
      clearTimeout(touch.timer);
      touch.timer = null;
    }
    this.handlePointer(e);
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.pointerId === this.touch?.id) this.endTouch();
  };

  private readonly onPointerLeave = (e: PointerEvent): void => {
    if (e.pointerType === 'mouse') this.clearHover();
  };

  private readonly onPointerCancel = (): void => {
    // The browser took the touch for scrolling: the reading is no longer wanted.
    this.endTouch();
    this.clearHover();
  };

  private readonly onTouchMove = (e: TouchEvent): void => {
    if (this.touch?.scrubbing && e.cancelable) e.preventDefault();
  };

  private readonly onContextMenu = (e: Event): void => {
    // A long press is a scrub, not a request for the context menu.
    if (this.touch) e.preventDefault();
  };

  private endTouch(): void {
    if (this.touch?.timer) clearTimeout(this.touch.timer);
    this.touch = null;
    this.root.classList.remove('is-scrubbing');
  }

  private readonly onDocumentPointerDown = (e: PointerEvent): void => {
    if (this.stickyHover && !(e.target instanceof Node && this.root.contains(e.target))) this.clearHover();
  };

  private readonly onBlur = (): void => {
    if (this.keyboardIndex !== null) this.clearHover();
  };

  private handlePointer(e: PointerEvent): void {
    const t = this.transform;
    if (!t) return;
    // A captured touch keeps reporting after the finger leaves the plot: pin it to the edge.
    const [rawX, rawY] = pointer(e, this.overlay);
    const px = clamp(rawX, 0, t.width);
    const py = clamp(rawY, 0, t.height);
    const { t: tCursor, p } = t.invert(px, py);
    this.keyboardIndex = null;
    this.stickyHover = e.pointerType !== 'mouse';
    this.showHover(p, tCursor, { px, py, touch: e.pointerType === 'touch' });
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!KEYS.has(e.key)) return;
    if (e.key === 'Escape') {
      this.clearHover();
      return;
    }
    const pressures = this.levelPressures();
    const n = pressures.length;
    if (n === 0) return;
    e.preventDefault();
    let i = this.keyboardIndex ?? -1;
    const start = i < 0;
    switch (e.key) {
      case 'ArrowUp':
        i = start ? 0 : i + 1;
        break;
      case 'ArrowDown':
        i = start ? 0 : i - 1;
        break;
      case 'PageUp':
        i = start ? 0 : i + 10;
        break;
      case 'PageDown':
        i = start ? 0 : i - 10;
        break;
      case 'Home':
        i = 0;
        break;
      case 'End':
        i = n - 1;
        break;
    }
    i = Math.max(0, Math.min(n - 1, i));
    this.keyboardIndex = i;
    this.stickyHover = false;
    this.showHover(pressures[i]!, NaN, null);
  };

  /** Distinct pressures of every visible included level, bottom (high p) first. */
  private levelPressures(): number[] {
    const set = new Set<number>();
    for (const s of this.visibleSeries()) for (const l of this.profile(s).levels) set.add(Math.round(l.pressure * 100) / 100);
    return [...set].sort((a, b) => b - a);
  }

  private profile(s: SkewTSeries): SeriesProfile {
    let profile = this.profiles.get(s);
    if (!profile) {
      profile = buildProfile(s);
      this.profiles.set(s, profile);
    }
    return profile;
  }

  private nearestLevels(p: number, tCursor: number): Match[] {
    const t = this.transform;
    if (!t) return [];
    const yc = t.y(p);
    const xc = Number.isFinite(tCursor) ? t.x(tCursor, p) : NaN;
    const out: Match[] = [];
    for (const s of this.visibleSeries()) {
      const { levels, pressures } = this.profile(s);
      let best: SoundingLevel | null = null;
      let bestScore = Infinity;
      for (const l of levels) {
        // Nearest by pressure; a little horizontal weight picks the right
        // pass when a flight crosses the same height more than once.
        const dy = Math.abs(t.y(l.pressure) - yc);
        const dx = Number.isFinite(xc) ? Math.abs(t.x(l.temperature, l.pressure) - xc) : 0;
        const score = dy + 0.25 * dx;
        if (score < bestScore) {
          bestScore = score;
          best = l;
        }
      }
      if (!best) continue;
      // Close to the cursor, or inside the profile with levels on both sides
      // (sparse levels can be far apart), but not across a hole in it.
      if (Math.abs(t.y(best.pressure) - yc) <= HOVER_TOLERANCE_PX || coversPressure(pressures, p)) {
        out.push({ series: s, level: best, score: this.markerScore(best, yc, xc) });
      }
    }
    return out;
  }

  /** Like the level-picking score, but the dewpoint marker counts too when it is drawn. */
  private markerScore(l: SoundingLevel, yc: number, xc: number): number {
    const t = this.transform!;
    const dy = Math.abs(t.y(l.pressure) - yc);
    if (!Number.isFinite(xc)) return dy;
    let dx = Math.abs(t.x(l.temperature, l.pressure) - xc);
    if (this.options.showDewpoint && l.dewpoint !== null && Number.isFinite(l.dewpoint)) {
      dx = Math.min(dx, Math.abs(t.x(l.dewpoint, l.pressure) - xc));
    }
    return dy + 0.25 * dx;
  }

  private showHover(pCursor: number, tCursor: number, anchor: PointerAnchor | null): void {
    const t = this.transform;
    const layout = this.layout;
    if (!t || !layout) return;
    const { plotW: W, plotH: H } = layout;
    const matches = this.nearestLevels(pCursor, tCursor);
    const first = matches[0];
    // Snap to the level when there is a single flight to read. With several,
    // stay at the cursor (or the pressure the keyboard stepped to) and mark
    // each flight's nearest level, so every step moves the crosshair.
    const snap = first !== undefined && this.visibleSeries().length === 1;
    const p = snap ? first.level.pressure : pCursor;
    const y = t.y(p);
    let tAt = NaN;
    if (anchor) tAt = t.invert(anchor.px, y).t;
    else if (first) {
      // Keyboard: the isotherm through the level stepped to.
      let at = first;
      for (const m of matches) if (Math.abs(m.level.pressure - p) < Math.abs(at.level.pressure - p)) at = m;
      tAt = at.level.temperature;
    }

    this.hoverPlotG.node()!.replaceChildren();
    this.hoverAxesG.node()!.replaceChildren();
    this.hoverActive = true;
    this.hoverPlotG.append('line').attr('class', 'skewt-crosshair').attr('x1', 0).attr('x2', W).attr('y1', y).attr('y2', y);
    if (Number.isFinite(tAt)) {
      this.hoverPlotG
        .append('line')
        .attr('class', 'skewt-crosshair is-isotherm')
        .attr('x1', t.x(tAt, this.view.pMax))
        .attr('y1', H)
        .attr('x2', t.x(tAt, this.view.pMin))
        .attr('y2', 0);
    }
    for (const m of matches) this.appendLevelMarkers(this.hoverPlotG, m.series, m.level, t);

    this.badge(-3, y, fmtInt(p), 'end', layout);
    this.badge(W + 3, y, fmtInt(toUnit(isaAltitude(p), this.options.altitudeUnit)), 'start', layout);
    if (Number.isFinite(tAt)) {
      const xb = t.x(tAt, this.view.pMax);
      const xt = t.x(tAt, this.view.pMin);
      const label = `${fmtFixed(tAt, 1)}°`;
      if (xb >= 0 && xb <= W) this.badge(xb, H + 14, label, 'middle', layout);
      else if (xt >= 0 && xt <= W) this.badge(xt, -12, label, 'middle', layout);
    }

    this.updateTooltip(p, matches, anchor, t);
    let primary: Match | null = null;
    for (const m of matches) if (!primary || m.score < primary.score) primary = m;
    const hover: SkewTHover = {
      pressure: p,
      temperatureAtCursor: tAt,
      nearest: matches.map((m) => ({ seriesId: m.series.sounding.id, level: m.level })),
      primarySeriesId: primary ? primary.series.sounding.id : null,
    };
    for (const cb of this.listeners) cb(hover);
  }

  private clearHover(): void {
    const wasActive = this.hoverActive;
    this.hoverPlotG.node()!.replaceChildren();
    this.hoverAxesG.node()!.replaceChildren();
    this.tooltip.hidden = true;
    this.hoverActive = false;
    this.stickyHover = false;
    this.keyboardIndex = null;
    if (wasActive) for (const cb of this.listeners) cb(null);
  }

  /** Small value tag on an axis (tooltip colours). */
  private badge(x: number, y: number, text: string, anchor: 'start' | 'end' | 'middle', layout: Layout): void {
    const w = text.length * 6.4 + 8;
    const h = 17;
    let x0 = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    x0 = Math.max(-layout.left + 1, Math.min(layout.plotW + layout.axisRight - w - 1, x0));
    const g = this.hoverAxesG.append('g').attr('class', 'skewt-readout');
    g.append('rect').attr('x', x0).attr('y', y - h / 2).attr('width', w).attr('height', h).attr('rx', 3);
    g.append('text')
      .attr('x', x0 + w / 2)
      .attr('y', y)
      .attr('text-anchor', 'middle')
      .attr('dominant-baseline', 'central')
      .text(text);
  }

  private updateTooltip(p: number, matches: readonly Match[], anchor: PointerAnchor | null, t: SkewTTransform): void {
    const tip = this.tooltip;
    const first = matches[0];
    // Opt-in, and never for touch, where the finger covers the chart.
    if (!first || anchor?.touch || !this.options.tooltip) {
      tip.hidden = true;
      return;
    }
    const o = this.options;
    tip.replaceChildren();
    tip.appendChild(el('div', 'skewt-tt-head', `${fmtFixed(p, 1)} hPa · ${this.fmtAltitude(isaAltitude(p))} ISA`));
    for (const m of matches) {
      const l = m.level;
      const row = el('div', 'skewt-tt-row');
      const key = el('span', 'skewt-tt-key');
      key.style.color = m.series.color;
      row.appendChild(key);
      const main = el('div', 'skewt-tt-main');
      main.appendChild(el('strong', 'skewt-tt-value', `${fmtFixed(l.temperature, 1)} °C`));
      if (o.showDewpoint && l.dewpoint !== null && Number.isFinite(l.dewpoint)) {
        main.appendChild(el('span', 'skewt-tt-sub', `Td ${fmtFixed(l.dewpoint, 1)} °C`));
      }
      if (l.relativeHumidity !== null && Number.isFinite(l.relativeHumidity)) {
        main.appendChild(el('span', 'skewt-tt-sub', `${fmtFixed(l.relativeHumidity, 0)}% RH`));
      }
      row.appendChild(main);
      row.appendChild(el('div', 'skewt-tt-label', m.series.sounding.label));
      const meta = [fmtClock(l.time, m.series.sounding.timezoneOffsetHours)];
      const wind = o.showWind ? nearestWind(m.series.sounding.winds, l.pressure) : null;
      if (wind) meta.push(`wind ${fmtWind(wind, o.windUnit)}`);
      row.appendChild(el('div', 'skewt-tt-meta', meta.join(' · ')));
      tip.appendChild(row);
    }
    tip.hidden = false;

    const ax = anchor ? anchor.px : t.x(first.level.temperature, first.level.pressure);
    const ay = anchor ? anchor.py : t.y(first.level.pressure);
    const rootW = this.root.clientWidth;
    const rootH = this.layout?.height ?? this.root.clientHeight;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const cx = (this.layout?.left ?? 0) + ax;
    const cy = MARGIN_TOP + ay;
    let x = cx + 16;
    if (x + tw > rootW - 4) x = cx - 16 - tw;
    let y = cy - th / 2;
    x = Math.max(4, Math.min(rootW - tw - 4, x));
    y = Math.max(4, Math.min(rootH - th - 4, y));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  // -------------------------------------------------------------------------
  // Key
  // -------------------------------------------------------------------------

  /** The line styles on the chart right now: data first, then reference lines. */
  private keyItems(): KeyItem[] {
    const d = this.drawn;
    if (d.series === 0) return [];
    const items: KeyItem[] = [
      { id: 'temp', label: 'Temperature', ...(d.lagCorrected ? { note: 'lag-corrected' } : {}), group: 'data' },
    ];
    if (d.dewpoint) items.push({ id: 'dew', label: 'Dewpoint', group: 'data' });
    if (d.raw) items.push({ id: 'raw', label: 'Logged temperature', note: 'uncorrected', group: 'data' });
    if (d.excluded) items.push({ id: 'excluded', label: 'Excluded reading', group: 'data' });
    if (d.parcel) items.push({ id: 'parcel', label: 'Lifted parcel', note: 'dotted: its mixing ratio up to the LCL', group: 'data' });
    items.push({ id: 'isotherm', label: 'Isotherm', group: 'reference' });
    if (d.zeroIsotherm) items.push({ id: 'zero', label: '0 °C isotherm', group: 'reference' });
    if (d.dry) items.push({ id: 'dry', label: 'Dry adiabat', group: 'reference' });
    if (d.moist) items.push({ id: 'moist', label: 'Moist adiabat', group: 'reference' });
    if (d.mixing) items.push({ id: 'mixing', label: 'Mixing ratio', note: 'g/kg', group: 'reference' });
    if (this.layout?.barb) items.push({ id: 'barb', label: 'Wind barb (vario estimate)', note: 'kt: half 5, full 10, flag 50', group: 'reference' });
    return items;
  }

  private updateKey(layout: Layout): void {
    const items = this.keyItems();
    this.keyEntries = [];
    this.keyList.replaceChildren();
    this.keyEl.hidden = items.length === 0;
    if (items.length === 0) return;
    let group: KeyItem['group'] | null = null;
    for (const item of items) {
      if (group !== null && item.group !== group) {
        const sep = el('li', 'skewt-key-sep');
        sep.setAttribute('aria-hidden', 'true');
        this.keyList.appendChild(sep);
      }
      group = item.group;
      const glyph = keyGlyph(item.id);
      const label = el('span', 'skewt-key-label', item.label);
      if (item.note) label.appendChild(el('span', 'skewt-key-note', item.note));
      const li = el('li', 'skewt-key-item');
      li.append(glyph, label);
      this.keyList.appendChild(li);
      this.keyEntries.push({ item, glyph });
    }
    const unit = this.options.altitudeUnit;
    const foot = el('li', 'skewt-key-foot', `${unit} ISA: standard-atmosphere pressure altitude, not true height`);
    foot.title = ISA_NOTE;
    this.keyList.appendChild(foot);
    this.placeKey(layout);
  }

  /**
   * Put the key where, open, it covers the least data (a corner if one is
   * free), and open it unless it would cover some or the chart is phone-narrow;
   * the reader's own choice from the toggle wins.
   */
  private placeKey(layout: Layout): void {
    const key = this.keyEl;
    key.style.maxWidth = `${Math.max(96, Math.min(KEY_MAX_W, layout.plotW - 2 * KEY_INSET))}px`;
    this.keyList.style.maxHeight = `${Math.max(48, layout.plotH - 2 * KEY_INSET - 30)}px`;
    this.keyList.hidden = false;
    const w = key.offsetWidth;
    const h = key.offsetHeight;
    const spot = findBoxSpot(this.dataSamples, layout.plotW, layout.plotH, w, h, KEY_INSET);
    const open = this.keyOpen ?? (layout.width >= NARROW_WIDTH && spot.covered === 0);
    this.keyList.hidden = !open;
    this.keyToggle.setAttribute('aria-expanded', String(open));
    key.dataset.corner = spot.corner;
    // Anchor the box by its nearest corner, so the toggle stays put as it opens and closes.
    const top = spot.corner[0] === 't';
    const leftSide = spot.corner[1] === 'l';
    Object.assign(key.style, {
      left: leftSide ? `${layout.left + spot.x}px` : '',
      right: leftSide ? '' : `${layout.width - layout.left - spot.x - w}px`,
      top: top ? `${MARGIN_TOP + spot.y}px` : '',
      bottom: top ? '' : `${layout.height - MARGIN_TOP - spot.y - h}px`,
    });
  }

  private readonly onKeyToggle = (): void => {
    const open = this.keyToggle.getAttribute('aria-expanded') !== 'true';
    this.keyOpen = open;
    this.keyList.hidden = !open;
    this.keyToggle.setAttribute('aria-expanded', String(open));
  };

  // -------------------------------------------------------------------------
  // Accessibility and export
  // -------------------------------------------------------------------------

  private updateAria(): void {
    const vis = this.visibleSeries();
    const v = this.view;
    const unit = this.options.altitudeUnit;
    const parts: string[] = [];
    let tLo = Infinity;
    let tHi = -Infinity;
    for (const s of vis) {
      const levels = this.profile(s).levels;
      if (levels.length === 0) {
        parts.push(`${s.sounding.label}: no included levels.`);
        continue;
      }
      const temps = levels.map((l) => l.temperature);
      const dews = levels.map((l) => l.dewpoint).filter((d): d is number => d !== null && Number.isFinite(d));
      const alts = levels.map((l) => toUnit(l.altitude, unit));
      tLo = Math.min(tLo, ...temps);
      tHi = Math.max(tHi, ...temps);
      let text =
        `${s.sounding.label}: ${levels.length} levels from ${fmtInt(Math.min(...alts))} to ${fmtInt(Math.max(...alts))} ${unit}, ` +
        `temperature ${fmtFixed(Math.min(...temps), 1)} to ${fmtFixed(Math.max(...temps), 1)} °C`;
      if (dews.length > 0) text += `, dewpoint ${fmtFixed(Math.min(...dews), 1)} to ${fmtFixed(Math.max(...dews), 1)} °C`;
      parts.push(`${text}.`);
    }
    const flights = `${vis.length} flight${vis.length === 1 ? '' : 's'}`;
    let label = `Skew-T log-P diagram, ${flights}, ${fmtInt(v.pMax)} to ${fmtInt(v.pMin)} hPa`;
    if (Number.isFinite(tLo)) label += `, temperatures ${fmtFixed(tLo, 1)} to ${fmtFixed(tHi, 1)} °C`;
    const parcel = this.options.parcel;
    if (parcel) {
      const l = lcl(parcel.pressure, parcel.temperature, Math.min(parcel.dewpoint, parcel.temperature));
      parts.push(
        `Parcel lifted from ${fmtInt(parcel.pressure)} hPa at ${fmtFixed(parcel.temperature, 1)} °C reaches its LCL at ${fmtInt(l.pressure)} hPa (${this.fmtAltitude(isaAltitude(l.pressure))} ISA pressure altitude).`,
      );
    }
    this.svg.attr('aria-label', label);
    this.titleEl.text('Skew-T log-P diagram');
    this.descEl.text(
      parts.length > 0
        ? parts.join(' ')
        : 'No flight data. Load an IGC file with temperature records to plot a sounding.',
    );
  }

  private resolveBackground(): string {
    for (let e: Element | null = this.root; e; e = e.parentElement) {
      const c = getComputedStyle(e).backgroundColor;
      if (c && !isTransparent(c)) return c;
    }
    return this.resolveColor('var(--bg)') ?? 'white';
  }

  /** Computed literal colour of any CSS colour expression, or null if unresolved. */
  private resolveColor(css: string): string | null {
    const token = /^var\((--[\w-]+)\)$/.exec(css.trim());
    if (token && getComputedStyle(this.root).getPropertyValue(token[1]!).trim() === '') return null;
    const probe = document.createElement('span');
    probe.style.color = 'transparent';
    probe.style.color = css;
    this.root.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c && !isTransparent(c) ? c : null;
  }

  /** Legend band appended under the exported image: the flights (the live app
   * lists them in its sidebar), then the same line styles as the on-chart key. */
  private buildExportLegend(width: number, font: string): { node: SVGGElement; height: number } | null {
    const vis = this.visibleSeries();
    if (vis.length === 0) return null;
    const fg = this.resolveColor('var(--fg)') ?? 'black';
    const muted = this.resolveColor('var(--fg-muted)') ?? fg;
    type Item = { text: string; ink: string; glyph: ((g: SVGGElement) => void) | null };
    const items: Item[] = vis.map((s) => {
      const color = this.resolveColor(s.color) ?? fg;
      return {
        text: s.sounding.label,
        ink: fg,
        glyph: (g: SVGGElement) => {
          const ln = document.createElementNS(SVG_NS, 'line');
          ln.setAttribute('x1', '1');
          ln.setAttribute('x2', String(KEY_GLYPH_W - 1));
          ln.setAttribute('y1', String(KEY_GLYPH_H / 2));
          ln.setAttribute('y2', String(KEY_GLYPH_H / 2));
          ln.setAttribute('style', `stroke:${color};stroke-width:2.25px;stroke-linecap:round`);
          g.appendChild(ln);
        },
      };
    });
    for (const { item, glyph } of this.keyEntries) {
      items.push({
        text: item.note ? `${item.label} (${item.note})` : item.label,
        ink: muted,
        glyph: (g: SVGGElement) => {
          // The live glyph's children, with the theme's resolved colours inlined.
          for (const child of Array.from(glyph.children)) {
            const copy = child.cloneNode(true) as Element;
            inlineComputedStyles(child, copy);
            g.appendChild(copy);
          }
        },
      });
    }
    items.push({ text: `${this.options.altitudeUnit} ISA = standard-atmosphere pressure altitude`, ink: muted, glyph: null });

    const g = document.createElementNS(SVG_NS, 'g');
    const rowH = 20;
    const x0 = this.layout?.left ?? 0;
    let x = x0;
    let y = 14;
    for (const it of items) {
      const keyW = it.glyph ? KEY_GLYPH_W + 6 : 0;
      const w = keyW + it.text.length * 6.6 + 18;
      if (x + w > width - 8 && x > x0) {
        x = x0;
        y += rowH;
      }
      if (it.glyph) {
        const gg = document.createElementNS(SVG_NS, 'g');
        gg.setAttribute('transform', `translate(${x},${y - KEY_GLYPH_H / 2})`);
        it.glyph(gg);
        g.appendChild(gg);
      }
      const tx = document.createElementNS(SVG_NS, 'text');
      tx.setAttribute('x', String(x + keyW));
      tx.setAttribute('y', String(y));
      tx.setAttribute('style', `fill:${it.ink};font-family:${font};font-size:12px;dominant-baseline:central`);
      tx.textContent = it.text;
      g.appendChild(tx);
      x += w;
    }
    return { node: g, height: y + 14 };
  }

  private fmtAltitude(m: number): string {
    const unit = this.options.altitudeUnit;
    return `${fmtInt(Math.round(toUnit(m, unit) / 10) * 10)} ${unit}`;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildProfile(s: SkewTSeries): SeriesProfile {
  const runs = profileRuns(s.sounding.levels);
  const levels = runs.flat();
  return { levels, runs, pressures: pressureIndex(levels) };
}

/** Push points along a polyline, at most `step` px apart, onto `out`. */
function samplePolyline(pts: readonly XY[], out: XY[], step = 6): void {
  pts.forEach((b, i) => {
    const a = i > 0 ? pts[i - 1]! : b;
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = i > 0 ? 1 : n; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  });
}

/** Push a grid of points covering a rectangle onto `out`. */
function sampleRect(x: number, y: number, w: number, h: number, out: XY[], step = 6): void {
  for (let i = 0; i <= Math.ceil(w / step); i++) {
    for (let j = 0; j <= Math.ceil(h / step); j++) out.push([x + Math.min(w, i * step), y + Math.min(h, j * step)]);
  }
}

function isValidWind(w: WindLevel): boolean {
  return w.pressure > 0 && Number.isFinite(w.pressure) && Number.isFinite(w.direction) && Number.isFinite(w.speed) && w.speed >= 0;
}

/** The wind bin containing pressure p (within half the spacing between bins). */
function nearestWind(winds: readonly WindLevel[], p: number): WindLevel | null {
  const valid = winds.filter(isValidWind).sort((a, b) => b.pressure - a.pressure);
  let best: WindLevel | null = null;
  let bestD = Infinity;
  let minGap = Infinity;
  valid.forEach((w, i) => {
    const d = Math.abs(Math.log(w.pressure / p));
    if (d < bestD) {
      bestD = d;
      best = w;
    }
    const next = valid[i + 1];
    if (next) minGap = Math.min(minGap, Math.log(w.pressure / next.pressure));
  });
  const tolerance = Number.isFinite(minGap) && minGap > 0 ? minGap / 2 + 1e-9 : 0.006;
  return bestD <= tolerance ? best : null;
}

function finiteXY(d: XY): boolean {
  return Number.isFinite(d[0]) && Number.isFinite(d[1]);
}

function multiplesOf(candidates: readonly number[], base: number): number[] {
  return candidates.filter((c) => c >= base && Math.abs(c / base - Math.round(c / base)) < 1e-9);
}

function toUnit(m: number, unit: 'm' | 'ft'): number {
  return unit === 'ft' ? m / M_PER_FT : m;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

const groupFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** Integer with thousands separators and a true minus sign. */
function fmtInt(v: number): string {
  const r = Math.round(v);
  return `${r < 0 ? MINUS : ''}${groupFormat.format(Math.abs(r))}`;
}

function fmtFixed(v: number, digits: number): string {
  const s = v.toFixed(digits);
  return Number(s) === 0 ? s.replace('-', '') : s.replace('-', MINUS);
}

/** Shortest decimal form (mixing-ratio labels: 0.5, 1, 2.5). */
function fmtNumber(v: number): string {
  return String(Math.round(v * 100) / 100);
}

function fmtClock(time: number, tzHours: number | null): string {
  const d = new Date(time + (tzHours ?? 0) * 3_600_000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${tzHours === null ? ' UTC' : ''}`;
}

function fmtWind(w: WindLevel, unit: SkewTRenderOptions['windUnit']): string {
  const v = unit === 'kt' ? w.speed * KT_PER_MS : unit === 'km/h' ? w.speed * KMH_PER_MS : w.speed;
  const dir = String(((Math.round(w.direction) % 360) + 360) % 360).padStart(3, '0');
  return `${dir}° ${fmtFixed(v, unit === 'm/s' ? 1 : 0)} ${unit}`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** A small sample of one line style, drawn with the chart's own CSS classes'
 * twins (skewt.css), so the key always matches the theme and the chart. */
function keyGlyph(id: KeyId): SVGSVGElement {
  const W = KEY_GLYPH_W;
  const mid = KEY_GLYPH_H / 2;
  const svg = svgEl('svg', {
    class: 'skewt-key-glyph',
    width: W,
    height: KEY_GLYPH_H,
    viewBox: `0 0 ${W} ${KEY_GLYPH_H}`,
    'aria-hidden': 'true',
  });
  const stroke = (cls: string, x1: number, y1: number, x2: number, y2: number): void => {
    svg.appendChild(svgEl('line', { class: cls, x1, y1, x2, y2 }));
  };
  switch (id) {
    case 'temp':
      stroke('skewt-glyph-temp', 3, mid, W - 3, mid);
      svg.appendChild(svgEl('circle', { class: 'skewt-glyph-marker', cx: W / 2, cy: mid, r: 2.5 }));
      break;
    case 'dew':
      stroke('skewt-glyph-dew', 1, mid, W - 1, mid);
      break;
    case 'raw':
      stroke('skewt-glyph-raw', 2, mid, W - 2, mid);
      break;
    case 'excluded':
      svg.appendChild(svgEl('circle', { class: 'skewt-glyph-excluded', cx: W / 2, cy: mid, r: 3 }));
      break;
    case 'parcel':
      stroke('skewt-glyph-parcel', 1, mid, W - 1, mid);
      break;
    // Reference lines slant the way they do on the chart.
    case 'isotherm':
      stroke('skewt-glyph-isotherm', 8, 13, 16, 1);
      break;
    case 'zero':
      stroke('skewt-glyph-isotherm is-zero', 8, 13, 16, 1);
      break;
    case 'dry':
      stroke('skewt-glyph-dry', 16, 13, 8, 1);
      break;
    case 'moist':
      svg.appendChild(svgEl('path', { class: 'skewt-glyph-moist', d: 'M14,13Q13.5,6 10,1' }));
      break;
    case 'mixing':
      stroke('skewt-glyph-mixing', 10, 13, 14, 1);
      break;
    case 'barb':
      svg.appendChild(svgEl('path', { class: 'skewt-glyph-barb', d: barbPath(270, 25, 16), transform: `translate(${W - 3},11)` }));
      break;
  }
  return svg;
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** True only for a fully transparent computed colour (alpha 0). An opaque colour
 * whose blue channel happens to be 0, e.g. rgb(242, 166, 0), is not transparent. */
export function isTransparent(c: string): boolean {
  const s = c.trim();
  if (s === 'transparent') return true;
  const m = /^rgba?\(([^)]*)\)$/.exec(s);
  if (!m) return false;
  const parts = (m[1] ?? '').split(/[\s,/]+/).filter((p) => p.length > 0);
  if (parts.length < 4) return false;
  const alpha = parts[3]!;
  return Number.parseFloat(alpha) === 0;
}

// Presentation properties copied from computed style into the exported SVG,
// with the values that can be dropped because they are the SVG defaults.
const EXPORT_PROPS: ReadonlyArray<[string, string | null]> = [
  ['fill', null],
  ['fill-opacity', '1'],
  ['stroke', 'none'],
  ['stroke-width', null],
  ['stroke-dasharray', 'none'],
  ['stroke-opacity', '1'],
  ['stroke-linecap', 'butt'],
  ['stroke-linejoin', 'miter'],
  ['opacity', '1'],
  ['paint-order', 'normal'],
  ['shape-rendering', 'auto'],
];
const EXPORT_TEXT_PROPS: ReadonlyArray<[string, string | null]> = [
  ['font-family', null],
  ['font-size', null],
  ['font-weight', '400'],
  ['font-style', 'normal'],
  ['font-variant-numeric', 'normal'],
  ['text-anchor', 'start'],
  ['dominant-baseline', 'auto'],
];

/** Copy resolved presentation styles from the live tree onto its clone, so the
 * export renders without the page's stylesheet or CSS variables. */
function inlineComputedStyles(src: Element, dst: Element): void {
  const tag = src.tagName.toLowerCase();
  if (tag === 'defs' || tag === 'title' || tag === 'desc') return;
  const cs = getComputedStyle(src);
  if (cs.display === 'none') {
    dst.setAttribute('data-export-remove', '');
    return;
  }
  const props = tag === 'text' || tag === 'tspan' ? [...EXPORT_PROPS, ...EXPORT_TEXT_PROPS] : EXPORT_PROPS;
  const decl: string[] = [];
  if (tag !== 'svg' && tag !== 'g') {
    for (const [name, def] of props) {
      const v = cs.getPropertyValue(name).trim();
      if (v && v !== def) decl.push(`${name}:${v}`);
    }
  }
  if (decl.length > 0) dst.setAttribute('style', decl.join(';'));
  else dst.removeAttribute('style');
  for (let i = 0; i < src.children.length; i++) {
    const s = src.children[i];
    const d = dst.children[i];
    if (s && d) inlineComputedStyles(s, d);
  }
}
