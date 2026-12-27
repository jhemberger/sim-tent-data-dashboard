-- One-off repair for readings stored before the collector understood CLOUDCOM
-- controllers. Those rows have temp_c/rh/vpd_kpa = 0 and the real values only
-- in the `sensors` list. Run once in the Supabase SQL editor; safe to re-run.
--
-- Same rule as the collector: a plugged-in probe (accessPort <> 0) wins over the
-- controller's built-in sensor (accessPort 0). sensorType 1 = temperature,
-- 2 = humidity, 3 = VPD, each x100.

create or replace function pg_temp.sensor_value(p_sensors jsonb, p_type int)
returns real language sql immutable as $$
  select (s ->> 'sensorData')::real / 100
  from jsonb_array_elements(case when jsonb_typeof(p_sensors) = 'array' then p_sensors else '[]'::jsonb end) s
  where (s ->> 'sensorType')::int = p_type and s ? 'sensorData'
  order by coalesce((s ->> 'accessPort')::int, 0) = 0, coalesce((s ->> 'accessPort')::int, 0)
  limit 1
$$;

update public.readings
set temp_c  = pg_temp.sensor_value(sensors, 1),
    rh      = pg_temp.sensor_value(sensors, 2),
    vpd_kpa = pg_temp.sensor_value(sensors, 3)
where sensors is not null
  and pg_temp.sensor_value(sensors, 1) is not null;

-- Rows with no reading at all were stored as zeros; mark them missing.
update public.readings
set temp_c = null, rh = null, vpd_kpa = null
where temp_c = 0 and rh = 0 and sensors is null;

-- Port speeds were decoded for 128 ports and are all zero: drop them.
update public.readings
set port_speeds = null
where port_speeds is not null
  and (array_length(port_speeds, 1) > 16 or 0 = all (port_speeds));

-- Refresh each tent's latest reading.
update public.tents t
set latest_ts = r.ts, latest_temp_c = r.temp_c, latest_rh = r.rh, latest_vpd_kpa = r.vpd_kpa
from (
  select distinct on (dev_id) dev_id, ts, temp_c, rh, vpd_kpa
  from public.readings
  where temp_c is not null
  order by dev_id, ts desc
) r
where r.dev_id = t.dev_id;
