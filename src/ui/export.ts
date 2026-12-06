// Export the skew-T: SVG straight from SkewT.toSVG(), PNG by rasterising that
// SVG on a canvas (at least 2× for crisp output) over the theme's surface colour.

import type { Sounding } from '../types';
import { formatLocalDate } from './format';

/** "igc-skewt-2026-12-03" from the first flight (UTC date if no timezone), or "igc-skewt". */
export function exportFileBase(soundings: readonly Sounding[]): string {
  const first = soundings[0];
  if (!first) return 'igc-skewt';
  return `igc-skewt-${formatLocalDate(first.takeoffTime ?? first.startTime, first.timezoneOffsetHours)}`;
}

/** Raster scale: 2× minimum, more on high-density screens, capped to keep canvases sane. */
export function pngScale(devicePixelRatio: number): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return Math.min(4, Math.max(2, Math.ceil(dpr)));
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // Give the browser time to start the download before revoking.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Make SVG markup safe to load as an <img>: ensure the SVG namespace and
 * explicit pixel width/height (from the viewBox if needed).
 */
function normalizeSvg(markup: string): { markup: string; width: number; height: number } {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const el = doc.documentElement;
  if (el.nodeName.toLowerCase() !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('The chart could not be exported (invalid SVG).');
  }
  const vb = (el.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
  let width = parseFloat(el.getAttribute('width') ?? '');
  let height = parseFloat(el.getAttribute('height') ?? '');
  if (!(width > 0) && vb.length === 4 && (vb[2] ?? 0) > 0) width = vb[2]!;
  if (!(height > 0) && vb.length === 4 && (vb[3] ?? 0) > 0) height = vb[3]!;
  if (!(width > 0) || !(height > 0)) throw new Error('The chart could not be exported (unknown size).');
  el.setAttribute('width', String(width));
  el.setAttribute('height', String(height));
  if (!el.getAttribute('xmlns')) el.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  let out = new XMLSerializer().serializeToString(doc);
  if (!out.startsWith('<?xml')) out = `<?xml version="1.0" encoding="UTF-8"?>\n${out}`;
  return { markup: out, width, height };
}

export function exportSvg(markup: string, fileBase: string): void {
  const { markup: svg } = normalizeSvg(markup);
  downloadBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${fileBase}.svg`);
}

export async function exportPng(markup: string, fileBase: string, background: string): Promise<void> {
  const { markup: svg, width, height } = normalizeSvg(markup);
  const scale = pngScale(window.devicePixelRatio);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The chart image could not be rendered for PNG export.'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is not available in this browser.');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('PNG encoding failed.');
    downloadBlob(blob, `${fileBase}.png`);
  } finally {
    URL.revokeObjectURL(url);
  }
}
