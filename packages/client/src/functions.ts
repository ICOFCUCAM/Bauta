import { toError, type Http } from './http.js';
import { StopalavaError, type Result } from './types.js';

export interface InvokeOptions {
  /** JSON-serializable value, string, Blob, ArrayBuffer or FormData. Default: none. */
  body?: unknown;
  method?: 'POST' | 'GET' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  /** Extra path after the function name, e.g. "/items/42?x=1". */
  path?: string;
}

/** Calls Edge Functions at /functions/v1/<name>, with the signed-in user's token. */
export class FunctionsClient {
  constructor(private http: Http) {}

  /** Resolves to parsed JSON for JSON responses, text for text, otherwise a Blob. */
  async invoke<T = unknown>(name: string, options: InvokeOptions = {}): Promise<Result<T>> {
    const method = options.method ?? 'POST';
    const headers: Record<string, string> = { ...options.headers };
    let raw: BodyInit | undefined;
    const b = options.body;
    if (b !== undefined && method !== 'GET') {
      if (
        typeof b === 'string' ||
        b instanceof Blob ||
        b instanceof ArrayBuffer ||
        (typeof FormData !== 'undefined' && b instanceof FormData)
      ) {
        raw = b as BodyInit;
        if (typeof b === 'string') headers['content-type'] ??= 'text/plain';
      } else {
        raw = JSON.stringify(b);
        headers['content-type'] ??= 'application/json';
      }
    }
    const res = await this.http.raw(method, `/functions/v1/${encodeURIComponent(name)}${options.path ?? ''}`, {
      raw,
      headers,
    });
    if (res instanceof StopalavaError) return { data: null, error: res };
    if (!res.ok) return { data: null, error: await toError(res) };
    const type = res.headers.get('content-type') ?? '';
    const data = type.includes('application/json')
      ? await res.json()
      : type.startsWith('text/')
        ? await res.text()
        : await res.blob();
    return { data: data as T, error: null };
  }
}
