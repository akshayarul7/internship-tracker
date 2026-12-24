# Database Backup, Durability & Recovery Runbook

This document describes the backup architecture, disaster recovery procedures, safety guards, and limitations for the **Internship Tracker + NeetCode 150 Tracker** Supabase database.

---

## 1. Architecture Overview

| Layer | Mechanism | Cost | Purpose |
| :--- | :--- | :--- | :--- |
| **Client Cache** | Browser `localStorage` (Zustand `persist`) | $0 | Instant reads, offline resilience, two-way merge on sync |
| **Primary DB** | Supabase Postgres (`public.applications`, `public.neetcode_state`) | $0 (Free tier) | Live cloud source of truth across devices |
| **In-DB History** | Append-only trigger tables (`applications_history`, `neetcode_state_history`) | $0 | Row-level rollback for accidental edits/deletes *(not cluster WAL PITR)* |
| **Soft Deletes** | `deleted_at` column on `public.applications` | $0 | Prevents permanent deletion of internship applications |
| **Off-Site Backups** | GitHub Actions daily cron (`pg_dump` -> `gzip` -> AES-256-CBC -> SHA-256) | $0 | Independent encrypted storage outside Supabase (30-day retention) |
| **Optional S3 / R2** | Cloudflare R2 / S3 upload in workflow when `S3_BUCKET` secret is set | $0 (10 GB free) | Extra storage tier outside both Supabase and GitHub |

---

## 2. What Is & Isn't Backed Up

* **Included** (`pg_dump --schema=public`):
  * All tables & data (`applications`, `neetcode_state`, history tables once migrated)
  * RLS policies, triggers, database functions, indexes, sequences
* **Not currently used / requires separate export if added later**:
  * **Supabase Auth** (`auth.users`, etc.): Not used in this project. If enabled later, add an explicit Auth export step with `SUPABASE_SERVICE_ROLE_KEY`.
  * **Supabase Storage** (binary objects/buckets): Not used in this project. If enabled later, sync bucket objects separately with `rclone` or the Storage API.

---

## 3. Schedule, Storage & Retention

* **Schedule**: Daily at `09:00 UTC` (1:00 AM PST / 2:00 AM PDT) via [`.github/workflows/supabase-backup.yml`](.github/workflows/supabase-backup.yml), plus on-demand via **Actions -> Automated Supabase Backup -> Run workflow**.
* **Storage**:
  * GitHub Actions Artifacts (private to repository, independent of Supabase).
  * Optional S3-compatible bucket (e.g., Cloudflare R2) if `S3_BUCKET` secrets are configured.
* **Naming**: `supabase-backup-YYYYMMDDTHHMMSSZ.sql.gz.enc` + `.sha256` + `.manifest.json`. New backups never overwrite previous backups.
* **Retention**: **30 days** by default (configurable via `BACKUP_RETENTION_DAYS` or workflow input).
* **Encryption**: AES-256-CBC with PBKDF2 (`openssl enc -aes-256-cbc -pbkdf2 -salt`), encrypted before upload.

---

## 4. Required Environment Variables & Secrets

### GitHub Repository Secrets (for automated backups)
| Secret | Required | Description |
| :--- | :--- | :--- |
| `SUPABASE_DB_URL` | **Yes** | Direct Postgres URI from Supabase Dashboard -> Settings -> Database |
| `BACKUP_ENCRYPTION_KEY` | **Yes** | Strong random passphrase (`openssl rand -base64 32`). Store a copy in a password manager — **backups cannot be decrypted without it**. |
| `VERIFY_DB_URL` | Optional | Isolated staging Postgres DB for automated restore verification |
| `S3_BUCKET`, `S3_ENDPOINT`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | Optional | For Cloudflare R2 / S3 off-site mirror |

### Local Shell / `.env.local`
See [`.env.example`](.env.example). **Never commit `.env.local`, credentials, or backup files to Git.**

---

## 5. Manual Backup & Verification

```bash
export SUPABASE_DB_URL="postgresql://..."
export BACKUP_ENCRYPTION_KEY="your-saved-passphrase"

# 1. Create a timestamped encrypted backup in ./backups
./scripts/db/backup.sh

# 2. List available backups
./scripts/db/list-backups.sh

# 3. Verify checksum, decryption, gzip & SQL structure
./scripts/db/verify-backup.sh ./backups/supabase-backup-<TIMESTAMP>.sql.gz.enc

# 4. Check backup freshness (fails if > 36h old)
./scripts/db/check-backup-freshness.sh
```

To verify a backup by actually restoring it into an isolated staging/test database:

```bash
VERIFY_DB_URL="postgresql://...staging..." \
  ./scripts/db/verify-backup.sh ./backups/supabase-backup-<TIMESTAMP>.sql.gz.enc
```

---

## 6. Restoring a Backup

1. **Download** the desired `supabase-backup-*.sql.gz.enc` and `.sha256` from GitHub Actions Artifacts (or your S3/R2 bucket) into `./backups`.
2. **List** available backups:
   ```bash
   ./scripts/db/list-backups.sh
   ```
3. **Restore to a staging / fresh Supabase project first** to verify completeness:
   ```bash
   export BACKUP_ENCRYPTION_KEY="your-saved-passphrase"
   export TARGET_DB_URL="postgresql://...staging-or-fresh-db..."
   export PRODUCTION_DB_HOST_GUARD="your-prod-project-ref"

   ./scripts/db/restore.sh ./backups/supabase-backup-<TIMESTAMP>.sql.gz.enc --confirm-restore
   ```
4. **Verify row counts and application behavior** against the staging database.
5. **Restore to production only if necessary** (requires both `--confirm-restore` and `--allow-production` plus typing `RESTORE` at the prompt):
   ```bash
   export TARGET_DB_URL="postgresql://...prod-db..."
   ./scripts/db/restore.sh ./backups/supabase-backup-<TIMESTAMP>.sql.gz.enc \
     --confirm-restore --allow-production
   ```

---

## 7. Recovering from Accidental Deletion (Fast Path)

Once [`supabase/migrations/001_durability_and_soft_deletes.sql`](supabase/migrations/001_durability_and_soft_deletes.sql) is applied:

* **Soft-deleted internship application**:
  ```sql
  -- Inspect recently deleted applications
  select id, "companyName", role, deleted_at
  from public.applications
  where deleted_at is not null
  order by deleted_at desc;

  -- Restore a deleted application
  update public.applications
  set deleted_at = null
  where id = '<application-id>';
  ```
* **Previous NeetCode state snapshot**:
  ```sql
  -- View recent versions of neetcode_state
  select history_id, operation, version, recorded_at,
         jsonb_array_length(coalesce(row_data->'data'->'sessionHistory', '[]'::jsonb)) as sessions
  from public.neetcode_state_history
  order by recorded_at desc
  limit 20;

  -- Roll back safely to a prior snapshot (always verify row_data first!)
  update public.neetcode_state
  set data = (select row_data->'data' from public.neetcode_state_history where history_id = <HISTORY_ID>),
      updated_at = now(),
      version = version + 1
  where id = 'main';
  ```

---

## 8. Monitoring & Alerts

* Every backup and restore run logs timestamps, sizes, checksum prefixes, and status to `backups/backup.log` (no credentials or user data).
* **Failure alerts**: GitHub Actions sends email notifications on failure and automatically opens a GitHub Issue labeled `backup-failure`.
* **Stale backup detection**: The `freshness-check` job checks whether the newest active backup artifact is older than **36 hours** and opens an alert issue if stale.

---

## 9. RPO, RTO & Estimated Costs

| Metric | Target | Notes |
| :--- | :--- | :--- |
| **RPO (Row edit/delete inside DB)** | **~0 seconds** | Captured by `*_history` triggers once migration `001` is applied |
| **RPO (Full project loss)** | **≤ 24 hours** | Daily off-site encrypted backup |
| **RTO** | **~5–15 minutes** | Download artifact + verify + restore to Supabase project |
| **Estimated Cost** | **$0 / month** | Supabase Free + GitHub Actions Free (optional Cloudflare R2 Free) |

---

## 10. Known Limitations & Remaining Risks

1. **No true WAL-level PITR on Supabase Free tier**: Sub-second cluster-wide PITR requires Supabase Pro ($25/mo) + PITR add-on ($100+/mo). History triggers provide practical row-level rollback, not full cluster PITR.
2. **No authentication / public RLS policies**: Because the app is currently single-user without Supabase Auth, `public.applications` and `public.neetcode_state` still use `using (true) with check (true)`. Anyone possessing the public anon key can read or modify data. Adding Supabase Auth and `auth.uid()` RLS policies is recommended if the app ever becomes public or multi-user.
3. **Free-tier project pausing**: Supabase Free projects pause after 7 days of inactivity (data is retained, but you must unpause in the dashboard).
4. **Encryption key loss**: If `BACKUP_ENCRYPTION_KEY` is lost, encrypted backups cannot be recovered.
5. **Local vs Production isolation**: Use a separate free Supabase project for local development (`NEXT_PUBLIC_SUPABASE_URL` in `.env.local`) so testing never touches production data.
