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
import logging
from pathlib import Path
import threading
from typing import Any
import zlib

from .jsonsafe import loads_by_row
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


def index_for(feed: str) -> str:
    """The index file that names feed's stops: the city index for every feed
    that is not Volán or rail, whether or not it has them (BKK, a city
    network the index lacks)."""
    if feed == "volan":
        return VOLAN_INDEX
    if feed in ("mav", "gysev"):
        return MAV_INDEX
    return CITY_INDEX


def _listed(raw: list[str], file: str) -> list[str]:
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


def _names_of(index: Any, file: str) -> dict[str, list[str]]:
    """The stop names in the index, by city operator; under "" those of an
    index of one network."""
    if not isinstance(index, dict):
        return {}
    if file == MAV_INDEX:
        rows = [r for r in index.get("st") or () if isinstance(r, list) and r and isinstance(r[0], str)]
        return {"": _listed([r[0] for r in rows], file)}
    rows = [r for r in index.get("s") or () if isinstance(r, list) and len(r) >= 2 and isinstance(r[1], str)]
    if file != CITY_INDEX:
        return {"": _listed([r[1] for r in rows], file)}
    raw: dict[str, list[str]] = {str(r[0]): [] for r in index.get("o") or () if isinstance(r, list) and r}
    for row in rows:
        operator = raw.get(str(row[0]).partition(":")[0])
        if operator is not None:
            operator.append(row[1])
    return {operator: _listed(names, file) for operator, names in raw.items()}


class StopNames:
    """The stop names of each feed, read from www/ and kept until the
    index file changes."""

    def __init__(self, www: Path, run: Callable[..., Any]) -> None:
        self._www = www
        # hass.async_add_executor_job: the indexes are read off the event loop.
        self._run = run
        self._lock = threading.Lock()
        # file -> (mtime_ns, size), and what was read of it (_names_of).
        self._stamps: dict[str, tuple[int, int]] = {}
        self._names: dict[str, dict[str, list[str]]] = {}

    def _read(self, file: str) -> Any:
        path = self._www / file
        st = path.stat()
        if st.st_size > MAX_INDEX_BYTES:
            raise ValueError(f"{file} is over {MAX_INDEX_BYTES} bytes")
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            return loads_by_row(fh.read()), (st.st_mtime_ns, st.st_size)

    def _stamp(self, file: str) -> tuple[int, int] | None:
        try:
            st = (self._www / file).stat()
        except OSError:
            return None
        return st.st_mtime_ns, st.st_size

    def _load(self, feed: str) -> list[str]:
        file = index_for(feed)
        with self._lock:
            stamp = self._stamp(file)
            if stamp is None or stamp != self._stamps.get(file):
                self._names.pop(file, None)
            if stamp is None:
                return []
            if file not in self._names:
                # Every city's names at once: the form of another one then
                # does not read the index again.
                index, self._stamps[file] = self._read(file)
                self._names[file] = _names_of(index, file)
            return self._names[file].get(feed if file == CITY_INDEX else "", [])

    async def names(self, feed: str) -> list[str]:
        """feed's stop names, sorted; [] when no index has them or it
        cannot be read (the flow then keeps a free text field)."""
        try:
            return await self._run(self._load, feed)
        except (OSError, ValueError, EOFError, zlib.error) as err:
            _LOGGER.debug("Stop names of %s not read: %s", feed, err)
            return []
