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
