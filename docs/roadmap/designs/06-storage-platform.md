# Design 06: The storage platform

Register items: STO-01 to STO-23 (except STO-05's bundled service), ST-STO-01 to ST-STO-11, OPS-07 (build order #7, stage 2). The user guide is [docs/storage.md](../../storage.md).

## Goal

> Everything a team expects from managed object storage (S3 tools, resumable uploads, versions, retention, quotas, lifecycle, encryption, CDN, replication, analytics, migration from Supabase), with the guarantees of the rest of Stopalava: RLS decides access, nothing half-written is ever visible, and every rule is enforced in one place.

## 1. One write path

Every write and delete (REST, TUS, S3, imports, lifecycle rules, version restores) goes through `StorageEngine` (`src/storage/engine.ts`):

1. Check the bucket's per-file rules (size, type), with the declared size when known.
2. Store the contents under a **new id**, hashing as they stream (SHA-256 for integrity and ETags, MD5 for S3 clients), encrypting if the bucket asks for it.
3. In one transaction **as the caller** (RLS applies): lock the name (advisory lock), check quotas (`storage.check_quota`, under a row lock on the bucket's usage), then insert the row, or move the existing row to the new id.
4. On failure, delete the new contents; on success, delete the replaced contents unless the database kept them as a version.
5. Tell listeners (replication, CDN) what changed.

Why a new id per content: a replace is atomic (readers see the old file or the new one, never a mix), the old file can become a version without copying it, and a failed transaction can't damage the current file.

## 2. Rules enforced by the database

Triggers on `storage.objects` (migration 0015), so they also apply to SQL, and not just the API:

| Trigger                           | Does                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `objects_retention`               | Sets `retain_until` from the bucket; refuses delete/replace/rename while retained or on legal hold (`SL423` → HTTP 423). Governance bypass only for server roles with `storage.bypass_governance` set. |
| `objects_versions`                | Archives the replaced or deleted row to `storage.object_versions` in versioned buckets                                                                                                                 |
| `objects_usage`, `versions_usage` | Keep `storage.bucket_stats` (files, bytes, versions) current for quotas and dashboards                                                                                                                 |

The trigger functions are `SECURITY DEFINER` with a fixed `search_path`: they must see the bucket's settings whatever the caller can see.

## 3. Uploads in parts

`storage.uploads` and `storage.upload_parts`, with part contents in the object backend under the reserved `.uploads` area (excluded from listings, backups and copies). Any server can continue an upload. TUS appends one part per PATCH; S3 multipart stores numbered parts and completes with the listed ones (S3's rules: ascending order, matching ETags, 5 MiB minimum except the last). Completion streams the parts through the engine, so the whole file gets the usual checks. Permission and bucket rules are checked when the upload starts, so a refused upload doesn't transfer gigabytes first.

## 4. The S3-compatible API

`src/storage/s3-api.ts`: Signature V4 verification from the request exactly as sent (raw path and query), header and presigned forms, a 15-minute window. Bodies are never parsed by Fastify; they are streamed and verified (`src/storage/s3-chunked.ts`): signed chunks against the chained signatures, checksum trailers, `x-amz-content-sha256`, `Content-MD5`. The chunk decoder is tested against the example in AWS's documentation, and the API against the official AWS SDK (including lib-storage multipart uploads and presigned URLs).

Credentials: S3 keys are service-level (optionally read-only or limited to buckets), with secrets sealed by the server key. A user's session works too (secret = anon key, session token = the user's JWT), and then RLS applies as with the REST API.

## 5. Encryption

`src/storage/crypto.ts`: envelope encryption, per-file data key, AES-256-GCM over 64 KiB segments with the STREAM nonce construction (prefix ‖ counter ‖ last flag), so ranges decrypt only the segments they cover, and truncation or reordering fails authentication. Key providers: local keys (with rotation: new files use the first, any listed key decrypts) and AWS KMS (`GenerateDataKey`/`Decrypt`, signed for the `kms` service, five-minute cache of unwrapped keys). Byte copies keep working because each file carries its wrapped key; plain files copied into an encrypting bucket are re-encoded.

## 6. Background work

`src/storage/workers.ts`: lifecycle rules run on one server at a time (advisory lock); replication and CDN purges are queues in PostgreSQL claimed with `FOR UPDATE SKIP LOCKED`, retried with exponential backoff (up to an hour). Engine listeners only enqueue, so a slow CDN or replica never slows an upload.

## 7. Observability and debugging

- `storage.access_log`: buffered (2 s or 500 entries), batch-inserted; operation names derived from routes (`download`, `s3:PutObject`...); `storage.usage_daily` snapshots for growth charts.
- The policy debugger evaluates each policy's expression with the user's claims (`request.jwt.claims`) against the row in a read-only transaction, then attempts the real operation as the user and rolls it back: if the two disagree (policies reading other tables, triggers), the answer says so.

## 8. Imports

`src/storage/import.ts`: URL, S3 and Supabase sources; background jobs in `storage.jobs`; secrets kept in memory only; outbound requests through a guarded fetch that checks every resolved address at connect time (DNS rebinding) and re-checks each redirect. A server stopped mid-import marks the job failed at start-up; re-running skips files already copied.

## 9. Off-site backups (OPS-07)

`src/backup/offsite.ts`: after each backup, the folder is streamed to `BACKUP_S3_*` (multipart for large files), sizes are checked, `status.json` last; retention and deletion follow the local backups; `fetch` brings a copy back and checks it against its manifest.

## Not in this stage

- A bundled self-hosted object store in `deploy init` (STO-05 stays partial).
- S3: virtual-hosted addressing, object tags, user metadata, ACLs/bucket policies, UploadPartCopy, object lock headers over S3 (retention is managed through the REST API and Studio).
- Point-in-time recovery of stored files (versioning covers most of the need; X-03 stays partial).
- Antivirus scanning, and thumbnails for documents (PDF, office files).
