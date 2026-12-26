import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * Parquet files (gap batch 9, theme 8F), as the data files of Iceberg tables. Written from the
 * Apache Parquet format specification: one row group, one data page (v1) per column, PLAIN values,
 * RLE definition levels, GZIP pages, and the Thrift compact protocol for page headers and the footer.
 * Every column carries its Iceberg field id, which is how Iceberg readers find columns.
 *
 * The reader handles what the writer writes (and other PLAIN, uncompressed or GZIP files with flat
 * columns); it is for checks and tests, not a general reader.
 */

export type Kind =
  | { t: 'boolean' }
  | { t: 'int' }
  | { t: 'long' }
  | { t: 'float' }
  | { t: 'double' }
  | { t: 'decimal'; p: number; s: number }
  | { t: 'date' }
  | { t: 'time' }
  | { t: 'timestamp' }
  | { t: 'timestamptz' }
  | { t: 'string' }
  | { t: 'binary' }
  | { t: 'uuid' };

export interface ParquetColumn {
  name: string;
  fieldId: number;
  kind: Kind;
  required: boolean;
}

/**
 * Values by kind: boolean; number (int, float, double, date as days since 1970-01-01); bigint
 * (long, decimal unscaled, time and timestamps in microseconds); string; Buffer (binary, uuid).
 */
export type Value = boolean | number | bigint | string | Buffer | null;

// ---------------------------------------------------------------------------- Thrift compact protocol

type TV =
  | { i32: number }
  | { i64: number | bigint }
  | { bin: Buffer | string }
  | { bool: boolean }
  | { struct: TF[] }
  | { list: [number, TV[]] };
type TF = [number, TV | undefined];

const T = { TRUE: 1, FALSE: 2, I32: 5, I64: 6, BINARY: 8, LIST: 9, STRUCT: 12 };

class TOut {
  bytes: number[] = [];
  varint(v: bigint) {
    while (v >= 0x80n) {
      this.bytes.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.bytes.push(Number(v));
  }
  zigzag(v: number | bigint, bits: 32 | 64) {
    const b = BigInt(v);
    this.varint(BigInt.asUintN(bits, (b << 1n) ^ (b >> BigInt(bits - 1))));
  }
  raw(b: Buffer) {
    for (const x of b) this.bytes.push(x);
  }
  code(v: TV): number {
    if ('i32' in v) return T.I32;
    if ('i64' in v) return T.I64;
    if ('bin' in v) return T.BINARY;
    if ('bool' in v) return v.bool ? T.TRUE : T.FALSE;
    if ('struct' in v) return T.STRUCT;
    return T.LIST;
  }
  value(v: TV) {
    if ('i32' in v) this.zigzag(v.i32, 32);
    else if ('i64' in v) this.zigzag(v.i64, 64);
    else if ('bin' in v) {
      const b = Buffer.isBuffer(v.bin) ? v.bin : Buffer.from(v.bin, 'utf8');
      this.varint(BigInt(b.length));
      this.raw(b);
    } else if ('bool' in v) this.bytes.push(v.bool ? 1 : 2);
    else if ('struct' in v) this.struct(v.struct);
    else {
      const [type, items] = v.list;
      if (items.length < 15) this.bytes.push((items.length << 4) | type);
      else {
        this.bytes.push(0xf0 | type);
        this.varint(BigInt(items.length));
      }
      for (const x of items) this.value(x);
    }
  }
  struct(fields: TF[]) {
    let last = 0;
    for (const [id, v] of fields) {
      if (v === undefined) continue;
      const type = this.code(v);
      const delta = id - last;
      if (delta > 0 && delta <= 15) this.bytes.push((delta << 4) | type);
      else {
        this.bytes.push(type);
        this.zigzag(id, 32);
      }
      if (!('bool' in v)) this.value(v);
      last = id;
    }
    this.bytes.push(0);
  }
}

function thrift(fields: TF[]) {
  const o = new TOut();
  o.struct(fields);
  return Buffer.from(o.bytes);
}

type TStruct = Map<number, unknown>;

class TIn {
  constructor(
    private b: Buffer,
    public off = 0,
  ) {}
  varint(): bigint {
    let shift = 0n;
    let v = 0n;
    for (;;) {
      const x = this.b[this.off++];
      if (x === undefined) throw new Error('Truncated Thrift data');
      v |= BigInt(x & 0x7f) << shift;
      if (!(x & 0x80)) return v;
      shift += 7n;
    }
  }
  zigzag() {
    const v = this.varint();
    return (v >> 1n) ^ -(v & 1n);
  }
  value(type: number): unknown {
    switch (type) {
      case T.TRUE:
        return true;
      case T.FALSE:
        return false;
      case 3:
        return this.b[this.off++];
      case 4:
      case T.I32:
        return Number(this.zigzag());
      case T.I64:
        return this.zigzag();
      case 7: {
        const d = this.b.readDoubleLE(this.off);
        this.off += 8;
        return d;
      }
      case T.BINARY: {
        const n = Number(this.varint());
        const s = this.b.subarray(this.off, this.off + n);
        this.off += n;
        return s;
      }
      case T.LIST:
      case 10: {
        const h = this.b[this.off++];
        let n = h >> 4;
        const et = h & 0x0f;
        if (n === 15) n = Number(this.varint());
        const out: unknown[] = [];
        for (let k = 0; k < n; k++)
          out.push(et === T.TRUE || et === T.FALSE ? this.b[this.off++] === 1 : this.value(et));
        return out;
      }
      case T.STRUCT:
        return this.struct();
      default:
        throw new Error(`Unsupported Thrift type ${type}`);
    }
  }
  struct(): TStruct {
    const out: TStruct = new Map();
    let last = 0;
    for (;;) {
      const h = this.b[this.off++];
      if (h === 0) return out;
      const type = h & 0x0f;
      const delta = h >> 4;
      const id = delta ? last + delta : Number(this.zigzag());
      out.set(id, this.value(type));
      last = id;
    }
  }
}

// ---------------------------------------------------------------------------- physical layout

const PT = { BOOLEAN: 0, INT32: 1, INT64: 2, FLOAT: 4, DOUBLE: 5, BYTE_ARRAY: 6, FIXED: 7 };
const CODEC_GZIP = 2;
const ENC_PLAIN = 0;
const ENC_RLE = 3;

/** Bytes a decimal of this precision needs as a two's complement integer. */
export function decimalBytes(p: number) {
  return Math.ceil((p * Math.log2(10) + 1) / 8);
}

function physical(k: Kind): { type: number; length?: number } {
  switch (k.t) {
    case 'boolean':
      return { type: PT.BOOLEAN };
    case 'int':
    case 'date':
      return { type: PT.INT32 };
    case 'long':
    case 'time':
    case 'timestamp':
    case 'timestamptz':
      return { type: PT.INT64 };
    case 'float':
      return { type: PT.FLOAT };
    case 'double':
      return { type: PT.DOUBLE };
    case 'decimal':
      return k.p <= 9
        ? { type: PT.INT32 }
        : k.p <= 18
          ? { type: PT.INT64 }
          : { type: PT.FIXED, length: decimalBytes(k.p) };
    case 'uuid':
      return { type: PT.FIXED, length: 16 };
    default:
      return { type: PT.BYTE_ARRAY };
  }
}

const micros: TV = { struct: [[2, { struct: [] }]] };

/** The schema element of a column: physical type, annotations and field id. */
function element(c: ParquetColumn): TF[] {
  const p = physical(c.kind);
  let converted: number | undefined;
  let logical: TV | undefined;
  let scale: number | undefined;
  let precision: number | undefined;
  switch (c.kind.t) {
    case 'string':
      converted = 0;
      logical = { struct: [[1, { struct: [] }]] };
      break;
    case 'date':
      converted = 6;
      logical = { struct: [[6, { struct: [] }]] };
      break;
    case 'time':
      logical = {
        struct: [
          [
            7,
            {
              struct: [
                [1, { bool: false }],
                [2, micros],
              ],
            },
          ],
        ],
      };
      break;
    case 'timestamp':
      logical = {
        struct: [
          [
            8,
            {
              struct: [
                [1, { bool: false }],
                [2, micros],
              ],
            },
          ],
        ],
      };
      break;
    case 'timestamptz':
      converted = 10;
      logical = {
        struct: [
          [
            8,
            {
              struct: [
                [1, { bool: true }],
                [2, micros],
              ],
            },
          ],
        ],
      };
      break;
    case 'decimal':
      converted = 5;
      scale = c.kind.s;
      precision = c.kind.p;
      logical = {
        struct: [
          [
            5,
            {
              struct: [
                [1, { i32: c.kind.s }],
                [2, { i32: c.kind.p }],
              ],
            },
          ],
        ],
      };
      break;
    case 'uuid':
      logical = { struct: [[14, { struct: [] }]] };
      break;
  }
  return [
    [1, { i32: p.type }],
    [2, p.length !== undefined ? { i32: p.length } : undefined],
    [3, { i32: c.required ? 0 : 1 }],
    [4, { bin: c.name }],
    [6, converted !== undefined ? { i32: converted } : undefined],
    [7, scale !== undefined ? { i32: scale } : undefined],
    [8, precision !== undefined ? { i32: precision } : undefined],
    [9, { i32: c.fieldId }],
    [10, logical],
  ];
}

/** Two's complement big-endian bytes of `v`, `n` bytes long. */
function twos(v: bigint, n: number) {
  const b = Buffer.alloc(n);
  let x = BigInt.asUintN(n * 8, v);
  for (let i = n - 1; i >= 0; i--) {
    b[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return b;
}
function fromTwos(b: Buffer) {
  let x = 0n;
  for (const v of b) x = (x << 8n) | BigInt(v);
  return BigInt.asIntN(b.length * 8, x);
}

function plain(k: Kind, values: Value[]): Buffer {
  const p = physical(k);
  switch (p.type) {
    case PT.BOOLEAN: {
      const b = Buffer.alloc(Math.ceil(values.length / 8));
      values.forEach((v, i) => {
        if (v) b[i >> 3] |= 1 << (i & 7);
      });
      return b;
    }
    case PT.INT32: {
      const b = Buffer.alloc(values.length * 4);
      values.forEach((v, i) => b.writeInt32LE(Number(v), i * 4));
      return b;
    }
    case PT.INT64: {
      const b = Buffer.alloc(values.length * 8);
      values.forEach((v, i) => b.writeBigInt64LE(BigInt(v as bigint), i * 8));
      return b;
    }
    case PT.FLOAT: {
      const b = Buffer.alloc(values.length * 4);
      values.forEach((v, i) => b.writeFloatLE(Number(v), i * 4));
      return b;
    }
    case PT.DOUBLE: {
      const b = Buffer.alloc(values.length * 8);
      values.forEach((v, i) => b.writeDoubleLE(Number(v), i * 8));
      return b;
    }
    case PT.FIXED:
      return Buffer.concat(values.map((v) => (k.t === 'decimal' ? twos(v as bigint, p.length!) : (v as Buffer))));
    default: {
      const parts: Buffer[] = [];
      for (const v of values) {
        const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
        const len = Buffer.alloc(4);
        len.writeUInt32LE(b.length);
        parts.push(len, b);
      }
      return Buffer.concat(parts);
    }
  }
}

/** Definition levels (bit width 1) in the RLE / bit-packed hybrid, as RLE runs, length-prefixed. */
function levels(defined: boolean[]): Buffer {
  const o = new TOut();
  for (let i = 0; i < defined.length;) {
    let j = i;
    while (j < defined.length && defined[j] === defined[i]) j++;
    o.varint(BigInt(j - i) << 1n);
    o.bytes.push(defined[i] ? 1 : 0);
    i = j;
  }
  const body = Buffer.from(o.bytes);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

export interface ParquetResult {
  file: Buffer;
  rows: number;
  /** Per field id: bytes on disk, values (nulls included) and nulls, as Iceberg manifests record them. */
  columnSizes: Map<number, number>;
  valueCounts: Map<number, number>;
  nullCounts: Map<number, number>;
}

/** A Parquet file of `rows` (each an array in column order). */
export function writeParquet(columns: ParquetColumn[], rows: Value[][]): ParquetResult {
  const parts: Buffer[] = [Buffer.from('PAR1')];
  let off = 4;
  const chunks: TV[] = [];
  const columnSizes = new Map<number, number>();
  const valueCounts = new Map<number, number>();
  const nullCounts = new Map<number, number>();
  let total = 0;
  columns.forEach((c, ci) => {
    const all = rows.map((r) => r[ci] ?? null);
    const present = all.filter((v) => v !== null);
    if (c.required && present.length !== all.length) throw new Error(`${c.name} is required but a row has no value`);
    const raw = Buffer.concat([
      c.required ? Buffer.alloc(0) : levels(all.map((v) => v !== null)),
      plain(c.kind, present),
    ]);
    const page = gzipSync(raw);
    const header = thrift([
      [1, { i32: 0 }],
      [2, { i32: raw.length }],
      [3, { i32: page.length }],
      [
        5,
        {
          struct: [
            [1, { i32: all.length }],
            [2, { i32: ENC_PLAIN }],
            [3, { i32: ENC_RLE }],
            [4, { i32: ENC_RLE }],
          ],
        },
      ],
    ]);
    const start = off;
    parts.push(header, page);
    off += header.length + page.length;
    const p = physical(c.kind);
    chunks.push({
      struct: [
        [2, { i64: start }],
        [
          3,
          {
            struct: [
              [1, { i32: p.type }],
              [2, { list: [T.I32, [{ i32: ENC_PLAIN }, { i32: ENC_RLE }]] }],
              [3, { list: [T.BINARY, [{ bin: c.name }]] }],
              [4, { i32: CODEC_GZIP }],
              [5, { i64: all.length }],
              [6, { i64: header.length + raw.length }],
              [7, { i64: header.length + page.length }],
              [9, { i64: start }],
              [12, { struct: [[3, { i64: all.length - present.length }]] }],
            ],
          },
        ],
      ],
    });
    total += header.length + raw.length;
    columnSizes.set(c.fieldId, header.length + page.length);
    valueCounts.set(c.fieldId, all.length);
    nullCounts.set(c.fieldId, all.length - present.length);
  });
  const footer = thrift([
    [1, { i32: 1 }],
    [
      2,
      {
        list: [
          T.STRUCT,
          [
            {
              struct: [
                [4, { bin: 'table' }],
                [5, { i32: columns.length }],
              ],
            },
            ...columns.map((c): TV => ({ struct: element(c) })),
          ],
        ],
      },
    ],
    [3, { i64: rows.length }],
    [
      4,
      {
        list: [
          T.STRUCT,
          [
            {
              struct: [
                [1, { list: [T.STRUCT, chunks] }],
                [2, { i64: total }],
                [3, { i64: rows.length }],
              ],
            },
          ],
        ],
      },
    ],
    [6, { bin: 'BautaBase pipelines' }],
  ]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(footer.length);
  parts.push(footer, len, Buffer.from('PAR1'));
  return { file: Buffer.concat(parts), rows: rows.length, columnSizes, valueCounts, nullCounts };
}

// ---------------------------------------------------------------------------- reading (checks and tests)

export interface ReadColumn {
  name: string;
  fieldId: number | null;
  physical: number;
  required: boolean;
  logical: string | null;
}

/** The columns and rows of a flat Parquet file with PLAIN pages (uncompressed or GZIP). */
export function readParquet(file: Buffer): { columns: ReadColumn[]; rows: Record<string, unknown>[] } {
  if (file.subarray(0, 4).toString() !== 'PAR1' || file.subarray(-4).toString() !== 'PAR1')
    throw new Error('Not a Parquet file');
  const flen = file.readUInt32LE(file.length - 8);
  const meta = new TIn(file.subarray(file.length - 8 - flen, file.length - 8)).struct();
  const schema = (meta.get(2) as TStruct[]).slice(1);
  const LOGICAL: Record<number, string> = {
    1: 'string',
    5: 'decimal',
    6: 'date',
    7: 'time',
    8: 'timestamp',
    14: 'uuid',
  };
  const columns: ReadColumn[] = schema.map((e) => {
    const l = e.get(10) as TStruct | undefined;
    const lk = l ? [...l.keys()][0] : undefined;
    let logical = lk !== undefined ? (LOGICAL[lk] ?? String(lk)) : null;
    if (lk === 8 && ((l!.get(8) as TStruct).get(1) as boolean)) logical = 'timestamptz';
    return {
      name: (e.get(4) as Buffer).toString(),
      fieldId: (e.get(9) as number | undefined) ?? null,
      physical: e.get(1) as number,
      required: e.get(3) === 0,
      logical,
    };
  });
  const lengths = schema.map((e) => e.get(2) as number | undefined);
  const nrows = Number(meta.get(3));
  const rows: Record<string, unknown>[] = Array.from({ length: nrows }, () => ({}));
  let base = 0;
  for (const rg of meta.get(4) as TStruct[]) {
    const rgRows = Number(rg.get(3));
    (rg.get(1) as TStruct[]).forEach((cc, ci) => {
      const md = cc.get(3) as TStruct;
      const codec = md.get(4) as number;
      let pos = Number(md.get(9));
      const end = pos + Number(md.get(7));
      let row = base;
      while (pos < end) {
        const r = new TIn(file, pos);
        const ph = r.struct();
        pos = r.off;
        const size = ph.get(3) as number;
        let data: Buffer = file.subarray(pos, pos + size);
        pos += size;
        if (ph.get(1) !== 0) continue; // only data pages (v1)
        if (codec === CODEC_GZIP) data = gunzipSync(data);
        else if (codec !== 0) throw new Error(`Unsupported Parquet codec ${codec}`);
        const dh = ph.get(5) as TStruct;
        const n = dh.get(1) as number;
        let p = 0;
        let defined: boolean[] = Array(n).fill(true);
        if (!columns[ci].required) {
          const l = data.readUInt32LE(0);
          defined = rle(data.subarray(4, 4 + l), n);
          p = 4 + l;
        }
        const values = unplain(columns[ci].physical, lengths[ci], data.subarray(p), defined.filter(Boolean).length);
        let vi = 0;
        for (let k = 0; k < n; k++) rows[row++][columns[ci].name] = defined[k] ? values[vi++] : null;
      }
    });
    base += rgRows;
  }
  return { columns, rows };
}

function rle(b: Buffer, n: number): boolean[] {
  const out: boolean[] = [];
  const r = new TIn(b);
  while (out.length < n && r.off < b.length) {
    const h = Number(r.varint());
    if (h & 1) {
      const groups = h >> 1;
      for (let g = 0; g < groups; g++) {
        const byte = b[r.off++];
        for (let k = 0; k < 8; k++) out.push(((byte >> k) & 1) === 1);
      }
    } else {
      const v = b[r.off++] === 1;
      for (let k = 0; k < h >> 1; k++) out.push(v);
    }
  }
  return out.slice(0, n);
}

function unplain(type: number, length: number | undefined, b: Buffer, n: number): unknown[] {
  const out: unknown[] = [];
  let p = 0;
  for (let k = 0; k < n; k++)
    switch (type) {
      case PT.BOOLEAN:
        out.push(((b[k >> 3] >> (k & 7)) & 1) === 1);
        break;
      case PT.INT32:
        out.push(b.readInt32LE(p));
        p += 4;
        break;
      case PT.INT64:
        out.push(b.readBigInt64LE(p));
        p += 8;
        break;
      case PT.FLOAT:
        out.push(b.readFloatLE(p));
        p += 4;
        break;
      case PT.DOUBLE:
        out.push(b.readDoubleLE(p));
        p += 8;
        break;
      case PT.FIXED:
        out.push(Buffer.from(b.subarray(p, p + length!)));
        p += length!;
        break;
      default: {
        const l = b.readUInt32LE(p);
        out.push(Buffer.from(b.subarray(p + 4, p + 4 + l)));
        p += 4 + l;
      }
    }
  return out;
}

export { fromTwos };
