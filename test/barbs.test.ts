import { describe, expect, it } from 'vitest';
import { barbExtent, barbParts, barbPath, barbReach, layoutBarbColumns } from '../src/skewt/barbs';

/** Split an SVG path into sub-paths of [x, y] points (M/L/Z only; arcs listed raw). */
function subpaths(d: string): Array<{ pts: Array<[number, number]>; closed: boolean }> {
  return d
    .split('M')
    .filter(Boolean)
    .map((seg) => {
      const closed = seg.endsWith('Z');
      const pts = seg
        .replace('Z', '')
        .split('L')
        .map((pair) => pair.split(',').map(Number) as [number, number]);
      return { pts, closed };
    });
}

function expectPoint(actual: [number, number] | undefined, x: number, y: number): void {
  expect(actual).toBeDefined();
  expect(actual![0]).toBeCloseTo(x, 1);
  expect(actual![1]).toBeCloseTo(y, 1);
}

describe('barbParts', () => {
  it.each([
    [0, { flags: 0, full: 0, half: 0, calm: true }],
    [2, { flags: 0, full: 0, half: 0, calm: true }],
    [3, { flags: 0, full: 0, half: 1, calm: false }],
    [7, { flags: 0, full: 0, half: 1, calm: false }],
    [10, { flags: 0, full: 1, half: 0, calm: false }],
    [15, { flags: 0, full: 1, half: 1, calm: false }],
    [48, { flags: 1, full: 0, half: 0, calm: false }],
    [50, { flags: 1, full: 0, half: 0, calm: false }],
    [65, { flags: 1, full: 1, half: 1, calm: false }],
    [103, { flags: 2, full: 0, half: 1, calm: false }],
  ])('%d kt', (kt, parts) => {
    expect(barbParts(kt)).toEqual(parts);
  });

  it('treats negative and non-finite speeds as calm', () => {
    expect(barbParts(-5).calm).toBe(true);
    expect(barbParts(Number.NaN).calm).toBe(true);
  });
});

describe('barbPath', () => {
  it('north wind, 10 kt: staff points up, feather on the clockwise (east) side at the tip', () => {
    const sp = subpaths(barbPath(0, 10, 7));
    expect(sp).toHaveLength(2);
    expectPoint(sp[0]!.pts[0], 0, 0);
    expectPoint(sp[0]!.pts[1], 0, -7);
    expectPoint(sp[1]!.pts[0], 0, -7);
    expectPoint(sp[1]!.pts[1], 2.8, -7.875);
  });

  it('west wind, 15 kt: staff points left, full then half feather toward north', () => {
    const sp = subpaths(barbPath(270, 15, 7));
    expect(sp).toHaveLength(3);
    expectPoint(sp[0]!.pts[1], -7, 0);
    expectPoint(sp[1]!.pts[0], -7, 0);
    expectPoint(sp[1]!.pts[1], -7.875, -2.8);
    expectPoint(sp[2]!.pts[0], -6.125, 0);
    expectPoint(sp[2]!.pts[1], -6.5625, -1.4);
  });

  it('east wind points right and south wind points down', () => {
    expectPoint(subpaths(barbPath(90, 10, 10))[0]!.pts[1], 10, 0);
    expectPoint(subpaths(barbPath(180, 10, 10))[0]!.pts[1], 0, 10);
  });

  it('moves a lone half barb 1.5 spacings in from the tip', () => {
    const sp = subpaths(barbPath(0, 5, 8));
    expect(sp).toHaveLength(2);
    // spacing = 0.125 L = 1; lone half barb starts at L − 1.5 = 6.5 up the staff.
    expectPoint(sp[1]!.pts[0], 0, -6.5);
    expectPoint(sp[1]!.pts[1], 1.6, -7);
  });

  it('draws pennants as closed triangles starting at the tip', () => {
    const sp = subpaths(barbPath(0, 50, 8));
    expect(sp).toHaveLength(2);
    const flag = sp[1]!;
    expect(flag.closed).toBe(true);
    expectPoint(flag.pts[0], 0, -8);
    expectPoint(flag.pts[1], 3.2, -7);
    expectPoint(flag.pts[2], 0, -6);
  });

  it('stacks pennant, barb and half barb inward from the tip (65 kt)', () => {
    const sp = subpaths(barbPath(0, 65, 8));
    expect(sp).toHaveLength(4);
    expect(sp[1]!.closed).toBe(true);
    // After the pennant (base 2) and one spacing (1): full barb at 8 − 3 = 5.
    expectPoint(sp[2]!.pts[0], 0, -5);
    // Then the half barb one spacing further in.
    expectPoint(sp[3]!.pts[0], 0, -4);
  });

  it('draws calm as a circle of radius 0.15 L without a staff', () => {
    const d = barbPath(123, 1, 20);
    expect(d).toMatch(/^M3,0A3,3 0 1 0 -3,0A3,3 0 1 0 3,0Z$/);
  });
});

describe('barbExtent', () => {
  it('measures how far a westerly reaches left: staff plus the feather overhang', () => {
    // 25 kt: two full barbs and a half; the outer feather ends 0.125 L past the tip.
    const e = barbExtent(270, 25, 18);
    expect(e.left).toBeCloseTo(18 * 1.125, 9);
    expect(e.right).toBeCloseTo(0, 9);
  });

  it('mirrors for an easterly and stays narrow for a northerly', () => {
    const east = barbExtent(90, 25, 18);
    expect(east.right).toBeCloseTo(18 * 1.125, 9);
    expect(east.left).toBeCloseTo(0, 9);
    const north = barbExtent(0, 25, 18);
    expect(north.left).toBeCloseTo(0, 9);
    expect(north.right).toBeCloseTo(0.4 * 18, 9); // feathers on the east side
  });

  it('matches the extremes of the drawn path', () => {
    for (const dir of [0, 37, 90, 145, 200, 270, 315]) {
      for (const kt of [5, 25, 65]) {
        const xs = subpaths(barbPath(dir, kt, 14)).flatMap((sp) => sp.pts.map((pt) => pt[0]));
        const e = barbExtent(dir, kt, 14);
        expect(e.left).toBeCloseTo(Math.max(0, -Math.min(...xs)), 1);
        expect(e.right).toBeCloseTo(Math.max(0, Math.max(...xs)), 1);
      }
    }
  });

  it('gives a calm circle its radius on both sides', () => {
    expect(barbExtent(0, 1, 20)).toEqual({ left: 3, right: 3 });
  });
});

describe('layoutBarbColumns', () => {
  const L = 18;

  it('keeps same-direction westerlies from running into the next column', () => {
    // The review case: four flights, every wind 270° at 25 kt. With a fixed 14 px
    // gap each barb ran 6 px past its neighbour's station.
    const reach = barbReach([{ direction: 270, speedKt: 25 }], L);
    const { x, width } = layoutBarbColumns([reach, reach, reach, reach], 7, 5, 0.7 * L);
    for (let j = 1; j < x.length; j++) {
      const tipOfThis = x[j]! - reach.left;
      expect(tipOfThis - x[j - 1]!).toBeGreaterThanOrEqual(5 - 1e-9);
    }
    expect(x[0]! - reach.left).toBeCloseTo(7, 9);
    expect(width).toBeCloseTo(x[3]! + 7, 9);
  });

  it('separates opposing winds at the same height', () => {
    const east = barbReach([{ direction: 90, speedKt: 30 }], L);
    const west = barbReach([{ direction: 270, speedKt: 30 }], L);
    const { x } = layoutBarbColumns([east, west], 7, 5, 0.7 * L);
    expect(x[1]! - west.left - (x[0]! + east.right)).toBeCloseTo(5, 9);
  });

  it('packs calm and north–south winds closely but not on top of each other', () => {
    const calm = barbReach([{ direction: 0, speedKt: 0 }], L);
    const north = barbReach([{ direction: 0, speedKt: 10 }, { direction: 180, speedKt: 10 }], L);
    const { x } = layoutBarbColumns([calm, calm, north], 7, 5, 0.7 * L);
    expect(x[1]! - x[0]!).toBeCloseTo(0.7 * L, 9);
    expect(x[2]! - x[1]!).toBeGreaterThanOrEqual(0.7 * L);
    expect(x[2]! - x[1]!).toBeLessThan(L);
  });

  it('is empty without columns', () => {
    expect(layoutBarbColumns([], 7, 5, 10)).toEqual({ x: [], width: 0 });
  });
});
