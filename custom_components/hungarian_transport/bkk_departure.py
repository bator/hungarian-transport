"""BKK (FUTÁR) boards for the next departure sensors (departure.py).

mavplusz.hu's planner (planner_board.py) has no BKK feed, so a BKK sensor
reads FUTÁR through the integration's own proxy (futar.FutarProxy): the same
key, cache, rate limit and, while FUTÁR fails, the same mavplusz.hu fallback
for boards and trip details as the cards. It exists only while a FUTÁR key
is configured.

- The origin and destination are named as FUTÁR names the stop ("Széll
  Kálmán tér M", "Móricz Zsigmond körtér") or given by FUTÁR id
  ("BKK_F00941", a stop area "BKK_CSF00940"). A name is looked up with
  search.json, the BKK stops of exactly that name kept (a trailing " M" of a
  street stop beside a metro may be left out); each stop's area (its parent
  station) is asked, else the stop itself.
- The board is arrivals-and-departures-for-stop.json of each of those (at
  most MAX_ORIGINS), merged, one row a trip; FUTÁR cuts a busy board off
  at about 60 rows.
- With a destination, a trip counts when it stops there after the row's
  own call at the origin (reach: a loop line calls there twice;
  trip-details.json, kept per trip for TRIP_TTL, at most NEW_TRIPS new
  trips a refresh, none after one FUTÁR did not answer); its ride time is
  from the same answer. The rows end before a trip not known to go there or
  not (its details failed, or are left for the next refresh): the one after
  it is not the next departure. Such a board is marked "incomplete".

query() answers as planner_board.PlannerDepartures.query does: {"feed",
"departures"}, or with "error" (PLANNER_NO_STOP for a name FUTÁR does not
know, else the FUTÁR service's codes) and "detail"; with "partial", the
stop areas (their ids) whose board failed while another's answered: the
rows are the others' only, and the sensor keeps the ones it knew of those
(departure.py; a row's "area"); with "stop_alerts", the disruptions of the
stop itself, which are on its rows too when it has any; with "no_alerts",
an area's board that mavplusz.hu gave in FUTÁR's place: it tells of none,
which does not say there is none; with "all_alerts", the disruptions of
every departure looked at, those past the limit too; with "incomplete", rows that end before
the board does (above): there may be more, also when there are none. It never
raises.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import Callable, Iterable, Mapping
import math
import re
import time
from typing import Any, Protocol

from . import planner_board
from .futar import (
    FutarAuthError,
    FutarBadRequest,
    FutarError,
    FutarRateLimited,
    FutarStatusError,
)
from .responses import (
    FUTAR_AUTH,
    FUTAR_BAD_REQUEST,
    FUTAR_RATE_LIMITED,
    FUTAR_UNAVAILABLE,
    PLANNER_NO_STOP,
)

FEED = "bkk"
BOARD = "arrivals-and-departures-for-stop.json"
SEARCH = "search.json"
TRIP = "trip-details.json"

# A FUTÁR stop or stop area id typed in place of a name.
_ID = re.compile(r"^BKK_[A-Z0-9_]+$", re.IGNORECASE)
# Stop areas of the same name asked at most (a name such as "Kossuth Lajos
# utca" is several areas; each is one board call a refresh).
MAX_ORIGINS = 4
# A name's stops are looked up again after this long (FUTÁR's ids are
# stable; a failed lookup is not kept).
STOPS_TTL = 6 * 3600
# A trip's stops (does it reach the destination, its ride time) are kept
# this long: long enough that a refresh asks only for the trips new on the
# board, short enough that a detour shows within the hour.
TRIP_TTL = 30 * 60
# That a trip does not reach the destination, by mavplusz.hu's details in
# FUTÁR's stead, is kept this long only: they may lack FUTÁR's station id of
# a stop, and FUTÁR may be back.
STAND_IN_TTL = 10 * 60
TRIPS_KEPT = 512
# trip-details.json calls one refresh makes at most: a first refresh of a
# busy board checks the first few trips, the next ones the rest.
NEW_TRIPS = 12
# The same for an action (get_departures), which asks once and has no next
# refresh: at a hub a dozen departures may go elsewhere before the first one
# to the destination (Széll Kálmán tér to Hűvösvölgy, 2026-12-31).
ACTION_TRIPS = 48
# A query made before the proxy is attached (a sensor's first refresh while
# the integration is still starting) waits for it this long at most.
ATTACH_WAIT = 30.0
# Departures this far back are still on the board (as the cards' grace).
GRACE = 60


class FutarGetter(Protocol):
    async def get(self, path: str, params: dict[str, Any]) -> dict: ...


def _fold(name: Any) -> str:
    return planner_board.fold(name)


def _bare(folded: str) -> str:
    """A folded name without the " M" a street stop beside a metro has."""
    return folded[:-2] if folded.endswith(" m") else folded


def _num(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    # json reads 1e999 as inf, which int() refuses.
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return int(value)


def _data(answer: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """An answer's entry and references."""
    data = answer.get("data") if isinstance(answer, dict) else None
    data = data if isinstance(data, dict) else {}
    entry = data.get("entry") if isinstance(data.get("entry"), dict) else {}
    refs = data.get("references") if isinstance(data.get("references"), dict) else {}
    return entry, refs


def _refs(refs: Mapping[str, Any], kind: str) -> dict[str, Any]:
    out = refs.get(kind)
    return out if isinstance(out, dict) else {}


def is_bkk_route(route: Mapping[str, Any]) -> bool:
    """Whether a FUTÁR route is BKK's own: not a MÁV train or a Volán coach
    (src/lib/names.js routeMatchesMode, mode bkk)."""
    kind = str(route.get("type") or "").upper()
    if kind in ("RAIL", "RAILWAY", "TRAIN"):
        return False
    if kind == "COACH" or str(route.get("id") or "").lower().startswith("volan_"):
        return False
    return "volan" not in str(route.get("agencyId") or "").lower()


def is_bkk_stop(stop: Mapping[str, Any]) -> bool:
    """Whether a search result is a BKK stop (src/lib/names.js isBkkStop)."""
    sid = str(stop.get("id") or "")
    kind = str(stop.get("type") or "").upper()
    if not sid.upper().startswith("BKK_") or sid.upper().startswith("BKK_0055"):
        return False
    return kind not in ("RAIL", "RAILWAY", "TRAIN", "COACH")


def matching_stops(stops: Iterable[Mapping[str, Any]], name: str) -> list[str]:
    """The ids to ask for a name: each BKK stop of exactly that name (else
    of that name but for a trailing " M"), by its area when it has one."""
    want = _fold(name)
    exact: list[str] = []
    loose: list[str] = []
    for stop in stops:
        if not isinstance(stop, Mapping) or not is_bkk_stop(stop):
            continue
        folded = _fold(stop.get("name"))
        target = exact if folded == want else loose if _bare(folded) == _bare(want) else None
        if target is None:
            continue
        sid = str(stop.get("parentStationId") or stop.get("id"))
        if sid not in target:
            target.append(sid)
    return (exact or loose)[:MAX_ORIGINS]


def is_id(name: Any) -> bool:
    """Whether a stop is given by its FUTÁR id."""
    return bool(_ID.match(str(name or "").strip()))


def name_matcher(name: str) -> Callable[[Any], bool]:
    """Whether another stop name is this one, but for a trailing " M"."""
    want = _bare(_fold(name))
    return lambda other: bool(want) and _bare(_fold(other)) == want


def _time(st: Mapping[str, Any], *fields: str) -> int | None:
    for field in fields:
        value = _num(st.get(field))
        if value is not None:
            return value
    return None


def reach(
    details: Any,
    pole: str,
    origin_ids: frozenset[str],
    dest: str,
    dest_ids: frozenset[str] = frozenset(),
    sched: int | None = None,
) -> tuple[bool, int | None]:
    """Whether a trip (its trip-details.json) stops at dest (a stop of that
    name, or one of dest_ids or in their area) after the origin, and its
    ride time in seconds there when known. The origin is the board's pole,
    else (a trip without it) one of the origin's stops or in their area; of
    several such calls (a loop line passes the stop twice), the one whose
    timetable time is nearest to sched, the row's."""
    entry, refs = _data(details)
    stops = _refs(refs, "stops")
    times = entry.get("stopTimes") if isinstance(entry.get("stopTimes"), list) else []

    def at_pole(st: Mapping[str, Any]) -> bool:
        return str(st.get("stopId") or "") == pole

    def at_origin(st: Mapping[str, Any]) -> bool:
        sid = str(st.get("stopId") or "")
        stop = stops.get(sid) if isinstance(stops.get(sid), dict) else {}
        return sid in origin_ids or str(stop.get("parentStationId") or "") in origin_ids

    def off_sched(i: int) -> float:
        at = _time(times[i], "departureTime", "arrivalTime")
        return abs(at - sched) if at is not None and sched is not None else math.inf

    known = [i for i, st in enumerate(times) if isinstance(st, dict)]
    calls = [i for i in known if at_pole(times[i])] or [i for i in known if at_origin(times[i])]
    if not calls:
        return False, None
    start = min(calls, key=off_sched)
    named = name_matcher(dest)

    def is_dest(sid: str, stop: Mapping[str, Any]) -> bool:
        return sid in dest_ids or str(stop.get("parentStationId") or "") in dest_ids or named(stop.get("name"))

    origin = times[start]
    for st in times[start + 1 :]:
        if not isinstance(st, dict):
            continue
        sid = str(st.get("stopId") or "")
        stop = stops.get(sid)
        if not isinstance(stop, dict) or not is_dest(sid, stop):
            continue
        # Live with live, timetable with timetable (src/lib/departures.js
        # travelMin): the answer is kept, its predictions age.
        live_from = _time(origin, "predictedDepartureTime", "predictedArrivalTime")
        live_to = _time(st, "predictedArrivalTime", "predictedDepartureTime")
        plan_from = _time(origin, "departureTime", "arrivalTime")
        plan_to = _time(st, "arrivalTime", "departureTime")
        if live_from and live_to:
            travel = live_to - live_from
        elif plan_from and plan_to:
            travel = plan_to - plan_from
        else:
            travel = None
        return True, travel if travel is not None and 0 < travel <= 86400 else None
    return False, None


def _alert_texts(alerts: Mapping[str, Any], ids: Iterable[Any], now: float) -> list[str]:
    """The headers (Hungarian first) of FUTÁR's references.alerts named by
    ids that are in force at now: the departure's disruptions."""
    out: list[str] = []
    for aid in ids:
        alert = alerts.get(aid) if isinstance(aid, str) else None
        if not isinstance(alert, dict):
            continue
        start, end = _num(alert.get("start")), _num(alert.get("end"))
        if (start and start > now) or (end and end < now):
            continue
        header = alert.get("header")
        texts = header.get("translations") if isinstance(header, dict) else None
        if not isinstance(texts, dict):
            texts = {"": header} if isinstance(header, str) else {}
        text = next((texts[k] for k in ("hu", "en", "") if isinstance(texts.get(k), str) and texts[k].strip()), "")
        text = " ".join(text.split())[:300]
        if text and text not in out:
            out.append(text)
    return out[:4]


def _stop_alert_ids(entry: Mapping[str, Any]) -> list[Any]:
    ids = entry.get("alertIds")
    return ids if isinstance(ids, list) else []


def stop_alerts(answers: Mapping[str, Any], now: float) -> list[str]:
    """The disruptions of the stop itself on the boards' answers."""
    out: list[str] = []
    for answer in answers.values():
        entry, refs = _data(answer)
        out += [text for text in _alert_texts(_refs(refs, "alerts"), _stop_alert_ids(entry), now) if text not in out]
    return out


def board_rows(answers: Mapping[str, Any], now: float, minutes: int) -> list[dict[str, Any]]:
    """The BKK departures of the boards' answers (by the id asked) still to
    come within minutes, one a trip (its first call still to come: a loop
    line passes the stop twice), in time order, as planner_board's rows;
    "area" is the id whose board has it."""
    latest = now + minutes * 60
    seen: set[tuple[str, str, int]] = set()
    rows: list[dict[str, Any]] = []
    for area, answer in answers.items():
        entry, refs = _data(answer)
        routes = _refs(refs, "routes")
        trips = _refs(refs, "trips")
        stops = _refs(refs, "stops")
        alerts = _refs(refs, "alerts")
        stop_ids = _stop_alert_ids(entry)
        times = entry.get("stopTimes") if isinstance(entry.get("stopTimes"), list) else []
        for st in times:
            if not isinstance(st, dict):
                continue
            tid = str(st.get("tripId") or "")
            sched = _num(st.get("departureTime"))
            pole = str(st.get("stopId") or entry.get("stopId") or "")
            if not tid or sched is None or (tid, pole, sched) in seen:
                continue
            trip = trips.get(tid) if isinstance(trips.get(tid), dict) else {}
            route = routes.get(trip.get("routeId")) if isinstance(routes.get(trip.get("routeId")), dict) else {}
            if not is_bkk_route(route):
                continue
            live = _num(st.get("predictedDepartureTime"))
            dep = live or sched
            if dep < now - GRACE or dep > latest:
                continue
            seen.add((tid, pole, sched))
            stop = stops.get(pole) if isinstance(stops.get(pole), dict) else {}
            own = st.get("alertIds") if isinstance(st.get("alertIds"), list) else []
            texts = _alert_texts(alerts, [*own, *stop_ids], now) if alerts else []
            rows.append(
                {
                    **({"alerts": texts} if texts else {}),
                    "trip_id": tid,
                    "route": " ".join(str(route.get("shortName") or "").split()),
                    "headsign": str(trip.get("tripHeadsign") or st.get("stopHeadsign") or ""),
                    "stop": pole,
                    "area": area,
                    "platform": str(stop.get("platformCode") or ""),
                    "sched": sched,
                    "dep": dep,
                    "delay": dep - sched if live else 0,
                    "realtime": live is not None,
                }
            )
    rows.sort(key=lambda row: row["dep"])
    first: dict[str, dict[str, Any]] = {}
    for row in rows:
        first.setdefault(row["trip_id"], row)
    return list(first.values())


class BkkDepartures:
    """The next departure sensors' BKK boards, through the FUTÁR proxy."""

    def __init__(self, proxy: FutarGetter | None = None, clock: Callable[[], float] = time.time) -> None:
        self._proxy = proxy
        self._ready = asyncio.Event()
        if proxy is not None:
            self._ready.set()
        self._closed = False
        self._clock = clock
        self._stops: dict[str, tuple[float, list[str]]] = {}
        self._trips: OrderedDict[tuple[str, str, int, str], tuple[float, bool, int | None]] = OrderedDict()

    def attach(self, proxy: FutarGetter) -> None:
        """The FUTÁR proxy, once the integration has made it."""
        self._proxy = proxy
        self._ready.set()

    @property
    def key_rejected(self) -> bool:
        """The proxy's key was refused (its fallback may have answered)."""
        return bool(getattr(self._proxy, "key_rejected", False))

    def close(self) -> None:
        """The entry unloads: a query still waiting for the proxy gives up."""
        self._closed = True
        self._ready.set()

    async def _origin_ids(self, name: str) -> list[str]:
        text = " ".join(str(name or "").split())
        if _ID.match(text):
            return [text.upper()]
        key = _fold(text)
        if not key:
            return []
        hit = self._stops.get(key)
        now = self._clock()
        if hit and hit[0] > now:
            return hit[1]
        answer = await self._proxy.get(SEARCH, {"query": text[:100]})
        _entry, refs = _data(answer)
        ids = matching_stops(_refs(refs, "stops").values(), text)
        if ids:
            self._stops[key] = (now + STOPS_TTL, ids)
        return ids

    def _known(self, row: Mapping[str, Any], dest: str, expired: bool = False) -> tuple[bool, int | None] | None:
        """Whether row's trip reaches dest (and its ride time) as kept, with
        `expired` past its time too; None when it is not kept."""
        hit = self._trips.get((row["trip_id"], row["stop"], row["sched"], _fold(dest)))
        if hit and (expired or hit[0] > self._clock()):
            return hit[1], hit[2]
        return None

    async def _ask_trip(
        self, row: Mapping[str, Any], origin_ids: frozenset[str], dest: str, dest_ids: frozenset[str]
    ) -> tuple[bool, int | None]:
        details = await self._proxy.get(TRIP, {"tripId": row["trip_id"]})
        found = reach(details, row["stop"], origin_ids, dest, dest_ids, row["sched"])
        key = (row["trip_id"], row["stop"], row["sched"], _fold(dest))
        stand_in = isinstance(details, dict) and details.get("source") == "mavplusz"
        self._trips[key] = (self._clock() + (STAND_IN_TTL if stand_in and not found[0] else TRIP_TTL), *found)
        self._trips.move_to_end(key)
        while len(self._trips) > TRIPS_KEPT:
            self._trips.popitem(last=False)
        return found

    async def query(
        self,
        origin: str,
        dest: str | None,
        minutes: int,
        *,
        limit: int,
        routes: Iterable[str] = (),
        new_trips: int | None = None,
    ) -> dict[str, Any]:
        """new_trips: the trip-details.json calls made at most (NEW_TRIPS)."""
        most = NEW_TRIPS if new_trips is None else new_trips
        empty: dict[str, Any] = {"feed": FEED, "departures": []}
        if not self._ready.is_set():
            try:
                await asyncio.wait_for(self._ready.wait(), ATTACH_WAIT)
            except TimeoutError:
                pass
        if self._proxy is None or self._closed:
            return {**empty, "error": FUTAR_UNAVAILABLE, "detail": "Hungarian transport is starting or reloading"}
        minutes = max(planner_board.MIN_MINUTES, min(planner_board.MAX_MINUTES, int(minutes)))
        try:
            ids = await self._origin_ids(origin)
            if not ids:
                return {**empty, "error": PLANNER_NO_STOP, "detail": "the origin is not a BKK stop"}
            dest_ids = await self._origin_ids(dest) if dest else []
            if dest and not dest_ids:
                return {**empty, "error": PLANNER_NO_STOP, "detail": "the destination is not a BKK stop"}
            answers: dict[str, Any] = {}
            failed: list[str] = []
            failure: FutarError | None = None
            for sid in ids:
                try:
                    answers[sid] = await self._proxy.get(
                        BOARD,
                        {
                            "stopId": sid,
                            "minutesBefore": "0",
                            "minutesAfter": str(minutes),
                            "onlyDepartures": "true",
                            "includeReferences": "true",
                        },
                    )
                except FutarError as err:
                    # One area failing still leaves the others' rows, marked
                    # partial: the next departure may be the failed one's.
                    failed.append(sid)
                    failure = failure or err
            if not answers and failure is not None:
                raise failure
        except FutarError as err:
            return {**empty, **_error(err)}
        if failed:
            empty["partial"] = failed
        now = self._clock()
        about_stop = stop_alerts(answers, now)
        if about_stop:
            empty["stop_alerts"] = about_stop
        if any(isinstance(answer, dict) and answer.get("source") == "mavplusz" for answer in answers.values()):
            empty["no_alerts"] = True
        wanted = {_fold(route) for route in routes if _fold(route)}
        rows = [row for row in board_rows(answers, now, minutes) if not wanted or _fold(row["route"]) in wanted]
        all_alerts = list(dict.fromkeys(text for row in rows for text in row.get("alerts") or ()))
        if all_alerts:
            empty["all_alerts"] = all_alerts
        if not dest:
            return {**empty, "departures": rows[:limit]}
        origin_ids = frozenset(ids)
        out: list[dict[str, Any]] = []
        asked = 0
        failure = None
        for row in rows:
            if len(out) >= limit:
                break
            found = self._known(row, dest)
            if found is None and asked < most:
                asked += 1
                try:
                    found = await self._ask_trip(row, origin_ids, dest, frozenset(dest_ids))
                except FutarError as err:
                    failure = err
                    if not isinstance(err, FutarStatusError):
                        # FUTÁR does not answer (a status is its answer about
                        # this trip): the others would each wait for their
                        # timeout, one after the other. The next refresh asks.
                        asked = most
            if found is None:
                # Not asked now, or in vain: what an earlier answer said
                # stands in.
                found = self._known(row, dest, expired=True)
                if found is None:
                    if failure is not None and not out:
                        # Whether this trip, the first not yet known, goes
                        # there is unknown: the next departure is too. The
                        # error lets the sensor keep its last rows.
                        return {"feed": FEED, "departures": [], **_error(failure)}
                    empty["incomplete"] = True
                    break
            reaches, travel = found
            if not reaches:
                continue
            row = dict(row)
            if travel is not None:
                row["arrival"] = row["dep"] + travel
                row["travel"] = round(travel / 60)
            out.append(row)
        return {**empty, "departures": out}


def _error(err: FutarError) -> dict[str, str]:
    if isinstance(err, FutarAuthError):
        code = FUTAR_AUTH
    elif isinstance(err, FutarRateLimited):
        code = FUTAR_RATE_LIMITED
    elif isinstance(err, FutarBadRequest):
        code = FUTAR_BAD_REQUEST
    else:
        code = FUTAR_UNAVAILABLE
    return {"error": code, "detail": str(err) or type(err).__name__}
