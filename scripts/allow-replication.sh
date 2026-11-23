#!/bin/sh
# Runs once when the database volume is created (docker-entrypoint-initdb.d).
# Lets Stopalava's point-in-time recovery stream the WAL (PITR_ENABLED=true).
# For an existing volume, add the same line to pg_hba.conf and run SELECT pg_reload_conf().
set -e
echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"
