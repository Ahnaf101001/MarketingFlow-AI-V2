#!/bin/sh
# Backups of the stack (SRS NFR-SCALE-04): the database (mongodump) and the files (MinIO objects, uploads).
#   loop            once a day at BACKUP_HOUR (UTC), and at the start when the newest one is older than a day
#   now             one backup now
#   verify [file]   the newest (or this) backup is restored into a scratch database, counted, and dropped again
# BACKUP_PASSPHRASE set = the files are encrypted (AES-256). Keep the passphrase somewhere else than the backups.
set -eu
DIR=/backups
URI=${DATABASE_URL:-mongodb://mongo:27017/marketingflow_v2?replicaSet=rs0}
DB=${BACKUP_DB:-marketingflow_v2}
KEEP=${BACKUP_KEEP_DAYS:-14}
HOUR=${BACKUP_HOUR:-20}
say() { echo "{\"time\":\"$(date -u +%FT%TZ)\",\"service\":\"backup\",\"tenantId\":\"platform\",\"msg\":\"$*\"}"; }
lock() { if [ -n "${BACKUP_PASSPHRASE:-}" ]; then openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:BACKUP_PASSPHRASE; else cat; fi; }
unlock() { case "$1" in *.enc) openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in "$1" ;; *) cat "$1" ;; esac; }
report() { mongosh --quiet "$URI" --eval "db.settings.updateOne({_id:'backup'},{\$set:{value:{at:new Date(),ok:$1,file:'$2',bytes:$3,note:'$4'}}},{upsert:true})" >/dev/null 2>&1 || true; }
newest() { ls -1t "$DIR" 2>/dev/null | grep -E '^db-.*\.archive\.gz(\.enc)?$' | head -1 || true; }

backup() {
  ts=$(date -u +%Y%m%d-%H%M%S)
  end=gz
  if [ -n "${BACKUP_PASSPHRASE:-}" ]; then end=gz.enc; fi
  db="$DIR/db-$ts.archive.$end"
  files="$DIR/files-$ts.tar.$end"
  # under another name first: a backup that was cut off never looks like a good one
  if ! mongodump --quiet --uri "$URI" --db "$DB" --archive=/tmp/dump --gzip 2>/tmp/err; then
    say "database backup failed"; tail -c 300 /tmp/err >&2 || true
    rm -f /tmp/dump; report false "" 0 "database"; return 1
  fi
  lock < /tmp/dump > "$db.part"; rm -f /tmp/dump
  mv "$db.part" "$db"
  (cd /source && tar -czf - . 2>/dev/null) | lock > "$files.part" || true
  mv "$files.part" "$files"
  bytes=$(cat "$db" "$files" | wc -c)
  find "$DIR" -maxdepth 1 \( -name 'db-*' -o -name 'files-*' \) -mtime +"$KEEP" -delete
  report true "$(basename "$db")" "$bytes" ""
  say "backup $(basename "$db") $bytes bytes"
}

verify() {
  f=${1:-$(newest)}
  f="$DIR/$(basename "$f")"
  if [ ! -f "$f" ]; then say "no backup to verify"; return 1; fi
  # A test that was cut off (restart of the container during the restore) left its whole copy of the data behind:
  # every scratch database of an earlier test goes first, and this one is dropped however the restore ends.
  drop_scratch() { mongosh --quiet "$URI" --eval "db.getMongo().getDBNames().filter((n) => /^verify_[0-9]+\$/.test(n)).forEach((n) => db.getSiblingDB(n).dropDatabase())" >/dev/null 2>&1 || true; }
  drop_scratch
  t="verify_$(date +%s)"
  n=0
  if unlock "$f" | mongorestore --quiet --uri "$URI" --archive --gzip --nsInclude "$DB.*" --nsFrom "$DB.*" --nsTo "$t.*" --noIndexRestore; then
    n=$(mongosh --quiet "$URI" --eval "const d=db.getSiblingDB('$t');let n=0;for(const c of d.getCollectionNames())n+=d.getCollection(c).countDocuments();print(n)" || echo 0)
  fi
  drop_scratch
  say "verified $(basename "$f") $n documents"
  [ "$n" -gt 0 ]
}

due() { # no backup yet, older than 25 hours, or it is the hour and the newest is older than 2 hours
  f=$(newest)
  if [ -z "$f" ]; then return 0; fi
  if [ -n "$(find "$DIR/$f" -mmin +1500)" ]; then return 0; fi
  [ "$(date -u +%H)" = "$HOUR" ] && [ -n "$(find "$DIR/$f" -mmin +120)" ]
}

case "${1:-loop}" in
  now) backup ;;
  verify) verify "${2:-}" ;;
  loop)
    say "daily backups at $HOUR:00 UTC, kept $KEEP days"
    while true; do
      if due; then
        backup || true
        if [ "$(date -u +%u)" = "5" ]; then verify || say "VERIFY FAILED"; fi
      fi
      date +%s > /tmp/alive
      sleep 600
    done ;;
  *) echo "usage: backup.sh loop|now|verify [file]"; exit 2 ;;
esac
