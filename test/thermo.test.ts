import { describe, expect, it } from 'vitest';
import * as T from '../src/thermo';

// Reference values: MetPy 1.6.3 (Bolton es) / ICAO tables, independently
// recomputed during research. Tolerances are set to the precision quoted.

describe('ISA', () => {
  it.each([
    [0, 1013.25],
    [500, 954.6084],
    [988, 900.0546],
    [1000, 898.7456],
    [1500, 845.5599],
    [2000, 794.952],
    [5000, 540.1989],
    [11000, 226.3204],
    [15000, 120.4455],
  ])('isaPressure(%d m) = %f hPa', (h, p) => {
    expect(T.isaPressure(h)).toBeCloseTo(p, 3);
  });

  it.each([
    [900, 988.5],
    [850, 1457.299],
    [800, 1948.988],
    [700, 3012.181],
    [500, 5574.434],
  ])('isaAltitude(%d hPa) = %f m', (p, h) => {
    expect(T.isaAltitude(p)).toBeCloseTo(h, 2);
  });

  it('round-trips', () => {
    for (const h of [-100, 0, 1442, 4000, 10999, 11001, 14000]) {
      expect(T.isaAltitude(T.isaPressure(h))).toBeCloseTo(h, 6);
    }
  });
});

describe('moisture', () => {
  it.each([
    [-40, 0.1895761],
    [-20, 1.2573999],
    [-10, 2.8676959],
    [0, 6.112],
    [10, 12.271696],
    [25, 31.6742944],
    [30, 42.4557544],
  ])('saturationVaporPressure(%d) = %f', (t, es) => {
    expect(T.saturationVaporPressure(t)).toBeCloseTo(es, 6);
  });

  it.each([
    [-20, 1.03261],
    [-10, 2.59874],
    [-5, 4.01738],
  ])('saturationVaporPressureIce(%d) = %f', (t, es) => {
    expect(T.saturationVaporPressureIce(t)).toBeCloseTo(es, 4);
  });

  it.each([
    [10, 50, 0.0536760815],
    [4.4, 46.8, -5.9903053],
    [-1.4, 67.2, -6.696407],
    [-0.4, 69.3, -5.3347893],
    [0, 100, 0],
    [-10, 80, -12.7937979],
    [20, 30, 1.9055199],
  ])('dewpointFromRH(%d, %d%%) = %f', (t, rh, td) => {
    expect(T.dewpointFromRH(t, rh)).toBeCloseTo(td, 6);
  });

  it('dewpointFromRH clamps bad RH instead of returning NaN or Td > T', () => {
    expect(Number.isFinite(T.dewpointFromRH(0, 0))).toBe(true);
    expect(T.dewpointFromRH(0, 105)).toBeCloseTo(0, 9);
  });

  it.each([
    [1, -22.6278805],
    [3, -9.4270562],
    [6.112, 0],
    [10, 6.97898],
    [22, 19.0291018],
  ])('dewpointFromVaporPressure(%f) = %f', (e, td) => {
    expect(T.dewpointFromVaporPressure(e)).toBeCloseTo(td, 6);
  });

  it('frost point', () => {
    expect(T.frostPointFromVaporPressure(3.70831)).toBeCloseTo(-5.9331, 3);
    expect(T.frostPointFromVaporPressure(10)).toBeNull();
  });

  it('mixing ratios', () => {
    expect(T.mixingRatio(25, 1000) * 1000).toBeCloseTo(15.9476131, 6);
    expect(T.mixingRatio(5, 850) * 1000).toBeCloseTo(3.6802184, 6);
    expect(T.saturationMixingRatio(983, 25) * 1000).toBeCloseTo(20.7079932, 5);
    expect(T.saturationMixingRatio(850, -10) * 1000).toBeCloseTo(2.1054365, 6);
    expect(T.vaporPressureFromMixingRatio(988, 0.018)).toBeCloseTo(27.789371, 5);
  });

  it.each([
    [2, 850, -10.6470822],
    [3, 900, -4.688778],
    [1, 800, -19.7549026],
    [5, 1000, 3.7224868],
  ])('temperatureAtMixingRatio(%d g/kg, %d hPa) = %f', (w, p, t) => {
    expect(T.temperatureAtMixingRatio(w, p)).toBeCloseTo(t, 5);
  });
});

describe('dry and moist processes', () => {
  it('potential temperature and dry adiabats', () => {
    expect(T.potentialTemperature(800, 0)).toBeCloseTo(291.1318901, 6);
    expect(T.potentialTemperature(1000, 15)).toBeCloseTo(288.15, 9);
    expect(T.dryAdiabatTemperature(280, 850)).toBeCloseTo(-5.8542767, 6);
    expect(T.dryAdiabatTemperature(300, 500)).toBeCloseTo(-27.0493932, 6);
    expect(T.DRY_LAPSE_K_KM).toBeCloseTo(9.761102563, 8);
  });

  it('equivalent potential temperature', () => {
    expect(T.equivalentPotentialTemperature(850, 20, 18)).toBeCloseTo(353.9379941, 4);
    expect(T.equivalentPotentialTemperature(850, 0, -5)).toBeCloseTo(295.2092475, 4);
  });

  it('moist adiabat matches MetPy docstring', () => {
    const got = T.moistAdiabat(5, 925, [925, 850, 700, 500, 300, 200]);
    const want = [5, 0.99716773, -8.88545598, -28.37637988, -60.11086751, -83.33806983];
    got.forEach((v, i) => expect(Math.abs(v - want[i]!)).toBeLessThan(5e-4));
  });

  it('moist adiabat from 1000 hPa', () => {
    const ps = [950, 900, 850, 800, 700, 600, 500];
    const want = [7.741835, 5.3043347, 2.6583883, -0.2317454, -6.9307399, -15.2769934, -25.9542782];
    T.moistAdiabat(10, 1000, ps).forEach((v, i) => expect(Math.abs(v - want[i]!)).toBeLessThan(5e-4));
  });

  it('moist lapse rate in height', () => {
    expect(T.moistLapseRateKkm(850, 0)).toBeCloseTo(6.1529, 3);
    expect(T.moistLapseRateKkm(1000, 15)).toBeCloseTo(4.704, 3);
  });

  it.each([
    [943, 33, 28, 877.563323, 26.7734921],
    [1000, 20, 10, 861.725118, 7.79663],
    [900, -0.4, -5.3, 833.616012, -6.306149],
    [850, 0, -5, 786.136059, -6.028139],
    [1000, 30, 10, 746.513163, 5.70765],
  ])('lcl(%d, %d, %d)', (p, t, td, pl, tl) => {
    const r = T.lcl(p, t, td);
    expect(r.pressure).toBeCloseTo(pl, 3);
    expect(r.temperature).toBeCloseTo(tl, 4);
  });

  it('parcel profile matches MetPy', () => {
    const ps = [900, 880, 860, 840, 820, 800, 750, 700];
    const want = [2.0, 0.2389722, -1.5508805, -3.3707169, -4.8477027, -6.1561741, -9.6558633, -13.5239526];
    T.parcelProfile(900, 2, -3, ps).forEach((v, i) => expect(Math.abs(v - want[i]!)).toBeLessThan(1e-3));
  });

  it('trigger temperature', () => {
    expect(T.triggerTemperature(291.1730925, 900)).toBeCloseTo(9.3885, 3);
  });
});
