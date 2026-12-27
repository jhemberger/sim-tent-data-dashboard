// Supabase Edge Function "collect": pulls logged readings from the AC Infinity
// controllers into the database. Supabase's scheduler (pg_cron) calls it every
// minute; see supabase/fixes/006_collect_in_supabase.sql and the README.
//
// Each call: reuses the saved AC Infinity session (logging in only when it has
// expired, since an account allows one live login), upserts every controller into
// `tents`, copies each controller's minute-by-minute log from the last stored
// reading up to now into `readings`, and records the outcome in `collector_runs`.
//
// This is a port of collector/collector.py, which still works from GitHub Actions.
// Secrets (Edge Functions > Secrets): ACI_EMAIL, ACI_PASSWORD, CRON_SECRET.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

const ACI_BASE = Deno.env.get("ACI_BASE") ?? "https://www.acinfinityserver.com/api";
const ACI_HEADERS = { "User-Agent": "okhttp/3.10.0" };
const PAGE_SIZE = 500;
const MAX_PAGES_PER_DEVICE = 40; // per call; a long backfill continues on the next call
const BACKFILL_HOURS = Number(Deno.env.get("BACKFILL_HOURS") ?? "48");
const STALE_MINUTES = Number(Deno.env.get("STALE_MINUTES") ?? "30");
const UPSERT_CHUNK = 1000;
const MAX_PORTS = 16;
const SENSOR_TEMP = 1, SENSOR_RH = 2, SENSOR_VPD = 3;

type Json = Record<string, any>;

// ------------------------------------------------------------------ decoding
export const scaled = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) / 100 : null;
};

export function decodePortSpeeds(packed: unknown, portCount: number): number[] | null {
  if (packed === null || packed === undefined || !portCount) return null;
  const n = Number(packed);
  if (!Number.isFinite(n)) return null;
  const big = BigInt(Math.trunc(n));
  return Array.from({ length: portCount }, (_, i) => Number((big >> BigInt(4 * i)) & 0xfn));
}

const iso = (s: number) => new Date(s * 1000).toISOString();
const isBuiltin = (s: Json) => s.accessPort === 0 || s.accessPort === null || s.accessPort === undefined;
const sensorsOf = (r: Json) => r.sensors ?? r.sensorData;

// CLOUDCOM controllers report readings in a `sensors` list. accessPort 0 is the
// sensor built into the controller (in the room); other ports are probes (in the tent).
export function sensorValue(sensors: unknown, type: number): number | null {
  if (!Array.isArray(sensors)) return null;
  const m = sensors.filter((s) => s && typeof s === "object" && s.sensorType === type && s.sensorData != null);
  if (!m.length) return null;
  m.sort((a, b) => Number(isBuiltin(a)) - Number(isBuiltin(b)) || (a.accessPort || 0) - (b.accessPort || 0));
  return scaled(m[0].sensorData);
}

function builtinValue(sensors: unknown, type: number): number | null {
  if (!Array.isArray(sensors)) return null;
  const s = sensors.find((s) => s && typeof s === "object" && s.sensorType === type && isBuiltin(s) && s.sensorData != null);
  return s ? scaled(s.sensorData) : null;
}

export function room(r: Json): [number | null, number | null] {
  const sensors = sensorsOf(r);
  if (!Array.isArray(sensors) || !sensors.some((s) => s && typeof s === "object" && !isBuiltin(s))) return [null, null];
  return [builtinValue(sensors, SENSOR_TEMP), builtinValue(sensors, SENSOR_RH)];
}

export function climate(r: Json): [number | null, number | null, number | null] {
  const sensors = sensorsOf(r);
  let temp = sensorValue(sensors, SENSOR_TEMP), rh = sensorValue(sensors, SENSOR_RH), vpd = sensorValue(sensors, SENSOR_VPD);
  if (temp === null && rh === null) {
    temp = scaled(r.temperature); rh = scaled(r.humidity); vpd = scaled(r.vpdNums ?? r.vpdnums);
    if (temp === 0 && rh === 0) temp = rh = vpd = null; // an empty reading, not a frozen tent
  }
  return [temp, rh, vpd];
}

export function rowToReading(devId: string, row: Json, portCount: number): Json | null {
  if (row.createTime == null) return null;
  const [temp_c, rh, vpd_kpa] = climate(row);
  const [room_temp_c, room_rh] = room(row);
  const sensors = sensorsOf(row);
  const speeds = decodePortSpeeds(row.portSpead, portCount);
  return { dev_id: devId, ts: iso(Number(row.createTime)), temp_c, rh, vpd_kpa, room_temp_c, room_rh,
           port_speeds: speeds && speeds.some(Boolean) ? speeds : null,
           sensors: Array.isArray(sensors) && sensors.length ? sensors : null };
}

const PRIVATE_KEY_PARTS = ["email", "appid", "token", "password", "ssid", "wifi", "macaddr", "macaddress", "ipaddr", "ipaddress", "userid"];
const PRIVATE_KEYS = new Set(["mac", "ip"]);
// A copy of an API payload without account or network details, safe to publish.
export function sanitize(v: any): any {
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).filter(([k]) => {
      const l = k.toLowerCase();
      return !PRIVATE_KEYS.has(l) && !l.endsWith("mac") && !PRIVATE_KEY_PARTS.some((p) => l.includes(p));
    }).map(([k, x]) => [k, sanitize(x)]));
  }
  return v;
}

export function deviceToTent(dev: Json, nowIso: string): Json {
  const info = dev.deviceInfo ?? {};
  const online = Boolean(dev.online);
  const tent: Json = { dev_id: String(dev.devId), dev_code: dev.devCode ?? null, dev_name: dev.devName ?? null,
                       dev_type: dev.devType ?? null, firmware: dev.firmwareVersion ?? null, online, updated_at: nowIso };
  if (online) {
    const { sensors: _s, ...rest } = info;
    Object.assign(tent, { last_seen_at: nowIso, ports: sanitize(info.ports ?? []), device_info: sanitize(rest), ports_at: nowIso });
    const [t, h, v] = climate(info);
    if (t !== null || h !== null) Object.assign(tent, { latest_ts: nowIso, latest_temp_c: t, latest_rh: h, latest_vpd_kpa: v });
  }
  return tent;
}

const portCountOf = (dev: Json) =>
  Math.min((dev.deviceInfo?.ports ?? []).length || Number(dev.devPortCount || 0), MAX_PORTS);

// ------------------------------------------------------------------ AC Infinity
class ApiError extends Error {}

class AcInfinity {
  token: string | null = null;
  constructor(private email: string, private password: string) { this.password = password.slice(0, 25); }

  async post(path: string, form?: Json, params?: Json): Promise<any> {
    const url = new URL(ACI_BASE + path);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { ...ACI_HEADERS };
    if (this.token) headers.token = this.token;
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { method: "POST", headers,
        body: form ? new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])) : undefined });
      if (r.status >= 500 && attempt < 3) { await new Promise((ok) => setTimeout(ok, 1000 * 2 ** attempt)); continue; }
      if (!r.ok) throw new ApiError(`${path}: HTTP ${r.status}`);
      const body = await r.json();
      if (body.code !== 200) throw new ApiError(`${path}: code ${body.code} ${body.msg ?? ""}`);
      return body.data;
    }
  }
  async login() {
    // The form field really is "appPasswordl" (trailing lowercase L).
    const data = await this.post("/user/appUserLogin", { appEmail: this.email, appPasswordl: this.password });
    this.token = String(data.appId);
  }
  devices = async (): Promise<Json[]> => (await this.post("/user/devInfoListAll", undefined, { userId: this.token })) ?? [];

  async history(devId: string, start: number, end: number): Promise<Json[]> {
    const out: Json[] = [];
    let cursor = start;
    for (let page = 0; page < MAX_PAGES_PER_DEVICE; page++) {
      const data = (await this.post("/log/dataPage", { appId: this.token, devId, time: cursor, endTime: end,
                                                         pageNum: 1, pageSize: PAGE_SIZE })) ?? {};
      const rows: Json[] = data.rows ?? [];
      if (!rows.length) break;
      out.push(...rows);
      const last = Math.max(...rows.map((r) => Number(r.createTime || 0)));
      if (last < cursor || rows.length < PAGE_SIZE) break; // pageNum is ignored; advance the time cursor
      cursor = last + 1;
    }
    return out;
  }
}

// ------------------------------------------------------------------ Supabase
function db(url: string, key: string) {
  const base = url.replace(/\/+$/, "").replace(/\/rest\/v1$/, "") + "/rest/v1";
  const auth: Record<string, string> = key.startsWith("eyJ") ? { apikey: key, Authorization: `Bearer ${key}` } : { apikey: key };
  async function req(path: string, init: RequestInit = {}) {
    const r = await fetch(base + path, { ...init, headers: { ...auth, "Content-Type": "application/json", ...(init.headers ?? {}) } });
    if (!r.ok) throw new ApiError(`${init.method ?? "GET"} ${path.split("?")[0]}: ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r.status === 204 || r.headers.get("content-length") === "0" ? null : r.json().catch(() => null);
  }
  return {
    async upsert(table: string, rows: Json[], onConflict: string) {
      // A PostgREST batch must share one set of keys.
      const groups = new Map<string, Json[]>();
      for (const r of rows) { const k = Object.keys(r).sort().join(","); groups.set(k, [...(groups.get(k) ?? []), r]); }
      for (const batch of groups.values()) for (let i = 0; i < batch.length; i += UPSERT_CHUNK) {
        await req(`/${table}?on_conflict=${onConflict}`, { method: "POST", body: JSON.stringify(batch.slice(i, i + UPSERT_CHUNK)),
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" } });
      }
    },
    async lastReadingTs(devId: string): Promise<number | null> {
      const rows = await req(`/readings?select=ts&dev_id=eq.${encodeURIComponent(devId)}&order=ts.desc&limit=1`);
      return rows?.length ? Math.floor(Date.parse(rows[0].ts) / 1000) : null;
    },
    getState: async (key: string): Promise<string | null> =>
      (await req(`/collector_state?select=value&key=eq.${key}`))?.[0]?.value ?? null,
    setState: (key: string, value: string) =>
      req(`/collector_state?on_conflict=key`, { method: "POST", body: JSON.stringify([{ key, value, updated_at: new Date().toISOString() }]),
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" } }),
    logRun: (row: Json) => req(`/collector_runs`, { method: "POST", body: JSON.stringify(row), headers: { Prefer: "return=minimal" } }),
    pruneRuns: () => req(`/collector_runs?ran_at=lt.${new Date(Date.now() - 7 * 86400e3).toISOString()}`, { method: "DELETE" }),
  };
}

function latestFrom(readings: Json[]): Json | null {
  const r = [...readings].sort((a, b) => (a.ts < b.ts ? 1 : -1)).find((r) => r.temp_c !== null || r.rh !== null);
  return r ? { dev_id: r.dev_id, latest_ts: r.ts, latest_temp_c: r.temp_c, latest_rh: r.rh, latest_vpd_kpa: r.vpd_kpa,
               latest_room_temp_c: r.room_temp_c, latest_room_rh: r.room_rh } : null;
}

// ------------------------------------------------------------------ one run
export async function collect(env: { get(k: string): string | undefined }) {
  const started = Date.now();
  const store = db(env.get("SUPABASE_URL")!, env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const aci = new AcInfinity(env.get("ACI_EMAIL")!, env.get("ACI_PASSWORD")!);
  const problems: string[] = [];
  let total = 0;
  try {
    // Reuse the saved session; log in again only when it's rejected.
    aci.token = await store.getState("aci_token");
    let devices: Json[];
    try {
      if (!aci.token) throw new ApiError("no session");
      devices = await aci.devices();
    } catch {
      await aci.login();
      await store.setState("aci_token", aci.token!);
      devices = await aci.devices();
    }
    const now = Math.floor(Date.now() / 1000), nowIso = iso(now);
    await store.upsert("tents", devices.map((d) => deviceToTent(d, nowIso)), "dev_id");

    const ignored = new Set((env.get("IGNORE_DEV_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    for (const dev of devices) { // one controller at a time, to go easy on AC Infinity's servers
      const devId = String(dev.devId), name = dev.devName || devId;
      try {
        const last = await store.lastReadingTs(devId);
        const start = last ? last + 1 : now - BACKFILL_HOURS * 3600;
        const ports = portCountOf(dev);
        const byKey = new Map<string, Json>();
        for (const row of await aci.history(devId, start, now)) {
          const r = rowToReading(devId, row, ports);
          if (r) byKey.set(r.ts, r); // PostgREST rejects a batch that touches a key twice
        }
        const readings = [...byKey.values()];
        if (readings.length) {
          await store.upsert("readings", readings, "dev_id,ts");
          const latest = latestFrom(readings);
          if (latest) await store.upsert("tents", [latest], "dev_id");
        }
        total += readings.length;
        const newest = Math.max(last ?? 0, ...readings.map((r) => Date.parse(r.ts) / 1000));
        const problem = !dev.online ? "controller is offline" : !newest ? "no readings stored yet"
          : now - newest > STALE_MINUTES * 60 ? `no new reading for ${Math.floor((now - newest) / 60)} minutes` : null;
        if (problem && !ignored.has(devId)) problems.push(`${name}: ${problem}`);
      } catch (e) {
        problems.push(`${name}: collection failed (${(e as Error).message})`);
      }
    }
  } catch (e) {
    problems.push(`collection failed: ${(e as Error).message}`);
  }
  const result = { ran_at: new Date().toISOString(), ok: problems.length === 0, readings: total,
                   seconds: (Date.now() - started) / 1000, problems };
  try { await store.logRun(result); if (Math.random() < 0.02) await store.pruneRuns(); } catch (_) { /* logging is best effort */ }
  return result;
}

// ------------------------------------------------------------------ entry point
if (import.meta.main) {
  Deno.serve(async (req) => {
    const secret = Deno.env.get("CRON_SECRET");
    if (!secret || req.headers.get("x-cron-secret") !== secret) return new Response("forbidden", { status: 403 });
    const result = await collect(Deno.env);
    return new Response(JSON.stringify(result), { status: result.ok ? 200 : 207, headers: { "Content-Type": "application/json" } });
  });
}
