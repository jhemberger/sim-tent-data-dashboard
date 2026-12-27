/* Heat wave tents dashboard: static page, reads Supabase with the anon key. */
(() => {
  "use strict";

  const CFG = window.DASHBOARD_CONFIG || {};
  const DEMO = !CFG.supabaseUrl || !CFG.supabaseAnonKey;
  const MAX_SELECTED = 8;
  const MAX_POINTS = 900; // per tent per chart; keeps each request under PostgREST's 1000-row cap
  const REFRESH_MS = 5 * 60 * 1000;
  const HOUR = 3600 * 1000;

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
    async function get(path) {
      const r = await fetch(base + path, { headers });
      if (!r.ok) throw new Error(`${path.split("?")[0]}: ${r.status} ${await r.text()}`);
      return r.json();
    }
    return {
      tents: () => get("/tents?select=*&order=sort_order.asc.nullslast,label.asc.nullslast,dev_name.asc"),
      runs: () => get("/runs?select=*,run_tents(dev_id,role)&order=starts_at.desc"),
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
      // Treatment edits need a signed-in lab member (see auth below).
      async setTreatment(devId, temp, days) {
        const token = await auth.token();
        if (!token) throw new Error("Sign in to change treatments.");
        const r = await fetch(`${base}/tents?dev_id=eq.${encodeURIComponent(devId)}`, {
          method: "PATCH",
          headers: { apikey: key, Authorization: `Bearer ${token}`, "Content-Type": "application/json",
                     Prefer: "return=representation" },
          body: JSON.stringify({ treatment_temp_c: temp, treatment_days: days,
                                 treatment_updated_at: new Date().toISOString() }),
        });
        if (!r.ok) throw new Error(`save failed: ${r.status} ${await r.text()}`);
        if (!(await r.json()).length) throw new Error("Your account isn't allowed to edit treatments.");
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
    const profile = [{ hour: 0, temp_c: 26 }, { hour: 24, temp_c: 34 }, { hour: 72, temp_c: 38 },
                     { hour: 96, temp_c: 38 }, { hour: 120, temp_c: 26 }];
    const tents = Array.from({ length: 12 }, (_, i) => ({
      dev_id: String(1000 + i), dev_name: `Tent ${String(i + 1).padStart(2, "0")}`, label: null,
      online: i !== 10, latest_ts: new Date(i === 10 ? now - 3 * HOUR : now).toISOString(),
    }));
    const runs = [{ id: 1, name: "Heat wave A (demo)", starts_at: new Date(runStart).toISOString(),
                    ends_at: new Date(runStart + 120 * HOUR).toISOString(), profile,
                    run_tents: tents.map((t, i) => ({ dev_id: t.dev_id, role: i < 6 ? "treatment" : "control" })) }];
    const noise = (seed, t) => Math.sin(t / 7.3e5 + seed * 1.7) * 0.4 + Math.sin(t / 2.1e5 + seed) * 0.25;
    function point(i, t) {
      const diurnal = 2.5 * Math.sin(((t / HOUR) % 24) / 24 * 2 * Math.PI - Math.PI / 2);
      const treated = i < 6 && t >= runStart;
      const base = treated ? targetAt(runs[0], t) : 25 + diurnal;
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
      if (i < 6) Object.assign(t, { treatment_temp_c: 35 + 5 * (i % 2), treatment_days: 3 + (i % 3) });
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
      async setTreatment(devId, temp, days) {
        Object.assign(tents.find((t) => t.dev_id === devId), { treatment_temp_c: temp, treatment_days: days });
      },
    };
  }

  // ------------------------------------------------------------- helpers
  const toUnit = (c) => (c == null ? null : state.unit === "F" ? c * 9 / 5 + 32 : c);
  const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? "–" : v.toFixed(d));
  const tentName = (t) => t.label || t.dev_name || t.dev_code || t.dev_id;
  const tentById = (id) => state.tents.find((t) => t.dev_id === id);
  const currentRun = () => state.runs.find((r) => String(r.id) === state.runId);

  function targetAt(run, t) {
    const prof = (run && run.profile) || [];
    if (!prof.length) return null;
    const h = (t - Date.parse(run.starts_at)) / HOUR;
    if (h < prof[0].hour || h > prof[prof.length - 1].hour) return null;
    for (let k = 1; k < prof.length; k++) {
      const a = prof[k - 1], b = prof[k];
      if (h <= b.hour) return a.temp_c + (b.temp_c - a.temp_c) * ((h - a.hour) / (b.hour - a.hour || 1));
    }
    return prof[prof.length - 1].temp_c;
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
  const TEMPS = [15, 20, 25, 30, 35, 40, 45];
  const DAYS = [1, 2, 3, 4, 5, 6];
  const treatmentLabel = (t) => t.treatment_temp_c && t.treatment_days
    ? `${fmt(toUnit(t.treatment_temp_c), 0)}°${state.unit} · ${t.treatment_days} d` : "Not set";

  function treatmentHtml(t) {
    if (!auth.signedIn()) {
      return `<div class="treat"><span class="tlabel">Treatment</span><span class="tvalue">${treatmentLabel(t)}</span></div>`;
    }
    const opt = (vals, cur, fmtFn) => `<option value="">–</option>` +
      vals.map((v) => `<option value="${v}"${Number(cur) === v ? " selected" : ""}>${fmtFn(v)}</option>`).join("");
    return `<div class="treat"><span class="tlabel">Treatment</span>
      <select data-k="temp" aria-label="Treatment temperature">${opt(TEMPS, t.treatment_temp_c, (v) => `${fmt(toUnit(v), 0)}°${state.unit}`)}</select>
      <select data-k="days" aria-label="Treatment duration">${opt(DAYS, t.treatment_days, (v) => `${v} day${v > 1 ? "s" : ""}`)}</select></div>`;
  }

  async function saveTreatment(t, el) {
    const temp = Number(el.querySelector('select[data-k="temp"]').value) || null;
    const days = Number(el.querySelector('select[data-k="days"]').value) || null;
    try {
      await api.setTreatment(t.dev_id, temp, days);
      Object.assign(t, { treatment_temp_c: temp, treatment_days: days });
      el.querySelector(".treat").classList.add("saved");
      setTimeout(() => el.querySelector(".treat") && el.querySelector(".treat").classList.remove("saved"), 1500);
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
    const roles = new Map((run ? run.run_tents : []).map((rt) => [rt.dev_id, rt.role]));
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
      const role = roles.get(t.dev_id);
      el.innerHTML = `
        <div class="name"><span class="swatch"></span>${escapeHtml(tentName(t))}
          ${role ? `<span class="role">${role === "control" ? "Control" : "Treatment"}</span>` : ""}</div>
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

    // Tents to fetch: the selection, plus every tent in the selected run (for group averages).
    const runTents = run ? run.run_tents : [];
    const ids = [...new Set([...state.selected, ...runTents.map((r) => r.dev_id)])];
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

    const series = []; // {label, color, dash, width, values: {temp, rh, vpd}}
    const pick = (rows, key) => rows.map((p) => (p ? p[key] : null));
    if (run) {
      for (const role of ["treatment", "control"]) {
        const members = runTents.filter((r) => r.role === role).map((r) => r.dev_id);
        if (!members.length) continue;
        const avg = (key) => grid.map((_, i) => mean(members.map((id) => at[id][i] && at[id][i][key])));
        series.push({ label: `${role === "treatment" ? "Treatment" : "Control"} mean (${members.length})`,
                      color: css(role === "treatment" ? "--text-primary" : "--text-secondary"), width: 3,
                      temp: avg("temp_c"), rh: avg("rh"), vpd: avg("vpd_kpa") });
      }
    }
    for (const id of state.selected) {
      const t = tentById(id);
      series.push({ label: t ? tentName(t) : id, color: css(`--series-${state.slotOf.get(id)}`), width: 2,
                    temp: pick(at[id], "temp_c"), rh: pick(at[id], "rh"), vpd: pick(at[id], "vpd_kpa") });
    }
    let target = null;
    if (run && run.profile && run.profile.length) target = grid.map((t) => targetAt(run, t));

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
    if (target) tempSets.unshift({ label: "Target", data: target.map(toUnit), borderColor: css("--target"),
                                  borderDash: [6, 4], borderWidth: 2, pointHoverRadius: 0 });
    const sets = { temp: tempSets, rh: ds("rh", id), vpd: ds("vpd", id) };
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
    if (target) items.unshift(`<span><i class="dash"></i>Target profile</span>`);
    $("legend").innerHTML = items.length ? items.join("") : `<span class="hint">Select tents above, or pick a run.</span>`;
    const run = currentRun();
    const info = $("run-info");
    info.hidden = !run;
    if (run) {
      const start = new Date(run.starts_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      const end = run.ends_at ? new Date(run.ends_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "ongoing";
      info.textContent = `${run.name}: ${start} to ${end}. ${run.notes || ""}`;
    }
  }

  function renderTable() {
    const { grid, series, target } = state.lastSeries || { grid: [], series: [] };
    const wrap = $("table-wrap");
    if (!series.length) { wrap.innerHTML = `<p class="empty">Nothing selected.</p>`; return; }
    const head = `<tr><th>Time</th><th>Series</th>${target ? `<th>Target °${state.unit}</th>` : ""}<th>Temp °${state.unit}</th><th>RH %</th><th>VPD kPa</th></tr>`;
    const rows = [];
    for (let i = grid.length - 1; i >= 0 && rows.length < 2000; i--) {
      for (const s of series) {
        if (s.temp[i] == null && s.rh[i] == null) continue;
        rows.push(`<tr><td>${new Date(grid[i]).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</td>
          <td>${escapeHtml(s.label)}</td>${target ? `<td>${fmt(toUnit(target[i]))}</td>` : ""}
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
    if (DEMO) { box.innerHTML = `<span class="hint">Demo: treatments editable</span>`; return; }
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

  // ------------------------------------------------------------- CSV export
  // Raw minute readings (not the chart averages) for the selected tents, or
  // the run's tents, or every tent, over the time window on screen.
  async function downloadCsv() {
    const btn = $("csv");
    const run = currentRun();
    let ids = state.selected.length ? [...state.selected]
            : run ? run.run_tents.map((r) => r.dev_id) : state.tents.map((t) => t.dev_id);
    if (run) ids = [...new Set([...ids, ...run.run_tents.map((r) => r.dev_id)])];
    const roles = new Map((run ? run.run_tents : []).map((r) => [r.dev_id, r.role]));
    const { from, to } = window_();
    const q = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = [["tent", "dev_id", run ? "role" : null, "timestamp_utc", "temp_c", "rh_pct", "vpd_kpa"].filter(Boolean).join(",")];
    btn.disabled = true;
    try {
      for (let k = 0; k < ids.length; k++) {
        btn.textContent = `Preparing ${k + 1} of ${ids.length}…`;
        const t = tentById(ids[k]);
        for (const p of await api.raw(ids[k], from, to)) {
          lines.push([q(t ? tentName(t) : ids[k]), q(ids[k]), run ? q(roles.get(ids[k]) || "") : null,
                      new Date(p.t).toISOString(), q(p.temp_c), q(p.rh), q(p.vpd_kpa)].filter((x) => x !== null).join(","));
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
      renderTiles(); loadCharts();
    });
    $("units").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      state.unit = b.dataset.unit; localStorage.setItem("unit", state.unit);
      setSeg("units", "unit", state.unit);
      renderTiles(); drawCharts();
    });
    $("run-select").addEventListener("change", (e) => {
      state.runId = e.target.value;
      setSeg("range", "hours", state.runId ? -1 : state.hours);
      renderTiles(); loadCharts();
    });
    $("table-toggle").addEventListener("click", () => {
      state.showTable = !state.showTable;
      $("table-wrap").hidden = !state.showTable;
      $("table-toggle").textContent = state.showTable ? "Hide table" : "Show table";
      if (state.showTable) renderTable();
    });
    $("csv").addEventListener("click", downloadCsv);
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => location.reload());
  }

  async function refresh() {
    try {
      const [tents, runs] = await Promise.all([api.tents(), api.runs()]);
      state.tents = tents; state.runs = runs;
      const sel = $("run-select"), keep = sel.value;
      sel.innerHTML = `<option value="">No run selected</option>` +
        runs.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("");
      sel.value = keep;
      renderTiles();
      $("updated").textContent = `${tents.length} tents · updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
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
  wire();
  initCharts();
  refresh().then(() => {
    // Start with the first run selected, if there is one, so the page opens on the experiment.
    if (state.runs.length && !state.runId && !state.selected.length) {
      state.runId = String(state.runs[0].id);
      $("run-select").value = state.runId;
      setSeg("range", "hours", -1);
      renderTiles(); loadCharts();
    }
  });
  setInterval(refresh, REFRESH_MS);
})();
