"""Stop names a next departure sensor can pick from (the subentry flow's lists).

The cards' own indexes in www/ name every stop: the Volán index the Volán
network's ("Székesfehérvár, autóbusz-állomás", as mavplusz.hu names them),
the city index each city operator's (its stop ids are "<operator>:<id>")
and the MÁV index the stations ("st"). The flow offers these names in a
searchable list; a name typed in by hand is still taken (custom values), so
a network without a list here (BKK's FUTÁR names, a city network the index
lacks) keeps the free text field it had.

Read in the executor, once per change of the file: the names only, sorted
as people read them (folded), each once.
"""
from __future__ import annotations

from collections.abc import Callable
import gzip
import json
import logging
from pathlib import Path
import threading
from typing import Any

from .planner_board import fold

_LOGGER = logging.getLogger(__name__)

VOLAN_INDEX = "volan-index.json.gz"
CITY_INDEX = "city-index.json.gz"
MAV_INDEX = "mav-index.json.gz"
# An index far larger than any release ships is not read for a list.
MAX_INDEX_BYTES = 48 * 1024 * 1024
# A list longer than this is not offered (the free text field stays):
# the frontend's combo box filters as one types, but every option travels
# with the form. Cut alphabetically, it would silently lack the stops late
# in the alphabet (Zalaegerszeg). Well above the Volán network's names.
MAX_NAMES = 40000


def index_for(feed: str, city_operators: frozenset[str] | None = None) -> tuple[str, str | None] | None:
    """(index file, city operator or None) whose stops name feed's, or None
    when no index has them (BKK, a city network the index lacks)."""
    if feed == "volan":
        return VOLAN_INDEX, None
    if feed in ("mav", "gysev"):
        return MAV_INDEX, None
    if city_operators is None or feed in city_operators:
        return CITY_INDEX, feed
    return None


def _names_of(index: Any, operator: str | None, file: str) -> list[str]:
    if not isinstance(index, dict):
        return []
    raw: list[str] = []
    if file == MAV_INDEX:
        for row in index.get("st") or ():
            if isinstance(row, list) and row and isinstance(row[0], str):
                raw.append(row[0])
    else:
        prefix = f"{operator}:" if operator else None
        for row in index.get("s") or ():
            if not isinstance(row, list) or len(row) < 2 or not isinstance(row[1], str):
                continue
            if prefix is not None and not str(row[0]).startswith(prefix):
                continue
            raw.append(row[1])
    seen: dict[str, str] = {}
    for name in raw:
        text = " ".join(name.split())
        key = fold(text)
        if key and key not in seen:
            seen[key] = text
    if len(seen) > MAX_NAMES:
        _LOGGER.warning(
            "%s has %d stop names, over the %d a list takes: the stop is typed in", file, len(seen), MAX_NAMES
        )
        return []
    return [seen[k] for k in sorted(seen)]


def _operators(index: Any) -> frozenset[str]:
    rows = index.get("o") if isinstance(index, dict) else None
    return frozenset(str(r[0]) for r in rows or () if isinstance(r, list) and r)


class StopNames:
    """The stop names of each feed, read from www/ and kept until the
    index file changes."""

    def __init__(self, www: Path, run: Callable[..., Any]) -> None:
        self._www = www
        # hass.async_add_executor_job: the indexes are read off the event loop.
        self._run = run
        self._lock = threading.Lock()
        # file -> (mtime_ns, size), and what was read of it.
        self._stamps: dict[str, tuple[int, int]] = {}
        self._names: dict[tuple[str, str | None], list[str]] = {}
        self._city_ops: frozenset[str] | None = None

    def _read(self, file: str) -> Any:
        path = self._www / file
        st = path.stat()
        if st.st_size > MAX_INDEX_BYTES:
            raise ValueError(f"{file} is over {MAX_INDEX_BYTES} bytes")
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            return json.load(fh), (st.st_mtime_ns, st.st_size)

    def _stamp(self, file: str) -> tuple[int, int] | None:
        try:
            st = (self._www / file).stat()
        except OSError:
            return None
        return st.st_mtime_ns, st.st_size

    def _load(self, feed: str) -> list[str]:
        with self._lock:
            city_stamp = self._stamp(CITY_INDEX)
            if city_stamp != self._stamps.get(CITY_INDEX):
                self._city_ops = None
                for key in [k for k in self._names if k[0] == CITY_INDEX]:
                    del self._names[key]
            # The Volán and rail lists need no city index: one that cannot
            # be read leaves them as they are.
            where = index_for(feed, frozenset())
            if where is None:
                if self._city_ops is None and city_stamp is not None:
                    index, stamp = self._read(CITY_INDEX)
                    self._city_ops = _operators(index)
                    self._stamps[CITY_INDEX] = stamp
                    del index
                where = index_for(feed, self._city_ops if self._city_ops is not None else frozenset())
            if where is None:
                return []
            file, operator = where
            stamp = self._stamp(file)
            if stamp is None:
                return []
            if stamp != self._stamps.get(file):
                for key in [k for k in self._names if k[0] == file]:
                    del self._names[key]
            key = (file, operator)
            if key not in self._names:
                index, got = self._read(file)
                self._names[key] = _names_of(index, operator, file)
                self._stamps[file] = got
                del index
            return self._names[key]

    async def names(self, feed: str) -> list[str]:
        """feed's stop names, sorted; [] when no index has them or it
        cannot be read (the flow then keeps a free text field)."""
        try:
            return await self._run(self._load, feed)
        except (OSError, ValueError, EOFError) as err:
            _LOGGER.debug("Stop names of %s not read: %s", feed, err)
            return []
