"""SharedTTLCache: request sharing, expiry and size cap."""

import asyncio
from datetime import timedelta
import sys

import pytest
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from homeassistant.const import EVENT_HOMEASSISTANT_STOP
from homeassistant.core import HassJob
from homeassistant.util import dt as dt_util
from homeassistant.util.async_ import get_scheduled_timer_handles

from custom_components.hungarian_transport import cache as cache_mod
from custom_components.hungarian_transport.cache import SharedTTLCache


def loop_errors(monkeypatch) -> list[str]:
    """What the event loop's exception handler gets from now on (Home
    Assistant logs each as an ERROR with its traceback), with asyncio.shield
    as Python 3.14 has it on an older one too: the error of a future whose
    waiter was cancelled goes to that handler."""
    loop = asyncio.get_running_loop()
    errors: list[str] = []
    loop.set_exception_handler(lambda _loop, context: errors.append(context["message"]))
    if sys.version_info < (3, 14):
        shield = asyncio.shield

        def log(inner: asyncio.Future) -> None:
            if not inner.cancelled() and inner.exception() is not None:
                loop.call_exception_handler({"message": f"{type(inner.exception()).__name__} exception in shielded future"})

        def shield_314(arg):
            inner = asyncio.ensure_future(arg)
            outer = shield(inner)
            outer.add_done_callback(lambda _outer: None if inner.done() else inner.add_done_callback(log))
            return outer

        monkeypatch.setattr(asyncio, "shield", shield_314)
    return errors


async def test_a_request_failing_after_its_caller_gave_up_is_not_logged(monkeypatch) -> None:
    """ELVIRA hanging, its boards' waits over before the request's own
    timeout: the outage log says it once, the event loop must not."""
    errors = loop_errors(monkeypatch)
    cache = SharedTTLCache(ttl=10, max_entries=8)
    gate = asyncio.Event()

    async def fetch():
        await gate.wait()
        raise ValueError("down")

    gone, stays = (asyncio.ensure_future(cache.get("k", fetch)) for _ in range(2))
    await asyncio.sleep(0)
    gone.cancel()
    with pytest.raises(asyncio.CancelledError):
        await gone
    # The request goes on for the other caller.
    assert cache.pending("k") and not stays.done()
    gate.set()
    with pytest.raises(ValueError, match="down"):
        await stays
    assert not cache.pending("k")
    await asyncio.sleep(0)
    assert errors == []


async def test_concurrent_misses_share_one_fetch() -> None:
    cache = SharedTTLCache(ttl=10, max_entries=8)
    calls = 0
    gate = asyncio.Event()

    async def fetch():
        nonlocal calls
        calls += 1
        await gate.wait()
        return {"n": calls}

    waiters = [asyncio.ensure_future(cache.get("k", fetch)) for _ in range(3)]
    await asyncio.sleep(0)
    gate.set()
    results = await asyncio.gather(*waiters)

    assert calls == 1
    assert results == [{"n": 1}] * 3


async def test_expired_entries_are_dropped_on_store() -> None:
    clock = [1000.0]
    cache = SharedTTLCache(ttl=15, max_entries=100, monotonic=lambda: clock[0])

    async def value(v):
        return v

    await cache.get("old", lambda: value("big payload"))
    clock[0] += 60
    await cache.get("new", lambda: value("fresh"))

    assert len(cache) == 1


async def test_an_expired_entry_is_dropped_when_read() -> None:
    clock = [1000.0]
    cache = SharedTTLCache(ttl=15, max_entries=100, monotonic=lambda: clock[0])

    async def value(v):
        return v

    await cache.get("old", lambda: value("big payload"))
    await cache.get("other", lambda: value("big payload"))
    clock[0] += 60

    async def boom():
        raise RuntimeError("upstream down")

    # A miss whose fetch fails stores nothing, but the stale boards go.
    with pytest.raises(RuntimeError):
        await cache.get("old", boom)
    assert len(cache) == 0


async def test_fresh_says_whether_an_entry_lasts_that_long_more() -> None:
    """fresh(key, lasting): the entry answers now and still lasting seconds
    from now (FUTÁR's cut short on a fallback answer held for no token:
    one expiring meanwhile had the share used up by then)."""
    clock = [1000.0]
    cache = SharedTTLCache(ttl=35, max_entries=100, monotonic=lambda: clock[0])

    async def value(v):
        return v

    await cache.get("board", lambda: value("rows"))
    clock[0] += 20
    assert cache.fresh("board") == (True, "rows")
    assert cache.fresh("board", 14) == (True, "rows")
    assert cache.fresh("board", 15) == (False, None)
    assert cache.fresh("board", -5) == cache.fresh("board", 0)
    clock[0] += 15
    assert cache.fresh("board") == (False, None) and cache.fresh("other", 0) == (False, None)
    assert len(cache) == 1  # fresh drops nothing


async def test_an_expired_entry_kept_is_for_last_alone() -> None:
    clock = [0.0]
    cache = SharedTTLCache(ttl=30, max_entries=2, monotonic=lambda: clock[0], keep=150)

    async def value(text: str) -> str:
        return text

    assert cache.last("a") is None
    assert await cache.get("a", lambda: value("old")) == "old"
    clock[0] = 31.0
    assert cache.last("a") == "old" and cache.fresh("a") == (False, None)
    assert await cache.get("b", lambda: value("b")) == "b"
    # Fetched again, and stored in its own place: no other entry goes.
    assert await cache.get("a", lambda: value("new")) == "new"
    assert cache.last("a") == "new" and cache.last("b") == "b"
    clock[0] = 31.0 + 180
    assert cache.last("a") is None
    await cache.get("c", lambda: value("c"))
    assert len(cache) == 1


async def test_expired_entries_go_without_another_call() -> None:
    """Nobody polls once the dashboards close: the last boards are dropped
    when their TTL ends, not at some later store."""
    clock = [1000.0]
    timers: list[tuple[float, object]] = []

    def call_later(delay, action):
        timers.append((delay, action))
        return lambda: timers.remove((delay, action))

    cache = SharedTTLCache(ttl=15, max_entries=100, call_later=call_later, monotonic=lambda: clock[0])

    async def value(v):
        return v

    await cache.get("a", lambda: value("big payload"))
    clock[0] += 5
    await cache.get("b", lambda: value("big payload"))
    # One timer at a time, for the oldest entry.
    assert [delay for delay, _ in timers] == [15]

    clock[0] += 10
    timers.pop()[1]()
    assert len(cache) == 1
    assert [delay for delay, _ in timers] == [5]

    clock[0] += 5
    timers.pop()[1]()
    assert len(cache) == 0
    assert timers == []


def expiry_timers(hass) -> list:
    """The cache's expiry timers still scheduled on Home Assistant's loop."""
    return [
        handle
        for handle in get_scheduled_timer_handles(hass.loop)
        if not handle.cancelled()
        and handle._args
        and isinstance(job := handle._args[-1], HassJob)
        and job.name == "hungarian_transport cache expiry"
    ]


async def test_hass_expiry_timer_purges_the_cache(hass) -> None:
    clock = [1000.0]
    cache = SharedTTLCache(
        ttl=15, max_entries=8, call_later=cache_mod.hass_call_later(hass), monotonic=lambda: clock[0]
    )

    async def value(v):
        return v

    await cache.get("k", lambda: value("v"))
    assert len(expiry_timers(hass)) == 1

    clock[0] += 15
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=15), fire_all=True)
    await hass.async_block_till_done()
    assert len(cache) == 0
    assert expiry_timers(hass) == []


async def test_hass_expiry_timer_is_cancelled_when_home_assistant_stops(hass) -> None:
    """Home Assistant does not cancel an async_call_later timer at shutdown
    (a HassJob's cancel_on_shutdown notwithstanding): close_on_stop does,
    and no timer comes back for a fetch that ends after it."""
    cache = SharedTTLCache(ttl=15, max_entries=8, call_later=cache_mod.hass_call_later(hass))
    cache_mod.close_on_stop(hass, cache.close)
    gate = asyncio.Event()

    async def value(v):
        await gate.wait()
        return v

    gate.set()
    await cache.get("k", lambda: value("v"))
    assert len(expiry_timers(hass)) == 1

    gate.clear()
    late = asyncio.ensure_future(cache.get("late", lambda: value("v")))
    await asyncio.sleep(0)
    hass.bus.async_fire(EVENT_HOMEASSISTANT_STOP)
    await hass.async_block_till_done()
    assert expiry_timers(hass) == []

    gate.set()
    assert await late == "v"
    assert expiry_timers(hass) == []


async def test_closed_cache_still_answers_without_a_timer() -> None:
    timers: list[object] = []

    def call_later(delay, action):
        timers.append(action)
        return lambda: timers.remove(action)

    cache = SharedTTLCache(ttl=15, max_entries=8, call_later=call_later)

    async def value(v):
        return v

    await cache.get("a", lambda: value("a"))
    assert len(timers) == 1
    cache.close()
    assert timers == []
    assert await cache.get("b", lambda: value("b")) == "b"
    assert timers == []


async def test_size_cap_and_errors_are_not_cached() -> None:
    cache = SharedTTLCache(ttl=60, max_entries=2)

    async def value(v):
        return v

    for key in ("a", "b", "c"):
        await cache.get(key, lambda key=key: value(key))
    assert len(cache) == 2

    async def boom():
        raise RuntimeError("upstream down")

    try:
        await cache.get("err", boom)
    except RuntimeError:
        pass
    assert len(cache) == 2
    assert await cache.get("err", lambda: value("ok")) == "ok"


async def test_task_factory_owns_the_fetch_tasks() -> None:
    """Home Assistant passes async_create_background_task so the request is
    tracked (and cancelled at shutdown) instead of an untracked future."""
    created: list[asyncio.Task] = []

    def factory(coro):
        task = asyncio.get_running_loop().create_task(coro, name="tracked")
        created.append(task)
        return task

    cache = SharedTTLCache(ttl=10, max_entries=8, task_factory=factory)

    async def value(v):
        return v

    assert await cache.get("k", lambda: value("v")) == "v"
    assert await cache.get("k", lambda: value("again")) == "v"
    assert len(created) == 1 and created[0].get_name() == "tracked"
