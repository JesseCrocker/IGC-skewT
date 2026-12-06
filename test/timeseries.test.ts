import { describe, expect, it } from 'vitest';
import {
  complementSpans,
  elapsedTicks,
  elapsedTickStep,
  excludedIntervals,
  formatElapsed,
  interpolateSorted,
  nearestIndex,
  seriesOrigin,
} from '../src/timeseries/timeseries';
import type { ExcludeReason, SoundingLevel } from '../src/types';

const T0 = Date.UTC(2026, 11, 3, 18, 47, 0);

function level(seconds: number, reason: ExcludeReason | null): SoundingLevel {
  return {
    time: T0 + seconds * 1000,
    pressure: 900,
    altitude: 1000,
    pressureAltitude: 1000,
    temperature: 5,
    rawTemperature: 5,
    relativeHumidity: 50,
    dewpoint: -4,
    mixingRatio: 3,
    potentialTemperature: 287,
    elapsed: seconds,
    phase: 'descent',
    verticalSpeed: -1.5,
    groundSpeed: 8,
    included: reason === null,
    excludeReason: reason,
  };
}

function source(levels: SoundingLevel[], takeoffS: number | null, landingS: number | null, startS = 0, endS = 600) {
  return {
    levels,
    track: [
      { time: T0 + startS * 1000, pressureAltitude: 1500, altitude: 1500, verticalSpeed: 0 },
      { time: T0 + endS * 1000, pressureAltitude: 1000, altitude: 1000, verticalSpeed: 0 },
    ],
    takeoffTime: takeoffS === null ? null : T0 + takeoffS * 1000,
    landingTime: landingS === null ? null : T0 + landingS * 1000,
    startTime: T0 + startS * 1000,
    endTime: T0 + endS * 1000,
  };
}

describe('seriesOrigin', () => {
  it('uses takeoff, falling back to the first fix', () => {
    expect(seriesOrigin({ takeoffTime: 5, startTime: 1 })).toBe(5);
    expect(seriesOrigin({ takeoffTime: null, startTime: 1 })).toBe(1);
  });
});

describe('excludedIntervals', () => {
  it('returns nothing without levels', () => {
    expect(excludedIntervals(source([], 100, 500))).toEqual([]);
  });

  it('snaps ground edges to takeoff/landing and extends ground runs to the log ends', () => {
    // Log 0..600 s, takeoff at 100 s, landing at 500 s, K records every 20 s.
    const levels = [
      level(30, 'ground-before'),
      level(50, 'ground-before'),
      level(70, 'ground-before'),
      level(90, 'ground-before'),
      level(110, 'trim-start'),
      level(130, 'trim-start'),
      level(150, null),
      level(170, null),
      level(490, null),
      level(510, 'ground-after'),
      level(530, 'ground-after'),
    ];
    const out = excludedIntervals(source(levels, 100, 500));
    // Elapsed seconds relative to takeoff (100 s).
    expect(out).toEqual([
      { start: -100, end: 0, reason: 'ground-before' },
      { start: 0, end: 40, reason: 'trim-start' }, // trim ends midway between 130 s and 150 s
      { start: 400, end: 500, reason: 'ground-after' },
    ]);
  });

  it('starts a leading trim run at takeoff and isolates single filtered samples', () => {
    const levels = [level(20, 'trim-start'), level(40, null), level(60, 'phase-filter'), level(80, null)];
    const out = excludedIntervals(source(levels, 10, null));
    expect(out).toEqual([
      { start: 0, end: 20, reason: 'trim-start' }, // takeoff (10 s) .. midpoint 30 s
      { start: 40, end: 60, reason: 'phase-filter' }, // 50 s .. 70 s
    ]);
  });

  it('is relative to the log start when takeoff is unknown', () => {
    const levels = [level(100, null), level(120, 'invalid'), level(140, null)];
    const out = excludedIntervals(source(levels, null, null, 40));
    expect(out).toEqual([{ start: 70, end: 90, reason: 'invalid' }]);
  });

  it('treats a level without a reason but not included as invalid', () => {
    const l = level(100, null);
    l.included = false;
    const out = excludedIntervals(source([level(80, null), l], null, null));
    expect(out).toEqual([{ start: 90, end: 110, reason: 'invalid' }]);
  });

  it('keeps adjacent runs with different reasons separate', () => {
    const levels = [level(10, 'phase-filter'), level(30, 'invalid'), level(50, null)];
    const out = excludedIntervals(source(levels, 0, null));
    expect(out.map((i) => i.reason)).toEqual(['phase-filter', 'invalid']);
    expect(out[0]!.end).toBe(out[1]!.start);
  });
});

describe('complementSpans', () => {
  it('returns the uncovered gaps', () => {
    expect(
      complementSpans(
        [
          { start: 5, end: 8 },
          { start: 0, end: 2 },
          { start: 7, end: 9 },
        ],
        0,
        10,
      ),
    ).toEqual([
      { start: 2, end: 5 },
      { start: 9, end: 10 },
    ]);
  });

  it('handles empty, full and out-of-range coverage', () => {
    expect(complementSpans([], 0, 10)).toEqual([{ start: 0, end: 10 }]);
    expect(complementSpans([{ start: -5, end: 20 }], 0, 10)).toEqual([]);
    expect(complementSpans([{ start: 20, end: 30 }], 0, 10)).toEqual([{ start: 0, end: 10 }]);
  });
});

describe('nearestIndex', () => {
  it('finds the nearest value with ties to the earlier index', () => {
    const xs = [0, 10, 20, 30];
    expect(nearestIndex(xs, -5)).toBe(0);
    expect(nearestIndex(xs, 4)).toBe(0);
    expect(nearestIndex(xs, 5)).toBe(0);
    expect(nearestIndex(xs, 6)).toBe(1);
    expect(nearestIndex(xs, 29)).toBe(3);
    expect(nearestIndex(xs, 99)).toBe(3);
    expect(nearestIndex([], 1)).toBe(-1);
    expect(nearestIndex([7], 1)).toBe(0);
  });
});

describe('interpolateSorted', () => {
  it('interpolates inside the range and returns null outside', () => {
    const xs = [0, 10, 20];
    const ys = [100, 200, 0];
    expect(interpolateSorted(xs, ys, 5)).toBe(150);
    expect(interpolateSorted(xs, ys, 15)).toBe(100);
    expect(interpolateSorted(xs, ys, 20)).toBe(0);
    expect(interpolateSorted(xs, ys, 0)).toBe(100);
    expect(interpolateSorted(xs, ys, -1)).toBeNull();
    expect(interpolateSorted(xs, ys, 21)).toBeNull();
    expect(interpolateSorted([], [], 0)).toBeNull();
  });
});

describe('elapsed ticks', () => {
  it('picks clock-friendly steps', () => {
    expect(elapsedTickStep(300, 10)).toBe(30);
    expect(elapsedTickStep(300, 5)).toBe(60);
    expect(elapsedTickStep(420, 6)).toBe(120);
    expect(elapsedTickStep(3 * 3600, 8)).toBe(1800);
    expect(elapsedTickStep(1e9, 4)).toBe(43200);
  });

  it('lists multiples of the step inside the domain', () => {
    expect(elapsedTicks(-130, 290, 60)).toEqual([-120, -60, 0, 60, 120, 180, 240]);
    expect(elapsedTicks(5, 5, 60)).toEqual([]);
    expect(elapsedTicks(0, 10, 0)).toEqual([]);
  });

  it('formats durations with a typographic minus', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(125)).toBe('2:05');
    expect(formatElapsed(-30)).toBe('−0:30');
    expect(formatElapsed(-0.2)).toBe('0:00');
    expect(formatElapsed(155, 'm:ss', true)).toBe('+2:35');
    expect(formatElapsed(3725)).toBe('1:02:05');
    expect(formatElapsed(3725, 'h:mm')).toBe('1:02');
    expect(formatElapsed(-5400, 'h:mm')).toBe('−1:30');
  });
});
