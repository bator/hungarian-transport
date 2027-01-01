#!/usr/bin/env python3
"""Sanity checks for the compact GTFS builder. No live downloads."""
from __future__ import annotations

import contextlib
import gzip
import http.client
import http.server
import io
import json
import math
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gtfs_compact as gc  # noqa: E402
from build_city_index import CITY_FEEDS  # noqa: E402
from gtfs_compact import (  # noqa: E402
    INDEX_SCHEMA,
    SHAPE_SHARDS,
    SHAPES_GRACE_S,
    SHAPES_RETIRED,
    assert_public_http_url,
    bare_version,
    index_shapes,
    simplify_shape,
    catalog_url,
    hm,
    load_parts,
    open_gtfs,
    prune_shapes,
    resolved_url,
    write_index,
)
from build_mav_index import _mav_module  # noqa: E402
from gtfs_feed import decode_polyline, encode_polyline  # noqa: E402  (gtfs_compact put it on sys.path)
from served_index import feed_date  # noqa: E402


def gtfs_zip(files: dict[str, str]) -> Path:
    tmp = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    tmp.close()
    path = Path(tmp.name)
    with zipfile.ZipFile(path, "w") as z:
        for name, body in files.items():
            z.writestr(name, body)
    return path


def check(name: str, ok: bool, detail: str = "") -> bool:
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    return ok


def main() -> int:
    failed = False
    failed |= not check("hm empty", hm("") is None)
    failed |= not check("hm short", hm("8") is None)
    failed |= not check("hm garbage", hm("ab:cd") is None)
    failed |= not check("hm overnight", hm("25:10:00") == 1510)
    failed |= not check("hm negative hour", hm("-1:10:00") is None)
    failed |= not check("hm minutes out of range", hm("08:60:00") is None and hm("08:-5:00") is None)
    failed |= not check("hm last minute of an hour", hm("08:59:00") == 539)

    # operator_ends: 20 trips on workdays to 30 October 2026 (a Friday), and
    # one a week more under a calendar that goes on to rest_until.
    def ends(rest_mask: str, rest_until: str, today: str) -> dict[str, str]:
        return gc.operator_ends({
            "o": [["x", "X"]], "s": [["1", "A", "", 0]],
            "c": [["1111100", "20260901", "20261030"], [rest_mask, "20260901", rest_until]],
            "a": [], "r": [], "t": [[0 if i else 1, "1", [0, 0]] for i in range(21)]}, today)

    failed |= not check("operator_ends: a weekend with next to no service at the calendar's end is no earlier end",
                        ends("0000001", "20261101", "20261010") == {"x": "20261101"})
    got = [ends("0000001", until, day)["x"] for until in ("20261206", "20991231") for day in ("20261010", "20261105")]
    failed |= not check("operator_ends: one trip a week that goes on is not the timetable, before its end nor after",
                        got == ["20261030"] * 4, str(got))
    failed |= not check("operator_ends: where only that trip is left, its own end",
                        ends("0000001", "20261206", "20261201") == {"x": "20261206"})

    ids = [f["id"] for f in CITY_FEEDS]
    failed |= not check("city feeds unique ids", len(ids) == len(set(ids)), str(ids))
    for expected in (
        "miskolc",
        "pecs",
        "szeged",
        "szombathely",
        "veszprem",
        "paks",
        "dombovar",
        "kecskemet-kisvasut",
        "budaors",
        "bahart",
        "hodmezovasarhely",
        "kaposvar",
        "kiskunhalas",
        "tatabanya",
        "varpalota",
        "debrecen",
        "kecskemet",
        "oroshaza",
        "mor",
        "urom",
        "budapest-siklo",
        "budapest-libego",
        "dunakeszi-komp",
        "szentendre-rev",
        "balaton-komp",
        "budapest-villamos-kiallas",
    ):
        failed |= not check(f"city feed {expected}", expected in ids)
    # Weekendbus: calendar ended 2025-12-31. GYSEV: its trains are in MÁV's feed.
    failed |= not check("weekendbus stays out", "weekendbus" not in ids)
    failed |= not check("gysev stays out", "gysev" not in ids)
    failed |= not check(
        "city feed ids are not Volán local ids (the guard groups volan-* as one feed)",
        not any(i.startswith("volan-") for i in ids),
        str(ids),
    )
    failed |= not check(
        "city feed names are 'Town — operator' (the card takes the town before ' — ')",
        all(len(f["name"].split(" — ")) == 2 and all(f["name"].split(" — ")) for f in CITY_FEEDS),
        str([f["name"] for f in CITY_FEEDS]),
    )

    os.environ["HUNGARIAN_TRANSPORT_SKIP_CATALOG"] = "1"
    bahart = next(f for f in CITY_FEEDS if f["id"] == "bahart")
    failed |= not check("bahart has public fallback", "menetbrand.com/download/bahart" in bahart["url"])
    failed |= not check("bahart url_env", bahart.get("url_env") == "BAHART_GTFS_URL")
    failed |= not check("bahart catalog_query", bahart.get("catalog_query") == "bahart")

    prev = os.environ.get("BAHART_GTFS_URL")
    os.environ["BAHART_GTFS_URL"] = "https://example.invalid/official.zip"
    try:
        failed |= not check(
            "bahart env override",
            resolved_url(bahart) == "https://example.invalid/official.zip",
        )
    finally:
        if prev is None:
            os.environ.pop("BAHART_GTFS_URL", None)
        else:
            os.environ["BAHART_GTFS_URL"] = prev
    failed |= not check("bahart falls back without env", resolved_url(bahart) == bahart["url"])

    szeged = next(f for f in CITY_FEEDS if f["id"] == "szeged")
    failed |= not check(
        "Szeged reads SZKT's own zip over https, then menetbrand's copy of it",
        list(gc.feed_urls(szeged)) == ["https://gtfs.szkt.hu/zipstore/szkt-szeged-hu.zip",
                                       "https://gtfs.menetbrand.com/download/szeged/"]
        and not szeged.get("insecure"),
        str(list(gc.feed_urls(szeged))),
    )
    failed |= not check("Szeged keeps only the SZKT agency, by id or name (its buses are volan-szeged)",
                        tuple(szeged.get("agencies") or ()) == ("SZKT", "Szegedi Közlekedési Kft."),
                        str(szeged.get("agencies")))
    pecs = next(f for f in CITY_FEEDS if f["id"] == "pecs")
    failed |= not check("Pécs is fetched over https", pecs["url"] == "https://mobilitas.biokom.hu/gtfs/"
                        and not pecs.get("insecure"), str(pecs))
    failed |= not check(
        "feed_urls: mirrors come after the URL, each address once",
        list(gc.feed_urls({"url": "https://a.example/f.zip",
                           "mirrors": ["https://b.example/f/", "https://a.example/f.zip", ""]}))
        == ["https://a.example/f.zip", "https://b.example/f/"],
    )

    files = {
        "agency.txt": "agency_id,agency_name\nA,Szeged - Local\n",
        "stops.txt": "stop_id,stop_name\n1,Alpha\n2,Beta\n",
        "routes.txt": "route_id,route_short_name,agency_id\nR1,12,A\n",
        "trips.txt": "route_id,service_id,trip_id\nR1,S1,T1\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS1,1,1,1,1,1,1,1,20200101,20991231\n",
        "calendar_dates.txt": "service_id,date,exception_type\nS1,20260101,1\nS1,20260102,2\nS1,20260103,99\n",
        # Interleaved trip ids and reversed stop_sequence — the parser must still
        # emit Alpha then Beta.
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T1,08:10:00,08:10:00,2,2\n"
            "T1,08:00:00,08:00:00,1,1\n"
        ),
    }
    zpath = gtfs_zip(files)
    try:
        parts = load_parts(zpath, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT")
        trip = parts[0]["t"][0]
        failed |= not check("stop_times sorted by sequence", trip[2] == [0, 1], str(trip))
        failed |= not check("minutes follow the sorted stops", trip[3] == [480, 490], str(trip[3]))
        failed |= not check("exception_type 1 is add", parts[0]["a"][0] == ["20260101"], str(parts[0]["a"]))
        failed |= not check("exception_type 2 is remove", parts[0]["r"][0] == ["20260102"], str(parts[0]["r"]))
        failed |= not check("unknown exception_type ignored", "20260103" not in parts[0]["a"][0] + parts[0]["r"][0])
        failed |= not check("route_type defaults to bus", trip[4] == 3, str(trip))

        # A spreadsheet export: a space after every comma, and a short row.
        # The card reads days.charAt(dow), so the mask must be seven clean digits.
        padded_files = dict(files)
        padded_files["calendar.txt"] = (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "S1, 1, 0, 1, 0, 1, 0, 0, 20200101, 20991231\n"
            "S2,1,1,1\n"
        )
        padded_files["calendar_dates.txt"] = "service_id,date,exception_type\nS1, 20260101, 1\nS1, 20260102, 2\n"
        pz = gtfs_zip(padded_files)
        try:
            pparts = load_parts(pz, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT")
            cal = pparts[0]["c"][0]
            failed |= not check("padded calendar values are stripped to a seven-day mask and clean dates",
                                cal == ["1010100", "20200101", "20991231"], str(cal))
            failed |= not check("padded calendar_dates values are stripped",
                                pparts[0]["a"][0] == ["20260101"] and pparts[0]["r"][0] == ["20260102"],
                                str((pparts[0]["a"], pparts[0]["r"])))
        finally:
            pz.unlink()

        tram_files = dict(files)
        tram_files["routes.txt"] = "route_id,route_short_name,agency_id,route_type\nR1,2,A,0\n"
        tz = gtfs_zip(tram_files)
        try:
            tparts = load_parts(tz, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT")
            failed |= not check("route_type 0 (tram) kept on the trip", tparts[0]["t"][0][4] == 0, str(tparts[0]["t"][0]))
            tout = Path(tempfile.mkdtemp()) / "tram.json.gz"
            write_index(tparts, tout, with_operators=True)
            tidx = json.loads(gzip.decompress(tout.read_bytes()))
            failed |= not check("write_index keeps route_type", tidx["t"][0][4] == 0 and tidx["v"] == 29, str(tidx["t"][0]))
        finally:
            tz.unlink()

        # GTFS lets routes.txt leave agency_id out when agency.txt has one
        # agency: the route is that agency's, by id and name, not op_name's.
        seen: list[tuple[str, str]] = []
        one_files = dict(files)
        one_files["agency.txt"] = "agency_id,agency_name\nSZKT,Szegedi Közlekedési Kft.\n"
        one_files["routes.txt"] = "route_id,route_short_name\nR1,2\n"
        onez = gtfs_zip(one_files)
        try:
            load_parts(onez, lambda short, agency, aid: seen.append((agency, aid)) or True, op_id="x", op_name="X")
        finally:
            onez.unlink()
        failed |= not check("a route without agency_id in a one-agency zip is that agency's",
                            seen == [("Szegedi Közlekedési Kft.", "SZKT")], str(seen))
        seen.clear()
        two_files = dict(one_files)
        two_files["agency.txt"] += "V,Volán\n"
        twoz = gtfs_zip(two_files)
        try:
            load_parts(twoz, lambda short, agency, aid: seen.append((agency, aid)) or True, op_id="x", op_name="X")
        finally:
            twoz.unlink()
        failed |= not check("a route without agency_id in a zip of two agencies is still no agency's",
                            seen == [("X", "")], str(seen))

        # SZKT's trolleybuses use the extended code 800 (the card's
        # gtfsRouteKind reads it as a trolleybus); it must reach the index
        # as it is, not fall back to a bus.
        trolley_files = dict(files)
        trolley_files["routes.txt"] = "route_id,route_short_name,agency_id,route_type\nR1,9,A,800\n"
        trz = gtfs_zip(trolley_files)
        try:
            trparts = load_parts(trz, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT")
            trout = Path(tempfile.mkdtemp()) / "trolley.json.gz"
            write_index(trparts, trout, with_operators=True)
            tridx = json.loads(gzip.decompress(trout.read_bytes()))
            failed |= not check("route_type 800 (trolleybus) reaches the index unchanged",
                                trparts[0]["t"][0][4] == 800 and tridx["t"][0][4] == 800, str(tridx["t"][0]))
        finally:
            trz.unlink()

        # Distinct stations named like jk_stop_8 must not collapse to one parent.
        rail_files = dict(files)
        rail_files["stops.txt"] = "stop_id,stop_name\njk_stop_8,Kiskunmajsa\njk_stop_9,Kecskemét KK\n"
        rail_files["stop_times.txt"] = (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T1,10:30:00,10:30:00,jk_stop_8,1\n"
            "T1,13:30:00,13:30:00,jk_stop_9,2\n"
        )
        rz = gtfs_zip(rail_files)
        try:
            rparts = load_parts(rz, lambda short, *_: bool(short), op_id="kisvasut", prefix="kisvasut:")
            failed |= not check("jk_stop_N stays two stations", len(rparts[0]["s"]) == 2, str(rparts[0]["s"]))
            failed |= not check("jk_stop_N keeps the trip", len(rparts[0]["t"]) == 1, str(rparts[0]["t"]))
        finally:
            rz.unlink()

        # Stop coordinates and shapes.txt end up in the index and its shapes folder.
        shape_files = dict(files)
        shape_files["stops.txt"] = "stop_id,stop_name,stop_lat,stop_lon\n1,Alpha,46.25000,20.14000\n2,Beta,46.26000,20.16000\n"
        shape_files["trips.txt"] = "route_id,service_id,trip_id,shape_id\nR1,S1,T1,SH1\n"
        # SH2 is split in two runs (ungrouped file); SH1 has a straight-line
        # midpoint that simplification must drop.
        shape_files["shapes.txt"] = (
            "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
            "SH1,46.25000,20.14000,1\nSH2,47.0,19.0,1\nSH1,46.25500,20.15000,2\n"
            "SH1,46.26000,20.16000,3\nSH2,47.1,19.1,2\n"
        )
        sz = gtfs_zip(shape_files)
        try:
            sparts = load_parts(sz, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT")
            sdir = Path(tempfile.mkdtemp())
            sout = sdir / "city-index.json.gz"
            sinfo = write_index(sparts, sout, with_operators=True)
            sidx = json.loads(gzip.decompress(sout.read_bytes()))
            folder = (sidx.get("sh") or {}).get("dir", "")
            failed |= not check("stop coordinates stored as 1e-5 degrees",
                                sidx["g"] == [4625000, 2014000, 4626000, 2016000], str(sidx["g"]))
            failed |= not check("trip points at shape 0", sidx["t"][0][5] == 0, str(sidx["t"][0]))
            failed |= not check("index head names its shapes folder",
                                index_shapes(sout) == folder and folder.startswith("city-shapes-"), folder)
            shards = sorted(p.name for p in (sdir / folder).iterdir())
            failed |= not check("shapes folder has every shard", len(shards) == SHAPE_SHARDS, str(len(shards)))
            shard0 = json.loads(gzip.decompress((sdir / folder / "00.json.gz").read_bytes()))
            pts = decode_polyline(shard0["p"][0])
            failed |= not check("straight midpoint simplified away", len(pts) == 2, str(pts))
            failed |= not check("only used shapes are written", sinfo["shapes"] == 1, str(sinfo))
            # A rebuild with other shapes swaps the folder. The old one stays
            # a day for dashboards that still hold the old index, then goes.
            shape_files["shapes.txt"] = shape_files["shapes.txt"].replace("46.26000,20.16000,3", "46.27000,20.17000,3")
            sz2 = gtfs_zip(shape_files)
            try:
                write_index(load_parts(sz2, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged — SZKT"),
                            sout, with_operators=True)
                new_folder = index_shapes(sout)
                folders = sorted(p.name for p in sdir.iterdir() if p.is_dir())
                failed |= not check("old shapes folder kept a day after swap",
                                    folders == sorted([folder, new_folder]) and new_folder != folder
                                    and (sdir / folder / "00.json.gz").is_file()
                                    and (sdir / folder / SHAPES_RETIRED).is_file()
                                    and not (sdir / new_folder / SHAPES_RETIRED).exists(), str(folders))
                (sdir / "city-shapes-0000000000.tmpab").mkdir()
                prune_shapes(sout, new_folder, now=time.time() + 3600)
                folders = sorted(p.name for p in sdir.iterdir() if p.is_dir())
                failed |= not check("an interrupted temp folder goes at once, the old one within the day stays",
                                    folders == sorted([folder, new_folder]), str(folders))
                prune_shapes(sout, new_folder, now=time.time() + SHAPES_GRACE_S + 1)
                folders = [p.name for p in sdir.iterdir() if p.is_dir()]
                failed |= not check("old shapes folder pruned once the day is over",
                                    folders == [new_folder], str(folders))
            finally:
                sz2.unlink()
        finally:
            sz.unlink()
        from gtfs_compact import load_shapes, open_gtfs_zip  # noqa: E402
        uz = gtfs_zip(shape_files)
        try:
            with open_gtfs_zip(uz) as z:
                ushapes = load_shapes(z)
            failed |= not check("ungrouped shape is read whole",
                                len(decode_polyline(ushapes.get("SH2", ""))) == 2, str(ushapes.get("SH2")))
        finally:
            uz.unlink()
        failed |= not check("simplify keeps a real corner",
                            len(simplify_shape([(47.0, 19.0), (47.001, 19.0), (47.001, 19.001)], 10)) == 3)

        volan_files = dict(files)
        volan_files["agency.txt"] = "agency_id,agency_name\nA,Szeged\n"
        volan_files["routes.txt"] = "route_id,route_short_name,agency_id\nR1,1,A\n"
        vz = gtfs_zip(volan_files)
        try:
            vparts = load_parts(vz, lambda short, *_: bool(short), split_agencies=True)
            failed |= not check(
                "volan local op_id is prefixed",
                vparts[0]["op_id"] == "volan-szeged",
                vparts[0]["op_id"],
            )
        finally:
            vz.unlink()

        out = Path(tempfile.mkdtemp()) / "idx.json.gz"
        info = write_index(parts, out, with_operators=True)
        failed |= not check("write_index emits trips", info["trips"] == 1)

        fat = {
            "v": 27,
            "s": [],
            "c": [],
            "a": [],
            "r": [],
            "t": [[0, "x", [0, 1], [1, 2]]] * 80,
        }
        fat_path = Path(tempfile.mkdtemp()) / "fat.json.gz"
        fat_path.write_bytes(gzip.compress(json.dumps(fat).encode("utf-8")))
        try:
            write_index(parts, fat_path, with_operators=True)
            failed |= not check("sanity threshold refuses a collapse", False, "wrote anyway")
        except RuntimeError as err:
            failed |= not check("sanity threshold refuses a collapse", "refusing" in str(err), str(err))
    finally:
        zpath.unlink()

    html = Path(tempfile.mkdtemp()) / "not.zip"
    html.write_text("<html>nope</html>")
    try:
        load_parts(html, lambda *_: True)
        failed |= not check("html rejected as zip", False)
    except Exception:
        failed |= not check("html rejected as zip", True)

    def url_ok(u: str) -> bool:
        try:
            assert_public_http_url(u)
            return True
        except ValueError:
            return False

    # Names resolve through a table, so the checks need no network; numeric
    # spellings go to the real getaddrinfo, which parses them without DNS.
    table = {
        "gtfs.kti.hu": ["193.6.200.73"],
        "internal.example": ["10.0.0.5"],
        "mixed.example": ["93.184.216.34", "192.168.1.9"],
        "mapped.example": ["::ffff:127.0.0.1"],
        "cgnat.example": ["100.64.12.1"],
        "nat64.example": ["64:ff9b::c106:c849"],
        "nat64-private.example": ["64:ff9b::a00:5"],
    }
    real_gai = socket.getaddrinfo

    def fake_gai(host, port, *args, **kwargs):
        if host in table:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in table[host]]
        if host.endswith(".example"):
            raise socket.gaierror(-2, "Name or service not known")
        return real_gai(host, port, *args, **kwargs)

    gc.socket.getaddrinfo = fake_gai
    try:
        failed |= not check("https public url allowed", url_ok("https://gtfs.kti.hu/file.zip"))
        failed |= not check("file scheme blocked", not url_ok("file:///config/www/x.zip"))
        failed |= not check("loopback blocked", not url_ok("http://127.0.0.1/x.zip"))
        failed |= not check("rfc1918 blocked", not url_ok("http://192.168.1.1/x.zip"))
        failed |= not check("supervisor host blocked", not url_ok("http://supervisor/core"))
        failed |= not check("decimal loopback blocked", not url_ok("http://2130706433/x.zip"))
        failed |= not check("hex loopback blocked", not url_ok("http://0x7f000001/x.zip"))
        failed |= not check("short loopback blocked", not url_ok("http://127.1/x.zip"))
        failed |= not check("octal loopback blocked", not url_ok("http://0177.0.0.1/x.zip"))
        failed |= not check("ipv4-mapped loopback blocked", not url_ok("http://[::ffff:127.0.0.1]/x.zip"))
        failed |= not check("link-local blocked", not url_ok("http://169.254.169.254/latest"))
        failed |= not check("name resolving to rfc1918 blocked", not url_ok("https://internal.example/x.zip"))
        failed |= not check("name with one private address blocked", not url_ok("https://mixed.example/x.zip"))
        failed |= not check("name resolving to mapped loopback blocked", not url_ok("https://mapped.example/x.zip"))
        failed |= not check("unresolvable name blocked", not url_ok("https://nope.example/x.zip"))
        failed |= not check("carrier-grade NAT literal blocked", not url_ok("http://100.64.0.1/x.zip"))
        failed |= not check("name resolving to carrier-grade NAT blocked", not url_ok("https://cgnat.example/x.zip"))
        failed |= not check("multicast blocked", not url_ok("http://224.0.1.1/x.zip"))
        failed |= not check("NAT64 of a public IPv4 allowed", url_ok("https://[64:ff9b::c106:c849]/x.zip"))
        failed |= not check("name resolving to NAT64 of a public IPv4 allowed", url_ok("https://nat64.example/x.zip"))
        failed |= not check("NAT64 of a private IPv4 blocked", not url_ok("https://nat64-private.example/x.zip"))
        failed |= not check("NAT64 of loopback blocked", not url_ok("https://[64:ff9b::7f00:1]/x.zip"))
        failed |= not check("IPv6 site-local blocked", not url_ok("https://[fec0::1]/x.zip"))
        failed |= not check("IPv6 documentation range blocked", not url_ok("https://[2001:db8::1]/x.zip"))
        handler = gc._PublicRedirectHandler()
        origin = urllib.request.Request("https://gtfs.kti.hu/a.zip")
        try:
            handler.redirect_request(origin, None, 302, "Found", {}, "http://127.1/x.zip")
            failed |= not check("redirect to loopback blocked", False)
        except ValueError:
            failed |= not check("redirect to loopback blocked", True)
        try:
            handler.redirect_request(origin, None, 302, "Found", {}, "https://internal.example/x.zip")
            failed |= not check("redirect to private name blocked", False)
        except ValueError:
            failed |= not check("redirect to private name blocked", True)
        moved = handler.redirect_request(origin, None, 302, "Found", {}, "https://gtfs.kti.hu/b.zip")
        failed |= not check("redirect to public host followed", moved is not None and moved.full_url.endswith("/b.zip"))
        # The same host losing https on a redirect is asked over https again;
        # nothing is ever fetched over plain http for an https feed.
        same = handler.redirect_request(origin, None, 302, "Found", {}, "HTTP://gtfs.kti.hu/b.zip")
        failed |= not check(
            "https redirected to plain http on the same host stays https",
            same is not None and same.full_url == "https://gtfs.kti.hu/b.zip", same and same.full_url,
        )
        try:
            handler.redirect_request(origin, None, 302, "Found", {}, "http://93.184.216.34/b.zip")
            failed |= not check("https redirected to plain http on another host refused", False)
        except ValueError as err:
            failed |= not check("https redirected to plain http on another host refused", "https required" in str(err), str(err))
        loose = gc._PublicRedirectHandler(allow_insecure=True)
        moved = loose.redirect_request(origin, None, 302, "Found", {}, "http://gtfs.kti.hu/b.zip")
        failed |= not check(
            "an insecure feed's same-host http redirect is asked over https first",
            moved is not None and moved.full_url == "https://gtfs.kti.hu/b.zip", moved and moved.full_url,
        )
        moved = loose.redirect_request(origin, None, 302, "Found", {}, "http://93.184.216.34/b.zip")
        failed |= not check(
            "plain http redirect to another host followed for an insecure feed",
            moved is not None and moved.full_url == "http://93.184.216.34/b.zip", moved and moved.full_url,
        )
        # dombovar.ptke.hu style: https://host/x -> http://host/x/ is asked
        # as https://host/x/, which redirects to http://host/x/ again.
        # Upgrading that once more would loop until urllib gives up.
        slash = urllib.request.Request("https://gtfs.kti.hu/gtfs/")
        moved = loose.redirect_request(slash, None, 301, "Moved", {}, "http://gtfs.kti.hu/gtfs/")
        failed |= not check(
            "an https address redirecting to itself over http is followed over http for an insecure feed",
            moved is not None and moved.full_url == "http://gtfs.kti.hu/gtfs/", moved and moved.full_url,
        )
        try:
            handler.redirect_request(slash, None, 301, "Moved", {}, "http://gtfs.kti.hu/gtfs/")
            failed |= not check("an https address redirecting to itself over http is refused for an https feed", False)
        except ValueError as err:
            failed |= not check("an https address redirecting to itself over http is refused for an https feed",
                                "https required" in str(err), str(err))

        # download_zip checks the scheme of the URL it was given and of the
        # one it ended up at, whatever its spelling.
        tiny = io.BytesIO()
        with zipfile.ZipFile(tiny, "w") as z:
            z.writestr("agency.txt", "agency_id\n")
        tiny_zip = tiny.getvalue()

        class FakeResp:
            def __init__(self, final: str):
                self.final = final
                self.headers = {"Content-Length": str(len(tiny_zip))}
                self.body = [tiny_zip, b""]

            def geturl(self) -> str:
                return self.final

            def read(self, _n: int) -> bytes:
                return self.body.pop(0)

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

        real_urlopen = gc._urlopen
        opened: list[tuple[str, bool]] = []
        final_url = {"u": ""}

        def fake_urlopen(req, timeout=120, *, allow_insecure=False):
            opened.append((req.full_url, allow_insecure))
            return FakeResp(final_url["u"] or req.full_url)

        gc._urlopen = fake_urlopen
        zdir = Path(tempfile.mkdtemp())
        try:
            def zip_err(u: str, **kw) -> BaseException | None:
                try:
                    gc.download_zip(u, zdir / "z.zip", **kw)
                except Exception as e:  # noqa: BLE001
                    return e
                return None

            err = zip_err("HTTP://gtfs.kti.hu/a.zip")
            failed |= not check("download_zip refuses an upper-case HTTP:// url", isinstance(err, ValueError) and not opened,
                                f"{err!r} {opened}")
            failed |= not check("download_zip takes plain http when allowed",
                                zip_err("http://gtfs.kti.hu/a.zip", allow_insecure=True) is None
                                and opened[-1] == ("http://gtfs.kti.hu/a.zip", True), repr(opened))
            final_url["u"] = "http://gtfs.kti.hu/moved.zip"
            (zdir / "z.zip").unlink(missing_ok=True)
            err = zip_err("https://gtfs.kti.hu/a.zip")
            failed |= not check("download_zip refuses an https download that ended on http",
                                isinstance(err, ValueError) and not (zdir / "z.zip").exists(), repr(err))
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                err = zip_err("https://gtfs.kti.hu/a.zip", allow_insecure=True)
            failed |= not check("an insecure feed redirected to http is downloaded, loudly",
                                err is None and "redirected to plain http" in stderr.getvalue(), repr(err))
            final_url["u"] = ""
            failed |= not check("download_zip over https", zip_err("https://gtfs.kti.hu/a.zip") is None
                                and opened[-1] == ("https://gtfs.kti.hu/a.zip", False), repr(opened))
            # The weekly Pages build: no plain http, whatever the feed allows.
            os.environ[gc.HTTPS_ONLY_ENV] = "1"
            try:
                opened.clear()
                err = zip_err("http://gtfs.kti.hu/a.zip", allow_insecure=True)
                failed |= not check(f"with {gc.HTTPS_ONLY_ENV}=1 download_zip refuses plain http even when allowed,"
                                    " before asking", isinstance(err, ValueError) and not opened, f"{err!r} {opened}")
                final_url["u"] = "http://gtfs.kti.hu/moved.zip"
                (zdir / "z.zip").unlink(missing_ok=True)
                err = zip_err("https://gtfs.kti.hu/a.zip", allow_insecure=True)
                failed |= not check(f"with {gc.HTTPS_ONLY_ENV}=1 an https download that ended on http is refused,"
                                    " for an insecure feed too, and the redirect handler is strict",
                                    isinstance(err, ValueError) and not (zdir / "z.zip").exists()
                                    and opened[-1] == ("https://gtfs.kti.hu/a.zip", False), f"{err!r} {opened}")
                final_url["u"] = ""
            finally:
                os.environ.pop(gc.HTTPS_ONLY_ENV, None)
        finally:
            gc._urlopen = real_urlopen

        # Plain http is upgraded; the fallback needs the feed's explicit say-so.
        zips: list[str] = []
        real_zip = gc.download_zip

        def fake_zip(u: str, dest: Path, **_kw) -> dict:
            zips.append(u)
            if u.startswith("https://"):
                raise OSError("no tls")
            dest.write_bytes(b"PK")
            return {"size": 2}

        gc.download_zip = fake_zip
        dest = Path(tempfile.mkdtemp()) / "feed.zip"
        try:
            err = None
            try:
                gc.download_feed("http://feed.example/f.zip", dest)
            except Exception as e:  # noqa: BLE001
                err = e
            failed |= not check(
                "http feed without insecure flag is not fetched over http",
                isinstance(err, RuntimeError) and zips == ["https://feed.example/f.zip"] and not dest.exists(),
                f"{err!r} {zips}",
            )
            zips.clear()
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                gc.download_feed("http://feed.example/f.zip", dest, allow_insecure=True)
            failed |= not check(
                "insecure feed falls back to http after https, loudly",
                zips == ["https://feed.example/f.zip", "http://feed.example/f.zip"]
                and dest.exists() and "insecure" in stderr.getvalue(),
                f"{zips} {stderr.getvalue()!r}",
            )
            zips.clear()
            dest.unlink(missing_ok=True)
            err = None
            try:
                gc.download_feed("HTTP://feed.example/f.zip", dest)
            except Exception as e:  # noqa: BLE001
                err = e
            failed |= not check(
                "an upper-case HTTP:// feed is upgraded, not fetched over http",
                isinstance(err, RuntimeError) and zips == ["https://feed.example/f.zip"] and not dest.exists(),
                f"{err!r} {zips}",
            )
            zips.clear()
            try:
                gc.download_feed("https://feed.example/f.zip", dest, allow_insecure=True)
                failed |= not check("https feed never downgrades", False)
            except OSError:
                failed |= not check("https feed never downgrades", zips == ["https://feed.example/f.zip"], str(zips))
            zips.clear()
            dest.unlink(missing_ok=True)
            os.environ[gc.HTTPS_ONLY_ENV] = "1"
            err = None
            try:
                with contextlib.redirect_stderr(io.StringIO()):
                    gc.download_feed("http://feed.example/f.zip", dest, allow_insecure=True)
            except Exception as e:  # noqa: BLE001
                err = e
            finally:
                os.environ.pop(gc.HTTPS_ONLY_ENV, None)
            failed |= not check(
                f"with {gc.HTTPS_ONLY_ENV}=1 an insecure feed whose https fails is not fetched over http, and the"
                " error says why",
                isinstance(err, RuntimeError) and zips == ["https://feed.example/f.zip"] and not dest.exists()
                and gc.HTTPS_ONLY_ENV in str(err), f"{err!r} {zips}",
            )
            failed |= not check(f"{gc.HTTPS_ONLY_ENV} is off unless set to 1/true/yes",
                                not gc.https_only() and gc.HTTPS_ONLY_ENV == "HUNGARIAN_TRANSPORT_HTTPS_ONLY")
        finally:
            gc.download_zip = real_zip
            dest.unlink(missing_ok=True)
        insecure_feeds = {f["id"] for f in CITY_FEEDS if f.get("insecure")}
        http_feeds = {f["id"] for f in CITY_FEEDS if f["url"].startswith("http://")}
        failed |= not check("only the http:// city feeds are marked insecure", insecure_feeds == http_feeds, str(http_feeds ^ insecure_feeds))
    finally:
        gc.socket.getaddrinfo = real_gai

    failed |= rebinding_checks()
    failed |= cut_download_checks()

    tags = (Path(__file__).resolve().parents[1] / "src" / "tags.js").read_text(encoding="utf-8")
    m = re.search(r"^export const INDEX_SCHEMA = (\d+);", tags, re.M)
    failed |= not check(
        "src/tags.js INDEX_SCHEMA matches scripts/gtfs_compact.py",
        m is not None and int(m.group(1)) == INDEX_SCHEMA,
        f"card {m.group(1) if m else None} vs builder {INDEX_SCHEMA}",
    )
    # The Mobility Database's hosted copy of any matching feed beats a
    # publisher URL, even one listed first.
    real_json, real_access = gc._http_json, gc._mdb_access
    gc._mdb_access = lambda: "token"
    gc._http_json = lambda *_a, **_k: [
        {"provider": "Bahart", "id": "mdb-1", "source_info": {"producer_url": "http://bahart.example/gtfs.zip"},
         "latest_dataset": {}},
        {"provider": "Balatoni Hajózási (Bahart)", "id": "mdb-2",
         "source_info": {"producer_url": "http://bahart.example/2.zip"},
         "latest_dataset": {"hosted_url": "https://files.mobilitydatabase.org/mdb-2/latest.zip"}},
        {"provider": "Other", "id": "mdb-3", "latest_dataset": {"hosted_url": "https://files.example/other.zip"}},
    ]
    try:
        failed |= not check("catalog prefers the hosted copy over a producer url",
                            gc._mdb_url("bahart") == "https://files.mobilitydatabase.org/mdb-2/latest.zip",
                            gc._mdb_url("bahart"))
        gc._http_json = lambda *_a, **_k: [
            {"provider": "Bahart", "id": "mdb-1", "status": "deprecated",
             "latest_dataset": {"hosted_url": "https://files.mobilitydatabase.org/mdb-1/latest.zip"}},
            {"provider": "Bahart", "id": "mdb-4", "status": "active",
             "latest_dataset": {"hosted_url": "https://files.mobilitydatabase.org/mdb-4/latest.zip"}},
        ]
        failed |= not check("catalog prefers an active feed over a deprecated one listed first",
                            gc._mdb_url("bahart") == "https://files.mobilitydatabase.org/mdb-4/latest.zip",
                            gc._mdb_url("bahart"))
        gc._http_json = lambda *_a, **_k: [
            {"provider": "Bahart", "id": "mdb-1", "source_info": {"producer_url": "https://bahart.example/gtfs.zip"}}]
        failed |= not check("catalog falls back to the producer url", gc._mdb_url("bahart") == "https://bahart.example/gtfs.zip")
    finally:
        gc._http_json, gc._mdb_access = real_json, real_access

    # _http_json: an API credential goes to the URL asked for only (not along
    # a redirect), and an answer past MAX_JSON is refused, not read whole.
    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self.body, self.asked = body, None

        def read(self, n: int = -1) -> bytes:
            self.asked = n
            return self.body if n < 0 else self.body[:n]

        def __enter__(self):
            return self

        def __exit__(self, *_exc) -> None:
            return None

    real_urlopen_json = urllib.request.urlopen
    seen: dict = {}

    def fake_json_urlopen(req, timeout=None):
        seen["req"] = req
        return seen.setdefault("resp", FakeResp(b'{"ok": 1}'))

    urllib.request.urlopen = fake_json_urlopen
    try:
        got = gc._http_json("https://api.example/x", headers={"apikey": "k1", "X-Other": "o"})
        req = seen["req"]
        failed |= not check("_http_json sends apikey unredirected",
                            got == {"ok": 1} and req.unredirected_hdrs.get("Apikey") == "k1"
                            and "Apikey" not in req.headers and req.headers.get("X-other") == "o",
                            repr((req.headers, req.unredirected_hdrs)))
        moved = urllib.request.HTTPRedirectHandler().redirect_request(
            req, None, 302, "Found", {}, "https://elsewhere.example/y")
        failed |= not check("a redirect of an _http_json request carries no apikey",
                            moved is not None and not moved.has_header("Apikey"),
                            repr(moved and moved.header_items()))
        seen.clear()
        gc._http_json("https://api.example/x", headers={"Authorization": "Bearer t"})
        failed |= not check("_http_json sends Authorization unredirected",
                            seen["req"].unredirected_hdrs.get("Authorization") == "Bearer t"
                            and not seen["req"].headers.get("Authorization"))
        failed |= not check("_http_json reads at most MAX_JSON + 1 bytes", seen["resp"].asked == gc.MAX_JSON + 1)
        seen.clear()
        seen["resp"] = FakeResp(b" " * (gc.MAX_JSON + 1))
        try:
            gc._http_json("https://api.example/x")
            too_big = False
        except ValueError:
            too_big = True
        failed |= not check("_http_json refuses an answer larger than MAX_JSON", too_big)
    finally:
        urllib.request.urlopen = real_urlopen_json

    # .env: `export KEY=…`, comments after a value, quotes; a `#` inside a
    # URL stays. The Home Assistant file wins over /config/.env.
    env_keys = ("T_EXPORTED", "T_COMMENT", "T_QUOTED", "T_SINGLE", "T_HASH", "T_EMPTY", "T_SET")
    saved_env = {k: os.environ.pop(k, None) for k in env_keys}
    env_file = Path(tempfile.mkdtemp()) / ".env"
    env_file.write_text(
        "export T_EXPORTED=https://a.example/x.zip\n"
        "T_COMMENT=https://b.example/y.zip?apikey=k  # keyed NAP URL\n"
        'T_QUOTED="a b" # spaced\n'
        "T_SINGLE='q # r'\n"
        "T_HASH=https://c.example/z#frag\n"
        "T_EMPTY= # nothing yet\n"
        "T_SET=from-file\n",
        encoding="utf-8",
    )
    os.environ["T_SET"] = "from-env"
    try:
        gc._parse_env_file(env_file)
        got_env = {k: os.environ.get(k) for k in env_keys}
        failed |= not check("an .env line parses export, comments and quotes", got_env == {
            "T_EXPORTED": "https://a.example/x.zip", "T_COMMENT": "https://b.example/y.zip?apikey=k",
            "T_QUOTED": "a b", "T_SINGLE": "q # r", "T_HASH": "https://c.example/z#frag", "T_EMPTY": "",
            "T_SET": "from-env",
        }, repr(got_env))
    finally:
        for k, v in saved_env.items():
            os.environ.pop(k, None)
            if v is not None:
                os.environ[k] = v
    saved_extra = os.environ.pop("HUNGARIAN_TRANSPORT_ENV", None)
    try:
        order = gc.env_candidates()
        failed |= not check(
            "/config/hungarian-transport/.env wins over the .env next to the scripts' folder",
            order[0] == Path("/config/hungarian-transport/.env")
            and order[1] == Path(gc.__file__).resolve().parent.parent / ".env", repr(order))
        os.environ["HUNGARIAN_TRANSPORT_ENV"] = str(env_file)
        failed |= not check("HUNGARIAN_TRANSPORT_ENV comes first", gc.env_candidates()[0] == env_file)
    finally:
        os.environ.pop("HUNGARIAN_TRANSPORT_ENV", None)
        if saved_extra is not None:
            os.environ["HUNGARIAN_TRANSPORT_ENV"] = saved_extra

    # A shape point that is not a coordinate is dropped, the last one too:
    # a trailing (0, 999) must not end the line, a NaN must not fail the feed.
    shape_zip = gtfs_zip({"shapes.txt": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                          "s1,47.0,19.0,1\ns1,47.01,19.01,2\ns1,47.02,19.02,3\ns1,0,999,4\n"
                          "s2,47.0,19.0,1\ns2,47.01,19.01,2\ns2,nan,19.03,3\n"
                          "s3,47.0,19.0,1\ns3,47.01,inf,2\ns3,47.02,19.02,3\ns3,47.03,19.03,nan\n"})
    try:
        with zipfile.ZipFile(shape_zip) as z:
            shape_lines = {k: decode_polyline(v) for k, v in gc.load_shapes(z).items()}
        failed |= not check(
            "non-finite and off-globe shape points are dropped, the last one included",
            set(shape_lines) == {"s1", "s2", "s3"}
            and shape_lines["s1"][-1] == (47.02, 19.02) and shape_lines["s2"][-1] == (47.01, 19.01)
            and shape_lines["s3"] == [(47.0, 19.0), (47.02, 19.02)]
            and all(-90 <= la <= 90 and -180 <= lo <= 180 for pts in shape_lines.values() for la, lo in pts),
            repr(shape_lines))
    except Exception as err:  # noqa: BLE001
        failed |= not check("non-finite and off-globe shape points are dropped, the last one included", False, repr(err))
    finally:
        shape_zip.unlink(missing_ok=True)

    # The zip check reads the first bytes, not a whole 100 MB feed.
    small = gtfs_zip({"stops.txt": "stop_id,stop_name\n1,A\n"})
    real_read_bytes = Path.read_bytes

    def no_read_bytes(self):
        raise AssertionError(f"{self} read whole")

    Path.read_bytes = no_read_bytes
    try:
        with gc.open_gtfs_zip(small) as z:
            failed |= not check("open_gtfs_zip reads only the head of the file", "stops.txt" in z.namelist())
    except AssertionError as err:
        failed |= not check("open_gtfs_zip reads only the head of the file", False, str(err))
    finally:
        Path.read_bytes = real_read_bytes
        small.unlink(missing_ok=True)

    import inspect
    cat_src = inspect.getsource(catalog_url)
    failed |= not check(
        "catalog prefers MDB HU filter over Transitland first hit",
        cat_src.find("_mdb_url") < cat_src.find("_transitland_url")
        and "_safe_http_url" in cat_src,
    )

    szf = (47.183611, 18.424722)
    mid = (47.3167, 18.7908)
    kel = (47.464444, 19.02)
    mav = _mav_module()
    chord = mav.RouteGrid([szf, kel])
    failed |= not check(
        "2-point chord misses an intermediate station",
        chord.gap(mid) > mav.STOP_TOLERANCE_M,
        str(round(chord.gap(mid))),
    )
    failed |= not check(
        "2-point chord passes its own end stations",
        chord.gap(szf) < 1 and chord.gap(kel) < 1,
    )

    stub_dir = Path(tempfile.mkdtemp()) / "official-chord"
    stub_dir.mkdir()
    (stub_dir / "agency.txt").write_text("agency_id,agency_name\nMAV,MÁV\n")
    (stub_dir / "routes.txt").write_text(
        "route_id,route_short_name,route_long_name,route_type\n"
        "R857,,IC 857 TÓPART,2\n"
    )
    (stub_dir / "trips.txt").write_text(
        "route_id,service_id,trip_id,shape_id\nR857,S1,T857,shp857\n"
    )
    (stub_dir / "stops.txt").write_text(
        "stop_id,stop_name,stop_lat,stop_lon\n"
        f"838,Székesfehérvár,{szf[0]},{szf[1]}\n"
        f"900,Martonvásár,{mid[0]},{mid[1]}\n"
        f"3640,Budapest-Kelenföld,{kel[0]},{kel[1]}\n"
    )
    (stub_dir / "stop_times.txt").write_text(
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T857,07:00:00,07:00:00,838,1\n"
        "T857,07:25:00,07:25:00,900,2\n"
        "T857,07:50:00,07:50:00,3640,3\n"
    )
    (stub_dir / "shapes.txt").write_text(
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
        f"shp857,{szf[0]},{szf[1]},0\n"
        f"shp857,{kel[0]},{kel[1]},1\n"
    )
    (stub_dir / "feed_info.txt").write_text("feed_publisher_name,feed_version\nMÁV,official-stub\n")
    stub_payload = mav.build(stub_dir)
    stub_var = (stub_payload["n"].get("857") or [[None, []]])[0]
    stub_geom = decode_polyline(stub_payload["p"][stub_var[0]]) if stub_var[0] is not None else []
    failed |= not check(
        "official 2-point chord replaced by stop sequence",
        stub_payload["_stats"]["stop_lines"] >= 1 and len(stub_geom) >= 3,
        f"stats={stub_payload['_stats']} npts={len(stub_geom)}",
    )

    rail_dir = Path(tempfile.mkdtemp()) / "pfaedle-out"
    rail_dir.mkdir()
    szf = (47.183611, 18.424722)
    kel = (47.464444, 19.02)
    npts = 41
    shape_rows = ["shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence"]
    for i in range(npts):
        t = i / (npts - 1)
        # A curving line (like the rails), so simplification keeps its bends.
        bend = 0.02 * math.sin(t * math.pi * 4)
        lat = szf[0] + (kel[0] - szf[0]) * t + bend
        lon = szf[1] + (kel[1] - szf[1]) * t
        shape_rows.append(f"shp857,{lat:.6f},{lon:.6f},{i}")
    (rail_dir / "agency.txt").write_text("agency_id,agency_name\nMAV,MÁV\n")
    (rail_dir / "routes.txt").write_text(
        "route_id,route_short_name,route_long_name,route_type\n"
        "R857,,IC 857 TÓPART,2\n"
    )
    (rail_dir / "trips.txt").write_text(
        "route_id,service_id,trip_id,shape_id\nR857,S1,T857,shp857\n"
    )
    (rail_dir / "stops.txt").write_text(
        "stop_id,stop_name,stop_lat,stop_lon\n"
        f"838,Székesfehérvár,{szf[0]},{szf[1]}\n"
        f"3640,Budapest-Kelenföld,{kel[0]},{kel[1]}\n"
    )
    (rail_dir / "stop_times.txt").write_text(
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T857,07:00:00,07:00:00,838,1\n"
        "T857,07:50:00,07:50:00,3640,2\n"
    )
    (rail_dir / "shapes.txt").write_text("\n".join(shape_rows) + "\n")
    (rail_dir / "feed_info.txt").write_text("feed_publisher_name,feed_version\nMÁV,test-pfaedle\n")
    try:
        with open_gtfs(rail_dir) as src:
            failed |= not check("open_gtfs directory", "shapes.txt" in src.namelist())
        idx_out = Path(tempfile.mkdtemp()) / "mav-index.json.gz"
        payload = mav.build(rail_dir)
        info = mav.write(payload, idx_out)
        idx = json.loads(gzip.open(idx_out).read())
        var = (idx["n"].get("857") or [[None, []]])[0]
        ix = var[0]
        geom = decode_polyline(idx["p"][ix]) if ix is not None else []
        failed |= not check("pfaedle dir indexes 857", ix is not None, str(idx.get("n")))
        failed |= not check(
            "variant lists its own stations",
            [idx["st"][i][0] for i in var[1]] == ["Székesfehérvár", "Budapest-Kelenföld"],
            str(var[1]),
        )
        failed |= not check(
            "pfaedle dir keeps the bends of its shape",
            len(geom) >= 5,
            f"npts={len(geom)} info={info}",
        )
        failed |= not check(
            "pfaedle dir spans Szfvár–Kelenföld",
            geom and abs(geom[0][0] - szf[0]) < 1e-3 and abs(geom[-1][1] - kel[1]) < 1e-3,
            str(geom[:1] + geom[-1:]),
        )
    finally:
        pass

    # audit_city_shapes: a stop beside its shape passes, one 400 m away and a
    # trip without a shape are reported, per operator.
    import audit_city_shapes as acs
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        shape_dir = base / "city-shapes-test"
        shape_dir.mkdir()
        line = [(46.2500, 20.1400), (46.2600, 20.1400), (46.2700, 20.1400)]
        with gzip.open(shape_dir / "00.json.gz", "wt", encoding="utf-8") as fh:
            json.dump({"v": 1, "p": [gc.encode_polyline(line)]}, fh)
        with gzip.open(shape_dir / "01.json.gz", "wt", encoding="utf-8") as fh:
            json.dump({"v": 1, "p": []}, fh)
        g = []
        for lat, lon in [(46.2500, 20.1405), (46.2650, 20.1400), (46.2700, 20.1452)]:
            g += [round(lat * 1e5), round(lon * 1e5)]
        idx = {
            "v": 29, "o": [["szeged", "Szeged"]], "g": g,
            "s": [["a", "Alfa", "", 0], ["b", "Béta", "", 0], ["c", "Céda", "", 0]],
            "sh": {"dir": "city-shapes-test", "n": 2},
            "t": [[0, "1", [0, 1], [0, 5], 3, 0], [0, "2", [1, 2], [0, 5], 3, 0], [0, "3", [0, 2], [0, 5], 3, 1],
                  [0, "4", [1, 0], [0, 5], 3, 0]],
        }
        with gzip.open(base / "city-index.json.gz", "wt", encoding="utf-8") as fh:
            json.dump(idx, fh)
        rep = acs.audit(base / "city-index.json.gz")
        op = rep["operators"].get("szeged", {})
        failed |= not check(
            "city shape audit: on route, off route, out of order, no shape",
            op.get("patterns") == 4 and op.get("ok") == 1 and op.get("off_route") == 1 and op.get("no_shape") == 1
            and op.get("out_of_order") == 1
            and any(w.get("stop") == "Céda" and 350 < w.get("m", 0) < 450 for w in rep["worst"]),
            json.dumps(op),
        )
        failed |= not check(
            "city shape audit: trips without a shape count as bad trips",
            op.get("trips_bad") == 3 and rep["total"]["trips_bad"] == 3
            and "(1/4 trips)" in acs.report_text(rep),
            json.dumps(rep["total"]),
        )
        loop = [(46.2598, 20.1408), (46.2610, 20.1390), (46.2580, 20.1380), (46.2575, 20.1400), (46.2598, 20.1408)]
        mars, tavasz = (46.2578, 20.1395), (46.2610, 20.1391)
        failed |= not check(
            "city shape audit: a loop may start past the trip's first stop",
            acs.ordered_miss([mars, tavasz], loop, 100.0) is None
            and acs.ordered_miss([mars, tavasz], loop[:-1], 100.0) is not None,
        )
        failed |= not check(
            "city shape audit: --min-ok fails a weak operator",
            acs.main([str(base / "city-index.json.gz"), "--min-ok", "0.9"]) == 1
            and acs.main([str(base / "city-index.json.gz")]) == 0,
        )
        # A short out-and-back whose ends are 80 m apart is no loop to walk
        # round; a long route closing within the tolerance is.
        k = 1 / (111320.0 * math.cos(math.radians(46.25)))
        u_turn = [(46.2500, 20.1400), (46.2500 + 300 / 110540.0, 20.1400),
                  (46.2500 + 300 / 110540.0, 20.1400 + 80 * k), (46.2500, 20.1400 + 80 * k)]
        open_end = [(46.25, 20.14), (46.27, 20.14), (46.27, 20.16), (46.25, 20.16), (46.25, 20.14 + 150 * k)]
        failed |= not check(
            "city shape audit: only a long shape with meeting ends is a loop",
            acs.is_loop(loop, 100.0) and not acs.is_loop(u_turn, 100.0) and not acs.is_loop(open_end, 100.0)
            and acs.is_loop(open_end[:-1] + [(46.25, 20.14 + 30 * k)], 100.0),
        )
        decoded: list[str] = []
        real_decode = acs.decode_polyline

        def counting_decode(enc: str):
            decoded.append(enc)
            return real_decode(enc)

        acs.decode_polyline = counting_decode
        try:
            acs.audit(base / "city-index.json.gz")
        finally:
            acs.decode_polyline = real_decode
        failed |= not check("city shape audit: a shape shared by three patterns is decoded once", len(decoded) == 1,
                            str(len(decoded)))
        # The Volán index has no operator list: its trips are one operator.
        volan = {k: v for k, v in idx.items() if k != "o"}
        volan["s"] = [row[:3] for row in idx["s"]]
        with gzip.open(base / "volan-index.json.gz", "wt", encoding="utf-8") as fh:
            json.dump(volan, fh)
        vrep = acs.audit(base / "volan-index.json.gz")
        failed |= not check("city shape audit: an index without operators reports as one",
                            list(vrep["operators"]) == ["volan"] and vrep["operators"]["volan"]["patterns"] == 4,
                            json.dumps(vrep["operators"]))

    # A platform far from its station keeps its own place (city builds only):
    # Szentes, Damjanich utca has platforms 3-4 on another street.
    far_files = {
        "agency.txt": "agency_id,agency_name\nA,Szentes\n",
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station\n"
            "hkir_9,Damjanich utca,46.670162,20.252863,1,\n"
            "hkir_9_1,Damjanich utca,46.669931,20.253118,,hkir_9\n"
            "hkir_9_3,Damjanich utca,46.672600,20.259211,,hkir_9\n"
            "hkir_8,Drahos utca,46.66,20.24,,\n"
        ),
        "routes.txt": "route_id,route_short_name,agency_id\nR3,3,A\nR1,1,A\n",
        "trips.txt": "route_id,service_id,trip_id\nR3,S1,T3\nR1,S1,T1\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nS1,1,1,1,1,1,1,1,20200101,20991231\n",
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T3,08:00:00,08:00:00,hkir_8,1\nT3,08:05:00,08:05:00,hkir_9_3,2\n"
            "T1,09:00:00,09:00:00,hkir_8,1\nT1,09:05:00,09:05:00,hkir_9_1,2\n"
        ),
    }
    fz = gtfs_zip(far_files)
    try:
        def place(parts, route):
            p = parts[0]
            trip = next(t for t in p["t"] if t[1] == route)
            i = trip[2][-1]
            return p["s"][i], (p["g"][2 * i] / 1e5, p["g"][2 * i + 1] / 1e5)
        merged = load_parts(fz, lambda short, *_: bool(short), op_id="szentes", prefix="szentes:")
        split = load_parts(fz, lambda short, *_: bool(short), op_id="szentes", prefix="szentes:",
                           split_platforms_m=gc.PLATFORM_SPLIT_M)
        m3, mll3 = place(merged, "3")
        s3, sll3 = place(split, "3")
        s1, sll1 = place(split, "1")
        failed |= not check(
            "without the split every platform is the station",
            m3[0] == "szentes:hkir_9" and abs(mll3[1] - 20.25286) < 1e-4, f"{m3} {mll3}",
        )
        failed |= not check(
            "a far platform keeps its own place, name and station number",
            s3[0] == "szentes:hkir_9_3" and s3[1] == "Damjanich utca" and s3[2] == "9"
            and abs(sll3[0] - 46.6726) < 1e-4 and abs(sll3[1] - 20.25921) < 1e-4,
            f"{s3} {sll3}",
        )
        failed |= not check(
            "a near platform is still the station",
            s1[0] == "szentes:hkir_9" and abs(sll1[1] - 20.25286) < 1e-4, f"{s1} {sll1}",
        )
    finally:
        fz.unlink(missing_ok=True)

    # A station without a position of its own, whose first platform listed is
    # the far one: the platforms that belong together stay the station.
    near = [(46.669931, 20.253118), (46.670300, 20.252700), (46.670100, 20.252500)]
    rows = ["stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station", "hkir_9,Damjanich utca,,,1,",
            "hkir_9_3,Damjanich utca,46.672600,20.259211,,hkir_9"]
    rows += [f"hkir_9_{n},Damjanich utca,{lat},{lon},,hkir_9" for n, (lat, lon) in zip((1, 2, 6), near)]
    rows += ["hkir_9_4,Kossuth tér,46.672700,20.259500,,hkir_9", "hkir_9_5,,46.667000,20.247000,,hkir_9",
             "hkir_8,Drahos utca,46.66,20.24,,"]
    trips = ["route_id,service_id,trip_id"]
    times = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence"]
    for n in (1, 2, 3, 4, 5, 6):
        trips.append(f"R{n},S1,T{n}")
        times += [f"T{n},08:00:00,08:00:00,hkir_8,1", f"T{n},08:05:00,08:05:00,hkir_9_{n},2"]
    fz = gtfs_zip({
        **far_files,
        "stops.txt": "\n".join(rows) + "\n",
        "routes.txt": "route_id,route_short_name,agency_id\n" + "".join(f"R{n},{n},A\n" for n in range(1, 7)),
        "trips.txt": "\n".join(trips) + "\n",
        "stop_times.txt": "\n".join(times) + "\n",
    })
    try:
        split = load_parts(fz, lambda short, *_: bool(short), op_id="szentes", prefix="szentes:",
                           split_platforms_m=gc.PLATFORM_SPLIT_M)
        got = {route: place(split, route) for route in "123456"}
        centre = (sum(ll[0] for ll in near) / 3, sum(ll[1] for ll in near) / 3)
        failed |= not check(
            "without its own position the station is its densest platforms, at their centroid",
            {got[r][0][0] for r in "126"} == {"szentes:hkir_9"}
            and abs(got["1"][1][0] - centre[0]) < 2e-5 and abs(got["1"][1][1] - centre[1]) < 2e-5,
            repr({r: got[r] for r in "126"}),
        )
        failed |= not check(
            "the far first platform is split off with the station number",
            got["3"][0] == ["szentes:hkir_9_3", "Damjanich utca", "9"], repr(got["3"]),
        )
        failed |= not check(
            "a split platform with a name of its own gets no station number",
            got["4"][0] == ["szentes:hkir_9_4", "Kossuth tér", ""], repr(got["4"]),
        )
        failed |= not check(
            "a split platform without a name takes the station's name and number",
            got["5"][0] == ["szentes:hkir_9_5", "Damjanich utca", "9"], repr(got["5"]),
        )
    finally:
        fz.unlink(missing_ok=True)

    # https -> http on the same host (a server adding a slash) is asked over
    # https again; to another host it is still refused.
    up = gc.upgrade_same_host_redirect
    failed |= not check(
        "same-host https->http redirect is upgraded, others are not",
        up("https://gtfs.menetbrand.com/download/tatabanya", "http://gtfs.menetbrand.com/download/tatabanya/")
        == "https://gtfs.menetbrand.com/download/tatabanya/"
        and up("https://dombovar.ptke.hu/gtfs", "http://dombovar.ptke.hu:80/gtfs/") == "https://dombovar.ptke.hu/gtfs/"
        and up("https://a.example/x", "http://b.example/x/") == "http://b.example/x/"
        and up("http://a.example/x", "http://a.example/x/") == "http://a.example/x/",
    )
    failed |= not check(
        "city feeds name their final https address (no redirect)",
        all(not re.search(r"menetbrand\.com/download/[a-z]+$|ptke\.hu/gtfs$", f["url"]) for f in CITY_FEEDS),
        str([f["url"] for f in CITY_FEEDS if "menetbrand" in f["url"] or "ptke" in f["url"]]),
    )

    failed |= determinism_checks()
    failed |= digest_checks()
    failed |= padded_feed_checks()
    failed |= version_mark_checks()
    failed |= untimed_stop_checks()
    failed |= call_checks()
    failed |= far_place_checks()
    failed |= frequency_checks()
    failed |= early_start_checks()

    return 1 if failed else 0


# Builds one feed into a Volán-style index and a city-style one (agencies
# split), then prints a digest of each decompressed index, its shapes folder
# name and the shard contents. Run in a child so PYTHONHASHSEED takes effect.
_DETERMINISM_CHILD = r'''
import gzip, hashlib, json, sys, zipfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import gtfs_compact as g
out = Path(sys.argv[2])
z = out / "feed.zip"
stops = "stop_id,stop_name,stop_lat,stop_lon\n" + "".join(
    f"S{i},Stop {i},47.{i:03d},19.{i:03d}\n" for i in range(20))
routes = "route_id,agency_id,route_short_name,route_type\nR1,A,1234,3\nR2,B,12,3\nR3,C,7,0\n"
trips = "route_id,service_id,trip_id,shape_id\n" + "".join(
    f"R{1 + i % 3},SV{i % 2},T{i},SH{i % 5}\n" for i in range(60))
st = "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "".join(
    f"T{i},08:{i:02d}:00,08:{i:02d}:00,S{i % 20},1\nT{i},09:{i:02d}:00,09:{i:02d}:00,S{(i + 3) % 20},2\n"
    for i in range(60))
shapes = "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n" + "".join(
    f"SH{k},47.{k}{j:02d},19.{j:03d},{j}\n" for k in range(5) for j in range(5))
cal = ("service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
       "SV0,1,1,1,1,1,0,0,20260101,20991231\nSV1,0,0,0,0,0,1,1,20260101,20991231\n")
agency = "agency_id,agency_name\nA,Volánbusz\nB,Volánbusz - Szeged\nC,Volánbusz - Pécs\n"
with zipfile.ZipFile(z, "w") as zf:
    for name, body in [("stops.txt", stops), ("routes.txt", routes), ("trips.txt", trips),
                       ("stop_times.txt", st), ("shapes.txt", shapes), ("calendar.txt", cal),
                       ("agency.txt", agency)]:
        zf.writestr(name, body)
res = {}
for name, kw, ops in [("volan-index.json.gz", {"op_id": "volan", "op_name": "Volán"}, False),
                      ("city-index.json.gz", {"split_agencies": True}, True)]:
    idx = out / name
    g.write_index(g.load_parts(z, lambda short, *_: bool(short), **kw), idx, with_operators=ops)
    sh = g.index_shapes(idx)
    shards = b"".join(gzip.decompress(p.read_bytes()) for p in sorted((out / sh).iterdir()))
    res[name] = [hashlib.sha256(gzip.decompress(idx.read_bytes())).hexdigest(), sh,
                 hashlib.sha256(shards).hexdigest(), len(json.loads(gzip.decompress(idx.read_bytes()))["t"])]
print(json.dumps(res, sort_keys=True))
'''


def determinism_checks() -> bool:
    """The same feed gives the same index bytes and shapes folder whatever
    PYTHONHASHSEED is: the weekly release compares decompressed indexes and
    would publish a new patch every week otherwise."""
    here = str(Path(__file__).resolve().parent)
    runs = []
    for seed in ("1", "2", "3"):
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, PYTHONHASHSEED=seed)
            proc = subprocess.run([sys.executable, "-c", _DETERMINISM_CHILD, here, tmp],
                                  env=env, capture_output=True, text=True, timeout=120)
            runs.append(proc.stdout.strip() if proc.returncode == 0 else "error: " + proc.stderr[-500:])
    first = json.loads(runs[0]) if not runs[0].startswith("error") else {}
    return not check(
        "same feed, different PYTHONHASHSEED: identical decompressed indexes, shapes folders and shards",
        len(set(runs)) == 1 and bool(first) and all(v[3] > 0 for v in first.values()),
        " | ".join(runs) if len(set(runs)) > 1 or not first else "",
    )



_SMALL_FEED = {
    "agency.txt": "agency_id,agency_name\nA,Szeged - Local\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\n1,Alpha,46.25,20.15\n2,Beta,46.26,20.16\n3,Gamma,46.27,20.17\n",
    "routes.txt": "route_id,route_short_name,agency_id\nR1,12,A\n",
    "trips.txt": "route_id,service_id,trip_id,shape_id\nR1,S1,T1,SH1\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                    "S1,1,1,1,1,1,0,0,20200101,20991231\n",
    "calendar_dates.txt": "service_id,date,exception_type\nS1,20261224,2\n",
    "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                      "T1,08:00:00,08:00:00,1,1\nT1,08:05:00,08:05:00,2,2\nT1,08:10:00,08:10:00,3,3\n",
    "shapes.txt": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                  "SH1,46.25,20.15,1\nSH1,46.26,20.16,2\nSH1,46.27,20.17,3\n",
}


def _parts_of(files: dict[str, str], **kw) -> list[dict]:
    z = gtfs_zip(files)
    try:
        return load_parts(z, lambda short, *_: bool(short), op_id="szeged", op_name="Szeged", **kw)
    finally:
        z.unlink(missing_ok=True)


def padded_feed_checks() -> bool:
    """An export with a space after every comma, and one before it, is the
    same feed: ids that do not match across files would leave no trip, and
    the index guard would then refuse every new zip of the feed."""
    def pad(body: str) -> str:
        lines = body.split("\n")
        return "\n".join([lines[0]] + [" , ".join(line.split(",")) if line else line for line in lines[1:]])

    plain = _parts_of(_SMALL_FEED)
    padded = _parts_of({k: pad(v) for k, v in _SMALL_FEED.items()})
    p = padded[0] if padded else {}
    return not check(
        "a feed padded with spaces around its commas gives the same part, shape and calendar included",
        bool(plain) and [{**q, "feed": ""} for q in plain] == [{**q, "feed": ""} for q in padded] and len(p.get("t") or []) == 1 and p["t"][0][5] == 0
        and p["c"] == [["1111100", "20200101", "20991231"]] and p["r"] == [["20261224"]],
        repr(padded),
    )


def version_mark_checks() -> bool:
    """A publisher that writes one version into every zip (Miskolc "1.3"),
    or none (Pécs): the index's feed must differ with the timetable, and only
    then, or Home Assistant takes the new one for the one it has."""
    def feed_of(version: str | None, **changed: str) -> str:
        info = {} if version is None else {"feed_info.txt": f"feed_publisher_name,feed_version\nX,{version}\n"}
        return _parts_of({**_SMALL_FEED, **info, **changed})[0]["feed"]

    later = {"calendar.txt": _SMALL_FEED["calendar.txt"].replace("20991231", "20981231")}
    failed = False
    for version in ("1.3", "2026", "20269999", None):
        first, again, new = feed_of(version), feed_of(version), feed_of(version, **later)
        failed |= not check(
            f"feed_version {version!r}: a new timetable changes the index's feed, the same one does not",
            first == again != new and bare_version(first) == bare_version(new) == (version or "")
            and feed_date(first) is None and ";" not in first and ":" not in first,
            repr((first, again, new)),
        )
    dated = feed_of("01799.20261230", **later)
    failed |= not check("a dated feed_version stays as it is", dated == "01799.20261230", repr(dated))
    return failed


def untimed_stop_checks() -> bool:
    """A stop between two timed ones without a time of its own (timepoint=0)
    stays in the pattern at an interpolated time; one before the first or
    after the last timed stop has nothing to interpolate from."""
    failed = False
    header = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint\n"
    files = dict(_SMALL_FEED, **{
        "stops.txt": _SMALL_FEED["stops.txt"] + "4,Delta,46.28,20.18\n5,Epsilon,46.29,20.19\n",
        "stop_times.txt": header + "T1,08:00:00,08:00:00,1,1,1\nT1,,,2,2,0\nT1,,,4,3,0\n"
                          "T1,08:09:00,08:09:00,3,4,1\nT1,,,5,5,0\n",
    })
    p = _parts_of(files)[0]
    names = [p["s"][i][1] for i in p["t"][0][2]]
    failed |= not check(
        "untimed stops between timed ones are kept at evenly spaced, rounded times",
        names == ["Alpha", "Beta", "Delta", "Gamma"] and p["t"][0][3] == [480, 483, 486, 489],
        repr((names, p["t"][0])),
    )
    lead = dict(files, **{"stop_times.txt": header + "T1,,,2,1,0\nT1,08:00:00,08:00:00,1,2,1\n"
                                                    "T1,08:10:00,08:10:00,3,3,1\n"})
    q = _parts_of(lead)[0]
    failed |= not check(
        "an untimed stop before the first timed one has no time to take and is left out",
        [q["s"][i][1] for i in q["t"][0][2]] == ["Alpha", "Gamma"] and q["t"][0][3] == [480, 490],
        repr(q["t"][0]),
    )
    failed |= not check(
        "a trip whose stops all have times is untouched",
        gc._interpolate_times([("1", 480), ("2", 485)]) == [("1", 480), ("2", 485)]
        and _parts_of(_SMALL_FEED)[0]["t"][0][3] == [480, 485, 490],
    )
    return failed


def call_checks() -> bool:
    """A trip's calls (_trip_calls): the minute is the departure of the last
    row that takes on, the arrival that of the first one that sets down, and
    the calls nobody boards or alights at are noted, a station's consecutive
    rows (its stands) being one call."""
    failed = False
    head = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
    stands = dict(_SMALL_FEED, **{
        "stops.txt": "stop_id,stop_name\n1,Alpha\n1_1,Alpha\n1_2,Alpha\n2,Beta\n2_1,Beta\n2_2,Beta\n3,Gamma\n4,Delta\n",
    })

    def rows(body: str) -> tuple[list[list], list[list]]:
        part = _parts_of(dict(stands, **{"stop_times.txt": head + body}))[0]
        return part["t"], part["s"]

    # Sets down at stand 1 at 15:59, takes on at stand 2 at 16:05.
    (trip,), _ = rows("T1,15:30:00,15:30:00,1,1,,1\nT1,15:59:00,15:59:00,2_1,2,1,0\n"
                      "T1,16:05:00,16:05:00,2_2,3,0,1\nT1,16:30:00,16:30:00,3,4,1,0\n")
    failed |= not check("a station's two stands are one call: it leaves from the boarding one, arrives at the other",
                        trip[2] == [0, 1, 2] and trip[3] == [930, 965, 990] and trip[7:] == [[[1, 6]]], str(trip))
    # The same past a stand that only takes on: the arrival is the next one's.
    (trip,), _ = rows("T1,15:30:00,15:30:00,1,1,,1\nT1,15:55:00,15:55:00,2_1,2,0,1\n"
                      "T1,15:59:00,16:05:00,2_2,3,0,0\nT1,16:30:00,16:30:00,3,4,1,0\n")
    failed |= not check("a pick-up-only stand before the one that sets down is not the arrival",
                        trip[3] == [930, 965, 990] and trip[7:] == [[[1, 6]]], str(trip))
    # The boarding stand comes first: the wait at the second one is no departure.
    (trip,), _ = rows("T1,08:00:00,08:00:00,1,1,,\nT1,08:10:00,08:10:00,2_1,2,0,0\n"
                      "T1,08:15:00,08:15:00,2_2,3,1,0\nT1,08:30:00,08:30:00,3,4,,\n")
    failed |= not check("a stand that only sets down does not move the departure", trip[3] == [480, 490, 510]
                        and len(trip) == 7, str(trip))
    (trip,), _ = rows("T1,18:00:00,18:00:00,1,1,,\nT1,19:00:00,19:15:00,2,2,,\nT1,19:40:00,19:50:00,3,3,,\n")
    failed |= not check("a wait at a stop keeps both times; the last call's minute is its arrival",
                        trip[3] == [1080, 1155, 1180] and trip[7:] == [[[1, 15]]], str(trip))
    (trip,), _ = rows("T1,08:00:00,08:00:00,1,1,0,1\nT1,08:10:00,08:12:00,2,2,1,0\nT1,08:20:00,08:20:00,3,3,0,1\n"
                      "T1,08:30:00,08:30:00,4,4,1,0\n")
    failed |= not check("a set-down-only and a pick-up-only call are noted, the trip's ends are not",
                        trip[3] == [480, 490, 500, 510] and trip[7:] == [[[], [1], [2]]], str(trip))
    (trip,), _ = rows("T1,08:00:00,08:00:00,1,1,,\nT1,08:10:00,08:10:00,2,2,3,2\nT1,08:20:00,08:20:00,3,3,,\n")
    failed |= not check("a call by arrangement (2, 3) takes on and sets down", len(trip) == 7, str(trip))
    # The realtime feeds name a trip by its first departure.
    (trip,), _ = rows("T1,06:00:00,06:00:00,1_1,1,,\nT1,06:04:00,06:04:00,1_2,2,,\nT1,06:30:00,06:30:00,3,3,,\n")
    failed |= not check("a first call from two stands keeps the trip's first departure",
                        trip[3] == [364, 390] and trip[7:] == [[[0, 4]]], str(trip))

    waits = dict(stands, **{
        "stop_times.txt": head + "T1,00:00:00,00:00:00,1,1,,\nT1,00:05:00,00:09:00,2,2,,\nT1,00:20:00,00:20:00,3,3,,\n",
        "frequencies.txt": "trip_id,start_time,end_time,headway_secs,exact_times\nT1,08:00:00,09:00:00,1800,0\n",
    })
    copies = sorted(_parts_of(waits)[0]["t"], key=lambda t: t[3])
    failed |= not check("a frequencies.txt copy keeps the waits",
                        [t[3] for t in copies] == [[480, 489, 500], [510, 519, 530]]
                        and all(t[7] == [[1, 4]] for t in copies), str(copies))
    # start_time is the first departure, though the first call's minute is
    # the later stand's.
    waits["stop_times.txt"] = head + ("T1,06:00:00,06:00:00,1_1,1,,\nT1,06:04:00,06:04:00,1_2,2,,\n"
                                      "T1,06:30:00,06:30:00,3,3,,\n")
    copies = sorted(_parts_of(waits)[0]["t"], key=lambda t: t[3])
    failed |= not check("a frequencies.txt copy whose first call is at two stands starts at the first one",
                        [t[3] for t in copies] == [[484, 510], [514, 540]]
                        and all(t[7] == [[0, 4]] for t in copies), str(copies))
    return failed


def far_place_checks() -> bool:
    """A Volán stand far from its stop (Bátonyterenye, Volánbusz telephely,
    668 m): the stop stays one stop, as released cards read it, and the calls
    there name the stand's place ("pp")."""
    import index_digest  # noqa: PLC0415

    failed = False
    head = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
    files = dict(_SMALL_FEED, **{
        "stops.txt": ("stop_id,stop_name,stop_lat,stop_lon\n"
                      "1,Alpha,47.90000,19.80000\n1_1,Alpha,47.90010,19.80010\n1_2,Alpha,47.90600,19.80000\n"
                      "2,Beta,48.00000,19.90000\n2_1,Beta,48.00700,19.90000\n2_2,Beta,48.00000,19.91000\n"
                      "3,Gamma,48.10000,19.95000\n3_1,Gamma,48.11000,19.95000\n"),
    })

    def part(body: str, **kw) -> dict:
        return _parts_of(dict(files, **{"stop_times.txt": head + body}), **kw)[0]

    near = "T1,08:00:00,08:00:00,1_1,1,,\nT1,08:30:00,08:30:00,3,2,,\n"
    far = "T1,08:00:00,08:00:00,1_2,1,,\nT1,08:30:00,08:30:00,3,2,,\n"
    limit = gc.PLATFORM_SPLIT_M
    got = part(far, place_far_m=limit)
    failed |= not check("a far stand's call names its place, the stop stays where and what it was",
                        got["s"] == part(far)["s"] and got["g"] == part(far)["g"]
                        and got["t"][0][7] == [[], [], [], [0, 0]] and got["pp"] == [4790600, 1980000],
                        f"{got['t']} {got['pp']}")
    for name, plain in (("a near stand's call names none", part(near, place_far_m=limit)),
                        ("without place_far_m no call names one", part(far))):
        failed |= not check(name, plain["pp"] == [] and len(plain["t"][0]) == 7, f"{plain['t']} {plain['pp']}")
    # Sets down at 2_1, takes on at 2_2: the call's minute is the latter's.
    # The last call is only arrived at.
    two = part("T1,08:00:00,08:00:00,1,1,,\nT1,08:20:00,08:20:00,2_1,2,1,0\nT1,08:25:00,08:25:00,2_2,3,0,1\n"
               "T1,08:40:00,08:40:00,3_1,4,,\n", place_far_m=limit)
    failed |= not check("a call at two far stands is at the one its minute is of",
                        two["t"][0][7] == [[1, 5], [], [], [1, 0, 2, 1]]
                        and two["pp"] == [4800000, 1991000, 4811000, 1995000], f"{two['t']} {two['pp']}")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "volan-index.json.gz"

        def written(*parts: dict) -> dict:
            gc.write_index(list(parts), out, with_operators=False, today="20260101", guard_total=False)
            return json.loads(gzip.decompress(out.read_bytes()))

        idx = written(got, two)
        rows = [[idx["pp"][2 * n:2 * n + 2] for n in t[7][3][1::2]] for t in idx["t"]]
        failed |= not check("the parts' places are numbered on in one index",
                            rows == [[[4790600, 1980000]], [[4800000, 1991000], [4811000, 1995000]]]
                            and got["t"][0][7][3] == [0, 0], f"{rows} {idx['pp']}")
        failed |= not check('an index without far stands has no "pp"', "pp" not in written(part(near, place_far_m=limit)))
        written(got)
        before = index_digest.digest(out)
        written(dict(got, pp=[4790700, 1980000]))
        moved = index_digest.digest(out)
        spare = dict(got, pp=[1, 1, *got["pp"]], t=[[*t[:7], [[], [], [], [0, 1]]] for t in got["t"]])
        written(spare)
        failed |= not check("the digest sees a stand that moved, not one numbered otherwise",
                            before != moved and index_digest.digest(out) == before)
    return failed


def early_start_checks() -> bool:
    """A zip valid from 4 January with one special day of full size before
    it: the day was taken for the begin, and every day after it left empty."""
    def feed(*services: tuple[int, str, str, str, str, str]) -> dict:
        """(trips, weekdays, first day, last day, days added, days removed)."""
        return {
            "c": [[days, first, last] for _n, days, first, last, _a, _r in services],
            "a": [a.split() for *_s, a, _r in services],
            "r": [r.split() for *_s, r in services],
            "t": [[sv] for sv, s in enumerate(services) for _ in range(s[0])],
        }

    old = feed((90, "1111100", "20260901", "20270630", "", ""), (40, "0000011", "20260901", "20270630", "", ""))
    workdays = (95, "1111100", "20270104", "20271231", "", "")
    weekend = (45, "0000011", "20270104", "20271231", "", "")
    until_begin = ["20261228", "20261229", "20261230", "20261231", "20270101", "20270102", "20270103"]
    failed = False
    for trips in (2, 60, 90):
        special = (trips, "0000000", "", "", "20261230", "")
        got = gc.early_start([feed(workdays, weekend, special)], old, "20261228")
        want = [d for d in until_begin if trips == 2 or d != "20261230"]
        failed |= not check(f"a special day of {trips} trips is not the begin of the timetable after it",
                            got == ("20270104", want), repr(got))
        # Asked on that day: still not begun.
        got = gc.early_start([feed(workdays, weekend, special)], old, "20261230")
        failed |= not check(f"nor on the special day itself ({trips} trips)", got[0] == "20270104", repr(got))
    # Several special days, each with a service of its own or all with one.
    for name, services in (
        ("two special days", [(95, "0000000", "", "", day, "") for day in ("20261229", "20261231")]),
        ("three special days of one service", [(95, "0000000", "", "", "20261229 20261230 20261231", "")]),
    ):
        full = {day for *_s, days, _r in services for day in days.split()}
        got = gc.early_start([feed(workdays, weekend, *services)], old, "20261228")
        failed |= not check(f"{name} are not the begin of the timetable after them",
                            got == ("20270104", [d for d in until_begin if d not in full]), repr(got))
    # A timetable of its own for the days between the holidays runs already:
    # the holiday after it is no day before the next one's begin.
    between = (95, "1111100", "20261228", "20261231", "", "")
    got = gc.early_start([feed(workdays, weekend, between)], old, "20261228")
    failed |= not check("the days after a short timetable that already runs are not bridged",
                        got == ("", []), repr(got))
    # A timetable that begins on the workday before a holiday goes on after it.
    began = feed((95, "1111100", "20261224", "20271231", "", "20261225"), (45, "0000011", "20261224", "20271231", "", "20261226"))
    got = gc.early_start([began], old, "20261224")
    failed |= not check("a holiday after the first workday of a timetable is not a day before its begin",
                        got == ("", []), repr(got))
    # A feed with a service of its own for each day, from the workday before
    # the holidays: none of them is a special day.
    days = ["20261224", "20261228", "20261229", "20261230", "20261231", "20270104"]
    daily = feed(*((95, "0000000", "", "", day, "") for day in days), (9, "0000000", "", "", "20261225", ""))
    got = gc.early_start([daily], old, "20261224")
    failed |= not check("in a feed of a service for each day the first full workday is the begin",
                        got == ("", []), repr(got))
    return failed


def frequency_checks() -> bool:
    """frequencies.txt (the Sikló, the Libegő, the Dunakeszi ferry): a trip
    runs from each window's start every headway while before its end, its
    own stop_times only giving the times between the stops."""
    failed = False
    freq = "trip_id,start_time,end_time,headway_secs,exact_times\n"
    files = dict(_SMALL_FEED, **{
        "trips.txt": _SMALL_FEED["trips.txt"] + "R1,S1,T2,SH1\n",
        # T1 is a template at 00:00 (as gy-mate.hu writes them), T2 a plain trip.
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                          "T1,00:00:00,00:00:00,1,1\nT1,00:01:35,00:01:35,2,2\nT1,00:04:00,00:04:00,3,3\n"
                          "T2,09:00:00,09:00:00,1,1\nT2,09:05:00,09:05:00,3,2\n",
        "frequencies.txt": freq + "T1,08:10:00,08:40:00,600,0\nT1,20:00:00,20:20:01,1200,1\n",
    })
    p = _parts_of(files)[0]
    times = sorted(t[3] for t in p["t"])
    failed |= not check(
        "a frequencies.txt trip runs every headway from start_time while before end_time",
        times == [[490, 491, 494], [500, 501, 504], [510, 511, 514], [540, 545],
                  [1200, 1201, 1204], [1220, 1221, 1224]],
        repr(times),
    )
    failed |= not check(
        "every copy keeps the trip's route and shape",
        all(t[1] == "12" and t[5] == 0 for t in p["t"]) and len(p["shapes"]) == 1,
        repr(p["t"]),
    )
    fast = dict(files, **{"frequencies.txt": freq + "T1,10:00:00,10:30:00,20,0\n"})
    q = _parts_of(fast)[0]
    starts = sorted(t[3][0] for t in q["t"] if len(t[3]) == 3)
    failed |= not check(
        f"a headway under {gc.FREQUENCY_MIN_HEADWAY_S} s (Libegő: 20 s) is listed every {gc.FREQUENCY_MIN_HEADWAY_S // 60} minutes",
        starts == list(range(600, 630, gc.FREQUENCY_MIN_HEADWAY_S // 60)),
        repr(starts),
    )
    dead = dict(files, **{"frequencies.txt": freq + "T1,10:00:00,09:00:00,600,0\nT1,10:00:00,11:00:00,0,0\n"})
    r = _parts_of(dead)[0]
    failed |= not check(
        "a frequencies.txt trip whose windows cannot run is not kept at its template time",
        [t[3] for t in r["t"]] == [[540, 545]],
        repr(r["t"]),
    )
    a = _parts_of(files)
    b = _parts_of(files)
    failed |= not check("frequency expansion gives the same part every time", a == b)
    return failed


def _digest_part(op: str, reverse: bool = False, late: int = 0) -> dict:
    shapes = [encode_polyline([(47.1, 19.1), (47.2, 19.2 + k / 10)]) for k in range(3)]
    trips = [[k % 2, str(k), [0, 1], [480 + k, 490 + k + late], 3, k % 3] for k in range(6)]
    part = {"op_id": op, "op_name": op.title(), "feed": f"{op}-v1",
            "s": [[f"{op}:1", "A", "1"], [f"{op}:2", "B", "2"]], "g": [4710000, 1910000, 4720000, 1920000],
            "shapes": shapes, "c": [["1111100", "20260101", "20991231"], ["0000011", "20260101", "20991231"]],
            "a": [[], ["20261224"]], "r": [["20261225"], []], "t": trips}
    if reverse:
        # Same timetable, every list in another order (stops, services,
        # shapes, trips), as an older builder may have written it.
        part["s"] = part["s"][::-1]
        part["g"] = [4720000, 1920000, 4710000, 1910000]
        part["shapes"] = shapes[::-1]
        part["c"], part["a"], part["r"] = part["c"][::-1], part["a"][::-1], part["r"][::-1]
        part["t"] = [[1 - t[0], t[1], [1 - p for p in t[2]], t[3], t[4], 2 - t[5]] for t in trips][::-1]
    return part


def digest_checks() -> bool:
    """index_digest (the weekly release's "did a timetable change") sees
    through row order and the shapes folder name, not through a changed time."""
    import index_digest  # noqa: PLC0415

    failed = False
    with tempfile.TemporaryDirectory() as tmp:
        dirs = [Path(tmp) / d for d in ("a", "b", "c")]
        for d in dirs:
            d.mkdir()
        write_index([_digest_part("x"), _digest_part("y")], dirs[0] / "city-index.json.gz", with_operators=True)
        write_index([_digest_part("y", True), _digest_part("x", True)], dirs[1] / "city-index.json.gz",
                    with_operators=True)
        write_index([_digest_part("x"), _digest_part("y", late=1)], dirs[2] / "city-index.json.gz",
                    with_operators=True)
        a, b, c = (d / "city-index.json.gz" for d in dirs)
        raw_differs = gzip.decompress(a.read_bytes()) != gzip.decompress(b.read_bytes())
        failed |= not check(
            "index digest: same timetable in another order (and shapes folder) is unchanged",
            raw_differs and index_shapes(a) != index_shapes(b) and index_digest.digest(a) == index_digest.digest(b),
        )
        failed |= not check("index digest: a changed time is a change", index_digest.digest(a) != index_digest.digest(c))
        # The realtime feeds' trip_id (row element 6) is kept by write_index
        # and counts: a feed that renamed its trips is a release.
        named = [Path(tmp) / d for d in ("n1", "n2")]
        for k, d in enumerate(named):
            d.mkdir()
            part = _digest_part("x")
            part["t"] = [[*t, f"T{n}" if k == 0 or n else "renamed"] for n, t in enumerate(part["t"])]
            write_index([part], d / "city-index.json.gz", with_operators=True)
        n1, n2 = (d / "city-index.json.gz" for d in named)
        rows = json.loads(gzip.decompress(n1.read_bytes()))["t"]
        failed |= not check(
            "trip rows keep the feed's trip_id as element 6; a renamed trip_id is a change",
            [r[6] for r in rows] == [f"T{n}" for n in range(6)] and index_digest.digest(n1) != index_digest.digest(n2),
            str(rows[:2]),
        )
        # What the times do not say of the calls (element 7) is kept too, for
        # a trip without a trip_id behind an empty one, and counts.
        noted = [Path(tmp) / d for d in ("w1", "w2")]
        for k, d in enumerate(noted):
            d.mkdir()
            part = _digest_part("x")
            part["t"] = [[*t, "T0" if n else "", [[1, 4 + k]]] if n < 2 else t for n, t in enumerate(part["t"])]
            write_index([part], d / "city-index.json.gz", with_operators=True)
        w1, w2 = (d / "city-index.json.gz" for d in noted)
        rows = json.loads(gzip.decompress(w1.read_bytes()))["t"]
        failed |= not check(
            "trip rows keep the notes on their calls as element 7; a changed wait is a change",
            [r[6:] for r in rows] == [["", [[1, 4]]], ["T0", [[1, 4]]], [], [], [], []]
            and index_digest.digest(w1) != index_digest.digest(w2),
            str(rows[:3]),
        )
        # A stop's feed id (row element 5, kept by keep_stop_ids) and the
        # old-id aliases ("al") are what saved cards and realtime match on:
        # changing either is a change to ship.
        kept = [Path(tmp) / d for d in ("k1", "k2", "k3")]
        for k, d in enumerate(kept):
            d.mkdir()
            part = _digest_part("x")
            part["s"] = [[*row[:3], f"x:F{n}" if k != 1 or n else "x:moved"] for n, row in enumerate(part["s"])]
            write_index([part], d / "city-index.json.gz", with_operators=True,
                        aliases={"x:old": part["s"][0][0]} if k == 2 else None)
        k1, k2, k3 = (d / "city-index.json.gz" for d in kept)
        srows = json.loads(gzip.decompress(k1.read_bytes()))["s"]
        failed |= not check(
            "index digest: a stop's feed id and the stop aliases count as changes",
            srows[0][4] == "x:F0" and index_digest.digest(k1) != index_digest.digest(k2)
            and index_digest.digest(k1) != index_digest.digest(k3),
            str(srows[:2]),
        )
        # The integration's sensor (timetables.scan_index) streams the city
        # index and reads the operators "o" from its last 256 KiB: a large
        # alias table must not come after them.
        big = Path(tmp) / "big" / "city-index.json.gz"
        big.parent.mkdir()
        part = _digest_part("x")
        write_index([part], big, with_operators=True,
                    aliases={f"x:old-renumbered-stop-{j:06d}": part["s"][j % 2][0] for j in range(8000)})
        braw = gzip.decompress(big.read_bytes())
        bidx = json.loads(braw)
        failed |= not check(
            'the operators "o" are the index\'s last key, after a large "al"',
            list(bidx)[-1] == "o" and len(bidx.get("al") or []) == 8000
            and len(braw) - braw.rfind(b',"o":[') < 1024,
            repr(list(bidx)),
        )
        shutil.rmtree(dirs[1] / index_shapes(b))
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            status = index_digest.main([str(b)])
        failed |= not check("index digest: an index without its shapes folder fails", status == 1)
    return failed


class _HostRecorder(http.server.BaseHTTPRequestHandler):
    """Answers 200 and records which address was hit with which Host header."""

    def do_GET(self):  # noqa: N802 (http.server API)
        self.server.hits.append((self.server.server_address[0], self.headers.get("Host")))
        body = b"ok"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


def _serve(ip: str, port: int = 0, tls: ssl.SSLContext | None = None) -> http.server.HTTPServer:
    srv = http.server.HTTPServer((ip, port), _HostRecorder)
    srv.hits = []
    if tls is not None:
        srv.socket = tls.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class _CutServer(http.server.BaseHTTPRequestHandler):
    """Serves server.body; the first GET (server.cut) sends only half of it
    and closes, with or without the full Content-Length."""

    def do_GET(self):  # noqa: N802 (http.server API)
        srv = self.server
        srv.gets += 1
        body = srv.body
        cut = srv.cut and srv.gets == 1
        self.send_response(200)
        if srv.length:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body[: len(body) // 2] if cut else body)
        self.wfile.flush()
        self.close_connection = True

    def log_message(self, *_args):
        pass


def cut_download_checks() -> bool:
    """A connection cut mid-download is a failed download, not a zip that
    fails to load: http.client hands back the bytes it got without
    IncompleteRead, and they start with PK. download_zip compares them with
    Content-Length and reads the zip directory."""
    failed = False
    with zipfile.ZipFile(buf := io.BytesIO(), "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("stops.txt", "stop_id,stop_name\n" + "".join(f"{i},Stop {i * 7919 % 10007}\n" for i in range(4000)))
        z.writestr("trips.txt", "route_id,service_id,trip_id\n" + "".join(f"R,S,T{i}\n" for i in range(4000)))
    body = buf.getvalue()
    srv = http.server.HTTPServer(("127.0.0.1", 0), _CutServer)
    srv.body, srv.gets, srv.cut, srv.length = body, 0, True, True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_address[1]}/f.zip"
    real_blocked, real_assert = gc._blocked_ip, gc.assert_public_http_url
    # Loopback stands in for a public host here.
    gc._blocked_ip = lambda ip: False
    gc.assert_public_http_url = lambda _u: None
    try:
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "f.zip"

            def get() -> BaseException | None:
                try:
                    gc.download_zip(url, dest, allow_insecure=True)
                except Exception as e:  # noqa: BLE001
                    return e
                return None

            err = get()
            failed |= not check("a download cut short of its Content-Length raises IncompleteDownload",
                                isinstance(err, gc.IncompleteDownload) and "of" in str(err), repr(err))
            failed |= not check("and leaves neither the zip nor a temp file behind",
                                not dest.exists() and not list(Path(tmp).iterdir()), repr(list(Path(tmp).iterdir())))
            err = get()
            failed |= not check("the full download next time is written", err is None and dest.read_bytes() == body,
                                repr(err))
            dest.unlink()
            srv.gets, srv.length = 0, False
            err = get()
            failed |= not check("a cut download without Content-Length fails on its zip directory",
                                isinstance(err, gc.IncompleteDownload) and "zip directory" in str(err)
                                and not dest.exists(), repr(err))
            srv.gets, srv.cut = 0, False
            failed |= not check("a whole download without Content-Length is written", get() is None and dest.exists())
            srv.body, srv.gets = body[:4] + b"\0" * (len(body) - 4), 0
            dest.unlink()
            err = get()
            failed |= not check("bytes that start with PK but are no zip are refused",
                                isinstance(err, gc.IncompleteDownload) and not dest.exists(), repr(err))
    finally:
        gc._blocked_ip, gc.assert_public_http_url = real_blocked, real_assert
        srv.shutdown()
        srv.server_close()
    return failed


def rebinding_checks() -> bool:
    """O-6: the address the URL check approved is the address connected to.

    pinned.test answers 127.0.0.1 (treated as public here) on the first lookup
    and 127.0.0.2 (blocked) on every later one, the way a rebinding DNS server
    would between the check and the download."""
    failed = False
    real_gai, real_blocked = gc.socket.getaddrinfo, gc._blocked_ip
    good = _serve("127.0.0.1")
    port = good.server_address[1]
    try:
        evil = _serve("127.0.0.2", port)
    except OSError as err:
        good.shutdown()
        return not check("rebinding checks need 127.0.0.2 on loopback", False, repr(err))
    answers: list[str] = []

    def fake_gai(host, p, *args, **kwargs):
        if host == "pinned.test":
            ip = answers.pop(0) if len(answers) > 1 else answers[0]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, p))]
        return real_gai(host, p, *args, **kwargs)

    gc.socket.getaddrinfo = fake_gai
    gc._blocked_ip = lambda ip: str(ip) != "127.0.0.1"
    url = f"http://pinned.test:{port}/f.zip"
    try:
        answers[:] = ["127.0.0.1"]
        with gc._urlopen(urllib.request.Request(url)) as resp:
            body = resp.read()
        failed |= not check("a download connects to the checked address and keeps the Host header",
                            body == b"ok" and good.hits == [("127.0.0.1", f"pinned.test:{port}")], repr(good.hits))

        good.hits.clear()
        answers[:] = ["127.0.0.1", "127.0.0.2"]
        gc.assert_public_http_url(url)  # the check sees the public answer...
        err = None
        try:
            gc._urlopen(urllib.request.Request(url)).close()
        except ValueError as e:
            err = e
        failed |= not check("an answer that turns private after the check is refused at connect time",
                            err is not None and "blocked url host" in str(err) and evil.hits == [] and good.hits == [],
                            repr((err, evil.hits, good.hits)))

        # The same sequence through a plain urlopen reaches the private address:
        # the scenario the pinned connection closes.
        answers[:] = ["127.0.0.1", "127.0.0.2"]
        gc.assert_public_http_url(url)
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=10) as resp:
            resp.read()
        failed |= not check("(control) an unpinned urlopen does reach the rebound address",
                            evil.hits == [("127.0.0.2", f"pinned.test:{port}")], repr(evil.hits))

        proxied = urllib.request.Request("http://feed.example/f.zip")
        proxied.set_proxy("user:pw@proxy.lan:3128", "http")
        failed |= not check("through a proxy the plain connection is used (the proxy resolves)",
                            gc._via_proxy(proxied) and not gc._via_proxy(urllib.request.Request(url)))
        gc._proxy_warned = False
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            first = gc._connection_class(proxied, http.client.HTTPConnection, gc._PublicHTTPConnection)
            gc._connection_class(proxied, http.client.HTTPConnection, gc._PublicHTTPConnection)
            direct = gc._connection_class(urllib.request.Request(url), http.client.HTTPConnection,
                                          gc._PublicHTTPConnection)
        failed |= not check("a proxied download is said once on stderr, without the proxy address",
                            first is http.client.HTTPConnection and direct is gc._PublicHTTPConnection
                            and err.getvalue().count("not pinned") == 1 and "proxy.lan" not in err.getvalue()
                            and "pw" not in err.getvalue(), repr(err.getvalue()))
        failed |= tls_checks(fake_gai, answers)
    finally:
        gc.socket.getaddrinfo, gc._blocked_ip = real_gai, real_blocked
        good.shutdown()
        evil.shutdown()
    return failed


def tls_checks(fake_gai, answers: list[str]) -> bool:
    """https: connected to the pinned IP, the certificate is still checked
    against the URL's name (SNI and hostname verification)."""
    if shutil.which("openssl") is None:
        print("skip https pinning check (no openssl to make a test certificate)")
        return False
    failed = False
    with tempfile.TemporaryDirectory() as tmp:
        cert, key = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=pinned.test",
                        "-addext", "subjectAltName=DNS:pinned.test", "-keyout", str(key), "-out", str(cert)],
                       check=True, capture_output=True, timeout=60)
        server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        server_ctx.load_cert_chain(cert, key)
        srv = _serve("127.0.0.1", tls=server_ctx)
        port = srv.server_address[1]
        client_ctx = ssl.create_default_context(cafile=str(cert))
        # no proxy from the environment: the test server is local
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), gc._PublicRedirectHandler(),
                                             gc._PublicHTTPHandler(), gc._PublicHTTPSHandler(context=client_ctx))
        try:
            answers[:] = ["127.0.0.1"]
            with opener.open(f"https://pinned.test:{port}/f.zip", timeout=10) as resp:
                body = resp.read()
            failed |= not check("https to the pinned address verifies the certificate for the URL's name",
                                body == b"ok" and srv.hits == [("127.0.0.1", f"pinned.test:{port}")], repr(srv.hits))
            err = None
            try:
                opener.open(f"https://127.0.0.1:{port}/f.zip", timeout=10).close()
            except (ValueError, OSError) as e:
                err = e
            failed |= not check("a name the certificate does not cover still fails", err is not None, repr(err))
        finally:
            srv.shutdown()
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
