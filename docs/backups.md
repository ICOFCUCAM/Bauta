# Backups and recovery

BautaBase backs up your database **and** your stored files together, and then **proves each backup works** by restoring it into a temporary database and checking that every table has the right number of rows. A backup you can't restore doesn't protect you; one that has passed a restore test does.

## Turn it on

Backups are on by default and run daily at 00:00 UTC. For production, set at least:

```bash
BACKUP_DIR=/mnt/backups                  # another disk or a mounted network volume, not the database disk
BACKUP_ENCRYPTION_KEY=<a long random passphrase>
```

Keep a copy of `BACKUP_ENCRYPTION_KEY` somewhere safe and separate, such as a password manager or secret store. **Without it, encrypted backups cannot be restored**, and BautaBase cannot recover it for you.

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

The schedule and retention (`BACKUP_SCHEDULE`, `BACKUP_RETENTION_COUNT`, `BACKUP_RETENTION_DAYS`, and for point-in-time recovery `PITR_BASE_SCHEDULE` and `PITR_RETENTION_DAYS`) are also runtime settings: Backups → **Change schedule**, or Project settings → Backups. A change applies at once on every server (the next run is worked out again) and is in the audit log; the environment value comes back with **Reset**.

Retention never deletes the newest backup, or the newest one that passed its restore test. Safety backups (taken just before an in-place restore or an upgrade) are not counted in `BACKUP_RETENTION_COUNT`, so they never push out a backup you may want to restore; they expire after `BACKUP_RETENTION_DAYS`.

## What is in a backup

- **The whole database:** your tables, users and sessions, storage metadata, Edge Functions and their secrets (which stay encrypted), webhooks, schedules, security state and the audit log. It is taken from a single consistent snapshot, so the backup is coherent even while the app keeps writing.
- **Exact row counts** for every table, computed in that same snapshot.
- **All stored files** (`STORAGE_DIR`, or the S3 bucket with `STORAGE_BACKEND=s3`), except the image-resizing cache, which is rebuilt as needed. Files in a bucket are streamed into the backup, so it stays complete if the bucket is lost.
- **A manifest:** versions, applied migrations, and each file's size and SHA-256.

Not included: environment variables. They hold secrets that belong in your secret manager.

Each backup is a folder in `BACKUP_DIR` named after its UTC start time, for example `20261123T030001Z-3f9a1c/`. It holds `manifest.json`, `status.json`, `database.dump[.enc]` and `storage.tar[.enc]`.

## The restore test

After every backup (and whenever you click **Run restore test**), BautaBase:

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

- For an **exact** restore (objects created after the backup removed too), stop the API and run `node dist/index.js restore-backup <id>`. It restores into a fresh database and swaps names, keeping the replaced database as `<name>_before_<time>`. Upgrades use this as their last-resort rollback.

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
| `DELETE /admin/v1/backups/{id}`       | Delete a backup (and its off-site copy)                                                    |
| `GET /admin/v1/backups/offsite`       | Backups in the off-site bucket, and whether each is also on this server                    |
| `POST /admin/v1/backups/{id}/offsite` | Copy a backup off-site now                                                                 |
| `POST /admin/v1/backups/{id}/fetch`   | Download an off-site backup to this server                                                 |

All of these need the service key, and every action is written to the audit log.

## Monitoring

- **Studio:** the Backups page and the Overview's "Last backup" line.
- **Sentinel's posture audit** warns when backups are off, when the last successful backup is more than two days old, when the latest restore test failed, and when production backups aren't encrypted.
- **Prometheus metrics:**
  - `bauta_backup_last_success_timestamp_seconds`
  - `bauta_backup_last_verify_success`: 1 passed, 0 failed, -1 never tested
  - `bauta_backup_size_bytes`

  Alert on `time() - bauta_backup_last_success_timestamp_seconds > 2 * 86400` and on `bauta_backup_last_verify_success == 0`.

## Point-in-time recovery

Daily backups take you back to the moment of a backup. Point-in-time recovery (PITR) takes you back to **any second**, for example just before a mistaken `DELETE` or a bad migration, losing nothing that happened before it.

### How it works

1. **WAL streaming.** One BautaBase server (elected through an advisory lock; another takes over if it stops) runs `pg_receivewal`. Every change PostgreSQL writes arrives in `BACKUP_DIR/pitr/stream` as it happens, flushed on each write. A replication slot makes the database server keep WAL until it has been received, so nothing is lost while a receiver restarts.
2. **WAL archive.** Completed WAL segments are compressed into `BACKUP_DIR/pitr/wal`, and encrypted with `BACKUP_ENCRYPTION_KEY` when it is set.
3. **Base backups.** `pg_basebackup` copies the whole PostgreSQL server (every database on it) on `PITR_BASE_SCHEDULE`, weekly by default. The first one is taken as soon as WAL streams. Recovery starts from a base backup and replays WAL from there.
4. **Recovery.** BautaBase prepares a complete PostgreSQL data directory: it extracts the newest base backup taken before your target, copies every WAL segment needed (checking there are no gaps), and configures it to replay to the target time, stop, and open. **Nothing running is touched:** you start PostgreSQL on that directory, check the data, then switch over.
5. **Off-site.** With an [off-site bucket](#off-site-copies) set, the WAL archive, the base backups and the key salt (`key.json`, never the key) are copied to `<BACKUP_S3_PREFIX>pitr/` as they are written. See [Point-in-time recovery off-site](#point-in-time-recovery-off-site).
6. **Drills.** A recovery drill writes two marker rows 50 ms apart, recovers to the moment between them into a temporary directory, starts PostgreSQL on it, and checks that the first marker is there and the second is not. That proves recovery is exact, and measures how long it takes.

### Turn it on

```bash
PITR_ENABLED=true
BACKUP_ENCRYPTION_KEY=<a long random passphrase>     # strongly recommended
```

The database server needs three things:

| Requirement                                                    | How                                                                                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A role with `REPLICATION`                                      | `ALTER ROLE bauta REPLICATION;` or a separate role in `PITR_REPLICATION_URL`                                                                                                                              |
| `pg_hba.conf` allows replication connections                   | a line such as `host replication bauta 10.0.0.0/8 scram-sha-256`, then `SELECT pg_reload_conf();`. The Docker Compose file adds one when the database volume is created (`scripts/allow-replication.sh`). |
| `wal_level = replica` (or `logical`) and `max_wal_senders` ≥ 2 | These are PostgreSQL's defaults                                                                                                                                                                           |

| Setting                | Default        | Meaning                                                                      |
| ---------------------- | -------------- | ---------------------------------------------------------------------------- |
| `PITR_ENABLED`         | `false`        | Stream WAL and take base backups                                             |
| `PITR_REPLICATION_URL` | `DATABASE_URL` | Connection for `pg_receivewal` and `pg_basebackup`                           |
| `PITR_SLOT`            | `bauta_pitr`   | Replication slot name (one per BautaBase project on the same server)         |
| `PITR_BASE_SCHEDULE`   | `@weekly`      | Cron (UTC) for base backups. More often means faster recovery and more disk. |
| `PITR_DRILL_SCHEDULE`  | `@weekly`      | Cron (UTC) for recovery drills. `off`: only when someone starts one.         |
| `PITR_RETENTION_DAYS`  | `7`            | How far back recovery must be possible                                       |

Point-in-time recovery uses `BACKUP_DIR`, `BACKUP_ENCRYPTION_KEY` and `PG_BIN_DIR` from the backup settings. **Disk:** plan for two or three base backups (each roughly the size of the whole PostgreSQL server, compressed) plus all WAL written in `PITR_RETENTION_DAYS`.

**Why this is not a switch in Studio.** Turning point-in-time recovery on starts a replication connection and creates a replication slot. That needs the database changes above (some only take effect after a PostgreSQL restart), and a slot left behind by switching it off makes the database server keep WAL until someone drops it. So `PITR_ENABLED` stays an environment setting. While it is off, the Backups page checks the database (`wal_level`, `max_wal_senders`, free replication slots, the role's `REPLICATION` right) and lists the exact steps still needed, then: set `PITR_ENABLED=true` on every server and restart. `GET /admin/v1/backups/pitr` returns the same checks as `readiness`.

> **Managed PostgreSQL** (AWS RDS, Cloud SQL, Azure, Neon and others) usually doesn't allow outside replication connections, but has point-in-time recovery built in: turn it on there instead.

### Restore to a moment

**Recover to a moment…** (or **Recover to this point…** next to a restore point) can finish the job itself:

- **Restore into a new database** leaves the live data alone: BautaBase recovers to the moment, starts PostgreSQL on the recovered copy, dumps it and restores the dump into a new database (`<database>_pitr_<id>`, or the name you give). Copy what you need back with SQL, or compare.
- **Restore in place** puts every table back to that moment: a safety backup is taken first, then the dump is restored in one transaction with the API paused, so a failure changes nothing. Changes made after the moment are gone (they are still in the safety backup).

```bash
curl -X POST $URL/admin/v1/backups/pitr/restore -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"target_time": "2026-11-23T14:05:00Z", "mode": "in_place", "confirm": "restore"}'
```

Restoring runs the recovered database, so like drills it needs PostgreSQL server binaries of the same major version and must not run as root (see [Drills](#drills)); otherwise it is refused with the reason (`pitr_restore_unavailable`) and you prepare a folder and switch over by hand, as below. Stored files are not rewound. Progress and the result are in the recoveries list (`GET /admin/v1/backups/pitr/recoveries/{id}`, `kind: "restore"`). Needs `backups:restore`; audited as `pitr.restore`.

### Recover by hand

1. In **Studio → Backups → Point-in-time recovery**, click **Recover to a moment…** and pick the time (in your browser's time zone), or **Recover to this point…** next to a restore point, then **Prepare a folder and switch over by hand**.

   With the API:

   ```bash
   curl -X POST $URL/admin/v1/backups/pitr/recover -H "apikey: $SERVICE_ROLE_KEY" \
     -H 'content-type: application/json' -d '{"target_time": "2026-11-23T14:05:00Z"}'
   ```

   The time must include a time zone, so a recovery can't land an hour off.

2. BautaBase prepares the directory (by default `BACKUP_DIR/pitr/recovered/<id>`), with a `RECOVERY.md` that explains the next steps.
3. Start PostgreSQL of the **same major version** on it, on a spare port, as the user that owns the folder. It replays to the target, logs `recovery stopping before commit…`, and opens.
4. Check the data. Then stop BautaBase and the old database, and either run PostgreSQL on the recovered directory instead (for Docker, copy it into the database volume, owned by `postgres`, mode `0700`) or point `DATABASE_URL` at it. Start BautaBase and take a new base backup: a recovered server starts a new timeline.

**Restore points** mark moments by name ("before the pricing migration"). Create one in Studio, or with `POST /admin/v1/backups/pitr/points {"name": "…"}`, just before a risky change. Recovering to a point gives the database exactly as it was just before the point was written.

Stored files are not part of point-in-time recovery: keep the current `STORAGE_DIR`, or restore the files from the regular backup closest to the target.

### Drills

The whole recovery plan (levels of protection, scenarios, rehearsals, and the measured RPO and RTO in Studio) is in [Disaster recovery](operations/disaster-recovery.md).

Drills run on `PITR_DRILL_SCHEDULE` (weekly by default), on the server that streams WAL, once a base backup exists and while WAL is streaming; a scheduled drill is marked `scheduled: true`, and the next one is due a schedule step after it (`next_drill_at` in the PITR status). Start one any time with **Run recovery drill**, or `POST /admin/v1/backups/pitr/drill`. The drill starts PostgreSQL itself, so it needs PostgreSQL server binaries of the same major version on the BautaBase host (`postgres` and `pg_ctl`, in `PG_BIN_DIR`, `/usr/lib/postgresql/<version>/bin` or on `PATH`), and must not run as root. Without them, the drill still prepares and checks the recovery, and reports **skipped** with the reason. The Docker image includes only the client tools; run drills from a host with the server binaries, or extend the image.

### Monitoring PITR

- Studio shows whether WAL is streaming, the recoverable window, the last WAL received and how much WAL the database server is keeping for the slot.
- The posture audit flags WAL streaming stopped for 5 minutes, no base backup, a failed drill, and a leftover slot after PITR is turned off (it makes the database server keep WAL until its disk fills up; drop it from Studio or with `DELETE /admin/v1/backups/pitr/slot`).
- Alert rules (Observability → Alerts) for `pitr_streaming`, `wal_slot_retained_bytes`, `replica_lag_bytes` and `drill_age_days` page someone when the stream stops, WAL piles up on the database server, a replica falls behind, or no drill has passed for too long. See [Alerts](observability.md).
- Prometheus: `bauta_pitr_streaming`, `bauta_pitr_last_wal_timestamp_seconds` and `bauta_pitr_slot_retained_bytes`. Alert on `bauta_pitr_streaming == 0` for 5 minutes.

### API

| Method & path                                | Description                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/backups/pitr`                 | Settings, stream, slot, recoverable window, base backups, recoveries, restore points                                             |
| `POST /admin/v1/backups/pitr/base`           | Take a base backup now → `202 {id}`                                                                                              |
| `DELETE /admin/v1/backups/pitr/base/{id}`    | Delete a base backup                                                                                                             |
| `POST /admin/v1/backups/pitr/points`         | Create a restore point `{name}`                                                                                                  |
| `POST /admin/v1/backups/pitr/recover`        | `{target_time}` or `{point_id}`, optional `directory` (absolute) → `202 {id}`                                                    |
| `POST /admin/v1/backups/pitr/restore`        | `{target_time}` or `{point_id}`, `mode` (`new_database`, `in_place` with `confirm: "restore"`), optional `database` → `202 {id}` |
| `POST /admin/v1/backups/pitr/drill`          | Run a recovery drill → `202 {id}`                                                                                                |
| `GET /admin/v1/backups/pitr/recoveries/{id}` | One recovery or drill                                                                                                            |
| `DELETE /admin/v1/backups/pitr/slot`         | Drop the replication slot (only while PITR is off)                                                                               |

## Off-site copies

Set an S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, a self-hosted service...) and every completed backup is copied there:

| Variable                                                 | Description                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `BACKUP_S3_BUCKET`                                       | Turns off-site copies on                                                  |
| `BACKUP_S3_ENDPOINT`                                     | e.g. `https://s3.eu-central-1.amazonaws.com`; must be https in production |
| `BACKUP_S3_REGION`                                       | Default `us-east-1` (`auto` for R2)                                       |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | A key that can read, write, list and delete in the bucket                 |
| `BACKUP_S3_PREFIX`                                       | A folder in the bucket, e.g. `project-a/`                                 |
| `BACKUP_S3_FORCE_PATH_STYLE`                             | `true` for most self-hosted services (default when an endpoint is set)    |

- Each backup's folder is uploaded to `<prefix><backup id>/`, streamed (in parts for large files), and each file's size is checked on arrival; `status.json` goes last, so a copy without it is incomplete. Safety backups taken before a restore stay local.
- The result is recorded with the backup (`offsite`: where, when, or why it failed) and shown in Studio. A failed copy doesn't fail the backup; `POST /admin/v1/backups/{id}/offsite` copies it again.
- Retention applies off-site too: deleting or pruning a backup deletes its copy.
- **Set `BACKUP_ENCRYPTION_KEY`**: then copies are encrypted before they leave the server. Diagnostics warn when off-site copies are not encrypted.
- **After losing the server's disk**: `GET /admin/v1/backups/offsite` lists the copies; `POST /admin/v1/backups/{id}/fetch` downloads one to `BACKUP_DIR` and checks every file against its manifest; then verify or restore it as usual.

### Checking off-site copies

A copy that was complete when it was uploaded can still be lost or damaged later: a lifecycle rule, a fault at the provider, or someone with the bucket's keys. So every copy is read back in full and checked on `BACKUP_OFFSITE_VERIFY_SCHEDULE` (cron, UTC; default `@weekly`; `off` to stop), on one server:

- **Daily backups:** each one's `manifest.json` is read back, then every file in it is streamed from the bucket and its SHA-256 and size compared with the manifest.
- **PITR base backups:** the archive file against the SHA-256 in its `status.json`.
- **PITR WAL files:** against this server's copy, byte for byte, while it still has one (WAL has no recorded checksum). Files only off-site are counted as present but not checked (`wal_unchecked`).

Each run is recorded with what it checked and every problem (missing, unreadable, or different from what was recorded): `GET /admin/v1/backups/offsite/verifications`, and the newest five in `GET /admin/v1/backups/offsite`. **Check now** is `POST /admin/v1/backups/offsite/verify` (audited as `backup.offsite.verify`). Problems are logged as errors and raise the posture finding _Off-site backup copies failed their check_ (high). A check reads every byte off-site, so it counts towards the bucket's egress.

### Point-in-time recovery off-site

With PITR on, the archive is copied to the same bucket, under `<prefix>pitr/`: `wal/` (each archived segment, a few seconds after it completes), `base/<id>/` (each completed base backup, `status.json` last) and `key.json` (the salt the encryption key is derived with; the passphrase never leaves the server).

- Uploads run in the background on the server that streams the WAL, one at a time. A file already off-site at the same size is skipped, and each upload's size is checked. The status (`GET /admin/v1/backups/pitr` → `offsite`: last copy, WAL files and base backups off-site, or the last error) is retried every few seconds after a failure.
- Retention applies off-site too: a base backup or WAL segment pruned locally is deleted off-site. Nothing else deletes off-site copies, so a lost local archive never empties the bucket.
- **After losing the local archive** (or the whole disk), recover as usual: a recovery, drill or restore first fetches every base backup, WAL file and the key salt that is off-site but missing locally, and says so in its details. The same `BACKUP_ENCRYPTION_KEY` is needed to read them.
- **What off-site can lose.** A WAL segment is copied once it is complete (16 MB of changes, or when PostgreSQL switches segments). The changes in the segment being written are on the server only, in `BACKUP_DIR/pitr/stream`, until it completes. On a quiet database that can be a long time; run `SELECT pg_switch_wal()` on a schedule (for example a [cron job](database.md#policies-settings-cron-and-replication)) to bound it.

Use a bucket, ideally with another provider or region, that the server's own credentials can't delete from entirely (e.g. with object lock or versioning on the bucket), so a compromised server can't erase its backups.
