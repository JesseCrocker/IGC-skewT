// Wind barbs (WMO convention, matplotlib geometry). Speeds are always knots:
// pennant = 50 kt, full barb = 10 kt, half barb = 5 kt, rounded to 5 kt;
// under 2.5 kt is calm (open circle). The staff points from the station
// toward the direction the wind blows FROM; feathers sit at the outer end on
// the clockwise side of the staff (northern-hemisphere convention).
//
// Proportions for a staff of length L (matplotlib quiver defaults, verified
// by rendering): feather 0.4L long, 0.125L apart, free end 0.125L further out
// along the staff; pennant base 0.25L; calm circle radius 0.15L; a lone half
// barb sits 1.5 spacings in from the tip.

export function barbParts(speedKt: number): { flags: number; full: number; half: number; calm: boolean } {
  let s = 5 * Math.round((Number.isFinite(speedKt) ? Math.max(0, speedKt) : 0) / 5);
  const flags = Math.floor(s / 50);
  s -= 50 * flags;
  const full = Math.floor(s / 10);
  s -= 10 * full;
  const half = s >= 5 ? 1 : 0;
  return { flags, full, half, calm: flags + full + half === 0 };
}

type Point = [number, number];

/** A barb as strokes in SVG coordinates (station at the origin, y down), or a
 * calm circle of radius `calm`. */
interface BarbShape {
  calm: number | null;
  strokes: Array<{ pts: Point[]; closed: boolean }>;
}

function barbShape(directionFromDeg: number, speedKt: number, length: number): BarbShape {
  const L = length;
  const parts = barbParts(speedKt);
  if (parts.calm) return { calm: 0.15 * L, strokes: [] };
  const theta = ((Number.isFinite(directionFromDeg) ? directionFromDeg : 0) * Math.PI) / 180;
  // Unit vector along the staff toward the wind source, and the clockwise
  // perpendicular, both in SVG coordinates.
  const sx = Math.sin(theta);
  const sy = -Math.cos(theta);
  const cx = -sy;
  const cy = sx;
  const pt = (along: number, across: number): Point => [along * sx + across * cx, along * sy + across * cy];

  const spacing = 0.125 * L;
  const featherLen = 0.4 * L;
  const pennantBase = 0.25 * L;
  const strokes: BarbShape['strokes'] = [{ pts: [[0, 0], pt(L, 0)], closed: false }];
  let offset = L;
  for (let i = 0; i < parts.flags; i++) {
    if (offset !== L) offset += spacing / 2;
    strokes.push({ pts: [pt(offset, 0), pt(offset - pennantBase / 2, featherLen), pt(offset - pennantBase, 0)], closed: true });
    offset -= pennantBase + spacing;
  }
  for (let i = 0; i < parts.full; i++) {
    strokes.push({ pts: [pt(offset, 0), pt(offset + pennantBase / 2, featherLen)], closed: false });
    offset -= spacing;
  }
  if (parts.half) {
    if (offset === L) offset -= 1.5 * spacing;
    strokes.push({ pts: [pt(offset, 0), pt(offset + pennantBase / 4, featherLen / 2)], closed: false });
  }
  return { calm: null, strokes };
}

/** SVG path `d` for one barb with its station at (0, 0), in SVG coordinates
 * (y down). Pennants are closed sub-paths meant to be filled; everything else
 * is open strokes, so draw with both fill and stroke in the barb colour —
 * except a calm barb (a circle), which should be drawn with fill none. */
export function barbPath(directionFromDeg: number, speedKt: number, length: number): string {
  const shape = barbShape(directionFromDeg, speedKt, length);
  if (shape.calm !== null) {
    const r = fmt(shape.calm);
    return `M${r},0A${r},${r} 0 1 0 -${r},0A${r},${r} 0 1 0 ${r},0Z`;
  }
  return shape.strokes
    .map((s) => `M${s.pts.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join('L')}${s.closed ? 'Z' : ''}`)
    .join('');
}

/** How far a barb's geometry reaches left and right of its station (px, both
 * ≥ 0, before stroke width), for spacing columns of barbs so they never touch. */
export function barbExtent(directionFromDeg: number, speedKt: number, length: number): { left: number; right: number } {
  const shape = barbShape(directionFromDeg, speedKt, length);
  if (shape.calm !== null) return { left: shape.calm, right: shape.calm };
  let left = 0;
  let right = 0;
  for (const s of shape.strokes) {
    for (const [x] of s.pts) {
      left = Math.max(left, -x);
      right = Math.max(right, x);
    }
  }
  return { left, right };
}

function fmt(v: number): string {
  const r = Math.round(v * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
}

export interface BarbReach {
  left: number;
  right: number;
}

/** The furthest any of `winds` (direction from, speed in kt) reaches either side of the station. */
export function barbReach(winds: ReadonlyArray<{ direction: number; speedKt: number }>, length: number): BarbReach {
  let left = 0;
  let right = 0;
  for (const w of winds) {
    const e = barbExtent(w.direction, w.speedKt, length);
    left = Math.max(left, e.left);
    right = Math.max(right, e.right);
  }
  return { left, right };
}

/**
 * Station positions (px from the strip's left edge) and strip width for
 * side-by-side columns of barbs with the given reaches: neighbouring columns
 * keep `clearance` px between them whichever way their barbs point, stations
 * are at least `minGap` apart (calm winds), with `pad` px at both ends.
 */
export function layoutBarbColumns(
  reaches: readonly BarbReach[],
  pad: number,
  clearance: number,
  minGap: number,
): { x: number[]; width: number } {
  const x: number[] = [];
  let cx = pad + (reaches[0]?.left ?? 0);
  reaches.forEach((r, j) => {
    if (j > 0) cx += Math.max(minGap, reaches[j - 1]!.right + clearance + r.left);
    x.push(cx);
  });
  const last = reaches[reaches.length - 1];
  return { x, width: last ? cx + last.right + pad : 0 };
}
