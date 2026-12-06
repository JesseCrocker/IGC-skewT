// Atmospheric thermodynamics for skew-T diagrams.
//
// Formulas follow MetPy <= 1.6 (BSD-3-Clause, Unidata) and Bolton (1980) so
// results can be checked against MetPy to ~1e-5. Units: temperature °C unless
// a name ends in K, pressure hPa, mixing ratio kg/kg unless noted, height m.

export const Rd = 287.04749097718457; // J/kg/K, dry air gas constant
export const Rv = 461.52311572606084; // J/kg/K, water vapour gas constant
export const Cpd = 1004.6662184201462; // J/kg/K, dry air specific heat (3.5 Rd)
export const KAPPA = 2 / 7; // Rd / Cpd
export const EPSILON = 0.6219569100577033; // Mw / Md
export const Lv = 2.50084e6; // J/kg, latent heat of vaporisation
export const G = 9.80665; // m/s²
export const P0 = 1000; // hPa, reference pressure for potential temperature
export const ZERO_C = 273.15;
/** Dry adiabatic lapse rate, K/km (g / Cpd). */
export const DRY_LAPSE_K_KM = (1000 * G) / Cpd;

// ---------------------------------------------------------------------------
// ICAO standard atmosphere
// ---------------------------------------------------------------------------

const ISA_P0 = 1013.25;
const ISA_T0 = 288.15;
const ISA_L = 0.0065;
const ISA_R = 287.05287;
const ISA_H11 = 11000;
const ISA_T11 = 216.65;
const ISA_N = G / (ISA_R * ISA_L);
const ISA_P11 = ISA_P0 * Math.pow(ISA_T11 / ISA_T0, ISA_N);

/** Pressure (hPa) at an ISA pressure altitude (m). Exact inverse of what an
 * IGC logger does to produce its 1013.25 hPa-referenced pressure altitude. */
export function isaPressure(h: number): number {
  if (h <= ISA_H11) return ISA_P0 * Math.pow(1 - (ISA_L * h) / ISA_T0, ISA_N);
  return ISA_P11 * Math.exp((-G * (h - ISA_H11)) / (ISA_R * ISA_T11));
}

/** ISA pressure altitude (m) of a pressure (hPa). */
export function isaAltitude(p: number): number {
  if (p >= ISA_P11) return (ISA_T0 / ISA_L) * (1 - Math.pow(p / ISA_P0, 1 / ISA_N));
  return ISA_H11 + ((ISA_R * ISA_T11) / G) * Math.log(ISA_P11 / p);
}

/** ISA temperature (°C) at a pressure altitude (m). */
export function isaTemperature(h: number): number {
  return (h <= ISA_H11 ? ISA_T0 - ISA_L * h : ISA_T11) - ZERO_C;
}

// ---------------------------------------------------------------------------
// Moisture
// ---------------------------------------------------------------------------

/** Saturation vapour pressure over liquid water (hPa), Bolton 1980 eq. 10. */
export function saturationVaporPressure(tC: number): number {
  return 6.112 * Math.exp((17.67 * tC) / (tC + 243.5));
}

/** Saturation vapour pressure over ice (hPa), Magnus form (Alduchov & Eskridge). */
export function saturationVaporPressureIce(tC: number): number {
  return 6.112 * Math.exp((22.46 * tC) / (tC + 272.62));
}

/** Dewpoint (°C) from vapour pressure (hPa); inverse of Bolton eq. 10. */
export function dewpointFromVaporPressure(e: number): number {
  const x = Math.log(e / 6.112);
  return (243.5 * x) / (17.67 - x);
}

/**
 * Dewpoint (°C) from temperature (°C) and relative humidity (%, w.r.t. liquid
 * water). RH is clamped to [0.5, 100] % so sensor glitches cannot produce NaN
 * or a dewpoint above the temperature.
 */
export function dewpointFromRH(tC: number, rhPercent: number): number {
  const r = Math.min(1, Math.max(0.005, rhPercent / 100));
  return dewpointFromVaporPressure(r * saturationVaporPressure(tC));
}

/** Vapour pressure (hPa) from temperature (°C) and RH (%), clamped like dewpointFromRH. */
export function vaporPressureFromRH(tC: number, rhPercent: number): number {
  const r = Math.min(1, Math.max(0.005, rhPercent / 100));
  return r * saturationVaporPressure(tC);
}

/** Relative humidity (%) from temperature and dewpoint (°C). */
export function rhFromDewpoint(tC: number, tdC: number): number {
  return (100 * saturationVaporPressure(tdC)) / saturationVaporPressure(tC);
}

/** Frost point (°C) from vapour pressure (hPa); null when e is at or above the
 * triple-point pressure (frost point is undefined above 0 °C). */
export function frostPointFromVaporPressure(e: number): number | null {
  if (e >= 6.112) return null;
  const x = Math.log(e / 6.112);
  return (272.62 * x) / (22.46 - x);
}

/** Mixing ratio (kg/kg) from vapour pressure and total pressure (hPa). */
export function mixingRatio(e: number, p: number): number {
  return (EPSILON * e) / (p - e);
}

/** Saturation mixing ratio (kg/kg) at pressure p (hPa) and temperature t (°C). */
export function saturationMixingRatio(p: number, tC: number): number {
  return mixingRatio(saturationVaporPressure(tC), p);
}

/** Vapour pressure (hPa) from mixing ratio (kg/kg) and pressure (hPa). */
export function vaporPressureFromMixingRatio(p: number, w: number): number {
  return (p * w) / (EPSILON + w);
}

/** Temperature (°C) on a constant-mixing-ratio line w (g/kg) at pressure p (hPa). */
export function temperatureAtMixingRatio(wGkg: number, p: number): number {
  return dewpointFromVaporPressure(vaporPressureFromMixingRatio(p, wGkg / 1000));
}

// ---------------------------------------------------------------------------
// Dry and moist processes
// ---------------------------------------------------------------------------

/** Potential temperature (K) of air at p (hPa), t (°C). */
export function potentialTemperature(p: number, tC: number): number {
  return (tC + ZERO_C) * Math.pow(P0 / p, KAPPA);
}

/** Temperature (°C) at pressure p (hPa) on the dry adiabat with potential temperature θ (K). */
export function dryAdiabatTemperature(thetaK: number, p: number): number {
  return thetaK * Math.pow(p / P0, KAPPA) - ZERO_C;
}

/** Virtual temperature (°C) given temperature (°C) and mixing ratio (kg/kg). */
export function virtualTemperature(tC: number, w: number): number {
  return (tC + ZERO_C) * ((w + EPSILON) / (EPSILON * (1 + w))) - ZERO_C;
}

/** Equivalent potential temperature (K), Bolton 1980 eq. 39 as in MetPy. */
export function equivalentPotentialTemperature(p: number, tC: number, tdC: number): number {
  const t = tC + ZERO_C;
  const td = tdC + ZERO_C;
  const e = saturationVaporPressure(tdC);
  const r = mixingRatio(e, p);
  const tL = 56 + 1 / (1 / (td - 56) + Math.log(t / td) / 800);
  const thL = t * Math.pow(P0 / (p - e), KAPPA) * Math.pow(t / tL, 0.28 * r);
  return thL * Math.exp((3036 / tL - 1.78) * r * (1 + 0.448 * r));
}

/** Saturated pseudo-adiabatic dT/dp (K/hPa) at p (hPa), T (K). */
export function moistLapseDTdp(p: number, tK: number): number {
  const rs = mixingRatio(saturationVaporPressure(tK - ZERO_C), p);
  return (Rd * tK + Lv * rs) / (Cpd + (Lv * Lv * rs * EPSILON) / (Rd * tK * tK)) / p;
}

/**
 * Temperatures (°C) along the saturated pseudo-adiabat through (p0, t0),
 * evaluated at each pressure in `ps` (any order). RK4 with steps ≤ maxStep hPa;
 * error vs MetPy < 5e-5 °C for maxStep = 5.
 */
export function moistAdiabat(t0C: number, p0: number, ps: readonly number[], maxStep = 5): number[] {
  const rk4 = (p: number, T: number, h: number): number => {
    const k1 = moistLapseDTdp(p, T);
    const k2 = moistLapseDTdp(p + h / 2, T + (h * k1) / 2);
    const k3 = moistLapseDTdp(p + h / 2, T + (h * k2) / 2);
    const k4 = moistLapseDTdp(p + h, T + h * k3);
    return T + (h * (k1 + 2 * k2 + 2 * k3 + k4)) / 6;
  };
  const integrate = (pa: number, Ta: number, pb: number): number => {
    const n = Math.max(1, Math.ceil(Math.abs(pb - pa) / maxStep));
    const h = (pb - pa) / n;
    let T = Ta;
    let p = pa;
    for (let i = 0; i < n; i++, p += h) T = rk4(p, T, h);
    return T;
  };
  const out = new Array<number>(ps.length);
  const idx = ps.map((_, i) => i);
  const up = idx.filter((i) => ps[i]! < p0).sort((a, b) => ps[b]! - ps[a]!);
  const down = idx.filter((i) => ps[i]! >= p0).sort((a, b) => ps[a]! - ps[b]!);
  for (const chain of [up, down]) {
    let p = p0;
    let T = t0C + ZERO_C;
    for (const i of chain) {
      T = integrate(p, T, ps[i]!);
      p = ps[i]!;
      out[i] = T - ZERO_C;
    }
  }
  return out;
}

/** Moist adiabatic lapse rate in height (K/km) at p (hPa), t (°C). */
export function moistLapseRateKkm(p: number, tC: number): number {
  const tK = tC + ZERO_C;
  const rs = saturationMixingRatio(p, tC);
  return (
    (1000 * G * (1 + (Lv * rs) / (Rd * tK))) /
    (Cpd + (Lv * Lv * rs * EPSILON) / (Rd * tK * tK))
  );
}

/**
 * Lifting condensation level of a parcel (MetPy's iterative method).
 * Returns pressure (hPa) and temperature (°C) at the LCL.
 */
export function lcl(p: number, tC: number, tdC: number): { pressure: number; temperature: number } {
  const td0 = Math.min(tdC, tC);
  const t = tC + ZERO_C;
  const w = mixingRatio(saturationVaporPressure(td0), p);
  let pl = p;
  for (let i = 0; i < 200; i++) {
    const td = dewpointFromVaporPressure(vaporPressureFromMixingRatio(pl, w)) + ZERO_C;
    const pn = p * Math.pow(td / t, 1 / KAPPA);
    if (Math.abs(pn - pl) < 1e-7 * pl) {
      pl = pn;
      break;
    }
    pl = pn;
  }
  return { pressure: pl, temperature: dewpointFromVaporPressure(vaporPressureFromMixingRatio(pl, w)) };
}

/**
 * Temperature (°C) of a surface parcel lifted from (p0, t0, td0) at each
 * pressure in `ps`: dry adiabat to the LCL, saturated pseudo-adiabat above.
 */
export function parcelProfile(p0: number, t0C: number, td0C: number, ps: readonly number[]): number[] {
  const l = lcl(p0, t0C, td0C);
  const theta = potentialTemperature(p0, t0C);
  const above = ps.map((p, i) => ({ p, i })).filter(({ p }) => p < l.pressure);
  const moist = moistAdiabat(
    l.temperature,
    l.pressure,
    above.map((a) => a.p),
  );
  const out = ps.map((p) => dryAdiabatTemperature(theta, p));
  above.forEach((a, k) => {
    out[a.i] = moist[k]!;
  });
  return out;
}

/**
 * Hypsometric thickness (m) between pressures `pLower` > `pUpper` (hPa) of a
 * column at the virtual temperature of an unsaturated parcel lifted dry
 * adiabatically from (p0, t0, td0): ∫ Rd·Tv/g d(ln p), midpoint rule in ln p.
 * Stands in for the unknown air above the data below a parcel's LCL.
 */
export function dryParcelThickness(
  p0: number,
  t0C: number,
  td0C: number,
  pLower: number,
  pUpper: number,
  steps = 16,
): number {
  if (!(pLower > pUpper)) return 0;
  const theta = potentialTemperature(p0, t0C);
  const w = mixingRatio(saturationVaporPressure(Math.min(td0C, t0C)), p0);
  const span = Math.log(pLower / pUpper);
  let z = 0;
  for (let k = 0; k < steps; k++) {
    const p = pLower * Math.exp(-((k + 0.5) / steps) * span);
    const tv = virtualTemperature(dryAdiabatTemperature(theta, p), w) + ZERO_C;
    z += ((Rd * tv) / G) * (span / steps);
  }
  return z;
}

/** Surface temperature (°C) at p_sfc needed for a dry thermal to reach a layer with potential temperature θ (K). */
export function triggerTemperature(thetaK: number, pSurface: number): number {
  return dryAdiabatTemperature(thetaK, pSurface);
}

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

export const M_PER_FT = 0.3048;
export const KMH_PER_MS = 3.6;
export const KT_PER_MS = 3600 / 1852;
