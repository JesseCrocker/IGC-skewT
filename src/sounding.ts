// Turns a parsed IGC flight log into a temperature/humidity sounding.
//
// Pipeline: B fixes → smoothed vertical/ground speed → takeoff, landing and
// ground stops in between → one SoundingLevel per K record (OAT/HUM; per B fix
// when OAT is a B-record extension) with pressure from the ISA pressure
// altitude → sensor-lag correction on each flying leg → exclusion flags →
// binned profile statistics. Winds come from the logger's own B-record wind
// estimate (WDI/WSP).

import type {
  ExcludeReason,
  FlightPhase,
  IgcFile,
  IgcFix,
  IgcKRecord,
  Inversion,
  LayerLapseRate,
  LoggerKind,
  ParcelSpec,
  Sounding,
  SoundingLevel,
  SoundingOptions,
  SoundingStats,
  StabilityClass,
  WindLevel,
} from './types';
import { parseExtNumber } from './igc/parser';
import {
  DRY_LAPSE_K_KM,
  G,
  KMH_PER_MS,
  Rd,
  ZERO_C,
  dewpointFromVaporPressure,
  dryParcelThickness,
  isaAltitude,
  isaPressure,
  lcl,
  mixingRatio,
  moistLapseRateKkm,
  potentialTemperature,
  saturationVaporPressure,
  triggerTemperature,
  vaporPressureFromRH,
  virtualTemperature,
} from './thermo';

/**
 * Defaults chosen from the four 2026-12-03 Leaf sample flights (sweep over
 * τ ∈ 0…180 s and trim ∈ 0…120 s):
 * - trim 60 s drops the first three K records (~0, 21, 42 s). Every flight shows
 *   a 1.1–1.7 °C drop in its first 20 s at whatever altitude it launched, which
 *   flight 3, passing the same altitudes 80 s into its flight, did not see. Keeping
 *   the 42 s sample still worsens agreement between flights (shape RMS 0.75 vs 0.66 °C).
 * - τ = 30 s is the best agreement between flights in the lower band that every
 *   setting shares (shape RMS 0.24 °C vs 0.26 raw, 0.37 at τ = 60). It
 *   adds no layer steeper than 15 °C/km, and roughness grows only from 0.15 to
 *   0.16 °C. τ ≥ 60 s adds 4–14 layers steeper than 15 °C/km (up to 50 °C/km
 *   at τ = 120) and cold pools that no other flight confirms. The temperature minimum sits at the same
 *   altitude (~1267 m) in flights 3 and 4 although they reach it 185 s and 103 s
 *   after launch, so the in-flight cooling is mostly a real inversion, not a
 *   minutes-long sensor lag.
 */
export const DEFAULT_SOUNDING_OPTIONS: SoundingOptions = {
  lagTimeConstant: 30,
  trimStartSeconds: 60,
  excludeGround: true,
  phases: ['ascent', 'descent', 'level'],
  rhSensorTemperatureOffset: 'auto',
};

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Half-width of the window used to smooth vertical and ground speed (≈10 s total). */
const SPEED_HALF_WINDOW_MS = 5_000;
/** On the ground: slower than this… */
const STATIONARY_SPEED_KMH = 5;
/** …and climbing/sinking slower than this. */
const STATIONARY_VS = 0.3;
/** Clearly flying: faster than this over the ground… */
const AIRBORNE_SPEED_KMH = 10;
/** …or climbing/sinking faster than this. */
const AIRBORNE_VS = 0.8;
const MIN_STATIONARY_MS = 15_000;
/** A stationary run that lasts until the log ends may be shorter: the logger stopped (Leaf auto-stop). */
const MIN_STATIONARY_AT_END_MS = 8_000;
const MIN_AIRBORNE_MS = 10_000;
/** Non-matching fixes this short do not break a run (GPS speed blips, handling the vario). */
const RUN_MERGE_GAP_MS = 5_000;
/** Takeoff is never placed more than this before the first sustained flying segment. */
const TAKEOFF_LEAD_MS = 10_000;
/** Pressure-altitude band around the landing field that counts as "on the ground". */
const GROUND_BAND_PA_M = 3;
const GROUND_BAND_GNSS_M = 10;
/**
 * A stationary stretch between two flying segments is a ground stop (top-landing,
 * waiting after a lift, retrieve) only if it lasts this long…
 */
const GROUND_STOP_MIN_MS = 120_000;
/** …its altitude stays within this range (a pilot hovering in lift wobbles more)… */
const GROUND_STOP_RANGE_PA_M = 3;
const GROUND_STOP_RANGE_GNSS_M = 20;
/** …and every position is within this distance of the stop's mean position. */
const GROUND_STOP_SPREAD_M = 30;
/**
 * A segment ending in a ground stop that climbed this much without ever sinking,
 * along a track at least this straight (net distance / path length, positions
 * sampled every 10 s) was a lift or cable car ride: circling in a thermal or
 * beating along a ridge is never straight.
 */
const RIDE_MIN_CLIMB_M = 100;
const RIDE_MIN_STRAIGHTNESS = 0.9;
const RIDE_TRACK_SAMPLE_MS = 10_000;
/** K records further than this from any B fix get no trustworthy altitude. */
const MAX_INTERP_GAP_MS = 60_000;
const MAX_EXTRAPOLATE_MS = 30_000;
/** Lag correction never differentiates across a gap in K records longer than this. */
const LAG_SEGMENT_GAP_MS = 120_000;
/** Half-width of the local-regression window for dT/dt. With K records every ~20 s
 * this spans 5 samples; ±30 s (3 samples) doubled the added noise on the sample flights. */
const LAG_HALF_WINDOW_MS = 45_000;
const PHASE_VS = 0.3;
/**
 * The Leaf's wind estimate is one persistent circle fit, not a windowed
 * measurement, so neighbouring altitudes are not independent: bins are coarse.
 */
const WIND_BIN_M = 100;
const WIND_MIN_FIXES = 10;
/** Estimates from the first seconds after the estimator (re)starts are still converging from zero. */
const WIND_WARMUP_MS = 30_000;
/** Pressure-altitude bin for the statistics profile. */
const STATS_BIN_M = 40;
const TRACK_MAX_POINTS = 2000;
/** OAT resolution of K-record loggers (Leaf: 0.1 °C). */
const DEFAULT_TEMPERATURE_RESOLUTION = 0.1;
/** Temperature differences below this are within the AHT20's ±0.2 °C accuracy. */
const SIGNIFICANT_DT = 0.3;
/** A bin this much colder than the warmest so far ends an inversion (smaller dips are noise). */
const INVERSION_DIP_TOLERANCE = 0.15;
/**
 * Layers are at least as deep as one temperature step per this lapse rate
 * (°C/km): 100 m at 0.1 °C resolution, where a single 40 m bin pair would be
 * uncertain by several °C/km.
 */
const LAYER_STEP_LAPSE = 1;
const ISOTHERMAL_LAPSE = 1; // °C/km
/** Lapse rates within this of Γd count as "unstable" (dry adiabatic) rather than conditional. */
const DRY_ADIABAT_BAND = 0.5; // °C/km
const PLAUSIBLE_OAT: readonly [number, number] = [-80, 60];
const PLAUSIBLE_PA: readonly [number, number] = [-1000, 15000];
const LEAF_RH_OFFSET = 3;
const HEAT_SOAK_WINDOW_S = 120;
/** Steepest inversion we accept as real when judging start-of-flight cooling (°C/km). */
const HEAT_SOAK_MAX_INVERSION = 15;

// ---------------------------------------------------------------------------
// Logger detection
// ---------------------------------------------------------------------------

/** Leaf varios write an "XLV" A record and an HFFTY like "Leaf:3C:DC:…". */
export function detectLogger(igc: IgcFile): LoggerKind {
  if (/^XLV/i.test(igc.loggerId)) return 'leaf';
  if (/leaf/i.test(igc.header.loggerType ?? '')) return 'leaf';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Fix series: smoothed speeds and flight state per B fix
// ---------------------------------------------------------------------------

interface FixSeries {
  fixes: readonly IgcFix[];
  t: number[];
  /** Pressure altitude (m, ISA) or null. */
  pa: (number | null)[];
  /** GNSS altitude (m MSL) or null. */
  gnss: (number | null)[];
  /** Vertical speed m/s, smoothed over ~10 s; null when no altitude source. */
  vs: (number | null)[];
  /** Ground speed km/h, smoothed over ~10 s; null when unknown. */
  gs: (number | null)[];
  hasPressureAltitude: boolean;
}

/**
 * Least-squares slope dy/dt (per ms) over samples within ±halfWindow of each
 * sample, skipping nulls. Each window is widened to at least the nearest
 * neighbour on each side, so sparse samples still get a central difference and
 * series ends get a one-sided one. Null where fewer than two distinct times.
 */
function localSlopes(t: readonly number[], y: readonly (number | null)[], halfWindowMs: number): (number | null)[] {
  const idx: number[] = [];
  for (let i = 0; i < y.length; i++) if (y[i] !== null && Number.isFinite(y[i])) idx.push(i);
  const out = new Array<number | null>(y.length).fill(null);
  let lo = 0;
  let hi = 0;
  for (let k = 0; k < idx.length; k++) {
    const ti = t[idx[k]!]!;
    while (t[idx[lo]!]! < ti - halfWindowMs) lo++;
    if (hi < k) hi = k;
    while (hi + 1 < idx.length && t[idx[hi + 1]!]! <= ti + halfWindowMs) hi++;
    const a = lo === k && k > 0 ? k - 1 : lo;
    const b = hi === k && k + 1 < idx.length ? k + 1 : hi;
    let n = 0;
    let st = 0;
    let sy = 0;
    for (let j = a; j <= b; j++) {
      st += t[idx[j]!]! - ti;
      sy += y[idx[j]!]!;
      n++;
    }
    const mt = st / n;
    const my = sy / n;
    let stt = 0;
    let sty = 0;
    for (let j = a; j <= b; j++) {
      const dt = t[idx[j]!]! - ti - mt;
      stt += dt * dt;
      sty += dt * (y[idx[j]!]! - my);
    }
    out[idx[k]!] = stt > 0 ? sty / stt : null;
  }
  return out;
}

/** Mean of non-null values within ±halfWindow of each sample (null if none). */
function movingMean(t: readonly number[], y: readonly (number | null)[], halfWindowMs: number): (number | null)[] {
  const out = new Array<number | null>(y.length).fill(null);
  let lo = 0;
  let hi = -1;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < y.length; i++) {
    while (hi + 1 < y.length && t[hi + 1]! <= t[i]! + halfWindowMs) {
      hi++;
      const v = y[hi];
      if (v !== null && v !== undefined) {
        sum += v;
        n++;
      }
    }
    while (t[lo]! < t[i]! - halfWindowMs) {
      const v = y[lo];
      if (v !== null && v !== undefined) {
        sum -= v;
        n--;
      }
      lo++;
    }
    out[i] = n > 0 ? sum / n : null;
  }
  return out;
}

function haversineM(a: Pick<IgcFix, 'lat' | 'lon'>, b: Pick<IgcFix, 'lat' | 'lon'>): number {
  const R = 6_371_008.8;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Ground speed (km/h) from positions: straight-line distance across a ±halfWindow span. */
function groundSpeedFromPositions(fixes: readonly IgcFix[], halfWindowMs: number): (number | null)[] {
  const good: number[] = [];
  fixes.forEach((f, i) => {
    if (f.valid && Number.isFinite(f.lat) && Number.isFinite(f.lon)) good.push(i);
  });
  const out = new Array<number | null>(fixes.length).fill(null);
  if (good.length < 2) return out;
  let lo = 0;
  let hi = 0;
  let k = 0;
  for (let i = 0; i < fixes.length; i++) {
    const ti = fixes[i]!.time;
    while (k + 1 < good.length && fixes[good[k + 1]!]!.time <= ti) k++;
    while (fixes[good[lo]!]!.time < ti - halfWindowMs && lo < k) lo++;
    if (hi < k) hi = k;
    while (hi + 1 < good.length && fixes[good[hi + 1]!]!.time <= ti + halfWindowMs) hi++;
    let a = lo;
    let b = hi;
    if (a === b) {
      if (b + 1 < good.length) b++;
      else if (a > 0) a--;
    }
    const fa = fixes[good[a]!]!;
    const fb = fixes[good[b]!]!;
    const dt = fb.time - fa.time;
    out[i] = dt > 0 ? (haversineM(fa, fb) / dt) * 3_600 : null;
  }
  return out;
}

function buildFixSeries(igc: IgcFile): FixSeries {
  const fixes = igc.fixes;
  const t = fixes.map((f) => f.time);
  const pa = fixes.map((f) => (f.pressureAltitude !== null && Number.isFinite(f.pressureAltitude) ? f.pressureAltitude : null));
  const gnss = fixes.map((f) => (f.gnssAltitude !== null && Number.isFinite(f.gnssAltitude) ? f.gnssAltitude : null));
  const hasPressureAltitude = pa.some((v) => v !== null);
  const hasExt = (code: string): boolean => igc.iExtensions.some((e) => e.code === code);

  // Vertical speed: regression of pressure altitude over ~10 s. Pressure
  // altitude is preferred over the logger's VAR because VAR (on the Leaf a 1 s
  // Kalman average including the accelerometer) spikes when the vario is
  // handled on the ground, which would break landing detection.
  let vs: (number | null)[];
  if (hasPressureAltitude) {
    vs = localSlopes(t, pa, SPEED_HALF_WINDOW_MS).map((s) => (s === null ? null : s * 1000));
  } else if (hasExt('VAR')) {
    const raw = fixes.map((f) => {
      const v = parseExtNumber(f.extensions.VAR);
      return v === null ? null : v / 10; // VAR is in 0.1 m/s
    });
    vs = movingMean(t, raw, SPEED_HALF_WINDOW_MS);
  } else {
    vs = localSlopes(t, gnss, SPEED_HALF_WINDOW_MS).map((s) => (s === null ? null : s * 1000));
  }

  let gs: (number | null)[];
  const gsp = hasExt('GSP') ? fixes.map((f) => parseExtNumber(f.extensions.GSP)) : [];
  if (gsp.some((v) => v !== null && v > 0)) {
    gs = movingMean(t, gsp, SPEED_HALF_WINDOW_MS);
  } else {
    gs = groundSpeedFromPositions(fixes, SPEED_HALF_WINDOW_MS);
  }
  return { fixes, t, pa, gnss, vs, gs, hasPressureAltitude };
}

interface Run {
  start: number;
  end: number;
}

/** Runs of `true`, merging runs separated by at most `mergeGapMs`. */
function findRuns(flags: readonly boolean[], t: readonly number[], mergeGapMs: number): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < flags.length; i++) {
    if (!flags[i]) continue;
    const last = runs[runs.length - 1];
    if (last && t[i]! - t[last.end]! <= mergeGapMs) last.end = i;
    else runs.push({ start: i, end: i });
  }
  return runs;
}

const runDuration = (r: Run, t: readonly number[]): number => t[r.end]! - t[r.start]!;

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A ground stop inside the flight window, as fix indices: first fix on the ground, first fix flying again. */
interface GroundStop {
  start: number;
  end: number;
}

interface FlightWindow {
  takeoffIndex: number | null;
  landingIndex: number | null;
  /** Ground stops between takeoff and landing (top-landing, waiting after a lift), in time order. */
  stops: GroundStop[];
  /** Lift rides that ended in a ground stop and count as ground, as fix indices [start, end). */
  rides: Array<GroundStop & { climb: number }>;
}

/** The altitude series that ground detection uses, and its ground band. */
function groundAltitude(s: FixSeries): { alt: readonly (number | null)[]; band: number; stopRange: number } {
  return s.hasPressureAltitude
    ? { alt: s.pa, band: GROUND_BAND_PA_M, stopRange: GROUND_STOP_RANGE_PA_M }
    : { alt: s.gnss, band: GROUND_BAND_GNSS_M, stopRange: GROUND_STOP_RANGE_GNSS_M };
}

/**
 * Launch for the flying segment that starts at fix `airStart`: just after the
 * last stationary fix in [from, airStart), but never more than 10 s before the
 * segment, so walking to launch stays on the ground.
 */
function launchIndex(s: FixSeries, stationary: readonly boolean[], from: number, airStart: number): number {
  let launch = from;
  for (let i = airStart - 1; i >= from; i--) {
    if (stationary[i]) {
      launch = i + 1;
      break;
    }
  }
  const earliest = s.t[airStart]! - TAKEOFF_LEAD_MS;
  while (launch < airStart && s.t[launch]! < earliest) launch++;
  return launch;
}

/**
 * Touchdown before the stationary fixes [from, to] that follow the flying
 * segment ending at fix `airEnd`: moved back to the first fix already within a
 * few metres of the field altitude (catches a ground roll, kiting or walking at
 * constant altitude), but never earlier than `floor` + 1 or later than airEnd + 1.
 */
function touchdownIndex(s: FixSeries, from: number, to: number, airEnd: number, floor: number): number {
  const { alt, band } = groundAltitude(s);
  const onField: number[] = [];
  for (let i = from; i <= to; i++) {
    const a = alt[i];
    if (a !== null && a !== undefined) onField.push(a);
  }
  let k = from;
  if (onField.length > 0) {
    const field = median(onField);
    while (k - 1 > floor) {
      const a = alt[k - 1];
      if (a === null || a === undefined || Math.abs(a - field) > band) break;
      k--;
    }
  }
  return Math.min(k, airEnd + 1);
}

/**
 * Whether stationary fixes [from, to] between two flying segments are a stop on
 * the ground rather than a pilot hovering in lift: long, at one altitude to
 * within a few metres, and in one spot.
 */
function isGroundStop(s: FixSeries, from: number, to: number): boolean {
  if (s.t[to]! - s.t[from]! < GROUND_STOP_MIN_MS) return false;
  const { alt, stopRange } = groundAltitude(s);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i <= to; i++) {
    const a = alt[i];
    if (a === null || a === undefined) continue;
    lo = Math.min(lo, a);
    hi = Math.max(hi, a);
  }
  if (!(lo <= hi && hi - lo <= stopRange)) return false;
  const pts = s.fixes.slice(from, to + 1).filter((f) => f.valid);
  if (pts.length < 2) return true;
  const centre = {
    lat: pts.reduce((sum, f) => sum + f.lat, 0) / pts.length,
    lon: pts.reduce((sum, f) => sum + f.lon, 0) / pts.length,
  };
  return pts.every((f) => haversineM(centre, f) <= GROUND_STOP_SPREAD_M);
}

/**
 * Climb (m) of fixes [from, to) if they look like a lift or cable car ride: at
 * least RIDE_MIN_CLIMB_M up, never sinking like a glider, along a straight track.
 * Null otherwise, or when there are too few positions to tell.
 */
function rideClimb(s: FixSeries, from: number, to: number): number | null {
  const { alt } = groundAltitude(s);
  let first: number | null = null;
  let last: number | null = null;
  const track: IgcFix[] = [];
  for (let i = from; i < to; i++) {
    const v = s.vs[i];
    if (v !== null && v !== undefined && v <= -AIRBORNE_VS) return null;
    const a = alt[i];
    if (a !== null && a !== undefined) {
      first ??= a;
      last = a;
    }
    const f = s.fixes[i]!;
    const prev = track[track.length - 1];
    if (f.valid && (!prev || f.time - prev.time >= RIDE_TRACK_SAMPLE_MS)) track.push(f);
  }
  if (first === null || last === null || last - first < RIDE_MIN_CLIMB_M || track.length < 3) return null;
  let path = 0;
  for (let k = 1; k < track.length; k++) path += haversineM(track[k - 1]!, track[k]!);
  const straightness = path > 0 ? haversineM(track[0]!, track[track.length - 1]!) / path : 0;
  return straightness >= RIDE_MIN_STRAIGHTNESS ? last - first : null;
}

/**
 * Takeoff: the first fix if the log starts flying (Leaf auto-start), else the
 * end of the last stationary run before the first sustained flying segment —
 * but never more than 10 s before that segment.
 *
 * Landing: the first stationary run (ground speed < 5 km/h, |vs| < 0.3 m/s for
 * ≥ 15 s, or ≥ 8 s when the log ends there) after the last sustained flying
 * segment, moved back to touchdown. Null if the log ends in the air.
 *
 * Ground stops: a stationary stretch between two flying segments that passes
 * isGroundStop (≥ 2 min, ≤ 3 m of altitude, ≤ 30 m across) splits the log into
 * legs, each with its own touchdown and relaunch. A leg that ended in such a
 * stop after climbing in a straight line without ever sinking (rideClimb) was a
 * lift or cable car, so it counts as ground too.
 */
function findFlightWindow(s: FixSeries): FlightWindow {
  const none: FlightWindow = { takeoffIndex: null, landingIndex: null, stops: [], rides: [] };
  const n = s.t.length;
  if (n === 0) return none;
  const stationary: boolean[] = [];
  const airborne: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const gs = s.gs[i] ?? null;
    const vs = s.vs[i] ?? null;
    stationary.push((gs === null || gs < STATIONARY_SPEED_KMH) && vs !== null && Math.abs(vs) < STATIONARY_VS);
    airborne.push((gs !== null && gs >= AIRBORNE_SPEED_KMH) || (vs !== null && Math.abs(vs) >= AIRBORNE_VS));
  }
  const airRuns = findRuns(airborne, s.t, RUN_MERGE_GAP_MS).filter((r) => runDuration(r, s.t) >= MIN_AIRBORNE_MS);
  const firstAir = airRuns[0];
  const lastAir = airRuns[airRuns.length - 1];
  if (!firstAir || !lastAir) return none;
  const stillRuns = findRuns(stationary, s.t, RUN_MERGE_GAP_MS);

  // Legs [launch, touchdown): flying stretches separated by ground stops.
  interface Leg {
    launch: number;
    touchdown: number | null;
  }
  const legs: Leg[] = [];
  let launch = launchIndex(s, stationary, 0, firstAir.start);
  for (let k = 0; k + 1 < airRuns.length; k++) {
    const a = airRuns[k]!;
    const b = airRuns[k + 1]!;
    let stop: Run | null = null;
    for (const r of stillRuns) {
      const from = Math.max(r.start, a.end + 1);
      const to = Math.min(r.end, b.start - 1);
      if (from <= to && isGroundStop(s, from, to)) {
        stop = { start: from, end: to };
        break;
      }
    }
    if (!stop) continue;
    const touchdown = touchdownIndex(s, stop.start, stop.end, a.end, launch);
    legs.push({ launch, touchdown });
    launch = launchIndex(s, stationary, touchdown, b.start);
  }

  let landing: number | null = null;
  for (const r of stillRuns) {
    if (r.end <= lastAir.end) continue;
    const start = Math.max(r.start, lastAir.end + 1);
    const minDuration = r.end === n - 1 ? MIN_STATIONARY_AT_END_MS : MIN_STATIONARY_MS;
    if (s.t[r.end]! - s.t[start]! < minDuration) continue;
    landing = touchdownIndex(s, start, r.end, lastAir.end, launch);
    break;
  }
  if (landing !== null && landing <= launch) landing = null;
  legs.push({ launch, touchdown: landing });

  // Lift rides end in a ground stop, so they are only looked for when there are several legs.
  let rides: FlightWindow['rides'] = [];
  let flights: Leg[] = [];
  for (const leg of legs) {
    const climb = leg.touchdown === null || legs.length < 2 ? null : rideClimb(s, leg.launch, leg.touchdown);
    if (climb === null) flights.push(leg);
    else rides.push({ start: leg.launch, end: leg.touchdown!, climb });
  }
  if (flights.length === 0) {
    // Nothing but climbs: no basis for telling rides from flights.
    flights = legs;
    rides = [];
  }

  const stops: GroundStop[] = [];
  for (let k = 0; k + 1 < flights.length; k++) stops.push({ start: flights[k]!.touchdown!, end: flights[k + 1]!.launch });
  return {
    takeoffIndex: flights[0]!.launch,
    landingIndex: flights[flights.length - 1]!.touchdown,
    stops,
    rides,
  };
}

/** Takeoff and landing times (UTC ms); landing is null if the log ends in flight. */
export function detectTakeoffLanding(igc: IgcFile): { takeoff: number | null; landing: number | null } {
  const s = buildFixSeries(igc);
  const w = findFlightWindow(s);
  return {
    takeoff: w.takeoffIndex === null ? null : s.t[w.takeoffIndex]!,
    landing: w.landingIndex === null ? null : s.t[w.landingIndex]!,
  };
}

// ---------------------------------------------------------------------------
// Lag correction
// ---------------------------------------------------------------------------

/**
 * First-order sensor deconvolution: T_air ≈ T_s + τ·dT_s/dt.
 *
 * dT_s/dt comes from a local linear regression over ±45 s (five K records at
 * the usual ~20 s spacing, one-sided at the series ends; at least one
 * neighbour per side is always used). That keeps the 0.1 °C quantisation from
 * being amplified much: the added noise is about τ·0.029/63 s ≈ 0.015 °C at τ = 30 s.
 * τ = 0 returns a copy.
 * The caller must pass one continuous series (no ground/air mixing, no long gaps).
 */
export function lagCorrect(timesMs: readonly number[], temps: readonly number[], tauSeconds: number): number[] {
  if (!(tauSeconds > 0) || temps.length < 2) return temps.slice();
  const slopes = localSlopes(timesMs, temps, LAG_HALF_WINDOW_MS);
  return temps.map((v, i) => v + tauSeconds * 1000 * (slopes[i] ?? 0));
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

interface ProfileBin {
  pressure: number; // hPa
  pressureAltitude: number; // m
  /** Display altitude (hypsometric, anchored to the levels' display altitudes). */
  altitude: number;
  temperature: number; // median °C
  vaporPressure: number | null; // median hPa
  thetaK: number;
}

/** Median T and median vapour pressure per pressure-altitude bin, sorted bottom → top. */
function binProfile(levels: readonly SoundingLevel[], binM: number): ProfileBin[] {
  const groups = new Map<number, SoundingLevel[]>();
  for (const l of levels) {
    const k = Math.floor(l.pressureAltitude / binM);
    const g = groups.get(k);
    if (g) g.push(l);
    else groups.set(k, [l]);
  }
  const raw = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, g]) => {
      const pa = g.reduce((s, l) => s + l.pressureAltitude, 0) / g.length;
      const es = g.flatMap((l) => (l.dewpoint === null ? [] : [saturationVaporPressure(l.dewpoint)]));
      return {
        pressureAltitude: pa,
        pressure: isaPressure(pa),
        displayAltitude: g.reduce((s, l) => s + l.altitude, 0) / g.length,
        temperature: median(g.map((l) => l.temperature)),
        vaporPressure: es.length > 0 ? median(es) : null,
      };
    });
  // Heights from the hypsometric equation with the measured temperature: pressure
  // altitude differences are off by T_ISA/T (≈3 % in a cold valley), GNSS is noisy.
  const zRel: number[] = [];
  raw.forEach((b, i) => {
    if (i === 0) {
      zRel.push(0);
      return;
    }
    const a = raw[i - 1]!;
    const tv = (b2: typeof b): number =>
      virtualTemperature(b2.temperature, b2.vaporPressure === null ? 0 : mixingRatio(b2.vaporPressure, b2.pressure)) + ZERO_C;
    const tvMean = (tv(a) + tv(b)) / 2;
    zRel.push(zRel[i - 1]! + ((Rd * tvMean) / G) * Math.log(a.pressure / b.pressure));
  });
  const offset = raw.length > 0 ? median(raw.map((b, i) => b.displayAltitude - zRel[i]!)) : 0;
  return raw.map((b, i) => ({
    pressure: b.pressure,
    pressureAltitude: b.pressureAltitude,
    altitude: zRel[i]! + offset,
    temperature: b.temperature,
    vaporPressure: b.vaporPressure,
    thetaK: potentialTemperature(b.pressure, b.temperature),
  }));
}

/**
 * Stability of one layer. Inversion and superadiabatic are only claimed when
 * the temperature difference is beyond the sensor's noise (`significantDT`,
 * 0.3 °C by default), so thin layers need a proportionally larger lapse-rate
 * excursion.
 */
export function classifyLayer(
  lapseRate: number,
  deltaT: number,
  depthM: number,
  p: number,
  tC: number,
  significantDT = SIGNIFICANT_DT,
): StabilityClass {
  if (deltaT >= significantDT) return 'inversion';
  if (lapseRate < ISOTHERMAL_LAPSE) return 'isothermal';
  const gm = moistLapseRateKkm(p, tC);
  if (lapseRate < gm) return 'stable';
  if (lapseRate < DRY_LAPSE_K_KM - DRY_ADIABAT_BAND) return 'conditional';
  const margin = Math.max(1, (significantDT * 1000) / Math.max(depthM, 1));
  return lapseRate > DRY_LAPSE_K_KM + margin ? 'superadiabatic' : 'unstable';
}

/** Thresholds that depend on how finely the logger resolves temperature. */
interface StatsThresholds {
  /** Smallest temperature difference treated as real, °C. */
  significantDT: number;
  /** A bin this much below the warmest so far ends an inversion, °C. */
  dipTolerance: number;
  /** Minimum depth of a non-inversion layer, m. */
  minLayerDepth: number;
}

function statsThresholds(temperatureResolution: number): StatsThresholds {
  const res = Math.max(temperatureResolution, DEFAULT_TEMPERATURE_RESOLUTION);
  return {
    // One step can come from a vanishingly small real difference; two cannot.
    significantDT: Math.max(SIGNIFICANT_DT, 2 * res),
    dipTolerance: Math.max(INVERSION_DIP_TOLERANCE, 1.5 * res),
    minLayerDepth: (res * 1000) / LAYER_STEP_LAPSE,
  };
}

/** An inversion as bin indices: coldest bin below the warmest, and the warmest. */
interface InversionSpan {
  base: number;
  top: number;
}

function findInversions(bins: readonly ProfileBin[], th: StatsThresholds): InversionSpan[] {
  const out: InversionSpan[] = [];
  const n = bins.length;
  let i = 0;
  while (i < n - 1) {
    if (bins[i + 1]!.temperature - bins[i]!.temperature <= 0) {
      i++;
      continue;
    }
    // Extend while no bin falls more than the noise below the warmest so far:
    // a noise dip is bridged, but a real cooling layer ends the run however
    // gently it cools, so an inversion above it is reported separately.
    let j = i + 1;
    let warmest = bins[j]!.temperature;
    while (j < n - 1 && bins[j + 1]!.temperature > warmest - th.dipTolerance) {
      j++;
      warmest = Math.max(warmest, bins[j]!.temperature);
    }
    let top = i;
    for (let k = i; k <= j; k++) if (bins[k]!.temperature >= bins[top]!.temperature) top = k;
    let base = i;
    for (let k = i; k <= top; k++) if (bins[k]!.temperature < bins[base]!.temperature) base = k;
    if (bins[top]!.temperature - bins[base]!.temperature >= th.significantDT) out.push({ base, top });
    i = Math.max(top, i + 1);
  }
  return out;
}

/** Least-squares slope of T against height, as a lapse rate (°C/km); null without height spread. */
function fitLapse(bins: readonly ProfileBin[]): number | null {
  const n = bins.length;
  if (n < 2) return null;
  const mz = bins.reduce((s, b) => s + b.altitude, 0) / n;
  const mt = bins.reduce((s, b) => s + b.temperature, 0) / n;
  let szz = 0;
  let szt = 0;
  for (const b of bins) {
    szz += (b.altitude - mz) ** 2;
    szt += (b.altitude - mz) * (b.temperature - mt);
  }
  return szz > 0 ? (-1000 * szt) / szz : null;
}

/** Mean lapse rate over the whole profile (°C/km); null if it spans less than 50 m. */
function meanLapse(bins: readonly ProfileBin[]): number | null {
  if (bins.length < 2 || bins[bins.length - 1]!.altitude - bins[0]!.altitude < 50) return null;
  return fitLapse(bins);
}

/**
 * Layers tiling the profile bottom to top. Each inversion is one layer, so the
 * layer list and the inversion list always agree. The stretches between them
 * are split into layers at least `minLayerDepth` deep (no thin sliver left at
 * the top), whose lapse rate is a least-squares fit over their bins: a 40 m bin
 * pair resolves the lapse rate only to several °C/km.
 */
function buildLayers(bins: readonly ProfileBin[], inversions: readonly InversionSpan[], th: StatsThresholds): LayerLapseRate[] {
  const layers: LayerLapseRate[] = [];
  const push = (a: number, b: number, inversion: boolean): void => {
    const lo = bins[a]!;
    const hi = bins[b]!;
    const dz = hi.altitude - lo.altitude;
    if (!(dz > 0)) return;
    const lapseRate = inversion ? (-1000 * (hi.temperature - lo.temperature)) / dz : (fitLapse(bins.slice(a, b + 1)) ?? 0);
    const pMid = Math.sqrt(lo.pressure * hi.pressure);
    const tMid = bins.slice(a, b + 1).reduce((s, x) => s + x.temperature, 0) / (b - a + 1);
    let stability: StabilityClass = 'inversion';
    if (!inversion) {
      stability = classifyLayer(lapseRate, (-lapseRate * dz) / 1000, dz, pMid, tMid, th.significantDT);
      // Warming that findInversions did not confirm (no run beyond the noise) is not an inversion.
      if (stability === 'inversion') stability = 'isothermal';
    }
    layers.push({
      bottomPressure: lo.pressure,
      topPressure: hi.pressure,
      bottomAltitude: lo.altitude,
      topAltitude: hi.altitude,
      lapseRate,
      stability,
    });
  };
  const split = (a: number, b: number): void => {
    let start = a;
    while (start < b) {
      let end = start + 1;
      while (end < b && bins[end]!.altitude - bins[start]!.altitude < th.minLayerDepth) end++;
      if (bins[b]!.altitude - bins[end]!.altitude < th.minLayerDepth) end = b;
      push(start, end, false);
      start = end;
    }
  };
  let pos = 0;
  for (const inv of inversions) {
    split(pos, inv.base);
    push(inv.base, inv.top, true);
    pos = inv.top;
  }
  split(pos, bins.length - 1);
  return layers;
}

/**
 * Heights of 0 °C crossings: sign changes between bins, interpolated linearly
 * in ln p. A bin at exactly 0 °C is a crossing only if the profile changes sign
 * across it (then the crossing is at that bin, or the middle of a run of such
 * bins); a profile that only touches 0 °C has none.
 */
function freezingLevels(bins: readonly ProfileBin[]): number[] {
  const out: number[] = [];
  let prev = -1; // last bin with a non-zero temperature
  for (let i = 0; i < bins.length; i++) {
    const b = bins[i]!;
    if (b.temperature === 0) continue;
    const a = bins[prev];
    if (a && a.temperature < 0 !== b.temperature < 0) {
      if (i === prev + 1) {
        const f = a.temperature / (a.temperature - b.temperature);
        // Height is linear in ln p to within the layer's temperature variation, so
        // the ln-p fraction maps directly onto the hypsometric heights.
        const lnp = Math.log(a.pressure) + f * (Math.log(b.pressure) - Math.log(a.pressure));
        const g = (Math.log(a.pressure) - lnp) / (Math.log(a.pressure) - Math.log(b.pressure));
        out.push(a.altitude + g * (b.altitude - a.altitude));
      } else {
        out.push((bins[prev + 1]!.altitude + bins[i - 1]!.altitude) / 2);
      }
    }
    prev = i;
  }
  return out;
}

/**
 * Altitude (m, same reference as `SoundingLevel.altitude`) at pressure `p`,
 * from the included levels: interpolated in ln p inside the data. Above the
 * data with a `parcel`, the top level's altitude plus the hypsometric thickness
 * at the parcel's (dry-adiabatic) virtual temperature, which is right for a
 * well-mixed layer up to the parcel's LCL; otherwise the ISA pressure-altitude
 * curve shifted by the nearest level's altitude offset. The Stats LCL and the
 * Parcel panel both use this, so the same pressure gets the same height.
 */
export function altitudeAtPressure(
  levels: readonly SoundingLevel[],
  p: number,
  parcel?: ParcelSpec,
): { altitude: number; extrapolated: boolean } | null {
  const sorted = levels.filter((l) => l.included).sort((a, b) => b.pressure - a.pressure);
  const bottom = sorted[0];
  const top = sorted[sorted.length - 1];
  if (!bottom || !top) return null;
  if (p < top.pressure && parcel) {
    const dz = dryParcelThickness(parcel.pressure, parcel.temperature, parcel.dewpoint, top.pressure, p);
    return { altitude: top.altitude + dz, extrapolated: true };
  }
  if (p > bottom.pressure || p < top.pressure) {
    const ref = p > bottom.pressure ? bottom : top;
    return { altitude: isaAltitude(p) + (ref.altitude - ref.pressureAltitude), extrapolated: true };
  }
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    if (p <= a.pressure && p >= b.pressure) {
      const span = Math.log(a.pressure / b.pressure);
      const f = span === 0 ? 0 : Math.log(a.pressure / p) / span;
      return { altitude: a.altitude + f * (b.altitude - a.altitude), extrapolated: false };
    }
  }
  return { altitude: bottom.altitude, extrapolated: false };
}

export interface StatsOptions {
  /** Smallest temperature step the logger records, °C (0.1 for the Leaf, 1 for whole-degree OAT). */
  temperatureResolution: number;
}

/**
 * Profile statistics from the included levels (excluded levels are ignored).
 * Coarser temperature resolution raises the significance thresholds and the
 * minimum layer depth.
 */
export function computeStats(
  levels: readonly SoundingLevel[],
  options: StatsOptions = { temperatureResolution: DEFAULT_TEMPERATURE_RESOLUTION },
): SoundingStats {
  const th = statsThresholds(options.temperatureResolution);
  const inc = levels.filter((l) => l.included);
  // Airborne duration from the levels themselves; buildSounding replaces it
  // with the exact takeoff → landing span.
  const airborne = levels.filter(
    (l) => l.excludeReason !== 'ground-before' && l.excludeReason !== 'ground-after' && l.elapsed >= 0,
  );
  const durationSeconds = airborne.length > 0 ? Math.max(...airborne.map((l) => l.elapsed)) : 0;
  const empty: SoundingStats = {
    levelCount: inc.length,
    minPressure: NaN,
    maxPressure: NaN,
    minAltitude: NaN,
    maxAltitude: NaN,
    durationSeconds,
    meanLapseRate: null,
    layers: [],
    inversions: [],
    freezingLevels: [],
    lcl: null,
    triggerTemperature: null,
  };
  if (inc.length === 0) return empty;

  const bins = binProfile(inc, STATS_BIN_M);
  const spans = findInversions(bins, th);
  const inversions: Inversion[] = spans.map(({ base, top }) => ({
    basePressure: bins[base]!.pressure,
    topPressure: bins[top]!.pressure,
    baseAltitude: bins[base]!.altitude,
    topAltitude: bins[top]!.altitude,
    strength: bins[top]!.temperature - bins[base]!.temperature,
    openTop: top === bins.length - 1,
    openBase: base === 0,
  }));

  const bottom = bins[0]!;
  const top = bins[bins.length - 1]!;
  let lclOut: SoundingStats['lcl'] = null;
  if (bottom.vaporPressure !== null) {
    const td = dewpointFromVaporPressure(bottom.vaporPressure);
    const l = lcl(bottom.pressure, bottom.temperature, td);
    // Same height mapping as the Parcel panel: the measured levels inside the
    // data, the parcel's own hypsometric thickness above it (not ISA).
    const parcel = { pressure: bottom.pressure, temperature: bottom.temperature, dewpoint: td };
    const alt = altitudeAtPressure(inc, l.pressure, parcel);
    lclOut = { ...l, altitude: alt?.altitude ?? bottom.altitude };
  }

  let trigger: SoundingStats['triggerTemperature'] = null;
  if (bins.length >= 2) {
    // A dry thermal reaches the top only if its θ beats the warmest θ on the way.
    const thetaMax = Math.max(...bins.map((b) => b.thetaK));
    trigger = {
      temperature: triggerTemperature(thetaMax, bottom.pressure),
      pressure: bottom.pressure,
      reachesAltitude: top.altitude,
    };
  }

  return {
    levelCount: inc.length,
    minPressure: Math.min(...inc.map((l) => l.pressure)),
    maxPressure: Math.max(...inc.map((l) => l.pressure)),
    minAltitude: Math.min(...inc.map((l) => l.altitude)),
    maxAltitude: Math.max(...inc.map((l) => l.altitude)),
    durationSeconds,
    meanLapseRate: meanLapse(bins),
    layers: buildLayers(bins, spans, th),
    inversions,
    freezingLevels: freezingLevels(bins),
    lcl: lclOut,
    triggerTemperature: trigger,
  };
}

// ---------------------------------------------------------------------------
// Sounding builder
// ---------------------------------------------------------------------------

interface Sample {
  pa: number | null;
  gnss: number | null;
  vs: number | null;
  gs: number | null;
  /** False when the K record is far from any B fix (values are from the nearest fix). */
  trusted: boolean;
}

function lowerBound(t: readonly number[], x: number): number {
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lerpNullable(a: number | null, b: number | null, f: number): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + f * (b - a);
}

function sampleAt(s: FixSeries, time: number): Sample | null {
  const n = s.t.length;
  if (n === 0) return null;
  const at = (i: number, trusted: boolean): Sample => ({
    pa: s.pa[i] ?? null,
    gnss: s.gnss[i] ?? null,
    vs: s.vs[i] ?? null,
    gs: s.gs[i] ?? null,
    trusted,
  });
  const i1 = lowerBound(s.t, time);
  if (i1 < n && s.t[i1] === time) return at(i1, true);
  if (i1 === 0) return at(0, s.t[0]! - time <= MAX_EXTRAPOLATE_MS);
  if (i1 === n) return at(n - 1, time - s.t[n - 1]! <= MAX_EXTRAPOLATE_MS);
  const i0 = i1 - 1;
  const t0 = s.t[i0]!;
  const t1 = s.t[i1]!;
  const f = (time - t0) / (t1 - t0);
  return {
    pa: lerpNullable(s.pa[i0] ?? null, s.pa[i1] ?? null, f),
    gnss: lerpNullable(s.gnss[i0] ?? null, s.gnss[i1] ?? null, f),
    vs: lerpNullable(s.vs[i0] ?? null, s.vs[i1] ?? null, f),
    gs: lerpNullable(s.gs[i0] ?? null, s.gs[i1] ?? null, f),
    trusted: t1 - t0 <= MAX_INTERP_GAP_MS,
  };
}

function phaseOf(vs: number): FlightPhase {
  if (vs > PHASE_VS) return 'ascent';
  if (vs < -PHASE_VS) return 'descent';
  return 'level';
}

function fileStem(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  return base.replace(/\.igc$/i, '');
}

/** "HH:MM" in the log's local time (HFTZN), or "HH:MM UTC" without one. */
function clockTime(time: number, tzHours: number | null): string {
  const d = new Date(time + (tzHours ?? 0) * 3_600_000);
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${hhmm}${tzHours === null ? ' UTC' : ''}`;
}

function makeLabel(time: number, tzHours: number | null, fileName: string): string {
  return `${clockTime(time, tzHours)} · ${fileStem(fileName)}`;
}

/**
 * Winds from the logger's own estimate (B-record WDI/WSP), averaged per 100 m
 * pressure-altitude bin over fixes [from, to) outside ground stops. Estimates
 * from the first 30 s after the estimator becomes valid are skipped.
 */
function buildWinds(igc: IgcFile, s: FixSeries, from: number, to: number, stops: readonly GroundStop[]): WindLevel[] {
  const has = (c: string): boolean => igc.iExtensions.some((e) => e.code === c);
  if (!has('WDI') || !has('WSP')) return [];
  interface Acc {
    sx: number;
    sy: number;
    ux: number;
    uy: number;
    speed: number;
    count: number;
    offset: number;
    offsetCount: number;
  }
  const bins = new Map<number, Acc>();
  let validSince: number | null = null;
  for (let i = 0; i < to; i++) {
    const f = igc.fixes[i]!;
    const dir = parseExtNumber(f.extensions.WDI);
    const spdKmh = parseExtNumber(f.extensions.WSP);
    if (dir === null || spdKmh === null || (dir === 0 && spdKmh === 0)) {
      validSince = null; // the logger's "no estimate"
      continue;
    }
    validSince ??= f.time;
    if (i < from || f.time - validSince < WIND_WARMUP_MS) continue;
    if (stops.some((st) => i >= st.start && i < st.end)) continue;
    const pa = s.pa[i] ?? s.gnss[i] ?? null;
    if (pa === null) continue;
    const k = Math.floor(pa / WIND_BIN_M);
    const acc = bins.get(k) ?? { sx: 0, sy: 0, ux: 0, uy: 0, speed: 0, count: 0, offset: 0, offsetCount: 0 };
    const rad = (dir * Math.PI) / 180;
    const spd = spdKmh / KMH_PER_MS;
    acc.sx += spd * Math.sin(rad);
    acc.sy += spd * Math.cos(rad);
    acc.ux += Math.sin(rad);
    acc.uy += Math.cos(rad);
    acc.speed += spd;
    acc.count++;
    const g = s.gnss[i] ?? null;
    if (g !== null) {
      acc.offset += g - pa;
      acc.offsetCount++;
    }
    bins.set(k, acc);
  }
  return [...bins.entries()]
    .filter(([, a]) => a.count >= WIND_MIN_FIXES)
    .sort((a, b) => a[0] - b[0])
    .map(([k, a]) => {
      const centre = (k + 0.5) * WIND_BIN_M;
      // Speed-weighted vector mean of the FROM directions (equivalent to a u/v
      // mean); falls back to the unit-vector mean when every sample is calm.
      const useSpeed = Math.hypot(a.sx, a.sy) > 1e-9;
      const deg = (Math.atan2(useSpeed ? a.sx : a.ux, useSpeed ? a.sy : a.uy) * 180) / Math.PI;
      return {
        pressure: isaPressure(centre),
        altitude: centre + (a.offsetCount > 0 ? a.offset / a.offsetCount : 0),
        direction: (deg + 360) % 360,
        speed: a.speed / a.count,
        count: a.count,
      };
    });
}

function buildTrack(s: FixSeries): Sounding['track'] {
  const idx: number[] = [];
  for (let i = 0; i < s.t.length; i++) if (s.pa[i] !== null || s.gnss[i] !== null) idx.push(i);
  const stride = Math.max(1, Math.ceil(idx.length / TRACK_MAX_POINTS));
  const out: Sounding['track'] = [];
  for (let k = 0; k < idx.length; k += stride) {
    const i = idx[k]!;
    const pa = s.pa[i] ?? s.gnss[i]!;
    out.push({ time: s.t[i]!, pressureAltitude: pa, altitude: s.gnss[i] ?? pa, verticalSpeed: s.vs[i] ?? 0 });
  }
  return out;
}

/**
 * Detects start-of-flight heat soak left in the profile: within the first
 * 120 s of samples after the start trim (from `launch`, up to `end`), the
 * plotted temperature falls between two samples faster than flying through even
 * a strong inversion (or climbing dry adiabatically) could explain. Samples
 * removed by the phase filter still count, since they show the same sensor;
 * ground, trimmed and invalid ones do not, so a longer trim clears the warning
 * once the transient is gone. Returns a message or null.
 */
function heatSoakWarning(
  levels: readonly SoundingLevel[],
  launch: number,
  end: number | null,
  trimMs: number,
  after: string,
): string | null {
  const from = launch + trimMs;
  const early = levels.filter(
    (l) =>
      (l.excludeReason === null || l.excludeReason === 'phase-filter') &&
      l.time >= from &&
      (end === null || l.time < end) &&
      l.time - from <= HEAT_SOAK_WINDOW_S * 1000,
  );
  if (early.length < 3) return null;
  // The most implausible cooling between any two samples, so a steep drop
  // between two neighbours is not hidden by the endpoints.
  let worst: { dT: number; dz: number; secs: number; excess: number } | null = null;
  for (let i = 0; i < early.length; i++) {
    for (let j = i + 1; j < early.length; j++) {
      const a = early[i]!;
      const b = early[j]!;
      const dT = b.temperature - a.temperature;
      const dz = b.pressureAltitude - a.pressureAltitude;
      const plausible = dz >= 0 ? (-DRY_LAPSE_K_KM * dz) / 1000 : (-HEAT_SOAK_MAX_INVERSION * -dz) / 1000;
      const excess = plausible - dT;
      if (dT <= -1 && excess > 0.5 && (worst === null || excess > worst.excess)) {
        worst = { dT, dz, secs: (b.time - a.time) / 1000, excess };
      }
    }
  }
  if (worst === null) return null;
  const { dT, dz, secs } = worst;
  const move = dz >= 0 ? `climbing ${Math.round(dz)} m` : `descending only ${Math.round(-dz)} m`;
  return (
    `The first temperatures used after ${after} still fall ${(-dT).toFixed(1)} °C in ${Math.round(secs)} s while ${move} — ` +
    `faster than the air itself is likely to change. The sensor was probably still warm from your body or ` +
    `pocket (heat soak); increase the start trim.`
  );
}

/** Build a sounding (levels, winds, statistics) from a parsed IGC file. */
export function buildSounding(igc: IgcFile, options?: Partial<SoundingOptions>): Sounding {
  const opts: SoundingOptions = { ...DEFAULT_SOUNDING_OPTIONS, ...options };
  const logger = detectLogger(igc);
  const rhOffset =
    opts.rhSensorTemperatureOffset === 'auto' ? (logger === 'leaf' ? LEAF_RH_OFFSET : 0) : opts.rhSensorTemperatureOffset;
  const tz = igc.header.timezoneOffsetHours ?? null;
  const warnings: string[] = [];

  const s = buildFixSeries(igc);
  const win = findFlightWindow(s);
  const startTime = s.t[0] ?? 0;
  const endTime = s.t[s.t.length - 1] ?? startTime;
  const takeoffTime = win.takeoffIndex === null ? null : s.t[win.takeoffIndex]!;
  const landingTime = win.landingIndex === null ? null : s.t[win.landingIndex]!;
  const refTime = takeoffTime ?? startTime;
  const stops = win.stops.map((st) => ({ start: s.t[st.start]!, end: s.t[st.end]! }));
  const inStop = (t: number): boolean => stops.some((st) => t >= st.start && t < st.end);
  /** Takeoff and every relaunch after a ground stop. */
  const launches = takeoffTime === null ? [] : [takeoffTime, ...stops.map((st) => st.end)];

  // --- temperature source ----------------------------------------------------
  // OAT/HUM normally come from K records (J-record extensions). LXNAV recorders
  // log OAT as a B-record I-extension instead; then every fix is a sample.
  const kOat = igc.jExtensions.some((e) => e.code === 'OAT');
  const bOat = !kOat && igc.iExtensions.some((e) => e.code === 'OAT');
  const hasOat = kOat || bOat;
  const hasHum = (bOat ? igc.iExtensions : igc.jExtensions).some((e) => e.code === 'HUM');
  // The parser tolerates slightly out-of-order K records; levels must be in time order.
  const records: readonly IgcKRecord[] = bOat
    ? igc.fixes.map((f) => ({ time: f.time, extensions: f.extensions }))
    : [...igc.kRecords].sort((a, b) => a.time - b.time);

  // --- levels -------------------------------------------------------------
  const levels: SoundingLevel[] = [];
  let skipped = 0;
  for (const k of records) {
    const oat = parseExtNumber(k.extensions.OAT);
    const sample = sampleAt(s, k.time);
    const pa = sample ? (sample.pa ?? sample.gnss) : null;
    if (oat === null || sample === null || pa === null) {
      if (hasOat) skipped++;
      continue;
    }
    const valid =
      sample.trusted &&
      oat >= PLAUSIBLE_OAT[0] &&
      oat <= PLAUSIBLE_OAT[1] &&
      pa >= PLAUSIBLE_PA[0] &&
      pa <= PLAUSIBLE_PA[1];
    const pressure = isaPressure(pa);
    const humRaw = parseExtNumber(k.extensions.HUM);
    const rh = humRaw !== null && humRaw > 0 && humRaw <= 100.5 ? humRaw : null;
    // RH is relative to the sensor chip's own temperature (Leaf: OAT + 3 °C,
    // because the firmware's self-heating offset is applied to T only), and
    // must use the raw, not lag-corrected, temperature: it is the chip's
    // temperature at that moment that RH refers to.
    const e = rh === null ? null : vaporPressureFromRH(oat + rhOffset, rh);
    const vs = sample.vs ?? 0;
    levels.push({
      time: k.time,
      pressure,
      altitude: sample.gnss ?? pa,
      pressureAltitude: pa,
      temperature: oat,
      rawTemperature: oat,
      relativeHumidity: rh,
      dewpoint: e === null ? null : dewpointFromVaporPressure(e),
      mixingRatio: e === null ? null : 1000 * mixingRatio(e, pressure),
      potentialTemperature: potentialTemperature(pressure, oat),
      elapsed: (k.time - refTime) / 1000,
      phase: phaseOf(vs),
      verticalSpeed: vs,
      groundSpeed: sample.gs === null ? null : sample.gs / KMH_PER_MS,
      included: true,
      excludeReason: valid ? null : 'invalid',
    });
  }

  // --- lag correction -------------------------------------------------------
  // Each continuous stretch (before takeoff / each flying leg / each ground stop
  // / after landing, split at long gaps) is corrected on its own, so ground
  // readings never leak into the airborne derivative. Dewpoint is deliberately
  // NOT corrected: vapour pressure is conserved when air warms or cools inside
  // the case, so e computed from RH at the chip's own (raw) temperature is
  // already the ambient e; and the RH element responds in seconds, far faster
  // than the case's thermal lag.
  const boundaries = [...launches, ...stops.map((st) => st.start), ...(landingTime === null ? [] : [landingTime])];
  const zone = (t: number): number => boundaries.filter((b) => b <= t).length;
  if (opts.lagTimeConstant > 0) {
    let seg: SoundingLevel[] = [];
    const flush = (): void => {
      const corrected = lagCorrect(
        seg.map((l) => l.time),
        seg.map((l) => l.rawTemperature),
        opts.lagTimeConstant,
      );
      seg.forEach((l, i) => {
        l.temperature = corrected[i]!;
        l.potentialTemperature = potentialTemperature(l.pressure, l.temperature);
      });
      seg = [];
    };
    for (const l of levels) {
      if (l.excludeReason === 'invalid') continue;
      const prev = seg[seg.length - 1];
      if (prev && (zone(prev.time) !== zone(l.time) || l.time - prev.time > LAG_SEGMENT_GAP_MS)) flush();
      seg.push(l);
    }
    flush();
  }

  // --- exclusion -------------------------------------------------------------
  // A ground stop is "on the ground after landing" (its touchdown), and the
  // start trim applies again after each relaunch.
  const trimMs = opts.trimStartSeconds * 1000;
  for (const l of levels) {
    let reason: ExcludeReason | null = l.excludeReason;
    if (reason === null && opts.excludeGround) {
      if (takeoffTime === null || l.time < takeoffTime) reason = 'ground-before';
      else if ((landingTime !== null && l.time >= landingTime) || inStop(l.time)) reason = 'ground-after';
    }
    if (reason === null && launches.some((t) => l.time >= t && l.time < t + trimMs)) reason = 'trim-start';
    if (reason === null && !opts.phases.includes(l.phase)) reason = 'phase-filter';
    l.excludeReason = reason;
    l.included = reason === null;
  }

  // --- warnings --------------------------------------------------------------
  // Whole-degree OAT (typical of B-record OAT) needs coarser statistics.
  const wholeDegrees = levels.length >= 5 && levels.every((l) => Number.isInteger(l.rawTemperature));
  const temperatureResolution = wholeDegrees ? 1 : DEFAULT_TEMPERATURE_RESOLUTION;
  if (!hasOat || levels.length === 0) {
    warnings.push('This logger did not record temperature (no OAT in K or B records), so there is no sounding to draw.');
  } else {
    if (bOat || wholeDegrees) {
      const th = statsThresholds(temperatureResolution);
      const whole =
        `logged in whole °C: one step is 25 °C/km across a 40 m layer, so layers are at least ${th.minLayerDepth} m deep ` +
        `and only inversions of ${th.significantDT} °C or more are reported.`;
      warnings.push(
        bOat
          ? `Temperature comes from the B records (OAT extension), one sample per fix${wholeDegrees ? `, ${whole}` : '.'}`
          : `Temperature was ${whole}`,
      );
    }
    if (!s.hasPressureAltitude) {
      warnings.push(
        'No pressure altitude was recorded, so pressures are estimated from GNSS altitude with the standard atmosphere and may be off by several hPa.',
      );
    }
    if (skipped > 0) warnings.push(`${skipped} temperature record(s) had no usable value or altitude and were skipped.`);
    if (!hasHum) warnings.push('No humidity was recorded, so dewpoint, mixing ratio and cloud base are unavailable.');
    else if (logger !== 'leaf' && opts.rhSensorTemperatureOffset === 'auto') {
      warnings.push(
        'Unknown logger: assuming humidity was measured at the logged temperature (dewpoint offset 0 °C). Only Leaf varios are corrected automatically.',
      );
    }
    if (takeoffTime === null) {
      warnings.push('No takeoff detected (never a sustained flying speed or climb/sink), so every sample counts as ground.');
    } else if (landingTime === null) {
      warnings.push('No landing detected; the log seems to end in flight.');
    }
    for (const r of win.rides) {
      const mins = Math.round((s.t[r.end]! - s.t[r.start]!) / 60_000);
      warnings.push(
        `From ${clockTime(s.t[r.start]!, tz)} the logger climbed ${Math.round(r.climb)} m in ${mins} min without ever sinking, ` +
          'then stopped on the ground: a lift or cable car ride, so it counts as ground, not flight.',
      );
    }
    for (const st of stops) {
      const mins = Math.round((st.end - st.start) / 60_000);
      warnings.push(
        `The logger stood still on the ground for ${mins} min from ${clockTime(st.start, tz)} ` +
          '(a top-landing, lift or retrieve?). That stop counts as ground; the lag correction and the start trim ' +
          'restart when flying resumes.',
      );
    }
    launches.forEach((launch, i) => {
      const end = i < stops.length ? stops[i]!.start : landingTime;
      const after = i === 0 ? 'takeoff' : `the relaunch at ${clockTime(launch, tz)}`;
      const soak = heatSoakWarning(levels, launch, end, trimMs, after);
      if (soak) warnings.push(soak);
    });
    const included = levels.filter((l) => l.included);
    if (included.length === 0) {
      warnings.push('No temperature levels remain after filtering. Relax the trim, ground or phase options to see data.');
    } else {
      if (included.length < 5) {
        warnings.push(`Only ${included.length} temperature level(s) remain after filtering; treat the profile with caution.`);
      }
      const span = Math.max(...included.map((l) => l.pressureAltitude)) - Math.min(...included.map((l) => l.pressureAltitude));
      if (included.length >= 2 && span < 100) {
        warnings.push(`The included levels span only ${Math.round(span)} m of altitude, too little for meaningful lapse rates.`);
      }
      const supersat = included.filter((l) => l.dewpoint !== null && l.dewpoint > l.temperature + 0.5).length;
      if (supersat > 0) {
        warnings.push(
          `At ${supersat} level(s) the lag-corrected temperature is below the dewpoint; the lag time constant is probably too large.`,
        );
      }
    }
  }

  const stats = computeStats(levels, { temperatureResolution });
  if (takeoffTime !== null) {
    const stopped = stops.reduce((sum, st) => sum + (st.end - st.start), 0);
    stats.durationSeconds = ((landingTime ?? endTime) - takeoffTime - stopped) / 1000;
  }

  const windFrom = win.takeoffIndex ?? s.t.length;
  const windTo = win.landingIndex ?? s.t.length;
  return {
    id: igc.fileName,
    label: makeLabel(refTime, tz, igc.fileName),
    fileName: igc.fileName,
    logger,
    startTime,
    endTime,
    takeoffTime,
    landingTime,
    timezoneOffsetHours: tz,
    rhSensorTemperatureOffset: rhOffset,
    levels,
    track: buildTrack(s),
    winds: buildWinds(igc, s, windFrom, windTo, win.stops),
    stats,
    warnings,
  };
}
