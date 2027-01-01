import { DEFAULT_MINUTES_AFTER, boardMinutes, departureStillDue, maxDepartureRows } from '../config.js';
import { codedError } from '../i18n.js';
import { needIndexes } from '../lib/context.js';
import { BkkLib, register } from '../lib/core.js';
import { PLANNER_ELVIRA_JOIN_SEC, PLANNER_JOIN_SEC } from '../lib/planner-board.js';

/* The departure board (GLOSSARY.md): which sources a stop pair's board
   reads, how their rows merge, what a failed source leaves on screen, and
   the enrichment (coach GPS, realtime, ride time) every poll adds. The
   sources come in through adapters (boardSources below), so a test runs a
   poll on fakes and a fixed clock, without a card or Home Assistant. */

/* A failed call (a websocket that dropped, HA restarting) is asked again
   on the next poll; only calls that keep failing leave ELVIRA alone this
   long. The same wait keeps a MÁV card on FUTÁR while the integration
   answers not_loaded. */
const ELVIRA_RETRY_MS = 3 * 60000;
const ELVIRA_FAIL_LIMIT = 3;
/* The limit counts failed poll rounds, not calls: every MÁV card (and the
   planner) fails in the same moment when the websocket drops, and that is
   one round. A card polls every 20 s at the most, so failures closer than
   this to the last one counted are the same round. */
const ELVIRA_FAIL_ROUND_MS = 15000;
/* ELVIRA's answers a MÁV board takes for an outage, and how long one lasts
   before the timetable on this Home Assistant fills the board beside the
   trains already known. */
const MAV_OUTAGE = ['elvira_unavailable', 'elvira_timeout', 'elvira_call_failed', 'code_search_failed'];
const OUTAGE_AFTER_MS = 3 * 60000;
/* FUTÁR not answering, not a refusal (a key, its rate limit): an error of
   this code, or one without any (the browser's own failed request). */
const futarOutage = (err) => !err || !err.i18nKey || err.i18nKey === 'errFutarDown';
/* Rows of a stored timetable: read again at every poll of the outage, so
   none is kept over as a departure a live source told of. */
const fromTimetable = (rows) => rows.map((row) => Object.assign({}, row, { fromTimetable: true }));
/* The service schema's own limit on dest_name. */
const ELVIRA_DEST_NAME_MAX = 100;
/* How long a MÁV board's planner trains wait for ELVIRA before they are
   listed without it, when a train's line is not known yet (from the planner,
   the last poll or the browser's memo, keepPlannerLines): ELVIRA names their line
   (G43, Z30, S30), and the line gives the badge its colour. Listed first
   by the planner's kind alone, a G43 showed as a grey Sz and turned green
   a moment later. */
const ELVIRA_PAINT_GRACE_MS = 4000;

/* ELVIRA through the integration's elvira_between, as {rows, error,
   detail}. error is '' for a full answer, else what went wrong: the
   integration's code (elvira_unavailable, elvira_rate_limited), one of
   the pair's boards that did not arrive (dest_error: the rows are there,
   but without the destination's their destHit is not sure, and without
   the origin's of tomorrow the trains past midnight are missing), a call that failed or timed out, not_loaded,
   no_code for a stop with no station code, or code_search_failed for one
   whose FUTÁR station search failed this time (detail is its name).
   The failure streak is the source's own and shared by everyone who asks
   (every MÁV card and the planner): calls that keep failing pause ELVIRA
   for all of them, and an outage is logged once, not on every poll.
   deps: call(hass, serviceData) is the elvira_between call, now() the
   clock in ms, warn(...) the log, resolve(ix, apiKey, stopId, name) the
   station code of a stop without one (names.js elviraResolveCode), with
   the asking card's index resolver ix (context.js). */
export function elviraSource(deps) {
  const st = {
    fails: 0, lastFailAt: 0, downUntil: 0, warned: false, lastCode: '', lastErr: '',
    /* Station pairs whose outage was logged; their next good answer ends it. */
    outages: new Set(),
  };
  const none = (error, detail) => ({ rows: [], error: error || '', detail: detail || '' });
  const down = (pair, reason) => {
    if (st.outages.has(pair)) return;
    st.outages.add(pair);
    deps.warn('MÁV ELVIRA reservation data unavailable:', reason);
  };
  return {
    async board(ix, hass, originId, destId, minutesAfter, destName, opts) {
      opts = opts || {};
      if (!BkkLib.hasElvira(hass)) return none();
      if (deps.now() < st.downUntil) return none(st.lastCode, st.lastErr);
      let origin = BkkLib.elviraStationCode(originId);
      let dest = BkkLib.elviraStationCode(destId);
      if (!origin) origin = await deps.resolve(ix, opts.apiKey, originId, opts.originName || '');
      if (!dest) dest = await deps.resolve(ix, opts.apiKey, destId, destName || '');
      /* A station search that failed (null: FUTÁR timed out or rate-limited)
         is no "no station code": the card is set up right, and the next
         poll searches again. */
      if (origin === null || dest === null) {
        return none('code_search_failed', origin === null ? (opts.originName || originId) : (destName || destId));
      }
      if (!origin || !dest) {
        return none('no_code', !origin ? (opts.originName || originId) : (destName || destId));
      }
      if (origin === dest) return none();
      const serviceData = {
        origin_code: origin,
        dest_code: dest,
        minutes_after: minutesAfter || DEFAULT_MINUTES_AFTER,
        /* The service rejects a longer one as an invalid call. */
        dest_name: String(destName || '').slice(0, ELVIRA_DEST_NAME_MAX),
      };
      /* A planned time starts the window there (the planner's timed search);
         one already past is the service's own "from now". */
      const at = Math.floor(Number(opts.at));
      if (Number.isFinite(at) && at > Math.floor(deps.now() / 1000)) serviceData.at = at;
      const pair = `${origin}>${dest}`;
      let res;
      try {
        res = await deps.call(hass, serviceData);
      } catch (err) {
        const detail = BkkLib.elviraErrText(err);
        /* The entry unloaded (disabled, reloading): its services stay listed. */
        let code = 'elvira_call_failed';
        if (err && err.translation_key === 'not_loaded') code = 'not_loaded';
        else if (err && err.code === 'elvira_timeout') code = 'elvira_timeout';
        /* A call that timed out went through a websocket that is up, to an
           integration still at work on it: that one is no strike towards
           pausing ELVIRA for every card. A dropped websocket rejects instead. */
        if (code !== 'elvira_timeout') {
          const now = deps.now();
          if (now - st.lastFailAt >= ELVIRA_FAIL_ROUND_MS) {
            st.fails += 1;
            st.lastFailAt = now;
          }
          st.lastCode = code;
          st.lastErr = detail;
          if (st.fails >= ELVIRA_FAIL_LIMIT) st.downUntil = now + ELVIRA_RETRY_MS;
        }
        if (!st.warned) {
          st.warned = true;
          deps.warn('MÁV ELVIRA reservation data unavailable, retrying:', err);
        }
        return none(code, detail);
      }
      st.fails = 0;
      st.lastFailAt = 0;
      st.warned = false;
      if (!res) return none();
      /* ELVIRA itself being down is {departures: [], error, detail}, not a
         service error: the integration answered, so only this pair's
         outage is noted and no pause applies to the other pairs. */
      const payload = BkkLib.servicePayload(res);
      /* The integration's own request limit, not MÁV being down: no rows
         this poll, no outage warning, and the pair's outage state stays. */
      if (payload && payload.error === 'elvira_rate_limited') return none(payload.error, payload.detail);
      if (payload && payload.error) {
        down(pair, `${payload.error}${payload.detail ? ` (${payload.detail})` : ''}`);
        return none(String(payload.error), payload.detail);
      }
      st.outages.delete(pair);
      const rows = BkkLib.elviraRowsFromResult(res);
      const list = Array.isArray(rows) ? rows : [];
      if (payload && payload.dest_error) {
        return { rows: list, error: String(payload.dest_error), detail: String(payload.dest_error) };
      }
      return { rows: list, error: '', detail: '' };
    },
  };
}

/* The one ELVIRA source of the page. Looked up at call time, so a test
   that replaces callServiceResponse or console.warn reaches it too. */
const sharedElvira = elviraSource({
  call: (hass, serviceData) => BkkLib._elviraCall(hass, serviceData),
  now: () => Date.now(),
  warn: (...args) => console.warn(...args),
  resolve: (ix, apiKey, stopId, name) => BkkLib.elviraResolveCode(ix, apiKey, stopId, name),
});

/* Why a MÁV board is not ELVIRA's whole answer: the banner. Only a stop
   FUTÁR has no station for asks for the editor; a station search that
   failed is FUTÁR's outage, for one poll. */
function elviraBanner(answer) {
  if (answer.error === 'no_code') return codedError('errElviraNoCode', answer.detail);
  if (answer.error === 'code_search_failed') return codedError('errFutarDown', answer.detail);
  return codedError('errElviraDown', answer.detail || answer.error);
}

/* One poll of a stop pair's departure board. The board on screen is the
   caller's; this reads it (poll.board()) and sends every change as a whole
   snapshot to poll.show(), in order:
     place     the origin is a place, not a stop: no rows, the journey only
     partial   the GTFS rows, before FUTÁR answers
     listed    the timetables answered (not painted: the journey starts over)
     board     the merged rows (FUTÁR, GTFS, ELVIRA), or a MÁV board
     waiting   nothing to list until the through-check answers (the spinner)
     filled    the Transitous fill of an empty board
     settled   the rows are this poll's (not painted: the journey may plan)
     gps, realtime   coach positions and live delays on the first rows
     done      the last snapshot: every row with its GPS and ride time
     failing, failed   the poll threw: the banner, and a fill of an empty board
   A snapshot is {phase, rows, banner, loading, filled, quiet}: quiet ones
   are not painted. Once poll.current() is false (a newer reload) nothing
   more is shown or fetched.
   poll: ctx (the card's context, context.js: its config is read once per
   poll, hass() and apiKey() when used, as both change during a poll),
   mode, state (the card's memory across polls: {viaFutarUntil,
   mavDownSince, futarDownSince}), board(),
   show(snapshot), current(), and sources (boardSources(ctx) when left
   out). */
async function runBoard(poll, src, knownElvira) {
  const live = poll.current;
  if (!live()) return;
  const ctx = poll.ctx;
  const cfg = ctx.cfg();
  const mode = poll.mode;
  const hass = () => ctx.hass();
  const apiKey = () => ctx.apiKey();
  const shown = () => poll.board();
  const hasFutar = () => BkkLib.hasFutar(apiKey(), hass());
  const nowSec = () => Math.floor(src.now() / 1000);
  const cap = maxDepartureRows(cfg.minutesAfter, cfg.walkMinutes);
  /* The services take 15..480 and reject the call otherwise. */
  const minutesAfter = boardMinutes(cfg.minutesAfter, cfg.walkMinutes);
  const show = (phase, changes) => {
    const cur = shown();
    poll.show(Object.assign({
      phase, rows: cur.rows, banner: cur.banner, loading: cur.loading, filled: cur.filled, quiet: false,
    }, changes));
  };
  const dest = {
    key: cfg.destKey,
    name: cfg.destName,
    id: cfg.destStopId || '',
    lat: cfg.destLat,
    lon: cfg.destLon,
  };
  const origin = {
    id: cfg.stopId,
    name: cfg.stopName || '',
    lat: cfg.stopLat,
    lon: cfg.stopLon,
  };
  /* Every poll builds new row objects: a trip's ride time and coach GPS
     from the last list stay on it until this run fills them again, so
     they do not blink out while ELVIRA or the GPS lookup answers; so does
     ELVIRA's cancellation, until its answer says otherwise. The
     coach position is marked (gpsCarried) and keeps its fix time (gpsAt):
     the lookup replaces or drops it, a failing lookup drops it once the
     fix is two minutes old, and a sensor or EMMA position
     (enrichFromHass) replaces it and clears the mark. FUTÁR rows bring
     their own vehicle position on every poll.
     So do the alerts the realtime feeds answered with (their list, and the
     focus on it, went at every poll), until this poll's answer replaces
     them: rtHeard, by trip. A feed that stays silent keeps them for that
     one poll only. */
  const rtHeard = new Map();
  const carryOver = (list) => {
    const prev = new Map();
    (shown().rows || []).forEach((row) => {
      if (!row || !row.tripId) return;
      prev.set(String(row.tripId), row);
      if (row.rtAnswered) rtHeard.set(String(row.tripId), (row.alerts || []).filter((a) => a.src === 'rt'));
    });
    if (!prev.size) return;
    list.forEach((row) => {
      const old = row && row.tripId ? prev.get(String(row.tripId)) : null;
      if (!old || old === row) return;
      const heard = (rtHeard.get(String(row.tripId)) || []).filter((a) => BkkLib.alertActive(a, nowSec()));
      if (heard.length) row.alerts = BkkLib.mergeAlerts(row.alerts, heard);
      if (row.travel == null && old.travel != null) {
        row.travel = old.travelSched != null ? old.travelSched : old.travel;
      }
      if (row.canceled == null && old.canceled) row.canceled = true;
      if (['gtfs', 'motis'].includes(BkkLib.rowRole(row)) && !BkkLib.mapGpsLatLon(row.lat, row.lon)) {
        const gps = BkkLib.mapGpsLatLon(old.lat, old.lon);
        if (gps) {
          row.lat = gps[0];
          row.lon = gps[1];
          row.gpsCarried = true;
          /* The fix's own time travels with it: a position carried poll
             after poll ages out (applyCoachGps) instead of staying live. */
          row.gpsAt = Number(old.gpsAt) > 0 ? Number(old.gpsAt) : nowSec();
        }
      }
    });
  };
  /* A new list of rows: what the last one knew about them, and the
     positions Home Assistant's sensors give. */
  const listed = (phase, list, changes) => {
    if (!live()) return;
    const merged = list || [];
    merged.forEach((row) => BkkLib.applyRailBadge(row));
    carryOver(merged);
    src.sensors(hass(), merged);
    show(phase, Object.assign({ rows: merged, filled: false, banner: '', loading: false }, changes));
  };
  /* The planner names a train's line itself (plannerLine); an older
     integration's answer does not. Every poll lists such trains anew, by
     their kind (Sz): the line ELVIRA named for the same trip on the last
     list (G43, S30), else for its train number before (rememberTrainLines,
     kept between page loads), goes on it until this poll's ELVIRA answers, so its colour
     does not blink from the kind's to the line's. known: every train's
     line is known, none waits for ELVIRA to be painted. */
  const keepPlannerLines = (list) => {
    const prev = new Map();
    (shown().rows || []).forEach((row) => {
      if (row && row.tripId && BkkLib.rowSource(row) === 'mavplusz') prev.set(String(row.tripId), row);
    });
    const branded = (lab) => !!lab && !/^\d+$/.test(lab) && !BkkLib.genericRailLabel(lab);
    let known = true;
    const rows = list.map((row) => {
      if (row.plannerLine) return row;
      const old = prev.get(String(row.tripId || ''));
      const oldLab = old ? String(old.label || '').trim() : '';
      /* plannerLabel, plannerRailKind: the planner's own, which this
         poll's ELVIRA puts back when it names the train no line. */
      const carried = (label, railKind) => Object.assign({}, row, {
        label, railKind, plannerLabel: row.label, plannerRailKind: row.railKind,
      });
      if (old && branded(oldLab)) {
        return oldLab === row.label ? row : carried(oldLab, old.railKind || row.railKind);
      }
      const memo = BkkLib.knownTrainLine(row.trainNumber);
      if (memo == null) {
        /* The planner that says the train's kind would say its line too. */
        if (!old && !row.plannerRoute) known = false;
        return row;
      }
      return memo && memo !== row.label ? carried(memo, row.railKind) : row;
    });
    return { rows, known };
  };
  /* A MÁV board ELVIRA did not refresh (an outage, the integration's rate
     limit, a failed or timed-out call, one of the pair's boards that did
     not arrive) keeps the trains still due from the last one, beside those
     this answer did list, like a failed FUTÁR poll keeps its rows. The last
     one may be the planner's, whose trips have other ids: a train is listed
     when its number is, at its time. */
  const listedIn = (list) => {
    const have = new Set(list.map((row) => String(row.tripId || '')));
    const schedOf = (row) => Number(row.sched || row.dep || 0);
    return (row) => {
      const num = BkkLib.rowTrainNumber(row);
      return have.has(String(row.tripId)) || (!!num && list.some((other) => BkkLib.rowTrainNumber(other) === num
        && Math.abs(schedOf(other) - schedOf(row)) <= PLANNER_ELVIRA_JOIN_SEC));
    };
  };
  const keepMavRows = (fresh) => {
    const cur = shown();
    if (cur.filled) return fresh;
    const listedToo = listedIn(fresh);
    const now = nowSec();
    const kept = (cur.rows || [])
      .filter((row) => BkkLib.rowRole(row) === 'elvira' && !row.fromTimetable && !listedToo(row)
        && departureStillDue(row.dep, now))
      .map((row) => Object.assign({}, row));
    return fresh.concat(kept).sort((a, b) => (a.dep || 0) - (b.dep || 0));
  };
  /* A live delay moves its row: the first line is the next departure.
     Sorted in place, as the list on screen stays the same array. */
  const byDeparture = (list) => list.sort((a, b) => (a.dep || 0) - (b.dep || 0));
  /* Sources that did not answer this poll, or not for all their rows
     (departures() onSourceError), by row source: a test each of the rows
     it is about, none for all of them. And the first error to show: the
     banner beside the rows. */
  const lost = new Map();
  const isLost = (row, source) => (lost.get(source) || []).some((about) => !about || about(row));
  let lostErr = null;
  const before = shown().filled ? [] : (shown().rows || []);
  /* What such a source listed on the last board and still due stays beside
     this poll's rows, as a failed poll keeps its rows. Its position is
     the last poll's: a FUTÁR row has none now, a coach's is carried over
     (carryOver).
     A departure this poll lists too is this poll's row: its trip, and its
     live time when it has one. Only without one does the last board's delay
     stay on it (delayFrom: whose delay it is), until a feed knows better. */
  const delaySource = (row) => row.delayFrom || BkkLib.rowSource(row);
  /* A departure as mavplusz.hu told it (planned), or its delay. */
  const planned = (row) => BkkLib.rowSource(row) === 'mavplusz';
  const plannerTold = (row) => planned(row) || row.delayFrom === 'mavplusz';
  /* The planner's rows of the last board, kept: each as the row of this
     poll's list that is its departure, under that one's id, line and time
     (which are up to a minute off), so the two pair. That is the row of its
     id, else (the planner's own trip, which the timetable lists only now) of
     its trip, else of its line within a minute, as the planner's rows are
     joined; not one the last board had beside it, nor one that is another
     kept row's: two of a line leaving together stay two. With none it is a
     departure of its own. Its delay is no longer the planner's live one: the
     realtime feed may replace it. */
  const plannerKept = (rows, list) => {
    const line = (r) => String(r.label || '').trim().toUpperCase();
    const at = (r) => Number(r.sched || r.dep || 0);
    const free = list.filter((r) => !before.some((old) => old && old.tripId === r.tripId));
    const twins = new Map();
    const taken = new Set();
    const pair = (find) => rows.forEach((row) => {
      if (twins.has(row)) return;
      const twin = find(row);
      if (!twin) return;
      twins.set(row, twin);
      taken.add(twin);
    });
    pair((row) => list.find((r) => r.tripId === row.tripId));
    pair((row) => {
      const trip = BkkLib.plannerTripOf(row);
      return trip && free.find((r) => {
        const own = BkkLib.plannerTripOf(r);
        return !taken.has(r) && !!own && own.id === trip.id && own.date === trip.date;
      });
    });
    pair((row) => {
      const gap = (r) => Math.abs(at(r) - at(row));
      return free.filter((r) => !taken.has(r) && line(r) === line(row) && gap(r) < PLANNER_JOIN_SEC)
        .sort((x, y) => gap(x) - gap(y))[0];
    });
    return rows.map((row) => {
      const twin = twins.get(row);
      return Object.assign({}, row, { plannerLive: false, rtDelay: Number(row.delay || 0) !== 0 },
        twin ? { tripId: twin.tripId, label: twin.label, sched: twin.sched, delay: row.dep - twin.sched } : null);
    });
  };
  /* Rows of the last board that are departures of their own though another
     has their line and minute (mergeRows would pair them): beside one of
     list's, as they stood there, while list has fewer of that line and
     minute than the board had; beside each other when list has none. */
  const standApart = (rows, list) => {
    const now = nowSec();
    const slot = (row) => `${String(row.label || '').toUpperCase()}|${Math.round(Number(row.sched || row.dep || 0) / 60)}`;
    const have = new Set(list.map((row) => String(row.tripId || '')));
    const were = before.filter((row) => row && departureStillDue(row.dep, now));
    const beside = new Set(were.filter((row) => have.has(String(row.tripId || ''))).map(slot));
    const count = (all, at) => all.filter((row) => slot(row) === at).length;
    const alone = new Set();
    return rows.filter((row) => {
      if (have.has(String(row.tripId || ''))) return false;
      const at = slot(row);
      const listed = count(list, at);
      if (listed) return beside.has(at) && listed < count(were, at);
      if (alone.has(at)) return true;
      alone.add(at);
      return false;
    });
  };
  /* A row of the planner's last answer still due, while that one stands. */
  const plannerKnown = (row) => !!row && !!row.plannerTo && departureStillDue(row.dep, nowSec())
    && BkkLib.plannerStillKnown(row, nowSec());
  /* The timetable's rows while the planner does not answer (kept: its rows
     of the last board, plannerKept): not one its last answer left out. That
     trip is cancelled, or has another id and time in the planner's newer
     timetable: it would stand beside itself. With no row of that answer
     left the timetable is the board, not an empty one. */
  const plannerLeft = (list, kept) => {
    if (!lost.has('mavplusz')) return list;
    const told = new Map(before.filter(plannerKnown).map((row) => [String(row.tripId || ''), row]));
    if (!told.size) return list;
    const were = new Set(before.concat(kept).map((row) => String((row && row.tripId) || '')));
    const to = Math.max(...Array.from(told.values(), (row) => row.plannerTo));
    const left = list.filter((row) => {
      const id = String(row.tripId || '');
      const old = told.get(id);
      /* The next failed poll reads it from the timetable's row. */
      if (old) Object.assign(row, { plannerAt: old.plannerAt, plannerTo: old.plannerTo });
      return were.has(id) || BkkLib.rowSource(row) !== 'gtfs' || Number(row.sched || row.dep || 0) > to;
    });
    return left.length || kept.length ? left : list;
  };
  const keepLost = (all) => {
    if (!lost.size) return all;
    const have = new Set(all.map((row) => String(row.tripId || '')));
    const now = nowSec();
    const stay = before
      .filter((row) => row && (isLost(row, row.delayFrom) || isLost(row, BkkLib.rowSource(row)))
        && departureStillDue(row.dep, now)
        && (row.delayFrom || planned(row) || !have.has(String(row.tripId || ''))));
    const own = stay.filter(planned);
    const told = plannerKept(own, all);
    const kept = stay.map((row) => Object.assign({}, planned(row) ? told[own.indexOf(row)] : row, {
      lat: null, lon: null, vehicleStatus: '', stopDistancePercent: null,
    }));
    const list = plannerLeft(all, kept);
    if (!kept.length) return list;
    const keptTrip = new Map(kept.map((row) => [String(row.tripId || ''), row]));
    const listedAs = list.map((row) => (
      { row, own: { tripId: row.tripId, source: row.source, dep: row.dep, sched: row.sched, delay: row.delay } }));
    const apart = standApart(kept.filter((row) => !planned(row)), list)
      .concat(kept.filter((row) => planned(row) && !have.has(String(row.tripId || ''))));
    const rows = BkkLib.mergeRows(list, kept.filter((row) => !apart.includes(row)), cap).concat(apart);
    listedAs.forEach(({ row, own: { tripId, ...was } }) => {
      const old = keptTrip.get(String(row.tripId || ''));
      if (!old) return;
      /* The merge put the lost source's trip and delay on it. */
      Object.assign(row, { tripId }, was);
      /* The timetable's row has the realtime feed's last delay on it
         (rtKnownDelay): what the planner told after that is the newer. */
      const newer = !!row.rtDelay && plannerTold(old) && Number(old.plannerAt) * 1000 > BkkLib.rtKnownAt(tripId);
      if (row.plannerLive || (!newer && (row.rtDelay || Number(row.delay || 0) !== 0 || !Number(old.delay || 0)))) return;
      Object.assign(row, { dep: old.dep, delay: old.delay, rtDelay: true, delayFrom: delaySource(old) });
      if (old.plannerAt) row.plannerAt = old.plannerAt;
    });
    return byDeparture(rows);
  };
  /* The trains only ELVIRA listed on the last board (addElvira below) and
     still due, beside those of its answer: ELVIRA has not answered yet, or
     not for all of them. One shown by its kind (elviraBoardRows) is under
     its number again, as ELVIRA lists it: that pairs with a line of FUTÁR's
     (G43), a kind (Sz) does not. */
  const added = (shown().rows || []).filter((row) => row && BkkLib.rowSource(row) === 'elvira');
  const byNumber = (row) => {
    const kind = row.railKind === 'S' ? 'SV' : row.railKind;
    return kind && row.label === kind && row.trainNumber ? { label: String(row.trainNumber) } : null;
  };
  const keepAdded = (answered) => {
    const now = nowSec();
    const have = new Set(BkkLib.elviraBoardRows(answered, now).map((row) => String(row.tripId || '')));
    return answered.concat(added
      .filter((row) => !have.has(String(row.tripId || '')) && departureStillDue(row.dep, now))
      .map((row) => Object.assign({}, row, byNumber(row))));
  };
  /* A key-less MÁV card got here with elvira_between listed (_reload).
     It drops out of hass.services for a moment while HA restarts: that
     poll stays on the MÁV board, as one ELVIRA did not answer, not on
     FUTÁR the card has no key for ("no API key" over its trains). */
  const elviraGone = mode === 'mav' && !BkkLib.hasElvira(hass()) && !hasFutar();
  const mavBoard = mode === 'mav' && (BkkLib.hasElvira(hass()) || elviraGone)
    && !(src.now() < poll.state.viaFutarUntil && hasFutar());
  try {
    if (BkkLib.isPlaceStop({ id: cfg.stopId, kind: cfg.stopKind })) {
      show('place', { rows: [], banner: '', loading: false });
      return;
    }
    const wantElvira = (mode === 'mav' || mode === 'all') && BkkLib.hasElvira(hass());
    /* Whether this poll has an ELVIRA answer to wait for at all. */
    const asksElvira = !!knownElvira || elviraGone || wantElvira;
    /* A board ELVIRA only adds to still waits for its answer. */
    let elviraPending = !mavBoard && asksElvira;
    /* knownElvira: the ELVIRA answer this poll already has (the not_loaded
       switch to FUTÁR below), not asked for a second time. */
    const elviraP = knownElvira ? Promise.resolve(knownElvira) : elviraGone
      ? Promise.resolve({ rows: [], error: 'not_loaded', detail: '' })
      : wantElvira
      ? src.elvira(
        hass(),
        cfg.stopId,
        cfg.destStopId || '',
        minutesAfter,
        cfg.destName || '',
        { apiKey: apiKey(), originName: cfg.stopName || '' },
      ).catch((err) => ({ rows: [], error: 'elvira_call_failed', detail: BkkLib.elviraErrText(err) }))
      : Promise.resolve({ rows: [], error: '', detail: '' });
    /* A MÁV board reads mavplusz.hu's trains first (planner-board.js),
       asked beside ELVIRA: ELVIRA then only fills their platforms and
       booking, and is the board itself when the planner cannot answer. */
    const plannerP = mavBoard && src.planner && BkkLib.hasPlannerBoard(hass())
      ? Promise.resolve().then(() => src.planner(
        hass(),
        cfg.stopId,
        cfg.destStopId || '',
        minutesAfter,
        { apiKey: apiKey(), originName: cfg.stopName || '', destName: cfg.destName || '', walkMinutes: cfg.walkMinutes },
      )).catch(() => null)
      : Promise.resolve(null);
    let earlyRows = [];
    let futarFull = null;
    let elviraRows = [];
    /* Why this poll's MÁV board is not ELVIRA's whole answer: the banner. */
    let mavErr = null;
    /* Neither mavplusz.hu nor ELVIRA could be asked this poll. */
    let mavDown = false;
    /* MÁV's timetable on this Home Assistant beside the trains still known,
       under its own banner. The next poll asks the live sources first again,
       and their answer replaces these. */
    const addScheduled = async () => {
      if (!src.mavTimetable) return;
      const scheduled = await Promise.resolve().then(() => src.mavTimetable(
        ctx.hass(),
        cfg.stopId,
        cfg.destStopId || '',
        minutesAfter,
        { originName: cfg.stopName || '', destName: cfg.destName || '', walkMinutes: cfg.walkMinutes },
      )).catch(() => null);
      if (!live() || !scheduled || !scheduled.length) return;
      const known = listedIn(elviraRows);
      elviraRows = elviraRows.concat(fromTimetable(keepPlannerLines(scheduled.filter((row) => !known(row))).rows))
        .sort((a, b) => (a.dep || 0) - (b.dep || 0)).slice(0, cap);
      mavErr = codedError('errMavTimetable');
    };
    /* Beside FUTÁR's rows ELVIRA only overlays, except a train the
       destination's board confirms that FUTÁR lacks (IC TÓPART at :37
       from Székesfehérvár): that one is listed as on a MÁV card. */
    const addElvira = (row) => BkkLib.elviraBoardRows([row], nowSec())[0] || null;
    /* The board's own rows, without the trains ELVIRA adds. */
    const ownRows = () => keepLost(futarFull ? BkkLib.mergeRows(earlyRows, futarFull, cap) : earlyRows.slice());
    /* A board with no rows of its own (a city one too) is filled from
       Transitous once the through-check answered. */
    const publish = () => {
      if (!live()) return;
      /* An empty board goes on to the Transitous fill below, not to
         "no departures" first. */
      if (mavBoard) {
        if (elviraRows.length) listed('board', elviraRows, { banner: mavErr || '' });
        return;
      }
      let list = ownRows();
      const trains = elviraPending && list.length ? keepAdded([]) : elviraRows;
      list = BkkLib.overlayRows(list, trains, cap, addElvira);
      /* Through trips (the destination mid-route) come only from the
         through-check: an empty list before it answers is not "no
         departures". The first load keeps its spinner, a poll its rows. */
      if (!list.length && startThrough && !futarFull) {
        /* FUTÁR answers again: the last run's banner goes. Its
           Transitous fill-ins are not this board's rows (back to the
           spinner); FUTÁR rows it kept stay until the check answers. */
        const cur = shown();
        if (cur.banner) {
          const rows = cur.filled ? [] : cur.rows;
          /* Nothing on the board (the failed run left none): the
             spinner, not "no departures", until the check answers. */
          show('waiting', {
            rows, banner: '', filled: false, loading: (rows || []).length ? cur.loading : true,
          });
        }
        return;
      }
      /* Nor is one the Transitous fill follows (below): its answer is
         listed then, with no "no departures" before it on every poll. */
      if (!list.length) return;
      listed('board', list, { banner: lostErr || '' });
    };
    let startThrough = null;
    let overdue = [];
    let throughResolve = () => {};
    const throughWait = new Promise((resolve) => { throughResolve = resolve; });
    const rows = await src.timetables(
      apiKey(), cfg.stopId, cfg.routeIds, dest,
      {
        originName: cfg.stopName || '',
        originLat: cfg.stopLat,
        originLon: cfg.stopLon,
        cache: ctx.tripCache(),
        mode,
        city: cfg.city || '',
        minutesAfter,
        walkMinutes: cfg.walkMinutes,
        deferTravel: true,
        deferGps: true,
        hass: hass(),
        skipFutar: mavBoard,
        /* The GTFS rows come before FUTÁR answers: the last run's FUTÁR
           rows stay beside them until then, instead of vanishing. */
        onPartial: (list) => {
          if (!live()) return;
          const cur = shown();
          /* The bare timetable is a first paint only: over mavplusz.hu's rows
             still due it would drop the late ones and every delay, and list
             what the planner left out, on each poll, until the planner
             answers. Its new answer is painted at once, whatever FUTÁR
             takes. */
          const now = nowSec();
          if (!cur.filled && !list.some(plannerTold)
            && (cur.rows || []).some((row) => plannerKnown(row) || (plannerTold(row) && departureStillDue(row.dep, now)))) return;
          const kept = (cur.filled ? [] : (cur.rows || []))
            .filter((row) => delaySource(row) === 'futar' && !isLost(row, 'futar'))
            .map((row) => Object.assign({}, row));
          /* Copies: departures() goes on with its own rows. */
          const fresh = list.map((row) => Object.assign({}, row));
          const apart = standApart(kept, fresh);
          const beside = kept.filter((row) => !apart.includes(row));
          const own = keepLost((beside.length ? BkkLib.mergeRows(beside, fresh, cap) : fresh).concat(apart));
          /* ELVIRA has not answered yet: the trains it added stay too. */
          listed('partial', BkkLib.overlayRows(own, elviraPending ? keepAdded([]) : [], cap, addElvira));
        },
        /* departures() hands its through-check over instead of starting
           it: it runs once the first rows are painted (below). */
        armThroughCheck: (fn) => { startThrough = fn; },
        onOverdue: (list) => { overdue = list; },
        onSourceError: (err, source, about) => {
          lost.set(source, (lost.get(source) || []).concat(about || null));
          if (err && !lostErr) lostErr = err;
        },
        onFutarUpdate: (full) => {
          throughResolve();
          if (!live()) return;
          futarFull = full || [];
          publish();
        },
      },
    );
    if (!live()) return;
    poll.state.futarDownSince = 0;
    show('listed', { quiet: true });
    earlyRows = rows || [];
    const planned = mavBoard ? await plannerP : null;
    if (!live()) return;
    if (planned && planned.length) {
      /* The planner's trains are the board: listed now, ELVIRA's
         platforms and booking on them once it answers. Its failure is no
         banner over them. */
      poll.state.mavDownSince = 0;
      const kept = keepPlannerLines(planned.slice(0, cap));
      elviraRows = kept.rows;
      /* A train whose line is not known yet waits for ELVIRA's (within
         the grace), so a badge does not change colour under the reader; a
         slower ELVIRA fills them in after. */
      let timer = null;
      const early = kept.known ? null : await Promise.race([
        elviraP,
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), ELVIRA_PAINT_GRACE_MS); }),
      ]);
      clearTimeout(timer);
      if (!live()) return;
      const enrich = (answer) => {
        /* Of a partial answer (one of the pair's boards did not arrive) only
           what it says for sure: a train that does not run. */
        elviraRows = BkkLib.enrichPlannerFromElvira(elviraRows, answer.rows, !!answer.error);
        if (!answer.error) BkkLib.rememberTrainLines(answer.rows);
      };
      if (early) {
        enrich(early);
      } else {
        publish();
        const answer = await elviraP;
        if (!live()) return;
        enrich(answer);
      }
    } else if (mavBoard) {
      const answer = await elviraP;
      if (!live()) return;
      if (answer.error === 'not_loaded' && hasFutar()) {
        /* The entry is unloaded (disabled, reloading) and its services
           stay listed: a card with a key reads FUTÁR until it is back. */
        poll.state.viaFutarUntil = src.now() + ELVIRA_RETRY_MS;
        return runBoard(poll, src, answer);
      }
      elviraRows = BkkLib.elviraBoardRows(answer.rows, nowSec());
      if (!answer.error) BkkLib.rememberTrainLines(answer.rows);
      if (answer.error) {
        mavErr = elviraBanner(answer);
        elviraRows = keepMavRows(elviraRows);
        /* Neither mavplusz.hu (null: [] is an answer without trains) nor
           ELVIRA told anything (no internet). A
           short outage is waited out with the trains known, which have
           their delays: Home Assistant reads its whole MÁV index for the
           first scheduled board. After it the timetable lists the trains
           they lack. An empty board asks Transitous first (below). */
        mavDown = !planned && MAV_OUTAGE.includes(answer.error) && !answer.rows.length;
        poll.state.mavDownSince = mavDown ? (poll.state.mavDownSince || src.now()) : 0;
        if (mavDown && elviraRows.length && src.now() - poll.state.mavDownSince >= OUTAGE_AFTER_MS) {
          await addScheduled();
          if (!live()) return;
        }
      } else {
        poll.state.mavDownSince = 0;
      }
      elviraRows = elviraRows.slice(0, cap);
    }
    publish();
    /* The open map moves once a poll, at the end, on rows that have
       their GPS: an earlier pass saw a coach without it as one that lost
       it, and three passes raced each other on the estimate's times. */
    const firstRows = shown().rows;
    /* Only a FUTÁR trip has trip details to time the ride by. */
    const needsTravel = (row) => row.travel == null && BkkLib.rowSource(row) === 'futar';
    const fillTravel = (list) => Promise.all((list || []).map(async (row) => {
      if (!needsTravel(row)) return;
      row.travel = await src.rideTime(apiKey(), row.tripId, cfg.destKey, row.dep,
        Object.assign({}, origin, { pole: row.pole, sched: row.sched }), ctx.tripCache());
    }));
    /* Live delays and positions from the GTFS-Realtime feeds, after the
       coach GPS so a bkk_stop position keeps its place (realtime.js). */
    const rtCtx = { mode, stopId: cfg.stopId, destStopId: cfg.destStopId || '' };
    /* The late ones of the departures whose timetable time has passed: a
       card just opened, or one that polls rarely, has not heard of them.
       Not while the planner's last answer stands, which had them. */
    const lateP = overdue.length && !before.some(plannerKnown)
      ? src.realtime(hass(), overdue, Object.assign({ overdue: true }, rtCtx)).then(() => overdue.filter((row) => (
        row.rtDelay && !row.rtCanceled && !row.rtSkipped && departureStillDue(row.dep, nowSec()))))
        .catch(() => [])
      : Promise.resolve([]);
    const gpsTravel = Promise.all([
      src.coachGps(hass(), firstRows).then(async (withGps) => {
        /* A newer list (the through-check) must not be replaced by this
           older one; it gets its GPS on the last pass below. */
        if (!live() || shown().rows !== firstRows) return;
        show('gps', { rows: withGps });
        const rt = await src.realtime(hass(), withGps, rtCtx);
        if (!rt || !live() || shown().rows !== withGps) return;
        show('realtime', { rows: byDeparture(withGps) });
      }),
      fillTravel(firstRows),
    ]);
    /* Awaited below, unless the poll returns first (a reload, a failed
       ELVIRA wait): a rejection then is no unhandled one. */
    gpsTravel.catch(() => {});
    if (startThrough) {
      startThrough();
    } else {
      throughResolve();
    }
    /* A board ELVIRA was not asked for has nothing new to list here. */
    if (!mavBoard && asksElvira) {
      const answer = await elviraP;
      if (!live()) return;
      elviraPending = false;
      /* It only adds to this board: its failure is no banner. */
      elviraRows = answer.error ? keepAdded(answer.rows) : answer.rows;
      /* The trains other sources list take its names (train-names.js). */
      if (!answer.error) BkkLib.rememberTrainLines(answer.rows);
      /* ELVIRA answers again: the MÁV card goes back to its board. */
      if (!answer.error && mode === 'mav') poll.state.viaFutarUntil = 0;
      publish();
    }
    await throughWait;
    if (!live()) return;
    let late = await lateP;
    if (!live()) return;
    if (late.length) {
      const have = ownRows();
      late = late.filter((row) => !have.some((r) => r.tripId === row.tripId));
      /* Another source's row is one of them at most: two of a line may leave
         in one minute. The one of its headsign first, then the nearest. */
      have.filter((r) => BkkLib.rowSource(r) !== 'gtfs').forEach((r) => {
        const off = (row) => (BkkLib.nameEq(row.head, r.head) ? 0 : 1e6) + Math.abs(row.dep - r.dep);
        const twin = late.filter((row) => row.label === r.label && Math.abs(Number(r.sched || r.dep) - row.sched) <= 60)
          .sort((x, y) => off(x) - off(y))[0];
        if (twin) late = late.filter((row) => row !== twin);
      });
    }
    if (late.length) {
      earlyRows = byDeparture(earlyRows.concat(late)).slice(0, cap);
      publish();
    }
    /* The board's own rows, without the trains ELVIRA added: one train
       the destination confirms is no reason to skip the fill, which
       brings the buses and trams beside it (the planner's mode all). */
    const hosts = mavBoard ? elviraRows : ownRows();
    /* With the stop's coordinates (origin): by name alone a city stop's
       "Kossuth tér" is any town's. */
    if (!hosts.length) {
      let filled = await src.transitous(hosts, origin, dest, {
        mode,
        minutesAfter,
        walkMinutes: cfg.walkMinutes,
      });
      if (!live()) return;
      /* null: Transitous could not be asked. The fill-ins on screen that
         are still due stay, instead of "no departures" until it answers. */
      if (!Array.isArray(filled)) {
        const cur = shown();
        const now = nowSec();
        filled = (cur.filled ? (cur.rows || []) : [])
          .filter((row) => row && departureStillDue(row.dep, now))
          .map((row) => Object.assign({}, row));
      }
      /* No internet at all: the trains by the timetable are this board's
         own rows, no fill. */
      if (mavDown && !filled.length) {
        await addScheduled();
        if (!live()) return;
      }
      if (mavDown && elviraRows.length) {
        publish();
      } else {
        const merged = BkkLib.overlayRows(filled, elviraRows, cap, addElvira);
        earlyRows = merged;
        /* Transitous rows, not this board's own: a failed poll replaces
           them instead of keeping them as if FUTÁR had sent them. */
        listed('filled', merged, { banner: mavErr || lostErr || '', filled: filled.length > 0 });
      }
    }
    show('settled', { quiet: true });
    await gpsTravel;
    if (!live()) return;
    /* Rows the through-check added (the destination mid-route) are new
       objects: their ride time and coach GPS are filled here. Trip
       details are cached by then, so this costs no request. */
    let last = shown().rows;
    if (last !== firstRows) {
      const latest = last;
      const [withGps] = await Promise.all([
        src.coachGps(hass(), latest),
        fillTravel(latest),
      ]);
      if (!live() || shown().rows !== latest) return;
      await src.realtime(hass(), withGps, rtCtx);
      if (!live() || shown().rows !== latest) return;
      last = byDeparture(withGps);
    }
    show('done', { rows: last });
  } catch (err) {
    if (!live()) return;
    show('failing', { loading: false, quiet: true });
    /* FUTÁR failing (a revoked key, an outage) used to look like an
       empty board, which Transitous then filled. It still fills it,
       now under the error banner instead of in silence. A poll that
       fails keeps the FUTÁR rows it had: only an empty board, or one
       Transitous filled before, is filled again. Rows that have all
       left by now count as an empty board: an outage longer than the
       kept rows must not leave only the banner. */
    const now = nowSec();
    const cur = shown();
    const known = cur.filled ? []
      : (cur.rows || []).filter((row) => row && !row.fromTimetable && departureStillDue(row.dep, now));
    const keepRows = known.length > 0;
    const bkkDown = mode === 'bkk' && futarOutage(err) && !!src.bkkTimetable;
    poll.state.futarDownSince = bkkDown ? (poll.state.futarDownSince || src.now()) : 0;
    if ((mode === 'bkk' || mode === 'mav') && !keepRows) {
      let filled = [];
      try {
        filled = (await src.transitous([], origin, dest, {
          mode,
          minutesAfter,
          walkMinutes: cfg.walkMinutes,
        })) || [];
      } catch (_e) {
        filled = [];
      }
      if (!live()) return;
      if (filled.length) {
        listed('failed', filled, { banner: err || '', filled: true });
        return;
      }
    }
    /* Nothing on the board, or FUTÁR away for longer than a blip: BKK's
       timetable on this Home Assistant lists what the departures still
       known, with their delays, lack. The next poll asks FUTÁR first. */
    if (bkkDown && (!keepRows || src.now() - poll.state.futarDownSince >= OUTAGE_AFTER_MS)) {
      const scheduled = await Promise.resolve().then(() => src.bkkTimetable(hass(), {
        stopId: cfg.stopId,
        stopName: cfg.stopName || '',
        dest: { id: cfg.destStopId || '', name: cfg.destName || '', key: cfg.destKey || '' },
        routeIds: cfg.routeIds || [],
        minutesAfter,
        walkMinutes: cfg.walkMinutes,
      })).catch(() => null);
      if (!live()) return;
      if (scheduled && scheduled.length) {
        const kept = known.map((row) => Object.assign({}, row));
        const listedToo = (row) => kept.some((old) => old.label === row.label
          && Math.abs(Number(old.sched || old.dep) - row.sched) < 60 && BkkLib.nameEq(old.head, row.head));
        const rows = byDeparture(kept.concat(fromTimetable(scheduled.filter((row) => !listedToo(row))))).slice(0, cap);
        listed('failed', rows, { banner: codedError('errBkkTimetable') });
        return;
      }
    }
    /* The timetable's rows of an earlier poll go with it: they are listed
       only while it answers, under its own banner. */
    if ((cur.rows || []).some((row) => row && row.fromTimetable)) {
      listed('failed', known.map((row) => Object.assign({}, row)), { banner: err || '' });
      return;
    }
    show('failed', { banner: err || '' });
  }
}

register({
  /* The production adapters of a card's board (ctx: its context,
     context.js): its index resolver for the timetables and the station
     search, its clock, Home Assistant for ELVIRA, the coach and realtime
     lookups and the sensors. */
  boardSources(ctx) {
    const ix = ctx.indexes();
    return {
      now: () => ctx.now(),
      /* FUTÁR and the GTFS indexes (departures.js). */
      timetables: (key, stopId, routeIds, dest, opts) => BkkLib.departures(ix, key, stopId, routeIds, dest, opts),
      elvira: (hass, originId, destId, minutesAfter, destName, opts) => (
        BkkLib.elviraBoard(ix, hass, originId, destId, minutesAfter, destName, opts)),
      /* A MÁV board's trains from mavplusz.hu (planner-board.js), null for
         none: the stations' codes as ELVIRA's, the card's window and cap. */
      planner: (hass, originId, destId, minutesAfter, opts) => (
        BkkLib.plannerMavBoard(ix, hass, originId, destId, minutesAfter, opts, Math.floor(ctx.now() / 1000))),
      /* The same trains from the timetable on this Home Assistant, for
         while neither the planner nor ELVIRA answers. */
      mavTimetable: (hass, originId, destId, minutesAfter, opts) => (
        BkkLib.mavTimetableBoard(hass, originId, destId, minutesAfter, opts, Math.floor(ctx.now() / 1000))),
      /* A BKK card's departures from the timetable, while FUTÁR is away. */
      bkkTimetable: (hass, ask) => BkkLib.bkkTimetableBoard(hass, ask.stopId, ask.dest, ask.routeIds,
        ask.minutesAfter, ask.stopName, Math.floor(ctx.now() / 1000), ask.walkMinutes),
      /* A city board's stop the config gives no coordinates for takes
         them (and its town) from the city index, as the planner's do, and
         one not in the index (a destination by name) the board's town: by
         name alone a city board's "Kossuth tér" is any town's. Its own
         stop is looked up in that town only: rows of another town's stop
         are worse than none. Volán stop names carry their town already. */
      transitous: async (rows, origin, dest, opts) => {
        if ((Array.isArray(rows) && rows.length) || BkkLib.mode(ctx.cfg()) !== 'helyi') {
          return BkkLib.fillTransitousIfEmpty(rows, origin, dest, opts);
        }
        let stops = await BkkLib.withGtfsCoords(ix, [origin, dest]);
        const bare = (s) => !!s && !s.area && !BkkLib.finiteLatLon(s.lat, s.lon);
        if (stops.some(bare)) {
          const area = await BkkLib.stopArea(ix, ctx.cfg());
          stops = stops.map((s, i) => (bare(s) ? Object.assign({}, s, { area }, i === 0 ? { townOnly: true } : {}) : s));
        }
        return BkkLib.fillTransitousIfEmpty(rows, stops[0], stops[1], opts);
      },
      coachGps: (hass, rows) => BkkLib.attachCoachGps(hass, rows),
      realtime: (hass, rows, rtCtx) => BkkLib.attachRealtime(hass, rows, rtCtx),
      rideTime: (key, tripId, destKey, dep, origin, cache) => BkkLib.travelMin(key, tripId, destKey, dep, origin, cache),
      sensors: (hass, rows) => BkkLib.enrichFromHass(hass, rows),
    };
  },
  /* One poll of a departure board (runBoard above). */
  nextBoard(poll) {
    return runBoard(poll, poll.sources || BkkLib.boardSources(poll.ctx));
  },
  /* The trains between two stations (elviraSource above), through the
     page's one ELVIRA source; elviraBetween is only the rows. */
  elviraBoard(ix, hass, originId, destId, minutesAfter, destName, opts) {
    needIndexes(ix);
    return sharedElvira.board(ix, hass, originId, destId, minutesAfter, destName, opts);
  },
});
