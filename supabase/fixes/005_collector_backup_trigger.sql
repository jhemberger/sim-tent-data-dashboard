-- Main trigger for the collector. GitHub's own schedule has proved unreliable for this
-- repo, so this has Supabase start the "Collect tent readings" workflow every 5 minutes.
-- (Change '*/5 * * * *' below to '*/2 * * * *' for fresher data; re-run to apply.)
-- Runs never overlap (the workflow has a concurrency group) and re-reading a window
-- just overwrites the same rows, so having both schedules is harmless.
--
-- Before running this:
-- 1. On GitHub: Settings > Developer settings > Personal access tokens > Fine-grained
--    tokens > Generate new token. Repository access: only sim-tent-data-dashboard.
--    Permissions: Actions = Read and write. Pick an expiry and set a reminder to renew it.
-- 2. Paste the token below in place of PASTE_TOKEN_HERE (once, in the do block), run this whole file once in the
--    Supabase SQL editor, then clear the token from the editor. It is stored encrypted
--    in Supabase Vault, not in this repo.
--
-- To stop it later: select cron.unschedule('dispatch-collector');
-- To see recent calls: select * from net._http_response order by created desc limit 5;
--   (status_code 204 means GitHub accepted it.)

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Store (or replace) the token in Vault.
do $$
declare
  token text := 'PASTE_TOKEN_HERE';
  sid uuid;
begin
  if token = 'PASTE_TOKEN_HERE' then raise exception 'Paste your GitHub token into this file first.'; end if;
  select id into sid from vault.secrets where name = 'github_dispatch_token';
  if sid is null then perform vault.create_secret(token, 'github_dispatch_token');
  else perform vault.update_secret(sid, token); end if;
end $$;

-- Re-running with the same job name replaces the schedule.
select cron.schedule(
  'dispatch-collector',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := 'https://api.github.com/repos/jhemberger/sim-tent-data-dashboard/actions/workflows/collect.yml/dispatches',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'github_dispatch_token'),
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'sim-tent-collector'),
    body := '{"ref":"main"}'::jsonb);
  $$
);
