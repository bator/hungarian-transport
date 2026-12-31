#!/usr/bin/env python3
"""The daily install statistics: scripts/install_stats.py. What the release
downloads are summed from, which release counts as the latest, who gets the
token, the Home Assistant analytics number (and what an unreadable one leaves
behind), the traffic history kept past GitHub's 14 days, one row a day in
installs.csv, and a chart that is well-formed XML. Every answer is a stub. No
network."""
from __future__ import annotations

import contextlib
import csv
import io
import json
import os
import sys
import tempfile
import urllib.error
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import install_stats as st  # noqa: E402

failed = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


@contextlib.contextmanager
def stubbed(obj: object, name: str, value: object):
    keep = getattr(obj, name)
    setattr(obj, name, value)
    try:
        yield
    finally:
        setattr(obj, name, keep)


def rel(tag: str, count: int, **extra: object) -> dict:
    return {"tag_name": tag, "assets": [{"name": st.ASSET, "download_count": count},
                                        {"name": "SHA256SUMS", "download_count": 1000}], **extra}


# --- downloads -------------------------------------------------------------

got = st.download_counts([
    rel("v1.10.9", 5), rel("v1.10.32", 7), rel("v1.9.40", 11),
    rel("v1.11.0-rc.1", 3, prerelease=True), rel("v2.0.0", 100, draft=True), {"tag_name": "v1.0.0"},
])
check("only the integration's zip counts, stable and pre-release apart, drafts left out",
      (got["downloads_total"], got["downloads_stable"], got["downloads_prerelease"]) == (26, 23, 3), got)
check("the latest release is the highest version by number, not by text or place in the list",
      (got["latest_tag"], got["downloads_latest"]) == ("v1.10.32", 7), got)
check("no release yet is all zeros",
      st.download_counts([]) == {"downloads_total": 0, "downloads_stable": 0, "downloads_prerelease": 0,
                                 "latest_tag": "", "downloads_latest": 0})

asked: list[str] = []


def paged(url: str, token: str = "") -> object:
    asked.append(url)
    return {1: [{"id": 1}, {"id": 2}], 2: [{"id": 3}]}.get(int(url.rsplit("page=", 1)[1]), [])


with stubbed(st, "get_json", paged):
    rels = st.releases("o/r", "tok")
check("every page of releases is read, up to the first empty one",
      [r["id"] for r in rels] == [1, 2, 3] and len(asked) == 3, asked)

# --- the token -------------------------------------------------------------

sent: list = []


def fake_open(req: object, timeout: float = 0) -> io.BytesIO:
    sent.append(req)
    return io.BytesIO(b"{}")


with stubbed(st.urllib.request, "urlopen", fake_open):
    st.get_json("https://api.github.com/repos/o/r", "tok")
    st.get_json(st.ANALYTICS_URL, "tok")
    st.get_json("https://api.github.com.example.org/", "tok")
check("the token goes to GitHub's API only",
      [r.get_header("Authorization") for r in sent] == ["Bearer tok", None, None],
      [r.header_items() for r in sent])

# --- Home Assistant analytics ----------------------------------------------


def answer(value: object):
    def get(_url: str, _token: str = "") -> object:
        if isinstance(value, Exception):
            raise value
        return value
    return get


for label, value, want in (
    ("a listed integration gives its total", {"hungarian_transport": {"total": 42, "versions": {}}}, "42"),
    ("a bare number is taken as it is", {"hungarian_transport": 7}, "7"),
    ("an integration not listed is 0", {"other": {"total": 9}}, "0"),
    ("an unreadable site leaves the cell empty, not 0", urllib.error.URLError("down"), ""),
    ("an answer that is no JSON leaves it empty too", ValueError("no json"), ""),
):
    with stubbed(st, "get_json", answer(value)), contextlib.redirect_stdout(io.StringIO()):
        total = st.analytics_installs("hungarian_transport")
    check(f"analytics: {label}", total == want, repr(total))

# --- traffic ---------------------------------------------------------------

old = [{"date": "2026-11-01", "clones": "9", "clones_unique": "4", "views": "1", "views_unique": "1"},
       {"date": "2026-12-01", "clones": "1", "clones_unique": "1", "views": "1", "views_unique": "1"}]


def traffic(url: str, _token: str = "") -> object:
    kind = url.rsplit("/", 1)[1]
    days = {"clones": [("2026-12-01", 5, 3), ("2026-12-02", 6, 2)], "views": [("2026-12-01", 50, 20)]}[kind]
    return {kind: [{"timestamp": f"{d}T00:00:00Z", "count": c, "uniques": u} for d, c, u in days]}


with stubbed(st, "get_json", traffic):
    merged = {r["date"]: r for r in st.merge_traffic("o/r", "tok", [dict(r) for r in old])}
check("traffic: a day GitHub no longer lists is kept", merged["2026-11-01"] == old[0], merged)
check("traffic: a day still counting is overwritten, a new one added",
      merged["2026-12-01"] == {"date": "2026-12-01", "clones": "5", "clones_unique": "3", "views": "50",
                               "views_unique": "20"}
      and merged["2026-12-02"] == {"date": "2026-12-02", "clones": "6", "clones_unique": "2"}, merged)
refused = urllib.error.HTTPError("https://api.github.com/", 403, "Forbidden", None, None)  # type: ignore[arg-type]
with stubbed(st, "get_json", answer(refused)), contextlib.redirect_stdout(io.StringIO()) as said:
    kept = st.merge_traffic("o/r", "tok", old)
check("traffic: a refused token keeps the history and says so",
      kept == old and "::warning" in said.getvalue() and "403" in said.getvalue(), said.getvalue())

# --- chart -----------------------------------------------------------------

check("the axis ends at a round number at or above the highest value",
      [st._nice_max(v) for v in (0, 1, 7, 12, 21, 26, 99, 100, 730)] == [1, 1, 10, 20, 25, 50, 100, 100, 1000],
      [st._nice_max(v) for v in (0, 1, 7, 12, 21, 26, 99, 100, 730)])
SVG = "{http://www.w3.org/2000/svg}"
day = {"date": "2026-12-01", "downloads_total": "10", "downloads_stable": "8", "analytics_installs": ""}
for label, installs, days, paths, bars in (
    ("no data", [], [], 0, 0),
    ("a single day", [day], [], 2, 0),
    ("two days and traffic", [day, {**day, "date": "2026-12-02", "analytics_installs": "3"}],
     [{"date": "2026-12-01", "clones_unique": "4"}, {"date": "2026-12-02", "clones_unique": ""}], 3, 1),
):
    root = ET.fromstring(st.render_svg(installs, days))
    drawn = (len(root.findall(f"{SVG}path")),
             len([r for r in root.findall(f"{SVG}rect") if r.get("fill") == st.COLORS["clones_unique"]
                  and r.get("rx") == "1"]))
    check(f"the chart of {label} is well-formed, a line per series with data and a bar per day",
          drawn == (paths, bars), drawn)
check("text in the chart is escaped", st._esc("a<b>&c") == "a&lt;b&gt;&amp;c")

# --- a whole run -----------------------------------------------------------


def github(url: str, token: str = "") -> object:
    if url == st.ANALYTICS_URL:
        return {"hungarian_transport": {"total": 12}}
    if "/releases?" in url:
        return [rel("v1.10.32", github.count)] if url.endswith("page=1") else []  # type: ignore[attr-defined]
    if "/traffic/" in url:
        assert token == "stats"
        return traffic(url)
    return {"stargazers_count": 5}


def run(out: Path, count: int, stats_token: str) -> list[dict]:
    github.count = count  # type: ignore[attr-defined]
    env = {"GITHUB_TOKEN": "tok", "STATS_TOKEN": stats_token}
    keep = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        with stubbed(st, "get_json", github), stubbed(sys, "argv", ["x", "--repo", "o/r", "--dir", str(out)]), \
                contextlib.redirect_stdout(io.StringIO()):
            assert st.main() == 0
    finally:
        for k, v in keep.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    with (out / "installs.csv").open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "stats"
    out.mkdir()
    st.write_csv(out / "installs.csv", st.INSTALL_FIELDS, [{"date": "2026-01-02", "downloads_total": 2},
                                                          {"date": "2026-01-01", "downloads_total": 1}])
    st.write_csv(out / "traffic.csv", st.TRAFFIC_FIELDS, old)
    before = (out / "traffic.csv").read_bytes()
    days_before = datetime.now(timezone.utc).date().isoformat()
    run(out, 20, "")
    rows = run(out, 21, "")
    days_after = datetime.now(timezone.utc).date().isoformat()
    # A run over midnight UTC writes two rows; otherwise a second run of the
    # day takes the place of the first.
    want_rows = 3 if days_before == days_after else len(rows)
    check("a second run on the same day replaces the day's row, and the days stay in order",
          len(rows) == want_rows and [r["date"] for r in rows] == sorted({r["date"] for r in rows})
          and [r["downloads_total"] for r in rows[:2]] == ["1", "2"] and rows[-1]["downloads_total"] == "21",
          json.dumps(rows))
    check("the row carries the tag, the installations and the stars",
          (rows[-1]["latest_tag"], rows[-1]["downloads_latest"], rows[-1]["analytics_installs"], rows[-1]["stars"])
          == ("v1.10.32", "21", "12", "5"), rows[-1])
    check("without STATS_TOKEN traffic.csv stays as it was", (out / "traffic.csv").read_bytes() == before)
    run(out, 21, "stats")
    check("with it the days are merged in",
          [r["date"] for r in st.read_csv(out / "traffic.csv")] == ["2026-11-01", "2026-12-01", "2026-12-02"])
    ET.parse(out / "installs.svg")

if failed:
    print(f"{failed} failed")
    sys.exit(1)
print("Install statistics tests passed")
