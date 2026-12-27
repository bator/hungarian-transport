#!/usr/bin/env python3
"""Build the compact Volán GTFS index used by Hungarian transport: the
intercity routes (4-digit coach lines and every other "Helyközi" route)."""
from __future__ import annotations

import os
import re
import sys
import urllib.parse
from datetime import date, datetime, timedelta
from pathlib import Path

from gtfs_compact import (
    IndexGuardError,
    calendar_start,
    download_feed,
    load_env_files,
    load_parts,
    read_index,
    write_index,
)

# MÁV's announced home of the Volán feed; the KTI address served the same
# zip before it and is the fallback. VOLAN_GTFS_URL (environment, .env or
# the repository variable in CI) replaces the first; the fallback stays.
GTFS_URL = "https://opendata.utas.hu/public-gtfs/volanbusz_gtfs.zip"
FALLBACK_URL = "https://gtfs.kti.hu/public-gtfs/volanbusz_gtfs.zip"
URL_ENV = "VOLAN_GTFS_URL"
OUT = Path("volan-index.json.gz")
# The KTI feed has about 46,000 coach trips (September 2026). Far fewer means
# a broken or truncated feed, not a timetable change.
MIN_TRIPS = 10_000


def is_helykozi(agency: str) -> bool:
    """The feed's intercity agency ("MÁV Személyszállítási Zrt. - Helyközi
    busz"), not one of its town networks."""
    low = (agency or "").lower()
    return "helyközi" in low or "helykozi" in low


def include_long(short: str, agency: str, _aid: str) -> bool:
    """Every intercity route: the 4-digit coach lines, and the rest of the
    Helyközi agency, the Budapest agglomeration's 3-digit lines (318
    Budapest - Fót - Veresegyház - Erdőkertes, issue #121) among them. The
    city index takes exactly the others (build_city_index.include_volan_local),
    so a route of the feed is in one of the two and never in both."""
    return bool(re.fullmatch(r"\d{4}", short)) or (bool(short) and is_helykozi(agency))


def _refuse_early(parts: list[dict], out: Path, today: str) -> None:
    """Refuse a zip whose first service day is after today while the index
    in place still has departures: the publisher put its next timetable up
    early, and the new index would show none until it begins. The same zip is
    taken from that day on (IndexGuardError.until)."""
    starts = [day for day in (calendar_start(p, today) for p in parts) if day]
    if not starts or min(starts) <= today:
        return
    now = calendar_start(read_index(out) or {}, today)
    if not now or now > today:
        return
    first = datetime.strptime(min(starts), "%Y%m%d").date()
    raise IndexGuardError(
        f"refusing to replace {out.name}: the new timetable starts on {first}, the one in place still runs",
        until=(first - timedelta(days=1)).strftime("%Y%m%d"),
    )


def build_index(zpath: Path, out: Path, *, min_trips: int = MIN_TRIPS, today: str | None = None) -> dict:
    today = today or date.today().strftime("%Y%m%d")
    parts = load_parts(
        zpath,
        include_long,
        op_id="volan",
        op_name="Volán",
        prefix="",
    )
    trips = sum(len(p["t"]) for p in parts)
    if trips < min_trips:
        raise IndexGuardError(f"refusing to write {out.name}: {trips} trips, expected at least {min_trips}")
    _refuse_early(parts, out, today)
    return write_index(parts, out, with_operators=False, today=today)


def volan_urls(primary: str = GTFS_URL, fallback: str = FALLBACK_URL) -> list[str]:
    """The Volán feed URLs to try in order: VOLAN_GTFS_URL or primary, then
    fallback (once).

    An http:// address is given as https://, the way it is fetched: the
    Volán feed has no plain-http allowance, and the local updater's HEAD and
    download (download_zip, https only) must ask the same URL, or an http
    override is never downloaded and the fallback's zip comes every day."""
    load_env_files()
    override = (os.environ.get(URL_ENV) or "").strip()
    urls = []
    for url in (override or primary, fallback):
        parsed = urllib.parse.urlparse(url or "")
        urls.append(parsed._replace(scheme="https").geturl() if parsed.scheme == "http" else url)
    return list(dict.fromkeys(u for u in urls if u))


def download_volan(dest: Path, urls: list[str] | None = None) -> str:
    """Download the Volán zip from the first URL that works; that URL."""
    last: Exception | None = None
    for url in urls or volan_urls():
        if last is not None:
            print(f"warn Volán GTFS: {type(last).__name__}; trying {url}", file=sys.stderr)
        try:
            print("downloading", url)
            download_feed(url, dest)
            return url
        except Exception as err:
            last = err
    raise last or RuntimeError("no Volán GTFS URL")


def main() -> None:
    zpath = Path("volanbusz_gtfs.zip")
    if not zpath.exists():
        download_volan(zpath)
    info = build_index(zpath, OUT)
    print("wrote", OUT, info)


if __name__ == "__main__":
    main()
