import type { Http } from './http.js';
import type { Result, StopalavaError } from './types.js';

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export interface StoredObject {
  id: string;
  name: string;
  size: string;
  mime_type: string;
  sha256: string;
  owner: string | null;
  created_at: string;
  updated_at: string;
}

export interface Bucket {
  id: string;
  public: boolean;
  file_size_limit: number | null;
  allowed_mime_types: string[] | null;
}

type Body = Blob | ArrayBuffer | Uint8Array | string;

export class StorageClient {
  constructor(private http: Http) {}

  from(bucket: string): BucketClient {
    return new BucketClient(this.http, bucket);
  }

  listBuckets() {
    return this.http.request<Bucket[]>('GET', '/storage/v1/bucket');
  }

  /** Requires the service_role key. */
  createBucket(id: string, options: { public?: boolean; fileSizeLimit?: number; allowedMimeTypes?: string[] } = {}) {
    return this.http.request<{ name: string }>('POST', '/storage/v1/bucket', {
      body: {
        id,
        public: options.public ?? false,
        file_size_limit: options.fileSizeLimit,
        allowed_mime_types: options.allowedMimeTypes,
      },
    });
  }

  /** Requires the service_role key. */
  updateBucket(
    id: string,
    options: { public?: boolean; fileSizeLimit?: number | null; allowedMimeTypes?: string[] | null },
  ) {
    return this.http.request<Bucket>('PUT', `/storage/v1/bucket/${encodeURIComponent(id)}`, {
      body: {
        public: options.public,
        file_size_limit: options.fileSizeLimit,
        allowed_mime_types: options.allowedMimeTypes,
      },
    });
  }

  /** Requires the service_role key. The bucket must be empty. */
  async deleteBucket(id: string): Promise<{ error: StopalavaError | null }> {
    return { error: (await this.http.request('DELETE', `/storage/v1/bucket/${encodeURIComponent(id)}`)).error };
  }
}

export class BucketClient {
  constructor(
    private http: Http,
    readonly bucket: string,
  ) {}

  private url(path: string, kind = '') {
    return `/storage/v1/object/${kind}${encodeURIComponent(this.bucket)}/${encodePath(path)}`;
  }

  private uploadHeaders(body: Body, options: { contentType?: string; upsert?: boolean; cacheControl?: string }) {
    const contentType =
      options.contentType ??
      (typeof Blob !== 'undefined' && body instanceof Blob && body.type ? body.type : 'application/octet-stream');
    return {
      'content-type': contentType,
      ...(options.upsert && { 'x-upsert': 'true' }),
      ...(options.cacheControl && { 'cache-control': options.cacheControl }),
    };
  }

  upload(path: string, body: Body, options: { contentType?: string; upsert?: boolean; cacheControl?: string } = {}) {
    return this.http.request<{ Key: string; Id: string; size: number; sha256: string }>('POST', this.url(path), {
      raw: body as BodyInit,
      headers: this.uploadHeaders(body, options),
    });
  }

  /** Download. `{ download: true | 'name.ext' }` asks the server to send it as an attachment. */
  download(path: string, options: { download?: boolean | string } = {}) {
    const query = options.download
      ? new URLSearchParams({ download: options.download === true ? '' : options.download })
      : undefined;
    return this.http.request<Blob>('GET', this.url(path), { blob: true, query });
  }

  info(path: string) {
    return this.http.request<StoredObject & { cache_control: string | null; size: number }>(
      'GET',
      this.url(path, 'info/'),
    );
  }

  async remove(path: string): Promise<{ error: StopalavaError | null }> {
    return { error: (await this.http.request('DELETE', this.url(path))).error };
  }

  list(prefix = '', options: { limit?: number; offset?: number } = {}) {
    return this.http.request<StoredObject[]>('POST', `/storage/v1/object/list/${encodeURIComponent(this.bucket)}`, {
      body: { prefix, ...options },
    });
  }

  /** Rename or move an object, optionally into another bucket. */
  move(fromPath: string, toPath: string, options: { destinationBucket?: string } = {}) {
    return this.http.request<{ message: string; Key: string }>('POST', '/storage/v1/object/move', {
      body: {
        bucketId: this.bucket,
        sourceKey: fromPath,
        destinationKey: toPath,
        destinationBucket: options.destinationBucket,
      },
    });
  }

  copy(fromPath: string, toPath: string, options: { destinationBucket?: string } = {}) {
    return this.http.request<{ Key: string; Id: string }>('POST', '/storage/v1/object/copy', {
      body: {
        bucketId: this.bucket,
        sourceKey: fromPath,
        destinationKey: toPath,
        destinationBucket: options.destinationBucket,
      },
    });
  }

  async createSignedUrl(path: string, expiresIn: number): Promise<Result<{ signedUrl: string }>> {
    const r = await this.http.request<{ signedURL: string }>('POST', this.url(path, 'sign/'), { body: { expiresIn } });
    if (r.error) return r;
    return { data: { signedUrl: `${this.http.baseUrl}${r.data.signedURL}` }, error: null };
  }

  /**
   * Create a URL that lets anyone holding it upload this one object (valid 2 hours),
   * e.g. so a browser can upload straight to storage after your server approves it.
   */
  async createSignedUploadUrl(path: string, options: { upsert?: boolean } = {}) {
    const r = await this.http.request<{ url: string; token: string; path: string }>(
      'POST',
      this.url(path, 'upload/sign/'),
      {
        headers: options.upsert ? { 'x-upsert': 'true' } : {},
      },
    );
    if (r.error) return r;
    return {
      data: { signedUrl: `${this.http.baseUrl}${r.data.url}`, token: r.data.token, path: r.data.path },
      error: null,
    };
  }

  uploadToSignedUrl(
    path: string,
    token: string,
    body: Body,
    options: { contentType?: string; cacheControl?: string } = {},
  ) {
    return this.http.request<{ Key: string; Id: string; size: number; sha256: string }>(
      'PUT',
      this.url(path, 'upload/sign/'),
      {
        raw: body as BodyInit,
        anonymous: true,
        query: new URLSearchParams({ token }),
        headers: this.uploadHeaders(body, options),
      },
    );
  }

  /** URL of an object in a public bucket (no request is made). */
  getPublicUrl(path: string, options: { download?: boolean | string } = {}): string {
    const q = options.download
      ? `?download=${encodeURIComponent(options.download === true ? '' : options.download)}`
      : '';
    return `${this.http.baseUrl}${this.url(path, 'public/')}${q}`;
  }
}
