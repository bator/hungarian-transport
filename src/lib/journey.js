import { clampMinutesAfter, pad2, tzDow, tzFields, tzShiftYmd } from '../config.js';
import { needIndexes } from '../lib/context.js';
import { BkkLib, register } from '../lib/core.js';
import './alerts.js';
import { RT_MAX_TRIPS } from './realtime.js';

/* The city rides of a timetable journey asked of the realtime feeds: from
   this long after their arrival, as far as it is known (a ride under way,
   however late), to this far ahead. */
const LIVE_BEHIND_S = 10 * 60;
const LIVE_AHEAD_S = 3 * 3600;
/* Other trips of a ride's lines weighed against its own on live times:
   from this long before it (one running late) to this long after (one on
   time while it is late), at most this many of each. */
const LIVE_ALT_BACK_S = 30 * 60;
const LIVE_ALT_AHEAD_S = 30 * 60;
const LIVE_ALTS = 3;
/* How many itineraries the plan for now asks for at least: one is shown.
   All that leave within the look-ahead come back anyway; a greater number
   only has Transitous search on, for hours or days, on a rural pair. */
const NOW_ITINERARIES = 5;
/* How often a plan is chosen again after asking the rides it newly takes. */
const LIVE_ROUNDS = 4;
/* Is a leg a city ride the feeds may know something of now? */
const liveAskable = (leg, nowSec, behindS) => {
  const lv = leg && !leg.walk && leg.live;
  if (!lv || !lv.rt || !(lv.sched > 0) || lv.sched > nowSec + LIVE_AHEAD_S) return false;
  return Math.max(lv.schedArr, (leg.endMs || 0) / 1000) >= nowSec - behindS;
};
/* The key a trip's cancellation is kept under (realtime.js _rtFlagSet)
   whatever its stops, from its realtime descriptor: the feed's trip, else
   the line and its start; '' when neither tells which trip it is. */
const cancelKey = (rt) => {
  if (!rt || !(rt.trip || rt.start != null)) return '';
  return ['c|trip', rt.feed, rt.trip || rt.route + '@' + rt.start, rt.date].join('|');
};
/* A leg's live alerts after an answer: its list, or after a partial one
   (a feed failed) the answer's with the leg's own after them. */
const liveAlertsAfter = (before, got) => (got.partial === true
  ? BkkLib.rtAlertsBeside(got.alerts, before, Math.floor(Date.now() / 1000))
  : got.alerts);

register({
  /* FUTÁR plan-trip: itinerary duration and walkTime are seconds.
     Each leg duration is milliseconds. */
  journeyFromPlan(payload) {
    const its = ((((payload || {}).data || {}).entry || {}).plan || {}).itineraries || [];
    if (!its.length) return null;
    return BkkLib.futarJourney(BkkLib.bestItinerary(its, (it) => Number(it.endTime)));
  },
  /* The itinerary that arrives first; among equal arrivals the shorter ride,
     then fewer transfers. The search window spans hours: the shortest
     duration alone picked a trip leaving almost three hours later. */
  bestItinerary(its, endMs) {
    const arrive = (it) => {
      const v = endMs(it);
      return Number.isFinite(v) && v > 0 ? v : Infinity;
    };
    const rides = (it) => (it.legs || []).filter((leg) => {
      const mode = String(leg.mode || '').toUpperCase();
      return mode && mode !== 'WALK';
    }).length;
    let best = its[0];
    its.forEach((it) => {
      const a = arrive(it);
      const b = arrive(best);
      if (a !== b) {
        if (a < b) best = it;
        return;
      }
      const da = Number(it.duration || 1e15);
      const db = Number(best.duration || 1e15);
      if (da !== db) {
        if (da < db) best = it;
        return;
      }
      if (rides(it) < rides(best)) best = it;
    });
    return best;
  },
  journeysFromPlan(payload) {
    const its = ((((payload || {}).data || {}).entry || {}).plan || {}).itineraries || [];
    return its.map((it) => BkkLib.futarJourney(it)).filter(Boolean);
  },
  futarJourney(best) {
    if (!best) return null;
    const legs = [];
    const tripStart = BkkLib.epochMs(best.startTime);
    let prevEnd = tripStart;
    (best.legs || []).forEach((leg) => {
      const sec = Math.round(Number(leg.duration || 0) / 1000);
      const walk = String(leg.mode || '').toUpperCase() === 'WALK';
      const startMs = BkkLib.epochMs(leg.startTime);
      const endMs = BkkLib.epochMs(leg.endTime);
      let waitMin = 0;
      if (!walk && startMs && prevEnd) {
        waitMin = Math.round((startMs - prevEnd) / 60000);
        if (waitMin < 1) waitMin = 0;
      }
      if (endMs) prevEnd = endMs;
      else if (startMs) prevEnd = startMs;
      let minutes = sec <= 0 ? 0 : Math.max(1, Math.round(sec / 60));
      let meters = Math.max(0, Math.round(Number(leg.distance || 0)));
      if (!meters && walk) meters = minutes * 80;
      if (minutes <= 0) {
        if (walk && meters < 25) return;
        minutes = 1;
      }
      const from = leg.from || {};
      const to = leg.to || {};
      const fromLat = Number(from.lat);
      const fromLon = Number(from.lon);
      const toLat = Number(to.lat);
      const toLon = Number(to.lon);
      legs.push({
        walk,
        startMs: startMs || undefined,
        endMs: endMs || undefined,
        minutes,
        meters,
        label: String(leg.routeShortName || ''),
        headsign: String(leg.headsign || ''),
        color: String(leg.routeColor || '').replace(/#/g, ''),
        text: String(leg.routeTextColor || '').replace(/#/g, ''),
        rail: /RAIL/i.test(String(leg.mode || '')) || undefined,
        fromId: String(from.stopId || ''),
        toId: String(to.stopId || ''),
        from: String(from.name || ''),
        to: String(to.name || ''),
        waitMin,
        tripId: String(leg.tripId || ''),
        shape: BkkLib.decodePolyline(leg.legGeometry),
        fromLat: Number.isFinite(fromLat) ? fromLat : undefined,
        fromLon: Number.isFinite(fromLon) ? fromLon : undefined,
        toLat: Number.isFinite(toLat) ? toLat : undefined,
        toLon: Number.isFinite(toLon) ? toLon : undefined,
      });
    });
    if (!legs.length) return null;
    const waitMin = legs.reduce((sum, leg) => sum + (leg.waitMin || 0), 0);
    return {
      durationMin: Math.max(1, Math.round(Number(best.duration || 0) / 60)),
      walkMin: Math.max(0, Math.round(Number(best.walkTime || 0) / 60)),
      waitMin,
      transfers: Math.max(0, Number(best.transfers || 0)),
      startMs: BkkLib.epochMs(best.startTime) || undefined,
      endMs: BkkLib.epochMs(best.endTime) || undefined,
      legs,
    };
  },
  /* MOTIS and FUTÁR name coordinate endpoints START and END. */
  nameJourneyEnds(journey, origin, dest) {
    if (!journey || !Array.isArray(journey.legs)) return journey;
    const from = String((origin && origin.name) || '').trim();
    const to = String((dest && dest.name) || '').trim();
    journey.legs.forEach((leg) => {
      if (from && /^start$/i.test(String(leg.from || '').trim())) leg.from = from;
      if (to && /^end$/i.test(String(leg.to || '').trim())) leg.to = to;
    });
    return journey;
  },
  /* FUTÁR plan-trip parameters for a chosen moment (Budapest wall clock). */
  futarPlanTime(opts) {
    const ms = Number(opts && opts.time);
    if (!(ms > 0)) return {};
    const f = tzFields(new Date(ms));
    const out = {
      date: `${f.y}-${pad2(f.mo)}-${pad2(f.d)}`,
      time: `${pad2(f.h)}:${pad2(f.mi)}`,
    };
    if (opts.arriveBy) out.arriveBy = 'true';
    return out;
  },
  /* Keep only itineraries nobody beats: drop one when another leaves no
     earlier and arrives no later (a 22:39 → 06:52 night wait next to a
     01:56 → 04:33). Ties keep the one with fewer transfers. */
  dropDominatedJourneys(list) {
    const items = (Array.isArray(list) ? list : []).filter(Boolean);
    return items.filter((a) => {
      if (!a.startMs || !a.endMs) return true;
      return !items.some((b) => {
        if (b === a || !b.startMs || !b.endMs) return false;
        if (b.startMs < a.startMs || b.endMs > a.endMs) return false;
        if (b.startMs > a.startMs || b.endMs < a.endMs) return true;
        return (b.transfers || 0) < (a.transfers || 0);
      });
    });
  },
  /* FUTÁR plan-trip between two stops, with the request's own parameters
     (how many itineraries, the window or the time). Null when either end
     has no FUTÁR place, or without FUTÁR; a request that fails throws. */
  async futarPlanTrip(apiKey, origin, dest, params) {
    if (!BkkLib.hasFutar(apiKey)) return null;
    const [fromPlace, toPlace] = await Promise.all([
      BkkLib.planPlace(apiKey, origin),
      BkkLib.planPlace(apiKey, dest),
    ]);
    if (!fromPlace || !toPlace) return null;
    return BkkLib.fetch(apiKey, 'plan-trip.json', Object.assign({
      fromPlace,
      toPlace,
      mode: 'TRANSIT,WALK',
    }, params), true);
  },
  /* Several itineraries for the planner's chosen time: Transitous first,
     FUTÁR plan-trip when it has none. Nothing found with Transitous down,
     or because ELVIRA did not say which trains go on from the city's
     station, rejects: that is "try again", not "no route for this time".
     FUTÁR finding nothing is no answer then: it knows Budapest only. */
  async planJourneys(ix, apiKey, origin, dest, hass, opts) {
    needIndexes(ix);
    opts = opts || {};
    [origin, dest] = await BkkLib.withGtfsCoords(ix, [origin, dest]);
    const now = Date.now();
    const at = Number(opts.time) || now;
    /* An arrive-by search goes back in time until it has enough
       itineraries: those that have left by now are no answer to a moment
       still ahead, and with no other one the next source is asked. A time
       already past lists what ran then. */
    const ahead = (found) => (opts.arriveBy && at > now
      ? found.filter((j) => !j.startMs || j.startMs >= now - 60000) : found);
    const motis = await BkkLib.transitousJourneysResult(origin, dest, opts);
    let list = ahead(motis.list);
    let failed = motis.failed;
    if (!list.length) {
      try {
        const data = await BkkLib.futarPlanTrip(apiKey, origin, dest,
          Object.assign({ numItineraries: '6' }, BkkLib.futarPlanTime(opts)));
        if (data) {
          list = ahead(BkkLib.journeysFromPlan(data).filter((j) => j.legs.some((leg) => !leg.walk)));
        }
      } catch (_e) {
        list = [];
        if (!motis.answered) failed = true;
      }
    }
    /* A city feed's stop to a station has no planner of its own: the
       city ride to the station and the train, as "Most" finds it. */
    const asked = { railFailed: false };
    if (!list.length) {
      const viaCity = await BkkLib.timedCityRailJourney(ix, apiKey, hass, origin, dest, Object.assign({}, opts, { asked }));
      if (viaCity) list = [viaCity];
    }
    if (!list.length && (asked.railFailed || failed)) throw new Error('route search unavailable');
    list.forEach((j) => BkkLib.nameJourneyEnds(j, origin, dest));
    list = BkkLib.dropDominatedJourneys(list);
    const key = opts.arriveBy ? 'endMs' : 'startMs';
    list.sort((a, b) => (a[key] || at) - (b[key] || at));
    if (opts.arriveBy) {
      /* Latest arrivals before the requested time first. */
      list.reverse();
    }
    return list.slice(0, opts.max || 6);
  },
  /* cityRailJourney for a chosen time. Departing: leave then. Arriving:
     leave an hour, two, three before (never before now) and take the
     latest start that is there in time. */
  async timedCityRailJourney(ix, apiKey, hass, origin, dest, opts) {
    needIndexes(ix);
    const at = Number(opts && opts.time) || Date.now();
    const asked = opts && opts.asked;
    if (!(opts && opts.arriveBy)) return BkkLib.cityRailJourney(ix, apiKey, hass, origin, dest, { time: at, asked });
    const starts = [];
    [60, 120, 180].forEach((back) => {
      const start = Math.max(at - back * 60000, Date.now());
      if (start < at && starts.indexOf(start) < 0) starts.push(start);
    });
    for (let i = 0; i < starts.length; i++) {
      const j = await BkkLib.cityRailJourney(ix, apiKey, hass, origin, dest, { time: starts[i], asked });
      if (!j) continue;
      if (j.endMs && j.endMs <= at) return j;
    }
    return null;
  },
  /* The best journey leaving now, or null. As with planJourneys, nothing
     found with Transitous down, or with ELVIRA down, rejects. Transitous is
     asked once more before that: its public server has short bad spells, and
     the planner does not poll. */
  async planJourney(ix, apiKey, origin, dest, hass, opts) {
    needIndexes(ix);
    opts = opts || {};
    [origin, dest] = await BkkLib.withGtfsCoords(ix, [origin, dest]);
    const asked = { failed: false, answered: false, railFailed: false };
    const motis = await BkkLib.transitousJourney(origin, dest,
      Object.assign({ numItineraries: NOW_ITINERARIES }, opts), asked);
    if (motis && motis.legs.some((leg) => !leg.walk)) return BkkLib.nameJourneyEnds(motis, origin, dest);
    let down = asked.failed;
    let futar = null;
    try {
      const horizon = clampMinutesAfter(opts.minutesAfter);
      const data = await BkkLib.futarPlanTrip(apiKey, origin, dest, {
        numItineraries: String(Math.min(12, Math.max(5, Math.round(horizon / 40)))),
        searchWindow: String(horizon * 60),
      });
      if (data) futar = BkkLib.journeyFromPlan(data);
    } catch (_e) {
      futar = null;
      if (!asked.answered) down = true;
    }
    if (futar && futar.legs.some((leg) => !leg.walk)) return BkkLib.nameJourneyEnds(futar, origin, dest);
    const viaCity = await BkkLib.cityRailJourney(ix, apiKey, hass, origin, dest, { asked });
    if (viaCity || futar) return viaCity || futar;
    if (asked.failed && !asked.refused) {
      const again = {};
      const late = await BkkLib.transitousJourney(origin, dest,
        Object.assign({ numItineraries: NOW_ITINERARIES }, opts), again);
      if (late) return BkkLib.nameJourneyEnds(late, origin, dest);
      down = !again.answered;
    }
    if (down || asked.railFailed) throw new Error('route search unavailable');
    return null;
  },
  /* One operator's ride and walk edges for a service day and the next: the
     fastest ride between any two stops of a trip (up to 150 minutes), with
     every route that serves the pair (the ride is timed on the day it runs,
     so a line that runs tomorrow only is found by today's last search, as
     nextCityRide looks), and walks between same-named stops no further
     apart than one stop's poles (stopsTooFar). Built once per day, not per
     question. Yesterday's rides after midnight are
     night edges of their own (`nightAt`, up to `nightUntil` in yesterday's
     minutes): tonight's 24:xx trips, timed by nextCityRide like any. */
  _cityHubGraphs: new WeakMap(),
  _cityHubGraph(idx, op, ymd) {
    let byIdx = BkkLib._cityHubGraphs.get(idx);
    if (!byIdx) {
      byIdx = new Map();
      BkkLib._cityHubGraphs.set(idx, byIdx);
    }
    const memoKey = op + '|' + ymd;
    const hit = byIdx.get(memoKey);
    if (hit) return hit;
    const stops = idx.stops || [];
    const dow = tzDow(ymd);
    const yday = tzShiftYmd(ymd, -1);
    const ydow = tzDow(yday);
    const tomorrow = tzShiftYmd(ymd, 1);
    const tdow = tzDow(tomorrow);
    const ride = new Map();
    const night = new Map();
    let nightUntil = -1;
    const trips = idx.t || [];
    const addPairs = (edges, t, fromMin) => {
      const ps = t[2] || [];
      const ms = t[3] || [];
      const route = String(t[1]);
      for (let i = 0; i < ps.length; i++) {
        if (ms[i] < fromMin || !BkkLib.gtfsBoards(t, i)) continue;
        for (let j = i + 1; j < ps.length; j++) {
          if (!BkkLib.gtfsAlights(t, j)) continue;
          const mins = BkkLib.gtfsArrMin(t, j) - ms[i];
          if (mins > 150) break;
          if (mins < 1) continue;
          const key = ps[i] * stops.length + ps[j];
          const prev = edges.get(key);
          if (!prev) {
            edges.set(key, { from: ps[i], to: ps[j], route, routes: [route], ride: mins });
            continue;
          }
          /* The fastest line may run once a day: the others are kept, and
             the ride is timed on whichever comes first. */
          if (prev.routes.indexOf(route) < 0) prev.routes.push(route);
          if (mins < prev.ride) {
            prev.ride = mins;
            prev.route = route;
          }
        }
      }
    };
    for (let n = 0; n < trips.length; n++) {
      const t = trips[n];
      const ps = t[2] || [];
      const ms = t[3] || [];
      if (ps.length < 2) continue;
      const first = stops[ps[0]];
      if (!first || first.op !== op) continue;
      if (BkkLib.volanServiceOk(idx, t[0], ymd, dow) || BkkLib.volanServiceOk(idx, t[0], tomorrow, tdow)) {
        addPairs(ride, t, -Infinity);
      }
      const last = ms[ps.length - 1];
      if (last > 24 * 60 && BkkLib.volanServiceOk(idx, t[0], yday, ydow)) {
        addPairs(night, t, 24 * 60);
        if (last > nightUntil) nightUntil = last;
      }
    }
    const adjacency = (edges) => {
      const at = new Map();
      edges.forEach((edge) => {
        if (!at.has(edge.from)) at.set(edge.from, []);
        at.get(edge.from).push(edge);
      });
      return at;
    };
    const rideAt = adjacency(ride);
    const nightAt = adjacency(night);
    const walkAt = new Map();
    const byFold = new Map();
    stops.forEach((st) => {
      if (!st || st.op !== op || !st.fold) return;
      if (!byFold.has(st.fold)) byFold.set(st.fold, []);
      byFold.get(st.fold).push(st.i);
    });
    byFold.forEach((group) => {
      /* However many: Miskolc's Búza tér has ten poles, its greatest
         interchange. stopsTooFar keeps the ones across the town out. */
      if (group.length < 2) return;
      group.forEach((from) => {
        group.forEach((to) => {
          if (from === to || BkkLib.stopsTooFar(stops[from], stops[to])) return;
          if (!walkAt.has(from)) walkAt.set(from, []);
          walkAt.get(from).push(to);
        });
      });
    });
    const graph = { rideAt, nightAt, nightUntil, walkAt };
    /* Yesterday's graph is not asked for again. */
    Array.from(byIdx.keys()).forEach((k) => { if (k.split('|')[1] !== ymd) byIdx.delete(k); });
    byIdx.set(memoKey, graph);
    return graph;
  },
  /* Local GTFS has no planner API. Ride the city feed to a station, walk
     across, then take a train. Same-name stops are a 3 minute walk; the
     station bay to the platform is 6 minutes at 80 m/min. To each station
     the `perHub` paths the timetable gets there first with (fewer rides,
     then less ride time on a tie), and every direct ride: by ride time
     alone a fast line that is not running now took every place from the
     slower one that is. The answer comes cheapest first by ride time. */
  cityHubPaths(idx, originStop, perHub = 6, atMs) {
    if (!idx || !originStop) return [];
    const stops = idx.stops || [];
    const op = originStop.op;
    const graph = BkkLib._cityHubGraph(idx, op, BkkLib.volanDay(0, atMs).ymd);
    const { rideAt, nightAt, nightUntil, walkAt } = graph;
    /* Until yesterday's last night trip ends its rides are offered too:
       the day's line of a stop pair and the night's are one edge. */
    const night = nightUntil > BkkLib.volanDay(-1, atMs).mins;
    const ridesFrom = (at) => {
      const day = rideAt.get(at) || [];
      const late = (night && nightAt.get(at)) || [];
      if (!late.length || !day.length) return day.length ? day : late;
      const byTo = new Map(day.map((edge) => [edge.to, edge]));
      late.forEach((edge) => {
        const own = byTo.get(edge.to);
        byTo.set(edge.to, own ? Object.assign({}, own.ride <= edge.ride ? own : edge, {
          routes: Array.from(new Set(own.routes.concat(edge.routes))),
        }) : edge);
      });
      return Array.from(byTo.values());
    };
    const hub = (st) => BkkLib.isRailHubName(st && st.name);
    const hubSeen = new Map();
    const isHub = (at) => {
      if (!hubSeen.has(at)) hubSeen.set(at, hub(stops[at]));
      return hubSeen.get(at);
    };
    /* Only a ride to a station ends a path. */
    const toHubs = new Map();
    const hubRidesFrom = (at) => {
      if (!toHubs.has(at)) toHubs.set(at, ridesFrom(at).filter((edge) => isHub(edge.to)));
      return toHubs.get(at);
    };
    const arrivals = (from, ready, edges) => BkkLib._cityArrivals(idx, graph, from, ready, edges, atMs);
    const starts = [];
    stops.forEach((st) => {
      if (st && st.op === op && st.fold === originStop.fold && !BkkLib.stopsTooFar(originStop, st)) starts.push(st.i);
    });
    if (!starts.length) starts.push(originStop.i);
    const board = (at) => {
      const ids = [at];
      (walkAt.get(at) || []).forEach((to) => { if (ids.indexOf(to) < 0) ids.push(to); });
      return ids;
    };
    const hubs = [];
    const leave = Math.floor((atMs || Date.now()) / 1000);
    starts.forEach((startAt) => {
      /* Another pole of the origin is a start of its own: walking there
         first is the same ride 3 minutes later, and took a station's
         budget from real variants. */
      board(startAt).filter((bay) => bay === startAt || starts.indexOf(bay) < 0).forEach((bay) => {
        const walked = bay === startAt ? 0 : 3;
        const base = {
          at: bay, rides: 0, cost: walked, prev: walked ? {
            at: bay, prev: { at: startAt, prev: null }, walk: true, minutes: 3,
            fromI: startAt, toI: bay,
            from: stops[startAt] && stops[startAt].name,
            to: stops[bay] && stops[bay].name,
          } : null,
        };
        const firstRides = ridesFrom(bay);
        const firstArr = arrivals(bay, leave + walked * 60, firstRides);
        firstRides.forEach((edge) => {
          const first = {
            at: edge.to, rides: 1, cost: base.cost + edge.ride, prev: base.prev || base,
            arr: firstArr.has(edge.to) ? firstArr.get(edge.to) : Infinity,
            walk: false, route: edge.route, routes: edge.routes, minutes: edge.ride,
            fromI: edge.from, toI: edge.to,
            from: stops[bay] && stops[bay].name,
            to: stops[edge.to] && stops[edge.to].name,
          };
          if (isHub(first.at)) hubs.push(first);
          board(edge.to).forEach((mid) => {
            const midWalk = mid === edge.to ? 0 : 3;
            const lastRides = hubRidesFrom(mid);
            if (!lastRides.length) return;
            const lastArr = arrivals(mid, first.arr + midWalk * 60, lastRides);
            lastRides.forEach((edge2) => {
              if (edge2.to === edge.to) return;
              const secondPrev = {
                at: mid, rides: 1, cost: first.cost + midWalk, prev: first,
                walk: midWalk > 0, minutes: midWalk, fromI: edge.to, toI: mid,
                from: stops[edge.to] && stops[edge.to].name,
                to: stops[mid] && stops[mid].name,
              };
              const second = {
                at: edge2.to, rides: 2, cost: first.cost + midWalk + edge2.ride,
                prev: midWalk ? secondPrev : first,
                arr: lastArr.has(edge2.to) ? lastArr.get(edge2.to) : Infinity,
                walk: false, route: edge2.route, routes: edge2.routes, minutes: edge2.ride,
                fromI: edge2.from, toI: edge2.to,
                from: stops[mid] && stops[mid].name,
                to: stops[edge2.to] && stops[edge2.to].name,
              };
              hubs.push(second);
            });
          });
        });
      });
    });
    /* A path the timetable cannot ride (Infinity) comes last. */
    const sooner = (a, b) => (a.arr === b.arr ? 0 : a.arr - b.arr) || a.rides - b.rides || a.cost - b.cost;
    const perStation = new Map();
    const kept = hubs.sort(sooner).filter((state) => {
      const st = stops[state.at];
      const key = (st && (st.fold || st.name)) || String(state.at);
      const n = perStation.get(key) || 0;
      perStation.set(key, n + 1);
      return n < perHub || state.rides === 1;
    }).sort((a, b) => a.cost - b.cost);
    return kept.map((state) => {
      const edges = [];
      for (let step = state; step && step.prev; step = step.prev) {
        edges.push({
          walk: !!step.walk,
          route: step.route || '',
          routes: step.walk ? [] : (step.routes || [step.route || '']).slice(),
          minutes: step.minutes,
          fromI: step.fromI,
          toI: step.toI,
          from: step.from || '',
          to: step.to || '',
        });
      }
      edges.reverse();
      const hubStop = stops[state.at];
      const hubPt = hubStop ? BkkLib.finiteLatLon(hubStop.lat, hubStop.lon) : null;
      return {
        minutes: state.cost,
        hubName: hubStop && hubStop.name,
        hubFold: hubStop && hubStop.fold,
        hubLat: hubPt ? hubPt[0] : undefined,
        hubLon: hubPt ? hubPt[1] : undefined,
        edges,
      };
    });
  },
  /* How far a city hub may be from a destination with coordinates and
     still be it: a bus stand by its station, not the next station along
     (Sopron-Déli is ~1.3 km from Sopron, Győr-Szabadhegy 2.2 km from Győr). */
  DEST_HUB_M: 1000,
  /* When no hub's name says it is the destination, those this near are it
     (a station's bays under several names), else the nearest one's name. */
  DEST_HUB_BAY_M: 300,
  /* How far a station found by the hub's or the town's name may be from a
     hub with a place: a "Vasútállomás" bus stand sits by its station, a
     town's other station 20 km off is no walk. */
  RAIL_HUB_NAME_M: 2000,
  /* Only from a city feed's own stop: a BKK or Volán origin matched by
     number or name lands on some other town's stop (BKK_F01020 "Kossuth
     Lajos utca" was a Miskolc one). opts.time (epoch ms) leaves then
     instead of now; opts.asked is told (railFailed) when the trains could
     not be asked for. */
  async cityRailJourney(ix, apiKey, hass, origin, dest, opts) {
    needIndexes(ix);
    const atMs = Number(opts && opts.time) > 0 ? Number(opts.time) : undefined;
    if (!BkkLib.isRailDest(dest) || BkkLib.stopIdFamily(origin) !== 'city') return null;
    let idx;
    try { idx = await ix.city(); } catch (_e) { return null; }
    if (!idx || !idx.stops) return null;
    let originStop = BkkLib.gtfsStopById(idx, origin.id);
    if (!originStop) {
      /* A rebuilt index renumbered the stop: its number or its name in
         that city, as the card's departures find it (a stop the city feed
         dropped is none, not a stop whose name it is part of). */
      const opIx = BkkLib.opIx(idx, String(origin.id).split(':')[0]);
      if (opIx >= 0) originStop = BkkLib.volanMatchStop(idx, { id: origin.id, name: origin.name || '' }, opIx);
    }
    if (!originStop || originStop.op == null) return null;
    const paths = BkkLib.cityHubPaths(idx, originStop, 6, atMs).filter((p) => p.edges.length);
    if (!paths.length) return null;
    const op = (idx.ops || [])[originStop.op];
    const cityName = op ? String(op.name).split(' — ')[0] : '';
    /* The destination is the station the city ride ends at. By place when
       both have one: only a hub within DEST_HUB_M of the destination is it
       ("Vasútállomás" in Székesfehérvár is not Szombathely's; "Győr" is not
       Győr-Szabadhegy 2.2 km off), and of several so near those its name
       fits, else the nearest: Miskolc's Tiszai and Gömöri pályaudvar are
       two stations 0.9 km apart. Else by
       name, and only for a destination of this town's own feed or one
       outside every city feed: another town's "Vasútállomás" is never ours.
       By name, every word of the destination is the town's or the hub's
       and every word of the hub beyond the town is the destination's (a
       hub called just "Vasútállomás" has no word of its own; "bejárati út"
       and "Főpályaudvar" say nothing of which). "Szeged" is Szeged
       vasútállomás, not Szeged-Rókus or Kiskundorozsma. The same name wins
       over those; in a town whose every station has a word of its own
       (Sopron: GYSEV, Déli) the name alone takes any of them. */
    const destFold = BkkLib.fold((dest && dest.name) || '');
    const cityTok = new Set(BkkLib.foldTokens(cityName));
    const destTok = BkkLib.foldTokens(destFold);
    const destPt = BkkLib.finiteLatLon(dest && dest.lat, dest && dest.lon);
    const ownOpId = String((op && op.id) || String(origin.id).split(':')[0]);
    const destOpId = BkkLib.stopIdFamily(dest) === 'city' ? String(dest.id).split(':')[0] : '';
    const byName = !destOpId || destOpId === ownOpId;
    const hubWord = (tok) => /palyaudvar|allomas/.test(tok) || /^(bejarati|elagazas|parkolo)$/.test(tok);
    const destWordsIn = (hubTok) => destTok.length
      && destTok.every((tok) => hubTok.indexOf(tok) >= 0 || cityTok.has(tok));
    const sameName = (hub) => hub.fold === destFold;
    const ownStation = (hub) => {
      const hubTok = BkkLib.foldTokens(hub.fold);
      return !!(destWordsIn(hubTok)
        && hubTok.every((tok) => cityTok.has(tok) || hubWord(tok) || destTok.indexOf(tok) >= 0));
    };
    const anyStation = (hub) => !!destWordsIn(BkkLib.foldTokens(hub.fold));
    const placed = (rule) => (hub) => {
      const hubPt = BkkLib.finiteLatLon(hub.lat, hub.lon);
      if (hubPt && destPt) return BkkLib.haversineMeters(hubPt, destPt) <= BkkLib.DEST_HUB_M;
      return byName && !!destFold && rule(hub);
    };
    /* Which rule names the station is the town's question, not this
       origin's: one that cannot reach Szeged vasútállomás does not end at
       Kiskundorozsma instead. */
    const townHubs = idx.stops.filter((st) => st && st.op === originStop.op && st.fold
      && BkkLib.isRailHubName(st.name));
    const hubGap = (hub) => {
      const hubPt = BkkLib.finiteLatLon(hub.lat, hub.lon);
      return hubPt && destPt ? BkkLib.haversineMeters(hubPt, destPt) : null;
    };
    const nearHubs = townHubs.map((hub) => ({ hub, gap: hubGap(hub) }))
      .filter((h) => h.gap != null && h.gap <= BkkLib.DEST_HUB_M);
    const nearestHubs = () => {
      const reach = Math.max(BkkLib.DEST_HUB_BAY_M, Math.min(...nearHubs.map((h) => h.gap)));
      return nearHubs.filter((h) => h.gap <= reach);
    };
    const named = nearHubs.filter((h) => sameName(h.hub) || ownStation(h.hub));
    const destFolds = new Set((named.length || !nearHubs.length ? named : nearestHubs()).map((h) => h.hub.fold));
    const isPlacedHub = (hub) => destFolds.has(hub.fold) && !(hubGap(hub) > BkkLib.DEST_HUB_M);
    const byRule = destFold || destPt
      ? [sameName, ownStation, anyStation].map(placed).find((rule) => townHubs.some(rule)) : null;
    const isDestHub = destFolds.size ? isPlacedHub : byRule;
    /* A path to the destination's own station needs no train: only those
       count when there is one. */
    const toDest = isDestHub
      ? paths.filter((path) => path.hubFold && isDestHub({ fold: path.hubFold, lat: path.hubLat, lon: path.hubLon }))
      : [];
    const destIsHub = toDest.length > 0;
    const startSec = Math.floor((atMs || Date.now()) / 1000);
    const rides = new Map();
    const nextRide = (edge, readySec) => {
      const key = edge.fromI + '|' + edge.toI + '|' + edge.routes.join(',') + '|' + readySec;
      if (!rides.has(key)) rides.set(key, BkkLib.nextCityRide(idx, edge.fromI, edge.toI, edge.routes, readySec, atMs));
      return rides.get(key);
    };
    /* One timed city ride (nextCityRide's answer) on `edge` as a leg. */
    const rideLeg = (edge, timed) => {
      /* The trip's own end, as on the bus: not the stop this ride gets off. */
      const tripStops = (timed.trip && timed.trip[2]) || [];
      const terminus = idx.stops[tripStops[tripStops.length - 1]];
      return {
        walk: false,
        minutes: Math.max(1, Math.round((timed.arr - timed.dep) / 60)),
        meters: 0,
        label: timed.trip ? String(timed.trip[1]) : edge.route,
        headsign: (terminus && terminus.name) || edge.to,
        color: '0F6FC6',
        text: 'FFFFFF',
        from: edge.from,
        to: edge.to,
        waitMin: 0,
        startMs: timed.dep * 1000,
        endMs: timed.arr * 1000,
        /* The trip's stops and shapes.txt route, so the map draws the ride
           along its streets instead of a line between two names. */
        gtfs: timed.trip ? BkkLib.gtfsTripGeo(idx, timed.trip, timed.o, timed.d) : null,
        /* The trip as the departure card asks the realtime feeds for it
           (realtime.js), keyed as gtfsDepartures keys its row, so a
           delay either one learns is the other's too. */
        live: timed.trip ? BkkLib.cityLegLive(idx, timed) : null,
        fromI: edge.fromI,
        toI: edge.toI,
      };
    };
    const timeCityPath = (path) => {
      let ready = startSec;
      const legs = [];
      for (let i = 0; i < path.edges.length; i++) {
        const edge = path.edges[i];
        if (edge.walk) {
          const startMs = ready * 1000;
          ready += edge.minutes * 60;
          legs.push({
            walk: true, minutes: edge.minutes, meters: edge.minutes * 80,
            label: '', headsign: '', color: '', text: '',
            from: edge.from, to: edge.to, waitMin: 0,
            startMs, endMs: ready * 1000,
            fromI: edge.fromI, toI: edge.toI,
          });
          continue;
        }
        const timed = nextRide(edge, ready);
        if (!timed) return null;
        const leg = rideLeg(edge, timed);
        const waitMin = Math.round((timed.dep - ready) / 60);
        leg.waitMin = waitMin >= 1 ? waitMin : 0;
        legs.push(leg);
        ready = timed.arr;
      }
      return { path, legs, ready };
    };
    /* The earliest arrival at the station wins, waits included: the
       fastest line by ride time may not run again until tomorrow. A path's
       ride time is a floor for its arrival, so a path is not timed once it
       cannot beat the best one to its station. Of equal arrivals the one
       with fewer rides wins: a night line's direct trip over getting off
       it and back on. */
    const rideCount = (timed) => timed.legs.filter((leg) => !leg.walk).length;
    const beats = (timed, held) => !held || timed.ready < held.ready
      || (timed.ready === held.ready && rideCount(timed) < rideCount(held));
    const bestAt = new Map();
    const tried = destIsHub ? toDest : paths;
    /* With live delays to come, a path the timetable rules out may be the
       one that gets there first: every path is timed, none pruned by the
       timetable's best, and the live times choose among them below. */
    const liveOn = BkkLib.hasRealtime(hass);
    const timedAll = [];
    let first = null;
    for (let i = 0; i < tried.length; i++) {
      const floor = startSec + tried[i].minutes * 60;
      /* The destination's own station: only the overall best counts. */
      if (!liveOn && destIsHub && first && floor > first.ready) break;
      const key = tried[i].hubFold || tried[i].hubName || '';
      const held = bestAt.get(key);
      if (!liveOn && held && floor > held.ready) continue;
      const timed = timeCityPath(tried[i]);
      if (!timed) continue;
      timed.key = key;
      timedAll.push(timed);
      if (beats(timed, held)) bestAt.set(key, timed);
      if (beats(timed, first)) first = timed;
    }
    if (!first) return null;
    /* Live delays of the city rides (the departure card's GTFS-Realtime
       source, realtime.js) retime every timed path before the trains are
       asked, and the best per station is chosen again on the live times:
       a late bus reaches the station later, and an on-time path the
       timetable put second may now be first. */
    if (liveOn && timedAll.length) {
      const chosen = await BkkLib.liveCityPaths(hass, idx, timedAll, {
        startSec, atMs, rideLeg, beats, stations: destIsHub ? 1 : 3,
      });
      if (chosen) {
        bestAt.clear();
        chosen.forEach((timed) => bestAt.set(timed.key, timed));
        first = chosen[0];
      }
    }
    let best = first;
    if (!destIsHub) {
      /* A city feed's stop is a station only in its own town: ELVIRA asked
         for "Vasútállomás" by name answers some town's. Its station is
         found as a hub's is: by its place when the stop has one (only a
         station by it), else by that town's name, or there is no train to
         it. */
      let railDest = dest;
      if (destOpId) {
        const destOp = (idx.ops || [])[BkkLib.opIx(idx, destOpId)];
        const destTown = destOp ? String(destOp.name).split(' — ')[0] : '';
        let station = null;
        if (destTown) {
          try {
            station = await BkkLib.railStationAtHub(ix, apiKey, destTown, {
              hubName: dest.name || '',
              hubFold: destFold,
              hubLat: destPt ? destPt[0] : undefined,
              hubLon: destPt ? destPt[1] : undefined,
              nearOnly: true,
            }, opts && opts.asked);
          } catch (_e) {
            station = null;
          }
        }
        if (!station || !station.id) return null;
        railDest = { id: station.id, name: station.name || dest.name || '' };
      }
      /* The train decides: a station reached first may have none to the
         destination, or a later one. The three stations the city reaches
         first are asked, and the earliest arrival at the destination wins,
         one on a ride the feeds were not asked about (liveCityPaths) only
         when there is no other. */
      const hubs = Array.from(bestAt.values()).sort((a, b) => a.ready - b.ready).slice(0, 3);
      const rails = await Promise.all(hubs.map((city) => BkkLib.railAfterCity(ix, apiKey, hass, cityName, city.path, railDest, city.ready, opts && opts.asked)
        .catch(() => null)));
      best = null;
      let railBest = null;
      rails.forEach((rail, n) => {
        if (!rail) return;
        const later = railBest && (!!hubs[n].unasked - !!best.unasked || rail.ready - railBest.ready);
        if (!railBest || later < 0) {
          railBest = rail;
          best = hubs[n];
        }
      });
      if (!best) return null;
      best.legs.push(railBest.walk);
      best.legs.push(railBest.train);
      best.ready = railBest.ready;
    }
    const { legs, ready } = best;
    /* The journey starts when it has to: walks before the first ride end
       as that bus leaves, and waiting for it is not part of the trip. */
    const firstRide = legs.findIndex((leg) => !leg.walk);
    if (firstRide >= 0) {
      let at = legs[firstRide].startMs;
      for (let i = firstRide - 1; i >= 0; i--) {
        legs[i].endMs = at;
        legs[i].startMs = at - legs[i].minutes * 60000;
        at = legs[i].startMs;
      }
      legs[firstRide].waitMin = 0;
    }
    const waitMin = legs.reduce((sum, leg) => sum + (leg.waitMin || 0), 0);
    const walkMin = legs.reduce((sum, leg) => sum + (leg.walk ? leg.minutes : 0), 0);
    const start = BkkLib.finiteLatLon(origin && origin.lat, origin && origin.lon);
    const end = BkkLib.finiteLatLon(dest && dest.lat, dest && dest.lon);
    if (start && legs[0] && legs[0].fromLat == null) {
      legs[0].fromLat = start[0];
      legs[0].fromLon = start[1];
    }
    if (end && legs.length) {
      const last = legs[legs.length - 1];
      if (last.toLat == null) {
        last.toLat = end[0];
        last.toLon = end[1];
      }
    }
    /* Every other city leg ends at a stop of the index: its coordinates
       place the leg (the origin and destination above win at the ends). */
    const stopAt = (i) => {
      const st = Number.isInteger(i) ? idx.stops[i] : null;
      return st ? BkkLib.finiteLatLon(st.lat, st.lon) : null;
    };
    legs.forEach((leg) => {
      const a = stopAt(leg.fromI);
      const b = stopAt(leg.toI);
      if (a && leg.fromLat == null) { leg.fromLat = a[0]; leg.fromLon = a[1]; }
      if (b && leg.toLat == null) { leg.toLat = b[0]; leg.toLon = b[1]; }
      delete leg.fromI;
      delete leg.toI;
      /* The ride's realtime lookup stays for refreshLiveJourneys (the card
         retimes the plan on screen every poll), but out of sight: not
         enumerable, so a copy or a comparison of the journey skips it. */
      const live = leg.live;
      delete leg.live;
      if (live) Object.defineProperty(leg, 'live', { value: live, writable: true, configurable: true });
    });
    const startMs = (legs[0] && legs[0].startMs) || startSec * 1000;
    const endMs = ready * 1000;
    return {
      durationMin: Math.max(1, Math.round((endMs - startMs) / 60000)),
      walkMin,
      waitMin,
      transfers: Math.max(0, legs.filter((leg) => !leg.walk).length - 1),
      startMs,
      endMs,
      legs,
    };
  },
  /* A timetable city ride's realtime lookup: its row key as the
     departure card's (gtfsDepartures: route, service day, minute, boarding
     stop), the realtime descriptor and its timetable times (s). */
  cityLegLive(idx, timed) {
    const t = timed.trip;
    const ps = t[2] || [];
    const ms = t[3] || [];
    const board = idx.stops[ps[timed.o]];
    const op = board ? (idx.ops || [])[board.op] : null;
    const feed = (op && op.id) || '';
    if (!feed || !timed.ymd) return null;
    return {
      tripId: BkkLib.gtfsRowId(t, timed.ymd, ms[timed.o], ps[timed.o]),
      rt: BkkLib.rtGtfsDescriptor(feed, idx, t, timed.o, timed.d, timed.ymd),
      trip: t,
      alight: ps[timed.d],
      sched: timed.dep,
      schedArr: timed.arr,
    };
  },
  /* cityRailJourney's timed paths (timeCityPath's) again on the live times,
     each station's best (`beats`), the earliest station first; null when
     the feeds say nothing about any ride, now or lately.
     A ride is taken on whichever trip of its lines gets there first among
     those leaving once the path is at the stop: by the live times of the
     trips asked (one cancelled or passing the stop by is none), by the
     timetable for the rest. Asked are the paths' own trips, the earliest
     paths' first, then those near them (from LIVE_ALT_BACK_S before the
     path is at the stop to LIVE_ALT_AHEAD_S after its trip leaves,
     LIVE_ALTS before and after it): one call of at most
     RT_MAX_TRIPS trips, the most a feed answers. A best path (of the
     first `stations`) that now takes a trip not asked yet has it asked
     and the paths are chosen again, LIVE_ROUNDS times at most. A best
     path that takes one even then gives way to the station's best of trips
     the feeds were asked about, if there is one; else it stays, `unasked`,
     after the other stations'. A ride a feed said lately is gone
     (rtKnownFlags) counts as gone until it is asked again.
     When no path can be ridden at all, the timetable's stay, with the
     delays known and the ride that is gone or missed marked. */
  async liveCityPaths(hass, idx, timedAll, opts) {
    const { startSec, atMs, rideLeg, beats, stations } = opts;
    const nowSec = Math.floor(Date.now() / 1000);
    const keyOf = (leg) => leg.live && leg.live.tripId + '>' + leg.live.alight;
    const live = new Map();
    const asked = new Set();
    /* What an answer tells of the whole trip, for its rides between other
       stops: cancelled, or its delay until that ride is asked itself. */
    const ofTrip = new Map();
    const tripHit = (trip, ymd) => (ofTrip.get(trip) || {})[ymd];
    const ask = async (legs) => {
      const batch = [];
      legs.forEach((leg) => {
        if (batch.length >= RT_MAX_TRIPS || asked.has(keyOf(leg)) || !liveAskable(leg, nowSec, LIVE_ALT_BACK_S)) return;
        asked.add(keyOf(leg));
        batch.push(leg);
      });
      if (!batch.length) return false;
      const got = await BkkLib.liveCityLegs(hass, batch, null, LIVE_ALT_BACK_S);
      got.forEach((hit, leg) => {
        live.set(keyOf(leg), hit);
        if (!hit.canceled && hit.delay == null) return;
        ofTrip.set(leg.live.trip, Object.assign({}, ofTrip.get(leg.live.trip), { [leg.live.rt.date]: hit }));
      });
      return true;
    };
    /* The trips looked at so far for each ride (one stop pair and its
       lines), and the timetable's first of the others by when it may leave. */
    const lines = new Map();
    const lineOf = (edge) => {
      const key = edge.fromI + '|' + edge.toI + '|' + edge.routes.join(',');
      if (!lines.has(key)) lines.set(key, { edge, rides: [], rest: new Map() });
      return lines.get(key);
    };
    const add = (line, ride, made) => {
      const known = line.rides.find((r) => r.trip === ride.trip && r.dep === ride.dep);
      if (known) return known.leg;
      const leg = made || rideLeg(line.edge, ride);
      line.rides.push({ trip: ride.trip, dep: ride.dep, leg });
      line.rest.clear();
      return leg;
    };
    /* The other trips near one leaving at `dep` for a path at the stop at
       `ready`: those before it left before that, unless they run late. */
    const addNear = (line, ready, dep) => {
      const { fromI, toI, routes } = line.edge;
      const near = BkkLib.cityRidesBetween(idx, fromI, toI, routes,
        Math.min(ready, dep) - LIVE_ALT_BACK_S, dep + LIVE_ALT_AHEAD_S, atMs)
        .sort((a, b) => a.dep - b.dep);
      return near.filter((r) => r.dep <= dep).slice(-LIVE_ALTS - 1)
        .concat(near.filter((r) => r.dep > dep).slice(0, LIVE_ALTS))
        .map((ride) => add(line, ride));
    };
    /* A ride an earlier plan or poll was told is gone: the plan made
       because of that does not take it again for want of asking. */
    const saidGone = (leg) => {
      if (leg.live && BkkLib._rtFlagGet(cancelKey(leg.live.rt), Date.now())) return { gone: true, canceled: true };
      const flags = leg.live && BkkLib.rtKnownFlags({ tripId: keyOf(leg), rt: leg.live.rt });
      return flags ? { gone: true, canceled: flags.canceled } : null;
    };
    const timesOf = (leg) => {
      const hit = live.get(keyOf(leg));
      if (hit) {
        if (hit.gone) return null;
        return hit.timeless ? Object.assign({}, hit, { startMs: leg.startMs, endMs: leg.endMs }) : hit;
      }
      const known = leg.live && tripHit(leg.live.trip, leg.live.rt && leg.live.rt.date);
      if (!known) return saidGone(leg) ? null : { startMs: leg.startMs, endMs: leg.endMs };
      if (known.gone) return null;
      const { delay } = known;
      return { startMs: leg.startMs + delay * 1000, endMs: leg.endMs + delay * 1000, delay, arrDelay: delay };
    };
    /* The timetable's first of the trips nothing is known of, as a pick. */
    const nextUnknown = (line, ready) => {
      const { fromI, toI, routes } = line.edge;
      const seen = (trip, dep) => line.rides.some((r) => r.trip === trip && r.dep === dep);
      for (;;) {
        const ride = BkkLib.nextCityRide(idx, fromI, toI, routes, ready, atMs, seen);
        if (!ride) return null;
        const leg = rideLeg(line.edge, ride);
        if (!tripHit(ride.trip, ride.ymd) && !saidGone(leg)) {
          return { line, ride, leg, at: { startMs: ride.dep * 1000, endMs: ride.arr * 1000 } };
        }
        add(line, ride, leg);
      }
    };
    const toAsk = ({ leg }) => !asked.has(keyOf(leg)) && liveAskable(leg, nowSec, LIVE_ALT_BACK_S);
    /* Its trip, at least, was asked about. */
    const isAsked = (leg) => asked.has(keyOf(leg))
      || !!(leg.live && tripHit(leg.live.trip, leg.live.rt && leg.live.rt.date));
    const pick = (edge, ready, askedOnly) => {
      const line = lineOf(edge);
      if (!askedOnly && !line.rest.has(ready)) line.rest.set(ready, nextUnknown(line, ready));
      let best = null;
      line.rides.forEach(({ leg }) => {
        const at = timesOf(leg);
        if (!at || (askedOnly && !isAsked(leg))) return;
        if (Math.round(at.startMs / 1000) < ready - 30) return;
        if (!best || at.endMs < best.at.endMs
          || (at.endMs === best.at.endMs && at.startMs > best.at.startMs)) best = { line, leg, at };
      });
      const rest = askedOnly ? null : line.rest.get(ready);
      return rest && (!best || rest.at.endMs < best.at.endMs) ? rest : best;
    };
    const own = [];
    const near = [];
    timedAll.slice().sort((a, b) => a.ready - b.ready).forEach((timed) => {
      let ready = startSec;
      timed.legs.forEach((leg, i) => {
        const at = ready;
        ready = Math.round(leg.endMs / 1000);
        if (leg.walk || !leg.live) return;
        const line = lineOf(timed.path.edges[i]);
        own.push(add(line, { trip: leg.live.trip, dep: leg.live.sched }, leg));
        near.push(...addNear(line, at, leg.live.sched));
      });
    });
    await ask(own.concat(near));
    /* No answer at all (the feed or the call failed): the timetable's plan,
       unless it takes a ride said gone lately. */
    if (!live.size && !own.some(saidGone)) return null;
    const order = (a, b) => (beats(a, b) ? -1 : (beats(b, a) ? 1 : 0));
    /* Each station's best path now, by station. */
    const choose = (pickRide) => {
      const kept = new Map();
      timedAll.forEach((timed) => {
        const next = BkkLib.withLiveCityLegs(timed, startSec, pickRide);
        if (next && beats(next, kept.get(timed.key))) kept.set(timed.key, next);
      });
      return kept;
    };
    for (let round = 0; ; round++) {
      /* A trip answered since may be another ride's first unknown one. */
      lines.forEach((line) => line.rest.clear());
      const best = Array.from(choose(pick).values()).sort(order);
      if (!best.length) break;
      const taken = best.slice(0, stations).flatMap((timed) => timed.picks.filter(toAsk));
      if (!taken.length || !live.size) return best;
      if (round === LIVE_ROUNDS) {
        const sure = choose((edge, ready) => pick(edge, ready, true));
        return best.map((timed) => {
          if (!timed.picks.some((p) => toAsk(p) && !isAsked(p.leg))) return timed;
          return sure.get(timed.key) || Object.assign(timed, { unasked: true });
        }).sort((a, b) => !!a.unasked - !!b.unasked || order(a, b));
      }
      const theirs = [];
      const around = [];
      taken.forEach(({ line, ride, leg, ready }) => {
        theirs.push(ride ? add(line, ride, leg) : leg);
        around.push(...addNear(line, ready, leg.live.sched));
      });
      await ask(theirs.concat(around));
    }
    const marked = new Map();
    timedAll.forEach((timed) => {
      const hits = new Map(timed.legs.map((leg) => [leg, live.get(keyOf(leg)) || saidGone(leg)]).filter(([, hit]) => hit));
      const next = BkkLib.retimeLiveJourney(timed, hits);
      if (next) {
        timed.legs.forEach((leg, i) => Object.assign(leg, next.legs[i]));
        timed.ready = Math.round(next.journey.endMs / 1000);
      }
      if (beats(timed, marked.get(timed.key))) marked.set(timed.key, timed);
    });
    return Array.from(marked.values()).sort((a, b) => a.ready - b.ready);
  },
  /* The live times of the city rides among `legs`, by leg: {startMs,
     endMs, delay, arrDelay} (s for the delays), or {gone} for a ride
     cancelled (`canceled`) or passing its stop by, for the rides a feed
     answered. Only rides that arrived, as far as known, at most `behindS`
     ago (ten minutes) to three hours ahead are asked: a feed has nothing
     further out, and a chosen time days ahead costs no request. One call
     per feed, as a departure board's poll. */
  async liveCityLegs(hass, legs, nowMs, behindS = LIVE_BEHIND_S) {
    const out = new Map();
    if (!hass || !BkkLib.hasRealtime(hass)) return out;
    const now = Math.floor((nowMs == null ? Date.now() : nowMs) / 1000);
    const rows = [];
    const seen = new Map();
    (legs || []).forEach((leg) => {
      if (!liveAskable(leg, now, behindS)) return;
      const lv = leg.live;
      /* The same ride to the same stop in two paths is asked once; the
         same bus to another stop (two stations on one line) is a row of
         its own, with that stop's arrival. */
      const rowKey = lv.tripId + '>' + lv.alight;
      let row = seen.get(rowKey);
      if (!row) {
        row = {
          tripId: rowKey,
          boardKey: lv.tripId,
          source: 'gtfs',
          rt: lv.rt,
          sched: lv.sched,
          dep: lv.sched,
          delay: 0,
          travel: Math.max(1, Math.round((lv.schedArr - lv.sched) / 60)),
          schedArr: lv.schedArr,
          legs: [],
        };
        seen.set(rowKey, row);
        rows.push(row);
      }
      row.legs.push(leg);
    });
    if (!rows.length) return out;
    try {
      await BkkLib.attachRealtime(hass, rows, {});
    } catch (_e) {
      return out;
    }
    rows.forEach((row) => {
      /* Kept for the whole trip: a plan made next does not take the bus
         to or from another of its stops either (liveCityPaths). */
      if (row.rtCanceled != null) BkkLib._rtFlagSet(cancelKey(row.rt), row.rtCanceled, now * 1000);
      /* A ride the feed cancelled, or that passes its boarding or
         alighting stop by, is no ride: its paths are dropped. */
      if (row.rtCanceled || row.rtSkipped) {
        const gone = { gone: true, canceled: !!row.rtCanceled };
        row.legs.forEach((leg) => out.set(leg, gone));
        return;
      }
      /* The feed's alerts of the ride, this answer's whole list (none
         too: a withdrawn one goes); one without a delay keeps its
         timetable times (timeless). */
      const alerts = Array.isArray(row.alerts) ? row.alerts : [];
      if (!row.rtDelay) {
        /* A failed ask says nothing: the ride keeps the alerts it has. */
        if (row.rtAnswered) {
          const hit = { timeless: true, alerts };
          if (row.rtPartial) hit.partial = true;
          row.legs.forEach((leg) => out.set(leg, hit));
        }
        return;
      }
      const delay = Number(row.delay) || 0;
      /* The departure card keys the boarding alone: its row on the board
         keeps this delay too. */
      BkkLib._rtRemember(row.boardKey, delay);
      /* The ride's own arrival when the feed gave the alighting stop's
         delay (applyRealtimeRow moved travel), else the boarding delay
         carried down the trip. */
      const arr = row.travelSched != null
        ? row.dep + Number(row.travel) * 60
        : row.schedArr + delay;
      const hit = {
        startMs: row.dep * 1000,
        endMs: Math.max(row.dep + 60, arr) * 1000,
        delay,
        arrDelay: Math.max(row.dep + 60, arr) - row.schedArr,
      };
      hit.alerts = alerts;
      if (row.rtPartial) hit.partial = true;
      row.legs.forEach((leg) => out.set(leg, hit));
    });
    return out;
  },
  /* The timetable journeys on screen (cityRailJourney's, legs with a
     `live` lookup) retimed with their city rides' live times of now, as
     the departure card's poll does for its rows: one realtime call per
     feed for every ride of `journeys` together. Each journey is changed in
     place, all of it or nothing: a ride with live times moves, the walks
     after it and the waits before the next ride follow, a ride without
     an answer this time keeps the times it has, and the train keeps
     ELVIRA's. A journey whose ride the feed cancelled or that passes its
     stop by, or whose live times now miss one of its own changes, is
     listed in `broken` too: it needs planning again (the ride it should
     take is another), and until then that ride is marked. Answers
     {changed, broken}. */
  async refreshLiveJourneys(hass, journeys, nowMs) {
    const res = { changed: [], broken: [] };
    const list = (journeys || []).filter((j) => j && Array.isArray(j.legs)
      && j.legs.some((leg) => leg && !leg.walk && leg.live));
    if (!list.length || !BkkLib.hasRealtime(hass)) return res;
    const legs = [].concat(...list.map((j) => j.legs));
    let live;
    try {
      live = await BkkLib.liveCityLegs(hass, legs, nowMs);
    } catch (_e) {
      return res;
    }
    if (!live.size) return res;
    list.forEach((journey) => {
      const next = BkkLib.retimeLiveJourney(journey, live);
      if (next && next.broken) res.broken.push(journey);
      if (next && next.moved) {
        Object.assign(journey, next.journey);
        journey.legs.forEach((leg, i) => Object.assign(leg, next.legs[i]));
        res.changed.push(journey);
      }
    });
    return res;
  },
  /* One journey's new times from `live` (liveCityLegs' answer, by leg):
     null when nothing changes, else {journey, legs, moved, broken}: the
     fields to set on it and on each leg. Broken: a ride is gone or a
     change missed, the leg marked `canceled`, `skipped` (it passes the
     stop by) or `missed` (it leaves before the path gets there), its times
     as they were known; a mark goes when a later answer has the ride run
     after all. The walks before the first ride end as it leaves, as
     cityRailJourney lays them out. */
  retimeLiveJourney(journey, live) {
    const legs = journey.legs;
    const first = legs.findIndex((leg) => !leg.walk);
    if (first < 0) return null;
    const out = legs.map(() => ({}));
    let broken = false;
    let moved = false;
    let ready = 0;
    /* Only a mark that is on, or was: others leave no field behind. */
    const mark = (at, leg, key, on) => {
      if (on || leg[key]) at[key] = !!on;
      if (on) broken = true;
    };
    for (let i = first; i < legs.length; i++) {
      const leg = legs[i];
      const at = out[i];
      if (leg.walk) {
        at.startMs = ready * 1000;
        ready += leg.minutes * 60;
        at.endMs = ready * 1000;
        continue;
      }
      const got = leg.live ? live.get(leg) : null;
      /* Without an answer this time a cancelled ride stays cancelled, and
         so it does when a feed failed and the others say nothing of it. */
      const told = !!got && !(got.timeless && got.partial);
      mark(at, leg, 'canceled', told ? got.gone && got.canceled : leg.canceled);
      mark(at, leg, 'skipped', told ? got.gone && !got.canceled : leg.skipped);
      /* liveAlerts: the feeds' own, replaced by each answer (added to
         after a partial one: a failed feed's are not withdrawn); leg.alerts
         (Transitous') are left alone. */
      const liveNext = got && Array.isArray(got.alerts) ? liveAlertsAfter(leg.liveAlerts, got) : null;
      if (liveNext && BkkLib.alertsText(liveNext) !== BkkLib.alertsText(leg.liveAlerts)) {
        at.liveAlerts = liveNext;
      } else if (liveNext && liveNext.length) {
        /* The same ones, heard again (heardAt): nothing to paint. */
        leg.liveAlerts = liveNext;
      }
      const hit = got && !got.timeless && !got.gone ? got : null;
      at.startMs = hit ? hit.startMs : leg.startMs;
      at.endMs = hit ? hit.endMs : leg.endMs;
      if (hit) {
        at.minutes = Math.max(1, Math.round((at.endMs - at.startMs) / 60000));
        at.delay = hit.delay;
        at.arrDelay = hit.arrDelay;
      }
      const dep = Math.round(at.startMs / 1000);
      if (i === first) {
        at.waitMin = 0;
      } else {
        mark(at, leg, 'missed', dep < ready - 30);
        const waitMin = Math.round((dep - ready) / 60);
        at.waitMin = waitMin >= 1 ? waitMin : 0;
      }
      ready = Math.round(at.endMs / 1000);
    }
    let back = out[first].startMs;
    for (let i = first - 1; i >= 0; i--) {
      out[i].endMs = back;
      out[i].startMs = back - legs[i].minutes * 60000;
      back = out[i].startMs;
    }
    legs.forEach((leg, i) => {
      Object.keys(out[i]).forEach((k) => {
        /* at.liveAlerts is set only when they changed. */
        if (k === 'liveAlerts' || leg[k] !== out[i][k]) moved = true;
      });
    });
    if (!moved && !broken) return null;
    const startMs = out[0].startMs;
    const endMs = ready * 1000;
    return {
      moved,
      broken,
      legs: out,
      journey: {
        startMs,
        endMs,
        durationMin: Math.max(1, Math.round((endMs - startMs) / 60000)),
        waitMin: out.reduce((sum, at, i) => sum + (at.waitMin != null ? at.waitMin : (legs[i].waitMin || 0)), 0),
      },
    };
  },
  /* A timed city path (cityRailJourney's timeCityPath) again with each ride
     on the trip `pick(edge, ready)` answers for it ({leg, at: its times}):
     new legs, the walks and waits between them timed anew. Null when no
     trip of a ride can be caught. */
  withLiveCityLegs(timed, startSec, pick) {
    let ready = startSec;
    const legs = [];
    const picks = [];
    for (let i = 0; i < timed.legs.length; i++) {
      const own = timed.legs[i];
      if (own.walk) {
        const leg = Object.assign({}, own);
        leg.startMs = ready * 1000;
        ready += leg.minutes * 60;
        leg.endMs = ready * 1000;
        legs.push(leg);
        continue;
      }
      const picked = pick(timed.path.edges[i], ready);
      if (!picked) return null;
      picks.push(Object.assign({ ready }, picked));
      const at = picked.at;
      const leg = Object.assign({}, picked.leg);
      leg.startMs = at.startMs;
      leg.endMs = at.endMs;
      leg.minutes = Math.max(1, Math.round((at.endMs - at.startMs) / 60000));
      if (at.delay != null) {
        leg.delay = at.delay;
        leg.arrDelay = at.arrDelay;
      }
      if (Array.isArray(at.alerts)) leg.liveAlerts = liveAlertsAfter(picked.leg.liveAlerts, at);
      const dep = Math.round(leg.startMs / 1000);
      const waitMin = Math.round((dep - ready) / 60);
      leg.waitMin = waitMin >= 1 ? waitMin : 0;
      ready = Math.round(leg.endMs / 1000);
      legs.push(leg);
    }
    return { path: timed.path, key: timed.key, legs, ready, picks };
  },
  /* The trips of an index by the stops they call at, one operator at a
     time, so a ride is looked up among its boarding stop's trips, not the
     whole feed's, for every path and day. */
  _cityTripsByStop: new WeakMap(),
  cityTripsAt(idx, stopI) {
    let byOp = BkkLib._cityTripsByStop.get(idx);
    if (!byOp) {
      byOp = new Map();
      BkkLib._cityTripsByStop.set(idx, byOp);
    }
    const opOf = (i) => { const st = (idx.stops || [])[i]; return st ? st.op : undefined; };
    const op = opOf(stopI);
    let byStop = byOp.get(op);
    if (!byStop) {
      byStop = new Map();
      (idx.t || []).forEach((t) => {
        const ps = t[2] || [];
        if (opOf(ps[0]) !== op) return;
        ps.forEach((p) => {
          const at = byStop.get(p);
          if (!at) byStop.set(p, [t]);
          /* A loop line calls here twice: one trip. */
          else if (at[at.length - 1] !== t) at.push(t);
        });
      });
      byOp.set(op, byStop);
    }
    return byStop.get(stopI) || [];
  },
  /* When the timetable is at the end of each of `edges` (rides from the
     stop `from`, _cityHubGraph's), boarding from `ready` on: Map stop ->
     epoch s, without the stops no ride reaches by tomorrow. The stop's
     departures over the three service days are kept with the day's graph. */
  _cityArrivals(idx, graph, from, ready, edges, atMs) {
    const out = new Map();
    if (!Number.isFinite(ready) || !edges.length) return out;
    if (!graph.calls) {
      graph.calls = new Map();
      graph.days = [-1, 0, 1].map((off) => Object.assign(BkkLib.volanDay(off, atMs), { runs: new Map() }));
    }
    let calls = graph.calls.get(from);
    if (!calls) {
      calls = [];
      const trips = BkkLib.cityTripsAt(idx, from);
      graph.days.forEach((day) => {
        trips.forEach((t) => {
          if (!day.runs.has(t[0])) day.runs.set(t[0], BkkLib.volanServiceOk(idx, t[0], day.ymd, day.dow));
          if (!day.runs.get(t[0])) return;
          for (let o = t[2].indexOf(from); o >= 0; o = t[2].indexOf(from, o + 1)) {
            if (BkkLib.gtfsBoards(t, o)) calls.push({ dep: day.base + t[3][o] * 60, t, o, base: day.base });
          }
        });
      });
      calls.sort((a, b) => a.dep - b.dep);
      graph.calls.set(from, calls);
    }
    const routesTo = new Map(edges.map((edge) => [edge.to, edge.routes]));
    let last = Infinity;
    let lo = 0;
    for (let hi = calls.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (calls[mid].dep < ready - 30) lo = mid + 1;
      else hi = mid;
    }
    for (let n = lo; n < calls.length && calls[n].dep < last; n++) {
      const { t, o, base } = calls[n];
      const route = String(t[1]);
      let better = false;
      for (let d = o + 1; d < t[2].length; d++) {
        const routes = routesTo.get(t[2][d]);
        if (!routes || routes.indexOf(route) < 0 || !BkkLib.gtfsAlights(t, d)) continue;
        const arr = base + BkkLib.gtfsArrMin(t, d) * 60;
        if (out.has(t[2][d]) && out.get(t[2][d]) <= arr) continue;
        out.set(t[2][d], arr);
        better = true;
      }
      /* Every end reached: a later departure cannot beat the last of them. */
      if (better && out.size === routesTo.size) last = Math.max(...out.values());
    }
    return out;
  },
  /* Every ride from `fromI` to `toI` on `routes` leaving between loSec
     and hiSec (the service days around `atMs`), as nextCityRide's. */
  cityRidesBetween(idx, fromI, toI, routes, loSec, hiSec, atMs) {
    const trips = BkkLib.cityTripsAt(idx, fromI);
    const lines = new Set([].concat(routes).map(String));
    const out = [];
    for (let off = -1; off < 2; off++) {
      const day = BkkLib.volanDay(off, atMs);
      for (let n = 0; n < trips.length; n++) {
        const t = trips[n];
        if (!lines.has(String(t[1])) || !BkkLib.volanServiceOk(idx, t[0], day.ymd, day.dow)) continue;
        const ps = t[2] || [];
        const ms = t[3] || [];
        let d = -1;
        for (let o = ps.indexOf(fromI); o >= 0; o = ps.indexOf(fromI, o + 1)) {
          if (d <= o) d = BkkLib.gtfsAlightAfter(t, toI, o);
          if (d < 0) break;
          const dep = day.base + ms[o] * 60;
          if (dep < loSec || dep > hiSec || !BkkLib.gtfsBoards(t, o)) continue;
          out.push({ dep, arr: day.base + BkkLib.gtfsArrMin(t, d) * 60, trip: t, o, d, ymd: day.ymd });
        }
      }
    }
    return out;
  },
  /* The ride that gets there first on any of `routes` (one route or a
     list): a slow line leaving now beats a fast one leaving at dawn.
     `skip(trip, dep)`, when given, leaves a ride out. `atMs` is the moment
     whose service days are searched (a planned time; now by default). A loop
     line passes a stop twice: every visit of `fromI` that takes on is a
     boarding, with the first `toI` after it that sets down. */
  nextCityRide(idx, fromI, toI, routes, readySec, atMs, skip) {
    const trips = BkkLib.cityTripsAt(idx, fromI);
    const lines = new Set([].concat(routes).map(String));
    let best = null;
    /* -1: after midnight, yesterday's 24:xx trips are tonight's rides. */
    for (let off = -1; off < 2; off++) {
      const day = BkkLib.volanDay(off, atMs);
      for (let n = 0; n < trips.length; n++) {
        const t = trips[n];
        if (!lines.has(String(t[1])) || !BkkLib.volanServiceOk(idx, t[0], day.ymd, day.dow)) continue;
        const ps = t[2] || [];
        const ms = t[3] || [];
        let d = -1;
        for (let o = ps.indexOf(fromI); o >= 0; o = ps.indexOf(fromI, o + 1)) {
          if (d <= o) d = BkkLib.gtfsAlightAfter(t, toI, o);
          if (d < 0) break;
          const dep = day.base + ms[o] * 60;
          if (dep < readySec - 30 || !BkkLib.gtfsBoards(t, o)) continue;
          const arr = day.base + BkkLib.gtfsArrMin(t, d) * 60;
          if (best && (arr > best.arr || (arr === best.arr && dep <= best.dep))) continue;
          if (skip && skip(t, dep)) continue;
          best = { dep, arr, trip: t, o, d, ymd: day.ymd };
        }
      }
      /* No early stop: yesterday's late trip can lose to an earlier one
         today, and today's after-midnight arrival to an earlier ride
         tomorrow on another route. */
    }
    return best;
  },
  /* The railway station at a city feed's hub, from FUTÁR's MÁV stops: the
     one by the hub stop, else by name (path.nearOnly: only by the stop). Hubs called just "Vasútállomás"
     (Székesfehérvár, Szombathely, Kaposvár …) or "Főpályaudvar" (Pécs)
     share no word with the station ("Székesfehérvár", "Pécs"), so the town
     names it then; a town with two stations goes by the hub's own word
     (Miskolc "Gömöri pályaudvar" is Miskolc-Gömöri, not Miskolc-Tiszai).
     A search that failed, with no station from the others, tells `asked`
     (railFailed): that is not "no station here". */
  async railStationAtHub(ix, apiKey, cityName, path, asked) {
    needIndexes(ix);
    const hubPt = BkkLib.finiteLatLon(path.hubLat, path.hubLon);
    const want = path.hubFold || path.hubName || '';
    const cityTok = BkkLib.foldTokens(cityName);
    const queries = [(cityName ? cityName + ' ' : '') + (path.hubName || '')];
    /* A hub named for its own place ("Kiskundorozsma vasútállomás" in
       Szeged's feed, "Hódmezővásárhely vasútállomás" in a Szeged line's)
       shares no word with the town's stations: its name alone finds it.
       Only with the hub's place to hold the answer to: alone, "Déli
       pályaudvar" in Sopron would be Budapest-Déli. */
    if (hubPt && path.hubName && queries.indexOf(path.hubName) < 0) queries.push(path.hubName);
    if (cityName && queries.indexOf(cityName) < 0) queries.push(cityName);
    const dist = (pt) => BkkLib.haversineMeters(hubPt, pt);
    const how = {};
    for (let i = 0; i < queries.length; i++) {
      let hits = [];
      try {
        hits = (await BkkLib.searchStops(ix, apiKey, queries[i], 'mav', null, how)) || [];
      } catch (_e) {
        hits = [];
        how.partial = true;
      }
      const near = hubPt ? hits
        .map((hit) => ({ hit, pt: BkkLib.finiteLatLon(hit.lat, hit.lon) }))
        .filter((c) => c.pt && dist(c.pt) <= 1500)
        .sort((x, y) => dist(x.pt) - dist(y.pt))[0] : null;
      if (near) return near.hit;
      /* A destination's own place decides: a station by name or town that
         is not by it (Szeged for Kiskundorozsma, 4.8 km) is not a train to
         it, and no journey beats a wrong one. */
      if (hubPt && path.nearOnly) continue;
      /* A hub's place holds the name rules too: Szeged's station is no
         walk from a tram stop at Hódmezővásárhely's, 20 km off. */
      if (hubPt) {
        hits = hits.filter((hit) => {
          const pt = BkkLib.finiteLatLon(hit.lat, hit.lon);
          return !!pt && dist(pt) <= BkkLib.RAIL_HUB_NAME_M;
        });
      }
      const byHub = hits.find((hit) => BkkLib.foldTokenMatch(want, hit.name || ''));
      if (byHub) return byHub;
      const extra = (hit) => BkkLib.foldTokens(hit.name || '').filter((tok) => cityTok.indexOf(tok) < 0).length;
      const byTown = cityTok.length ? hits
        .filter((hit) => BkkLib.foldTokens(hit.name || '').some((tok) => cityTok.indexOf(tok) >= 0))
        .sort((x, y) => extra(x) - extra(y))[0] : null;
      if (byTown) return byTown;
    }
    if (how.partial && asked) asked.railFailed = true;
    return null;
  },
  async railAfterCity(ix, apiKey, hass, cityName, path, dest, readySec, asked) {
    needIndexes(ix);
    if (!path || !path.hubName) return null;
    const station = await BkkLib.railStationAtHub(ix, apiKey, cityName, path, asked);
    if (!station || !station.id) return null;
    const walkStart = readySec;
    const walkEnd = readySec + 6 * 60;
    const walk = {
      walk: true, stationWalk: true, minutes: 6, meters: 480, label: '', headsign: '',
      color: '', text: '', from: path.hubName || '', to: station.name || '',
      waitMin: 0, startMs: walkStart * 1000, endMs: walkEnd * 1000,
    };
    /* The station's own place ends the walk and starts the train: without
       it the map has only one end of each and draws neither. */
    const stationPt = BkkLib.finiteLatLon(station.lat, station.lon);
    if (stationPt) {
      walk.toLat = stationPt[0];
      walk.toLon = stationPt[1];
    }
    let train = null;
    if (hass && dest && dest.id) {
      try {
        /* With the station code resolved here, ELVIRA is not handed the
           destination's name, and heads each train with its own terminus.
           Its window starts at the walk's end, the planned time's, not now. */
        const destCode = await BkkLib.elviraResolveCode(ix, apiKey, dest.id, dest.name || '');
        if (destCode === null && asked) asked.railFailed = true;
        const rows = destCode ? await BkkLib.elviraBetween(ix,
          hass, station.id, destCode, 480, '', { apiKey, originName: station.name || '', at: walkEnd - 30, asked },
        ) : [];
        /* The train that is there first, not the one that leaves first: an
           IC overtakes a stopping train. Of two there together the later
           one; one without a ride time only when there is no other, then
           the first to leave. */
        const arrives = (row) => (Number(row.travel) > 0 ? row.dep + Number(row.travel) * 60 : Number.MAX_SAFE_INTEGER);
        /* The MÁV board's rule for a train that reaches the destination;
           one ELVIRA says does not run is no train to take.
           The leg keeps ELVIRA's own label (a number-only train shows its
           number, not its kind) and head (the terminus: no dest_name). */
        const next = (rows || []).filter((row) => BkkLib.elviraReaches(row) && !row.canceled
          && Number(row.dep) >= walkEnd - 30)
          .sort((a, b) => arrives(a) - arrives(b) || (Number(a.travel) > 0 ? b.dep - a.dep : a.dep - b.dep))[0];
        if (next && next.dep) {
          const rideMin = Number(next.travel) > 0 ? Number(next.travel) : 0;
          const arr = rideMin ? next.dep + rideMin * 60 : next.dep;
          const waitMin = Math.round((next.dep - walkEnd) / 60);
          const badge = BkkLib.applyRailBadge({
            label: String(next.label || next.trainNumber || ''),
            color: '4477AA',
          });
          train = {
            walk: false,
            rail: true,
            trainNumber: String(next.trainNumber || ''),
            minutes: rideMin || 1,
            meters: 0,
            label: String(next.label || next.trainNumber || ''),
            headsign: String(next.head || dest.name || ''),
            color: String(badge.color || '4477AA').replace('#', ''),
            text: String(badge.text || 'FFFFFF').replace('#', ''),
            from: station.name || '',
            to: dest.name || '',
            waitMin: waitMin >= 1 ? waitMin : 0,
            startMs: next.dep * 1000,
            endMs: arr * 1000,
          };
          if (stationPt) {
            train.fromLat = stationPt[0];
            train.fromLon = stationPt[1];
          }
        }
      } catch (_e) { /* no train → whole city→rail journey is null */ }
    }
    if (!train) return null;
    return { walk, train, ready: Math.round(train.endMs / 1000) };
  },
  async probeApiKey(apiKey) {
    if (!BkkLib.hasFutar(apiKey)) return { ok: false, code: 'errNoApiKey' };
    try {
      await BkkLib.fetch(apiKey, 'search.json', { query: '.' }, true);
      return { ok: true };
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if ((err && (err.code === 'futar_auth' || err.i18nKey === 'errApiKeyBad')) || /HTTP 401|HTTP 403/.test(msg)) {
        return { ok: false, code: 'errApiKeyBad' };
      }
      if (err && err.i18nKey === 'errNoApiKey') return { ok: false, code: 'errNoApiKey' };
      return { ok: false, code: 'errApiKeyProbe' };
    }
  },
});
