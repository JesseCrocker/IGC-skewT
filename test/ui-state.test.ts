import { describe, expect, it, vi } from 'vitest';
import type { IgcFile, Sounding, SoundingOptions } from '../src/types';
import type { AppState, SoundingBuilder } from '../src/ui/state';
import {
  DEFAULT_DISPLAY,
  MAX_NOTICES,
  SETTINGS_STORAGE_KEY,
  createReducer,
  createStore,
  defaultSettings,
  initialState,
  loadSettings,
  pickSettings,
  sanitizeSettings,
  saveSettings,
} from '../src/ui/state';
import { linearProfile, makeIgc, makeSounding } from './ui-fixtures';

const PROCESSING: SoundingOptions = {
  lagTimeConstant: 60,
  trimStartSeconds: 30,
  excludeGround: true,
  phases: ['ascent', 'descent', 'level'],
  rhSensorTemperatureOffset: 'auto',
};
const DEFAULTS = defaultSettings(PROCESSING);

/** Fake pipeline: one sounding per file, id = file name, records the options it saw. */
function fakeBuilder(): SoundingBuilder & { calls: SoundingOptions[] } {
  const calls: SoundingOptions[] = [];
  const build = ((igc: IgcFile, options: SoundingOptions): Sounding => {
    calls.push(options);
    if (igc.fileName.startsWith('broken')) throw new Error('boom');
    if (igc.fileName.startsWith('notemp')) return makeSounding(igc.fileName, []);
    const levels = linearProfile({ lapseCPerKm: 6.5 }).map((l) =>
      igc.fileName.startsWith('excluded') ? { ...l, included: false, excludeReason: 'phase-filter' as const } : l,
    );
    return makeSounding(igc.fileName, levels);
  }) as SoundingBuilder & { calls: SoundingOptions[] };
  build.calls = calls;
  return build;
}

function withFlights(names: string[]): { state: AppState; reduce: ReturnType<typeof createReducer> } {
  const reduce = createReducer(fakeBuilder());
  const state = reduce(initialState(DEFAULTS), { type: 'addFlights', files: names.map((n) => makeIgc(n)) });
  return { state, reduce };
}

describe('addFlights', () => {
  it('adds visible flights with colour slots in load order', () => {
    const { state } = withFlights(['a.igc', 'b.igc']);
    expect(state.flights.map((f) => [f.id, f.colorSlot, f.visible])).toEqual([
      ['a.igc', 0, true],
      ['b.igc', 1, true],
    ]);
    expect(state.notices).toEqual([]);
  });

  it('suffixes the id and label of a different flight with the same file name', () => {
    const reduce = createReducer(fakeBuilder());
    let state = reduce(initialState(DEFAULTS), { type: 'addFlights', files: [makeIgc('a.igc', 10)] });
    state = reduce(state, { type: 'addFlights', files: [makeIgc('a.igc', 20)] });
    expect(state.flights.map((f) => f.id)).toEqual(['a.igc', 'a.igc (2)']);
    expect(state.flights[1]!.sounding.id).toBe('a.igc (2)');
    expect(state.flights[1]!.sounding.label).toMatch(/ \(2\)$/);
  });

  it('skips the very same file dropped twice', () => {
    const reduce = createReducer(fakeBuilder());
    let state = reduce(initialState(DEFAULTS), { type: 'addFlights', files: [makeIgc('a.igc')] });
    state = reduce(state, { type: 'addFlights', files: [makeIgc('a.igc')] });
    expect(state.flights).toHaveLength(1);
    expect(state.notices.at(-1)?.kind).toBe('info');
  });

  it('reports build failures and files without temperature as errors', () => {
    const { state } = withFlights(['broken.igc', 'notemp.igc', 'ok.igc']);
    expect(state.flights.map((f) => f.id)).toEqual(['ok.igc']);
    expect(state.notices.map((n) => n.kind)).toEqual(['error', 'error']);
    expect(state.notices[0]!.message).toContain('broken.igc');
  });

  it('keeps a flight whose levels are all excluded, with a warning', () => {
    const { state } = withFlights(['excluded.igc']);
    expect(state.flights).toHaveLength(1);
    expect(state.notices[0]!.kind).toBe('warning');
  });
});

describe('flight visibility and removal', () => {
  it('toggles visibility', () => {
    const { state, reduce } = withFlights(['a.igc', 'b.igc']);
    const next = reduce(state, { type: 'toggleVisible', id: 'a.igc' });
    expect(next.flights.map((f) => f.visible)).toEqual([false, true]);
  });

  it('solos a flight, and a second click shows all again', () => {
    const { state, reduce } = withFlights(['a.igc', 'b.igc', 'c.igc']);
    const solo = reduce(state, { type: 'solo', id: 'b.igc' });
    expect(solo.flights.map((f) => f.visible)).toEqual([false, true, false]);
    const all = reduce(solo, { type: 'solo', id: 'b.igc' });
    expect(all.flights.map((f) => f.visible)).toEqual([true, true, true]);
  });

  it('keeps survivor colours on removal and reuses the freed slot', () => {
    const { state, reduce } = withFlights(['a.igc', 'b.igc', 'c.igc']);
    let next = reduce(state, { type: 'removeFlight', id: 'b.igc' });
    expect(next.flights.map((f) => f.colorSlot)).toEqual([0, 2]);
    next = reduce(next, { type: 'addFlights', files: [makeIgc('d.igc')] });
    expect(next.flights.find((f) => f.id === 'd.igc')?.colorSlot).toBe(1);
    expect(reduce(next, { type: 'clearFlights' }).flights).toEqual([]);
  });

  it('offers Undo after removing all flights, which re-adds the same files', () => {
    const { state, reduce } = withFlights(['a.igc', 'b.igc']);
    const cleared = reduce(state, { type: 'clearFlights' });
    expect(cleared.flights).toEqual([]);
    const notice = cleared.notices[cleared.notices.length - 1]!;
    expect(notice.kind).toBe('info');
    expect(notice.message).toBe('Removed 2 flights.');
    expect(notice.action?.label).toBe('Undo');

    const restored = reduce(cleared, notice.action!.action);
    expect(restored.flights.map((f) => f.id)).toEqual(['a.igc', 'b.igc']);
    expect(restored.flights.map((f) => f.colorSlot)).toEqual([0, 1]);
  });

  it('does nothing when there is nothing to remove', () => {
    const reduce = createReducer(fakeBuilder());
    const empty = initialState(DEFAULTS);
    expect(reduce(empty, { type: 'clearFlights' })).toBe(empty);
  });
});

describe('setProcessing', () => {
  it('rebuilds every flight with the new options and keeps unique ids', () => {
    const build = fakeBuilder();
    const reduce = createReducer(build);
    let state = reduce(initialState(DEFAULTS), { type: 'addFlights', files: [makeIgc('a.igc', 10), makeIgc('a.igc', 12)] });
    state = reduce(state, { type: 'setProcessing', patch: { lagTimeConstant: 120 } });
    expect(state.processing.lagTimeConstant).toBe(120);
    expect(build.calls.slice(-2).every((o) => o.lagTimeConstant === 120)).toBe(true);
    expect(state.flights.map((f) => f.sounding.id)).toEqual(['a.igc', 'a.igc (2)']);
  });
});

describe('notices', () => {
  it('caps the list and dismisses by id', () => {
    const reduce = createReducer(fakeBuilder());
    let state = initialState(DEFAULTS);
    for (let i = 0; i < MAX_NOTICES + 3; i++) state = reduce(state, { type: 'addNotice', kind: 'error', message: `e${i}` });
    expect(state.notices).toHaveLength(MAX_NOTICES);
    expect(state.notices.at(-1)!.message).toBe(`e${MAX_NOTICES + 2}`);
    const id = state.notices[0]!.id;
    state = reduce(state, { type: 'dismissNotice', id });
    expect(state.notices.some((n) => n.id === id)).toBe(false);
  });
});

describe('settings', () => {
  it('falls back to defaults for garbage', () => {
    expect(sanitizeSettings(null, DEFAULTS)).toEqual(DEFAULTS);
    expect(sanitizeSettings('nope', DEFAULTS)).toEqual(DEFAULTS);
    expect(sanitizeSettings({ display: 5, processing: [] }, DEFAULTS)).toEqual(DEFAULTS);
  });

  it('clamps numbers, validates enums and filters phases', () => {
    const s = sanitizeSettings(
      {
        processing: { lagTimeConstant: 999, trimStartSeconds: -5, phases: ['descent', 'sideways'], rhSensorTemperatureOffset: 3 },
        display: { skew: 5, mode: 'zoom', altitudeUnit: 'ft', windUnit: 'mph', showWind: 'yes' },
        parcel: { enabled: true, surfaceTemperature: 99 },
        theme: 'dark',
      },
      DEFAULTS,
    );
    expect(s.processing.lagTimeConstant).toBe(180);
    expect(s.processing.trimStartSeconds).toBe(0);
    expect(s.processing.phases).toEqual(['descent']);
    expect(s.processing.rhSensorTemperatureOffset).toBe(3);
    expect(s.display.skew).toBe(20);
    expect(s.display.mode).toBe(DEFAULT_DISPLAY.mode);
    expect(s.display.altitudeUnit).toBe('ft');
    expect(s.display.windUnit).toBe(DEFAULT_DISPLAY.windUnit);
    expect(s.display.showWind).toBe(DEFAULT_DISPLAY.showWind);
    expect(s.parcel).toEqual({ enabled: true, surfaceTemperature: 50 });
    expect(s.theme).toBe('dark');
  });

  it('never restores an empty phase list, which would exclude every level', () => {
    const phases = (v: unknown) => sanitizeSettings({ processing: { phases: v } }, DEFAULTS).processing.phases;
    expect(phases([])).toEqual(PROCESSING.phases);
    expect(phases(['climb', 'sink'])).toEqual(PROCESSING.phases);
    expect(phases(['level'])).toEqual(['level']);
  });

  it('round-trips through storage and survives broken storage', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const settings = { ...DEFAULTS, theme: 'light' as const, display: { ...DEFAULTS.display, skew: 55 } };
    saveSettings(settings, storage);
    expect(store.has(SETTINGS_STORAGE_KEY)).toBe(true);
    expect(loadSettings(DEFAULTS, storage)).toEqual(settings);

    const throwing = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceeded');
      },
    };
    expect(loadSettings(DEFAULTS, throwing)).toEqual(DEFAULTS);
    expect(() => saveSettings(DEFAULTS, throwing)).not.toThrow();
    expect(loadSettings(DEFAULTS, null)).toEqual(DEFAULTS);
    expect(loadSettings(DEFAULTS, { getItem: () => '{not json' })).toEqual(DEFAULTS);
  });

  it('never persists flights', () => {
    const { state } = withFlights(['a.igc']);
    expect(Object.keys(pickSettings(state)).sort()).toEqual(['display', 'parcel', 'processing', 'theme']);
  });
});

describe('createStore', () => {
  it('notifies subscribers only when the state changes', () => {
    const store = createStore(createReducer(fakeBuilder()), initialState(DEFAULTS));
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.dispatch({ type: 'solo', id: 'missing' }); // no-op returns the same state
    expect(listener).not.toHaveBeenCalled();
    store.dispatch({ type: 'setTheme', theme: 'dark' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().theme).toBe('dark');
    unsubscribe();
    store.dispatch({ type: 'setTheme', theme: 'light' });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
