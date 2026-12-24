#!/usr/bin/env bash
set -euo pipefail

# Creates a timestamped, gzip-compressed, AES-256-encrypted Postgres backup
# with a SHA-256 checksum and non-sensitive manifest file.
# Never overwrites previous backups and never logs credentials or row data.

BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
LOG_FILE="${BACKUP_DIR}/backup.log"

log() {
  local level="$1"
  local msg="$2"
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "${BACKUP_DIR}"
  echo "${ts} [${level}] ${msg}" | tee -a "${LOG_FILE}"
}

if [[ -z "${SUPABASE_DB_URL:-}" ]]; then
  echo "ERROR: SUPABASE_DB_URL is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_KEY is required (generate with: openssl rand -base64 32)." >&2
  exit 1
fi

for cmd in pg_dump gzip openssl; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found." >&2
    exit 1
  fi
done

mkdir -p "${BACKUP_DIR}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE_NAME="supabase-backup-${TIMESTAMP}"
ENC_FILE="${BACKUP_DIR}/${BASE_NAME}.sql.gz.enc"
SHA_FILE="${ENC_FILE}.sha256"
MANIFEST_FILE="${BACKUP_DIR}/${BASE_NAME}.manifest.json"

# Never overwrite an existing backup file
if [[ -e "${ENC_FILE}" ]]; then
  log "ERROR" "Refusing to overwrite existing backup file: ${BASE_NAME}.sql.gz.enc"
  exit 1
fi

TMP_SQL="$(mktemp)"
trap 'rm -f "${TMP_SQL}"' EXIT

log "INFO" "Starting backup ${BASE_NAME} (schema=public, retention=${RETENTION_DAYS}d)"

# Dump full public schema: tables, data, RLS policies, functions, triggers, sequences.
# NOTE: Supabase-managed internal schemas (auth, storage, realtime) may require
# separate exports or Supabase Storage object sync if enabled in the future.
if ! pg_dump "${SUPABASE_DB_URL}" \
  --schema=public \
  --no-owner \
  --no-privileges \
  --format=plain \
  --file="${TMP_SQL}"; then
  log "ERROR" "pg_dump failed for ${BASE_NAME}"
  exit 1
fi

if [[ ! -s "${TMP_SQL}" ]]; then
  log "ERROR" "pg_dump produced an empty file for ${BASE_NAME}"
  exit 1
fi

# Compress and encrypt with AES-256-CBC + PBKDF2
if ! gzip -c "${TMP_SQL}" | openssl enc -aes-256-cbc -pbkdf2 -salt \
  -pass env:BACKUP_ENCRYPTION_KEY \
  -out "${ENC_FILE}"; then
  rm -f "${ENC_FILE}"
  log "ERROR" "Compression/encryption failed for ${BASE_NAME}"
  exit 1
fi

# Compute SHA-256 checksum (portable across macOS and Linux)
if command -v sha256sum >/dev/null 2>&1; then
  CHECKSUM="$(sha256sum "${ENC_FILE}" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  CHECKSUM="$(shasum -a 256 "${ENC_FILE}" | awk '{print $1}')"
else
  log "ERROR" "Neither sha256sum nor shasum found."
  exit 1
fi

printf "%s  %s\n" "${CHECKSUM}" "$(basename "${ENC_FILE}")" > "${SHA_FILE}"

SIZE_BYTES="$(wc -c < "${ENC_FILE}" | tr -d ' ')"

cat > "${MANIFEST_FILE}" <<EOF
{
  "backup_name": "${BASE_NAME}",
  "created_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "file": "$(basename "${ENC_FILE}")",
  "checksum_file": "$(basename "${SHA_FILE}")",
  "sha256": "${CHECKSUM}",
  "size_bytes": ${SIZE_BYTES},
  "encryption": "aes-256-cbc-pbkdf2",
  "compression": "gzip",
  "schema": "public",
  "retention_days": ${RETENTION_DAYS}
}
EOF

# Prune local backups older than RETENTION_DAYS (never touches the database)
if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  find "${BACKUP_DIR}" -maxdepth 1 -type f \
    \( -name 'supabase-backup-*.sql.gz.enc' -o -name 'supabase-backup-*.sha256' -o -name 'supabase-backup-*.manifest.json' \) \
    -mtime "+${RETENTION_DAYS}" -delete
fi

log "INFO" "Backup succeeded: ${BASE_NAME}.sql.gz.enc (${SIZE_BYTES} bytes, sha256=${CHECKSUM:0:12}...)"
echo "${ENC_FILE}"
