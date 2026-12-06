import { describe, expect, it } from 'vitest';
import { FLIGHT_PALETTE, PALETTE_SIZE, flightColor, nextColorSlot } from '../src/ui/colors';

describe('flight palette', () => {
  it('has the same number of distinct hues in light and dark', () => {
    expect(FLIGHT_PALETTE.light).toHaveLength(PALETTE_SIZE);
    expect(FLIGHT_PALETTE.dark).toHaveLength(PALETTE_SIZE);
    expect(new Set(FLIGHT_PALETTE.light).size).toBe(PALETTE_SIZE);
    expect(new Set(FLIGHT_PALETTE.dark).size).toBe(PALETTE_SIZE);
    for (const c of [...FLIGHT_PALETTE.light, ...FLIGHT_PALETTE.dark]) expect(c).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('maps a slot to the mode-specific step of the same hue', () => {
    expect(flightColor(0, 'light')).toBe('#257de0');
    expect(flightColor(0, 'dark')).toBe('#338ced');
    expect(flightColor(PALETTE_SIZE + 1, 'light')).toBe(flightColor(1, 'light'));
  });
});

describe('nextColorSlot', () => {
  it('assigns slots in load order', () => {
    expect(nextColorSlot([])).toBe(0);
    expect(nextColorSlot([0, 1])).toBe(2);
  });

  it('reuses the lowest freed slot so survivors keep their colours', () => {
    expect(nextColorSlot([0, 2, 3])).toBe(1);
  });

  it('wraps in order once all slots are taken', () => {
    const all = Array.from({ length: PALETTE_SIZE }, (_, i) => i);
    expect(nextColorSlot(all)).toBe(0);
  });
});
