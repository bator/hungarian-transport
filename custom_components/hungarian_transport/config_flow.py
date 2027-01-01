"""Config flow for Hungarian transport."""

import logging
import unicodedata
from collections.abc import Mapping
from typing import Any

import voluptuous as vol

from homeassistant import config_entries
from homeassistant.config_entries import ConfigFlowResult
from homeassistant.const import CONF_LOCATION, CONF_NAME
from homeassistant.core import DOMAIN as HOMEASSISTANT_DOMAIN, HomeAssistant, callback
from homeassistant.data_entry_flow import section
from homeassistant.helpers import entity_registry as er, issue_registry as ir
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    BooleanSelector,
    LocationSelector,
    LocationSelectorConfig,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
    TimeSelector,
)

from .const import (
    CONF_API_KEY,
    CONF_DAILY_MAV,
    CONF_DAILY_TIME,
    CONF_MAVPLUSZ,
    CONF_NOTIFY_DAILY,
    CONF_NOTIFY_SERVICE,
    CONF_NOTIFY_UPDATES,
    CONF_PAGES_TIMETABLES,
    DEFAULT_DAILY_MAV,
    DEFAULT_DAILY_TIME,
    DEFAULT_MAVPLUSZ,
    DEFAULT_NOTIFY_DAILY,
    DEFAULT_NOTIFY_UPDATES,
    DEFAULT_PAGES_TIMETABLES,
    DOMAIN,
)
from . import bubi, departure, planner_board, timetable_departure
from .futar import FutarAuthError, FutarError, FutarUpstreamRateLimited, futar_get
from .responses import PLANNER_NO_STOP, PLANNER_OFF
from .timetable_notify import check_service, parse_daily_time

try:
    from homeassistant.config_entries import ConfigSubentryFlow, SubentryFlowResult
except ImportError:  # Home Assistant before 2025.3: no next departure sensors
    ConfigSubentryFlow = None  # type: ignore[assignment,misc]

_LOGGER = logging.getLogger(__name__)

KEY_URL = "https://opendata.bkk.hu/data-sources"
# The manual's section on the options: what each one sends and where. The
# form has room for a sentence each and links it.
MANUAL_URL = {
    "en": "https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.md#31-settings",
    "hu": "https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.hu.md#31-beállítások",
}
# The options form's groups (Home Assistant's own collapsible form sections).
# Only the form has them: the options are stored flat. The key's is there
# while a key is stored; without one its field stands in the form itself.
SECTION_KEY = "saved_key"
SECTION_TIMETABLES = "timetables"
SECTION_NOTIFICATIONS = "notifications"
# The service list's "none" entry: persistent notifications only, saved as "".
# Not "": the frontend's combo box ignores picking an option whose value is
# empty, so a stored service could not be unset from the list. A service is
# always domain.service, so this never names one. Only this exact value
# means none: a typed "None" is refused as any name without a domain.
NO_SERVICE = "none"
# Appended to the label of a stored service Home Assistant no longer has.
MISSING = {"en": "missing", "hu": "hiányzik"}
# Services the list leaves out: notify.* ones that need a target or are not
# one device, and the script domain's own services.
SKIP_SERVICES = {
    "notify": {"notify", "send_message", "persistent_notification"},
    "script": {"reload", "turn_on", "turn_off", "toggle"},
}


# hass.data[DOMAIN][REAUTH_CHECKING]: the reauth flows whose step is
# checking a typed key with FUTÁR (flow id: whether the stored key was
# found working meanwhile). Such a flow cannot be aborted under its step:
# the step's answer would raise UnknownFlow, after a new key was saved too.
REAUTH_CHECKING = "reauth_checking"


def _reauth_checking(hass: HomeAssistant) -> dict[str, bool]:
    return hass.data.setdefault(DOMAIN, {}).setdefault(REAUTH_CHECKING, {})


@callback
def async_end_reauth(hass: HomeAssistant, entry_id: str) -> None:
    """End the entry's reauth flows: the stored key works, or the options
    flow has just answered them. A flow checking a typed key is told to,
    and ends itself when its check is done."""
    checking = _reauth_checking(hass)
    for flow in hass.config_entries.flow.async_progress_by_handler(
        DOMAIN, match_context={"source": config_entries.SOURCE_REAUTH, "entry_id": entry_id}
    ):
        if flow["flow_id"] in checking:
            checking[flow["flow_id"]] = True
        else:
            hass.config_entries.flow.async_abort(flow["flow_id"])
            # The reauth Repairs issue HA raised with the flow: newer HA
            # deletes it whenever the flow is removed, but HA 2024.10 only
            # when the flow itself finishes, so an abort from outside would
            # leave it standing. Deleting a missing issue is a no-op.
            ir.async_delete_issue(
                hass, HOMEASSISTANT_DOMAIN, f"config_entry_reauth_{DOMAIN}_{entry_id}"
            )


async def _validate_key(hass: HomeAssistant, api_key: str) -> str | None:
    """Return an error key, or None when FUTÁR accepts the key."""
    try:
        await futar_get(
            async_get_clientsession(hass), api_key, "search.json", {"query": "."}
        )
    except FutarAuthError:
        return "invalid_auth"
    except FutarUpstreamRateLimited:
        # HTTP 429: FUTÁR answers, but refuses this key for a while; not an
        # outage, and the key may well be good.
        return "rate_limited"
    except FutarError:
        return "cannot_connect"
    return None


def _key_schema() -> vol.Schema:
    """The key field, masked like a password and always empty.

    The stored key is never put in the form (not even as a suggested value):
    the form data goes to the browser, and the key moved into Home Assistant
    so that browsers do not hold it.
    """
    return vol.Schema(
        {
            vol.Optional(CONF_API_KEY): TextSelector(
                TextSelectorConfig(type=TextSelectorType.PASSWORD)
            )
        }
    )


def _lang(hass: HomeAssistant) -> str:
    """Home Assistant's language, of the two the integration speaks."""
    return "hu" if str(hass.config.language or "").lower().startswith("hu") else "en"


def _script_name(hass: HomeAssistant, name: str) -> str | None:
    """A script service's script name. The service is the script's
    unique_id; its entity_id may have been renamed, so it is looked up in
    the entity registry (script.<service> without a registry entry)."""
    registry = er.async_get(hass)
    entity_id = registry.async_get_entity_id("script", "script", name) or f"script.{name}"
    if (state := hass.states.get(entity_id)) and (friendly := state.attributes.get("friendly_name")):
        return str(friendly)
    if entry := registry.async_get(entity_id):
        return entry.name or entry.original_name
    return None


def _sort_key(label: str) -> tuple[str, str]:
    """Accents aside first ("É…" with "E…", as Hungarian sorts), then as is."""
    folded = unicodedata.normalize("NFKD", label.casefold())
    return "".join(c for c in folded if not unicodedata.combining(c)), label.casefold()


def _service_options(hass: HomeAssistant, current: str) -> list[SelectOptionDict]:
    """The services the notifications can also call, for the options form:
    "none" first, then every script and notify.* service but SKIP_SERVICES,
    by label. A script shows its name ("Központi értesítés (script.ertesit)"),
    a notify service its own ("mobile_app_iphone (notify)"). current (the
    stored or submitted service) is an option too, even when Home Assistant
    does not have it (any more), so the form can show it: marked missing."""
    found: list[SelectOptionDict] = []
    for domain in ("script", "notify"):
        for name in hass.services.async_services_for_domain(domain):
            if name in SKIP_SERVICES[domain]:
                continue
            label = f"{name} ({domain})"
            if domain == "script" and (friendly := _script_name(hass, name)):
                label = f"{friendly} (script.{name})"
            found.append(SelectOptionDict(value=f"{domain}.{name}", label=label))
    if current and current != NO_SERVICE and all(o["value"] != current for o in found):
        found.append(SelectOptionDict(value=current, label=f"{current} ({MISSING[_lang(hass)]})"))
    found.sort(key=lambda o: (*_sort_key(o["label"]), o["value"]))
    return [SelectOptionDict(value=NO_SERVICE, label="— none —"), *found]


def _options_schema(
    hass: HomeAssistant, has_key: bool, values: dict[str, Any], opened: str = ""
) -> vol.Schema:
    """The key field (with a key stored a closed section, where an empty
    field keeps it), whether mavplusz.hu is asked at
    all (the realtime delays' first source and the BKK boards' fallback),
    then two closed sections: the daily MÁV route index (mav_daily.py), the weekly Volán and
    city timetables (weekly_timetables.py) and the time of their daily
    check; and the update notifications (timetable_notify.py): on or off,
    the service, and whether daily index installs call it. The frontend does
    not show the error of a field inside a section, only the section's own
    above it; opened is the section to show open, the one refused.

    The service is picked from a list (_service_options) or typed. It is a
    suggested value, not a default: a default would come back when the field
    is cleared. The list is sorted here, not by the frontend, so that "none"
    stays first; its label is translated (selector.notify_service)."""
    service = values[CONF_NOTIFY_SERVICE]
    timetables = {
        vol.Optional(CONF_DAILY_MAV, default=values[CONF_DAILY_MAV]): BooleanSelector(),
        vol.Optional(CONF_PAGES_TIMETABLES, default=values[CONF_PAGES_TIMETABLES]): BooleanSelector(),
        vol.Optional(CONF_DAILY_TIME, default=values[CONF_DAILY_TIME]): TimeSelector(),
    }
    notifications = {
        vol.Optional(CONF_NOTIFY_UPDATES, default=values[CONF_NOTIFY_UPDATES]): BooleanSelector(),
        vol.Optional(
            CONF_NOTIFY_SERVICE, description={"suggested_value": service or NO_SERVICE}
        ): SelectSelector(
            SelectSelectorConfig(
                options=_service_options(hass, service),
                mode=SelectSelectorMode.DROPDOWN,
                custom_value=True,
                translation_key=CONF_NOTIFY_SERVICE,
            )
        ),
        # Whether that service hears about the daily MÁV index too.
        vol.Optional(CONF_NOTIFY_DAILY, default=values[CONF_NOTIFY_DAILY]): BooleanSelector(),
    }
    key = _key_schema()
    if has_key:
        key = vol.Schema({vol.Required(SECTION_KEY): section(key, {"collapsed": opened != SECTION_KEY})})
    return key.extend(
        {
            vol.Optional(CONF_MAVPLUSZ, default=values[CONF_MAVPLUSZ]): BooleanSelector(),
            vol.Required(SECTION_TIMETABLES): section(vol.Schema(timetables), {"collapsed": True}),
            vol.Required(SECTION_NOTIFICATIONS): section(
                vol.Schema(notifications), {"collapsed": opened != SECTION_NOTIFICATIONS}
            ),
        }
    )


class HungarianTransportConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Set up Hungarian transport."""

    VERSION = 1

    @staticmethod
    @callback
    def async_get_options_flow(
        config_entry: config_entries.ConfigEntry,
    ) -> config_entries.OptionsFlow:
        """Change the BKK key later."""
        return HungarianTransportOptionsFlow()

    @classmethod
    @callback
    def async_get_supported_subentry_types(
        cls, config_entry: config_entries.ConfigEntry
    ) -> dict[str, Any]:
        """The next departure sensors (departure.py), from Home Assistant 2025.3."""
        if ConfigSubentryFlow is None:
            return {}
        types: dict[str, Any] = {
            departure.SUBENTRY_DEPARTURE: DepartureSubentryFlow,
            bubi.SUBENTRY_BUBI: BubiSubentryFlow,
            bubi.SUBENTRY_CUSTOM: CustomGbfsSubentryFlow,
        }
        # Donkey Republic's Budapest station_information lists no station,
        # and Dott's Budapest feed answers "Forbidden: ERR_REGION_OFFLINE"
        # (December 2026): no new ones (their flows abort). Listed only for
        # an entry that has such a sensor from a pre-release, so it still
        # shows under the entry and can be deleted; it keeps working
        # (sensor.py). A free-floating feed is added by URL.
        have = {sub.subentry_type for sub in getattr(config_entry, "subentries", {}).values()}
        if bubi.SUBENTRY_DONKEY in have:
            types[bubi.SUBENTRY_DONKEY] = DonkeySubentryFlow
        if bubi.SUBENTRY_DOTT in have:
            types[bubi.SUBENTRY_DOTT] = DottSubentryFlow
        return types

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Create the single integration entry, optionally with a BKK key."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        errors: dict[str, str] = {}
        if user_input is not None:
            api_key = (user_input.get(CONF_API_KEY) or "").strip()
            if api_key and (error := await _validate_key(self.hass, api_key)):
                errors["base"] = error
            else:
                return self.async_create_entry(
                    title="Hungarian transport", data={}, options={CONF_API_KEY: api_key}
                )
        return self.async_show_form(
            step_id="user",
            data_schema=_key_schema(),
            errors=errors,
            description_placeholders={"url": KEY_URL},
        )

    async def async_step_reauth(
        self, entry_data: Mapping[str, Any]
    ) -> ConfigFlowResult:
        """FUTÁR rejected the stored key at runtime."""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Take a new BKK key (or none, which removes the FUTÁR service)."""
        # _get_reauth_entry() arrived in HA 2024.11; hacs.json allows 2024.10.
        entry_id = self.context["entry_id"]
        entry = self.hass.config_entries.async_get_entry(entry_id)
        if entry is None:
            raise config_entries.UnknownEntry(entry_id)
        errors: dict[str, str] = {}
        if user_input is not None:
            api_key = (user_input.get(CONF_API_KEY) or "").strip()
            error = None
            if api_key:
                checking = _reauth_checking(self.hass)
                checking[self.flow_id] = False
                try:
                    error = await _validate_key(self.hass, api_key)
                finally:
                    ended = checking.pop(self.flow_id, False)
                if error and ended:
                    # The stored key works again (async_end_reauth): it
                    # stays, and the reauth has nothing left to ask.
                    return self.async_abort(reason="key_accepted_again")
            if error:
                errors["base"] = error
            else:
                # The entry's update listener reloads it once; reloading here
                # as well (async_update_reload_and_abort) would set it up twice.
                # The same key accepted again changes nothing, so no listener
                # fires: reload anyway to drop the proxy that saw it rejected.
                if not self.hass.config_entries.async_update_entry(
                    entry, options={**entry.options, CONF_API_KEY: api_key}
                ):
                    self.hass.config_entries.async_schedule_reload(entry.entry_id)
                return self.async_abort(reason="reauth_successful")
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=_key_schema(),
            errors=errors,
            description_placeholders={"url": KEY_URL},
        )


class HungarianTransportOptionsFlow(config_entries.OptionsFlow):
    """Set or change the BKK Open Data key; mavplusz.hu, the daily
    MÁV index and the weekly timetables on or off, and their time; update
    notifications."""

    _typed = ""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        # self.config_entry is only set automatically from HA 2024.11; the
        # handler is the entry id on every supported version.
        entry = self.hass.config_entries.async_get_entry(self.handler)
        options = dict(entry.options) if entry else {}
        current = str(options.get(CONF_API_KEY) or "")
        values: dict[str, Any] = {
            CONF_MAVPLUSZ: bool(options.get(CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ)),
            CONF_DAILY_MAV: bool(options.get(CONF_DAILY_MAV, DEFAULT_DAILY_MAV)),
            CONF_PAGES_TIMETABLES: bool(options.get(CONF_PAGES_TIMETABLES, DEFAULT_PAGES_TIMETABLES)),
            CONF_DAILY_TIME: str(options.get(CONF_DAILY_TIME) or DEFAULT_DAILY_TIME),
            CONF_NOTIFY_UPDATES: bool(options.get(CONF_NOTIFY_UPDATES, DEFAULT_NOTIFY_UPDATES)),
            CONF_NOTIFY_DAILY: bool(options.get(CONF_NOTIFY_DAILY, DEFAULT_NOTIFY_DAILY)),
            CONF_NOTIFY_SERVICE: str(options.get(CONF_NOTIFY_SERVICE) or ""),
        }
        stored_service = values[CONF_NOTIFY_SERVICE]
        errors: dict[str, str] = {}
        if user_input is not None:
            user_input = {
                **user_input,
                **user_input.get(SECTION_KEY, {}),
                **user_input[SECTION_TIMETABLES],
                **user_input[SECTION_NOTIFICATIONS],
            }
            # What the form shows again on an error: what was submitted.
            # (The time selector has checked the time already.)
            # "none" from the list, or the field cleared: no service.
            picked = str(user_input.get(CONF_NOTIFY_SERVICE) or "").strip()
            if picked == NO_SERVICE:
                picked = ""
            service, error = check_service(self.hass, picked)
            if error == "service_not_found" and service == stored_service:
                # The stored service is gone (a script removed): it stays as
                # it is, so the other options can still be saved.
                error = None
            values = {
                CONF_MAVPLUSZ: bool(user_input.get(CONF_MAVPLUSZ, values[CONF_MAVPLUSZ])),
                CONF_DAILY_MAV: bool(user_input.get(CONF_DAILY_MAV, values[CONF_DAILY_MAV])),
                CONF_PAGES_TIMETABLES: bool(
                    user_input.get(CONF_PAGES_TIMETABLES, values[CONF_PAGES_TIMETABLES])
                ),
                CONF_DAILY_TIME: parse_daily_time(user_input.get(CONF_DAILY_TIME)).strftime("%H:%M:%S"),
                CONF_NOTIFY_UPDATES: bool(user_input.get(CONF_NOTIFY_UPDATES, values[CONF_NOTIFY_UPDATES])),
                CONF_NOTIFY_DAILY: bool(user_input.get(CONF_NOTIFY_DAILY, values[CONF_NOTIFY_DAILY])),
                CONF_NOTIFY_SERVICE: service,
            }
            if error:
                errors[SECTION_NOTIFICATIONS] = error
            # The form never shows a key again: one typed beside a refused
            # service is kept here for the next submission.
            typed = (user_input.get(CONF_API_KEY) or "").strip() or self._typed
            self._typed = typed if error else ""
            # An empty field keeps the stored key, saved again (a reload).
            api_key = typed or current
            if typed and not errors:
                if error := await _validate_key(self.hass, api_key):
                    errors["base"] = error
            if not errors:
                # Every other option stays as it was.
                new = {**options, CONF_API_KEY: api_key, **values}
                if entry is not None and new == options:
                    # Saving the same options fires no update listener, so
                    # the entry is not reloaded: reload it here, or a proxy
                    # that saw the key rejected would keep failing.
                    self.hass.config_entries.async_schedule_reload(entry.entry_id)
                if entry is not None and typed:
                    # A checked key answers a pending reauth: its
                    # notification would stay until dismissed.
                    async_end_reauth(self.hass, entry.entry_id)
                return self.async_create_entry(data=new)
        # Every error but the service's is the key's.
        opened = ""
        if errors:
            opened = SECTION_NOTIFICATIONS if SECTION_NOTIFICATIONS in errors else SECTION_KEY
        return self.async_show_form(
            step_id="init",
            data_schema=_options_schema(self.hass, bool(current), values, opened),
            errors=errors,
            description_placeholders={"url": KEY_URL, "manual": MANUAL_URL[_lang(self.hass)]},
        )


def _feed_schema(values: Mapping[str, Any]) -> vol.Schema:
    """A next departure sensor's first form: the operator."""
    return vol.Schema(
        {
            vol.Required(departure.CONF_FEED, default=values.get(departure.CONF_FEED, "volan")): SelectSelector(
                SelectSelectorConfig(
                    options=list(departure.FEED_OPTIONS),
                    mode=SelectSelectorMode.DROPDOWN,
                    translation_key=departure.FEED_SELECTOR,
                )
            ),
        }
    )


def _stop_selector(names: list[str]) -> Any:
    """A searchable list of the operator's stops (a name typed in by hand
    is taken too), or the free text field when there is no list."""
    if not names:
        return TextSelector()
    return SelectSelector(
        SelectSelectorConfig(
            options=[SelectOptionDict(value=n, label=n) for n in names],
            mode=SelectSelectorMode.DROPDOWN,
            custom_value=True,
        )
    )


def _departure_schema(values: Mapping[str, Any], names: list[str] | None = None) -> vol.Schema:
    """A next departure sensor's second form: the stops (picked from the
    operator's list, or as mavplusz.hu names them), the look-ahead and the
    lines to keep."""
    names = names or []
    return vol.Schema(
        {
            vol.Required(
                departure.CONF_ORIGIN, description={"suggested_value": values.get(departure.CONF_ORIGIN)}
            ): _stop_selector(names),
            vol.Optional(
                departure.CONF_DESTINATION, description={"suggested_value": values.get(departure.CONF_DESTINATION)}
            ): _stop_selector(names),
            vol.Optional(
                departure.CONF_MINUTES_AFTER,
                default=values.get(departure.CONF_MINUTES_AFTER, departure.DEFAULT_MINUTES_AFTER),
            ): NumberSelector(
                NumberSelectorConfig(
                    min=planner_board.MIN_MINUTES,
                    max=planner_board.MAX_MINUTES,
                    step=1,
                    mode=NumberSelectorMode.BOX,
                    unit_of_measurement="min",
                )
            ),
            vol.Optional(
                departure.CONF_ROUTES, description={"suggested_value": values.get(departure.CONF_ROUTES)}
            ): TextSelector(),
        }
    )


def _clean_departure(user_input: Mapping[str, Any]) -> dict[str, Any]:
    """What a sensor keeps of the form: names trimmed, the lines a list."""
    data: dict[str, Any] = {
        departure.CONF_FEED: str(user_input.get(departure.CONF_FEED) or ""),
        departure.CONF_ORIGIN: " ".join(str(user_input.get(departure.CONF_ORIGIN) or "").split()),
        departure.CONF_MINUTES_AFTER: int(
            user_input.get(departure.CONF_MINUTES_AFTER) or departure.DEFAULT_MINUTES_AFTER
        ),
    }
    dest = " ".join(str(user_input.get(departure.CONF_DESTINATION) or "").split())
    if dest:
        data[departure.CONF_DESTINATION] = dest
    routes = departure.routes_list(user_input.get(departure.CONF_ROUTES))
    if routes:
        data[departure.CONF_ROUTES] = routes
    return data


def _departure_key(data: Mapping[str, Any]) -> str:
    """Two sensors of the same operator, stops and lines are one."""
    return "|".join(
        (
            str(data.get(departure.CONF_FEED) or ""),
            planner_board.fold(data.get(departure.CONF_ORIGIN)),
            planner_board.fold(data.get(departure.CONF_DESTINATION)),
            ",".join(sorted(planner_board.fold(r) for r in data.get(departure.CONF_ROUTES) or ())),
        )
    )


def _bubi_selector(
    entry: config_entries.ConfigEntry,
    known: Mapping[str, Mapping[str, Any]],
    near: tuple[float, float] | None = None,
    system_id: str = bubi.MOLBUBI,
) -> Any:
    """MOL Bubi's stations as a searchable list (the value is the station
    id, the label its name), those with a sensor already left out; with
    near (the map's pin), nearest first and each with its distance. A name
    or id typed in by hand is taken too. The free text field when the feed
    could not be read."""
    if not known:
        return TextSelector()
    taken = {
        sub.data.get(bubi.CONF_STATION_ID)
        for sub in entry.subentries.values()
        if getattr(bubi.subentry_system(sub.subentry_type, sub.data), "system_id", None) == system_id
    }
    if near is not None:
        options = []
        for sid, dist in bubi.nearest(known, *near):
            if sid in taken:
                continue
            label = str(known[sid].get("name") or sid)
            if dist is not None:
                label = f"{label} · {dist / 1000:.1f} km" if dist >= 1000 else f"{label} · {round(dist)} m"
            options.append(SelectOptionDict(value=sid, label=label))
    else:
        rows = sorted(
            ((str(st.get("name") or sid), sid) for sid, st in known.items() if sid not in taken),
            key=lambda row: (planner_board.fold(row[0]), row[1]),
        )
        options = [SelectOptionDict(value=sid, label=label) for label, sid in rows]
    return SelectSelector(
        SelectSelectorConfig(options=options, mode=SelectSelectorMode.DROPDOWN, custom_value=True)
    )


if ConfigSubentryFlow is not None:

    class DepartureSubentryFlow(ConfigSubentryFlow):
        """Add a next departure sensor: the operator first, then its stops
        (picked from the operator's stop list where the indexes have one),
        checked with mavplusz.hu (with FUTÁR for BKK) before it is saved.
        Reconfiguring one asks for its stops again, the operator stays."""

        _feed: str = ""

        def _not_ready(self) -> SubentryFlowResult | None:
            entry = self._get_entry()
            domain_data = self.hass.data.get(DOMAIN, {})
            if domain_data.get(departure.PLANNER) is None or entry.state is not config_entries.ConfigEntryState.LOADED:
                return self.async_abort(reason="not_loaded")
            bkk = domain_data.get(departure.BKK) is not None
            timetable = domain_data.get(departure.TIMETABLE) is not None
            if not bkk and not timetable and not bool(entry.options.get(CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ)):
                return self.async_abort(reason="mavplusz_off")
            return None

        async def async_step_user(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            if (stop := self._not_ready()) is not None:
                return stop
            errors: dict[str, str] = {}
            values: dict[str, Any] = {}
            if user_input is not None:
                feed = str(user_input.get(departure.CONF_FEED) or "")
                values = {departure.CONF_FEED: feed}
                if feed not in departure.FEED_OPTIONS:
                    errors[departure.CONF_FEED] = "unknown_feed"
                else:
                    _board, why = departure.source(self.hass, self._get_entry(), feed)
                    if why == "not_loaded":
                        return self.async_abort(reason="not_loaded")
                    if why:
                        # BKK without a FUTÁR key, another operator with
                        # mavplusz.hu off: the form stays for another one.
                        errors[departure.CONF_FEED] = why
                    else:
                        self._feed = feed
                        return await self.async_step_stops()
            return self.async_show_form(step_id="user", data_schema=_feed_schema(values), errors=errors)

        async def async_step_reconfigure(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            """Change a sensor in place: its entities (and their history,
            and the automations on them) stay, which adding a new one loses."""
            if (stop := self._not_ready()) is not None:
                return stop
            self._feed = str(self._get_reconfigure_subentry().data.get(departure.CONF_FEED) or "")
            _board, why = departure.source(self.hass, self._get_entry(), self._feed)
            if why:
                return self.async_abort(reason=why)
            return await self.async_step_stops()

        async def async_step_stops(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            if (stop := self._not_ready()) is not None:
                return stop
            entry = self._get_entry()
            feed = self._feed
            changed = (
                self._get_reconfigure_subentry() if self.source == config_entries.SOURCE_RECONFIGURE else None
            )
            errors: dict[str, str] = {}
            values: dict[str, Any] = {}
            if user_input is None and changed is not None:
                values = {**changed.data, departure.CONF_ROUTES: ", ".join(changed.data.get(departure.CONF_ROUTES, ()))}
            if user_input is not None:
                data = _clean_departure({**user_input, departure.CONF_FEED: feed})
                values = {**data, departure.CONF_ROUTES: ", ".join(data.get(departure.CONF_ROUTES, ()))}
                key = _departure_key(data)
                if not data[departure.CONF_ORIGIN]:
                    errors[departure.CONF_ORIGIN] = (
                        "timetable_stop_not_found" if feed in timetable_departure.FEEDS else "stop_not_found"
                    )
                elif planner_board.fold(data[departure.CONF_ORIGIN]) == planner_board.fold(
                    data.get(departure.CONF_DESTINATION)
                ):
                    errors[departure.CONF_DESTINATION] = "same_stop"
                elif any(
                    sub.subentry_type == departure.SUBENTRY_DEPARTURE
                    and sub is not changed
                    and _departure_key(sub.data) == key
                    for sub in entry.subentries.values()
                ):
                    return self.async_abort(reason="already_configured")
                else:
                    is_bkk = feed == departure.FEED_BKK
                    # mavplusz.hu has nothing to do with these.
                    timetable = feed in timetable_departure.FEEDS
                    board, why = departure.source(self.hass, entry, feed)
                    answer = await departure.async_board(board, data) if board is not None else {}
                    error = answer.get("error")
                    if why:
                        # The option changed while the form was open.
                        errors["base"] = why
                    elif error == PLANNER_NO_STOP:
                        field = (
                            departure.CONF_DESTINATION
                            if "destination" in str(answer.get("detail") or "")
                            else departure.CONF_ORIGIN
                        )
                        errors[field] = (
                            "bkk_stop_not_found"
                            if is_bkk
                            else "timetable_stop_not_found"
                            if timetable
                            else "stop_not_found"
                        )
                    elif error == PLANNER_OFF:
                        return self.async_abort(reason="mavplusz_off")
                    elif error:
                        errors["base"] = (
                            "futar_cannot_connect"
                            if is_bkk
                            else "timetable_unavailable"
                            if timetable
                            else "cannot_connect"
                        )
                    elif changed is not None:
                        # A name the user gave stays; the entry's update
                        # listener reloads it.
                        named = changed.title != departure.title(changed.data)
                        return self.async_update_and_abort(
                            entry,
                            changed,
                            title=changed.title if named else departure.title(data),
                            data=data,
                            unique_id=key,
                        )
                    else:
                        return self.async_create_entry(title=departure.title(data), data=data, unique_id=key)
            names_source = self.hass.data.get(DOMAIN, {}).get(departure.STOP_NAMES)
            names = await names_source.names(feed) if names_source is not None else []
            return self.async_show_form(
                step_id="stops",
                data_schema=_departure_schema(values, names),
                errors=errors,
            )

    class BubiSubentryFlow(ConfigSubentryFlow):
        """Add a MOL Bubi station sensor (bubi.py): a pin on the map first
        (Home Assistant's home, or Budapest's centre), then the stations of
        MOL Bubi's own list (read from its feed), nearest to the pin first;
        a name or id typed in is looked up there too."""

        _near: tuple[float, float] | None = None
        # The station system (bubi.SYSTEMS): DonkeySubentryFlow names its own.
        system = bubi.SYSTEMS[bubi.MOLBUBI]

        def _client(self) -> Any:
            return bubi.client_for(self.hass, self.system)

        def _extra(self) -> dict[str, Any]:
            """What the subentry stores besides the station (a feed added
            by URL: the URL and the name)."""
            return {}

        def _taken(self, sid: str) -> bool:
            return any(
                sub.data.get(bubi.CONF_STATION_ID) == sid
                and getattr(bubi.subentry_system(sub.subentry_type, sub.data), "system_id", None)
                == self.system.system_id
                for sub in self._get_entry().subentries.values()
            )

        async def _known(self) -> tuple[dict[str, dict[str, Any]], dict[str, str]]:
            client = self._client()
            try:
                known = await client.known()
            except bubi.GbfsError as err:
                _LOGGER.warning("%s's GBFS feed could not be read: %s", self.system.name, err)
                return {}, {"base": "bubi_cannot_connect"}
            if not known:
                _LOGGER.warning("%s's GBFS feed lists no stations", self.system.name)
                return {}, {"base": "bubi_no_stations"}
            return known, {}

        def _ready(self) -> bool:
            entry = self._get_entry()
            return self._client() is not None and entry.state is config_entries.ConfigEntryState.LOADED

        async def async_step_user(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            return await self._pin(user_input, "user")

        async def _pin(self, user_input: dict[str, Any] | None, step_id: str) -> SubentryFlowResult:
            if not self._ready():
                return self.async_abort(reason="not_loaded")
            known, errors = await self._known()
            if not known:
                # No stations to pick from: say why and stop, rather than
                # ask for a name nobody can check.
                return self.async_abort(reason=errors.get("base", "bubi_no_stations"))
            if user_input is not None:
                loc = user_input.get(CONF_LOCATION) or {}
                try:
                    self._near = (float(loc["latitude"]), float(loc["longitude"]))
                except (KeyError, TypeError, ValueError):
                    self._near = None
                return await self.async_step_station()
            lat, lon = bubi.map_center(self.hass.config.latitude, self.hass.config.longitude)
            return self.async_show_form(
                step_id=step_id,
                data_schema=vol.Schema(
                    {
                        vol.Required(
                            CONF_LOCATION, default={"latitude": lat, "longitude": lon}
                        ): LocationSelector(LocationSelectorConfig(radius=False, icon="mdi:bicycle")),
                    }
                ),
            )

        async def async_step_station(
            self, user_input: dict[str, Any] | None = None, errors: dict[str, str] | None = None
        ) -> SubentryFlowResult:
            if not self._ready():
                return self.async_abort(reason="not_loaded")
            entry = self._get_entry()
            errors = dict(errors or {})
            name = ""
            known, failed = await self._known()
            if not known:
                return self.async_abort(reason=failed.get("base", "bubi_no_stations"))
            if user_input is not None:
                name = " ".join(str(user_input.get(bubi.CONF_STATION) or "").split())
            if user_input is not None and known:
                sid = bubi.find_station(known, name)
                if sid is None:
                    errors[bubi.CONF_STATION] = "bubi_station_not_found"
                elif self._taken(sid):
                    return self.async_abort(reason="already_configured")
                else:
                    title = known[sid].get("name") or sid
                    return self.async_create_entry(
                        title=f"{self.system.name} {title}",
                        data={bubi.CONF_STATION: title, bubi.CONF_STATION_ID: sid, **self._extra()},
                        unique_id=f"{self.system.unique}|{sid}",
                    )
            return self.async_show_form(
                step_id="station",
                data_schema=vol.Schema(
                    {
                        vol.Required(
                            bubi.CONF_STATION, description={"suggested_value": name or None}
                        ): _bubi_selector(entry, known, self._near, self.system.system_id),
                    }
                ),
                errors=errors,
            )

    class DonkeySubentryFlow(BubiSubentryFlow):
        """Add a Donkey Republic (Budapest) station sensor: the MOL Bubi
        flow on Donkey Republic's own GBFS feed."""

        system = bubi.SYSTEMS[bubi.DONKEY]

        async def async_step_user(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            # Retired: listed only so the sensors added before show.
            return self.async_abort(reason="system_retired")

    class DottSubentryFlow(ConfigSubentryFlow):
        """Add a sensor of Dott's free e-scooters and e-bikes within a
        radius of a pin (bubi.py, VehiclesCoordinator)."""

        system = bubi.SYSTEMS[bubi.DOTT]

        def _extra(self) -> dict[str, Any]:
            return {}

        async def async_step_user(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            # Retired: listed only so the sensors added before show.
            return self.async_abort(reason="system_retired")

        async def _vehicles(self, user_input: dict[str, Any] | None, step_id: str) -> SubentryFlowResult:
            entry = self._get_entry()
            client = bubi.client_for(self.hass, self.system)
            if client is None or entry.state is not config_entries.ConfigEntryState.LOADED:
                return self.async_abort(reason="not_loaded")
            errors: dict[str, str] = {}
            name = ""
            if user_input is not None:
                loc = user_input.get(CONF_LOCATION) or {}
                name = " ".join(str(user_input.get(CONF_NAME) or "").split())[:60]
                try:
                    lat, lon = float(loc["latitude"]), float(loc["longitude"])
                    radius = int(min(bubi.MAX_RADIUS, max(10, float(loc.get("radius") or bubi.DEFAULT_RADIUS))))
                except (KeyError, TypeError, ValueError):
                    errors[CONF_LOCATION] = "dott_no_location"
                else:
                    try:
                        await client.free_vehicles()
                    except bubi.GbfsError as err:
                        _LOGGER.warning("%s's GBFS feed could not be read: %s", self.system.name, err)
                        errors["base"] = "dott_cannot_connect"
                    else:
                        title = name or f"{lat:.4f}, {lon:.4f}"
                        return self.async_create_entry(
                            title=f"{self.system.name} {title}",
                            data={
                                bubi.CONF_LATITUDE: lat,
                                bubi.CONF_LONGITUDE: lon,
                                bubi.CONF_RADIUS: radius,
                                **self._extra(),
                            },
                        )
            lat, lon = bubi.map_center(self.hass.config.latitude, self.hass.config.longitude)
            return self.async_show_form(
                step_id=step_id,
                data_schema=vol.Schema(
                    {
                        vol.Optional(CONF_NAME, description={"suggested_value": name or None}): TextSelector(),
                        vol.Required(
                            CONF_LOCATION,
                            default={"latitude": lat, "longitude": lon, "radius": bubi.DEFAULT_RADIUS},
                        ): LocationSelector(LocationSelectorConfig(radius=True, icon="mdi:scooter")),
                    }
                ),
                errors=errors,
            )


    class CustomGbfsSubentryFlow(BubiSubentryFlow):
        """Add a sensor of any other GBFS system, by the URL of its
        gbfs.json (a city's bike share, Lime, a scooter operator): a station
        (the MOL Bubi flow on that feed) when the feed has stations, else
        the free vehicles near a pin (the Dott flow). The URL and the name
        are kept in the subentry; the actions and the map card name such a
        system by its id (gbfs_...), never by its URL."""

        _name = ""

        def _extra(self) -> dict[str, Any]:
            return {bubi.CONF_GBFS_URL: self.system.discovery, bubi.CONF_SYSTEM_NAME: self.system.name}

        async def async_step_user(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            entry = self._get_entry()
            if (
                self.hass.data.get(DOMAIN, {}).get(bubi.CLIENTS) is None
                or entry.state is not config_entries.ConfigEntryState.LOADED
            ):
                return self.async_abort(reason="not_loaded")
            errors: dict[str, str] = {}
            url = ""
            if user_input is not None:
                self._name = " ".join(str(user_input.get(bubi.CONF_SYSTEM_NAME) or "").split())[:60]
                url = str(user_input.get(bubi.CONF_GBFS_URL) or "").strip()
                checked = bubi.check_url(url)
                if checked is None:
                    errors[bubi.CONF_GBFS_URL] = "gbfs_bad_url"
                else:
                    system = bubi.custom_system(checked, self._name)
                    client = bubi.probe_client(self.hass, system)
                    if client is None:
                        return self.async_abort(reason="not_loaded")
                    try:
                        if await client.known():
                            self.system = system
                            return await self.async_step_place()
                    except bubi.GbfsError:
                        # The vehicle feed is another URL, tried now.
                        pass
                    # A feed of free vehicles is one, also with none free
                    # right now (all reserved, a night): the sensor counts 0.
                    try:
                        await client.free_vehicles()
                    except bubi.GbfsError:
                        pass
                    else:
                        self.system = bubi.custom_system(checked, self._name, stations=False)
                        return await self.async_step_vehicles()
                    errors["base"] = "gbfs_cannot_connect"
            return self.async_show_form(
                step_id="user",
                data_schema=vol.Schema(
                    {
                        vol.Required(
                            bubi.CONF_GBFS_URL, description={"suggested_value": url or None}
                        ): TextSelector(TextSelectorConfig(type=TextSelectorType.URL)),
                        vol.Optional(
                            bubi.CONF_SYSTEM_NAME, description={"suggested_value": self._name or None}
                        ): TextSelector(),
                    }
                ),
                errors=errors,
            )

        async def async_step_place(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            return await self._pin(user_input, "place")

        async def async_step_vehicles(
            self, user_input: dict[str, Any] | None = None
        ) -> SubentryFlowResult:
            return await DottSubentryFlow._vehicles(self, user_input, "vehicles")  # type: ignore[arg-type]
