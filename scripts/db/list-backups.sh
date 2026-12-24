#!/usr/bin/env bash
set -euo pipefail

# Lists available encrypted backups in BACKUP_DIR with timestamp, size, and checksum status.

BACKUP_DIR="${BACKUP_DIR:-./backups}"

if [[ ! -d "${BACKUP_DIR}" ]]; then
  echo "No backup directory found at ${BACKUP_DIR}."
  exit 0
fi

found=0
printf "%-44s %-12s %-10s %s\n" "BACKUP FILE" "SIZE" "CHECKSUM" "CREATED (UTC)"
printf "%-44s %-12s %-10s %s\n" "--------------------------------------------" "------------" "----------" "--------------------"

for enc in $(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'supabase-backup-*.sql.gz.enc' | sort -r); do
  found=1
  base="$(basename "${enc}")"
  size_bytes="$(wc -c < "${enc}" | tr -d ' ')"
  sha_status="MISSING"
  [[ -f "${enc}.sha256" ]] && sha_status="OK"
  manifest="${enc%.sql.gz.enc}.manifest.json"
  created="unknown"
  if [[ -f "${manifest}" ]]; then
    created="$(grep -o '"created_at": *"[^"]*"' "${manifest}" | cut -d'"' -f4 || echo "unknown")"
  fi
  printf "%-44s %-12s %-10s %s\n" "${base}" "${size_bytes}B" "${sha_status}" "${created}"
done

if [[ "${found}" -eq 0 ]]; then
  echo "(No backups found in ${BACKUP_DIR})"
fi
