/* Heat wave tents dashboard: static page, reads Supabase with the anon key. */
(() => {
  "use strict";

  const CFG = window.DASHBOARD_CONFIG || {};
  const DEMO = !CFG.supabaseUrl || !CFG.supabaseAnonKey;
  const MAX_SELECTED = 8;
  const MAX_POINTS = 900; // per tent per chart; keeps each request under PostgREST's 1000-row cap
  const REFRESH_MS = 60 * 1000; // the collector runs every 5 minutes
  const HOUR = 3600 * 1000;
  // Experiment design (2026 heat wave pollination, response surface): day temperatures
  // 10-45 C in 5 C steps for 1-6 days, each with its own night temperature, at 30% RH.
  // Night temperatures and RH can be overridden per chamber by importing the design CSV.
  const TEMPS = [10, 15, 20, 25, 30, 35, 40, 45];
  const DAYS = [1, 2, 3, 4, 5, 6];
  const NIGHT_FOR = { 10: 5, 15: 10, 20: 15, 25: 22, 30: 25, 35: 27, 40: 30, 45: 33 };
  const nightFor = (day) => (day == null ? null : NIGHT_FOR[day] ?? null);
  const DEFAULT_RH = 30;
  const RECOVERY = { day: 25, night: 22 }; // "optimal" conditions after a chamber's treatment ends
  const RT_BLANK = { role: "treatment", day_temp_c: null, night_temp_c: null, days: null, rh_target: null,
                     trial_id: null, microcolony_id: null };

  const state = {
    tents: [],
    runs: [],
    hours: 24,
    unit: localStorage.getItem("unit") || "C",
    selected: [],        // dev_ids in selection order
    slotOf: new Map(),   // dev_id -> categorical slot 1..8 (follows the tent, not its rank)
    runId: "",
    showTable: false,
    lastSeries: null,
  };

  const $ = (id) => document.getElementById(id);
  const css = (name) => getComputedStyle(document.querySelector(".viz-root")).getPropertyValue(name).trim();

  // ------------------------------------------------------------------ data
  const api = DEMO ? demoApi() : supabaseApi(CFG.supabaseUrl, CFG.supabaseAnonKey);

  // ------------------------------------------------------------------ sign-in
  // Email magic link (Supabase Auth, no library). Only users you add in Supabase
  // can sign in, and only those listed in public.editors can change treatments.
  const auth = (() => {
    const KEY = "sb_session";
    let session = JSON.parse(localStorage.getItem(KEY) || "null");
    const save = (s) => { session = s; s ? localStorage.setItem(KEY, JSON.stringify(s)) : localStorage.removeItem(KEY); };
    // Returning from the emailed link: tokens arrive in the URL fragment.
    const frag = new URLSearchParams(location.hash.slice(1));
    if (frag.get("access_token")) {
      save({ access_token: frag.get("access_token"), refresh_token: frag.get("refresh_token"),
             expires_at: Date.now() + Number(frag.get("expires_in") || 3600) * 1000, email: null });
      history.replaceState(null, "", location.pathname + location.search);
    }
    const email = () => {
      if (!session) return null;
      if (session.email) return session.email;
      try { return JSON.parse(atob(session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email; }
      catch { return null; }
    };
    return {
      demo: DEMO,
      signedIn: () => DEMO || !!session,
      email: () => (DEMO ? "demo" : email()),
      async token() {
        if (DEMO || !session) return DEMO ? "demo" : null;
        if (Date.now() > session.expires_at - 60000) {
          const r = await fetch(`${api.authRoot}/auth/v1/token?grant_type=refresh_token`, {
            method: "POST", headers: { apikey: api.key, "Content-Type": "application/json" },
            body: JSON.stringify({ refresh_token: session.refresh_token }) });
          if (!r.ok) { save(null); return null; }
          const j = await r.json();
          save({ access_token: j.access_token, refresh_token: j.refresh_token,
                 expires_at: Date.now() + j.expires_in * 1000, email: j.user && j.user.email });
        }
        return session.access_token;
      },
      async sendLink(address) {
        const redirect = location.origin + location.pathname;
        const r = await fetch(`${api.authRoot}/auth/v1/otp?redirect_to=${encodeURIComponent(redirect)}`, {
          method: "POST", headers: { apikey: api.key, "Content-Type": "application/json" },
          body: JSON.stringify({ email: address, create_user: false }) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).msg || `sign-in failed (${r.status})`);
      },
      signOut() { save(null); },
    };
  })();

  function supabaseApi(url, key) {
    const root = url.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
    const base = root + "/rest/v1"; // accepts either form of the URL
    // New publishable keys (sb_publishable_...) are not JWTs and go only in apikey;
    // legacy anon JWTs (eyJ...) also go in Authorization.
    const headers = key.startsWith("eyJ") ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
    async function write(path, method, body, prefer = "return=representation") {
      const token = await auth.token();
      if (!token) throw new Error("Sign in to make changes.");
      const r = await fetch(base + path, {
        method, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { apikey: key, Authorization: `Bearer ${token}`, "Content-Type": "application/json", Prefer: prefer },
      });
      if (r.status === 401 || r.status === 403) throw new Error("Your account isn't allowed to make changes. Ask to be added as an editor.");
      if (!r.ok) throw new Error(`save failed: ${r.status} ${await r.text()}`);
      return r.status === 204 ? [] : r.json();
    }
    async function get(path) {
      const r = await fetch(base + path, { headers });
      if (!r.ok) throw new Error(`${path.split("?")[0]}: ${r.status} ${await r.text()}`);
      return r.json();
    }
    return {
      tents: () => get("/tents?select=*&order=sort_order.asc.nullslast,label.asc.nullslast,dev_name.asc"),
      // The newest collection, once supabase/fixes/006 is applied (empty before that).
      lastRun: () => get("/collector_runs?select=ran_at,ok,problems&order=ran_at.desc&limit=1").catch(() => []),
      runs: () => get("/runs?select=*,run_tents(dev_id,role,day_temp_c,night_temp_c,days,rh_target,trial_id,microcolony_id)&order=starts_at.desc"),
      async series(devId, from, to, bucketS) {
        const r = await fetch(base + "/rpc/readings_bucketed", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ p_dev_ids: [devId], p_from: new Date(from).toISOString(),
                                 p_to: new Date(to).toISOString(), p_bucket_seconds: bucketS }),
        });
        if (!r.ok) throw new Error(`readings: ${r.status} ${await r.text()}`);
        return (await r.json()).map((p) => ({ t: Date.parse(p.ts), temp_c: p.temp_c, rh: p.rh, vpd_kpa: p.vpd_kpa,
                                               room_temp_c: p.room_temp_c, room_rh: p.room_rh }));
      },
      // Edits need a signed-in lab member listed in public.editors (see auth below).
      async saveRun(run) {
        const body = (({ name, round, starts_at, ends_at, day_start_hour, day_hours, notes }) =>
          ({ name, round, starts_at, ends_at, day_start_hour, day_hours, notes }))(run);
        const rows = await write(run.id ? `/runs?id=eq.${run.id}` : "/runs", run.id ? "PATCH" : "POST", body);
        if (!rows.length) throw new Error("Your account isn't allowed to edit runs.");
        return rows[0];
      },
      // row = {dev_id, day_temp_c, night_temp_c, days, rh_target, trial_id, microcolony_id}, or
      // {dev_id} alone to take the chamber out of the run.
      async setRunTent(runId, row) {
        if (row.day_temp_c == null && row.days == null) {
          await write(`/run_tents?run_id=eq.${runId}&dev_id=eq.${encodeURIComponent(row.dev_id)}`, "DELETE");
          return;
        }
        const rows = await write("/run_tents?on_conflict=run_id,dev_id", "POST",
          { ...RT_BLANK, ...row, run_id: runId, updated_at: new Date().toISOString() },
          "resolution=merge-duplicates,return=representation");
        if (!rows.length) throw new Error("Your account isn't allowed to edit treatments.");
      },
      authRoot: root, key,
      // Every stored reading for one tent, paged on the timestamp.
      async raw(devId, from, to) {
        const out = [];
        let after = new Date(from - 1).toISOString();
        const end = new Date(to).toISOString();
        for (;;) {
          const page = await get(`/readings?select=ts,temp_c,rh,vpd_kpa&dev_id=eq.${encodeURIComponent(devId)}` +
            `&ts=gt.${encodeURIComponent(after)}&ts=lt.${encodeURIComponent(end)}&order=ts.asc&limit=1000`);
          out.push(...page.map((p) => ({ t: Date.parse(p.ts), temp_c: p.temp_c, rh: p.rh, vpd_kpa: p.vpd_kpa })));
          if (page.length < 1000) return out;
          after = page[page.length - 1].ts;
        }
      },
    };
  }

  // Simulated data so the page can be previewed before Supabase is set up.
  function demoApi() {
    const now = Date.now();
    const runStart = now - 60 * HOUR;
    const tents = Array.from({ length: 12 }, (_, i) => ({
      dev_id: String(1000 + i), dev_name: `Chamber ${String(i + 1).padStart(2, "0")}`, label: null,
      online: i !== 10, latest_ts: new Date(i === 10 ? now - 3 * HOUR : now).toISOString(),
    }));
    const runs = [{ id: 1, name: "Round 1 (demo)", round: 1, starts_at: new Date(runStart).toISOString(),
                    ends_at: new Date(runStart + 7 * 24 * HOUR).toISOString(), day_start_hour: 18, day_hours: 16,
                    timezone: "America/Chicago", notes: "Simulated data",
                    run_tents: tents.slice(0, 10).map((t, i) => {
                      const day = 25 + 5 * (i % 5);
                      return { ...RT_BLANK, dev_id: t.dev_id, day_temp_c: day, night_temp_c: nightFor(day),
                               days: i % 2 ? 6 : 3, rh_target: 30, trial_id: 21 + i, microcolony_id: `r1-${String(i + 1).padStart(2, "0")}` };
                    }) }];
    const noise = (seed, t) => Math.sin(t / 7.3e5 + seed * 1.7) * 0.4 + Math.sin(t / 2.1e5 + seed) * 0.25;
    function point(i, t) {
      const diurnal = 2.5 * Math.sin(((t / HOUR) % 24) / 24 * 2 * Math.PI - Math.PI / 2);
      const rt = runs[0].run_tents.find((r) => r.dev_id === String(1000 + i));
      const target = t >= runStart && rt ? targetAt(runs[0], rt, t) : null;
      const base = target != null ? target - 0.4 : 22 + diurnal;
      const temp = base + noise(i, t) + (i % 3) * 0.3;
      const rh = 62 - (temp - 25) * 1.4 + noise(i + 5, t) * 3;
      const svp = 0.6108 * Math.exp((17.27 * temp) / (temp + 237.3));
      const roomT = 22.5 + 0.8 * Math.sin(((t / HOUR) % 24) / 24 * 2 * Math.PI) + noise(i + 9, t) * 0.3;
      return { t, temp_c: +temp.toFixed(2), rh: +rh.toFixed(1), vpd_kpa: +(svp * (1 - rh / 100)).toFixed(2),
               room_temp_c: +roomT.toFixed(2), room_rh: +(31 + noise(i + 3, t) * 2).toFixed(1) };
    }
    tents.forEach((t, i) => {
      t.ports_at = new Date(now).toISOString();
      t.latest_room_temp_c = 22.4 + (i % 4) * 0.2;
      t.latest_room_rh = 31 + (i % 3);
      t.ports = [
        { port: 1, portName: "Grow light", online: 1, speak: 8, loadState: 1, curMode: 7 },
        { port: 2, portName: "Heater", online: 1, speak: i < 6 ? 10 : 0, loadState: i < 6 ? 1 : 0, curMode: 3 },
        { port: 3, portName: "Exhaust fan", online: 1, speak: 3 + (i % 3), loadState: 1, curMode: 3 },
        { port: 4, portName: "Humidifier", online: 1, speak: 0, loadState: 0, curMode: 1 },
        { port: 5, portName: "", online: 0 },
      ];
    });
    tents.forEach((t, i) => { const p = point(i, now); Object.assign(t, { latest_temp_c: p.temp_c, latest_rh: p.rh, latest_vpd_kpa: p.vpd_kpa }); });
    return {
      tents: async () => tents,
      lastRun: async () => [{ ran_at: new Date(now).toISOString(), ok: true, problems: [] }],
      runs: async () => runs,
      async series(devId, from, to, bucketS) {
        const i = Number(devId) - 1000;
        const step = bucketS * 1000;
        const out = [];
        for (let t = Math.ceil(from / step) * step; t < to; t += step) {
          if (i === 10 && t > now - 3 * HOUR) break;            // an offline tent
          if (i === 4 && t > now - 30 * HOUR && t < now - 28 * HOUR) continue; // a data gap
          out.push(point(i, t));
        }
        return out;
      },
      raw(devId, from, to) { return this.series(devId, from, to, 60); },
      async saveRun(run) {
        if (run.id) { Object.assign(runs.find((r) => r.id === run.id), run); return run; }
        const r = { ...run, id: Math.max(0, ...runs.map((x) => x.id)) + 1, timezone: "America/Chicago", run_tents: [] };
        runs.unshift(r); return r;
      },
      async setRunTent(runId, row) {
        const run = runs.find((r) => r.id === runId);
        run.run_tents = run.run_tents.filter((r) => r.dev_id !== row.dev_id);
        if (row.day_temp_c != null || row.days != null) run.run_tents.push({ ...RT_BLANK, ...row });
      },
    };
  }

  // ------------------------------------------------------------- helpers
  const toUnit = (c) => (c == null ? null : state.unit === "F" ? c * 9 / 5 + 32 : c);
  const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? "–" : v.toFixed(d));
  const tentName = (t) => t.label || t.dev_name || t.dev_code || t.dev_id;
  const tentById = (id) => state.tents.find((t) => t.dev_id === id);
  const currentRun = () => state.runs.find((r) => String(r.id) === state.runId);

  // Target for one chamber in a run. Each day, from day_start_hour for day_hours (in the
  // run's time zone; the lab runs an inverted cycle, day 6 PM to 10 AM), the chamber
  // targets its day temperature, and its night temperature the rest of the time. Its
  // duration counts days from the run start; after that it returns to optimal
  // conditions (25 C day, 22 C night) until the run ends.
  function localHour(t, tz) {
    const cache = (localHour.fmt = localHour.fmt || new Map());
    if (!cache.has(tz)) cache.set(tz, new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", hourCycle: "h23" }));
    const parts = cache.get(tz).formatToParts(new Date(t));
    return Number(parts.find((p) => p.type === "hour").value) + Number(parts.find((p) => p.type === "minute").value) / 60;
  }
  function inDay(run, t) {
    const d0 = run.day_start_hour ?? 18, len = run.day_hours ?? 16;
    return ((localHour(t, run.timezone || "America/Chicago") - d0 + 24) % 24) < len;
  }
  // "treatment", "recovery" (duration over, run still going) or null (outside the run).
  function phaseAt(run, rt, t) {
    if (!run || !rt || rt.day_temp_c == null || !rt.days) return null;
    const start = Date.parse(run.starts_at);
    if (t < start || (run.ends_at && t > Date.parse(run.ends_at))) return null;
    return t < start + rt.days * 24 * HOUR ? "treatment" : "recovery";
  }
  function targetAt(run, rt, t) {
    const phase = phaseAt(run, rt, t);
    if (!phase) return null;
    if (phase === "recovery") return inDay(run, t) ? RECOVERY.day : RECOVERY.night;
    return inDay(run, t) ? rt.day_temp_c : rt.night_temp_c ?? nightFor(rt.day_temp_c);
  }
  const rhTargetAt = (run, rt, t) => (phaseAt(run, rt, t) ? rt.rh_target ?? DEFAULT_RH : null);
  const runTent = (run, devId) => (run ? run.run_tents.find((r) => r.dev_id === devId) : null);
  const hourLabel = (h) => new Date(2000, 0, 1, Math.floor(h), Math.round((h % 1) * 60)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  function scheduleText(run) {
    const d0 = run.day_start_hour ?? 18, len = run.day_hours ?? 16;
    return `Day ${hourLabel(d0)}–${hourLabel((d0 + len) % 24)}, night ${hourLabel((d0 + len) % 24)}–${hourLabel(d0)}`;
  }

  function timeLabel(ms, spanH) {
    const d = new Date(ms);
    if (spanH <= 24) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " +
           d.toLocaleTimeString([], { hour: "numeric" });
  }

  function window_() {
    const run = currentRun();
    if (run) {
      const from = Date.parse(run.starts_at);
      const end = run.ends_at ? Date.parse(run.ends_at) : Date.now();
      return { from, to: Math.min(end, Date.now()) + 60 * 1000 };
    }
    const to = Date.now();
    return { from: to - state.hours * HOUR, to };
  }

  function bucketFor(from, to) {
    const raw = (to - from) / 1000 / MAX_POINTS;
    const steps = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
    return steps.find((s) => s >= raw) || 21600;
  }

  function statusOf(t) {
    const ageMin = t.latest_ts ? (Date.now() - Date.parse(t.latest_ts)) / 60000 : Infinity;
    if (t.online === false) return { key: "critical", label: "Offline" };
    if (ageMin > (CFG.staleMinutes || 30)) return { key: "warning", label: `No data for ${Math.round(ageMin / 60) || "<1"} h` };
    return { key: "good", label: "Online" };
  }

  // ------------------------------------------------------------- treatments
  const deg = (c) => `${fmt(toUnit(c), 0)}°${state.unit}`;
  const treatmentLabel = (rt) => rt && rt.day_temp_c != null && rt.days
    ? `${deg(rt.day_temp_c)} · ${rt.days} d` : "Not in run";
  function treatmentMeta(rt) {
    if (!rt || rt.day_temp_c == null) return "";
    const bits = [`night ${deg(rt.night_temp_c ?? nightFor(rt.day_temp_c))}`, `${fmt(rt.rh_target ?? DEFAULT_RH, 0)}% RH`];
    if (rt.trial_id != null) bits.push(`trial ${rt.trial_id}`);
    if (rt.microcolony_id) bits.push(escapeHtml(rt.microcolony_id));
    return `<div class="tmeta">${bits.join(" · ")}</div>`;
  }

  // A chamber's treatment belongs to the selected run.
  function treatmentHtml(t) {
    const run = currentRun();
    if (!run) return "";
    const rt = runTent(run, t.dev_id);
    if (!auth.signedIn()) {
      return `<div class="treat"><span class="tlabel">Treatment</span><span class="tvalue">${treatmentLabel(rt)}</span>${treatmentMeta(rt)}</div>`;
    }
    const opt = (vals, cur, fmtFn) => `<option value="">–</option>` +
      vals.map((v) => `<option value="${v}"${Number(cur) === v ? " selected" : ""}>${fmtFn(v)}</option>`).join("");
    return `<div class="treat"><span class="tlabel">Treatment</span>
      <select data-k="temp" aria-label="Day temperature">${opt(TEMPS, rt && rt.day_temp_c, deg)}</select>
      <select data-k="days" aria-label="Duration">${opt(DAYS, rt && rt.days, (v) => `${v} day${v > 1 ? "s" : ""}`)}</select>${treatmentMeta(rt)}</div>`;
  }

  async function saveTreatment(t, el) {
    const run = currentRun();
    if (!run) return;
    const temp = Number(el.querySelector('select[data-k="temp"]').value) || null;
    const days = Number(el.querySelector('select[data-k="days"]').value) || null;
    const old = runTent(run, t.dev_id) || {};
    // A new day temperature brings its design night temperature; other fields are kept.
    const row = { ...RT_BLANK, ...old, dev_id: t.dev_id, day_temp_c: temp, days,
                  night_temp_c: temp === old.day_temp_c ? old.night_temp_c : nightFor(temp),
                  rh_target: old.rh_target ?? DEFAULT_RH };
    try {
      await api.setRunTent(run.id, row);
      run.run_tents = run.run_tents.filter((r) => r.dev_id !== t.dev_id);
      if (temp != null || days != null) run.run_tents.push(row);
      renderTiles(); // redraws the card's night temperature and RH
      const box = $("tiles").children[state.tents.indexOf(t)]?.querySelector(".treat");
      if (box) { box.classList.add("saved"); setTimeout(() => box.classList.remove("saved"), 1500); }
      loadCharts();
    } catch (e) { showError(e.message, 6000); renderTiles(); }
  }

  // ------------------------------------------------------------- peripherals
  // Mode codes as the AC Infinity app numbers them (curMode / atType / modeType).
  const MODES = { 1: "Off", 2: "On", 3: "Auto", 4: "Timer", 5: "Timer", 6: "Cycle", 7: "Schedule", 8: "VPD" };
  const num = (...vals) => { for (const v of vals) if (v !== undefined && v !== null && v !== "") return Number(v); return null; };

  // Bootstrap Icons (the set the lab website uses), picked from the device name.
  const ICONS = [
    [/light|lamp|led|grow/i, "bi-lightbulb"], [/heat|warm/i, "bi-fire"],
    [/dehumid/i, "bi-moisture"], [/humid|mist|fog/i, "bi-droplet-half"],
    [/a\/?c\b|air ?con|cool|chill/i, "bi-snow"], [/fan|exhaust|intake|vent|blower|circ/i, "bi-fan"],
    [/pump|water/i, "bi-water"], [/co2|co₂/i, "bi-cloud"],
  ];
  function prettyPortName(raw) {
    if (!raw) return "";
    if (!/^common_/.test(raw)) return raw;
    const words = raw.replace(/^common_/, "").replace(/_/g, " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  const iconFor = (name) => (ICONS.find(([re]) => re.test(name)) || [null, "bi-plug"])[1];

  function portsOf(t) {
    // Port 0 is the controller itself. Default names come as app keys like
    // "common_grow_light"; names you set in the app come through as typed.
    return (Array.isArray(t.ports) ? t.ports : [])
      .filter((p) => p && Number(p.port) > 0 && (Number(p.online) === 1 || p.portName))
      .map((p) => {
        const level = num(p.speak, p.speed, p.curSpeed);
        const on = Number(p.loadState) === 1 || (level != null && level > 0);
        const mode = MODES[num(p.curMode, p.atType, p.modeType, p.mode)] || null;
        const name = prettyPortName(p.portName) || `Port ${p.port}`;
        return { port: p.port, name, connected: Number(p.online) !== 0, on, level, mode, icon: iconFor(name, p) };
      })
      .sort((a, b) => (a.port || 0) - (b.port || 0));
  }

  function portsHtml(t) {
    const ports = portsOf(t);
    if (!ports.length) return "";
    const rows = ports.map((p) => {
      const state = !p.connected ? "Not connected" : p.on ? (p.level != null ? `${p.level}/10` : "On") : "Off";
      const mode = p.connected && p.mode && p.mode !== "Off" && p.mode !== "On" ? `<em>${p.mode}</em>` : "";
      return `<li class="${!p.connected ? "nc" : p.on ? "on" : "off"}" title="${escapeHtml(p.name)}: ${state}${p.mode ? ", " + p.mode : ""}">
        <span class="pdot"></span><i class="bi ${p.icon}" aria-hidden="true"></i><span class="pname">${escapeHtml(p.name)}</span>
        <span class="pstate">${state}</span><span class="pmode">${mode}</span></li>`;
    }).join("");
    return `<ul class="ports" aria-label="Devices">${rows}</ul>`;
  }

  // ------------------------------------------------------------- tiles
  function sparkPath(points, w = 160, h = 28) {
    const ys = points.map((p) => p.temp_c).filter((v) => v != null);
    if (ys.length < 2) return "";
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const lo = Math.min(...ys), hi = Math.max(...ys), pad = (hi - lo) * 0.1 || 0.5;
    let d = "", prev = null;
    for (const p of points) {
      if (p.temp_c == null) { prev = null; continue; }
      const x = ((p.t - t0) / (t1 - t0 || 1)) * w;
      const y = h - ((p.temp_c - lo + pad) / (hi - lo + 2 * pad)) * h;
      d += (prev && p.t - prev.t < 2 * 1800 * 1000 ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
      prev = p;
    }
    return d;
  }

  function renderTiles(sparks = state.sparks || {}) {
    state.sparks = sparks;
    renderRoom(sparks);
    const run = currentRun();
    const host = $("tiles");
    host.innerHTML = "";
    for (const t of state.tents) {
      const s = statusOf(t);
      const slot = state.slotOf.get(t.dev_id);
      const el = document.createElement("article");
      el.tabIndex = 0;
      el.setAttribute("role", "button");
      el.className = "tile" + (slot ? " selected" : "");
      el.setAttribute("aria-pressed", slot ? "true" : "false");
      if (slot) el.style.setProperty("--sel", `var(--series-${slot})`);
      el.innerHTML = `
        <div class="name"><span class="swatch"></span>${escapeHtml(tentName(t))}</div>
        <div class="big">${fmt(toUnit(t.latest_temp_c))}°${state.unit}</div>
        <div class="row"><span>${fmt(t.latest_rh, 0)}% RH</span><span>${fmt(t.latest_vpd_kpa, 2)} kPa</span></div>
        <svg viewBox="0 0 160 28" preserveAspectRatio="none" aria-hidden="true"><path d="${sparkPath(sparks[t.dev_id] || [])}"/></svg>
        ${treatmentHtml(t)}
        ${portsHtml(t)}
        <div class="status"><span class="dot" style="background:var(--${s.key})"></span>${s.label}</div>`;
      el.addEventListener("click", (e) => { if (!e.target.closest(".treat")) toggleTent(t.dev_id); });
      el.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === el) { e.preventDefault(); toggleTent(t.dev_id); }
      });
      for (const sel of el.querySelectorAll(".treat select")) sel.addEventListener("change", () => saveTreatment(t, el));
      host.appendChild(el);
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function toggleTent(id) {
    if (state.slotOf.has(id)) {
      state.slotOf.delete(id);
      state.selected = state.selected.filter((x) => x !== id);
    } else {
      if (state.selected.length >= MAX_SELECTED) {
        showError(`Up to ${MAX_SELECTED} tents can be compared at once. Deselect one first.`, 4000);
        return;
      }
      const used = new Set(state.slotOf.values());
      const slot = [1, 2, 3, 4, 5, 6, 7, 8].find((n) => !used.has(n));
      state.slotOf.set(id, slot);
      state.selected.push(id);
    }
    renderTiles();
    loadCharts();
  }

  // ------------------------------------------------------------- charts
  const charts = {};
  const crosshair = {
    id: "crosshair",
    afterDraw(chart) {
      const a = chart.tooltip && chart.tooltip.getActiveElements();
      if (!a || !a.length) return;
      const x = a[0].element.x, { top, bottom } = chart.chartArea, ctx = chart.ctx;
      ctx.save(); ctx.strokeStyle = css("--text-secondary"); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke(); ctx.restore();
    },
  };

  function makeChart(canvasId, digits, unitFn) {
    const ctx = $(canvasId);
    return new Chart(ctx, {
      type: "line",
      data: { labels: [], datasets: [] },
      plugins: [crosshair],
      options: {
        animation: false, responsive: true, maintainAspectRatio: false, spanGaps: false,
        interaction: { mode: "index", intersect: false },
        elements: { point: { radius: 0, hoverRadius: 4, hitRadius: 8 }, line: { borderWidth: 2, tension: 0 } },
        plugins: {
          legend: { display: false },
          tooltip: {
            filter: (item) => item.parsed.y != null,
            callbacks: {
              title: (items) => items.length ? new Date(Number(items[0].label)).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "",
              label: (item) => ` ${item.dataset.label}: ${fmt(item.parsed.y, digits)}${unitFn()}`,
            },
          },
        },
        scales: {
          x: { ticks: { autoSkip: true, maxTicksLimit: 8, maxRotation: 0, color: css("--text-secondary"),
                        callback(v) { return timeLabel(Number(this.getLabelForValue(v)), state.spanH); } },
               grid: { display: false }, border: { color: css("--border") } },
          y: { ticks: { color: css("--text-secondary"), maxTicksLimit: 6 }, grid: { color: css("--grid") }, border: { display: false } },
        },
      },
    });
  }

  // Light, dark, or follow the system ("auto"). Charts read colors when built, so rebuild them.
  function setTheme(theme) {
    if (theme === "light" || theme === "dark") { document.documentElement.dataset.theme = theme; localStorage.setItem("theme", theme); }
    else { delete document.documentElement.dataset.theme; localStorage.removeItem("theme"); }
    setSeg("theme", "theme", theme === "light" || theme === "dark" ? theme : "auto");
    restyle();
  }
  function restyle() {
    for (const k of Object.keys(charts)) charts[k].destroy();
    initCharts();
    renderTiles();
    loadCharts(); // series colors come from the theme
  }

  function initCharts() {
    Chart.defaults.font.family = '"Reddit Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
    Chart.defaults.font.size = 11;
    charts.temp = makeChart("chart-temp", 1, () => `°${state.unit}`);
    charts.rh = makeChart("chart-rh", 0, () => "%");
    charts.vpd = makeChart("chart-vpd", 2, () => " kPa");
  }

  function mean(vals) {
    const v = vals.filter((x) => x != null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  }

  let loadToken = 0;
  async function loadCharts() {
    const token = ++loadToken;
    const run = currentRun();
    const { from, to } = window_();
    const bucket = bucketFor(from, to);
    state.spanH = (to - from) / HOUR;

    const ids = [...state.selected];
    let byId = {};
    try {
      const results = await Promise.all(ids.map((id) => api.series(id, from, to, bucket)));
      ids.forEach((id, k) => (byId[id] = results[k]));
    } catch (e) { showError(e.message); return; }
    if (token !== loadToken) return;

    // A common bucket grid, so the hover tooltip lines up every series at one time.
    const step = bucket * 1000;
    const grid = [];
    for (let t = Math.floor(from / step) * step; t < to; t += step) grid.push(t);
    const at = {};
    for (const id of ids) {
      const m = new Map(byId[id].map((p) => [Math.floor(p.t / step) * step, p]));
      at[id] = grid.map((t) => m.get(t) || null);
    }

    const series = []; // {label, color, width, temp, rh, vpd, target}
    const pick = (rows, key) => rows.map((p) => (p ? p[key] : null));
    for (const id of state.selected) {
      const t = tentById(id), rt = runTent(run, id);
      const target = rt ? grid.map((g) => targetAt(run, rt, g)) : null;
      const rhTarget = rt ? grid.map((g) => rhTargetAt(run, rt, g)) : null;
      series.push({ label: t ? tentName(t) : id, color: css(`--series-${state.slotOf.get(id)}`), width: 2,
                    temp: pick(at[id], "temp_c"), rh: pick(at[id], "rh"), vpd: pick(at[id], "vpd_kpa"), target, rhTarget });
    }
    const target = series.some((s) => s.target);

    state.lastSeries = { grid, series, target };
    drawCharts();
  }

  function drawCharts() {
    if (!state.lastSeries) return;
    const { grid, series, target } = state.lastSeries;
    const ds = (key, conv) => series.map((s) => ({
      label: s.label, data: s[key].map(conv), borderColor: s.color, backgroundColor: s.color,
      borderWidth: s.width, pointHoverBorderColor: css("--surface-1"), pointHoverBorderWidth: 2,
    }));
    const id = (v) => v;
    const tempSets = ds("temp", toUnit);
    // Each chamber's target, dashed in the chamber's own color.
    for (const s of series) if (s.target) tempSets.push({ label: `${s.label} target`, data: s.target.map(toUnit),
      borderColor: s.color, backgroundColor: s.color, borderDash: [6, 4], borderWidth: 1.5, pointHoverRadius: 0 });
    const rhSets = ds("rh", id);
    for (const s of series) if (s.rhTarget) rhSets.push({ label: `${s.label} target`, data: s.rhTarget,
      borderColor: s.color, backgroundColor: s.color, borderDash: [6, 4], borderWidth: 1.5, pointHoverRadius: 0 });
    const sets = { temp: tempSets, rh: rhSets, vpd: ds("vpd", id) };
    for (const k of ["temp", "rh", "vpd"]) {
      charts[k].data.labels = grid;
      charts[k].data.datasets = sets[k];
      charts[k].update();
    }
    $("temp-cap").textContent = `Temperature (°${state.unit})`;
    renderLegend(series, target);
    if (state.showTable) renderTable();
  }

  function renderLegend(series, target) {
    const items = series.map((s) => `<span><i style="background:${s.color};height:${s.width}px"></i>${escapeHtml(s.label)}</span>`);
    if (target) items.push(`<span><i class="dash"></i>Target (dashed)</span>`);
    $("legend").innerHTML = items.length ? items.join("") : `<span class="hint">Select chambers above to compare.</span>`;
    const run = currentRun();
    const info = $("run-info");
    info.hidden = !run;
    if (run) {
      const start = new Date(run.starts_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      const end = run.ends_at ? new Date(run.ends_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "ongoing";
      info.textContent = `${run.name}: ${start} to ${end}. ${scheduleText(run)}. ${run.notes || ""}`;
    }
  }

  function renderTable() {
    const { grid, series, target } = state.lastSeries || { grid: [], series: [] };
    const wrap = $("table-wrap");
    if (!series.length) { wrap.innerHTML = `<p class="empty">Nothing selected.</p>`; return; }
    const head = `<tr><th>Time</th><th>Chamber</th>${target ? `<th>Target °${state.unit}</th>` : ""}<th>Temp °${state.unit}</th><th>RH %</th><th>VPD kPa</th></tr>`;
    const rows = [];
    for (let i = grid.length - 1; i >= 0 && rows.length < 2000; i--) {
      for (const s of series) {
        if (s.temp[i] == null && s.rh[i] == null) continue;
        rows.push(`<tr><td>${new Date(grid[i]).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</td>
          <td>${escapeHtml(s.label)}</td>${target ? `<td>${s.target ? fmt(toUnit(s.target[i])) : "–"}</td>` : ""}
          <td>${fmt(toUnit(s.temp[i]))}</td><td>${fmt(s.rh[i], 0)}</td><td>${fmt(s.vpd[i], 2)}</td></tr>`);
      }
    }
    wrap.innerHTML = `<table><thead>${head}</thead><tbody>${rows.join("")}</tbody></table>`;
  }

  // ------------------------------------------------------------- room
  // Room = average of the controllers' built-in sensors (the probes are in the tents).
  function renderRoom(sparks = state.sparks || {}) {
    const box = $("room");
    const live = state.tents.filter((t) => t.online !== false && t.latest_room_temp_c != null);
    if (!live.length) { box.hidden = true; return; }
    box.hidden = false;
    const temps = live.map((t) => t.latest_room_temp_c);
    const rhs = live.map((t) => t.latest_room_rh).filter((v) => v != null);
    const avg = mean(temps);
    $("room-temp").textContent = `${fmt(toUnit(avg))}°${state.unit}`;
    $("room-detail").textContent = `${rhs.length ? fmt(mean(rhs), 0) + "% RH · " : ""}avg of ${live.length} controller${live.length > 1 ? "s" : ""}` +
      (live.length > 1 ? ` · range ${fmt(toUnit(Math.min(...temps)))}–${fmt(toUnit(Math.max(...temps)))}°` : "");
    // 24 h sparkline of the average across controllers.
    const byT = new Map();
    for (const t of live) for (const p of sparks[t.dev_id] || []) {
      if (p.room_temp_c == null) continue;
      const a = byT.get(p.t) || []; a.push(p.room_temp_c); byT.set(p.t, a);
    }
    const pts = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, temp_c: toUnit(mean(v)) }));
    $("room-spark").innerHTML = `<path d="${sparkPath(pts, 200, 36)}"/>`;
    const lo = pts.length ? Math.min(...pts.map((p) => p.temp_c)) : null, hi = pts.length ? Math.max(...pts.map((p) => p.temp_c)) : null;
    $("room-range").textContent = pts.length ? `24 h: ${fmt(lo)}–${fmt(hi)}°` : "";
  }

  // ------------------------------------------------------------- sign-in UI
  function renderAuth() {
    const box = $("auth");
    const canEdit = auth.signedIn();
    $("run-edit").hidden = !canEdit;
    $("run-change").hidden = !currentRun();
    if (DEMO) { box.innerHTML = `<span class="hint">Demo: runs and treatments editable</span>`; return; }
    if (auth.signedIn()) {
      box.innerHTML = `<span class="hint">Signed in${auth.email() ? " as " + escapeHtml(auth.email()) : ""}</span> <button class="link" id="signout">Sign out</button>`;
      $("signout").onclick = () => { auth.signOut(); renderAuth(); renderTiles(); };
    } else {
      box.innerHTML = `<form id="signin" class="signin"><input type="email" required placeholder="lab email" aria-label="Email to sign in">
        <button class="link" type="submit">Email me a sign-in link</button></form>`;
      $("signin").onsubmit = async (e) => {
        e.preventDefault();
        const addr = e.target.querySelector("input").value.trim();
        try { await auth.sendLink(addr); box.innerHTML = `<span class="hint">Check ${escapeHtml(addr)} for a sign-in link.</span>`; }
        catch (err) { showError(err.message, 6000); }
      };
    }
  }

  // ------------------------------------------------------------- run form
  const localInput = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  };
  function openRunForm(run) {
    const f = $("run-form");
    $("run-form-h").textContent = run ? `Edit ${run.name}` : "New run";
    f.dataset.id = run ? run.id : "";
    const nextRound = Math.max(0, ...state.runs.map((r) => r.round || 0)) + 1;
    f.elements.name.value = run ? run.name : `Round ${nextRound}`;
    f.round.value = run ? run.round ?? "" : nextRound;
    f.design.value = "";
    const start = new Date(); start.setHours(18, 0, 0, 0);
    f.starts_at.value = run ? localInput(run.starts_at) : localInput(start.toISOString());
    f.ends_at.value = run ? localInput(run.ends_at) : "";
    f.day_start_hour.innerHTML = Array.from({ length: 24 }, (_, h) => `<option value="${h}">${hourLabel(h)}</option>`).join("");
    f.day_hours.innerHTML = Array.from({ length: 23 }, (_, k) => `<option value="${k + 1}">${k + 1} h</option>`).join("");
    f.day_start_hour.value = run ? run.day_start_hour ?? 18 : 18;
    f.day_hours.value = run ? run.day_hours ?? 16 : 16;
    f.notes.value = run ? run.notes || "" : "";
    $("run-dialog").showModal();
  }
  async function submitRunForm(e) {
    e.preventDefault();
    const f = e.target;
    const run = { name: f.elements.name.value.trim(), starts_at: new Date(f.starts_at.value).toISOString(),
                  ends_at: f.ends_at.value ? new Date(f.ends_at.value).toISOString() : null,
                  round: f.round.value ? Number(f.round.value) : null,
                  day_start_hour: Number(f.day_start_hour.value), day_hours: Number(f.day_hours.value),
                  notes: f.notes.value.trim() || null };
    if (f.dataset.id) run.id = Number(f.dataset.id);
    if (run.ends_at && run.ends_at <= run.starts_at) { showError("The run has to end after it starts.", 5000); return; }
    try {
      let design = null;
      if (f.design.files[0]) design = designRows(await f.design.files[0].text(), run.round);
      const saved = await api.saveRun(run);
      if (design) {
        for (const row of design.rows) await api.setRunTent(saved.id, row);
        if (design.skipped.length) showError(`Imported ${design.rows.length} chambers. Not matched to a controller: ${design.skipped.join(", ")}.`, 10000);
      }
      $("run-dialog").close();
      await refresh();
      selectRun(String(saved.id));
    } catch (err) { showError(err.message, 6000); }
  }
  // Treatments for one round from the experiment design CSV (columns trial_id,
  // experiment_round, chamber_id, microcolony_id, day_temp, temp_duration, rel_humidity,
  // night_temp). chamber_id "chamber-09" matches the controller named "...chamber-09".
  function parseCsv(text) {
    const rows = []; let row = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
      else if (c === '"') quoted = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const head = rows.shift().map((h) => h.trim().toLowerCase());
    return rows.filter((r) => r.some((c) => c.trim())).map((r) => Object.fromEntries(head.map((h, k) => [h, (r[k] || "").trim()])));
  }
  function designRows(text, round) {
    if (round == null) throw new Error("Set the round number to import its treatments from the design file.");
    const rows = parseCsv(text);
    if (!rows.length || !("day_temp" in rows[0]) || !("chamber_id" in rows[0])) throw new Error("That file doesn't look like the experiment design CSV.");
    const num = (v) => (v === "" || v == null ? null : Number(v));
    const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const out = [], skipped = [];
    for (const r of rows) {
      if (Number(r.experiment_round) !== round || !r.chamber_id) continue;
      const key = norm(r.chamber_id);
      const tent = state.tents.find((t) => [t.label, t.dev_name, t.dev_code].some((n) => n && norm(n).endsWith(key)));
      if (!tent) { skipped.push(r.chamber_id); continue; }
      out.push({ ...RT_BLANK, dev_id: tent.dev_id, day_temp_c: num(r.day_temp), days: num(r.temp_duration),
                 night_temp_c: num(r.night_temp) ?? nightFor(num(r.day_temp)), rh_target: num(r.rel_humidity) ?? DEFAULT_RH,
                 trial_id: num(r.trial_id), microcolony_id: r.microcolony_id || null });
    }
    if (!out.length && !skipped.length) throw new Error(`The design file has no chambers assigned for round ${round}.`);
    return { rows: out, skipped };
  }

  function selectRun(id) {
    state.runId = id;
    $("run-select").value = id;
    setSeg("range", "hours", id ? -1 : state.hours);
    // Opening a run with nothing selected shows its chambers (up to 8).
    const run = currentRun();
    if (run && !state.selected.length) {
      for (const rt of run.run_tents.slice(0, MAX_SELECTED)) if (tentById(rt.dev_id)) {
        state.slotOf.set(rt.dev_id, state.selected.length + 1); state.selected.push(rt.dev_id);
      }
    }
    renderAuth(); renderTiles(); loadCharts();
  }

  // ------------------------------------------------------------- CSV export
  // Raw minute readings (not the chart averages) for the selected tents, or
  // the run's tents, or every tent, over the time window on screen.
  async function downloadCsv() {
    const btn = $("csv");
    const run = currentRun();
    let ids = state.selected.length ? [...state.selected]
            : run ? run.run_tents.map((r) => r.dev_id) : state.tents.map((t) => t.dev_id);
    if (run) ids = [...new Set([...ids, ...run.run_tents.map((r) => r.dev_id)])];
    const { from, to } = window_();
    const q = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = [["chamber", "dev_id", ...(run ? ["run", "round", "trial_id", "microcolony_id", "day_temp_c",
                    "night_temp_c", "days", "rh_target", "phase", "period", "target_c"] : []),
                    "timestamp_utc", "temp_c", "rh_pct", "vpd_kpa"].join(",")];
    btn.disabled = true;
    try {
      for (let k = 0; k < ids.length; k++) {
        btn.textContent = `Preparing ${k + 1} of ${ids.length}…`;
        const t = tentById(ids[k]), rt = runTent(run, ids[k]);
        const night = rt ? rt.night_temp_c ?? nightFor(rt.day_temp_c) : null;
        const runCols = (p) => (run ? [q(run.name), q(run.round), q(rt && rt.trial_id), q(rt && rt.microcolony_id),
          q(rt && rt.day_temp_c), q(night), q(rt && rt.days), q(rt && (rt.rh_target ?? DEFAULT_RH)),
          q(phaseAt(run, rt, p.t)), inDay(run, p.t) ? "day" : "night", q(rt ? targetAt(run, rt, p.t) : null)] : []);
        for (const p of await api.raw(ids[k], from, to)) {
          lines.push([q(t ? tentName(t) : ids[k]), q(ids[k]), ...runCols(p),
                      new Date(p.t).toISOString(), q(p.temp_c), q(p.rh), q(p.vpd_kpa)].join(","));
        }
      }
      const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[:T]/g, "");
      const name = `${run ? run.name.replace(/[^\w-]+/g, "_") : "tents"}_${stamp(from)}_${stamp(to)}.csv`;
      const url = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/csv" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      showError(`Download failed: ${e.message}`);
    } finally {
      btn.disabled = false; btn.textContent = "Download CSV";
    }
  }

  // ------------------------------------------------------------- wiring
  let errTimer;
  function showError(msg, ms) {
    const b = $("error-banner");
    b.textContent = msg; b.hidden = false;
    clearTimeout(errTimer);
    if (ms) errTimer = setTimeout(() => (b.hidden = true), ms);
  }

  function setSeg(groupId, attr, value) {
    for (const b of $(groupId).querySelectorAll("button")) b.classList.toggle("on", b.dataset[attr] === String(value));
  }

  function wire() {
    $("range").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      state.hours = Number(b.dataset.hours);
      state.runId = ""; $("run-select").value = "";
      setSeg("range", "hours", state.hours);
      renderAuth(); renderTiles(); loadCharts();
    });
    $("units").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      state.unit = b.dataset.unit; localStorage.setItem("unit", state.unit);
      setSeg("units", "unit", state.unit);
  setSeg("theme", "theme", document.documentElement.dataset.theme || "auto");
      renderTiles(); drawCharts();
    });
    $("run-select").addEventListener("change", (e) => selectRun(e.target.value));
    $("run-new").addEventListener("click", () => openRunForm(null));
    $("run-change").addEventListener("click", () => openRunForm(currentRun()));
    $("run-cancel").addEventListener("click", () => $("run-dialog").close());
    $("run-form").addEventListener("submit", submitRunForm);
    $("table-toggle").addEventListener("click", () => {
      state.showTable = !state.showTable;
      $("table-wrap").hidden = !state.showTable;
      $("table-toggle").textContent = state.showTable ? "Hide table" : "Show table";
      if (state.showTable) renderTable();
    });
    $("csv").addEventListener("click", downloadCsv);
    $("theme").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      setTheme(b.dataset.theme);
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (!document.documentElement.dataset.theme) restyle();
    });
  }

  async function refresh() {
    try {
      const [tents, runs, lastRun] = await Promise.all([api.tents(), api.runs(), api.lastRun()]);
      state.tents = tents; state.runs = runs;
      const sel = $("run-select"), keep = sel.value;
      sel.innerHTML = `<option value="">No run selected</option>` +
        runs.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");
      sel.value = keep;
      renderTiles();
      const lr = lastRun[0];
      const ago = lr ? Math.round((Date.now() - Date.parse(lr.ran_at)) / 60000) : null;
      const collected = lr ? ` · collected ${ago < 1 ? "just now" : ago + " min ago"}${lr.ok ? "" : ` (${lr.problems.length} problem${lr.problems.length > 1 ? "s" : ""})`}` : "";
      $("updated").textContent = `${tents.length} chambers${collected} · page updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
      $("updated").title = lr && !lr.ok ? lr.problems.join("\n") : "";
      const now = Date.now();
      const sparks = {};
      await Promise.all(tents.map(async (t) => { sparks[t.dev_id] = await api.series(t.dev_id, now - 24 * HOUR, now, 1800); }));
      renderTiles(sparks);
      await loadCharts();
      $("error-banner").hidden = true;
    } catch (e) {
      showError(`Could not load data: ${e.message}`);
    }
  }

  $("demo-banner").hidden = !DEMO;
  renderAuth();
  setSeg("units", "unit", state.unit);
  setSeg("theme", "theme", document.documentElement.dataset.theme || "auto");
  wire();
  initCharts();
  refresh().then(() => {
    // Start with the first run selected, if there is one, so the page opens on the experiment.
    if (state.runs.length && !state.runId && !state.selected.length) selectRun(String(state.runs[0].id));
  });
  setInterval(refresh, REFRESH_MS);
})();
