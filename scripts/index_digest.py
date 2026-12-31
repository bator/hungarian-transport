#!/usr/bin/env python3
"""Content digest of a compact GTFS index, independent of row order.

The weekly release compares the rebuilt indexes with the latest release's.
Two builds of the same feed may list stops, trips, operators and shapes in
another order (builders before the sorted trip order did, depending on
PYTHONHASHSEED), and the shapes folder is named after that order. The digest
resolves every reference (a trip's stops, service and shape, a stop's
operator) and sorts what is left, so it changes only with the timetable.

The MÁV index (mav-index.json.gz: "st" stations, "p" polylines, "n" trains
and "l" lines, each a list of variants) is resolved the same way: every
variant becomes its polyline and its stations, in the index's own variant
order (the card takes the first variant that serves both stations). Its
gzip header carries the build time, so the file bytes differ every build.

Usage: index_digest.py INDEX.json.gz...  prints "<digest>  <path>" per index.
The shapes folder an index names ("sh") is read from next to the index; an
index whose shapes cannot be read fails (exit 1), so the caller treats it as
changed.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import sys
from pathlib import Path


def _shapes(index: Path, sh: dict | None) -> dict[int, str]:
    if not sh:
        return {}
    folder = index.parent / str(sh["dir"])
    n = int(sh["n"])
    out: dict[int, str] = {}
    for k in range(n):
        with gzip.open(folder / f"{k:02d}.json.gz", "rt", encoding="utf-8") as fh:
            for pos, enc in enumerate(json.load(fh)["p"]):
                out[pos * n + k] = enc
    return out


def canonical_mav(idx: dict) -> dict:
    stations = idx.get("st") or []
    polylines = idx.get("p") or []

    def variants(rows: list) -> list:
        return [[polylines[v[0]], [stations[i] for i in v[1]], *v[2:]] for v in rows]

    # Its timetable (mav_timetable.py) comes in one order for one feed; an
    # index built before it had one keeps the digest it had.
    timetable = {k: idx[k] for k in ("ts", "tc", "tr", "tp", "tm", "tt") if k in idx}
    return {
        **timetable,
        "v": idx.get("v"),
        "feed": idx.get("feed"),
        "n": {k: variants(v) for k, v in sorted((idx.get("n") or {}).items())},
        "l": {k: variants(v) for k, v in sorted((idx.get("l") or {}).items())},
    }


def canonical(index: Path) -> dict:
    with gzip.open(index, "rt", encoding="utf-8") as fh:
        idx = json.load(fh)
    if "st" in idx and "t" not in idx:
        return canonical_mav(idx)
    shapes = _shapes(index, idx.get("sh"))
    ops = [list(o) for o in idx.get("o") or []]
    coords = idx.get("g") or []
    places = idx.get("pp") or []
    stops = []
    for i, row in enumerate(idx.get("s") or []):
        stop = list(row[:3])
        if len(row) > 3:
            stop.append(ops[row[3]][0])
        if len(row) > 4:
            # The feed's own id of a stop that kept an older id: realtime
            # matches on it, so a change is a change to ship.
            stop.append(row[4])
        stop.extend(coords[2 * i: 2 * i + 2])
        stops.append(stop)
    cal, added, removed = idx.get("c") or [], idx.get("a") or [], idx.get("r") or []
    trips = []
    for t in idx.get("t") or []:
        sv = t[0]
        trip = [
            cal[sv],
            sorted(added[sv]) if sv < len(added) else [],
            sorted(removed[sv]) if sv < len(removed) else [],
            t[1],
            [stops[p][0] for p in t[2]],
            t[3],
            *t[4:5],
        ]
        if len(t) > 5:
            trip.append(shapes[t[5]] if t[5] is not None and t[5] >= 0 else None)
        if len(t) > 6:
            # The trip_id the realtime feeds use: a feed that renamed its
            # trips is a change to ship, or live data stops matching.
            trip.append(t[6])
        if len(t) > 7:
            # Its waits and set-down-only calls (gtfs_compact._trip_calls).
            # A call's far platform by its place, not by its number.
            trip.append([*t[7][:3], *([v if k % 2 == 0 else places[2 * v: 2 * v + 2] for k, v in enumerate(far)]
                                      for far in t[7][3:])])
        trips.append(json.dumps(trip, ensure_ascii=False, separators=(",", ":")))
    return {
        "v": idx.get("v"),
        "feed": sorted(filter(None, str(idx.get("feed") or "").split(";"))),
        "o": sorted(ops),
        "s": sorted(json.dumps(s, ensure_ascii=False, separators=(",", ":")) for s in stops),
        "t": sorted(trips),
        # Old stop ids saved cards still name: a change is one to ship.
        "al": sorted(
            json.dumps([a[0], stops[a[1]][0]], ensure_ascii=False)
            for a in idx.get("al") or []
            if isinstance(a, list) and len(a) == 2 and isinstance(a[1], int) and 0 <= a[1] < len(stops)
        ),
    }


def digest(index: Path) -> str:
    body = json.dumps(canonical(index), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: index_digest.py INDEX.json.gz...", file=sys.stderr)
        return 2
    status = 0
    for arg in argv:
        try:
            print(f"{digest(Path(arg))}  {arg}")
        except (OSError, ValueError, KeyError, IndexError, TypeError, EOFError) as err:
            print(f"error {arg}: {type(err).__name__}: {err}", file=sys.stderr)
            status = 1
    return status


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
