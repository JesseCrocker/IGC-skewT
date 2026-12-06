// Hover readout: a table with one column per hovered flight and one row per
// quantity (units live in the row headers so cells stay compact and aligned).
// Doubles as the accessible table view of whatever the cursor is on.

import type { ExcludeReason, SoundingLevel, WindLevel } from '../types';
import { isaAltitude } from '../thermo';
import type { ColorMode } from './colors';
import { flightColor } from './colors';
import { h, lineKey } from './dom';
import type { AltitudeUnit, WindUnit } from './format';
import {
  formatAltitude,
  formatElapsed,
  formatInteger,
  formatLocalTime,
  formatNumber,
  formatPressure,
  formatSigned,
  formatTemperature,
  formatUtcOffset,
  formatWind,
  metersToUnit,
  EN_DASH,
  NBSP,
} from './format';
import { airRelativeHumidity, localLapseRate, windAtPressure } from './analysis';
import type { Flight } from './state';

export interface ReadoutRow {
  flight: Flight;
  level: SoundingLevel;
}

/** `primary`: index of the row the pointer is on (default 0); the one-line strip shows it. */
export type ReadoutModel =
  | { source: 'skewt'; pressure: number; temperature: number; rows: ReadoutRow[]; primary?: number }
  | { source: 'timeseries'; rows: ReadoutRow[]; primary?: number };

export interface ReadoutContext {
  unit: AltitudeUnit;
  windUnit: WindUnit;
  mode: ColorMode;
}

/** The vario's wind estimate at the level's height, if it has one. */
function rowWind({ flight, level }: ReadoutRow): WindLevel | null {
  return windAtPressure(flight.sounding.winds, level.pressure);
}

const EXCLUDE_REASON_TEXT: Record<ExcludeReason, string> = {
  'ground-before': 'on the ground before takeoff',
  'ground-after': 'on the ground after landing or during a ground stop',
  'trim-start': 'inside the trim period after takeoff or a relaunch',
  'phase-filter': 'flight phase filtered out',
  invalid: 'no usable pressure or temperature',
};

interface Quantity {
  label: string;
  title?: string;
  value(row: ReadoutRow, ctx: ReadoutContext): string;
  cellTitle?(row: ReadoutRow): string | undefined;
}

function quantities(
  ctx: ReadoutContext,
  showLogged: boolean,
  showWind: boolean,
  tzHours: number | null,
  compact: boolean,
): Quantity[] {
  const localTime = ({ flight, level }: ReadoutRow, withSeconds: boolean): string =>
    formatLocalTime(level.time, flight.sounding.timezoneOffsetHours, withSeconds);
  const q: Array<Quantity | null> = [
    {
      label: `Time (${formatUtcOffset(tzHours)})`,
      title: 'Local time of the measurement, in the timezone the logger recorded',
      // Seconds are dropped when several columns compete for the sidebar width; the cell tooltip keeps them.
      value: (row) => localTime(row, !compact),
      cellTitle: compact ? (row) => localTime(row, true) : undefined,
    },
    {
      label: 'Elapsed',
      title: 'Minutes:seconds since takeoff',
      value: ({ level }) => formatElapsed(level.elapsed),
    },
    { label: 'p (hPa)', title: 'Static pressure', value: ({ level }) => formatNumber(level.pressure, 1) },
    {
      label: `Alt (${ctx.unit})`,
      title: 'GNSS altitude above mean sea level (pressure altitude if no GNSS)',
      value: ({ level }) => formatInteger(metersToUnit(level.altitude, ctx.unit)),
    },
    {
      label: 'T (°C)',
      title: 'Air temperature as plotted (lag-corrected when τ > 0)',
      value: ({ level }) => formatNumber(level.temperature, 1),
    },
    showLogged
      ? {
          label: 'T logged (°C)',
          title: 'Temperature exactly as logged, before lag correction',
          value: ({ level }) => formatNumber(level.rawTemperature, 1),
        }
      : null,
    {
      label: 'Td (°C)',
      title: 'Dewpoint',
      value: ({ level }) => (level.dewpoint === null ? EN_DASH : formatNumber(level.dewpoint, 1)),
    },
    {
      label: 'RH (%)',
      title: 'Relative humidity of the air, from T and Td',
      value: ({ level }) => {
        const rh = airRelativeHumidity(level);
        return rh === null ? EN_DASH : formatInteger(rh);
      },
      cellTitle: ({ level }) =>
        level.relativeHumidity === null
          ? undefined
          : `Logged ${formatInteger(level.relativeHumidity)} % (relative to the sensor's own temperature)`,
    },
    {
      label: 'T−Td (°C)',
      title: 'Spread (dewpoint depression)',
      value: ({ level }) => (level.dewpoint === null ? EN_DASH : formatNumber(level.temperature - level.dewpoint, 1)),
    },
    {
      label: 'θ (K)',
      title: 'Potential temperature',
      value: ({ level }) => formatNumber(level.potentialTemperature, 1),
    },
    {
      label: 'w (g/kg)',
      title: 'Water-vapour mixing ratio',
      value: ({ level }) => (level.mixingRatio === null ? EN_DASH : formatNumber(level.mixingRatio, 2)),
    },
    {
      label: 'Γ (°C/100 m)',
      title: 'Local lapse rate over ≥60 m around this level (positive = cooling with height; dry adiabatic ≈ 0.98)',
      value: ({ flight, level }) => {
        const lr = localLapseRate(flight.sounding.levels, level);
        // 0.1 °C/100 m: the profile's 0.1 °C steps over ≥60 m cannot support more.
        return lr === null ? EN_DASH : formatNumber(lr / 10, 1);
      },
    },
    {
      label: 'Vario (m/s)',
      title: 'Vertical speed (positive = climbing)',
      value: ({ level }) => formatSigned(level.verticalSpeed, 1),
    },
    showWind
      ? {
          label: `Wind (${ctx.windUnit})`,
          title: "Direction the wind blows from (degrees true) and speed: the vario's own coarse estimate",
          value: (row) => {
            const w = rowWind(row);
            return w ? formatWind(w.direction, w.speed, ctx.windUnit) : EN_DASH;
          },
        }
      : null,
  ];
  return q.filter((x): x is Quantity => x !== null);
}

export class Readout {
  private readonly container: HTMLElement;
  private readonly strip: HTMLElement;
  /** What is on screen, so a unit or theme change can redraw it. */
  private last: { model: ReadoutModel; stale: boolean } | null = null;

  constructor(container: HTMLElement, strip: HTMLElement) {
    this.container = container;
    this.strip = strip;
    this.reset();
  }

  /** Back to the initial hint (e.g. after the flight set changes). */
  reset(): void {
    this.last = null;
    this.container.classList.remove('is-stale');
    this.container.replaceChildren(
      h('p', { class: 'placeholder', text: 'Hover or touch the chart to read values at a level.' }),
      h('p', { class: 'placeholder readout-touch-hint', text: 'On a phone: tap to read; touch and hold, then drag to scan up and down.' }),
    );
    this.strip.textContent = '';
    this.strip.classList.remove('is-active');
  }

  /** Pointer left the chart: keep the last values (useful on touch) but dim them. */
  markStale(): void {
    if (this.last) this.last.stale = true;
    this.container.classList.add('is-stale');
    this.strip.classList.add('is-stale');
  }

  /** Redraw the current values in new units or colours, keeping them dimmed if they were. */
  refresh(ctx: ReadoutContext): void {
    const last = this.last;
    if (!last) return;
    this.show(last.model, ctx);
    if (last.stale) this.markStale();
  }

  show(model: ReadoutModel, ctx: ReadoutContext): void {
    this.last = { model, stale: false };
    this.container.classList.remove('is-stale');
    this.strip.classList.remove('is-stale');
    const children: Node[] = [];

    if (model.source === 'skewt') {
      children.push(
        h('p', { class: 'readout-cursor' }, [
          h('span', { class: 'readout-cursor-label', text: 'Cursor ' }),
          `${formatPressure(model.pressure)} · ${formatAltitude(isaAltitude(model.pressure), ctx.unit)} pressure alt. · ${formatTemperature(model.temperature)}`,
        ]),
      );
    }

    if (model.rows.length === 0) {
      children.push(h('p', { class: 'placeholder', text: 'No measured level near the cursor.' }));
      this.container.replaceChildren(...children);
      this.strip.textContent = '';
      this.strip.classList.remove('is-active');
      return;
    }

    const showLogged = model.rows.some((r) => Math.abs(r.level.rawTemperature - r.level.temperature) >= 0.05);
    const showWind = model.rows.some((r) => rowWind(r) !== null);
    const compact = model.rows.length > 2;
    const qs = quantities(ctx, showLogged, showWind, model.rows[0]!.flight.sounding.timezoneOffsetHours, compact);

    const headRow = h('tr', {}, [h('th', { attrs: { scope: 'col' } }, [h('span', { class: 'visually-hidden', text: 'Quantity' })])]);
    for (const row of model.rows) {
      const s = row.flight.sounding;
      const start = formatLocalTime(s.takeoffTime ?? s.startTime, s.timezoneOffsetHours);
      const excluded = !row.level.included;
      headRow.append(
        h('th', { attrs: { scope: 'col' }, title: s.label }, [
          lineKey(flightColor(row.flight.colorSlot, ctx.mode), false),
          h('span', { class: 'readout-col-name', text: start }),
          excluded
            ? h('span', {
                class: 'tag tag-muted',
                text: 'excl.',
                title: `Excluded: ${row.level.excludeReason ? EXCLUDE_REASON_TEXT[row.level.excludeReason] : 'not used'}`,
              })
            : null,
        ]),
      );
    }

    const body = h('tbody');
    for (const q of qs) {
      const tr = h('tr', {}, [h('th', { attrs: { scope: 'row' }, text: q.label, title: q.title })]);
      for (const row of model.rows) tr.append(h('td', { text: q.value(row, ctx), title: q.cellTitle?.(row) }));
      body.append(tr);
    }

    children.push(
      h('div', { class: 'table-scroll' }, [
        h('table', { class: `readout-table${model.rows.length > 3 ? ' is-dense' : ''}` }, [
          h('caption', { class: 'visually-hidden', text: 'Measured values at the hovered level, one column per flight' }),
          h('thead', {}, [headRow]),
          body,
        ]),
      ]),
    );
    this.container.replaceChildren(...children);

    // Compact one-line version under the chart (visible on narrow screens only),
    // for the flight under the pointer.
    const first = model.rows[model.primary ?? 0] ?? model.rows[0]!;
    const l = first.level;
    const td = l.dewpoint === null ? '' : ` · Td ${formatTemperature(l.dewpoint)}`;
    const wind = rowWind(first);
    const windText = wind ? ` · wind ${formatWind(wind.direction, wind.speed, ctx.windUnit)}${NBSP}${ctx.windUnit}` : '';
    const more = model.rows.length > 1 ? ` · +${model.rows.length - 1} more` : '';
    this.strip.textContent =
      `${formatLocalTime(l.time, first.flight.sounding.timezoneOffsetHours, true)} · ` +
      `${formatPressure(l.pressure)} · ${formatAltitude(l.altitude, ctx.unit)} · ` +
      `T ${formatTemperature(l.temperature)}${td}${windText}${more}`;
    this.strip.style.setProperty('--strip-color', flightColor(first.flight.colorSlot, ctx.mode));
    this.strip.classList.add('is-active');
  }
}
