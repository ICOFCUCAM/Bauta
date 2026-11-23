# Design 05: Object storage backends

Register items: RISK-02, STO-04, STO-05, STO-06 (build order #7, stage 1). Stage 2 covers STO-01 (an S3-compatible API) and OPS-07 (backups to a bucket).

## Goal

> Stored files survive the loss of the server, and a project can grow past one disk, by keeping file contents in any S3-compatible bucket, with nothing else changing: the storage API, policies, image transformations, backups and restores behave the same.

## 1. What moves, and what doesn't

| Kept in PostgreSQL (unchanged)                                          | Kept by the object backend       |
| ----------------------------------------------------------------------- | -------------------------------- |
| Buckets, object names, owners, sizes, MIME types, SHA-256, RLS policies | The bytes, under `<bucket>/<id>` |

Because the database stays the source of truth, access control is untouched (RLS decides before a backend is ever called), and a file's id, not its user-chosen name, is the only thing that reaches a disk path or an S3 key.

## 2. The backend interface

`src/storage/backends.ts`: `put`, `get` (stream), `read`, `delete`, `copy`, `deleteBucket`, `list`, `check`, plus a `description` for diagnostics.

- **`FsBackend`:** the previous behaviour (`STORAGE_DIR/<bucket>/<id>`), with writes to a temporary name then a rename.
- **`S3Backend`:** keys `<S3_PREFIX><bucket>/<id>`. Copies and moves use server-side `CopyObject` (no download), and `deleteBucket` lists the bucket's prefix and deletes each key.

The image-transformation cache stays on the local disk (`STORAGE_DIR/.transforms`) in both cases: it is regenerable and read on every request.

## 3. The S3 client

`src/storage/s3.ts`, about 200 lines and no SDK: AWS Signature Version 4 (checked against AWS's published test vectors), virtual-hosted or path-style URLs, `PutObject`, `GetObject` (streamed), `HeadObject`, `DeleteObject`, `CopyObject` (including S3's "200 with an error document" case), `ListObjectsV2` with continuation, and `HeadBucket`. Errors carry S3's code and message. Payloads are signed (SHA-256), not sent as `UNSIGNED-PAYLOAD`.

Why no SDK: the AWS SDK adds dozens of packages to the server's dependency tree for six operations, and the operations used here are the ones every S3-compatible service implements.

## 4. Configuration and start-up

`STORAGE_BACKEND=s3` with `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE`, `S3_PREFIX`. Validation reports every missing setting at once; production requires an `https` endpoint. The server checks the bucket (`HeadBucket`) before listening, and refuses to start with the endpoint and S3's reason, rather than failing on the first upload. Diagnostics run the same check (`object-storage`).

## 5. Backups and restores

- **Backup:** with a bucket, the backup lists the objects and streams each into `storage.tar` through a small ustar writer (`src/backup/tar.ts`), one object in memory at a time. The archive is standard (`tar -tf` reads it), so the restore test and every existing check work unchanged.
- **In-place restore:** reads the archive (ustar, GNU long names and pax headers, so archives made by `tar` from a folder work too), uploads every file, then deletes the objects that are not in the backup. The safety backup taken first holds anything deleted.
- **Restore into a new database:** files go to a new local folder, as before; `copy-storage fs s3` with a new `S3_PREFIX` puts them in a bucket.

## 6. Moving between backends

`node dist/index.js copy-storage <fs|s3> <fs|s3>` (`src/storage/migrate.ts`): for every row in `storage.objects`, skip it if the destination already has matching contents; otherwise read it from the source, check it against the SHA-256 recorded at upload, write it, read it back and check again. It reports missing and damaged files (and exits 1) instead of copying them, and never modifies the source. Running it again after switching picks up files uploaded in between.

## 7. Self-hosted object storage (STO-05)

The register asked for a MinIO backend. MinIO's open-source edition is no longer maintained or distributed as a ready-to-run server, so Stopalava does not depend on it. Any self-hosted S3-compatible service works through the same backend with `S3_FORCE_PATH_STYLE=true` (Garage, SeaweedFS, Ceph RGW, or an existing MinIO). Bundling one into `stopalava deploy init` is left for later (the item stays partial).

## 8. Testing

- **Unit:** Signature V4 against AWS's test vectors; tar round trips, including names over 100 bytes and archives made by GNU `tar`.
- **Integration** (`test/integration/storage-s3.test.ts`): the whole storage API, image transformations, a backup with its restore test, an in-place restore that brings back a deleted file and removes a stray one, bucket deletion, `copy-storage` (including a re-run and a missing file), diagnostics, and refusal to start with wrong credentials.
- **Two S3 implementations:** locally, an in-process server that verifies every request's signature and pages listings two keys at a time (to exercise continuation); in CI, also Adobe S3Mock as a service container (`TEST_S3_ENDPOINT`).

## Not in this stage

- Multipart upload (files above 5 GB, resumable uploads): uploads are capped by `MAX_UPLOAD_BYTES` (50 MB by default).
- Redirecting downloads to presigned bucket URLs (they are proxied, so RLS and the security headers apply).
- Server-side encryption settings (use the bucket's default encryption).
