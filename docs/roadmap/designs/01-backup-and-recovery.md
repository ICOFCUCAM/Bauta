# Design 01: Backup and recovery

Register items: RISK-03, OPS-01 to OPS-07, OPS-31, DB-32, DB-33, ST-DB-13, X-03, X-08 (build order #1).

## Goal

> Every production project has a verified recovery path. Not merely a backup file: a verified, tested restore.

## What a backup contains

| Part          | How                                                                                                                                 | Why                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Database      | `pg_dump` in custom format, taken from an **exported snapshot**                                                                     | Includes auth, storage metadata, functions, secrets (still encrypted), webhooks, schedules, Sentinel state and your own tables |
| Row counts    | Exact per-table counts computed **inside the same snapshot**                                                                        | Lets verification prove the restored data is complete, not just that a file exists                                             |
| Storage files | `tar` of `STORAGE_DIR`, without the regenerable image cache                                                                         | Object rows and files reference each other; they must be backed up together                                                    |
| Manifest      | JSON: id, time, Stopalava and PostgreSQL versions, applied migrations, per-file size and SHA-256, row counts, encryption parameters | Integrity checks and restore planning without reading the archives                                                             |

Function code and secrets live in the database, so they are covered by the database part. Configuration (environment variables) is deliberately **not** backed up: it contains secrets that belong in the operator's secret manager.

## Consistency

A REPEATABLE READ transaction exports a snapshot (`pg_export_snapshot()`). `pg_dump --snapshot` dumps exactly that snapshot, and the row counts are computed in the same transaction, so the counts match the dump exactly even while the application keeps writing. Storage files are archived after the database dump; files uploaded in between are extra files without rows, which is harmless.

## Encryption and integrity

- With `BACKUP_ENCRYPTION_KEY` set, every file is encrypted with AES-256-GCM. The key is derived from the passphrase with scrypt and a random per-backup salt, and each file has its own random IV. GCM's authentication tag makes any tampering fail decryption.
- Every file's SHA-256 is recorded in the manifest and checked before restore and during verification.
- The key is never stored with the backup. Losing it means losing the backups, and the docs say so plainly.
- In production, unencrypted backups raise a posture finding.

## Verification (the restore test)

After each backup, if `BACKUP_VERIFY` is on (the default):

1. Check the SHA-256 of every file, which also proves the encrypted files decrypt.
2. Restore the database into a temporary database (`stopalava_verify_<id>`).
3. Compare every table's row count with the manifest, and check the migrations table matches.
4. List the storage archive and compare the file count with the manifest.
5. Drop the temporary database, then record the result, the duration (a measured restore time, i.e. the RTO) and any differences.

This needs the database user to have `CREATEDB`. Without it, verification reports "skipped" with the reason; it never claims success it didn't check.

## Restore

| Mode                       | What happens                                                                                                                                                                                                                                                                               | When to use                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| **New database** (default) | Restores into a new database on the same server, plus storage files into a new directory. Nothing running is touched. The operator then points `DATABASE_URL` and `STORAGE_DIR` at them.                                                                                                   | The safe default; also for inspection |
| **In place**               | 1) Takes a safety backup. 2) Turns on maintenance mode (the API answers 503 except health and admin). 3) Restores with `pg_restore --clean --if-exists --single-transaction`, so a failure changes nothing. 4) Swaps storage files, keeping the old directory. 5) Leaves maintenance mode. | Recovering a live project             |

In-place restore requires typing the backup id to confirm, is audited, and only one restore or backup runs at a time across all servers (a PostgreSQL advisory lock).

## Scheduling and retention

- `BACKUP_SCHEDULE`: cron in UTC (default `@daily`). Every server checks once a minute; an advisory lock ensures one server runs each backup.
- `BACKUP_RETENTION_COUNT` (default 7) and `BACKUP_RETENTION_DAYS` (default 30): older backups are deleted, but the most recent verified backup is never deleted.
- Manual backups are kept until deleted or pruned by count.

## Where backups go

This stage: a local directory (`BACKUP_DIR`), which should be a different disk or a mounted network volume. S3-compatible destinations (S3, R2, B2, MinIO) come with the storage backend work (build order #7) and reuse the same manifest format.

## Point-in-time recovery (stage 2, v0.12.0)

PITR needs continuous WAL. Stopalava manages it for self-hosted PostgreSQL; managed services (RDS, Cloud SQL…) provide their own.

- **Streaming.** A leader elected by advisory lock (per database) runs `pg_receivewal --synchronous --no-loop` through a replication slot (`PITR_SLOT`), supervised with exponential backoff. The slot guarantees no gap while the receiver restarts; the posture audit warns when it stops or is left behind, because it makes the server keep WAL.
- **Archive.** Completed segments are gzip-compressed and AES-256-GCM-encrypted into `pitr/wal` (key derived once per archive with a stored salt). The newest completed segment stays in the stream folder because `pg_receivewal` resumes from the files it finds.
- **Base backups.** `pg_basebackup --format=tar --gzip --wal-method=none` to stdout, encrypted and checksummed like regular backups. `start_lsn` and `end_lsn` bracket it conservatively (`pg_current_wal_lsn()` before and after), and `consistent_at` is the server clock after it finishes: recovery targets must be later.
- **Recovery.** A marker row is written and the slot's `restart_lsn` must pass it, so the WAL reaches beyond the target. The newest base backup before the target is extracted (checksum verified). Every segment from its start is copied, from the archive and the live stream folder (the `.partial` segment too, so the last seconds are recoverable), and the copy fails on any gap. `recovery.signal` is written, with `restore_command` pointing at a folder inside the data directory (portable), `recovery_target_time` in PostgreSQL's own format with microseconds, and `recovery_target_action = 'promote'`.
- **Restore points** are rows in `stopalava.recovery_points` committed in their own transaction: recovering to `created_at` (to the microsecond) gives the state just before the row.
- **Drills** write marker A, read the server clock, wait 50 ms, write marker B, recover to the clock reading, start the copy with same-version server binaries (private socket, `hot_standby=off`, small `shared_buffers`), and require A present and B absent. A drill that can't start a server (no binaries, or running as root) reports **skipped**, never passed.
- **Retention.** Keep every base backup inside `PITR_RETENTION_DAYS` plus the newest one before it, and only the WAL from the oldest kept base backup's start.

## Visibility

- Admin API: `/admin/v1/backups` (list, create, show, verify, restore, delete), all audited.
- Studio: a Backups page (status, schedule, size, verification and restore time, actions) and a "Last backup" item on the overview.
- Sentinel posture audit: backups disabled, no backup within twice the schedule interval, last verification failed, unencrypted in production, backups on the same disk as the database.
- Prometheus: `stopalava_backup_last_success_timestamp_seconds`, `stopalava_backup_last_verify_success`, `stopalava_backup_size_bytes`, `stopalava_pitr_streaming`, `stopalava_pitr_last_wal_timestamp_seconds` and `stopalava_pitr_slot_retained_bytes`.

## Tools

`pg_dump`, `pg_restore` and `tar` must be available, and `pg_dump` must be at least the server's major version. The Docker image installs the PostgreSQL 17 client tools from the PostgreSQL project's repository (newer `pg_dump` can dump older servers). `PG_BIN_DIR` overrides where they are found.
