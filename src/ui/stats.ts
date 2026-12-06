// Stats per visible flight: stat tiles for the headline numbers, then lists
// for inversions, layers and warnings. Only quantities that a short (~600 m)
// vario sounding can support are shown (no CAPE/CIN/indices).

import type { Inversion, LayerLapseRate, Sounding, SoundingStats, StabilityClass } from '../types';
import { classifyLayer } from '../sounding';
import { DRY_LAPSE_K_KM } from '../thermo';
import { includedLevelsByPressure } from './analysis';
import type { ColorMode } from './colors';
import { flightColor } from './colors';
import { h, icon, ICONS, lineKey } from './dom';
import type { AltitudeUnit } from './format';
import {
  formatAltitude,
  formatAltitudeRange,
  formatLapseRate,
  formatPressure,
  formatTemperature,
  formatTemperatureDelta,
} from './format';
import type { CumulusVerdict } from './parcel';
import { buildParcelSpec, summarizeParcel } from './parcel';
import type { Flight } from './state';

const STABILITY_TEXT: Record<StabilityClass, string> = {
  inversion: 'Inversion',
  isothermal: 'Isothermal',
  stable: 'Stable',
  conditional: 'Conditionally unstable',
  unstable: 'Unstable',
  superadiabatic: 'Superadiabatic (often sensor lag)',
};

/** Mean lapse rate in words, so the sign never has to be decoded (positive = cooling with height). */
const MEAN_LAPSE_TEXT: Record<StabilityClass, string> = {
  inversion: 'Warms with height: inversion',
  isothermal: 'About isothermal',
  stable: 'Cools with height: stable',
  conditional: 'Cools with height: conditionally unstable',
  unstable: 'Cools at about dry adiabatic',
  superadiabatic: 'Steeper than dry adiabatic',
};

function tile(label: string, value: string, sub?: string | ReadonlyArray<string | null>, title?: string): HTMLElement {
  const subs = typeof sub === 'string' ? [sub] : (sub ?? []);
  return h('div', { class: 'stat-tile', title }, [
    h('dt', { class: 'stat-label', text: label }),
    h('dd', { class: 'stat-value', text: value }),
    ...subs.map((t) => (t ? h('dd', { class: 'stat-sub', text: t }) : null)),
  ]);
}

/** Stability class of the whole profile from its mean lapse rate, with the same thresholds as the layer list. */
export function meanLapseStability(s: Sounding): StabilityClass | null {
  const st = s.stats;
  if (st.meanLapseRate === null) return null;
  const temps = s.levels.filter((l) => l.included).map((l) => l.temperature);
  if (temps.length === 0) return null;
  const depth = st.maxAltitude - st.minAltitude;
  const meanT = temps.reduce((a, b) => a + b, 0) / temps.length;
  return classifyLayer(st.meanLapseRate, (-st.meanLapseRate * depth) / 1000, depth, Math.sqrt(st.minPressure * st.maxPressure), meanT);
}

export interface FreezingCrossing {
  altitude: number;
  /** Inside a detected inversion: below freezing beneath the crossing, warmer above it. */
  inInversion: boolean;
}

/**
 * Tag each 0 °C crossing that lies inside one of the profile's inversions (the
 * same spans the Inversions list shows). Temperature rises through 0 °C there,
 * the opposite of a freezing level.
 */
export function freezingCrossings(st: Pick<SoundingStats, 'freezingLevels' | 'inversions'>): FreezingCrossing[] {
  return st.freezingLevels.map((altitude) => ({
    altitude,
    inInversion: st.inversions.some((i) => altitude >= i.baseAltitude - 1e-6 && altitude <= i.topAltitude + 1e-6),
  }));
}

/**
 * The freezing-level tile. Only a crossing where it cools through 0 °C going up
 * is a freezing level (freezing above). A crossing inside an inversion is the
 * opposite, so it is named as such; without any crossing, say on which side of
 * the data 0 °C lies only when the profile's ends do not contradict it.
 */
export function freezingLevelSummary(s: Sounding, unit: AltitudeUnit): { label: string; value: string; sub?: string } {
  const crossings = freezingCrossings(s.stats);
  const alts = (list: FreezingCrossing[]): string => list.map((c) => formatAltitude(c.altitude, unit)).join(', ');
  const normal = crossings.filter((c) => !c.inInversion);
  const inverted = crossings.filter((c) => c.inInversion);
  if (normal.length > 0) {
    return {
      label: 'Freezing level',
      value: alts(normal),
      sub: inverted.length > 0 ? `Also 0 °C at ${alts(inverted)} in an inversion (warmer above)` : undefined,
    };
  }
  if (inverted.length > 0) {
    return { label: '0 °C crossing', value: alts(inverted), sub: 'In an inversion: below freezing beneath, warmer above' };
  }
  const temps = s.levels.filter((l) => l.included).map((l) => l.temperature);
  if (temps.length === 0) return { label: 'Freezing level', value: '—' };
  const inv = s.stats.inversions;
  // A profile that only touches 0 °C (some levels exactly 0, none across) has no crossing.
  const touches = temps.some((t) => t === 0);
  if (temps.every((t) => t === 0)) return { label: 'Freezing level', value: 'None in data', sub: 'All levels at 0 °C' };
  if (temps.every((t) => t >= 0)) {
    if (inv.some((i) => i.openBase)) {
      return { label: 'Freezing level', value: 'None in data', sub: 'All levels at or above 0 °C, colder toward the bottom' };
    }
    return { label: 'Freezing level', value: 'Above data', sub: touches ? 'Touches 0 °C without crossing it' : 'All levels warmer than 0 °C' };
  }
  if (temps.every((t) => t <= 0)) {
    if (inv.some((i) => i.openTop)) {
      return { label: 'Freezing level', value: 'None in data', sub: 'All levels at or below 0 °C, warming toward the top' };
    }
    return { label: 'Freezing level', value: 'Below data', sub: touches ? 'Touches 0 °C without crossing it' : 'All levels colder than 0 °C' };
  }
  return { label: 'Freezing level', value: '—' };
}

/**
 * Whether the air measured at the lowest level, lifted without heating, is
 * buoyant all the way to its LCL. The same parcel calculation as the Parcel
 * panel run at the measured temperature; null without a usable start level.
 */
export function unheatedCumulus(s: Sounding): CumulusVerdict | null {
  const start = includedLevelsByPressure(s.levels)[0];
  if (!start || start.dewpoint === null) return null;
  return summarizeParcel(buildParcelSpec(start, start.temperature), s.levels)?.cumulus ?? null;
}

function inversionItem(inv: Inversion, unit: AltitudeUnit): HTMLElement {
  return h('li', {}, [
    h('span', { class: 'inv-range', text: formatAltitudeRange(inv.baseAltitude, inv.topAltitude, unit) }),
    h('span', { class: 'inv-strength', text: formatTemperatureDelta(inv.strength) }),
    inv.openTop ? h('span', { class: 'tag', text: 'top above data', title: 'The inversion continues above the highest level measured' }) : null,
    inv.openBase ? h('span', { class: 'tag', text: 'base below data', title: 'The inversion continues below the lowest level measured' }) : null,
  ]);
}

function layerItem(layer: LayerLapseRate, unit: AltitudeUnit): HTMLElement {
  const lr = formatLapseRate(layer.lapseRate);
  return h('li', { class: `layer layer-${layer.stability}` }, [
    h('span', { class: 'layer-range', text: formatAltitudeRange(layer.bottomAltitude, layer.topAltitude, unit) }),
    h('span', { class: 'layer-rate', text: lr.perKm }),
    h('span', { class: 'layer-class', text: STABILITY_TEXT[layer.stability] }),
  ]);
}

function warningList(items: string[]): HTMLElement {
  return h(
    'ul',
    { class: 'warning-list' },
    items.map((w) => h('li', {}, [icon(ICONS.warning, 'icon icon-warning'), h('span', { text: w })])),
  );
}

function flightCard(flight: Flight, unit: AltitudeUnit, mode: ColorMode): HTMLElement {
  const s = flight.sounding;
  const st = s.stats;
  const included = s.levels.filter((l) => l.included).length;

  const tiles: HTMLElement[] = [
    tile('Levels used', `${st.levelCount}`, `of ${s.levels.length} logged`, `${included} included temperature levels`),
  ];
  if (st.levelCount > 0) {
    tiles.push(
      tile(
        'Altitude range',
        formatAltitudeRange(st.minAltitude, st.maxAltitude, unit),
        `${formatPressure(st.maxPressure, 0)} to ${formatPressure(st.minPressure, 0)}`,
      ),
    );
  }
  if (st.meanLapseRate !== null) {
    const lr = formatLapseRate(st.meanLapseRate);
    const stability = meanLapseStability(s);
    tiles.push(
      tile(
        'Mean lapse rate',
        lr.per100m,
        stability ? MEAN_LAPSE_TEXT[stability] : lr.perKm,
        `Least-squares fit over the included levels: ${lr.perKm}. Positive = cooling with height, negative = warming ` +
          '(inversion); dry adiabatic is 0.98 °C/100 m.',
      ),
    );
  }
  const fz = freezingLevelSummary(s, unit);
  tiles.push(
    tile(
      fz.label,
      fz.value,
      fz.sub,
      'Height where the temperature falls through 0 °C going up, so it is freezing above. A 0 °C crossing inside an ' +
        'inversion is the opposite: freezing below, warmer above.',
    ),
  );
  if (st.lcl) {
    const above = st.levelCount > 0 && st.lcl.pressure < st.minPressure;
    // Not labelled "cloud base": on a stable morning the unheated surface air cannot rise to it.
    tiles.push(
      tile(
        'LCL (lowest level)',
        formatAltitude(st.lcl.altitude, unit),
        [
          above ? `${formatPressure(st.lcl.pressure, 0)} · above data` : formatPressure(st.lcl.pressure, 0),
          unheatedCumulus(s) === 'no' ? 'Unheated air does not rise to it' : null,
        ],
        'Condensation level of the air measured at the lowest level, unheated. It is the cumulus base only if ' +
          'thermals from there reach it; use Parcel with a forecast maximum temperature.',
      ),
    );
  }
  if (st.triggerTemperature) {
    const tt = st.triggerTemperature;
    const openTop = st.inversions.some((i) => i.openTop);
    tiles.push(
      tile(
        'Trigger temperature',
        `${openTop ? '≥ ' : ''}${formatTemperature(tt.temperature)}`,
        `to reach ${formatAltitude(tt.reachesAltitude, unit)}`,
        openTop
          ? 'Surface temperature for a dry thermal to reach the top of the data. A lower bound: the inversion at the top continues above the data.'
          : 'Surface temperature (at the lowest level) for a dry thermal to reach the top of the data',
      ),
    );
  }

  const warnings = [...s.warnings];
  if (st.meanLapseRate !== null && st.meanLapseRate > DRY_LAPSE_K_KM + 0.5) {
    warnings.push(
      'Mean lapse rate is steeper than dry adiabatic, which the free air rarely sustains: probably sensor lag. Try a larger τ or trim more after takeoff.',
    );
  }

  return h('article', { class: 'stats-card' }, [
    h('header', { class: 'stats-card-header' }, [lineKey(flightColor(flight.colorSlot, mode)), h('h3', { text: s.label, title: s.fileName })]),
    h('dl', { class: 'stat-grid' }, tiles),
    h('div', { class: 'stats-block' }, [
      h('h4', { text: 'Inversions' }),
      st.inversions.length > 0
        ? h('ul', { class: 'inversion-list' }, st.inversions.map((i) => inversionItem(i, unit)))
        : h('p', { class: 'muted', text: 'None detected.' }),
    ]),
    st.layers.length > 0
      ? h('details', { class: 'stats-block layers' }, [
          h('summary', { text: `Layers (${st.layers.length})` }),
          h('ul', { class: 'layer-list' }, st.layers.map((l) => layerItem(l, unit))),
        ])
      : null,
    warnings.length > 0 ? h('div', { class: 'stats-block' }, [h('h4', { text: 'Warnings' }), warningList(warnings)]) : null,
    flight.igc.warnings.length > 0
      ? h('details', { class: 'stats-block parse-warnings' }, [
          h('summary', { text: `File notes (${flight.igc.warnings.length})` }),
          h(
            'ul',
            { class: 'note-list' },
            flight.igc.warnings.slice(0, 20).map((w) => h('li', { text: w })),
          ),
        ])
      : null,
  ]);
}

export function renderStats(
  container: HTMLElement,
  flights: readonly Flight[],
  unit: AltitudeUnit,
  mode: ColorMode,
): void {
  const visible = flights.filter((f) => f.visible);
  if (visible.length === 0) {
    container.replaceChildren(
      h('p', { class: 'placeholder', text: flights.length === 0 ? 'Load a flight to see its stats.' : 'No visible flights.' }),
    );
    return;
  }
  container.replaceChildren(...visible.map((f) => flightCard(f, unit, mode)));
}
