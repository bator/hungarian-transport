"""The codes a card service answers with instead of failing the call.

The websocket API logs every failed call at ERROR, and every open card
polls every 45 s: an outage is part of the answer, as {"error": code}. A
response code is not looked up in exceptions.*, so each service's
description (translations/*.json) explains its own codes; the contract
test reads CODES.
"""

from __future__ import annotations

from typing import Any

from .const import (
    SERVICE_BUBI_STATIONS,
    SERVICE_ELVIRA_BETWEEN,
    SERVICE_FUTAR,
    SERVICE_GET_DEPARTURES,
    SERVICE_PLANNER_BOARD,
    SERVICE_PLANNER_TRIP,
    SERVICE_REALTIME,
)

ELVIRA_UNAVAILABLE = "elvira_unavailable"
# The integration's own request limit, not MÁV being down.
ELVIRA_RATE_LIMITED = "elvira_rate_limited"
RT_UNAVAILABLE = "rt_unavailable"
RT_NO_FEED = "rt_no_feed"
FUTAR_AUTH = "futar_auth"
FUTAR_RATE_LIMITED = "futar_rate_limited"
FUTAR_BAD_REQUEST = "futar_bad_request"
FUTAR_UNAVAILABLE = "futar_unavailable"
# planner_board: the "Live data from MÁV's planner" option is off, the card's operator is
# not in the planner, its stop (or destination) was not found there, the
# integration's own limit or backoff held the request back, or the planner
# did not answer (an outage, a timeout, an answer not to trust).
PLANNER_OFF = "planner_off"
PLANNER_NO_FEED = "planner_no_feed"
PLANNER_NO_STOP = "planner_no_stop"
PLANNER_RATE_LIMITED = "planner_rate_limited"
PLANNER_UNAVAILABLE = "planner_unavailable"
PLANNER_NO_TRIP = "planner_no_trip"
# get_departures: no FUTÁR key for a BKK board (the planner's and FUTÁR's
# own codes otherwise).
DEPARTURES_NO_KEY = "no_futar_key"
# bubi_stations: MOL Bubi's feed did not answer, or the entry is starting.
BUBI_UNAVAILABLE = "bubi_unavailable"

CODES: dict[str, tuple[str, ...]] = {
    SERVICE_BUBI_STATIONS: (BUBI_UNAVAILABLE,),
    SERVICE_ELVIRA_BETWEEN: (ELVIRA_UNAVAILABLE, ELVIRA_RATE_LIMITED),
    SERVICE_REALTIME: (RT_UNAVAILABLE, RT_NO_FEED),
    SERVICE_FUTAR: (FUTAR_AUTH, FUTAR_RATE_LIMITED, FUTAR_BAD_REQUEST, FUTAR_UNAVAILABLE),
    SERVICE_GET_DEPARTURES: (
        PLANNER_OFF,
        DEPARTURES_NO_KEY,
        PLANNER_NO_FEED,
        PLANNER_NO_STOP,
        PLANNER_RATE_LIMITED,
        PLANNER_UNAVAILABLE,
        FUTAR_AUTH,
        FUTAR_BAD_REQUEST,
        FUTAR_RATE_LIMITED,
        FUTAR_UNAVAILABLE,
    ),
    SERVICE_PLANNER_BOARD: (
        PLANNER_OFF,
        PLANNER_NO_FEED,
        PLANNER_NO_STOP,
        PLANNER_RATE_LIMITED,
        PLANNER_UNAVAILABLE,
    ),
    SERVICE_PLANNER_TRIP: (
        PLANNER_OFF,
        PLANNER_NO_TRIP,
        PLANNER_RATE_LIMITED,
        PLANNER_UNAVAILABLE,
    ),
}


def error_answer(empty: dict[str, Any], code: str, detail: str | None = None) -> dict[str, Any]:
    """The service's answer without data: its empty fields, then the code
    and, when there is one, the detail (the order the cards were sent)."""
    out = {**empty, "error": code}
    if detail is not None:
        out["detail"] = detail
    return out
