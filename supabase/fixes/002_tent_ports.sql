-- Adds what each controller reports about the devices on its ports (lights,
-- heaters, fans...), shown on the dashboard's tent cards. Run once in the
-- Supabase SQL editor; safe to re-run. Account and network details are
-- removed by the collector before they are stored.
alter table public.tents add column if not exists ports       jsonb;
alter table public.tents add column if not exists device_info jsonb;
alter table public.tents add column if not exists ports_at    timestamptz;
