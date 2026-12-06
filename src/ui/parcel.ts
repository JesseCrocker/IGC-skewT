// Parcel tool: lift a user-chosen surface temperature from the lowest included
// level of the first visible flight, using that level's measured dewpoint.

import type { ParcelSpec, Sounding, SoundingLevel } from '../types';
import { lcl, parcelProfile } from '../thermo';
import { altitudeAtPressure, includedLevelsByPressure } from './analysis';
import { SURFACE_TEMPERATURE_RANGE } from './state';

/** Dewpoint depression used when the start level has no humidity (dry parcel, LCL far above). */
const DRY_PARCEL_DEPRESSION = 40;

export interface ParcelStart {
  sounding: Sounding;
  level: SoundingLevel;
}

/** Lowest included level (highest pressure) of the first visible flight that has one. */
export function parcelStart(
  series: ReadonlyArray<{ sounding: Sounding; visible: boolean }>,
): ParcelStart | null {
  for (const s of series) {
    if (!s.visible) continue;
    const bottom = includedLevelsByPressure(s.sounding.levels)[0];
    if (bottom) return { sounding: s.sounding, level: bottom };
  }
  return null;
}

/**
 * Default surface temperature when the tool is first enabled: the measured
 * start temperature rounded up to 0.5 °C, plus 1 °C, so the first parcel is
 * never colder than the air it starts in.
 */
export function defaultSurfaceTemperature(start: ParcelStart | null): number | null {
  return start ? Math.ceil(start.level.temperature * 2) / 2 + 1 : null;
}

export function buildParcelSpec(level: SoundingLevel, surfaceTemperature: number): ParcelSpec {
  const td = level.dewpoint ?? surfaceTemperature - DRY_PARCEL_DEPRESSION;
  return { pressure: level.pressure, temperature: surfaceTemperature, dewpoint: Math.min(td, surfaceTemperature) };
}

/** Result of reading the surface-temperature field. */
export type SurfaceTemperatureInput = { kind: 'empty' } | { kind: 'invalid' } | { kind: 'valid'; value: number };

/**
 * Parse the parcel's surface-temperature field. `badInput` is the input's
 * `validity.badInput`: a number input reports partial text such as "-" or "1e"
 * as an empty value, which must not be mistaken for a cleared field.
 */
export function parseSurfaceTemperature(raw: string, badInput = false): SurfaceTemperatureInput {
  const text = raw.trim();
  if (text === '') return badInput ? { kind: 'invalid' } : { kind: 'empty' };
  const v = Number(text);
  if (!Number.isFinite(v) || v < SURFACE_TEMPERATURE_RANGE.min || v > SURFACE_TEMPERATURE_RANGE.max) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', value: v };
}

/**
 * Whether the lifted parcel forms cumulus: 'yes' if it is still buoyant at its
 * LCL, 'no' if it stops (or never rises) below the LCL, 'unknown' if it is
 * still buoyant at the top of the data and the LCL lies above it.
 */
export type CumulusVerdict = 'yes' | 'no' | 'unknown';

export interface ParcelSummary {
  lcl: { pressure: number; temperature: number; altitude: number; extrapolated: boolean };
  /**
   * Where the rising parcel becomes colder than the measured air:
   * 'reached' with an interpolated level, 'above-data' if it is still warmer at
   * the top of the data, or 'none' if it starts colder than the air.
   */
  thermalTop:
    | { kind: 'reached'; pressure: number; altitude: number }
    | { kind: 'above-data'; topAltitude: number }
    | { kind: 'none' };
  cumulus: CumulusVerdict;
}

/** Compare pressures, not altitudes: the LCL altitude may be extrapolated. */
function cumulusVerdict(lclPressure: number, thermalTop: ParcelSummary['thermalTop'], topPressure: number): CumulusVerdict {
  switch (thermalTop.kind) {
    case 'none':
      return 'no';
    case 'reached':
      return thermalTop.pressure <= lclPressure ? 'yes' : 'no';
    case 'above-data':
      return lclPressure >= topPressure ? 'yes' : 'unknown';
  }
}

export function summarizeParcel(spec: ParcelSpec, levels: readonly SoundingLevel[]): ParcelSummary | null {
  const env = includedLevelsByPressure(levels).filter((l) => l.pressure <= spec.pressure + 1e-9);
  const top = env[env.length - 1];
  if (!top) return null;

  const l = lcl(spec.pressure, spec.temperature, spec.dewpoint);
  const lclAlt = altitudeAtPressure(levels, l.pressure, spec);
  const lclOut: ParcelSummary['lcl'] = {
    pressure: l.pressure,
    temperature: l.temperature,
    altitude: lclAlt?.altitude ?? 0,
    extrapolated: lclAlt?.extrapolated ?? true,
  };
  const thermalTop = findThermalTop(spec, env);
  return { lcl: lclOut, thermalTop, cumulus: cumulusVerdict(l.pressure, thermalTop, top.pressure) };
}

/** `env`: included levels from the start upward (decreasing pressure), non-empty. */
function findThermalTop(spec: ParcelSpec, env: readonly SoundingLevel[]): ParcelSummary['thermalTop'] {
  const parcelT = parcelProfile(spec.pressure, spec.temperature, spec.dewpoint, env.map((e) => e.pressure));
  const excess = env.map((e, i) => parcelT[i]! - e.temperature);
  if ((excess[0] ?? 0) < 0) return { kind: 'none' };
  for (let i = 1; i < env.length; i++) {
    const a = excess[i - 1]!;
    const b = excess[i]!;
    if (a >= 0 && b < 0) {
      const lower = env[i - 1]!;
      const upper = env[i]!;
      const f = a / (a - b);
      const lnP = Math.log(lower.pressure) + f * (Math.log(upper.pressure) - Math.log(lower.pressure));
      return { kind: 'reached', pressure: Math.exp(lnP), altitude: lower.altitude + f * (upper.altitude - lower.altitude) };
    }
  }
  return { kind: 'above-data', topAltitude: env[env.length - 1]!.altitude };
}
