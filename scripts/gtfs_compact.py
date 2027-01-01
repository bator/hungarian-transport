#!/usr/bin/env python3
"""Compact a GTFS zip into the JSON the Lovelace card decompresses."""
from __future__ import annotations

import base64
import csv
import gzip
import hashlib
import http.client
import io
import ipaddress
import json
import math
import os
import re
import shutil
import socket
import sys
import tempfile
import time
import unicodedata
import urllib.parse
import urllib.request
import zipfile
from collections import Counter, defaultdict
from datetime import date, timedelta
from pathlib import Path
from typing import Callable, Iterable, Iterator

# The integration's GTFS reader, so a feed reads the same here and in Home
# Assistant; imported by path as build_mav_index imports mav_index.
_PKG = Path(__file__).resolve().parent.parent / "custom_components" / "hungarian_transport"
if str(_PKG) not in sys.path:
    sys.path.insert(0, str(_PKG))
from gtfs_feed import GtfsDir, encode_polyline, feed_version, member, open_csv  # noqa: E402

RoutePred = Callable[[str, str, str], bool]

UA = "Hungarian-transport/1.0 (Home Assistant; +https://github.com/bator/hungarian-transport)"
# The big members (Volán stop_times.txt, shapes.txt: hundreds of MB) are
# streamed, never read whole, so the member limit only has to stop a zip
# bomb, not a feed that grew; the Volán zip itself is ~100 MB.
MAX_MEMBER = 2 * 1024 * 1024 * 1024
MAX_DOWNLOAD = 500 * 1024 * 1024
# A catalog API answer (Transitland, Mobility Database) larger than this is refused.
MAX_JSON = 5 * 1024 * 1024
# Headers that carry an API credential: sent to the URL asked for only, never
# along a redirect.
_CREDENTIAL_HEADERS = frozenset({"apikey", "authorization"})
# 28: trip rows carry GTFS route_type as a fifth element.
# 29: stop coordinates ("g"), a shape reference per trip and "sh", the
#     sharded shapes folder next to the index. A trip row may carry the
#     feed's trip_id as a seventh element (for GTFS-Realtime) and what its
#     times alone do not say of its calls as an eighth (_trip_calls):
#     readers of 29 ignore them, so they are no new schema. Nor is "pp",
#     the places of the Volán stands far from their stop, which that eighth
#     element names per call.
INDEX_SCHEMA = 29
# Shapes are split into this many files so opening one map downloads one
# small shard (shape id % n), not every route of the feed.
SHAPE_SHARDS = 64
# A dashboard left open keeps the index it loaded until midnight (the card's
# daily cache-buster) and asks for that index's shards all day. A shapes
# folder the index stopped using is served this much longer: a day, plus a
# DST day's extra hour and some slack.
SHAPES_GRACE_S = 26 * 3600
# Written into a folder when the index stops using it; its mtime says when.
SHAPES_RETIRED = ".retired"
# Douglas–Peucker tolerance: 10 m keeps streets recognisable at city zoom
# and drops ~60 % of the points.
SHAPE_TOLERANCE_M = 10.0
# A platform this far from its station (`X_3` of `X`) keeps its own place in
# a city index: Szentes, Damjanich utca has platforms on another street,
# 550 m away. City cards group stops by name, so departures stay together.
# A Volán card reads one stop of the index, so there the station stays one
# stop and only the call's place on the map is the platform's (place_far_m).
PLATFORM_SPLIT_M = 100.0
# A frequencies.txt trip (the Sikló every 10 minutes) becomes one trip per
# start. Service more frequent than this (the Libegő's chairs, every 20 s)
# is listed at this headway: a board of the service, not of every chair.
FREQUENCY_MIN_HEADWAY_S = 300
_SHAPES_MEMO: dict[tuple, dict[str, str]] = {}
_BLOCKED_HOSTS = frozenset(
    {
        "localhost",
        "unix",
        "supervisor",
        "hassio",
        "homeassistant",
        "127.0.0.1",
        "0.0.0.0",
        "::1",
        "::",
    }
)
# DNS64 on an IPv6-only network answers with these; the IPv4 host in the
# low 32 bits is the one that counts.
_NAT64 = ipaddress.IPv6Network("64:ff9b::/96")
_ENV_LOADED = False
_MDB_ACCESS: str | None = None


class IndexGuardError(RuntimeError):
    """A rebuilt index lost too much against the one it would replace.

    until (YYYYMMDD): the last day the same zip is refused, when it only
    came too early; "" when time does not change the verdict."""

    def __init__(self, message: str, until: str = "") -> None:
        super().__init__(message)
        self.until = until


class IncompleteDownload(OSError):
    """A download that ended before its Content-Length, or whose zip has no
    readable central directory: a connection cut short, not a bad feed.
    CPython's http.client returns the bytes it got without IncompleteRead
    when the server closes early, so the length is checked here."""


def _env_value(raw: str) -> str:
    """The value of a .env line: a quoted value up to its closing quote, an
    unquoted one up to a ` #` comment. A `#` inside a word (a URL fragment)
    stays."""
    val = raw.strip()
    if val[:1] in ("'", '"'):
        end = val.find(val[0], 1)
        if end > 0:
            return val[1:end]
    return re.sub(r"(^|\s)#.*$", "", val).strip()


def _parse_env_file(path: Path) -> None:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        # A file that is also sourced by a shell says `export KEY=value`.
        line = re.sub(r"^export\s+", "", line)
        key, _, val = line.partition("=")
        key = key.strip()
        if not key or key in os.environ:
            continue
        os.environ[key] = _env_value(val)


def env_candidates() -> list[Path]:
    """The .env files load_env_files() reads, first one wins for a variable:
    HUNGARIAN_TRANSPORT_ENV, then /config/hungarian-transport/.env (where
    the README puts it on Home Assistant), then the .env next to the
    scripts' folder (a repo checkout; /config/.env when the scripts sit in
    /config/hungarian-transport)."""
    extra = (os.environ.get("HUNGARIAN_TRANSPORT_ENV") or "").strip()
    here = Path(__file__).resolve().parent
    candidates = [Path(extra)] if extra else []
    candidates.extend(
        [
            Path("/config/hungarian-transport/.env"),
            here.parent / ".env",
            Path("/mnt/data/supervisor/homeassistant/hungarian-transport/.env"),
        ]
    )
    return candidates


def load_env_files() -> None:
    """Load gitignored .env if present. Never override already-set variables."""
    global _ENV_LOADED
    if _ENV_LOADED:
        return
    _ENV_LOADED = True
    for path in env_candidates():
        if path.is_file():
            _parse_env_file(path)


# Comma-separated feed ids (or "all") that may be missing from a rebuild
# (docs/timetables.md).
ALLOW_MISSING_ENV = "HUNGARIAN_TRANSPORT_ALLOW_MISSING"


def allowed_missing() -> set[str]:
    load_env_files()
    raw = os.environ.get(ALLOW_MISSING_ENV) or ""
    return {part.strip() for part in raw.split(",") if part.strip()}


# feed_error's message. A keyed feed URL (BAHART_GTFS_URL=...?apikey=..., a
# key in the path) can end up in an exception text: of a URL only its scheme
# and host stay, and a query, an Authorization scheme's credentials or the
# value of a secret-named parameter go (update_volan_index.redact does the
# same, more thoroughly, for its log and webhook; it must not import this
# module, which may be the broken sibling it reports).
_ERR_URL = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)(?:[^\s/@'\"<>]*@)?([^\s/?#'\"<>@]*)[^\s'\"<>]*")
_ERR_QUERY = re.compile(r"\?[^\s#'\"<>]*")
_ERR_AUTH = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+")
_ERR_SECRET = re.compile(
    r"(?i)((?:api[_-]?key|apikey|key|token|secret|password|passwd|pwd|sig|signature|credentials?)"
    r"[\"']?\s*[:=]\s*[\"']?)[^\s&'\"<>,;]+"
)
ERR_MAX = 300


def _url_host(m: re.Match) -> str:
    """An _ERR_URL match as its scheme and host, "/…" for anything cut."""
    kept = m.group(1) + m.group(2)
    return kept + ("/…" if len(m.group(0)) > len(kept) else "")


def feed_error(feed_id: str, err: BaseException) -> str:
    """A download or load failure for the log: the exception's type and its
    message ("HTTP Error 404: Not Found", "blocked url host"), on one line,
    at most ERR_MAX characters, without echoing keyed NAP / catalog URLs."""
    text = " ".join(str(err).split())[: ERR_MAX * 4]
    text = _ERR_URL.sub(_url_host, text)
    text = _ERR_QUERY.sub("?…", text)
    text = _ERR_AUTH.sub(r"\1 …", text)
    text = _ERR_SECRET.sub(r"\1…", text)
    if len(text) > ERR_MAX:
        text = text[:ERR_MAX] + " …"
    return f"{feed_id}: {type(err).__name__}" + (f": {text}" if text else "")


def _blocked_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Anything but a public unicast address: private, loopback, link-local,
    carrier-grade NAT (100.64.0.0/10), documentation, multicast, reserved."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return _blocked_ip(ip.ipv4_mapped)
        if ip in _NAT64:
            return _blocked_ip(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
        if ip.is_site_local:
            return True
    return bool(not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_unspecified)


def _public_addrinfo(host: str, port: int) -> list:
    """getaddrinfo of host, or ValueError unless every address is public.

    getaddrinfo also parses the numeric spellings ipaddress rejects
    (2130706433, 0x7f000001, 127.1, 0177.0.0.1), so a loopback dressed up as
    a decimal cannot slip past the literal check. A name that does not
    resolve cannot be downloaded either, so it is refused as well.
    """
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as err:
        raise ValueError(f"unresolvable url host: {type(err).__name__}") from None
    if not infos:
        raise ValueError("unresolvable url host")
    for _family, _type, _proto, _canon, sockaddr in infos:
        try:
            ip = ipaddress.ip_address(sockaddr[0])
        except ValueError:
            raise ValueError("blocked url host") from None
        if _blocked_ip(ip):
            raise ValueError("blocked url host")
    return infos


def resolve_public_host(host: str, port: int) -> None:
    """Raise ValueError unless every address of host is public (see _public_addrinfo)."""
    _public_addrinfo(host, port)


def _connect_public(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
    """socket.create_connection that connects only to the addresses it has just
    checked. The URL check and urllib's own connect each resolved the name, so
    a DNS answer that changed in between (rebinding) reached a private address;
    here the one resolution is both checked and used."""
    host, port = address
    last: OSError | None = None
    for family, type_, proto, _canon, sockaddr in _public_addrinfo(host, port):
        sock = socket.socket(family, type_, proto)
        try:
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(sockaddr)
            return sock
        except OSError as err:
            last = err
            sock.close()
    raise last or OSError(f"cannot connect to {host}")


class _PublicHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _connect_public


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    # TLS still verifies the certificate and sends SNI for the URL's name
    # (http.client wraps the socket with server_hostname=self.host).
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _connect_public


def _via_proxy(req: urllib.request.Request) -> bool:
    # Through a proxy the socket goes to the proxy, which resolves the name
    # itself: the URL check before the request is all there is then.
    return req.has_proxy() or bool(getattr(req, "_tunnel_host", None))


_proxy_warned = False


def _connection_class(req: urllib.request.Request, plain: type, pinned: type) -> type:
    """pinned, or plain through a proxy; the latter said once per run on stderr
    (update.log), without the proxy address (it may carry credentials)."""
    global _proxy_warned
    if not _via_proxy(req):
        return pinned
    if not _proxy_warned:
        _proxy_warned = True
        print(
            "warn downloads go through a proxy: the address is checked before the request,"
            " but the connection is not pinned to it (the proxy resolves the name)",
            file=sys.stderr,
        )
    return plain


class _PublicHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_connection_class(req, http.client.HTTPConnection, _PublicHTTPConnection), req)


class _PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        conn = _connection_class(req, http.client.HTTPSConnection, _PublicHTTPSConnection)
        return self.do_open(conn, req, context=self._context)


def assert_public_http_url(url: str) -> None:
    """Reject file://, loopback, link-local and RFC1918 targets before urlopen.

    Literal addresses are checked as such; names (and numeric spellings that
    are not IP literals) are resolved and every address must be public.
    """
    parsed = urllib.parse.urlparse((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"blocked url scheme {parsed.scheme or 'none'}")
    if parsed.username or parsed.password:
        raise ValueError("blocked url userinfo")
    host = (parsed.hostname or "").strip("[]").lower()
    if not host:
        raise ValueError("blocked url host")
    if (
        host in _BLOCKED_HOSTS
        or host.endswith(".local")
        or host.endswith(".internal")
        or host.endswith(".localhost")
    ):
        raise ValueError("blocked url host")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        raise ValueError("blocked url port") from None
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        resolve_public_host(host, port)
        return
    if _blocked_ip(ip):
        raise ValueError("blocked url host")


def _safe_http_url(url: str) -> str:
    text = (url or "").strip()
    if not text:
        return ""
    try:
        assert_public_http_url(text)
    except ValueError:
        return ""
    return text


def assert_https(url: str, *, allow_insecure: bool = False) -> None:
    """Refuse a plain-http URL (any spelling of the scheme) unless the feed
    may use http."""
    scheme = urllib.parse.urlparse((url or "").strip()).scheme
    if scheme != "https" and not (allow_insecure and scheme == "http"):
        raise ValueError(f"blocked url scheme {scheme or 'none'} (https required)")


class _PublicRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow a redirect only to a public host, and from https only to https
    unless the feed may use plain http."""

    def __init__(self, allow_insecure: bool = False):
        super().__init__()
        self.allow_insecure = allow_insecure

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        upgraded = upgrade_same_host_redirect(req.full_url, newurl)
        if upgraded == req.full_url:
            # The https address itself redirects to http: the server has no
            # https for it, and asking again would loop until urllib gives
            # up. Plain http it is, if the feed may use it; assert_https
            # refuses it otherwise.
            upgraded = newurl
        newurl = upgraded
        assert_public_http_url(newurl)
        assert_https(newurl, allow_insecure=self.allow_insecure)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def upgrade_same_host_redirect(old: str, new: str) -> str:
    """https://host/x -> http://host/x/ is a server adding a slash and losing
    the scheme on the way (menetbrand.com, dombovar.ptke.hu): ask for the
    same address over https instead. A redirect to another host stays as it
    is, for assert_https to judge."""
    a, b = urllib.parse.urlparse(old), urllib.parse.urlparse(new)
    if a.scheme.lower() == "https" and b.scheme.lower() == "http" and a.hostname and a.hostname == b.hostname \
            and b.port in (None, 80):
        netloc = b.netloc.rsplit(":", 1)[0] if b.port == 80 else b.netloc
        return urllib.parse.urlunparse(("https", netloc, b.path, b.params, b.query, b.fragment))
    return new


def _urlopen(req: urllib.request.Request, timeout: int = 120, *, allow_insecure: bool = False):
    """urlopen for feed downloads: redirects only to public hosts, and every
    connection (the redirected ones included) goes to an address checked at
    connect time."""
    opener = urllib.request.build_opener(
        _PublicRedirectHandler(allow_insecure), _PublicHTTPHandler(), _PublicHTTPSHandler()
    )
    return opener.open(req, timeout=timeout)


def _http_json(url: str, *, method: str = "GET", data: dict | None = None, headers: dict | None = None, timeout: int = 20):
    hdrs = {"User-Agent": UA, "Accept": "application/json"}
    secret = {}
    for name, value in (headers or {}).items():
        (secret if name.lower() in _CREDENTIAL_HEADERS else hdrs)[name] = value
    body = None
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=body, method=method, headers=hdrs)
    for name, value in secret.items():
        req.add_unredirected_header(name, value)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(MAX_JSON + 1)
    if len(raw) > MAX_JSON:
        raise ValueError(f"{urllib.parse.urlsplit(url).netloc}: answer larger than {MAX_JSON} bytes")
    if not raw:
        return None
    return json.loads(raw.decode("utf-8"))


def _transitland_url(query: str) -> str:
    key = (os.environ.get("TRANSITLAND_API_KEY") or "").strip()
    if not key or not query:
        return ""
    q = urllib.parse.quote(query)
    data = _http_json(
        f"https://transit.land/api/v2/rest/feeds?search={q}&limit=8",
        headers={"apikey": key},
    )
    feeds = (data or {}).get("feeds") if isinstance(data, dict) else data
    if not isinstance(feeds, list):
        return ""
    needle = query.casefold()
    for feed in feeds:
        if not isinstance(feed, dict):
            continue
        oid = str(feed.get("onestop_id") or "")
        name = str(feed.get("name") or "")
        if needle not in oid.casefold() and needle not in name.casefold():
            continue
        urls = feed.get("urls") if isinstance(feed.get("urls"), dict) else {}
        current = _safe_http_url(urls.get("static_current") or "")
        if current:
            return current
    return ""


def _mdb_access() -> str:
    global _MDB_ACCESS
    if _MDB_ACCESS:
        return _MDB_ACCESS
    refresh = (os.environ.get("MOBILITY_DATABASE_REFRESH_TOKEN") or "").strip()
    if not refresh:
        return ""
    data = _http_json(
        "https://api.mobilitydatabase.org/v1/tokens",
        method="POST",
        data={"refresh_token": refresh},
    )
    token = (data or {}).get("access_token") if isinstance(data, dict) else ""
    _MDB_ACCESS = (token or "").strip()
    return _MDB_ACCESS


def _mdb_url(query: str) -> str:
    token = _mdb_access()
    if not token or not query:
        return ""
    data = _http_json(
        "https://api.mobilitydatabase.org/v1/gtfs_feeds?limit=100&offset=0&country_code=HU",
        headers={"Authorization": f"Bearer {token}"},
    )
    feeds = data if isinstance(data, list) else []
    needle = query.casefold()
    matches = [
        feed
        for feed in feeds
        if isinstance(feed, dict)
        and (needle in str(feed.get("provider") or "").casefold() or needle in str(feed.get("id") or "").casefold())
    ]
    # An active feed beats a deprecated or inactive one (a publisher's old
    # entry next to its current one); the order is kept otherwise.
    matches.sort(key=lambda feed: str(feed.get("status") or "").lower() != "active")
    # The Mobility Database's own copy (validated, https) of any matching
    # feed beats a publisher URL, which may be plain http or gone.
    for feed in matches:
        latest = feed.get("latest_dataset") if isinstance(feed.get("latest_dataset"), dict) else {}
        hosted = (latest.get("hosted_url") or "").strip()
        if hosted:
            return hosted
    for feed in matches:
        info = feed.get("source_info") if isinstance(feed.get("source_info"), dict) else {}
        producer = (info.get("producer_url") or "").strip()
        if producer:
            return producer
    return ""


def catalog_url(query: str) -> str:
    """Latest zip URL from Mobility Database (HU) then Transitland. Empty on miss."""
    if not query:
        return ""
    skip = (os.environ.get("HUNGARIAN_TRANSPORT_SKIP_CATALOG") or "").strip().lower()
    if skip in ("1", "true", "yes"):
        return ""
    try:
        found = _safe_http_url(_mdb_url(query))
        if found:
            return found
    except Exception:
        pass
    try:
        return _safe_http_url(_transitland_url(query))
    except Exception:
        return ""


def feed_urls(feed: dict) -> Iterator[str]:
    """Env override, then catalog lookup, then the public fallback URL, then
    its mirrors (the same zip elsewhere), each once. Lazy, so the catalog is
    only asked when the override fails."""
    load_env_files()
    seen: set[str] = set()

    def fresh(url: str | None) -> str:
        url = (url or "").strip()
        if not url or url in seen:
            return ""
        seen.add(url)
        return url

    env_name = (feed.get("url_env") or "").strip()
    if env_name:
        url = fresh(os.environ.get(env_name))
        if url:
            yield url
    url = fresh(catalog_url((feed.get("catalog_query") or "").strip()))
    if url:
        yield url
    url = fresh(feed.get("url"))
    if url:
        yield url
    for mirror in feed.get("mirrors") or ():
        url = fresh(mirror)
        if url:
            yield url


def resolved_url(feed: dict) -> str:
    """Env override, then catalog lookup, then the public fallback URL."""
    return next(feed_urls(feed), "")


def parent(sid: str) -> str:
    parts = sid.rsplit("_", 1)
    if len(parts) == 2 and parts[1].isdigit():
        return parts[0]
    return sid


def hm(t: str | None) -> int | None:
    if not t:
        return None
    a = t.split(":")
    if len(a) < 2:
        return None
    try:
        h, m = int(a[0]), int(a[1])
    except ValueError:
        return None
    if h < 0 or not 0 <= m < 60:
        return None
    return h * 60 + m


def _meters(a: tuple[float, float], b: tuple[float, float]) -> float:
    k = math.cos(math.radians(a[0]))
    return math.hypot((a[1] - b[1]) * k * 111320.0, (a[0] - b[0]) * 110540.0)


def stop_num(pid: str) -> str:
    m = re.search(r"(\d+)$", pid)
    return m.group(1) if m else ""


def slug(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text or "")
    folded = "".join(c for c in folded if not unicodedata.combining(c))
    folded = folded.lower()
    folded = re.sub(r"^.*\s+-\s+", "", folded)
    folded = re.sub(r"[^a-z0-9]+", "-", folded).strip("-")
    return folded or "local"


def _zip_magic(path: Path) -> bool:
    with Path(path).open("rb") as fh:
        return fh.read(4)[:2] == b"PK"


def open_gtfs_zip(zpath: Path) -> zipfile.ZipFile:
    if not _zip_magic(zpath):
        raise zipfile.BadZipFile(f"{zpath} is not a zip file")
    z = zipfile.ZipFile(zpath)
    try:
        for info in z.infolist():
            if info.file_size > MAX_MEMBER:
                raise zipfile.BadZipFile(
                    f"{info.filename} uncompressed size {info.file_size} exceeds limit"
                )
    except Exception:
        z.close()
        raise
    return z


_MARK_RE = re.compile(r"\+[a-z]{6}$")


def marked_version(z: zipfile.ZipFile) -> str:
    """feed_version(z), with a mark of the feed's content when it names no
    date: "1.3+qfkzbd", "+qfkzbd" for a feed without one. Such a publisher
    (Miskolc "1.3", Pécs none) writes the same version into every new
    timetable, and what installs an index (weekly_timetables.decide_why) goes
    by these strings alone. The mark is the files' names and checksums, so it
    is the same wherever and whenever the same zip is read, and has no digit,
    so that it never reads as a date."""
    # The date as the integration reads it (see build_city_index's import).
    from served_index import feed_date

    version = feed_version(z)
    if feed_date(version) is not None:
        return version
    digest = hashlib.sha256()
    for name in sorted(z.namelist()):
        if not name.lower().endswith(".txt"):
            continue
        digest.update(f"{name.lower().rsplit('/', 1)[-1]}:{z.getinfo(name).CRC:08x}\n".encode())
    n = int.from_bytes(digest.digest()[:8], "big")
    return version + "+" + "".join(chr(97 + n // 26**k % 26) for k in range(6))


def bare_version(version: str) -> str:
    """The feed_version the publisher wrote, without marked_version's mark."""
    return _MARK_RE.sub("", version)


def open_gtfs(path: Path):
    """Open a GTFS zip or an unzipped directory."""
    path = Path(path)
    if path.is_dir():
        names = {p.name.lower() for p in path.iterdir() if p.is_file()}
        if "routes.txt" not in names or "trips.txt" not in names:
            raise FileNotFoundError(f"{path} is not a GTFS directory")
        return GtfsDir(path)
    return open_gtfs_zip(path)


def _stream_shape_points(z):
    """(shape_id, seq, lat, lon) from shapes.txt without reading the member
    into memory (388 MB in the Volán feed). csv.reader, not DictReader: this
    loop runs 8 million times. Shape files are ASCII, so UTF-8 is enough."""
    real = member(z, "shapes.txt")
    with z.open(real) as fh:
        rows = csv.reader(io.TextIOWrapper(fh, encoding="utf-8-sig", errors="replace", newline=""),
                          skipinitialspace=True)
        header = [h.strip() for h in next(rows, [])]
        try:
            i_id = header.index("shape_id")
            i_lat = header.index("shape_pt_lat")
            i_lon = header.index("shape_pt_lon")
            i_seq = header.index("shape_pt_sequence")
        except ValueError:
            return
        width = max(i_id, i_lat, i_lon, i_seq)
        for row in rows:
            if len(row) <= width:
                continue
            try:
                seq, lat, lon = float(row[i_seq]), float(row[i_lat]), float(row[i_lon])
            except ValueError:
                continue
            # float() takes "nan" and "inf": a point like that (or one off
            # the globe) would fail the polyline of its shape and with it the
            # whole feed. NaN fails every comparison, so it is dropped here.
            if not (math.isfinite(seq) and -90 <= lat <= 90 and -180 <= lon <= 180):
                continue
            # trips.txt's shape_id is stripped (gtfs_feed.csv_rows): so is this one.
            yield row[i_id].strip(), seq, lat, lon


def simplify_shape(pts: list[tuple[float, float]], tol_m: float) -> list[tuple[float, float]]:
    """Douglas–Peucker on a local equirectangular projection (metres)."""
    if len(pts) < 3:
        return list(pts)
    kx = 111320.0 * math.cos(math.radians(pts[0][0]))
    ky = 110540.0
    xy = [(lon * kx, lat * ky) for lat, lon in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    tol2 = tol_m * tol_m
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = xy[a]
        dx, dy = xy[b][0] - ax, xy[b][1] - ay
        seg2 = dx * dx + dy * dy
        worst, wi = -1.0, -1
        for i in range(a + 1, b):
            px, py = xy[i][0] - ax, xy[i][1] - ay
            if seg2:
                t = (px * dx + py * dy) / seg2
                t = 0.0 if t < 0 else 1.0 if t > 1 else t
                px -= t * dx
                py -= t * dy
            d2 = px * px + py * py
            if d2 > worst:
                worst, wi = d2, i
        if worst > tol2:
            keep[wi] = True
            stack.append((a, wi))
            stack.append((wi, b))
    return [p for p, k in zip(pts, keep) if k]


def _encode_shape(raw: list[tuple[float, float, float]]) -> str:
    raw.sort()
    pts: list[tuple[float, float]] = []
    last = None
    for _seq, lat, lon in raw:
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        # Points closer than ~2 m add nothing at map zoom; skip them before
        # the (quadratic in the worst case) simplification.
        if last is not None and abs(lat - last[0]) < 2e-5 and abs(lon - last[1]) < 3e-5:
            continue
        pts.append((lat, lon))
        last = (lat, lon)
    if raw and pts and (raw[-1][1], raw[-1][2]) != pts[-1]:
        pts.append((raw[-1][1], raw[-1][2]))
    if len(pts) < 2:
        return ""
    return encode_polyline(simplify_shape(pts, SHAPE_TOLERANCE_M))


def load_shapes(z, memo_key: tuple | None = None) -> dict[str, str]:
    """shape_id -> simplified encoded polyline.

    Streams shapes.txt one shape at a time, which needs the file grouped by
    shape_id (every Hungarian feed is). A shape that shows up again later is
    re-read in a second pass. The Volán zip feeds both the Volán and the city
    index, so results are memoised per zip within one process.
    """
    if memo_key is not None and memo_key in _SHAPES_MEMO:
        return _SHAPES_MEMO[memo_key]
    out: dict[str, str] = {}
    split: set[str] = set()
    try:
        cur: str | None = None
        buf: list[tuple[float, float, float]] = []
        for sid, seq, lat, lon in _stream_shape_points(z):
            if sid != cur:
                if cur is not None:
                    if cur in out:
                        split.add(cur)
                    else:
                        out[cur] = _encode_shape(buf)
                cur, buf = sid, []
            buf.append((seq, lat, lon))
        if cur is not None:
            if cur in out:
                split.add(cur)
            else:
                out[cur] = _encode_shape(buf)
        if split:
            again: dict[str, list] = defaultdict(list)
            for sid, seq, lat, lon in _stream_shape_points(z):
                if sid in split:
                    again[sid].append((seq, lat, lon))
            for sid, raw in again.items():
                out[sid] = _encode_shape(raw)
    except FileNotFoundError:
        pass
    out = {k: v for k, v in out.items() if v}
    if memo_key is not None:
        _SHAPES_MEMO[memo_key] = out
    return out


def _check_zip_directory(path: Path, name: str) -> None:
    """IncompleteDownload unless path has a zip central directory whose
    members all lie inside the file. A zip cut short loses its central
    directory (it is at the end) even without a Content-Length to compare;
    reading the directory costs nothing next to the download, unlike a CRC
    pass over the members."""
    size = path.stat().st_size
    try:
        with zipfile.ZipFile(path) as z:
            members = z.infolist()
    except (zipfile.BadZipFile, OSError, EOFError) as err:
        raise IncompleteDownload(f"{name}: no zip directory ({err})") from err
    for info in members:
        if info.header_offset + info.compress_size > size:
            raise IncompleteDownload(f"{name}: {info.filename} runs past the end of the file")


def basic_auth(auth: tuple[str, str]) -> str:
    """The Authorization header value of HTTP Basic credentials (user, password).
    Errors never name either."""
    user, password = auth
    if not user or not password:
        raise ValueError("credentials need a user name and a password")
    if ":" in user or any(ord(c) < 32 for c in user + password):
        raise ValueError("credentials hold a character HTTP Basic cannot carry")
    return "Basic " + base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")


# Set to 1: no plain http at all, not even for a feed entry marked
# "insecure"; such a feed then fails to download like any other failed
# feed, and build_city_index.py keeps its part of the index in place
# (HUNGARIAN_TRANSPORT_CARRY_INDEX). Neither workflow sets it: the weekly
# GitHub Pages build (mav-index-daily.yml) leaves it unset on purpose, as
# release.yml does, so a feed that serves only http (Miskolc, whose https
# certificate names another host) still comes over http there, with the
# warning. Forbidding it would keep Miskolc's part from ever updating and,
# once its calendar ran out, make the city guard refuse the whole city
# index. The manifest's signature covers what such a build makes.
HTTPS_ONLY_ENV = "HUNGARIAN_TRANSPORT_HTTPS_ONLY"


def https_only() -> bool:
    """Whether HTTPS_ONLY_ENV forbids plain http for every download."""
    return (os.environ.get(HTTPS_ONLY_ENV) or "").strip().lower() in ("1", "true", "yes")


def download_zip(
    url: str, dest: Path, *, allow_insecure: bool = False, auth: tuple[str, str] | None = None
) -> dict:
    """Write url to dest via a sibling tempfile so a kill cannot leave a truncated zip.

    A body shorter than its Content-Length, or a zip without a readable
    central directory, raises IncompleteDownload (a failed download, tried
    again next run) instead of leaving a zip that fails to load.

    HTTPS only, redirects included, unless allow_insecure (a feed entry marked
    "insecure"; see download_feed).

    auth, HTTP Basic (user, password), goes over https only and only to the
    URL's own host: it is an unredirected header, which urllib drops on any
    redirect (a feed that redirects elsewhere gets no credentials and fails
    with 401 there). It never appears in a URL, an error or a log line.

    With HTTPS_ONLY_ENV set, never plain http, whatever allow_insecure says."""
    assert_public_http_url(url)
    if auth is not None or https_only():
        allow_insecure = False
    assert_https(url, allow_insecure=allow_insecure)
    authorization = basic_auth(auth) if auth is not None else ""
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="gtfs_", suffix=".zip", dir=str(dest.parent))
    os.close(fd)
    tmp = Path(tmp_name)
    try:
        req = urllib.request.Request(
            url,
            headers={"User-Agent": UA, "Accept-Encoding": "identity"},
        )
        if authorization:
            req.add_unredirected_header("Authorization", authorization)
        with _urlopen(req, timeout=120, allow_insecure=allow_insecure) as resp, tmp.open("wb") as out:
            final = resp.geturl()
            assert_public_http_url(final)
            assert_https(final, allow_insecure=allow_insecure)
            if urllib.parse.urlparse(final).scheme == "http" and urllib.parse.urlparse(url).scheme == "https":
                print(f"warn insecure download {dest.name}: https redirected to plain http", file=sys.stderr)
            cl = resp.headers.get("Content-Length")
            if cl and cl.isdigit() and int(cl) > MAX_DOWNLOAD:
                raise ValueError("download too large")
            total = 0
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_DOWNLOAD:
                    raise ValueError("download too large")
                out.write(chunk)
        if cl and cl.isdigit() and total != int(cl):
            raise IncompleteDownload(f"{dest.name}: got {total} of {cl} bytes")
        if tmp.stat().st_size < 4 or not _zip_magic(tmp):
            raise zipfile.BadZipFile(f"{dest.name} is not a zip file")
        _check_zip_directory(tmp, dest.name)
        tmp.replace(dest)
        return {"size": dest.stat().st_size, "content_length": str(dest.stat().st_size)}
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise


def download_feed(
    url: str, dest: Path, *, allow_insecure: bool = False, auth: tuple[str, str] | None = None
) -> dict:
    """Download a feed, over HTTPS even when the published URL is http://.

    Plain HTTP (an unauthenticated zip that becomes card data) is used only
    for a feed whose entry says ``"insecure": True``: after HTTPS failed, or
    when its HTTPS URL redirects to http, each time with a warning on stderr.
    Otherwise the HTTPS failure is raised, and a redirect to http is one.
    With auth (HTTP Basic, see download_zip) or HTTPS_ONLY_ENV set never
    plain http.
    """
    forbidden = https_only() and allow_insecure and auth is None
    if auth is not None or forbidden:
        allow_insecure = False
    parsed = urllib.parse.urlparse((url or "").strip())
    # urlparse lower-cases the scheme, so "HTTP://" is plain http as well.
    insecure = parsed.scheme == "http"
    candidates = [(parsed._replace(scheme="https").geturl(), False)] if insecure else [(url, False)]
    if insecure and allow_insecure:
        candidates.append((parsed.geturl(), True))
    last: Exception | None = None
    for u, plain in candidates:
        if plain:
            print(
                f"warn insecure download {dest.name}: https failed ({type(last).__name__}), "
                "using plain http as the feed entry allows",
                file=sys.stderr,
            )
        try:
            # An https attempt may still be redirected to http when the feed
            # entry allows plain http at all (the publisher's own setup).
            if auth is not None:
                return download_zip(u, dest, allow_insecure=False, auth=auth)
            return download_zip(u, dest, allow_insecure=allow_insecure)
        except Exception as err:
            last = err
    if insecure and not allow_insecure:
        raise RuntimeError(
            f"{dest.name}: https download failed ({type(last).__name__}); "
            + (f"plain http is not allowed in this build ({HTTPS_ONLY_ENV})" if forbidden
               else "plain http is not allowed for this feed")
        ) from last
    raise last or RuntimeError(f"download failed: {dest.name}")


def load_parts(
    zpath: Path,
    include_route: RoutePred,
    *,
    prefix: str = "",
    split_agencies: bool = False,
    op_id: str = "",
    op_name: str = "",
    skip_agency: Callable[[str], bool] | None = None,
    split_platforms_m: float | None = None,
    place_far_m: float | None = None,
) -> list[dict]:
    """Parse one GTFS zip into one or more operator parts. With
    split_platforms_m, a platform farther than that from its station is a
    stop of its own (same name, own position) instead of the station's.
    With place_far_m it stays the station's, and the calls there name its
    place (the part's "pp", _trip_calls)."""
    with open_gtfs_zip(zpath) as z:
        return _load_parts(
            z,
            include_route,
            prefix=prefix,
            split_agencies=split_agencies,
            op_id=op_id,
            op_name=op_name,
            skip_agency=skip_agency,
            zpath=zpath,
            split_platforms_m=split_platforms_m,
            place_far_m=place_far_m,
        )


def _interpolate_times(items: list[tuple[str, int | None]]) -> list[tuple[str, int | None]]:
    """A stop without a time between two timed ones (GTFS timepoint=0: the
    consumer interpolates) gets one, evenly spaced by position, rounded to
    the minute; without it the stop would drop out of the trip's pattern.
    Untimed stops before the first or after the last timed one stay
    untimed. A trip whose every stop is timed comes back as it was."""
    if all(m is not None for _s, m in items):
        return items
    out = list(items)
    prev = -1
    for i, (_sid, m) in enumerate(items):
        if m is None:
            continue
        if prev >= 0 and i - prev > 1:
            a = items[prev][1]
            span = i - prev
            for k in range(prev + 1, i):
                out[k] = (items[k][0], a + round((m - a) * (k - prev) / span))
        prev = i
    return out


def _densest(sids: list[str], sid2ll: dict[str, tuple[float, float]], limit_m: float) -> str:
    """The platform with the most others within limit_m, then the smallest
    total distance to them; stops.txt order breaks a tie."""

    def score(sid: str) -> tuple[int, float]:
        d = [_meters(sid2ll[sid], sid2ll[o]) for o in sids]
        return -sum(1 for m in d if m <= limit_m), sum(d)

    return min(sids, key=score)


def _split_platforms(
    sid2p: dict[str, str],
    sid2n: dict[str, str],
    sid2ll: dict[str, tuple[float, float]],
    pname: dict[str, str],
    pll: dict[str, tuple[float, float]],
    pnum: dict[str, str],
    limit_m: float,
) -> None:
    """Make every platform farther than limit_m from its station a stop of
    its own (in place).

    The distance is measured from the station's own position, or, when it
    has none, from its densest platform (most platforms within limit_m, then
    the smallest total distance): the first platform listed may be the far
    one, and a plain centroid drifts towards it. Such a station then sits at
    the centroid of the platforms it kept.

    A split platform with the station's name keeps the station number, so a
    lookup by number still lands on the station's stops; one with a name of
    its own is another stop and gets no number.
    """
    platforms: dict[str, list[str]] = defaultdict(list)
    for sid, p in sid2p.items():
        if sid != p and sid in sid2ll:
            platforms[p].append(sid)
    for p, sids in platforms.items():
        own = p in sid2ll
        ref = sid2ll[p] if own else sid2ll[_densest(sids, sid2ll, limit_m)]
        kept: list[tuple[float, float]] = []
        for sid in sids:
            ll = sid2ll[sid]
            if _meters(ll, ref) <= limit_m:
                kept.append(ll)
                continue
            sid2p[sid] = sid
            pname[sid] = sid2n[sid] or pname[p]
            pll[sid] = ll
            pnum[sid] = stop_num(p) if pname[sid] == pname[p] else ""
        if not own and kept:
            pll[p] = (sum(ll[0] for ll in kept) / len(kept), sum(ll[1] for ll in kept) / len(kept))


def _secs(t: str | None) -> int | None:
    """GTFS time (H:MM:SS, hours may pass 24) in seconds; None if malformed."""
    parts = (t or "").strip().split(":")
    if len(parts) != 3:
        return None
    try:
        h, m, sec = (int(x) for x in parts)
    except ValueError:
        return None
    if h < 0 or not 0 <= m < 60 or not 0 <= sec < 60:
        return None
    return h * 3600 + m * 60 + sec


def _frequencies(z: zipfile.ZipFile) -> dict[str, list[tuple[int, int, int]]]:
    """frequencies.txt: trip id -> its (start, end, headway) windows in
    seconds. Rows that cannot run (no headway, end not after start) are
    dropped, but their trip stays listed (with no window, it runs no
    trip); a feed without the file has none."""
    out: dict[str, list[tuple[int, int, int]]] = {}
    try:
        rows = list(open_csv(z, "frequencies.txt"))
    except FileNotFoundError:
        return {}
    for row in rows:
        tid = row.get("trip_id") or ""
        if not tid:
            continue
        windows = out.setdefault(tid, [])
        start, end = _secs(row.get("start_time")), _secs(row.get("end_time"))
        try:
            headway = int((row.get("headway_secs") or "").strip())
        except ValueError:
            continue
        if start is None or end is None or headway <= 0 or end <= start:
            continue
        windows.append((start, end, headway))
    return out


def _expand_frequencies(
    freqs: dict[str, list[tuple[int, int, int]]],
    seqs: dict[str, list[tuple[str, int]]],
    trips_meta: dict[str, tuple[str, str]],
    trip_shape: dict[str, str],
    keep_trips: set[str],
    notes: dict[str, list[list[int]]],
) -> None:
    """Replace every frequencies.txt trip by one trip per start (in place).

    Its stop_times only give the stops and the times between them; the
    trip starts at start_time, then every headway_secs (at least
    FREQUENCY_MIN_HEADWAY_S) while before end_time, as GTFS says for both
    exact_times values. A copy keeps the trip's route, service, shape and
    notes (_trip_calls; its waits are relative to the times),
    and is named <trip id>@<start minute>, so the order stays the same
    for the same feed. A trip of frequencies.txt whose windows give no
    start runs no trip at all: its own times are only a template."""
    for tid in sorted(freqs):
        if tid not in keep_trips:
            continue
        keep_trips.discard(tid)
        pts = seqs.pop(tid, None)
        if not pts:
            continue
        starts: set[int] = set()
        for start, end, headway in freqs[tid]:
            step = max(headway, FREQUENCY_MIN_HEADWAY_S)
            starts.update(t // 60 for t in range(start, end, step))
        # The first departure: a first call from two stands has the later one's
        # minute, and its wait.
        waits = notes[tid][0] if tid in notes else []
        base = pts[0][1] - (waits[1] if waits[:1] == [0] else 0)
        for minute in sorted(starts):
            new = f"{tid}@{minute:04d}"
            seqs[new] = [(p, minute + m - base) for p, m in pts]
            trips_meta[new] = trips_meta[tid]
            if tid in trip_shape:
                trip_shape[new] = trip_shape[tid]
            if tid in notes:
                notes[new] = notes[tid]
            keep_trips.add(new)


# A stop_times.txt row that only sets down (pickup_type 1) or only takes on
# (drop_off_type 1). 2 and 3, by arrangement, are neither.
NO_PICKUP = 1
NO_DROP_OFF = 2


def _trip_calls(
    rows: list[tuple[str, int | None, int | None, int]],
    sid2p: dict[str, str],
    far: dict[str, int] | None = None,
) -> tuple[list[tuple[str, int]], list[list[int]]]:
    """A trip's calls, (stop, minute) each, from its stop_times rows (stop
    id, arrival, departure, NO_PICKUP | NO_DROP_OFF) in order, and its notes,
    the trip row's eighth element ([] when there is nothing to note).

    Consecutive rows of one station are one call: a Volán coach sets down at
    the arrival stand (15:59, pickup_type 1) and takes on at another one
    (16:05). It can be boarded, or left, when any of its rows allows it; it
    leaves at its last boardable row's departure and arrives at its first
    alightable row's arrival. The call's minute is that departure, or the
    arrival where nobody can board: at a set-down-only call and at the last
    one, which is never boarded and needs no note.

    The notes are up to four lists, empty ones at the end left out:
    [position, minutes, ...] of the calls whose arrival is that many minutes
    before their minute (the first call's: the trip's first departure, by
    which realtime feeds name it), the positions with no boarding, those
    with no alighting, and [position, place, ...] of the calls at a platform
    in far (stop id -> place): the one the call's minute is of."""
    far = far or {}
    # [stop, arrival, departure, the first row's departure, what no row
    # allows, the arrival's platform, the departure's]
    calls: list[list] = []
    times = _interpolate_times([(sid, dep) for sid, _arr, dep, _no in rows])
    for (sid, arr, _dep, no), (_sid, dep) in zip(rows, times):
        if dep is None:
            continue
        arr = dep if arr is None else min(arr, dep)
        p = sid2p.get(sid, sid)
        if not calls or calls[-1][0] != p:
            calls.append([p, arr, dep, dep, no, sid, sid])
            continue
        call = calls[-1]
        if call[4] & NO_PICKUP or not no & NO_PICKUP:
            call[2], call[6] = dep, sid
        if call[4] & NO_DROP_OFF and not no & NO_DROP_OFF:
            call[1], call[5] = arr, sid
        call[4] &= no
    pts: list[tuple[str, int]] = []
    waits: list[int] = []
    no_board: list[int] = []
    no_alight: list[int] = []
    places: list[int] = []
    for i, (p, arr, dep, first_dep, no, arr_sid, dep_sid) in enumerate(calls):
        came = arr if i else first_dep
        last = i == len(calls) - 1
        boards = not last and not no & NO_PICKUP
        minute = dep if boards else came
        pts.append((p, minute))
        if i and no & NO_DROP_OFF:
            no_alight.append(i)
        elif came != minute:
            waits += [i, minute - came]
        if not boards and not last:
            no_board.append(i)
        place = far.get(dep_sid if boards else arr_sid)
        if place is not None:
            places += [i, place]
    notes = [waits, no_board, no_alight, places]
    while notes and not notes[-1]:
        notes.pop()
    return pts, notes


# The calendar of a service that calendar.txt does not have.
NO_CALENDAR = ("0000000", "20200101", "20991231")


def _load_parts(
    z: zipfile.ZipFile,
    include_route: RoutePred,
    *,
    prefix: str,
    split_agencies: bool,
    op_id: str,
    op_name: str,
    skip_agency: Callable[[str], bool] | None,
    zpath: Path,
    split_platforms_m: float | None = None,
    place_far_m: float | None = None,
) -> list[dict]:
    version = marked_version(z)

    agencies: dict[str, str] = {}
    try:
        for row in open_csv(z, "agency.txt"):
            aid = row.get("agency_id") or ""
            agencies[aid] = (row.get("agency_name") or aid or op_name).strip()
    except FileNotFoundError:
        pass

    sid2p: dict[str, str] = {}
    sid2n: dict[str, str] = {}
    sid2ll: dict[str, tuple[float, float]] = {}
    for row in open_csv(z, "stops.txt"):
        raw = row.get("stop_id") or ""
        if not raw:
            continue
        sid2p[raw] = parent(raw)
        sid2n[raw] = row.get("stop_name") or ""
        try:
            lat, lon = float(row.get("stop_lat") or ""), float(row.get("stop_lon") or "")
        except ValueError:
            continue
        if -90 <= lat <= 90 and -180 <= lon <= 180 and (lat or lon):
            sid2ll[raw] = (lat, lon)
    # `_12` is a platform suffix only when the parent id is itself a stop.
    # Kecskeméti Kisvasút uses jk_stop_8 / jk_stop_9 as distinct stations.
    for sid, p in list(sid2p.items()):
        if p != sid and p not in sid2n:
            sid2p[sid] = sid

    pname: dict[str, str] = {}
    # A parent's own position if it has one, else its first platform's.
    pll: dict[str, tuple[float, float]] = {}
    for sid, p in sid2p.items():
        pname.setdefault(p, sid2n[sid])
        if sid == p and sid in sid2ll:
            pll[p] = sid2ll[sid]
    for sid, p in sid2p.items():
        if p not in pll and sid in sid2ll:
            pll[p] = sid2ll[sid]
    # Stop number per stop when it is not stop_num(stop id); "" = none.
    pnum: dict[str, str] = {}
    if split_platforms_m:
        _split_platforms(sid2p, sid2n, sid2ll, pname, pll, pnum, split_platforms_m)
    # The platforms the index would put this far from where they are.
    far_ll: list[tuple[float, float]] = []
    far: dict[str, int] = {}
    if place_far_m:
        for sid, ll in sid2ll.items():
            if _meters(ll, pll[sid2p[sid]]) > place_far_m:
                far[sid] = len(far_ll)
                far_ll.append(ll)

    routes: dict[str, str] = {}
    route_types: dict[str, int] = {}
    route_agency: dict[str, str] = {}
    keep_routes: set[str] = set()
    # GTFS lets routes.txt leave agency_id out when agency.txt names one
    # agency: those routes are that agency's, not op_name's, so a filter
    # by agency (build_city_index "agencies") still finds them.
    only_agency = next(iter(agencies)) if len(agencies) == 1 else None
    for row in open_csv(z, "routes.txt"):
        rid = row.get("route_id") or ""
        if not rid:
            continue
        short = (row.get("route_short_name") or "").strip() or (row.get("route_long_name") or "").strip()
        aid = row.get("agency_id") or ""
        if not aid and only_agency is not None:
            aid = only_agency
        aname = agencies.get(aid, aid or op_name)
        if skip_agency and skip_agency(aname):
            continue
        if not include_route(short, aname, aid):
            continue
        routes[rid] = short
        try:
            route_types[rid] = int(row.get("route_type") or 3)
        except ValueError:
            route_types[rid] = 3
        route_agency[rid] = aid
        keep_routes.add(rid)

    trips_meta: dict[str, tuple[str, str]] = {}
    trip_shape: dict[str, str] = {}
    keep_trips: set[str] = set()
    for row in open_csv(z, "trips.txt"):
        rid = row.get("route_id") or ""
        tid = row.get("trip_id") or ""
        if not tid:
            continue
        trips_meta[tid] = (rid, row.get("service_id") or "")
        if row.get("shape_id"):
            trip_shape[tid] = row["shape_id"]
        if rid in keep_routes:
            keep_trips.add(tid)

    cal: dict[str, list[str]] = {}
    try:
        for row in open_csv(z, "calendar.txt"):
            sid = row.get("service_id") or ""
            if not sid:
                continue
            # Values as a spreadsheet export writes them (" 1"): stripped, one
            # character per day, seven days; the card reads days.charAt(dow).
            days = "".join(
                ((row.get(d) or "").strip()[:1] or "0")
                for d in (
                    "monday",
                    "tuesday",
                    "wednesday",
                    "thursday",
                    "friday",
                    "saturday",
                    "sunday",
                )
            )
            cal[sid] = [
                days,
                (row.get("start_date") or "").strip() or "20200101",
                (row.get("end_date") or "").strip() or "20991231",
            ]
    except FileNotFoundError:
        pass

    ex_add: dict[str, list[str]] = defaultdict(list)
    ex_rem: dict[str, list[str]] = defaultdict(list)
    try:
        for row in open_csv(z, "calendar_dates.txt"):
            sid = row.get("service_id") or ""
            date = (row.get("date") or "").strip()
            if not sid or not date:
                continue
            kind = (row.get("exception_type") or "").strip()
            if kind == "1":
                ex_add[sid].append(date)
            elif kind == "2":
                ex_rem[sid].append(date)
    except FileNotFoundError:
        pass

    seqs: dict[str, list[tuple[str, int]]] = {}
    notes: dict[str, list[list[int]]] = {}

    def flush(tid: str, rows: list[tuple[str, int | None, int | None, int]]) -> None:
        if tid not in keep_trips or not rows:
            return
        pts, noted = _trip_calls(rows, sid2p, far)
        if len(pts) >= 2:
            seqs[tid] = pts
            if noted:
                notes[tid] = noted

    timed: list[tuple[str, int, str, int | None, int | None, int]] = []
    for row in open_csv(z, "stop_times.txt"):
        tid = row.get("trip_id") or ""
        if tid not in keep_trips:
            continue
        try:
            seqn = int(row["stop_sequence"]) if row.get("stop_sequence") not in (None, "") else 10**9
        except (TypeError, ValueError):
            seqn = 10**9
        timed.append(
            (
                tid,
                seqn,
                row.get("stop_id") or "",
                hm(row.get("arrival_time")),
                hm(row.get("departure_time") or row.get("arrival_time")),
                (NO_PICKUP if (row.get("pickup_type") or "").strip() == "1" else 0)
                | (NO_DROP_OFF if (row.get("drop_off_type") or "").strip() == "1" else 0),
            )
        )
    timed.sort(key=lambda x: (x[0], x[1]))
    cur: str | None = None
    seq: list[tuple[str, int | None, int | None, int]] = []
    for tid, _seqn, *call in timed:
        if cur is None:
            cur = tid
        if tid != cur:
            flush(cur, seq)
            seq = []
            cur = tid
        seq.append(tuple(call))
    if cur:
        flush(cur, seq)
    freqs = _frequencies(z)
    if freqs:
        _expand_frequencies(freqs, seqs, trips_meta, trip_shape, keep_trips, notes)

    shapes: dict[str, str] = {}
    if any(tid in trip_shape for tid in keep_trips):
        zp = Path(zpath)
        try:
            st = zp.stat()
            # The file, not its name: a zip renamed into place after its
            # build (update_volan_index) still hits the memo.
            memo = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
        except OSError:
            memo = None
        shapes = load_shapes(z, memo)

    def pack(op: str, name: str, trip_ids: Iterable[str]) -> dict:
        used_p: set[str] = set()
        used_s: set[str] = set()
        chosen = []
        never = 0
        for tid in trip_ids:
            pts = seqs.get(tid)
            if not pts:
                continue
            sid = trips_meta[tid][1]
            if never_runs(cal.get(sid, NO_CALENDAR), ex_add.get(sid)):
                never += 1
                continue
            chosen.append(tid)
            used_s.add(trips_meta[tid][1])
            for p, _m in pts:
                used_p.add(p)
        if never:
            print(f"warn {op}: {never} trips have no day they run on; left out", file=sys.stderr)
        pre = prefix
        parents = sorted(used_p, key=lambda p: (pname.get(p, ""), p))
        p_ix = {p: i for i, p in enumerate(parents)}
        services = sorted(used_s)
        s_ix = {s: i for i, s in enumerate(services)}
        trip_rows = []
        shape_list: list[str] = []
        shape_ix: dict[str, int] = {}
        # Only the far platforms its trips call at.
        places = sorted({n for tid in chosen for at in notes.get(tid, [])[3:] for n in at[1::2]})
        place_ix = {n: i for i, n in enumerate(places)}

        def with_places(tid: str) -> list[list[int]]:
            kept = notes[tid]
            if len(kept) < 4:
                return kept
            return [*kept[:3], [place_ix[v] if k % 2 else v for k, v in enumerate(kept[3])]]

        for tid in chosen:
            rid, sid = trips_meta[tid]
            pts = seqs[tid]
            enc = shapes.get(trip_shape.get(tid, ""), "")
            ref = -1
            if enc:
                ref = shape_ix.get(enc, -1)
                if ref < 0:
                    ref = shape_ix[enc] = len(shape_list)
                    shape_list.append(enc)
            trip_rows.append(
                [
                    s_ix[sid],
                    routes[rid],
                    [p_ix[p] for p, _m in pts],
                    [m for _p, m in pts],
                    # Tram, trolleybus and ferry rows must not be matched as buses.
                    route_types.get(rid, 3),
                    ref,
                    # The feed's own trip_id: GTFS-Realtime trip updates and
                    # vehicle positions name the trip by it (realtime.py).
                    tid,
                    # _trip_calls' notes, for a trip that has any.
                    *([with_places(tid)] if tid in notes else []),
                ]
            )
        coords: list[int] = []
        for p in parents:
            ll = pll.get(p)
            coords.extend((round(ll[0] * 1e5), round(ll[1] * 1e5)) if ll else (0, 0))
        cal_rows = []
        add_rows = []
        rem_rows = []
        for sid in services:
            days, start, end = cal.get(sid, NO_CALENDAR)
            cal_rows.append([days, start, end])
            add_rows.append(ex_add.get(sid, []))
            rem_rows.append(ex_rem.get(sid, []))
        return {
            "op_id": op,
            "op_name": name,
            "feed": version,
            "s": [[pre + p, pname.get(p, p), pnum[p] if p in pnum else stop_num(p)] for p in parents],
            # lat, lon per stop as integers of 1e-5 degrees; 0, 0 = unknown.
            "g": coords,
            "pp": [round(v * 1e5) for n in places for v in far_ll[n]],
            "shapes": shape_list,
            "c": cal_rows,
            "a": add_rows,
            "r": rem_rows,
            "t": trip_rows,
        }

    # keep_trips is a set: its order changes with PYTHONHASHSEED. Trip ids in
    # order make the same feed give the same index (and shapes folder), so
    # the weekly release sees no change where there is none.
    trip_order = sorted(keep_trips)
    if not split_agencies:
        oid = op_id or slug(op_name or Path(zpath).stem)
        oname = op_name or agencies.get(next(iter(agencies), ""), oid)
        return [pack(oid, oname, trip_order)]

    by_agency: dict[str, list[str]] = defaultdict(list)
    for tid in trip_order:
        rid = trips_meta[tid][0]
        by_agency[route_agency.get(rid, "")].append(tid)
    parts = []
    for aid, tids in sorted(by_agency.items()):
        aname = agencies.get(aid, aid or op_name or "Helyi")
        oid = slug(aname)
        if oid in {"helykozi-busz", "mav-szemelyszallitasi-zrt"}:
            continue
        display = aname
        if " - " in display:
            display = display.split(" - ", 1)[1]
        if oid == "volanbusz":
            oid = "volan-helyi"
            display = "Volán helyi"
        elif not oid.startswith("volan-"):
            # Keep municipal ids (szeged, pecs, …) unique when Volán local
            # agencies reuse the city name.
            oid = "volan-" + oid
        packed = pack(oid, display, tids)
        packed["s"] = [[f"{oid}:{row[0]}", row[1], row[2]] for row in packed["s"]]
        if packed["t"]:
            parts.append(packed)
    return parts


# running_trips' last day of a service that never runs: before any other.
NEVER = "00000000"


def never_runs(row: Iterable | None, added: Iterable | None) -> bool:
    """Whether a service has no day at all: its calendar row (weekdays,
    start, end) names no weekday and no date is added to it. Szeged's zip of
    December 2026 has a fourteenth of its trips on such services."""
    days = str((list(row or []) or [""])[0])
    return bool(days) and set(days) == {"0"} and not any(added or [])


def day_trips(idx: dict) -> list[list]:
    """The trips of an index or part that have a day they run on: all of an
    index built here, not of one from before those were left out (pack). A
    rebuild has not lost the others."""
    cal, added = idx.get("c") or [], idx.get("a") or []
    idle = {i for i, row in enumerate(cal) if never_runs(row, added[i] if i < len(added) else [])}
    trips = idx.get("t") or []
    return [t for t in trips if t[0] not in idle] if idle else list(trips)


def running_trips(idx: dict, today: str | None = None) -> list[list]:
    """The trips of an index or part whose own service still runs on or
    after today (calendar_end() of that one service; unknown counts as
    running, a service that never runs does not: never_runs). A feed with a
    summer and an autumn service keeps the summer trips after the summer
    ended: they are not trips a rebuild can lose."""
    today = today or date.today().strftime("%Y%m%d")
    cal = idx.get("c") or []
    added = idx.get("a") or []
    ends: dict[int, str] = {}
    out = []
    for t in idx.get("t") or []:
        sv = t[0]
        if sv not in ends:
            ok = isinstance(sv, int) and 0 <= sv < len(cal)
            row, plus = cal[sv] if ok else None, added[sv] if ok and sv < len(added) else []
            ends[sv] = NEVER if ok and never_runs(row, plus) else calendar_end({"c": [row] if ok else [], "a": [plus]})
        if not ends[sv] or ends[sv] >= today:
            out.append(t)
    return out


# Below this many trips a guard has nothing meaningful to compare.
GUARD_MIN_TRIPS = 50
# When the running trips of a previous index are less than this share of all
# its trips, its calendar has mostly ended (see guard_basis).
GUARD_RUNNING_SHARE = 0.25
# The share of those few running trips a rebuild must then keep.
GUARD_ENDING_KEEP = 0.9


def guard_basis(running: int, total: int, ratio: float) -> tuple[bool, float]:
    """How a rebuild is compared with the previous index (or feed):
    (on the trips that still run, on both sides, rather than on all trips;
    the share of that yardstick the rebuild must keep).

    Running trips whenever at least GUARD_MIN_TRIPS still run, so a feed
    whose summer service ended keeps its autumn trips as the yardstick and
    is not refused for the summer, however long the summer was. When those
    are only a small part of the whole (under GUARD_RUNNING_SHARE), the
    calendar has mostly ended and a truncated feed must not pass, when the
    guard matters most: the rebuild has to keep GUARD_ENDING_KEEP of them
    rather than ratio. A rebuild is then either the same remaining
    services or a new period, larger still. Under GUARD_MIN_TRIPS running,
    all trips, as before the per-trip count."""
    if running < GUARD_MIN_TRIPS:
        return False, ratio
    if running < total * GUARD_RUNNING_SHARE:
        return True, max(ratio, GUARD_ENDING_KEEP)
    return True, ratio


def existing_trips(out: Path, today: str | None = None) -> tuple[int, int] | None:
    """(trips whose service still runs, all that have a day) of an existing
    index; None when there is no readable index."""
    idx = _read_index(out)
    if idx is None:
        return None
    try:
        return len(running_trips(idx, today)), len(day_trips(idx))
    except (IndexError, TypeError):
        return None


def _read_index(out: Path) -> dict | None:
    if not out.exists():
        return None
    try:
        with gzip.open(out, "rt", encoding="utf-8") as fh:
            idx = json.load(fh)
    except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError, gzip.BadGzipFile):
        return None
    return idx if isinstance(idx, dict) else None


def read_index(out: Path) -> dict | None:
    """An existing index as a dict; None when there is none or it does not
    read. For a caller that asks several questions of one index (the city
    guards), so the file is read once."""
    return _read_index(out)


def operator_stats(out: Path) -> dict[str, tuple[int, str]] | None:
    """(trips, last service day YYYYMMDD or "") per operator id of an
    existing index with operators; None when there is no readable index. A
    trip belongs to the operator of its first stop, one without a day it
    runs on (day_trips) is not counted; the last service day
    follows calendar_end() over the services the operator's trips use."""
    idx = _read_index(out)
    return None if idx is None else operator_stats_of(idx)


def operator_stats_of(idx: dict) -> dict[str, tuple[int, str]] | None:
    """operator_stats() of an index already read; None when it is not one."""
    try:
        ops = idx.get("o") or []
        stops = idx.get("s") or []
        cal = idx.get("c") or []
        added = idx.get("a") or []
        counts: dict[str, int] = defaultdict(int)
        services: dict[str, set[int]] = defaultdict(set)
        for t in day_trips(idx):
            op = ops[stops[t[2][0]][3]][0]
            counts[op] += 1
            services[op].add(t[0])
        out_stats: dict[str, tuple[int, str]] = {}
        for op, n in counts.items():
            ix = sorted(i for i in services[op] if isinstance(i, int) and 0 <= i < len(cal))
            end = calendar_end({
                "c": [cal[i] for i in ix],
                "a": [added[i] if i < len(added) else [] for i in ix],
            })
            out_stats[op] = (n, end)
        return out_stats
    except (IndexError, KeyError, TypeError):
        return None


def _index_shapes_reader(path: Path, idx: dict) -> Callable[[int], str | None]:
    """Shape id -> encoded shape of an index's sharded shapes folder (next
    to the index, as write_shapes puts it); None for one that cannot be read."""
    sh = idx.get("sh") if isinstance(idx.get("sh"), dict) else {}
    folder = path.parent / str(sh.get("dir") or "")
    n = sh.get("n")
    shards: dict[int, list | None] = {}

    def shape(ix: int) -> str | None:
        if not sh.get("dir") or not isinstance(n, int) or n <= 0 or not isinstance(ix, int) or ix < 0:
            return None
        k = ix % n
        if k not in shards:
            try:
                body = json.loads(gzip.decompress((folder / f"{k:02d}.json.gz").read_bytes()))
                shards[k] = body.get("p") if isinstance(body, dict) and isinstance(body.get("p"), list) else None
            except (OSError, EOFError, ValueError):
                shards[k] = None
        got = shards[k]
        pos = ix // n
        return got[pos] if got is not None and pos < len(got) and isinstance(got[pos], str) else None

    return shape


def index_parts(path: Path, op_ids: Iterable[str]) -> list[dict] | None:
    """The parts of the operators op_ids in an existing index with
    operators, packed as load_parts packs them, so that write_index puts
    them back as they were: one part per operator, with its stops, their
    coordinates, its services, trips, shapes (from the index's shapes
    folder next to it) and feed_version. An operator the index lacks has
    no part. None when the index does not read, or one of the trips names a
    shape its folder does not have (the timetable would lose its lines)."""
    idx = _read_index(path)
    if idx is None:
        return None
    wanted = set(op_ids)
    try:
        ops = idx.get("o") or []
        stops = idx["s"]
        coords = idx.get("g") or []
        cal, added, removed = idx["c"], idx.get("a") or [], idx.get("r") or []
        versions = {}
        for item in str(idx.get("feed") or "").split(";"):
            op, sep, version = item.partition(":")
            if sep and op:
                versions[op] = version
        trips_of: dict[int, list] = defaultdict(list)
        for t in idx.get("t") or []:
            op_ix = stops[t[2][0]][3]
            if ops[op_ix][0] in wanted:
                trips_of[op_ix].append(t)
        shape = _index_shapes_reader(path, idx)
        parts = []
        for op_ix in sorted(trips_of):
            trips = trips_of[op_ix]
            own = [i for i, row in enumerate(stops) if row[3] == op_ix]
            s_map = {i: n for n, i in enumerate(own)}
            services = sorted({t[0] for t in trips})
            c_map = {sv: n for n, sv in enumerate(services)}
            shape_ids = sorted({t[5] for t in trips if len(t) > 5 and isinstance(t[5], int) and t[5] >= 0})
            encoded = [shape(i) for i in shape_ids]
            if any(e is None for e in encoded):
                return None
            sh_map = {i: n for n, i in enumerate(shape_ids)}
            rows = []
            for t in trips:
                row = [c_map[t[0]], t[1], [s_map[p] for p in t[2]], t[3], *t[4:]]
                if len(t) > 5:
                    row[5] = sh_map.get(t[5], -1) if isinstance(t[5], int) and t[5] >= 0 else -1
                rows.append(row)
            oid, name = ops[op_ix][0], ops[op_ix][1]
            parts.append({
                "op_id": oid,
                "op_name": name,
                "feed": versions.get(oid, ""),
                # A stop's feed id (its fifth element) stays with it.
                "s": [[*stops[i][:3], *stops[i][4:5]] for i in own],
                "g": [v for i in own for v in coords[2 * i:2 * i + 2]] if len(coords) == 2 * len(stops) else [],
                "shapes": encoded,
                "c": [cal[sv] for sv in services],
                "a": [added[sv] if sv < len(added) else [] for sv in services],
                "r": [removed[sv] if sv < len(removed) else [] for sv in services],
                "t": rows,
            })
        return parts
    except (IndexError, KeyError, TypeError):
        return None


def operator_running_trips(out: Path, today: str | None = None) -> dict[str, int] | None:
    """Trips per operator id of an existing index whose own service still
    runs (running_trips); None when there is no readable index."""
    idx = _read_index(out)
    return None if idx is None else operator_running_trips_of(idx, today)


def operator_running_trips_of(idx: dict, today: str | None = None) -> dict[str, int] | None:
    """operator_running_trips() of an index already read; None when it is
    not one."""
    try:
        ops = idx.get("o") or []
        stops = idx.get("s") or []
        counts: dict[str, int] = defaultdict(int)
        for t in running_trips(idx, today):
            counts[ops[stops[t[2][0]][3]][0]] += 1
        return dict(counts)
    except (IndexError, KeyError, TypeError):
        return None


def operator_calendars(idx: dict | None) -> dict[str, dict]:
    """Operator id -> its services in an index already read, as early_start
    takes them: the index's calendar columns, and of each of the operator's
    trips only the service. {} without an index that reads."""
    try:
        idx = idx or {}
        ops, stops = idx.get("o") or [], idx.get("s") or []
        out: dict[str, dict] = {}
        for t in idx.get("t") or []:
            op = ops[stops[t[2][0]][3]][0]
            if op not in out:
                out[op] = {**{key: idx.get(key) or [] for key in "car"}, "t": []}
            out[op]["t"].append(t[:1])
        return out
    except (IndexError, KeyError, TypeError):
        return {}


def operator_trips(out: Path) -> dict[str, int] | None:
    """Trips per operator id of an existing index with operators; None when
    there is no readable index. A trip belongs to the operator of its first stop."""
    stats = operator_stats(out)
    return None if stats is None else {op: n for op, (n, _end) in stats.items()}


def shapes_stem(out: Path) -> str:
    """'volan' for volan-index.json.gz; the shapes folder is named after it."""
    name = out.name
    for suffix in ("-index.json.gz", ".json.gz"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name.split(".")[0]


def write_shapes(shapes: list[str], out: Path) -> dict | None:
    """Write shapes into <stem>-shapes-<hash>/NN.json.gz next to the index.

    The folder name carries a content hash, so an index and its shapes are
    swapped atomically: the folder exists before the index points at it.
    Shard k holds the shapes with id % n == k, at position id // n.
    """
    if not shapes:
        return None
    digest = hashlib.sha1("\n".join(shapes).encode("utf-8")).hexdigest()[:10]
    name = f"{shapes_stem(out)}-shapes-{digest}"
    final = out.parent / name
    if not final.is_dir():
        tmp = Path(tempfile.mkdtemp(prefix=name + ".", dir=str(out.parent)))
        try:
            for k in range(SHAPE_SHARDS):
                body = json.dumps({"v": 1, "p": shapes[k::SHAPE_SHARDS]}, separators=(",", ":"))
                (tmp / f"{k:02d}.json.gz").write_bytes(gzip.compress(body.encode("utf-8"), 9, mtime=0))
            os.chmod(tmp, 0o755)
            os.replace(tmp, final)
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            raise
    return {"dir": name, "n": SHAPE_SHARDS}


def prune_shapes(out: Path, keep: str | None, grace_s: float = SHAPES_GRACE_S,
                 now: float | None = None) -> None:
    """Drop shapes folders the index no longer uses, grace_s after it stopped.

    The first prune that finds a folder unused marks it (SHAPES_RETIRED);
    a later one past the grace removes it. Interrupted temp folders
    (write_shapes' mkdtemp, _copy_shapes' .copy) go at once, and so does
    everything with grace_s 0 (a copy nobody serves).
    """
    prefix = shapes_stem(out) + "-shapes-"
    now = time.time() if now is None else now
    for entry in out.parent.glob(prefix + "*"):
        if not entry.is_dir():
            continue
        marker = entry / SHAPES_RETIRED
        if entry.name == keep:
            # In use again (an index rolled back to these shapes).
            marker.unlink(missing_ok=True)
            continue
        if grace_s <= 0 or "." in entry.name[len(prefix):]:
            shutil.rmtree(entry, ignore_errors=True)
            continue
        try:
            retired = marker.stat().st_mtime
        except FileNotFoundError:
            try:
                marker.touch()
            except OSError:
                # Cannot say when it retired: drop it, as before the grace.
                shutil.rmtree(entry, ignore_errors=True)
            continue
        except OSError:
            continue
        if now - retired >= grace_s:
            shutil.rmtree(entry, ignore_errors=True)


def index_shapes(path: Path) -> str | None:
    """Shapes folder an index file points at, read from the start of the file."""
    try:
        with gzip.open(path, "rb") as fh:
            head = fh.read(256)
    except (OSError, EOFError):
        return None
    m = re.search(rb'"sh":\{"dir":"([A-Za-z0-9_.-]+)"', head)
    return m.group(1).decode("ascii") if m else None


_YMD = re.compile(r"\d{8}")


def calendar_end(part: dict) -> str:
    """Last service day (YYYYMMDD) a part can run on: the latest calendar.txt
    end_date of a service with any weekday set, or the latest added
    calendar_dates.txt date. "" when the feed carries no calendar at all."""
    end = ""
    for row in part.get("c") or []:
        if len(row) >= 3 and set(str(row[0])) != {"0"} and _YMD.fullmatch(str(row[2])) and row[2] > end:
            end = row[2]
    for dates in part.get("a") or []:
        for d in dates or []:
            if _YMD.fullmatch(str(d)) and d > end:
                end = d
    return end


def calendar_start(part: dict, today: str | None = None) -> str:
    """First service day (YYYYMMDD) a part still runs on from today
    (default: the date today): the earliest calendar.txt start_date of a
    service with any weekday set, or the earliest added calendar_dates.txt
    date from today on, among the services whose calendar_end is today or
    later; a service that already ended does not count. "" when none."""
    today = today or date.today().strftime("%Y%m%d")
    cal, added = part.get("c") or [], part.get("a") or []
    days: list[str] = []
    for sv, row in enumerate(cal):
        plus = (added[sv] if sv < len(added) else []) or []
        if calendar_end({"c": [row], "a": [plus]}) < today:
            continue
        if len(row) >= 3 and set(str(row[0])) != {"0"} and _YMD.fullmatch(str(row[1])):
            days.append(str(row[1]))
        days += [str(d) for d in plus if _YMD.fullmatch(str(d)) and str(d) >= today]
    return min(days) if days else ""


# A zip put up before it begins is told from a cut by its trips per day
# (early_start): on a day before it begins it runs less than EARLY_THIN of
# the previous index's trips, and within EARLY_DAYS days, once it has begun,
# at least EARLY_FULL of them. A holiday can be as thin (small towns have no
# service at Christmas): it is not taken for such a day when the new zip ran
# in full in the EARLY_PAST days before. A zip none of which runs yet is
# early however far off it begins.
EARLY_THIN = 0.25
EARLY_FULL = 0.5
EARLY_DAYS = 35
EARLY_PAST = 28


def _date(day: object) -> date | None:
    text = str(day)
    try:
        return date(int(text[:4]), int(text[4:6]), int(text[6:])) if _YMD.fullmatch(text) else None
    except ValueError:
        return None


def service_days(part: dict, sv: int, first: date, days: int) -> set[int]:
    """The days service sv of a part (or index) runs on, as offsets from
    first, within days days of it."""
    def column(key: str) -> set[int]:
        rows = part.get(key) or []
        dates = (_date(d) for d in (rows[sv] if sv < len(rows) else None) or [])
        return {n for d in dates if d is not None and 0 <= (n := (d - first).days) < days}

    cal = part.get("c") or []
    mask, start, end = (list(cal[sv]) + ["", "", ""])[:3] if 0 <= sv < len(cal) else ("", "", "")
    since, last = _date(start), _date(end)
    runs: set[int] = set()
    if since is not None and last is not None and len(str(mask)) == 7:
        weekday = first.weekday()
        runs = {n for n in range(max(0, (since - first).days), min(days, (last - first).days + 1))
                if str(mask)[(weekday + n) % 7] == "1"}
    return (runs - column("r")) | column("a")


# A service of days listed one by one (calendar_dates.txt alone) that runs on
# fewer is that of a few special days, not of the timetable. One of weekdays
# from a day to another is the timetable's, however short (28 to 31 December),
# and so is any of a feed without such ones; that of a single day never is.
LASTING_DAYS = 5
AHEAD_DAYS = 14


def _day_trips(parts: list[dict], first: date, days: int, lasting: bool = False) -> list[int]:
    """How many trips of parts run on each of the days days from first; with
    lasting only those of the timetable's services (LASTING_DAYS, looked for
    AHEAD_DAYS further)."""
    out = [0] * days
    for part in parts:
        weekly = {sv for sv, (weekdays, *_range) in enumerate(part.get("c") or []) if "1" in weekdays}
        for sv, n in Counter(t[0] for t in part.get("t") or []).items():
            runs = list(service_days(part, sv, first, days + (AHEAD_DAYS if lasting else 0)))
            if lasting and len(runs) < (LASTING_DAYS if weekly and sv not in weekly else 2):
                continue
            for day in runs:
                if day < days:
                    out[day] += n
    return out


def early_start(new: list[dict], old: dict, today: str) -> tuple[str, list[str]]:
    """(the day (YYYYMMDD) the timetable in new begins, the days from today
    before it that old, the previous index or its part, runs and new does
    not yet), for a zip put up before it begins; ("", []) for one that runs.

    Not calendar_start alone: one small service already valid (a night
    line, an all-year or weekend calendar, one special day) or a start_date
    whose first days calendar_dates.txt removes would make the whole zip
    look current. Each day is compared with the same kind of day (workday,
    Saturday, Sunday): a day new hardly runs (EARLY_THIN) is before its
    begin when it did not run in full on such a day until then and does on
    a later one. Without a later one it is a cut, for the guards to judge.
    A full workday is a begin only by services that go on running
    (LASTING_DAYS): the own service of a special day or of a few, of any
    size, is not (but in a feed with a service for each day, where every day
    would be one). A Saturday or Sunday is not before the begin either once
    new ran in full on a workday: with a start_date a few days back it is the
    first of its kind, and a holiday. (Not the other way round: a weekend
    service valid already says nothing of the workdays.)"""
    base = _date(today)
    if base is None:
        return "", []
    start = min((day for day in (calendar_start(p, today) for p in new) if day), default="")
    begins = _date(start)
    wait = (begins - base).days if begins is not None else 0
    span = max(EARLY_DAYS + 1, wait)

    def kind(n: int) -> int:
        return max(4, (base + timedelta(days=n)).weekday())

    # Both lists begin EARLY_PAST days before today.
    since = base - timedelta(days=EARLY_PAST)
    had = _day_trips([old], since, EARLY_PAST + span)
    has = _day_trips(new, since, EARLY_PAST + span)
    lasting = _day_trips(new, since, EARLY_PAST + span, lasting=True)
    if sum(lasting) * 2 < sum(has):
        lasting = has

    def began(days: list[int], full: float) -> int:
        """The first of days on which new runs in full, span for none."""
        return next((m for m in days if lasting[EARLY_PAST + m] >= full), span)

    # The first workday new ran in full: with EARLY_FULL of the previous
    # index's fullest one, not of a day between holidays.
    workdays = [m for m in range(-EARLY_PAST, EARLY_DAYS + 1) if kind(m) == 4]
    most = max(had[EARLY_PAST + m] for m in workdays)
    ran = began(workdays, most * EARLY_FULL) if most else span

    early = []
    for n in range(span):
        runs = had[EARLY_PAST + n]
        if not runs:
            continue
        full = runs * EARLY_FULL
        if n >= wait:
            if has[EARLY_PAST + n] >= runs * EARLY_THIN:
                continue
            alike = [m for m in range(-EARLY_PAST, EARLY_DAYS + 1) if kind(m) == kind(n)]
            if (kind(n) > 4 and ran < n) or began([m for m in alike if m < n], full) < n \
                    or not any(has[EARLY_PAST + m] >= full for m in alike if m > n):
                continue
        early.append(n)
    first = max(wait, early[-1] + 1 if early else 0)
    return ((base + timedelta(days=first)).strftime("%Y%m%d") if first else "",
            [(base + timedelta(days=n)).strftime("%Y%m%d") for n in early])


# An operator's timetable has ended when next to none of it runs any more
# (operator_ends), even if a few trips go on: Kaposvár's of October 2026 ran
# to the 31st, one Sunday trip to 6 December. A weekend (TAIL_DAYS) without
# much service before the calendar's end is not such an end.
TAIL_DAYS = 2
# The end is looked for this many days ahead; a timetable that still runs
# then has its calendar's.
ENDS_WITHIN = 400


def operator_ends(idx: dict, today: str) -> dict[str, str]:
    """Operator id -> the last day (YYYYMMDD) its timetable in an index
    already read runs: the last day with at least EARLY_THIN of the trips of
    its fullest day around today (EARLY_PAST days before to EARLY_DAYS
    after), so it is the same for the same zip some weeks after that day
    too; its last service day (calendar_end) when that is no more than
    TAIL_DAYS later, or nothing runs around today. Without those that have
    no calendar end."""
    ends = {op: end for op, (_trips, end) in (operator_stats_of(idx) or {}).items() if end}
    base = _date(today)
    if base is None:
        return ends
    first = base - timedelta(days=EARLY_PAST)
    for op, part in operator_calendars(idx).items():
        last = _date(ends.get(op))
        if last is None or last < first:
            continue
        days = min((last - first).days + 1, ENDS_WITHIN)
        trips = _day_trips([part], first, days)
        most = max(trips[:EARLY_PAST + EARLY_DAYS + 1])
        if not most:
            continue
        end = max(n for n, runs in enumerate(trips) if runs >= most * EARLY_THIN)
        if days - 1 - end > TAIL_DAYS:
            ends[op] = (first + timedelta(days=end)).strftime("%Y%m%d")
    return ends


def stale_parts(parts: list[dict], today: str | None = None) -> list[tuple[str, str]]:
    """(op_id, last service day) of the parts whose calendar ended before today."""
    today = today or date.today().strftime("%Y%m%d")
    out = []
    for part in parts:
        end = calendar_end(part)
        if end and end < today:
            out.append((part["op_id"], end))
    return out


def write_index(
    parts: list[dict],
    out: Path,
    *,
    with_operators: bool,
    schema: int = INDEX_SCHEMA,
    today: str | None = None,
    guard_total: bool = True,
    aliases: dict[str, str] | None = None,
) -> dict:
    """Merge operator parts into one gzipped compact index (and its shapes).

    aliases: old stop id -> the id of the stop that took its place (the city
    index's renumbered stops, build_city_index.stop_aliases), written as
    "al", [old id, stop index] rows in that order, so a card saved with the
    old id finds the stop. One whose stop is not in the index is left out.
    A part's stop row may carry a fourth element, the feed's own stop id of
    a stop that kept an old id (build_city_index.keep_stop_ids): with
    operators it is written as the stop's fifth element, after the operator.

    Refuses an index built from a feed whose calendar already ended (a stale
    zip the publisher forgot): the card would show a timetable nothing runs
    on. With guard_total, also one that would lose most of the trips of the
    one in place. The city index passes guard_total=False: guard_feeds()
    compares it feed by feed, counting only what still runs and honouring
    HUNGARIAN_TRANSPORT_ALLOW_MISSING, so feeds whose calendars end together
    (at year end) do not freeze it.
    """
    stale = stale_parts(parts, today)
    if stale:
        raise IndexGuardError(
            f"refusing to write {out.name}: calendar ended for "
            + ", ".join(f"{op} ({end[:4]}-{end[4:6]}-{end[6:]})" for op, end in stale)
        )
    ops: list[tuple[str, str]] = []
    seen_op: dict[str, int] = {}
    all_s: list[list] = []
    all_g: list[int] = []
    all_pp: list[int] = []
    all_c: list = []
    all_a: list = []
    all_r: list = []
    all_t: list = []
    all_shapes: list[str] = []
    shape_seen: dict[str, int] = {}
    feeds: list[str] = []
    for part in parts:
        oid = part["op_id"]
        if oid not in seen_op:
            seen_op[oid] = len(ops)
            ops.append((oid, part["op_name"]))
        op_ix = seen_op[oid]
        s_off = len(all_s)
        c_off = len(all_c)
        for row in part["s"]:
            if with_operators:
                # A stop that kept an old id (build_city_index
                # keep_stop_ids) brings the feed's own id as a fifth element:
                # realtime feeds name the stop by that one.
                all_s.append([row[0], row[1], row[2], op_ix, *row[3:4]])
            else:
                all_s.append([row[0], row[1], row[2]])
        g = part.get("g") or []
        all_g.extend(g if len(g) == 2 * len(part["s"]) else [0, 0] * len(part["s"]))
        pp_off = len(all_pp) // 2
        all_pp.extend(part.get("pp") or [])
        remap = []
        for enc in part.get("shapes") or []:
            ix = shape_seen.get(enc)
            if ix is None:
                ix = shape_seen[enc] = len(all_shapes)
                all_shapes.append(enc)
            remap.append(ix)
        all_c.extend(part["c"])
        all_a.extend(part["a"])
        all_r.extend(part["r"])
        for t in part["t"]:
            row = [t[0] + c_off, t[1], [p + s_off for p in t[2]], t[3], *t[4:5]]
            if len(t) > 5:
                row.append(remap[t[5]] if t[5] is not None and t[5] >= 0 else -1)
            noted = t[7] if len(t) > 7 else None
            if noted and len(noted) > 3 and pp_off:
                noted = [*noted[:3], [v + pp_off if k % 2 else v for k, v in enumerate(noted[3])]]
            if len(t) > 6 and (t[6] or noted):
                row.append(str(t[6] or ""))
            if noted:
                row.append(noted)
            all_t.append(row)
        if part.get("feed"):
            feeds.append(f"{oid}:{part['feed']}")
    # The summer trips of a feed are not lost when the summer is over: the
    # comparison is on the trips that still run, on both sides, unless only
    # a handful of the previous ones do, then on all (guard_basis).
    prev = existing_trips(out, today) if guard_total else None
    if prev is not None:
        on_running, keep = guard_basis(*prev, 0.5)
        if on_running:
            had, what = prev[0], "running trips"
            has = len(running_trips({"c": all_c, "a": all_a, "t": all_t}, today))
        else:
            had, has, what = prev[1], len(day_trips({"c": all_c, "a": all_a, "t": all_t})), "trips"
        if had >= GUARD_MIN_TRIPS and has < had * keep:
            raise IndexGuardError(
                f"refusing to replace {out.name}: {has} {what} vs previous {had}"
            )
    sh = write_shapes(all_shapes, out)
    # "v" and "sh" first: index_schema() and index_shapes() read only the head.
    idx: dict = {"v": schema}
    if sh:
        idx["sh"] = sh
    idx.update({
        "feed": ";".join(feeds),
        "s": all_s,
        "g": all_g,
        "c": all_c,
        "a": all_a,
        "r": all_r,
        "t": all_t,
    })
    if all_pp:
        idx["pp"] = all_pp
    if aliases:
        at = {row[0]: i for i, row in enumerate(all_s)}
        rows = [[old, at[new]] for old, new in aliases.items() if new in at and old not in at]
        if rows:
            idx["al"] = rows
    # "o" last: the integration's sensor (timetables.scan_index) streams the
    # index and reads the operators from its tail.
    if with_operators:
        idx["o"] = [[oid, name] for oid, name in ops]
    raw = json.dumps(idx, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(gzip.compress(raw, compresslevel=9, mtime=0))
    tmp.replace(out)
    prune_shapes(out, sh["dir"] if sh else None)
    return {
        "feed_version": idx["feed"],
        "trips": len(all_t),
        "stops": len(all_s),
        "ops": len(ops),
        "bytes": out.stat().st_size,
        "shapes": len(all_shapes),
        "aliases": len(idx.get("al") or []),
    }
