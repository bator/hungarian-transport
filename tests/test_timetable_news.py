"""The text of the timetable notifications (timetable_news.py)."""

from datetime import date

from custom_components.hungarian_transport import timetable_news

TODAY = date(2027, 1, 1)
JAN, MAR, APR = date(2027, 1, 31), date(2027, 3, 24), date(2027, 4, 1)
NAMES = {
    "debrecen": "Debrecen — DKV",
    "miskolc": "Miskolc — MVK",
    "mor": "Mór — helyi",
    "erd": "Érd — Teszt",
    "siklo": "Budapest — Budavári Sikló",
    "volan-ajka": "Ajka",
    "volan-erd": "Érd",
    "volan-baja": "Baja",
}


def _city(old: str | None, new: str, ends=None, names=NAMES, gone=None) -> timetable_news.Change:
    return timetable_news.Change("city", old, new, ends or {}, names, gone or {})


def _rows(message: str) -> list[str]:
    return message.split("\n\n")[0].splitlines()[2:]


def test_a_city_index_names_each_operator_that_changed() -> None:
    """A row per operator with its last day, the first to end on top, one
    without an end last; the unchanged and the older ones are not named."""
    message, plain = timetable_news.render([_city(
        "debrecen:20261226-2;miskolc:20261201;mor:1;erd:20261230",
        "debrecen:20270101-6;miskolc:20261201;mor:2;erd:20261229;siklo:20261231",
        {"debrecen": APR, "miskolc": JAN, "siklo": JAN, "erd": JAN},
    )], "hu", TODAY)
    assert message.startswith("| Menetrend | Érvényes |\n|:--|:--|\n")
    assert _rows(message) == [
        "| Budapest (Budavári Sikló) | jan.\u00a031\u2011ig |",
        "| Debrecen (DKV) | ápr.\u00a01\u2011ig |",
        "| Mór | – |",
    ]
    assert plain == "Új: Budapest (Budavári Sikló) jan.\u00a031\u2011ig, Debrecen (DKV) ápr.\u00a01\u2011ig, Mór."


def test_volans_towns_are_one_row_that_opens() -> None:
    old = "volan-erd:01799.20261230;volan-baja:01799.20261230;volan-ajka:01799.20261230"
    new = old.replace("01799.20261230", "01802.20270101")

    def row(ends: dict) -> str:
        return _rows(timetable_news.render([_city(old, new, ends)], "en", TODAY)[0])[0]

    assert row({"volan-erd": APR, "volan-baja": APR, "volan-ajka": APR}) == (
        "| <details><summary>Volán town services (3 towns)</summary>Ajka, Baja, Érd</details> | 1\u00a0Apr |"
    )
    assert row({"volan-erd": APR, "volan-baja": MAR, "volan-ajka": APR}) == (
        "| <details><summary>Volán town services (3 towns)</summary>"
        "<b>24\u00a0Mar:</b> Baja<br><b>1\u00a0Apr:</b> Ajka, Érd</details> | 24\u00a0Mar – 1\u00a0Apr |"
    )
    message, _ = timetable_news.render(
        [_city("volan-ajka:1.20261230", "volan-ajka:2.20270101", {"volan-ajka": MAR})], "hu", TODAY
    )
    assert _rows(message) == ["| Ajka (Volán) | márc.\u00a024\u2011ig |"]


def test_operators_that_left_are_named_with_the_reason() -> None:
    """Run out when its last day is over, else only gone; one that another
    operator's feed replaced for good is not named."""
    ended = date(2026, 12, 31)
    message, plain = timetable_news.render([_city(
        "debrecen:20261226;siklo:4;volan-jaszbereny:1;mor:1;szekesfehervar:1", "debrecen:20270101", {"debrecen": APR},
        gone={
            "volan-jaszbereny": ("Jászberény", ended), "siklo": (NAMES["siklo"], ended), "mor": (NAMES["mor"], JAN),
            "szekesfehervar": ("Székesfehérvár", None),
        },
    )], "hu", TODAY)
    assert message.split("\n\n")[1:] == [
        "**Lejárt, új még nincs:** Budapest (Budavári Sikló), Jászberény (Volán)."
        " A járataik maguktól visszatérnek, amint megjelenik az új menetrendjük.",
        "**Kikerült:** Mór.",
    ]
    assert plain.splitlines()[1:] == [
        "Lejárt, új még nincs: Budapest (Budavári Sikló), Jászberény (Volán).", "Kikerült: Mór.",
    ]


def test_what_a_message_is_about() -> None:
    """One with no new timetable in it is not called new."""

    def about(new: str, gone: dict) -> str:
        return timetable_news.subject([_city("debrecen:1;mor:1", new, gone=gone)], "hu", TODAY)

    ended, left = {"mor": (NAMES["mor"], date(2026, 12, 31))}, {"mor": (NAMES["mor"], JAN)}
    assert about("debrecen:2", ended) == "news"
    assert about("debrecen:1", ended) == "ended"
    assert about("debrecen:1", left) == "gone"


def test_an_operator_dropped_for_good_leaves_no_empty_message() -> None:
    """Its leaving is not told (RETIRED_CITY_OPERATORS); when nothing else
    changed, the index is named as a whole."""
    message, plain = timetable_news.render(
        [_city("mor:1;szekesfehervar:1", "mor:1", {"mor": JAN}, gone={"szekesfehervar": ("Székesfehérvár", JAN)})],
        "en", TODAY,
    )
    assert _rows(message) == ["| Town services | 31\u00a0Jan |"]
    assert plain == "New: Town services until 31\u00a0Jan."


def test_an_index_of_one_timetable_and_a_city_index_with_nothing_to_compare() -> None:
    message, plain = timetable_news.render([
        timetable_news.Change("volan", "volan:1.20261230", "volan:2.20270101", {"": APR}),
        _city(None, "debrecen:20270101;miskolc:1.3", {"debrecen": APR, "miskolc": JAN}),
    ], "en", TODAY)
    assert _rows(message) == ["| Town services | 31\u00a0Jan – 1\u00a0Apr |", "| Volán buses | 1\u00a0Apr |"]
    assert plain == "New: Town services until 31\u00a0Jan – 1\u00a0Apr, Volán buses until 1\u00a0Apr."


def test_a_day_far_off_has_its_year() -> None:
    assert timetable_news.until(date(2027, 12, 31), "hu", TODAY) == "2027.\u00a0dec.\u00a031\u2011ig"
    assert timetable_news.until(date(2027, 12, 31), "en", TODAY) == "31\u00a0Dec\u00a02027"


def test_a_name_cannot_write_markup() -> None:
    message, _ = timetable_news.render([_city("x:1", "x:2", names={"x": "a|b <img> *c* [d](e)"})], "en", TODAY)
    row = _rows(message)[0]
    assert row.count("|") == 3 and not set("<>[]") & set(row) and "*c*" not in row
