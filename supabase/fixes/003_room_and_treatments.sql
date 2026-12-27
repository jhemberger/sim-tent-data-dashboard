-- Room temperature (the controllers' built-in sensors) and per-chamber
-- treatment settings. Run once in the Supabase SQL editor; safe to re-run.

alter table public.readings add column if not exists room_temp_c real;
alter table public.readings add column if not exists room_rh     real;
alter table public.tents add column if not exists latest_room_temp_c real;
alter table public.tents add column if not exists latest_room_rh     real;
alter table public.tents add column if not exists treatment_temp_c   smallint
  check (treatment_temp_c between 15 and 45);
alter table public.tents add column if not exists treatment_days     smallint
  check (treatment_days between 1 and 6);
alter table public.tents add column if not exists treatment_updated_at timestamptz;

-- Fill room values for readings stored so far: the built-in sensor
-- (accessPort 0), when a probe on another port is reporting the tent.
update public.readings r
set room_temp_c = b.t, room_rh = b.h
from (
  select r2.dev_id, r2.ts,
         max(case when (s ->> 'sensorType')::int = 1 then (s ->> 'sensorData')::real / 100 end) as t,
         max(case when (s ->> 'sensorType')::int = 2 then (s ->> 'sensorData')::real / 100 end) as h
  from public.readings r2, jsonb_array_elements(r2.sensors) s
  where jsonb_typeof(r2.sensors) = 'array'
    and coalesce((s ->> 'accessPort')::int, 0) = 0
    and exists (select 1 from jsonb_array_elements(r2.sensors) p
                where coalesce((p ->> 'accessPort')::int, 0) <> 0)
  group by r2.dev_id, r2.ts
) b
where r.dev_id = b.dev_id and r.ts = b.ts and r.room_temp_c is null;

update public.tents t
set latest_room_temp_c = r.room_temp_c, latest_room_rh = r.room_rh
from (
  select distinct on (dev_id) dev_id, room_temp_c, room_rh
  from public.readings where room_temp_c is not null
  order by dev_id, ts desc
) r
where r.dev_id = t.dev_id;

-- Chart function, now with room averages.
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
grant execute on function public.readings_bucketed(text[], timestamptz, timestamptz, integer)
  to anon, authenticated, service_role;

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
