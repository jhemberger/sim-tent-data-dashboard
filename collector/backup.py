"""Write a full CSV backup of the Supabase tables.

Used by .github/workflows/backup.yml, which attaches the files to a GitHub
release each week. Every reading is included, with the raw sensor payload,
so the backup alone is enough to rebuild the database.

Environment variables: SUPABASE_URL, SUPABASE_SERVICE_KEY (both required).
Usage: python collector/backup.py <output directory>
"""

from __future__ import annotations

import csv
import gzip
import json
import os
import sys
from pathlib import Path
from typing import Iterator

import requests

sys.path.insert(0, os.path.dirname(__file__))
from collector import auth_headers  # noqa: E402

PAGE = 1000  # PostgREST's default maximum rows per response

TABLES = {
    "tents": ["dev_id", "dev_code", "dev_name", "label", "sort_order", "notes", "dev_type",
              "firmware", "online", "last_seen_at", "latest_ts", "latest_temp_c",
              "latest_rh", "latest_vpd_kpa", "updated_at"],
    "runs": ["id", "name", "starts_at", "ends_at", "profile", "notes", "created_at"],
    "run_tents": ["run_id", "dev_id", "role"],
}
READING_COLUMNS = ["dev_id", "ts", "temp_c", "rh", "vpd_kpa", "port_speeds", "sensors"]


def cell(value):
    if isinstance(value, (list, dict)):
        return json.dumps(value, separators=(",", ":"))
    return "" if value is None else value


class Reader:
    def __init__(self, url: str, key: str, session: requests.Session | None = None):
        self.base = url.rstrip("/").removesuffix("/rest/v1") + "/rest/v1"
        self.http = session or requests.Session()
        self.http.headers.update(auth_headers(key))

    def get(self, table: str, params: dict) -> list[dict]:
        resp = self.http.get(f"{self.base}/{table}", params=params, timeout=120)
        if resp.status_code >= 300:
            raise RuntimeError(f"{table}: {resp.status_code} {resp.text[:300]}")
        return resp.json()

    def small_table(self, table: str, order: str) -> list[dict]:
        rows, offset = [], 0
        while True:
            page = self.get(table, {"select": "*", "order": order,
                                    "limit": PAGE, "offset": offset})
            rows += page
            if len(page) < PAGE:
                return rows
            offset += PAGE

    def readings(self, dev_ids: list[str]) -> Iterator[dict]:
        """Every reading, tent by tent, paging on the timestamp (no slow offsets)."""
        for dev_id in dev_ids:
            after = None
            while True:
                params = {"select": ",".join(READING_COLUMNS), "dev_id": f"eq.{dev_id}",
                          "order": "ts.asc", "limit": PAGE}
                if after:
                    params["ts"] = f"gt.{after}"
                page = self.get("readings", params)
                yield from page
                if len(page) < PAGE:
                    break
                after = page[-1]["ts"]


def write_csv(path: Path, columns: list[str], rows, compress: bool = False) -> int:
    opener = gzip.open if compress else open
    n = 0
    with opener(path, "wt", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(columns)
        for row in rows:
            w.writerow([cell(row.get(c)) for c in columns])
            n += 1
    return n


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: backup.py <output directory>")
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    db = Reader(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"])

    tents = db.small_table("tents", "dev_id.asc")
    write_csv(out / "tents.csv", TABLES["tents"], tents)
    write_csv(out / "runs.csv", TABLES["runs"], db.small_table("runs", "id.asc"))
    write_csv(out / "run_tents.csv", TABLES["run_tents"],
              db.small_table("run_tents", "run_id.asc,dev_id.asc"))
    n = write_csv(out / "readings.csv.gz", READING_COLUMNS,
                  db.readings([t["dev_id"] for t in tents]), compress=True)
    print(f"backed up {len(tents)} tents and {n} readings to {out}")


if __name__ == "__main__":
    main()
