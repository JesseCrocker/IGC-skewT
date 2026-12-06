// Pure helpers for incoming files: name filtering, text decoding and id
// de-duplication. DOM wiring for drag & drop lives in dropzone.ts.

import type { IgcFile } from '../types';

/** True for "*.igc" in any letter case. */
export function isIgcFileName(name: string): boolean {
  return /\.igc$/i.test(name.trim());
}

/**
 * Decode IGC bytes. The spec says ASCII, but H records (pilot, glider) arrive as
 * UTF-8 or Windows-1252 in practice: try strict UTF-8 and fall back to 1252.
 * A UTF-8 byte-order mark is dropped.
 */
export function decodeIgcBytes(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(view);
  } catch {
    return new TextDecoder('windows-1252').decode(view);
  }
}

/** `base` if free, else "base (2)", "base (3)", … */
export function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Cheap content fingerprint used to recognise the same file dropped twice
 * (same name and same content → skip; same name, different flight → suffix).
 */
export function igcSignature(igc: IgcFile): string {
  const first = igc.fixes[0];
  const last = igc.fixes[igc.fixes.length - 1];
  return [igc.fileName, igc.fixes.length, igc.kRecords.length, first?.time ?? '', last?.time ?? ''].join('|');
}
