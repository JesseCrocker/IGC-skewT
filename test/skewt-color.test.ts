import { describe, expect, it } from 'vitest';
import { isTransparent } from '../src/skewt/skewt';

describe('isTransparent', () => {
  it('detects fully transparent computed colours', () => {
    expect(isTransparent('transparent')).toBe(true);
    expect(isTransparent('rgba(0, 0, 0, 0)')).toBe(true);
    expect(isTransparent('rgb(0 0 0 / 0)')).toBe(true);
  });

  it('keeps opaque colours whose blue channel is 0 (the amber flight colour)', () => {
    expect(isTransparent('rgb(242, 166, 0)')).toBe(false);
    expect(isTransparent('rgb(210, 142, 5)')).toBe(false);
    expect(isTransparent('rgb(0, 0, 0)')).toBe(false);
  });

  it('keeps translucent colours', () => {
    expect(isTransparent('rgba(10, 20, 0, 0.5)')).toBe(false);
    expect(isTransparent('rgb(10 20 0 / 0.35)')).toBe(false);
  });
});
