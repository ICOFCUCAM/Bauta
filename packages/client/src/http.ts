import { StopalavaError, type ClientOptions, type Result } from './types.js';

export interface RequestOptions {
  body?: unknown;
  raw?: BodyInit;
  query?: URLSearchParams;
  headers?: Record<string, string>;
  /** Use only the API key, not the user's token. */
  anonymous?: boolean;
  /** Use this bearer token instead of the session's. */
  token?: string;
  /** Return the response body as a Blob. */
  blob?: boolean;
}

/** Supplies the current access token (the auth client). */
export interface TokenSource {
  accessToken(): Promise<string | undefined>;
}

export class Http {
  auth?: TokenSource;
  private fetchImpl: typeof fetch;

  constructor(
    readonly baseUrl: string,
    readonly apiKey: string,
    private options: ClientOptions,
  ) {
    this.fetchImpl = options.fetch ?? ((...a) => fetch(...a));
  }

  async raw(method: string, path: string, opts: RequestOptions = {}): Promise<Response | StopalavaError> {
    const headers: Record<string, string> = { apikey: this.apiKey, ...this.options.headers, ...opts.headers };
    const token = opts.token ?? (opts.anonymous ? undefined : await this.auth?.accessToken());
    if (token) headers.authorization = `Bearer ${token}`;
    let body: BodyInit | undefined = opts.raw;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    const qs = opts.query?.toString();
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}${qs ? `?${qs}` : ''}`, { method, headers, body });
    } catch (e) {
      return new StopalavaError((e as Error).message || 'Network error', 0, 'network_error');
    }
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<Result<T>> {
    const res = await this.raw(method, path, opts);
    if (res instanceof StopalavaError) return { data: null, error: res };
    if (!res.ok) return { data: null, error: await toError(res) };
    if (opts.blob) return { data: (await res.blob()) as T, error: null };
    const text = await res.text();
    return { data: (text ? JSON.parse(text) : null) as T, error: null };
  }
}

export async function toError(res: Response): Promise<StopalavaError> {
  let code = 'http_error';
  let message = res.statusText || `HTTP ${res.status}`;
  let requestId = res.headers.get('x-request-id') ?? undefined;
  try {
    const b = await res.json();
    code = b.error ?? code;
    message = b.message ?? message;
    requestId = b.request_id ?? requestId;
  } catch {
    /* non-JSON error body */
  }
  return new StopalavaError(message, res.status, code, requestId);
}
