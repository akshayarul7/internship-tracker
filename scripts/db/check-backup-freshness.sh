#!/usr/bin/env bash
set -euo pipefail

# Detects when no backup has been created within MAX_BACKUP_AGE_HOURS (default: 36).

BACKUP_DIR="${BACKUP_DIR:-./backups}"
MAX_AGE_HOURS="${MAX_BACKUP_AGE_HOURS:-36}"

if [[ ! -d "${BACKUP_DIR}" ]]; then
  echo "ALERT: Backup directory does not exist: ${BACKUP_DIR}" >&2
  exit 1
fi

LATEST="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'supabase-backup-*.sql.gz.enc' | sort | tail -n 1 || true)"

if [[ -z "${LATEST}" ]]; then
  echo "ALERT: No backups found in ${BACKUP_DIR}" >&2
  exit 1
fi

NOW_EPOCH="$(date -u +%s)"
if stat -f %m "${LATEST}" >/dev/null 2>&1; then
  FILE_EPOCH="$(stat -f %m "${LATEST}")"
else
  FILE_EPOCH="$(stat -c %Y "${LATEST}")"
fi

AGE_SECONDS=$(( NOW_EPOCH - FILE_EPOCH ))
MAX_SECONDS=$(( MAX_AGE_HOURS * 3600 ))

if [[ "${AGE_SECONDS}" -gt "${MAX_SECONDS}" ]]; then
  AGE_HOURS=$(( AGE_SECONDS / 3600 ))
  echo "ALERT: Latest backup $(basename "${LATEST}") is ${AGE_HOURS}h old (threshold: ${MAX_AGE_HOURS}h)." >&2
  exit 1
fi

AGE_HOURS=$(( AGE_SECONDS / 3600 ))
echo "OK: Latest backup $(basename "${LATEST}") is ${AGE_HOURS}h old (threshold: ${MAX_AGE_HOURS}h)."
