import { departureStillDue, LOOP_GAP_MIN, maxDepartureRows } from '../config.js';
import { BkkLib, register } from '../lib/core.js';

/* The Volán, city and MÁV cards' departure boards from MÁV's journey
   planner (mavplusz.hu), through the integration's planner_board service
   (planner_board.py; docs/realtime.md "Departure boards from mavplusz.hu").
   Asked first; the timetables (GTFS) and ELVIRA are what a card reads when
   it cannot answer. Only what the card shows is asked: its own stops (the
   index stops it boards at, the destination's when they are few enough to
   name), its look-ahead and its row cap; only while a card polls, never in
   the background.

   A planner row is authoritative for the list, the times and the delays.
   A Volán or city row takes the matching timetable row's map geometry and
   realtime descriptor (its trip id, so caches and the realtime lookup keep
   their keys), a MÁV row ELVIRA's platform, booking and pass flags by
   train number; neither adds or removes a row. Every row is source
   'mavplusz'. */

/* The line or the name ELVIRA gave a train number (G43, Z30, TÓPART; '' for
   none, a személyvonat with its number only) and where that train ends, kept
   in the browser between page loads: for the trains whose line the planner
   does not give (a board opened again paints them with their line's colour
   before ELVIRA answers), and for the trains of every other card
   (train-names.js). A number keeps its line for a timetable year: kept two
   months. */
const TRAIN_LINES_KEY = 'hungarian_transport_train_lines';
const TRAIN_LINES_MS = 60 * 86400000;
/* A day has some three thousand trains, a station's board a few hundred. */
const TRAIN_LINES_KEEP = 3000;
let trainLinesMemo = null;

const trainLinesStored = () => {
  if (trainLinesMemo) return trainLinesMemo;
  let all = {};
  try {
    const raw = JSON.parse(globalThis.localStorage.getItem(TRAIN_LINES_KEY) || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) all = raw;
  } catch (_e) { /* private window or storage off: this page's memo only */ }
  const now = Date.now();
  trainLinesMemo = {};
  Object.keys(all).forEach((k) => {
    const e = all[k];
    if (e && typeof e.ts === 'number' && typeof e.label === 'string' && now - e.ts < TRAIN_LINES_MS) {
      trainLinesMemo[k] = e;
    }
  });
  return trainLinesMemo;
};

/* A line's code (G43, S30, IR87), not a kind (IC, Sz). */
const RAIL_LINE = /^[A-Z]{1,3}\d{1,4}[A-Z]?$/i;

const trainKey = (n) => String(n || '').trim().replace(/^0+/, '');

/* The integration waits PLANNER_TIMEOUT for each of its requests (a stop
   lookup, then the board) and ORDER_TIMEOUT for the calling order it may
   ask after them: the card a little longer. */
const PLANNER_CALL_TIMEOUT_MS = 20000;
/* One answer per request for every card asking the same within this long
   (the integration keeps its own for 30 s). */
const PLANNER_CACHE_MS = 25000;
const PLANNER_CACHE_MAX = 32;
/* Answers that will not change soon: an operator the planner lacks, the
   option off, a stop it does not have. */
const PLANNER_NO_FEED_MS = 6 * 3600 * 1000;
const PLANNER_OFF_MS = 5 * 60 * 1000;
const PLANNER_NO_STOP_MS = 10 * 60 * 1000;
/* Calls that throw (the websocket, an old integration) pause the planner
   for PLANNER_RETRY_MS after PLANNER_FAIL_LIMIT rounds of them: the calls
   of one dashboard's cards failing within PLANNER_FAIL_ROUND_MS (a
   websocket that dropped) are one round, as ELVIRA's are (board.js). */
const PLANNER_FAIL_LIMIT = 3;
const PLANNER_FAIL_ROUND_MS = 15000;
const PLANNER_RETRY_MS = 2 * 60 * 1000;
/* plannerBoard's answer for one the planner did not give this time (a
   failed, refused or paused call): no rows, but not that it has none. */
const PLANNER_FAILED = Object.freeze([]);
/* The same while the planner is reachable but limits the requests: no
   outage (plannerMavBoard). */
const PLANNER_BUSY = Object.freeze([]);
/* What the planner last told of a Volán or city departure (its delay, a
   late one still to come) stands this long while it does not answer:
   longer than PLANNER_FAIL_LIMIT failed polls and the pause after them.
   After that the board is the plain timetable. */
const PLANNER_KNOWN_MS = 5 * 60 * 1000;
/* An answer's window ends up to this much before the card's own: the
   service starts it two minutes back (START_BACK), and an answer may be a
   cached one (its BOARD_TTL, then PLANNER_CACHE_MS). */
const PLANNER_EDGE_SEC = 3 * 60;
/* A card's stop or destination: so many index stops at most (the service's
   MAX_CARD_STOPS). A destination matching more (a whole town) is not asked
   for: the card stays on its timetable. */
const PLANNER_MAX_STOPS = 8;
/* A planner row and a timetable row of one departure: the same trip, else
   the same line within this many seconds. */
export const PLANNER_JOIN_SEC = 60;
/* A planner departure is its Volán timetable trip within this much of
   the trip's scheduled time at the card's stop (plannerRowsGeo). */
const PLANNER_GEO_SEC = 90;
/* A city card's stop and a Volán stop are one place for a planner
   coach's map within PLANNER_SAME_M, or within PLANNER_NEAR_M where no
   other stop of the town is nearer to the Volán stop (a bus station's
   Volán stop 180 m off the town's own). Kiskunhalas's Volán "Kossuth
   utca" is 360 m from the card's Kossuth u. - Szilády Gimnázium but 10 m
   from its Városi Bíróság: a coach calling there does not serve the
   card's stop. */
const PLANNER_SAME_M = 150;
const PLANNER_NEAR_M = 500;
/* An index feed's trips in the planner's feed (planner_board.FEEDS; a
   Volán town network's, volan-…, are hkir's), for plannerTripOf. */
const PLANNER_TRIP_FEEDS = {
  volan: 'hkir',
  miskolc: 'mvkzrt',
  pecs: 'pecs',
  szeged: 'szeged',
  szombathely: 'szombathely',
  veszprem: 'VBUSZ',
  paks: 'paks',
  kaposvar: 'kaposvar',
  tatabanya: 'tatabanya',
  debrecen: 'debrecen',
  kecskemet: 'kecskemet',
  bahart: 'bahart',
};
/* A planner train and an ELVIRA train of one number within this long. */
export const PLANNER_ELVIRA_JOIN_SEC = 5 * 60;
/* MÁV's train kinds as the planner writes them after the number
   ("746 BÉKÉS InterCity", "3316 személyvonat"), to ELVIRA's railKind. */
const RAIL_KINDS = [
  ['railjet xpress', 'RJX'],
  ['railjet', 'RJ'],
  ['eurocity', 'EC'],
  ['euronight', 'EN'],
  ['intercity', 'IC'],
  ['interregio', 'IR'],
  ['gyorsvonat', 'Gy'],
  ['sebesvonat', 'S'],
  ['szemelyvonat', 'Sz'],
];

const foldKind = (text) => String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\s+/g, ' ').trim();

register({
  PLANNER_CALL_TIMEOUT_MS,
  _plannerCache: new Map(),
  _plannerInflight: new Map(),
  /* feed -> until (ms) it is not asked: planner_no_feed, planner_off. */
  _plannerSkip: new Map(),
  _plannerNoStop: new Map(),
  _plannerFails: { count: 0, lastFailAt: 0, downUntil: 0, warned: false },
  hasPlannerBoard(hass) {
    const domain = hass && hass.services && hass.services.hungarian_transport;
    return !!(domain && typeof domain === 'object' && domain.planner_board);
  },
  _plannerReset() {
    BkkLib._plannerCache.clear();
    BkkLib._plannerInflight.clear();
    BkkLib._plannerSkip.clear();
    BkkLib._plannerNoStop.clear();
    BkkLib._plannerFails = { count: 0, lastFailAt: 0, downUntil: 0, warned: false };
  },
  /* A Volán (opIx null) or city card's ends in its index: at, the stops
     it boards at (a Volán stop's every pole); dest, its destination's
     (none for a card without one, or one of too many stops); and their
     points ({lat, lon}). Null when the stop is not in the index. */
  plannerCardStops(idx, stopId, originName, opIx, dest) {
    const origin = idx && BkkLib.volanMatchStop(idx, { id: stopId, name: originName || '' }, opIx);
    if (!origin) return null;
    const at = new Set(opIx == null
      ? (idx.stops || []).filter((s) => s.key === origin.key).map((s) => s.i)
      : BkkLib.cityStopIndexes(idx, { id: stopId, name: originName || '' }, opIx));
    at.add(origin.i);
    const named = BkkLib._stopsNamed(idx, dest, opIx);
    const destStops = dest && (dest.key || dest.name) ? (BkkLib._plannerDestStops(idx, dest, opIx) || named) : [];
    const destAt = named.length ? named : destStops;
    /* A city's other stops, each end's rivals for the Volán stops near
       it (_stopsNear). */
    const rivals = (skip) => {
      if (opIx == null) return [];
      const own = new Set(skip);
      return BkkLib._stopPoints(idx, (idx.stops || [])
        .filter((s) => s && s.op === opIx && !own.has(s.i)).map((s) => s.i));
    };
    return {
      at,
      dest: destStops,
      originPoints: BkkLib._stopPoints(idx, Array.from(at)),
      originRivals: rivals(at),
      /* Where the destination is: its stops of that very name ("Ercsi,
         vasútállomás" is not every stop of Ercsi, as the timetable's
         looser match of a station's name has it). */
      destPoints: BkkLib._stopPoints(idx, destAt),
      destRivals: rivals(destAt),
    };
  },
  /* A planner trip's route from the integration (planner_trip): its
     points ([lat, lon]) and stops, or null when there is none (no such
     service, the option off, an outage). Kept for the page per trip. */
  async plannerTripShape(hass, trip) {
    const domain = hass && hass.services && hass.services.hungarian_transport;
    if (!trip || !trip.id || !trip.date || !(domain && domain.planner_trip)) return null;
    const key = trip.id + '@' + trip.date;
    if (BkkLib._plannerTripShapes.has(key)) return BkkLib._plannerTripShapes.get(key);
    const run = (async () => {
      try {
        const res = await BkkLib.callServiceResponse(hass, 'hungarian_transport', 'planner_trip',
          { trip_id: trip.id, date: trip.date });
        const payload = BkkLib.servicePayload(res);
        const shape = payload && !payload.error ? BkkLib.validMapShape(BkkLib.decodePolyline(String(payload.points || ''))) : [];
        if (shape.length < 2) {
          BkkLib._plannerTripShapes.delete(key);
          return null;
        }
        /* Its stops in calling order, for the card's pair to be checked
           against (ride-map). */
        const stops = (Array.isArray(payload.stops) ? payload.stops : [])
          .map((st) => BkkLib.mapGpsLatLon(st && st.lat, st && st.lon))
          .filter(Boolean);
        return { shape, stops };
      } catch (_e) {
        BkkLib._plannerTripShapes.delete(key);
        return null;
      }
    })();
    BkkLib._plannerTripShapes.set(key, run);
    while (BkkLib._plannerTripShapes.size > 64) BkkLib._plannerTripShapes.delete(BkkLib._plannerTripShapes.keys().next().value);
    return run;
  },
  _plannerTripShapes: new Map(),
  /* The planner's trip of a departure row ({id, date}), for its route on
     the map (planner_trip): the planner's own (plannerTrip), else the
     timetable trip's id in the planner's feed (rt: its feed, trip and
     service date), as planner_board.FEEDS names the feeds: a Volán trip
     hkir_4772_277-1 is the planner's hkir:hkir_4772_277-1. null for a row
     of no planner feed. */
  plannerTripOf(row) {
    if (!row) return null;
    if (row.plannerTrip && row.plannerTrip.id && row.plannerTrip.date) return row.plannerTrip;
    const rt = row.rt;
    if (!rt || !rt.trip || !/^\d{8}$/.test(String(rt.date || ''))) return null;
    const feed = String(rt.feed || '');
    const prefix = feed.indexOf('volan-') === 0 ? 'hkir' : PLANNER_TRIP_FEEDS[feed];
    if (!prefix) return null;
    const trip = String(rt.trip);
    return { id: trip.indexOf(prefix + ':') === 0 ? trip : prefix + ':' + trip, date: String(rt.date) };
  },
  _plannerCall(hass, data) {
    let timer = null;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('planner_board did not answer in time')), PLANNER_CALL_TIMEOUT_MS);
    });
    const call = Promise.resolve(BkkLib.callServiceResponse(hass, 'hungarian_transport', 'planner_board', data));
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  },
  /* The planner's rows for one service request, or null when there are
     none to show (the integration lacks the service, the operator is not
     in the planner, the option is off, a stop it lacks), PLANNER_FAILED
     when it did not answer (an outage, its rate limit, a failed call):
     the card reads its timetable then. */
  async plannerBoard(hass, data) {
    if (!BkkLib.hasPlannerBoard(hass) || !data || !data.feed || !data.origin) return null;
    const now = Date.now();
    const skip = BkkLib._plannerSkip.get(data.feed);
    if (skip && now < skip) return null;
    const fails = BkkLib._plannerFails;
    if (now < fails.downUntil) return PLANNER_FAILED;
    const sig = JSON.stringify(data);
    const noStop = BkkLib._plannerNoStop.get(sig);
    if (noStop && now < noStop) return null;
    const hit = BkkLib._plannerCache.get(sig);
    if (hit && now - hit.at < PLANNER_CACHE_MS) return hit.rows;
    const running = BkkLib._plannerInflight.get(sig);
    if (running) return running;
    const run = (async () => {
      try {
        const payload = BkkLib.servicePayload(await BkkLib._plannerCall(hass, data));
        fails.count = 0;
        fails.lastFailAt = 0;
        fails.warned = false;
        if (!payload || typeof payload !== 'object') return null;
        const error = String(payload.error || '');
        if (error === 'planner_no_feed') BkkLib._plannerSkip.set(data.feed, Date.now() + PLANNER_NO_FEED_MS);
        if (error === 'planner_off') BkkLib._plannerSkip.set(data.feed, Date.now() + PLANNER_OFF_MS);
        if (error === 'planner_no_stop') {
          BkkLib._plannerNoStop.set(sig, Date.now() + PLANNER_NO_STOP_MS);
          while (BkkLib._plannerNoStop.size > PLANNER_CACHE_MAX) {
            BkkLib._plannerNoStop.delete(BkkLib._plannerNoStop.keys().next().value);
          }
        }
        if (error === 'planner_rate_limited') return PLANNER_BUSY;
        if (error) return ['planner_no_feed', 'planner_off', 'planner_no_stop'].includes(error) ? null : PLANNER_FAILED;
        const rows = Array.isArray(payload.departures) ? payload.departures.filter((r) => r && typeof r === 'object') : [];
        BkkLib._plannerCache.set(sig, { at: Date.now(), rows });
        while (BkkLib._plannerCache.size > PLANNER_CACHE_MAX) {
          BkkLib._plannerCache.delete(BkkLib._plannerCache.keys().next().value);
        }
        return rows;
      } catch (err) {
        const failedAt = Date.now();
        if (failedAt - fails.lastFailAt >= PLANNER_FAIL_ROUND_MS) {
          fails.count += 1;
          fails.lastFailAt = failedAt;
        }
        if (fails.count >= PLANNER_FAIL_LIMIT) fails.downUntil = failedAt + PLANNER_RETRY_MS;
        if (!fails.warned) {
          fails.warned = true;
          console.warn('Departure boards from mavplusz.hu (hungarian_transport.planner_board) unavailable; the cards read their timetables:', err);
        }
        return PLANNER_FAILED;
      } finally {
        BkkLib._plannerInflight.delete(sig);
      }
    })();
    BkkLib._plannerInflight.set(sig, run);
    return run;
  },
  /* The service's origin or destination of index stops: their ids (as the
     realtime feed names them), coordinates and name. */
  _plannerEndpoint(idx, indexes, name) {
    const stops = [];
    const points = [];
    indexes.slice(0, PLANNER_MAX_STOPS).forEach((i) => {
      const st = idx.stops[i];
      if (!st) return;
      const id = String(st.fid || st.id || '');
      if (id && id.length <= 64 && stops.indexOf(id) < 0) stops.push(id);
      const lat = Number(st.lat);
      const lon = Number(st.lon);
      if (st.lat != null && Number.isFinite(lat) && Number.isFinite(lon)
          && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) points.push({ lat, lon });
    });
    const out = { stops };
    if (points.length) out.points = points;
    const text = String(name || '').slice(0, 100);
    if (text) out.name = text;
    return out;
  },
  /* index -> (operator and destination -> stops): by the index itself, as
     one loaded again from the same URL may number its stops otherwise. */
  _plannerDestCache: new WeakMap(),
  /* The index stops that are the card's destination, null when more than
     the service takes (a town) or none. */
  _plannerDestStops(idx, dest, opIx) {
    const { destKey, destFold, destOpts } = BkkLib.gtfsDestMatch(idx, dest, opIx);
    if (!destKey && !destFold) return null;
    const key = [opIx == null ? '' : opIx, destKey || '', destFold, destOpts.whole || '', destOpts.lat || '', destOpts.lon || ''].join('|');
    let cache = BkkLib._plannerDestCache.get(idx);
    if (!cache) BkkLib._plannerDestCache.set(idx, cache = new Map());
    if (cache.has(key)) return cache.get(key);
    const out = [];
    let over = false;
    for (let i = 0; i < idx.stops.length && !over; i++) {
      const st = idx.stops[i];
      if (!st || (opIx != null && st.op !== opIx)) continue;
      if (!BkkLib.volanDestHit(st, destKey, destFold, destOpts)) continue;
      out.push(i);
      over = out.length > PLANNER_MAX_STOPS;
    }
    const hit = over || !out.length ? null : out;
    cache.set(key, hit);
    while (cache.size > 64) cache.delete(cache.keys().next().value);
    return hit;
  },
  /* The planner_board request of a Volán (opIx null) or city card, or null
     when it cannot be named (the stop not in the index, a destination of
     too many stops). routes: the card's route filter, short names. */
  plannerGtfsRequest(idx, stopId, originName, opIx, dest, minutesAfter, routes, walkMinutes) {
    const origin = BkkLib.volanMatchStop(idx, { id: stopId, name: originName || '' }, opIx);
    if (!origin) return null;
    const indexes = opIx == null
      ? [origin.i]
      : BkkLib.cityStopIndexes(idx, { id: stopId, name: originName || '' }, opIx);
    const feed = opIx == null ? 'volan' : String(((idx.ops || [])[opIx] || {}).id || '');
    if (!feed) return null;
    const data = {
      feed,
      origin: BkkLib._plannerEndpoint(idx, indexes, origin.name || originName),
      minutes_after: minutesAfter,
      limit: maxDepartureRows(minutesAfter, walkMinutes),
    };
    if (!data.origin.stops.length) return null;
    if (dest && (dest.key || dest.name)) {
      const destStops = BkkLib._plannerDestStops(idx, dest, opIx);
      if (!destStops) return null;
      data.dest = BkkLib._plannerEndpoint(idx, destStops, dest.name || dest.key);
    }
    const names = (routes || []).map((r) => String(r || '').trim()).filter((r) => r && r.length <= 32).slice(0, 32);
    if (names.length) data.routes = names;
    return data;
  },
  /* The planner_board request of a city card whose city the index lacks: the
     card's own stop ids, which the service looks up as they are, where they
     are that city's ("kaposvar:720886"); else null. */
  plannerBareRequest(opts) {
    const feed = String(opts.city || '');
    const end = (id, name) => {
      const own = String(id || '');
      if (own.indexOf(feed + ':') !== 0 || own.length > 64) return null;
      const out = { stops: [own] };
      const text = String(name || '').slice(0, 100);
      if (text) out.name = text;
      return out;
    };
    const origin = feed ? end(opts.stopId, opts.originName) : null;
    if (!origin) return null;
    const data = {
      feed, origin, minutes_after: opts.minutesAfter, limit: maxDepartureRows(opts.minutesAfter, opts.walkMinutes),
    };
    const dest = opts.dest;
    if (dest && (dest.key || dest.name)) {
      data.dest = end(dest.id || dest.stopId, dest.name || dest.key);
      if (!data.dest) return null;
    }
    return data;
  },
  /* Whether a planner departure's stop (its gtfsId: "pecs:27907",
     "hkir:hkir_445031_1") is one of the card's origin stops (index ids:
     "pecs:27907", "volan-bataszek:hkir_445031"): the same stop, or one of
     a Volán stop's poles. A row without a stop, or a card without its
     stops, counts as at the origin. A row the service marks at_origin (its
     stop is one it looked up as the card's, by id or name) is kept before
     this is asked: Miskolc's planner ids are not the index's. */
  plannerAtOrigin(stop, origin) {
    const tail = (id) => {
      const s = String(id || '');
      const at = s.indexOf(':');
      return at >= 0 ? s.slice(at + 1) : s;
    };
    const got = tail(stop);
    const own = (origin || []).map(tail).filter(Boolean);
    if (!got || !own.length) return true;
    return own.some((id) => got === id || got.indexOf(id + '_') === 0);
  },
  /* An index's trips by line (label, upper case), built once per index. */
  _tripsByLabel(idx) {
    let byLabel = BkkLib._plannerGeoTrips.get(idx);
    if (!byLabel) {
      byLabel = new Map();
      (idx.t || []).forEach((t) => {
        const k = String(t[1] || '').trim().toUpperCase();
        if (!byLabel.has(k)) byLabel.set(k, []);
        byLabel.get(k).push(t);
      });
      BkkLib._plannerGeoTrips.set(idx, byLabel);
    }
    return byLabel;
  },
  /* A planner row joined to no timetable row (the planner's own trip). */
  _plannerOwnRow(row) {
    return !!row && !row.gtfs && row.source === 'mavplusz'
      && String(row.tripId || '').indexOf('mavplusz:') === 0;
  },
  /* Whether a line's trips in an index ever ride from the card's origin
     (at: index stops) to its destination (hit(stop index)): null when the
     line can never be boarded at the origin there (the index cannot tell),
     else true or false. The planner answers both ends by their whole station,
     so it lists a line that passes a sibling pole only (Debrecen's 23 at
     Bem tér for an Árpád tér card, which no 23 reaches); the timetable,
     which has every trip of the line, rules such a row out. */
  _lineRides(idx, label, at, hit) {
    const trips = BkkLib._tripsByLabel(idx).get(String(label || '').trim().toUpperCase()) || [];
    let calls = false;
    for (let n = 0; n < trips.length; n++) {
      const ps = trips[n][2] || [];
      const o = ps.findIndex((p, i) => at.has(p) && BkkLib.gtfsBoards(trips[n], i));
      if (o < 0) continue;
      calls = true;
      for (let j = o + 1; j < ps.length; j++) if (hit(ps[j]) && BkkLib.gtfsAlights(trips[n], j)) return true;
    }
    return calls ? false : null;
  },
  /* Index stops that are the place of the points ({lat, lon}: a city
     card's stop): within PLANNER_SAME_M of one, or within PLANNER_NEAR_M
     where none of rivals (the town's other stops' points) is nearer. */
  _stopsNear(idx, points, rivals) {
    const ll = (list) => (list || []).map((p) => p && BkkLib.mapGpsLatLon(p.lat, p.lon)).filter(Boolean);
    const pts = ll(points);
    const others = ll(rivals);
    const out = new Set();
    if (!pts.length) return out;
    const nearest = (list, here) => list.reduce((m, p) => Math.min(m, BkkLib.haversineMeters(p, here)), Infinity);
    (idx.stops || []).forEach((st) => {
      const here = st && BkkLib.mapGpsLatLon(st.lat, st.lon);
      if (!here) return;
      const d = nearest(pts, here);
      if (d <= PLANNER_SAME_M || (d <= PLANNER_NEAR_M && d <= nearest(others, here))) out.add(st.i);
    });
    return out;
  },
  /* An index's stops of the destination's very name (its key or folded
     name), an operator's only for a city card (opIx); a destination picked
     as one of them is that stop and its poles. */
  _stopsNamed(idx, dest, opIx) {
    const picked = BkkLib._pickedDestStop(idx, dest, opIx) && BkkLib._plannerDestStops(idx, dest, opIx);
    if (picked) return picked;
    const key = dest && dest.key ? String(dest.key) : '';
    const fold = BkkLib.fold((dest && (dest.name || dest.key)) || '');
    if (!idx || (!key && !fold)) return [];
    return (idx.stops || []).filter((st) => st && (opIx == null || st.op === opIx)
      && ((key && st.key === key) || (fold && st.fold === fold))).map((st) => st.i);
  },
  /* Index stops' points ({lat, lon}) by index. */
  _stopPoints(idx, indexes) {
    return (indexes || []).map((i) => idx.stops[i]).filter((st) => st && st.lat != null)
      .map((st) => ({ lat: st.lat, lon: st.lon }));
  },
  /* Planner rows joined to no timetable row have no geometry of their own,
     so their map came from Transitous's guess at the line, which on a
     town's coaches ran past both of the card's stops, or past neither. Such
     a row is the Volán timetable's trip of its line that calls at the
     card's origin and then at its destination: its shapes.txt route and
     its own stops (the pins) are put on it. The trip leaving at the row's
     scheduled time (within PLANNER_GEO_SEC) on a day it runs first, else
     the line's trip nearest that time of day (the planner's timetable may
     be a day newer: the route is the same). A row whose line calls at the
     origin in the Volán timetable but never reaches the destination after
     it is left out (_lineRides).
     vidx: the Volán index; origin {id, name, points}: the card's stop, a
     Volán (hkir_) stop or a Volán town network's ("volan-baja:hkir_…"),
     else a city's stop by its points ([{lat, lon}]) and the town's other
     stops' (rivals): the Volán stops at that place (_stopsNear); dest
     {key, name, points, rivals}: the card's destination, a Volán stop of
     its name or at its place.
     Only the planner's hkir trips are Volán's: Kecskemét's own 480 is no
     coach, though a Volán line has that number too. */
  plannerRowsGeo(vidx, rows, origin, dest) {
    const want = (rows || []).filter((r) => r && !r.gtfs && r.source === 'mavplusz' && r.label
      && (!r.plannerTrip || /^hkir:/i.test(r.plannerTrip.id)));
    if (!vidx || !want.length || !origin) return rows;
    const raw = String(origin.id || '');
    const id = raw.indexOf(':') >= 0 ? raw.slice(raw.indexOf(':') + 1) : raw;
    /* The origin: the card's Volán stop and its poles first, else a
       Volán stop near the card's stop. */
    let own = new Set();
    if (/^hkir_\d+/i.test(id)) {
      const st = BkkLib.volanMatchStop(vidx, { id, name: origin.name || '' }, null);
      if (st) {
        own = new Set((vidx.stops || []).filter((s) => s.key === st.key).map((s) => s.i));
        own.add(st.i);
      }
    }
    /* A local card (its stop's points: a city's network, or a Volán
       town network's such as Mohács or Mezőtúr): a coach of a Volán line
       is on it only by the Volán stops at its places. */
    const city = (origin.points || []).length > 0;
    const byLabel = BkkLib._tripsByLabel(vidx);
    const inTimetable = (row) => (byLabel.get(String(row.label).trim().toUpperCase()) || []).length > 0;
    /* The planner answered a sibling pole: no Volán stop is at the card's
       stop (or destination), so no coach of the timetable serves it. */
    const dropCoaches = () => {
      const gone = new Set(want.filter(inTimetable));
      return gone.size ? rows.filter((r) => !gone.has(r)) : rows;
    };
    const around = BkkLib._stopsNear(vidx, origin.points, origin.rivals);
    const area = city ? BkkLib._stopsNear(vidx, origin.points, null) : new Set();
    if (!own.size && !around.size) return city ? dropCoaches() : rows;
    const originAt = (t) => {
      const ps = t[2] || [];
      const o = ps.findIndex((p, i) => own.has(p) && BkkLib.gtfsBoards(t, i));
      return o >= 0 ? o : ps.findIndex((p, i) => around.has(p) && BkkLib.gtfsBoards(t, i));
    };
    /* The destination: Volán stops of its very name or near its points;
       else the timetable's own looser match (a town, a station's name). */
    let exact = new Set(BkkLib._stopsNamed(vidx, dest, null));
    const near = BkkLib._stopsNear(vidx, dest && dest.points, dest && dest.rivals);
    if (city) {
      /* A stop of the destination's name in another town is not it, and a
         town's looser match is not a city stop's place. */
      const within = BkkLib._stopsNear(vidx, dest && dest.points, null);
      exact = new Set(Array.from(exact).filter((i) => within.has(i)));
      /* A Volán stop's card with no destination keeps its coaches: the
         stop is theirs, and nothing is there to check them against. */
      if (!exact.size && !near.size) return !dest && /^hkir_\d+/i.test(id) ? rows : dropCoaches();
    }
    const { destKey, destFold, destOpts } = BkkLib.gtfsDestMatch(vidx, dest);
    if (!exact.size && !near.size && !destKey && !destFold) return rows;
    const loose = !exact.size && !near.size;
    /* The trip's stop after the origin (o) that is the destination: one of
       its name first, else one near it, else the looser match; -1 none. */
    const destAt = (t, o) => {
      const ps = t[2] || [];
      const tiers = loose
        ? [(p) => BkkLib.volanDestHit(vidx.stops[p], destKey, destFold, destOpts)]
        : [(p) => exact.has(p), (p) => near.has(p)];
      for (let k = 0; k < tiers.length; k++) {
        for (let j = o + 1; j < ps.length; j++) if (tiers[k](ps[j]) && BkkLib.gtfsAlights(t, j)) return j;
      }
      return -1;
    };
    /* Yesterday, today and tomorrow, each with its date: a trip is taken
       at its time only on a day its calendar runs it (a Sunday variant of
       the same line and time is another route). */
    const days = [-1, 0, 1].map((off) => BkkLib.volanDay(off));
    const out = new Set();
    want.forEach((row) => {
      const sched = Number(row.sched);
      if (!Number.isFinite(sched)) return;
      const schedBase = BkkLib.volanDay(0, sched * 1000).base;
      const trips = byLabel.get(String(row.label).trim().toUpperCase()) || [];
      let calls = false;
      /* The row's very trip (its time at the card's stop, on a day it
         runs): whether one of them rides on to the destination. */
      let timed = false;
      let best = null;
      let areaBest = null;
      for (let n = 0; n < trips.length; n++) {
        const t = trips[n];
        const ps = t[2] || [];
        const mins = t[3] || [];
        const o = originAt(t);
        /* The day the trip runs at the row's time at stop k, if it does. */
        const dayAt = (k) => {
          const m = Number(mins[k]);
          return Number.isFinite(m) ? days.find((d) => Math.abs(d.base + m * 60 - sched) <= PLANNER_GEO_SEC
            && BkkLib.volanServiceOk(vidx, t[0], d.ymd, d.dow)) : undefined;
        };
        /* On a city card the planner's time is at a pole of its station,
           any Volán stop around the card's stop (area): the row's very
           trip is the one there then, though it may call at none of the
           card's place. */
        if (city && o < 0) {
          if (ps.some((p, k) => area.has(p) && dayAt(k) !== undefined)) timed = true;
          continue;
        }
        if (o < 0) continue;
        /* Only a call at the card's own Volán stop rules a line out; on a
           city card, a call at its place. */
        if (!own.size || own.has(ps[o])) calls = true;
        const atMin = Number(mins[o]);
        if (!Number.isFinite(atMin)) continue;
        let day = dayAt(o);
        /* At a pole around the card's stop only: taken once no trip is
           there then at the card's own place (areaBest). */
        let byArea;
        if (day === undefined && city) {
          const k = ps.findIndex((p, j) => area.has(p) && dayAt(j) !== undefined);
          if (k >= 0) byArea = dayAt(k);
        }
        const to = destAt(t, o);
        if (day !== undefined || byArea !== undefined) timed = true;
        if (to < 0) continue;
        if (day !== undefined) {
          best = { t, o, to, base: day.base, gap: -1 };
          break;
        }
        if (byArea !== undefined) {
          if (!areaBest) areaBest = { t, o, to, base: byArea.base, gap: -1 };
          continue;
        }
        /* Seconds between the two times of day, either way round midnight:
           the timetable's minutes are Budapest's, not UTC's. */
        const diff = ((((sched - schedBase - atMin * 60) % 86400) + 86400) % 86400);
        const gap = Math.min(diff, 86400 - diff);
        if (!best || gap < best.gap) best = { t, o, to, base: sched - atMin * 60, gap };
      }
      if (areaBest && (!best || best.gap >= 0)) best = areaBest;
      /* The row's own trip leaves the card's stop but never reaches its
         destination (5285 at Kiskunhalas's bus station towards Kelebia,
         for a card to the town centre that only the other way's 5285
         reaches): not a ride, and the other way's map is not its map. */
      if (timed && (!best || best.gap >= 0)) {
        /* A Volán card's destination is matched by name, which may miss
           a pole: there the row stays, its map the planner's own. */
        if (city) out.add(row);
        return;
      }
      if (best) row.gtfs = BkkLib.gtfsTripGeo(vidx, best.t, best.o, best.to, best.base);
      /* A line the timetable runs from the card's stop, never on to its
         destination; on a city card also a line of the timetable that
         never calls at the card's place (the planner answered a sibling
         pole across town). */
      else if (calls || (city && trips.length)) out.add(row);
    });
    return out.size ? rows.filter((r) => !out.has(r)) : rows;
  },
  _plannerGeoTrips: new WeakMap(),
  /* Planner rows over a Volán or city card's timetable rows (gtfsDepartures):
     the planner's list, times and delays; each joined to the timetable row
     of its trip (else of its line within PLANNER_JOIN_SEC) for that row's
     trip id, map geometry and realtime descriptor. look: the card's colours
     and vehicle kind ({color, text, vehicle, rawType}). */
  /* origin: the card's origin stop ids (plannerGtfsRequest's
     origin.stops). The planner answers a stop's whole station, so a
     departure from a sibling pole elsewhere in town (5650 at Bátaszék's
     bus station for a Kossuth utca 57. card) comes back too; joined to no
     timetable row, and leaving from none of the card's stops, it is left
     out: its map would run past both of the card's stops. */
  mergePlannerGtfs(plannerRows, gtfsRows, look, dest, limit, nowSec, origin) {
    /* When the planner told of its rows (plannerStillKnown). */
    const plannerAt = nowSec || Math.floor(Date.now() / 1000);
    const free = (gtfsRows || []).slice();
    const used = new Set();
    const byTrip = new Map();
    free.forEach((row, i) => {
      const rt = row && row.rt;
      if (!rt || !rt.trip) return;
      const k = String(rt.trip) + '@' + String(rt.date || '');
      byTrip.set(k, (byTrip.get(k) || []).concat(i));
    });
    const tail = (id) => {
      const s = String(id || '');
      const at = s.indexOf(':');
      return at >= 0 ? s.slice(at + 1) : s;
    };
    const label = (text) => String(text || '').trim().toUpperCase();
    /* The timetable row of the planner's trip. A loop trip has a row for
       each of its departures: the nearest in time. */
    const tripAt = (p) => {
      const off = (i) => Math.abs(Number(free[i].sched) - Number(p.sched));
      return (byTrip.get(tail(p.trip_id) + '@' + String(p.date || ''))
        || byTrip.get(String(p.trip_id) + '@' + String(p.date || '')) || [])
        .slice().sort((a, b) => off(a) - off(b))[0];
    };
    /* The timetable rows of the planner's trips: no other trip of the line
       a minute off takes one. */
    const taken = new Set((plannerRows || []).map(tripAt));
    /* The planner lists a trip at each pole of the station it calls at
       (Székesfehérvár's 34 at stand 13, and at stand 11 a minute later).
       Within LOOP_GAP_MIN of its row that is the same departure, as in the
       timetable (gtfsDepartures); later, a loop's next one. */
    const listed = new Map();
    const listedNear = (p, sched) => {
      if (!p.trip_id) return false;
      const k = tail(p.trip_id) + '@' + String(p.date || '');
      const at = listed.get(k) || [];
      if (at.some((s) => Math.abs(sched - s) < LOOP_GAP_MIN * 60)) return true;
      listed.set(k, at.concat(sched));
      return false;
    };
    const out = [];
    (plannerRows || []).forEach((p) => {
      const sched = Number(p.sched);
      const dep = Number(p.dep);
      if (!Number.isFinite(sched) || !Number.isFinite(dep) || !departureStillDue(dep, nowSec)) return;
      let at = tripAt(p);
      if (at !== undefined && used.has(at)) at = undefined;
      if (at === undefined) {
        let best = -1;
        let gap = PLANNER_JOIN_SEC + 1;
        free.forEach((g, i) => {
          if (used.has(i) || taken.has(i) || !g || label(g.label) !== label(p.route)) return;
          const d = Math.abs(Number(g.sched) - sched);
          if (d < gap) {
            gap = d;
            best = i;
          }
        });
        if (best >= 0) at = best;
      }
      const live = { source: 'mavplusz', dep, sched, delay: dep - sched, rtDelay: false, plannerLive: !!p.realtime, plannerAt };
      /* The planner's own trip, for its route on the map (planner_trip). */
      if (p.trip_id && p.date) live.plannerTrip = { id: String(p.trip_id), date: String(p.date) };
      const travel = p.travel != null && Number.isFinite(Number(p.travel)) ? Number(p.travel) : null;
      if (at === undefined && p.at_origin !== true && !BkkLib.plannerAtOrigin(p.stop, origin)) return;
      if (listedNear(p, sched)) return;
      if (at !== undefined) {
        used.add(at);
        const g = free[at];
        out.push(Object.assign({}, g, live, {
          head: (dest && dest.name) ? g.head : (p.headsign || g.head),
          platform: String(p.platform || g.platform || ''),
          travel: travel != null ? travel : g.travel,
        }));
        return;
      }
      const kind = BkkLib.gtfsRouteKind(p.route_type, look.vehicle, look.rawType);
      out.push(Object.assign({
        tripId: 'mavplusz:' + String(p.trip_id || '') + ':' + String(p.date || ''),
        label: String(p.route || p.train || '?'),
        color: look.color,
        text: look.text,
        vehicle: kind.vehicle,
        rawType: kind.rawType,
        head: (dest && dest.name) || String(p.headsign || ''),
        platform: String(p.platform || ''),
        wheelchair: false,
        bikesAllowed: false,
        trainNumber: '',
        travel,
      }, live));
    });
    out.sort((a, b) => a.dep - b.dep);
    return out.slice(0, limit);
  },
  /* Whether what the planner told of a row (or of its delay) stands while
     the planner does not answer. */
  plannerStillKnown(row, nowSec) {
    return (nowSec - Number(row.plannerAt || 0)) * 1000 <= PLANNER_KNOWN_MS;
  },
  /* A Volán (city null) or city card's rows from the planner over its
     timetable rows, or null for the timetable's own (gtfsRows).
     opts.onFailed(): the planner did not answer, so what it listed before
     is unknown, not gone. */
  async plannerGtfsRows(hass, idx, gtfsRows, opts) {
    if (!BkkLib.hasPlannerBoard(hass) || !idx) return null;
    const opIx = opts.city ? BkkLib.opIx(idx, opts.city) : null;
    const data = opIx != null && opIx < 0
      ? BkkLib.plannerBareRequest(opts)
      : BkkLib.plannerGtfsRequest(idx, opts.stopId, opts.originName, opIx, opts.dest,
        opts.minutesAfter, opts.routes, opts.walkMinutes);
    if (!data) return null;
    const rows = await BkkLib.plannerBoard(hass, data);
    if ((rows === PLANNER_FAILED || rows === PLANNER_BUSY) && opts.onFailed) opts.onFailed();
    if (!rows || !rows.length) return null;
    const look = opts.city
      ? { color: '#0F6FC6', text: '#ffffff', vehicle: 'bus', rawType: 'BUS' }
      : { color: '#F9AB13', text: '#000000', vehicle: 'coach', rawType: 'COACH' };
    let merged = BkkLib.mergePlannerGtfs(rows, gtfsRows, look, opts.dest, data.limit, opts.nowSec,
      data.origin && data.origin.stops);
    /* plannerTo: up to when (scheduled time) the answer is the whole board.
       A full one ends at its last departure, else it is the card's window. */
    const last = Math.max(...merged.map((r) => Number(r.sched)));
    const end = (opts.nowSec || Math.floor(Date.now() / 1000)) + data.minutes_after * 60 - PLANNER_EDGE_SEC;
    const plannerTo = rows.length < data.limit ? Math.max(last, end) : last;
    merged.forEach((r) => { r.plannerTo = plannerTo; });
    /* The planner's own trips of a line this timetable runs from the
       card's stop but never on to its destination: left out (_lineRides). */
    const ends = BkkLib.plannerCardStops(idx, opts.stopId, opts.originName, opIx, opts.dest);
    if (ends && ends.dest.length) {
      const own = new Set(ends.dest);
      merged = merged.filter((r) => !BkkLib._plannerOwnRow(r)
        || BkkLib._lineRides(idx, r.label, ends.at, (p) => own.has(p)) !== false);
    }
    return merged.length ? merged : null;
  },
  /* A planner train's kind (ELVIRA's railKind), name and number from its
     text ("746 BÉKÉS InterCity" -> IC, BÉKÉS, 746). */
  plannerTrain(text) {
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const number = words.length && /^\d{1,6}$/.test(words[0]) ? words.shift() : '';
    let rest = words.join(' ');
    let kind = '';
    const folded = foldKind(rest);
    for (let i = 0; i < RAIL_KINDS.length; i++) {
      const [word, short] = RAIL_KINDS[i];
      if (folded === word || folded.endsWith(' ' + word)) {
        kind = short;
        rest = rest.slice(0, Math.max(0, rest.length - word.length)).trim();
        break;
      }
    }
    return { number, kind, name: rest.replace(/[\s-]+$/, '').trim() };
  },
  /* The planner's trains as a MÁV card's rows (as ELVIRA's: label the line
     the planner names (G43, S30, IR87), else the train's name, else its
     kind, headed by its terminus). */
  plannerMavRows(plannerRows, nowSec, limit) {
    const out = [];
    (plannerRows || []).forEach((p) => {
      const sched = Number(p.sched);
      const dep = Number(p.dep);
      if (!Number.isFinite(sched) || !Number.isFinite(dep) || !departureStillDue(dep, nowSec)) return;
      const train = BkkLib.plannerTrain(p.train);
      const end = String(p.trip_headsign || p.headsign || '');
      const kindLabel = train.kind === 'S' ? 'SV' : train.kind;
      const route = String(p.route || '').trim();
      const line = RAIL_LINE.test(route) ? route : '';
      out.push({
        tripId: 'mavplusz:' + String(p.trip_id || '') + ':' + String(p.date || ''),
        source: 'mavplusz',
        label: line || train.name || kindLabel || route || train.number || '?',
        plannerLine: !!line,
        plannerRoute: !!route,
        railKind: train.kind,
        head: end,
        end,
        dep,
        sched,
        delay: dep - sched,
        plannerLive: !!p.realtime,
        platform: String(p.platform || ''),
        vehicle: 'rail',
        rawType: 'RAIL',
        trainNumber: train.number,
        travel: p.travel != null && Number.isFinite(Number(p.travel)) ? Number(p.travel) : null,
        booking: false,
        bikesAllowed: false,
        wheelchair: false,
        nationalPass: false,
        reservationFreeSection: false,
        color: '#4477aa',
        text: '#ffffff',
      });
    });
    out.sort((a, b) => a.dep - b.dep);
    return out.slice(0, limit);
  },
  /* ELVIRA's answer onto the planner's trains, by number within
     PLANNER_ELVIRA_JOIN_SEC: its line or name for a label, its platform
     where the planner gave none, its booking, pass and bike flags, and
     whether it is cancelled (the planner may list such a train as running).
     No row is added or removed. */
  enrichPlannerFromElvira(rows, elviraRows, canceledOnly) {
    const byNum = new Map();
    (elviraRows || []).forEach((e) => {
      const num = String((e && e.trainNumber) || '').replace(/^0+/, '');
      if (!num) return;
      if (!byNum.has(num)) byNum.set(num, []);
      byNum.get(num).push(e);
    });
    return (rows || []).map((row) => {
      const num = String(row.trainNumber || '').replace(/^0+/, '');
      const cands = byNum.get(num) || [];
      let best = null;
      let gap = PLANNER_ELVIRA_JOIN_SEC + 1;
      cands.forEach((e) => {
        const d = Math.abs(Number(e.sched || e.dep || 0) - Number(row.sched || 0));
        if (d < gap) {
          gap = d;
          best = e;
        }
      });
      if (!best) return row;
      if (canceledOnly) return best.canceled ? Object.assign({}, row, { canceled: true }) : row;
      const out = Object.assign({}, row);
      const lab = String(best.label || '').trim();
      if (out.plannerLine) {
        /* The planner's own line stays: one ELVIRA words otherwise would
           change back and forth on every poll. */
      } else if (lab && !/^\d+$/.test(lab) && lab !== out.label) {
        out.label = lab;
        /* The row was listed (and painted, applyRailBadge) before ELVIRA
           answered, by the planner's kind: a személyvonat as Sz, grey. The
           line ELVIRA names (G43, Z30, S30) has a colour of its own: back to
           the unpainted one, so the next paint gives the line's. */
        out.color = '#4477aa';
        out.text = '#ffffff';
      } else if ((!lab || /^\d+$/.test(lab)) && out.plannerLabel != null && out.label !== out.plannerLabel) {
        /* ELVIRA answered for this train and names it no line: the line
           carried from before (keepPlannerLines) is wrong now, the
           planner's kind goes back on it, unpainted. */
        out.label = out.plannerLabel;
        if (out.plannerRailKind) out.railKind = out.plannerRailKind;
        out.color = '#4477aa';
        out.text = '#ffffff';
      }
      if (best.railKind) out.railKind = String(best.railKind);
      if (!out.platform && best.platform) out.platform = String(best.platform);
      ['booking', 'nationalPass', 'reservationFreeSection', 'bikesAllowed', 'wheelchair'].forEach((k) => {
        if (best[k]) out[k] = true;
      });
      if (best.canceled != null) out.canceled = !!best.canceled;
      return out;
    });
  },
  /* Keeps the line of every train ELVIRA listed (trainLinesStored). */
  rememberTrainLines(elviraRows) {
    const memo = trainLinesStored();
    const now = Date.now();
    let changed = false;
    (elviraRows || []).forEach((e) => {
      const num = trainKey(e && e.trainNumber);
      if (!num) return;
      const lab = String(e.label || '').trim();
      const label = lab && !/^\d+$/.test(lab) ? lab : '';
      const end = String(e.end || '').trim();
      const old = memo[num];
      if (old && old.label === label && (old.end || '') === end && now - old.ts < 86400000) return;
      memo[num] = { label, ts: now, end };
      changed = true;
    });
    if (!changed) return;
    try {
      const out = {};
      Object.keys(memo).sort((a, b) => memo[b].ts - memo[a].ts).slice(0, TRAIN_LINES_KEEP)
        .forEach((k) => { out[k] = memo[k]; });
      trainLinesMemo = out;
      globalThis.localStorage.setItem(TRAIN_LINES_KEY, JSON.stringify(out));
    } catch (_e) { /* private window or storage off: this page's memo still holds it */ }
  },
  /* The line kept for a train number: a string ('' for a train ELVIRA
     names no line for), or null for one ELVIRA has not listed yet. */
  knownTrainLine(trainNumber) {
    const hit = BkkLib.knownTrain(trainNumber);
    return hit ? hit.label : null;
  },
  /* The same with when it was said and where the train ends: {label, ts,
     end}. One kept by an older version has no end. */
  knownTrain(trainNumber) {
    const num = trainKey(trainNumber);
    return (num && trainLinesStored()[num]) || null;
  },
  /* A MÁV card's trains from the planner: the stations' codes as ELVIRA's
     (names.js elviraResolveCode, memoised), its window, its row cap. null
     when it could not be asked or did not answer, [] when it is reachable
     but gave no train (none runs, all cancelled, its rate limit). */
  async plannerMavBoard(ix, hass, originId, destId, minutesAfter, opts, nowSec) {
    if (!BkkLib.hasPlannerBoard(hass)) return null;
    opts = opts || {};
    const origin = BkkLib.elviraStationCode(originId)
      || await BkkLib.elviraResolveCode(ix, opts.apiKey, originId, opts.originName || '');
    const wantsDest = !!(destId || opts.destName);
    const dest = !wantsDest ? '' : (BkkLib.elviraStationCode(destId)
      || await BkkLib.elviraResolveCode(ix, opts.apiKey, destId, opts.destName || ''));
    if (!origin || (wantsDest && !dest)) return null;
    const data = BkkLib.plannerMavRequest(origin, dest, minutesAfter, null, opts.walkMinutes);
    if (!data) return null;
    const rows = await BkkLib.plannerBoard(hass, data);
    if (!rows || rows === PLANNER_FAILED) return null;
    return BkkLib.plannerMavRows(rows, nowSec, data.limit);
  },
  /* A MÁV card's trains from the timetable in the integration's MÁV index
     (planner_board with timetable: no request leaves Home Assistant), or
     null. The stations go by code, else by name: the search that finds a
     missing code needs FUTÁR. */
  async mavTimetableBoard(hass, originId, destId, minutesAfter, opts, nowSec) {
    if (!BkkLib.hasPlannerBoard(hass)) return null;
    opts = opts || {};
    const end = (id, name) => {
      const out = {};
      const code = BkkLib.elviraStationCode(id) || BkkLib.elviraCodeFromName(name);
      const text = String(name || '').trim().slice(0, 100);
      if (code) out.code = code;
      if (text) out.name = text;
      return code || text ? out : null;
    };
    const origin = end(originId, opts.originName);
    if (!origin) return null;
    const data = {
      feed: 'mav', origin, minutes_after: minutesAfter, limit: maxDepartureRows(minutesAfter, opts.walkMinutes), timetable: true,
    };
    if (destId || opts.destName) data.dest = end(destId, opts.destName);
    if (data.dest === null) return null;
    const payload = BkkLib.servicePayload(await BkkLib._plannerCall(hass, data));
    if (!payload || payload.error || !Array.isArray(payload.departures)) return null;
    return BkkLib.plannerMavRows(payload.departures.filter((r) => r && typeof r === 'object'), nowSec, data.limit);
  },
  /* A BKK card's departures from the BKK timetable the integration keeps
     (planner_board with timetable), or null. routeIds: the card's own, a
     filter only without a destination (keepFutarCandidate): with one they
     are the lines found when the card was set up, by night the night ones. */
  async bkkTimetableBoard(hass, originId, dest, routeIds, minutesAfter, originName, nowSec, walkMinutes) {
    if (!BkkLib.hasPlannerBoard(hass)) return null;
    const end = (id, name) => {
      const out = {};
      if (/^BKK_/i.test(String(id || ''))) out.stops = [String(id)];
      const text = String(name || '').trim().slice(0, 100);
      if (text) out.name = text;
      return out.stops || text ? out : null;
    };
    const origin = end(originId, originName);
    if (!origin) return null;
    const limit = maxDepartureRows(minutesAfter, walkMinutes);
    const data = { feed: 'bkk', origin, minutes_after: minutesAfter, limit, timetable: true };
    if (dest && (dest.id || dest.name || dest.key)) data.dest = end(dest.id, dest.name || dest.key);
    if (data.dest === null) return null;
    if (!data.dest && routeIds && routeIds.length) data.routes = routeIds.slice(0, 32).map(String);
    const payload = BkkLib.servicePayload(await BkkLib._plannerCall(hass, data));
    if (!payload || payload.error || !Array.isArray(payload.departures)) return null;
    return payload.departures
      .filter((p) => p && typeof p === 'object' && departureStillDue(Number(p.dep), nowSec))
      .map((p) => Object.assign({
        tripId: String(p.trip_id || ''),
        source: 'gtfs',
        label: String(p.route || '') || '?',
        head: String(p.headsign || ''),
        pole: String(p.stop || ''),
        dep: Number(p.dep),
        sched: Number(p.sched),
        delay: 0,
        platform: '',
        travel: p.travel != null && Number.isFinite(Number(p.travel)) ? Number(p.travel) : null,
        color: `#${p.color || '4477aa'}`,
        text: `#${p.text_color || 'ffffff'}`,
      }, BkkLib.gtfsRouteKind(p.route_type, 'bus', 'BUS')));
  },
  /* A MÁV card's planner request: its stations' codes. */
  plannerMavRequest(originCode, destCode, minutesAfter, at, walkMinutes) {
    if (!/^\d{9}$/.test(String(originCode || ''))) return null;
    const data = {
      feed: 'mav',
      origin: { code: String(originCode) },
      minutes_after: minutesAfter,
      limit: maxDepartureRows(minutesAfter, walkMinutes),
    };
    if (destCode) {
      if (!/^\d{9}$/.test(String(destCode)) || destCode === originCode) return null;
      data.dest = { code: String(destCode) };
    }
    if (at != null) data.at = at;
    return data;
  },
});
