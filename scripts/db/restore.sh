#!/usr/bin/env bash
set -euo pipefail

# Restores a selected encrypted backup into a target Postgres database.
# Safety guards:
# - Verifies SHA-256 checksum and decrypts inside a temp dir (auto-cleaned)
# - Requires explicit --confirm-restore flag
# - Blocks restoring to a host matching PRODUCTION_DB_HOST_GUARD unless --allow-production is passed
# - Logs restore attempts without exposing credentials or row data

usage() {
  cat <<EOF
Usage:
  BACKUP_ENCRYPTION_KEY=... TARGET_DB_URL=... $0 <backup.sql.gz.enc> --confirm-restore [--allow-production] [--yes]

Options:
  --confirm-restore   Required explicit confirmation flag
  --allow-production  Required if TARGET_DB_URL matches PRODUCTION_DB_HOST_GUARD
  --yes               Skip interactive RESTORE prompt (use only in verified automation)
EOF
  exit 1
}

if [[ $# -lt 2 ]]; then
  usage
fi

ENC_FILE="$1"
shift

CONFIRM_RESTORE=0
ALLOW_PRODUCTION=0
SKIP_PROMPT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --confirm-restore) CONFIRM_RESTORE=1 ;;
    --allow-production) ALLOW_PRODUCTION=1 ;;
    --yes) SKIP_PROMPT=1 ;;
    *) echo "Unknown option: $1" >&2; usage ;;
  esac
  shift
done

if [[ "${CONFIRM_RESTORE}" -ne 1 ]]; then
  echo "ERROR: Refusing to restore without --confirm-restore flag." >&2
  exit 1
fi

if [[ -z "${TARGET_DB_URL:-}" ]]; then
  echo "ERROR: TARGET_DB_URL is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_KEY is required." >&2
  exit 1
fi

if [[ -n "${PRODUCTION_DB_HOST_GUARD:-}" ]] && [[ "${TARGET_DB_URL}" == *"${PRODUCTION_DB_HOST_GUARD}"* ]]; then
  if [[ "${ALLOW_PRODUCTION}" -ne 1 ]]; then
    echo "ERROR: TARGET_DB_URL matches PRODUCTION_DB_HOST_GUARD. Restore to a staging DB first, or pass --allow-production explicitly." >&2
    exit 1
  fi
fi

BACKUP_DIR="${BACKUP_DIR:-$(dirname "${ENC_FILE}")}"
LOG_FILE="${BACKUP_DIR}/backup.log"
log() {
  local level="$1"
  local msg="$2"
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "${BACKUP_DIR}"
  echo "${ts} [${level}] ${msg}" | tee -a "${LOG_FILE}"
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Verify integrity before touching target database
"${SCRIPT_DIR}/verify-backup.sh" "${ENC_FILE}"

if [[ "${SKIP_PROMPT}" -ne 1 ]]; then
  echo "WARNING: This will restore $(basename "${ENC_FILE}") into TARGET_DB_URL."
  read -r -p "Type RESTORE to continue: " answer
  if [[ "${answer}" != "RESTORE" ]]; then
    log "INFO" "Restore cancelled by user for $(basename "${ENC_FILE}")"
    echo "Aborted."
    exit 1
  fi
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
TMP_GZ="${TMP_DIR}/restore.sql.gz"
TMP_SQL="${TMP_DIR}/restore.sql"

openssl enc -d -aes-256-cbc -pbkdf2 \
  -pass env:BACKUP_ENCRYPTION_KEY \
  -in "${ENC_FILE}" \
  -out "${TMP_GZ}"
gzip -dc "${TMP_GZ}" > "${TMP_SQL}"

log "INFO" "Starting restore of $(basename "${ENC_FILE}") (allow_production=${ALLOW_PRODUCTION})"

# Execute restore inside a single transaction when possible
if ! psql "${TARGET_DB_URL}" -v ON_ERROR_STOP=1 --single-transaction -f "${TMP_SQL}" >/dev/null; then
  log "ERROR" "Restore failed for $(basename "${ENC_FILE}")"
  exit 1
fi

# Verify restored tables and row counts
COUNTS="$(psql "${TARGET_DB_URL}" -v ON_ERROR_STOP=1 -tAc \
  "SELECT 'applications=' || count(*) FROM public.applications;
   SELECT 'neetcode_state=' || count(*) FROM public.neetcode_state;")"

log "INFO" "Restore succeeded for $(basename "${ENC_FILE}"): $(echo "${COUNTS}" | tr '\n' ' ')"
echo "Restored row counts:"
echo "${COUNTS}"
