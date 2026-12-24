-- ============================================================================
-- Migration 001: Durability, Soft Deletes, History Snapshots & Concurrency
-- ============================================================================
-- SAFE & ADDITIVE: Does NOT drop, truncate, or delete any existing data.
-- Idempotent: Can be re-run safely in the Supabase SQL Editor.
--
-- IMPORTANT: Take and verify a backup before applying to production.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. Soft deletes for public.applications
-- ----------------------------------------------------------------------------
alter table public.applications
  add column if not exists deleted_at timestamptz default null;

create index if not exists idx_applications_active
  on public.applications ("createdAt" desc)
  where deleted_at is null;

-- ----------------------------------------------------------------------------
-- 2. Optimistic concurrency version column for public.neetcode_state
-- ----------------------------------------------------------------------------
alter table public.neetcode_state
  add column if not exists version bigint not null default 1;

-- ----------------------------------------------------------------------------
-- 3. Append-only history tables (free alternative to cluster-level PITR)
--    NOTE: Captures row-level INSERT/UPDATE/DELETE changes inside Postgres.
--    This is NOT equivalent to sub-second WAL-level PITR across the cluster,
--    and does not protect against full Supabase project deletion (use off-site
--    daily encrypted backups for disaster recovery).
-- ----------------------------------------------------------------------------
create table if not exists public.applications_history (
  history_id bigint generated always as identity primary key,
  operation text not null check (operation in ('INSERT', 'UPDATE', 'DELETE')),
  record_id text not null,
  row_data jsonb not null,
  recorded_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_applications_history_record_id
  on public.applications_history (record_id, recorded_at desc);

create table if not exists public.neetcode_state_history (
  history_id bigint generated always as identity primary key,
  operation text not null check (operation in ('INSERT', 'UPDATE', 'DELETE')),
  record_id text not null,
  version bigint,
  row_data jsonb not null,
  recorded_at timestamptz not null default timezone('utc'::text, now())
);

create index if not exists idx_neetcode_state_history_record_id
  on public.neetcode_state_history (record_id, recorded_at desc);

-- Enable RLS on history tables (append-only via SECURITY DEFINER triggers;
-- direct client reads/writes disabled by default for safety)
alter table public.applications_history enable row level security;
alter table public.neetcode_state_history enable row level security;

-- ----------------------------------------------------------------------------
-- 4. History snapshot triggers
-- ----------------------------------------------------------------------------
create or replace function public.log_applications_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (tg_op = 'DELETE') then
    insert into public.applications_history (operation, record_id, row_data)
    values ('DELETE', old.id, to_jsonb(old));
    return old;
  elsif (tg_op = 'UPDATE') then
    insert into public.applications_history (operation, record_id, row_data)
    values ('UPDATE', old.id, to_jsonb(old));
    return new;
  elsif (tg_op = 'INSERT') then
    insert into public.applications_history (operation, record_id, row_data)
    values ('INSERT', new.id, to_jsonb(new));
    return new;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_applications_history on public.applications;
create trigger trg_applications_history
  after insert or update or delete on public.applications
  for each row execute function public.log_applications_history();

create or replace function public.log_neetcode_state_history()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (tg_op = 'DELETE') then
    insert into public.neetcode_state_history (operation, record_id, version, row_data)
    values ('DELETE', old.id, old.version, to_jsonb(old));
    return old;
  elsif (tg_op = 'UPDATE') then
    insert into public.neetcode_state_history (operation, record_id, version, row_data)
    values ('UPDATE', old.id, old.version, to_jsonb(old));
    return new;
  elsif (tg_op = 'INSERT') then
    insert into public.neetcode_state_history (operation, record_id, version, row_data)
    values ('INSERT', new.id, new.version, to_jsonb(new));
    return new;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_neetcode_state_history on public.neetcode_state;
create trigger trg_neetcode_state_history
  after insert or update or delete on public.neetcode_state
  for each row execute function public.log_neetcode_state_history();

-- ----------------------------------------------------------------------------
-- 5. Transactional optimistic-concurrency upsert RPC for neetcode_state
-- ----------------------------------------------------------------------------
create or replace function public.upsert_neetcode_state_checked(
  p_id text,
  p_data jsonb,
  p_expected_version bigint default null
)
returns table (applied boolean, new_version bigint)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_current_version bigint;
begin
  select version into v_current_version
  from public.neetcode_state
  where id = p_id
  for update;

  if not found then
    insert into public.neetcode_state (id, data, updated_at, version)
    values (p_id, p_data, timezone('utc'::text, now()), 1);
    return query select true, 1::bigint;
    return;
  end if;

  if p_expected_version is not null and v_current_version <> p_expected_version then
    return query select false, v_current_version;
    return;
  end if;

  update public.neetcode_state
  set data = p_data,
      updated_at = timezone('utc'::text, now()),
      version = v_current_version + 1
  where id = p_id;

  return query select true, v_current_version + 1;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. Safe history retention helper (only prunes history tables, never live data)
-- ----------------------------------------------------------------------------
create or replace function public.prune_history(retention_days integer default 30)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_app_deleted integer;
  v_nc_deleted integer;
begin
  if retention_days < 7 then
    raise exception 'retention_days must be at least 7';
  end if;

  delete from public.applications_history
  where recorded_at < timezone('utc'::text, now()) - make_interval(days => retention_days);
  get diagnostics v_app_deleted = row_count;

  delete from public.neetcode_state_history
  where recorded_at < timezone('utc'::text, now()) - make_interval(days => retention_days);
  get diagnostics v_nc_deleted = row_count;

  return jsonb_build_object(
    'applications_history_pruned', v_app_deleted,
    'neetcode_state_history_pruned', v_nc_deleted,
    'retention_days', retention_days
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 7. RLS hardening note
--    Existing policies remain active so this single-user no-auth app keeps
--    working immediately. Once Supabase Auth is enabled, replace the public
--    policies with auth.uid()-scoped policies and add a user_id column.
-- ----------------------------------------------------------------------------
grant execute on function public.upsert_neetcode_state_checked(text, jsonb, bigint) to anon, authenticated;

commit;
