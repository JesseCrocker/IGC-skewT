// Single application store: typed actions, a pure reducer (the sounding builder
// is injected so the reducer is testable without the real pipeline), and
// settings persistence helpers. File contents are never persisted.

import type { FlightPhase, IgcFile, Sounding, SoundingOptions } from '../types';
import { nextColorSlot } from './colors';
import { igcSignature, uniqueId } from './files';
import type { AltitudeUnit, WindUnit } from './format';

export type ThemeChoice = 'auto' | 'light' | 'dark';

export interface DisplaySettings {
  mode: 'fit' | 'context';
  skew: number;
  showDryAdiabats: boolean;
  showMoistAdiabats: boolean;
  showMixingRatio: boolean;
  showDewpoint: boolean;
  showRawTemperature: boolean;
  showExcluded: boolean;
  showWind: boolean;
  altitudeUnit: AltitudeUnit;
  windUnit: WindUnit;
  /** Whether the time-series panel is expanded. */
  timeSeriesOpen: boolean;
}

export interface ParcelSettings {
  enabled: boolean;
  /** Surface temperature °C to lift; null until the user (or enabling) sets one. */
  surfaceTemperature: number | null;
}

export interface Settings {
  processing: SoundingOptions;
  display: DisplaySettings;
  parcel: ParcelSettings;
  theme: ThemeChoice;
}

export interface Flight {
  /** Unique id; equals sounding.id. */
  id: string;
  igc: IgcFile;
  sounding: Sounding;
  colorSlot: number;
  visible: boolean;
}

export type NoticeKind = 'error' | 'warning' | 'info';

export interface Notice {
  id: number;
  kind: NoticeKind;
  message: string;
  /** Optional button on the notice (e.g. Undo); clicking it dispatches `action` and dismisses the notice. */
  action?: { label: string; action: Action };
}

export interface AppState extends Settings {
  flights: Flight[];
  notices: Notice[];
  nextNoticeId: number;
}

export type Action =
  | { type: 'addFlights'; files: IgcFile[] }
  | { type: 'removeFlight'; id: string }
  | { type: 'clearFlights' }
  | { type: 'toggleVisible'; id: string }
  | { type: 'solo'; id: string }
  | { type: 'setProcessing'; patch: Partial<SoundingOptions> }
  | { type: 'setDisplay'; patch: Partial<DisplaySettings> }
  | { type: 'setParcel'; patch: Partial<ParcelSettings> }
  | { type: 'setTheme'; theme: ThemeChoice }
  | { type: 'addNotice'; kind: NoticeKind; message: string }
  | { type: 'dismissNotice'; id: number };

export type SoundingBuilder = (igc: IgcFile, options: SoundingOptions) => Sounding;

export const MAX_NOTICES = 6;
export const LAG_RANGE = { min: 0, max: 180 } as const;
export const TRIM_RANGE = { min: 0, max: 180 } as const;
export const SKEW_RANGE = { min: 20, max: 80 } as const;
export const SURFACE_TEMPERATURE_RANGE = { min: -40, max: 50 } as const;
const ALL_PHASES: readonly FlightPhase[] = ['ascent', 'descent', 'level'];

export const DEFAULT_DISPLAY: DisplaySettings = {
  mode: 'fit',
  skew: 40,
  showDryAdiabats: true,
  showMoistAdiabats: true,
  showMixingRatio: true,
  showDewpoint: true,
  showRawTemperature: true,
  showExcluded: false,
  showWind: true,
  altitudeUnit: 'm',
  windUnit: 'kt',
  timeSeriesOpen: true,
};

export const DEFAULT_PARCEL: ParcelSettings = { enabled: false, surfaceTemperature: null };

export function defaultSettings(processing: SoundingOptions): Settings {
  return {
    processing: { ...processing, phases: [...processing.phases] },
    display: { ...DEFAULT_DISPLAY },
    parcel: { ...DEFAULT_PARCEL },
    theme: 'auto',
  };
}

export function initialState(settings: Settings): AppState {
  return { ...settings, flights: [], notices: [], nextNoticeId: 1 };
}

// ---------------------------------------------------------------------------
// Settings validation (localStorage content is untrusted and may be stale)
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], fallback: T): T {
  return typeof v === 'string' && (options as readonly string[]).includes(v) ? (v as T) : fallback;
}

function sanitizePhases(v: unknown, fallback: FlightPhase[]): FlightPhase[] {
  if (!Array.isArray(v)) return [...fallback];
  // Same invariant as the checkboxes: never an empty phase list, which would exclude every level.
  const phases = ALL_PHASES.filter((p) => v.includes(p));
  return phases.length > 0 ? phases : [...fallback];
}

function sanitizeRhOffset(v: unknown, fallback: number | 'auto'): number | 'auto' {
  if (v === 'auto') return 'auto';
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(10, Math.max(0, v)) : fallback;
}

/** Merge untrusted stored settings over defaults, field by field. */
export function sanitizeSettings(raw: unknown, defaults: Settings): Settings {
  const r = isRecord(raw) ? raw : {};
  const p = isRecord(r['processing']) ? r['processing'] : {};
  const d = isRecord(r['display']) ? r['display'] : {};
  const pa = isRecord(r['parcel']) ? r['parcel'] : {};
  const dp = defaults.processing;
  const dd = defaults.display;
  const surface = pa['surfaceTemperature'];
  return {
    processing: {
      lagTimeConstant: num(p['lagTimeConstant'], dp.lagTimeConstant, LAG_RANGE.min, LAG_RANGE.max),
      trimStartSeconds: num(p['trimStartSeconds'], dp.trimStartSeconds, TRIM_RANGE.min, TRIM_RANGE.max),
      excludeGround: bool(p['excludeGround'], dp.excludeGround),
      phases: sanitizePhases(p['phases'], dp.phases),
      rhSensorTemperatureOffset: sanitizeRhOffset(p['rhSensorTemperatureOffset'], dp.rhSensorTemperatureOffset),
    },
    display: {
      mode: oneOf(d['mode'], ['fit', 'context'], dd.mode),
      skew: num(d['skew'], dd.skew, SKEW_RANGE.min, SKEW_RANGE.max),
      showDryAdiabats: bool(d['showDryAdiabats'], dd.showDryAdiabats),
      showMoistAdiabats: bool(d['showMoistAdiabats'], dd.showMoistAdiabats),
      showMixingRatio: bool(d['showMixingRatio'], dd.showMixingRatio),
      showDewpoint: bool(d['showDewpoint'], dd.showDewpoint),
      showRawTemperature: bool(d['showRawTemperature'], dd.showRawTemperature),
      showExcluded: bool(d['showExcluded'], dd.showExcluded),
      showWind: bool(d['showWind'], dd.showWind),
      altitudeUnit: oneOf(d['altitudeUnit'], ['m', 'ft'], dd.altitudeUnit),
      windUnit: oneOf(d['windUnit'], ['kt', 'km/h', 'm/s'], dd.windUnit),
      timeSeriesOpen: bool(d['timeSeriesOpen'], dd.timeSeriesOpen),
    },
    parcel: {
      enabled: bool(pa['enabled'], defaults.parcel.enabled),
      surfaceTemperature:
        typeof surface === 'number' && Number.isFinite(surface)
          ? num(surface, 0, SURFACE_TEMPERATURE_RANGE.min, SURFACE_TEMPERATURE_RANGE.max)
          : defaults.parcel.surfaceTemperature,
    },
    theme: oneOf(r['theme'], ['auto', 'light', 'dark'], defaults.theme),
  };
}

export function pickSettings(state: AppState): Settings {
  return { processing: state.processing, display: state.display, parcel: state.parcel, theme: state.theme };
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

function pushNotice(state: AppState, kind: NoticeKind, message: string, action?: Notice['action']): AppState {
  const notice: Notice = action ? { id: state.nextNoticeId, kind, message, action } : { id: state.nextNoticeId, kind, message };
  const notices = [...state.notices, notice].slice(-MAX_NOTICES);
  return { ...state, notices, nextNoticeId: state.nextNoticeId + 1 };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Give a sounding the flight's unique id (and a distinguishable label for duplicates). */
function withIdentity(sounding: Sounding, id: string): Sounding {
  if (sounding.id === id) return sounding;
  const suffix = id.startsWith(sounding.id) ? id.slice(sounding.id.length) : '';
  return { ...sounding, id, label: `${sounding.label}${suffix}` };
}

export function createReducer(build: SoundingBuilder): (state: AppState, action: Action) => AppState {
  return (state, action) => {
    switch (action.type) {
      case 'addFlights': {
        let next = state;
        for (const igc of action.files) {
          const sig = igcSignature(igc);
          if (next.flights.some((f) => igcSignature(f.igc) === sig)) {
            next = pushNotice(next, 'info', `${igc.fileName} is already loaded.`);
            continue;
          }
          let sounding: Sounding;
          try {
            sounding = build(igc, next.processing);
          } catch (err) {
            next = pushNotice(next, 'error', `${igc.fileName}: ${errorMessage(err)}`);
            continue;
          }
          if (sounding.levels.length === 0) {
            next = pushNotice(
              next,
              'error',
              `${igc.fileName}: no air-temperature data (OAT in K or B records) found, so there is nothing to plot.`,
            );
            continue;
          }
          const id = uniqueId(sounding.id, new Set(next.flights.map((f) => f.id)));
          const flight: Flight = {
            id,
            igc,
            sounding: withIdentity(sounding, id),
            colorSlot: nextColorSlot(next.flights.map((f) => f.colorSlot)),
            visible: true,
          };
          next = { ...next, flights: [...next.flights, flight] };
          if (!sounding.levels.some((l) => l.included)) {
            next = pushNotice(
              next,
              'warning',
              `${igc.fileName}: every level is excluded by the current processing options.`,
            );
          }
        }
        return next;
      }
      case 'removeFlight':
        return { ...state, flights: state.flights.filter((f) => f.id !== action.id) };
      case 'clearFlights': {
        if (state.flights.length === 0) return state;
        // Files are not stored anywhere else, so offer a way back from a mis-tap.
        // Undo re-adds the same files, rebuilt with whatever processing is current then.
        const n = state.flights.length;
        return pushNotice({ ...state, flights: [] }, 'info', `Removed ${n} flight${n === 1 ? '' : 's'}.`, {
          label: 'Undo',
          action: { type: 'addFlights', files: state.flights.map((f) => f.igc) },
        });
      }
      case 'toggleVisible':
        return {
          ...state,
          flights: state.flights.map((f) => (f.id === action.id ? { ...f, visible: !f.visible } : f)),
        };
      case 'solo': {
        // Click a flight to show only it; click the sole visible flight again to show all.
        const target = state.flights.find((f) => f.id === action.id);
        if (!target) return state;
        const alreadySolo = target.visible && state.flights.every((f) => f.id === action.id || !f.visible);
        return {
          ...state,
          flights: state.flights.map((f) => ({ ...f, visible: alreadySolo || f.id === action.id })),
        };
      }
      case 'setProcessing': {
        const processing: SoundingOptions = { ...state.processing, ...action.patch };
        let next: AppState = { ...state, processing };
        const flights = state.flights.map((f) => {
          try {
            return { ...f, sounding: withIdentity(build(f.igc, processing), f.id) };
          } catch (err) {
            next = pushNotice(next, 'error', `${f.igc.fileName}: ${errorMessage(err)}`);
            return f;
          }
        });
        return { ...next, flights };
      }
      case 'setDisplay':
        return { ...state, display: { ...state.display, ...action.patch } };
      case 'setParcel':
        return { ...state, parcel: { ...state.parcel, ...action.patch } };
      case 'setTheme':
        return { ...state, theme: action.theme };
      case 'addNotice':
        return pushNotice(state, action.kind, action.message);
      case 'dismissNotice':
        return { ...state, notices: state.notices.filter((n) => n.id !== action.id) };
    }
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface Store {
  getState(): AppState;
  dispatch(action: Action): void;
  /** Called synchronously after every state change with the new and previous state. */
  subscribe(listener: (state: AppState, prev: AppState) => void): () => void;
}

export function createStore(reducer: (s: AppState, a: Action) => AppState, initial: AppState): Store {
  let state = initial;
  const listeners = new Set<(s: AppState, prev: AppState) => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const prev = state;
      state = reducer(state, action);
      if (state !== prev) for (const l of listeners) l(state, prev);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// ---------------------------------------------------------------------------
// Persistence (best effort: private mode, blocked storage or quota errors are ignored)
// ---------------------------------------------------------------------------

export const SETTINGS_STORAGE_KEY = 'igc-skewt:settings:v1';

export function loadSettings(defaults: Settings, storage: Pick<Storage, 'getItem'> | null): Settings {
  try {
    const raw = storage?.getItem(SETTINGS_STORAGE_KEY);
    return raw ? sanitizeSettings(JSON.parse(raw), defaults) : defaults;
  } catch {
    return defaults;
  }
}

export function saveSettings(settings: Settings, storage: Pick<Storage, 'setItem'> | null): void {
  try {
    storage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable or full: settings simply won't persist.
  }
}

/** window.localStorage, or null where even touching it throws. */
export function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
