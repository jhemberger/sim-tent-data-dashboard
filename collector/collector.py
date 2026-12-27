"""Pull logged readings from AC Infinity controllers into Supabase.

Run on a schedule (see .github/workflows/collect.yml). Each run:
  1. logs in to the AC Infinity cloud with ACI_EMAIL / ACI_PASSWORD,
  2. lists every controller on the account and upserts it into `tents`,
  3. for each controller, pages through its logged history from the last
     stored reading (or BACKFILL_HOURS ago) up to now and upserts `readings`.

Because the controller's own minute-by-minute log is copied, a run every
15 minutes loses no resolution, and a missed run is filled in by the next.

AC Infinity has no official API. This uses the endpoints of its mobile app,
as documented by community projects. Only one login is live per account, so
use a separate AC Infinity account that the controllers are shared with.

Environment variables:
  ACI_EMAIL, ACI_PASSWORD        AC Infinity account (required)
  SUPABASE_URL                   e.g. https://abcd.supabase.co (required)
  SUPABASE_SERVICE_KEY           secret key, sb_secret_... (required, keep secret)
  BACKFILL_HOURS                 history to fetch for a new tent (default 48)
  STALE_MINUTES                  fail the run (GitHub then emails you) when a tent's
                                 newest reading is older than this (default 90)
  IGNORE_DEV_IDS                 comma-separated devIds to leave out of that check
  DRY_RUN=1                      fetch and print, write nothing
"""

from __future__ import annotations

import json
import logging
import os
import sys
import time
from datetime import datetime, timezone
from typing import Any, Iterable

import requests

ACI_BASE = "https://www.acinfinityserver.com/api"
ACI_HEADERS = {"User-Agent": "okhttp/3.10.0"}
PAGE_SIZE = 500
MAX_PAGES_PER_DEVICE = 200  # safety stop: ~100k rows
UPSERT_CHUNK = 1000

log = logging.getLogger("collector")


class ApiError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# Decoding helpers (pure; unit tested)
# ---------------------------------------------------------------------------

def scaled(value: Any) -> float | None:
    """AC Infinity sends readings as integers x100. Returns None if missing."""
    if value is None or value == "":
        return None
    try:
        return round(float(value) / 100.0, 2)
    except (TypeError, ValueError):
        return None


def decode_port_speeds(packed: Any, port_count: int) -> list[int] | None:
    """`portSpead` packs one 4-bit speed per port, port 1 in the lowest nibble."""
    if packed is None or not port_count:
        return None
    try:
        packed = int(packed)
    except (TypeError, ValueError):
        return None
    return [(packed >> (4 * i)) & 0xF for i in range(port_count)]


def iso(ts_seconds: int) -> str:
    return datetime.fromtimestamp(int(ts_seconds), tz=timezone.utc).isoformat()


# CLOUDCOM controllers report readings in a `sensors` list instead of the
# top-level fields, which they leave at 0. sensorType 1 = temperature (°C x100),
# 2 = humidity (% x100), 3 = VPD (kPa x100). accessPort 0 is the sensor built
# into the controller; any other port is a plugged-in probe, which sits in the
# tent, so a probe wins when both are present.
SENSOR_TEMP, SENSOR_RH, SENSOR_VPD = 1, 2, 3
MAX_PORTS = 16


def sensor_value(sensors: Any, sensor_type: int) -> float | None:
    if not isinstance(sensors, list):
        return None
    matches = [s for s in sensors if isinstance(s, dict) and s.get("sensorType") == sensor_type
               and s.get("sensorData") is not None]
    if not matches:
        return None
    # Probe (accessPort != 0) first, then the controller's built-in sensor.
    best = min(matches, key=lambda s: (s.get("accessPort") in (0, None), s.get("accessPort") or 0))
    return scaled(best.get("sensorData"))


def builtin_value(sensors: Any, sensor_type: int) -> float | None:
    """The controller's own sensor (accessPort 0), which sits in the room."""
    if not isinstance(sensors, list):
        return None
    for s in sensors:
        if (isinstance(s, dict) and s.get("sensorType") == sensor_type
                and s.get("accessPort") in (0, None) and s.get("sensorData") is not None):
            return scaled(s.get("sensorData"))
    return None


def room(record: dict) -> tuple[float | None, float | None]:
    """Room temperature and humidity from the controller's built-in sensor, when a
    probe is reporting the tent; otherwise the built-in sensor is the tent reading."""
    sensors = record.get("sensors") or record.get("sensorData")
    if not isinstance(sensors, list) or not any(
            isinstance(s, dict) and s.get("accessPort") not in (0, None) for s in sensors):
        return None, None
    return builtin_value(sensors, SENSOR_TEMP), builtin_value(sensors, SENSOR_RH)


def climate(record: dict) -> tuple[float | None, float | None, float | None]:
    """Temperature, humidity and VPD from a log row or a deviceInfo block."""
    sensors = record.get("sensors") or record.get("sensorData")
    temp = sensor_value(sensors, SENSOR_TEMP)
    rh = sensor_value(sensors, SENSOR_RH)
    vpd = sensor_value(sensors, SENSOR_VPD)
    if temp is None and rh is None:
        temp = scaled(record.get("temperature"))
        rh = scaled(record.get("humidity"))
        vpd = scaled(record.get("vpdNums", record.get("vpdnums")))
        if temp == 0 and rh == 0:  # an empty reading, not a frozen tent
            temp = rh = vpd = None
    return temp, rh, vpd


def row_to_reading(dev_id: str, row: dict, port_count: int) -> dict | None:
    created = row.get("createTime")
    if created is None:
        return None
    temp, rh, vpd = climate(row)
    room_temp, room_rh = room(row)
    sensors = row.get("sensors") or row.get("sensorData")
    speeds = decode_port_speeds(row.get("portSpead"), port_count)
    return {
        "dev_id": dev_id,
        "ts": iso(created),
        "temp_c": temp,
        "rh": rh,
        "vpd_kpa": vpd,
        "room_temp_c": room_temp,
        "room_rh": room_rh,
        "port_speeds": speeds if speeds and any(speeds) else None,
        "sensors": sensors if sensors else None,
    }


def device_to_tent(dev: dict, now_iso: str) -> dict:
    info = dev.get("deviceInfo") or {}
    online = bool(dev.get("online"))
    tent = {
        "dev_id": str(dev["devId"]),
        "dev_code": dev.get("devCode"),
        "dev_name": dev.get("devName"),
        "dev_type": dev.get("devType"),
        "firmware": dev.get("firmwareVersion"),
        "online": online,
        "updated_at": now_iso,
    }
    if online:
        tent["last_seen_at"] = now_iso
        tent["ports"] = sanitize(info.get("ports") or [])
        tent["device_info"] = sanitize({k: v for k, v in info.items() if k != "sensors"})
        tent["ports_at"] = now_iso
        temp, rh, vpd = climate(info)
        if temp is not None or rh is not None:
            tent.update(latest_ts=now_iso, latest_temp_c=temp, latest_rh=rh, latest_vpd_kpa=vpd)
    return tent


PRIVATE_KEY_PARTS = ("email", "appid", "token", "password", "ssid", "wifi", "macaddr",
                     "macaddress", "ipaddr", "ipaddress", "userid")
PRIVATE_KEYS = {"mac", "ip"}


def sanitize(value: Any) -> Any:
    """Copy of an API payload without account or network details, safe to publish."""
    if isinstance(value, dict):
        return {k: sanitize(v) for k, v in value.items()
                if k.lower() not in PRIVATE_KEYS and not k.lower().endswith("mac")
                and not any(p in k.lower() for p in PRIVATE_KEY_PARTS)}
    if isinstance(value, list):
        return [sanitize(v) for v in value]
    return value


def port_count_of(dev: dict) -> int:
    ports = (dev.get("deviceInfo") or {}).get("ports") or []
    count = len(ports) or int(dev.get("devPortCount") or 0)
    return min(count, MAX_PORTS)


# ---------------------------------------------------------------------------
# AC Infinity client
# ---------------------------------------------------------------------------

class AcInfinity:
    def __init__(self, email: str, password: str, session: requests.Session | None = None):
        self.email = email
        # The service truncates passwords to 25 characters.
        self.password = password[:25]
        self.http = session or requests.Session()
        self.token: str | None = None

    def _post(self, path: str, data: dict | None = None, params: dict | None = None) -> Any:
        headers = dict(ACI_HEADERS)
        if self.token:
            headers["token"] = self.token
        for attempt in range(4):
            resp = self.http.post(f"{ACI_BASE}{path}", data=data, params=params,
                                  headers=headers, timeout=30)
            if resp.status_code >= 500 and attempt < 3:
                time.sleep(2 ** attempt)
                continue
            resp.raise_for_status()
            body = resp.json()
            if body.get("code") != 200:
                raise ApiError(f"{path}: code {body.get('code')} {body.get('msg')}")
            return body.get("data")
        raise ApiError(f"{path}: server error after retries")

    def login(self) -> None:
        # The form field really is "appPasswordl" (trailing lowercase L).
        data = self._post("/user/appUserLogin",
                          data={"appEmail": self.email, "appPasswordl": self.password})
        self.token = str(data["appId"])

    def devices(self) -> list[dict]:
        return self._post("/user/devInfoListAll", params={"userId": self.token}) or []

    def history(self, dev_id: str, start: int, end: int) -> Iterable[dict]:
        """Yield logged rows for one device from start to end (unix seconds)."""
        cursor = start
        for _ in range(MAX_PAGES_PER_DEVICE):
            data = self._post("/log/dataPage", data={
                "appId": self.token, "devId": dev_id, "time": cursor,
                "endTime": end, "pageNum": 1, "pageSize": PAGE_SIZE,
            }) or {}
            rows = data.get("rows") or []
            if not rows:
                return
            yield from rows
            last = max(int(r.get("createTime") or 0) for r in rows)
            # pageNum is ignored by the server; advance the time cursor instead.
            if last < cursor or len(rows) < PAGE_SIZE:
                return
            cursor = last + 1
        log.warning("device %s: stopped after %d pages", dev_id, MAX_PAGES_PER_DEVICE)


# ---------------------------------------------------------------------------
# Supabase (PostgREST) client
# ---------------------------------------------------------------------------

def auth_headers(key: str) -> dict:
    """Headers for the Supabase Data API.

    New keys (sb_secret_..., sb_publishable_...) are not JWTs and go only in
    `apikey`. Legacy JWT keys (eyJ...) also go in `Authorization: Bearer`.
    """
    headers = {"apikey": key}
    if key.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {key}"
    return headers


# Columns added by supabase/fixes/002 and 003. Until those are run, rows are
# stored without them rather than failing.
OPTIONAL_COLUMNS = {
    "tents": ("ports", "device_info", "ports_at", "latest_room_temp_c", "latest_room_rh"),
    "readings": ("room_temp_c", "room_rh"),
}


class Supabase:
    def __init__(self, url: str, key: str, session: requests.Session | None = None):
        self.base = url.rstrip("/").removesuffix("/rest/v1") + "/rest/v1"  # accepts either form
        self.http = session or requests.Session()
        self.http.headers.update(auth_headers(key))

    def upsert(self, table: str, rows: list[dict], on_conflict: str) -> None:
        for i in range(0, len(rows), UPSERT_CHUNK):
            chunk = rows[i:i + UPSERT_CHUNK]
            resp = self.http.post(
                f"{self.base}/{table}", params={"on_conflict": on_conflict},
                data=json.dumps(chunk),
                headers={"Content-Type": "application/json",
                         "Prefer": "resolution=merge-duplicates,return=minimal"},
                timeout=60)
            if resp.status_code >= 300 and table in OPTIONAL_COLUMNS and "PGRST204" in resp.text:
                log.warning("%s: newer columns missing; run the SQL in supabase/fixes/", table)
                trimmed = [{k: v for k, v in r.items() if k not in OPTIONAL_COLUMNS[table]}
                           for r in chunk]
                resp = self.http.post(
                    f"{self.base}/{table}", params={"on_conflict": on_conflict},
                    data=json.dumps(trimmed),
                    headers={"Content-Type": "application/json",
                             "Prefer": "resolution=merge-duplicates,return=minimal"},
                    timeout=60)
            if resp.status_code >= 300:
                raise ApiError(f"upsert {table}: {resp.status_code} {resp.text[:300]}")

    def last_reading_ts(self, dev_id: str) -> int | None:
        resp = self.http.get(f"{self.base}/readings", params={
            "select": "ts", "dev_id": f"eq.{dev_id}", "order": "ts.desc", "limit": 1,
        }, timeout=30)
        resp.raise_for_status()
        rows = resp.json()
        if not rows:
            return None
        return int(datetime.fromisoformat(rows[0]["ts"]).timestamp())


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def dedupe(readings: list[dict]) -> list[dict]:
    """PostgREST rejects a batch that touches the same key twice."""
    seen: dict[tuple, dict] = {}
    for r in readings:
        seen[(r["dev_id"], r["ts"])] = r
    return list(seen.values())


def upsert_grouped(db: "Supabase", table: str, rows: list[dict], on_conflict: str) -> None:
    """A PostgREST batch must share one set of keys. Tents without a fresh
    reading leave out the latest_* fields so their last reading is kept."""
    groups: dict[tuple, list[dict]] = {}
    for r in rows:
        groups.setdefault(tuple(sorted(r)), []).append(r)
    for batch in groups.values():
        db.upsert(table, batch, on_conflict)


def latest_from(readings: list[dict]) -> dict | None:
    for r in sorted(readings, key=lambda r: r["ts"], reverse=True):
        if r["temp_c"] is not None or r["rh"] is not None:
            return {"dev_id": r["dev_id"], "latest_ts": r["ts"], "latest_temp_c": r["temp_c"],
                    "latest_room_temp_c": r.get("room_temp_c"), "latest_room_rh": r.get("room_rh"),
                    "latest_rh": r["rh"], "latest_vpd_kpa": r["vpd_kpa"]}
    return None


def run(env: dict[str, str]) -> int:
    dry = env.get("DRY_RUN") == "1"
    backfill_s = int(float(env.get("BACKFILL_HOURS", "48")) * 3600)
    aci = AcInfinity(env["ACI_EMAIL"], env["ACI_PASSWORD"])
    db = None if dry else Supabase(env["SUPABASE_URL"], env["SUPABASE_SERVICE_KEY"])

    aci.login()
    devices = aci.devices()
    now = int(time.time())
    now_iso = iso(now)
    log.info("found %d controllers", len(devices))

    tents = [device_to_tent(d, now_iso) for d in devices]
    if db:
        upsert_grouped(db, "tents", tents, "dev_id")

    failures = 0
    total = 0
    stale_after = int(float(env.get("STALE_MINUTES", "90")) * 60)
    ignored = {x.strip() for x in env.get("IGNORE_DEV_IDS", "").split(",") if x.strip()}
    problems: list[str] = []
    for dev in devices:
        dev_id = str(dev["devId"])
        name = dev.get("devName") or dev_id
        try:
            last = db.last_reading_ts(dev_id) if db else None
            start = (last + 1) if last else now - backfill_s
            ports = port_count_of(dev)
            readings = [r for r in (row_to_reading(dev_id, row, ports)
                                    for row in aci.history(dev_id, start, now)) if r]
            readings = dedupe(readings)
            if db and readings:
                db.upsert("readings", readings, "dev_id,ts")
                latest = latest_from(readings)
                if latest:
                    db.upsert("tents", [latest], "dev_id")
            elif dry and readings:
                log.info("sample: %s", readings[-1])
            total += len(readings)
            log.info("%s: %d new readings", name, len(readings))
            newest = max([last or 0] + [int(datetime.fromisoformat(r["ts"]).timestamp())
                                         for r in readings])
            problem = health_problem(dev, newest, now, stale_after)
            if problem and dev_id not in ignored:
                problems.append(f"{name}: {problem}")
        except Exception as exc:  # keep going so one bad tent doesn't block the rest
            failures += 1
            problems.append(f"{name}: collection failed ({exc})")
            log.error("%s: %s", name, exc)

    log.info("done: %d readings, %d tents failed", total, failures)
    for p in problems:
        # ::error:: lines show up in the GitHub Actions run summary and email.
        print(f"::error::{p}")
    return 1 if problems else 0


def health_problem(dev: dict, newest_ts: int, now: int, stale_after_s: int) -> str | None:
    """Why a tent needs attention, or None. newest_ts is its newest stored reading."""
    if not dev.get("online"):
        return "controller is offline"
    if not newest_ts:
        return "no readings stored yet"
    age = now - newest_ts
    if age > stale_after_s:
        return f"no new reading for {age // 60} minutes"
    return None


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    missing = [k for k in ("ACI_EMAIL", "ACI_PASSWORD") if not os.environ.get(k)]
    if os.environ.get("DRY_RUN") != "1":
        missing += [k for k in ("SUPABASE_URL", "SUPABASE_SERVICE_KEY") if not os.environ.get(k)]
    if missing:
        sys.exit(f"missing environment variables: {', '.join(missing)}")
    sys.exit(run(dict(os.environ)))


if __name__ == "__main__":
    main()
