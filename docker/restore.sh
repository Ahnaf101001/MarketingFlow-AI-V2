#!/bin/sh
# Puts a backup back. Stop the app first:  docker compose -p marketingflow-ai-v2 stop web worker
#   docker exec mf2-backup sh /scripts/restore.sh db-20261201-200000.archive.gz --yes            into the live database
#   docker exec mf2-backup sh /scripts/restore.sh db-20261201-200000.archive.gz --to other_name  into a copy
#   docker exec mf2-backup sh /scripts/restore.sh files-20261201-200000.tar.gz --yes             the files
# Without --yes nothing in the live data is changed.
set -eu
DIR=/backups
URI=${DATABASE_URL:-mongodb://mongo:27017/marketingflow_v2?replicaSet=rs0}
DB=${BACKUP_DB:-marketingflow_v2}
f="$DIR/$(basename "${1:?name of the backup file}")"
shift
to="$DB"
yes=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) yes=1 ;;
    --to) to="$2"; shift ;;
  esac
  shift
done
if [ ! -f "$f" ]; then echo "not found: $f"; exit 1; fi
unlock() { case "$1" in *.enc) openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in "$1" ;; *) cat "$1" ;; esac; }
if [ "$to" = "$DB" ] && [ -z "$yes" ]; then echo "This replaces the live data. Add --yes (or --to name for a copy)."; exit 1; fi
case "$(basename "$f")" in
  db-*)
    unlock "$f" | mongorestore --quiet --uri "$URI" --archive --gzip --drop --nsInclude "$DB.*" --nsFrom "$DB.*" --nsTo "$to.*"
    echo "restored into $to" ;;
  files-*)
    unlock "$f" | tar -xzf - -C /source
    echo "files are back: restart mf2-minio, mf2-web and mf2-worker" ;;
  *) echo "unknown kind of backup"; exit 1 ;;
esac
