// Composition root: builds the layout, owns the store, and wires the skew-T,
// time series, sidebar and file input together.

import './style.css';

import type { IgcFile, ParcelSpec, SkewTRenderOptions, SkewTSeries } from './types';
import { parseIgc } from './igc/parser';
import { buildSounding, DEFAULT_SOUNDING_OPTIONS } from './sounding';
import { SkewT } from './skewt/skewt';
import { TimeSeries } from './timeseries/timeseries';
import { loadSampleFiles } from './samples';
import { nearestLevelByTime, rowsInListOrder } from './ui/analysis';
import type { ColorMode } from './ui/colors';
import { flightColor } from './ui/colors';
import { createDisplayControls, createParcelControls, createProcessingControls } from './ui/controls';
import type { IncomingBatch } from './ui/dropzone';
import { installDropzone, readFiles } from './ui/dropzone';
import { exportFileBase, exportPng, exportSvg } from './ui/export';
import { renderFlightList } from './ui/flightList';
import { createLayout } from './ui/layout';
import { installMenu } from './ui/menu';
import { renderNotices } from './ui/notices';
import { buildParcelSpec, parcelStart, summarizeParcel } from './ui/parcel';
import type { ReadoutContext } from './ui/readout';
import { Readout } from './ui/readout';
import type { AppState, DisplaySettings, Flight } from './ui/state';
import {
  browserStorage,
  createReducer,
  createStore,
  defaultSettings,
  initialState,
  loadSettings,
  pickSettings,
  saveSettings,
} from './ui/state';
import { renderStats } from './ui/stats';
import { applyTheme, nextTheme, renderThemeButton, resolveColorMode, watchSystemColorScheme } from './ui/theme';

// Keep in sync with the single-column breakpoint in style.css.
const MOBILE_QUERY = '(max-width: 880px)';

function toSkewTOptions(d: DisplaySettings, parcel: ParcelSpec | null): SkewTRenderOptions {
  return {
    mode: d.mode,
    view: null,
    skew: d.skew,
    showDryAdiabats: d.showDryAdiabats,
    showMoistAdiabats: d.showMoistAdiabats,
    showMixingRatio: d.showMixingRatio,
    showDewpoint: d.showDewpoint,
    showRawTemperature: d.showRawTemperature,
    showExcluded: d.showExcluded,
    showWind: d.showWind,
    parcel,
    altitudeUnit: d.altitudeUnit,
    windUnit: d.windUnit,
  };
}

function toSeries(flights: readonly Flight[], mode: ColorMode): SkewTSeries[] {
  return flights.map((f) => ({ sounding: f.sounding, color: flightColor(f.colorSlot, mode), visible: f.visible }));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

const mount = document.getElementById('app');
if (!mount) throw new Error('Missing #app mount point');

const layout = createLayout(mount);
const storage = browserStorage();
const settings = loadSettings(defaultSettings(DEFAULT_SOUNDING_OPTIONS), storage);
const store = createStore(
  createReducer((igc, options) => buildSounding(igc, options)),
  initialState(settings),
);
const dispatch = store.dispatch;
applyTheme(settings.theme);

const skewT = new SkewT(layout.skewtHost, toSkewTOptions(settings.display, null));
const timeSeries = new TimeSeries(layout.timeSeriesHost, { altitudeUnit: settings.display.altitudeUnit });
const readout = new Readout(layout.sections.readout.body, layout.hoverStrip);
const processingControls = createProcessingControls(layout.sections.processing.body, dispatch);
const displayControls = createDisplayControls(layout.sections.display.body, dispatch);
const parcelControls = createParcelControls(layout.sections.parcel.body, dispatch, () =>
  parcelStart(store.getState().flights),
);

// Narrow screens: chart first, secondary sections collapsed.
if (window.matchMedia(MOBILE_QUERY).matches) {
  for (const key of ['stats', 'processing', 'display', 'parcel'] as const) layout.sections[key].details.open = false;
}
layout.timeSeriesDetails.open = settings.display.timeSeriesOpen;
layout.timeSeriesDetails.addEventListener('toggle', () => {
  const open = layout.timeSeriesDetails.open;
  if (open !== store.getState().display.timeSeriesOpen) dispatch({ type: 'setDisplay', patch: { timeSeriesOpen: open } });
  if (open) requestAnimationFrame(() => timeSeries.resize());
});

// ---------------------------------------------------------------------------
// Rendering (coalesced to one pass per animation frame)
// ---------------------------------------------------------------------------

let rendered: { state: AppState; mode: ColorMode } | null = null;
let frame = 0;
let saveTimer = 0;

function schedule(): void {
  if (frame === 0) frame = requestAnimationFrame(render);
}

function readoutContext(): ReadoutContext {
  const s = store.getState();
  return { unit: s.display.altitudeUnit, windUnit: s.display.windUnit, mode: resolveColorMode(s.theme) };
}

function render(): void {
  frame = 0;
  const state = store.getState();
  if (!rendered || rendered.state.theme !== state.theme) {
    applyTheme(state.theme);
    renderThemeButton(layout.themeButton, state.theme);
  }
  const mode = resolveColorMode(state.theme);
  const prev = rendered?.state ?? null;
  const flightsChanged = !prev || prev.flights !== state.flights;
  const modeChanged = !rendered || rendered.mode !== mode;
  const unitChanged = !prev || prev.display.altitudeUnit !== state.display.altitudeUnit;
  const windUnitChanged = !prev || prev.display.windUnit !== state.display.windUnit;
  const displayChanged = !prev || prev.display !== state.display;
  const parcelChanged = !prev || prev.parcel !== state.parcel;
  rendered = { state, mode };

  const visible = state.flights.filter((f) => f.visible);

  if (flightsChanged || modeChanged) {
    const series = toSeries(state.flights, mode);
    skewT.setSeries(series);
    timeSeries.setSeries(series);
    const empty = state.flights.length === 0;
    layout.emptyState.hidden = !empty;
    layout.skewtPanel.classList.toggle('is-empty', empty);
    // Nothing to plot yet: an empty time-series box is just noise under the welcome card.
    layout.timeSeriesDetails.hidden = empty;
    layout.exportButton.disabled = visible.length === 0;
    layout.sections.flights.meta.textContent =
      state.flights.length === 0 ? '' : `${visible.length} of ${state.flights.length} shown`;
  }
  if (flightsChanged) readout.reset();
  else if (modeChanged || unitChanged || windUnitChanged) readout.refresh(readoutContext());
  if (flightsChanged || modeChanged || unitChanged) {
    renderFlightList(layout.sections.flights.body, state.flights, mode, state.display.altitudeUnit, dispatch, {
      // After "Remove all" (or removing the last flight) the list has nothing focusable left.
      focusFallback: layout.emptyOpenButton,
    });
    renderStats(layout.sections.stats.body, state.flights, state.display.altitudeUnit, mode);
  }
  if (flightsChanged || displayChanged || parcelChanged) {
    const start = parcelStart(state.flights);
    const t = state.parcel.surfaceTemperature;
    const spec = state.parcel.enabled && t !== null && start ? buildParcelSpec(start.level, t) : null;
    skewT.setOptions(toSkewTOptions(state.display, spec));
    parcelControls.sync({
      settings: state.parcel,
      start,
      summary: spec && start ? summarizeParcel(spec, start.sounding.levels) : null,
      unit: state.display.altitudeUnit,
    });
  }
  if (unitChanged) timeSeries.setOptions({ altitudeUnit: state.display.altitudeUnit });
  if (displayChanged) {
    displayControls.sync(state.display);
    if (layout.timeSeriesDetails.open !== state.display.timeSeriesOpen) {
      layout.timeSeriesDetails.open = state.display.timeSeriesOpen;
    }
  }
  if (!prev || prev.processing !== state.processing) processingControls.sync(state.processing);
  if (!prev || prev.notices !== state.notices) renderNotices(layout.notices, state.notices, dispatch);

  if (
    prev &&
    (prev.processing !== state.processing ||
      prev.display !== state.display ||
      prev.parcel !== state.parcel ||
      prev.theme !== state.theme)
  ) {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => saveSettings(pickSettings(store.getState()), storage), 300);
  }
}

store.subscribe(schedule);
watchSystemColorScheme(() => {
  // Only matters in 'auto': render() re-resolves the mode and repaints the
  // flight colours (they have separate light and dark steps).
  if (store.getState().theme === 'auto') {
    applyTheme('auto');
    schedule();
  }
});
render();

// ---------------------------------------------------------------------------
// Linked hover: skew-T ↔ time series ↔ readout
// ---------------------------------------------------------------------------

function flightById(id: string): Flight | undefined {
  return store.getState().flights.find((f) => f.id === id);
}

skewT.onHover((hover) => {
  if (!hover) {
    readout.markStale();
    timeSeries.highlight(null);
    return;
  }
  const found = hover.nearest.flatMap((n) => {
    const flight = flightById(n.seriesId);
    return flight ? [{ flight, level: n.level }] : [];
  });
  // Readout columns stay in list order; the time series follows the trace under the pointer.
  const { rows, primary } = rowsInListOrder(found, store.getState().flights, hover.primarySeriesId);
  readout.show(
    { source: 'skewt', pressure: hover.pressure, temperature: hover.temperatureAtCursor, rows, primary },
    readoutContext(),
  );
  const target = rows[primary];
  timeSeries.highlight(target ? { seriesId: target.flight.id, time: target.level.time } : null);
});

timeSeries.onHover((hover) => {
  if (!hover) {
    readout.markStale();
    skewT.highlight(null);
    return;
  }
  // Every flight the time-series tooltip lists, at the same time since takeoff.
  skewT.highlight(hover.hits);
  const found = hover.hits.flatMap((hit) => {
    const flight = flightById(hit.seriesId);
    const level = flight ? nearestLevelByTime(flight.sounding.levels, hit.time) : null;
    return flight && level ? [{ flight, level }] : [];
  });
  const { rows, primary } = rowsInListOrder(found, store.getState().flights, hover.seriesId);
  readout.show({ source: 'timeseries', rows, primary }, readoutContext());
});

// ---------------------------------------------------------------------------
// Loading files
// ---------------------------------------------------------------------------

function ingest(batch: IncomingBatch): void {
  for (const name of batch.rejected) {
    dispatch({ type: 'addNotice', kind: 'warning', message: `${name} is not an .igc file and was skipped.` });
  }
  for (const f of batch.failed) {
    dispatch({ type: 'addNotice', kind: 'error', message: `${f.name} could not be read: ${f.error}` });
  }
  const parsed: IgcFile[] = [];
  for (const f of batch.files) {
    try {
      parsed.push(parseIgc(f.text, f.name));
    } catch (err) {
      const msg = errorMessage(err);
      dispatch({ type: 'addNotice', kind: 'error', message: msg.startsWith(f.name) ? msg : `${f.name}: ${msg}` });
    }
  }
  if (parsed.length > 0) dispatch({ type: 'addFlights', files: parsed });
}

function addFiles(files: Iterable<File>): void {
  readFiles(files)
    .then(ingest)
    .catch((err: unknown) => dispatch({ type: 'addNotice', kind: 'error', message: errorMessage(err) }));
}

for (const b of layout.openButtons) b.addEventListener('click', () => layout.fileInput.click());
layout.fileInput.addEventListener('change', () => {
  const files = Array.from(layout.fileInput.files ?? []);
  layout.fileInput.value = ''; // allow choosing the same file again
  if (files.length > 0) addFiles(files);
});
installDropzone(layout.dropOverlay, addFiles);

for (const b of layout.sampleButtons) {
  b.addEventListener('click', () => {
    for (const s of layout.sampleButtons) s.disabled = true;
    loadSampleFiles()
      .then((files) => ingest({ files, rejected: [], failed: [] }))
      .catch((err: unknown) =>
        dispatch({ type: 'addNotice', kind: 'error', message: `Sample flights could not be loaded: ${errorMessage(err)}` }),
      )
      .finally(() => {
        for (const s of layout.sampleButtons) s.disabled = false;
      });
  });
}

// ---------------------------------------------------------------------------
// Header: export menu and theme
// ---------------------------------------------------------------------------

function exportBase(): string {
  const flights = store.getState().flights;
  const visible = flights.filter((f) => f.visible);
  return exportFileBase((visible.length > 0 ? visible : flights).map((f) => f.sounding));
}

installMenu(layout.exportButton, layout.exportMenu, [layout.exportSvgItem, layout.exportPngItem]);
layout.exportSvgItem.addEventListener('click', () => {
  try {
    exportSvg(skewT.toSVG(), exportBase());
  } catch (err) {
    dispatch({ type: 'addNotice', kind: 'error', message: errorMessage(err) });
  }
});
layout.exportPngItem.addEventListener('click', () => {
  const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
  const fallback = resolveColorMode(store.getState().theme) === 'dark' ? '#171a1e' : '#ffffff';
  exportPng(skewT.toSVG(), exportBase(), surface || fallback).catch((err: unknown) =>
    dispatch({ type: 'addNotice', kind: 'error', message: errorMessage(err) }),
  );
});

layout.themeButton.addEventListener('click', () => {
  dispatch({ type: 'setTheme', theme: nextTheme(store.getState().theme) });
});
