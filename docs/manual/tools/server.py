"""Local server for the user-manual screenshots.

Serves the harness page, the card bundle and its timetable indexes, and
answers the services the cards call, the way the integration would:

- hungarian_transport.futar: calls BKK FUTÁR with BKK_API_KEY,
- hungarian_transport.elvira_between, planner_board, planner_trip and
  realtime: forwarded to a running Home Assistant (HA_URL, HA_TOKEN) with
  return_response. Without them the cards fall back on the timetables, and
  the MÁV rows have no platform or seat-reservation marks.

Neither secret ever reaches the browser. Run it with the integration test
venv (it needs aiohttp):

    BKK_API_KEY=... HA_URL=http://homeassistant.local:8123 HA_TOKEN=... \
        .venv/bin/python docs/manual/tools/server.py
"""

import asyncio
import os
import re
import sys

import aiohttp
from aiohttp import web

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get("WWW", os.path.join(HERE, "www"))
BKK_API = "https://go.bkk.hu/api/query/v1/ws/otp/api/where"
BKK_API_KEY = os.environ.get("BKK_API_KEY", "").strip()
HA_URL = os.environ.get("HA_URL", "").rstrip("/")
HA_TOKEN = os.environ.get("HA_TOKEN", "").strip()


def local_request_ok(host: str | None, origin: str | None, port: int) -> bool:
    """Only this machine's own address, as the harness page uses it.

    The server listens on 127.0.0.1, but a page on any site can rebind its own
    name to 127.0.0.1 (DNS rebinding) and then call /svc as same-origin, with
    the BKK key and the Home Assistant token behind it. Such a request carries
    the attacker's name in Host and Origin, so both must be the loopback
    address with this port; a request without Origin (curl, the harness's own
    GETs) is judged by Host alone."""
    allowed = {f"127.0.0.1:{port}", f"localhost:{port}"}
    if (host or "").lower() not in allowed:
        return False
    if origin is None:
        return True
    return origin.lower() in {f"http://{a}" for a in allowed}


@web.middleware
async def local_only(request: web.Request, handler):
    if not local_request_ok(request.headers.get("Host"), request.headers.get("Origin"), request.app["port"]):
        return web.Response(status=403, text="local requests only")
    return await handler(request)


def futar_path_ok(path: str) -> bool:
    """A FUTÁR endpoint name such as arrivals-and-departures-for-stop.json:
    letters, digits, - and _ in /-separated segments. Nothing else, so no
    ".." in any spelling (aiohttp's URL decodes %2e%2e and normalises it)."""
    return re.fullmatch(r"[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\.json", path) is not None


def outage(code: str, detail: str) -> web.Response:
    """An expected outage, shaped like the integration's service response."""
    return web.json_response({"response": {"data": None, "error": code, "detail": detail}})


async def futar(session: aiohttp.ClientSession, data: dict) -> web.Response:
    if not BKK_API_KEY:
        return outage("futar_auth", "no BKK_API_KEY")
    path = str(data.get("path") or "")
    if not futar_path_ok(path):
        return web.json_response({"error": "bad path"}, status=400)
    query = {k: str(v) for k, v in (data.get("params") or {}).items()}
    query.update({"key": BKK_API_KEY, "version": "4", "appVersion": "apiary-1.0"})
    try:
        async with session.get(
            f"{BKK_API}/{path}", params=query, timeout=aiohttp.ClientTimeout(total=20)
        ) as resp:
            if resp.status != 200:
                return outage("futar_unavailable", f"HTTP {resp.status}")
            payload = await resp.json(content_type=None)
    except (aiohttp.ClientError, asyncio.TimeoutError) as err:
        return outage("futar_unavailable", type(err).__name__)
    return web.json_response({"response": {"data": payload}})


# The answer of each forwarded service without a Home Assistant to ask: the
# integration's own outage answer, so the cards take their fallback.
NO_HA = {
    "elvira_between": {"departures": [], "error": "elvira_unavailable", "detail": "no HA_URL/HA_TOKEN"},
    "planner_board": {"departures": [], "error": "planner_off"},
    "planner_trip": {"error": "planner_off"},
    "realtime": {"trips": {}, "error": "rt_no_feed"},
}


async def via_ha(session: aiohttp.ClientSession, service: str, data: dict) -> web.Response:
    if not (HA_URL and HA_TOKEN):
        return web.json_response({"response": NO_HA[service]})
    try:
        async with session.post(
            f"{HA_URL}/api/services/hungarian_transport/{service}?return_response",
            headers={"Authorization": f"Bearer {HA_TOKEN}"},
            json=data,
            timeout=aiohttp.ClientTimeout(total=60),
        ) as resp:
            if resp.status != 200:
                return web.json_response({"error": f"HTTP {resp.status}"}, status=502)
            res = await resp.json()
    except (aiohttp.ClientError, asyncio.TimeoutError) as err:
        return web.json_response({"error": type(err).__name__}, status=502)
    return web.json_response({"response": res.get("service_response")})


async def svc(request: web.Request) -> web.Response:
    body = await request.json()
    domain, service = body.get("domain"), body.get("service")
    data = body.get("service_data") or {}
    session = request.app["session"]
    if domain == "hungarian_transport" and service == "futar":
        return await futar(session, data)
    if domain == "hungarian_transport" and service in NO_HA:
        return await via_ha(session, service, data)
    return web.json_response({"error": f"{domain}.{service} not available"}, status=404)


@web.middleware
async def no_cache(request: web.Request, handler):
    resp = await handler(request)
    resp.headers["Cache-Control"] = "no-store"
    return resp


async def main() -> None:
    port = int(os.environ.get("PORT", "8765"))
    if not os.path.isfile(os.path.join(WWW, "hungarian-transport.js")):
        sys.exit(f"{WWW} has no hungarian-transport.js: see docs/manual/tools/README.md")
    print("BKK key set:", bool(BKK_API_KEY), "| Home Assistant:", bool(HA_URL and HA_TOKEN), flush=True)
    session = aiohttp.ClientSession()
    app = web.Application(middlewares=[local_only, no_cache])
    app["session"] = session
    app["port"] = port
    app.router.add_post("/svc", svc)
    app.router.add_static("/ht/", WWW, show_index=False)
    app.router.add_static("/", HERE, show_index=False)
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", port).start()
    print(f"listening on http://127.0.0.1:{port}/index.html", flush=True)
    try:
        await asyncio.Event().wait()
    finally:
        await session.close()


if __name__ == "__main__":
    asyncio.run(main())
