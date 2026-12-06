import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseExtNumber, parseIgc } from '../src/igc/parser';

const SAMPLE_DIR = join(import.meta.dirname, '..', 'sample-data', '2026-12-03 leaf');
const samples = readdirSync(SAMPLE_DIR).filter((f) => f.endsWith('.igc')).sort();
const load = (f: string) => parseIgc(readFileSync(join(SAMPLE_DIR, f), 'utf8'), f);

describe('parseIgc on Leaf sample files', () => {
  it('finds the four sample files', () => {
    expect(samples).toHaveLength(4);
  });

  it('parses header, extension definitions and records of flight 01', () => {
    const f = load('2026-12-03-XLV-000-01.igc');
    expect(f.loggerId).toBe('XLVLeaf1');
    expect(f.header.date).toBe(Date.UTC(2026, 11, 3));
    expect(f.header.timezoneOffsetHours).toBe(-7);
    expect(f.header.gliderType).toBe('Ozone Ultralite 5 19');
    expect(f.header.pressureSensor).toBe('MS5611');
    expect(f.iExtensions.map((e) => e.code)).toEqual(['FXA', 'GSP', 'TRT', 'WDI', 'WSP', 'VAR']);
    expect(f.iExtensions[0]).toEqual({ code: 'FXA', start: 36, end: 38 });
    expect(f.iExtensions[5]).toEqual({ code: 'VAR', start: 51, end: 53 });
    expect(f.jExtensions).toEqual([
      { code: 'OAT', start: 8, end: 13 },
      { code: 'HUM', start: 14, end: 18 },
    ]);
    expect(f.fixes).toHaveLength(312);
    expect(f.kRecords).toHaveLength(16);
    expect(f.warnings).toEqual([]);
  });

  it('decodes the first B record exactly', () => {
    // B1847044650686N11358329WA0144201426002013311000000-08
    const fix = load('2026-12-03-XLV-000-01.igc').fixes[0]!;
    expect(fix.time).toBe(Date.UTC(2026, 11, 3, 18, 47, 4));
    expect(fix.lat).toBeCloseTo(46 + 50.686 / 60, 9);
    expect(fix.lon).toBeCloseTo(-(113 + 58.329 / 60), 9);
    expect(fix.valid).toBe(true);
    expect(fix.pressureAltitude).toBe(1442);
    expect(fix.gnssAltitude).toBe(1426);
    expect(fix.extensions).toEqual({ FXA: '002', GSP: '013', TRT: '311', WDI: '000', WSP: '000', VAR: '-08' });
  });

  it('decodes K records including negative temperatures', () => {
    const k = load('2026-12-03-XLV-000-01.igc').kRecords;
    expect(k[0]!.time).toBe(Date.UTC(2026, 11, 3, 18, 47, 4));
    expect(k[0]!.extensions).toEqual({ OAT: '0004.4', HUM: '046.8' });
    expect(parseExtNumber(k[0]!.extensions.OAT)).toBe(4.4);
    expect(parseExtNumber(k[0]!.extensions.HUM)).toBe(46.8);
    // K184928-000.1052.0
    expect(parseExtNumber(k[7]!.extensions.OAT)).toBe(-0.1);
    expect(parseExtNumber(k[7]!.extensions.HUM)).toBe(52.0);
  });

  it.each(samples)('%s parses cleanly with monotonic time', (name) => {
    const f = load(name);
    expect(f.warnings).toEqual([]);
    expect(f.kRecords.length).toBeGreaterThan(10);
    for (let i = 1; i < f.fixes.length; i++) {
      expect(f.fixes[i]!.time).toBeGreaterThanOrEqual(f.fixes[i - 1]!.time);
    }
    for (const k of f.kRecords) {
      expect(parseExtNumber(k.extensions.OAT)).not.toBeNull();
      expect(parseExtNumber(k.extensions.HUM)).not.toBeNull();
    }
  });
});

describe('parseIgc edge cases', () => {
  const base = ['AXXX001', 'HFDTE311226', 'I013638FXA'];

  it('handles UTC midnight rollover', () => {
    const f = parseIgc(
      [...base, 'B2359594650686N11358329WA0144201426002', 'B0000014650686N11358329WA0144201426002'].join('\r\n'),
    );
    expect(f.fixes[1]!.time - f.fixes[0]!.time).toBe(2000);
    expect(new Date(f.fixes[1]!.time).toISOString()).toBe('2027-01-01T00:00:01.000Z');
  });

  it('accepts the HFDTEDATE:DDMMYY,NN form', () => {
    const f = parseIgc(['AXXX', 'HFDTEDATE:150726,01', 'B1200004650686N11358329WA0144201426'].join('\n'));
    expect(f.header.date).toBe(Date.UTC(2026, 6, 15));
  });

  it('decodes southern/eastern hemispheres, 2D fixes and negative altitude', () => {
    const f = parseIgc(
      ['AXXX', 'HFDTE010126', 'B1200003345123S15112345EV-001000123', 'B1200013345123S15112345EA-001100124'].join('\n'),
    );
    const fix = f.fixes[0]!;
    expect(fix.lat).toBeCloseTo(-(33 + 45.123 / 60), 9);
    expect(fix.lon).toBeCloseTo(151 + 12.345 / 60, 9);
    expect(fix.valid).toBe(false);
    expect(fix.pressureAltitude).toBe(-10);
    // 'V' is a 2D fix (or none): by the spec it carries no GNSS altitude.
    expect(fix.gnssAltitude).toBeNull();
    expect(f.fixes[1]!.gnssAltitude).toBe(124);
  });

  describe('pressure altitude 00000 (IGC "not recorded")', () => {
    const b = (sec: number, pa: string, gnss: string): string => `B12000${sec}4650686N11358329WA${pa}${gnss}`;

    it('drops a whole file of zero pressure altitude next to real GNSS altitude', () => {
      const f = parseIgc([...base, b(0, '00000', '01500'), b(1, '00000', '01498'), b(2, '00000', '01497')].join('\n'));
      expect(f.fixes.map((x) => x.pressureAltitude)).toEqual([null, null, null]);
      expect(f.fixes.map((x) => x.gnssAltitude)).toEqual([1500, 1498, 1497]);
    });

    it('drops pressure altitude declared NIL in HFALP, and GNSS altitude declared NIL in HFALG', () => {
      const pa = parseIgc(['AXXX', 'HFDTE311226', 'HFALPALTPRESSURE:NIL', b(0, '01442', '01426')].join('\n'));
      expect(pa.fixes[0]!.pressureAltitude).toBeNull();
      expect(pa.fixes[0]!.gnssAltitude).toBe(1426);
      const gnss = parseIgc(['AXXX', 'HFDTE311226', 'HFALGALTGPS:NIL', b(0, '01442', '00000')].join('\n'));
      expect(gnss.fixes[0]!.gnssAltitude).toBeNull();
      expect(gnss.fixes[0]!.pressureAltitude).toBe(1442);
    });

    it('drops a single zero that the GNSS altitude contradicts, but keeps a plausible sea-level zero', () => {
      const lines = [b(0, '00000', '01426'), b(1, '01442', '01426'), b(2, '00000', '00120'), b(3, '00000', '00000')];
      // A 2D fix (no GPS lock yet) with both fields zero-filled: neither altitude was recorded.
      lines.push(b(4, '00000', '00000').replace('WA', 'WV'));
      const f = parseIgc([...base, ...lines].join('\n'));
      expect(f.fixes.map((x) => x.pressureAltitude)).toEqual([null, 1442, 0, null, null]);
    });

    it('leaves the Leaf samples untouched', () => {
      for (const name of samples) {
        const f = load(name);
        expect(f.fixes.every((x) => x.pressureAltitude !== null && x.gnssAltitude !== null)).toBe(true);
      }
    });
  });

  it.each([
    ['K stamped 1 s before its B', -1],
    ['K stamped 1 s after its B', 1],
  ])('keeps time monotonic across 00:00 UTC with a %s', (_name, offset) => {
    const hhmmss = (s: number): string => {
      const d = ((s % 86_400) + 86_400) % 86_400;
      return [Math.floor(d / 3600), Math.floor(d / 60) % 60, d % 60].map((v) => String(v).padStart(2, '0')).join('');
    };
    const lines = [...base.slice(0, 2), 'I013638FXA', 'J020813OAT1418HUM'];
    const start = 86_400 - 5; // 23:59:55
    for (let s = start; s < start + 10; s++) {
      lines.push(`B${hhmmss(s)}4650686N11358329WA0144201426002`, `K${hhmmss(s + offset)}0004.4046.8`);
    }
    const f = parseIgc(lines.join('\n'));
    const day0 = Date.UTC(2026, 11, 31);
    f.fixes.forEach((fix, i) => expect(fix.time).toBe(day0 + (start + i) * 1000));
    f.kRecords.forEach((k, i) => expect(k.time).toBe(day0 + (start + i + offset) * 1000));
  });

  it('skips malformed lines with a warning', () => {
    const f = parseIgc(['AXXX', 'HFDTE010126', 'B12', 'B1200004650686N11358329WA0144201426'].join('\n'));
    expect(f.fixes).toHaveLength(1);
    expect(f.warnings.length).toBe(1);
  });

  it('throws when there are no fixes', () => {
    expect(() => parseIgc('hello world', 'x.txt')).toThrow(/no B/);
  });

  it('parseExtNumber handles signed and padded values', () => {
    expect(parseExtNumber('-08')).toBe(-8);
    expect(parseExtNumber('004')).toBe(4);
    expect(parseExtNumber('-000.1')).toBe(-0.1);
    expect(parseExtNumber('   ')).toBeNull();
    expect(parseExtNumber(undefined)).toBeNull();
  });
});
