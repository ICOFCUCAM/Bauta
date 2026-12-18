import type { Kind, Value } from './parquet.js';

/**
 * PostgreSQL values for warehouses (gap batch 9, theme 8F): which column type each PostgreSQL type
 * becomes, and its text form (as pgoutput and ::text send it, with TimeZone UTC, DateStyle ISO and
 * bytea_output hex) as a typed value. A value the warehouse can't hold (infinity, NaN for an exact
 * number, a date outside the range) becomes null rather than stopping the pipeline.
 */

export const OID = {
  bool: 16,
  bytea: 17,
  int8: 20,
  int2: 21,
  int4: 23,
  text: 25,
  oid: 26,
  json: 114,
  float4: 700,
  float8: 701,
  date: 1082,
  time: 1083,
  timestamp: 1114,
  timestamptz: 1184,
  numeric: 1700,
  uuid: 2950,
  jsonb: 3802,
};

/** The warehouse kind of a PostgreSQL column. */
export function kindOf(typeOid: number, typmod: number): Kind {
  switch (typeOid) {
    case OID.bool:
      return { t: 'boolean' };
    case OID.int2:
    case OID.int4:
      return { t: 'int' };
    case OID.int8:
    case OID.oid:
      return { t: 'long' };
    case OID.float4:
      return { t: 'float' };
    case OID.float8:
      return { t: 'double' };
    case OID.numeric: {
      if (typmod < 4) return { t: 'string' };
      const m = typmod - 4;
      const p = (m >> 16) & 0xffff;
      const s = ((m & 0x7ff) ^ 1024) - 1024;
      return p >= 1 && p <= 38 && s >= 0 && s <= p ? { t: 'decimal', p, s } : { t: 'string' };
    }
    case OID.date:
      return { t: 'date' };
    case OID.time:
      return { t: 'time' };
    case OID.timestamp:
      return { t: 'timestamp' };
    case OID.timestamptz:
      return { t: 'timestamptz' };
    case OID.uuid:
      return { t: 'uuid' };
    case OID.bytea:
      return { t: 'binary' };
    default:
      return { t: 'string' };
  }
}

/** Iceberg's name for a kind. */
export function icebergType(k: Kind): string {
  return k.t === 'decimal' ? `decimal(${k.p}, ${k.s})` : k.t;
}

/** A kind from an Iceberg primitive type name; null for nested or unknown types. */
export function kindFromIceberg(t: unknown): Kind | null {
  if (typeof t !== 'string') return null;
  const d = /^decimal\((\d+),\s*(\d+)\)$/.exec(t);
  if (d) return { t: 'decimal', p: Number(d[1]), s: Number(d[2]) };
  if (
    [
      'boolean',
      'int',
      'long',
      'float',
      'double',
      'date',
      'time',
      'timestamp',
      'timestamptz',
      'string',
      'binary',
      'uuid',
    ].includes(t)
  )
    return { t } as Kind;
  return null;
}

/** Whether a column of kind `from` can be widened to `to` without rewriting data (Iceberg's promotions). */
export function canPromote(from: Kind, to: Kind) {
  if (from.t === to.t && from.t !== 'decimal') return true;
  if (from.t === 'int' && to.t === 'long') return true;
  if (from.t === 'float' && to.t === 'double') return true;
  if (from.t === 'decimal' && to.t === 'decimal') return from.s === to.s && to.p >= from.p;
  return false;
}

// ---------------------------------------------------------------------------- dates and times

/** Days since 1970-01-01 of a proleptic Gregorian date (astronomical years: 1 BC is 0). */
export function daysFromCivil(y: number, m: number, d: number) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** The date of a day number, as [year, month, day]. */
export function civilFromDays(z: number): [number, number, number] {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

const DATE_RE = /^(\d{4,})-(\d{2})-(\d{2})( BC)?$/;
const TS_RE =
  /^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?)?( BC)?$/;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;

const MICROS_PER_DAY = 86_400_000_000n;

function fraction(f: string | undefined) {
  return BigInt((f ?? '').padEnd(6, '0'));
}

export function parseDate(s: string): number | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = m[4] ? 1 - Number(m[1]) : Number(m[1]);
  return daysFromCivil(y, Number(m[2]), Number(m[3]));
}

/** Microseconds since 1970-01-01 00:00 UTC (a value without a zone is read as UTC). */
export function parseTimestamp(s: string): bigint | null {
  const m = TS_RE.exec(s);
  if (!m) return null;
  const y = m[12] ? 1 - Number(m[1]) : Number(m[1]);
  const days = BigInt(daysFromCivil(y, Number(m[2]), Number(m[3])));
  const secs = BigInt(Number(m[4]) * 3600 + Number(m[5]) * 60 + Number(m[6]));
  let offset = 0n;
  if (m[8]) {
    offset = BigInt(Number(m[9]) * 3600 + Number(m[10] ?? 0) * 60 + Number(m[11] ?? 0));
    if (m[8] === '-') offset = -offset;
  }
  return days * MICROS_PER_DAY + (secs - offset) * 1_000_000n + fraction(m[7]);
}

export function parseTime(s: string): bigint | null {
  const m = TIME_RE.exec(s);
  if (!m) return null;
  const v = BigInt(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1_000_000n + fraction(m[4]);
  // PostgreSQL allows 24:00:00; warehouses stop at the last microsecond of the day.
  return v >= MICROS_PER_DAY ? MICROS_PER_DAY - 1n : v;
}

const pad = (n: number | bigint, w = 2) => String(n).padStart(w, '0');

export function formatDate(days: number): string | null {
  const [y, m, d] = civilFromDays(days);
  if (y < 1 || y > 9999) return null;
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

export function formatTime(us: bigint): string {
  const s = us / 1_000_000n;
  return `${pad(s / 3600n)}:${pad((s / 60n) % 60n)}:${pad(s % 60n)}.${pad(us % 1_000_000n, 6)}`;
}

/** `YYYY-MM-DD HH:MM:SS.ffffff` in UTC; null outside years 1 to 9999. */
export function formatTimestamp(us: bigint, sep = ' '): string | null {
  let days = us / MICROS_PER_DAY;
  let rest = us % MICROS_PER_DAY;
  if (rest < 0n) {
    rest += MICROS_PER_DAY;
    days -= 1n;
  }
  const date = formatDate(Number(days));
  return date && `${date}${sep}${formatTime(rest)}`;
}

// ---------------------------------------------------------------------------- values

/** The unscaled integer of a decimal's text at scale `s`; null for NaN or infinity. */
export function parseDecimal(text: string, s: number): bigint | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) return null;
  const frac = (m[3] ?? '').padEnd(s, '0').slice(0, s);
  const v = BigInt(m[2] + frac);
  return m[1] ? -v : v;
}

export function formatDecimal(v: bigint, s: number): string {
  const neg = v < 0n;
  const digits = (neg ? -v : v).toString().padStart(s + 1, '0');
  const out = s ? `${digits.slice(0, -s)}.${digits.slice(-s)}` : digits;
  return neg ? `-${out}` : out;
}

/** A typed value from PostgreSQL's text form. */
export function toValue(k: Kind, s: string | null | undefined): Value {
  if (s === null || s === undefined) return null;
  switch (k.t) {
    case 'boolean':
      return s === 't' || s === 'true';
    case 'int': {
      const n = Number(s);
      return Number.isInteger(n) ? n : null;
    }
    case 'long':
      return /^-?\d+$/.test(s) ? BigInt(s) : null;
    case 'float':
    case 'double':
      return Number(s);
    case 'decimal':
      return parseDecimal(s, k.s);
    case 'date':
      return parseDate(s);
    case 'time':
      return parseTime(s);
    case 'timestamp':
    case 'timestamptz':
      return parseTimestamp(s);
    case 'uuid': {
      const hex = s.replace(/-/g, '');
      return /^[0-9a-f]{32}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
    }
    case 'binary':
      return s.startsWith('\\x') ? Buffer.from(s.slice(2), 'hex') : Buffer.from(s, 'utf8');
    default:
      return s;
  }
}
