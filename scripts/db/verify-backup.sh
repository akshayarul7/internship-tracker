#!/usr/bin/env bash
set -euo pipefail

# Verifies backup integrity:
# 1. SHA-256 checksum matches
# 2. Decrypts with BACKUP_ENCRYPTION_KEY
# 3. Validates gzip archive integrity
# 4. Checks SQL dump contains expected schema markers
# 5. Optionally restores into an isolated disposable DB if VERIFY_DB_URL is set

if [[ $# -lt 1 ]]; then
  echo "Usage: BACKUP_ENCRYPTION_KEY=... $0 <path-to-backup.sql.gz.enc>" >&2
  exit 1
fi

ENC_FILE="$1"
SHA_FILE="${ENC_FILE}.sha256"

if [[ ! -f "${ENC_FILE}" ]]; then
  echo "ERROR: Backup file not found: ${ENC_FILE}" >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_KEY is required." >&2
  exit 1
fi

# 1. Check SHA-256 checksum
if [[ ! -f "${SHA_FILE}" ]]; then
  echo "ERROR: Checksum file missing: ${SHA_FILE}" >&2
  exit 1
fi

EXPECTED_SUM="$(awk '{print $1}' "${SHA_FILE}")"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SUM="$(sha256sum "${ENC_FILE}" | awk '{print $1}')"
else
  ACTUAL_SUM="$(shasum -a 256 "${ENC_FILE}" | awk '{print $1}')"
fi

if [[ "${EXPECTED_SUM}" != "${ACTUAL_SUM}" ]]; then
  echo "ERROR: SHA-256 checksum mismatch for $(basename "${ENC_FILE}")!" >&2
  exit 1
fi
echo "OK: SHA-256 checksum verified."

# 2. Decrypt & decompress into isolated temp directory
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT
TMP_GZ="${TMP_DIR}/backup.sql.gz"
TMP_SQL="${TMP_DIR}/backup.sql"

if ! openssl enc -d -aes-256-cbc -pbkdf2 \
  -pass env:BACKUP_ENCRYPTION_KEY \
  -in "${ENC_FILE}" \
  -out "${TMP_GZ}"; then
  echo "ERROR: Failed to decrypt backup (wrong key or corrupted file)." >&2
  exit 1
fi
echo "OK: Decryption succeeded."

if ! gzip -t "${TMP_GZ}"; then
  echo "ERROR: Gzip integrity check failed." >&2
  exit 1
fi
gzip -dc "${TMP_GZ}" > "${TMP_SQL}"
echo "OK: Gzip decompression verified."

# 3. Validate SQL content (non-empty and contains expected table definitions)
if [[ ! -s "${TMP_SQL}" ]]; then
  echo "ERROR: Decrypted SQL file is empty." >&2
  exit 1
fi

for expected in "applications" "neetcode_state"; do
  if ! grep -q "${expected}" "${TMP_SQL}"; then
    echo "ERROR: Expected table reference '${expected}' not found in SQL dump." >&2
    exit 1
  fi
done
echo "OK: SQL dump contains expected schema references (applications, neetcode_state)."

# 4. Optional isolated restore test
if [[ -n "${VERIFY_DB_URL:-}" ]]; then
  if ! command -v psql >/dev/null 2>&1; then
    echo "ERROR: psql is required when VERIFY_DB_URL is set." >&2
    exit 1
  fi
  echo "Running isolated restore test against VERIFY_DB_URL..."
  psql "${VERIFY_DB_URL}" -v ON_ERROR_STOP=1 -f "${TMP_SQL}" >/dev/null
  psql "${VERIFY_DB_URL}" -v ON_ERROR_STOP=1 -tAc \
    "SELECT 'applications=' || count(*) FROM public.applications;
     SELECT 'neetcode_state=' || count(*) FROM public.neetcode_state;"
  echo "OK: Isolated restore verification succeeded."
fi

echo "VERIFIED: $(basename "${ENC_FILE}") passed all integrity checks."
