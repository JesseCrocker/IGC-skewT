// Flight colours: an 8-slot categorical palette with separately chosen light and
// dark steps for the same hues, so a flight keeps its hue when the theme changes.
// The ordering is part of the colour-vision-deficiency safety: adjacent slots
// were checked for CVD separation (worst adjacent ΔE 11.8 light / 10.1 dark,
// OKLab×100) against the app surfaces (#ffffff light, #171a1e dark).
// Four light steps sit below 3:1 against white, so flight identity is never
// carried by colour alone: the flight list (legend) and readout table name it.

export type ColorMode = 'light' | 'dark';

export const FLIGHT_PALETTE: Readonly<Record<ColorMode, readonly string[]>> = {
  //      blue       orange     aqua       yellow     magenta    green      violet     red
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};

export const PALETTE_SIZE = FLIGHT_PALETTE.light.length;

/**
 * Pick the colour slot for a newly loaded flight: the lowest slot not used by a
 * loaded flight, so colours follow load order and survivors never repaint when
 * a flight is removed. Past eight flights slots are reused (in order) because
 * there is no ninth safe hue; the flight list still names every flight.
 */
export function nextColorSlot(usedSlots: Iterable<number>): number {
  const used = new Set(usedSlots);
  for (let i = 0; i < PALETTE_SIZE; i++) if (!used.has(i)) return i;
  return used.size % PALETTE_SIZE;
}

/** Concrete CSS colour for a slot in the given mode. */
export function flightColor(slot: number, mode: ColorMode): string {
  const palette = FLIGHT_PALETTE[mode];
  const i = ((slot % PALETTE_SIZE) + PALETTE_SIZE) % PALETTE_SIZE;
  return palette[i] ?? palette[0]!;
}
