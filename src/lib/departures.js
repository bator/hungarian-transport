import { DEPART_MINUTES_AFTER, clampMinutesAfter, departureStillDue, maxDepartureRows } from '../config.js';
import { needIndexes } from '../lib/context.js';
import './alerts.js';
import { BkkLib, register } from '../lib/core.js';
import '../lib/planner-board.js';
import { routePatternStore } from '../lib/route-patterns.js';

/* FUTÁR cuts a busy board off at about 60 rows; a few under that, ending
   well before the horizon, is taken as cut off too. */
const BOARD_CAP_ROWS = 55;
/* How many departures whose time has just passed are asked about at the
   realtime feed (gtfsDepartures' overdue), the latest first. */
const OVERDUE_MAX = 40;
/* The editor lists a whole city on focus; the largest networks stay under this. */
const CITY_LIST_MAX = 1500;
/* FUTÁR failures that another try would only repeat (lib/futar.js): no
   access, a refused key, or a request the integration did not send. */
const FUTAR_LASTING_ERRORS = new Set([
  'errNoApiKey', 'futar_auth', 'errApiKeyBad', 'futar_bad_request', 'errFutarBadRequest',
]);

register({
  /* The page's route patterns, kept in the browser between page loads
     (route-patterns.js). */
  routePatterns: routePatternStore(),
  async addTransitousVolanStops(ix, byId, q, motisHits) {
    needIndexes(ix);
    const motis = motisHits || await BkkLib.searchStopsTransitous(q);
    let idx = null;
    try {
      idx = await ix.volan();
    } catch (_e) {
      idx = null;
    }
    motis.forEach((s) => {
      if (!s || !s.id || !BkkLib.isTransitousVolanId(s.id)) return;
      let id = s.id;
      let name = s.name || '';
      if (idx) {
        const hit = BkkLib.volanMatchStop(idx, { id: BkkLib.transitousVolanIndexId(s.id) || s.id, name: s.name }, null);
        if (hit && hit.id) {
          id = hit.id;
          name = hit.name || name;
        }
      }
      if (!id || byId.has(id)) return;
      const num = BkkLib.stopNum(id) || BkkLib.stopNum(s.id);
      if (num) {
        const clash = Array.from(byId.values()).find((x) => BkkLib.stopNum(x.id) === num);
        if (clash) return;
      }
      byId.set(id, {
        id,
        name,
        label: name,
        lat: s.lat,
        lon: s.lon,
      });
    });
  },
  /* opts takes back what the list may lack: partial (an alias's stops),
     indexError (the timetable index's, why it could not be read). */
  async searchStops(ix, apiKey, q, mode, city, opts) {
    needIndexes(ix);
    const byId = new Map();
    if (mode === 'volan' || mode === 'all') {
      try {
        (await BkkLib.volanSearchStops(ix, q)).forEach((s) => byId.set(s.id, s));
      } catch (err) { if (opts) opts.indexError = err; /* GTFS index optional */ }
      try {
        if (!(opts && opts.skipTransitousVolan)) {
          await BkkLib.addTransitousVolanStops(ix, byId, q);
        }
      } catch (_e) { /* Transitous names are extra coverage */ }
    }
    if (mode === 'all') {
      try {
        const idx = await ix.city();
        /* Operator -> how many of its stops are listed already. */
        const listed = new Map();
        BkkLib.citySearchAll(idx, q).forEach((s) => {
          const opId = BkkLib.cityOpId(idx, s);
          const op = (idx.ops || []).find((o) => o.id === opId);
          const city = op ? String(op.name).split(' — ')[0] : '';
          if (!opId) return;
          const nth = listed.get(opId) || 0;
          listed.set(opId, nth + 1);
          /* A Volán town's stops carry the town in their names. */
          const named = !city || (BkkLib.fold(s.name) + ' ').startsWith(BkkLib.fold(city) + ' ');
          byId.set(s.id, BkkLib.gtfsHit(idx, s, {
            label: named ? s.name : (s.name + ' (' + city + ')'),
            city: true,
            nth,
          }));
        });
      } catch (_e) { /* city index optional */ }
    }
    if (mode === 'helyi') {
      /* No query: the city's whole stop list, for the editor's focus. */
      const limit = q ? 20 : CITY_LIST_MAX;
      try {
        (await BkkLib.citySearchStops(ix, q, city, limit)).forEach((s) => byId.set(s.id, s));
      } catch (err) { if (opts) opts.indexError = err; /* GTFS index optional */ }
      const grouped = BkkLib.groupStops(Array.from(byId.values()), true);
      if (!q) grouped.sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name, 'hu'));
      return grouped.slice(0, limit);
    }
    if (BkkLib.hasFutar(apiKey)) {
      const queries = [q].concat(BkkLib.aliasQueries(q));
      for (let i = 0; i < queries.length; i++) {
        let data;
        try {
          data = await BkkLib.fetch(apiKey, 'search.json', { query: queries[i] }, true);
        } catch (err) {
          /* An alias (a rate limit on the second request, say) does not
             take back what the typed name found already. The caller's
             opts.partial says the list may lack the alias's stops. */
          if (!byId.size || (i === 0 && mode !== 'volan' && mode !== 'all')) throw err;
          if (opts) opts.partial = true;
          break;
        }
        const stops = ((((data || {}).data || {}).references) || {}).stops || {};
        Object.values(stops).forEach((s) => {
          if (!s || !s.id || !s.name) return;
          if (/^STOP_/i.test(String(s.id))) return;
          if (mode === 'mav' && !BkkLib.isMavStop(s)) return;
          if (mode === 'volan' && !BkkLib.isVolanStop(s)) return;
          if (mode === 'bkk' && !BkkLib.isBkkStop(s)) return;
          const num = BkkLib.stopNum(s.id);
          if ((mode === 'volan' || mode === 'all') && num && BkkLib.isVolanStop(s)) {
            const clash = Array.from(byId.values()).find((x) => BkkLib.stopNum(x.id) === num);
            if (clash) return;
          }
          byId.set(s.id, s);
        });
      }
    }
    let hits;
    if (mode === 'all') {
      const mav = [];
      const volan = [];
      const city = [];
      const rest = [];
      Array.from(byId.values()).forEach((s) => {
        if (s.city) city.push(s);
        else if (BkkLib.isMavStop(s)) mav.push(s);
        else if (BkkLib.isVolanStop(s)) volan.push(s);
        else rest.push(s);
      });
      const groups = [
        BkkLib.groupStops(rest),
        BkkLib.groupStops(mav),
        BkkLib.groupStops(volan),
        city,
      ];
      /* The sort below orders them by label: no interleaving survives it. */
      hits = [].concat(...groups);
    } else {
      hits = BkkLib.groupStops(Array.from(byId.values()));
    }
    hits = hits.map((h) => {
      if (h.city && h.label) return h;
      let label = BkkLib.labelAliased(q, h);
      if (mode === 'all') {
        if (BkkLib.isMavStop(h)) label += ' (M\u00c1V)';
        else if (BkkLib.isVolanStop(h)) label += ' (Vol\u00e1n)';
      }
      return Object.assign({}, h, { label: label });
    });
    const foldedQ = BkkLib.fold(q);
    /* Before the cut: a "…, vasútállomás" typed in full comes first, and what
       only the geocoder or FUTÁR takes for the text comes last. */
    const rank = BkkLib.nameSearch(q);
    const asTyped = (h) => {
      let r = rank(h.name);
      const rest = r < 0 && h.city ? BkkLib.withoutTown(q, h.area) : '';
      if (rest) r = BkkLib.nameSearch(rest)(h.name);
      return r < 0 ? 3 : r;
    };
    hits.sort((a, b) => {
      const as = (foldedQ.includes('arpad hid') && BkkLib.fold(a.name).includes('goncz arpad')) ? 0 : 1;
      const bs = (foldedQ.includes('arpad hid') && BkkLib.fold(b.name).includes('goncz arpad')) ? 0 : 1;
      if (as !== bs) return as - bs;
      const typed = asTyped(a) - asTyped(b);
      if (typed) return typed;
      /* Every city's best hit before any city's second. */
      if ((a.nth || 0) !== (b.nth || 0)) return (a.nth || 0) - (b.nth || 0);
      return (a.label || a.name).localeCompare(b.label || b.name, 'hu');
    });
    if (mode === 'all') hits = BkkLib.collapseSameNameStops(hits);
    const cities = hits.filter((h) => h.city).slice(0, 40);
    /* The planner's search caps the Volán index's stops on their own: a
       common word's ("Abaújkér, Petőfi utca") come first by label, and
       would push out the BKK and MÁV stops FUTÁR found. */
    const others = hits.filter((h) => !h.city);
    const kept = new Set([true, false].flatMap((volan) => (
      others.filter((h) => (mode === 'all' && BkkLib.isVolanStop(h)) === volan).slice(0, 20)
    )));
    return cities.concat(others.filter((h) => kept.has(h)));
  },
  /* A stop of FUTÁR's as a destination to choose: with its place, which the
     card keeps (its map, and the coaches of a stop once the two ends are
     swapped, coachStopAt). */
  _destEntry(key, id, stop) {
    const entry = { key, name: stop.name, id };
    if (BkkLib.finiteLatLon(stop.lat, stop.lon)) Object.assign(entry, { lat: stop.lat, lon: stop.lon });
    return entry;
  },
  async remainingNames(apiKey, cache, stop, routeId) {
    const { variants, stops } = await BkkLib.loadRoutePattern(apiKey, cache, routeId);
    const names = [];
    const seen = new Set();
    variants.forEach((v) => {
      const idx = (v.ids || []).findIndex((id) => (
        BkkLib.stopMatchesOrigin(Object.assign({ id }, stops[id] || {}), stop)
      ));
      if (idx < 0) return;
      v.ids.slice(idx + 1).forEach((id) => {
        const raw = (stops[id] || {}).name;
        const n = BkkLib.placeNameKey({ name: raw }) || BkkLib.stationKey(raw) || BkkLib.norm(raw);
        if (!raw || !n || seen.has(n)) return;
        seen.add(n);
        names.push(BkkLib._destEntry(n, id, stops[id]));
      });
    });
    return names;
  },
  /* Where the rider boards: the call at the row's own pole (origin.pole),
     of several the one nearest its time (origin.sched), as a loop trip
     passes the stop twice. Without a pole, or one the trip does not name,
     the first call at the stop, its area or its name. */
  originIndex(sts, stops, origin) {
    if (!origin) return 0;
    if (origin.pole) {
      const off = (i) => Math.abs((sts[i].departureTime || sts[i].arrivalTime || 0) - (origin.sched || 0));
      const calls = (sts || []).map((s, i) => i).filter((i) => sts[i].stopId === origin.pole);
      if (calls.length) return calls.reduce((best, i) => (off(i) < off(best) ? i : best));
    }
    const oid = origin.id || origin;
    const on = origin.name || '';
    const originObj = { id: oid, name: on };
    let idx = (sts || []).findIndex((s) => (
      BkkLib.stopMatchesOrigin(Object.assign({ id: s.stopId }, stops[s.stopId] || {}), originObj)
    ));
    return idx;
  },
  stopMatchesOrigin(stop, origin) {
    if (!stop || !origin) return false;
    const oid = origin.id || origin;
    const oname = origin.name || '';
    if (stop.id && BkkLib.sameStop(stop.id, oid)) return true;
    if (stop.parentStationId && BkkLib.sameStop(stop.parentStationId, oid)) return true;
    if (oname && BkkLib.nameEq(stop.name, oname)) return true;
    return false;
  },
  /* Parent stop-areas (BKK_CSF…) cap live departures at ~60 rows, which is
     only ~15 min at Keleti. Query the child poles that actually serve the
     selected routes so minutesAfter can fill. */
  async loadRoutePattern(apiKey, cache, routeId, background, fresh) {
    const hit = BkkLib._cached(cache, routeId);
    if (hit && hit.variants && (!fresh || BkkLib.routePatterns.fresh(hit))) return hit;
    /* An earlier page load's copy, while it may still prove a trip. */
    const kept = BkkLib.routePatterns.kept(routeId);
    if (kept) return BkkLib._store(cache, routeId, kept);
    if (BkkLib._inflight[routeId]) return BkkLib._inflight[routeId];
    const p = (async () => {
      try {
        const data = await BkkLib.fetch(apiKey, 'route-details.json', {
          routeId,
          includeReferences: 'true',
        }, !background);
        const entry = (data.data || {}).entry || {};
        const packed = BkkLib.routePatterns.put(routeId, {
          variants: (entry.variants || []).map((v) => ({
            name: v.name,
            headsign: v.headsign || '',
            ids: v.stopIds || [],
          })),
          stops: ((data.data || {}).references || {}).stops || {},
        });
        return BkkLib._store(cache, routeId, packed);
      } finally {
        delete BkkLib._inflight[routeId];
      }
    })();
    BkkLib._inflight[routeId] = p;
    return p;
  },
  polesFromPatterns(patterns, origin, destKey) {
    const poles = new Set();
    const isDest = BkkLib.nameMatcher(destKey);
    (patterns || []).forEach((pat) => {
      if (!pat) return;
      const variants = pat.variants || [];
      const stops = pat.stops || {};
      variants.forEach((v) => {
        const ids = v.ids || [];
        const oidx = ids.findIndex((id) => (
          BkkLib.stopMatchesOrigin(Object.assign({ id }, stops[id] || {}), origin)
        ));
        if (oidx < 0) return;
        if (destKey) {
          const hits = ids.slice(oidx + 1).some((id) => isDest((stops[id] || {}).name));
          if (!hits) return;
        }
        poles.add(ids[oidx]);
      });
    });
    return Array.from(poles);
  },

  /* An ad-hoc FUTÁR trip: the id body is a millisecond timestamp
     (BKK_1792439004037), not a scheduled trip of the route's pattern. */
  isAdHocTripId(tripId) {
    return /^BKK_\d{10,}$/.test(String(tripId || ''));
  },
  /* A route none of whose variants through the origin reaches the
     destination answers for its trips with no trip-details. Only a fresh
     pattern says so, and only of a trip it can tie to one of those
     variants: the headsign ends it and the trip leaves from a pole on it.
     A headsign alone is not that tie (a detour or an added trip keeps the
     usual terminus), so an ad-hoc trip, a trip from a pole no variant
     calls at, or one whose pole the board does not give is asked. */
  patternMissesDest(pat, origin, destKey, head, tripId, pole) {
    if (!destKey || !head || !pole || !BkkLib.routePatterns.fresh(pat)) return false;
    if (BkkLib.isAdHocTripId(tripId)) return false;
    const stops = pat.stops || {};
    const isDest = BkkLib.nameMatcher(destKey);
    const isHead = BkkLib.nameMatcher(head);
    let known = false;
    for (const v of pat.variants) {
      const ids = v.ids || [];
      const oidx = ids.findIndex((id) => (
        BkkLib.stopMatchesOrigin(Object.assign({ id }, stops[id] || {}), origin)
      ));
      if (oidx < 0) continue;
      if (ids.slice(oidx + 1).some((id) => isDest((stops[id] || {}).name))) return false;
      const last = (stops[ids[ids.length - 1]] || {}).name;
      if (!(isHead(v.headsign) || isHead(v.name) || isHead(last))) continue;
      if (ids.slice(oidx).some((id) => BkkLib.sameStop(id, pole))) known = true;
    }
    return known;
  },
  /* Poles of the loaded route patterns that belong to the stop area parentId. */
  childPolesOf(cache, routeIds, parentId) {
    const kids = new Set();
    (routeIds || []).forEach((rid) => {
      const stops = (BkkLib._cached(cache, rid) || {}).stops || {};
      Object.values(stops).forEach((st) => {
        if (st && st.id && st.parentStationId && BkkLib.sameStop(st.parentStationId, parentId)) kids.add(st.id);
      });
    });
    return kids;
  },
  async originPoles(apiKey, cache, origin, routeIds, destKey) {
    const routes = (routeIds || []).filter(Boolean);
    const patterns = await Promise.all(routes.map(async (rid) => {
      try {
        return await BkkLib.loadRoutePattern(apiKey, cache, rid);
      } catch (_e) {
        return null;
      }
    }));
    const poles = new Set(BkkLib.polesFromPatterns(patterns, origin, destKey || ''));
    if (!destKey) {
      if (!poles.size && origin && BkkLib.isStopArea({ id: origin.id })) {
        (await BkkLib.childStopIds(apiKey, cache, origin.id)).forEach((id) => poles.add(id));
      }
      if (!poles.size && origin && origin.id) poles.add(origin.id);
    }
    return Array.from(poles);
  },
  async childStopIds(apiKey, cache, parentId) {
    const key = 'children:' + parentId;
    const hit = BkkLib._cached(cache, key);
    if (Array.isArray(hit)) return hit;
    if (BkkLib._inflight[key]) return BkkLib._inflight[key];
    const p = (async () => {
      try {
        const data = await BkkLib.fetch(apiKey, 'schedule-for-stop.json', {
          stopId: parentId,
          includeReferences: 'true',
        }, true);
        const stops = ((data.data || {}).references || {}).stops || {};
        const ids = Object.values(stops)
          .filter((s) => s && s.id && s.parentStationId === parentId)
          .filter((s) => !/^STOP_/i.test(s.id) && !BkkLib.isMavStop(s) && !BkkLib.isVolanStop(s))
          .map((s) => s.id);
        return BkkLib._store(cache, key, ids);
      } finally {
        delete BkkLib._inflight[key];
      }
    })();
    BkkLib._inflight[key] = p;
    return p;
  },
  /* A dashboard left open for a day would otherwise accumulate every trip it
     ever looked at, each with its full stop list. Trips go first, oldest
     first: they come and go with the board, while a route's pattern and a
     stop area's child poles are read again on every poll. */
  cachePut(cache, key, value) {
    if (!cache) return value;
    const keys = Object.keys(cache);
    if (keys.length >= 400) {
      const isTrip = (k) => k.indexOf('trip:') === 0;
      const order = keys.filter(isTrip).concat(keys.filter((k) => !isTrip(k)));
      order.slice(0, keys.length - 399).forEach((k) => { delete cache[k]; });
    }
    cache[key] = value;
    return value;
  },
  async tripDetails(apiKey, cache, tripId) {
    const key = 'trip:' + tripId;
    const hit = BkkLib._cached(cache, key);
    if (hit) return hit;
    if (BkkLib._inflight[key]) return BkkLib._inflight[key];
    const p = (async () => {
      try {
        const data = await BkkLib.fetch(apiKey, 'trip-details.json', { tripId });
        const packed = {
          sts: (((data.data || {}).entry) || {}).stopTimes || [],
          stops: (((data.data || {}).references) || {}).stops || {},
          polyline: ((((data.data || {}).entry) || {}).polyline || {}).points || '',
          vehicle: (((data.data || {}).entry) || {}).vehicle || null,
          nowSec: BkkLib.unixSec(data.currentTime),
        };
        return BkkLib._store(cache, key, packed);
      } finally {
        delete BkkLib._inflight[key];
      }
    })();
    BkkLib._inflight[key] = p;
    return p;
  },
  tripReaches(details, origin, destKey) {
    const { sts, stops } = details;
    const oidx = BkkLib.originIndex(sts, stops, origin);
    if (oidx < 0) return false;
    const isDest = BkkLib.nameMatcher(destKey);
    return sts.slice(oidx + 1).some((s) => isDest((stops[s.stopId] || {}).name));
  },
  /* Rejects when the trip could not be asked: that is no "does not go
     there". */
  async tripGoesTo(apiKey, cache, tripId, origin, destKey) {
    if (!tripId || !destKey) return false;
    return BkkLib.tripReaches(await BkkLib.tripDetails(apiKey, cache, tripId), origin, destKey);
  },
  /* What tripGoesTo would answer from the cached trip details alone:
     true / false, or undefined when the trip was never loaded. */
  knownTripGoesTo(cache, tripId, origin, destKey) {
    if (!tripId || !destKey) return false;
    const hit = BkkLib._cached(cache, 'trip:' + tripId);
    return hit ? BkkLib.tripReaches(hit, origin, destKey) : undefined;
  },
  /* The trip's own stops for the map: where the rider boards, the first
     later stop named like the card's destination, and those between (via).
     Exact, and on the route. */
  async tripHopStops(apiKey, cache, tripId, origin, destKey) {
    const { sts, stops } = await BkkLib.tripDetails(apiKey, cache, tripId);
    const oidx = BkkLib.originIndex(sts, stops, origin);
    if (oidx < 0) return null;
    const at = (s) => {
      const stop = (s && stops[s.stopId]) || {};
      return BkkLib.mapGpsLatLon(stop.lat, stop.lon);
    };
    const isDest = BkkLib.nameMatcher(destKey);
    const didx = destKey
      ? sts.findIndex((s, i) => i > oidx && isDest((stops[s.stopId] || {}).name))
      : -1;
    if (didx < 0) return { board: at(sts[oidx]), alight: null };
    return { board: at(sts[oidx]), alight: at(sts[didx]), via: sts.slice(oidx + 1, didx).map(at).filter(Boolean) };
  },
  /* The trip's stops with their (predicted, else scheduled) times, in
     running order, for the timetable position of a vehicle without GPS. */
  async tripTimedStops(apiKey, cache, tripId, origin) {
    const { sts, stops } = await BkkLib.tripDetails(apiKey, cache, tripId);
    const oidx = origin ? BkkLib.originIndex(sts, stops, origin) : -1;
    const out = [];
    (sts || []).forEach((s, i) => {
      const stop = (s && stops[s.stopId]) || {};
      const pt = BkkLib.mapGpsLatLon(stop.lat, stop.lon);
      /* One pair per stop: the predicted one when FUTÁR gives either half of
         it (a late arrival with a scheduled departure before it would put
         the vehicle at the next stop), else the scheduled one. */
      const pa = Number(s.predictedArrivalTime);
      const pd = Number(s.predictedDepartureTime);
      const predicted = (pa > 0) || (pd > 0);
      const arr = predicted ? (pa > 0 ? pa : pd) : Number(s.arrivalTime || s.departureTime);
      const dep = predicted ? (pd > 0 ? pd : pa) : Number(s.departureTime || s.arrivalTime);
      if (!pt || !Number.isFinite(arr) || arr <= 0) return;
      const entry = { pt, arr, dep: Number.isFinite(dep) && dep > 0 ? dep : arr };
      /* The card's boarding stop, marked: its row's departure is this poll's. */
      if (i === oidx) entry.origin = true;
      out.push(entry);
    });
    return out;
  },
  async tripRemainingNames(apiKey, cache, tripId, origin) {
    const { sts, stops } = await BkkLib.tripDetails(apiKey, cache, tripId);
    const oidx = BkkLib.originIndex(sts, stops, origin);
    if (oidx < 0) return [];
    const names = [];
    const seen = new Set();
    sts.slice(oidx + 1).forEach((s) => {
      const raw = (stops[s.stopId] || {}).name;
      const n = BkkLib.placeNameKey({ name: raw }) || BkkLib.stationKey(raw) || BkkLib.norm(raw);
      if (!raw || !n || seen.has(n)) return;
      seen.add(n);
      names.push(BkkLib._destEntry(n, s.stopId, stops[s.stopId]));
    });
    return names;
  },
  /* The destinations FUTÁR's board for the stop reaches in the next hours:
     each trip's and each route's stops after this one. */
  async futarReachableDests(apiKey, cache, stop, mode) {
    const data = await BkkLib.fetch(apiKey, 'arrivals-and-departures-for-stop.json', {
      stopId: stop.id,
      minutesAfter: DEPART_MINUTES_AFTER,
      minutesBefore: '0',
      onlyDepartures: 'true',
      includeReferences: 'true',
    }, true);
    const refs = (data.data || {}).references || {};
    const routes = refs.routes || {};
    const trips = refs.trips || {};
    const times = ((data.data || {}).entry || {}).stopTimes || [];
    const seenTrip = new Set();
    const seenRoute = new Set();
    const tripJobs = [];
    const routeIds = [];
    for (let i = 0; i < times.length; i++) {
      const st = times[i];
      const trip = trips[st.tripId] || {};
      const rid = trip.routeId;
      const rt = routes[rid] || { id: rid, type: '' };
      if (!BkkLib.routeMatchesMode(rt, mode)) continue;
      if (rid && !seenRoute.has(rid)) {
        seenRoute.add(rid);
        routeIds.push(rid);
      }
      if (st.tripId && !seenTrip.has(st.tripId) && tripJobs.length < 40) {
        seenTrip.add(st.tripId);
        tripJobs.push({ tripId: st.tripId, routeId: rid });
      }
    }
    const fromTrips = await Promise.all(tripJobs.map(async (job) => {
      try {
        const names = await BkkLib.tripRemainingNames(apiKey, cache, job.tripId, stop);
        return { routeId: job.routeId, names };
      } catch (_e) {
        return { routeId: job.routeId, names: [] };
      }
    }));
    const fromRoutes = await Promise.all(routeIds.slice(0, 32).map(async (rid) => {
      try {
        const names = await BkkLib.remainingNames(apiKey, cache, stop, rid);
        return { routeId: rid, names };
      } catch (_e) {
        return { routeId: rid, names: [] };
      }
    }));
    const byKey = new Map();
    const destRoutes = {};
    fromTrips.concat(fromRoutes).forEach(({ routeId, names }) => {
      (names || []).forEach((n) => {
        if (!n || !n.key) return;
        const prev = byKey.get(n.key);
        if (!prev) byKey.set(n.key, n);
        else if (BkkLib.isMetroSuffixName(prev.name) && !BkkLib.isMetroSuffixName(n.name)) {
          byKey.set(n.key, n);
        }
        if (!destRoutes[n.key]) destRoutes[n.key] = [];
        if (routeId && destRoutes[n.key].indexOf(routeId) < 0) destRoutes[n.key].push(routeId);
      });
    });
    const dests = Array.from(byKey.values());
    dests.sort((a, b) => a.name.localeCompare(b.name, 'hu'));
    return { dests, destRoutes };
  },
  async reachableDests(ix, apiKey, cache, stop, mode, city) {
    needIndexes(ix);
    if (mode === 'helyi') {
      return BkkLib.cityReachableDests(ix, stop, city);
    }
    const gtfsModes = mode === 'volan' || mode === 'all';
    let out = { dests: [], destRoutes: {} };
    let futarFailed = false;
    /* FUTÁR only knows BKK's stops (the departure board's rule): a Volán,
       city or MÁV stop id is not asked, and its list is no less complete
       for it. The BKK modes ask with whatever stop they are given. */
    if (!gtfsModes || /^BKK_/i.test(String((stop && stop.id) || ''))) {
      try {
        out = await BkkLib.futarReachableDests(apiKey, cache, stop, mode);
      } catch (err) {
        if (!gtfsModes) throw err;
        /* These modes still list the GTFS indexes' destinations, but a
           FUTÁR blip (a 429, a timeout) must not pass for a complete list:
           it comes back marked partial, and the caller shows it and loads
           again later. No FUTÁR access at all, a refused key, or a request
           the integration refused before BKK saw it is no blip: loading
           again would not change it. */
        const code = err && (err.code || err.i18nKey);
        futarFailed = !FUTAR_LASTING_ERRORS.has(code);
      }
    }
    const cityIx = BkkLib.cityIndexOnce(ix);
    if (gtfsModes) {
      try {
        const at = mode === 'all' ? await BkkLib.coachStopAt(cityIx, stop) : null;
        out = BkkLib.mergeDestIndex(await BkkLib.volanReachableDests(ix, Object.assign({}, stop, at)), out);
      } catch (_e) { /* GTFS index optional */ }
    }
    if (mode === 'all') {
      try {
        const idx = await cityIx.city();
        const cityId = BkkLib.cityOpId(idx, stop);
        if (cityId) out = BkkLib.mergeDestIndex(await BkkLib.cityReachableDests(ix, stop, cityId), out);
      } catch (_e) { /* city index optional */ }
    }
    if (futarFailed) out.partial = true;
    return out;
  },
  async travelMin(apiKey, tripId, destKey, dep, origin, cache) {
    if (!destKey || !BkkLib.isFutarTripId(tripId)) return null;
    try {
      const { sts, stops } = await BkkLib.tripDetails(apiKey, cache || {}, tripId);
      const oidx = BkkLib.originIndex(sts, stops, origin);
      const start = oidx >= 0 ? oidx + 1 : 0;
      const isDest = BkkLib.nameMatcher(destKey);
      const dest = sts.slice(start).find((s) => isDest((stops[s.stopId] || {}).name));
      if (!dest) return null;
      /* Trip details are cached for the session, so their predictions age
         while `dep` is always fresh: a bus that ran late since would lose
         that delay from its ride. Both ends come from the same snapshot
         instead, predicted with predicted and timetable with timetable. */
      const o = oidx >= 0 ? sts[oidx] : null;
      const oPred = o && (o.predictedDepartureTime || o.predictedArrivalTime);
      const oPlan = o && (o.departureTime || o.arrivalTime);
      let from = dep;
      let arr = dest.predictedArrivalTime || dest.arrivalTime || dest.departureTime;
      if (oPred && dest.predictedArrivalTime) {
        from = oPred;
        arr = dest.predictedArrivalTime;
      } else if (oPlan && (dest.arrivalTime || dest.departureTime)) {
        from = oPlan;
        arr = dest.arrivalTime || dest.departureTime;
      }
      if (!arr || !from) return null;
      const mins = Math.round((arr - from) / 60);
      return (mins >= 1 && mins <= 1440) ? mins : null;
    } catch (_e) {
      return null;
    }
  },
  async departures(ix, apiKey, stopId, routeIds, dest, opts) {
    needIndexes(ix);
    opts = opts || {};
    const mode = opts.mode || (opts.mav ? 'mav' : 'bkk');
    const horizon = clampMinutesAfter(opts.minutesAfter);
    /* mavplusz.hu did not answer for a Volán or city board this time (its
       action is gone for a moment too while Home Assistant restarts): the
       timetable knows neither the delays nor a late departure whose time
       has passed, so those of the last board stay for a while. No banner. */
    const plannerFailed = () => {
      const at = Math.floor(Date.now() / 1000);
      if (typeof opts.onSourceError === 'function') {
        opts.onSourceError(null, 'mavplusz', (row) => BkkLib.plannerStillKnown(row, at));
      }
    };
    /* Departures past their timetable time that the timetable's rows lack
       (gtfsDepartures): the caller asks the realtime feed which are late.
       Not beside the planner's board, which lists the late ones itself. */
    let overdue = typeof opts.onOverdue === 'function' && BkkLib.hasRealtime(opts.hass) ? [] : null;
    const tellOverdue = () => {
      if (!overdue || !overdue.length) return;
      opts.onOverdue(overdue.sort((a, b) => b.sched - a.sched).slice(0, OVERDUE_MAX));
    };
    if (mode === 'helyi') {
      /* An empty city board is filled from Transitous by the departure
         board (board.js), as every other board is: there a failed fill
         keeps the fill-ins still due, which this one could not tell from
         the city's own rows. */
      let cityRows = await BkkLib.cityDepartures(ix, stopId, dest, opts.originName, opts.city, horizon, opts.walkMinutes, overdue);
      /* mavplusz.hu's board first (planner-board.js), the city timetable's
         rows painted while it answers and kept when it cannot. */
      if (opts.city && BkkLib.hasPlannerBoard(opts.hass)) {
        if (cityRows.length && typeof opts.onPartial === 'function') opts.onPartial(cityRows);
        const planned = await BkkLib.plannerGtfsRows(opts.hass, await ix.city(), cityRows, {
          stopId, originName: opts.originName, city: opts.city, dest, minutesAfter: horizon, walkMinutes: opts.walkMinutes, onFailed: plannerFailed,
        }).catch(() => null);
        if (planned) {
          /* Coaches the city's own timetable lacks: their Volán trip's map,
             found by the card's stops' points where they are no Volán stops.
             With none of the planner's rows left, the timetable's stay. */
          const vidx = planned.some((r) => !r.gtfs && r.source === 'mavplusz')
            ? await ix.volan().catch(() => null) : null;
          const cidx = vidx ? await ix.city() : null;
          const ends = cidx ? BkkLib.plannerCardStops(cidx, stopId, opts.originName, BkkLib.opIx(cidx, opts.city), dest) : null;
          const kept = BkkLib.plannerRowsGeo(vidx, planned,
            { id: stopId, name: opts.originName, points: ends ? ends.originPoints : [], rivals: ends ? ends.originRivals : [] },
            Object.assign({}, dest, { points: ends ? ends.destPoints : [], rivals: ends ? ends.destRivals : [] }));
          if (kept.length) {
            cityRows = kept;
            overdue = null;
          }
        }
      } else {
        plannerFailed();
      }
      tellOverdue();
      if (opts.deferGps) return cityRows;
      return BkkLib.attachCoachGps(opts.hass, cityRows);
    }
    const cache = opts.cache || {};
    const origin = { id: stopId, name: opts.originName || '' };
    const selected = new Set(routeIds || []);
    const destKey = dest && dest.key;
    const maxRows = maxDepartureRows(horizon, opts.walkMinutes);
    const now = Math.floor(Date.now() / 1000);
    const latest = now + horizon * 60;
    let rows = [];
    /* ELVIRA's trains and an empty board's Transitous fill are the
       departure board's own steps (board.js), not this one's; so is the
       order of the callbacks (onPartial, armThroughCheck, onFutarUpdate).
       onSourceError(err, source) comes before the rows it is about: this
       source ("futar", "gtfs", "mavplusz") could not answer, or not for all of them,
       so what it lacks is unknown, not gone. err is null for a source the
       board does without (optional): nothing to tell the user. With
       unknown(row) only the last board's rows it is true for are: the
       source did answer for the others. */
    const sourceFailed = (err, source, optional, unknown) => {
      if (typeof opts.onSourceError === 'function') opts.onSourceError(optional ? null : err, source, unknown);
    };
    /* A Volán board is the timetables' and mavplusz.hu's, and the planner
       (all) works with no BKK key; a key that is refused is an error. */
    const futarFailed = (err, unknown) => sourceFailed(err, 'futar',
      mode === 'volan' || (mode === 'all' && !!err && err.i18nKey === 'errNoApiKey'), unknown);
    const queryFutar = !opts.skipFutar && (mode === 'bkk' || mode === 'mav' || /^BKK_/i.test(String(stopId || '')));
    const futarTask = queryFutar ? (async () => {
    let candidates = [];
    /* Each candidate's route and the pole it leaves from, for its pattern
       in the through-check. */
    const routeOfTrip = new Map();
    /* Trips of a board the integration answered from mavplusz.hu (FUTÁR
       failing, "source": "mavplusz"). trip-details has that fallback too,
       route-details has none: it would go to the FUTÁR that just failed,
       with the whole timeout before the rows are shown. */
    const plannerTrips = new Set();
    /* A trip that calls at the stop twice (a loop) is a candidate from each
       call, as only one may be before the destination. It is listed once:
       from the first call the boards gave (the stop's own board first) that
       gets there. */
    const callOrder = new Map();
    const oncePerTrip = (list) => {
      const first = new Map();
      list.forEach((row) => {
        const had = first.get(row.tripId);
        if (!had || callOrder.get(row) < callOrder.get(had)) first.set(row.tripId, row);
      });
      return list.filter((row) => first.get(row.tripId) === row);
    };
    try {
      let poles = [];
      const poleRoutes = Array.from(selected);
      /* A saved route's pattern not held yet is asked for once the stop's
         own board (read with a destination in any case) is FUTÁR's: one
         from mavplusz.hu would wait for each pattern in vain, on every
         poll, and is read with the poles of the patterns held. */
      const held = (rid) => (BkkLib._cached(cache, rid) || {}).variants || BkkLib.routePatterns.kept(rid);
      let ownBoard = null;
      let asked = poleRoutes;
      if (destKey && !poleRoutes.every(held)) {
        ownBoard = BkkLib.departureBoard(apiKey, stopId, horizon);
        const own = await ownBoard.catch(() => null);
        if (own && own.source === 'mavplusz') asked = poleRoutes.filter(held);
      }
      if (asked.length) {
        try {
          poles = await BkkLib.originPoles(apiKey, cache, origin, asked, destKey || '');
        } catch (_e) {
          poles = [];
        }
      }
      /* Saved routes are what ran when the card was set up (at night only
         the night bus): with a destination they only add a hub's far poles.
         The stop's own board is still read, and a capped one discovers the
         rest below, so a day line on another pole is not left out. Its own
         child poles are on that board already: read only when it is capped. */
      let near = [];
      if (!poles.length) {
        poles = [stopId];
      } else if (destKey) {
        const kids = BkkLib.childPolesOf(cache, poleRoutes, stopId);
        const saved = poles.filter((p) => p !== stopId);
        near = saved.filter((p) => kids.has(p));
        poles = [stopId].concat(saved.filter((p) => !kids.has(p)));
      }
      /* One pole failing still leaves the others' rows, and is reported
         beside them (futarFailed). Every board failing (a revoked key, an
         outage, the integration erroring) is not "no departures": the
         first error goes up so the card shows it. */
      let boardErr = null;
      /* Until when each board that answered tells: one cut at the row cap
         says nothing of what leaves with its last departure or later. */
      const toldUntil = new Map();
      const loadBoards = (ids) => Promise.all(ids.map(async (pid) => {
        try {
          const data = await (pid === stopId && ownBoard ? ownBoard : BkkLib.departureBoard(apiKey, pid, horizon));
          const { count, spanMin } = BkkLib.boardSpanMin(data, now);
          toldUntil.set(pid, count >= BOARD_CAP_ROWS && spanMin + 2 < horizon ? now + spanMin * 60 : Infinity);
          return data;
        } catch (err) {
          if (!boardErr) boardErr = err;
          return null;
        }
      }));
      let payloads = await loadBoards(poles);
      /* The parent's board stood in for its child poles: when it failed,
         their own boards are read instead of dropping their rows. */
      if (near.length && !payloads[0]) {
        poles = poles.concat(near);
        payloads = payloads.concat(await loadBoards(near));
        near = [];
      }
      if (boardErr && payloads.every((data) => !data)) throw boardErr;
      const usedParentOnly = poles[0] === stopId && (poles.length === 1 || !!destKey);
      const span = payloads.slice(0, usedParentOnly ? 1 : payloads.length).reduce((best, data) => {
        const cur = BkkLib.boardSpanMin(data, now);
        return {
          count: best.count + cur.count,
          spanMin: Math.max(best.spanMin, cur.spanMin),
        };
      }, { count: 0, spanMin: 0 });
      /* A failed parent board (its child poles stood in) has no span: it
         sends no discovery, or every outage or rate limit set off its extra
         route and board requests. A board under the row cap, or reaching
         the horizon's end, is complete: its last departure is just the last
         one before the horizon, and its child poles' rows are on it. A
         board the integration answered from mavplusz.hu sends none
         either: its route-details would go to the FUTÁR that just failed
         (plannerTrips), on every poll. */
      const discover = usedParentOnly && !!payloads[0] && payloads[0].source !== 'mavplusz';
      const capped = discover && span.count >= BOARD_CAP_ROWS && span.spanMin + 2 < horizon;
      if (discover) {
        const discovered = [];
        payloads.forEach((data) => {
          const refs = ((data && data.data || {}).references) || {};
          const entry = ((data && data.data || {}).entry) || {};
          const trips = refs.trips || {};
          const routes = refs.routes || {};
          const ids = new Set(entry.routeIds || []);
          (entry.stopTimes || []).forEach((st) => {
            const rid = (trips[st.tripId] || {}).routeId;
            if (rid) ids.add(rid);
          });
          ids.forEach((rid) => {
            const rt = routes[rid] || {};
            if (!BkkLib.routeMatchesMode(rt, mode)) return;
            if (!BkkLib.keepFutarCandidate(rt, selected, mode, destKey)) return;
            if (discovered.indexOf(rid) < 0) discovered.push(rid);
          });
        });
        let extra = [];
        if (discovered.length) {
          try {
            extra = await BkkLib.originPoles(apiKey, cache, origin, discovered, destKey || '');
          } catch (_e) {
            extra = [];
          }
        }
        /* Discovery still runs on a complete board (its routes' patterns are
           read once per session): a pole of the same name in another stop
           area is on no board of this stop. Only its own child poles wait
           for a capped board. */
        if (!capped) {
          const own = BkkLib.childPolesOf(cache, discovered, stopId);
          const listed = BkkLib._cached(cache, 'children:' + stopId);
          if (Array.isArray(listed)) listed.forEach((id) => own.add(id));
          extra = extra.filter((id) => !own.has(id));
          near = [];
        }
        const fresh = Array.from(new Set(near.concat(extra))).filter((id) => poles.indexOf(id) < 0);
        if (fresh.length) {
          poles = poles.concat(fresh);
          payloads = payloads.concat(await loadBoards(fresh));
        }
      }
      /* A row of the last poll is unknown when neither the board it was on
         nor its pole's own told of its time (a far pole's is not asked at
         all when the stop's own failed: no discovery). */
      if (boardErr) {
        futarFailed(boardErr, (row) => ![row.board, row.pole].some((id) => (row.dep || 0) < (toldUntil.get(id) || 0)));
      }
      const seenCall = new Set();
      payloads.forEach((data, boardIx) => {
        if (!data) return;
        const refs = (data.data || {}).references || {};
        const routes = refs.routes || {};
        const trips = refs.trips || {};
        const entry = (data.data || {}).entry || {};
        const times = entry.stopTimes || [];
        const stops = refs.stops || {};
        times.forEach((st) => {
          const pole = st.stopId || entry.stopId || '';
          const call = `${st.tripId}|${pole}|${st.departureTime}`;
          if (!st.tripId || seenCall.has(call)) return;
          const trip = trips[st.tripId] || {};
          const rid = trip.routeId;
          const rt = routes[rid] || {};
          if (!BkkLib.routeMatchesMode(rt, mode)) return;
          if (!BkkLib.keepFutarCandidate(rt, selected, mode, destKey)) return;
          const dep = st.predictedDepartureTime || st.departureTime;
          if (dep && dep > latest + 60) return;
          if (dep && !departureStillDue(dep, now)) return;
          seenCall.add(call);
          if (rid) routeOfTrip.set(st.tripId, rid);
          if (data.source === 'mavplusz') plannerTrips.add(st.tripId);
          const fallbackColor = mode === 'volan' ? 'F9AB13' : '4477aa';
          const fallbackText = mode === 'volan' ? '000000' : 'ffffff';
          const veh = st.vehicle || {};
          const loc = BkkLib.vehicleLoc(veh);
          const vehicle = BkkLib.vehicleKind(rt);
          candidates.push({
            tripId: st.tripId,
            source: 'futar',
            pole,
            board: poles[boardIx],
            label: rt.iconDisplayText || rt.shortName || '?',
            color: '#' + String(rt.color || fallbackColor).replace('#', ''),
            text: '#' + String(rt.textColor || fallbackText).replace('#', ''),
            vehicle,
            rawType: String(rt.type || 'BUS').toUpperCase(),
            dep: dep,
            sched: st.departureTime,
            delay: (st.predictedDepartureTime && st.departureTime)
              ? (st.predictedDepartureTime - st.departureTime) : 0,
            head: trip.tripHeadsign || st.stopHeadsign || '',
            /* A single pole's board leaves stopId off its stop times (the
               entry names the pole), so its rows need the entry's stopId to
               show the same stand code as the parent station's board. */
            platform: (stops[st.stopId || entry.stopId] || {}).platformCode || '',
            wheelchair: trip.wheelchairAccessible === 1
              || trip.wheelchairAccessible === true
              || st.wheelchairAccessible === true,
            bikesAllowed: trip.bikesAllowed === 1 || trip.bikesAllowed === true,
            /* Only trains have a train number. A bus on a numeric ad-hoc
               trip id (BKK_1792439004037) must not show one. */
            trainNumber: vehicle === 'rail'
              ? (trip.shortName || trip.tripShortName
                || BkkLib.trainNumberFromTripId(st.tripId) || '')
              : '',
            booking: !!st.mayRequireBooking,
            lat: loc.lat,
            lon: loc.lon,
            vehicleId: veh.vehicleId || '',
            licensePlate: veh.licensePlate || '',
            model: veh.model || '',
            vehicleStatus: veh.status || '',
            stopDistancePercent: veh.stopDistancePercent,
            /* FUTÁR's disruptions of this departure and of the stop. */
            alerts: BkkLib.futarAlerts(refs,
              (st.alertIds || []).concat(entry.alertIds || []), now),
          });
        });
      });
      candidates.forEach((row, i) => callOrder.set(row, i));
      candidates.sort((a, b) => (a.dep || 0) - (b.dep || 0));
    } catch (err) {
      if (mode !== 'volan' && mode !== 'all') throw err;
      futarFailed(err);
    }
    let sure = [];
    let maybe = [];
    /* A matching headsign is the destination itself, so those rows skip the
       per-trip request. Through-routes still need trip-details, but that
       check must not hold the first timetable paint. */
    const headHitsDest = (row) => !!(dest && (
      BkkLib.nameEq(row.head, dest.name) || BkkLib.nameEq(row.head, dest.key)
    ));
    /* The call the row leaves from (originIndex). */
    const originOf = (row) => Object.assign({}, origin, { pole: row.pole, sched: row.sched });
    /* A fresh route pattern that never reaches the destination from here
       rules the trip out without its own request. */
    const ruledOut = (row) => {
      const rid = routeOfTrip.get(row.tripId);
      return !!rid && BkkLib.patternMissesDest(BkkLib._cached(cache, rid), origin, destKey,
        row.head, row.tripId, row.pole);
    };
    if (destKey && candidates.length) {
      /* Trips already checked on an earlier poll are answered from the
         cache, so a through trip stays in the first paint instead of
         dropping out until the slowest new trip's details arrive. */
      candidates.forEach((row) => {
        const known = headHitsDest(row) || BkkLib.knownTripGoesTo(cache, row.tripId, originOf(row), destKey);
        if (known === true) sure.push(row);
        else if (known === undefined && !ruledOut(row)) maybe.push(row);
      });
      sure = oncePerTrip(sure).slice(0, maxRows);
    } else {
      sure = oncePerTrip(candidates).slice(0, maxRows);
    }
    const asFutar = (list) => list.map((row) => Object.assign({ travel: null }, row));
    const early = asFutar(sure);
    /* A full list of direct rows still leaves room for a through trip that
       leaves before the last of them: check those, then keep the earliest. */
    const sureFull = sure.length >= maxRows;
    const lastSure = sureFull ? (sure[sure.length - 1].dep || 0) : Infinity;
    const pool = maybe.filter((row) => (row.dep || 0) <= lastSure);
    if (destKey && pool.length && typeof opts.armThroughCheck === 'function') {
      opts.armThroughCheck(() => {
        const pending = (async () => {
          /* One route-details per route, read again once it is a few hours
             old, stands in for a trip-details per departure of every route
             that never gets there; the rest are still checked trip by trip,
             and so is every trip when its route's pattern could not be read,
             or is not asked for (plannerTrips). */
          const unloaded = new Set();
          pool.forEach((row) => {
            const rid = routeOfTrip.get(row.tripId);
            if (rid && !plannerTrips.has(row.tripId)
              && !BkkLib.routePatterns.fresh(BkkLib._cached(cache, rid))) unloaded.add(rid);
          });
          await Promise.all(Array.from(unloaded).map((rid) => (
            BkkLib.loadRoutePattern(apiKey, cache, rid, true, true).catch(() => null)
          )));
          const open = pool.filter((row) => !ruledOut(row));
          let picked = sure.slice();
          /* The trips that could not be asked, and the earliest of them. */
          const unasked = new Set();
          let missed = null;
          for (let i = 0; i < open.length; i += 16) {
            /* A full list is done once the next trip leaves too late for it. */
            if (picked.length >= maxRows && (open[i].dep || 0) >= (picked[maxRows - 1].dep || 0)) break;
            const chunk = open.slice(i, i + 16);
            const flags = await Promise.all(chunk.map((row) => (
              BkkLib.tripGoesTo(apiKey, cache, row.tripId, originOf(row), destKey).catch((err) => {
                unasked.add(row.tripId);
                if (!missed || (row.dep || 0) < missed.dep) missed = { dep: row.dep || 0, err };
                return false;
              })
            )));
            flags.forEach((ok, j) => { if (ok) picked.push(chunk[j]); });
            picked = oncePerTrip(picked).sort((a, b) => (a.dep || 0) - (b.dep || 0));
          }
          /* It may be the next departure (or the only one): the board does
             not pass for complete. Behind a confirmed one it only leaves a
             gap, which the next poll asks about again. */
          if (missed && (!picked.length || missed.dep < (picked[0].dep || 0))) {
            futarFailed(missed.err, (row) => unasked.has(row.tripId));
          }
          const full = asFutar(picked.slice(0, maxRows));
          if (typeof opts.onFutarUpdate === 'function') opts.onFutarUpdate(full);
        })();
        pending.catch(() => {
          if (typeof opts.onFutarUpdate === 'function') opts.onFutarUpdate(asFutar(sure));
        });
      });
    }
    return early;
    })() : Promise.resolve([]);
    const gtfsTask = (async () => {
      let extraVolan = [];
      let extraCity = [];
      const cityIx = BkkLib.cityIndexOnce(ix);
      if (mode === 'volan' || mode === 'all') {
        try {
          const at = mode === 'all' ? await BkkLib.coachStopAt(cityIx, {
            id: stopId, name: opts.originName, lat: opts.originLat, lon: opts.originLon,
          }) : null;
          extraVolan = await BkkLib.volanDepartures(ix, stopId, dest, opts.originName, horizon, at, opts.walkMinutes, overdue);
          if (mode === 'all' && selected.size) {
            extraVolan = extraVolan.filter((row) => selected.has('gtfs:' + row.label));
            if (overdue) overdue = overdue.filter((row) => selected.has('gtfs:' + row.label));
          }
          /* A Volán card reads mavplusz.hu's board first (planner-board.js):
             the timetable's rows are painted while it answers, and kept
             when it cannot. */
          if (mode === 'volan' && BkkLib.hasPlannerBoard(opts.hass)) {
            if (extraVolan.length && typeof opts.onPartial === 'function') {
              opts.onPartial(BkkLib.mergeRows(rows, extraVolan, maxRows));
            }
            const planned = await BkkLib.plannerGtfsRows(opts.hass, await ix.volan(), extraVolan, {
              stopId, originName: opts.originName, city: '', dest, minutesAfter: horizon, walkMinutes: opts.walkMinutes, onFailed: plannerFailed,
            }).catch(() => null);
            if (planned) {
              const kept = BkkLib.plannerRowsGeo(await ix.volan(), planned, { id: stopId, name: opts.originName }, dest);
              if (kept.length) {
                extraVolan = kept;
                overdue = null;
              }
            }
          } else if (mode === 'volan') {
            plannerFailed();
          }
        } catch (err) {
          if (mode !== 'all') throw err;
          /* An index is a must only for its own stops; to any other it adds
             the departures of a stop of the same name. */
          sourceFailed(err, 'gtfs', !/^(volan_|hkir_)/i.test(String(stopId || '')));
        }
      }
      if (mode === 'all') {
        try {
          const idx = await cityIx.city();
          const cityId = BkkLib.cityOpId(idx, { id: stopId, name: opts.originName || '' });
          if (cityId) {
            extraCity = await BkkLib.cityDepartures(ix, stopId, dest, opts.originName, cityId, horizon, opts.walkMinutes, overdue);
          }
        } catch (err) {
          /* City stop ids are "<operator>:<id>". */
          sourceFailed(err, 'gtfs', String(stopId || '').indexOf(':') < 0);
        }
      }
      if ((extraVolan.length || extraCity.length) && typeof opts.onPartial === 'function') {
        let partial = BkkLib.mergeRows(rows, extraVolan, maxRows);
        partial = BkkLib.mergeRows(partial, extraCity, maxRows);
        opts.onPartial(partial);
      }
      tellOverdue();
      return { extraVolan, extraCity };
    })();
    const [futar, gtfs] = await Promise.all([futarTask, gtfsTask]);
    rows = BkkLib.mergeRows(rows, futar, maxRows);
    rows = BkkLib.mergeRows(rows, gtfs.extraVolan, maxRows);
    rows = BkkLib.mergeRows(rows, gtfs.extraCity, maxRows);
    if (opts.deferGps) return rows;
    return BkkLib.attachCoachGps(opts.hass, rows);
  },

});
