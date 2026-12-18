import { randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Avro object container files (gap batch 9, theme 8F), as Iceberg uses them for manifests and
 * manifest lists. Written from the Avro 1.11 specification: the binary encoding of every primitive
 * and complex type, named types, and the container format with the null and deflate codecs.
 * Longs are read as BigInt (snapshot ids use all 64 bits); either a number or a BigInt is written.
 */

export type AvroSchema =
  | string
  | AvroSchema[]
  | {
      type: string;
      name?: string;
      fields?: { name: string; type: AvroSchema; default?: unknown; [k: string]: unknown }[];
      items?: AvroSchema;
      values?: AvroSchema;
      symbols?: string[];
      size?: number;
      [k: string]: unknown;
    };

type Named = Map<string, AvroSchema>;

// ---------------------------------------------------------------------------- encoding

class Out {
  private parts: Buffer[] = [];
  private buf = Buffer.alloc(4096);
  private n = 0;
  private room(k: number) {
    if (this.n + k <= this.buf.length) return;
    this.parts.push(this.buf.subarray(0, this.n));
    this.buf = Buffer.alloc(Math.max(4096, k));
    this.n = 0;
  }
  byte(b: number) {
    this.room(1);
    this.buf[this.n++] = b;
  }
  bytes(b: Buffer) {
    this.room(b.length);
    b.copy(this.buf, this.n);
    this.n += b.length;
  }
  long(v: number | bigint) {
    let z = BigInt.asUintN(64, (BigInt(v) << 1n) ^ (BigInt(v) >> 63n));
    while (z >= 0x80n) {
      this.byte(Number(z & 0x7fn) | 0x80);
      z >>= 7n;
    }
    this.byte(Number(z));
  }
  done() {
    return Buffer.concat([...this.parts, this.buf.subarray(0, this.n)]);
  }
}

function resolve(s: AvroSchema, named: Named): AvroSchema {
  if (typeof s === 'string') {
    const n = named.get(s);
    if (n) return n;
  }
  return s;
}

function register(s: AvroSchema, named: Named) {
  if (Array.isArray(s)) return s.forEach((x) => register(x, named));
  if (typeof s !== 'object') return;
  if (s.name && ['record', 'enum', 'fixed'].includes(s.type)) named.set(s.name, s);
  for (const f of s.fields ?? []) register(f.type, named);
  if (s.items) register(s.items, named);
  if (s.values) register(s.values, named);
}

function typeName(s: AvroSchema): string {
  if (typeof s === 'string') return s;
  if (Array.isArray(s)) return 'union';
  return s.type;
}

/** Which branch of a union a value belongs to. */
function branch(u: AvroSchema[], v: unknown, named: Named): number {
  if (v === null || v === undefined) {
    const i = u.findIndex((x) => typeName(x) === 'null');
    if (i < 0) throw new Error('A null for a union without null');
    return i;
  }
  const i = u.findIndex((x) => typeName(resolve(x, named)) !== 'null');
  return i;
}

function encode(s: AvroSchema, v: unknown, o: Out, named: Named): void {
  s = resolve(s, named);
  if (Array.isArray(s)) {
    const i = branch(s, v, named);
    o.long(i);
    return encode(s[i], v, o, named);
  }
  const t = typeName(s);
  switch (t) {
    case 'null':
      return;
    case 'boolean':
      return o.byte(v ? 1 : 0);
    case 'int':
    case 'long':
      return o.long(v as number | bigint);
    case 'float': {
      const b = Buffer.alloc(4);
      b.writeFloatLE(Number(v));
      return o.bytes(b);
    }
    case 'double': {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(Number(v));
      return o.bytes(b);
    }
    case 'bytes':
    case 'string': {
      const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
      o.long(b.length);
      return o.bytes(b);
    }
    case 'fixed':
      return o.bytes(v as Buffer);
    case 'enum':
      return o.long((s as { symbols: string[] }).symbols.indexOf(String(v)));
    case 'array': {
      const a = v as unknown[];
      if (a.length) {
        o.long(a.length);
        for (const x of a) encode((s as { items: AvroSchema }).items, x, o, named);
      }
      return o.long(0);
    }
    case 'map': {
      const e = Object.entries(v as Record<string, unknown>);
      if (e.length) {
        o.long(e.length);
        for (const [k, x] of e) {
          encode('string', k, o, named);
          encode((s as { values: AvroSchema }).values, x, o, named);
        }
      }
      return o.long(0);
    }
    case 'record':
      for (const f of (s as { fields: { name: string; type: AvroSchema }[] }).fields)
        encode(f.type, (v as Record<string, unknown>)[f.name] ?? null, o, named);
      return;
    default:
      throw new Error(`Unknown Avro type ${t}`);
  }
}

// ---------------------------------------------------------------------------- decoding

class In {
  off = 0;
  constructor(private b: Buffer) {}
  get done() {
    return this.off >= this.b.length;
  }
  byte() {
    if (this.off >= this.b.length) throw new Error('Truncated Avro data');
    return this.b[this.off++];
  }
  long(): bigint {
    let shift = 0n;
    let z = 0n;
    for (;;) {
      const b = this.byte();
      z |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7n;
      if (shift > 70n) throw new Error('Invalid Avro varint');
    }
    return (z >> 1n) ^ -(z & 1n);
  }
  int() {
    return Number(this.long());
  }
  take(n: number) {
    if (n < 0 || this.off + n > this.b.length) throw new Error('Truncated Avro data');
    const s = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return s;
  }
}

function decode(s: AvroSchema, i: In, named: Named): unknown {
  s = resolve(s, named);
  if (Array.isArray(s)) return decode(s[i.int()], i, named);
  const t = typeName(s);
  switch (t) {
    case 'null':
      return null;
    case 'boolean':
      return i.byte() !== 0;
    case 'int':
      return i.int();
    case 'long':
      return i.long();
    case 'float':
      return i.take(4).readFloatLE();
    case 'double':
      return i.take(8).readDoubleLE();
    case 'bytes':
      return Buffer.from(i.take(i.int()));
    case 'string':
      return i.take(i.int()).toString('utf8');
    case 'fixed':
      return Buffer.from(i.take((s as { size: number }).size));
    case 'enum':
      return (s as { symbols: string[] }).symbols[i.int()];
    case 'array': {
      const out: unknown[] = [];
      for (;;) {
        let n = i.long();
        if (n === 0n) return out;
        if (n < 0n) {
          n = -n;
          i.long(); // the block's size in bytes
        }
        for (let k = 0n; k < n; k++) out.push(decode((s as { items: AvroSchema }).items, i, named));
      }
    }
    case 'map': {
      const out: Record<string, unknown> = {};
      for (;;) {
        let n = i.long();
        if (n === 0n) return out;
        if (n < 0n) {
          n = -n;
          i.long();
        }
        for (let k = 0n; k < n; k++) {
          const key = decode('string', i, named) as string;
          out[key] = decode((s as { values: AvroSchema }).values, i, named);
        }
      }
    }
    case 'record': {
      const out: Record<string, unknown> = {};
      for (const f of (s as { fields: { name: string; type: AvroSchema }[] }).fields)
        out[f.name] = decode(f.type, i, named);
      return out;
    }
    default:
      throw new Error(`Unknown Avro type ${t}`);
  }
}

// ---------------------------------------------------------------------------- container files

const MAGIC = Buffer.from([0x4f, 0x62, 0x6a, 0x01]);
const META: AvroSchema = { type: 'map', values: 'bytes' };

/** An Avro container file holding `records`, deflate-compressed, with extra file metadata. */
export function writeAvro(schema: AvroSchema, records: unknown[], metadata: Record<string, string> = {}): Buffer {
  const named: Named = new Map();
  register(schema, named);
  const sync = randomBytes(16);
  const head = new Out();
  head.bytes(MAGIC);
  const meta: Record<string, Buffer> = {};
  for (const [k, v] of Object.entries(metadata)) meta[k] = Buffer.from(v, 'utf8');
  meta['avro.schema'] = Buffer.from(JSON.stringify(schema), 'utf8');
  meta['avro.codec'] = Buffer.from('deflate');
  encode(META, meta, head, named);
  head.bytes(sync);
  const parts = [head.done()];
  // Blocks of up to 1000 records each.
  for (let k = 0; k < records.length; k += 1000) {
    const chunk = records.slice(k, k + 1000);
    const body = new Out();
    for (const r of chunk) encode(schema, r, body, named);
    const data = deflateRawSync(body.done());
    const block = new Out();
    block.long(chunk.length);
    block.long(data.length);
    block.bytes(data);
    block.bytes(sync);
    parts.push(block.done());
  }
  return Buffer.concat(parts);
}

/** The records and file metadata of an Avro container file (null or deflate codec). */
export function readAvro(file: Buffer): { schema: AvroSchema; metadata: Record<string, string>; records: unknown[] } {
  if (file.length < 4 || !file.subarray(0, 4).equals(MAGIC)) throw new Error('Not an Avro container file');
  const i = new In(file);
  i.off = 4;
  const named: Named = new Map();
  const raw = decode(META, i, named) as Record<string, Buffer>;
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) metadata[k] = v.toString('utf8');
  const schema = JSON.parse(metadata['avro.schema'] ?? 'null') as AvroSchema;
  if (!schema) throw new Error('The Avro file has no schema');
  register(schema, named);
  const codec = metadata['avro.codec'] ?? 'null';
  if (codec !== 'null' && codec !== 'deflate') throw new Error(`Unsupported Avro codec ${codec}`);
  const sync = i.take(16);
  const records: unknown[] = [];
  while (!i.done) {
    const count = Number(i.long());
    const size = Number(i.long());
    let data = i.take(size);
    if (codec === 'deflate') data = inflateRawSync(data);
    const b = new In(Buffer.from(data));
    for (let k = 0; k < count; k++) records.push(decode(schema, b, named));
    if (!i.take(16).equals(sync)) throw new Error('Avro sync marker mismatch');
  }
  return { schema, metadata, records };
}
