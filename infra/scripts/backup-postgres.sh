#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required}"
: "${BACKUP_ENCRYPTION_RECIPIENT:?BACKUP_ENCRYPTION_RECIPIENT must be an age recipient}"

command -v pg_dump >/dev/null 2>&1 || { echo "pg_dump is required" >&2; exit 127; }
command -v pg_restore >/dev/null 2>&1 || { echo "pg_restore is required" >&2; exit 127; }
command -v age >/dev/null 2>&1 || { echo "age is required" >&2; exit 127; }

retention_days="${RETENTION_DAYS:-30}"
if ! [[ "$retention_days" =~ ^[1-9][0-9]{0,2}$ ]] || (( retention_days > 365 )); then
  echo "RETENTION_DAYS must be an integer from 1 to 365" >&2
  exit 2
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
final_file="$BACKUP_DIR/cloudpilot-$timestamp.dump.age"
dump_tmp="$(mktemp "$BACKUP_DIR/.cloudpilot-dump.XXXXXX")"
encrypted_tmp="$(mktemp "$BACKUP_DIR/.cloudpilot-encrypted.XXXXXX")"
cleanup() { rm -f "$dump_tmp" "$encrypted_tmp"; }
trap cleanup EXIT

pg_dump --format=custom --compress=6 --no-owner --no-acl --lock-wait-timeout=10s "$DATABASE_URL" > "$dump_tmp"
pg_restore --list "$dump_tmp" >/dev/null
age --recipient "$BACKUP_ENCRYPTION_RECIPIENT" --output "$encrypted_tmp" "$dump_tmp"
test -s "$encrypted_tmp"
chmod 600 "$encrypted_tmp"
mv -- "$encrypted_tmp" "$final_file"

find "$BACKUP_DIR" -maxdepth 1 -type f -name 'cloudpilot-*.dump.age' -mtime "+$retention_days" -delete
printf 'Encrypted backup created: %s\n' "$final_file"
