-- Collect readings inside Supabase, every minute, with no GitHub involved.
-- Supabase's scheduler (pg_cron) calls the Edge Function "collect"
-- (supabase/functions/collect/index.ts). See "Collecting every minute" in the
-- README for the steps; run this file after the function is deployed. Safe to re-run.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- The saved AC Infinity session, so the function doesn't log in every minute.
-- Private: only the function (service role) can read it.
create table if not exists public.collector_state (
  key        text primary key,
  value      text,
  updated_at timestamptz not null default now()
);
alter table public.collector_state enable row level security;
revoke all on public.collector_state from anon, authenticated;
grant select, insert, update, delete on public.collector_state to service_role;

-- One row per collection, shown on the dashboard. Kept for 7 days.
create table if not exists public.collector_runs (
  id       bigint generated always as identity primary key,
  ran_at   timestamptz not null default now(),
  ok       boolean not null,
  readings integer not null default 0,
  seconds  real,
  problems jsonb not null default '[]'::jsonb
);
create index if not exists collector_runs_ran_at on public.collector_runs (ran_at desc);
alter table public.collector_runs enable row level security;
drop policy if exists "public read" on public.collector_runs;
create policy "public read" on public.collector_runs for select to anon, authenticated using (true);
grant select on public.collector_runs to anon, authenticated;
grant select, insert, update, delete on public.collector_runs to service_role;
grant usage on all sequences in schema public to service_role;

-- A shared secret so only this schedule can start the function. Generated once.
select vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'collect_cron_secret')
where not exists (select 1 from vault.secrets where name = 'collect_cron_secret');

-- Replace the GitHub trigger from fix 005, if it was set up.
select cron.unschedule(jobname) from cron.job where jobname = 'dispatch-collector';

-- Every minute. Re-running replaces the schedule.
select cron.schedule(
  'collect',
  '* * * * *',
  $$
  select net.http_post(
    url := 'https://uzyirofiezyjpnibabkp.supabase.co/functions/v1/collect',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'collect_cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000);
  $$
);

-- Copy this value into the function's secrets as CRON_SECRET (README step 3).
select decrypted_secret as cron_secret from vault.decrypted_secrets where name = 'collect_cron_secret';
