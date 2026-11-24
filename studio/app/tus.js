// @ts-check
import { api } from './api.js';

/**
 * Resumable uploads (TUS 1.0) from Studio: the file is sent in 6 MB chunks; after a network
 * error the upload asks the server where it stopped (HEAD) and continues from there, retrying
 * with backoff. The upload's address is remembered for this tab, so re-selecting the same file
 * after a reload resumes it instead of starting over.
 */

const ENDPOINT = '/storage/v1/upload/resumable';
const CHUNK = 6 * 1024 * 1024;
const RETRIES = [1000, 3000, 5000, 10000, 20000];

/** @param {string} s */
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

/**
 * @param {File} file
 * @param {{ bucket: string; name: string; upsert?: boolean; onProgress?: (sent: number, total: number) => void; signal?: AbortSignal }} opts
 */
export async function resumableUpload(file, opts) {
  const fingerprint = `tus:${opts.bucket}/${opts.name}:${file.size}:${file.lastModified}`;
  /** @type {Record<string, string>} */
  const auth = { apikey: api.key ?? '', 'tus-resumable': '1.0.0' };
  let url = null;
  try {
    url = sessionStorage.getItem(fingerprint);
  } catch {
    /* private mode */
  }

  /** @param {string} method @param {string} target @param {RequestInit} [init] */
  const call = async (method, target, init = {}) => {
    const res = await fetch(target, {
      ...init,
      method,
      headers: { ...auth, ...(init.headers ?? {}) },
      signal: opts.signal,
    });
    return res;
  };

  /** Where the server is: the offset, or null if the upload is gone. */
  const offsetAt = async (/** @type {string} */ target) => {
    const res = await call('HEAD', target);
    if (!res.ok) return null;
    return Number(res.headers.get('upload-offset'));
  };

  let offset = url ? await offsetAt(url).catch(() => null) : null;
  if (offset === null) {
    const meta = [
      `bucketName ${b64(opts.bucket)}`,
      `objectName ${b64(opts.name)}`,
      `contentType ${b64(file.type || 'application/octet-stream')}`,
    ].join(',');
    const res = await call('POST', ENDPOINT, {
      headers: {
        'upload-length': String(file.size),
        'upload-metadata': meta,
        ...(opts.upsert ? { 'x-upsert': 'true' } : {}),
      },
    });
    if (res.status !== 201) {
      const p = await res.json().catch(() => ({}));
      throw new Error(p.message ?? `Upload refused (${res.status})`);
    }
    url = /** @type {string} */ (res.headers.get('location'));
    offset = 0;
    try {
      sessionStorage.setItem(fingerprint, url);
    } catch {
      /* private mode */
    }
  }
  opts.onProgress?.(offset, file.size);

  let attempt = 0;
  while (offset < file.size) {
    const chunk = file.slice(offset, offset + CHUNK);
    try {
      const res = await call('PATCH', /** @type {string} */ (url), {
        headers: { 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) },
        body: chunk,
      });
      if (res.status === 409) {
        // We and the server disagree about the offset: take the server's.
        offset = Number(res.headers.get('upload-offset'));
        continue;
      }
      if (!res.ok) {
        const p = await res.json().catch(() => ({}));
        const err = new Error(p.message ?? `Upload failed (${res.status})`);
        if (res.status < 500) throw Object.assign(err, { fatal: true });
        throw err;
      }
      offset = Number(res.headers.get('upload-offset'));
      attempt = 0;
      opts.onProgress?.(offset, file.size);
    } catch (e) {
      if (opts.signal?.aborted || /** @type {any} */ (e).fatal || attempt >= RETRIES.length) throw e;
      await new Promise((r) => setTimeout(r, RETRIES[attempt++]));
      const at = await offsetAt(/** @type {string} */ (url)).catch(() => null);
      if (at === null) throw new Error('The upload expired on the server; start it again');
      offset = at;
    }
  }
  try {
    sessionStorage.removeItem(fingerprint);
  } catch {
    /* ignore */
  }
}

/** Cancel an upload on the server (frees its stored parts). @param {string} url */
export function cancelUpload(url) {
  return fetch(url, { method: 'DELETE', headers: { apikey: api.key ?? '', 'tus-resumable': '1.0.0' } });
}
