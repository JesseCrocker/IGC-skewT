// Pure formatting and unit-conversion helpers for the UI. No DOM access, so
// they are unit-tested directly. Output is deliberately locale-independent
// (en-US grouping, ISO dates) so readouts and tests are stable.

import { KMH_PER_MS, KT_PER_MS, M_PER_FT } from '../thermo';

export type AltitudeUnit = 'm' | 'ft';
export type WindUnit = 'kt' | 'km/h' | 'm/s';

/** Typographic minus (U+2212); same width as '+' in tabular figures. */
export const MINUS = '\u2212';
/** En dash (U+2013) for ranges and missing values. */
export const EN_DASH = '\u2013';
/** No-break space between a number and its unit. */
export const NBSP = '\u00a0';

const intFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** Fixed-decimal number with a typographic minus; never prints "-0.0". */
export function formatNumber(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return EN_DASH;
  const fixed = value.toFixed(decimals);
  // (-0.04).toFixed(1) yields "-0.0"; treat anything that rounds to zero as zero.
  if (Number(fixed) === 0) return (0).toFixed(decimals);
  return fixed.startsWith('-') ? MINUS + fixed.slice(1) : fixed;
}

/** Like formatNumber but always signed ("+1.2", "−0.8", "0.0"). */
export function formatSigned(value: number, decimals = 1): string {
  const s = formatNumber(value, decimals);
  if (s === EN_DASH || s.startsWith(MINUS) || Number(s) === 0) return s;
  return `+${s}`;
}

/** Rounded integer with en-US thousands grouping and a typographic minus. */
export function formatInteger(value: number): string {
  if (!Number.isFinite(value)) return EN_DASH;
  const rounded = Math.round(value);
  if (rounded === 0) return '0';
  const s = intFormat.format(rounded);
  return s.startsWith('-') ? MINUS + s.slice(1) : s;
}

// ---------------------------------------------------------------------------
// Quantities
// ---------------------------------------------------------------------------

export function metersToUnit(m: number, unit: AltitudeUnit): number {
  return unit === 'ft' ? m / M_PER_FT : m;
}

export function formatTemperature(c: number, decimals = 1): string {
  return `${formatNumber(c, decimals)}${NBSP}°C`;
}

export function formatTemperatureDelta(c: number, decimals = 1): string {
  return `${formatSigned(c, decimals)}${NBSP}°C`;
}

export function formatPressure(hPa: number, decimals = 1): string {
  return `${formatNumber(hPa, decimals)}${NBSP}hPa`;
}

export function formatAltitude(m: number, unit: AltitudeUnit): string {
  return `${formatInteger(metersToUnit(m, unit))}${NBSP}${unit}`;
}

export function windSpeedToUnit(ms: number, unit: WindUnit): number {
  return unit === 'kt' ? ms * KT_PER_MS : unit === 'km/h' ? ms * KMH_PER_MS : ms;
}

/**
 * Wind as "250° 12": the direction it blows from (three digits, degrees true)
 * and the speed in `unit` (whole numbers, tenths for m/s). The unit is left to
 * the caller's label.
 */
export function formatWind(directionDeg: number, speedMs: number, unit: WindUnit): string {
  if (!Number.isFinite(directionDeg) || !Number.isFinite(speedMs)) return EN_DASH;
  const dir = String(((Math.round(directionDeg) % 360) + 360) % 360).padStart(3, '0');
  return `${dir}°${NBSP}${formatNumber(windSpeedToUnit(speedMs, unit), unit === 'm/s' ? 1 : 0)}`;
}

/** "990–1,570 m" (ordered low→high regardless of argument order). */
export function formatAltitudeRange(a: number, b: number, unit: AltitudeUnit): string {
  const lo = formatInteger(metersToUnit(Math.min(a, b), unit));
  const hi = formatInteger(metersToUnit(Math.max(a, b), unit));
  return `${lo}${EN_DASH}${hi}${NBSP}${unit}`;
}

/** Lapse rate (°C/km, positive = cooling with height) in both conventional units. */
export function formatLapseRate(cPerKm: number): { per100m: string; perKm: string } {
  return {
    per100m: `${formatNumber(cPerKm / 10, 2)}${NBSP}°C/100${NBSP}m`,
    perKm: `${formatNumber(cPerKm, 1)}${NBSP}°C/km`,
  };
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Shift a UTC instant to local wall-clock time: the returned Date's UTC fields read as local time. */
function toLocalWallClock(utcMs: number, tzHours: number | null): Date {
  return new Date(utcMs + (tzHours ?? 0) * 3_600_000);
}

/**
 * Local time of day "HH:MM" (or "HH:MM:SS") using the flight's own timezone
 * offset (IGC HFTZN), not the viewer's. Without an offset the time is UTC and
 * suffixed " UTC" so it is never mistaken for local time.
 */
export function formatLocalTime(utcMs: number, tzHours: number | null, withSeconds = false): string {
  const d = toLocalWallClock(utcMs, tzHours);
  const hm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  const s = withSeconds ? `${hm}:${pad2(d.getUTCSeconds())}` : hm;
  return tzHours === null ? `${s}${NBSP}UTC` : s;
}

/** Local calendar date "YYYY-MM-DD" in the flight's timezone. */
export function formatLocalDate(utcMs: number, tzHours: number | null): string {
  const d = toLocalWallClock(utcMs, tzHours);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** "UTC−7", "UTC+5:30", "UTC". */
export function formatUtcOffset(tzHours: number | null): string {
  if (tzHours === null || tzHours === 0) return 'UTC';
  const sign = tzHours < 0 ? MINUS : '+';
  const abs = Math.abs(tzHours);
  const h = Math.floor(abs);
  const m = Math.round((abs - h) * 60);
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${pad2(m)}`;
}

/** Human duration: "42 s", "5 min 07 s", "1 h 05 min". */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return EN_DASH;
  const total = Math.round(seconds);
  if (total < 60) return `${total}${NBSP}s`;
  if (total < 3600) return `${Math.floor(total / 60)}${NBSP}min ${pad2(total % 60)}${NBSP}s`;
  return `${Math.floor(total / 3600)}${NBSP}h ${pad2(Math.floor((total % 3600) / 60))}${NBSP}min`;
}

/** "+2:35" / "−0:40": minutes:seconds since takeoff, for readouts. */
export function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds)) return EN_DASH;
  const sign = seconds < 0 ? MINUS : '+';
  const abs = Math.round(Math.abs(seconds));
  return `${sign}${Math.floor(abs / 60)}:${pad2(abs % 60)}`;
}
