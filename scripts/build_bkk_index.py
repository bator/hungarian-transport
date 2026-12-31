#!/usr/bin/env python3
"""Build bkk-index.json.gz: BKK's whole timetable, for the departures the
integration shows while neither FUTÁR nor mavplusz.hu can be reached.

BKK's GTFS is 55 MB zipped, 400 MB of it stop_times.txt: too much for a Home
Assistant on a Raspberry Pi to read. Its trips repeat, so grouped they are
about half a megabyte:

  "v", "feed"      as in the Volán and city indexes ("bkk:2928.20261230")
  "s": stops       [stop_id, name, parent station or ""]
  "h": headsigns
  "r": routes      [route_id, short name, GTFS route_type, color, text color]
  "c": services    [first day (YYYYMMDD), days as a hex number: bit n is n
                    days after the first] (mav_timetable.py)
  "p": patterns    [[stop index, …]] and, only where there are any, the
                    positions nobody may board at and alight at
  "m": times       [[departure, …]] per call, in minutes after the trip's
                    first one, and, only where the trip waits at a stop, the
                    arrivals
  "t": groups      [route, headsign, pattern, times, service, [first
                    departures, in minutes from noon minus 12 hours, …]]

fallback_departure.py reads it; the browser never does. The daily Pages
workflow builds and publishes it once a week with the latest stable
release's copy of this script (pages_timetables.py EXTRA); a release ships
the index of its day in the integration's zip (release.yml).
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from datetime import date
from itertools import groupby
from pathlib import Path

from gtfs_compact import INDEX_SCHEMA, IndexGuardError, download_feed

# gtfs_compact puts the integration's package folder on sys.path.
_PKG = Path(__file__).resolve().parent.parent / "custom_components" / "hungarian_transport"
if str(_PKG) not in sys.path:
    sys.path.insert(1, str(_PKG))
import gtfs_feed  # noqa: E402
import mav_timetable  # noqa: E402

GTFS_URL = "https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip"
OUT = Path("bkk-index.json.gz")
# The feed of 30 December 2026 has 240,376 trips. Far fewer means a broken
# or truncated feed, not a timetable change.
MIN_TRIPS = 50_000


class _Table(dict):
    """Value -> its position in the table, a new one appended."""

    def ref(self, value: object) -> int:
        return self.setdefault(value, len(self))


def _services(feed: gtfs_feed.Feed) -> dict[str, tuple[str, str]]:
    """service_id -> its days, (first day, hex number); none that never runs."""
    days = mav_timetable.Collector()
    for row in feed.rows("calendar.txt"):
        days.calendar(row)
    for row in feed.rows("calendar_dates.txt"):
        days.calendar_date(row)
    return {sid: (row[0], row[1]) for sid, row in days.services().items() if row is not None}


def _ended(services: list[tuple[str, str]], today: date) -> bool:
    """Whether no service runs on today or later."""
    for first, mask in map(mav_timetable.service_days, services):
        if (today - first).days < mask.bit_length():
            return False
    return True


def build(zpath: Path, *, schema: int = INDEX_SCHEMA, min_trips: int = MIN_TRIPS, today: date | None = None) -> dict:
    """The index of the GTFS zip (or folder) at zpath."""
    with gtfs_feed.Feed(zpath) as feed:
        version = gtfs_feed.feed_version(feed)
        services = _services(feed)
        kinds: dict[str, tuple] = {}
        for row in feed.rows("routes.txt"):
            name = row.get("route_short_name") or row.get("route_long_name") or ""
            kind = row.get("route_type") or ""
            kinds[row.get("route_id") or ""] = (
                row.get("route_id") or "", name, int(kind) if kind.isdecimal() and len(kind) <= 4 else None,
                (row.get("route_color") or "").upper(), (row.get("route_text_color") or "").upper(),
            )
        trips = {
            row["trip_id"]: (row.get("route_id") or "", row.get("service_id") or "", row.get("trip_headsign") or "")
            for row in feed.rows("trips.txt") if row.get("trip_id")
        }
        names = {
            row["stop_id"]: (row["stop_id"], row.get("stop_name") or "", row.get("parent_station") or "")
            for row in feed.rows("stops.txt") if row.get("stop_id")
        }
        stops, headsigns, routes, days, patterns, times = (_Table() for _ in range(6))
        groups: dict[tuple[int, int, int, int, int], list[int]] = {}
        done: set[str] = set()
        # stop_times.txt has each trip's rows together: one trip in memory
        # at a time, not eight million rows.
        for tid, rows in groupby(feed.rows("stop_times.txt"), key=lambda row: row.get("trip_id") or ""):
            if tid in done:
                raise IndexGuardError(f"stop_times.txt has the rows of trip {tid} in two places")
            done.add(tid)
            route, sid, headsign = trips.get(tid, ("", "", ""))
            if route not in kinds or sid not in services:
                continue
            calls = []
            for row in rows:
                dep = mav_timetable.minutes(row.get("departure_time") or row.get("arrival_time") or "")
                arr = mav_timetable.minutes(row.get("arrival_time") or row.get("departure_time") or "")
                if dep is not None and arr is not None and row.get("stop_id") in names:
                    calls.append((int(row.get("stop_sequence") or 0), row["stop_id"], dep,
                                  row.get("pickup_type") == "1", row.get("drop_off_type") == "1", arr))
            calls.sort(key=lambda call: call[0])
            if len(calls) < 2:
                continue
            start = calls[0][2]
            # Nobody boards at the last stop or alights at the first anyway.
            no_board = tuple(i for i, call in enumerate(calls[:-1]) if call[3])
            no_alight = tuple(i for i, call in enumerate(calls) if call[4] and i)
            # Nor does it matter when a trip came to its first stop or leaves
            # its last.
            leaves = (*(call[2] - start for call in calls[:-1]), calls[-1][5] - start)
            comes = (0, *(call[5] - start for call in calls[1:]))
            key = (
                routes.ref(kinds[route]),
                headsigns.ref(headsign),
                patterns.ref((tuple(stops.ref(names[call[1]]) for call in calls), no_board, no_alight)),
                times.ref((leaves,) if comes == leaves else (leaves, comes)),
                days.ref(services[sid]),
            )
            groups.setdefault(key, []).append(start)
    kept = sum(map(len, groups.values()))
    if kept < min_trips:
        raise IndexGuardError(f"refusing to write {OUT.name}: {kept} trips, expected at least {min_trips}")
    if _ended(list(days), today or date.today()):
        raise IndexGuardError(f"refusing to write {OUT.name}: the timetable has ended")
    return {
        "v": schema,
        "feed": f"bkk:{version or ''}",
        "s": [list(stop) for stop in stops],
        "h": list(headsigns),
        "r": [list(route) for route in routes],
        "c": [list(service) for service in days],
        "p": [[list(p) for p in (pattern if pattern[1] or pattern[2] else pattern[:1])] for pattern in patterns],
        "m": [[list(row) for row in profile] for profile in times],
        "t": [[*key, sorted(starts)] for key, starts in groups.items()],
    }


def write(index: dict, out: Path) -> int:
    """The index gzipped at out, the same bytes for the same feed; its size."""
    raw = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(gzip.compress(raw, compresslevel=9, mtime=0))
    tmp.replace(out)
    return out.stat().st_size


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--schema", type=int, default=INDEX_SCHEMA,
                    help="the index schema to write (the published manifest's; default this checkout's)")
    ap.add_argument("--zip", type=Path, default=Path("budapest_gtfs.zip"),
                    help="BKK's GTFS; downloaded there when missing")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args(argv)
    if not args.zip.exists():
        print("downloading", GTFS_URL)
        download_feed(GTFS_URL, args.zip)
    index = build(args.zip, schema=args.schema)
    size = write(index, args.out)
    print("wrote", args.out, {"feed": index["feed"], "trips": sum(len(g[5]) for g in index["t"]),
                              "stops": len(index["s"]), "bytes": size})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
