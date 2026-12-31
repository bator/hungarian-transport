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
    PLATFORM_SPLIT_M,
    IndexGuardError,
    download_feed,
    allowed_missing,
    early_start,
    load_env_files,
    load_parts,
    open_csv,
    open_gtfs_zip,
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
# is_helykozi tells the intercity agency by its name, and the lines below
# four digits (the Budapest agglomeration's 3-digit ones) are known by that
# alone: 445 such lines in December 2026. Far fewer means the agency was
# renamed or its lines went to another one, and they would turn up as a
# town network's in the city index.
MIN_REGIONAL_LINES = 200
# HUNGARIAN_TRANSPORT_ALLOW_MISSING takes this (or "all") once the lines
# have really left the feed.
REGIONAL_ID = "volan-regional"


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


def refuse_regrouped(zpath: Path, *, min_lines: int = MIN_REGIONAL_LINES) -> None:
    """Refuse a Volán zip with fewer than min_lines intercity lines below
    four digits (MIN_REGIONAL_LINES). Both indexes split the feed by the
    agency's name, so both ask this before they take it."""
    if not min_lines or allowed_missing() & {REGIONAL_ID, "all"}:
        return
    with open_gtfs_zip(zpath) as z:
        agencies = {(a.get("agency_id") or "").strip(): a.get("agency_name") or "" for a in open_csv(z, "agency.txt")}
        intercity = {aid for aid, name in agencies.items() if is_helykozi(name)}
        lines = {
            short
            for r in open_csv(z, "routes.txt")
            if (r.get("agency_id") or "").strip() in intercity
            and (short := (r.get("route_short_name") or "").strip())
            and not re.fullmatch(r"\d{4}", short)
        }
    if len(lines) >= min_lines:
        return
    why = f"{len(lines)} lines below four digits, expected at least {min_lines}" if intercity else "no such agency"
    raise IndexGuardError(
        f"refusing {zpath.name}: the Helyközi agency's lines are not where they were ({why}); "
        f"check is_helykozi, or set HUNGARIAN_TRANSPORT_ALLOW_MISSING={REGIONAL_ID} if they left the feed"
    )


def _refuse_early(parts: list[dict], out: Path, today: str) -> None:
    """Refuse a zip put up before its timetable begins (early_start, also
    when a few of its services run already) while the index in place still
    has departures: the new index would show next to none until then. The
    same zip is taken from its first day on (IndexGuardError.until)."""
    begins, days = early_start(parts, read_index(out) or {}, today)
    if not days:
        return
    first = datetime.strptime(begins, "%Y%m%d").date()
    raise IndexGuardError(
        f"refusing to replace {out.name}: the new timetable starts on {first}, the one in place still runs",
        until=(first - timedelta(days=1)).strftime("%Y%m%d"),
    )


def build_index(
    zpath: Path,
    out: Path,
    *,
    min_trips: int = MIN_TRIPS,
    min_regional: int = MIN_REGIONAL_LINES,
    today: str | None = None,
) -> dict:
    today = today or date.today().strftime("%Y%m%d")
    parts = load_parts(
        zpath,
        include_long,
        op_id="volan",
        op_name="Volán",
        prefix="",
        place_far_m=PLATFORM_SPLIT_M,
    )
    trips = sum(len(p["t"]) for p in parts)
    if trips < min_trips:
        raise IndexGuardError(f"refusing to write {out.name}: {trips} trips, expected at least {min_trips}")
    refuse_regrouped(zpath, min_lines=min_regional)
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
