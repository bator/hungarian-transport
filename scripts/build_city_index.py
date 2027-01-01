#!/usr/bin/env python3
"""Build city-index.json.gz: municipal GTFS + Volán local (non-4-digit) routes."""
from __future__ import annotations

import os
import re
import sys
from collections import defaultdict
from collections.abc import Iterable
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import NamedTuple
from urllib.parse import urlsplit

from build_volan_index import download_volan, is_helykozi, refuse_regrouped
from gtfs_compact import (
    ALLOW_MISSING_ENV,
    GUARD_RUNNING_SHARE,
    PLATFORM_SPLIT_M,
    IndexGuardError,
    allowed_missing,
    bare_version,
    calendar_end,
    download_feed,
    early_start,
    feed_error,
    feed_urls,
    day_trips,
    guard_basis,
    index_parts,
    load_parts,
    operator_calendars,
    operator_running_trips_of,
    operator_stats_of,
    read_index,
    running_trips,
    service_days,
    stale_parts,
    write_index,
    _YMD,
    _meters,
)
# The integration's own reading of a feed's date, from its package folder
# (where gtfs_compact finds gtfs_feed). The folder goes on sys.path here
# too, not only in gtfs_compact: that does it once, when it is first
# imported, and a process that imported it before and put sys.path back
# since (a test with monkeypatch.syspath_prepend) has it no more.
_PKG = Path(__file__).resolve().parent.parent / "custom_components" / "hungarian_transport"
if str(_PKG) not in sys.path:
    sys.path.insert(0, str(_PKG))
from served_index import feed_date  # noqa: E402

OUT = Path("city-index.json.gz")
# A feed that the previous index had must not vanish or shrink below this
# share of its trips; the previous index stays in place instead.
MIN_TRIP_RATIO = 0.5
MIN_GUARDED_TRIPS = 50
# The weekly refresh (release.yml) downloads every city feed afresh, and
# one publisher's outage would leave its feed out, so the guard refused the
# whole release. With this naming the previous release's city index (its
# shapes folder next to it), a feed that fails to download or load keeps
# that index's part instead, with a ::warning::. So do the towns of the
# Volán zip when that is refused (refuse_regrouped): the other cities' new
# timetables do not wait for it. A feed whose zip loads but that guard_feeds
# would refuse (its calendar already ended, most of its trips gone; the
# Volán towns as one) keeps that index's part too (_carry_refused). A feed
# the previous index lacks has nothing to keep and is left out as before.
CARRY_ENV = "HUNGARIAN_TRANSPORT_CARRY_INDEX"
# A publisher may put up its next timetable before it starts: V-Busz
# published Veszprém's December zip on 26 November, valid from 1 December,
# and the 27 November release shipped it alone, so Veszprém's cards had no
# departures for the rest of November. A part whose timetable begins after
# today (early_start: also when a few of its services run already) keeps
# the previous index's trips of the same operator for the days before it
# begins (bridge_parts). That index is the one given here
# (its shapes folder next to it), else CARRY_ENV's, else the one in place.
BRIDGE_ENV = "HUNGARIAN_TRANSPORT_BRIDGE_INDEX"
# Feeds of more hosts failing at once are the network or the runner, not a
# publisher: none is carried, and the guard decides as without CARRY_ENV. By
# host, as gtfs.menetbrand.com and gy-mate.hu serve eight feeds each, and only
# feeds with something to carry: Bahart's zip has no trips all winter. So
# many refused for their content at once are a bug here, not the publishers':
# the guard decides then too.
MAX_CARRIED = 3
# A feed_version naming a date more than this many days after the build is
# a publisher's mistake (feed_end_date written as the version, a typo in the
# year), not a timetable: the integration orders an operator's feeds by that
# date (served_index.feed_date), so an index of it would beat every correct
# one after it for as long as the date lies ahead. Such a zip is refused as
# one that does not load: the next URL is tried, then the zip already in
# base, and in the weekly Pages build the feed's part in place is kept
# (CARRY_ENV). The Pages build refuses such an index as a whole too
# (scripts/pages_timetables.py part), the Volán one included.
MAX_FEED_AHEAD_DAYS = 400

# Weekendbus (Csömör/Pécel) still hosts a zip, but its calendar ended
# 2025-12-31. GYSEV trains are in MÁV's feed (the MÁV index); the GYSEV zip
# adds only Austrian services and replacement buses. Neither is wired.
# Feeds that still need a form or login: MÁV, NAP. KeKo's own zip
# (timetable.keko.hu) answers 401; menetbrand serves it.
# Menetbrand /download/<slug> is the public zip when the publisher has no fixed
# filename (Kaposvár), a CAPTCHA (Kiskunhalas), a login (Kecskemét KeKo, DKV),
# no host any more (dombovar.ptke.hu stopped resolving in November 2026), or
# until a keyed URL is in .env.
# gy-mate.hu: Máté Gyöngyösi's feeds (CC BY 4.0,
# https://github.com/gy-mate/gtfs-feeds, every Hungarian one of it) of the
# Budavári Sikló, the Zugliget Libegő, the Dunakeszi, Szentendre and Tihany
# ferries, the Üröm minibus, Dombóvár's buses and BKV's tram depot trips;
# the funicular, chairlift and ferries run from frequencies.txt (load_parts
# expands it). Their S3 bucket, which gy-mate.hu serves, is the mirror.
# Bahart: official NAP URL via BAHART_GTFS_URL; Transitland / Mobility Database
# as catalog fallback; menetbrand if neither is set.
# "insecure": the publisher still serves plain http. HTTPS is tried first;
# only these feeds may fall back to http (download_feed warns when it does).
# "mirrors": copies of the same zip, tried in order after "url" fails.
# "agencies": the agency ids or names a feed is read for; the rest of the
# zip is left out. A route without agency_id in a zip of one agency is that
# agency's (load_parts).
# "names": stop names as the feed writes them -> as the index shows them.
# "stop_ids", "stop_aliases": the static tables a feed that renumbered its
# stops keeps the old ids by (keep_stop_ids, stop_aliases); a feed without
# them keeps its own ids.
# "replaces": the zip this feed's source replaced on purpose, as the guard
# recognises it in the index in place: no feed_version ("unversioned", it
# had no feed_info.txt) and trips of the route types the new source leaves
# out ("dropped"). Against that index the guard compares the rebuild with
# the old feed's other trips only (_group_problem), and a part carried over
# from it (CARRY_ENV) leaves the dropped trips out. Once the index in place
# holds the new feed, the guard compares as for any feed: the rule follows
# the indexes, not the calendar, so it holds whenever the new code first
# builds (the weekly Pages build and the release run the latest stable
# release's builders).
# Szeged: SZKT's own zip (developer page szkt.hu/fejlesztoknek-gtfs-adatbazis,
# NAP profile 11; menetbrand mirrors it byte for byte). It also carries MÁV's
# Szeged local buses (agency hkir_V-33367), which the Volán feed already
# gives as volan-szeged, so only the SZKT trams and trolleybuses are read.
# The tram-train to Hódmezővásárhely is in MÁV's own GTFS (route "1").
# szegedimenetrend.hu, the address used until November 2026, still serves
# the DAKK-era zip of December 2025 (Volánbusz, SZKT and MÁV-START at once),
# whose calendar_dates stop in January 2026: no fallback to it. That zip had
# no feed_info, and its buses (route_type 3) and tram-train (109) are what
# the new one leaves out.
# SZKT cuts its stop names to 25 characters, abbreviated ("Belv. tem.
# II.") or cut off mid-bracket ("Londoni krt. (Bakay N. u."). The full
# names are the ones the zip it replaced gave the same stops (within 40 m),
# and the Volán feed's for the stops it shares; where neither spells a word
# out, only "u." is written as "utca". A name SZKT changes no longer
# matches and is shown as SZKT writes it.
SZEGED_STOP_NAMES = {
    "Anna - kút": "Anna-kút",
    "Aradi v. tere": "Aradi vértanúk tere",
    "Attila u. (Mars tér)": "Attila utca (Mars tér)",
    "Bakay N. utca": "Bakay Nándor utca",
    "Belv. tem. II.": "Belvárosi temető II. kapu",
    "Belvárosi tem.": "Belvárosi temető",
    "Bercsényi u.": "Bercsényi utca",
    "Berlini krt.": "Berlini körút",
    "Brüsszeli krt.": "Brüsszeli körút",
    "Budapesti krt.": "Budapesti körút",
    "Bécsi krt.": "Bécsi körút",
    "Damjanich u.": "Damjanich utca",
    "Deák F. Gimn.": "Deák Ferenc Gimnázium",
    "Fecske u.": "Fecske utca",
    "Gál u.": "Gál utca",
    "Glattfelder t.": "Glattfelder Gyula tér",
    "Kecskeméti u.": "Kecskeméti utca",
    "Károlyi u.": "Károlyi utca",
    "Londoni krt.": "Londoni körút",
    "Londoni krt. (Bakay N. u.": "Londoni körút (Bakay Nándor utca)",
    "Makkosházi krt.": "Makkosházi körút",
    "Mars tér (Attila u.)": "Mars tér (Attila utca)",
    "Mars tér (Aut. áll.)": "Mars tér (autóbusz-állomás)",
    "Mikszáth K. u.": "Mikszáth K. utca",
    "Rókusi vízt.": "Rókusi víztorony",
    "Római krt.": "Római körút",
    "Sándor u.": "Sándor utca",
    "Szeged vá.": "Szeged vasútállomás",
    "Szivárvány kit": "Szivárvány kitérő",
    "Szt György tér": "Szent György tér",
    "Szt István tér": "Szent István tér",
    "Tabán u.(Felső Tisza-part": "Tabán utca (Felső Tisza-part)",
    "Veresács u.": "Veres ács utca",
    "Vitéz u.": "Vitéz utca",
    "Vásárhelyi P. út": "Vásárhelyi Pál út",
}

# Every stop of SZKT's zip has a new id (szeged:SZ_…); the stops of the
# index before it (v1.10.22, the szegedimenetrend.hu zip) were
# szeged:<number>. The trams' and trolleybuses' stops keep those ids
# (keep_stop_ids), from these tables, generated once from that index and
# SZKT's zip (scripts/stop_id_map.py), one block of them per feed.
# --- szeged stop id tables: generated by scripts/stop_id_map.py, do not edit by hand ---
# szeged: hungarian-transport.zip (sha256 530c2b0f520a4f38) and
# szeged.zip (sha256 0cec3569bac00359, feed 20261102-20261231).
# Feed stop id -> (the old id the index gives it, also as its stop number,
# and the old stop's latitude, longitude and basic modes).
SZEGED_STOP_IDS = {
    "SZ_1038": ("2429618792", 46.26354, 20.16418, (3, 11)),
    "SZ_1039": ("2429618795", 46.26435, 20.16521, (3, 11)),
    "SZ_1145": ("2429618808", 46.26328, 20.15115, (3, 11)),
    "SZ_1171": ("2429618860", 46.25922, 20.14401, (3, 11)),
    "SZ_1172": ("2429618856", 46.25923, 20.14457, (3, 11)),
    "SZ_1482": ("2429618847", 46.25651, 20.13433, (11,)),
    "SZ_1483": ("2429618844", 46.25637, 20.13496, (11,)),
    "SZ_1630": ("2431596048", 46.26666, 20.17076, (3, 11)),
    "SZ_1631": ("2429618937", 46.26701, 20.17082, (3, 11)),
    "SZ_1642": ("2429618951", 46.27228, 20.15014, (3, 11)),
    "SZ_1865": ("2429618986", 46.25782, 20.13087, (11,)),
    "SZ_1866": ("2429618993", 46.25784, 20.13102, (11,)),
    "SZ_1867": ("2429619001", 46.25268, 20.15159, (3, 11)),
    "SZ_1942": ("2429103536", 46.24492, 20.15976, (3, 11)),
    "SZ_1943": ("2429103537", 46.24554, 20.15923, (3, 11)),
    "SZ_2102": ("1103186269", 46.25917, 20.14192, (0, 2)),
    "SZ_2103": ("929138473", 46.25938, 20.14160, (0, 2, 3)),
    "SZ_2183": ("2429619139", 46.26159, 20.15677, (3, 11)),
    "SZ_2289": ("2429619149", 46.25858, 20.16834, (3, 11)),
    "SZ_2290": ("2429619146", 46.25853, 20.16662, (3, 11)),
    "SZ_2678": ("2429618684", 46.26141, 20.14960, (3, 11)),
    "SZ_2679": ("2429618688", 46.26145, 20.15208, (3, 11)),
    "SZ_2682": ("1403707798", 46.26263, 20.13551, (0, 2, 3)),
    "SZ_2683": ("1111400588", 46.26983, 20.15786, (0,)),
    "SZ_2684": ("904956869", 46.26958, 20.15771, (0,)),
    "SZ_2705": ("2429619035", 46.27067, 20.13971, (3, 11)),
    "SZ_2706": ("2429619038", 46.27080, 20.13943, (3, 11)),
    "SZ_2714": ("2429619158", 46.27103, 20.16448, (3, 11)),
    "SZ_273": ("2429618681", 46.25455, 20.14393, (3, 11)),
    "SZ_282": ("1403707769", 46.25598, 20.10624, (0,)),
    "SZ_283": ("2430584853", 46.25624, 20.10624, (0,)),
    "SZ_320": ("1111400526", 46.27289, 20.15931, (0,)),
    "SZ_330": ("2429618713", 46.26423, 20.16925, (3, 11)),
    "SZ_331": ("2429618709", 46.26360, 20.16965, (3, 11)),
    "SZ_405": ("1704188810", 46.26739, 20.16723, (3, 11)),
    "SZ_406": ("2429618730", 46.26711, 20.16711, (3, 11)),
    "SZ_419": ("2429619064", 46.24744, 20.14549, (3, 11)),
    "SZ_437": ("2429619152", 46.27020, 20.16408, (11,)),
    "SZ_560": ("1418196707", 46.25389, 20.11950, (0,)),
    "SZ_561": ("1111400613", 46.25403, 20.11694, (0,)),
    "SZ_578": ("1886954398", 46.27221, 20.14345, (0,)),
    "SZ_579": ("1886954386", 46.27221, 20.14318, (0,)),
    "SZ_62196": ("1103186211", 46.26077, 20.13892, (0, 2, 3)),
    "SZ_62197": ("1103186226", 46.26061, 20.13930, (0, 2, 3)),
    "SZ_62241": ("1103186207", 46.25281, 20.14944, (0, 2)),
    "SZ_62242": ("1103186251", 46.25265, 20.14923, (0, 2)),
    "SZ_62243": ("1403707874", 46.25054, 20.14774, (0, 2)),
    "SZ_62244": ("1403707871", 46.25035, 20.14767, (0, 2)),
    "SZ_62245": ("1103186283", 46.24794, 20.14703, (0, 2)),
    "SZ_62246": ("1103186254", 46.24772, 20.14692, (0, 2)),
    "SZ_62248": ("1103186260", 46.24361, 20.14391, (0, 2)),
    "SZ_62249": ("1103186215", 46.24336, 20.14367, (0, 2)),
    "SZ_62250": ("1403708073", 46.24009, 20.14116, (0, 2)),
    "SZ_62251": ("1099501784", 46.23993, 20.14270, (0, 2)),
    "SZ_62253": ("1099501779", 46.24167, 20.14242, (0, 2)),
    "SZ_62254": ("2429618759", 46.24986, 20.14478, (3, 11)),
    "SZ_62256": ("1403707920", 46.27554, 20.16430, (0,)),
    "SZ_62259": ("1111400577", 46.27241, 20.15894, (0,)),
    "SZ_62262": ("1403707911", 46.27551, 20.16471, (0,)),
    "SZ_62265": ("1111400607", 46.26397, 20.15746, (0,)),
    "SZ_62266": ("1111400548", 46.26462, 20.15749, (0,)),
    "SZ_62267": ("1111400514", 46.26186, 20.15757, (0,)),
    "SZ_62268": ("1111400578", 46.26162, 20.15752, (0,)),
    "SZ_62269": ("1403707906", 46.25908, 20.15679, (0,)),
    "SZ_62270": ("1403707903", 46.25891, 20.15677, (0,)),
    "SZ_62277": ("1403707945", 46.24854, 20.14132, (0,)),
    "SZ_62278": ("1403707935", 46.24841, 20.14108, (0,)),
    "SZ_62279": ("1403707909", 46.24621, 20.13699, (0,)),
    "SZ_62280": ("938209381", 46.24603, 20.13665, (0,)),
    "SZ_62281": ("2431596050", 46.24337, 20.13134, (0,)),
    "SZ_62282": ("1119053202", 46.24327, 20.13099, (0,)),
    "SZ_62283": ("1403707882", 46.24246, 20.12713, (0,)),
    "SZ_62284": ("1403707878", 46.24238, 20.12689, (0,)),
    "SZ_62285": ("1409624814", 46.24095, 20.12230, (0,)),
    "SZ_62286": ("1409624818", 46.24115, 20.12295, (0,)),
    "SZ_62287": ("1403707830", 46.23981, 20.11865, (0,)),
    "SZ_62288": ("1403707829", 46.23950, 20.11769, (0,)),
    "SZ_62289": ("2401194680", 46.27421, 20.14143, (11,)),
    "SZ_62290": ("1700400484", 46.26861, 20.15110, (11,)),
    "SZ_62291": ("1700400133", 46.26910, 20.15111, (11,)),
    "SZ_62296": ("2429103555", 46.24341, 20.16124, (11,)),
    "SZ_62298": ("2429618674", 46.26063, 20.12355, (11,)),
    "SZ_62299": ("2429618678", 46.26086, 20.12314, (11,)),
    "SZ_62305": ("2429619168", 46.26305, 20.15090, (11,)),
    "SZ_62306": ("2429619120", 46.25825, 20.15073, (11,)),
    "SZ_62307": ("2429619123", 46.25841, 20.15105, (11,)),
    "SZ_62309": ("2429618827", 46.24884, 20.14490, (3, 11)),
    "SZ_62310": ("2429618892", 46.24571, 20.14730, (11,)),
    "SZ_62311": ("2295508437", 46.27648, 20.14699, (11,)),
    "SZ_62312": ("2295509593", 46.27516, 20.15084, (11,)),
    "SZ_62313": ("2430584917", 46.27527, 20.15122, (11,)),
    "SZ_62314": ("2429619007", 46.27354, 20.15146, (11,)),
    "SZ_62315": ("2429619004", 46.27311, 20.15166, (11,)),
    "SZ_62316": ("2429618767", 46.25527, 20.15354, (3, 11)),
    "SZ_62320": ("2429618853", 46.25726, 20.16293, (11,)),
    "SZ_62321": ("2429618850", 46.25696, 20.16155, (11,)),
    "SZ_62326": ("1403707926", 46.25268, 20.13413, (0,)),
    "SZ_62327": ("1403707931", 46.25276, 20.13374, (0,)),
    "SZ_62328": ("904899621", 46.25335, 20.12952, (0,)),
    "SZ_62329": ("1403707852", 46.25329, 20.12980, (0,)),
    "SZ_62330": ("904899636", 46.25354, 20.12606, (0,)),
    "SZ_62331": ("1111400551", 46.25356, 20.12574, (0,)),
    "SZ_62332": ("1111400508", 46.25402, 20.11800, (0,)),
    "SZ_62338": ("1403707775", 46.25887, 20.10679, (0,)),
    "SZ_62339": ("1403707791", 46.25916, 20.10696, (0,)),
    "SZ_62340": ("1403707847", 46.26171, 20.10841, (0,)),
    "SZ_62341": ("1403707843", 46.26146, 20.10826, (0,)),
    "SZ_62342": ("1403707820", 46.26496, 20.11025, (0,)),
    "SZ_62347": ("2429618917", 46.26979, 20.13463, (11,)),
    "SZ_62348": ("2429618914", 46.26960, 20.13502, (11,)),
    "SZ_62355": ("2429103596", 46.24765, 20.15815, (3, 11)),
    "SZ_62356": ("2196056160", 46.24894, 20.15857, (3, 11)),
    "SZ_62361": ("1907917121", 46.26662, 20.13250, (0,)),
    "SZ_62362": ("1886954384", 46.26735, 20.13329, (0,)),
    "SZ_62363": ("2429619048", 46.26072, 20.16054, (3, 11)),
    "SZ_62364": ("2429619051", 46.26122, 20.16233, (3, 11)),
    "SZ_62365": ("2429618805", 46.26096, 20.15884, (3, 11)),
    "SZ_62366": ("2429619187", 46.26377, 20.13236, (0, 2, 3)),
    "SZ_62367": ("1103186265", 46.25604, 20.14779, (0, 2)),
    "SZ_62368": ("1103186236", 46.25630, 20.14737, (0, 2)),
    "SZ_62370": ("1403707856", 46.25192, 20.13837, (0,)),
    "SZ_62371": ("1111400513", 46.25199, 20.13797, (0,)),
    "SZ_62372": ("1111400621", 46.25106, 20.14381, (0,)),
    "SZ_62373": ("410221061", 46.25609, 20.14892, (0, 3, 11)),
    "SZ_62374": ("1111400623", 46.25597, 20.14842, (0, 3)),
    "SZ_62375": ("2429618760", 46.25142, 20.14461, (3, 11)),
    "SZ_62376": ("1111400632", 46.25045, 20.14453, (0,)),
    "SZ_62377": ("2429618964", 46.25686, 20.14133, (3, 11)),
    "SZ_62378": ("2429618966", 46.25694, 20.14178, (3, 11)),
    "SZ_62380": ("2429618970", 46.25614, 20.14071, (11,)),
    "SZ_62381": ("2429618928", 46.25501, 20.13852, (11,)),
    "SZ_62383": ("2429618667", 46.25896, 20.12779, (11,)),
    "SZ_62384": ("2429618670", 46.25991, 20.12572, (11,)),
    "SZ_62385": ("2429619044", 46.26921, 20.13639, (3, 11)),
    "SZ_62386": ("2429618658", 46.25637, 20.14916, (11,)),
    "SZ_62387": ("30766172", 46.25181, 20.14490, (0, 3, 11)),
    "SZ_62388": ("2429618732", 46.26675, 20.16844, (3, 11)),
    "SZ_62389": ("1704188829", 46.26682, 20.16802, (3, 11)),
    "SZ_62394": ("2429619191", 46.27205, 20.14456, (3, 11)),
    "SZ_62396": ("2429619054", 46.26590, 20.15118, (3, 11)),
    "SZ_62397": ("2429619060", 46.26689, 20.15150, (11,)),
    "SZ_62398": ("1111400538", 46.26665, 20.15738, (0,)),
    "SZ_62399": ("904956866", 46.26639, 20.15744, (0,)),
    "SZ_62400": ("2429618946", 46.27243, 20.14717, (3, 11)),
    "SZ_62401": ("2429618940", 46.27152, 20.14896, (11,)),
    "SZ_62405": ("2429619129", 46.25258, 20.14870, (3, 11)),
    "SZ_62406": ("2429619126", 46.25241, 20.14945, (11,)),
    "SZ_62408": ("2429618663", 46.24711, 20.14707, (11,)),
    "SZ_62411": ("902426436", 46.25675, 20.15615, (0, 3)),
    "SZ_62412": ("1403707868", 46.25653, 20.15600, (0, 3)),
    "SZ_62413": ("1403707796", 46.25488, 20.14683, (0, 11)),
    "SZ_62414": ("1403707793", 46.25447, 20.14643, (0, 11)),
    "SZ_62416": ("2429618706", 46.25460, 20.14565, (3, 11)),
    "SZ_62418": ("1403709765", 46.26493, 20.13124, (0,)),
    "SZ_62419": ("1886954382", 46.26929, 20.13624, (0,)),
    "SZ_62420": ("1886954381", 46.26914, 20.13585, (0,)),
    "SZ_62428": ("2431596045", 46.25558, 20.14136, (11,)),
    "SZ_62438": ("2630284945", 46.26077, 20.15069, (11,)),
    "SZ_62442": ("1886954376", 46.27360, 20.14708, (0,)),
    "SZ_62443": ("1907916566", 46.27090, 20.13956, (0,)),
    "SZ_62444": ("1907916563", 46.27075, 20.13912, (0,)),
    "SZ_62445": ("2429619194", 46.27210, 20.14307, (3, 11)),
    "SZ_62446": ("1403707816", 46.26386, 20.10963, (0,)),
    "SZ_73799": ("2429618870", 46.25584, 20.15623, (11,)),
    "SZ_73800": ("2429618874", 46.25597, 20.15630, (11,)),
    "SZ_878": ("1103186257", 46.26281, 20.13505, (0, 2, 3)),
    "SZ_989": ("2429618779", 46.26133, 20.17158, (3, 11)),
    "SZ_990": ("2429618776", 46.26082, 20.17132, (3, 11)),
    "SZ_993": ("2429618789", 46.25898, 20.17139, (3, 11)),
    "SZ_994": ("2429618786", 46.25855, 20.17052, (3, 11)),
}
# Old id left over -> (the feed stop it is an alias of, and the old stop's
# latitude, longitude).
SZEGED_STOP_ALIASES = {
    "1403707953": ("SZ_62366", 46.26359, 20.13032),
    "1704188813": ("SZ_2714", 46.27069, 20.16461),
    "2429618764": ("SZ_62317", 46.25478, 20.15299),
    "2429618924": ("SZ_62381", 46.25482, 20.13882),
    "2429619154": ("SZ_437", 46.27073, 20.16375),
    "9817227564": ("SZ_1867", 46.25245, 20.15118),
}
# --- end of the szeged stop id tables ---

CITY_FEEDS = [
    {
        "id": "miskolc",
        "name": "Miskolc — MVK",
        "url": "http://gtfs.cdata.hu/mvkzrt.zip",
        "file": "miskolc.zip",
        "insecure": True,
    },
    {
        "id": "pecs",
        "name": "Pécs — Tüke Busz",
        "url": "https://mobilitas.biokom.hu/gtfs/",
        "file": "pecs.zip",
    },
    {
        "id": "szeged",
        "name": "Szeged — SZKT",
        "url": "https://gtfs.szkt.hu/zipstore/szkt-szeged-hu.zip",
        "mirrors": ["https://gtfs.menetbrand.com/download/szeged/"],
        "file": "szeged.zip",
        "agencies": ("SZKT", "Szegedi Közlekedési Kft."),
        "names": SZEGED_STOP_NAMES,
        "replaces": {"unversioned": True, "dropped": (3, 109)},
        "stop_ids": SZEGED_STOP_IDS,
        "stop_aliases": SZEGED_STOP_ALIASES,
    },
    {
        "id": "szombathely",
        "name": "Szombathely — Blaguss",
        "url": "https://szombathely.utas.hu/api/static/v1/gtfs-google/gtfs-google.zip",
        "file": "szombathely.zip",
    },
    {
        "id": "veszprem",
        "name": "Veszprém — V-Busz",
        "url": "https://vbusz.hu/gtfs",
        "file": "veszprem.zip",
    },
    {
        "id": "paks",
        "name": "Paks — Paksbusz",
        "url": "https://utazastervezo.paksbusz.net/api/static/v1/gtfs-google/gtfs-google.zip",
        "file": "paks.zip",
    },
    {
        # Inter Tan-Ker runs the town's buses since 1 October 2026; Máté
        # Gyöngyösi's feed has its timetable (same stop ids as PTKE's).
        # menetbrand still serves PTKE's last zip: the fallback.
        "id": "dombovar",
        "name": "Dombóvár — Inter Tan-Ker",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_dombovar.zip",
        "mirrors": [
            "https://gtfs-gy-mate.s3.amazonaws.com/gtfs_hu_dombovar.zip",
            "https://gtfs.menetbrand.com/download/dombovar/",
        ],
        "file": "dombovar.zip",
    },
    {
        "id": "kecskemet-kisvasut",
        "name": "Kecskemét — Kisvasút",
        "url": "https://kecskemetikisvasut.hu/wp-content/uploads/jk-gtfs/feed.zip",
        "file": "kecskemet-kisvasut.zip",
    },
    {
        "id": "budaors",
        "name": "Budaörs — HOMM",
        "url": "https://armadina-transit.fra1.digitaloceanspaces.com/budaors.zip",
        "file": "budaors.zip",
    },
    {
        "id": "bahart",
        "name": "Balaton — Bahart",
        "url": "https://gtfs.menetbrand.com/download/bahart/",
        "url_env": "BAHART_GTFS_URL",
        "catalog_query": "bahart",
        "file": "bahart.zip",
    },
    {
        "id": "hodmezovasarhely",
        "name": "Hódmezővásárhely — HVSZ",
        "url": "https://gtfs.menetbrand.com/download/hodmezovasarhely/",
        "file": "hodmezovasarhely.zip",
    },
    {
        "id": "kaposvar",
        "name": "Kaposvár — KKZRT",
        "url": "https://gtfs.menetbrand.com/download/kaposvar/",
        "file": "kaposvar.zip",
    },
    {
        "id": "kiskunhalas",
        "name": "Kiskunhalas — Halasbusz",
        "url": "https://gtfs.menetbrand.com/download/kiskunhalas/",
        "file": "kiskunhalas.zip",
    },
    {
        "id": "tatabanya",
        "name": "Tatabánya — T-Busz",
        "url": "https://gtfs.menetbrand.com/download/tatabanya/",
        "file": "tatabanya.zip",
    },
    {
        "id": "varpalota",
        "name": "Várpalota — THURY-BUSZ",
        "url": "https://gtfs.menetbrand.com/download/varpalota/",
        "file": "varpalota.zip",
    },
    {
        "id": "debrecen",
        "name": "Debrecen — DKV",
        "url": "https://gtfs.menetbrand.com/download/debrecen/",
        "file": "debrecen.zip",
    },
    {
        "id": "kecskemet",
        "name": "Kecskemét — KeKo",
        "url": "https://gtfs.menetbrand.com/download/kecskemet/",
        "file": "kecskemet.zip",
    },
    {
        "id": "oroshaza",
        "name": "Orosháza — helyi",
        "url": "https://gtfs.gpspositions.net/storage/exports/OROSH_V_ONK/gtfs_latest.zip",
        "file": "oroshaza.zip",
    },
    {
        "id": "mor",
        "name": "Mór — helyi",
        "url": "https://helyi.morikozlekedes.hu/letoltes/gtfs.zip",
        "file": "mor.zip",
    },
    {
        "id": "urom",
        "name": "Üröm — helyi",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_urom.zip",
        "file": "urom.zip",
    },
    {
        "id": "budapest-siklo",
        "name": "Budapest — Budavári Sikló",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_funicular.zip",
        "file": "budapest-siklo.zip",
    },
    {
        "id": "budapest-libego",
        "name": "Budapest — Zugligeti Libegő",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_chairlift.zip",
        "file": "budapest-libego.zip",
    },
    {
        "id": "dunakeszi-komp",
        "name": "Dunakeszi — Horány komp",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_dunakeszi-ferry.zip",
        "file": "dunakeszi-komp.zip",
    },
    {
        "id": "szentendre-rev",
        "name": "Szentendre — Pásztor rév",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_pasztor-ferry.zip",
        "file": "szentendre-rev.zip",
    },
    {
        # The Szántód–Tihany ferry: Bahart's own zip (bahart above) has only
        # its ships.
        "id": "balaton-komp",
        "name": "Balaton — Tihanyi komp",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_bahart-ferry.zip",
        "mirrors": ["https://gtfs-gy-mate.s3.amazonaws.com/gtfs_hu_bahart-ferry.zip"],
        "file": "balaton-komp.zip",
    },
    {
        # BKV's passenger-carrying tram pull-outs and pull-ins, which BKK's
        # feed (and FUTÁR's boards) leave out; rebuilt hourly from BKV's
        # depot run plans, about three weeks ahead.
        "id": "budapest-villamos-kiallas",
        "name": "Budapest — BKV villamos be- és kiállások",
        "url": "https://gy-mate.hu/gtfs/gtfs_hu_bkv_depot-trips.zip",
        "mirrors": ["https://gtfs-gy-mate.s3.amazonaws.com/gtfs_hu_bkv_depot-trips.zip"],
        "file": "budapest-villamos-kiallas.zip",
    },
]


def include_all(short: str, _agency: str, _aid: str) -> bool:
    return bool(short)


def include_volan_local(short: str, agency: str, _aid: str) -> bool:
    """A Volán town network's route: what the Volán index
    (build_volan_index.include_long) leaves."""
    if re.fullmatch(r"\d{4}", short):
        return False
    return not is_helykozi(agency)


def skip_helykozi(agency: str) -> bool:
    return is_helykozi(agency)


def include_agencies(keep: Iterable[str]):
    """include_all for the routes of the agencies keep names, by agency_id
    or agency_name: SZKT's own zip calls its agency "SZKT" by id, the older
    szegedimenetrend.hu zip by name."""
    names = frozenset(keep)

    def include(short: str, agency: str, aid: str) -> bool:
        return bool(short) and (aid in names or agency in names)

    return include


def feed_too_far(version: str, today: str | None = None) -> str:
    """Why a feed_version names a date more than MAX_FEED_AHEAD_DAYS after
    today (YYYYMMDD, default: the date today); "" when it does not (or
    names no date)."""
    day = feed_date(version)
    now = datetime.strptime(today, "%Y%m%d").date() if today else date.today()
    if day is None or day <= now + timedelta(days=MAX_FEED_AHEAD_DAYS):
        return ""
    return f"feed_version {version[:40]!r} names {day.isoformat()}, more than {MAX_FEED_AHEAD_DAYS} days after {now.isoformat()}"


def _load_feed(base: Path, feed: dict, zpath: Path | None = None, *, today: str | None = None) -> list[dict]:
    """Parts of one city feed, from zpath when given (a new zip not yet in
    base), else from base. A missing zip is downloaded; when the zip from
    one URL (a keyed override, say) fails to download or parse, the next URL
    is tried, down to the public one. A zip whose feed_version names a date
    too far ahead (feed_too_far, against today) does not load."""
    zpath = zpath or base / feed["file"]
    include = include_agencies(feed["agencies"]) if feed.get("agencies") else include_all

    def load() -> list[dict]:
        parts = load_parts(
            zpath,
            include,
            op_id=feed["id"],
            op_name=feed["name"],
            prefix=f"{feed['id']}:",
            split_platforms_m=PLATFORM_SPLIT_M,
        )
        for part in parts:
            far = feed_too_far(part.get("feed") or "", today)
            if far:
                raise ValueError(far)
        names = feed.get("names") or {}
        for part in parts:
            for row in part["s"]:
                row[1] = stop_name(row[1], names)
        keep_stop_ids(parts, feed)
        return parts

    if zpath.exists():
        return load()
    last: Exception | None = None
    for url in feed_urls(feed):
        try:
            print("downloading", feed["id"])
            download_feed(url, zpath, allow_insecure=bool(feed.get("insecure")))
            return load()
        except Exception as err:
            last = err
            zpath.unlink(missing_ok=True)
    raise last or FileNotFoundError(feed["file"])


def stop_name(name: str, names: dict[str, str] | None = None) -> str:
    """A city feed's stop name as the index shows it: from the feed's
    "names" table when it lists the name, and with a bracket the feed left
    open (a name cut off at a length limit) closed."""
    name = (names or {}).get(name, name)
    return name + ")" * max(0, name.count("(") - name.count(")"))


def ymd(day: str) -> str:
    return f"{day[:4]}-{day[4:6]}-{day[6:]}" if len(day) == 8 else day or "?"


def _fresh(got: list[dict], label: str, today: str | None) -> tuple[list[dict], str]:
    """Drop parts whose calendar already ended, loudly; the parts left and
    the last service day of the dropped ones ("" when none was dropped).

    A seasonal feed (Bahart) or a publisher that lets its zip run out ends
    up here; guard_feeds decides whether the rebuild may lose it."""
    ended = dict(stale_parts(got, today))
    if not ended:
        return got, ""
    for op, end in ended.items():
        print(f"warn {label}: calendar of {op} ended {ymd(end)}; skipped", file=sys.stderr)
    return [p for p in got if p["op_id"] not in ended], max(ended.values())


def _with_trips(parts: list[dict]) -> list[dict]:
    return [p for p in parts if p.get("t")]


def _last_day(parts: list[dict]) -> str:
    """Last service day (YYYYMMDD) of parts, "" when one has no calendar end."""
    ends = [calendar_end(p) for p in parts]
    return "" if not ends or "" in ends else max(ends)


# collect_parts and guard_feeds read the previous index themselves unless
# given it.
_UNREAD: object = object()


def collect_parts(
    base: Path,
    volan_zip: Path | None = None,
    *,
    today: str | None = None,
    zips: dict[str, Path] | None = None,
    out: Path | None = None,
    previous: Previous | None | object = _UNREAD,
    allow: set[str] | None = None,
    carry: Path | None = None,
) -> tuple[list[dict], list[str], dict[str, str], list[str], dict[str, dict[str, str]], dict[str, str]]:
    """Operator parts with trips, the feed ids that failed, had none or
    whose calendar already ended, of the last: feed id -> last service
    day, the feed ids whose new zip was rejected, of those the ones
    rejected for their content: feed id -> {"why": the reason, "until":
    the last service day (YYYYMMDD, "" = unknown) of the zip kept instead},
    and the feeds carried from carry: feed id -> why its own zip failed.
    A feed that only lost some operators to an ended calendar (Volán local
    agencies) is neither failed nor ended.

    carry: the previous release's city index (CARRY_ENV). A feed whose zip
    fails to download or load, or has no trips, takes its part from there, unless allow
    names it (it is meant to go), the index lacks it or its calendar ended
    there too; with those feeds on more than MAX_CARRIED hosts, none is
    carried. So do the Volán towns, whose host counts unless their zip was
    refused for its content.

    zips: feed id -> a newly downloaded zip to read instead of the one in
    base. One that fails to load or has no trips is rejected and the feed
    falls back to its zip in base, so a broken download does not take a
    working feed out of the index (and the guard does not refuse it all).
    Only the one with no trips is rejected for its content: one that fails
    to load may be a download gone wrong, to be fetched again. So is one
    that loads but that guard_feeds would refuse against the previous index
    out (its calendar already ended, most of its trips gone) while the zip
    in base passes: one stale download does not block the other feeds'
    updates. That holds until the zip in base ends ("until"). A feed named
    in allow (default HUNGARIAN_TRANSPORT_ALLOW_MISSING; "all" for every
    feed) takes such a zip all the same, as guard_feeds then does: the
    reduction is meant.

    previous: the previous index as _previous(out, today) reads it, when
    the caller has it already."""
    today = today or date.today().strftime("%Y%m%d")
    if previous is _UNREAD:
        previous = _previous(out, today) if zips else None
    if (zips or carry is not None) and allow is None:
        allow = allowed_missing()
    allow = allow or set()
    parts: list[dict] = []
    failed: list[str] = []
    expired: dict[str, str] = {}
    rejected: list[str] = []
    refused: dict[str, dict[str, str]] = {}
    # Feeds whose zip did not download or load: id -> (why, where in parts).
    unloaded: dict[str, tuple[str, int]] = {}
    for feed in CITY_FEEDS:
        fid = feed["id"]
        new_zip = (zips or {}).get(fid)
        in_base = (base / feed["file"]).exists()
        got: list[dict] | None = None
        if new_zip is not None:
            new: list[dict] | None
            try:
                new = _with_trips(_load_feed(base, feed, new_zip, today=today))
                problem = "no trips"
            except Exception as err:
                new, problem = None, feed_error(fid, err)
            if not new:
                # Unusable whatever the zip in base does.
                rejected.append(fid)
                if new is not None:
                    refused[fid] = {"why": problem, "until": ""}
                    problem = f"{fid}: {problem}"
                print(f"warn new zip {problem}; the previous zip stays", file=sys.stderr)
                if not in_base:
                    failed.append(fid)
                    continue
            else:
                got = new
                why = _feed_problem(fid, previous, new, today)
                if why and (fid in allow or "all" in allow):
                    print(f"warn new zip {fid}: {why}; taken, {ALLOW_MISSING_ENV} names it", file=sys.stderr)
                    why = ""
                if why and in_base:
                    try:
                        old = _with_trips(_load_feed(base, feed, today=today))
                    except Exception:
                        old = []
                    # Only for a zip in base that passes: when both fail,
                    # the newer one stays and guard_feeds decides.
                    if old and not _feed_problem(fid, previous, old, today):
                        rejected.append(fid)
                        refused[fid] = {"why": why, "until": _last_day(old)}
                        print(f"warn new zip {fid}: {why}; the previous zip stays", file=sys.stderr)
                        got = old
        if got is None:
            try:
                got = _with_trips(_load_feed(base, feed, today=today))
            except Exception as err:
                failed.append(fid)
                why = feed_error(fid, err)
                print(f"warn {why}", file=sys.stderr)
                unloaded[fid] = (why, len(parts))
                continue
        if not got:
            # A zip with no trips at all is the publisher's mistake, not a
            # timetable (menetbrand's Debrecen zip of 2 December 2026, every
            # file 0 bytes): carried like one that does not load.
            failed.append(fid)
            print(f"warn {fid}: no trips", file=sys.stderr)
            unloaded[fid] = (f"{fid}: no trips", len(parts))
        else:
            got, end = _fresh(got, fid, today)
            if not got:
                failed.append(fid)
                expired[fid] = end
        parts.extend(got)
    # Why the Volán towns have no zip of this build, and whether a zip that
    # came was refused (its host answers, so it is no download failure).
    volan_why, refused_volan = "no Volán zip", False
    if volan_zip and volan_zip.exists():
        try:
            print("volan local", volan_zip)
            refuse_regrouped(volan_zip)
            got = _with_trips(
                load_parts(
                    volan_zip,
                    include_volan_local,
                    split_agencies=True,
                    skip_agency=skip_helykozi,
                    prefix="",
                    split_platforms_m=PLATFORM_SPLIT_M,
                )
            )
        except Exception as err:
            got = []
            volan_why, refused_volan = feed_error("volan-local", err), isinstance(err, IndexGuardError)
            print(f"warn {volan_why}", file=sys.stderr)
        else:
            volan_why = "volan-local: no trips"
        had_any = bool(got)
        got, end = _fresh(got, "volan-local", today)
        if not got:
            failed.append("volan-local")
            if had_any:
                expired["volan-local"] = end
        parts.extend(got)
    else:
        failed.append("volan-local")
    carried: dict[str, str] = {}
    if carry is not None:
        volan = (volan_why, refused_volan) if "volan-local" in failed and "volan-local" not in expired else None
        carried = _carry(parts, failed, unloaded, carry, allow, today, volan)
    if not parts:
        raise RuntimeError("no city GTFS parts" + (f" ({', '.join(failed)})" if failed else ""))
    if failed:
        print("partial city index, skipped:", ", ".join(failed), file=sys.stderr)
    return parts, failed, expired, rejected, refused, carried


def _carry(parts: list[dict], failed: list[str], unloaded: dict[str, tuple[str, int]], carry: Path,
           allow: set[str], today: str, volan: tuple[str, bool] | None = None) -> dict[str, str]:
    """Put the previous index's part of each unloaded feed (id -> (why, its
    place in parts)) into parts, in its place, and off failed; feed id ->
    why for those carried (collect_parts' carry). volan: why the Volán zip
    gave no town, and whether it was refused for its content; its towns are
    carried after the others, and its host counts like theirs unless it was."""
    todo = {fid: v for fid, v in unloaded.items() if fid not in allow and "all" not in allow}
    towns = _volan_towns(carry, today) if volan and not allow & {"volan-local", "all"} else []
    if not todo and not towns:
        return {}
    found = {fid: got for fid in todo if (got := _kept(carry, fid, today))}
    hosts = _hosts(found)
    down = sorted(found)
    if towns and not volan[1]:
        hosts.add("volan-local")
        down.append("volan-local")
    if len(hosts) > MAX_CARRIED:
        print(f"::warning title=City feeds not carried over::{len(down)} city feeds failed to download"
              f" ({', '.join(down)}); more than {MAX_CARRIED} hosts at once is not one publisher's outage,"
              " so none keeps the previous release's timetable.")
        return {}
    carried: dict[str, str] = {}
    # From the last place to the first, so the earlier places still hold.
    for fid, got in reversed(list(found.items())):
        why, at = todo[fid]
        parts[at:at] = got
        failed.remove(fid)
        carried[fid] = why
        trips = sum(len(p["t"]) for p in got)
        print(f"::warning title=City feed carried over::{why}; the previous release's {fid} timetable"
              f" ({trips} trips) ships again.")
    if towns:
        parts.extend(towns)
        failed.remove("volan-local")
        carried["volan-local"] = volan[0]
        print(f"::warning title=City feed carried over::{volan[0]}; the previous release's timetables of {len(towns)}"
              f" Volán towns ({sum(len(p['t']) for p in towns)} trips) ship again.")
    return carried


def _hosts(groups: Iterable[str]) -> set[str | None]:
    """The hosts the feeds come from (the Volán zip's towns: one)."""
    urls = {feed["id"]: urlsplit(feed["url"]).hostname for feed in CITY_FEEDS}
    return {urls.get(group, group) for group in groups}


def _kept(carry: Path, group: str, today: str) -> list[dict]:
    """The previous index's running part of a feed ("volan-local": of the
    Volán towns); empty, with a warning, when it has none."""
    if group == "volan-local":
        return _volan_towns(carry, today)
    old = index_parts(carry, {group})
    got, _end = _fresh(_with_trips([_without_replaced(p) for p in old or []]), group, today)
    if not got:
        print(f"warn {group}: {carry.name} has no running timetable of it either; nothing to carry over",
              file=sys.stderr)
    return got


def _carry_refused(parts: list[dict], failed: list[str], expired: dict[str, str], previous: Previous,
                   carry: Path | None, volan_from: Path | None, allow: set[str], today: str) -> dict[str, str]:
    """Put the previous index's part of each feed guard_feeds would refuse
    into parts, in place of what its zip has, and off failed and expired;
    feed id -> why for those. One publisher's ended or cut zip does not hold
    the other feeds back. A feed whose zip did not come or load is _carry's
    to decide. volan_from: where the Volán towns alone are taken from
    without carry, whatever their zip's trouble."""
    if "all" in allow:
        return {}
    running, total = _counts(parts, today)
    found: dict[str, tuple[str, list[dict]]] = {}
    for group in sorted(set(previous.running) - allow):
        source = carry or (volan_from if group == "volan-local" else None)
        if source is None or (carry and group in failed and group not in expired):
            continue
        why = _group_problem(group, previous, running, total, expired)
        if why and (got := _kept(source, group, today)):
            found[group] = (why, got)
    if len(_hosts(found)) > MAX_CARRIED:
        _annotate("City feeds not carried over",
                  f"{len(found)} city feeds would be refused ({', '.join(found)}); on more than {MAX_CARRIED} hosts at"
                  " once that is not one publisher's mistake, so none keeps the previous index's timetable.")
        return {}
    order = [feed["id"] for feed in CITY_FEEDS] + ["volan-local"]
    for group, (why, got) in found.items():
        parts[:] = [p for p in parts if _feed_group(p["op_id"]) != group]
        later = set(order[order.index(group) + 1:])
        at = next((i for i, p in enumerate(parts) if _feed_group(p["op_id"]) in later), len(parts))
        parts[at:at] = got
        expired.pop(group, None)
        if group in failed:
            failed.remove(group)
        _annotate("City feed carried over",
                  f"{why}; the previous index's {group} timetable ({sum(len(p['t']) for p in got)} trips) stays"
                  f" (set {ALLOW_MISSING_ENV} to take the new one).")
    return {group: why for group, (why, _got) in found.items()}


def _volan_towns(carry: Path, today: str) -> list[dict]:
    """The previous index's Volán towns still running (_carry)."""
    ops = (read_index(carry) or {}).get("o") or []
    old = index_parts(carry, [op[0] for op in ops if _feed_group(op[0]) == "volan-local"])
    got, _end = _fresh(_with_trips(old or []), "volan-local", today)
    if not got:
        print(f"warn volan-local: {carry.name} has no running timetable of it either; nothing to carry over",
              file=sys.stderr)
    return got


def _without_replaced(part: dict) -> dict:
    """A part carried over from the previous index without the trips its
    feed's new source left out on purpose, when it is the zip that source
    replaced ("replaces"): the old Szeged zip's Volán buses are volan-szeged
    already, its tram-train MÁV's. Its stops and shapes no trip uses any
    more go with them. Any other part as it is."""
    spec = _replaces(part["op_id"])
    trips = part.get("t") or []
    if not _is_replaced(spec, part.get("feed") or "", {t[4] for t in trips if len(t) > 4}):
        return part
    dropped = set(spec.get("dropped") or ())
    keep = [t for t in trips if not (len(t) > 4 and t[4] in dropped)]
    print(f"warn {part['op_id']}: the carried timetable is the zip its new source replaced;"
          f" its {len(trips) - len(keep)} trips of route types {', '.join(map(str, sorted(dropped)))} are left out",
          file=sys.stderr)
    return _with_only(part, keep)


def _with_only(part: dict, keep: list[list]) -> dict:
    """A part with only the trips keep (rows of its "t"), and only the
    stops and shapes those use; its services stay as they are."""
    used = sorted({p for t in keep for p in t[2]})
    s_map = {old: new for new, old in enumerate(used)}
    shapes = part.get("shapes") or []
    used_sh = sorted({t[5] for t in keep if len(t) > 5 and isinstance(t[5], int) and 0 <= t[5] < len(shapes)})
    sh_map = {old: new for new, old in enumerate(used_sh)}
    rows = []
    for t in keep:
        row = [t[0], t[1], [s_map[p] for p in t[2]], *t[3:]]
        if len(t) > 5:
            row[5] = sh_map.get(t[5], -1) if isinstance(t[5], int) else -1
        rows.append(row)
    g = part.get("g") or []
    return {
        **part,
        "s": [part["s"][i] for i in used],
        "g": [v for i in used for v in g[2 * i:2 * i + 2]] if len(g) == 2 * len(part["s"]) else [],
        "shapes": [shapes[i] for i in used_sh],
        "t": rows,
    }


def _day_before(day: str) -> str:
    return (datetime.strptime(day, "%Y%m%d").date() - timedelta(days=1)).strftime("%Y%m%d")


def _until(part: dict, start: str, today: str) -> dict:
    """A part of the previous index cut to the days before start (YYYYMMDD):
    each service ends the day before, its added and removed dates after it
    go, a service left with no day from today on goes with its trips (and
    the stops and shapes only those used)."""
    last = _day_before(start)
    cal, added, removed = part.get("c") or [], part.get("a") or [], part.get("r") or []
    c_map: dict[int, int] = {}
    c, a, r = [], [], []
    for sv, row in enumerate(cal):
        days, first, end = (list(row) + ["", "", ""])[:3]
        end = min(str(end), last) if _YMD.fullmatch(str(end)) else end
        if _YMD.fullmatch(str(first)) and _YMD.fullmatch(str(end)) and first > end:
            days = "0" * 7
        plus = [d for d in (added[sv] if sv < len(added) else []) or [] if str(d) < start]
        minus = [d for d in (removed[sv] if sv < len(removed) else []) or [] if str(d) < start]
        new_row = [days, first, end, *list(row)[3:]]
        if calendar_end({"c": [new_row], "a": [plus]}) < today:
            continue
        c_map[sv] = len(c)
        c.append(new_row)
        a.append(plus)
        r.append(minus)
    keep = [[c_map[t[0]], *t[1:]] for t in part.get("t") or [] if t[0] in c_map]
    return _with_only({**part, "c": c, "a": a, "r": r}, keep)


def _merged(new: dict, old: dict) -> dict:
    """new with old's services, trips, stops and shapes added: a stop both
    have is new's (old's trips use it), the others of old follow new's."""
    at = {row[0]: i for i, row in enumerate(new["s"])}
    s = list(new["s"])
    g_new, g_old = new.get("g") or [], old.get("g") or []
    coords = len(g_new) == 2 * len(new["s"])
    g = list(g_new) if coords else []
    s_map = []
    for i, row in enumerate(old["s"]):
        if row[0] not in at:
            at[row[0]] = len(s)
            s.append(row)
            if coords:
                g.extend(g_old[2 * i:2 * i + 2] if len(g_old) == 2 * len(old["s"]) else [0, 0])
        s_map.append(at[row[0]])
    c_off, sh_off = len(new["c"]), len(new.get("shapes") or [])
    trips = list(new["t"])
    for t in old["t"]:
        row = [t[0] + c_off, t[1], [s_map[p] for p in t[2]], *t[3:]]
        if len(t) > 5:
            row[5] = t[5] + sh_off if isinstance(t[5], int) and t[5] >= 0 else -1
        trips.append(row)
    n_c, n_o = len(new["c"]), len(old["c"])

    def column(key: str) -> list:
        mine, theirs = new.get(key) or [], old.get(key) or []
        return ([*mine, *[[]] * (n_c - len(mine))][:n_c] + [*theirs, *[[]] * (n_o - len(theirs))][:n_o])

    return {
        **new,
        "s": s,
        "g": g,
        "c": [*new["c"], *old["c"]],
        "a": column("a"),
        "r": column("r"),
        "shapes": [*(new.get("shapes") or []), *(old.get("shapes") or [])],
        "t": trips,
    }


def _annotate(title: str, text: str) -> None:
    """A ::warning:: on GitHub Actions, a warn line elsewhere."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::warning title={title}::{text}")
    else:
        print(f"warn {text}", file=sys.stderr)


def _late_groups(parts: list[dict], calendars: dict[str, dict], today: str) -> dict[str, str]:
    """Feed -> the first day its new timetable begins (early_start, against
    calendars: operator_calendars of the previous index), of the feeds whose
    parts all begin after today (a new zip put up before it begins)."""
    starts: dict[str, list[str]] = defaultdict(list)
    for part in parts:
        group = _feed_group(part["op_id"])
        if group:
            starts[group].append(early_start([part], calendars.get(part["op_id"]) or {}, today)[0])
    return {g: min(days) for g, days in starts.items() if all(d > today for d in days)}


def _previous_at(out: Path, previous: Previous | None, late: dict[str, str]) -> Previous | None:
    """previous with each late feed's (_late_groups: feed -> first day)
    yardstick taken on the day its new zip begins rather than today: the
    previous index's trips that still run then. The new zip is guarded
    against those, before bridge_parts adds the old trips that end before
    it (which would hide a broken new zip), and a previous index bridged
    itself does not count its bridged days. A feed of which nothing runs
    from then on keeps today's yardstick."""
    if previous is None or not late:
        return previous
    idx = read_index(out)
    running, total, types = dict(previous.running), dict(previous.total), dict(previous.route_types)
    for day in sorted(set(late.values())):
        at = _previous(out, day, idx)
        if at is None:
            continue
        for group, first in late.items():
            if first != day or not at.running.get(group):
                continue
            running[group], total[group] = at.running[group], at.total[group]
            types[group] = at.route_types.get(group, {})
    return previous._replace(running=running, total=total, route_types=types)


def _on_days(part: dict, days: list[str], today: str, *, only: bool) -> dict:
    """A part without its departures on days (YYYYMMDD, all from today on),
    or, with only, without those on the other days from today to the last of
    them, and without the trips that then run on none of them."""
    base = datetime.strptime(today, "%Y%m%d").date()
    at = {(datetime.strptime(d, "%Y%m%d").date() - base).days for d in days}
    span = max(at) + 1
    added, removed = list(part.get("a") or []), list(part.get("r") or [])
    n = len(part["c"])
    added += [[]] * (n - len(added))
    removed += [[]] * (n - len(removed))
    gone = set()
    for sv in range(n):
        runs = service_days(part, sv, base, span)
        if only and not runs & at:
            gone.add(sv)
        off = {(base + timedelta(days=k)).strftime("%Y%m%d") for k in (runs - at if only else runs & at)}
        if off:
            added[sv] = [d for d in added[sv] or [] if str(d) not in off]
            removed[sv] = sorted({*(removed[sv] or []), *off})
    got = {**part, "a": added, "r": removed}
    return _with_only(got, [t for t in part["t"] if t[0] not in gone]) if gone else got


def bridge_parts(parts: list[dict], source: Path | None, today: str) -> dict[str, dict[str, str | int]]:
    """Give each part whose timetable begins after today (early_start) the
    previous index's (source's) trips of the same operator for the days
    before it, in place (BRIDGE_ENV). A service of the new part that runs on
    one of those days already does not run on it: the previous index's
    timetable of the day has it. Operator id -> {"from": the day the new
    timetable begins, "until": the last day bridged, "trips": the previous
    index's trips added}, with a ::warning:: for each. An operator the
    previous index lacks, or runs on none of those days (a seasonal feed
    between seasons), is left as it is."""
    if source is None or not source.exists():
        return {}
    idx = read_index(source)
    calendars = operator_calendars(idx)
    late = {p["op_id"] for p in parts if early_start([p], calendars.get(p["op_id"]) or {}, today)[0]}
    del idx, calendars
    if not late:
        return {}
    old = index_parts(source, late)
    if old is None:
        _annotate("City timetable not bridged", f"{', '.join(sorted(late))}: the new timetable"
                  f" starts after {ymd(today)}, and {source.name} (or its shapes folder) does not read;"
                  " the days before it have no departures.")
        return {}
    out: dict[str, dict[str, str | int]] = {}
    by_op = {p["op_id"]: p for p in old}
    for i, part in enumerate(parts):
        op = part["op_id"]
        if op not in late or op not in by_op:
            continue
        before = _without_replaced(by_op[op])
        first, days = early_start([part], before, today)
        if not days:
            continue
        cut = _on_days(_until(before, first, today), days, today, only=True)
        parts[i] = _merged(_on_days(part, days, today, only=False), cut)
        out[op] = {"from": first, "until": days[-1], "trips": len(cut["t"])}
        _annotate("City timetable bridged", f"{op}: its new timetable starts {ymd(first)};"
                  f" {len(cut['t'])} trips of the previous index run until {ymd(days[-1])}.")
    return out


def _feed_group(op_id: str) -> str | None:
    """The configured feed an operator comes from; Volán local agencies count
    as one. None for operators of feeds no longer configured."""
    if op_id in {f["id"] for f in CITY_FEEDS}:
        return op_id
    if op_id.startswith("volan-"):
        return "volan-local"
    return None


def _group_trips(op_trips: dict[str, int]) -> dict[str, int]:
    out: dict[str, int] = {}
    for op_id, n in op_trips.items():
        group = _feed_group(op_id)
        if group:
            out[group] = out.get(group, 0) + n
    return out


def _group_end(prev: dict[str, tuple[int, str]], group: str) -> str:
    """Last service day of a feed in the previous index ("" = unknown)."""
    ends = [end for op, (_n, end) in prev.items() if _feed_group(op) == group]
    return "" if not ends or "" in ends else max(ends)


# Feeds that left CITY_FEEDS for good, each for the feed that gives the
# same network: feed id -> that feed's operator id. guard_feeds lets one
# leave (a feed no longer configured has no group, _feed_group) only when
# the rebuild has that operator's trips. Székesfehérvár's menetbrand zip
# ("szekesfehervar", September 2026) is the Volánbusz town network the
# Volán feed gives as volan-szekesfehervar (November 2026), the same lines
# and trips, and only the latter has the trip ids the realtime feeds know.
# The cards saved with it move over by src/retired-cities.js
# (scripts/retired_city_map.py).
RETIRED_FEEDS = {"szekesfehervar": "volan-szekesfehervar"}


class Previous(NamedTuple):
    """What guard_feeds compares a rebuild with, of the previous index."""

    # Operator id -> (trips, last service day), operator_stats().
    stats: dict[str, tuple[int, str]]
    # Feed -> its running trips.
    running: dict[str, int]
    # Feed -> all trips of its operators still running.
    total: dict[str, int]
    # Feed -> route_type -> (running trips, trips as in total) of that type.
    route_types: dict[str, dict[int, tuple[int, int]]]
    # Operator id -> its feed_version in the index ("feed"); "" = none.
    versions: dict[str, str]


def _feed_versions(idx: dict) -> dict[str, str]:
    """Operator id -> feed_version of an index's "feed" string."""
    out: dict[str, str] = {}
    for item in str(idx.get("feed") or "").split(";"):
        op, sep, version = item.partition(":")
        if sep and op:
            out[op] = version
    return out


def _route_type_trips(idx: dict, today: str, live: set[str]) -> dict[str, dict[int, tuple[int, int]]]:
    """Previous.route_types of an index already read; {} when it is not one."""
    try:
        ops = idx.get("o") or []
        stops = idx.get("s") or []
        running = {id(t) for t in running_trips(idx, today)}
        counts: dict[str, dict[int, list[int]]] = defaultdict(lambda: defaultdict(lambda: [0, 0]))
        for t in day_trips(idx):
            op = ops[stops[t[2][0]][3]][0]
            group = _feed_group(op)
            if not group or op not in live:
                continue
            got = counts[group][t[4] if len(t) > 4 and isinstance(t[4], int) else 3]
            got[0] += id(t) in running
            got[1] += 1
        return {g: {rt: (n[0], n[1]) for rt, n in by.items()} for g, by in counts.items()}
    except (IndexError, KeyError, TypeError):
        return {}


def _previous(out: Path | None, today: str, idx: dict | None | object = _UNREAD) -> Previous | None:
    """The previous index as guard_feeds sees it; None without one. idx:
    that index, read_index(out), when the caller has it already."""
    if idx is _UNREAD:
        idx = read_index(out) if out is not None else None
    if not isinstance(idx, dict):
        return None
    prev = operator_stats_of(idx)
    if not prev:
        return None
    live = {op: n for op, n in (operator_running_trips_of(idx, today) or {}).items() if n}
    return Previous(
        prev,
        _group_trips(live),
        _group_trips({op: n for op, (n, _e) in prev.items() if op in live}),
        _route_type_trips(idx, today, set(live)),
        _feed_versions(idx),
    )


def _counts(parts: list[dict], today: str) -> tuple[dict[str, int], dict[str, int]]:
    """(running trips, all trips) per feed of parts."""
    running: dict[str, int] = {}
    total: dict[str, int] = {}
    for part in parts:
        op = part["op_id"]
        running[op] = running.get(op, 0) + len(running_trips(part, today))
        total[op] = total.get(op, 0) + len(day_trips(part))
    return _group_trips(running), _group_trips(total)


def _replaces(group: str) -> dict:
    """The feed's "replaces" (CITY_FEEDS), {} when it has none."""
    feed = next((f for f in CITY_FEEDS if f["id"] == group), None)
    return dict((feed or {}).get("replaces") or {})


def _is_replaced(spec: dict, version: str, route_types: Iterable[int]) -> bool:
    """Whether a feed's part (its feed_version, the route types of its
    trips) is the zip its "replaces" spec describes."""
    if not spec:
        return False
    if spec.get("unversioned") and bare_version(version):
        return False
    return bool(set(spec.get("dropped") or ()) & set(route_types))


def _replaced_trips(group: str, previous: Previous, on_running: bool) -> int | None:
    """The trips of the previous index's feed that its new source still
    runs (those of the other route types than "dropped"), counted as the
    guard counts (running or all); None when that index does not hold the
    zip the feed's source replaced. That zip had both: a part with fewer
    than MIN_GUARDED_TRIPS of the kept types is not it (a bus-only feed of
    the same id would otherwise pass on almost nothing)."""
    spec = _replaces(group)
    by_type = previous.route_types.get(group) or {}
    kinds = {rt for rt, (run, total) in by_type.items() if (run if on_running else total)}
    if not _is_replaced(spec, previous.versions.get(group, ""), kinds):
        return None
    dropped = set(spec.get("dropped") or ())
    kept = sum((run if on_running else total) for rt, (run, total) in by_type.items() if rt not in dropped)
    return kept if kept >= MIN_GUARDED_TRIPS else None


def _group_problem(
    group: str,
    previous: Previous,
    after_running: dict[str, int],
    after_all: dict[str, int],
    expired: dict[str, str],
    *,
    warn: bool = False,
) -> str:
    """Why guard_feeds refuses a rebuild for this feed, or "".

    A feed whose source changed on purpose ("replaces", CITY_FEEDS) is,
    while the previous index still holds the old zip, compared with that
    zip's trips of the route types the new source keeps: it must keep that
    share of them, and at least MIN_GUARDED_TRIPS, so a broken new zip of a
    handful of trips is still refused. With warn the accepted shrink is
    said on stderr."""
    prev, before, before_all = previous.stats, previous.running, previous.total
    running = before.get(group)
    if not running:
        return ""
    on_running, keep = guard_basis(running, before_all[group], MIN_TRIP_RATIO)
    if on_running:
        had, has = running, after_running.get(group, 0)
    else:
        had, has = before_all[group], after_all.get(group, 0)
    if not has and group in expired:
        return (f"{group} calendar ended {ymd(expired[group])} (had {had} trips,"
                f" the previous index runs until {ymd(_group_end(prev, group))})")
    if not has:
        return f"{group} missing (had {had} trips)"
    if had >= MIN_GUARDED_TRIPS and has < had * keep:
        if (not on_running and running >= had * GUARD_RUNNING_SHARE
                and after_running.get(group, 0) >= running * keep):
            # A small town: a good part of the previous trips has ended (an
            # old timetable bridged to the new one, bridge_parts), and the
            # zip has those that have not.
            return ""
        kept = _replaced_trips(group, previous, on_running)
        if kept is None:
            return f"{group} {has} trips vs {had}"
        floor = max(kept * keep, MIN_GUARDED_TRIPS)
        if has < floor:
            return (f"{group} {has} trips vs {had} ({kept} of them of the route types its new source"
                    " keeps)")
        if warn:
            print(f"warn {group} {has} trips vs {had}: the previous index has the zip its source replaced;"
                  f" taken, as {kept} of those are of the route types the new source keeps", file=sys.stderr)
    return ""


def _feed_problem(fid: str, previous: Previous | None, got: list[dict], today: str) -> str:
    """_group_problem for one city feed built from got (its parts with
    trips), quietly: what guard_feeds would say about it, or ""."""
    if previous is None:
        return ""
    ended = dict(stale_parts(got, today))
    fresh = [p for p in got if p["op_id"] not in ended]
    expired = {fid: max(ended.values())} if ended and not fresh else {}
    return _group_problem(fid, previous, *_counts(fresh, today), expired)


def guard_feeds(
    out: Path,
    parts: list[dict],
    allow: set[str] | None = None,
    *,
    expired: dict[str, str] | None = None,
    today: str | None = None,
    previous: Previous | None | object = _UNREAD,
) -> None:
    """Refuse a rebuild that loses a feed the previous index had, or most of
    its trips. Without a previous index there is nothing to compare.

    An operator whose trips in the previous index have all ended has
    nothing left to lose: a seasonal feed (Bahart after its last sailing)
    or an expired zip leaves the index without blocking every other feed.
    A feed that still runs is compared on the trips that still run, on both
    sides, when enough of them do (guard_basis), so a feed whose summer
    service ended is not refused for it; otherwise on all its trips. A feed
    dropped for an ended calendar (expired: feed id -> last day) while the
    previous index still runs it is refused, and the message says so.
    previous: _previous(out, today), when the caller has it already."""
    today = today or date.today().strftime("%Y%m%d")
    if previous is _UNREAD:
        previous = _previous(out, today)
    if previous is None:
        return
    allow = allowed_missing() if allow is None else allow
    expired = expired or {}
    prev, before = previous.stats, previous.running
    after_running, after_all = _counts(parts, today)
    for group, had in sorted(_group_trips({op: n for op, (n, _e) in prev.items()}).items()):
        if group not in before and not after_all.get(group):
            print(f"warn {group}: calendar ended {ymd(_group_end(prev, group))} in the previous index"
                  f" as well; its {had} trips leave the index", file=sys.stderr)
    problems = []
    # A retired feed (no longer configured, so no group of its own) leaves
    # only with the operator that took its place: the cards saved with it
    # move there.
    for old, into in sorted(RETIRED_FEEDS.items()):
        if old not in prev or old in allow or "all" in allow:
            continue
        if any(p["op_id"] == into and p.get("t") for p in parts):
            print(f"warn {old}: retired, {into} gives its network; its {prev[old][0]} trips leave the index",
                  file=sys.stderr)
        else:
            problems.append(f"{old} retired, but {into}, which gives its network, is missing")
    for group in sorted(before):
        if group in allow or "all" in allow:
            continue
        why = _group_problem(group, previous, after_running, after_all, expired, warn=True)
        if why:
            problems.append(why)
    if problems:
        raise IndexGuardError(
            f"refusing to replace {out.name}: " + "; ".join(problems)
            + f" (set {ALLOW_MISSING_ENV} to accept)"
        )


# A feed that renumbers its stops (Szeged's SZKT zip gave every stop a new
# id) would leave the cards saved with the old ids behind. Such a feed names
# a static table in CITY_FEEDS, generated once from the last index before
# the renumbering (scripts/stop_id_map.py): "stop_ids", feed stop id -> (the
# old id, the old stop's latitude, longitude, its basic modes), ids without
# the feed's prefix (a bare old id has no place to check, one without modes
# no mode). keep_stop_ids gives those stops the old id and stop number back
# when the feed loads, unless the feed's stop is more than KEEP_ID_M from
# the old stop's place or serves none of its modes (_other_stop: an id the
# feed reused for another stop must not take over the cards saved with the
# old one), and warns about the ones it refused and about table stops the
# feed no longer has (a card of any version
# matches a saved stop by the number in its id) and keeps the feed's own
# id, which realtime feeds name the stop by, as the stop row's fourth
# element (write_index writes it as the fifth, after the operator).
# "stop_aliases", old id -> (feed stop id, the old stop's latitude,
# longitude), are the old ids left over (two old stops that became one),
# written as the index's "al" (stop_aliases, read by gtfs.js
# volanMatchStop) unless the feed's stop is more than ALIAS_KEEP_M from the
# old stop's place. Neither depends on the index in place: every
# build (release, weekly Pages, the local updater) gives the same stops the
# same ids, a build without the feed loses nothing, and the tables do not
# grow. Feeds without a table keep the feed's ids.
# stop_id_map pairs within 50 m; a feed moving a pole a little keeps it.
# The opposite pole of a stop is 20-40 m away: within KEEP_ID_M, so a kept
# id must also be on a stop of a mode of the old stop's (a name check
# would refuse the renamed stops, a fifth of the table).
KEEP_ID_M = 60.0
# stop_id_map makes an alias of a stop up to 150 m away (NAME_ALIAS_M, a
# stop of the old stop's name). The build cannot tell those from the ones
# within 50 m, so every alias gets the wider bound: what it catches is an
# id the feed reused for a stop elsewhere, and an alias to a stop of the
# table is also left out when that stop is refused (KEEP_ID_M, its mode).
ALIAS_KEEP_M = 160.0


def basic_mode(route_type: object) -> int:
    """A GTFS route_type as its basic mode, the extended codes (700 bus, 800
    trolleybus, 900 tram, 100 rail...) as the basic ones, so SZKT's
    trolleybuses (800) are the old zip's (11)."""
    rt = route_type if isinstance(route_type, int) else 3
    if rt == 800:
        return 11
    for low, basic in ((100, 2), (200, 3), (400, 1), (700, 3), (900, 0), (1000, 4), (1300, 6), (1400, 7)):
        if low <= rt < low + 100:
            return basic
    return rt


def stop_modes(n: int, trips: Iterable[list]) -> list[set[int]]:
    """The basic modes of the trips serving each of a part's n stops."""
    out: list[set[int]] = [set() for _ in range(n)]
    for t in trips:
        m = basic_mode(t[4] if len(t) > 4 else 3)
        for p in t[2]:
            if isinstance(p, int) and 0 <= p < n:
                out[p].add(m)
    return out


def _old_id(entry: str | tuple) -> str:
    """The id of a "stop_ids" or "stop_aliases" entry: (id, lat, lon[,
    modes]) or a bare id."""
    return entry if isinstance(entry, str) else str(entry[0])


# The stop id table warnings printed in this build (build_city_index sets
# it): a feed loaded twice (a new zip refused, the one in base taken) warns
# once. None outside a build: every call warns.
_warned: set[str] | None = None


def _table_warning(fid: str, text: str) -> None:
    """A stop id table problem: an annotation on GitHub Actions (the
    release and the weekly Pages build), a warn line elsewhere; once per
    build."""
    if _warned is not None:
        if f"{fid}: {text}" in _warned:
            return
        _warned.add(f"{fid}: {text}")
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::warning title=Stop id table stale::{fid}: {text}")
    else:
        print(f"warn {fid}: {text}", file=sys.stderr)


def _too_far(entry: str | tuple, g: list, i: int, limit: float) -> bool:
    """Whether stop i of a part (coordinates g) is more than limit from the
    old stop's place in its table entry (a bare id has none)."""
    return (not isinstance(entry, str) and len(g) >= 2 * i + 2 and bool(g[2 * i] or g[2 * i + 1])
            and _meters((entry[1], entry[2]), (g[2 * i] / 1e5, g[2 * i + 1] / 1e5)) > limit)


def _other_stop(entry: str | tuple, g: list, i: int, modes: set[int]) -> bool:
    """Whether stop i of a part (coordinates g, served by trips of modes) is
    not the old stop of its "stop_ids" entry: more than KEEP_ID_M from its
    place, or serving none of its modes (an entry without modes, or a stop
    without trips, has none to compare)."""
    old_modes = entry[3] if not isinstance(entry, str) and len(entry) > 3 else ()
    return _too_far(entry, g, i, KEEP_ID_M) or bool(old_modes and modes and not modes & set(old_modes))


def _feed_aliases(parts: list[dict], feed: dict) -> tuple[dict[str, str], int, int, list[str]]:
    """The feed's "stop_aliases" against parts: (old id -> the id in parts of
    the stop it is an alias of, how many are left out because their stop is
    missing, how many because it is a stop of the "stop_ids" table refused
    there (_other_stop), and the old ids left out because their stop is
    more than ALIAS_KEEP_M from the old stop's place in the alias's
    entry: the feed reused the id for a stop elsewhere). The stop is found
    by the feed's id (a row's fourth element once it kept an old id), so a
    part carried from an earlier index resolves too. One whose old id the
    parts have (a zip from before the renumbering) is not missing:
    write_index leaves it out anyway."""
    table: dict[str, str | tuple] = feed.get("stop_aliases") or {}
    ids: dict[str, str | tuple] = feed.get("stop_ids") or {}
    prefix = f"{feed['id']}:"
    at: dict[str, tuple[str, list, int]] = {}
    far: set[str] = set()
    every: set[str] = set()
    for part in parts:
        if part["op_id"] != feed["id"]:
            continue
        g = part.get("g") or []
        modes = stop_modes(len(part["s"]), part.get("t") or [])
        for i, row in enumerate(part["s"]):
            sid = str(row[3]) if len(row) > 3 and row[3] else str(row[0])
            every.update((sid, str(row[0])))
            entry = ids.get(sid.removeprefix(prefix)) if sid.startswith(prefix) else None
            if entry is not None and _other_stop(entry, g, i, modes[i]):
                far.add(sid)
                continue
            at.setdefault(sid, (str(row[0]), g, i))
    out: dict[str, str] = {}
    missing = refused = 0
    moved: list[str] = []
    for old, entry in table.items():
        fid = prefix + _old_id(entry)
        if fid in at and _too_far(entry, at[fid][1], at[fid][2], ALIAS_KEEP_M):
            moved.append(old)
        elif fid in at:
            out[prefix + old] = at[fid][0]
        elif fid in far:
            refused += 1
        elif prefix + old not in every:
            missing += 1
    return out, missing, refused, moved


def keep_stop_ids(parts: list[dict], feed: dict) -> int:
    """Apply feed's "stop_ids" table to its parts' stop rows, in place: a
    listed stop takes the old id and stop number and keeps the feed's id
    as the row's fourth element, unless it is not the old stop: more than
    KEEP_ID_M from its place or of none of its modes (_other_stop). A stop
    whose old id the feed has given another stop itself keeps its own.
    Returns how many took an old id. Warns, with
    their count, about the refused ones and about table stops the feed has
    neither under the table's id nor under the old id (a zip from before
    the renumbering has the old ids): it renumbered again, regenerate the
    table. The "stop_aliases" left out of the index for the same reasons
    (_feed_aliases) are counted in the same warnings."""
    table: dict[str, str | tuple] = feed.get("stop_ids") or {}
    if not table and not feed.get("stop_aliases"):
        return 0
    prefix = f"{feed['id']}:"
    own = {str(row[0]) for part in parts for row in part["s"]}
    listed: set[str] = set()
    far: list[str] = []
    kept = 0
    for part in parts:
        g = part.get("g") or []
        modes = stop_modes(len(part["s"]), part.get("t") or [])
        for i, row in enumerate(part["s"]):
            sid = str(row[0])
            key = sid.removeprefix(prefix)
            entry = table.get(key) if sid.startswith(prefix) else None
            if entry is None:
                continue
            listed.add(key)
            old = _old_id(entry)
            if _other_stop(entry, g, i, modes[i]):
                far.append(key)
                continue
            if prefix + old not in own:
                row[:] = [prefix + old, row[1], old, sid]
                kept += 1
    missing = sum(1 for key, entry in table.items() if key not in listed and prefix + _old_id(entry) not in own)
    _aliases, gone, refused, moved = _feed_aliases(parts, feed)
    n_aliases = len(feed.get("stop_aliases") or {})
    if missing or gone:
        also = f" and the stops of {gone} of its {n_aliases} stop aliases (left out)" if gone else ""
        _table_warning(feed["id"], f"{missing} of the {len(table)} stops of its stop id table{also} are not in"
                       " the feed; regenerate it (scripts/stop_id_map.py)")
    if far:
        also = f"; {refused} of its {n_aliases} stop aliases to them are left out" if refused else ""
        _table_warning(feed["id"], f"{len(far)} of the {len(table)} stops of its stop id table are more than"
                       f" {KEEP_ID_M:.0f} m from the old stop or serve none of its modes"
                       f" ({', '.join(sorted(far)[:5])}) and keep the feed's ids{also}; regenerate the table"
                       " (scripts/stop_id_map.py)")
    if moved:
        _table_warning(feed["id"], f"{len(moved)} of its {n_aliases} stop aliases are to a stop more than"
                       f" {ALIAS_KEEP_M:.0f} m from the old stop ({', '.join(sorted(moved)[:5])}) and are left"
                       " out; regenerate the table (scripts/stop_id_map.py)")
    return kept


def stop_id_counts(parts: list[dict]) -> dict[str, int]:
    """The "stop_ids" tables of CITY_FEEDS against parts: kept_ids, the stops
    whose id is the old one their table gives them (in a part carried from
    an earlier index too, while the table still gives it), listed_ids, the
    table stops the parts have (by the feed's id), table_ids, the tables'
    size, and dropped_aliases, the "stop_aliases" of the feeds in parts left
    out of "al" (their stop missing or too far, _feed_aliases)."""
    kept = listed = size = dropped = 0
    for feed in CITY_FEEDS:
        if feed.get("stop_aliases") and any(part["op_id"] == feed["id"] for part in parts):
            _aliases, gone, refused, moved = _feed_aliases(parts, feed)
            dropped += gone + refused + len(moved)
        table: dict[str, str | tuple] = feed.get("stop_ids") or {}
        if not table:
            continue
        prefix = f"{feed['id']}:"
        size += len(table)
        for part in parts:
            if part["op_id"] != feed["id"]:
                continue
            for row in part["s"]:
                sid = str(row[3]) if len(row) > 3 and row[3] else str(row[0])
                entry = table.get(sid.removeprefix(prefix)) if sid.startswith(prefix) else None
                if entry is None:
                    continue
                listed += 1
                kept += len(row) > 3 and str(row[0]) == prefix + _old_id(entry)
    return {"kept_ids": kept, "listed_ids": listed, "table_ids": size, "dropped_aliases": dropped}


def stop_id_summary(info: dict) -> str:
    """The build summary's line on the stop id tables and aliases."""
    return (f"stop ids: {info.get('kept_ids', 0)} kept from the stop id tables ({info.get('listed_ids', 0)}"
            f" of their {info.get('table_ids', 0)} stops in the feeds), {info.get('aliases', 0)} aliases"
            + (f" ({info['dropped_aliases']} left out)" if info.get("dropped_aliases") else ""))


def stop_aliases(parts: list[dict]) -> dict[str, str]:
    """Old stop id -> the id in parts of the stop it is an alias of, from the
    "stop_aliases" tables of CITY_FEEDS, for write_index's "al". The stop is
    found by the feed's id (a row's fourth element once it kept an old id),
    so a part carried from an earlier index (CARRY_ENV) resolves too; an
    alias whose stop the parts lack, or whose stop is not the old one (too
    far from its old stop's place, or keep_stop_ids refused it: the feed
    reused its id for another stop), is left out (_feed_aliases)."""
    out: dict[str, str] = {}
    for feed in CITY_FEEDS:
        if feed.get("stop_aliases"):
            out.update(_feed_aliases(parts, feed)[0])
    return out


def build_city_index(
    base: Path,
    out: Path,
    volan_zip: Path | None = None,
    *,
    today: str | None = None,
    zips: dict[str, Path] | None = None,
    carry: Path | None = None,
    bridge: Path | None = None,
    volan_from: Path | None = None,
) -> dict:
    """Build and write the city index; info["skipped"] lists the feeds left
    out, info["expired"] those of them whose calendar ended (id -> last day),
    info["rejected"] the new zips (zips, see collect_parts) not used,
    info["refused"] those of them rejected for their content (id -> why,
    until) and info["carried"] the feeds taken from carry (the previous
    release's index, see collect_parts and _carry_refused) because their own
    zip failed (id -> why), without carry the Volán towns alone, from
    volan_from; info["bridged"] the operators whose new timetable begins after
    today and that keep the previous index's trips until then (bridge_parts:
    from bridge, else carry, else the index in place at out); kept_ids,
    listed_ids, table_ids and dropped_aliases are stop_id_counts'."""
    global _warned
    # A feed loaded twice (a new zip refused) warns once.
    outer, _warned = _warned, set()
    try:
        return _build_city_index(base, out, volan_zip, today=today, zips=zips, carry=carry, bridge=bridge,
                                 volan_from=volan_from)
    finally:
        _warned = outer


def _build_city_index(base: Path, out: Path, volan_zip: Path | None, *, today: str | None,
                      zips: dict[str, Path] | None, carry: Path | None, bridge: Path | None,
                      volan_from: Path | None) -> dict:
    today = today or date.today().strftime("%Y%m%d")
    # Read once for the guards: about a second on the release index. Only
    # what they need is kept while the feeds load.
    idx = read_index(out)
    previous = _previous(out, today, idx)
    calendars = operator_calendars(idx)
    del idx
    allow = allowed_missing()
    parts, failed, expired, rejected, refused, carried = collect_parts(
        base, volan_zip, today=today, zips=zips, out=out, previous=previous, allow=allow, carry=carry
    )
    # The guard sees a new zip that begins after today on its own, against
    # the previous index's trips from the day it begins (_previous_at), and
    # only then does bridge_parts add the old trips for the days before it.
    # out is still the previous index here.
    guard_previous = _previous_at(out, previous, _late_groups(parts, calendars, today))
    if guard_previous is not None and (carry or volan_from):
        kept = _carry_refused(parts, failed, expired, guard_previous, carry, volan_from, allow, today)
        if kept:
            carried.update(kept)
            guard_previous = _previous_at(out, previous, _late_groups(parts, calendars, today))
    guard_feeds(out, parts, allow, expired=expired, today=today, previous=guard_previous)
    bridged = bridge_parts(parts, bridge or carry or out, today)
    # guard_feeds is the city index's guard: write_index's overall count
    # would also count trips whose calendar already ended (several feeds end
    # on 31 December) and ignore HUNGARIAN_TRANSPORT_ALLOW_MISSING.
    # The stops that kept an old id (keep_stop_ids, when the feeds loaded).
    counts = stop_id_counts(parts)
    info = write_index(parts, out, with_operators=True, today=today, guard_total=False,
                       aliases=stop_aliases(parts))
    info.update(counts)
    info["skipped"] = failed
    info["expired"] = expired
    info["rejected"] = rejected
    info["refused"] = refused
    info["carried"] = carried
    info["bridged"] = bridged
    return info


def main() -> None:
    base = Path(".")
    volan = Path("volanbusz_gtfs.zip")
    carry = (os.environ.get(CARRY_ENV) or "").strip()
    if not volan.exists():
        try:
            download_volan(volan)
        except Exception as err:
            # With an index to carry the towns from, as for any other feed.
            if not carry:
                raise
            print(f"warn {feed_error('volan-local', err)}", file=sys.stderr)
    bridge = (os.environ.get(BRIDGE_ENV) or "").strip()
    info = build_city_index(base, OUT, volan, carry=Path(carry) if carry else None,
                            bridge=Path(bridge) if bridge else None)
    print("wrote", OUT, info)
    print(stop_id_summary(info))


if __name__ == "__main__":
    main()
