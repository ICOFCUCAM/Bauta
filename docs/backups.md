# Backups and recovery

Stopalava backs up your database **and** your stored files together, and then **proves each backup works** by restoring it into a temporary database and checking that every table has the right number of rows. A backup you can't restore doesn't protect you; one that has passed a restore test does.

## Turn it on

Backups are on by default and run daily at 00:00 UTC. For production, set at least:

```bash
BACKUP_DIR=/mnt/backups                  # another disk or a mounted network volume, not the database disk
BACKUP_ENCRYPTION_KEY=<a long random passphrase>
```

Keep a copy of `BACKUP_ENCRYPTION_KEY` somewhere safe and separate, such as a password manager or secret store. **Without it, encrypted backups cannot be restored**, and Stopalava cannot recover it for you.

| Setting                  | Default                                 | Meaning                                                                                                                                                                    |
| ------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_ENABLED`         | `true`                                  | Scheduled backups and the backup API                                                                                                                                       |
| `BACKUP_SCHEDULE`        | `@daily`                                | When to back up: 5-field cron in UTC (`0 3 * * *` is every night at 03:00), `@hourly`, `@daily`, `@weekly`, or `off` for manual only                                       |
| `BACKUP_DIR`             | `./backups` (`/data/backups` in Docker) | Where backups are written. With several servers, all of them must share this folder.                                                                                       |
| `BACKUP_RETENTION_COUNT` | `7`                                     | How many backups to keep                                                                                                                                                   |
| `BACKUP_RETENTION_DAYS`  | `30`                                    | Delete backups older than this                                                                                                                                             |
| `BACKUP_VERIFY`          | `true`                                  | Test-restore every backup                                                                                                                                                  |
| `BACKUP_ENCRYPTION_KEY`  | —                                       | Encrypt backups (AES-256-GCM). Recommended; Sentinel flags its absence in production.                                                                                      |
| `PG_BIN_DIR`             | on `PATH`                               | Folder with `pg_dump` and `pg_restore`. They must be at least as new as your PostgreSQL server. The Docker image includes version 17, which works for PostgreSQL 14 to 17. |

Retention never deletes the newest backup, or the newest one that passed its restore test.

## What is in a backup

- **The whole database:** your tables, users and sessions, storage metadata, Edge Functions and their secrets (which stay encrypted), webhooks, schedules, security state and the audit log. It is taken from a single consistent snapshot, so the backup is coherent even while the app keeps writing.
- **Exact row counts** for every table, computed in that same snapshot.
- **All stored files** (`STORAGE_DIR`), except the image-resizing cache, which is rebuilt as needed.
- **A manifest:** versions, applied migrations, and each file's size and SHA-256.

Not included: environment variables. They hold secrets that belong in your secret manager.

Each backup is a folder in `BACKUP_DIR` named after its UTC start time, for example `20261123T030001Z-3f9a1c/`. It holds `manifest.json`, `status.json`, `database.dump[.enc]` and `storage.tar[.enc]`.

## The restore test

After every backup (and whenever you click **Run restore test**), Stopalava:

1. Checks every file against its SHA-256. For encrypted files, this also proves they decrypt.
2. Restores the database into a temporary database.
3. Compares every table's row count, and the migrations, with the manifest.
4. Checks that the file archive holds every file.
5. Drops the temporary database, then records the result and how long the restore took (your measured recovery time).

The database user needs permission to create databases (`CREATEDB`) for step 2. Without it, the test reports **skipped** and says why; it never reports a pass it didn't check.

## Restoring

From **Studio → Backups → Restore…**, or the API:

| Mode                                  | What happens                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Into a new database** (recommended) | Creates a new database and a new storage folder from the backup. Nothing running is touched. Check the data, then point `DATABASE_URL` and `STORAGE_DIR` at them and restart.                                                                                                                                                                                                                                       |
| **In place**                          | 1) Takes a safety backup of the current state. 2) Pauses the API: requests get `503` with `Retry-After`, while health checks, Studio and the backup API keep working. 3) Restores the database in a single transaction, so if anything fails nothing changes. 4) Swaps in the backup's files, keeping the current ones in `STORAGE_DIR/.before-restore-<time>`. 5) Resumes. You must type the backup id to confirm. |

```bash
curl -X POST $URL/admin/v1/backups/20261123T030001Z-3f9a1c/restore \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"mode": "new_database", "database": "app_restored"}'
```

Notes:

- An in-place restore replaces data changed after the backup was taken. Tables created after the backup stay, but are not emptied.
- With several servers, scale down to one before an in-place restore. Only the server doing the restore pauses its API.
- Only one backup, restore test or restore runs at a time across all servers.

## API

| Method & path                         | Description                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /admin/v1/backups`               | Settings, any running operation, and all backups                                           |
| `POST /admin/v1/backups`              | Back up now → `202 {id}`; follow it with `GET /admin/v1/backups/{id}`                      |
| `GET /admin/v1/backups/{id}`          | State, manifest, restore-test result and restore history                                   |
| `POST /admin/v1/backups/{id}/verify`  | Run the restore test again                                                                 |
| `POST /admin/v1/backups/{id}/restore` | `{mode: "new_database", database?, storage_dir?}` or `{mode: "in_place", confirm: "<id>"}` |
| `DELETE /admin/v1/backups/{id}`       | Delete a backup                                                                            |

All of these need the service key, and every action is written to the audit log.

## Monitoring

- **Studio:** the Backups page and the Overview's "Last backup" line.
- **Sentinel's posture audit** warns when backups are off, when the last successful backup is more than two days old, when the latest restore test failed, and when production backups aren't encrypted.
- **Prometheus metrics:**
  - `stopalava_backup_last_success_timestamp_seconds`
  - `stopalava_backup_last_verify_success`: 1 passed, 0 failed, -1 never tested
  - `stopalava_backup_size_bytes`

  Alert on `time() - stopalava_backup_last_success_timestamp_seconds > 2 * 86400` and on `stopalava_backup_last_verify_success == 0`.

## Point-in-time recovery

Daily backups let you go back to the moment of a backup. To recover to any second (for example, just before a mistaken `DELETE`), PostgreSQL needs continuous WAL archiving, which is set up on the database server:

- **Managed PostgreSQL** (AWS RDS, Google Cloud SQL, Azure, Neon and others) offers it as a setting. Turn it on there.
- **Self-managed PostgreSQL:** use a dedicated tool such as [pgBackRest](https://pgbackrest.org) or [WAL-G](https://github.com/wal-g/wal-g) alongside Stopalava's backups.

Built-in, Stopalava-managed point-in-time recovery is the next stage of this work (see the [roadmap register](roadmap/REGISTER.md), items OPS-04 and DB-33).

## Off-site copies

Keep at least one copy of `BACKUP_DIR` away from the server, for example with a nightly `rclone sync` to object storage. Backups are encrypted when `BACKUP_ENCRYPTION_KEY` is set, so they are safe to store with any provider. Built-in S3-compatible destinations are planned with the storage backends (roadmap item #7).
