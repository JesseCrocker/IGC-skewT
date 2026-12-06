import { describe, expect, it } from 'vitest';
import { decodeIgcBytes, igcSignature, isIgcFileName, uniqueId } from '../src/ui/files';
import { makeIgc } from './ui-fixtures';

describe('isIgcFileName', () => {
  it('accepts .igc in any case', () => {
    expect(isIgcFileName('flight.igc')).toBe(true);
    expect(isIgcFileName('FLIGHT.IGC')).toBe(true);
    expect(isIgcFileName('a.IgC ')).toBe(true);
  });

  it('rejects other files', () => {
    expect(isIgcFileName('flight.igc.txt')).toBe(false);
    expect(isIgcFileName('flight.gpx')).toBe(false);
    expect(isIgcFileName('igc')).toBe(false);
  });
});

describe('decodeIgcBytes', () => {
  it('decodes UTF-8 and drops a byte-order mark', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('HFPLTPILOT:Zürich')]);
    expect(decodeIgcBytes(bytes)).toBe('HFPLTPILOT:Zürich');
  });

  it('falls back to Windows-1252 for invalid UTF-8', () => {
    expect(decodeIgcBytes(new Uint8Array([0x5a, 0xfc, 0x72]).buffer)).toBe('Zür');
  });
});

describe('uniqueId', () => {
  it('suffixes duplicates', () => {
    expect(uniqueId('a.igc', new Set())).toBe('a.igc');
    expect(uniqueId('a.igc', new Set(['a.igc']))).toBe('a.igc (2)');
    expect(uniqueId('a.igc', new Set(['a.igc', 'a.igc (2)']))).toBe('a.igc (3)');
  });
});

describe('igcSignature', () => {
  it('matches identical files and separates different flights with the same name', () => {
    expect(igcSignature(makeIgc('x.igc'))).toBe(igcSignature(makeIgc('x.igc')));
    expect(igcSignature(makeIgc('x.igc', 10))).not.toBe(igcSignature(makeIgc('x.igc', 11)));
    expect(igcSignature(makeIgc('x.igc'))).not.toBe(igcSignature(makeIgc('y.igc')));
  });
});
