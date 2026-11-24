import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { guessMime } from '../storage/import.js';
import { CliError, dim, green, table, type Io } from './out.js';
import type { Target } from './target.js';

/**
 * `stopalava storage`: buckets and files from the command line (local stack or --remote).
 * Remote paths are written ss:///bucket/path/to/file, as in the Supabase CLI.
 * Files of 6 MB and more are sent with resumable (TUS) uploads, in 8 MB chunks.
 */

const RESUMABLE_FROM = 6 * 1024 * 1024;
const CHUNK = 8 * 1024 * 1024;

export function parseRemote(p: string): { bucket: string; name: string } | null {
  const m = /^ss:\/\/\/([^/]+)\/?(.*)$/.exec(p);
  return m ? { bucket: m[1], name: m[2] } : null;
}

const enc = (name: string) => name.split('/').map(encodeURIComponent).join('/');
const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(1)} KB`
      : n < 1024 ** 3
        ? `${(n / 1024 ** 2).toFixed(1)} MB`
        : `${(n / 1024 ** 3).toFixed(2)} GB`;

async function call(
  t: Target,
  method: string,
  url: string,
  init: { headers?: Record<string, string>; body?: BodyInit | null } = {},
) {
  let res: Response;
  try {
    res = await fetch(t.url + url, {
      method,
      headers: { apikey: t.key, ...init.headers },
      body: init.body,
      // Streamed request bodies need half-duplex.
      ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
    } as RequestInit);
  } catch (e) {
    throw new CliError(`Cannot reach ${t.url}: ${(e as Error).message}`);
  }
  if (!res.ok && res.status !== 409) {
    const j = (await res.json().catch(() => ({}))) as { message?: string };
    throw new CliError(`${method} ${url.split('?')[0]}: ${j.message ?? res.statusText} (${res.status})`);
  }
  return res;
}

export async function listBuckets(io: Io, t: Target) {
  const rows = await t.request<{ id: string; public: boolean; versioning?: boolean; created_at: string }[]>(
    'GET',
    '/storage/v1/bucket',
  );
  if (!rows.length) return io.out(dim('No buckets.'));
  for (const l of table(
    rows.map((b) => [b.id, b.public ? 'public' : 'private', b.versioning ? 'versioned' : '']),
    ['Bucket', 'Access', ''],
  ))
    io.out(l);
}

export async function createBucket(io: Io, t: Target, name: string, isPublic: boolean) {
  await t.request('POST', '/storage/v1/bucket', { id: name, public: isPublic });
  io.out(`${green('✓')} created bucket ${name}${isPublic ? ' (public)' : ''}`);
}

export async function deleteBucket(io: Io, t: Target, name: string) {
  await t.request('DELETE', `/storage/v1/bucket/${encodeURIComponent(name)}`);
  io.out(`${green('✓')} deleted bucket ${name}`);
}

/** List a bucket or folder: ss:///bucket[/folder/]. */
export async function listFiles(io: Io, t: Target, where: string, recursive: boolean) {
  const r = parseRemote(where);
  if (!r) throw new CliError('Give a remote path like ss:///bucket or ss:///bucket/folder/');
  const prefix = r.name && !r.name.endsWith('/') ? `${r.name}/` : r.name;
  const rows: { name: string; id: string | null; size: number | null; updated_at: string }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await t.request<typeof rows>('POST', `/storage/v1/object/list/${encodeURIComponent(r.bucket)}`, {
      prefix,
      limit: 1000,
      offset,
      ...(recursive ? {} : { delimiter: '/' }),
    });
    rows.push(...page);
    if (page.length < 1000) break;
  }
  if (!rows.length) return io.out(dim('Nothing here.'));
  for (const l of table(
    rows.map((o) => [
      o.id === null ? `${o.name}/` : o.name,
      o.size === null ? '' : size(o.size),
      o.updated_at ? new Date(o.updated_at).toLocaleString() : '',
    ]),
    ['Name', 'Size', 'Updated'],
  ))
    io.out(l);
}

/** Copy between the local disk and storage, either way. -r copies a folder. */
export async function copy(
  io: Io,
  t: Target,
  from: string,
  to: string,
  opts: { recursive?: boolean; upsert?: boolean },
) {
  const src = parseRemote(from);
  const dst = parseRemote(to);
  if (src && dst) throw new CliError('Copy between the disk and storage: one side must be a local path');
  if (!src && !dst) throw new CliError('One side must be a remote path like ss:///bucket/path');
  if (dst) {
    const s = await stat(from).catch(() => null);
    if (!s) throw new CliError(`${from} not found`);
    if (s.isDirectory()) {
      if (!opts.recursive) throw new CliError(`${from} is a folder: add -r to copy it`);
      const base = dst.name.replace(/\/*$/, dst.name ? '/' : '');
      let n = 0;
      for await (const file of walk(from)) {
        const rel = path.relative(from, file).split(path.sep).join('/');
        await upload(io, t, file, dst.bucket, `${base}${rel}`, opts.upsert ?? false);
        n++;
      }
      return io.out(`${green('✓')} ${n} files uploaded`);
    }
    const name = !dst.name || dst.name.endsWith('/') ? `${dst.name}${path.basename(from)}` : dst.name;
    return upload(io, t, from, dst.bucket, name, opts.upsert ?? false);
  }
  // Download.
  const r = src!;
  if (opts.recursive) {
    const prefix = r.name && !r.name.endsWith('/') ? `${r.name}/` : r.name;
    let n = 0;
    for (let offset = 0; ; offset += 1000) {
      const page = await t.request<{ name: string }[]>(
        'POST',
        `/storage/v1/object/list/${encodeURIComponent(r.bucket)}`,
        { prefix, limit: 1000, offset },
      );
      for (const o of page) {
        const local = path.join(to, ...o.name.slice(prefix.length).split('/'));
        if (!path.resolve(local).startsWith(path.resolve(to))) continue; // never outside the target folder
        await download(t, r.bucket, o.name, local);
        n++;
      }
      if (page.length < 1000) break;
    }
    return io.out(`${green('✓')} ${n} files downloaded to ${to}`);
  }
  const target = (await stat(to).catch(() => null))?.isDirectory() ? path.join(to, path.basename(r.name)) : to;
  await download(t, r.bucket, r.name, target);
  io.out(`${green('✓')} ${from} → ${target}`);
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

async function upload(io: Io, t: Target, file: string, bucket: string, name: string, upsert: boolean) {
  const { size: bytes } = await stat(file);
  const mime = guessMime(file);
  if (bytes < RESUMABLE_FROM) {
    const res = await call(t, 'POST', `/storage/v1/object/${encodeURIComponent(bucket)}/${enc(name)}`, {
      headers: { 'content-type': mime, ...(upsert ? { 'x-upsert': 'true' } : {}) },
      body: Readable.toWeb(createReadStream(file)) as unknown as ReadableStream,
    });
    if (res.status === 409) throw new CliError(`ss:///${bucket}/${name} already exists (add --upsert to replace it)`);
  } else {
    const meta = [`bucketName ${b64(bucket)}`, `objectName ${b64(name)}`, `contentType ${b64(mime)}`].join(',');
    const c = await call(t, 'POST', '/storage/v1/upload/resumable', {
      headers: {
        'tus-resumable': '1.0.0',
        'upload-length': String(bytes),
        'upload-metadata': meta,
        ...(upsert ? { 'x-upsert': 'true' } : {}),
      },
    });
    if (c.status === 409) throw new CliError(`ss:///${bucket}/${name} already exists (add --upsert to replace it)`);
    const url = c.headers.get('location')!;
    let offset = 0;
    let retries = 0;
    while (offset < bytes) {
      const end = Math.min(offset + CHUNK, bytes) - 1;
      try {
        const res = await call(t, 'PATCH', url, {
          headers: {
            'tus-resumable': '1.0.0',
            'upload-offset': String(offset),
            'content-type': 'application/offset+octet-stream',
          },
          body: Readable.toWeb(createReadStream(file, { start: offset, end })) as unknown as ReadableStream,
        });
        offset = Number(res.headers.get('upload-offset'));
        retries = 0;
        io.err?.(dim(`  ${name}: ${Math.round((offset / bytes) * 100)}%`));
      } catch (e) {
        if (++retries > 5) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** retries));
        const h = await call(t, 'HEAD', url, { headers: { 'tus-resumable': '1.0.0' } });
        offset = Number(h.headers.get('upload-offset'));
      }
    }
  }
  io.out(`${green('✓')} ${file} → ss:///${bucket}/${name} (${size(bytes)})`);
}

const b64 = (s: string) => Buffer.from(s).toString('base64');

async function download(t: Target, bucket: string, name: string, local: string) {
  const res = await call(t, 'GET', `/storage/v1/object/${encodeURIComponent(bucket)}/${enc(name)}`);
  await mkdir(path.dirname(path.resolve(local)), { recursive: true });
  await pipeline(Readable.fromWeb(res.body! as import('node:stream/web').ReadableStream), createWriteStream(local));
}

export async function remove(io: Io, t: Target, paths: string[]) {
  const byBucket = new Map<string, string[]>();
  for (const p of paths) {
    const r = parseRemote(p);
    if (!r?.name) throw new CliError(`${p}: give files as ss:///bucket/path`);
    byBucket.set(r.bucket, [...(byBucket.get(r.bucket) ?? []), r.name]);
  }
  for (const [bucket, names] of byBucket) {
    const res = (await (
      await call(t, 'DELETE', `/storage/v1/object/${encodeURIComponent(bucket)}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefixes: names }),
      })
    ).json()) as { name: string }[];
    for (const o of res) io.out(`${green('✓')} deleted ss:///${bucket}/${o.name}`);
    const missed = names.filter((n) => !res.some((o) => o.name === n));
    for (const n of missed) io.out(dim(`  not deleted (missing, not allowed, or retained): ss:///${bucket}/${n}`));
  }
}
