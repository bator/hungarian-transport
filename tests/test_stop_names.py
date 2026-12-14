"""The stop names the next departure sensor's form offers (stop_names.py)."""
from __future__ import annotations

import gzip
import json
from pathlib import Path

from custom_components.hungarian_transport import stop_names


def _write(path: Path, data: dict) -> None:
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        json.dump(data, fh)


async def _run(fn, *args):
    return fn(*args)


async def test_names_per_feed_sorted_once(tmp_path: Path) -> None:
    _write(
        tmp_path / stop_names.VOLAN_INDEX,
        {"s": [["hkir_2", "Veszprém, autóbusz-állomás", "2"], ["hkir_1", "Aba, Hősök tere", "1"],
               ["hkir_3", "Veszprém,  autóbusz-állomás", "3"]]},
    )
    _write(
        tmp_path / stop_names.CITY_INDEX,
        {"o": [["pecs", "Pécs"], ["szeged", "Szeged"]],
         "s": [["pecs:1", "Árkád", "1", 0], ["szeged:9", "Anna-kút", "9", 0], ["pecs:2", "Zsolnay", "2", 0]]},
    )
    _write(tmp_path / stop_names.MAV_INDEX, {"st": [["Budapest-Kelenföld", 1, 2], ["Győr", 3, 4]]})
    names = stop_names.StopNames(tmp_path, _run)
    assert await names.names("volan") == ["Aba, Hősök tere", "Veszprém, autóbusz-állomás"]
    assert await names.names("pecs") == ["Árkád", "Zsolnay"]
    assert await names.names("mav") == ["Budapest-Kelenföld", "Győr"]
    # BKK, and a city network the index lacks: no list, the free text field.
    assert await names.names("bkk") == []
    assert await names.names("debrecen") == []


async def test_no_index_no_list(tmp_path: Path) -> None:
    names = stop_names.StopNames(tmp_path, _run)
    assert await names.names("volan") == []
    assert await names.names("pecs") == []
