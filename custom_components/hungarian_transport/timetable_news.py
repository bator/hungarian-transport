"""What changed in the timetables, as the text of a notification.

timetable_notify.py says which indexes are new and of which feeds; this
module makes the message of it: one table row per timetable with the last
day it runs (timetable_ends.py), the one that ends first on top. The city
index joins one feed per operator, so it gives a row per operator whose feed
changed; the towns Volán runs share one feed and make one row, which opens
to their names by that day. Operators that left the index are named under
the table, as run out when their timetable had ended (the publisher's next
one has not come yet).

Two texts of the same news: Markdown for the persistent notification, one
plain paragraph for the notify service (a phone shows no table).
"""
from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, timedelta

from . import served_index, timetables

# The city index's operators that are Volán's town services.
VOLAN_TOWN = "volan-"
# A day further from today than this is written with its year.
SAME_YEAR = timedelta(days=300)
MONTHS = {
    "en": ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"),
    "hu": ("jan.", "febr.", "márc.", "ápr.", "máj.", "jún.", "júl.", "aug.", "szept.", "okt.", "nov.", "dec."),
}
TEXT = {
    "en": {
        "head": "| Timetable | Valid until |",
        "until": "{day}",
        "plain_row": "{name} until {until}",
        "volan": "Volán buses",
        "city": "Town services",
        "mav": "MÁV trains",
        "bkk": "BKK lines",
        "volan_towns": "Volán town services ({n} towns)",
        "ended": "Run out, no new one yet:",
        "ended_after": "Their departures come back by themselves once a new timetable is out.",
        "gone": "No longer included:",
        "plain": "New: {rows}.",
    },
    "hu": {
        "head": "| Menetrend | Érvényes |",
        "until": "{day}\u2011ig",
        "plain_row": "{name} {until}",
        "volan": "Volán buszok",
        "city": "Helyi járatok",
        "mav": "MÁV vonatok",
        "bkk": "BKK járatok",
        "volan_towns": "Volán helyi járatok ({n} város)",
        "ended": "Lejárt, új még nincs:",
        "ended_after": "A járataik maguktól visszatérnek, amint megjelenik az új menetrendjük.",
        "gone": "Kikerült:",
        "plain": "Új: {rows}.",
    },
}
NO_END = "–"


@dataclass(frozen=True)
class Change:
    """An index that is news: the feed it had (None when not known) and has,
    the last day of its timetables by operator id ("" for an index of one),
    the city operators' names, and the operators it no longer has (by id the
    name and the last day)."""

    index: str
    old: str | None
    new: str | None
    ends: Mapping[str, date] = field(default_factory=dict)
    names: Mapping[str, str] = field(default_factory=dict)
    gone: Mapping[str, tuple[str, date | None]] = field(default_factory=dict)


@dataclass(frozen=True)
class _Row:
    """A timetable, or several with their names by last day."""

    name: str
    ends: tuple[date | None, ...]
    towns: Mapping[date | None, list[str]] = field(default_factory=dict)

    def until(self, lang: str, today: date) -> str:
        """ "ápr. 1-ig", or "márc. 24. – ápr. 1-ig" for several."""
        days = sorted(day for day in self.ends if day is not None)
        if not days:
            return NO_END
        last = until(days[-1], lang, today)
        return last if days[0] == days[-1] else f"{write_day(days[0], lang, today)} – {last}"


def write_day(day: date, lang: str, today: date) -> str:
    """ "jan. 1." or "1 Jan", with no-break spaces (a narrow table column)."""
    month = MONTHS[lang][day.month - 1]
    far = abs(day - today) > SAME_YEAR
    if lang == "hu":
        parts = [f"{day.year}."] * far + [month, f"{day.day}."]
    else:
        parts = [str(day.day), month] + [str(day.year)] * far
    return "\u00a0".join(parts)


def until(day: date, lang: str, today: date) -> str:
    """ "jan. 1-ig" (with a no-break hyphen) or "1 Jan"."""
    return TEXT[lang]["until"].format(day=write_day(day, lang, today).removesuffix("."))


def _collect(
    changes: Iterable[Change], text: Mapping[str, str], today: date
) -> tuple[list[_Row], dict[str, list[str]]]:
    """The new timetables, and the names of those that left, by reason."""
    rows: list[_Row] = []
    gone: dict[str, list[str]] = {"ended": [], "gone": []}
    for change in changes:
        found = _city_rows(change, text) if change.index == "city" and change.old is not None else []
        rows.extend(found)
        left = {oid: was for oid, was in change.gone.items() if oid not in served_index.RETIRED_CITY_OPERATORS}
        for oid, (name, end) in left.items():
            name = f"{name} (Volán)" if oid.startswith(VOLAN_TOWN) else _operator(name)
            gone["ended" if end is not None and end <= today else "gone"].append(name)
        if not found and not left:
            # Not the city index, or one with no operator to name.
            rows.append(_Row(text[change.index], tuple(change.ends.values())))
    return rows, gone


def subject(changes: Iterable[Change], lang: str, today: date) -> str:
    """What the message is about: "news", or with no new timetable in it
    "ended" or "gone"."""
    rows, gone = _collect(changes, TEXT[lang], today)
    return "news" if rows else "ended" if gone["ended"] else "gone"


def render(changes: Iterable[Change], lang: str, today: date) -> tuple[str, str]:
    """The news as Markdown and as plain text."""
    text = TEXT[lang]
    rows, gone = _collect(changes, text, today)
    rows.sort(key=lambda row: (min((day for day in row.ends if day), default=date.max), _sort_key(row.name)))

    blocks, plain = [], []
    if rows:
        blocks.append("\n".join([text["head"], "|:--|:--|", *(_markdown(row, lang, today) for row in rows)]))
        plain.append(text["plain"].format(rows=", ".join(
            text["plain_row"].format(name=row.name, until=row.until(lang, today)) if any(row.ends) else row.name
            for row in rows
        )))
    for key, names in gone.items():
        if names:
            listed = ", ".join(sorted(names, key=_sort_key))
            after = f" {text['ended_after']}" if key == "ended" else ""
            blocks.append(f"**{text[key]}** {_md(listed)}.{after}")
            plain.append(f"{text[key]} {listed}.")
    return "\n\n".join(blocks), "\n".join(plain)


def _city_rows(change: Change, text: Mapping[str, str]) -> list[_Row]:
    """The operators whose feed changed; Volán's towns as one."""
    old, new = timetables.city_feeds(change.old), timetables.city_feeds(change.new)
    rows: list[_Row] = []
    towns: dict[date | None, list[str]] = {}
    for oid, version in new.items():
        before = old.get(oid)
        if version == before or _older(version, before):
            continue
        name, end = _operator(change.names.get(oid, oid)), change.ends.get(oid)
        if oid.startswith(VOLAN_TOWN):
            towns.setdefault(end, []).append(name)
        else:
            rows.append(_Row(name, (end,)))
    count = sum(map(len, towns.values()))
    if count == 1:
        ((end, (name,)),) = towns.items()
        rows.append(_Row(f"{name} (Volán)", (end,)))
    elif count:
        rows.append(_Row(text["volan_towns"].format(n=count), tuple(towns), towns))
    return rows


def _markdown(row: _Row, lang: str, today: date) -> str:
    name = _md(row.name)
    if row.towns:
        lists = []
        for end, towns in sorted(row.towns.items(), key=lambda item: item[0] or date.max):
            day = f"<b>{until(end, lang, today) if end else NO_END}:</b> " if len(row.towns) > 1 else ""
            lists.append(day + _md(", ".join(sorted(towns, key=_sort_key))))
        name = f"<details><summary>{name}</summary>{'<br>'.join(lists)}</details>"
    return f"| {name} | {row.until(lang, today)} |"


def _older(version: str, before: str | None) -> bool:
    day, old = served_index.feed_date(version), served_index.feed_date(before)
    return day is not None and old is not None and day < old


def _operator(name: str) -> str:
    """ "Debrecen — DKV" as "Debrecen (DKV)", "Mór — helyi" as "Mór"."""
    town, _, company = name.partition(" — ")
    return f"{town} ({company})" if company and company != "helyi" else town


def _sort_key(name: str) -> str:
    plain = unicodedata.normalize("NFKD", name)
    return "".join(c for c in plain if not unicodedata.combining(c)).casefold()


def _md(value: str) -> str:
    """A name or version as plain text in Markdown, also in a table cell."""
    return re.sub(r"([\\`*_\[\]|<>&])", lambda m: f"&#{ord(m.group())};", value)
