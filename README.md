# Sim tent data dashboard

Monitoring dashboard and data log for AC Infinity CLOUDCOM 6 controllers in grow tents
running heat wave simulations.

```
AC Infinity cloud ──(every 15 min, GitHub Actions)──▶ Supabase Postgres ◀──(read-only)── Dashboard on GitHub Pages
   collector/collector.py                              supabase/schema.sql                  docs/
```

- **Collector** (`collector/`): a scheduled GitHub Action logs in to the AC Infinity cloud,
  lists every controller and copies each one's logged history (about one reading a minute:
  temperature, humidity, VPD, port speeds) into Supabase. It resumes from the last stored
  reading, so a late or skipped run loses nothing.
- **Database** (`supabase/schema.sql`): tents, readings, heat wave runs with a target
  temperature profile, and which tents are treatment or control in each run.
- **Dashboard** (`docs/`): a static page on GitHub Pages. Live tiles for every tent,
  and temperature, humidity and VPD charts that compare tents, treatment and control means,
  and the run's target profile. With no Supabase settings it shows simulated demo data.

AC Infinity has no official API. The collector uses the endpoints of the AC Infinity app, as
documented by community projects, and could break if AC Infinity changes them.

## Setup

1. **AC Infinity account for the collector.** Only one login per account is live at a time,
   so the collector would sign the phone app out. Create a second AC Infinity account and
   share the controllers with it from the app, or accept that the app gets signed out.
2. **Supabase.** Create a project at supabase.com, open *SQL Editor*, paste
   `supabase/schema.sql` and run it.
3. **GitHub secrets** (*Settings > Secrets and variables > Actions*):
   - `ACI_EMAIL`, `ACI_PASSWORD`: the collector's AC Infinity login
   - `SUPABASE_URL`: the Project URL, e.g. `https://abcd.supabase.co` (*Project Settings > Data API*)
   - `SUPABASE_SERVICE_KEY`: the **secret** key, `sb_secret_...` (*Project Settings > API Keys*).
     Never put it in code. A legacy `service_role` key also works.
4. **Collector.** Run *Actions > Collect tent readings > Run workflow* once. It backfills
   48 hours by default. After that it runs every 15 minutes.
5. **Dashboard.** Put the project URL and the **publishable** key (`sb_publishable_...`, or a
   legacy `anon` key) in `docs/config.js`. That key can only read. Under *Settings > Pages*, set *Source* to *GitHub Actions*. Each push to
   `main` that changes `docs/` deploys the page.

## Keeping the record safe

- **Alerts.** A collector run fails when a controller is offline, when a tent has had no new
  reading for 90 minutes, or when collection errors. GitHub emails you about failed runs if
  *Settings > Notifications > Actions* (your account settings) is set to notify on failed
  workflows. The run summary names each tent and the problem. To silence a tent that's
  unplugged on purpose, add its `dev_id` to a repository variable `IGNORE_DEV_IDS`
  (comma-separated) under *Settings > Secrets and variables > Actions > Variables*.
- **Weekly backup.** Every Monday, *Weekly backup and keepalive* exports every table to CSV,
  including every reading with its raw sensor payload, and attaches the files to a GitHub
  release named `backup-YYYY-MM-DD`. The newest 12 are kept. Run it any time from *Actions*.
- **Keepalive.** GitHub turns off scheduled workflows in a public repo after 60 days without
  commits. The weekly job re-enables the collector and itself to prevent that.
- **Analysis exports.** The dashboard's *Download CSV* gives every logged minute (not chart
  averages) for the selected tents, or the selected run's tents, over the time shown.

## Chamber treatments and sign-in

Each chamber card has a **treatment** setting: temperature (15–45 °C in 5° steps) and
duration (1–6 days). Anyone can see them. Only signed-in lab members can change them.

1. Run `supabase/fixes/003_room_and_treatments.sql` (once).
2. In Supabase *Authentication > Sign In / Providers*, keep **Email** on and turn **off**
   *Allow new users to sign up*.
3. Under *Authentication > URL Configuration*, set the *Site URL* to the dashboard's address
   (e.g. `https://jhemberger.github.io/sim-tent-data-dashboard/`) and add it to *Redirect URLs*.
4. Add each lab member under *Authentication > Users > Invite user*, and list them as editors
   in the SQL editor: `insert into public.editors (email) values ('name@umn.edu');`
5. On the dashboard, enter your email and click the link in the email to sign in. The
   dropdowns then appear and save as soon as they change.

## Room temperature

The probe on each controller measures its tent. The controller's built-in sensor measures
the room, and the header shows the average across controllers with a 24-hour sparkline.

## Recording a heat wave run

In the Supabase table editor:

1. Add a row to `runs` with a name, `starts_at`, optional `ends_at`, and a `profile`, which is
   the target temperature in °C by hours from the start, interpolated linearly:
   `[{"hour":0,"temp_c":26},{"hour":24,"temp_c":34},{"hour":72,"temp_c":38},{"hour":96,"temp_c":26}]`
2. Add one row per tent to `run_tents` with the run id, the tent's `dev_id` and `role`
   (`treatment` or `control`).

Give tents friendly names and an order with `label` and `sort_order` in `tents`.

## Notes

- CLOUDCOM controllers report readings as a list of sensors. When a probe is plugged into
  a port, its reading is used for the tent. Otherwise the controller's built-in sensor is used.
  Every sensor's raw values are kept in `readings.sensors`.

- Readings are public to anyone with the dashboard link, because the page reads with the
  publishable key. To restrict this, turn on Supabase Auth and change the read policies.
- Storage: 13 tents at one reading a minute is about 6.8 million rows a year, around 1 GB
  with indexes, which is past Supabase's free 500 MB tier after about five months.
- Local run: `pip install -r collector/requirements.txt`, then
  `DRY_RUN=1 ACI_EMAIL=... ACI_PASSWORD=... python collector/collector.py` prints what it
  would store. Tests: `pytest collector/tests`.
