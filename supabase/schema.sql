-- Schema for the sim tent data dashboard.
-- Run once in the Supabase SQL editor (Project > SQL Editor > New query).
-- Safe to re-run: every statement is idempotent.

-- ---------------------------------------------------------------------------
-- Tents: one row per AC Infinity controller. The collector keeps the device
-- fields and the latest reading up to date; label/position/notes are yours.
-- ---------------------------------------------------------------------------
create table if not exists public.tents (
  dev_id         text primary key,          -- AC Infinity numeric devId
  dev_code       text,
  dev_name       text,                      -- name set in the AC Infinity app
  label          text,                      -- optional display label, e.g. "Tent 03"
  sort_order     integer,                   -- optional display order
  notes          text,
  dev_type       integer,
  firmware       text,
  online         boolean,
  last_seen_at   timestamptz,
  latest_ts      timestamptz,
  latest_temp_c  real,
  latest_rh      real,
  latest_vpd_kpa real,
  latest_room_temp_c real,
  latest_room_rh     real,
  treatment_temp_c   smallint check (treatment_temp_c between 15 and 45),
  treatment_days     smallint check (treatment_days between 1 and 6),
  treatment_updated_at timestamptz,
  ports          jsonb,                     -- devices on each port, as last reported
  device_info    jsonb,                     -- rest of the controller's status block
  ports_at       timestamptz,
  updated_at     timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Readings: the controller's logged history (about one row per minute).
-- ---------------------------------------------------------------------------
create table if not exists public.readings (
  dev_id      text        not null references public.tents (dev_id) on delete cascade,
  ts          timestamptz not null,
  temp_c      real,
  rh          real,
  vpd_kpa     real,
  room_temp_c real,                         -- controller's built-in sensor (room)
  room_rh     real,
  port_speeds smallint[],                   -- speed 0-10 per port, port 1 first
  sensors     jsonb,                        -- extra sensor payload, if any
  primary key (dev_id, ts)
);
-- Columns added after the first release (no-ops on a fresh install).
alter table public.tents add column if not exists ports       jsonb;
alter table public.tents add column if not exists device_info jsonb;
alter table public.tents add column if not exists ports_at    timestamptz;
alter table public.readings add column if not exists room_temp_c real;
alter table public.readings add column if not exists room_rh     real;
alter table public.tents add column if not exists latest_room_temp_c real;
alter table public.tents add column if not exists latest_room_rh     real;
alter table public.tents add column if not exists treatment_temp_c   smallint
  check (treatment_temp_c between 15 and 45);
alter table public.tents add column if not exists treatment_days     smallint
  check (treatment_days between 1 and 6);
alter table public.tents add column if not exists treatment_updated_at timestamptz;

create index if not exists readings_ts_idx on public.readings (ts);

-- ---------------------------------------------------------------------------
-- Heat wave runs: an experiment, with a target temperature profile.
-- profile is a JSON array of {"hour": <hours from start>, "temp_c": <target>},
-- interpolated linearly, e.g. [{"hour":0,"temp_c":25},{"hour":72,"temp_c":38}].
-- ---------------------------------------------------------------------------
create table if not exists public.runs (
  id         bigint generated always as identity primary key,
  name       text        not null,
  starts_at  timestamptz not null,
  ends_at    timestamptz,
  profile    jsonb       not null default '[]'::jsonb,
  notes      text,
  created_at timestamptz not null default now()
);

create table if not exists public.run_tents (
  run_id bigint not null references public.runs (id) on delete cascade,
  dev_id text   not null references public.tents (dev_id) on delete cascade,
  role   text   not null default 'treatment' check (role in ('treatment', 'control')),
  primary key (run_id, dev_id)
);

-- ---------------------------------------------------------------------------
-- Downsampled readings for charts. Averages readings into fixed buckets so a
-- week across 13 tents stays a small response.
-- ---------------------------------------------------------------------------
drop function if exists public.readings_bucketed(text[], timestamptz, timestamptz, integer);
create function public.readings_bucketed(
  p_dev_ids        text[],
  p_from           timestamptz,
  p_to             timestamptz,
  p_bucket_seconds integer default 300
)
returns table (dev_id text, ts timestamptz, temp_c real, rh real, vpd_kpa real,
               room_temp_c real, room_rh real, n integer)
language sql stable security invoker
as $$
  select r.dev_id,
         to_timestamp(floor(extract(epoch from r.ts) / greatest(p_bucket_seconds, 60))
                      * greatest(p_bucket_seconds, 60)) as ts,
         avg(r.temp_c)::real, avg(r.rh)::real, avg(r.vpd_kpa)::real,
         avg(r.room_temp_c)::real, avg(r.room_rh)::real,
         count(*)::integer
  from public.readings r
  where r.dev_id = any (p_dev_ids) and r.ts >= p_from and r.ts < p_to
  group by 1, 2
  order by 1, 2;
$$;

-- ---------------------------------------------------------------------------
-- Row level security: anyone with the public (anon) key may read; only the
-- service role key used by the collector may write. The dashboard on GitHub
-- Pages uses the anon key, which is safe to publish under these policies.
-- Edit runs and tent labels in the Supabase table editor (it uses your login).
-- ---------------------------------------------------------------------------
alter table public.tents     enable row level security;
alter table public.readings  enable row level security;
alter table public.runs      enable row level security;
alter table public.run_tents enable row level security;

drop policy if exists "public read" on public.tents;
drop policy if exists "public read" on public.readings;
drop policy if exists "public read" on public.runs;
drop policy if exists "public read" on public.run_tents;
create policy "public read" on public.tents     for select to anon, authenticated using (true);
create policy "public read" on public.readings  for select to anon, authenticated using (true);
create policy "public read" on public.runs      for select to anon, authenticated using (true);
create policy "public read" on public.run_tents for select to anon, authenticated using (true);

grant usage on schema public to anon, authenticated;
grant select on public.tents, public.readings, public.runs, public.run_tents to anon, authenticated;
grant execute on function public.readings_bucketed(text[], timestamptz, timestamptz, integer)
  to anon, authenticated, service_role;

-- The collector writes with the secret key, which acts as service_role. Newer
-- Supabase projects don't grant table access to it by default, so grant it here.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.tents, public.readings, public.runs, public.run_tents
  to service_role;

-- ---------------------------------------------------------------------------
-- Who may change treatments from the dashboard: signed-in users whose email
-- is listed here. Add lab members with:
--   insert into public.editors (email) values ('someone@umn.edu');
-- Nobody can read this table through the public API.
-- ---------------------------------------------------------------------------
create table if not exists public.editors (
  email    text primary key,
  added_at timestamptz not null default now()
);
alter table public.editors enable row level security;
revoke all on public.editors from anon, authenticated;

create or replace function public.is_editor()
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.editors
                 where lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;
revoke all on function public.is_editor() from public;
grant execute on function public.is_editor() to authenticated;

-- Editors may change only the treatment columns of a tent.
revoke update on public.tents from authenticated;
grant update (treatment_temp_c, treatment_days, treatment_updated_at) on public.tents to authenticated;
drop policy if exists "editors set treatments" on public.tents;
create policy "editors set treatments" on public.tents
  for update to authenticated using (public.is_editor()) with check (public.is_editor());

-- Runs for the response-surface experiment. Each run (experiment round) has one
-- day/night schedule; each chamber in a run has its own day and night temperature,
-- duration, RH target, trial and microcolony. Signed-in editors (public.editors)
-- create runs and set treatments from the dashboard. Run once in the Supabase SQL
-- editor; safe to re-run.

alter table public.runs add column if not exists day_start_hour smallint not null default 18
  check (day_start_hour between 0 and 23);
alter table public.runs add column if not exists day_hours smallint not null default 16
  check (day_hours between 1 and 23);
alter table public.runs add column if not exists timezone text not null default 'America/Chicago';
alter table public.runs add column if not exists round smallint;

alter table public.run_tents add column if not exists day_temp_c real
  check (day_temp_c between 0 and 50);
alter table public.run_tents add column if not exists night_temp_c real
  check (night_temp_c between 0 and 50);
alter table public.run_tents add column if not exists days smallint
  check (days between 1 and 6);
alter table public.run_tents add column if not exists rh_target real
  check (rh_target between 0 and 100);
alter table public.run_tents add column if not exists trial_id integer;
alter table public.run_tents add column if not exists microcolony_id text;
alter table public.run_tents add column if not exists updated_at timestamptz not null default now();

-- Editors manage runs and their chambers.
grant select, insert, update, delete on public.runs, public.run_tents to authenticated;
grant usage on all sequences in schema public to authenticated;
drop policy if exists "editors manage runs" on public.runs;
create policy "editors manage runs" on public.runs
  for all to authenticated using (public.is_editor()) with check (public.is_editor());
drop policy if exists "editors manage run tents" on public.run_tents;
create policy "editors manage run tents" on public.run_tents
  for all to authenticated using (public.is_editor()) with check (public.is_editor());
