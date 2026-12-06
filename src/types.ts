// Shared data contracts between the IGC parser, sounding builder, thermodynamics,
// skew-T renderer and UI. All physical quantities carry their unit in the name
// or doc comment. Internal canonical units: °C, hPa, metres, m/s, degrees true,
// milliseconds since Unix epoch (UTC).

// ---------------------------------------------------------------------------
// IGC (src/igc/parser.ts)
// ---------------------------------------------------------------------------

/** One I- or J-record extension definition. Byte positions are 1-indexed, inclusive. */
export interface IgcExtensionDef {
  code: string; // three-letter code, e.g. "OAT", "WSP"
  start: number; // 1-indexed first byte in the B/K record line
  end: number; // 1-indexed last byte (inclusive)
}

export interface IgcFix {
  /** UTC time, ms since epoch, with midnight rollover already applied. */
  time: number;
  lat: number; // decimal degrees, +N
  lon: number; // decimal degrees, +E
  valid: boolean; // fix validity byte: 'A' = true (3D), 'V' = false (2D or no fix)
  /**
   * Pressure altitude in metres relative to ISA 1013.25 hPa, or null if not
   * recorded: unparseable, declared NIL (HFALP), 00000 throughout the file (the
   * IGC filler for a logger without a baro), or a single 00000 that the GNSS
   * altitude contradicts.
   */
  pressureAltitude: number | null;
  /** GNSS altitude in metres above the WGS84 ellipsoid/geoid as logged; null on 'V' (2D) fixes or if not recorded. */
  gnssAltitude: number | null;
  /** Raw I-extension strings keyed by code (untrimmed substrings). */
  extensions: Record<string, string>;
}

export interface IgcKRecord {
  time: number; // UTC ms since epoch, rollover applied
  /** Raw J-extension strings keyed by code. */
  extensions: Record<string, string>;
}

export interface IgcHeader {
  /** UTC date of the first fix as ms since epoch at 00:00:00Z, or null if missing. */
  date: number | null;
  pilot?: string;
  gliderType?: string;
  gliderId?: string;
  firmware?: string;
  hardware?: string;
  loggerType?: string; // HFFTY
  gpsType?: string;
  pressureSensor?: string;
  /** Hours offset from UTC (HFTZN), e.g. -7. */
  timezoneOffsetHours?: number;
  /** Every H record, keyed by its 3-letter subtype (e.g. "DTE", "PLT"); raw value. */
  raw: Record<string, string>;
}

export interface IgcFile {
  fileName: string;
  /** Manufacturer/logger id from the A record, e.g. "XLVLeaf1". */
  loggerId: string;
  header: IgcHeader;
  iExtensions: IgcExtensionDef[];
  jExtensions: IgcExtensionDef[];
  fixes: IgcFix[];
  kRecords: IgcKRecord[];
  /** Non-fatal parse issues (bad lines skipped, missing date, etc). */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Sounding (src/sounding.ts)
// ---------------------------------------------------------------------------

export type FlightPhase = 'ascent' | 'descent' | 'level';

/** Why a level is not part of the plotted profile (null = included). */
export type ExcludeReason =
  | 'ground-before' // before takeoff
  | 'ground-after' // after landing, or during a ground stop (top-landing, waiting after a lift) before a relaunch
  | 'trim-start' // within SoundingOptions.trimStartSeconds of takeoff or of a relaunch after a ground stop
  | 'phase-filter' // phase not in SoundingOptions.phases
  | 'invalid'; // no usable pressure altitude / temperature

/** One thermodynamic observation level derived from a K record (or a B fix, for B-record OAT). */
export interface SoundingLevel {
  time: number; // UTC ms
  pressure: number; // hPa (from ISA inversion of pressure altitude)
  /** Altitude used for display, metres MSL (GNSS if available, else pressure altitude). */
  altitude: number;
  pressureAltitude: number; // metres, ISA
  /** Air temperature °C used for plotting: lag-corrected when lagTimeConstant > 0, else = rawTemperature. */
  temperature: number;
  rawTemperature: number; // °C, exactly as logged (OAT)
  relativeHumidity: number | null; // %, as logged (w.r.t. liquid water at the sensor's own temperature)
  dewpoint: number | null; // °C
  mixingRatio: number | null; // g/kg
  potentialTemperature: number; // K, from `temperature`
  /** Seconds since takeoff (negative before takeoff). */
  elapsed: number;
  phase: FlightPhase;
  /** Vertical speed in m/s (positive up), smoothed over ~10 s of B fixes. */
  verticalSpeed: number;
  /** Ground speed m/s from B-record GSP or computed from positions; null if unknown. */
  groundSpeed: number | null;
  included: boolean;
  excludeReason: ExcludeReason | null;
}

/**
 * Wind from the logger's own estimate (B-record WDI/WSP), averaged over a 100 m
 * pressure-altitude bin. On the Leaf this is one persistent circle fit, so
 * neighbouring bins are not independent measurements.
 */
export interface WindLevel {
  pressure: number; // hPa (bin centre)
  altitude: number; // m MSL (bin centre)
  /** Direction the wind blows FROM, degrees true. */
  direction: number;
  speed: number; // m/s
  /** Number of B fixes in the bin. */
  count: number;
}

export interface Inversion {
  basePressure: number; // hPa
  topPressure: number; // hPa
  baseAltitude: number; // m
  topAltitude: number; // m
  /** Temperature increase across the layer, °C (positive). */
  strength: number;
  /** True if the inversion reaches the top of the data (real top is higher). */
  openTop: boolean;
  /** True if the inversion reaches the bottom of the data. */
  openBase: boolean;
}

export type StabilityClass = 'inversion' | 'isothermal' | 'stable' | 'conditional' | 'unstable' | 'superadiabatic';

/**
 * One layer of the profile. Layers tile the profile bottom to top: each
 * inversion is one layer (matching SoundingStats.inversions), and the stretches
 * between are split into layers at least 100 m deep (deeper for coarse
 * temperature resolution).
 */
export interface LayerLapseRate {
  bottomPressure: number;
  topPressure: number;
  bottomAltitude: number;
  topAltitude: number;
  /** Environmental lapse rate in °C/km (positive = cooling with height). */
  lapseRate: number;
  stability: StabilityClass;
}

export interface SoundingStats {
  /** Number of included levels the profile rests on. */
  levelCount: number;
  minPressure: number;
  maxPressure: number;
  minAltitude: number;
  maxAltitude: number;
  /** Airborne duration in seconds (takeoff to landing, less any ground stops). */
  durationSeconds: number;
  /** Least-squares mean lapse rate across the included profile, °C/km. */
  meanLapseRate: number | null;
  layers: LayerLapseRate[];
  inversions: Inversion[];
  /** Altitudes (m) of 0 °C crossings within the profile, interpolated in ln p. */
  freezingLevels: number[];
  /** LCL of a parcel lifted from the lowest included level. */
  lcl: { pressure: number; temperature: number; altitude: number } | null;
  /** Surface temperature needed at the lowest level's pressure for a dry thermal
   * to reach the highest level (θ of the top level). A lower bound if an inversion is openTop. */
  triggerTemperature: { temperature: number; pressure: number; reachesAltitude: number } | null;
}

export type LoggerKind = 'leaf' | 'unknown';

export interface Sounding {
  id: string; // stable id (file name based, unique per loaded file)
  label: string; // human label, e.g. "11:47 · 2026-12-03-XLV-000-01"
  fileName: string;
  logger: LoggerKind;
  startTime: number; // UTC ms of first fix
  endTime: number; // UTC ms of last fix
  takeoffTime: number | null; // UTC ms
  landingTime: number | null; // UTC ms
  timezoneOffsetHours: number | null;
  /** °C added to OAT to get the RH sensor's own temperature (Leaf: 3). */
  rhSensorTemperatureOffset: number;
  /** All temperature levels (one per K record, or per B fix for B-record OAT) in time order; check `included`. */
  levels: SoundingLevel[];
  /** Barogram from B fixes for time-series display: [UTC ms, pressure altitude m, gnss alt m|null]. Decimated to <= 2000 points. */
  track: Array<{ time: number; pressureAltitude: number; altitude: number; verticalSpeed: number }>;
  winds: WindLevel[];
  stats: SoundingStats;
  warnings: string[];
}

export interface SoundingOptions {
  /** First-order sensor time constant in seconds for lag correction; 0 disables. */
  lagTimeConstant: number;
  /** Seconds after takeoff (and after each relaunch) to exclude (sensor still equilibrating from ground/body heat). */
  trimStartSeconds: number;
  /** Exclude samples before takeoff, after landing and during ground stops in between. */
  excludeGround: boolean;
  /** Which flight phases to include. */
  phases: FlightPhase[];
  /** °C added to OAT to obtain the RH sensor temperature; 'auto' = 3 for Leaf varios, else 0. */
  rhSensorTemperatureOffset: number | 'auto';
}

// ---------------------------------------------------------------------------
// Skew-T renderer (src/skewt/)
// ---------------------------------------------------------------------------

export interface SkewTSeries {
  sounding: Sounding;
  color: string; // CSS color for this flight
  visible: boolean;
}

export interface SkewTView {
  /** Bottom (high) pressure of the plot, hPa. */
  pMax: number;
  /** Top (low) pressure of the plot, hPa. */
  pMin: number;
  /** Temperature at the bottom-left corner, °C. */
  tMin: number;
  /** Temperature at the bottom-right corner, °C. */
  tMax: number;
}

/** A user-defined parcel (e.g. forecast max surface temperature) to lift. */
export interface ParcelSpec {
  pressure: number; // hPa start level
  temperature: number; // °C
  dewpoint: number; // °C
}

export interface SkewTRenderOptions {
  /** 'fit' zooms to visible data; 'context' shows ~1050–500 hPa. */
  mode: 'fit' | 'context';
  /** Explicit view; overrides `mode` when non-null. */
  view: SkewTView | null;
  /** Skew in °C of x-offset per unit ln p (≈40 is classic). */
  skew: number;
  showDryAdiabats: boolean;
  showMoistAdiabats: boolean;
  showMixingRatio: boolean;
  showDewpoint: boolean;
  /** Draw logged (uncorrected) temperature faintly when lag correction is on. */
  showRawTemperature: boolean;
  /** Draw excluded levels as faint hollow markers. */
  showExcluded: boolean;
  showWind: boolean;
  /** Parcel to lift (dry adiabat to LCL, then moist); null hides it. */
  parcel: ParcelSpec | null;
  altitudeUnit: 'm' | 'ft';
  windUnit: 'kt' | 'km/h' | 'm/s';
  /** Show the renderer's own hover tooltip with per-flight values (mouse/keyboard only).
   * Default false: hosts normally present `onHover` data in their own readout. */
  tooltip?: boolean;
}

/** Emitted by the renderer when the cursor hovers the plot. */
export interface SkewTHover {
  pressure: number;
  temperatureAtCursor: number;
  /** Nearest included level per visible series (within a tolerance), by pressure. */
  nearest: Array<{ seriesId: string; level: SoundingLevel }>;
  /**
   * The series whose trace is under the pointer: the entry of `nearest` with
   * the closest marker (temperature or, when drawn, dewpoint). Null when
   * `nearest` is empty.
   */
  primarySeriesId: string | null;
}

/** One flight's sample, e.g. to highlight it in the other chart. */
export interface SeriesTime {
  seriesId: string;
  /** UTC ms. */
  time: number;
}
