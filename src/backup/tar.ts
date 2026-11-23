import { Readable } from 'node:stream';

/**
 * Minimal streaming tar (ustar), for storage backends without a folder to hand to the `tar`
 * command (S3). The archives are standard: `tar -tvf` and `tar -xf` read them, and backups made
 * from a folder by `tar` are read back here.
 */

const BLOCK = 512;

function octal(n: number, width: number): string {
  return `${n.toString(8).padStart(width - 1, '0')}\0`;
}

/** A ustar header for a regular file `name` (split into prefix/name when longer than 100 bytes). */
export function header(name: string, size: number, mtime = Math.floor(Date.now() / 1000)): Buffer {
  const h = Buffer.alloc(BLOCK);
  let prefix = '';
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const i = name.lastIndexOf('/', 155);
    if (i <= 0 || Buffer.byteLength(name.slice(i + 1)) > 100) throw new Error(`tar: name too long: ${name}`);
    prefix = name.slice(0, i);
    base = name.slice(i + 1);
  }
  h.write(base, 0, 100, 'utf8');
  h.write(octal(0o600, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(mtime, 12), 136, 'ascii');
  h.write('        ', 148, 'ascii'); // checksum placeholder (spaces)
  h.write('0', 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

export interface TarEntry {
  name: string;
  size: number;
  /** The contents (read once). */
  body: () => Promise<Readable | Buffer>;
}

/** A tar stream of the entries, read one at a time (memory stays small). */
export function tarStream(entries: AsyncIterable<TarEntry>): Readable {
  return Readable.from(
    (async function* () {
      for await (const e of entries) {
        yield header(e.name, e.size);
        const body = await e.body();
        let written = 0;
        if (Buffer.isBuffer(body)) {
          written = body.length;
          yield body;
        } else {
          for await (const chunk of body) {
            written += (chunk as Buffer).length;
            yield chunk as Buffer;
          }
        }
        if (written !== e.size)
          throw new Error(`tar: ${e.name} changed while being archived (${written} ≠ ${e.size} bytes)`);
        yield padding(e.size);
      }
      yield Buffer.alloc(BLOCK * 2);
    })(),
  );
}

function readOctal(b: Buffer, start: number, len: number): number {
  const s = b
    .subarray(start, start + len)
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim();
  return s ? parseInt(s, 8) : 0;
}

/**
 * Read a tar stream; calls `onFile` for each regular file with its contents. Folders, links and
 * other entry types are skipped; names are never used as paths here (the caller decides).
 */
export async function readTar(
  input: AsyncIterable<Buffer | string>,
  onFile: (name: string, data: Buffer) => Promise<void>,
): Promise<number> {
  let buf = Buffer.alloc(0);
  let files = 0;
  let pending: { name: string; size: number; type: string } | null = null;
  // GNU long names ('L' entries) and pax headers ('x') carry the next entry's full name.
  let longName: string | null = null;
  const chunks = input[Symbol.asyncIterator]();
  const need = async (n: number) => {
    while (buf.length < n) {
      const r = await chunks.next();
      if (r.done) return false;
      buf = Buffer.concat([buf, Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value)]);
    }
    return true;
  };
  for (;;) {
    if (!pending) {
      if (!(await need(BLOCK))) break;
      const h = buf.subarray(0, BLOCK);
      buf = buf.subarray(BLOCK);
      if (h.every((b) => b === 0)) continue; // end-of-archive blocks
      const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
      const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
      const type = String.fromCharCode(h[156] || 48);
      pending = { name: longName ?? (prefix ? `${prefix}/${name}` : name), size: readOctal(h, 124, 12), type };
      if (type !== 'L' && type !== 'x') longName = null;
      continue;
    }
    const total = pending.size + ((BLOCK - (pending.size % BLOCK)) % BLOCK);
    if (!(await need(total))) throw new Error(`tar: archive ends inside ${pending.name}`);
    const data = buf.subarray(0, pending.size);
    buf = buf.subarray(total);
    if (pending.type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if (pending.type === 'x') {
      // pax records: "<length> <key>=<value>\n"
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1];
      if (path) longName = path;
    } else if (pending.type === '0' || pending.type === '\0') {
      await onFile(pending.name.replace(/^\.\//, ''), Buffer.from(data));
      files++;
    }
    pending = null;
  }
  return files;
}
