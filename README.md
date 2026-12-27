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
- **Database** (`supabase/schema.sql`): tents, readings, runs (experiment rounds)
  with a day/night schedule, and each chamber's treatment in each run.
- **Dashboard** (`docs/`): a static page on GitHub Pages. Live tiles for every tent,
  and temperature, humidity and VPD charts that compare chambers against
  their day/night targets. With no Supabase settings it shows simulated demo data.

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

- **Every minute, inside Supabase.** GitHub's schedule hasn't fired reliably for this repo,
  so the collector also runs as a Supabase Edge Function that Supabase calls every minute.
  See "Collecting every minute" below. The GitHub workflow still works for manual runs.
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

Treatments belong to a **run** (one experiment round). Anyone can see them. Only signed-in
lab members can create runs or change treatments.

1. Run `supabase/fixes/003_room_and_treatments.sql` and then `supabase/fixes/004_run_treatments.sql` (once each).
2. In Supabase *Authentication > Sign In / Providers*, keep **Email** on and turn **off**
   *Allow new users to sign up*.
3. Under *Authentication > URL Configuration*, set the *Site URL* to the dashboard's address
   (e.g. `https://jhemberger.github.io/sim-tent-data-dashboard/`) and add it to *Redirect URLs*.
4. Add each lab member under *Authentication > Users > Invite user*, and list them as editors
   in the SQL editor: `insert into public.editors (email) values ('name@umn.edu');`
5. On the dashboard, enter your email and click the link in the email to sign in. *New run*
   and *Edit run* then appear next to the run menu, and the chamber cards show dropdowns that
   save as soon as they change.

## Collecting every minute

All in the Supabase dashboard, about 10 minutes:

1. **Deploy the function.** *Edge Functions › Deploy a new function › Via Editor*. Name it
   `collect`, replace the sample code with all of
   [`supabase/functions/collect/index.ts`](supabase/functions/collect/index.ts), and deploy.
2. **Let the scheduler call it.** In the function's *Details*, turn **off** *Verify JWT*
   (*Enforce JWT verification*). The function checks its own secret instead (step 4).
3. **Add the AC Infinity login.** *Edge Functions › Secrets*: add `ACI_EMAIL` and
   `ACI_PASSWORD`, the same values as the GitHub secrets.
4. **Start the schedule.** In the SQL editor, run
   [`supabase/fixes/006_collect_in_supabase.sql`](supabase/fixes/006_collect_in_supabase.sql).
   It prints a `cron_secret`; add it under *Edge Functions › Secrets* as `CRON_SECRET`.

Within a minute the dashboard's status line says "collected just now". Each run is logged in
`collector_runs`, and problems (a controller offline, no new reading for 30 minutes) show
there and on the dashboard. The function keeps its AC Infinity session and logs in again only
when the session ends. AC Infinity allows one live login per account, so if the same account
is used on a phone, the app and the collector will keep signing each other out. Use a
separate AC Infinity account that the controllers are shared with.

To pause it: `select cron.unschedule('collect');` in the SQL editor.

## Room temperature

The probe on each controller measures its tent. The controller's built-in sensor measures
the room, and the header shows the average across controllers with a 24-hour sparkline.

## Runs (experiment rounds)

A run is one round of the experiment: a start, an optional end, and a day/night schedule.
The lab runs an inverted cycle, so day is 6 PM to 10 AM and night is 10 AM to 6 PM by default.
Each chamber in a run has a day temperature (10–45 °C), a night temperature, a duration
(1–6 days from the run start), an RH target (30%), and its trial and microcolony ids.
When its duration ends, the chamber returns to optimal conditions (25 °C day, 22 °C night)
until the run ends.

1. Sign in and click **New run**. Give the name, round number, start and end.
2. Optionally pick the experiment design CSV. The rows for that round are matched to
   controllers by `chamber_id` (`chamber-09` matches `ibug-hw-chamber-09`) and fill in every
   chamber's treatment. Date columns in the file are ignored.
3. Or set each chamber's day temperature and duration on its card. Its night temperature
   follows the design (10→5, 15→10, 20→15, 25→22, 30→25, 35→27, 40→30, 45→33 °C).

Selecting a run shows its chambers on the charts, each with a dashed target line in its own
color. The CSV download adds the run, round, trial, microcolony, treatment, phase (treatment
or recovery), day or night period, and target temperature to every reading.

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
