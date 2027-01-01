"""The last day of the timetables in an index (timetable_ends.py)."""

import gzip
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import pytest

from custom_components.hungarian_transport import timetable_ends, timetable_notify
from custom_components.hungarian_transport import weekly_timetables as wt

SCRIPTS = Path(__file__).parent.parent / "scripts"
TODAY = date(2027, 1, 1)
DAILY = "1111111"


def _write(path: Path, index: dict) -> Path:
    path.write_bytes(gzip.compress(json.dumps(index, separators=(",", ":"), ensure_ascii=False).encode()))
    return path


def _city() -> dict:
    """a: 40 trips a day to 20 March and 2 of them to 30 May; b: added days
    only; c: weekdays to Sunday 31 January; d: ended; e: for years."""
    trips = [(0, 0)] * 38 + [(1, 0)] * 2 + [(2, 1), (3, 2), (4, 3), (5, 4)]
    return {
        "v": 29, "feed": "a:1", "s": [["s", "Stop", "1", op] for op in range(5)], "g": [],
        "c": [[DAILY, "20261201", "20270320"], [DAILY, "20261201", "20270530"], ["0000000", "20200101", "20991231"],
              ["1111100", "20261201", "20270131"], [DAILY, "20260901", "20261231"], [DAILY, "20200101", "20991231"]],
        "a": [[], [], ["20270105", "20270112"], [], [], []], "r": [[], [], [], ["20270129"], [], []],
        "t": [[sv, 'quote " [1,"', [stop, 0], [1, 2], 3, 0, "x"] for sv, stop in trips],
        "al": [], "o": [["a", "A — X"], ["b", "B"], ["c", "C"], ["d", "D"], ["e", "E"]],
    }


@pytest.mark.parametrize("chunk", [7, 1000, timetable_ends.CHUNK])
def test_the_city_index_by_operator(tmp_path, monkeypatch, chunk) -> None:
    """Across any chunk boundary."""
    monkeypatch.setattr(timetable_ends, "CHUNK", chunk)
    has = timetable_ends.read(_write(tmp_path / "city.gz", _city()), "city", TODAY)
    assert has.ends == {
        "a": date(2027, 3, 20), "b": date(2027, 1, 12), "c": date(2027, 1, 28), "d": date(2026, 12, 31),
    }
    assert has.names == {"a": "A — X", "b": "B", "c": "C", "d": "D", "e": "E"}


@pytest.mark.parametrize("back", range(7))
def test_a_timetable_that_goes_on_at_the_windows_edge_has_no_end(tmp_path, back) -> None:
    """Whatever weekday the last day looked at is, and with holidays on it."""
    index = _city()
    index["c"][5] = ["1111100", "20200101", "20991231"]
    index["r"][5] = ["20271224", "20271227", "20280103"]
    ends = timetable_ends.read(_write(tmp_path / "city.gz", index), "city", TODAY - timedelta(back)).ends
    assert "e" not in ends and ends["a"] == date(2027, 3, 20)


def test_a_few_trips_for_years_do_not_hide_the_end(tmp_path) -> None:
    index = _city()
    index["c"][1] = [DAILY, "20261201", "20991231"]
    assert timetable_ends.read(_write(tmp_path / "city.gz", index), "city", TODAY).ends["a"] == date(2027, 3, 20)


def test_the_rule_is_the_one_of_the_pages_build(tmp_path, monkeypatch) -> None:
    monkeypatch.syspath_prepend(str(SCRIPTS))
    fresh = "gtfs_compact" not in sys.modules
    import gtfs_compact

    try:
        for name, ours in (("EARLY_THIN", "THIN"), ("EARLY_PAST", "PAST_DAYS"), ("EARLY_DAYS", "NEAR_DAYS"),
                           ("TAIL_DAYS", "TAIL_DAYS"), ("ENDS_WITHIN", "WITHIN_DAYS")):
            assert getattr(gtfs_compact, name) == getattr(timetable_ends, ours)
        index = _city()
        index["c"][1][2] = "20991231"
        theirs = gtfs_compact.operator_ends(index, "20270101")
        ours = timetable_ends.read(_write(tmp_path / "city.gz", index), "city", TODAY).ends
        # Theirs is the calendar's end, a day without service too (c).
        assert {op: theirs[op] for op in "abd"} == {op: f"{ours[op]:%Y%m%d}" for op in "abd"}
    finally:
        if fresh:
            sys.modules.pop("gtfs_compact", None)


def test_the_indexes_of_one_timetable(tmp_path) -> None:
    volan = {key: value for key, value in _city().items() if key not in ("o", "al")}
    volan["t"] = [row for row in volan["t"] if row[0] < 2]
    assert timetable_ends.read(_write(tmp_path / "v.gz", volan), "volan", TODAY).ends == {"": date(2027, 3, 20)}
    days = [["20261230", "7ff"], ["20270105", "1"]]  # 30 December to 9 January; 5 January
    mav = {"v": 2, "tc": days, "tt": [[0, 0, "x"], [1, 0, "y"]]}
    assert timetable_ends.read(_write(tmp_path / "m.gz", mav), "mav", TODAY).ends == {"": date(2027, 1, 9)}
    bkk = {"v": 29, "c": days, "t": [[0, 0, 0, 0, 0, [1, 2, 3]], [0, 0, 0, 0, 1, [1]]]}
    assert timetable_ends.read(_write(tmp_path / "b.gz", bkk), "bkk", TODAY).ends == {"": date(2027, 1, 9)}


def test_a_file_that_does_not_read_has_none(tmp_path) -> None:
    empty = timetable_ends.Timetables()
    whole = gzip.compress(json.dumps(_city()).encode())
    for body in (b"", b"no gzip", whole[:-20], gzip.compress(b"{}"), gzip.compress(b'{"s":[],"t":[[0,"1",[0],[0]]]}')):
        (tmp_path / "x.gz").write_bytes(body)
        for index in ("volan", "city", "mav", "bkk"):
            assert timetable_ends.read(tmp_path / "x.gz", index, TODAY) == empty
    assert timetable_ends.read(tmp_path / "none.gz", "city", TODAY) == empty


def test_what_an_install_takes_away(tmp_path, monkeypatch) -> None:
    """The operators the new index lacks, with the name and last day they had."""
    monkeypatch.setattr(wt, "_today", lambda: TODAY)
    index = _city() | {"feed": "a:1;d:1;nameless:1"}
    _write(tmp_path / "city-index.json.gz", index)
    assert wt._served_before(tmp_path, "city", "a:2") == (index["feed"], {"d": ("D", date(2026, 12, 31))})
    assert wt._served_before(tmp_path, "city", "a:2;d:1;nameless:1;b:1") == (index["feed"], {})
    assert wt._served_before(tmp_path, "volan", "volan:1") == (None, {})


async def test_the_notification_reads_the_installed_index(hass, tmp_path, freezer) -> None:
    freezer.move_to("2027-01-01 12:00:00+00:00")
    _write(tmp_path / "city-index.json.gz", _city())
    notifier = timetable_notify.UpdateNotifier(hass, {"notify_updates": True}, tmp_path)
    sent = []

    async def notify(_id, _title, message, *, plain):
        sent.append(plain)

    notifier.async_notify = notify
    await notifier.async_pages_result(wt.TimetablesRound({
        "city": wt.IndexResult(wt.INSTALLED, "a:2;b:1", before="a:1;b:1;d:1", gone={"d": ("D", TODAY - timedelta(1))}),
    }))
    assert sent == ["New: A (X) until 20\u00a0Mar.\nRun out, no new one yet: D."]
