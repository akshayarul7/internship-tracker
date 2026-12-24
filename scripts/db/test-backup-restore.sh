#!/usr/bin/env bash
set -euo pipefail

# Isolated local test for backup/verify/list/freshness/restore safety guards.
# Never touches production or any real database.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_TEST_DIR}"' EXIT

export BACKUP_DIR="${TMP_TEST_DIR}/backups"
export BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)"
mkdir -p "${BACKUP_DIR}"

echo "--- Testing Backup, Verify, List, Freshness & Restore Guards (Isolated) ---"

# 1. Create synthetic SQL dump simulating public schema + data
SYNTH_SQL="${TMP_TEST_DIR}/synthetic.sql"
cat > "${SYNTH_SQL}" <<'EOF'
CREATE TABLE public.applications (
  id text PRIMARY KEY,
  "companyName" text NOT NULL,
  role text NOT NULL,
  "dateApplied" text NOT NULL,
  status text NOT NULL,
  notes text,
  "portalLink" text,
  "createdAt" bigint NOT NULL,
  deleted_at timestamptz
);
CREATE TABLE public.neetcode_state (
  id text PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1
);
INSERT INTO public.applications VALUES ('app-1','Acme','SWE Intern','2026-12-24','Applied',NULL,NULL,1766600000000,NULL);
INSERT INTO public.neetcode_state VALUES ('main','{"progress":{},"currentPosition":1}'::jsonb,'2026-12-24T20:00:00Z',1);
EOF

ENC_FILE="${BACKUP_DIR}/supabase-backup-20261224T210000Z.sql.gz.enc"
gzip -c "${SYNTH_SQL}" | openssl enc -aes-256-cbc -pbkdf2 -salt \
  -pass env:BACKUP_ENCRYPTION_KEY -out "${ENC_FILE}"

if command -v sha256sum >/dev/null 2>&1; then
  SUM="$(sha256sum "${ENC_FILE}" | awk '{print $1}')"
else
  SUM="$(shasum -a 256 "${ENC_FILE}" | awk '{print $1}')"
fi
printf "%s  %s\n" "${SUM}" "$(basename "${ENC_FILE}")" > "${ENC_FILE}.sha256"

cat > "${BACKUP_DIR}/supabase-backup-20261224T210000Z.manifest.json" <<EOF
{
  "backup_name": "supabase-backup-20261224T210000Z",
  "created_at": "2026-12-24T21:00:00Z",
  "file": "$(basename "${ENC_FILE}")",
  "sha256": "${SUM}"
}
EOF

# 2. Verify backup succeeds
"${SCRIPT_DIR}/verify-backup.sh" "${ENC_FILE}" >/dev/null
echo "✅ Valid encrypted backup passes verification"

# 3. Verify wrong key fails
if BACKUP_ENCRYPTION_KEY="wrong-key" "${SCRIPT_DIR}/verify-backup.sh" "${ENC_FILE}" >/dev/null 2>&1; then
  echo "❌ Expected verification to fail with wrong key" >&2
  exit 1
fi
echo "✅ Wrong encryption key rejected"

# 4. Verify tampered backup fails SHA-256 check
TAMPERED="${BACKUP_DIR}/supabase-backup-20261224T210001Z.sql.gz.enc"
cp "${ENC_FILE}" "${TAMPERED}"
cp "${ENC_FILE}.sha256" "${TAMPERED}.sha256"
printf "corrupt" >> "${TAMPERED}"
if "${SCRIPT_DIR}/verify-backup.sh" "${TAMPERED}" >/dev/null 2>&1; then
  echo "❌ Expected tampered backup to fail checksum" >&2
  exit 1
fi
rm -f "${TAMPERED}" "${TAMPERED}.sha256"
echo "✅ Tampered backup rejected by SHA-256 checksum"

# 5. List backups
LIST_OUT="$("${SCRIPT_DIR}/list-backups.sh")"
echo "${LIST_OUT}" | grep -q "supabase-backup-20261224T210000Z.sql.gz.enc"
echo "✅ list-backups.sh lists available backup"

# 6. Freshness check passes for fresh backup and fails for stale backup
MAX_BACKUP_AGE_HOURS=36 "${SCRIPT_DIR}/check-backup-freshness.sh" >/dev/null
echo "✅ check-backup-freshness.sh passes for fresh backup"
touch -t 202001010000 "${ENC_FILE}"
if MAX_BACKUP_AGE_HOURS=36 "${SCRIPT_DIR}/check-backup-freshness.sh" >/dev/null 2>&1; then
  echo "❌ Expected stale backup to trigger alert" >&2
  exit 1
fi
echo "✅ check-backup-freshness.sh detects stale backup"

# 7. Restore safety guards
if TARGET_DB_URL="postgresql://example" "${SCRIPT_DIR}/restore.sh" "${ENC_FILE}" >/dev/null 2>&1; then
  echo "❌ Expected restore.sh to require --confirm-restore" >&2
  exit 1
fi
echo "✅ restore.sh refuses to run without --confirm-restore"

if PRODUCTION_DB_HOST_GUARD="prod.supabase.co" \
   TARGET_DB_URL="postgresql://postgres:pw@prod.supabase.co:5432/postgres" \
   "${SCRIPT_DIR}/restore.sh" "${ENC_FILE}" --confirm-restore --yes >/dev/null 2>&1; then
  echo "❌ Expected restore.sh to block production host without --allow-production" >&2
  exit 1
fi
echo "✅ restore.sh blocks production host without --allow-production"

# 8. Check restore decryption produces exact original SQL (simulates accidental deletion recovery)
RECOVERED_SQL="${TMP_TEST_DIR}/recovered.sql"
openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_ENCRYPTION_KEY -in "${ENC_FILE}" | gzip -dc > "${RECOVERED_SQL}"
diff -q "${SYNTH_SQL}" "${RECOVERED_SQL}" >/dev/null
echo "✅ Recovered SQL matches original byte-for-byte"

echo ""
echo "🎉 ALL ISOLATED BACKUP & RECOVERY TESTS PASSED!"
