-- Studio-wide accounts, devices and claims for all Game Factory games.
--
--   accounts 1 ── n claims    (what the account owns: game_id + sku, e.g. remove_ads)
--   accounts 1 ── n devices   (phones; each phone belongs to exactly one account)
--
-- A phone gets a 'temp' account on first launch. Registering upgrades that same
-- account to 'registered' (backed by a Supabase Auth user). Logging in on a phone
-- moves the phone to the registered account and merges the temp account's claims.
--
-- Clients never touch these tables directly: RLS is on with no policies, so only
-- the `accounts` Edge Function (service role) can read/write.

create extension if not exists pgcrypto;

create table public.accounts (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null default 'temp' check (kind in ('temp', 'registered')),
  auth_user_id  uuid unique references auth.users (id) on delete set null,
  email         text unique,
  created_at    timestamptz not null default now(),
  registered_at timestamptz,
  check (kind = 'temp' or (auth_user_id is not null and email is not null))
);

create table public.devices (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references public.accounts (id) on delete cascade,
  token_hash  text not null unique,          -- sha256 of the device's secret bearer token
  platform    text not null default 'web',   -- android | ios | web
  name        text,
  created_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);
create index devices_account_idx on public.devices (account_id);

create table public.claims (
  id              uuid primary key default gen_random_uuid(),
  -- null = owner deleted their account or the claim was a duplicate on merge.
  -- The row stays (one row per store transaction); whoever presents a valid
  -- receipt for it, i.e. the purchaser, can re-claim it.
  account_id      uuid references public.accounts (id) on delete set null,
  game_id         text not null,
  sku             text not null,
  store           text not null check (store in ('google_play', 'app_store', 'dev')),
  transaction_id  text not null,             -- store's stable id for the purchase
  raw             jsonb,                     -- verification response, for support/audit
  granted_at      timestamptz not null default now(),
  unique (store, transaction_id)
);
create unique index claims_one_per_account on public.claims (account_id, game_id, sku) where account_id is not null;
create index claims_account_idx on public.claims (account_id);

alter table public.accounts enable row level security;
alter table public.devices  enable row level security;
alter table public.claims   enable row level security;
-- (intentionally no policies)

-- Move a phone to another account and merge its old temp account's claims, atomically.
create or replace function public.move_device(p_device uuid, p_target uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_from uuid; v_kind text;
begin
  select account_id into v_from from devices where id = p_device for update;
  if v_from is null or v_from = p_target then return; end if;
  update devices set account_id = p_target where id = p_device;
  select kind into v_kind from accounts where id = v_from;
  if v_kind = 'temp' then
    update claims c set account_id = p_target
      where c.account_id = v_from
        and not exists (select 1 from claims x where x.account_id = p_target and x.game_id = c.game_id and x.sku = c.sku);
    update claims set account_id = null where account_id = v_from;
    delete from accounts a where a.id = v_from and not exists (select 1 from devices d where d.account_id = v_from);
  end if;
end $$;

revoke all on function public.move_device(uuid, uuid) from public, anon, authenticated;

-- Housekeeping: temp accounts with no phones and no claims (run from a cron job if you like).
create or replace function public.prune_orphan_temp_accounts()
returns integer language sql security definer set search_path = public as $$
  with d as (
    delete from accounts a where a.kind = 'temp'
      and not exists (select 1 from devices where account_id = a.id)
      and not exists (select 1 from claims where account_id = a.id)
    returning 1)
  select count(*)::int from d;
$$;
revoke all on function public.prune_orphan_temp_accounts() from public, anon, authenticated;
