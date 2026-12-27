import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import collector as c  # noqa: E402


class FakeResp:
    def __init__(self, body, status=200):
        self._body, self.status_code, self.text = body, status, str(body)

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(self.status_code)


class FakeHttp:
    """Serves /log/dataPage from a fixed list of rows, honouring time/endTime/pageSize."""

    def __init__(self, rows):
        self.rows, self.calls = rows, []

    def post(self, url, data=None, params=None, headers=None, timeout=None):
        self.calls.append((url, data))
        start, end, size = int(data["time"]), int(data["endTime"]), int(data["pageSize"])
        page = [r for r in self.rows if start <= r["createTime"] <= end][:size]
        return FakeResp({"code": 200, "data": {"rows": page}})


def test_scaled():
    assert c.scaled(2534) == 25.34
    assert c.scaled("6110") == 61.1
    assert c.scaled(None) is None
    assert c.scaled("x") is None


def test_decode_port_speeds():
    # port1=3, port2=10, port3=0, port4=7
    packed = 3 | (10 << 4) | (0 << 8) | (7 << 12)
    assert c.decode_port_speeds(packed, 4) == [3, 10, 0, 7]
    assert c.decode_port_speeds(None, 4) is None
    assert c.decode_port_speeds(5, 0) is None


def test_row_to_reading():
    r = c.row_to_reading("42", {"createTime": 1748000000, "temperature": 3150,
                               "humidity": 5520, "vpdNums": 205, "portSpead": 0x21}, 2)
    assert r == {"dev_id": "42", "ts": "2025-05-23T11:33:20+00:00", "temp_c": 31.5,
                 "rh": 55.2, "vpd_kpa": 2.05, "port_speeds": [1, 2], "sensors": None}
    assert c.row_to_reading("42", {}, 2) is None


def test_device_to_tent_offline_keeps_latest():
    t = c.device_to_tent({"devId": 7, "online": 0, "deviceInfo": {"temperature": 2000}}, "now")
    assert t["dev_id"] == "7" and t["online"] is False
    assert "latest_temp_c" not in t
    t = c.device_to_tent({"devId": 7, "online": 1, "deviceInfo": {"temperature": 2000,
                          "humidity": 5000, "vpdnums": 120}}, "now")
    assert (t["latest_temp_c"], t["latest_rh"], t["latest_vpd_kpa"]) == (20.0, 50.0, 1.2)


def test_history_pages_by_time_cursor():
    rows = [{"createTime": 1000 + i * 60} for i in range(1234)]
    http = FakeHttp(rows)
    aci = c.AcInfinity("e", "p", session=http)
    aci.token = "t"
    got = list(aci.history("9", 1000, 1000 + 1234 * 60))
    assert [r["createTime"] for r in got] == [r["createTime"] for r in rows]
    assert len(http.calls) == 3  # 500 + 500 + 234


def test_password_truncated_and_dedupe():
    assert len(c.AcInfinity("e", "x" * 40).password) == 25
    rows = [{"dev_id": "1", "ts": "a", "v": 1}, {"dev_id": "1", "ts": "a", "v": 2}]
    assert c.dedupe(rows) == [{"dev_id": "1", "ts": "a", "v": 2}]


def test_auth_headers_new_and_legacy_keys():
    assert c.auth_headers("sb_secret_abc") == {"apikey": "sb_secret_abc"}
    assert c.auth_headers("eyJhbGc.x.y") == {"apikey": "eyJhbGc.x.y", "Authorization": "Bearer eyJhbGc.x.y"}


def test_supabase_url_with_or_without_rest_suffix():
    for url in ("https://x.supabase.co", "https://x.supabase.co/", "https://x.supabase.co/rest/v1/"):
        assert c.Supabase(url, "sb_secret_k").base == "https://x.supabase.co/rest/v1"
