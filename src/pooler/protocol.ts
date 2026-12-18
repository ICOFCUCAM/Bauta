// The parts of the PostgreSQL frontend/backend protocol (version 3) the pooler needs: framing,
// the startup packet, and the few messages it builds itself.

export const PROTOCOL_3 = 196608;
export const SSL_REQUEST = 80877103;
export const GSSENC_REQUEST = 80877104;
export const CANCEL_REQUEST = 80877102;

export interface Message {
  type: string;
  /** The message body, without the type byte and length. */
  body: Buffer;
  /** The whole message, as received. */
  raw: Buffer;
}

/** Splits a byte stream into messages. `startup` reads the untyped first packet. */
export class MessageReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private maxMessage = 64 * 1024 * 1024) {}

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
  }

  /** The untyped startup packet (length, then the rest), or null if incomplete. */
  startup(): Buffer | null {
    if (this.buf.length < 4) return null;
    const len = this.buf.readInt32BE(0);
    if (len < 8 || len > 10_000) throw new ProtocolError('invalid startup packet length');
    if (this.buf.length < len) return null;
    const pkt = this.buf.subarray(0, len);
    this.buf = this.buf.subarray(len);
    return pkt;
  }

  next(): Message | null {
    if (this.buf.length < 5) return null;
    const len = this.buf.readInt32BE(1);
    if (len < 4 || len > this.maxMessage) throw new ProtocolError('invalid message length');
    if (this.buf.length < len + 1) return null;
    const raw = this.buf.subarray(0, len + 1);
    this.buf = this.buf.subarray(len + 1);
    return { type: String.fromCharCode(raw[0]), body: raw.subarray(5), raw };
  }

  get buffered() {
    return this.buf.length;
  }
}

export class ProtocolError extends Error {}

export function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

export const cstr = (s: string) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);

export function int32(n: number) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}

/** Reads null-terminated strings and integers from a message body. */
export class BodyReader {
  pos = 0;
  constructor(readonly b: Buffer) {}
  cstr(): string {
    const end = this.b.indexOf(0, this.pos);
    if (end < 0) throw new ProtocolError('unterminated string');
    const s = this.b.toString('utf8', this.pos, end);
    this.pos = end + 1;
    return s;
  }
  int32() {
    const v = this.b.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  int16() {
    const v = this.b.readInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  bytes(n: number) {
    const v = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }
  rest() {
    return this.b.subarray(this.pos);
  }
}

/** The startup packet's parameters (user, database, options, GUCs). */
export function parseStartup(pkt: Buffer): { code: number; params: Map<string, string>; raw: Buffer } {
  const code = pkt.readInt32BE(4);
  const params = new Map<string, string>();
  if (code === PROTOCOL_3) {
    const r = new BodyReader(pkt.subarray(8));
    while (r.pos < r.b.length && r.b[r.pos] !== 0) {
      const k = r.cstr();
      params.set(k, r.cstr());
    }
  }
  return { code, params, raw: pkt };
}

export function startupPacket(params: Map<string, string>): Buffer {
  const parts: Buffer[] = [int32(PROTOCOL_3)];
  for (const [k, v] of params) parts.push(cstr(k), cstr(v));
  parts.push(Buffer.from([0]));
  const body = Buffer.concat(parts);
  return Buffer.concat([int32(body.length + 4), body]);
}

export interface PgError {
  severity?: 'ERROR' | 'FATAL';
  code: string;
  message: string;
  detail?: string;
  hint?: string;
}

export function errorResponse(e: PgError): Buffer {
  const sev = e.severity ?? 'ERROR';
  const fields: [string, string | undefined][] = [
    ['S', sev],
    ['V', sev],
    ['C', e.code],
    ['M', e.message],
    ['D', e.detail],
    ['H', e.hint],
  ];
  const parts = fields.filter(([, v]) => v !== undefined).map(([k, v]) => Buffer.concat([Buffer.from(k), cstr(v!)]));
  return message('E', Buffer.concat([...parts, Buffer.from([0])]));
}

/** The fields of an ErrorResponse or NoticeResponse. */
export function errorFields(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const r = new BodyReader(body);
  while (r.pos < body.length && body[r.pos] !== 0) {
    const k = String.fromCharCode(body[r.pos]);
    r.pos++;
    out[k] = r.cstr();
  }
  return out;
}

export const authMessage = (code: number, extra: Buffer = Buffer.alloc(0)) =>
  message('R', Buffer.concat([int32(code), extra]));
export const parameterStatus = (k: string, v: string) => message('S', Buffer.concat([cstr(k), cstr(v)]));
export const backendKeyData = (pid: number, secret: number) => message('K', Buffer.concat([int32(pid), int32(secret)]));
export const readyForQuery = (status: string) => message('Z', Buffer.from(status, 'latin1'));
export const query = (sql: string) => message('Q', cstr(sql));

/** Quotes a value as an SQL string literal. */
export const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Quotes an SQL identifier. */
export const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
