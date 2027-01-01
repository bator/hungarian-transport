"""The text of the timetable notifications (timetable_news.py)."""

import gzip
import json
from datetime import date

from custom_components.hungarian_transport import timetable_news, timetables
from custom_components.hungarian_transport import weekly_timetables as wt

TODAY = date(2027, 1, 1)
NAMES = {
    "debrecen": "Debrecen — DKV",
    "miskolc": "Miskolc — MVK",
    "mor": "Mór — helyi",
    "erd": "Érd — Teszt",
    "siklo": "Budapest — Budavári Sikló",
    "volan-ajka": "Ajka",
    "volan-erd": "Érd",
    "volan-baja": "Baja",
    "volan-jaszbereny": "Jászberény",
}


def _city(old: str | None, new: str, **over) -> timetable_news.Change:
    return timetable_news.Change("city", old, new, over.pop("operators", NAMES), **over)


def _rows(message: str) -> list[str]:
    return [line for line in message.split("\n\n")[0].splitlines()[2:]]


def test_a_city_index_names_each_operator_that_changed() -> None:
    """A row per operator with the day before and now, in the order of the
    alphabet (É with E); the unchanged and the older ones are not named."""
    message, plain = timetable_news.render([_city(
        "debrecen:20261226-2;miskolc:20261201;mor:1;erd:20261230",
        "debrecen:20270101-6;miskolc:20261201;mor:2;erd:20261229;siklo:20261231",
    )], "hu", TODAY)
    assert _rows(message) == [
        "| Budapest (Budavári Sikló) | – | **dec.\u00a031.** |",
        "| Debrecen (DKV) | dec.\u00a026. | **jan.\u00a01.** |",
        "| Mór | 1 | **2** |",
    ]
    assert plain == "Új: Budapest (Budavári Sikló), Debrecen (DKV), Mór."


def test_volans_towns_are_one_row_that_opens() -> None:
    old = "volan-erd:01799.20261230;volan-baja:01799.20261230;volan-ajka:01799.20261230"
    message, plain = timetable_news.render([_city(old, old.replace("01799.20261230", "01802.20270101"))], "en", TODAY)
    assert _rows(message) == [
        "| <details><summary>Volán town services, 3 towns</summary>Ajka, Baja, Érd</details>"
        " | 30\u00a0Dec | **1\u00a0Jan** |"
    ]
    assert plain == "New: Volán town services, 3 towns."
    message, _ = timetable_news.render([_city("volan-ajka:1.20261230", "volan-ajka:2.20270101")], "hu", TODAY)
    assert _rows(message) == ["| Ajka (Volán) | dec.\u00a030. | **jan.\u00a01.** |"]


def test_operators_that_left_are_named_with_the_reason() -> None:
    """Run out when the manifest's last day is over; else only gone. One
    whose name is not known, or that another replaced for good, is not named."""
    message, plain = timetable_news.render([_city(
        "debrecen:20261226;siklo:20261223;volan-jaszbereny:1.20261230;mor:1;nameless:1;szekesfehervar:1",
        "debrecen:20270101",
        operators={**NAMES, "szekesfehervar": "Székesfehérvár"},
        ends={"siklo": "20261231", "volan-jaszbereny": "20261231", "mor": "20270228"},
    )], "hu", TODAY)
    assert message.split("\n\n")[1:] == [
        "**Lejárt, új még nincs:** Budapest (Budavári Sikló), Jászberény (Volán)."
        " A járataik maguktól visszatérnek, amint megjelenik az új menetrendjük.",
        "**Kikerült:** Mór.",
    ]
    assert plain.splitlines() == [
        "Új: Debrecen (DKV).", "Lejárt, új még nincs: Budapest (Budavári Sikló), Jászberény (Volán).", "Kikerült: Mór.",
    ]


def test_the_city_index_is_one_row_with_nothing_to_compare() -> None:
    """A first install, or a change that names no operator."""
    for old in (None, "debrecen:20270101;nameless:1"):
        message, plain = timetable_news.render([_city(old, "debrecen:20270101;miskolc:1.3")], "en", TODAY)
        assert len(_rows(message)) == 1 and _rows(message)[0].startswith("| ")
        assert plain in ("New: Town services.", "New: Miskolc (MVK).")
    message, plain = timetable_news.render([_city("debrecen:20270101;nameless:1", "debrecen:20270101")], "en", TODAY)
    assert plain == "New: Town services."


def test_days_and_versions() -> None:
    row = timetable_news._row
    assert row("x", "1.3", "a-very-long-version", "en", TODAY).new == "new"
    assert row("x", "20270101-1", "20270101-2", "hu", TODAY).new == "jan.\u00a01., új kiadás"
    assert timetable_news.write_day(date(2026, 2, 3), "hu", TODAY) == "2026.\u00a0febr.\u00a03."
    assert timetable_news.write_day(date(2026, 2, 3), "en", TODAY) == "3\u00a0Feb\u00a02026"


def test_a_name_cannot_write_markup() -> None:
    message, _ = timetable_news.render([_city("x:1", "x:2", operators={"x": "a|b <img> *c* [d](e)"})], "en", TODAY)
    row = _rows(message)[0]
    assert row.count("|") == 4 and not set("<>[]") & set(row) and "*c*" not in row


def test_operator_names_from_an_index(tmp_path) -> None:
    path = tmp_path / "city-index.json.gz"
    index = {"v": 29, "feed": "a:1", "s": [], "c": [], "t": [], "o": [["a", "A — B"], ["b"], [1, 2]]}
    path.write_bytes(gzip.compress(json.dumps(index, separators=(",", ":"), ensure_ascii=False).encode()))
    assert timetables.city_operators(path) == {"a": "A — B"}
    assert timetables.city_operators(tmp_path / "gone.gz") == {}
    assert wt._served_before(tmp_path, "city") == ("a:1", {"a": "A — B"})
    assert wt._served_before(tmp_path, "volan") == (None, {})


def test_manifest_ends_are_read_leniently() -> None:
    assert wt._ends({"a": "20261231", "b": "soon", "c": None}) == {"a": "20261231"}
    assert wt._ends(None) == wt._ends(["a"]) == {}
