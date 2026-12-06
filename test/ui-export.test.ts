import { describe, expect, it } from 'vitest';
import { exportFileBase, pngScale } from '../src/ui/export';
import { makeLevel, makeSounding } from './ui-fixtures';

describe('exportFileBase', () => {
  it('names the export after the first flight local date', () => {
    const s = makeSounding('a.igc', [makeLevel({ pressure: 900, temperature: 5 })], {
      takeoffTime: Date.UTC(2026, 11, 4, 1, 30),
      timezoneOffsetHours: -7,
    });
    expect(exportFileBase([s])).toBe('igc-skewt-2026-12-03');
  });

  it('falls back to a generic name without flights', () => {
    expect(exportFileBase([])).toBe('igc-skewt');
  });
});

describe('pngScale', () => {
  it('is at least 2x, follows dense screens, and is capped', () => {
    expect(pngScale(1)).toBe(2);
    expect(pngScale(2.5)).toBe(3);
    expect(pngScale(10)).toBe(4);
    expect(pngScale(Number.NaN)).toBe(2);
  });
});
