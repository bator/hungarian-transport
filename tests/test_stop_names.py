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


async def test_the_city_index_is_read_once_and_row_by_row(tmp_path: Path, monkeypatch) -> None:
    """The decoder keeps the GIL, so a whole city index in one call stops the
    event loop from the executor too; and one read serves every city, until
    the file changes."""
    path = tmp_path / stop_names.CITY_INDEX
    cities = [f"city{i}" for i in range(20)]
    index = {
        "o": [[c, c.upper()] for c in cities],
        "s": [[f"{c}:{n}", f"{c} stop {n:03}", str(n), 0] for c in cities for n in range(50)],
    }
    _write(path, index)
    reads: list[Path] = []
    opened = gzip.open
    monkeypatch.setattr(gzip, "open", lambda file, *args, **kw: reads.append(file) or opened(file, *args, **kw))
    spans: list[int] = []
    decode = json.JSONDecoder.raw_decode

    def raw_decode(self, text, idx=0):
        value, end = decode(self, text, idx)
        spans.append(end - idx)
        return value, end

    monkeypatch.setattr(json.JSONDecoder, "raw_decode", raw_decode)
    names = stop_names.StopNames(tmp_path, _run)
    for city in cities:
        assert await names.names(city) == [f"{city} stop {n:03}" for n in range(50)]
    assert await names.names("bkk") == []
    assert len(reads) == 1 and max(spans) < 100

    index["s"] = index["s"][:1]
    _write(path, index)
    assert await names.names("city0") == ["city0 stop 000"]
    assert await names.names("city1") == []


async def test_a_damaged_index_gives_no_list(tmp_path: Path) -> None:
    """Bytes changed inside the compressed data: zlib.error, no OSError."""
    path = tmp_path / stop_names.VOLAN_INDEX
    path.write_bytes(gzip.compress(b"{}")[:10] + b"\xff" * 64)
    assert await stop_names.StopNames(tmp_path, _run).names("volan") == []


async def test_no_index_no_list(tmp_path: Path) -> None:
    names = stop_names.StopNames(tmp_path, _run)
    assert await names.names("volan") == []
    assert await names.names("pecs") == []
