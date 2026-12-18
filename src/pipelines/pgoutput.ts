/**
 * A decoder for PostgreSQL's built-in logical replication output (pgoutput, protocol version 1),
 * read with pg_logical_slot_peek_binary_changes. Each row the function returns is one message.
 * https://www.postgresql.org/docs/16/protocol-logicalrep-message-formats.html
 */

export interface Column {
  name: string;
  /** Part of the replica identity (the primary key, normally). */
  key: boolean;
  typeOid: number;
  typmod: number;
}

export interface Relation {
  oid: number;
  schema: string;
  name: string;
  /** d default, n nothing, f full, i index. */
  replicaIdentity: string;
  columns: Column[];
}

/** A row's values as text; undefined for an unchanged TOASTed value (not sent by the server). */
export type Tuple = (string | null | undefined)[];

export type Change =
  | { op: 'insert'; relation: Relation; new: Tuple }
  | { op: 'update'; relation: Relation; new: Tuple; old?: Tuple; oldIsKey?: boolean }
  | { op: 'delete'; relation: Relation; old: Tuple; oldIsKey: boolean }
  | { op: 'truncate'; relations: Relation[]; cascade: boolean; restartIdentity: boolean };

export interface Transaction {
  xid: number;
  /** The commit record's LSN, and the LSN just after it (where the slot can be advanced to). */
  commitLsn: string;
  endLsn: string;
  commitTime: Date;
  changes: Change[];
}

class Reader {
  off = 0;
  constructor(readonly b: Buffer) {}
  u8() {
    return this.b.readUInt8(this.off++);
  }
  i16() {
    const v = this.b.readInt16BE(this.off);
    this.off += 2;
    return v;
  }
  i32() {
    const v = this.b.readInt32BE(this.off);
    this.off += 4;
    return v;
  }
  u32() {
    const v = this.b.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }
  u64() {
    const v = this.b.readBigUInt64BE(this.off);
    this.off += 8;
    return v;
  }
  str() {
    const end = this.b.indexOf(0, this.off);
    const s = this.b.toString('utf8', this.off, end);
    this.off = end + 1;
    return s;
  }
  bytes(n: number) {
    const s = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return s;
  }
}

/** An LSN as Postgres prints it: two hex halves. */
export const lsnText = (v: bigint) =>
  `${(v >> 32n).toString(16).toUpperCase()}/${(v & 0xffffffffn).toString(16).toUpperCase()}`;
export const lsnValue = (s: string) => {
  const [hi, lo] = s.split('/');
  return (BigInt(`0x${hi}`) << 32n) | BigInt(`0x${lo}`);
};
/** Microseconds since 2000-01-01, as a Date. */
const pgTime = (us: bigint) => new Date(Number(us / 1000n) + Date.UTC(2000, 0, 1));

function tuple(r: Reader): Tuple {
  const n = r.i16();
  const out: Tuple = [];
  for (let i = 0; i < n; i++) {
    const kind = String.fromCharCode(r.u8());
    if (kind === 'n') out.push(null);
    else if (kind === 'u') out.push(undefined);
    else if (kind === 't' || kind === 'b') out.push(r.bytes(r.i32()).toString('utf8'));
    else throw new Error(`Unexpected tuple data kind ${kind}`);
  }
  return out;
}

/**
 * Decodes messages into whole transactions. Relations are remembered across calls (each decoding
 * call re-sends them before their first change, but a decoder can be reused).
 */
export class Decoder {
  readonly relations = new Map<number, Relation>();
  private current: Transaction | null = null;

  private rel(oid: number) {
    const r = this.relations.get(oid);
    if (!r) throw new Error(`Change for an unknown relation ${oid}`);
    return r;
  }

  /** Feed one message; returns a transaction when its commit arrives. */
  push(data: Buffer): Transaction | null {
    const r = new Reader(data);
    const type = String.fromCharCode(r.u8());
    switch (type) {
      case 'B': {
        r.u64(); // final LSN
        r.u64(); // commit timestamp (also in the commit message)
        this.current = { xid: r.u32(), commitLsn: '', endLsn: '', commitTime: new Date(0), changes: [] };
        return null;
      }
      case 'C': {
        r.u8(); // flags
        const commit = r.u64();
        const end = r.u64();
        const ts = r.u64();
        const t = this.current;
        this.current = null;
        if (!t) return null;
        t.commitLsn = lsnText(commit);
        t.endLsn = lsnText(end);
        t.commitTime = pgTime(ts);
        return t;
      }
      case 'R': {
        const oid = r.u32();
        const schema = r.str();
        const name = r.str();
        const replicaIdentity = String.fromCharCode(r.u8());
        const n = r.i16();
        const columns: Column[] = [];
        for (let i = 0; i < n; i++) {
          const flags = r.u8();
          columns.push({ key: (flags & 1) === 1, name: r.str(), typeOid: r.u32(), typmod: r.i32() });
        }
        this.relations.set(oid, { oid, schema, name, replicaIdentity, columns });
        return null;
      }
      case 'I': {
        const relation = this.rel(r.u32());
        r.u8(); // 'N'
        this.current?.changes.push({ op: 'insert', relation, new: tuple(r) });
        return null;
      }
      case 'U': {
        const relation = this.rel(r.u32());
        let kind = String.fromCharCode(r.u8());
        let old: Tuple | undefined;
        let oldIsKey: boolean | undefined;
        if (kind === 'K' || kind === 'O') {
          oldIsKey = kind === 'K';
          old = tuple(r);
          kind = String.fromCharCode(r.u8());
        }
        this.current?.changes.push({ op: 'update', relation, new: tuple(r), old, oldIsKey });
        return null;
      }
      case 'D': {
        const relation = this.rel(r.u32());
        const kind = String.fromCharCode(r.u8());
        this.current?.changes.push({ op: 'delete', relation, old: tuple(r), oldIsKey: kind === 'K' });
        return null;
      }
      case 'T': {
        const n = r.u32();
        const opts = r.u8();
        const relations: Relation[] = [];
        for (let i = 0; i < n; i++) relations.push(this.rel(r.u32()));
        this.current?.changes.push({
          op: 'truncate',
          relations,
          cascade: (opts & 1) === 1,
          restartIdentity: (opts & 2) === 2,
        });
        return null;
      }
      // Origin, Type, Message and anything newer carry nothing a destination needs.
      default:
        return null;
    }
  }
}
