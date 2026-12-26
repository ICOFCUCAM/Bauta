# Disaster recovery

This is the plan for getting a BautaBase project back after something goes wrong: what each level of protection can lose (RPO) and how long recovery takes (RTO), what to do in each kind of disaster, and how often to rehearse it.

**The figures here are what BautaBase measures on your installation, not promises.** Studio shows them under **Backups → Point-in-time recovery → Measured recovery objectives** (`objectives` in `GET /admin/v1/backups/pitr`):

- **RPO on this host:** how far the WAL receiver is behind the database right now (the `flush_lag` of its replication connection). It is "stream down" while the stream is not running.
- **RPO if this host is lost:** how long ago the last copy of the archive to the off-site bucket finished.
- **RTO, last drill:** how long the last recovery drill took, from the base backup to a running recovered PostgreSQL server, with the median of the last ten. A real restore adds the time to move traffic to the recovered database (seconds for "in place", longer when you switch `DATABASE_URL` by hand).

Without point-in-time recovery, the measure is the age of the last successful backup (Backups page, and the `backup_age_hours` alert).

## Levels of protection

Each level adds to the one above it. Pick the level by what losing data and being down for a while would cost you. A small app can live with level 2; anything that takes payments or orders should be at level 4.

| Level | What you turn on                                                                             | Data loss (RPO) if the **database** breaks or someone deletes data | Data loss (RPO) if the **whole host** is lost                            | Recovery time (RTO)                     |
| ----- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------- |
| 1     | Daily backups (`BACKUP_SCHEDULE`), restore-tested after each one (`BACKUP_VERIFY`)           | Up to one schedule interval (24 h for daily)                       | **Everything**, if the backups are on the same disk                      | Restore time of one backup              |
| 2     | Level 1 + off-site copies (`BACKUP_S3_*`), checked weekly (`BACKUP_OFFSITE_VERIFY_SCHEDULE`) | Up to one schedule interval                                        | Up to one schedule interval                                              | New host + fetch + restore              |
| 3     | Level 2 + point-in-time recovery (`PITR_ENABLED`), drilled weekly (`PITR_DRILL_SCHEDULE`)    | Seconds: the stream lag                                            | Up to one schedule interval (PITR is on the same host)                   | Drill time (measured)                   |
| 4     | Level 3 with the PITR archive off-site too (automatic with `BACKUP_S3_*`)                    | Seconds                                                            | The off-site lag: the WAL segment being filled plus one sync (see below) | New host + fetch + drill time           |
| 5     | Level 4 + a streaming standby with failover ([database.md](../database.md#failover))         | Seconds; nothing for a crashed primary with a caught-up standby    | As level 4 for the data; the standby must be on another host             | Seconds to minutes for a failed primary |

**About level 4's off-site lag:** WAL goes off-site one completed 16 MB segment at a time. On a quiet database a segment can take hours to fill, and the part being filled is only on this host. To bound it, schedule `SELECT pg_switch_wal()` with SQL cron (for example every 5 minutes; see [backups.md](../backups.md#point-in-time-recovery-off-site)). Each switch closes the segment early, at the cost of up to one 16 MB file per switch when there were any writes.

**What is not in a database backup:** stored files are copied by the daily backups, but they are not rewound by point-in-time recovery. Secrets in the project's `.env` are not in any backup.

## Keep these outside the host

Without them, the backups cannot be used:

1. **`BACKUP_ENCRYPTION_KEY`.** Every backup and the PITR archive are encrypted with it. Without it they cannot be read, and nobody can recover it.
2. **The project folder** made by `bauta deploy init` or `bauta deploy add-project`: `.env`, `bauta.env`, `Caddyfile`, `sites/` and `registry/`. It holds the JWT secret (every API key and session depends on it), the database passwords and the off-site bucket settings. It is made on your own computer and copied to the server, so keep that copy, or one in a password manager or secret store.
3. **The off-site bucket's keys**, and where the bucket is. Use a bucket at a different provider, or at least a different region, from the server. Turn on object versioning or object lock, so that someone with the server's keys cannot delete the copies.

Check all three at least once a quarter, in the rehearsal below.

If the audit logs matter to you (an investigation, a regulator), also keep the **audit anchor bucket** ([security.md](../security.md#audit-anchors)) at a different provider or account from the server. After a restore, the restored database's audit chains end before the newest anchors: run `POST /sentinel/v1/audit-log/anchors/check` and expect entries after the restore point to be reported as removed. That is the restore, not tampering; write a new anchor once the restore is checked.

## Scenarios

### A. Someone deleted or broke data (a bad migration, a wrong `DELETE`)

The database server is fine; the data in it is not.

1. Find the moment just before the change: the audit log (`GET /sentinel/v1/audit-log`), the SQL history, or a restore point made before the change.
2. With PITR: **Backups → Recover to a moment…** or **Recover to this point…**, then **Restore into a new database**. Copy the rows you need back with SQL, or check the copy and restore in place if everything must go back (see [Restore to a moment](../backups.md#restore-to-a-moment)).
3. Without PITR: restore the newest backup from before the change **into a new database**, and copy back what you need. Everything written after that backup is not in it.
4. Afterwards, add a restore point before each risky change (`POST /admin/v1/backups/pitr/points`).

### B. The database server crashed or its data is damaged

1. With a standby (level 5): if automatic failover is on, it has already promoted the standby, and every BautaBase server follows it. Otherwise, **Database → Failover → Promote**. Then rebuild a new standby from the new primary.
2. Without a standby, with PITR: recover to the latest moment (**Recover to a moment…** with the newest time). If the database server cannot start at all, use **Prepare a folder and switch over by hand** and start PostgreSQL on the recovered directory ([Recover by hand](../backups.md#recover-by-hand)).
3. Without PITR: stop the API and run `node dist/index.js restore-backup <id>` with the newest passing backup (`docker compose run --rm bauta node dist/index.js restore-backup <id>` in the project folder). The replaced database is kept, renamed.
4. Take a new base backup afterwards: a recovered server starts a new timeline.

### C. The disk with the backups is lost, the server is still running

1. Copies off-site are unaffected. Check with **Backups → Off-site → Check now** (`POST /admin/v1/backups/offsite/verify`).
2. Replace the disk and point `BACKUP_DIR` at it. The next backup and the next PITR tick write there again. A PITR base backup is taken again on its schedule, or take one now.

### D. The whole host is lost (one project or several)

1. Make a new server: install Docker, copy the kept project folder(s) to it, and point DNS at the new address.
2. For each project, start only the database: `docker compose up -d db` in `deploy/projects/<name>` (or `deploy/` for a single project). Start BautaBase: `docker compose up -d bauta`. It creates an empty database from the migrations, with the same secrets and bucket settings.
3. **Latest daily backup:** `GET /admin/v1/backups/offsite` lists the copies; `POST /admin/v1/backups/{id}/fetch` brings one back and checks it, then restore it in place (Studio **Restore…**), or exactly with `restore-backup <id>` with the API stopped.
4. **With PITR off-site (level 4):** a recovery fetches the base backup and WAL it needs from the bucket by itself. Use **Recover to a moment…** with the newest time, and **Restore in place**. The result tells you what it fetched.
5. Stored files: restore them from the same daily backup (in-place restore swaps them in), or from the storage bucket if `STORAGE_BACKEND=s3`.
6. Start Caddy (`docker compose up -d` in `deploy/`) once the projects answer on `/health`. Then take a new backup and, with PITR, a new base backup.
7. Check: sign in to Studio, look at **Backups → Measured recovery objectives**, and run `bauta doctor --remote` against each domain.

### E. The off-site copies are damaged or missing

The weekly check finds this (posture finding _Off-site backup copies failed their check_, and logged errors).

1. See what it found: `GET /admin/v1/backups/offsite/verifications`.
2. Copy the affected backups again: `POST /admin/v1/backups/{id}/offsite`. Missing PITR files are uploaded again on the next sync, as long as this server still has them.
3. Find out why: bucket lifecycle rules, someone deleting with the server's keys, or the provider. If the keys may have leaked, rotate them and turn on object lock.

### F. The provider or region is down

BautaBase cannot move itself to another provider. If the bucket is at another provider (as recommended above), follow **D** on a server there. Otherwise, wait for the provider to come back.

## Drills and their cadence

| What                                             | How often                                    | How                                                                                                                        |
| ------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Restore test of each daily backup                | After every backup                           | Automatic (`BACKUP_VERIFY`); a failure raises a posture finding                                                            |
| PITR recovery drill                              | Weekly                                       | Automatic (`PITR_DRILL_SCHEDULE`); the `drill_age_days` alert notices if none has passed                                   |
| Off-site check                                   | Weekly                                       | Automatic (`BACKUP_OFFSITE_VERIFY_SCHEDULE`)                                                                               |
| Restore into a new database, checked by a person | Monthly                                      | Scenario A step 2 on a recent moment; compare a few rows                                                                   |
| Whole-host rehearsal                             | Quarterly, and after changing the deployment | Scenario D on a spare server, from the kept folder, the key and the bucket alone. Time it, and write down what was missing |

Set alert rules (Observability → Alerts) for at least `backup_age_hours` above 26, `pitr_streaming` above 0 for 5 minutes, `wal_slot_retained_bytes` above a tenth of the database server's free disk, `drill_age_days` above 8, and with a standby, `replica_lag_bytes`.

After each rehearsal, compare the measured RTO with what you can accept. If it is too long, take base backups more often (less WAL to replay), give the drill host faster disks, or add a standby (level 5).
