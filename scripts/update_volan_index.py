#!/usr/bin/env python3
"""Daily KTI Volán + municipal GTFS check for Hungarian transport on HA OS."""
from __future__ import annotations

import bisect
import fcntl
import filecmp
import gzip
import hashlib
import json
import os
import re
import shutil
import signal
import sys
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from email.utils import parsedate_to_datetime
from pathlib import Path

WEBHOOK_PATH = "/api/webhook/hungarian-transport-gtfs"
# Same variable as run_update.sh: another webhook URL (tests, a non-default port).
WEBHOOK_ENV = "HUNGARIAN_TRANSPORT_WEBHOOK"
# Same string as gtfs_compact.UA, kept here so notify() works when the
# sibling modules fail to import (a half-updated install).
UA = "Hungarian-transport/1.0 (Home Assistant; +https://github.com/bator/hungarian-transport)"
# Exit status after a failure this script already sent to the webhook.
# run_update.sh reports every other non-zero status itself; 1 is what Python
# exits with on an uncaught exception or a syntax error, so it is not this.
REPORTED = 3
# A feed that fails to download (every URL it has) is reported through the
# webhook once it has failed FAIL_REPORT_DAYS days in a row, then every
# FAIL_REPEAT_DAYS while it keeps failing; until then update.log has it. A
# publisher down for a day is not news, but a moved URL would otherwise only
# show when the old zip's calendar ends and the feed leaves the index.
FAIL_REPORT_DAYS = 3
FAIL_REPEAT_DAYS = 7
# state.json "failing" key of the MÁV source (MAV_GTFS_URL).
MAV_KEY = "mav"
# The same for a MÁV feed whose index fails its build or audit, and for a
# new Volán zip the Volán index does not take.
MAV_BUILD_KEY = "mav-build"
VOLAN_KEY = "volan"
# The "failing" error of a city feed whose new zip build_city_index rejected
# for its content (no trips, its calendar already ended, most of its trips
# are gone).
REJECTED_ERROR = "new zip rejected, see update.log"
# The same for a new zip that does not load: no fingerprint is kept for it,
# so it is downloaded and built again next run.
BROKEN_ERROR = "new zip does not load, see update.log"
# A zip rejected for its content is not downloaded again while the
# publisher serves it, for at most this many days after the build that
# rejected it ("checked"), and not past the last service day of the zip
# kept instead, or the day before a Volán zip put up early begins ("until"):
# then it is built again, and the guard may take it.
REJECT_RECHECK_DAYS = 7


# A keyed feed override (BAHART_GTFS_URL=...?apikey=..., a MÁV link whose
# parameter names nobody knows) can end up in an exception text. What goes to
# the log and the webhook loses:
# - every URL query, and any "?name=..." query without a scheme (/f.zip?k=...);
# - the user:password part of a URL;
# - an Authorization scheme's credentials (Bearer ..., Basic ...);
# - the value of a name whose last _/- segment is a secret word (key, token,
#   secret, password ...: apikey, client_secret, refresh_token, x-api-key),
#   with = or :, spaces and quotes around it (apikey = x, "access_token": "x").
# A scheme is at most 32 characters, and need not start a word: an unbounded
# one after \b backtracked over every run of scheme characters from every
# start (50 ms per pattern on "a." * 2048), and one longer than 32 is still
# found, from its last 32 characters.
#
# Every pattern looks at the same text and finds a part that goes (its group,
# or what follows it: a query, a secret's value): a round of redact()
# replaces the union of what they found, and spans that overlap or touch
# become one "…". Run one after another, as they once were, an earlier
# pattern swallowed the context a later one needs: a URL query ends at
# whitespace, so "?client_secret: S" lost "client_secret:" to the query and
# the secret-name pattern no longer saw a name before "S" ("?Bearer S" the
# same).
#
# No pattern scans to the end of a value or a query itself: from every start
# that is the rest of the text again ("key=" * 1100, where each value holds
# all the names after it, or "x://" * 1100, a URL at every scheme that ends at
# no "?"), quadratic. _redact_once() finds where they end with _stop_finder(),
# which searches each stretch of the text once.
_SCHEME = re.compile(r"(?i)[a-z][a-z0-9+.-]{0,31}://")
# A URL query: a "?" after a scheme, in the same run of characters a URL may
# hold, up to whitespace, a "#" or a quote (_QUERY_STOP). The run starts after
# such a character or at the start of the text (the lookbehind), so no run is
# scanned from every character in it.
_QUERY_RUN = re.compile(r"(?<![^\s?#'\"<>])([^\s?#'\"<>]*)\?")
_QUERY_STOP = re.compile(r"[\s#'\"<>]")
_BARE_QUERY = re.compile(r"\?((?=[A-Za-z0-9_.%-]+=)[^\s#'\"<>]*)")
# The userinfo runs to the last "@" before the path, as urllib.parse takes it
# (netloc.rpartition("@")): a password with an "@" in it (u:p@ss@host) goes
# as a whole, not up to its first "@".
_URL_USERINFO = re.compile(r"(?i)[a-z][a-z0-9+.-]{0,31}://([^\s/'\"<>]+)@")
_AUTH_SCHEME = re.compile(r"(?i)\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)")
_SECRET_WORD = r"(?:api[_-]?key|apikey|key|token|secret|password|passwd|pwd|sig|signature|credentials?|authorization)"
# The match starts at the secret word itself: the _ or - before it is the
# non-alphanumeric character that opens a match, and the earlier segments
# of the name (client_ in client_secret, x- in x-api-key) stay in the text.
# Matching them too, as (?:[a-z0-9]+[_-])* did, changed no output but
# backtracked over every segment from every start: quadratic, 1.3 s on
# "a_" * 2048. Its group is empty, at the start of the value; the value runs
# up to _VALUE_STOP.
_SECRET_PARAM = re.compile(
    r"(?i)(?:^|[^a-z0-9])" + _SECRET_WORD + r"[\"']?\s*[:=]\s*[\"']?"
    # an Authorization scheme word stays (its credentials go with _AUTH_SCHEME)
    r"(?!(?:Bearer|Basic)\s)()(?=[^\s&'\"<>,;])"
)
_VALUE_STOP = re.compile(r"[\s&'\"<>,;]")
# Redaction runs on this much of a text at most: a webhook or log line has
# no use for more, and it bounds the time the patterns above take.
REDACT_MAX = 4096
REDACT_ROUNDS = 4


def _stop_finder(text: str, stop: re.Pattern[str]):
    """A function of a position: where the first match of stop at or after it
    starts in text (len(text) if none). For positions that only grow it
    searches each part of the text once: the stretch from the last position
    asked to the stop found has no stop in it."""
    found = [-1, -1]

    def end(pos: int) -> int:
        if not found[0] <= pos <= found[1]:
            m = stop.search(text, pos)
            found[:] = pos, (m.start() if m else len(text))
        return found[1]

    return end


def _redact_once(text: str) -> str:
    """text with every span the patterns above found in it replaced by "…"."""
    userinfo = [m.span(1) for m in _URL_USERINFO.finditer(text)]
    spans = userinfo + [m.span(1) for m in _BARE_QUERY.finditer(text)]
    query_end = _stop_finder(text, _QUERY_STOP)
    for m in _QUERY_RUN.finditer(text):
        if _SCHEME.search(text, m.start(1), m.end(1)):
            spans.append((m.end(), query_end(m.end())))
    # These two may find a name inside the value of a match of their own
    # ("key ="token = S": the value of key is token, and token's is S), so
    # their search goes on from the character before that value, not after it
    # (the patterns in turn hid this: "Basic key" had gone to the Bearer/Basic
    # one before the secret-name one ran).
    pos = 0
    while m := _AUTH_SCHEME.search(text, pos):
        spans.append(m.span(1))
        pos = max(m.start(1) - 1, m.start() + 1)
    value_end = _stop_finder(text, _VALUE_STOP)
    starts = [start for start, _ in userinfo]
    pos = 0
    while m := _SECRET_PARAM.search(text, pos):
        start = m.start(1)
        end = value_end(start)
        # A name in a URL's user:password part ("https://apikey:S@host/f")
        # has a value that ends where the userinfo does, at its last "@": the
        # host and the path after it are no part of the value, and the
        # userinfo goes as a whole, an "@" in the password included.
        i = bisect.bisect_right(starts, start) - 1
        if i >= 0 and start < userinfo[i][1]:
            end = min(end, userinfo[i][1])
        spans.append((start, end))
        pos = max(start - 1, m.start() + 1)
    spans.sort()
    merged: list[list[int]] = []
    for start, end in spans:
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    out, done = [], 0
    for start, end in merged:
        out += (text[done:start], "…")
        done = end
    out.append(text[done:])
    return "".join(out)


def redact(text: str) -> str:
    """text without URL queries, URL credentials, auth credentials and the values of
    secret-named parameters (see above), cut to REDACT_MAX characters."""
    if len(text) > REDACT_MAX:
        text = text[:REDACT_MAX] + " …"
    # A removed span can join what was around it into a new match: a userinfo
    # holding a "#" (http://a#u:pw@h/f?;k=S) kept the query from its URL.
    # Another round finds those; a round only ever takes more away.
    for _ in range(REDACT_ROUNDS):
        before, text = text, _redact_once(text)
        if text == before:
            break
    return text


def print_redacted_exc() -> None:
    """traceback.print_exc() through redact(), line by line (the last lines matter most)."""
    for line in traceback.format_exc().rstrip("\n").splitlines():
        print(redact(line), file=sys.stderr)


def notify(message: str, title: str = "Hungarian transport GTFS") -> None:
    payload = json.dumps({"title": title, "message": redact(message)}).encode("utf-8")
    webhook = (os.environ.get(WEBHOOK_ENV) or "").strip() or "http://127.0.0.1:8123" + WEBHOOK_PATH
    urls: list[tuple[str, dict]] = [
        (webhook, {"Content-Type": "application/json", "User-Agent": UA}),
    ]
    token = os.environ.get("SUPERVISOR_TOKEN")
    if token:
        urls.append(
            (
                "http://supervisor/core" + WEBHOOK_PATH,
                {
                    "Content-Type": "application/json",
                    "User-Agent": UA,
                    "Authorization": f"Bearer {token}",
                },
            )
        )
    for url, headers in urls:
        try:
            req = urllib.request.Request(url, data=payload, method="POST", headers=headers)
            with urllib.request.urlopen(req, timeout=10) as resp:
                resp.read()
            return
        except Exception:
            continue


sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from build_city_index import CITY_FEEDS, build_city_index, ymd  # noqa: E402
    from build_mav_index import build_mav_index, resolve_mav_feed  # noqa: E402
    from build_volan_index import FALLBACK_URL as VOLAN_FALLBACK_URL  # noqa: E402
    from build_volan_index import GTFS_URL, build_index, volan_urls  # noqa: E402
    from gtfs_compact import (  # noqa: E402
        INDEX_SCHEMA,
        IndexGuardError,
        _urlopen,
        assert_public_http_url,
        download_feed,
        download_zip,
        feed_error,
        feed_urls,
        index_shapes,
        load_env_files,
        prune_shapes,
    )
except Exception as err:  # a sibling is missing, half-copied or broken: say so, do not die quietly
    try:
        # The webhook may be set in .env; gtfs_compact itself may be the
        # sibling that broke.
        from gtfs_compact import load_env_files  # noqa: E402

        load_env_files()
    except Exception:
        pass
    # A SyntaxError or NameError in a half-copied script is not an ImportError.
    notify(f"Volán GTFS frissítés el sem indult: {type(err).__name__}: {err}")
    if __name__ != "__main__":
        raise
    print_redacted_exc()
    sys.exit(REPORTED)

HA_BASE = Path("/config/hungarian-transport")
# The integration serves /hungarian-transport/ from its own www folder, and the
# card loads the indexes next to itself. The community folder is only used by
# the old HACS Dashboard install and the manual /local install.
INTEGRATION_WWW = Path("/config/custom_components/hungarian_transport/www")
LEGACY_WWW = Path("/config/www/community/hungarian-transport")


def default_www() -> Path:
    override = (os.environ.get("HUNGARIAN_TRANSPORT_WWW") or "").strip()
    if override:
        return Path(override)
    # Never create the integration folder: without a manifest HA would see a
    # broken custom component.
    if INTEGRATION_WWW.is_dir():
        return INTEGRATION_WWW
    return LEGACY_WWW


# HUNGARIAN_TRANSPORT_WWW and HUNGARIAN_TRANSPORT_WEBHOOK may come from
# /config/hungarian-transport/.env: a shell_command has no other place for them.
load_env_files()
HA_WWW = default_www()

INDEX_FILES = ("volan-index.json.gz", "city-index.json.gz", "mav-index.json.gz")
MAV_INDEX = "mav-index.json.gz"


def _atomic_copy(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".tmp")
    tmp.write_bytes(src.read_bytes())
    tmp.replace(dest)


def _copy_shapes(index: Path, src_dir: Path, dest_dir: Path) -> None:
    """Copy the shapes folder an index points at, if the target lacks it."""
    name = index_shapes(index)
    if not name or (dest_dir / name).is_dir() or not (src_dir / name).is_dir():
        return
    tmp = dest_dir / f"{name}.copy"
    shutil.rmtree(tmp, ignore_errors=True)
    shutil.copytree(src_dir / name, tmp)
    os.replace(tmp, dest_dir / name)


def persist_index(www_path: Path, base: Path) -> None:
    """Keep a durable copy (index and its shapes folder) outside the folder
    HACS overwrites on update."""
    if not www_path.is_file() or not base.is_dir():
        return
    dest = base / www_path.name
    try:
        if dest.resolve() == www_path.resolve():
            return
        _copy_shapes(www_path, www_path.parent, base)
        _atomic_copy(www_path, dest)
        # Nobody is served from the durable copy: no grace for its old shapes.
        prune_shapes(dest, index_shapes(dest), grace_s=0)
    except OSError as err:
        print(f"warn persist {www_path.name}: {type(err).__name__}", file=sys.stderr)


def index_schema(path: Path) -> int | None:
    """Schema version from the head of a gzipped index (`{"v":N,...}`)."""
    try:
        with gzip.open(path, "rb") as fh:
            head = fh.read(64)
    except (OSError, EOFError):
        return None
    m = re.match(rb'\{"v":(\d+)', head)
    return int(m.group(1)) if m else None


CARD_BUNDLE = "hungarian-transport.js"


def card_schema(www: Path) -> int | None:
    """The index schema the installed card reads, from the served bundle
    (esbuild keeps the constant's name); None when there is no bundle or the
    constant is not found."""
    try:
        m = re.search(rb"INDEX_SCHEMA = (\d+)", (www / CARD_BUNDLE).read_bytes())
    except OSError:
        return None
    return int(m.group(1)) if m else None


def schema_conflict(out: Path) -> str:
    """Why these scripts must not write out, or "": the index in place has a
    newer schema than they build (a release shipped it, and the copies in
    /config/hungarian-transport are older), or the installed card reads an
    older schema than they build (scripts copied from main, not from the
    installed release). Either way a rebuild would hand the card an index
    format it does not read; restore_hacs_indexes keeps the shipped one for
    the same reason."""
    shipped = index_schema(out) if out.is_file() else None
    if shipped is not None and shipped > INDEX_SCHEMA:
        return (
            f"{out.name} has index schema {shipped}, these scripts build {INDEX_SCHEMA}:"
            " not rebuilt, copy the new scripts to /config/hungarian-transport"
        )
    card = card_schema(out.parent)
    if card is not None and card < INDEX_SCHEMA:
        return (
            f"these scripts build index schema {INDEX_SCHEMA}, the installed card reads {card}:"
            f" {out.name} not rebuilt, copy the scripts of the installed release"
        )
    return ""


def _served_index():
    """The integration's served_index (what an index file is, which one
    wins), imported by path as build_mav_index imports mav_index. ImportError
    when the installed integration is older than these scripts."""
    pkg = Path(__file__).resolve().parent.parent / "custom_components" / "hungarian_transport"
    if str(pkg) not in sys.path:
        sys.path.insert(0, str(pkg))
    import served_index  # noqa: PLC0415

    return served_index


def served_mav_wins(durable: Path, served: Path) -> bool:
    """Whether the served MÁV index beats the durable copy.

    The integration also builds the served one, from an uploaded or copied
    feed, without touching the durable copy. Of two indexes of the same feed
    the integration's same-feed rule decides (served_index.replaces): a
    pfaedle-fitted one beats a stop-sequence one whatever their sizes, and
    of one kind the durable copy wins only when clearly larger. Of two
    different feeds, or when a feed version is unknown, the later build wins
    (served_index.built_at, not when HACS unpacked the served one). An
    integration older than these scripts keeps the served index.
    """
    try:
        si = _served_index()
    except ImportError as err:
        print(f"warn mav restore: {type(err).__name__}, the served index stays", file=sys.stderr)
        return True
    feed = si.read_feed(durable)
    if feed and feed == si.read_feed(served):
        rank = si.read_rank(durable)
        return rank is None or not si.replaces(rank, served)
    return si.built_at(served) > si.built_at(durable)


def _feed_versions(feed: str | None) -> dict[str, str]:
    """Operator -> its feed_version, from a Volán or city index's "feed"
    ("volan:01716.20261102", operators joined by ";")."""
    versions: dict[str, str] = {}
    for item in (feed or "").split(";"):
        op, sep, version = item.partition(":")
        if sep and op:
            versions[op] = version
    return versions


def served_feeds_newer(durable: Path, served: Path) -> bool:
    """Whether the served Volán or city index was built from newer feeds
    than the durable copy (a release shipped feeds this machine has not
    fetched yet): every operator of the durable copy is in the served one,
    (but the retired ones, served_index.RETIRED_CITY_OPERATORS), and of
    those whose feed_version names a date on both sides none is
    older there and at least one is later. An operator whose feed names no
    date (the city index has a dozen: "miskolc:1.3", "budaors:25") cannot
    be ordered, so it must be the very same feed_version on both sides;
    one that changed, or is dated on one side only, keeps the durable copy,
    as does an integration older than these scripts."""
    try:
        si = _served_index()
    except ImportError:
        return False
    old, new = _feed_versions(si.read_feed(durable)), _feed_versions(si.read_feed(served))
    if not old:
        return False
    later = False
    retired = getattr(si, "RETIRED_CITY_OPERATORS", frozenset())
    for op, version in old.items():
        other = new.get(op)
        if other is None:
            # A retired operator (Székesfehérvár's menetbrand feed) is meant
            # to be gone, not a reason to keep the durable copy.
            if op in retired:
                continue
            return False
        day, other_day = si.feed_date(version), si.feed_date(other)
        if day is None or other_day is None:
            if other != version:
                return False
            continue
        if other_day < day:
            return False
        later |= other_day > day
    return later


def restore_hacs_indexes(base: Path, www: Path) -> list[str]:
    """Put the durable indexes back after HACS replaced the served folder.

    Each index brings the shapes folder it points at.
    The durable copy is the last index built here, and state.json describes
    exactly that feed; if the feed has moved since, this same run rebuilds.
    So the durable copy wins over whatever a release shipped, unless it was
    built with an older index schema than the shipped one (stale scripts in
    /config/hungarian-transport) or from older feeds (served_feeds_newer: a
    release that shipped feeds this machine has not fetched yet). For
    mav-index see served_mav_wins(); a served index that wins becomes the
    durable copy, so the next HACS update restores it and not an older feed.
    """
    restored: list[str] = []
    if not base.is_dir():
        return restored
    www.mkdir(parents=True, exist_ok=True)
    for name in INDEX_FILES:
        src = base / name
        dest = www / name
        if not src.is_file():
            continue
        if dest.is_file():
            try:
                if filecmp.cmp(src, dest, shallow=False):
                    continue
                if name == MAV_INDEX and served_mav_wins(src, dest):
                    persist_index(dest, base)
                    continue
                if name != MAV_INDEX and served_feeds_newer(src, dest):
                    print(f"keep shipped {name}: its feeds are newer than the durable copy's")
                    persist_index(dest, base)
                    continue
            except OSError:
                pass
            local_v, shipped_v = index_schema(src), index_schema(dest)
            if local_v is not None and shipped_v is not None and local_v < shipped_v:
                print(
                    f"warn keep shipped {name}: local schema {local_v} < {shipped_v};"
                    " copy the new scripts to /config/hungarian-transport",
                    file=sys.stderr,
                )
                continue
            card = card_schema(www)
            if local_v is not None and card is not None and local_v > card:
                print(
                    f"warn keep shipped {name}: local schema {local_v} > the card's {card};"
                    " copy the scripts of the installed release",
                    file=sys.stderr,
                )
                continue
        try:
            _copy_shapes(src, base, www)
            _atomic_copy(src, dest)
            restored.append(name)
        except OSError as err:
            print(f"warn restore {name}: {type(err).__name__}", file=sys.stderr)
    for name in INDEX_FILES:
        if (www / name).is_file():
            prune_shapes(www / name, index_shapes(www / name))
    return restored


def paths() -> tuple[Path, Path, Path, Path]:
    if HA_BASE.is_dir() or Path("/config").is_dir():
        HA_BASE.mkdir(parents=True, exist_ok=True)
        HA_WWW.mkdir(parents=True, exist_ok=True)
        return (
            HA_BASE,
            HA_WWW / "volan-index.json.gz",
            HA_WWW / "city-index.json.gz",
            HA_WWW / "mav-index.json.gz",
        )
    here = Path(__file__).resolve().parent.parent
    return (
        here,
        here / "volan-index.json.gz",
        here / "city-index.json.gz",
        here / "mav-index.json.gz",
    )


def mav_source_newer(src: Path, out: Path) -> bool:
    """Whether the MÁV feed is newer than the served index's build.

    A served index of the feed's own feed_version stays by the integration's
    same-feed rule (served_index.replaces): a build of the feed, not made
    yet, never replaces a pfaedle-fitted one (the daily index, a release's)
    nor another of its feed. Only a pfaedle directory, whose build follows
    the rails, may replace a stop-sequence index of its feed. Otherwise by
    the index's build time (served_index.built_at), not its st_mtime: a HACS
    unpack and restore_hacs_indexes() set that to "now", which would make a
    feed whose build failed look built and never be built again. Compared
    in whole seconds, the gzip header's resolution. An integration older
    than these scripts builds nothing here; its own startup build covers
    the feed.
    """
    if not out.exists():
        return True
    try:
        si = _served_index()
    except ImportError as err:
        print(f"warn mav same-feed check: {type(err).__name__}, not built", file=sys.stderr)
        return False
    try:
        import gtfs_feed  # noqa: PLC0415 - next to served_index, as build_mav_index imports mav_index
        import mav_index  # noqa: PLC0415

        with gtfs_feed.Feed(src) as feed:
            version = gtfs_feed.feed_version(feed)
        if version and si.read_feed(out) == version:
            build = mav_index.IndexRank(fitted=True if src.is_dir() else None, size=None)
            if not si.replaces(build, out):
                return False
    except Exception as err:  # an unreadable feed
        print(f"warn mav same-feed check: {type(err).__name__}", file=sys.stderr)
    try:
        if src.is_dir():
            times = [p.stat().st_mtime for p in src.iterdir() if p.is_file()]
            newest = max(times) if times else 0
        else:
            newest = src.stat().st_mtime
        return int(newest) > int(si.built_at(out))
    except OSError:
        return True


# state.json entries that are objects; one that is not (a hand edit, a
# truncated write) reads as empty rather than stopping every run.
STATE_OBJECTS = ("volan", "cities", "failing", "schema_reported")


def load_state(path: Path) -> dict:
    """state.json, or {} when it is missing or unreadable (not JSON, not
    UTF-8, not an object). Its object entries, and each city's entry, are
    objects: anything else there reads as {}."""
    if not path.exists():
        return {}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):  # UnicodeDecodeError and JSONDecodeError are ValueErrors
        return {}
    if not isinstance(state, dict):
        return {}
    for key in STATE_OBJECTS:
        if key in state and not isinstance(state[key], dict):
            state[key] = {}
    if "cities" in state:
        state["cities"] = {k: v if isinstance(v, dict) else {} for k, v in state["cities"].items()}
    return state


def save_state(path: Path, state: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def sweep_temps(*dirs: Path) -> None:
    for folder in dirs:
        if not folder.is_dir():
            continue
        for p in list(folder.glob("gtfs_*.zip")) + list(folder.glob("*.tmp")):
            try:
                p.unlink()
            except OSError:
                pass


def headers_of(resp) -> dict:
    get = resp.headers.get
    last_modified = (get("Last-Modified") or "").strip()
    date = (get("Date") or "").strip()
    if last_modified and date:
        try:
            lm = parsedate_to_datetime(last_modified)
            dt = parsedate_to_datetime(date)
            if abs((lm - dt).total_seconds()) < 5:
                last_modified = ""
        except (TypeError, ValueError):
            pass
    return {
        "etag": (get("ETag") or "").strip(),
        "last_modified": last_modified,
        # 0 is a HEAD without a body, not the zip's size: no fingerprint.
        "content_length": _content_length(get("Content-Length")),
    }


def _content_length(value: str | None) -> str:
    cl = (value or "").strip()
    return cl if cl.isdigit() and int(cl) > 0 else ""


def merge_meta(head: dict, downloaded: dict | None, size: int | None) -> dict:
    """Keep the HEAD fingerprint; fill gaps from the GET/file, never blank them out."""
    out = dict(head or {})
    for k, v in (downloaded or {}).items():
        if v and not out.get(k):
            out[k] = v
    if size:
        out["size"] = size
        if not out.get("content_length"):
            out["content_length"] = str(size)
    return out


def request(method: str, url: str, *, allow_insecure: bool = False):
    """HEAD/GET with the same public-host and redirect guards as a download:
    a feed URL (a keyed override from .env included) must not reach the
    supervisor or the LAN.

    An http:// URL is asked over https, as download_feed fetches it: a keyed
    override (BAHART_GTFS_URL with its apikey) never goes out in the clear.
    Only a feed entry marked "insecure" is asked over plain http, and only
    such a feed may be redirected to http."""
    parsed = urllib.parse.urlparse((url or "").strip())
    if parsed.scheme == "http" and not allow_insecure:
        url = parsed._replace(scheme="https").geturl()
    assert_public_http_url(url)
    hdrs = {"User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "identity"}
    req = urllib.request.Request(url, method=method, headers=hdrs)
    return _urlopen(req, timeout=60, allow_insecure=allow_insecure)


def remote_meta(url: str, *, allow_insecure: bool = False, unreachable_ok: bool = True) -> dict:
    """The HEAD fingerprint; {} (unknown) for a server without HEAD (403,
    405, 501), or, unless unreachable_ok is False, one that did not answer
    (timeout, refused): the caller then downloads. With unreachable_ok=False
    that raises instead, so a caller with another URL asks that one."""
    try:
        with request("HEAD", url, allow_insecure=allow_insecure) as resp:
            if 200 <= resp.status < 300:
                return headers_of(resp)
    except urllib.error.HTTPError as err:
        if err.code not in (403, 405, 501):
            raise
    except OSError:
        if not unreachable_ok:
            raise
    # Do not GET a 100 MB body just to read headers. Treat as unknown.
    return {}


# A HEAD whose only fingerprint is the size (no ETag; a Last-Modified that is
# just the response time is dropped, see headers_of) misses a same-size
# timetable change. Such a match holds this many days after the zip was last
# downloaded ("fetched" in state.json); then it is downloaded again and its
# sha256 decides whether it is new.
WEAK_MATCH_DAYS = 7


def same_remote(state: dict, meta: dict) -> bool:
    if not state or not meta:
        return False
    if meta.get("etag") and state.get("etag"):
        return meta["etag"] == state["etag"]
    strong = False
    if meta.get("last_modified") and state.get("last_modified"):
        if meta["last_modified"] != state["last_modified"]:
            return False
        strong = True
    if meta.get("content_length") and state.get("content_length"):
        if str(meta["content_length"]) != str(state["content_length"]):
            return False
        if not strong:
            fetched = _day(state.get("fetched"))
            return fetched is not None and 0 <= (_today() - fetched).days < WEAK_MATCH_DAYS
    return strong


def file_sha256(path: Path) -> str:
    """Content hash of a downloaded zip: a server whose HEAD gives no usable
    fingerprint (403/405, a timeout, no ETag, length or Last-Modified) sends
    the same bytes again, and that is no new timetable."""
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def source_fingerprint(path: Path) -> str:
    """What a MÁV source is: a zip's sha256, or for a pfaedle directory a
    hash of its files' names, sizes and modification times."""
    if path.is_dir():
        digest = hashlib.sha256()
        for p in sorted(path.iterdir()):
            if p.is_file():
                st = p.stat()
                digest.update(f"{p.name}\0{st.st_size}\0{st.st_mtime_ns}\n".encode())
        return "dir:" + digest.hexdigest()
    return file_sha256(path)


def _today() -> date:
    return date.today()


def _day(text: object) -> date | None:
    try:
        return date.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None


def rejection_holds(bad: dict, today: date) -> bool:
    """Whether the rejected fingerprint bad (state.json cities.<id>.rejected)
    still spares its zip a download and a build: only a rejection for the
    zip's content ("why") does, see REJECT_RECHECK_DAYS. An entry without
    a reason (scripts before it was kept) may be a download cut short."""
    if not bad.get("why"):
        return False
    checked = _day(bad.get("checked"))
    if checked is None or not 0 <= (today - checked).days < REJECT_RECHECK_DAYS:
        return False
    until = _day(bad.get("until"))
    return until is None or today <= until


def error_name(err: BaseException | None) -> str:
    """What failed, without the URL (a keyed override carries its key)."""
    if err is None:
        return "no URL"
    if isinstance(err, urllib.error.HTTPError):
        return f"HTTP {err.code}"
    return type(err).__name__


def note_failure(failing: dict, key: str, error: str, today: date) -> dict | None:
    """Count one more failed run of a feed in failing (state.json); the
    entry when a report is due (see FAIL_REPORT_DAYS), else None."""
    entry = failing.get(key)
    if not isinstance(entry, dict) or _day(entry.get("since")) is None:
        entry = failing[key] = {"since": today.isoformat(), "runs": 0}
    try:
        runs = int(entry.get("runs") or 0)
    except (TypeError, ValueError):
        runs = 0
    entry["runs"] = runs + 1
    entry["error"] = error
    since = _day(entry["since"]) or today
    reported = _day(entry.get("reported"))
    if (today - since).days + 1 < FAIL_REPORT_DAYS:
        return None
    if reported is not None and (today - reported).days < FAIL_REPEAT_DAYS:
        return None
    entry["reported"] = today.isoformat()
    return entry


def failure_report(due: dict[str, dict], today: date) -> str:
    parts = []
    for key, entry in sorted(due.items()):
        since = _day(entry.get("since")) or today
        parts.append(
            f"{key} since {since.isoformat()} ({(today - since).days + 1} days,"
            f" {entry.get('runs')} runs, last {entry.get('error')})"
        )
    return "download failing: " + "; ".join(parts)


def acquire_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fh = path.open("a")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fh.close()
        return None
    return fh


def report(title: str, msg: str) -> None:
    """A failure, to update.log and to the webhook. The raw exception text in
    msg may hold a keyed URL: both get it redacted."""
    msg = redact(msg)
    print(msg, file=sys.stderr)
    notify(f"{title}: {msg}")


def main() -> int:
    """Run the update; any failure reaches the webhook, not only the log.

    run_update.sh detaches this script, so a traceback in update.log is all a
    silent failure would leave. Exit REPORTED (3) means "reported through
    the webhook"; the shell wrapper reports every other failure (killed, not
    started, a crash this function did not catch)."""
    try:
        return _main()
    except SystemExit:
        raise
    except Exception as err:
        report("Volán GTFS frissítés sikertelen", f"error {type(err).__name__}: {err}")
        return REPORTED


def _main() -> int:
    # The folders whose temp files this run owns, swept on SIGTERM. Filled
    # once the lock is held: before that, they belong to the run holding it.
    owned: list[Path] = []

    def on_signal(signum, _frame):
        # SIGTERM from `timeout`, a Home Assistant restart or shell_command's
        # process-group kill: the run did not finish, say so.
        sweep_temps(*owned)
        try:
            name = signal.Signals(signum).name
        except ValueError:
            name = str(signum)
        notify(f"Volán GTFS frissítés megszakítva ({name}): az indexek nem frissültek, lásd update.log")
        sys.exit(REPORTED)

    # First thing: a kill during the lock, the sweep or the HACS restore is
    # reported as well.
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    base, volan_out, city_out, mav_out = paths()
    lock = acquire_lock(base / "update.lock")
    if lock is None:
        print("another update is running")
        return 0
    owned.extend((base, volan_out.parent))
    sweep_temps(*owned)
    restored = restore_hacs_indexes(base, volan_out.parent)

    state_path = base / "state.json"
    zip_path = base / "volanbusz_gtfs.zip"
    # A new Volán zip waits here until its index built (sweep_temps takes it
    # if the run dies): the city index takes its Volán local lines from
    # zip_path, so a zip that fails build_index must not replace it.
    new_zip = base / (zip_path.name + ".tmp")
    state = load_state(state_path)
    volan_state = state.get("volan") or {
        k: state.get(k)
        for k in ("etag", "last_modified", "content_length", "feed_version")
        if state.get(k)
    }
    city_state = state.get("cities") or {}
    # The MÁV feed whose index failed its build or audit: {sha256, why, checked}.
    mav_bad = state.get("mav_rejected") if isinstance(state.get("mav_rejected"), dict) else {}
    # Fingerprints of city zips downloaded this run. They go into state.json
    # only once a city index was built from them; otherwise (failed build,
    # SIGTERM) the next run downloads and rebuilds again.
    city_pending: dict[str, dict] = {}
    # Their zips, next to the ones in use (feed id -> path), until then.
    city_staged: dict[str, Path] = {}
    city_retry = bool(state.get("city_retry"))
    # Feeds failing to download, run after run: {id: {since, runs, error, reported}}.
    feed_ids = {feed["id"] for feed in CITY_FEEDS}
    failing = {
        k: v
        for k, v in (state.get("failing") or {}).items()
        if (k in feed_ids or k in (MAV_KEY, MAV_BUILD_KEY, VOLAN_KEY)) and isinstance(v, dict)
    }
    # Schema conflicts (see schema_conflict) already sent to the webhook:
    # index name -> message. Reported once, not every day; one that cleared
    # is forgotten, so it is reported again should it come back.
    schema_reported = {
        k: v
        for k, v in (state.get("schema_reported") or {}).items()
        if isinstance(v, str) and k in (volan_out.name, city_out.name)
    }
    for out in (volan_out, city_out):
        if out.name in schema_reported and not schema_conflict(out):
            schema_reported.pop(out.name)

    def skip_rebuild(title: str, out: Path, msg: str) -> int:
        if schema_reported.get(out.name) == msg:
            print(f"warn {msg} (reported before)", file=sys.stderr)
            return 0
        schema_reported[out.name] = msg
        report(title, msg)
        return REPORTED

    today = _today()

    def report_due(due: dict[str, dict]) -> None:
        # Not a failed run: the index keeps the last zip of each, and the
        # rest of the run goes on.
        if due:
            report(
                "Helyi GTFS frissítés sikertelen",
                failure_report(due, today) + "; the index keeps the last zip until its calendar ends,"
                " check the feed URL",
            )

    changed: list[str] = []
    exit_code = 0
    if restored:
        changed.append("restored " + ", ".join(restored))

    try:
        # A Volán failure is reported and the run goes on: the city feeds and
        # the local MÁV index do not depend on it.
        volan_built = False
        # The first URL whose HEAD answers is the one checked; a download
        # that fails there tries the others (the same zip, see
        # build_volan_index). A primary that times out or refuses the
        # connection does not answer: its {} would never match the state, and
        # the fallback's zip would be downloaded again every day it is down.
        urls = volan_urls(GTFS_URL, VOLAN_FALLBACK_URL)
        volan_url = ""
        volan_meta: dict | None = None
        head_errors: list[str] = []
        for url in urls:
            try:
                volan_meta = remote_meta(url, unreachable_ok=False)
            except Exception as err:
                head_errors.append(f"{url}: {err}")
                print(redact(f"warn HEAD {url}: {error_name(err)}"), file=sys.stderr)
                continue
            volan_url = url
            break
        if volan_meta is None:
            report("Volán GTFS frissítés sikertelen", "error HEAD " + "; ".join(head_errors))
            exit_code = REPORTED

        # The fingerprint of a new zip build_index rejected (see below): the
        # same zip is neither downloaded nor rejected again while
        # rejection_holds(), as for a city feed.
        volan_bad = volan_state.get("rejected") if isinstance(volan_state.get("rejected"), dict) else {}
        if volan_bad and not rejection_holds(volan_bad, today):
            print(f"volan: the zip rejected before ({volan_bad.get('why') or 'no reason kept'}) is checked again")
            volan_bad = {}
            volan_state = {k: v for k, v in volan_state.items() if k != "rejected"}
        # Whether a new Volán zip failed its build this run: REJECTED_ERROR or
        # BROKEN_ERROR, counted by note_failure below.
        volan_failed = ""
        volan_current = (
            volan_meta is not None and same_remote(volan_state, volan_meta) and volan_out.exists() and zip_path.exists()
        )
        if volan_meta is not None and not volan_current and (volan_conflict := schema_conflict(volan_out)):
            # A rebuild would follow, but these scripts must not write this
            # index. Checked before the download: the same 100 MB every day
            # for an index that cannot be written helps nobody.
            exit_code = skip_rebuild("Volán GTFS frissítés kihagyva", volan_out, volan_conflict) or exit_code
        elif (
            volan_meta is not None and not volan_current
            and same_remote(volan_bad, volan_meta) and volan_out.exists() and zip_path.exists()
        ):
            volan_failed = REJECTED_ERROR
            print("unchanged volan (the rejected zip, previous kept)")
        elif volan_meta is not None and not volan_current:
            try:
                downloaded = None
                last_err: Exception | None = None
                for url in [volan_url] + [u for u in urls if u != volan_url]:
                    meta = volan_meta
                    if url != volan_url:
                        # Not the zip the first HEAD describes: this URL's
                        # own fingerprint is recorded ({} when it has none,
                        # and the next run checks again).
                        try:
                            meta = remote_meta(url)
                        except Exception:
                            meta = {}
                    try:
                        downloaded = download_zip(url, new_zip)
                    except Exception as err:
                        last_err = err
                        print(redact(f"warn Volán download {url}: {error_name(err)}"), file=sys.stderr)
                        continue
                    volan_meta = meta
                    break
                if downloaded is None:
                    raise last_err or RuntimeError("no Volán GTFS URL")
            except Exception as err:
                new_zip.unlink(missing_ok=True)
                report("Volán GTFS frissítés sikertelen", f"error volan download: {err}")
                exit_code = REPORTED
            else:
                digest = file_sha256(new_zip)
                size = new_zip.stat().st_size
                info = None
                if digest and digest == volan_bad.get("sha256") and volan_out.exists() and zip_path.exists():
                    # The zip rejected before, byte for byte.
                    new_zip.unlink()
                    volan_bad = merge_meta(volan_meta, volan_bad, size)
                    volan_bad["fetched"] = today.isoformat()
                    volan_state = {**volan_state, "rejected": volan_bad}
                    volan_failed = REJECTED_ERROR
                    print("unchanged volan (the rejected zip, previous kept)")
                else:
                    try:
                        if digest != volan_state.get("sha256") or not volan_out.exists():
                            info = build_index(new_zip, volan_out)
                    except IndexGuardError as err:
                        # Rejected for its content: kept apart from the zip in
                        # use, with the reason, so the same zip is neither
                        # downloaded nor rejected every day.
                        new_zip.unlink(missing_ok=True)
                        print(redact(f"error volan rebuild: {err}"), file=sys.stderr)
                        volan_state = {**volan_state, "rejected": {
                            **merge_meta(volan_meta, downloaded, size),
                            "fetched": today.isoformat(),
                            "sha256": digest,
                            "why": redact(str(err))[:200],
                            # A timetable put up early is taken on its first day.
                            "until": ymd(err.until) if err.until else "",
                            "checked": today.isoformat(),
                        }}
                        volan_failed = REJECTED_ERROR
                    except Exception as err:
                        # Does not load: no fingerprint, downloaded and built
                        # again next run.
                        new_zip.unlink(missing_ok=True)
                        print(redact(f"error volan rebuild: {type(err).__name__}: {err}"), file=sys.stderr)
                        volan_failed = BROKEN_ERROR
                    else:
                        new_zip.replace(zip_path)
                        failing.pop(VOLAN_KEY, None)
                        if info is None:
                            # The zip the index was built from, byte for byte.
                            volan_state = merge_meta(volan_meta, volan_state, size)
                            volan_state.pop("rejected", None)
                            volan_state["fetched"] = today.isoformat()
                            print(f"unchanged volan {volan_state.get('feed_version') or '?'} (same zip)")
                        else:
                            volan_state = merge_meta(volan_meta, downloaded, size)
                            volan_state["fetched"] = today.isoformat()
                            volan_state["sha256"] = digest
                            volan_state["feed_version"] = info["feed_version"]
                            volan_state["trips"] = info["trips"]
                            volan_state["stops"] = info["stops"]
                            persist_index(volan_out, base)
                            changed.append(f"volan {info['feed_version'] or '?'}")
                            volan_built = True
        elif volan_meta is not None:
            # The zip in use again: a rejected one the publisher withdrew no
            # longer counts.
            failing.pop(VOLAN_KEY, None)
            volan_state = {k: v for k, v in volan_state.items() if k != "rejected"}
            print(f"unchanged volan {volan_state.get('feed_version') or '?'}")
        if volan_failed:
            # A new zip the index does not take is a feed that does not
            # update: reported on its third day, then weekly, like a city
            # feed's (see FAIL_REPORT_DAYS); update.log has the reason.
            entry = note_failure(failing, VOLAN_KEY, volan_failed, today)
            if entry is not None:
                report(
                    "Volán GTFS frissítés sikertelen",
                    failure_report({VOLAN_KEY: entry}, today) + "; the Volán index keeps the last zip",
                )

        # A city rebuild that failed (or was killed) last time is retried even
        # when no feed moved since; the Volán local routes come from zip_path.
        city_retry = city_retry or volan_built or not city_out.exists()
        # Whether the rebuild has a reason other than new city zips: without
        # one, a rebuild whose every new zip was rejected changed nothing.
        city_rebuild_anyway = city_retry
        # These scripts must not write the city index (see schema_conflict):
        # a feed that moved is not downloaded, as for the Volán index, and
        # keeps its old fingerprint, so the scripts that can write the index
        # download and rebuild it on their first run.
        city_blocked = schema_conflict(city_out)
        due: dict[str, dict] = {}
        for feed in CITY_FEEDS:
            fid = feed["id"]
            prev = city_state.get(fid) or {}
            # The fingerprint of a new zip build_city_index rejected (see
            # below): the same zip is not downloaded and rejected again.
            bad = prev.get("rejected") if isinstance(prev.get("rejected"), dict) else {}
            if bad and not rejection_holds(bad, today):
                print(f"{fid}: the zip rejected before ({bad.get('why') or 'no reason kept'}) is checked again")
                bad = {}
                prev = {k: v for k, v in prev.items() if k != "rejected"}
                city_state[fid] = prev
            zpath = base / feed["file"]
            insecure = bool(feed.get("insecure"))
            fetched = False
            blocked = False
            still_rejected = False
            last_err: BaseException | None = None
            # A keyed override (BAHART_GTFS_URL) that fails falls back to the
            # catalog and then the public URL.
            for url in feed_urls(feed):
                try:
                    meta = remote_meta(url, allow_insecure=insecure)
                except Exception as err:
                    last_err = err
                    print(f"warn HEAD {feed_error(fid, err)}", file=sys.stderr)
                    continue
                if same_remote(prev, meta) and zpath.exists():
                    city_state[fid] = merge_meta(meta, prev, zpath.stat().st_size)
                    fetched = True
                    break
                if same_remote(bad, meta) and zpath.exists():
                    fetched = still_rejected = True
                    print(f"unchanged {fid} (the rejected zip, previous kept)")
                    break
                if city_blocked:
                    blocked = city_retry = True
                    print(f"warn {fid} moved; not downloaded: {city_blocked}", file=sys.stderr)
                    break
                # The zip in place stays until a city index was built from
                # the new one (build_city_index rejects one that fails to
                # load and keeps using the old).
                staged = zpath.with_name(zpath.name + ".tmp")
                try:
                    downloaded = download_feed(url, staged, allow_insecure=insecure)
                except Exception as err:
                    staged.unlink(missing_ok=True)
                    last_err = err
                    print(f"warn download {feed_error(fid, err)}", file=sys.stderr)
                    continue
                fetched = True
                size = staged.stat().st_size if staged.exists() else None
                digest = file_sha256(staged) if staged.exists() else ""
                if digest and digest == prev.get("sha256") and zpath.exists():
                    # The zip the index was built from, byte for byte.
                    staged.unlink()
                    city_state[fid] = merge_meta(meta, prev, size)
                    city_state[fid]["fetched"] = today.isoformat()
                    print(f"unchanged {fid} (same zip)")
                    break
                if digest and digest == bad.get("sha256") and zpath.exists():
                    # The zip rejected before, byte for byte.
                    staged.unlink()
                    bad = merge_meta(meta, bad, size)
                    bad["fetched"] = today.isoformat()
                    city_state[fid] = {**prev, "rejected": bad}
                    still_rejected = True
                    print(f"unchanged {fid} (the rejected zip, previous kept)")
                    break
                city_pending[fid] = merge_meta(meta, downloaded, size)
                city_pending[fid]["fetched"] = today.isoformat()
                if digest:
                    city_pending[fid]["sha256"] = digest
                if staged.exists():
                    city_staged[fid] = staged
                city_retry = True
                break
            if still_rejected:
                # The publisher still serves the zip rejected before: a feed
                # that does not update, as one that fails to download.
                entry = note_failure(failing, fid, REJECTED_ERROR, today)
                if entry is not None:
                    due[fid] = entry
            elif blocked:
                # Nothing was downloaded: a failing streak goes on as it was.
                pass
            elif fetched:
                # A new zip (city_pending) counts once its build took it.
                if fid not in city_pending:
                    failing.pop(fid, None)
            else:
                entry = note_failure(failing, fid, error_name(last_err), today)
                if entry is not None:
                    due[fid] = entry
        # Reported before the build: note_failure already set "reported",
        # and the finally saves it even when the run is killed during it.
        report_due(due)
        due = {}

        city_conflict = city_blocked if city_retry else ""
        # A rebuild only for new zips that may all be rejected: whether the
        # index changed at all is told by its bytes (the build is
        # deterministic, its gzip carries no time).
        index_before = (
            file_sha256(city_out)
            if city_pending and not city_rebuild_anyway and not city_conflict and city_out.is_file()
            else ""
        )
        if city_conflict:
            # city_retry stays set and the feeds that moved keep their old
            # fingerprint (none was downloaded): the scripts that can write
            # this index download and rebuild them on their first run.
            exit_code = skip_rebuild("Helyi GTFS frissítés kihagyva", city_out, city_conflict) or exit_code
        elif city_retry:
            try:
                info = build_city_index(
                    base, city_out, zip_path if zip_path.exists() else None, zips=dict(city_staged),
                    # A Volán zip whose towns ended or lost most of their
                    # trips must not hold the cities' new zips back.
                    volan_from=city_out,
                )
                # The new zips the index was built from replace the old ones;
                # a rejected one goes (its fingerprint stays, see below).
                rejected = set(info.get("rejected") or [])
                refused = info.get("refused") or {}
                for fid, staged in city_staged.items():
                    if fid in rejected:
                        staged.unlink(missing_ok=True)
                    else:
                        staged.replace(staged.with_name(staged.name.removesuffix(".tmp")))
                city_staged.clear()
                persist_index(city_out, base)
                expired = info.get("expired") or {}
                # A feed the index skipped because of its content (an ended
                # calendar) is recorded: the same zip would be skipped
                # again. One that failed to load is downloaded and rebuilt
                # again next time; its fingerprint is dropped, so the same
                # HEAD or even the same bytes count as new then.
                skipped = [fid for fid in info.get("skipped") or [] if fid not in expired]
                for fid, meta in city_pending.items():
                    if fid in rejected:
                        # The feed counts as failing until the publisher
                        # serves a zip the index takes. One rejected for its
                        # content keeps its fingerprint apart from the zip in
                        # use, with the reason: the same zip is neither
                        # downloaded nor rejected again until
                        # rejection_holds() lets it go. One that failed to
                        # load (a download cut short, say) keeps none and is
                        # downloaded again next run.
                        why = refused.get(fid) if isinstance(refused.get(fid), dict) else None
                        if why is not None:
                            old = city_state.get(fid) if isinstance(city_state.get(fid), dict) else {}
                            until = str(why.get("until") or "")
                            city_state[fid] = {**old, "rejected": {
                                **meta,
                                "why": str(why.get("why") or "rejected"),
                                "until": ymd(until) if until else "",
                                "checked": today.isoformat(),
                            }}
                        entry = note_failure(failing, fid, REJECTED_ERROR if why is not None else BROKEN_ERROR, today)
                        if entry is not None:
                            due[fid] = entry
                    elif fid not in skipped:
                        city_state[fid] = meta
                        failing.pop(fid, None)
                for fid in skipped:
                    if isinstance(city_state.get(fid), dict):
                        for key in ("etag", "last_modified", "content_length", "size", "sha256", "fetched", "rejected"):
                            city_state[fid].pop(key, None)
                city_retry = False
                line = f"city ops={info['ops']} trips={info['trips']}"
                if expired:
                    line += " (calendar ended: " + ", ".join(
                        f"{fid} {ymd(end)}" for fid, end in sorted(expired.items())
                    ) + ")"
                if skipped:
                    line += " (skipped: " + ", ".join(skipped) + ")"
                if rejected:
                    line += " (new zip rejected, previous kept: " + ", ".join(sorted(rejected)) + ")"
                if (
                    index_before
                    and all(fid in rejected and fid not in skipped for fid in city_pending)
                    and city_out.is_file()
                    and file_sha256(city_out) == index_before
                ):
                    # Built only for new zips, every one was rejected, and
                    # the index is the one it was (no other feed's calendar
                    # ended, none failed to load): nothing to announce.
                    print(line)
                else:
                    changed.append(line)
            except Exception as err:
                report("Helyi GTFS frissítés sikertelen", f"error city rebuild: {err}")
                exit_code = REPORTED
        report_due(due)

        mav_src = None
        mav_errors: list[BaseException] = []
        try:
            mav_src = resolve_mav_feed(base, url_errors=mav_errors)
        except FileNotFoundError:
            mav_src = None
        except Exception as err:
            print(f"warn mav source: {type(err).__name__}", file=sys.stderr)
            mav_errors.append(err)
            mav_src = None
        if mav_errors:
            entry = note_failure(failing, MAV_KEY, error_name(mav_errors[-1]), today)
            if entry is not None:
                report(
                    "MÁV GTFS frissítés sikertelen",
                    failure_report({MAV_KEY: entry}, today) + "; the MÁV index stays as it was, check MAV_GTFS_URL",
                )
        else:
            failing.pop(MAV_KEY, None)
        if mav_src is not None and mav_source_newer(mav_src, mav_out):
            # A feed whose index failed its build or audit is not built (and
            # reported) again every day while it is the same feed, as a
            # rejected city zip; rejection_holds() lets it go after a week.
            source = source_fingerprint(mav_src)
            mav_failed = ""
            if mav_bad.get("sha256") == source and rejection_holds(mav_bad, today):
                mav_failed = REJECTED_ERROR
                print(f"unchanged mav (the feed whose index was rejected: {mav_bad.get('why')})")
            else:
                try:
                    info = build_mav_index(mav_src, mav_out)
                    persist_index(mav_out, base)
                except IndexGuardError as err:
                    print(redact(f"error mav rebuild: {err}"), file=sys.stderr)
                    mav_bad = {"sha256": source, "why": redact(str(err))[:200], "checked": today.isoformat()}
                    mav_failed = REJECTED_ERROR
                except Exception as err:
                    # Not the feed's fault, perhaps (memory, a kill): built
                    # again next run, reported as a streak all the same.
                    print(redact(f"error mav rebuild: {type(err).__name__}: {err}"), file=sys.stderr)
                    mav_bad = {}
                    mav_failed = "MÁV index build failed, see update.log"
                else:
                    mav_bad = {}
                    failing.pop(MAV_BUILD_KEY, None)
                    changed.append(
                        f"mav trains={info['trains']} lines={info.get('lines') or 0}"
                    )
            if mav_failed:
                entry = note_failure(failing, MAV_BUILD_KEY, mav_failed, today)
                if entry is not None:
                    report(
                        "MÁV GTFS frissítés sikertelen",
                        failure_report({MAV_BUILD_KEY: entry}, today) + "; the MÁV index stays as it was",
                    )
        elif mav_src is not None:
            # The index was built after the feed was downloaded (here, by
            # the integration or shipped; by build time, not unpack time):
            # a failed build of the feed is history.
            mav_bad = {}
            failing.pop(MAV_BUILD_KEY, None)
    finally:
        # New city zips no index was built from (failed build, SIGTERM):
        # the zips in place stay.
        for staged in city_staged.values():
            staged.unlink(missing_ok=True)
        save_state(
            state_path,
            {
                "volan": volan_state,
                "cities": city_state,
                "city_retry": city_retry,
                "failing": failing,
                "schema_reported": schema_reported,
                "index": str(volan_out),
                "city_index": str(city_out),
                "mav_index": str(mav_out),
                "mav_rejected": mav_bad,
            },
        )
        lock.close()

    # What was rebuilt or restored is said even when another index failed:
    # the indexes fail independently, and the rest of the run went on.
    if changed:
        line = "updated " + "; ".join(changed)
        print(line)
        notify(f"Új menetrend: {line}")
    if exit_code:
        return exit_code
    if not changed:
        print("unchanged")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
