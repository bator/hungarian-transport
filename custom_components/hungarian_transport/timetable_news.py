"""What changed in the timetables, as the text of a notification.

timetable_notify.py says which indexes are new and of which feeds; this
module makes the message of it: one table row per timetable with the day of
the feed it had and the one it has now. The city index joins one feed per
operator, so it gives a row per operator whose feed changed; the towns
Volán runs share one feed and make one row, which opens to their names. Operators that left the index are named under it, as run out when
the manifest says so (the publisher's next timetable has not come yet).

Two texts of the same news: Markdown for the persistent notification, one
plain paragraph for the notify service (a phone shows no table).
"""
from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from datetime import date, timedelta

from . import served_index, timetables

# The city index's operators that are Volán's town services.
VOLAN_TOWN = "volan-"
# A day further from today than this is written with its year.
SAME_YEAR = timedelta(days=180)
# An undated feed's version is shown up to this length ("1.3", "159.0").
MAX_VERSION = 12
MONTHS = {
    "en": ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"),
    "hu": ("jan.", "febr.", "márc.", "ápr.", "máj.", "jún.", "júl.", "aug.", "szept.", "okt.", "nov.", "dec."),
}
TEXT = {
    "en": {
        "head": ("Timetable", "Before", "Now"),
        "volan": "Volán buses",
        "city": "Town services",
        "mav": "MÁV trains",
        "bkk": "BKK lines",
        "volan_town": "{town} (Volán)",
        "volan_towns": "Volán town services, {n} towns",
        "ended": "Run out, no new one yet:",
        "ended_after": "Their departures come back by themselves once a new timetable is out.",
        "gone": "No longer included:",
        "plain": "New: {names}.",
        "edition": "{day}, new edition",
        "new": "new",
    },
    "hu": {
        "head": ("Menetrend", "Eddigi", "Új"),
        "volan": "Volán buszok",
        "city": "Helyi járatok",
        "mav": "MÁV vonatok",
        "bkk": "BKK járatok",
        "volan_town": "{town} (Volán)",
        "volan_towns": "Volán helyi járatok, {n} város",
        "ended": "Lejárt, új még nincs:",
        "ended_after": "A járataik maguktól visszatérnek, amint megjelenik az új menetrendjük.",
        "gone": "Kikerült:",
        "plain": "Új: {names}.",
        "edition": "{day}, új kiadás",
        "new": "új",
    },
}
# The order of the rows; the city index's operators are last.
ORDER = ("volan", "bkk", "mav", "city")
NONE = "–"


@dataclass(frozen=True)
class Change:
    """An index that is news: the feed it had (None when not known) and
    has; for the city index its operators' names by id, and the last day
    (YYYYMMDD) of each operator's timetable, as far as known."""

    index: str
    old: str | None
    new: str | None
    operators: Mapping[str, str] = field(default_factory=dict)
    ends: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class _Row:
    name: str
    old: str
    new: str
    # The towns the row stands for, when it is more than one.
    towns: tuple[str, ...] = ()

    def markdown(self) -> str:
        name = _md(self.name)
        if self.towns:
            name = f"<details><summary>{name}</summary>{_md(', '.join(self.towns))}</details>"
        return f"| {name} | {_md(self.old)} | **{_md(self.new)}** |"


def feed_day(feed: str | None, lang: str, today: date) -> str | None:
    """The day a feed names, written out; None when it names none."""
    day = served_index.feed_date(feed)
    return None if day is None else write_day(day, lang, today)


def write_day(day: date, lang: str, today: date) -> str:
    """ "jan. 1." or "1 Jan", with no-break spaces (a narrow table column)."""
    month = MONTHS[lang][day.month - 1]
    far = abs(day - today) > SAME_YEAR
    if lang == "hu":
        parts = [f"{day.year}."] * far + [month, f"{day.day}."]
    else:
        parts = [str(day.day), month] + [str(day.year)] * far
    return "\u00a0".join(parts)


def render(changes: Iterable[Change], lang: str, today: date) -> tuple[str, str]:
    """The news as Markdown and as plain text."""
    text = TEXT[lang]
    rows: list[_Row] = []
    gone: list[str] = []
    ended: list[str] = []
    for change in sorted(changes, key=lambda c: ORDER.index(c.index)):
        city = change.index == "city"
        if city and change.old is not None and _city(change, lang, today, rows, gone, ended):
            continue
        # Not the city index, or one with nothing to compare it with.
        old, new = (_newest(feed) if city else feed for feed in (change.old, change.new))
        rows.append(_row(text[change.index], old, new, lang, today))

    blocks, plain = [], []
    if rows:
        head = text["head"]
        blocks.append("\n".join([
            f"| {' | '.join(head)} |", "|:--|:--|:--|",
            *(r.markdown() for r in rows),
        ]))
        plain.append(text["plain"].format(names=_join(r.name for r in rows)))
    for key, names in (("ended", ended), ("gone", gone)):
        if names:
            names = sorted(names, key=_sort_key)
            after = f" {text['ended_after']}" if key == "ended" else ""
            blocks.append(f"**{text[key]}** {_md(', '.join(names))}.{after}")
            plain.append(f"{text[key]} {', '.join(names)}.")
    return "\n\n".join(blocks), "\n".join(plain)


def _city(
    change: Change, lang: str, today: date,
    rows: list[_Row], gone: list[str], ended: list[str],
) -> bool:
    """The operators' rows and names into the lists; whether there were any."""
    found = len(rows) + len(gone) + len(ended)
    text = TEXT[lang]
    old, new = timetables.city_feeds(change.old), timetables.city_feeds(change.new)
    own: list[_Row] = []
    shared: dict[tuple[str | None, str], list[str]] = {}
    for oid, version in new.items():
        before = old.get(oid)
        if version == before or _older(version, before):
            continue
        name = _operator(oid, change.operators)
        if oid.startswith(VOLAN_TOWN):
            shared.setdefault((before, version), []).append(name)
        else:
            own.append(_row(name, before, version, lang, today))
    for (before, version), names in shared.items():
        names.sort(key=_sort_key)
        label = text["volan_towns"].format(n=len(names)) if len(names) > 1 else (
            text["volan_town"].format(town=names[0])
        )
        row = _row(label, before, version, lang, today)
        rows.append(replace(row, towns=tuple(names)) if len(names) > 1 else row)
    rows.extend(sorted(own, key=lambda r: _sort_key(r.name)))
    for oid in old.keys() - new.keys() - served_index.RETIRED_CITY_OPERATORS:
        if oid not in change.operators:
            continue
        name = _operator(oid, change.operators)
        if oid.startswith(VOLAN_TOWN):
            name = text["volan_town"].format(town=name)
        end = served_index.feed_date(change.ends.get(oid))
        (ended if end is not None and end <= today else gone).append(name)
    return len(rows) + len(gone) + len(ended) > found


def _row(name: str, old: str | None, new: str | None, lang: str, today: date) -> _Row:
    text = TEXT[lang]
    before, now = feed_day(old, lang, today), feed_day(new, lang, today)
    if now is None:
        # Undated feeds: the versions, when they are short enough to read.
        now = new if new and len(new) <= MAX_VERSION else text["new"]
    elif now == before:
        now = text["edition"].format(day=now)
    if before is None:
        before = old if old and len(old) <= MAX_VERSION else NONE
    return _Row(name, before, now)


def _older(version: str, before: str | None) -> bool:
    day, old = served_index.feed_date(version), served_index.feed_date(before)
    return day is not None and old is not None and day < old


def _newest(feed: str | None) -> str | None:
    """The latest dated one of a city index's feeds."""
    dated = [(day, v) for v in timetables.city_feeds(feed).values() if (day := served_index.feed_date(v)) is not None]
    return max(dated)[1] if dated else None


def _operator(oid: str, names: Mapping[str, str]) -> str:
    """ "Debrecen — DKV" as "Debrecen (DKV)", "Mór — helyi" as "Mór"."""
    town, _, company = names.get(oid, oid).partition(" — ")
    return f"{town} ({company})" if company and company != "helyi" else town


def _sort_key(name: str) -> str:
    plain = unicodedata.normalize("NFKD", name)
    return "".join(c for c in plain if not unicodedata.combining(c)).casefold()


def _join(names: Iterable[str]) -> str:
    """A list for plain text; ";" between names that have a comma."""
    names = list(names)
    return ("; " if any("," in n for n in names) else ", ").join(names)


def _md(value: str) -> str:
    """A name or version as plain text in Markdown, also in a table cell."""
    return re.sub(r"([\\`*_\[\]|<>&])", lambda m: f"&#{ord(m.group())};", value)
