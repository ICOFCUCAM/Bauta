# Storage

![Storage: metadata in PostgreSQL under RLS, bytes on disk or in S3](images/architecture/storage.svg)

Files in buckets, with access decided by row level security (RLS) on `storage.objects`. The REST API is Supabase-compatible; there is also a resumable upload endpoint (TUS) and an S3-compatible API. Everything below is managed in Studio under **Storage**.

- [Buckets](#buckets)
- [Uploading](#uploading): simple, resumable, signed URLs, S3
- [Downloading](#downloading): ranges, caching, signed URLs, image transformations, video
- [Listing and searching](#listing-and-searching)
- [Versions](#versions)
- [Retention and legal holds](#retention-and-legal-holds)
- [Quotas](#quotas)
- [Lifecycle rules](#lifecycle-rules)
- [Encryption](#encryption)
- [CORS per bucket](#cors-per-bucket)
- [CDN](#cdn)
- [Replication](#replication)
- [The S3-compatible API](#the-s3-compatible-api)
- [Importing and migrating from Supabase](#importing-and-migrating-from-supabase)
- [Logs, usage and analytics](#logs-usage-and-analytics)
- [Why can (or can't) someone access a file?](#why-can-or-cant-someone-access-a-file)
- [Where files are kept](#where-files-are-kept)

## Buckets

`POST /storage/v1/bucket` (service role) with `id` and any of these settings, which can be changed later with `PUT /storage/v1/bucket/{id}`:

| Setting                                 | Meaning                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `public`                                | Anyone can download through `/object/public/…` (and `/render/image/public/…`), without a key |
| `file_size_limit`, `allowed_mime_types` | Per-file size limit and allowed types (`image/*` works)                                      |
| `versioning`                            | Keep the previous contents when a file is replaced or deleted                                |
| `max_versions`                          | Keep at most this many previous versions of each file (the oldest unlocked ones go first)    |
| `retention_mode`, `retention_days`      | Lock new files against deletion and replacement (`governance` or `compliance`)               |
| `quota_bytes`, `quota_objects`          | Limits for the whole bucket (previous versions count)                                        |
| `user_quota_bytes`                      | Space each user (file owner) may use in the bucket                                           |
| `encrypted`                             | Encrypt new files with BautaBase's key (see [Encryption](#encryption))                       |
| `replicate`                             | Copy every change to the replica store (see [Replication](#replication))                     |
| `cors_origins`                          | The only sites allowed to use the bucket from a browser (`["*"]` for any)                    |
| `cache_control`                         | Default `Cache-Control` for public files (a file's own setting wins)                         |
| `transform_presets_only`                | Only serve [image presets](#image-transformations), not arbitrary sizes                      |

`POST /storage/v1/bucket/{id}/empty` deletes every file (files under retention stay). A bucket must be empty to be deleted.

## Uploading

| Way                                | Endpoint                                              | Use it for                                                                                   |
| ---------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Simple                             | `POST`/`PUT /storage/v1/object/{bucket}/{path}`       | Files up to `MAX_UPLOAD_BYTES` (50 MB by default). `x-upsert: true` replaces.                |
| Resumable (TUS 1.0)                | `/storage/v1/upload/resumable`                        | Large files and unreliable networks, up to `STORAGE_MAX_RESUMABLE_BYTES` (50 GB by default). |
| Signed upload URL                  | `POST /storage/v1/object/upload/sign/{bucket}/{path}` | Letting someone upload one file without credentials                                          |
| S3 `PutObject` / multipart uploads | `/storage/v1/s3`                                      | S3 tools and SDKs (see below)                                                                |

Every way goes through the same checks: RLS, the bucket's size and type rules, quotas, retention, encryption, and Sentinel's upload checks. Files are written under a new id before the database row is committed, so a failed upload never leaves a half-written file behind a row.

**Upload checks.** Sentinel compares each file's first bytes with its content type, and refuses programs or web pages disguised as images and documents with `422 content_rejected`. With `SENTINEL_CLAMAV` set, files are also scanned by ClamAV as they stream in, and a file with malware is refused with `422 malware_detected`. Resumable and multipart uploads are checked when their parts are put together. See [Security](security.md#sentinel-detection-layers) for the settings.

**Resumable uploads** use the [TUS protocol](https://tus.io), at the same address as Supabase, so `tus-js-client` and Uppy work unchanged:

```js
new tus.Upload(file, {
  endpoint: `${BAUTA_URL}/storage/v1/upload/resumable`,
  headers: { apikey: ANON_KEY, authorization: `Bearer ${accessToken}` },
  chunkSize: 6 * 1024 * 1024, // each chunk is stored; a resume repeats at most one
  metadata: { bucketName: 'videos', objectName: 'trip.mp4', contentType: 'video/mp4' },
}).start();
```

Permission, the bucket's rules and quotas are checked when the upload is created, before any byte is sent. Only the user who started an upload can continue it. Unfinished uploads expire after 24 hours. Studio uploads files of 6 MB and more this way, with a progress bar.

## Downloading

- `GET /storage/v1/object/{bucket}/{path}` (subject to RLS), `/object/public/{bucket}/{path}`, or a signed URL.
- **Ranges** (`Range: bytes=…`, `206 Partial Content`), so video and audio can seek; encrypted files too.
- **Conditional requests**: `ETag` (the file's SHA-256) with `If-None-Match`, and `Last-Modified` with `If-Modified-Since`, answer `304`.
- Public files are cacheable (`Cache-Control: public, …`) and carry `Cache-Tag` / `Surrogate-Key` headers for CDN purges. Everything else is `private, no-store`.
- Downloads keep the stored-XSS defences: `nosniff`, a sandboxing CSP, and forced download for types a browser could run.

**Signed URLs**: `POST /storage/v1/object/sign/{bucket}/{path}` (`expiresIn` seconds, up to 7 days; optional `transform`), or several at once with `POST /storage/v1/object/sign/{bucket}` and `paths`. Studio's **Share** button makes one and lets you test it.

### Image transformations

`/storage/v1/render/image/{public|authenticated|sign}/{bucket}/{path}?width=…&height=…&resize=cover|contain|fill&quality=…&format=…`

- `format=auto` serves AVIF or WebP to browsers that accept them (`Vary: Accept`), and the original format otherwise.
- **Presets**: named transformations, `?preset=thumbnail`, managed under Storage → Image presets or `PUT /storage/v1/presets/{name}`. Explicit parameters override a preset's. With `transform_presets_only`, a bucket serves presets only, so nobody can request thousands of sizes.
- **Videos** (`video/*`) render a frame as an image: `?time=` picks the second (the first frame if the video is shorter). `GET /storage/v1/object/metadata/{bucket}/{path}` returns duration, dimensions and codecs of video and audio. This needs ffmpeg (included in the Docker image; `FFMPEG_PATH` elsewhere). Media files are untrusted: ffmpeg reads a private temporary copy, may only open local files, only common video and audio containers (not playlists), with a 30-second limit.

## Listing and searching

`POST /storage/v1/object/list/{bucket}` with `prefix`, `limit` (up to 1,000) and `offset`. By default it returns every object under the prefix with full names (as before). Options:

- `delimiter: "/"`: one level at a time; sub-folders come first as `{ "name": "photos", "id": null }`, and names are relative to the prefix (as Supabase does).
- `search`: part of the name, any case.
- `type`: a MIME type (`application/pdf`) or a prefix (`image/`).
- `sortBy: { "column": "name" | "size" | "created_at" | "updated_at" | "mime_type", "order": "asc" | "desc" }`.
- `created_after`, `created_before`: dates.

`DELETE /storage/v1/object/{bucket}` with `{ "prefixes": [names] }` deletes several files and returns those deleted (others were not allowed, or are locked). Studio has search, filters, sorting, and bulk move, download and delete.

## Versions

With `versioning` on, replacing or deleting a file keeps its previous contents, in the database (`storage.object_versions`) and in storage. This happens in the database, so it applies whatever replaced the file (API, S3, SQL).

- `GET /storage/v1/object/versions/{bucket}/{path}`: the current file and its versions.
- `GET /storage/v1/object/version/{id}`: download a version.
- `POST /storage/v1/object/version/{id}/restore`: make it current again (the current contents become a version).
- `DELETE /storage/v1/object/version/{id}`: delete a version for good.
- `PUT /storage/v1/object/version/{id}/retention`: set a version's `retain_until` and `legal_hold`, as for a current file.

Versions count towards the bucket's quota. A lifecycle rule (`expire_versions`) deletes old versions automatically, and a bucket's `max_versions` keeps at most that many previous versions of each file: the oldest beyond it are deleted on the lifecycle worker's next run. Both leave locked versions alone. Studio shows a file's history under **History**.

## Retention and legal holds

A bucket with `retention_mode` and `retention_days` gives every new file a `retain_until` date. Until then the file can't be deleted, replaced, renamed or moved:

- **compliance**: by nobody. The date can only move later, and the bucket's setting can't be weakened.
- **governance**: an administrator can override it, by sending `x-bypass-governance-retention: true` with the service role (recorded in the audit log). User requests can never override it.

`PUT /storage/v1/object/retention/{bucket}/{path}` sets a file's `retain_until` and `legal_hold`. A legal hold blocks deletion in any bucket, until it is removed. Locked operations answer `423 Locked`.

**Locks follow versions.** In a bucket with `versioning`, a locked file can be replaced or deleted. Its locked contents are not lost: they become a version that keeps its `retain_until` and legal hold, and that version can't be deleted until the lock allows it, by the API, S3, a lifecycle rule or SQL. The new contents start with the bucket's default retention, if it has one. Renaming or moving a locked file is still refused. A bucket that still holds locked versions can't be deleted. Without `versioning`, a locked file can't be replaced or deleted at all, as before.

Retention is enforced by a trigger in the database, so it also applies to SQL, lifecycle rules and imports. (A database superuser can still remove the trigger: retention protects against mistakes and compromised application credentials, not against the database's owner.)

## Quotas

- `quota_bytes`: the bucket's total size, previous versions included.
- `quota_objects`: the number of files.
- `user_quota_bytes`: each user's total in the bucket (by file owner).

An upload over a quota is refused with `413` and `quota_exceeded`. Replacing a file counts the difference (unless the bucket keeps versions). Checks are made against usage counters kept by the database, under a lock, so simultaneous uploads can't both slip under a limit. Usage against quotas is on Storage → Usage.

## Lifecycle rules

Automatic clean-up, per bucket and optionally per folder (prefix):

| Action            | What it does                                                                   |
| ----------------- | ------------------------------------------------------------------------------ |
| `delete`          | Delete files not changed for `after_days` days                                 |
| `move`            | Move them to `target_bucket` (e.g. an archive bucket on cheaper storage rules) |
| `expire_versions` | Delete previous versions `after_days` days after they were replaced            |

Rules run every `STORAGE_LIFECYCLE_INTERVAL` seconds (an hour by default) on one server at a time, up to 1,000 files per rule per run. Files under retention or a legal hold are skipped. **Preview** shows what a rule would change; **Run now** runs every rule. Each rule records its last result. Expired unfinished uploads are cleaned up at the same time.

## Encryption

Two independent layers:

1. **By the storage service** (S3 backends): `S3_SSE=AES256` or `S3_SSE=aws:kms` (with `S3_SSE_KMS_KEY_ID`) asks the bucket to encrypt what it stores.
2. **By BautaBase**, before anything leaves the server: buckets with `encrypted` (or every bucket, with `STORAGE_ENCRYPT_ALL=true`). Each file gets its own random key, which is wrapped by:
   - a local key: `STORAGE_ENCRYPTION_KEYS=k2:<base64>,k1:<base64>` (32 random bytes each, e.g. `openssl rand -base64 32`). The first key encrypts new files; the others still decrypt older files, so keys can be rotated by adding a new one in front.
   - or AWS KMS: `STORAGE_KMS_KEY_ID`, `STORAGE_KMS_REGION`, `STORAGE_KMS_ACCESS_KEY_ID`, `STORAGE_KMS_SECRET_ACCESS_KEY` (`STORAGE_KMS_ENDPOINT` for compatible services). Both can be configured at once while moving from one to the other.

   Contents are sealed in 64 KiB segments with AES-256-GCM, so ranges and video seeking still work, and any change, truncation or reordering is detected. ETags, sizes and checksums are those of the original file. Backups contain the encrypted form: keep your keys (and their old versions) as safe as your backups.

## CORS per bucket

By default every bucket follows `CORS_ORIGINS`. A bucket with `cors_origins` only answers browsers from those origins, including for preflight requests, while API keys keep working from servers.

## CDN

BautaBase acts as the origin for a CDN (Cloudflare, Fastly, Bunny, CloudFront, or any other pull CDN):

1. Point the CDN at your BautaBase URL, and set `STORAGE_CDN_URL` to the CDN's public address.
2. Public files are already cacheable (`Cache-Control`, `ETag`, `Last-Modified`, `Cache-Tag`, `Surrogate-Key`). Set a bucket's `cache_control` to choose how long.
3. To drop stale copies as soon as a file changes, set `STORAGE_CDN_PROVIDER`:

| Provider     | Settings                                                                       | Purged by                                                                        |
| ------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `cloudflare` | `STORAGE_CDN_ZONE` (zone id), `STORAGE_CDN_TOKEN` (API token with Cache Purge) | URL (image variants expire by their `max-age`; tag purges need Enterprise)       |
| `fastly`     | `STORAGE_CDN_ZONE` (service id), `STORAGE_CDN_TOKEN`                           | Surrogate key (the file and all its image variants)                              |
| `bunny`      | `STORAGE_CDN_TOKEN` (access key)                                               | URL, with a wildcard for image variants                                          |
| `webhook`    | `STORAGE_CDN_API_URL`, optional `STORAGE_CDN_TOKEN` (signs requests)           | Your endpoint receives `{ urls, prefixes, tags }`, signed like database webhooks |

Purges are queued in the database and retried, and several changes are sent together. Storage → S3 & delivery shows the queue and lets you purge a file or a bucket.

## Replication

`STORAGE_REPLICA_BACKEND=s3` (with `STORAGE_REPLICA_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_PREFIX`) or `fs` (with `STORAGE_REPLICA_DIR`) keeps a second copy of the files of buckets marked `replicate`: in another region, another provider, or another disk. Every change is queued in the database and copied (or deleted) shortly after; failures are retried with backoff. **Resync** queues every file of replicated buckets (for the first copy, or after an outage). Files are copied as stored: encrypted files stay encrypted.

To switch to the replica after losing the primary store, point `STORAGE_BACKEND`/`S3_*` at it and restart (or copy it back with `copy-storage`).

## The S3-compatible API

`https://<your server>/storage/v1/s3`, path-style. Region: `S3_REGION` (`us-east-1` by default).

**Access keys** (Storage → S3 & delivery, or `POST /admin/v1/storage/s3-keys`): full storage access like the service role, or **read-only**, or limited to **some buckets**. The secret is shown once and stored encrypted. Keys can be revoked at once.

**As a user**: access key id: anything (e.g. your project name); secret: the anon key; session token: the user's access token. Requests then run as that user, under RLS, exactly like the REST API.

```bash
aws s3 ls s3://avatars --endpoint-url https://api.example.com/storage/v1/s3
aws s3 cp ./big-video.mp4 s3://videos/ --endpoint-url https://api.example.com/storage/v1/s3
```

```js
new S3Client({
  endpoint: 'https://api.example.com/storage/v1/s3',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials,
});
```

Supported: ListBuckets, CreateBucket, DeleteBucket, HeadBucket, GetBucketLocation, GetBucketVersioning, ListObjects (V1 and V2, with delimiters and paging), ListObjectVersions (with paging by key and version), GetObject (ranges, conditions, `versionId`), HeadObject (`versionId` too), PutObject (`If-None-Match: *` too), CopyObject, DeleteObject (`versionId` deletes that version for good, if its lock allows), DeleteObjects, multipart uploads (create, upload part, list parts, list uploads, complete, abort), and presigned URLs. In a versioned bucket, PutObject, GetObject and HeadObject answer with `x-amz-version-id`. Version ids are the ids of the file's contents, the same as in the REST API. Previous versions are for access keys only: user sessions see only the current files. There are no delete markers. A deleted file's last contents are listed as a version that is not the latest. Request bodies are verified: signed chunks (`STREAMING-AWS4-HMAC-SHA256-PAYLOAD`), checksum trailers (CRC32, CRC32C, SHA-1, SHA-256), `x-amz-content-sha256` and `Content-MD5`. Not supported: virtual-hosted addresses, object tags and user metadata (`x-amz-meta-*` is ignored), ACLs and bucket policies (RLS and key scopes take their place), UploadPartCopy. Signed requests are accepted for 15 minutes either side of the server's clock.

## Signed URL keys

Signed download, image and upload URLs are signed with **URL signing keys** (Storage → S3 & delivery, or `/admin/v1/storage/signing-keys`). Until you create one, they are signed with `BAUTA_JWT_SECRET`, shown as the key `legacy`.

- **Rotate**: create a key and activate it. New URLs carry its id; URLs signed by the previous key keep working until they expire or you revoke that key.
- **Revoke** a key to cancel every URL it signed at once, for example after a link leaked. The current key can't be revoked: activate another first.
- Secrets never leave the server. Rotating keys needs `security:write`; changing `BAUTA_JWT_SECRET` is no longer the only way to cancel links.

## Vector buckets

A **vector bucket** holds indexes of embeddings with metadata. Each index has a dimension (as your embedding model makes them, up to 4,096) and a distance: `cosine`, `euclidean` or `dotproduct`. The API has the same operations and JSON as Supabase's vector buckets, at `POST /storage/v1/vector/<Operation>`, and needs a secret key (it is for server code):

| Operation                                                                          | What it does                                                                                  |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `CreateVectorBucket`, `GetVectorBucket`, `ListVectorBuckets`, `DeleteVectorBucket` | Buckets (a bucket must have no indexes to be deleted)                                         |
| `CreateIndex`, `GetIndex`, `ListIndexes`, `DeleteIndex`                            | Indexes; `metadataConfiguration.nonFilterableMetadataKeys` lists keys never filtered          |
| `PutVectors`                                                                       | Add or replace up to 500 vectors: `{key, data: {float32: [...]}, metadata}`                   |
| `GetVectors`, `ListVectors`, `DeleteVectors`                                       | By key; `ListVectors` pages with `nextToken` and splits into `segmentCount` parallel segments |
| `QueryVectors`                                                                     | The `topK` nearest (up to 100), with `filter`, `returnDistance`, `returnMetadata`             |

Filters: `{"genre": "drama", "year": {"$gte": 2020}, "$or": [...]}` with `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$and`, `$or`.

```js
const idx = supabase.storage.vectors.from('embeddings').index('documents');
await idx.putVectors({ vectors: [{ key: 'doc-1', data: { float32: embedding }, metadata: { lang: 'en' } }] });
const { data } = await idx.queryVectors({
  queryVector: { float32: q },
  topK: 5,
  filter: { lang: 'en' },
  returnDistance: true,
});
```

**Speed.** When the [pgvector](https://github.com/pgvector/pgvector) extension is installed in the database, each index gets an HNSW index (up to 2,000 dimensions) and queries use it once it is built. The build runs in the background with `CREATE INDEX CONCURRENTLY`, so writes carry on while it runs and queries use exact search until it is ready; a build that failed or was cancelled is replaced on the next query, and deleting an index drops its HNSW index concurrently too; with a filter, pgvector 0.8 and later keeps scanning until it has `topK` matches. Without pgvector, distances are computed exactly in SQL, which scans the whole index: fine for tens of thousands of vectors. Studio (Storage → Vector buckets) lists buckets and indexes, browses vectors and finds the nearest ones to any of them.

## Analytics buckets

An **analytics bucket** stores [Apache Iceberg](https://iceberg.apache.org/) tables. BautaBase is the Iceberg **REST catalog** at `/storage/v1/iceberg`; engines write the Parquet data files into the bucket through the [S3-compatible API](#the-s3-compatible-api). DuckDB, Spark, Trino, Flink, PyIceberg and Snowflake can all read and write them.

1. Create the bucket: Storage → Analytics buckets, or `POST /admin/v1/storage/analytics-buckets {"name": "lake"}`. It is always private, and is listed apart from ordinary buckets.
2. Create an S3 access key (Storage → S3 & delivery) for the data files.
3. Connect: catalog URI `https://<your server>/storage/v1/iceberg`, warehouse = the bucket's name, token = a secret API key, S3 endpoint `https://<your server>/storage/v1/s3` with path-style addressing.

```python
from pyiceberg.catalog import load_catalog
catalog = load_catalog("bauta", type="rest", uri="https://api.example.com/storage/v1/iceberg",
    warehouse="lake", token=SECRET_KEY, **{"s3.endpoint": "https://api.example.com/storage/v1/s3",
    "s3.access-key-id": S3_KEY_ID, "s3.secret-access-key": S3_SECRET})
table = catalog.create_table("analytics.events", schema=arrow_table.schema)
table.append(arrow_table)
```

The catalog implements config, namespaces (list, create, load, exists, drop, properties), and tables (list, create, staged create, load, exists, commit, drop, drop with purge, rename). Commits are atomic and check their requirements, so two writers can't overwrite each other; the loser gets `409 CommitFailedException` and retries. Every metadata version is written as a file in the bucket, and 64-bit snapshot ids are kept exactly. Studio shows each table's columns, rows, files, size and snapshots, with connection samples for PyIceberg, DuckDB and Spark. Not supported yet: multi-table transactions, views, and vended (temporary) S3 credentials: engines use an S3 access key.

## Importing and migrating from Supabase

Storage → Imports, or `POST /admin/v1/storage/imports`. Imports run in the background with progress; credentials are used for that import only and never stored. Re-running an import skips files already copied (same name and size), so it can be repeated to pick up new files before switching over.

```jsonc
// A whole Supabase project: buckets (with their settings), then every file with its type and cache settings.
{ "type": "supabase", "url": "https://abcd.supabase.co", "service_key": "…", "buckets": ["avatars"] /* optional */ }
// An S3 bucket or folder, from any provider.
{ "type": "s3", "endpoint": "https://s3.eu-west-1.amazonaws.com", "region": "eu-west-1", "bucket": "old-files",
  "prefix": "uploads/", "access_key_id": "…", "secret_access_key": "…", "target_bucket": "files", "target_prefix": "" }
// Files from the web.
{ "type": "url", "bucket": "files", "files": [{ "url": "https://example.com/a.pdf", "name": "docs/a.pdf" }] }
```

Addresses on private or internal networks are refused (as for webhooks; `WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` allows them, e.g. for a MinIO on the same network). A BautaBase server works as a `supabase` source too. Database rows (including `storage.objects` RLS policies) are migrated with your database, not by this tool.

## Logs, usage and analytics

Every request under `/storage/v1` is logged (`storage.access_log`): time, operation (`download`, `upload`, `s3:PutObject`…), bucket and file, status, bytes in and out, duration, role, user, IP, user agent, and cache status for image renders. Entries are written in batches and kept `STORAGE_LOG_RETENTION_DAYS` (30). Turn off with `STORAGE_ACCESS_LOG=false`.

- Storage → **Logs** (`GET /admin/v1/storage/logs`): filter by bucket, file, operation, status (`404` or `4xx`), user, IP, request id and time; export as CSV.
- Storage → **Usage** (`GET /admin/v1/storage/analytics?days=…&bucket=…`): requests, bandwidth and errors per day, stored size over time (snapshotted daily), cache hit rate, usage against quotas per bucket, the largest users, and the slowest operations.

## Download records

A bucket with `download_log: true` (bucket settings → **Record downloads**, or `PUT /storage/v1/bucket/:id`) records every download of one of its files: the time, bucket and file, the user id and role, how it was downloaded (`api`, `signed` URL, `public` URL or `s3`), the bytes sent (for a range request, the range) and the IP address. HEAD requests and `304 Not Modified` answers are not downloads. Records are written in batches to `bauta.storage_downloads`, which no API role can read, and kept `STORAGE_DOWNLOAD_RETENTION_DAYS` (90).

Storage → **Downloads** (`GET /admin/v1/storage/downloads`) lists them newest first, filtered by bucket, file name, user id, IP, how and time. It needs the `logs:read` permission: records name users and IP addresses.

In every bucket, recorded or not, Sentinel counts each user's downloads (each IP's, for downloads without a user). When one reaches `SENTINEL_MASS_DOWNLOAD_THRESHOLD` (500) within `SENTINEL_MASS_DOWNLOAD_WINDOW` seconds (300), it records a `mass_download` security event, once per window, with the user id and the count. Downloads with the service key (Studio, backups, your server code) are not counted. `SENTINEL_MASS_DOWNLOAD_THRESHOLD=0` turns this off.

## Quarantine

Sentinel refuses a file that contains malware (with `SENTINEL_CLAMAV`) or whose content contradicts its type ([uploaded files](security.md#sentinel-detection-layers)). By default the refused file is deleted. With `SENTINEL_UPLOAD_QUARANTINE=true` it is kept in quarantine instead:

- The uploader gets the same 422 answer (`malware_detected` or `content_rejected`), saying the file is kept for review. Nothing is added to the bucket.
- The whole file is kept, as stored (encrypted when the bucket encrypts), in a reserved area of the object store, with a record in `bauta.storage_quarantine`: bucket and name, owner, uploader, size, type, SHA-256, the finding (ClamAV signature or detected content), IP and time. No API role can read either; the Storage API never serves a quarantined file. The quarantine is logged in the audit log (`storage.quarantine`).
- Storage → **Quarantine** lists the files. **Details** shows the metadata; the contents are never served, not even to administrators. **Release** stores the file in its bucket after all (under its name or another), as its uploader's file, without the checks that refused it; the bucket's other rules (size, types, quota, encryption, versioning) still apply. **Delete** removes it for good. Both are logged in the audit log (`storage.quarantine_release`, `storage.quarantine_delete`).
- API: `GET /admin/v1/storage/quarantine` (filters `bucket`, `kind`), `GET /admin/v1/storage/quarantine/:id`, `POST /admin/v1/storage/quarantine/:id/release` (`{ "name": "…", "upsert": false }`) and `DELETE /admin/v1/storage/quarantine/:id`. They need the `storage:quarantine` permission, which `owner`, `admin` and `security` have.

A scan that could not run (ClamAV down, a timeout, a file over `SENTINEL_CLAMAV_MAX_BYTES`) is not a finding: `SENTINEL_CLAMAV_ON_ERROR` still decides, and nothing is quarantined. A file kept that way waits for a scan: only its owner and the service key can read it until the rescan finds it clean (see [security](security.md)). Files over the scan limit stay waiting, so raise `SENTINEL_CLAMAV_MAX_BYTES` (and clamd's `StreamMaxLength`) to at least your largest upload.

## Policies

Storage → **Policies** groups the row level security policies on `storage.objects` by the bucket their `bucket_id = '…'` condition names, with the ones that name no bucket under "Every bucket" and those on other storage tables after them. Each bucket gets policies from templates — anyone can download, signed-in users can download or upload, users manage files in a folder named after their user id (`(storage.foldername(name))[1] = auth.uid()::text`), users replace or delete files they uploaded (`owner`), signed-in users upload images only — and every change shows its SQL before it runs. Public buckets serve downloads by URL without a policy; uploads, changes and listing still need one.

## Why can (or can't) someone access a file?

Storage → **Access**, or `POST /admin/v1/storage/explain` with `bucket`, `name`, `operation` (`select`, `insert`, `update`, `delete`) and `user_id` (or `role: "anon"`). For each RLS policy on `storage.objects`, it shows whether it applies and whether its condition passes for that user, evaluated with the user's claims in a read-only transaction that is rolled back; then it tries the operation itself the same way, to confirm the verdict. It also points out missing privileges, missing files, and public buckets.

## Where files are kept

On the local disk (`STORAGE_DIR`), or in any S3-compatible bucket (`STORAGE_BACKEND=s3`): see [configuration.md](configuration.md#files-in-an-s3-compatible-bucket). `node dist/index.js copy-storage fs s3` moves existing files between them (current files and versions), checking every file. Backups include the files wherever they are, and can be copied off-site: see [backups.md](backups.md#off-site-copies).
