"""Notifications about timetable updates (options: CONF_NOTIFY_UPDATES).

What notifies, only with the option on:

- the daily MÁV route index was installed (mav_daily.py). MÁV publishes
  almost every day, so this one calls the service only with
  CONF_NOTIFY_DAILY on; otherwise it is the persistent notification alone;
- the weekly Volán or city index from GitHub Pages was installed
  (weekly_timetables.py), naming what changed and until which day it
  runs (timetable_news.py; the city index operator by operator):
  once per round that installed one or both, and
  not for an index that is the last install again (a HACS update put the
  release's older index back, and the round reinstalled the same one). The
  installed feeds also go into the shipped indexes' record, so the next
  update of the integration, shipping those indexes or older ones, is no
  news;
- after an update of the integration, the indexes it ships (Volán, city,
  MÁV) are of other feeds than the ones it last saw. The feeds seen are
  recorded at every setup of the entry, notifications on or off, so the
  first run (and turning notifications on later) only records. Within one
  version the files change only by the integration itself (the daily index,
  a local MÁV build): recorded, never notified. A shipped index older
  than the one last seen is no news either: for MÁV, older than the one
  installed since too (the daily index of a later day); for the city
  index, which joins one feed per operator, news is an operator's feed
  newer than the one seen (or a new operator), not one that went;
- the daily MÁV index failed on FAILED_DAYS consecutive days: once per
  streak, dismissed when a round goes through again. A day with only BUSY
  or UNSUPPORTED rounds neither counts nor breaks the streak (a manifest
  signed by a key this version does not know is FAILED, and counts, on its
  first mav_daily.UNKNOWN_KEY_DAYS days: it looks the same as another
  deploy's signature or one that is not the site's); a day without
  any round (Home Assistant off) breaks it. A round that went through while
  the site's manifest was built more than STALE_PAGES ago counts as a
  failure: a daily workflow that stopped would otherwise stay quiet. The
  notification, which does not outlive a restart, is created again at setup
  while its streak is open. With the daily index turned off no round can
  close a streak: setup ends it, and dismisses its notice.

Timetable news (the shipped indexes and the weekly timetables) comes at
most once a local day (NEWS_DAY): Home Assistant restarting after several
updates in a day, or a Pages round after an update, notifies once.

Each creates a persistent notification with a stable id per kind (a new one
replaces the old) and, when CONF_NOTIFY_SERVICE names one, calls that
service with {"title", "message"} (plain text, no Markdown) as well (notify.* services and scripts
with title / message fields). The call waits until Home Assistant has
started: at setup, scripts and notify.mobile_app_* may not be registered
yet. A service that is missing or fails is logged, never raised. Texts are
Hungarian when Home Assistant's language is, else English.
"""
from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import replace
from datetime import time, timedelta
from pathlib import Path
from typing import Any

import voluptuous as vol

from homeassistant.components import persistent_notification
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.start import async_at_started
from homeassistant.util import dt as dt_util

from . import mav, mav_daily, served_index, storage, timetable_ends, timetable_news, timetables, weekly_timetables
from .const import (
    CONF_DAILY_MAV,
    CONF_DAILY_TIME,
    CONF_NOTIFY_DAILY,
    CONF_NOTIFY_SERVICE,
    CONF_NOTIFY_UPDATES,
    DEFAULT_DAILY_MAV,
    DEFAULT_DAILY_TIME,
    DEFAULT_NOTIFY_DAILY,
    DEFAULT_NOTIFY_UPDATES,
    DOMAIN,
)

_LOGGER = logging.getLogger(__name__)

STORAGE_KEY = storage.STORAGE_KEY
STORAGE_VERSION = storage.STORAGE_VERSION
NOTIFICATION_MAV_DAILY = f"{DOMAIN}_mav_daily"
NOTIFICATION_SHIPPED = f"{DOMAIN}_shipped_indexes"
# The local day (ISO date) of the last timetable news (shipped indexes or
# the weekly Pages timetables). Timetable news is at most once a day: a
# second one that day (several updates, a Pages round after an update) is
# recorded as seen and logged, neither a notification nor a service call.
NEWS_DAY = "timetable_news_day"
NOTIFICATION_DAILY_FAILED = f"{DOMAIN}_mav_daily_failed"
NOTIFICATION_PAGES = f"{DOMAIN}_pages_timetables"
NAME = "Hungarian transport"
FAILED_DAYS = 3
# A manifest built longer ago than this: the daily workflow has stopped.
STALE_PAGES = timedelta(days=3)
# The indexes a release ships in www/, in the order a message names them.
SHIPPED = {"volan": "volan-index.json.gz", "city": "city-index.json.gz", "mav": mav.INDEX_NAME,
           "bkk": weekly_timetables.INDEXES["bkk"]}
# A round that says nothing about failing or not (mav_daily). An unknown
# signing key is UNSUPPORTED only once it has been so for more than
# mav_daily.UNKNOWN_KEY_DAYS days; before, it is FAILED and counts.
_NEUTRAL = (mav_daily.BUSY, mav_daily.UNSUPPORTED)

TEXT = {
    "en": {
        "mav_daily_title": "New MÁV timetable",
        "mav_daily_message": "The newest timetable is in use: **{trains} trains** on {lines} lines.",
        "mav_daily_until": "The newest timetable is in use, valid until {until}:"
                           " **{trains} trains** on {lines} lines.",
        "news_title": "New timetables",
        "ended_title": "Expired timetables",
        "gone_title": "Timetables no longer included",
        "shipped_message": "The new version of Hungarian transport brought these:",
        "pages_message": "The weekly update brought these:",
        "failed_title": "The MÁV timetable is not updating",
        "failed_message": "The daily update failed on **{days} days in a row**; the current timetable stays in use."
                          "\n\nLast error: {error}",
        "stale_error": "the index on GitHub Pages was last built on {date}",
        "unknown": "unknown",
    },
    "hu": {
        "mav_daily_title": "Friss MÁV menetrend",
        "mav_daily_message": "Használatban a legújabb menetrend: **{trains} vonat** {lines} vonalon.",
        "mav_daily_until": "Használatban a legújabb menetrend, érvényes {until}:"
                           " **{trains} vonat** {lines} vonalon.",
        "news_title": "Friss menetrendek",
        "ended_title": "Lejárt menetrendek",
        "gone_title": "Kikerült menetrendek",
        "shipped_message": "A Hungarian transport új verziója ezeket hozta:",
        "pages_message": "A heti frissítés ezeket hozta:",
        "failed_title": "Nem frissül a MÁV menetrend",
        "failed_message": "A napi frissítés **{days} egymást követő napon** nem sikerült, a mostani menetrend marad"
                          " használatban.\n\nUtolsó hiba: {error}",
        "stale_error": "a GitHub Pages indexe utoljára ekkor készült: {date}",
        "unknown": "ismeretlen",
    },
}


def parse_daily_time(value: Any) -> time:
    """The options' daily check time ("HH:MM" or "HH:MM:SS"), 06:00 otherwise."""
    parsed = dt_util.parse_time(str(value)) if value else None
    return parsed or dt_util.parse_time(DEFAULT_DAILY_TIME) or time(6)


def check_service(hass: HomeAssistant, value: str) -> tuple[str, str | None]:
    """The service as Home Assistant names it (lowercase), and an error key
    for the options form: None for "" or an existing service."""
    if not value:
        return "", None
    try:
        value = cv.service(value)
    except vol.Invalid:
        return value, "invalid_service"
    domain, name = value.split(".", 1)
    if not hass.services.has_service(domain, name):
        return value, "service_not_found"
    return value, None


def _lang(hass: HomeAssistant) -> str:
    return "hu" if str(hass.config.language or "").lower().startswith("hu") else "en"


def _text(hass: HomeAssistant) -> dict[str, str]:
    return TEXT[_lang(hass)]


def _plain(message: str) -> str:
    """A message without its bold marks, for the notify service."""
    return message.replace("**", "")


def shipped_feeds(www: Path) -> dict[str, str | None]:
    return {key: served_index.read_feed(www / name) for key, name in SHIPPED.items()}


def changed_indexes(
    seen: Mapping[str, Any] | None,
    version: str,
    feeds: Mapping[str, str | None],
    installed_mav: str | None = None,
) -> list[str]:
    """The shipped indexes that changed since seen (None on the first run).

    installed_mav is the MÁV feed this integration installed last (the daily
    index, a local build): seen as well, though after the last check
    (async_check_shipped passes it to one check only)."""
    if not isinstance(seen, Mapping) or not isinstance(seen.get("feeds"), Mapping):
        return []
    if seen.get("version") == version:
        return []
    old_feeds = seen["feeds"]
    changed = []
    for key in SHIPPED:
        new, old = feeds.get(key), old_feeds.get(key)
        if new is None or new == old:
            continue
        if key == "bkk" and key not in old_feeds:
            # Seen by a version that did not look at BKK's: the one in www/
            # may be the weekly one it had.
            continue
        if key == "city":
            # One feed per operator: news when some operator's feed is new
            # to us and not older than the one seen. Only an operator that
            # went is no news.
            old_city = timetables.city_feeds(old if isinstance(old, str) else None)
            if not any(
                _newer(feed, [old_city.get(oid)]) for oid, feed in timetables.city_feeds(new).items()
            ):
                continue
        elif not _newer(new, [old, installed_mav] if key == "mav" else [old]):
            continue
        changed.append(key)
    return changed


def _newer(new: str, seen: list[str | None]) -> bool:
    """Whether feed new is news against the feeds seen: none of them, and
    not dated on or before the day of one (a release can ship an older feed
    than the one seen or installed since). An undated feed that differs is
    news."""
    if new in seen:
        return False
    new_day = served_index.feed_date(new)
    seen_days = [served_index.feed_date(f) for f in seen if isinstance(f, str)]
    return new_day is None or not any(day is not None and new_day <= day for day in seen_days)


# The record lives in storage.py, shared with the timetable sensors.
_store = storage.store
_load = storage.async_load
_save = storage.async_save


class UpdateNotifier:
    """Notifications for one setup of the entry, with its options."""

    def __init__(self, hass: HomeAssistant, options: Mapping[str, Any], www: Path | None = None) -> None:
        """www is the folder of the indexes, for the last day of each
        timetable; without it the messages name none."""
        self._hass = hass
        self._www = www
        self.enabled = bool(options.get(CONF_NOTIFY_UPDATES, DEFAULT_NOTIFY_UPDATES))
        self.service = str(options.get(CONF_NOTIFY_SERVICE) or "").strip()
        self.notify_daily = bool(options.get(CONF_NOTIFY_DAILY, DEFAULT_NOTIFY_DAILY))
        self.daily = bool(options.get(CONF_DAILY_MAV, DEFAULT_DAILY_MAV))
        self.daily_time = parse_daily_time(options.get(CONF_DAILY_TIME, DEFAULT_DAILY_TIME))
        self._waiting: list[CALLBACK_TYPE] = []

    @callback
    def stop(self) -> None:
        """The entry unloads: no service call still waiting for the start."""
        for unsub in self._waiting:
            unsub()
        self._waiting.clear()

    async def async_notify(
        self, notification_id: str, title: str, message: str, *, plain: str | None = None, service: bool = True
    ) -> None:
        """The persistent notification, and the extra service when set (and
        service is True), once Home Assistant has started. message is
        Markdown; the service gets plain, or message without bold marks, and
        a title that says who sends it: a phone shows nothing else of that."""
        hass = self._hass
        persistent_notification.async_create(hass, message, title=title, notification_id=notification_id)
        if not self.service or not service:
            return
        unsub: CALLBACK_TYPE | None = None
        called = False

        @callback
        def _started(_hass: HomeAssistant) -> None:
            nonlocal called
            called = True
            if unsub in self._waiting:
                self._waiting.remove(unsub)
            self._call_service(f"{NAME}: {title}", _plain(message) if plain is None else plain)

        # Right away when Home Assistant runs; else at EVENT_HOMEASSISTANT_STARTED,
        # once every integration (script, mobile_app) has registered its services.
        unsub = async_at_started(hass, _started)
        if not called:
            self._waiting.append(unsub)

    @callback
    def _call_service(self, title: str, message: str) -> None:
        hass = self._hass
        if check_service(hass, self.service)[1] is not None:
            _LOGGER.warning(
                "Notification service %s is not available; only the persistent notification was created",
                self.service,
            )
            return
        domain, name = self.service.split(".", 1)

        async def _call() -> None:
            try:
                await hass.services.async_call(domain, name, {"title": title, "message": message}, blocking=True)
            except Exception as err:  # noqa: BLE001 - a notification never breaks an update
                _LOGGER.warning("Notification service %s failed: %s", self.service, err)

        # Not awaited: a script may take its time (delays, waits).
        hass.async_create_background_task(_call(), f"{DOMAIN}_notify_service")

    async def async_check_shipped(self, www: Path, version: str) -> list[str]:
        """Record the shipped indexes' feeds; notify about the changed ones."""
        hass = self._hass
        feeds = await hass.async_add_executor_job(shipped_feeds, www)
        state = await _load(hass)
        seen = state.get("shipped")
        installed = state.get(storage.MAV_INSTALL)
        install = (
            [installed.get("feed"), installed.get("installed_at")] if isinstance(installed, Mapping) else None
        )
        # The install counts once: the check that saw it records it, and
        # from then on it is in that check's feeds, or a release replaced it.
        # The record itself stays until the next install, naming a feed www/
        # may no longer serve.
        unseen = install is not None and not (isinstance(seen, Mapping) and seen.get("mav_install") == install)
        changed = changed_indexes(seen, version, feeds, install[0] if unseen else None)
        new = {"version": version, "feeds": feeds, "mav_install": install}
        if state.get("shipped") != new:
            state["shipped"] = new
            await _save(hass, state)
        if changed and self.enabled and await self._take_news_day(state, "shipped indexes"):
            await self._notify_news(
                NOTIFICATION_SHIPPED, "shipped_message",
                [timetable_news.Change(key, seen["feeds"].get(key), feeds.get(key)) for key in changed],
            )
        return changed

    async def _notify_news(self, notification_id: str, intro: str, changes: list[timetable_news.Change]) -> None:
        text = _text(self._hass)
        for n, change in enumerate(changes):
            has = await self._installed(change.index)
            changes[n] = replace(change, ends=has.ends, names=has.names)
        lang, today = _lang(self._hass), dt_util.now().date()
        message, plain = timetable_news.render(changes, lang, today)
        about = timetable_news.subject(changes, lang, today)
        if about == "news":
            message = f"{text[intro]}\n\n{message}"
        await self.async_notify(notification_id, text[f"{about}_title"], message, plain=plain)

    async def _installed(self, index: str) -> timetable_ends.Timetables:
        """The timetables of the index www/ serves now."""
        if self._www is None:
            return timetable_ends.Timetables()
        return await self._hass.async_add_executor_job(
            timetable_ends.read, self._www / SHIPPED[index], index, dt_util.now().date()
        )

    async def _take_news_day(self, state: dict[str, Any], what: str) -> bool:
        """Whether today may still have its timetable news (NEWS_DAY); if
        so, today is recorded as its day."""
        today = dt_util.now().date().isoformat()
        if state.get(NEWS_DAY) == today:
            _LOGGER.info("New %s: no notification, timetable news was already sent today", what)
            return False
        state[NEWS_DAY] = today
        await _save(self._hass, state)
        return True

    async def async_pages_result(self, done: weekly_timetables.TimetablesRound) -> None:
        """After a round of the weekly timetables (weekly_timetables.py): the
        installed feeds into the shipped record, and one notification."""
        installed = {name: done.results[name].feed for name in done.installed}
        if not installed:
            return
        hass = self._hass
        state = await _load(hass)
        seen = state.get("shipped")
        if isinstance(seen, Mapping) and isinstance(seen.get("feeds"), Mapping):
            # Seen now: an update shipping these feeds, or older ones, is no news.
            feeds = {**seen["feeds"], **installed}
            if feeds != seen["feeds"]:
                state["shipped"] = {**seen, "feeds": feeds}
                await _save(hass, state)
        news = done.news
        if not self.enabled or not news or not await self._take_news_day(state, "timetables from GitHub Pages"):
            return
        await self._notify_news(NOTIFICATION_PAGES, "pages_message", [
            timetable_news.Change(name, res.before, res.feed, gone=res.gone)
            for name in news if (res := done.results[name])
        ])

    async def async_restore(self) -> None:
        """Setup: the failure notification of a streak still open again
        (persistent notifications do not outlive a restart); no service call.
        With the daily index off the streak ends here instead: only a round
        could close it."""
        hass = self._hass
        state = await _load(hass)
        if not self.daily:
            if "daily_failures" in state:
                persistent_notification.async_dismiss(hass, NOTIFICATION_DAILY_FAILED)
                state.pop("daily_failures")
                await _save(hass, state)
            return
        if not self.enabled:
            return
        streak = state.get("daily_failures") or {}
        if isinstance(streak, dict) and streak.get("notified"):
            title, message = self._failed_text(streak)
            persistent_notification.async_create(
                self._hass, message, title=title, notification_id=NOTIFICATION_DAILY_FAILED
            )

    def _failed_text(self, streak: Mapping[str, Any]) -> tuple[str, str]:
        text = _text(self._hass)
        return text["failed_title"], text["failed_message"].format(
            days=streak.get("days", FAILED_DAYS), error=streak.get("error") or text["unknown"]
        )

    def _stale_error(self, done: mav_daily.DailyRound) -> str | None:
        """Why a round that went through still counts as a failure: the
        site's manifest is older than STALE_PAGES."""
        if done.result not in (mav_daily.UP_TO_DATE, mav_daily.INSTALLED):
            return None
        built = done.built_at
        if built is None or dt_util.utcnow() - built <= STALE_PAGES:
            return None
        return _text(self._hass)["stale_error"].format(date=dt_util.as_local(built).date().isoformat())

    async def async_daily_result(self, done: mav_daily.DailyRound) -> None:
        """After a round of the daily MÁV index (mav_daily.DailyIndexUpdater)."""
        hass = self._hass
        text = _text(hass)
        result = done.result
        if result == mav_daily.INSTALLED and not done.again and self.enabled:
            end = (await self._installed("mav")).ends.get("")
            await self.async_notify(
                NOTIFICATION_MAV_DAILY,
                text["mav_daily_title"],
                text["mav_daily_message" if end is None else "mav_daily_until"].format(
                    until=end and timetable_news.until(end, _lang(hass), dt_util.now().date()),
                    trains=text["unknown"] if done.trains is None else done.trains,
                    lines=text["unknown"] if done.lines is None else done.lines,
                ),
                service=self.notify_daily,
            )
        error = self._stale_error(done)
        if error is None and result == mav_daily.FAILED:
            error = done.error or text["unknown"]
        state = await _load(hass)
        streak = dict(state.get("daily_failures") or {})
        today = dt_util.now().date()
        yesterday = (today - timedelta(days=1)).isoformat()
        if result in _NEUTRAL:
            # Neither a failure nor a success: a day of these bridges a
            # streak that was open yesterday.
            bridges = yesterday in (streak.get("last"), streak.get("bridge"))
            if streak and bridges and streak.get("bridge") != today.isoformat():
                streak["bridge"] = today.isoformat()
                state["daily_failures"] = streak
                await _save(hass, state)
            return
        if error is None:
            if not streak:
                return
            if streak.get("notified"):
                persistent_notification.async_dismiss(hass, NOTIFICATION_DAILY_FAILED)
            state.pop("daily_failures", None)
            await _save(hass, state)
            return
        if streak.get("last") != today.isoformat():
            if yesterday in (streak.get("last"), streak.get("bridge")):
                streak["days"] = int(streak.get("days") or 0) + 1
            else:
                # The first failure, or one after a day without a round
                # (Home Assistant off): a new streak, and a new notice.
                if streak.get("notified"):
                    persistent_notification.async_dismiss(hass, NOTIFICATION_DAILY_FAILED)
                streak = {"days": 1}
            streak["last"] = today.isoformat()
            streak.pop("bridge", None)
        streak["error"] = error
        if streak["days"] >= FAILED_DAYS and not streak.get("notified") and self.enabled:
            await self.async_notify(NOTIFICATION_DAILY_FAILED, *self._failed_text(streak))
            streak["notified"] = True
        if state.get("daily_failures") != streak:
            state["daily_failures"] = streak
            await _save(hass, state)
