import type { IgcExtensionDef, IgcFile, IgcFix, IgcHeader, IgcKRecord } from '../types';

const DAY_S = 86_400;
/**
 * A pressure altitude of exactly 0 next to a GNSS altitude further than this
 * from sea level is the "not recorded" filler (e.g. while the baro warms up),
 * not a reading: even extreme weather keeps the 1013.25 hPa level within a few
 * hundred metres of sea level.
 */
const ZERO_PA_MAX_GNSS_M = 500;

/**
 * Parse an IGC flight log (FAI IGC spec, Appendix A).
 *
 * Tolerant by design: malformed lines are skipped and reported in `warnings`
 * rather than throwing, because real-world loggers emit plenty of oddities.
 * Throws only when the input contains no B records at all.
 */
export function parseIgc(text: string, fileName = 'flight.igc'): IgcFile {
  const warnings: string[] = [];
  const header: IgcHeader = { date: null, raw: {} };
  let loggerId = '';
  let iExtensions: IgcExtensionDef[] = [];
  let jExtensions: IgcExtensionDef[] = [];
  const fixes: IgcFix[] = [];
  const kRecords: IgcKRecord[] = [];

  // Midnight rollover, shared by B and K records: IGC times are HHMMSS UTC with
  // no date. Each record goes on whichever day (the latest record's, the one
  // before or the one after) puts it closest to the latest record so far, so a
  // record a few seconds out of order stays put even across 00:00:00, and only
  // a record that is later than everything before it advances the clock.
  let latestSeconds: number | null = null; // seconds since 00:00 UTC of the header date
  const toTime = (secondsOfDay: number): number => {
    let s = secondsOfDay;
    if (latestSeconds !== null) {
      const day = Math.floor(latestSeconds / DAY_S);
      let best = Infinity;
      // Later day first, so an exact 12 h tie counts as forward.
      for (let d = day + 1; d >= day - 1; d--) {
        const c = d * DAY_S + secondsOfDay;
        if (Math.abs(c - latestSeconds) < Math.abs(best - latestSeconds)) best = c;
      }
      s = best;
    }
    if (latestSeconds === null || s > latestSeconds) latestSeconds = s;
    return (header.date ?? 0) + s * 1000;
  };

  const lines = text.split(/\r\n|\r|\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.replace(/\s+$/, '');
    if (line.length === 0) continue;
    const type = line[0];
    try {
      switch (type) {
        case 'A':
          loggerId = line.slice(1).trim();
          break;
        case 'H':
          parseHeaderLine(line, header, warnings);
          break;
        case 'I':
          iExtensions = parseExtensionDefs(line, 'I', warnings);
          break;
        case 'J':
          jExtensions = parseExtensionDefs(line, 'J', warnings);
          break;
        case 'B': {
          const fix = parseB(line, iExtensions, toTime);
          if (fix) fixes.push(fix);
          else warnings.push(`Line ${n + 1}: malformed B record skipped`);
          break;
        }
        case 'K': {
          const k = parseK(line, jExtensions, toTime);
          if (k) kRecords.push(k);
          else warnings.push(`Line ${n + 1}: malformed K record skipped`);
          break;
        }
        default:
          // C (task), D, E (event), F (satellites), G (security), L (comments)
          // and manufacturer-specific records are ignored.
          break;
      }
    } catch (err) {
      warnings.push(`Line ${n + 1}: ${(err as Error).message}`);
    }
  }

  if (fixes.length === 0) {
    throw new Error(`${fileName}: no B (fix) records found — is this an IGC file?`);
  }
  if (header.date === null) {
    warnings.push('No HFDTE date header; times are relative to 1970-01-01 UTC');
  }
  dropUnrecordedAltitudes(fixes, header);

  return { fileName, loggerId, header, iExtensions, jExtensions, fixes, kRecords, warnings };
}

// ---------------------------------------------------------------------------

function parseHeaderLine(line: string, header: IgcHeader, warnings: string[]): void {
  // H + source (F/O/P) + 3-letter subtype + rest. e.g. "HFDTE031226",
  // "HFDTEDATE:031226,01", "HFPLTPILOTINCHARGE:Jesse".
  if (line.length < 5) return;
  const subtype = line.slice(2, 5).toUpperCase();
  const rest = line.slice(5);
  const colon = rest.indexOf(':');
  const value = (colon >= 0 ? rest.slice(colon + 1) : rest).trim();
  header.raw[subtype] = value;

  switch (subtype) {
    case 'DTE': {
      const m = /(\d{2})(\d{2})(\d{2})/.exec(value);
      if (!m) {
        warnings.push(`Unparseable date header: ${line}`);
        break;
      }
      const day = Number(m[1]);
      const month = Number(m[2]);
      const yy = Number(m[3]);
      // IGC uses 2-digit years; the format post-dates 1980.
      const year = yy < 80 ? 2000 + yy : 1900 + yy;
      header.date = Date.UTC(year, month - 1, day);
      break;
    }
    case 'PLT':
      header.pilot = value || undefined;
      break;
    case 'GTY':
      header.gliderType = value || undefined;
      break;
    case 'GID':
      header.gliderId = value || undefined;
      break;
    case 'RFW':
      header.firmware = value || undefined;
      break;
    case 'RHW':
      header.hardware = value || undefined;
      break;
    case 'FTY':
      header.loggerType = value || undefined;
      break;
    case 'GPS':
      header.gpsType = value || undefined;
      break;
    case 'PRS':
      header.pressureSensor = value || undefined;
      break;
    case 'TZN':
    case 'TZO': {
      const tz = Number.parseFloat(value);
      if (Number.isFinite(tz)) header.timezoneOffsetHours = tz;
      break;
    }
    default:
      break;
  }
}

/** Parse "I063638FXA3941GSP..." → [{code:'FXA', start:36, end:38}, ...]. */
export function parseExtensionDefs(line: string, kind: 'I' | 'J', warnings: string[]): IgcExtensionDef[] {
  const count = Number.parseInt(line.slice(1, 3), 10);
  if (!Number.isFinite(count)) {
    warnings.push(`Malformed ${kind} record: ${line}`);
    return [];
  }
  const defs: IgcExtensionDef[] = [];
  for (let i = 0; i < count; i++) {
    const chunk = line.slice(3 + i * 7, 10 + i * 7);
    if (chunk.length < 7) {
      warnings.push(`${kind} record declares ${count} extensions but only ${i} present`);
      break;
    }
    const start = Number.parseInt(chunk.slice(0, 2), 10);
    const end = Number.parseInt(chunk.slice(2, 4), 10);
    const code = chunk.slice(4, 7).toUpperCase();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      warnings.push(`${kind} record has invalid byte range for ${code}`);
      continue;
    }
    defs.push({ code, start, end });
  }
  return defs;
}

function parseTimeOfDay(line: string): number | null {
  const hh = Number(line.slice(1, 3));
  const mm = Number(line.slice(3, 5));
  const ss = Number(line.slice(5, 7));
  if (![hh, mm, ss].every(Number.isInteger) || hh > 23 || mm > 59 || ss > 59) return null;
  return hh * 3600 + mm * 60 + ss;
}

function readExtensions(line: string, defs: IgcExtensionDef[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of defs) {
    if (line.length >= d.end) out[d.code] = line.slice(d.start - 1, d.end);
  }
  return out;
}

/** Signed integer field that may use a leading '-' in place of a zero (e.g. "-0012"). */
function parseSignedInt(s: string): number | null {
  const t = s.trim();
  if (!/^-?\d+$/.test(t)) return null;
  return Number.parseInt(t, 10);
}

function parseB(
  line: string,
  iExt: IgcExtensionDef[],
  toTime: (secondsOfDay: number) => number,
): IgcFix | null {
  // B HHMMSS DDMMmmmN DDDMMmmmE V PPPPP GGGGG [extensions]
  // 1 2-7    8-15     16-24     25 26-30 31-35
  if (line.length < 35) return null;
  const tod = parseTimeOfDay(line);
  if (tod === null) return null;

  const latDeg = Number(line.slice(7, 9));
  const latMinThousandths = Number(line.slice(9, 14));
  const latHem = line[14];
  const lonDeg = Number(line.slice(15, 18));
  const lonMinThousandths = Number(line.slice(18, 23));
  const lonHem = line[23];
  if (
    !Number.isFinite(latDeg) ||
    !Number.isFinite(latMinThousandths) ||
    !Number.isFinite(lonDeg) ||
    !Number.isFinite(lonMinThousandths) ||
    (latHem !== 'N' && latHem !== 'S') ||
    (lonHem !== 'E' && lonHem !== 'W')
  ) {
    return null;
  }
  let lat = latDeg + latMinThousandths / 60000;
  let lon = lonDeg + lonMinThousandths / 60000;
  if (latHem === 'S') lat = -lat;
  if (lonHem === 'W') lon = -lon;

  // 'A' = 3D fix; 'V' = 2D fix or no fix, which by the spec carries no GNSS altitude.
  const valid = line[24] === 'A';
  const pAlt = parseSignedInt(line.slice(25, 30));
  const gAlt = parseSignedInt(line.slice(30, 35));

  return {
    time: toTime(tod),
    lat,
    lon,
    valid,
    // 00000 is the IGC filler for "not recorded". A single zero is only taken
    // as missing when the GNSS field contradicts it (also zero, or far from sea
    // level); a whole file of zeros is handled in dropUnrecordedAltitudes.
    pressureAltitude:
      pAlt === null || (pAlt === 0 && gAlt !== null && (gAlt === 0 || Math.abs(gAlt) > ZERO_PA_MAX_GNSS_M))
        ? null
        : pAlt,
    gnssAltitude: valid ? gAlt : null,
    extensions: readExtensions(line, iExt),
  };
}

/**
 * IGC spec A3.2: a logger without a pressure sensor (or GNSS altitude) writes
 * 00000 in that field and may declare it NIL in HFALP (HFALG). A field that is
 * 0 on every fix was never recorded, so it becomes null throughout and the
 * sounding falls back to the other altitude source instead of putting the whole
 * flight at 1013.25 hPa.
 */
function dropUnrecordedAltitudes(fixes: IgcFix[], header: IgcHeader): void {
  const unrecorded = (declared: string | undefined, values: (number | null)[]): boolean =>
    /\bNIL\b/i.test(declared ?? '') || (values.some((v) => v !== null) && values.every((v) => v === null || v === 0));
  if (unrecorded(header.raw.ALP, fixes.map((f) => f.pressureAltitude))) {
    for (const f of fixes) f.pressureAltitude = null;
  }
  if (unrecorded(header.raw.ALG, fixes.map((f) => f.gnssAltitude))) {
    for (const f of fixes) f.gnssAltitude = null;
  }
}

function parseK(
  line: string,
  jExt: IgcExtensionDef[],
  toTime: (secondsOfDay: number) => number,
): IgcKRecord | null {
  if (line.length < 7) return null;
  const tod = parseTimeOfDay(line);
  if (tod === null) return null;
  return { time: toTime(tod), extensions: readExtensions(line, jExt) };
}

/**
 * Parse a numeric extension value. Handles zero-padded integers ("013"),
 * signed values where '-' replaces the leading zero ("-08", "-000.1"),
 * and embedded decimal points ("0004.4"). Returns null for blank/garbage.
 */
export function parseExtNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  if (!/^[-+]?\d*\.?\d+$/.test(t)) return null;
  const v = Number.parseFloat(t);
  return Number.isFinite(v) ? v : null;
}
