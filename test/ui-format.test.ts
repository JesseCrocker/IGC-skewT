import { describe, expect, it } from 'vitest';
import {
  EN_DASH,
  MINUS,
  NBSP,
  formatAltitude,
  formatAltitudeRange,
  formatDuration,
  formatElapsed,
  formatInteger,
  formatLapseRate,
  formatWind,
  formatLocalDate,
  formatLocalTime,
  formatNumber,
  formatSigned,
  formatTemperature,
  formatUtcOffset,
  metersToUnit,
  windSpeedToUnit,
} from '../src/ui/format';

const NB = NBSP;

describe('number formatting', () => {
  it('uses a typographic minus and never prints negative zero', () => {
    expect(formatNumber(-4.56, 1)).toBe(`${MINUS}4.6`);
    expect(formatNumber(-0.04, 1)).toBe('0.0');
    expect(formatNumber(0, 2)).toBe('0.00');
    expect(formatNumber(Number.NaN)).toBe(EN_DASH);
  });

  it('signs values explicitly', () => {
    expect(formatSigned(1.24)).toBe('+1.2');
    expect(formatSigned(-0.8)).toBe(`${MINUS}0.8`);
    expect(formatSigned(0.01)).toBe('0.0');
  });

  it('groups integers en-US style', () => {
    expect(formatInteger(1234.6)).toBe('1,235');
    expect(formatInteger(-1500)).toBe(`${MINUS}1,500`);
    expect(formatInteger(-0.2)).toBe('0');
  });
});

describe('unit conversion', () => {
  it('converts altitude', () => {
    expect(metersToUnit(304.8, 'ft')).toBeCloseTo(1000, 9);
    expect(metersToUnit(500, 'm')).toBe(500);
  });

  it('formats quantities with units', () => {
    expect(formatAltitude(1570, 'm')).toBe(`1,570${NB}m`);
    expect(formatAltitude(1570, 'ft')).toBe(`5,151${NB}ft`);
    expect(formatAltitudeRange(1570, 990, 'm')).toBe(`990\u20131,570${NB}m`);
    expect(formatTemperature(-1.25)).toBe(`${MINUS}1.3${NB}°C`);
  });

  it('formats lapse rates in both conventional units', () => {
    const lr = formatLapseRate(6.5);
    expect(lr.per100m).toBe(`0.65${NB}°C/100${NB}m`);
    expect(lr.perKm).toBe(`6.5${NB}°C/km`);
  });
});

describe('wind formatting', () => {
  it('converts the speed to the chosen unit', () => {
    expect(windSpeedToUnit(10, 'm/s')).toBe(10);
    expect(windSpeedToUnit(10, 'km/h')).toBeCloseTo(36, 9);
    expect(windSpeedToUnit(10, 'kt')).toBeCloseTo(19.438, 3);
  });

  it('prints a three-digit direction and the speed without its unit', () => {
    expect(formatWind(250, 10, 'kt')).toBe(`250°${NB}19`);
    expect(formatWind(250, 10, 'km/h')).toBe(`250°${NB}36`);
    expect(formatWind(250, 10, 'm/s')).toBe(`250°${NB}10.0`);
    expect(formatWind(5, 2, 'km/h')).toBe(`005°${NB}7`);
    expect(formatWind(360, 2, 'km/h')).toBe(`000°${NB}7`);
    expect(formatWind(-5, 2, 'km/h')).toBe(`355°${NB}7`);
    expect(formatWind(NaN, 2, 'kt')).toBe(EN_DASH);
  });
});

describe('time formatting', () => {
  const t = Date.UTC(2026, 11, 3, 18, 47, 4);

  it('shows the flight-local time from the IGC timezone offset', () => {
    expect(formatLocalTime(t, -7)).toBe('11:47');
    expect(formatLocalTime(t, -7, true)).toBe('11:47:04');
    expect(formatLocalTime(t, 5.5)).toBe('00:17');
  });

  it('labels UTC when the offset is unknown', () => {
    expect(formatLocalTime(t, null)).toBe(`18:47${NB}UTC`);
  });

  it('uses the local calendar date across UTC midnight', () => {
    expect(formatLocalDate(Date.UTC(2026, 11, 4, 1, 30), -7)).toBe('2026-12-03');
    expect(formatLocalDate(Date.UTC(2026, 11, 4, 1, 30), null)).toBe('2026-12-04');
  });

  it('formats UTC offsets', () => {
    expect(formatUtcOffset(-7)).toBe(`UTC${MINUS}7`);
    expect(formatUtcOffset(5.5)).toBe('UTC+5:30');
    expect(formatUtcOffset(0)).toBe('UTC');
    expect(formatUtcOffset(null)).toBe('UTC');
  });

  it('formats durations', () => {
    expect(formatDuration(42)).toBe(`42${NB}s`);
    expect(formatDuration(307)).toBe(`5${NB}min 07${NB}s`);
    expect(formatDuration(3900)).toBe(`1${NB}h 05${NB}min`);
    expect(formatDuration(-1)).toBe(EN_DASH);
  });

  it('formats elapsed time since takeoff', () => {
    expect(formatElapsed(155)).toBe('+2:35');
    expect(formatElapsed(-40)).toBe(`${MINUS}0:40`);
  });
});
