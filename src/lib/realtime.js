import './alerts.js';
import { tzDow } from '../config.js';
import { BkkLib, register } from '../lib/core.js';

/* GTFS-Realtime delays and vehicle positions from the integration's
   `hungarian_transport.realtime` service (realtime.py): Volán, the city
   networks with a public feed, and MÁV trains. The integration fetches each
   feed at most once a minute and only while a card asks; the card asks once
   per poll, and only for rows that have no live data of their own (FUTÁR,
   ELVIRA, the bkk_stop coach positions keep their place). */

/* What one call asks for; the service refuses more. */
export const RT_MAX_TRIPS = 40;
const RT_MAX_STOPS = 120;
/* The service schema's length and range limits (REALTIME_TRIP_SCHEMA in
   __init__.py): a field past them would make the service refuse the whole
   call, so the card trims or drops it here. */
const RT_KEY_MAX = 96;
const RT_TRIP_ID_MAX = 128;
const RT_ROUTE_MAX = 32;
const RT_START_MAX = 2880;
const RT_SCHED_MAX = 4102444800;
const RT_STOP_ID_MAX = 64;
const RT_CALLS_MAX = 1000;
/* Feeds whose live stop ids are not the index's while the trip ids are: the
   request says where in the trip its stops are (first, calls), and the
   integration goes by that. */
const RT_BY_POSITION = new Set(['debrecen']);
/* Stops before the boarding stop sent along: a stop without an update of
   its own takes the nearest earlier one's delay. */
const RT_STOPS_BEFORE = 20;
/* City feeds whose stop ids are not the index's (SP375 for 638590 in
   Miskolc, ST573 for SP643 in Debrecen): the integration finds a trip there
   by its line and first minute alone (a Debrecen one its trip id does not
   find), and cannot tell the trips of both ends at one minute apart by the
   stops. */
const RT_FOREIGN_STOPS = new Set(['miskolc', 'debrecen']);
/* Cards on one dashboard asking about the same feed and trips within this
   long share one call; a card polls every 15–45 s. */
const RT_CACHE_MS = 25000;
/* Calls to one feed that failed (no integration answer at all) in this
   many polls in a row are not repeated for RT_RETRY_MS: one dropped
   websocket is no outage. The calls to it failing within one round (the
   cards of one dashboard) are one strike. Every feed counts on its own. */
const RT_FAIL_LIMIT = 3;
const RT_FAIL_ROUND_MS = 15000;
const RT_RETRY_MS = 5 * 60000;
/* A delay the feed reported keeps its row on the board after its timetable
   time, and is shown from the first paint of the next poll on, until the
   feed has not confirmed it for this long. */
const RT_KNOWN_MS = 3 * 60000;
/* Seconds an alert missing from partial answers stays on its row: longer
   than a feed's hiccup, not a withdrawn one's until the departure leaves. */
const RT_ALERT_KEPT_S = 10 * 60;
/* A reworded alert without an id is another one: no more than an answer's. */
const RT_MAX_ALERTS = 4;
const RT_LATE_MAX_MIN = 60;
/* The service's plausible delay range (realtime.py MIN_DELAY, MAX_DELAY). */
const RT_EARLY_MAX_S = -20 * 60;
const RT_LATE_MAX_S = 6 * 3600;

register({
  hasRealtime(hass) {
    const domain = hass && hass.services && hass.services.hungarian_transport;
    return !!(domain && typeof domain === 'object' && domain.realtime);
  },
  _rtCache: new Map(),
  _rtInflight: new Map(),
  /* Each feed's failure streak, pause and warning, by feed id: one feed
     answering says nothing about another that keeps rejecting. */
  _rtFeeds: new Map(),
  _rtFeed(feed) {
    let st = BkkLib._rtFeeds.get(feed);
    if (!st) {
      st = { fails: 0, lastFailAt: 0, downUntil: 0, warned: false };
      BkkLib._rtFeeds.set(feed, st);
    }
    return st;
  },
  /* Feeds the integration has no realtime data for: not asked again until
     the page reloads. */
  _rtNoFeed: new Set(),
  _rtKnown: new Map(),
  rtKnownDelay(tripId, nowMs) {
    const hit = BkkLib._rtKnown.get(String(tripId || ''));
    if (!hit) return 0;
    if ((nowMs == null ? Date.now() : nowMs) - hit.at > RT_KNOWN_MS) {
      BkkLib._rtKnown.delete(String(tripId));
      return 0;
    }
    return hit.delay;
  },
  /* When the feed gave that delay (ms), 0 without one. */
  rtKnownAt(tripId) {
    const hit = BkkLib._rtKnown.get(String(tripId || ''));
    return hit ? hit.at : 0;
  },
  /* How many minutes past their timetable time gtfsDepartures still looks
     at trips: the largest delay a feed reported lately. */
  rtLateWindowMin(nowMs) {
    const now = nowMs == null ? Date.now() : nowMs;
    let most = 0;
    BkkLib._rtKnown.forEach((hit, key) => {
      if (now - hit.at > RT_KNOWN_MS) {
        BkkLib._rtKnown.delete(key);
        return;
      }
      if (hit.delay > most) most = hit.delay;
    });
    return Math.min(RT_LATE_MAX_MIN, Math.ceil(most / 60));
  },
  _rtRemember(tripId, delay, nowMs) {
    const key = String(tripId || '');
    if (!key) return;
    BkkLib._rtKnown.set(key, { delay, at: nowMs == null ? Date.now() : nowMs });
    while (BkkLib._rtKnown.size > 500) BkkLib._rtKnown.delete(BkkLib._rtKnown.keys().next().value);
  },
  /* The index's trips by line and first minute of the day, per index. */
  _rtStarts: new WeakMap(),
  /* Another trip of the operator's line starts at t's minute on ymd and
     does not call at t's boarding stop: the line's other end. */
  rtSharedStart(feed, idx, t, oidx, ymd) {
    const keyOf = (x) => x[1] + '|' + (Number((x[3] || [])[0]) % 1440);
    let starts = BkkLib._rtStarts.get(idx);
    if (!starts) {
      starts = new Map();
      (idx.t || []).forEach((x) => {
        const list = starts.get(keyOf(x));
        if (list) list.push(x);
        else starts.set(keyOf(x), [x]);
      });
      BkkLib._rtStarts.set(idx, starts);
    }
    const mine = (x) => String((idx.stops[(x[2] || [])[0]] || {}).id || '').indexOf(feed + ':') === 0;
    return (starts.get(keyOf(t)) || []).some((x) => x !== t && mine(x) && !x[2].includes(t[2][oidx])
      && BkkLib.volanServiceOk(idx, x[0], ymd, tzDow(ymd)));
  },
  /* The trip a GTFS departure row is, as gtfsDepartures saw it in the index:
     the index's trip_id (trip element 6, when the index has it), its route
     and first time, and its stops up to the alighting stop (the boarding
     one without a destination), without the city index's operator prefix. */
  rtGtfsDescriptor(feed, idx, t, oidx, didx, ymd) {
    if (!feed || !t) return null;
    const ps = t[2] || [];
    /* The trip's first departure (a first call boarded from two stands is
       stored at the later one's). */
    const start = Number(BkkLib.gtfsArrMin(t, 0));
    let hi = didx >= 0 && didx - oidx < RT_MAX_STOPS - RT_STOPS_BEFORE ? didx : oidx;
    const lo = Math.max(0, oidx - RT_STOPS_BEFORE);
    const pre = feed + ':';
    /* A stop renamed to an older id still matches the feed by its own id. */
    const idOf = (i) => {
      const st = idx.stops[ps[i]];
      const id = String((st && (st.fid || st.id)) || '');
      return id.indexOf(pre) === 0 ? id.slice(pre.length) : id;
    };
    /* A far platform of the boarding station (B_11 of B), split off by the
       index and called at next, is named too: the integration takes the last
       of a station's stands the request does not name apart. */
    if (hi === oidx && oidx + 1 < ps.length && idOf(oidx + 1).indexOf(idOf(oidx) + '_') === 0) hi += 1;
    const stops = [];
    /* The stops the trip calls at more than once (a loop): the integration
       takes their order from the others. */
    const calls = new Map();
    ps.forEach((p) => calls.set(p, (calls.get(p) || 0) + 1));
    const repeat = [];
    for (let i = lo; i <= hi && stops.length < RT_MAX_STOPS; i++) {
      if (calls.get(ps[i]) > 1) repeat.push(stops.length);
      stops.push(idOf(i));
    }
    const out = {
      feed,
      route: String(t[1] || ''),
      start: Number.isFinite(start) ? start : null,
      date: String(ymd || ''),
      stops,
      from: oidx - lo,
    };
    /* Without the start neither trip is taken for the other. */
    if (RT_FOREIGN_STOPS.has(feed) && BkkLib.rtSharedStart(feed, idx, t, oidx, out.date)) out.start = null;
    if (repeat.length) out.repeat = repeat;
    if (typeof t[6] === 'string' && t[6]) {
      out.trip = t[6];
      if (RT_BY_POSITION.has(feed)) {
        out.first = lo;
        out.calls = ps.length;
      }
    }
    if (hi === didx && didx >= 0) out.to = didx - lo;
    return out;
  },
  /* The service request for one row, or null for a row with nothing to
     look up. Train rows (mav mode) are looked up by train number. */
  rtRequest(row, ctx) {
    if (!row || !row.tripId) return null;
    const rt = row.rt;
    if (rt && rt.feed) {
      const req = { key: String(row.tripId).slice(0, RT_KEY_MAX) };
      if (rt.trip) req.trip_id = String(rt.trip).slice(0, RT_TRIP_ID_MAX);
      if (rt.route) req.route = String(rt.route).slice(0, RT_ROUTE_MAX);
      if (Number.isInteger(rt.start) && rt.start >= 0 && rt.start <= RT_START_MAX) req.start = rt.start;
      if (/^\d{8}$/.test(rt.date || '')) req.date = rt.date;
      const stops = (rt.stops || []).filter((s) => s && String(s).length <= RT_STOP_ID_MAX).slice(0, RT_MAX_STOPS);
      if (stops.length === (rt.stops || []).length && stops.length) {
        req.stops = stops.map(String);
        if (Number.isInteger(rt.from) && rt.from < stops.length) req.from = rt.from;
        if (Number.isInteger(rt.to) && rt.to < stops.length) req.to = rt.to;
        const repeat = (rt.repeat || []).filter((i) => Number.isInteger(i) && i >= 0 && i < stops.length);
        if (repeat.length) req.repeat = repeat;
        if (req.trip_id && Number.isInteger(rt.first) && rt.calls <= RT_CALLS_MAX && stops.length === rt.stops.length) {
          req.first = rt.first;
          req.calls = rt.calls;
        }
      }
      return { feed: rt.feed, req };
    }
    const mode = ctx && ctx.mode;
    if ((mode !== 'mav' && mode !== 'all') || !BkkLib.isTrainRow(row)) return null;
    const num = String(BkkLib.rowTrainNumber(row) || '').replace(/^0+/, '');
    if (!/^\d{1,6}$/.test(num)) return null;
    const req = { key: ('t:' + num + ':' + String(row.tripId)).slice(0, RT_KEY_MAX), train: num };
    /* Which day's run of the number: the planner's rows name their service
       date. Another source's train says when it leaves: it may be last
       night's run, still on its way in the morning, while the next night's
       already has a prediction or is cancelled. */
    const day = /^mavplusz:.*:(\d{8})$/.exec(String(row.tripId));
    const sched = Math.round(Number(row.sched || row.dep || 0));
    if (day) req.date = day[1];
    else if (sched > 0 && sched <= RT_SCHED_MAX) req.sched = sched;
    const from = BkkLib.elviraStationCode(ctx.stopId);
    const to = BkkLib.elviraStationCode(ctx.destStopId);
    if (from) {
      req.stops = to && to !== from ? [from, to] : [from];
      req.from = 0;
      if (req.stops.length > 1) req.to = 1;
    }
    return { feed: 'mav', req };
  },
  rtTripsFromResult(res) {
    const payload = BkkLib.servicePayload(res);
    if (!payload || typeof payload !== 'object') return null;
    if (payload.error === 'rt_no_feed') return { noFeed: true, trips: {} };
    const trips = payload.trips;
    /* error (rt_unavailable, …): no word on any trip, not an answer. */
    const out = { trips: trips && typeof trips === 'object' ? trips : {} };
    if (payload.error) out.error = String(payload.error);
    /* partial: a feed of the answer failed, its alerts are not in it. */
    if (payload.partial === true) out.partial = true;
    return out;
  },
  /* The service call. An integration updated on disk and not restarted yet
     refuses the whole call for a field its schema does not know (sched,
     first, calls), naming one of them: the trips are then asked without all
     three, as the card before did. */
  async _rtCall(hass, feed, trips) {
    const ask = (list) => BkkLib.callServiceResponse(hass, 'hungarian_transport', 'realtime', { feed, trips: list });
    try {
      return await ask(trips);
    } catch (err) {
      if (!/extra keys not allowed.*\b(sched|first|calls)\b/.test(String((err && err.message) || err))) throw err;
      return ask(trips.map(({ sched, first, calls, ...rest }) => rest));
    }
  },
  /* One service call per feed and set of trips, shared by the cards that
     ask the same within RT_CACHE_MS. Null when the call failed. */
  async realtimeFetch(hass, feed, trips) {
    if (!BkkLib.hasRealtime(hass) || BkkLib._rtNoFeed.has(feed)) return null;
    const st = BkkLib._rtFeed(feed);
    if (Date.now() < st.downUntil) return null;
    /* The whole request: the same trips with another destination are
       another answer (dest_delay). */
    const sig = feed + '|' + JSON.stringify(trips);
    const hit = BkkLib._rtCache.get(sig);
    if (hit && Date.now() - hit.at < RT_CACHE_MS) return hit.out;
    const running = BkkLib._rtInflight.get(sig);
    if (running) return running;
    const run = (async () => {
      try {
        const res = await BkkLib._rtCall(hass, feed, trips);
        st.warned = false;
        st.fails = 0;
        st.lastFailAt = 0;
        const out = BkkLib.rtTripsFromResult(res);
        if (out && out.noFeed) BkkLib._rtNoFeed.add(feed);
        BkkLib._rtCache.set(sig, { at: Date.now(), out });
        while (BkkLib._rtCache.size > 32) BkkLib._rtCache.delete(BkkLib._rtCache.keys().next().value);
        return out;
      } catch (err) {
        const now = Date.now();
        if (now - st.lastFailAt >= RT_FAIL_ROUND_MS) {
          st.fails += 1;
          st.lastFailAt = now;
        }
        if (st.fails >= RT_FAIL_LIMIT) st.downUntil = now + RT_RETRY_MS;
        if (!st.warned) {
          st.warned = true;
          console.warn(`Live delays and positions (hungarian_transport.realtime, feed ${feed}) unavailable, retrying in a few minutes:`, err);
        }
        return null;
      } finally {
        BkkLib._rtInflight.delete(sig);
      }
    })();
    BkkLib._rtInflight.set(sig, run);
    return run;
  },
  /* FUTÁR's own prediction or vehicle, or an ELVIRA delay: the row's live
     data, which the feed does not replace. A delay the feed gave on an
     earlier poll (rtDelay) is its own to update. */
  _rtMayDelay(row) {
    /* The planner's live time (planner-board.js) is the board's own. */
    if (row.plannerLive) return false;
    if (row.rtDelay) return true;
    if (Number(row.delay || 0) !== 0) return false;
    /* A Transitous row with real-time data already has the live time. */
    if (row.motisLive) return false;
    return !(BkkLib.rowSource(row) === 'futar' && BkkLib.mapGpsLatLon(row.lat, row.lon));
  },
  _rtMayPosition(row) {
    return !!(row.rtPos || row.gpsCarried || !BkkLib.mapGpsLatLon(row.lat, row.lon));
  },
  /* A trip the feed cancelled, or that passes the card's boarding or
     destination stop by: kept like a known delay, so the next poll's
     timetable rows are struck through from their first paint, not only
     once the feed has answered again. A cancellation is the trip's, kept by
     trip id; a skipped stop is the card's boarding and destination stops',
     kept by trip id and those stops (another card's destination on the
     same departure is another answer). A row without stops of its own (a
     train, asked by number) takes the card's, from ctx (stopId,
     destStopId), as rtRequest does. */
  _rtFlags: new Map(),
  _rtFlagKeys(row, ctx) {
    const trip = String((row && row.tripId) || '');
    if (!trip) return null;
    const rt = row.rt;
    const stops = rt && Array.isArray(rt.stops) ? rt.stops : null;
    const at = (i) => (stops && Number.isInteger(i) && i >= 0 && i < stops.length ? String(stops[i]) : '');
    const from = at(rt && rt.from);
    let skip = null;
    if (from) {
      skip = 's|' + trip + '|' + from + '>' + at(rt.to);
    } else if (ctx && ctx.stopId) {
      skip = 's|' + trip + '|card:' + String(ctx.stopId) + '>' + String(ctx.destStopId || '');
    }
    return { cancel: 'c|' + trip, skip };
  },
  _rtFlagGet(key, now) {
    const hit = key ? BkkLib._rtFlags.get(key) : null;
    if (!hit) return false;
    if (now - hit > RT_KNOWN_MS) {
      BkkLib._rtFlags.delete(key);
      return false;
    }
    return true;
  },
  _rtFlagSet(key, on, nowMs) {
    if (!key) return;
    if (!on) {
      BkkLib._rtFlags.delete(key);
      return;
    }
    BkkLib._rtFlags.delete(key);
    BkkLib._rtFlags.set(key, nowMs);
    while (BkkLib._rtFlags.size > 500) BkkLib._rtFlags.delete(BkkLib._rtFlags.keys().next().value);
  },
  /* What the feed said lately about this row's trip, or null. */
  rtKnownFlags(row, nowMs, ctx) {
    const keys = BkkLib._rtFlagKeys(row, ctx);
    if (!keys) return null;
    const now = nowMs == null ? Date.now() : nowMs;
    const canceled = BkkLib._rtFlagGet(keys.cancel, now);
    const skipped = !canceled && BkkLib._rtFlagGet(keys.skip, now);
    return canceled || skipped ? { canceled, skipped } : null;
  },
  /* The realtime alerts after a partial answer (a failed feed's are missing
     from it, not withdrawn): the answer's, with those there were behind
     them (a reworded one is the answer's), for RT_ALERT_KEPT_S after an
     answer last had them (heardAt). An ended one goes. */
  rtAlertsBeside(fresh, before, now) {
    return BkkLib.mergeAlerts(fresh, (Array.isArray(before) ? before : []).filter((a) => a && a.src === 'rt'
      && BkkLib.alertActive(a, now) && now - Number(a.heardAt || now) <= RT_ALERT_KEPT_S)).slice(0, RT_MAX_ALERTS);
  },
  /* A list of alerts as one string: whether a row's or a ride's changed (one
     reworded under its id too, not when it was last heard). */
  alertsText(list) {
    return JSON.stringify(Array.isArray(list) ? list : [], (key, value) => (key === 'heardAt' ? undefined : value));
  },
  /* A row's alerts from the realtime feeds (src 'rt') replaced by this
     answer's, none too: a withdrawn or reworded one does not stay. The
     other sources' are kept, and the row's own realtime ones too after a
     partial answer (row.rtPartial, rtAlertsBeside). True when they changed. */
  _rtSetAlerts(row, list, now) {
    const before = Array.isArray(row.alerts) ? row.alerts : [];
    const kept = before.filter((a) => a && a.src !== 'rt');
    const fresh = BkkLib.rtAlerts(list, now);
    fresh.forEach((a) => { a.heardAt = now; });
    const next = BkkLib.mergeAlerts(kept, row.rtPartial ? BkkLib.rtAlertsBeside(fresh, before, now) : fresh);
    if (!next.length && !before.length) return false;
    row.alerts = next;
    return BkkLib.alertsText(next) !== BkkLib.alertsText(before);
  },
  /* Copy one answer onto its row. True when something changed. */
  applyRealtimeRow(row, hit, nowSec, ctx) {
    if (!row || !hit || typeof hit !== 'object') return false;
    let changed = false;
    const now = nowSec == null ? Math.floor(Date.now() / 1000) : nowSec;
    /* No live word on the trip, only the alerts about it, its route or the
       stops: the row keeps its flags and times. */
    const sched = Number(row.sched || row.dep || 0);
    const at = Number(hit.time);
    /* A time no delay explains, either way: another day's run of the train,
       whose delay, vehicle and cancellation are not this row's either. */
    const otherRun = hit.time != null && at > 0 && !hit.approx && sched > 0 && Math.abs(at - sched) > RT_LATE_MAX_S;
    if (hit.alerts_only === true || otherRun) {
      return BkkLib._rtSetAlerts(row, hit.alerts, now);
    }
    /* Whatever live data the row has (FUTÁR, ELVIRA, the planner board),
       the feed's cancellation and skipped stop are news to it. An answer
       without them clears what an earlier one said. */
    const canceled = hit.canceled === true;
    const skipped = !canceled && hit.skipped === true;
    if (!!row.rtCanceled !== canceled || !!row.rtSkipped !== skipped) changed = true;
    row.rtCanceled = canceled;
    row.rtSkipped = skipped;
    /* The feed's service alerts of the trip (its route or stops), beside
       any FUTÁR or Transitous gave the row. */
    if (BkkLib._rtSetAlerts(row, hit.alerts, now)) changed = true;
    const keys = BkkLib._rtFlagKeys(row, ctx);
    if (keys) {
      BkkLib._rtFlagSet(keys.cancel, canceled, now * 1000);
      /* A cancelled trip says nothing of the stops: the skip mark is left. */
      if (!canceled) BkkLib._rtFlagSet(keys.skip, skipped, now * 1000);
    }
    const delay = Number(hit.delay);
    const hasDelay = hit.delay != null && Number.isFinite(delay);
    /* The predicted time alone (a feed without delays) is enough when it is
       a plausible distance from the timetable's. */
    const hasTime = hit.time != null && Number.isFinite(at) && at > 0 && !hit.approx
      && sched > 0 && at - sched >= RT_EARLY_MAX_S && at - sched <= RT_LATE_MAX_S;
    if ((hasDelay || hasTime) && BkkLib._rtMayDelay(row)) {
      if (sched > 0) {
        row.dep = hasTime ? at : sched + delay;
        row.delay = row.dep - sched;
      }
      row.rtDelay = true;
      BkkLib._rtRemember(row.tripId, row.delay, now * 1000);
      /* From the timetable's ride time, so a row answered twice in one
         poll (or carried to the next) is not shifted twice. */
      const rideSched = Number(row.travelSched == null ? row.travel : row.travelSched);
      let destDelay = hit.dest_delay == null ? NaN : Number(hit.dest_delay);
      /* A feed without delays (the BKV depot trams) gives the arrival's
         time, plausible or not as the departure's. */
      if (hit.dest_delay == null && sched > 0 && Number(hit.dest_time) > 0) {
        const late = Number(hit.dest_time) - sched - rideSched * 60;
        if (late >= RT_EARLY_MAX_S && late <= RT_LATE_MAX_S) destDelay = late;
      }
      if (row.travel != null && Number.isFinite(destDelay) && !hit.approx) {
        row.travelSched = rideSched;
        /* Against the departure the row shows (the feed's time, when it
           gave one), not the delay field beside it. */
        const boardDelay = sched > 0 ? row.delay : delay;
        const travel = Math.round(rideSched + (destDelay - boardDelay) / 60);
        if (travel > 0) row.travel = travel;
      }
      changed = true;
    }
    const v = hit.vehicle;
    const gps = v && BkkLib.mapGpsLatLon(v.lat, v.lon);
    if (gps && BkkLib._rtMayPosition(row)) {
      row.lat = gps[0];
      row.lon = gps[1];
      const ts = Number(v.timestamp);
      row.gpsAt = Number.isFinite(ts) && ts > 0 ? Math.min(ts, now) : now;
      delete row.gpsCarried;
      if (v.bearing != null && Number.isFinite(Number(v.bearing))) row.heading = Number(v.bearing);
      if (v.speed != null && Number.isFinite(Number(v.speed))) row.speed = Number(v.speed);
      row.rtPos = true;
      changed = true;
    }
    return changed;
  },
  /* Look up the rows' trips and copy delays and positions onto them.
     Resolves to true when a row changed (the caller repaints). A feed with
     more trips than a call takes (a board of 80 rows, or one with a walk)
     is asked in more calls: the rows on show may be its later ones.
     ctx.overdue: rows past their timetable time. An approximate delay is
     where the vehicle is now, which may be past the stop: no word on them. */
  async attachRealtime(hass, rows, ctx) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length || !BkkLib.hasRealtime(hass)) return false;
    const byFeed = new Map();
    list.forEach((row) => {
      const ask = BkkLib.rtRequest(row, ctx || {});
      if (!ask || BkkLib._rtNoFeed.has(ask.feed)) return;
      let groups = byFeed.get(ask.feed);
      if (!groups) byFeed.set(ask.feed, groups = []);
      if (groups.some((g) => g.rows.has(ask.req.key))) return;
      let group = groups[groups.length - 1];
      if (!group || group.trips.length >= RT_MAX_TRIPS) groups.push(group = { feed: ask.feed, trips: [], rows: new Map() });
      group.trips.push(ask.req);
      group.rows.set(ask.req.key, row);
    });
    if (!byFeed.size) return false;
    let changed = false;
    await Promise.all(Array.from(byFeed.values()).flat().map(async (group) => {
      const { feed } = group;
      const out = await BkkLib.realtimeFetch(hass, feed, group.trips);
      if (!out) return;
      const nowSec = Math.floor(Date.now() / 1000);
      /* rtAnswered: the feed answered for the row (no word on its trip
         is an answer too); a failed or unavailable feed's rows lack it. */
      const answered = !out.error && !out.noFeed;
      group.rows.forEach((row, key) => {
        if (answered) row.rtAnswered = true;
        row.rtPartial = answered && out.partial === true;
        const hit = out.trips[key];
        if (hit && hit.approx && ctx && ctx.overdue) return;
        /* Answered with no word on the trip: its realtime alerts are gone
           too (the rest of the row stays as it was), unless a feed failed
           (rtPartial: they may be its). */
        if (answered && !hit) {
          /* After a partial answer only the ended ones go. */
          if (BkkLib._rtSetAlerts(row, [], nowSec)) changed = true;
          return;
        }
        if (BkkLib.applyRealtimeRow(row, hit, nowSec, ctx)) changed = true;
      });
    }));
    return changed;
  },
});
