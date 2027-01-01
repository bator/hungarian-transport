#!/usr/bin/env python3
"""Index builders refuse a broken rebuild, MÁV feed refresh and audit, and
streamed GTFS reading. No network."""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_city_index as bci  # noqa: E402
import build_mav_index as bmi  # noqa: E402
import gtfs_compact as gc  # noqa: E402
import index_digest  # noqa: E402
from build_volan_index import build_index  # noqa: E402
from gtfs_compact import (  # noqa: E402
    IndexGuardError,
    calendar_end,
    operator_stats,
    operator_trips,
    stale_parts,
    write_index,
)

failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


def raises(fn, exc: type[BaseException] = Exception) -> BaseException | None:
    try:
        fn()
    except exc as err:
        return err
    return None


def gtfs_zip(path: Path, files: dict[str, str | bytes]) -> Path:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in files.items():
            z.writestr(name, body)
    return path


# The test feeds run until two years after today. Many builds below run on
# the real day (no today=): a fixed last day would turn into a calendar that
# ended once that day passed, and the guard's refusal would stop the whole
# file (validate, every release and the weekly refresh run it).
FAR_END = (date.today() + timedelta(days=730)).strftime("%Y%m%d")
FAR_END_ISO = f"{FAR_END[:4]}-{FAR_END[4:6]}-{FAR_END[6:]}"


def city_feed(route: str = "12", trips: int = 1, end: str = FAR_END) -> dict[str, str]:
    stop_times = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence"]
    trip_rows = ["route_id,service_id,trip_id"]
    for i in range(trips):
        trip_rows.append(f"R1,S1,T{i}")
        stop_times.append(f"T{i},08:{i % 60:02d}:00,08:{i % 60:02d}:00,1,1")
        stop_times.append(f"T{i},09:{i % 60:02d}:00,09:{i % 60:02d}:00,2,2")
    return {
        "agency.txt": "agency_id,agency_name\nA,Local\n",
        "stops.txt": "stop_id,stop_name\n1,Alpha\n2,Beta\n",
        "routes.txt": f"route_id,route_short_name,agency_id\nR1,{route},A\n",
        "trips.txt": "\n".join(trip_rows) + "\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
        f"S1,1,1,1,1,1,1,1,20260101,{end}\n",
        "stop_times.txt": "\n".join(stop_times) + "\n",
    }


def part(op_id: str, trips: int, end: str = FAR_END) -> dict:
    return {
        "op_id": op_id,
        "op_name": op_id,
        "feed": "",
        "s": [[f"{op_id}:1", "Alpha", "1"], [f"{op_id}:2", "Beta", "2"]],
        "g": [],
        "c": [["1111111", "20260101", end]],
        "a": [[]],
        "r": [[]],
        "t": [[0, "1", [0, 1], [480, 490], 3, -1]] * trips,
    }


# ---- 1. city index: a feed the previous index had must not vanish ----------

os.environ["HUNGARIAN_TRANSPORT_SKIP_CATALOG"] = "1"
os.environ.pop(bci.ALLOW_MISSING_ENV, None)
real_feeds = bci.CITY_FEEDS
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    write_index([part("miskolc", 100), part("pecs", 80), part("volan-szeged", 60), part("weekendbus", 9)],
                out, with_operators=True)
    check("trips per operator read back", operator_trips(out) == {
        "miskolc": 100, "pecs": 80, "volan-szeged": 60, "weekendbus": 9}, repr(operator_trips(out)))
    good = [part("miskolc", 100), part("pecs", 80), part("volan-szeged", 50)]
    check("rebuild with every feed passes", raises(lambda: bci.guard_feeds(out, good, set())) is None)
    err = raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("volan-szeged", 60)], set()))
    check("missing feed is refused", isinstance(err, IndexGuardError) and "pecs missing" in str(err), repr(err))
    err = raises(lambda: bci.guard_feeds(out, [part("miskolc", 40), part("pecs", 80), part("volan-eger", 60)], set()))
    check("feed that lost most of its trips is refused",
          isinstance(err, IndexGuardError) and "miskolc 40 trips vs 100" in str(err), repr(err))
    check("Volán local agencies count as one feed",
          raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("pecs", 80), part("volan-eger", 60)],
                                         set())) is None)
    err = raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("pecs", 80)], set()))
    check("missing Volán local routes are refused", isinstance(err, IndexGuardError) and "volan-local" in str(err))
    check("allowed feed may be missing",
          raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("volan-szeged", 60)], {"pecs"})) is None)
    check("no previous index, nothing to compare",
          raises(lambda: bci.guard_feeds(Path(tmp) / "none.json.gz", [part("miskolc", 1)], set())) is None)
    check("a feed the previous index did not have is an addition, never refused",
          raises(lambda: bci.guard_feeds(out, good + [part("debrecen", 5000), part("budapest-siklo", 250)],
                                         set())) is None)

# A retired feed (RETIRED_FEEDS: Székesfehérvár's menetbrand zip, whose
# network the Volán feed gives) leaves the index without the guard refusing
# it; any other missing feed is still refused.
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    write_index([part("miskolc", 100), part("szekesfehervar", 80), part("volan-szekesfehervar", 70)],
                out, with_operators=True)
    check("menetbrand Székesfehérvár is retired",
          bci.RETIRED_FEEDS.get("szekesfehervar") == "volan-szekesfehervar"
          and "szekesfehervar" not in {f["id"] for f in bci.CITY_FEEDS}, repr(bci.RETIRED_FEEDS))
    check("a retired feed may leave the index",
          raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("volan-szekesfehervar", 70)],
                                         set())) is None)
    err = raises(lambda: bci.guard_feeds(out, [part("szekesfehervar", 80), part("volan-szekesfehervar", 70)], set()))
    check("a missing feed beside a retired one is still refused",
          isinstance(err, IndexGuardError) and "miskolc missing" in str(err), repr(err))
    err = raises(lambda: bci.guard_feeds(out, [part("miskolc", 100), part("volan-eger", 70)], set()))
    check("a retired feed may not leave without the operator that took its place",
          isinstance(err, IndexGuardError) and "volan-szekesfehervar, which gives its network, is missing" in str(err),
          repr(err))

with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    fixtures = base / "fixtures"
    fixtures.mkdir()
    gtfs_zip(fixtures / "a.zip", city_feed())
    gtfs_zip(fixtures / "b.zip", city_feed("7"))
    bci.CITY_FEEDS = [
        {"id": "a", "name": "A", "url": "https://a.example/a.zip", "file": "a.zip"},
        {"id": "b", "name": "B", "url": "https://public.example/b.zip", "url_env": "TEST_B_GTFS_URL", "file": "b.zip"},
    ]
    downloads: list[str] = []
    bad_urls: dict[str, bytes | None] = {}

    def fake_download(url: str, dest: Path, **_kw) -> dict:
        downloads.append(url)
        if url in bad_urls:
            body = bad_urls[url]
            if body is None:
                raise OSError("401")
            dest.write_bytes(body)
        else:
            shutil.copy(fixtures / Path(url).name, dest)
        return {"size": dest.stat().st_size}

    bci.download_feed = fake_download
    os.environ["TEST_B_GTFS_URL"] = "https://keyed.example/b.zip"
    bad_urls["https://keyed.example/b.zip"] = None
    out = base / "city-index.json.gz"
    info = bci.build_city_index(base, out)
    check("broken keyed override falls back to the public URL",
          downloads[-2:] == ["https://keyed.example/b.zip", "https://public.example/b.zip"]
          and set(operator_trips(out)) == {"a", "b"}, repr(downloads))

    (base / "b.zip").unlink()
    bad_urls["https://keyed.example/b.zip"] = b"PK not really a zip"
    bci.build_city_index(base, out)
    check("override zip that does not parse falls back to the public URL",
          downloads[-1] == "https://public.example/b.zip" and set(operator_trips(out)) == {"a", "b"},
          repr(downloads[-2:]))
    os.environ.pop("TEST_B_GTFS_URL", None)

    before = out.read_bytes()
    (base / "b.zip").write_bytes(b"<html>gone</html>")
    err = raises(lambda: bci.build_city_index(base, out))
    check("city rebuild without a feed the index had is refused",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    check("refused city rebuild leaves the previous index", out.read_bytes() == before)

    os.environ[bci.ALLOW_MISSING_ENV] = "b"
    info = bci.build_city_index(base, out)
    check("allowed missing feed builds and is reported as skipped",
          "b" in info["skipped"] and set(operator_trips(out)) == {"a"}, repr(info))
    os.environ.pop(bci.ALLOW_MISSING_ENV, None)

    # A new zip next to the one in place (update_volan_index stages it): one
    # that does not load is rejected and the feed keeps the zip in place.
    shutil.copy(fixtures / "b.zip", base / "b.zip")
    bci.build_city_index(base, out)
    staged = base / "b.zip.tmp"
    staged.write_bytes(b"<html>gone</html>")
    err = raises(lambda: bci.build_city_index(base, out, zips={"b": staged}))
    info = bci.build_city_index(base, out, zips={"b": staged})
    check("a new zip that fails to load is rejected, the zip in place is used",
          err is None and info["rejected"] == ["b"] and "b" not in info["skipped"]
          and set(operator_trips(out)) == {"a", "b"}, repr((err, info)))
    # A zip that does not load may be a download gone wrong: not a content
    # rejection, so the updater keeps no fingerprint and fetches it again.
    check("a new zip that fails to load is not rejected for its content", info["refused"] == {}, repr(info))
    gtfs_zip(staged, city_feed("7", trips=0))
    info = bci.build_city_index(base, out, zips={"b": staged})
    check("a new zip without trips is rejected for its content, the zip in place is used",
          info["rejected"] == ["b"] and info["refused"] == {"b": {"why": "no trips", "until": ""}}
          and set(operator_trips(out)) == {"a", "b"}, repr(info))
    shutil.copy(fixtures / "b.zip", staged)
    info = bci.build_city_index(base, out, zips={"b": staged})
    check("a new zip that loads is used", info["rejected"] == [] and set(operator_trips(out)) == {"a", "b"}, repr(info))
    (base / "b.zip").unlink()
    staged.write_bytes(b"<html>gone</html>")
    err = raises(lambda: bci.build_city_index(base, out, zips={"b": staged}))
    check("a rejected new zip with none in place leaves the feed out (and the guard refuses)",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    shutil.copy(fixtures / "b.zip", base / "b.zip")
    staged.unlink()

    # A feed added to CITY_FEEDS (the first release with it): the previous
    # index does not have it, so neither its arrival nor a failed first
    # download trips the guard. Once in the index, losing it does.
    gtfs_zip(fixtures / "c.zip", city_feed("9"))
    bci.CITY_FEEDS = bci.CITY_FEEDS + [{"id": "c", "name": "C", "url": "https://new.example/c.zip", "file": "c.zip"}]
    bad_urls["https://new.example/c.zip"] = None
    err = raises(lambda: bci.build_city_index(base, out))
    info = bci.build_city_index(base, out)
    check("a new feed whose first download fails is skipped, not refused",
          err is None and info["skipped"] == ["c", "volan-local"] and set(operator_trips(out)) == {"a", "b"},
          repr((err, info)))
    del bad_urls["https://new.example/c.zip"]
    info = bci.build_city_index(base, out)
    check("a new feed joins the index as an addition",
          "c" not in info["skipped"] and set(operator_trips(out)) == {"a", "b", "c"}, repr(info))
    (base / "c.zip").write_bytes(b"<html>gone</html>")
    err = raises(lambda: bci.build_city_index(base, out))
    check("once in the index, the new feed is guarded like the others",
          isinstance(err, IndexGuardError) and "c missing" in str(err), repr(err))
    (base / "c.zip").unlink()
    bci.CITY_FEEDS = bci.CITY_FEEDS[:2]

    # The http:// publishers are the only ones allowed to fall back to http.
    seen_kw: list[dict] = []

    def recording_download(url: str, dest: Path, **kw) -> dict:
        seen_kw.append(kw)
        shutil.copy(fixtures / "a.zip", dest)
        return {"size": dest.stat().st_size}

    bci.download_feed = recording_download
    bci._load_feed(base, {"id": "c", "name": "C", "url": "http://c.example/c.zip", "file": "c.zip", "insecure": True})
    bci._load_feed(base, {"id": "d", "name": "D", "url": "https://d.example/d.zip", "file": "d.zip"})
    check("insecure feed entry reaches download_feed",
          [kw.get("allow_insecure") for kw in seen_kw] == [True, False], repr(seen_kw))
bci.CITY_FEEDS = real_feeds

# A new zip that loads but that the guard would refuse (its calendar already
# ended, most of its trips gone) is rejected for the zip in place, which
# passes; the other feeds' updates go through. HUNGARIAN_TRANSPORT_ALLOW_MISSING
# naming the feed lets it replace the zip in place: the reduction is meant.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    bci.CITY_FEEDS = [
        {"id": "a", "name": "A", "url": "https://a.example/a.zip", "file": "a.zip"},
        {"id": "b", "name": "B", "url": "https://b.example/b.zip", "file": "b.zip"},
    ]
    today = "20261022"
    gtfs_zip(base / "a.zip", city_feed(trips=60))
    gtfs_zip(base / "b.zip", city_feed("7", trips=60))
    out = base / "city-index.json.gz"
    bci.build_city_index(base, out, today=today)
    staged_a, staged_b = base / "a.zip.tmp", base / "b.zip.tmp"
    gtfs_zip(staged_b, city_feed("7", trips=70))
    for label, bad in (("whose calendar already ended", city_feed(trips=60, end="20260930")),
                       ("with most of its trips gone", city_feed(trips=10))):
        gtfs_zip(staged_a, bad)
        err, info = None, {}
        try:
            info = bci.build_city_index(base, out, today=today, zips={"a": staged_a, "b": staged_b})
        except Exception as e:
            err = e
        check(f"a new zip {label} is rejected, the zip in place is used and the other feed updates",
              err is None and info["rejected"] == ["a"] and info["skipped"] == ["volan-local"]
              and operator_trips(out) == {"a": 60, "b": 70}, repr((err, info)))
        # The reason goes with it, and the last day of the zip kept: once
        # that one ends, the updater offers the new zip to the guard again.
        check(f"a new zip {label} is rejected for its content, until the zip in place ends",
              set(info.get("refused") or {}) == {"a"} and info["refused"]["a"]["until"] == FAR_END
              and ("calendar ended" in info["refused"]["a"]["why"] or "10 trips vs 60" in info["refused"]["a"]["why"]),
              repr(info.get("refused")))
    first = index_digest.digest(out)
    first_bytes = out.read_bytes()
    bci.build_city_index(base, out, today=today, zips={"a": staged_a, "b": staged_b})
    check("the rebuild with a rejected zip is deterministic",
          index_digest.digest(out) == first and out.read_bytes() == first_bytes)

    # _previous() reads the whole previous index (about a second on the
    # release one): once per build, for the per-feed and the index guard.
    reads: list[str] = []
    real_previous = bci._previous

    def counted_previous(*args, **kwargs):
        reads.append("previous")
        return real_previous(*args, **kwargs)

    bci._previous = counted_previous
    try:
        bci.build_city_index(base, out, today=today, zips={"a": staged_a, "b": staged_b})
    finally:
        bci._previous = real_previous
    check("a build reads the previous index once", reads == ["previous"], repr(reads))

    os.environ[bci.ALLOW_MISSING_ENV] = "b"
    info = bci.build_city_index(base, out, today=today, zips={"a": staged_a, "b": staged_b})
    check("HUNGARIAN_TRANSPORT_ALLOW_MISSING naming another feed does not let the zip in",
          info["rejected"] == ["a"] and operator_trips(out) == {"a": 60, "b": 70}, repr(info))
    for allow in ("a", "all"):
        os.environ[bci.ALLOW_MISSING_ENV] = allow
        bci.build_city_index(base, out, today=today)
        err, info = None, {}
        try:
            info = bci.build_city_index(base, out, today=today, zips={"a": staged_a, "b": staged_b})
        except Exception as e:
            err = e
        check(f"HUNGARIAN_TRANSPORT_ALLOW_MISSING={allow} lets an intended reduction replace the zip in place",
              err is None and info["rejected"] == [] and info["refused"] == {}
              and operator_trips(out) == {"a": 10, "b": 70}, repr((err, info)))
        os.environ.pop(bci.ALLOW_MISSING_ENV, None)
        info = bci.build_city_index(base, out, today=today)
        check(f"(ALLOW_MISSING={allow}) the zip in place is back for the next check",
              operator_trips(out) == {"a": 60, "b": 60}, repr(operator_trips(out)))

    gtfs_zip(staged_a, city_feed(trips=58))
    info = bci.build_city_index(base, out, today=today, zips={"a": staged_a})
    check("a new zip the guard passes is used", info["rejected"] == [] and operator_trips(out)["a"] == 58, repr(info))

    # The zip in place fails the guard as well (it ended too): the newer zip
    # stays and the guard refuses, as before.
    gtfs_zip(base / "a.zip", city_feed(trips=60, end="20261001"))
    gtfs_zip(staged_a, city_feed(trips=10))
    err = raises(lambda: bci.build_city_index(base, out, today=today, zips={"a": staged_a}))
    check("when the zip in place fails too, the new zip is not rejected and the guard decides",
          isinstance(err, IndexGuardError) and "a 10 trips vs 58" in str(err), repr(err))
bci.CITY_FEEDS = real_feeds

# A smaller new timetable rejected while the one in place still runs is
# taken once that one ended: its rejection names that day.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    bci.CITY_FEEDS = [
        {"id": "a", "name": "A", "url": "https://a.example/a.zip", "file": "a.zip"},
        {"id": "b", "name": "B", "url": "https://b.example/b.zip", "file": "b.zip"},
    ]
    gtfs_zip(base / "a.zip", city_feed(trips=60, end="20261031"))
    gtfs_zip(base / "b.zip", city_feed("7", trips=60))
    out = base / "city-index.json.gz"
    bci.build_city_index(base, out, today="20261022")
    staged_a = gtfs_zip(base / "a.zip.tmp", city_feed(trips=20))
    info = bci.build_city_index(base, out, today="20261022", zips={"a": staged_a})
    check("a smaller timetable is rejected while the one in place runs, until its last day",
          info["refused"].get("a", {}).get("until") == "20261031" and operator_trips(out) == {"a": 60, "b": 60},
          repr(info))
    info = bci.build_city_index(base, out, today="20261101", zips={"a": staged_a})
    check("the day after, the same zip is taken", info["rejected"] == [] and operator_trips(out) == {"a": 20, "b": 60},
          repr(info))
bci.CITY_FEEDS = real_feeds

# ---- 1b. a feed whose calendar already ended is not an index ----------------

check("calendar_end takes the latest end_date", calendar_end(part("x", 1)) == FAR_END)
late = part("x", 1)
late["c"] = [["0000000", "20200101", "20991231"], ["1111100", "20260101", "20260630"]]
late["a"] = [[], ["20260705", "20260820"]]
check("calendar_end ignores the all-zero default row and counts added dates", calendar_end(late) == "20260820")
none = part("x", 1)
none["c"] = [["0000000", "20200101", "20991231"]]
check("a feed without a calendar has no end", calendar_end(none) == "")
check("stale_parts names the ended operators",
      stale_parts([part("fresh", 1), late], today="20260901") == [("x", "20260820")])
check("stale_parts on the last service day is still fresh", stale_parts([late], today="20260820") == [])

with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    err = raises(lambda: write_index([part("miskolc", 100), late], out, with_operators=True, today="20270101"))
    check("write_index refuses a part whose calendar ended",
          isinstance(err, IndexGuardError) and "calendar ended for x (2026-08-20)" in str(err) and not out.exists(),
          repr(err))
    write_index([part("miskolc", 100), none], out, with_operators=True, today="20270101")
    check("write_index accepts a part without a calendar", out.exists())

    stale_zip = gtfs_zip(Path(tmp) / "volan.zip", city_feed("1001", trips=3, end="20250131"))
    vout = Path(tmp) / "volan-index.json.gz"
    err = raises(lambda: build_index(stale_zip, vout, min_regional=0, min_trips=3))
    check("Volán index from an ended calendar is refused",
          isinstance(err, IndexGuardError) and "calendar ended" in str(err) and not vout.exists(), repr(err))

    base = Path(tmp) / "city"
    fixtures = base / "fixtures"
    fixtures.mkdir(parents=True)
    gtfs_zip(fixtures / "a.zip", city_feed())
    gtfs_zip(fixtures / "b.zip", city_feed("7", end="20250131"))
    bci.CITY_FEEDS = [
        {"id": "a", "name": "A", "url": "https://a.example/a.zip", "file": "a.zip"},
        {"id": "b", "name": "B", "url": "https://b.example/b.zip", "file": "b.zip"},
    ]

    def copy_download(url: str, dest: Path, **_kw) -> dict:
        shutil.copy(fixtures / Path(url).name, dest)
        return {"size": dest.stat().st_size}

    bci.download_feed = copy_download
    cout = base / "city-index.json.gz"
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr):
        info = bci.build_city_index(base, cout, today="20260301")
    check("city feed with an ended calendar is skipped with a warning",
          "b" in info["skipped"] and set(operator_trips(cout)) == {"a"} and "calendar of b ended 2025-01-31" in stderr.getvalue(),
          f"{info} {stderr.getvalue()!r}")
    write_index([part("a", 5), part("b", 5)], cout, with_operators=True, today="20260301")
    before = cout.read_bytes()
    err = raises(lambda: bci.build_city_index(base, cout, today="20260301"))
    check("an ended feed the previous index still runs is refused, and the message says why",
          isinstance(err, IndexGuardError) and "b calendar ended 2025-01-31" in str(err)
          and f"runs until {FAR_END_ISO}" in str(err) and cout.read_bytes() == before, repr(err))
    os.environ[bci.ALLOW_MISSING_ENV] = "b"
    info = bci.build_city_index(base, cout, today="20260301")
    check("allowed, the ended feed is dropped and the rest is written",
          "b" in info["skipped"] and set(operator_trips(cout)) == {"a"}, repr(info))
    os.environ.pop(bci.ALLOW_MISSING_ENV, None)

    # Bahart after its last sailing: the zip and the previous index both
    # ended. Nothing that still runs is lost, so the other feeds go ahead.
    write_index([part("a", 5), part("b", 5, end="20250131")], cout, with_operators=True, today="20250101")
    check("operator_stats reads the last service day per operator",
          operator_stats(cout) == {"a": (5, FAR_END), "b": (5, "20250131")}, repr(operator_stats(cout)))
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr):
        info = bci.build_city_index(base, cout, today="20260301")
    check("a feed whose calendar ended in the previous index too leaves without blocking the rebuild",
          set(operator_trips(cout)) == {"a"} and info["expired"] == {"b": "20250131"} and "b" in info["skipped"]
          and "calendar ended 2025-01-31 in the previous index" in stderr.getvalue(),
          f"{info} {stderr.getvalue()!r}")
    check("the next rebuild without the ended feed passes", raises(
        lambda: bci.build_city_index(base, cout, today="20260301")) is None)

    # The same zip downloaded anew (a failed download, not an ended calendar)
    # is not an expired feed.
    write_index([part("a", 5), part("b", 5, end="20250131")], cout, with_operators=True, today="20250101")
    (base / "b.zip").write_bytes(b"<html>gone</html>")
    with contextlib.redirect_stderr(io.StringIO()):
        info = bci.build_city_index(base, cout, today="20260301")
    check("a broken feed whose previous calendar ended is skipped, not expired",
          info["expired"] == {} and "b" in info["skipped"], repr(info))
bci.CITY_FEEDS = real_feeds

# Volán local agencies whose calendar ended in the previous index do not
# count towards the share of trips the rebuild must keep.
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    write_index([part("volan-szeged", 60), part("volan-siofok", 200, end="20260930")], out, with_operators=True,
                today="20260901")
    check("ended Volán local agencies are not lost trips",
          raises(lambda: bci.guard_feeds(out, [part("volan-szeged", 60)], set(), today="20261019")) is None)
    err = raises(lambda: bci.guard_feeds(out, [part("volan-szeged", 60)], set(), today="20260915"))
    check("running Volán local agencies still are",
          isinstance(err, IndexGuardError) and "volan-local 60 trips vs 260" in str(err), repr(err))

# Year end: several big feeds' calendars end on 31 December together. The
# feeds still running are far fewer than the previous index's trips, but
# guard_feeds compares feed by feed, so write_index must not refuse on the
# total (it counted the ended trips and ignored ALLOW_MISSING).
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    fixtures = base / "fixtures"
    fixtures.mkdir()
    gtfs_zip(fixtures / "miskolc.zip", city_feed(trips=49))
    gtfs_zip(fixtures / "szeged.zip", city_feed("7", trips=3, end="20261231"))
    gtfs_zip(fixtures / "pecs.zip", city_feed("9", trips=3, end="20261231"))
    bci.CITY_FEEDS = [
        {"id": fid, "name": fid, "url": f"https://{fid}.example/{fid}.zip", "file": f"{fid}.zip"}
        for fid in ("miskolc", "szeged", "pecs")
    ]

    def year_end_download(url: str, dest: Path, **_kw) -> dict:
        shutil.copy(fixtures / Path(url).name, dest)
        return {"size": dest.stat().st_size}

    bci.download_feed = year_end_download
    cout = base / "city-index.json.gz"
    write_index([part("miskolc", 49), part("szeged", 100, end="20261231"), part("pecs", 107, end="20261231")],
                cout, with_operators=True, today="20261201")
    with contextlib.redirect_stderr(io.StringIO()):
        err = raises(lambda: bci.build_city_index(base, cout, today="20270102"))
    check("feeds whose calendars ended together at year end leave without freezing the city index",
          err is None and operator_trips(cout) == {"miskolc": 49}, repr(err))

    # A running feed lost on purpose (ALLOW_MISSING=all) is not refused on
    # the total either.
    write_index([part("miskolc", 49), part("szeged", 200)], cout, with_operators=True, today="20261201")
    (base / "szeged.zip").write_bytes(b"<html>moved</html>")
    os.environ[bci.ALLOW_MISSING_ENV] = "all"
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            err = raises(lambda: bci.build_city_index(base, cout, today="20261202"))
    finally:
        os.environ.pop(bci.ALLOW_MISSING_ENV, None)
    check("ALLOW_MISSING=all accepts a city index with far fewer trips in all",
          err is None and set(operator_trips(cout) or {}) == {"miskolc", "pecs"}, repr(err))
    write_index([part("miskolc", 49), part("szeged", 200)], cout, with_operators=True, today="20261201")
    with contextlib.redirect_stderr(io.StringIO()):
        err = raises(lambda: bci.build_city_index(base, cout, today="20261202"))
    check("without it the lost running feed is still refused, by name",
          isinstance(err, IndexGuardError) and "szeged missing (had 200 trips)" in str(err), repr(err))
bci.CITY_FEEDS = real_feeds

# The weekly refresh downloads every city feed afresh: one publisher's
# outage (runs 41458793021, 42780225844) must not stop the release. With the
# previous release's index to carry from (CARRY_ENV, .baseline in
# release.yml), a feed that fails to download keeps its part from there.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / "work"
    prev_dir = Path(tmp) / "baseline"
    base.mkdir()
    prev_dir.mkdir()
    feeds = {fid: city_feed(route, trips=60) for fid, route in (("a", "1"), ("b", "2"), ("c", "3"), ("d", "4"))}
    # b draws its lines from shapes.txt: they must come along.
    feeds["b"]["trips.txt"] = "route_id,service_id,trip_id,shape_id\n" + "".join(
        f"R1,S1,T{i},SH1\n" for i in range(60))
    feeds["b"]["shapes.txt"] = ("shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                                "SH1,47.5,19.0,1\nSH1,47.55,19.05,2\nSH1,47.6,19.1,3\n")
    bci.CITY_FEEDS = [{"id": f, "name": f.upper(), "url": f"https://{f}.example/{f}.zip", "file": f"{f}.zip"}
                      for f in feeds]
    down: set[str] = set()

    def flaky_download(url: str, dest: Path, **_kw) -> dict:
        fid = Path(url).stem
        if fid in down:
            raise OSError(f"HTTP Error 503 from {url}?apikey=SECRET-KEY")
        gtfs_zip(dest, feeds[fid])
        return {"size": dest.stat().st_size}

    bci.download_feed = flaky_download
    out = base / "city-index.json.gz"

    def release_build(**kw) -> dict:
        """As the release builds it: every feed downloaded afresh."""
        for f in feeds:
            (base / f"{f}.zip").unlink(missing_ok=True)
        with contextlib.redirect_stderr(io.StringIO()):
            return bci.build_city_index(base, out, today="20261115", **kw)

    release_build()
    shutil.copy(out, prev_dir / out.name)
    for d in base.glob("city-shapes-*"):
        shutil.copytree(d, prev_dir / d.name)
    carry = prev_dir / out.name
    previous_bytes = out.read_bytes()
    prev_idx = json.loads(gzip.decompress(previous_bytes))
    b_trips = [t for t in prev_idx["t"] if prev_idx["o"][prev_idx["s"][t[2][0]][3]][0] == "b"]
    check("the carry fixture: b's trips have a shape", bool(b_trips) and all(t[5] >= 0 for t in b_trips),
          repr(b_trips[:1]))

    # b's new zip loads, but ended already or lost most of its trips: the
    # other cities' new timetables go in, b keeps the one it has.
    good_b, good_c = feeds["b"], feeds["c"]
    feeds["c"] = city_feed("3", trips=70)
    for label, bad_b in (("ended", city_feed("2", trips=60, end="20261031")), ("lost most", city_feed("2", trips=20))):
        feeds["b"] = bad_b
        err = raises(release_build)
        check(f"a city zip that {label}, without a previous index to carry from: the guard refuses the rebuild",
              isinstance(err, IndexGuardError) and "b " in str(err), repr(err))
        buf = io.StringIO()
        actions = os.environ.get("GITHUB_ACTIONS")
        os.environ["GITHUB_ACTIONS"] = "true"
        try:
            with contextlib.redirect_stdout(buf):
                info = release_build(carry=carry)
        finally:
            os.environ.pop("GITHUB_ACTIONS")
            if actions is not None:
                os.environ["GITHUB_ACTIONS"] = actions
        check(f"a city zip that {label}: its previous timetable stays, the others' new ones go in",
              operator_trips(out) == {"a": 60, "b": 60, "c": 70, "d": 60} and set(info["carried"]) == {"b"}
              and "b" not in {*info["skipped"], *info["expired"]}
              and buf.getvalue().count("::warning title=City feed carried over::") == 1, repr((info, buf.getvalue())))
        os.environ[bci.ALLOW_MISSING_ENV] = "b"
        try:
            info = release_build(carry=carry)
        finally:
            os.environ.pop(bci.ALLOW_MISSING_ENV, None)
        check(f"a city zip that {label} and that HUNGARIAN_TRANSPORT_ALLOW_MISSING names is taken as it is",
              operator_trips(out).get("b", 0) == (20 if label == "lost most" else 0) and info["carried"] == {},
              repr((operator_trips(out), info)))
        shutil.copy(carry, out)
    # Many at once are a bug here, not the publishers' mistake.
    feeds["b"] = city_feed("2", trips=20)
    real_max, bci.MAX_CARRIED = bci.MAX_CARRIED, 1
    good_a, feeds["a"] = feeds["a"], city_feed("1", trips=20)
    try:
        err = raises(lambda: release_build(carry=carry))
        check("more cut city zips than MAX_CARRIED: none is carried, the guard refuses the rebuild",
              isinstance(err, IndexGuardError) and out.read_bytes() == previous_bytes, repr(err))
    finally:
        bci.MAX_CARRIED = real_max
    feeds.update(a=good_a, b=good_b, c=good_c)

    down |= {"b"}
    err = raises(release_build)
    check("without a previous index to carry from, a failed city download still refuses the rebuild",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    for failing in ({"b"}, {"b", "c"}, {"a", "d"}):
        down.clear()
        down |= failing
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            info = release_build(carry=carry)
        check(f"{', '.join(sorted(failing))} failed to download: carried from the previous release, in place"
              " (the rebuild is the previous index byte for byte, shapes included)",
              set(info["carried"]) == failing and not failing & set(info["skipped"])
              and out.read_bytes() == previous_bytes
              and buf.getvalue().count("::warning title=City feed carried over::") == len(failing),
              repr((info, buf.getvalue())))
    why = info["carried"]["a"]
    check("the carried feed's reason names the error, not the keyed URL",
          "503" in why and "a.example" in why and "SECRET" not in why and "apikey" not in why, why)
    for label, err_, want, gone in (
        ("its message, not only its type", ValueError("blocked url host"), "x: ValueError: blocked url host", ""),
        ("a URL's host only", OSError("fetch https://u:pw@nap.example/k/abc/f.zip?token=t failed"),
         "x: OSError: fetch https://nap.example/… failed", "pw"),
        ("no secret-named value", ValueError('apikey=k1 and "token": "t1", Bearer b1'),
         'x: ValueError: apikey=… and "token": "…", Bearer …', "k1"),
        ("one line, cut", ValueError("a\nb " + "z" * 2000), None, "\n"),
    ):
        msg = gc.feed_error("x", err_)
        check(f"feed_error: {label}", (msg == want if want else len(msg) < gc.ERR_MAX + 40)
              and (not gone or gone not in msg), msg)

    down.clear()
    down |= {"a", "b", "c", "d"}
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        err = raises(lambda: release_build(carry=carry))
    check(f"every feed failed (more than MAX_CARRIED, {bci.MAX_CARRIED}): none is carried, nothing is built",
          err is not None and "no city GTFS parts" in str(err)
          and "::warning title=City feeds not carried over::" in buf.getvalue(), repr((err, buf.getvalue())))
    real_max, bci.MAX_CARRIED = bci.MAX_CARRIED, 1
    down.clear()
    down |= {"b", "c"}
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            err = raises(lambda: release_build(carry=carry))
    finally:
        bci.MAX_CARRIED = real_max
    seen: dict = {}
    check("more failed hosts than MAX_CARRIED: none is carried, the guard refuses them by name",
          isinstance(err, IndexGuardError) and "b missing" in str(err) and "c missing" in str(err)
          and "City feed carried over" not in buf.getvalue(), repr((err, buf.getvalue())))

    # What counts are hosts, and feeds that have something to carry: eight
    # feeds are on gtfs.menetbrand.com, and Bahart's zip has no trips all
    # winter while the index in place has none of it either.
    real_max, bci.MAX_CARRIED = bci.MAX_CARRIED, 1
    was_feeds = bci.CITY_FEEDS
    bci.CITY_FEEDS = [dict(f, url=f"https://proxy.example/{f['id']}.zip") if f["id"] in ("b", "c") else f
                      for f in was_feeds]
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            err = raises(lambda: seen.update(release_build(carry=carry)))
        check("more failed feeds than MAX_CARRIED, but of one host: each is carried",
              err is None and set(seen.get("carried") or {}) == {"b", "c"} and out.read_bytes() == previous_bytes,
              repr((err, seen)))
        bci.CITY_FEEDS = [*was_feeds, {"id": "off", "name": "OFF", "url": "https://off.example/off.zip",
                                       "file": "off.zip"}]
        down.clear()
        down |= {"b", "off"}
        seen.clear()
        with contextlib.redirect_stdout(io.StringIO()):
            err = raises(lambda: seen.update(release_build(carry=carry)))
        check("a failed feed with nothing to carry (out of season) does not count towards MAX_CARRIED",
              err is None and set(seen.get("carried") or {}) == {"b"} and seen["skipped"] == ["off", "volan-local"],
              repr((err, seen)))
    finally:
        bci.MAX_CARRIED = real_max
        bci.CITY_FEEDS = was_feeds

    down.clear()
    down |= {"b"}
    os.environ[bci.ALLOW_MISSING_ENV] = "b"
    try:
        info = release_build(carry=carry)
    finally:
        os.environ.pop(bci.ALLOW_MISSING_ENV, None)
    check("a failed feed that HUNGARIAN_TRANSPORT_ALLOW_MISSING names leaves, it is not carried",
          info["carried"] == {} and "b" in info["skipped"] and "b" not in operator_trips(out), repr(info))
    shutil.copy(carry, out)

    # A zip that downloads and loads but has no trips at all: menetbrand put
    # up Debrecen's zip with every file 0 bytes on 2 December 2026, and the
    # release failed on "debrecen missing". It is carried like a failed one.
    was_down = set(down)
    down.clear()
    real_feed_b = feeds["b"]
    feeds["b"] = {name: "" for name in ("agency.txt", "calendar.txt", "calendar_dates.txt", "routes.txt",
                                        "shapes.txt", "stops.txt", "stop_times.txt", "trips.txt")}
    feeds["b"]["feed_info.txt"] = ("feed_publisher_name,feed_start_date,feed_end_date,feed_version\n"
                                   "B,20270101,20270210,20270101-1\n")
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            info = release_build(carry=carry)
    finally:
        feeds["b"] = real_feed_b
    check("a feed whose zip has no trips (every file empty) is carried from the previous release, in place",
          set(info["carried"]) == {"b"} and "no trips" in info["carried"]["b"]
          and out.read_bytes() == previous_bytes
          and buf.getvalue().count("::warning title=City feed carried over::") == 1,
          repr((info, buf.getvalue())))
    feeds["b"] = {name: "" for name in ("agency.txt", "routes.txt", "stops.txt", "stop_times.txt", "trips.txt")}
    try:
        err = raises(release_build)
    finally:
        feeds["b"] = real_feed_b
    check("without a previous index to carry from, a feed with no trips still refuses the rebuild",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    shutil.copy(carry, out)
    down |= was_down

    # A previous index without b has nothing to carry: the guard decides
    # against the index in place, as without a carry.
    no_b = Path(tmp) / "no-b"
    no_b.mkdir()
    parts = gc.index_parts(carry, {"a", "c", "d"})
    write_index(parts or [], no_b / out.name, with_operators=True, today="20261115", guard_total=False)
    err = raises(lambda: release_build(carry=no_b / out.name))
    check("a failed feed the previous release lacks is not carried, and the guard refuses it",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    # Nor a previous release whose shapes folder is gone: its lines would go.
    no_shapes = Path(tmp) / "no-shapes"
    no_shapes.mkdir()
    shutil.copy(carry, no_shapes / out.name)
    check("index_parts refuses an index whose shapes folder is missing",
          gc.index_parts(no_shapes / out.name, {"b"}) is None and gc.index_parts(no_shapes / out.name, {"a"}) == [
              p for p in gc.index_parts(carry, {"a"}) or []])
    err = raises(lambda: release_build(carry=no_shapes / out.name))
    check("a failed feed whose previous shapes cannot be read is not carried, and the guard refuses it",
          isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))

    # HUNGARIAN_TRANSPORT_HTTPS_ONLY=1 (which neither workflow sets: the
    # weekly Pages build leaves it unset on purpose, as a release does, so
    # that Miskolc, whose https certificate names another host, keeps coming
    # over plain http): a feed that only works over http then fails as any
    # failed download, and keeps its part in place; unset, it comes over
    # http.
    down.clear()
    bci.CITY_FEEDS = [dict(f, url="http://b.example/b.zip", insecure=True) if f["id"] == "b" else f
                      for f in bci.CITY_FEEDS]
    asked: list[str] = []
    real_zip = gc.download_zip

    def tls_broken(url: str, dest: Path, **_kw) -> dict:
        asked.append(url)
        if url.startswith("https://b."):
            raise OSError("certificate names another host")
        gtfs_zip(dest, feeds[Path(url).stem])
        return {"size": dest.stat().st_size}

    gc.download_zip = tls_broken
    bci.download_feed = gc.download_feed
    try:
        info = release_build(carry=carry)
        check("without HUNGARIAN_TRANSPORT_HTTPS_ONLY an http-only feed comes over http (release builds)",
              info["carried"] == {} and "http://b.example/b.zip" in asked and "b" in operator_trips(out), repr(info))
        asked.clear()
        os.environ[gc.HTTPS_ONLY_ENV] = "1"
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            info = release_build(carry=carry)
        check("with HUNGARIAN_TRANSPORT_HTTPS_ONLY=1 an http-only feed is never asked over http: it keeps its"
              " part of the index in place, as any failed feed, with the reason",
              set(info["carried"]) == {"b"} and gc.HTTPS_ONLY_ENV in info["carried"]["b"]
              and "http://b.example/b.zip" not in asked and "https://b.example/b.zip" in asked
              and out.read_bytes() == previous_bytes and "::warning title=City feed carried over::" in buf.getvalue(),
              repr((info, asked)))
        err = raises(release_build)
        check("with HUNGARIAN_TRANSPORT_HTTPS_ONLY=1 and nothing to carry, the guard refuses the lost feed",
              isinstance(err, IndexGuardError) and "b missing" in str(err), repr(err))
    finally:
        os.environ.pop(gc.HTTPS_ONLY_ENV, None)
        gc.download_zip = real_zip
        bci.download_feed = flaky_download
    bci.CITY_FEEDS = [dict(f, url="https://b.example/b.zip", insecure=False) if f["id"] == "b" else f
                      for f in bci.CITY_FEEDS]

    # A feed_version dated more than MAX_FEED_AHEAD_DAYS after the build (a
    # publisher writing feed_end_date as the version) would outrank every
    # correct feed after it in installs: the zip does not load, and the
    # feed keeps its part in place.
    real_c = feeds["c"]
    for version, carried_want in (("20281231", {"c"}), ("20271220", set())):
        feeds["c"] = {**real_c, "feed_info.txt": f"feed_publisher_name,feed_version\nC,{version}\n"}
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            info = release_build(carry=carry)
        why = info["carried"].get("c", "")
        check(f"a feed_version {version} against a build on 2026-11-15 (limit {bci.MAX_FEED_AHEAD_DAYS} days): "
              + ("refused, the part in place kept, the reason named" if carried_want else "taken"),
              set(info["carried"]) == carried_want
              and (("more than 400 days after 2026-11-15" in why and out.read_bytes() == previous_bytes)
                   if carried_want else "c" in operator_trips(out)), repr((info, buf.getvalue()[-300:])))
    feeds["c"] = {**real_c, "feed_info.txt": "feed_publisher_name,feed_version\nC,20281231\n"}
    err = raises(release_build)
    check("a far-future feed with nothing to carry: the guard refuses the lost feed",
          isinstance(err, IndexGuardError) and "c missing" in str(err), repr(err))
    feeds["c"] = real_c
    check("feed_too_far reads the date as the integration does, and only a date",
          bci.feed_too_far("01716.20281231", "20261115") and not bci.feed_too_far("1.3", "20261115")
          and not bci.feed_too_far("20271220", "20261115") and not bci.feed_too_far("", "20261115"))
bci.CITY_FEEDS = real_feeds

# The Volán index keeps its overall guard: one feed, so the total is the feed.
with tempfile.TemporaryDirectory() as tmp:
    vout = Path(tmp) / "volan-index.json.gz"
    write_index([part("volan", 100)], vout, with_operators=False)
    err = raises(lambda: write_index([part("volan", 40)], vout, with_operators=False))
    check("an index losing most of its trips is still refused by default",
          isinstance(err, IndexGuardError) and "40 running trips vs previous 100" in str(err), repr(err))


def seasonal(op_id: str, summer: int, autumn: int) -> dict:
    """A feed with a summer service (ended 2026-08-31) and an autumn one."""
    p = part(op_id, 0)
    p["c"] = [["1111111", "20260615", "20260831"], ["1111111", "20260901", "20261212"]]
    p["a"], p["r"] = [[], []], [[], []]
    p["t"] = [[0, "1", [0, 1], [480, 490], 3, -1]] * summer + [[1, "1", [0, 1], [480, 490], 3, -1]] * autumn
    if not summer:
        p["c"], p["a"], p["r"] = p["c"][1:], [[]], [[]]
        p["t"] = [[0, "1", [0, 1], [480, 490], 3, -1]] * autumn
    return p


# A feed whose summer service ended: its summer trips are not lost by a
# rebuild that has every trip still running, per feed (city) and in total
# (Volán); losing most of the running ones is still refused.
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    write_index([seasonal("szeged", 300, 200)], out, with_operators=True, today="20260820", guard_total=False)
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 200)], set(), today="20261021"))
    check("city guard counts only trips whose own service still runs", err is None, repr(err))
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 90)], set(), today="20261021"))
    check("losing most of the running trips is still refused",
          isinstance(err, IndexGuardError) and "szeged 90 trips vs 200" in str(err), repr(err))
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 300, 90)], set(), today="20261021"))
    check("ended trips in the new feed do not make up for lost running ones",
          isinstance(err, IndexGuardError) and "szeged 90 trips vs 200" in str(err), repr(err))
    vout = Path(tmp) / "volan-index.json.gz"
    write_index([seasonal("volan", 300, 200)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 200)], vout, with_operators=False, today="20261021"))
    check("Volán total counts only trips whose own service still runs", err is None, repr(err))
    write_index([seasonal("volan", 300, 200)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 90)], vout, with_operators=False, today="20261021"))
    check("Volán total still refuses losing most of the running trips",
          isinstance(err, IndexGuardError) and "90 running trips vs previous 200" in str(err), repr(err))
    # The previous index's calendar has ended (nothing runs): a truncated
    # feed must not pass because there is nothing running to compare with.
    write_index([seasonal("volan", 300, 0)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 40)], vout, with_operators=False, today="20261021"))
    check("an ended previous Volán index is compared on all its trips",
          isinstance(err, IndexGuardError) and "40 trips vs previous 300" in str(err), repr(err))
    err = raises(lambda: write_index([seasonal("volan", 0, 200)], vout, with_operators=False, today="20261021"))
    check("a full new Volán feed after an ended one is written", err is None, repr(err))
    # Only a few of the previous trips still run: a feed that really shrank
    # is refused. At least GUARD_MIN_TRIPS running: the rebuild has to keep
    # nearly all of them; fewer: all trips are the yardstick.
    write_index([seasonal("volan", 100000, 60)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 30)], vout, with_operators=False, today="20261021"))
    check("Volán: 60 of 100060 running, new 30 is refused",
          isinstance(err, IndexGuardError) and "30 running trips vs previous 60" in str(err), repr(err))
    write_index([seasonal("volan", 100000, 49)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 30)], vout, with_operators=False, today="20261021"))
    check("Volán: 49 of 100049 running, new 30 is refused on all trips",
          isinstance(err, IndexGuardError) and "30 trips vs previous 100049" in str(err), repr(err))
    vout.unlink()
    write_index([seasonal("volan", 1000, 400)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 400)], vout, with_operators=False, today="20261021"))
    check("Volán: running trips a fair share (400 of 1400) are the yardstick", err is None, repr(err))
    out = Path(tmp) / "city-index.json.gz"
    write_index([seasonal("szeged", 1960, 40)], out, with_operators=True, today="20260820", guard_total=False)
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 5)], set(), today="20261021"))
    check("city: 40 of 2000 running, new 5 is refused on all trips",
          isinstance(err, IndexGuardError) and "szeged 5 trips vs 2000" in str(err), repr(err))
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 1960, 40)], set(), today="20261021"))
    check("city: the same nearly-ended feed again is accepted", err is None, repr(err))
    # The summer service was most of the feed (900 ended, 100 running): a
    # rebuild with the 100 autumn trips is the same feed, not a lost one.
    write_index([seasonal("szeged", 900, 100)], out, with_operators=True, today="20260820", guard_total=False)
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 100)], set(), today="20261021"))
    check("city: 100 of 1000 running, new 100 is accepted", err is None, repr(err))
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 2000)], set(), today="20261021"))
    check("city: 100 of 1000 running, a new larger period is accepted", err is None, repr(err))
    err = raises(lambda: bci.guard_feeds(out, [seasonal("szeged", 0, 60)], set(), today="20261021"))
    check("city: 100 of 1000 running, new 60 is refused",
          isinstance(err, IndexGuardError) and "szeged 60 trips vs 100" in str(err), repr(err))
    vout.unlink()
    write_index([seasonal("volan", 900, 100)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 100)], vout, with_operators=False, today="20261021"))
    check("Volán: 100 of 1000 running, new 100 is accepted", err is None, repr(err))
    write_index([seasonal("volan", 900, 100)], vout, with_operators=False, today="20260820")
    err = raises(lambda: write_index([seasonal("volan", 0, 60)], vout, with_operators=False, today="20261021"))
    check("Volán: 100 of 1000 running, new 60 is refused",
          isinstance(err, IndexGuardError) and "60 running trips vs previous 100" in str(err), repr(err))
    check("guard_basis: rule table",
          [gc.guard_basis(r, t, 0.5) for r, t in ((49, 100049), (60, 100060), (100, 1000), (400, 1400), (200, 500))]
          == [(False, 0.5), (True, 0.9), (True, 0.9), (True, 0.5), (True, 0.5)])
    vout.write_bytes(gzip.compress(b"[1, 2"))
    check("a truncated previous index is no reference", gc.existing_trips(vout) is None)
    vout.write_bytes(gzip.compress(b"\xff\xfe not utf-8"))
    check("a non-UTF-8 previous index is no reference", gc.existing_trips(vout) is None)

# Szeged moved to SZKT's own zip (trams and trolleybuses only) in November
# 2026. The guard takes the smaller feed while the index in place holds the
# zip it replaced (no feed_version; Volán buses, route_type 3, and the
# tram-train, 109, besides the trams and trolleybuses), whatever the date:
# the release and the Pages build run the new code only once it is the
# latest stable release. The rebuild must still keep half of the old zip's
# trams and trolleybuses, and at least MIN_GUARDED_TRIPS trips.


def typed_part(op_id: str, types: dict[int, int], feed: str = "", end: str = FAR_END) -> dict:
    """A part with types[route_type] trips of each route type."""
    trips = [[0, str(rt), [0, 1], [480, 490], rt, -1] for rt, n in types.items() for _ in range(n)]
    return {**part(op_id, 0, end), "feed": feed, "t": trips}


OLD_SZEGED = {3: 500, 109: 50, 0: 200, 11: 250}  # 1000 trips, 450 of trams and trolleybuses
with tempfile.TemporaryDirectory() as tmp:
    szeged = next(f for f in bci.CITY_FEEDS if f["id"] == "szeged")
    check("Szeged's guard rule is the zip it replaced, not a date window",
          "shrink_ok" not in szeged and szeged.get("replaces") == {"unversioned": True, "dropped": (3, 109)},
          repr(szeged))
    old_out = Path(tmp) / "old.json.gz"
    write_index([typed_part("szeged", OLD_SZEGED), part("pecs", 1000)], old_out, with_operators=True,
                guard_total=False)
    new_out = Path(tmp) / "new.json.gz"
    write_index([typed_part("szeged", {0: 450, 800: 550}, feed="20261102-20261231"), part("pecs", 1000)],
                new_out, with_operators=True, guard_total=False)
    smaller = [typed_part("szeged", {0: 100, 800: 125}, feed="20261102-20261231"), part("pecs", 1000)]
    for day in ("20261117", "20261120", "20261216", "20270301"):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            err = raises(lambda day=day: bci.guard_feeds(old_out, smaller, set(), today=day))
        check(f"on {day} a smaller Szeged feed passes against the zip its source replaced, with a warning",
              err is None and "szeged 225 trips vs 1000: the previous index has the zip its source replaced"
              in stderr.getvalue() and "450 of those" in stderr.getvalue(), repr((err, stderr.getvalue())))
    err = raises(lambda: bci.guard_feeds(new_out, [typed_part("szeged", {0: 100, 800: 125}),
                                                   part("pecs", 1000)], set(), today="20261120"))
    check("once the index in place holds the new feed, a Szeged rebuild losing most of its trips is refused",
          isinstance(err, IndexGuardError) and "szeged 225 trips vs 1000" in str(err), repr(err))
    err = raises(lambda: bci.guard_feeds(old_out, [typed_part("szeged", {0: 1}), part("pecs", 1000)], set(),
                                         today="20261120"))
    check("against the replaced zip a new Szeged zip of one trip is still refused",
          isinstance(err, IndexGuardError) and "szeged 1 trips vs 1000 (450 of them of the route types" in str(err),
          repr(err))
    err = raises(lambda: bci.guard_feeds(old_out, [typed_part("szeged", {0: 100, 800: 100}),
                                                   part("pecs", 1000)], set(), today="20261120"))
    check("against the replaced zip a Szeged rebuild with under half of its trams and trolleybuses is refused",
          isinstance(err, IndexGuardError) and "szeged 200 trips vs 1000" in str(err), repr(err))
    tram_only = Path(tmp) / "tram-only.json.gz"
    write_index([typed_part("szeged", {0: 1000}), part("pecs", 1000)], tram_only, with_operators=True,
                guard_total=False)
    err = raises(lambda: bci.guard_feeds(tram_only, smaller, set(), today="20261120"))
    check("an index in place without the dropped route types is not the replaced zip: the shrink is refused",
          isinstance(err, IndexGuardError) and "szeged 225 trips vs 1000" in str(err), repr(err))
    bus_only = Path(tmp) / "bus-only.json.gz"
    write_index([typed_part("szeged", {3: 1000}), part("pecs", 1000)], bus_only, with_operators=True,
                guard_total=False)
    err = raises(lambda: bci.guard_feeds(bus_only, smaller, set(), today="20261120"))
    check("an index in place whose Szeged part is buses only is not the replaced zip (it had trams too)",
          isinstance(err, IndexGuardError) and "szeged 225 trips vs 1000" in str(err), repr(err))
    versioned_old = Path(tmp) / "versioned-old.json.gz"
    write_index([typed_part("szeged", OLD_SZEGED, feed="1.0"), part("pecs", 1000)], versioned_old,
                with_operators=True, guard_total=False)
    err = raises(lambda: bci.guard_feeds(versioned_old, smaller, set(), today="20261120"))
    check("an index in place whose Szeged part has a feed_version is not the replaced zip either",
          isinstance(err, IndexGuardError) and "szeged 225 trips vs 1000" in str(err), repr(err))
    marked_old = Path(tmp) / "marked-old.json.gz"
    write_index([typed_part("szeged", OLD_SZEGED, feed="+qfkzbd"), part("pecs", 1000)], marked_old,
                with_operators=True, guard_total=False)
    err = raises(lambda: bci.guard_feeds(marked_old, smaller, set(), today="20261120"))
    check("the builder's mark of a zip without a feed_version does not make it another zip",
          err is None, repr(err))
    err = raises(lambda: bci.guard_feeds(old_out, [part("pecs", 1000)], set(), today="20261120"))
    check("against the replaced zip a missing Szeged feed is still refused",
          isinstance(err, IndexGuardError) and "szeged missing (had 1000 trips)" in str(err), repr(err))
    pecs_old = Path(tmp) / "pecs-old.json.gz"
    write_index([typed_part("szeged", OLD_SZEGED), typed_part("pecs", {3: 900, 0: 100})], pecs_old,
                with_operators=True, guard_total=False)
    err = raises(lambda: bci.guard_feeds(pecs_old, [typed_part("szeged", OLD_SZEGED),
                                                    typed_part("pecs", {0: 100})], set(), today="20261120"))
    check("the rule is Szeged's alone: Pécs losing its buses is refused",
          isinstance(err, IndexGuardError) and "pecs 100 trips vs 1000" in str(err), repr(err))
    for day in ("20261120", "20261216"):
        check(f"on {day} a new Szeged zip with fewer trips is not rejected for the replaced zip in place",
              bci._feed_problem("szeged", bci._previous(old_out, day), smaller[:1], day) == "")
    check("a new Szeged zip with fewer trips is rejected for the new feed in place",
          "225 trips vs 1000" in bci._feed_problem("szeged", bci._previous(new_out, "20261216"),
                                                   smaller[:1], "20261216"))
    prev = bci._previous(old_out, "20261120")
    check("the previous index's trips per route type and feed versions are read with it",
          prev.route_types["szeged"] == {3: (500, 500), 109: (50, 50), 0: (200, 200), 11: (250, 250)}
          and prev.versions.get("szeged", "") == "" and bci._previous(new_out, "20261120").versions["szeged"]
          == "20261102-20261231", repr(prev))

    # A Szeged part carried over (its download failed) from the replaced zip
    # leaves out the Volán buses (volan-szeged has them) and the tram-train
    # (the MÁV index has it), with the stops only they used.
    mixed = {
        **part("szeged", 0),
        "s": [["szeged:1", "Tram A", "1"], ["szeged:2", "Tram B", "2"], ["szeged:3", "Bus only", "3"]],
        "g": [4625000, 2014000, 4625100, 2014100, 4625200, 2014200],
        "shapes": ["tram", "bus"],
        "t": [[0, "2", [0, 1], [480, 490], 0, 0, "T1"], [0, "70", [1, 2], [500, 510], 3, 1, "B1"],
              [0, "1", [0, 2], [520, 530], 109, -1, "R1"]],
    }
    with contextlib.redirect_stderr(io.StringIO()):
        trimmed = bci._without_replaced(mixed)
    check("a Szeged part carried from the replaced zip keeps only its trams and trolleybuses, and their stops",
          trimmed["t"] == [[0, "2", [0, 1], [480, 490], 0, 0, "T1"]]
          and trimmed["s"] == mixed["s"][:2] and trimmed["g"] == mixed["g"][:4] and trimmed["shapes"] == ["tram"],
          repr(trimmed))
    check("a Szeged part of the new feed is carried as it is",
          bci._without_replaced({**mixed, "feed": "20261102-20261231"})["t"] == mixed["t"])
    check("another feed's part is carried as it is", bci._without_replaced({**mixed, "op_id": "pecs"}) == {
        **mixed, "op_id": "pecs"})

# SZKT's zip also has MÁV's Szeged local buses (hkir_V-33367, already the
# Volán index's volan-szeged); the older szegedimenetrend.hu zip had
# Volánbusz and the MÁV-START tram-train as well. Only SZKT's routes are
# read, from either zip, and the trolleybuses keep route_type 800.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    # Without its stop id tables: these zips have none of SZKT's stops, and
    # the tables would print a "Stop id table stale" annotation for each.
    szeged = {k: v for k, v in next(f for f in bci.CITY_FEEDS if f["id"] == "szeged").items()
              if k not in ("stop_ids", "stop_aliases")}

    def szeged_zip(path: Path, agencies: str, routes: str) -> Path:
        files = city_feed()
        files["agency.txt"] = "agency_id,agency_name\n" + agencies
        files["routes.txt"] = "route_id,route_short_name,agency_id,route_type\n" + routes
        rids = [line.split(",")[0] for line in routes.strip().splitlines()]
        files["trips.txt"] = "route_id,service_id,trip_id\n" + "".join(f"{r},S1,T{r}\n" for r in rids)
        files["stop_times.txt"] = "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "".join(
            f"T{r},08:00:00,08:00:00,1,1\nT{r},08:10:00,08:10:00,2,2\n" for r in rids)
        return gtfs_zip(path, files)

    official = szeged_zip(base / "szkt.zip",
                          "SZKT,Szegedi Közlekedési Kft.\nhkir_V-33367,MÁV Személyszállítási Zrt. - Szeged\n",
                          "TRAM2,2,SZKT,0\nTROLLEY9,9,SZKT,800\nBUS70,70,hkir_V-33367,3\n")
    got = bci._load_feed(base, szeged, official)
    lines = sorted((t[1], t[4]) for p in got for t in p["t"])
    check("SZKT's zip gives its trams and trolleybuses (route_type 800), not MÁV's Szeged buses",
          [p["op_id"] for p in got] == ["szeged"] and lines == [("2", 0), ("9", 800)], repr(lines))
    older = szeged_zip(base / "old.zip", "1,Volánbusz Zrt.\n2,SZKT\n3,MÁV-START\n",
                       "1,70,1,3\n2,2,2,0\n3,9,2,11\n4,1,3,109\n")
    lines = sorted((t[1], t[4]) for p in bci._load_feed(base, szeged, older) for t in p["t"])
    check("the older zip's SZKT agency is matched by name, its buses and tram-train left out",
          lines == [("2", 0), ("9", 11)], repr(lines))
    check("a feed without agencies keeps every agency's routes",
          len(bci._load_feed(base, {"id": "x", "name": "X", "file": "x.zip"}, older)[0]["t"]) == 4)

    # GTFS lets routes.txt leave agency_id out when agency.txt has one
    # agency: those routes are that agency's, so the filter keeps them
    # instead of dropping the whole feed as "no trips".
    def one_agency(path: Path, agency: str, routes_head: str, route: str) -> Path:
        files = city_feed()
        files["agency.txt"] = agency
        files["routes.txt"] = routes_head + route
        return gtfs_zip(path, files)

    no_route_aid = one_agency(base / "one-id.zip", "agency_id,agency_name\nSZKT,Szegedi Közlekedési Kft.\n",
                              "route_id,route_short_name,route_type\n", "R1,2,0\n")
    got = bci._load_feed(base, szeged, no_route_aid)
    check("a one-agency zip whose routes have no agency_id keeps its routes for the agency filter",
          [(t[1], t[4]) for p in got for t in p["t"]] == [("2", 0)], repr(got))
    no_aid = one_agency(base / "no-id.zip", "agency_name\nSzegedi Közlekedési Kft.\n",
                        "route_id,route_short_name,route_type\n", "R1,2,0\n")
    got = bci._load_feed(base, szeged, no_aid)
    check("a one-agency zip with no agency_id at all keeps its routes when the filter names the agency",
          [(t[1], t[4]) for p in got for t in p["t"]] == [("2", 0)], repr(got))
    other = one_agency(base / "other.zip", "agency_name\nMÁV Személyszállítási Zrt. - Szeged\n",
                       "route_id,route_short_name,route_type\n", "R1,70,3\n")
    check("a one-agency zip of another agency still gives the filtered feed nothing",
          not any(p["t"] for p in bci._load_feed(base, szeged, other)))
    two = one_agency(base / "two.zip", "agency_id,agency_name\nSZKT,SZKT\nV,Volán\n",
                     "route_id,route_short_name,agency_id,route_type\n", "R1,2,,0\n")
    check("in a zip of two agencies a route without agency_id is no agency's",
          not any(p["t"] for p in bci._load_feed(base, szeged, two)))

    # SZKT cuts its stop names to 25 characters: the index shows them in
    # full, and closes a bracket the cut left open.
    named = city_feed()
    named["agency.txt"] = "agency_id,agency_name\nSZKT,Szegedi Közlekedési Kft.\n"
    named["routes.txt"] = "route_id,route_short_name,agency_id,route_type\nR1,2,SZKT,0\n"
    named["stops.txt"] = ("stop_id,stop_name\n1,Belv. tem. II.\n2,\"Londoni krt. (Bakay N. u.\"\n"
                          "3,Tabán u.(Felső Tisza-part\n4,Kecskés\n")
    named["stop_times.txt"] = ("trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                               "T0,08:00:00,08:00:00,1,1\nT0,08:05:00,08:05:00,2,2\n"
                               "T0,08:10:00,08:10:00,3,3\nT0,08:15:00,08:15:00,4,4\n")
    got = bci._load_feed(base, szeged, gtfs_zip(base / "named.zip", named))
    check("SZKT's cut stop names are shown in full, the others as they are",
          sorted(row[1] for p in got for row in p["s"]) == [
              "Belvárosi temető II. kapu", "Kecskés", "Londoni körút (Bakay Nándor utca)",
              "Tabán utca (Felső Tisza-part)"], repr([row[1] for p in got for row in p["s"]]))
    check("a city stop name cut off inside a bracket gets the bracket closed",
          bci.stop_name("Kossuth tér (Piac") == "Kossuth tér (Piac)" and bci.stop_name("Fő tér (Posta)")
          == "Fő tér (Posta)" and bci.stop_name("A (b (c") == "A (b (c))")
    check("every Szeged name in the table spells its street words out and leaves no bracket open",
          all(new != old and new.count("(") == new.count(")")
              and not re.search(r"(?<!\w)(?:u|krt|tem|vá|Gimn|vízt|Belv|Aut|áll)\.|(?<!\w)Szt ", new)
              for old, new in bci.SZEGED_STOP_NAMES.items()), repr(bci.SZEGED_STOP_NAMES))

# A feed that renumbers its stops (Szeged's SZKT zip gave every stop a new
# id) leaves cards saved with the old ids behind. scripts/stop_id_map.py
# pairs the old index's stops with the feed's once; build_city_index applies
# the resulting static tables when the feed loads (keep_stop_ids,
# stop_aliases), only for a feed that names them.

import stop_id_map as sim  # noqa: E402


def stop_part(op_id: str, stops: list[tuple], trips: list[tuple[int, list[int]]]) -> dict:
    """A part with stops (id, lat, lon in 1e-5 degrees[, name]) and trips
    (route_type, stop indexes). A stop's number is the digits of its id, as
    load_parts gives it; its name is its id in capitals unless given."""
    return {
        **part(op_id, 0),
        "s": [[s[0], s[3] if len(s) > 3 else s[0].upper(), re.sub(r"\D", "", s[0].split(":", 1)[1])]
              for s in stops],
        "g": [v for s in stops for v in (s[1], s[2])],
        "t": [[0, str(rt), ix, [480 + i for i in range(len(ix))], rt, -1] for rt, ix in trips],
    }


def paired(old_parts: list[dict], new_parts: list[dict], op: str = "szeged") -> tuple[dict, dict]:
    """stop_id_map.pair_stops of an index written from old_parts and new_parts."""
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "old.json.gz"
        write_index(old_parts, out, with_operators=True, guard_total=False)
        old = sim.index_stops(json.loads(gzip.decompress(out.read_bytes())), op)
    return sim.pair_stops(old, sim.part_stops(new_parts, op))


LAT, LON = 4625000, 2014000  # Szeged; 1e-5 degrees of latitude is 1.1 m
old_parts = [
    stop_part("szeged", [("szeged:1", LAT, LON), ("szeged:2", LAT + 500, LON), ("szeged:3", LAT + 1000, LON),
                         ("szeged:4", LAT + 1500, LON), ("szeged:5", LAT + 2000, LON),
                         ("szeged:6", LAT + 3000, LON), ("szeged:7", LAT + 3020, LON)],
              [(0, [0, 2]), (11, [1, 4]), (3, [3, 4]), (0, [5, 6])]),
    stop_part("pecs", [("pecs:9", LAT, LON + 5), ("pecs:1", LAT + 9000, LON)], [(0, [0, 1])]),
]
new_parts = [
    stop_part("szeged", [("szeged:SZ_1", LAT + 18, LON), ("szeged:SZ_9", LAT + 4, LON),
                         ("szeged:SZ_2", LAT + 527, LON), ("szeged:SZ_3", LAT + 1055, LON),
                         ("szeged:SZ_4", LAT + 1500, LON), ("szeged:5", LAT + 2000, LON),
                         ("szeged:SZ_6", LAT + 3010, LON)],
              [(0, [0, 3, 6]), (800, [1, 2, 4, 5])]),
    stop_part("pecs", [("pecs:1", LAT + 9000, LON), ("pecs:2", LAT + 9100, LON)], [(0, [0, 1])]),
]
kept, aliases = paired(old_parts, new_parts)
check("a renumbered tram stop takes the nearest new tram stop's place within 50 m, not the trolleybus"
      " stop nearer still", kept.get("SZ_1") == "1" and "SZ_9" not in kept, repr(kept))
check("a trolleybus stop of the old zip (11) pairs with the new feed's trolleybus stop (800)",
      kept.get("SZ_2") == "2", repr(kept))
check("a stop with no new stop of its mode within 50 m pairs with none",
      "3" not in kept.values() and "3" not in aliases and "SZ_3" not in kept, repr((kept, aliases)))
check("a bus-only stop does not pair with the tram or trolleybus stop at the same place",
      "4" not in kept.values() and "4" not in aliases, repr((kept, aliases)))
check("an id the feed still has pairs with nothing", "5" not in kept.values() and "5" not in aliases)
check("two old stops that became one: one takes the place (nearest, then by id), the other is its alias",
      kept.get("SZ_6") == "6" and aliases == {"7": "SZ_6"}, repr((kept, aliases)))
check("pairs and aliases stay within the operator", set(kept.values()) <= {"1", "2", "6"}, repr(kept))

# The old Volán zip had the poles of Vértó and Vértói út the other way round
# (feed v1.9.5 against the November 2026 one): by distance alone each took
# the other's id. A pair of the same name goes first; a renamed stop
# (Centrum Áruház, now Mikszáth K. utca, 15 m off) still pairs.
kept, aliases = paired(
    [stop_part("szeged", [("szeged:10", LAT, LON, "Vértó"), ("szeged:11", LAT + 36, LON, "Vértói út"),
                          ("szeged:12", LAT + 2000, LON, "Centrum Áruház")], [(3, [0, 1, 2])])],
    [stop_part("szeged", [("szeged:SZ_10", LAT + 40, LON, "Vértó"), ("szeged:SZ_11", LAT + 3, LON, "Vértói út"),
                          ("szeged:SZ_12", LAT + 2014, LON, "Mikszáth K. utca")], [(3, [0, 1, 2])])])
check("a stop of the same name pairs before a nearer one of another name",
      kept.get("SZ_10") == "10" and kept.get("SZ_11") == "11", repr(kept))
check("a renamed stop still pairs with the stop at its place", kept.get("SZ_12") == "12", repr(kept))
check("names compare without case, accents, spaces or punctuation",
      sim.fold("Anna - kút") == sim.fold("anna-kut") and sim.fold("Vértó") != sim.fold("Vértói út"))

# Aliases: at most ALIASES_PER_STOP per stop, the nearest; an operator with
# more stops gets no more of them for one stop.
ring = [(f"szeged:{20 + k}", LAT + 4 * k, LON) for k in range(7)]
kept, aliases = paired([stop_part("szeged", ring, [(0, list(range(7)))])],
                       [stop_part("szeged", [("szeged:SZ_20", LAT, LON), ("szeged:SZ_30", LAT + 9000, LON),
                                             ("szeged:SZ_31", LAT + 9900, LON)], [(0, [0, 1, 2])])])
check("one stop is the alias target of at most ALIASES_PER_STOP old ids, the nearest",
      kept == {"SZ_20": "20"} and aliases == {str(20 + k): "SZ_20" for k in range(1, 1 + sim.ALIASES_PER_STOP)},
      repr((kept, aliases)))

# An old stop with no stop of its mode within ALIAS_M (Szeged's Dózsa utca
# trolleybus stop, 57 m) is an alias of the nearest stop of its name and
# mode within NAME_ALIAS_M, while that stop has room: not one of another
# name or mode nearer, nor one beyond NAME_ALIAS_M.
kept, aliases = paired(
    [stop_part("szeged", [("szeged:40", LAT, LON, "Dózsa utca"), ("szeged:41", LAT + 5000, LON, "Agyagos utca"),
                          ("szeged:42", LAT + 9000, LON, "Tram tér"), ("szeged:43", LAT + 12000, LON, "Messze"),
                          ("szeged:44", LAT + 15000, LON, "Kiss utca")], [(11, [0, 1]), (0, [2, 3, 4])])],
    [stop_part("szeged", [("szeged:SZ_40", LAT + 90, LON, "Dózsa utca"), ("szeged:SZ_41", LAT + 52, LON, "Más"),
                          ("szeged:SZ_42", LAT + 5080, LON, "Budapesti körút"),
                          ("szeged:SZ_43", LAT + 9070, LON, "Tram tér"), ("szeged:SZ_44", LAT + 12180, LON, "Messze"),
                          ("szeged:SZ_45", LAT + 15100, LON, "Kiss utca")],
               [(800, [0, 1, 2]), (3, [3]), (0, [4, 5])])])
check("an old stop moved beyond ALIAS_M is an alias of the nearest stop of its name and mode within"
      " NAME_ALIAS_M", aliases.get("40") == "SZ_40" and aliases.get("44") == "SZ_45" and not kept, repr(aliases))
check("not of another name, another mode or beyond NAME_ALIAS_M",
      not {"41", "42", "43"} & set(aliases), repr(aliases))
# By name also without the bracketed part and with "utca" and "út" alike
# (Szeged's Vásárhelyi Pál utca tram stop, 140 m from SZKT's Vásárhelyi
# Pál út), a stop of the very name first; still of its mode (the
# trolleybus stops of Budapesti körút (József Attila sugárút) are 103-136 m
# from SZKT's tram stops of Budapesti körút) and within NAME_ALIAS_M (Agyagos
# utca, 234 m).
kept, aliases = paired(
    [stop_part("szeged", [("szeged:60", LAT, LON, "Vásárhelyi Pál utca"),
                          ("szeged:61", LAT + 5000, LON, "Budapesti körút (József Attila sugárút)"),
                          ("szeged:62", LAT + 10000, LON, "Budapesti körút (József Attila sugárút)"),
                          ("szeged:63", LAT + 15000, LON, "Agyagos utca"), ("szeged:64", LAT + 20000, LON, "Kiss utca")],
               [(0, [0, 3, 4]), (11, [1, 2])])],
    [stop_part("szeged", [("szeged:SZ_60", LAT + 127, LON, "Vásárhelyi Pál út"),
                          ("szeged:SZ_61", LAT + 5100, LON, "Budapesti körút"),
                          ("szeged:SZ_62", LAT + 10095, LON, "Budapesti körút"),
                          ("szeged:SZ_63", LAT + 15213, LON, "Agyagos út"), ("szeged:SZ_64", LAT + 20055, LON, "Kiss út"),
                          ("szeged:SZ_65", LAT + 20110, LON, "Kiss utca")],
               [(0, [0, 2, 3, 4, 5]), (800, [1])])])
check("an alias by name also matches a name without its bracketed part, and utca as út",
      aliases.get("60") == "SZ_60" and aliases.get("61") == "SZ_61" and not kept, repr((kept, aliases)))
check("an alias by name is still of the old stop's mode and within NAME_ALIAS_M, a stop of the very name first",
      "62" not in aliases and "63" not in aliases and aliases.get("64") == "SZ_65", repr(aliases))
check("names compare loosely only for the alias by name",
      sim.loose("Budapesti körút (József Attila sugárút)") == sim.loose("Budapesti körút")
      and sim.loose("Vásárhelyi Pál utca") == sim.loose("Vásárhelyi Pál út") != sim.loose("Vásárhelyi Pál")
      and sim.loose("Vértó") != sim.loose("Vértói út") and sim.fold("Rózsa utca") != sim.fold("Rózsa út"))
full = [(f"szeged:{50 + k}", LAT + 4 * k, LON, "Tele") for k in range(sim.ALIASES_PER_STOP + 1)]
kept, aliases = paired([stop_part("szeged", [*full, ("szeged:59", LAT + 100, LON, "Tele")], [(0, list(range(6)))])],
                       [stop_part("szeged", [("szeged:SZ_50", LAT, LON, "Tele")], [(0, [0])])])
check("a stop that is the alias target of ALIASES_PER_STOP old ids takes no more by name",
      kept == {"SZ_50": "50"} and len(aliases) == sim.ALIASES_PER_STOP and "59" not in aliases, repr(aliases))

# The generator: from an old index (or a release zip holding it) and the
# feed's zip to the tables in build_city_index.py, between their markers.
with tempfile.TemporaryDirectory() as tmp:
    old_out = Path(tmp) / "city-index.json.gz"
    write_index([stop_part("x", [("x:1001", 4625000, 2014000, "Alpha"), ("x:1002", 4626000, 2014000, "Beta"),
                                 ("x:1003", 4626020, 2014000, "Beta")], [(3, [0, 1, 2])])],
                old_out, with_operators=True, guard_total=False)
    release = Path(tmp) / "hungarian-transport.zip"
    with zipfile.ZipFile(release, "w") as z:
        z.write(old_out, "www/city-index.json.gz")
    feed = city_feed(trips=3)
    feed["stops.txt"] = "stop_id,stop_name,stop_lat,stop_lon\n1,Alpha,46.25005,20.14\n2,Beta,46.26008,20.14\n"
    feed_zip = gtfs_zip(Path(tmp) / "x.zip", feed)
    bci.CITY_FEEDS = [{"id": "x", "name": "X", "url": "https://x.example/x.zip", "file": "x.zip",
                       "stop_ids": {"stale": "1"}}]
    try:
        got = [sim.tables(src, feed_zip, "x")[:2] for src in (old_out, release)]
    finally:
        bci.CITY_FEEDS = real_feeds
    check("the generator pairs the feed's stops with the old index's, from the index or a release zip,"
          " each kept id with the old stop's place and modes, each alias with the old stop's place",
          got[0] == got[1] == ({"1": ("1001", 46.25, 20.14, (3,)), "2": ("1002", 46.26, 20.14, (3,))},
                               {"1003": ("2", 46.2602, 20.14)}),
          repr(got))
    text = sim.render("x", *got[0], "# x: test")
    target = Path(tmp) / "build.py"
    x_begin, x_end = sim.markers("x")
    y_begin, y_end = sim.markers("y")
    target.write_text(f"A = 1\n{x_begin}\nX_STOP_IDS = {{}}\n{x_end}\n{y_begin}\nY_STOP_IDS = {{'7': '1007'}}\n"
                      f"Y_STOP_ALIASES = {{}}\n{y_end}\nB = 2\n", encoding="utf-8")
    sim.write_tables(text, target, "x")
    sim.write_tables(text, target, "x")
    ns: dict = {}
    exec(target.read_text(encoding="utf-8"), ns)  # noqa: S102 - the file the test just wrote
    check("--write replaces the feed's own tables between its markers, again and again, and no other feed's",
          ns["X_STOP_IDS"] == {"1": ("1001", 46.25, 20.14, (3,)), "2": ("1002", 46.26, 20.14, (3,))}
          and ns["X_STOP_ALIASES"] == {"1003": ("2", 46.2602, 20.14)} and ns["Y_STOP_IDS"] == {"7": "1007"}
          and ns["A"] == 1 and ns["B"] == 2 and target.read_text(encoding="utf-8").count(x_begin) == 1,
          target.read_text(encoding="utf-8"))
    legacy = f"A = 1\n{sim.LEGACY_BEGIN}\nX_STOP_IDS = {{}}\nX_STOP_ALIASES = {{}}\n{sim.LEGACY_END}\nB = 2\n"
    target.write_text(legacy, encoding="utf-8")
    err = raises(lambda: sim.write_tables(text.replace("X_STOP", "Y_STOP"), target, "y"), SystemExit)
    check("the one block of the earlier scripts is not replaced with another feed's tables",
          err is not None and target.read_text(encoding="utf-8") == legacy, repr(err))
    sim.write_tables(text, target, "x")
    ns = {}
    exec(target.read_text(encoding="utf-8"), ns)  # noqa: S102 - the file the test just wrote
    check("the one block of the earlier scripts becomes the feed's own",
          ns["X_STOP_ALIASES"] == {"1003": ("2", 46.2602, 20.14)} and sim.LEGACY_BEGIN not in target.read_text(encoding="utf-8")
          and target.read_text(encoding="utf-8").count(x_begin) == 1 and ns["B"] == 2,
          target.read_text(encoding="utf-8"))

    # --write for a feed whose CITY_FEEDS entry names no tables of its own
    # (Pécs) is refused: its tables replacing Szeged's left CITY_FEEDS naming
    # SZEGED_STOP_IDS, and build_city_index, which every builder (Home
    # Assistant's local updater too) imports, no longer imported.
    pecs_old = Path(tmp) / "pecs-old.json.gz"
    write_index([stop_part("pecs", [("pecs:1001", 4607000, 1823000, "Alpha")], [(3, [0, 0])])],
                pecs_old, with_operators=True, guard_total=False)
    pecs_zip = gtfs_zip(Path(tmp) / "pecs.zip", city_feed(trips=3))
    copy = Path(tmp) / "build_city_index.py"
    shutil.copy(bci.__file__, copy)
    before = copy.read_bytes()
    real_file = bci.__file__
    bci.__file__ = str(copy)
    try:
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            err = raises(lambda: sim.main([str(pecs_old), str(pecs_zip), "--feed", "pecs", "--write"]),
                         SystemExit)
    finally:
        bci.__file__ = real_file
    # As an import gives it: a __name__ and a __file__ (the module puts its
    # package folder on sys.path by it).
    ns = {"__name__": "build_city_index_copy", "__file__": real_file}
    imported = raises(lambda: exec(compile(copy.read_bytes(), str(copy), "exec"), ns))  # noqa: S102
    check("--write is refused for a feed whose CITY_FEEDS entry does not name its tables, and"
          " build_city_index still imports", err is not None and "PECS_STOP_IDS" in str(err)
          and copy.read_bytes() == before and imported is None, repr((err, imported)))

# The committed Szeged tables: only Szeged has any, one to one, an alias
# neither a kept id nor more than ALIASES_PER_STOP for one stop.
szeged = next(f for f in real_feeds if f["id"] == "szeged")
ids, als = szeged.get("stop_ids") or {}, szeged.get("stop_aliases") or {}
check("only Szeged keeps old stop ids or has stop aliases",
      [f["id"] for f in real_feeds if f.get("stop_ids") or f.get("stop_aliases")] == ["szeged"])
check("Szeged's table gives 170 SZKT stops (SZ_…) their old numeric ids, one each, with the old stop's place"
      " in Szeged and its modes (trams, trolleybuses); 6 aliases, each with the old stop's place",
      len(ids) == 170 and len({v[0] for v in ids.values()}) == 170 and len(als) == 6
      and all(k.startswith("SZ_") and len(v) == 4 and v[0].isdigit() and 46.2 < v[1] < 46.35
              and 20.0 < v[2] < 20.25 and set(v[3]) & {0, 11} for k, v in ids.items())
      and all(k.isdigit() and len(v) == 3 and v[0].startswith("SZ_") and 46.2 < v[1] < 46.35
              and 20.0 < v[2] < 20.25 for k, v in als.items()), repr((len(ids), len(als))))
targets = [v[0] for v in als.values()]
check("no Szeged alias is a kept id or exceeds ALIASES_PER_STOP for its stop",
      not set(als) & {v[0] for v in ids.values()}
      and max((targets.count(v) for v in targets), default=0) <= sim.ALIASES_PER_STOP, repr(als))
check("the Dózsa utca trolleybus stop, 57 m from SZKT's, is an alias of it by name",
      als.get("2429618764", ("",))[0] == "SZ_62317", repr(als))
check("the Vásárhelyi Pál utca tram stop, 140 m from SZKT's Vásárhelyi Pál út, is an alias of it by name",
      als.get("1403707953", ("",))[0] == "SZ_62366", repr(als))


def old_card_stop(idx: dict, op: str, saved_id: str, saved_name: str) -> list | None:
    """The stop row a card of v1.10.22 (before "al", gtfs.js volanMatchStop
    at c7baff4) finds for a saved city stop: among the operator's stops the
    first whose number is the one in the saved id (names.js stopNum), else
    the first of the saved name (norm: trimmed, lower case, spaces folded)."""
    op_ix = [o[0] for o in idx["o"]].index(op)
    m = re.match(r"^(?:volan_|AREA_CS|hkir_)(\d+)", saved_id, re.I) or re.search(r"(\d{5,})", saved_id)
    num = m.group(1) if m else ""
    key = " ".join(saved_name.strip().lower().split())
    own = [row for row in idx["s"] if row[3] == op_ix]
    return (next((row for row in own if num and str(row[2]) == num), None)
            or next((row for row in own if " ".join(str(row[1]).strip().lower().split()) == key), None))


# The whole build. A feed with a table gives its stops the old ids whatever
# index is in place (none, one without the feed after a week it was missing,
# one with stale aliases of an older build); one without a table keeps the
# feed's ids, even where the index in place had others at the same place.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / "build"
    base.mkdir()
    feed = city_feed(trips=60)
    feed["stops.txt"] = ("stop_id,stop_name,stop_lat,stop_lon\n1,Alpha,46.25018,20.14\n2,Beta,46.26,20.14\n"
                         "3,Gamma,46.27,20.14\n")
    feed["stop_times.txt"] += "".join(f"T{i},10:00:00,10:00:00,3,3\n" for i in range(60))
    gtfs_zip(base / "x.zip", feed)
    gtfs_zip(base / "y.zip", feed)
    table = {"stop_ids": {"1": "1000000001", "2": "1000000002", "9": "1000000009"},
             "stop_aliases": {"1000000004": "2", "1000000005": "9"}}
    feeds = [{"id": "x", "name": "X", "url": "https://x.example/x.zip", "file": "x.zip", **table},
             {"id": "y", "name": "Y", "url": "https://y.example/y.zip", "file": "y.zip"}]
    out = base / "city-index.json.gz"

    def build(index_in_place: list[dict] | None | str, aliases: dict | None = None, *,
              only: str = "") -> tuple[dict, dict]:
        """Build with this index in place: parts (written with aliases),
        None for none, "kept" for the one there; only: the one feed built
        (the other allowed to go missing)."""
        if index_in_place != "kept":
            out.unlink(missing_ok=True)
        if isinstance(index_in_place, list):
            write_index(index_in_place, out, with_operators=True, guard_total=False, aliases=aliases)
        bci.CITY_FEEDS = [f for f in feeds if not only or f["id"] == only]
        env = os.environ.get(bci.ALLOW_MISSING_ENV)
        os.environ[bci.ALLOW_MISSING_ENV] = "x" if only else ""
        try:
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
                info = bci.build_city_index(base, out, today="20261120")
        finally:
            bci.CITY_FEEDS = real_feeds
            if env is None:
                os.environ.pop(bci.ALLOW_MISSING_ENV, None)
            else:
                os.environ[bci.ALLOW_MISSING_ENV] = env
        return info, json.loads(gzip.decompress(out.read_bytes()))

    # The index in place: y's stops under other ids at the same places (a
    # Volán-like feed whose ids changed), x's under the old ids.
    renamed_y = stop_part("y", [("y:7001", 4625018, 2014000, "Beta"), ("y:7002", 4626000, 2014000, "Alpha"),
                                ("y:7003", 4627000, 2014000, "Gamma")], [(3, [0, 1, 2])] * 60)
    old_x = stop_part("x", [("x:1000000001", 4625018, 2014000), ("x:1000000002", 4626000, 2014000),
                            ("x:1000000004", 4626010, 2014000)], [(3, [0, 1, 2])] * 60)
    info, built = build([renamed_y, old_x])
    rows = {row[0]: row for row in built["s"]}
    check("a feed without a stop id table keeps the feed's own ids, though the index in place had others"
          " at the same places", {"y:1", "y:2", "y:3"} <= set(rows) and not any(k.startswith("y:7") for k in rows)
          and all(len(rows[k]) == 4 for k in ("y:1", "y:2", "y:3")), repr(built["s"]))
    check("a stop in the table takes its old id and number, the feed's id beside it",
          rows.get("x:1000000001") == ["x:1000000001", "Alpha", "1000000001", 0, "x:1"]
          and rows.get("x:1000000002", [])[4:] == ["x:2"] and len(rows.get("x:3", [])) == 4, repr(built["s"]))
    x2 = built["s"].index(rows["x:1000000002"]) if "x:1000000002" in rows else -1
    check('the alias table becomes "al", to the stop by its feed id; one whose stop the feed lacks is left out',
          built.get("al") == [["x:1000000004", x2]] and info["aliases"] == 1 and info["kept_ids"] == 2,
          repr((built.get("al"), info)))
    check("the build's info has the table stops in the feeds and the table's size next to kept_ids, and its"
          " summary line the kept ids and aliases",
          (info.get("listed_ids"), info.get("table_ids"), info.get("dropped_aliases")) == (2, 3, 1)
          and bci.stop_id_summary(info) == "stop ids: 2 kept from the stop id tables (2 of their 3 stops in the"
          " feeds), 1 aliases (1 left out)", repr(info))
    first = out.read_bytes()
    build("kept")
    check("a rebuild on its own output is byte for byte the same", out.read_bytes() == first)
    build(None)
    check("the same index with no index in place, byte for byte", out.read_bytes() == first)
    # A week the feed was missing (allowed, or its calendar ran out before the
    # next block), then back: nothing of the old ids is lost.
    _info, gap = build("kept", only="y")
    _info, back = build("kept")
    check("after a build without the feed it comes back with its old ids, byte for byte",
          not any(row[0].startswith("x:") for row in gap["s"]) and out.read_bytes() == first, repr(back["s"]))
    out.write_bytes(first)
    in_place = gc.index_parts(out, ["x", "y"]) or []
    _info, again = build(in_place, aliases={"x:stale-1": "x:1000000001", "x:stale-2": "y:1"})
    check("an index in place with aliases of an older build carries none of them over",
          again.get("al") == [["x:1000000004", x2]] and out.read_bytes() == first, repr(again.get("al")))

    # A part carried from that index (its zip failed, CARRY_ENV) keeps the
    # ids and feed ids, and its aliases resolve.
    out.write_bytes(first)
    carried = gc.index_parts(out, ["x"]) or []
    bci.CITY_FEEDS = feeds
    try:
        carried_aliases = bci.stop_aliases(carried)
    finally:
        bci.CITY_FEEDS = real_feeds
    check("a carried feed keeps its stops' kept ids and feed ids, and its aliases",
          [row[0] for row in carried[0]["s"]] == ["x:1000000001", "x:1000000002", "x:3"]
          and [row[3] for row in carried[0]["s"][:2]] == ["x:1", "x:2"]
          and carried_aliases == {"x:1000000004": "x:1000000002"}, repr((carried, carried_aliases)))
    # kept_ids counts the stops whose id their table gives them: not those
    # of a part carried from an index built with an older table.
    carry_index = Path(tmp) / "carry" / out.name
    carry_index.parent.mkdir()
    carry_index.write_bytes(first)
    good_zip = (base / "x.zip").read_bytes()
    (base / "x.zip").write_bytes(b"not a zip")
    bci.CITY_FEEDS = [{**feeds[0], "stop_ids": {"3": "1000000003"}}, feeds[1]]
    try:
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            info = bci.build_city_index(base, out, today="20261120", carry=carry_index)
    finally:
        bci.CITY_FEEDS = real_feeds
        (base / "x.zip").write_bytes(good_zip)
    check("kept_ids counts only the stops whose id their stop id table gives them, in a carried part too",
          info.get("carried", {}).keys() == {"x"} and info["kept_ids"] == 0 and info.get("listed_ids") == 1,
          repr(info))

    # A stop whose pairing keep_stop_ids refused (the feed's stop 2 is 4 km
    # from the old stop's place: the feed reused its id) takes no alias
    # either: "al" would send the cards saved with the alias to the stop
    # that now has the id.
    far_table = {"stop_ids": {"1": ("1000000001", 46.25018, 20.14), "2": ("1000000002", 46.3, 20.14)},
                 "stop_aliases": {"1000000004": "2", "1000000006": "1"}}
    out.unlink()
    bci.CITY_FEEDS = [{**feeds[0], **far_table}, feeds[1]]
    try:
        with contextlib.redirect_stderr(io.StringIO()) as err_buf, contextlib.redirect_stdout(io.StringIO()):
            env = os.environ.pop("GITHUB_ACTIONS", None)
            try:
                info = bci.build_city_index(base, out, today="20261120")
            finally:
                if env is not None:
                    os.environ["GITHUB_ACTIONS"] = env
            far_aliases = bci.stop_aliases(gc.index_parts(out, ["x"]) or [])
    finally:
        bci.CITY_FEEDS = real_feeds
    far_built = json.loads(gzip.decompress(out.read_bytes()))
    far_rows = {row[0]: i for i, row in enumerate(far_built["s"])}
    check("an alias to a stop refused for its distance is left out of \"al\", counted in info, the warning and"
          " the summary, in a carried part too",
          far_built.get("al") == [["x:1000000006", far_rows.get("x:1000000001")]] and "x:2" in far_rows
          and info["kept_ids"] == 1 and info["aliases"] == 1 and info.get("dropped_aliases") == 1
          and "1 of its 2 stop aliases to them are left out" in err_buf.getvalue()
          and bci.stop_id_summary(info).endswith("1 aliases (1 left out)")
          and far_aliases == {"x:1000000006": "x:1000000001"},
          repr((far_built.get("al"), info, err_buf.getvalue(), far_aliases)))

    # A card of the version before "al" finds a saved stop by the number in
    # its id: every old id the index kept is the very stop.
    found = {sid: old_card_stop(built, "x", sid, "") for sid in ("x:1000000001", "x:1000000002")}
    check("an old card finds every stop that kept its id as that stop",
          all(found[sid] is not None and found[sid][0] == sid for sid in found), repr(found))

# keep_stop_ids on its own: a stop whose old id the feed has given another
# stop keeps its own (no two stops with one id); a table mostly gone from
# the feed (it renumbered again) is reported.
def keep_ids(parts: list[dict], feed: dict, *, gha: bool = False) -> tuple[int, str, str]:
    """keep_stop_ids with GITHUB_ACTIONS "true" or unset: (kept, stdout, stderr)."""
    env = os.environ.pop("GITHUB_ACTIONS", None)
    if gha:
        os.environ["GITHUB_ACTIONS"] = "true"
    try:
        with contextlib.redirect_stdout(io.StringIO()) as out_buf, contextlib.redirect_stderr(io.StringIO()) as err_buf:
            n = bci.keep_stop_ids(parts, feed)
    finally:
        os.environ.pop("GITHUB_ACTIONS", None)
        if env is not None:
            os.environ["GITHUB_ACTIONS"] = env
    return n, out_buf.getvalue(), err_buf.getvalue()


rows_part = stop_part("x", [("x:1", LAT, LON), ("x:2", LAT, LON), ("x:777", LAT, LON)], [])
n, out_text, err_text = keep_ids([rows_part], {"id": "x", "stop_ids": {"1": "777", "2": "1002"}})
check("a stop whose old id the feed gave another stop keeps its own",
      n == 1 and [r[0] for r in rows_part["s"]] == ["x:1", "x:1002", "x:777"] and out_text == err_text == "",
      repr(rows_part["s"]))
_n, out_text, err_text = keep_ids([stop_part("x", [("x:1", LAT, LON)], [])],
                                  {"id": "x", "stop_ids": {"1": "1001", "5": "1005", "6": "1006"}})
check("a table mostly no longer in the feed is reported", "2 of the 3" in err_text and "regenerate" in err_text
      and out_text == "", err_text)
# A zip from before the renumbering (the old szegedimenetrend.hu zip in
# base) has the table's old ids already: nothing is stale.
old_feed = stop_part("x", [("x:1001", LAT, LON), ("x:1002", LAT + 500, LON), ("x:1003", LAT + 900, LON)], [])
n, out_text, err_text = keep_ids([old_feed], {"id": "x", "stop_ids": {
    "SZ_1": ("1001", LAT / 1e5, LON / 1e5), "SZ_2": ("1002", (LAT + 500) / 1e5, LON / 1e5), "SZ_3": "1003"}})
check("a feed that still has the table's old ids is not reported as renumbered",
      n == 0 and out_text == err_text == "" and [r[0] for r in old_feed["s"]] == ["x:1001", "x:1002", "x:1003"],
      repr((out_text, err_text)))
# One table stop missing of four: reported with its count, and on GitHub
# Actions as an annotation.
partial = [stop_part("x", [("x:1", LAT, LON), ("x:2", LAT, LON), ("x:3", LAT, LON)], [])]
table4 = {"id": "x", "stop_ids": {"1": "1001", "2": "1002", "3": "1003", "4": "1004"}}
_n, out_text, err_text = keep_ids([dict(p, s=[list(r) for r in p["s"]]) for p in partial], table4)
check("a table stop the feed lost is reported with the count, though most of the table is there",
      err_text.startswith("warn x: 1 of the 4 stops of its stop id table are not in the feed") and out_text == "",
      err_text)
_n, out_text, err_text = keep_ids([dict(p, s=[list(r) for r in p["s"]]) for p in partial], table4, gha=True)
check("on GitHub Actions the stale table is an annotation",
      out_text.startswith("::warning title=Stop id table stale::x: 1 of the 4 stops") and err_text == "",
      repr((out_text, err_text)))
# A feed stop more than KEEP_ID_M from the old stop's place (an id the feed
# reused for another stop) does not take the old id.
moved = stop_part("x", [("x:SZ_1", LAT + 10, LON), ("x:SZ_2", LAT + 2000, LON)], [])
n, out_text, err_text = keep_ids([moved], {"id": "x", "stop_ids": {
    "SZ_1": ("1001", LAT / 1e5, LON / 1e5), "SZ_2": ("1002", LAT / 1e5, LON / 1e5)}})
check("a feed stop far from the old stop's place keeps the feed's id, and is reported",
      n == 1 and [r[0] for r in moved["s"]] == ["x:1001", "x:SZ_2"] and "1 of the 2" in err_text
      and "SZ_2" in err_text and f"{bci.KEEP_ID_M:.0f} m" in err_text, repr((moved["s"], err_text)))
_n, out_text, err_text = keep_ids([stop_part("x", [("x:SZ_1", LAT, LON)], [])], {
    "id": "x", "stop_ids": {"SZ_1": "1001"}, "stop_aliases": {"1005": "SZ_1", "1006": "SZ_7", "1001": "SZ_8"}})
check("an alias whose stop the feed lacks is reported with the stale table, unless its old id is in the feed",
      err_text.startswith("warn x: 0 of the 1 stops of its stop id table and the stops of 1 of its 3 stop aliases"
                          " (left out) are not in the feed"), err_text)
check("a feed without a table is left as it is",
      bci.keep_stop_ids([stop_part("x", [("x:1", LAT, LON)], [])], {"id": "x"}) == 0)


def table_aliases(parts: list[dict], feed: dict) -> tuple[dict | BaseException, dict | BaseException]:
    """stop_aliases and stop_id_counts of parts with feed as the one city
    feed (the exception, if one is raised)."""
    bci.CITY_FEEDS = [feed]
    try:
        got = []
        for fn in (bci.stop_aliases, bci.stop_id_counts):
            try:
                got.append(fn(parts))
            except Exception as err:  # noqa: BLE001 - shown in the check
                got.append(err)
        return got[0], got[1]
    finally:
        bci.CITY_FEEDS = real_feeds


# An alias to a stop outside the stop id table (Szeged's Dózsa utca, to
# SZ_62317) has the old stop's place too: if the feed gives the id to a stop
# elsewhere (3 km off), the old cards do not follow it; one within
# ALIAS_KEEP_M (a name alias up to 150 m) and one in the plain form resolve.
moved_alias = stop_part("x", [("x:SZ_1", LAT, LON), ("x:SZ_7", LAT + 27000, LON), ("x:SZ_8", LAT + 127, LON)],
                        [(0, [0, 1, 2])])
alias_feed = {"id": "x", "stop_ids": {}, "stop_aliases": {
    "1005": ("SZ_7", LAT / 1e5, LON / 1e5), "1006": ("SZ_8", LAT / 1e5, LON / 1e5), "1007": "SZ_1"}}
n_err = raises(lambda: keep_ids([moved_alias], alias_feed))
_n, out_text, err_text = keep_ids([moved_alias], alias_feed) if n_err is None else (0, "", repr(n_err))
got_aliases, counts = table_aliases([moved_alias], alias_feed)
check("an alias to a stop outside the stop id table that the feed moved beyond ALIAS_KEEP_M is left out of"
      " \"al\", counted and reported; one within it and one without a place resolve",
      got_aliases == {"x:1006": "x:SZ_8", "x:1007": "x:SZ_1"} and isinstance(counts, dict)
      and counts.get("dropped_aliases") == 1 and "1 of its 3 stop aliases are to a stop more than" in err_text
      and f"{bci.ALIAS_KEEP_M:.0f} m" in err_text and "1005" in err_text and out_text == "",
      repr((got_aliases, counts, err_text)))

# KEEP_ID_M does not tell the old stop from another one 20-40 m away (the
# opposite pole): a kept id also has to be on a stop of a mode of the old
# stop's. A feed that swapped a tram stop's id with the trolleybus pole
# across the street keeps the feed's id there, and an alias to it is left
# out; a stop of the old stop's mode, an entry without modes and a stop
# without trips keep the old id.
swapped = stop_part("x", [("x:SZ_1", LAT + 27, LON), ("x:SZ_2", LAT + 5027, LON), ("x:SZ_3", LAT + 10027, LON),
                          ("x:SZ_4", LAT + 15027, LON)], [(800, [0]), (900, [1]), (800, [2])])
swap_feed = {"id": "x", "stop_ids": {
    "SZ_1": ("1001", LAT / 1e5, LON / 1e5, (0,)), "SZ_2": ("1002", (LAT + 5000) / 1e5, LON / 1e5, (0, 3)),
    "SZ_3": ("1003", (LAT + 10000) / 1e5, LON / 1e5), "SZ_4": ("1004", (LAT + 15000) / 1e5, LON / 1e5, (0,))},
    "stop_aliases": {"1009": "SZ_1"}}
n, out_text, err_text = keep_ids([swapped], swap_feed)
swap_aliases, swap_counts = table_aliases([swapped], swap_feed)
check("a kept id on a stop of none of the old stop's modes (a swapped-direction id within KEEP_ID_M) keeps the"
      " feed's id, is reported, and its alias is left out",
      n == 3 and [r[0] for r in swapped["s"]] == ["x:SZ_1", "x:1002", "x:1003", "x:1004"]
      and "1 of the 4 stops of its stop id table" in err_text and "SZ_1" in err_text
      and "1 of its 1 stop aliases to them are left out" in err_text and swap_aliases == {}
      and isinstance(swap_counts, dict) and swap_counts.get("dropped_aliases") == 1,
      repr((swapped["s"], err_text, swap_aliases, swap_counts)))

# A new zip refused for its content loads, and so does the zip in base that
# is taken instead: each table warning is printed once per build (and once
# again in the next build).
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    gtfs_zip(base / "x.zip", city_feed(trips=60))
    staged = gtfs_zip(base / "x.zip.tmp", city_feed(trips=10))
    stale_feed = {"id": "x", "name": "X", "url": "https://x.example/x.zip", "file": "x.zip",
                  "stop_ids": {"9": "1009"}}
    out = base / "city-index.json.gz"
    bci.CITY_FEEDS = [stale_feed]
    env = os.environ.pop("GITHUB_ACTIONS", None)
    try:
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            bci.build_city_index(base, out, today="20261120")
        texts = []
        for gha in (False, True, True):
            if gha:
                os.environ["GITHUB_ACTIONS"] = "true"
            with contextlib.redirect_stderr(io.StringIO()) as err_buf, \
                    contextlib.redirect_stdout(io.StringIO()) as out_buf:
                info = bci.build_city_index(base, out, today="20261120", zips={"x": staged})
            texts.append((out_buf.getvalue(), err_buf.getvalue(), info.get("rejected")))
    finally:
        bci.CITY_FEEDS = real_feeds
        os.environ.pop("GITHUB_ACTIONS", None)
        if env is not None:
            os.environ["GITHUB_ACTIONS"] = env
    stale = "1 of the 1 stops of its stop id table are not in the feed"
    check("a build that loads a feed twice (a new zip refused) prints each stop id table warning once, the"
          " annotation too, and the next build again",
          [t[2] for t in texts] == [["x"]] * 3 and texts[0][1].count(stale) == 1
          and all(t[0].count("::warning title=Stop id table stale::") == 1 and t[0].count(stale) == 1
                  for t in texts[1:]), repr(texts))

# A feed whose own host fails is fetched from its mirror, the same zip.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    gtfs_zip(base / "fixture.zip", city_feed())
    tried: list[str] = []

    def mirror_download(url: str, dest: Path, **_kw) -> dict:
        tried.append(url)
        if "down.example" in url:
            raise OSError("connection refused")
        shutil.copy(base / "fixture.zip", dest)
        return {"size": dest.stat().st_size}

    real_download = bci.download_feed
    bci.download_feed = mirror_download
    try:
        feed = {"id": "m", "name": "M", "url": "https://down.example/m.zip",
                "mirrors": ["https://mirror.example/m/"], "file": "m.zip"}
        with contextlib.redirect_stdout(io.StringIO()):
            got = bci._load_feed(base, feed)
        check("a feed whose host fails is downloaded from its mirror",
              tried == ["https://down.example/m.zip", "https://mirror.example/m/"] and bool(got and got[0]["t"]),
              repr(tried))
    finally:
        bci.download_feed = real_download

# ---- 1. Volán index: too few trips is a broken feed -----------------------

with tempfile.TemporaryDirectory() as tmp:
    zpath = gtfs_zip(Path(tmp) / "volan.zip", city_feed("1001", trips=3))
    out = Path(tmp) / "volan-index.json.gz"
    err = raises(lambda: build_index(zpath, out))
    check("Volán index far below the expected trips is refused",
          isinstance(err, IndexGuardError) and not out.exists(), repr(err))
    empty = gtfs_zip(Path(tmp) / "empty.zip", city_feed("12"))
    err = raises(lambda: build_index(empty, out, min_regional=0, min_trips=1))
    check("Volán index with 0 trips is refused", isinstance(err, IndexGuardError), repr(err))
    info = build_index(zpath, out, min_regional=0, min_trips=3)
    check("Volán index at the floor is written", info["trips"] == 3 and out.exists(), repr(info))

    # The next timetable put up early (valid from 12 November): the index in
    # place still has departures, so it stays until that day.
    early = city_feed("1001", trips=3)
    early["calendar.txt"] = early["calendar.txt"].replace("20260101", "20261112")
    early["feed_info.txt"] = "feed_publisher_name,feed_version\nx,early\n"
    ezip = gtfs_zip(Path(tmp) / "early.zip", early)

    def feed_in(path: Path) -> str:
        return str(json.loads(gzip.decompress(path.read_bytes())).get("feed") or "")

    err = raises(lambda: build_index(ezip, out, min_regional=0, min_trips=3, today="20261109"))
    check("a Volán zip that starts after today does not replace an index that still runs",
          isinstance(err, IndexGuardError) and err.until == "20261111" and "2026-11-12" in str(err)
          and "early" not in feed_in(out), repr((err, feed_in(out))))
    err = raises(lambda: build_index(ezip, out, min_regional=0, min_trips=3, today="20261112"))
    check("it does on its first day", err is None and "early" in feed_in(out), repr((err, feed_in(out))))
    fresh = Path(tmp) / "fresh" / "volan-index.json.gz"
    fresh.parent.mkdir()
    err = raises(lambda: build_index(ezip, fresh, min_regional=0, min_trips=3, today="20261109"))
    again = raises(lambda: build_index(ezip, fresh, min_regional=0, min_trips=3, today="20261110"))
    check("a Volán zip that starts after today is written where nothing runs yet",
          err is None and again is None and "early" in feed_in(fresh), repr((err, again)))

    # The same with a few services that run already: they do not make the
    # zip current (min(calendar_start) alone took it, and the index then had
    # those few trips a day until the 12th).
    mixed = Path(tmp) / "mixed" / "volan-index.json.gz"
    mixed.parent.mkdir()
    build_index(gtfs_zip(Path(tmp) / "forty.zip", city_feed("1001", trips=40)), mixed, min_regional=0, min_trips=3, today="20261109")
    files = city_feed("1001", trips=44)
    files["calendar.txt"] += f"S2,1,1,1,1,1,1,1,20261112,{FAR_END}\n"
    files["trips.txt"] = "route_id,service_id,trip_id\n" + "".join(
        f"R1,{'S1' if i < 4 else 'S2'},T{i}\n" for i in range(44))
    files["feed_info.txt"] = "feed_publisher_name,feed_version\nx,early\n"
    mzip = gtfs_zip(Path(tmp) / "mixed.zip", files)
    err = raises(lambda: build_index(mzip, mixed, min_regional=0, min_trips=3, today="20261109"))
    check("a Volán zip put up early with a few services valid already does not replace an index that still runs",
          isinstance(err, IndexGuardError) and err.until == "20261111" and "2026-11-12" in str(err)
          and "early" not in feed_in(mixed), repr((err, feed_in(mixed))))
    err = raises(lambda: build_index(mzip, mixed, min_regional=0, min_trips=3, today="20261112"))
    check("it does on the day its timetable begins", err is None and "early" in feed_in(mixed), repr(err))
    # A cut (9 of 40 trips, no more on a later day) is no early zip.
    fewer = gtfs_zip(Path(tmp) / "fewer.zip", {**city_feed("1001", trips=9),
                                               "feed_info.txt": "feed_publisher_name,feed_version\nx,fewer\n"})
    err = raises(lambda: build_index(fewer, mixed, min_regional=0, min_trips=3, today="20261112"))
    check("a zip that only has fewer trips is not refused as one put up early",
          "the new timetable starts" not in str(err), repr(err))

# ---- 5. MÁV: MAV_GTFS_URL refresh, audit before write ----------------------

with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    dest = base / "mav-gtfs.zip"
    served: dict[str, object] = {"body": b"PK feed-1", "calls": 0}

    def fake_mav_download(url: str, path: Path, **_kw) -> dict:
        served["calls"] = int(served["calls"]) + 1
        if served["body"] is None:
            raise OSError("down")
        path.write_bytes(served["body"])  # type: ignore[arg-type]
        return {"size": path.stat().st_size}

    bmi.download_feed = fake_mav_download
    bmi.PFAEDLE_DIRS = ()
    for key in ("MAV_PFAEDLE_DIR", "MAV_GTFS_ZIP"):
        os.environ.pop(key, None)
    os.environ["MAV_GTFS_URL"] = "https://mav.example/gtfs.zip"

    def make_old(path: Path) -> None:
        t = time.time() - bmi.URL_MAX_AGE_S - 60
        os.utime(path, (t, t))

    got = bmi.resolve_mav_feed(base)
    check("MAV_GTFS_URL is downloaded when no zip is there", got == dest and dest.read_bytes() == b"PK feed-1")
    bmi.resolve_mav_feed(base)
    check("a fresh download is not fetched again", served["calls"] == 1, str(served["calls"]))

    make_old(dest)
    served["body"] = b"PK feed-2"
    bmi.resolve_mav_feed(base)
    check("an existing mav-gtfs.zip does not shadow MAV_GTFS_URL",
          dest.read_bytes() == b"PK feed-2" and served["calls"] == 2, str(served["calls"]))

    make_old(dest)
    mtime = dest.stat().st_mtime
    bmi.resolve_mav_feed(base)
    check("an unchanged feed keeps its file, so the index is not rebuilt",
          dest.stat().st_mtime == mtime and served["calls"] == 3)

    served["body"] = None
    url_errors: list[BaseException] = []
    bmi.resolve_mav_feed(base, url_errors=url_errors)
    check("a failed download keeps the previous zip", dest.read_bytes() == b"PK feed-2")
    check("and says so to the caller, who counts the failing days",
          len(url_errors) == 1 and isinstance(url_errors[0], OSError), repr(url_errors))
    url_errors.clear()
    bmi.resolve_mav_feed(base, url_errors=url_errors)
    check("the kept zip keeps its old mtime, so the next run tries again",
          served["calls"] == 5 and len(url_errors) == 1, f"{served['calls']} {url_errors!r}")
    check("no temp zip is left behind", sorted(p.name for p in base.iterdir()) == ["mav-gtfs.zip"],
          repr(sorted(p.name for p in base.iterdir())))
    dest.unlink()
    check("a failed first download raises",
          raises(lambda: bmi.resolve_mav_feed(base), OSError) is not None)
    os.environ.pop("MAV_GTFS_URL", None)

with tempfile.TemporaryDirectory() as tmp:
    feed = Path(tmp) / "mav"
    feed.mkdir()
    routes = ["route_id,route_short_name,route_long_name,route_type"]
    trips = ["route_id,service_id,trip_id"]
    stop_times = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence"]
    stops = ["stop_id,stop_name,stop_lat,stop_lon"]
    for i in range(61):
        stops.append(f"{i},Station {i},{47 + i * 0.01:.4f},{19 + i * 0.01:.4f}")
    for n in range(60):
        routes.append(f"R{n},,IC {800 + n} TEST,2")
        trips.append(f"R{n},S1,T{n}")
        stop_times.append(f"T{n},07:00:00,07:00:00,{n},1")
        stop_times.append(f"T{n},07:30:00,07:30:00,{n + 1},2")
    (feed / "agency.txt").write_text("agency_id,agency_name\nMAV,MÁV\n")
    (feed / "routes.txt").write_text("\n".join(routes) + "\n")
    (feed / "trips.txt").write_text("\n".join(trips) + "\n")
    (feed / "stops.txt").write_text("\n".join(stops) + "\n")
    (feed / "stop_times.txt").write_text("\n".join(stop_times) + "\n")
    (feed / "feed_info.txt").write_text("feed_publisher_name,feed_version\nMÁV,test\n")
    out = Path(tmp) / "mav-index.json.gz"
    out.write_bytes(b"previous")

    mav = bmi._mav_module()
    real_audit = mav.audit
    mav.audit = lambda _path, _index: {
        "trips": 60, "trips_bad": 30, "trains": 60, "trains_ok": 30, "ok_ratio": 0.5,
        "tolerance_m": 300, "worst": [{"train": "800"}],
    }
    try:
        err = raises(lambda: bmi.build_mav_index(feed, out))
    finally:
        mav.audit = real_audit
    check("MÁV index failing its audit is refused", isinstance(err, RuntimeError) and "audit" in str(err), repr(err))
    check("refused MÁV index leaves the previous one", out.read_bytes() == b"previous")
    stats = bmi.build_mav_index(feed, out)
    check("MÁV index passing its audit is written",
          stats["audit"]["ok_ratio"] >= bmi.MIN_OK and json.loads(gzip.decompress(out.read_bytes()))["feed"] == "test",
          repr(stats.get("audit")))

    # The weekly release compares MÁV indexes by content (index_digest).
    first = index_digest.digest(out)
    time.sleep(1.1)  # gzip stamps the build time into the file
    again = Path(tmp) / "again.json.gz"
    bmi.build_mav_index(feed, again)
    check("a MÁV rebuild of the same feed has the same digest",
          index_digest.digest(again) == first, f"{index_digest.digest(again)} {first}")
    idx = json.loads(gzip.decompress(out.read_bytes()))
    # The same content with the station and polyline tables in another order.
    order = list(range(len(idx["st"])))[::-1]
    pos = {old: new for new, old in enumerate(order)}
    shuffled = dict(idx, st=[idx["st"][i] for i in order],
                    n={k: [[v[0], [pos[i] for i in v[1]]] for v in vs] for k, vs in idx["n"].items()})
    (Path(tmp) / "shuffled.json.gz").write_bytes(gzip.compress(json.dumps(shuffled).encode(), mtime=0))
    check("the MÁV digest ignores table order", index_digest.digest(Path(tmp) / "shuffled.json.gz") == first)
    moved = dict(idx, st=[[n, la + 1, lo] for n, la, lo in idx["st"]])
    (Path(tmp) / "moved.json.gz").write_bytes(gzip.compress(json.dumps(moved).encode(), mtime=0))
    check("a moved MÁV station changes the digest", index_digest.digest(Path(tmp) / "moved.json.gz") != first)
    swapped = dict(idx, n={k: vs[::-1] for k, vs in idx["n"].items()})
    swapped["n"]["800"] = [idx["n"]["800"][0], idx["n"]["801"][0]]
    (Path(tmp) / "swapped.json.gz").write_bytes(gzip.compress(json.dumps(swapped).encode(), mtime=0))
    check("a changed MÁV variant list changes the digest", index_digest.digest(Path(tmp) / "swapped.json.gz") != first)

# ---- 5b. MÁV credentials: HTTP Basic to the feed's host only --------------

import base64  # noqa: E402
import http.client  # noqa: E402
import socket  # noqa: E402
import urllib.error  # noqa: E402
import urllib.parse  # noqa: E402
import urllib.request  # noqa: E402
import urllib.response  # noqa: E402

import build_volan_index as bvi  # noqa: E402
import update_volan_index as uvi  # noqa: E402

# Not a developer's .env: the tests set what they use.
gc._ENV_LOADED = True
for key in ("MAV_GTFS_USER", "MAV_GTFS_PASSWORD", "MAV_GTFS_URL", "VOLAN_GTFS_URL"):
    os.environ.pop(key, None)
USER, PASSWORD = "rail-user", "pa ss:wörd\"1"
EXPECTED_AUTH = "Basic " + base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()

tiny = io.BytesIO()
with zipfile.ZipFile(tiny, "w") as z:
    z.writestr("agency.txt", "agency_id\n")
TINY_ZIP = tiny.getvalue()
PUBLIC_IPS = {"mav.example": "93.184.216.34", "cdn.example": "93.184.216.35"}
real_gai = gc.socket.getaddrinfo


def fake_gai(host, port, *args, **kwargs):
    if host in PUBLIC_IPS:
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (PUBLIC_IPS[host], port))]
    raise socket.gaierror(-2, "Name or service not known")


def response(url: str, code: int, headers: str, body: bytes = b""):
    msg = http.client.parse_headers(io.BytesIO(headers.encode("latin-1") + b"\r\n"))
    resp = urllib.response.addinfourl(io.BytesIO(body), msg, url, code)
    resp.msg = {200: "OK", 302: "Found", 401: "Unauthorized"}[code]
    return resp


class FakeHTTPS(urllib.request.HTTPSHandler):
    """The server side, in place of a socket: mav.example answers ROUTES,
    every request (with the Authorization it carried) goes to SEEN."""

    SEEN: list[tuple[str, str | None]] = []
    ROUTES: dict[str, tuple[int, str]] = {}

    def https_open(self, req):
        FakeHTTPS.SEEN.append((req.full_url, req.get_header("Authorization")))
        code, extra = FakeHTTPS.ROUTES.get(req.full_url, (200, ""))
        if code == 200:
            return response(req.full_url, 200, f"Content-Length: {len(TINY_ZIP)}\r\n", TINY_ZIP)
        if code == 302:
            return response(req.full_url, 302, f"Location: {extra}\r\nContent-Length: 0\r\n")
        return response(req.full_url, code, "Content-Length: 0\r\nWWW-Authenticate: Basic realm=\"GTFS\"\r\n")


real_https_handler = gc._PublicHTTPSHandler
gc.socket.getaddrinfo = fake_gai
gc._PublicHTTPSHandler = FakeHTTPS
try:
    with tempfile.TemporaryDirectory() as tmp:
        dest = Path(tmp) / "mav.zip"
        FakeHTTPS.SEEN.clear()
        FakeHTTPS.ROUTES = {}
        gc.download_zip("https://mav.example/gtfs.zip", dest, auth=(USER, PASSWORD))
        check("credentials go to the feed's host as HTTP Basic",
              FakeHTTPS.SEEN == [("https://mav.example/gtfs.zip", EXPECTED_AUTH)] and dest.read_bytes() == TINY_ZIP,
              repr(FakeHTTPS.SEEN))

        FakeHTTPS.SEEN.clear()
        FakeHTTPS.ROUTES = {"https://mav.example/gtfs.zip": (302, "https://cdn.example/gtfs.zip")}
        dest.unlink()
        gc.download_zip("https://mav.example/gtfs.zip", dest, auth=(USER, PASSWORD))
        check("the Authorization header is not sent after a cross-host redirect",
              [u for u, _a in FakeHTTPS.SEEN] == ["https://mav.example/gtfs.zip", "https://cdn.example/gtfs.zip"]
              and FakeHTTPS.SEEN[0][1] == EXPECTED_AUTH and FakeHTTPS.SEEN[1][1] is None and dest.is_file(),
              repr(FakeHTTPS.SEEN))

        FakeHTTPS.SEEN.clear()
        FakeHTTPS.ROUTES = {"https://mav.example/gtfs.zip": (401, "")}
        err = raises(lambda: gc.download_zip("https://mav.example/gtfs.zip", Path(tmp) / "x.zip", auth=(USER, "wrong")))
        text = f"{err} {err!r} " + uvi.error_name(err)
        check("a refused login raises HTTP 401 without the credentials",
              isinstance(err, urllib.error.HTTPError) and err.code == 401 and USER not in text
              and "wrong" not in text and "Basic" not in text and not (Path(tmp) / "x.zip").exists(), text)

        FakeHTTPS.SEEN.clear()
        err = raises(lambda: gc.download_zip("http://mav.example/gtfs.zip", Path(tmp) / "x.zip",
                                             allow_insecure=True, auth=(USER, PASSWORD)), ValueError)
        check("credentials never go over plain http, even for an insecure feed",
              err is not None and not FakeHTTPS.SEEN and PASSWORD not in str(err), repr(err))
        FakeHTTPS.ROUTES = {}
        gc.download_feed("http://mav.example/gtfs.zip", dest, allow_insecure=True, auth=(USER, PASSWORD))
        check("an http:// feed URL with credentials is asked over https only",
              [u for u, _a in FakeHTTPS.SEEN] == ["https://mav.example/gtfs.zip"], repr(FakeHTTPS.SEEN))
        for bad in [("a:b", "pw-x1"), ("", "pw-x2"), ("uname-x3", ""), ("uname-x4", "line\nbreak")]:
            err = raises(lambda bad=bad: gc.basic_auth(bad), ValueError)
            check(f"unusable credentials refused without naming them ({bad[0]!r})",
                  err is not None and (not bad[1] or bad[1] not in str(err)) and (not bad[0] or bad[0] not in str(err)),
                  repr(err))
        check("userinfo in a feed URL is still refused",
              raises(lambda: gc.assert_public_http_url(f"https://{USER}:pw@mav.example/gtfs.zip"), ValueError) is not None)
        quoted = urllib.parse.quote(PASSWORD, safe="")
        line = f"urlopen failed: Authorization: {EXPECTED_AUTH} for https://{USER}:{quoted}@mav.example/x"
        check("redaction covers an Authorization header and URL credentials",
              EXPECTED_AUTH.split()[1] not in uvi.redact(line) and quoted not in uvi.redact(line)
              and USER not in uvi.redact(line), uvi.redact(line))
finally:
    gc.socket.getaddrinfo = real_gai
    gc._PublicHTTPSHandler = real_https_handler

# MAV_GTFS_USER / MAV_GTFS_PASSWORD reach the download of MAV_GTFS_URL.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    calls: list[dict] = []

    def capturing_download(url: str, path: Path, **kw) -> dict:
        calls.append({"url": url, **kw})
        if kw.get("auth") and kw["auth"][1] != PASSWORD:
            raise urllib.error.HTTPError(url, 401, "Unauthorized", http.client.HTTPMessage(), None)
        path.write_bytes(b"PK feed")
        return {"size": 7}

    bmi.download_feed = capturing_download
    os.environ["MAV_GTFS_URL"] = "https://mav.example/gtfs.zip"
    bmi.resolve_mav_feed(base)
    check("without credentials MAV_GTFS_URL is fetched anonymously", calls and "auth" not in calls[-1], repr(calls))
    (base / "mav-gtfs.zip").unlink()
    os.environ["MAV_GTFS_USER"], os.environ["MAV_GTFS_PASSWORD"] = USER, PASSWORD
    bmi.resolve_mav_feed(base)
    check("MAV_GTFS_USER / MAV_GTFS_PASSWORD are passed as auth",
          calls[-1].get("auth") == (USER, PASSWORD) and calls[-1]["url"] == "https://mav.example/gtfs.zip", repr(calls[-1]))

    # A refused login keeps the previous zip and says so without the secret.
    t = time.time() - bmi.URL_MAX_AGE_S - 60
    os.utime(base / "mav-gtfs.zip", (t, t))
    os.environ["MAV_GTFS_PASSWORD"] = "wrong-secret"
    out, err_out, url_errors = io.StringIO(), io.StringIO(), []
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err_out):
        bmi.resolve_mav_feed(base, url_errors=url_errors)
    logged = out.getvalue() + err_out.getvalue() + " ".join(f"{e} {e!r}" for e in url_errors)
    check("a refused login is reported as HTTP 401, the zip kept, no credential logged",
          len(url_errors) == 1 and uvi.error_name(url_errors[0]) == "HTTP 401"
          and (base / "mav-gtfs.zip").read_bytes() == b"PK feed"
          and "wrong-secret" not in logged and USER not in logged, logged)

    os.environ.pop("MAV_GTFS_PASSWORD")
    url_errors = []
    bmi.resolve_mav_feed(base, url_errors=url_errors)
    check("only one of the two set is an error (the old zip stays), not an anonymous download",
          len(url_errors) == 1 and isinstance(url_errors[0], ValueError) and USER not in str(url_errors[0])
          and "auth" in calls[-1], repr((url_errors, calls[-1:])))
    (base / "mav-gtfs.zip").unlink()
    check("only one of the two set without an old zip raises",
          raises(lambda: bmi.resolve_mav_feed(base), ValueError) is not None)
    for key in ("MAV_GTFS_USER", "MAV_GTFS_PASSWORD", "MAV_GTFS_URL"):
        os.environ.pop(key, None)

# ---- 5c. Volán feed URLs: opendata.utas.hu, then KTI ------------------------

check("the Volán feed comes from opendata.utas.hu first, KTI second",
      bvi.volan_urls() == ["https://opendata.utas.hu/public-gtfs/volanbusz_gtfs.zip",
                           "https://gtfs.kti.hu/public-gtfs/volanbusz_gtfs.zip"], repr(bvi.volan_urls()))
os.environ["VOLAN_GTFS_URL"] = "https://mirror.example/volan.zip"
check("VOLAN_GTFS_URL replaces the first, the KTI fallback stays",
      bvi.volan_urls() == ["https://mirror.example/volan.zip", "https://gtfs.kti.hu/public-gtfs/volanbusz_gtfs.zip"])
os.environ["VOLAN_GTFS_URL"] = bvi.FALLBACK_URL
check("an override equal to the fallback is tried once", bvi.volan_urls() == [bvi.FALLBACK_URL])
os.environ.pop("VOLAN_GTFS_URL")
with tempfile.TemporaryDirectory() as tmp:
    tried: list[str] = []

    def flaky_download(url: str, path: Path, **_kw) -> dict:
        tried.append(url)
        if "opendata" in url:
            raise OSError("down")
        path.write_bytes(b"PK volan")
        return {"size": 8}

    bvi.download_feed = flaky_download
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        used = bvi.download_volan(Path(tmp) / "volanbusz_gtfs.zip")
    check("a failing primary falls back to KTI", used == bvi.FALLBACK_URL and tried == bvi.volan_urls(), repr(tried))
    bvi.download_feed = lambda *_a, **_k: (_ for _ in ()).throw(OSError("all down"))
    check("both failing raises the last error",
          raises(lambda: bvi.download_volan(Path(tmp) / "v.zip"), OSError) is not None)
    check("the city builder downloads through the same list", bci.download_volan is bvi.download_volan)

# ---- Volán index: every intercity route, the 3-digit agglomeration lines too (#121)

HELYKOZI = "MÁV Személyszállítási Zrt. - Helyközi busz"
TOWN = "MÁV Személyszállítási Zrt. - Balatonfűzfő helyi"
for short, agency in (("1234", HELYKOZI), ("318", HELYKOZI), ("223", HELYKOZI), ("1", TOWN), ("12A", TOWN)):
    check(f"route {short} of {agency.split(' - ')[1]} is in exactly one index",
          bvi.include_long(short, agency, "") != bci.include_volan_local(short, agency, ""))
check("318 Budapest - Erdőkertes is a Volán index route", bvi.include_long("318", HELYKOZI, ""))
check("a town network's line stays out of the Volán index", not bvi.include_long("1", TOWN, ""))
with tempfile.TemporaryDirectory() as tmp:
    zpath = gtfs_zip(Path(tmp) / "volanbusz_gtfs.zip", {
        "agency.txt": f"agency_id,agency_name\nhkir_V,{HELYKOZI}\nhkir_V-02219,{TOWN}\n",
        "stops.txt": "stop_id,stop_name,location_type,parent_station\n"
        "hkir_777764,\"Erdőkertes, Katona József utca\",1,\n"
        "hkir_777764_1,\"Erdőkertes, Katona József utca\",,hkir_777764\n"
        "hkir_777764_2,\"Erdőkertes, Katona József utca\",,hkir_777764\n"
        "hkir_300001,\"Budapest, Újpest-Városkapu\",1,\n"
        "hkir_300001_1,\"Budapest, Újpest-Városkapu\",,hkir_300001\n"
        "hkir_900001,\"Balatonfűzfő, Fövenyfürdő\",,\n"
        "hkir_900002,\"Balatonfűzfő, Gyártelep\",,\n",
        "routes.txt": "route_id,route_short_name,agency_id\n"
        "hkir_V-R-200-318,318,hkir_V\nhkir_V-02219-H-3-1,1,hkir_V-02219\n",
        "trips.txt": "route_id,service_id,trip_id\n"
        "hkir_V-R-200-318,S1,T318\nhkir_V-02219-H-3-1,S1,TLOCAL\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
        f"S1,1,1,1,1,1,1,1,20260101,{FAR_END}\n",
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T318,07:10:00,07:10:00,hkir_777764_2,1\nT318,07:55:00,07:55:00,hkir_300001_1,2\n"
        "TLOCAL,08:00:00,08:00:00,hkir_900001,1\nTLOCAL,08:10:00,08:10:00,hkir_900002,2\n",
    })
    out = Path(tmp) / "volan-index.json.gz"
    with contextlib.redirect_stdout(io.StringIO()):
        build_index(zpath, out, min_regional=0, min_trips=1)
    built = json.loads(gzip.decompress(out.read_bytes()))
    names = [s[1] for s in built["s"]]
    erd = names.index("Erdőkertes, Katona József utca") if "Erdőkertes, Katona József utca" in names else -1
    routes = [t[1] for t in built["t"]]
    check("the 318 trip and its Erdőkertes stop are in the Volán index",
          routes == ["318"] and erd >= 0 and erd in built["t"][0][2], repr((routes, names)))
    check("the town line's stops are not", "Balatonfűzfő, Fövenyfürdő" not in names, repr(names))

# ---- Volán feed regrouped: the split goes by the intercity agency's name ----


def regional_feed(agency: str, lines: int) -> dict[str, str]:
    files = city_feed("1001", trips=3)
    files["agency.txt"] = f'agency_id,agency_name\nA,"{agency}"\nB,"{TOWN}"\n'
    routes = ["R1,1001,A"] + [f"L{i},{300 + i},A" for i in range(lines)] + ["T1,5,B"]
    files["routes.txt"] = "route_id,route_short_name,agency_id\n" + "\n".join(routes) + "\n"
    return files


with tempfile.TemporaryDirectory() as tmp:
    whole = gtfs_zip(Path(tmp) / "whole.zip", regional_feed(HELYKOZI, bvi.MIN_REGIONAL_LINES))
    renamed = gtfs_zip(Path(tmp) / "renamed.zip", regional_feed("BKK Budapesti Várostérségi busz", 300))
    moved = gtfs_zip(Path(tmp) / "moved.zip", regional_feed(HELYKOZI, bvi.MIN_REGIONAL_LINES - 1))
    out = Path(tmp) / "volan-index.json.gz"
    err = raises(lambda: build_index(whole, out, min_trips=3))
    check("a Volán zip with its 3-digit intercity lines is taken", err is None and out.exists(), repr(err))
    before = out.read_bytes()
    for name, zpath, says in (("renamed", renamed, "no such agency"), ("moved", moved, "199 lines")):
        err = raises(lambda z=zpath: build_index(z, out, min_trips=3))
        check(f"intercity agency {name}: refused, the index in place stays",
              isinstance(err, IndexGuardError) and says in str(err) and out.read_bytes() == before, repr(err))
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as said:
            feeds, bci.CITY_FEEDS = bci.CITY_FEEDS, type(bci.CITY_FEEDS)()
            try:
                err = raises(lambda z=zpath: bci.collect_parts(Path(tmp), z))
            finally:
                bci.CITY_FEEDS = feeds
        check(f"intercity agency {name}: its lines are no town network's in the city index",
              isinstance(err, RuntimeError) and "volan-local" in str(err) and says in said.getvalue(),
              repr((err, said.getvalue())))
        for allow in ("volan-regional", "all"):
            os.environ[bci.ALLOW_MISSING_ENV] = allow
            try:
                err = raises(lambda z=zpath: bvi.refuse_regrouped(z))
            finally:
                os.environ.pop(bci.ALLOW_MISSING_ENV, None)
            check(f"intercity agency {name}: HUNGARIAN_TRANSPORT_ALLOW_MISSING={allow} takes it", err is None, repr(err))

# A Volán zip refused so does not hold back the other cities: with a previous
# index to carry from (the Pages build, a release), its towns stay as they
# were there. Before, the guard refused the whole city index for them.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / "base"
    kept = Path(tmp) / "baseline"
    base.mkdir()
    kept.mkdir()

    def town_feed(agency: str) -> dict[str, str]:
        """regional_feed, its three trips on the town's line."""
        files = regional_feed(agency, bvi.MIN_REGIONAL_LINES)
        return {**files, "trips.txt": files["trips.txt"].replace("R1,", "T1,")}

    good = gtfs_zip(Path(tmp) / "good.zip", town_feed(HELYKOZI))
    bad = gtfs_zip(Path(tmp) / "bad.zip", town_feed("BKK Budapesti Várostérségi busz"))
    out = base / "city-index.json.gz"
    feeds, bci.CITY_FEEDS = bci.CITY_FEEDS, [
        {"id": "a", "name": "A", "url": "https://a.example/a.zip", "file": "a.zip"}]

    def city_build(volan: Path | None, trips: int, **kw) -> tuple[dict | None, BaseException | None, str]:
        """info, the error and what was said of a build with trips in a."""
        gtfs_zip(base / "a.zip", city_feed("1", trips=trips))
        got: list[dict] = []
        said = io.StringIO()
        with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            err = raises(lambda: got.append(bci.build_city_index(base, out, volan, **kw)))
        return (got[0] if got else None), err, said.getvalue()

    try:
        _, err, _ = city_build(good, 5)
        shutil.copy(out, kept / out.name)
        for d in base.glob("city-shapes-*"):
            shutil.copytree(d, kept / d.name)
        before = operator_trips(out)
        towns = {op: n for op, n in before.items() if op.startswith("volan-")}
        check("the refused Volán fixture: a city and a Volán town", err is None and before.get("a") == 5
              and sum(towns.values()) == 3, repr((err, before)))
        _, err, _ = city_build(bad, 8)
        check("a refused Volán zip without an index to carry from: the guard refuses the city index",
              isinstance(err, IndexGuardError) and "volan-local missing" in str(err), repr(err))
        for label, zpath in (("refused", bad), ("missing", None)):
            info, err, said = city_build(zpath, 8, carry=kept / out.name)
            check(f"a Volán zip that is {label}: the city's new timetable goes in, the Volán towns' previous one stays",
                  err is None and operator_trips(out) == {**before, "a": 8} and set(info["carried"]) == {"volan-local"}
                  and "volan-local" not in info["skipped"]
                  and "::warning title=City feed carried over::" in said, repr((err, info, said)))
            shutil.copy(kept / out.name, out)
        # Its towns alone ended or lost most of their trips: nothing in the
        # zip says it is refused, the guard would have been the first to.

        def towns_feed(trips: int, end: str = FAR_END) -> dict[str, str]:
            files = city_feed("5", trips=trips, end=end)
            regional = town_feed(HELYKOZI)
            files["trips.txt"] = files["trips.txt"].replace("R1,", "T1,")
            return {**files, "agency.txt": regional["agency.txt"], "routes.txt": regional["routes.txt"]}

        full = gtfs_zip(Path(tmp) / "full.zip", towns_feed(60))
        _, err, said = city_build(full, 5)
        shutil.copy(out, Path(tmp) / "full.json.gz")
        with_towns = operator_trips(out)
        check("the Volán town fixture has 60 trips", err is None and max(with_towns.values()) == 60, repr((err, said)))
        for label, files in (("lost most of their trips", towns_feed(20)), ("ended", towns_feed(60, "20261031"))):
            zpath = gtfs_zip(Path(tmp) / "towns.zip", files)
            for how, kw in (("carry", {"carry": Path(tmp) / "full.json.gz"}), ("volan_from", {"volan_from": out})):
                shutil.copy(Path(tmp) / "full.json.gz", out)
                info, err, said = city_build(zpath, 8, today="20261115", **kw)
                check(f"Volán towns that {label} ({how}): they keep their previous timetable, the city gets its new one",
                      err is None and operator_trips(out) == {**with_towns, "a": 8}
                      and set(info["carried"]) == {"volan-local"}, repr((err, info, said)))
        shutil.copy(kept / out.name, out)
        # The Volán zip's host counts towards MAX_CARRIED with the cities';
        # that of a zip refused for its content answers.
        real_max, bci.MAX_CARRIED = bci.MAX_CARRIED, 1
        (base / "a.zip").unlink()
        try:
            for label, zpath, carries in (("did not download", None, False), ("was refused", bad, True)):
                got: list[dict] = []
                said = io.StringIO()
                with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
                    err = raises(lambda z=zpath, g=got: g.append(
                        bci.build_city_index(base, out, z, carry=kept / out.name)))
                ok = (err is None and set(got[0]["carried"]) == {"a", "volan-local"}) if carries else (
                    err is not None and "City feeds not carried over::2 city feeds" in said.getvalue()
                    and "City feed carried over" not in said.getvalue())
                check(f"a city's host down and a Volán zip that {label}, MAX_CARRIED 1:"
                      f" {'both are' if carries else 'neither is'} carried", ok, repr((err, got, said.getvalue())))
                shutil.copy(kept / out.name, out)
        finally:
            bci.MAX_CARRIED = real_max
        os.environ[bci.ALLOW_MISSING_ENV] = "volan-local"
        try:
            info, err, _ = city_build(bad, 8, carry=kept / out.name)
        finally:
            os.environ.pop(bci.ALLOW_MISSING_ENV, None)
        check("Volán towns that HUNGARIAN_TRANSPORT_ALLOW_MISSING names leave, they are not carried",
              err is None and operator_trips(out) == {"a": 8} and info["carried"] == {}, repr((err, info)))
    finally:
        bci.CITY_FEEDS = feeds

# A publisher that puts up its next timetable before it starts: V-Busz's
# December zip (1-30 December), published 26 November, went into the 27
# November release alone, and Veszprém had no departures until 1 December.
# The days before the new zip begins keep the previous index's trips.


def runs_on(idx: dict, op: str, day: str) -> int:
    """Trips of operator op in an index that run on day (YYYYMMDD)."""
    wd = date(int(day[:4]), int(day[4:6]), int(day[6:])).weekday()
    n = 0
    for t in idx["t"]:
        if idx["o"][idx["s"][t[2][0]][3]][0] != op:
            continue
        c = idx["c"][t[0]]
        added = idx["a"][t[0]] if t[0] < len(idx["a"]) else []
        removed = idx["r"][t[0]] if t[0] < len(idx["r"]) else []
        n += (c[1] <= day <= c[2] and c[0][wd] == "1" and day not in removed) or day in added
    return n


def dated_feed(first: str, last: str, trips: int = 60, extra: str = "") -> dict[str, str]:
    """city_feed running every day first..last (YYYYMMDD), with shapes;
    extra: calendar_dates.txt rows of S1 added on those days."""
    files = city_feed("5", trips=trips)
    files["calendar.txt"] = ("service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                             f"S1,1,1,1,1,1,1,1,{first},{last}\n")
    files["trips.txt"] = "route_id,service_id,trip_id,shape_id\n" + "".join(f"R1,S1,T{i},SH1\n" for i in range(trips))
    files["shapes.txt"] = ("shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                           "SH1,47.09,17.9,1\nSH1,47.1,17.91,2\n")
    if extra:
        files["calendar_dates.txt"] = "service_id,date,exception_type\n" + "".join(
            f"S1,{d},1\n" for d in extra.split(","))
    return files


_cs = {"c": [["1111111", "20261001", "20261031"], ["0000000", "20261201", "20261230"], ["0000011", "20261201", "20261230"]],
       "a": [["20261020"], ["20261124", "20261203"], []]}
check("calendar_start: the first day from today of the services still running, not of an ended one",
      gc.calendar_start(_cs, "20261128") == "20261201"
      and gc.calendar_start(_cs, "20261120") == "20261124"
      and gc.calendar_start(_cs, "20261015") == "20261001"
      and gc.calendar_start({"c": [["1111111", "20261001", "20261031"]], "a": [[]]}, "20261128") == "",
      repr([gc.calendar_start(_cs, d) for d in ("20261128", "20261120", "20261015")]))

with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp) / "work"
    prev_dir = Path(tmp) / "baseline"
    base.mkdir()
    prev_dir.mkdir()
    bci.CITY_FEEDS = [{"id": f, "name": f.upper(), "url": f"https://{f}.example/{f}.zip", "file": f"{f}.zip"}
                      for f in ("v", "w")]
    out = base / "city-index.json.gz"
    gtfs_zip(base / "w.zip", city_feed("7", trips=60))

    def build(today: str = "20261127", **kw) -> tuple[dict, dict]:
        """As on GitHub Actions: the bridge's notes are ::warning:: lines."""
        env = os.environ.get("GITHUB_ACTIONS")
        os.environ["GITHUB_ACTIONS"] = "true"
        try:
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()) as buf:
                info = bci.build_city_index(base, out, today=today, **kw)
        finally:
            if env is None:
                os.environ.pop("GITHUB_ACTIONS", None)
            else:
                os.environ["GITHUB_ACTIONS"] = env
        info["stdout"] = buf.getvalue()
        return info, json.loads(gzip.decompress(out.read_bytes()))

    try:
        # November's zip (1 November - 13 December), then December's
        # (1-30 December) a few days before it starts.
        gtfs_zip(base / "v.zip", dated_feed("20261101", "20261213"))
        _info, before = build()
        shutil.copy(out, prev_dir / out.name)
        for d in base.glob("city-shapes-*"):
            shutil.copytree(d, prev_dir / d.name)
        previous_bytes = out.read_bytes()
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=90))
        info, idx = build(bridge=prev_dir / out.name)
        check("a new zip that starts after today keeps the previous index's trips until it begins",
              info.get("bridged") == {"v": {"from": "20261201", "until": "20261130", "trips": 60}}
              and [runs_on(idx, "v", d) for d in ("20261127", "20261130", "20261201", "20261213", "20261230")]
              == [60, 60, 90, 90, 90]
              and "::warning title=City timetable bridged::v: its new timetable starts 2026-12-01" in info["stdout"],
              repr((info.get("bridged"), [runs_on(idx, "v", d) for d in ("20261127", "20261130", "20261201")])))
        check("the bridged feed has its stops once and the old trips their shapes",
              len([r for r in idx["s"] if r[0].startswith("v:")]) == 2
              and all(t[5] >= 0 for t in idx["t"] if idx["o"][idx["s"][t[2][0]][3]][0] == "v"),
              repr((idx["s"], idx["feed"])))
        check("the other feed is as it was", runs_on(idx, "w", "20261128") == runs_on(before, "w", "20261128") == 60)
        bridged_bytes = out.read_bytes()
        # The next rebuild has the bridged index as its previous one: the
        # same November days again, byte for byte.
        shutil.copy(out, prev_dir / out.name)
        for d in base.glob("city-shapes-*"):
            if not (prev_dir / d.name).exists():
                shutil.copytree(d, prev_dir / d.name)
        info, _idx = build(bridge=prev_dir / out.name)
        check("a rebuild on the bridged index bridges the same days, byte for byte",
              out.read_bytes() == bridged_bytes and info["bridged"]["v"]["trips"] == 60, repr(info.get("bridged")))
        # The guard sees the new zip on its own: the old trips it bridges
        # must not hide a broken new zip (20 trips of 60, refused unbridged),
        # neither before nor from the day it begins.
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=20))
        for day in ("20261127", "20261201"):
            out.write_bytes(previous_bytes)
            err = raises(lambda day=day: build(today=day, bridge=prev_dir / out.name))
            check(f"a broken new zip that starts later is refused, bridged or not (today {day})",
                  isinstance(err, IndexGuardError) and "v 20 trips vs 60" in str(err), repr(err))
        # The next build has the bridged index as its previous one: its
        # bridged November trips are not the yardstick of December's zip
        # (50 trips against December's 90 pass, against 60 + 90 they would
        # not), and November is bridged again.
        out.write_bytes(bridged_bytes)
        shutil.copy(out, prev_dir / out.name)
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=50))
        info, idx = build(bridge=prev_dir / out.name)
        check("on a bridged previous index the new zip is guarded against the trips from its first day",
              info["bridged"].get("v", {}).get("trips") == 60
              and [runs_on(idx, "v", d) for d in ("20261128", "20261201")] == [60, 50],
              repr((info.get("bridged"), [runs_on(idx, "v", d) for d in ("20261128", "20261201")])))
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=40))
        out.write_bytes(bridged_bytes)
        err = raises(lambda: build(bridge=prev_dir / out.name))
        check("on a bridged previous index a shrunk new zip is still refused",
              isinstance(err, IndexGuardError) and "v 40 trips vs 90" in str(err), repr(err))
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=90))
        # Without a bridge given, the index in place (its shapes next to it).
        out.write_bytes(previous_bytes)
        info, idx = build()
        check("without BRIDGE_ENV the index in place bridges", runs_on(idx, "v", "20261129") == 60
              and set(info.get("bridged") or {}) == {"v"}, repr(info.get("bridged")))
        # Once December has come, nothing is bridged.
        out.write_bytes(previous_bytes)
        info, idx = build(today="20261201", bridge=prev_dir / out.name)
        check("on the new zip's first day nothing is bridged", info["bridged"] == {}
              and runs_on(idx, "v", "20261130") == 0, repr(info["bridged"]))
        # A zip of which some services run already: a weekday service from 1
        # December (90 trips) next to a weekend one (30 trips) and a night
        # line (2 trips) valid since the summer. Its first service day is
        # not after today, but the weekdays before 1 December need the
        # previous index; the weekend, which the new zip has, does not.
        def mixed_feed(weekday_from: str, removed: str = "", others_from: str = "20260601") -> dict[str, str]:
            files = dated_feed("20260601", "20261230", trips=122)
            days = "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            files["calendar.txt"] = days + (f"WD,1,1,1,1,1,0,0,{weekday_from},20261230\n"
                                            f"WE,0,0,0,0,0,1,1,{others_from},20261230\n"
                                            f"NI,1,1,1,1,1,1,1,{others_from},20261230\n")
            files["trips.txt"] = "route_id,service_id,trip_id,shape_id\n" + "".join(
                f"R1,{'WD' if i < 90 else 'WE' if i < 120 else 'NI'},T{i},SH1\n" for i in range(122))
            if removed:
                files["calendar_dates.txt"] = "service_id,date,exception_type\n" + "".join(
                    f"{sv},{d},2\n" for d in removed.split(",") for sv in ("WD", "WE", "NI"))
            return files

        # Friday 27 November, the weekend, Monday 30, Tuesday 1 December, Saturday 5.
        mixed_days = ("20261127", "20261128", "20261129", "20261130", "20261201", "20261205")
        gtfs_zip(base / "v.zip", mixed_feed("20261201"))
        out.write_bytes(previous_bytes)
        info, idx = build(bridge=prev_dir / out.name)
        check("a new zip with some services valid already keeps the previous trips on the days its main service"
              " does not run yet, and lists no departure twice",
              info["bridged"] == {"v": {"from": "20261201", "until": "20261130", "trips": 60}}
              and [runs_on(idx, "v", d) for d in mixed_days] == [60, 32, 32, 60, 92, 32]
              and "::warning title=City timetable bridged::v: its new timetable starts 2026-12-01" in info["stdout"],
              repr((info["bridged"], [runs_on(idx, "v", d) for d in mixed_days])))
        # A start_date in the past whose first days calendar_dates.txt
        # removes: the same.
        gtfs_zip(base / "v.zip", mixed_feed("20261126", "20261126,20261127,20261128,20261129,20261130", "20261126"))
        out.write_bytes(previous_bytes)
        info, idx = build(bridge=prev_dir / out.name)
        check("a new zip whose first days are removed in calendar_dates.txt is bridged over them",
              info["bridged"] == {"v": {"from": "20261201", "until": "20261130", "trips": 60}}
              and [runs_on(idx, "v", d) for d in mixed_days] == [60, 60, 60, 60, 92, 32],
              repr((info["bridged"], [runs_on(idx, "v", d) for d in mixed_days])))
        # A cut that stays: what the new zip says now is what runs (the
        # guard judges how much of it may go), no old trips next to it.
        gtfs_zip(base / "v.zip", dated_feed("20261101", "20261230", trips=40))
        out.write_bytes(previous_bytes)
        info, idx = build(bridge=prev_dir / out.name)
        check("a reduced timetable that already runs is not bridged",
              info["bridged"] == {} and runs_on(idx, "v", "20261128") == 40, repr(info["bridged"]))
        # One day without service in a zip that ran before it (a holiday).
        gtfs_zip(base / "v.zip", mixed_feed("20261101", "20261130"))
        out.write_bytes(previous_bytes)
        info, idx = build(bridge=prev_dir / out.name)
        check("a day off of a timetable that already runs is not bridged",
              info["bridged"] == {} and runs_on(idx, "v", "20261130") == 0, repr(info["bridged"]))
        # The same on the first Saturday after its start_date: no earlier
        # Saturday shows that it runs, the workdays before do.
        gtfs_zip(base / "v.zip", mixed_feed("20261123", "20261128", "20261123"))
        out.write_bytes(previous_bytes)
        info, idx = build(bridge=prev_dir / out.name)
        check("a holiday on the first Saturday of a timetable that already runs is not bridged",
              info["bridged"] == {} and [runs_on(idx, "v", d) for d in mixed_days] == [92, 0, 32, 92, 92, 32],
              repr((info["bridged"], [runs_on(idx, "v", d) for d in mixed_days])))
        # A seasonal feed between seasons (Kecskemét's narrow gauge from
        # April): the previous index starts in the future as well.
        gtfs_zip(base / "v.zip", dated_feed("20270410", "20271031", extra="20270411"))
        out.unlink()
        build()
        shutil.copy(out, prev_dir / out.name)
        for d in base.glob("city-shapes-*"):
            if not (prev_dir / d.name).exists():
                shutil.copytree(d, prev_dir / d.name)
        info, idx = build(bridge=prev_dir / out.name)
        check("a seasonal feed whose previous index starts in the future too is left as it is",
              info["bridged"] == {} and runs_on(idx, "v", "20270411") == 60, repr(info["bridged"]))
        # A previous index whose shapes folder is missing: a ::warning::,
        # and the build goes on without the bridge.
        gtfs_zip(base / "v.zip", dated_feed("20261101", "20261213"))
        out.unlink()
        build()
        lone = Path(tmp) / "lone"
        lone.mkdir()
        shutil.copy(out, lone / out.name)
        gtfs_zip(base / "v.zip", dated_feed("20261201", "20261230", trips=90))
        info, idx = build(bridge=lone / out.name)
        check("a previous index without its shapes folder: warned, not bridged",
              info["bridged"] == {} and "::warning title=City timetable not bridged::v:" in info["stdout"],
              repr((info["bridged"], info["stdout"])))
    finally:
        bci.CITY_FEEDS = real_feeds

# ---- a service with no running day --------------------------------------
# Szeged's zip has a tenth of its trips on such services. They counted as
# running for ever: once the zip's last day passed they were the "running"
# trips the ended timetable was missed by, and no index was built any more.
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    feed = city_feed(trips=60, end="20270106")
    feed["trips.txt"] += "".join(f"R1,NEVER,N{i}\n" for i in range(30)) + "R1,ONCE,O0\nR1,GONE,G0\n"
    feed["calendar.txt"] += "NEVER,0,0,0,0,0,0,0,20260901,20270106\nONCE,0,0,0,0,0,0,0,20260901,20270106\n"
    # GONE has a removed day alone: no day it runs on either.
    feed["calendar_dates.txt"] = "service_id,date,exception_type\nONCE,20270102,1\nGONE,20270102,2\n"
    feed["stop_times.txt"] += "".join(
        f"{tid},10:00:00,10:00:00,1,1\n{tid},11:00:00,11:00:00,2,2\n"
        for tid in [f"N{i}" for i in range(30)] + ["O0", "G0"])
    said = io.StringIO()
    with contextlib.redirect_stderr(said):
        loaded = gc.load_parts(gtfs_zip(base / "f.zip", feed), lambda *_a: True, op_id="szeged", op_name="Szeged")
    check("a trip that has no day it runs on is left out of the index",
          [len(p["t"]) for p in loaded] == [61] and "31 trips" in said.getvalue(),
          repr(([len(p["t"]) for p in loaded], said.getvalue())))
    # The published index still has them: built before they were left out.
    old = part("szeged", 60, "20270106")
    old["c"].append(["0000000", "20260901", "20270106"])
    old["a"].append([])
    old["r"].append([])
    old["t"] = old["t"] + [[1, "1", [0, 1], [600, 660], 3, -1]] * 70
    out = base / "city-index.json.gz"
    write_index([old, part("pecs", 80)], out, with_operators=True)
    for day in ("20270106", "20270107", "20270301"):
        check(f"trips that never run do not count as running on {day}",
              gc.operator_running_trips_of(gc.read_index(out), day).get("szeged", 0) == (60 if day == "20270106" else 0),
              repr(gc.operator_running_trips_of(gc.read_index(out), day)))
    err = raises(lambda: bci.guard_feeds(out, [part("szeged", 60, "20270106"), part("pecs", 80)], set(), today="20270107"))
    check("a zip whose last day has passed does not stop the build for its trips that never run", err is None, repr(err))

    # Under 50 running trips all are compared: the ones left out are no loss.
    few = part("urom", 20)
    few["c"].append(["0000000", "20260901", FAR_END])
    few["a"].append([])
    few["r"].append([])
    few["t"] = few["t"] + [[1, "1", [0, 1], [600, 660], 3, -1]] * 80
    out.unlink()
    write_index([few, part("pecs", 80)], out, with_operators=True)
    err = raises(lambda: bci.guard_feeds(out, [part("urom", 20), part("pecs", 80)], set()))
    check("a small feed without its trips that never run is not refused for them", err is None, repr(err))
    lone = base / "volan-index.json.gz"
    write_index([few], lone, with_operators=False)
    err = raises(lambda: write_index([part("urom", 20)], lone, with_operators=False))
    check("nor a whole index without them", err is None, repr(err))

# ---- a small town's corrected zip ----------------------------------------
# While two timetables were joined the index had both one's trips: under 50
# running ones all trips were compared, and the next whole zip looked cut.
with tempfile.TemporaryDirectory() as tmp:
    out = Path(tmp) / "city-index.json.gz"
    joined = part("urom", 30, "20270104")
    joined["c"].append(["1111111", "20270105", "20271231"])
    joined["a"].append([])
    joined["r"].append([])
    joined["t"] = joined["t"] + [[1, "1", [0, 1], [500, 510], 3, -1]] * 28
    write_index([joined, part("pecs", 80)], out, with_operators=True)

    def corrected(trips: int, today: str = "20270114") -> BaseException | None:
        return raises(lambda: bci.guard_feeds(out, [part("urom", trips), part("pecs", 80)], set(), today=today))

    check("a small town's new zip is taken when as many trips run as before", corrected(28) is None, repr(corrected(28)))
    check("a small town's cut zip is still refused", isinstance(corrected(9), IndexGuardError), repr(corrected(9)))

# build_city_index and pages_timetables import served_index from the
# integration's package folder themselves: in a process that imported
# gtfs_compact before and put sys.path back since (pytest's
# monkeypatch.syspath_prepend, tests/test_weekly_timetables.py), the
# folder gtfs_compact added is gone again.
_order = subprocess.run([sys.executable, "-c", (
    "import sys\n"
    f"sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})\n"
    "saved = list(sys.path)\n"
    "import gtfs_compact\n"
    "sys.path[:] = saved\n"
    "for name in ('served_index', 'gtfs_feed', 'build_city_index', 'pages_timetables'):\n"
    "    sys.modules.pop(name, None)\n"
    "import build_city_index, pages_timetables\n"
    "print(build_city_index.feed_date is pages_timetables.feed_date)\n")],
    capture_output=True, text=True, timeout=60)
check("build_city_index and pages_timetables import after gtfs_compact's sys.path entry was taken back",
      _order.returncode == 0 and _order.stdout.strip() == "True", _order.stderr[-600:])
# pages_timetables on its own, with gtfs_compact and mav_pages_site (which
# adds the package folder too) imported before and sys.path put back: only
# its own entry finds served_index (a test importing it alone after the
# MÁV site tests, say).
_alone = subprocess.run([sys.executable, "-c", (
    "import sys\n"
    f"sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})\n"
    "saved = list(sys.path)\n"
    "import gtfs_compact, mav_pages_site\n"
    "sys.path[:] = saved\n"
    "for name in ('served_index', 'pages_timetables'):\n"
    "    sys.modules.pop(name, None)\n"
    "import pages_timetables\n"
    "print(pages_timetables.head_feed.__module__, pages_timetables.HEAD_BYTES > 0)\n")],
    capture_output=True, text=True, timeout=60)
check("pages_timetables imports alone after gtfs_compact's and mav_pages_site's sys.path entries were taken back",
      _alone.returncode == 0 and _alone.stdout.strip() == "served_index True", _alone.stderr[-600:])

if failed:
    sys.exit(1)
print("index guard tests passed")
