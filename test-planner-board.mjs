/* The Volán, city and MÁV boards from mavplusz.hu (src/lib/planner-board.js)
   and their place in departures() and the board (board.js): asked first,
   authoritative for the list and the times, joined to the timetable's and
   ELVIRA's rows without adding or removing any, and the timetables and
   ELVIRA as before when the planner cannot answer or is not there. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { BkkLib } from './src/lib/core.js';
import './src/lib/names.js';
import './src/lib/futar.js';
import './src/lib/transitous.js';
import './src/lib/geo.js';
import './src/lib/gtfs.js';
import './src/lib/services.js';
import './src/lib/vehicles.js';
import './src/lib/realtime.js';
import './src/lib/rows.js';
import './src/lib/elvira-rows.js';
import './src/lib/context.js';
import './src/lib/departures.js';
import './src/lib/planner-board.js';
import './src/lib/board.js';
import { maxDepartureRows } from './src/config.js';

const T0 = Math.floor(Date.now() / 1000);
const ids = (rows) => (rows || []).map((r) => r.tripId).join(',');

/* A Home Assistant with (or without) planner_board, answering each call
   with answer(serviceData) and logging the calls. */
function plannerHass(answer, opts) {
  const calls = [];
  const services = { hungarian_transport: { elvira_between: {} } };
  if (!opts || opts.planner !== false) services.hungarian_transport.planner_board = {};
  return {
    calls,
    hass: {
      states: {},
      services,
      connection: {
        sendMessagePromise: async (msg) => {
          calls.push(msg);
          if (msg.service !== 'planner_board') throw new Error('unexpected ' + msg.service);
          const out = await answer(msg.service_data);
          return { response: out };
        },
      },
    },
  };
}

/* A Székesfehérvár city index (v29, as the site builds it) with one trip
   of line 44 from the bus station to Halász utca, 20 minutes from now. */
function szfvIndex() {
  const day = BkkLib.volanDay(0);
  const dep = Math.min(day.mins + 20, 1400);
  const idx = {
    v: 29, feed: 'test', sh: {},
    o: [['volan-szekesfehervar', 'Székesfehérvár']],
    s: [
      ['volan-szekesfehervar:hkir_666084_11', 'Székesfehérvár, vasútállomás', '666084', 0],
      ['volan-szekesfehervar:hkir_666225', 'Székesfehérvár, Halász utca', '666225', 0],
      ['volan-szekesfehervar:hkir_665908', 'Székesfehérvár, autóbusz-állomás', '665908', 0],
    ],
    g: [4718366, 1842317, 4718700, 1841500, 4718854, 1840948],
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    t: [[0, '44', [2, 1, 0], [dep, dep + 3, dep + 6], 3, -1, 'hkir_44_1-3']],
  };
  return { idx, day, dep, depTs: day.base + dep * 60 };
}

async function withIndex(idx, fn) {
  const body = gzipSync(Buffer.from(JSON.stringify(idx)));
  const keepFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200 });
  BkkLib._idx.clear();
  BkkLib._plannerReset();
  BkkLib._plannerDestCache.clear();
  try {
    return await fn(BkkLib.indexResolver({ cityIndex: 'https://own.invalid/szfv-city.json.gz' }));
  } finally {
    globalThis.fetch = keepFetch;
    BkkLib._idx.clear();
    BkkLib._plannerReset();
  }
}

const SZFV = {
  stopId: 'volan-szekesfehervar:hkir_665908', stopName: 'Székesfehérvár, autóbusz-állomás',
  dest: { key: 'halász utca', name: 'Székesfehérvár, Halász utca' },
};

test('a city board: the planner’s times on the timetable’s trip, asked for the card’s stops, window and cap only', async () => {
  const { idx, day, depTs } = szfvIndex();
  await withIndex(idx, async (ix) => {
    const { hass, calls } = plannerHass(() => ({
      feed: 'volan-szekesfehervar',
      departures: [
        { trip_id: 'hkir:hkir_44_1-3', date: day.ymd, route: '44', route_type: 3, headsign: 'Halász utca',
          sched: depTs, dep: depTs + 120, delay: 120, realtime: true, platform: '7', travel: 4 },
        /* A trip the timetable lacks: listed as the planner's own. */
        { trip_id: 'hkir:hkir_45_9-1', date: day.ymd, route: '45', route_type: 3, headsign: 'Halász utca',
          sched: depTs + 600, dep: depTs + 600, delay: 0, realtime: false, platform: '', travel: 5 },
      ],
    }));
    const partial = [];
    const rows = await BkkLib.departures(ix, '', SZFV.stopId, [], SZFV.dest, {
      mode: 'helyi', city: 'volan-szekesfehervar', originName: SZFV.stopName, minutesAfter: 90,
      hass, deferGps: true, onPartial: (list) => partial.push(ids(list)),
    });
    assert.equal(calls.length, 1);
    const data = calls[0].service_data;
    assert.deepEqual(data, {
      feed: 'volan-szekesfehervar',
      origin: { stops: ['volan-szekesfehervar:hkir_665908'], points: [{ lat: 47.18854, lon: 18.40948 }],
        name: 'Székesfehérvár, autóbusz-állomás' },
      dest: { stops: ['volan-szekesfehervar:hkir_666225'], points: [{ lat: 47.187, lon: 18.415 }],
        name: 'Székesfehérvár, Halász utca' },
      minutes_after: 90,
      limit: maxDepartureRows(90),
    });
    /* The timetable's row painted while the planner answered. */
    assert.equal(partial.length, 1);
    assert.match(partial[0], /^gtfs:44:/);
    assert.equal(rows.length, 2);
    const [joined, own] = rows;
    assert.equal(joined.source, 'mavplusz');
    assert.match(joined.tripId, /^gtfs:44:/);
    assert.equal(joined.dep, depTs + 120);
    assert.equal(joined.sched, depTs);
    assert.equal(joined.delay, 120);
    assert.equal(joined.plannerLive, true);
    assert.equal(joined.platform, '7');
    assert.equal(joined.travel, 4);
    assert.equal(joined.rt.trip, 'hkir_44_1-3');
    assert.ok(joined.gtfs && Array.isArray(joined.gtfs.stops));
    assert.equal(joined.color, '#0F6FC6');
    assert.equal(own.tripId, `mavplusz:hkir:hkir_45_9-1:${day.ymd}`);
    assert.equal(own.label, '45');
    assert.equal(own.vehicle, 'bus');
    assert.equal(own.head, 'Székesfehérvár, Halász utca');
    assert.equal(BkkLib.rowRole(own), 'gtfs');
    assert.equal(BkkLib.isFutarTripId(own.tripId), false);
    /* A live planner time is not the realtime feed's to replace. */
    assert.equal(BkkLib._rtMayDelay(joined), false);
  });
});

test('a city board reads its timetable when the planner cannot answer, and is today’s without it', async () => {
  const { idx } = szfvIndex();
  for (const answer of [
    { feed: 'volan-szekesfehervar', departures: [], error: 'planner_unavailable', detail: 'x' },
    { feed: 'volan-szekesfehervar', departures: [], error: 'planner_rate_limited', detail: 'x' },
    { feed: 'volan-szekesfehervar', departures: [] },
  ]) {
    await withIndex(idx, async (ix) => {
      const { hass, calls } = plannerHass(() => answer);
      const rows = await BkkLib.departures(ix, '', SZFV.stopId, [], SZFV.dest, {
        mode: 'helyi', city: 'volan-szekesfehervar', originName: SZFV.stopName, minutesAfter: 90, hass, deferGps: true,
      });
      assert.equal(calls.length, 1);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].source, 'gtfs');
    });
  }
  await withIndex(idx, async (ix) => {
    const { hass, calls } = plannerHass(() => { throw new Error('no'); });
    const rows = await BkkLib.departures(ix, '', SZFV.stopId, [], SZFV.dest, {
      mode: 'helyi', city: 'volan-szekesfehervar', originName: SZFV.stopName, minutesAfter: 90, hass, deferGps: true,
    });
    assert.equal(rows[0].source, 'gtfs');
    assert.equal(calls.length, 1);
    /* Without the service: not asked. */
    const none = plannerHass(() => ({}), { planner: false });
    const today = await BkkLib.departures(ix, '', SZFV.stopId, [], SZFV.dest, {
      mode: 'helyi', city: 'volan-szekesfehervar', originName: SZFV.stopName, minutesAfter: 90,
      hass: none.hass, deferGps: true,
    });
    assert.equal(none.calls.length, 0);
    assert.deepEqual(today.map((r) => [r.tripId, r.source, r.dep]), rows.map((r) => [r.tripId, r.source, r.dep]));
  });
});

test('one call per request within the cache, none for an operator the planner lacks or with the option off', async () => {
  BkkLib._plannerReset();
  let n = 0;
  let answer = { feed: 'dombovar', departures: [], error: 'planner_no_feed' };
  const { hass } = plannerHass(() => { n += 1; return answer; });
  const ask = (feed) => BkkLib.plannerBoard(hass, { feed, origin: { stops: [feed + ':1'] }, minutes_after: 60, limit: 24 });
  assert.equal(await ask('dombovar'), null);
  assert.equal(await ask('dombovar'), null);
  assert.equal(n, 1);
  answer = { feed: 'pecs', departures: [], error: 'planner_off' };
  assert.equal(await ask('pecs'), null);
  assert.equal(await ask('pecs'), null);
  assert.equal(n, 2);
  answer = { feed: 'szeged', departures: [{ trip_id: 'szeged:1', sched: T0 + 60, dep: T0 + 60 }] };
  const [a, b] = await Promise.all([ask('szeged'), ask('szeged')]);
  assert.equal(a.length, 1);
  assert.equal(a, b);
  assert.equal((await ask('szeged')).length, 1);
  assert.equal(n, 3);
  BkkLib._plannerReset();
});

test('a destination of a whole town is not asked for: the card stays on its timetable', async () => {
  const { idx } = szfvIndex();
  await withIndex(idx, async (ix) => {
    const index = await ix.city();
    const opIx = BkkLib.opIx(index, 'volan-szekesfehervar');
    const many = Object.assign({}, index, {
      stops: index.stops.concat(Array.from({ length: 9 }, (_x, k) => Object.assign({}, index.stops[1], {
        i: index.stops.length + k, id: 'volan-szekesfehervar:hkir_9' + k,
      }))),
    });
    assert.equal(BkkLib.plannerGtfsRequest(many, SZFV.stopId, SZFV.stopName, opIx, SZFV.dest, 60), null);
    const ok = BkkLib.plannerGtfsRequest(index, SZFV.stopId, SZFV.stopName, opIx, null, 60, ['44']);
    assert.deepEqual(Object.keys(ok).sort(), ['feed', 'limit', 'minutes_after', 'origin', 'routes']);
    assert.deepEqual(ok.routes, ['44']);
  });
});

test('a planner coach takes the map of the trip it can be boarded on, not of one that only sets down there', () => {
  const day = BkkLib.volanDay(0);
  const stop = (i, id, name) => ({ i, id, name, op: 0, key: BkkLib.norm(name), fold: BkkLib.fold(name), lat: 47 + i / 10, lon: 19 });
  const vidx = {
    stops: [stop(0, 'hkir_1', 'Eger'), stop(1, 'hkir_2', 'Gyöngyös'), stop(2, 'hkir_3', 'Hatvan')],
    ops: [], byNum: new Map(), byKey: new Map(),
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    t: [
      /* Only sets down at Gyöngyös; then the trip that takes on there. */
      [0, '1010', [0, 1, 2], [600, 660, 700], 3, -1, 'A', [[], [1]]],
      [0, '1010', [1, 2], [662, 710], 3, -1, 'B'],
      /* Only takes on at Hatvan. */
      [0, '1020', [1, 2, 0], [660, 700, 760], 3, -1, 'C', [[], [], [1]]],
    ],
  };
  const row = (label) => ({ source: 'mavplusz', tripId: 'mavplusz:' + label, label, sched: day.base + 660 * 60 });
  const rows = [row('1010'), row('1020')];
  const out = BkkLib.plannerRowsGeo(vidx, rows, { id: 'hkir_2', name: 'Gyöngyös' }, { key: BkkLib.norm('Hatvan'), name: 'Hatvan' });
  assert.deepEqual(rows[0].gtfs && [rows[0].gtfs.from, rows[0].gtfs.mins[0]], [0, 662]);
  /* The line never sets down at the destination: not a ride there. */
  assert.equal(rows[1].gtfs, undefined);
  const hit = (p) => p === 2;
  assert.equal(BkkLib._lineRides(vidx, '1020', new Set([1]), hit), false);
  assert.equal(BkkLib._lineRides(vidx, '1010', new Set([1]), hit), true);
  assert.equal(BkkLib._lineRides({ ...vidx, t: [vidx.t[0]] }, '1010', new Set([1]), hit), null);
  assert.ok(out.includes(rows[0]));
});

test('the planner’s train text: kind, name and number', () => {
  assert.deepEqual(BkkLib.plannerTrain('746 BÉKÉS InterCity'), { number: '746', kind: 'IC', name: 'BÉKÉS' });
  assert.deepEqual(BkkLib.plannerTrain('3316 személyvonat'), { number: '3316', kind: 'Sz', name: '' });
  assert.deepEqual(BkkLib.plannerTrain('3016 MÁTRA InterRégió'), { number: '3016', kind: 'IR', name: 'MÁTRA' });
  assert.deepEqual(BkkLib.plannerTrain('68 railjet xpress'), { number: '68', kind: 'RJX', name: '' });
  assert.deepEqual(BkkLib.plannerTrain('506 HERNÁD - ZEMPLÉN InterCity'),
    { number: '506', kind: 'IC', name: 'HERNÁD - ZEMPLÉN' });
});

const PLANNED = [
  { trip_id: '1:36322592', date: '20261206', train: '746 BÉKÉS InterCity', headsign: 'Lőkösháza',
    trip_headsign: 'Lőkösháza', sched: T0 + 600, dep: T0 + 660, delay: 60, realtime: true, platform: '3', travel: 81 },
  { trip_id: '1:36322760', date: '20261206', train: '3316 személyvonat', headsign: 'Szolnok',
    trip_headsign: 'Szolnok', sched: T0 + 900, dep: T0 + 900, delay: 0, realtime: false, platform: '', travel: 98 },
];

test('a MÁV board: the planner’s trains, ELVIRA’s platform, booking and line on them, no row added', () => {
  const rows = BkkLib.plannerMavRows(PLANNED, T0, 40);
  assert.deepEqual(rows.map((r) => [r.label, r.railKind, r.trainNumber, r.head, r.source, r.vehicle]), [
    ['BÉKÉS', 'IC', '746', 'Lőkösháza', 'mavplusz', 'rail'],
    ['Sz', 'Sz', '3316', 'Szolnok', 'mavplusz', 'rail'],
  ]);
  assert.equal(BkkLib.rowRole(rows[0]), 'elvira');
  const elvira = [
    { tripId: 'elvira:a', trainNumber: '746', label: 'BÉKÉS', railKind: 'IC', sched: T0 + 600, platform: '5',
      booking: true, nationalPass: false, destHit: true },
    { tripId: 'elvira:b', trainNumber: '3316', label: 'S50', railKind: 'Sz', sched: T0 + 900, platform: '9',
      nationalPass: true, bikesAllowed: true, destHit: true },
    { tripId: 'elvira:c', trainNumber: '999', label: 'X', sched: T0 + 1000, destHit: true },
  ];
  const out = BkkLib.enrichPlannerFromElvira(rows, elvira);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((r) => [r.label, r.platform, !!r.booking, !!r.nationalPass, !!r.bikesAllowed]), [
    ['BÉKÉS', '3', true, false, false],
    ['S50', '9', false, true, true],
  ]);
  assert.deepEqual(out.map((r) => r.dep), [T0 + 660, T0 + 900]);
});

/* The board on fakes (as test-board.mjs). */
function mavScreen(over) {
  const board = { rows: [], banner: '', loading: false, filled: false };
  const shown = [];
  const calls = [];
  const cfg = (over && over.cfg) || {
    mav: true, stopId: 'BKK_005510017', stopName: 'Budapest-Keleti', destKey: 'szolnok', destName: 'Szolnok',
    destStopId: 'BKK_005513748', routeIds: [], minutesAfter: 120,
  };
  const hass = { states: {}, services: { hungarian_transport: { elvira_between: {}, planner_board: {} } } };
  const base = {
    now: () => T0 * 1000,
    timetables: async () => [],
    elvira: async () => ({ rows: [], error: '', detail: '' }),
    planner: async () => null,
    transitous: async (rows) => rows,
    coachGps: async (_h, rows) => rows,
    realtime: async () => null,
    rideTime: async () => null,
    sensors: () => {},
  };
  const src = {};
  Object.keys(base).forEach((k) => {
    const fn = (over && over[k]) || base[k];
    src[k] = k === 'now' ? fn : (...args) => { calls.push([k, args]); return fn(...args); };
  });
  const poll = () => BkkLib.nextBoard({
    ctx: BkkLib.cardContext({ cfg: () => cfg, hass: () => (over && over.hass) || hass, apiKey: () => '', tripCache: () => ({}) }),
    mode: (over && over.mode) || 'mav',
    state: { viaFutarUntil: 0 },
    board: () => board,
    show: (b) => {
      shown.push(b);
      Object.assign(board, { rows: b.rows, banner: b.banner, loading: b.loading, filled: b.filled });
    },
    current: () => true,
    sources: src,
  });
  return { board, shown, calls, poll, count: (k) => calls.filter((c) => c[0] === k).length };
}

const elviraTrain = (id, n, label, depMin, extra) => Object.assign({
  tripId: `elvira:${id}`, label, trainNumber: n, dep: T0 + depMin * 60, sched: T0 + depMin * 60, travel: 80,
  destHit: true, vehicle: 'rail', rawType: 'RAIL', color: '#4477aa', text: '#ffffff', platform: '',
}, extra);

test('a MÁV board lists the planner’s trains first, with ELVIRA’s data on them; an ELVIRA outage is no banner', async () => {
  for (const elvira of [
    { rows: [elviraTrain('x', '746', 'BÉKÉS', 10, { platform: '5', booking: true }),
      elviraTrain('y', '1234', 'OTHER', 12)], error: '', detail: '' },
    { rows: [], error: 'elvira_unavailable', detail: 'down' },
  ]) {
    const card = mavScreen({
      planner: async (_h, originId, destId, minutes) => {
        assert.deepEqual([originId, destId, minutes], ['BKK_005510017', 'BKK_005513748', 120]);
        return BkkLib.plannerMavRows(PLANNED, T0, 40);
      },
      elvira: async () => elvira,
    });
    await card.poll();
    assert.equal(card.count('planner'), 1);
    assert.equal(card.count('elvira'), 1);
    assert.equal(card.count('transitous'), 0);
    assert.equal(card.board.rows.length, 2);
    assert.ok(card.board.rows.every((r) => r.source === 'mavplusz'));
    assert.equal(card.board.banner, '');
    assert.equal(card.board.rows[0].dep, T0 + 660);
    assert.equal(card.board.rows[0].booking, !elvira.error);
    assert.equal(card.shown.find((b) => b.phase === 'board').rows.length, 2);
  }
});

test('a planner train ELVIRA names a line (G43, Z30, S30) takes that line’s colour, not the Sz grey it was first painted', async () => {
  /* The planner gives only the kind ("személyvonat"): the row is listed as
     Sz and painted Sz grey, then ELVIRA names its line. 1.10.28 kept the
     grey: G43 lost its green, Z30 its yellow. */
  const planned = [
    { trip_id: '1:36103510', date: '20261206', train: '3536 személyvonat', headsign: 'Székesfehérvár',
      trip_headsign: 'Székesfehérvár', sched: T0 + 600, dep: T0 + 600, delay: 0, realtime: true, platform: '', travel: 54 },
    { trip_id: '1:36103520', date: '20261206', train: '4528 személyvonat', headsign: 'Székesfehérvár',
      trip_headsign: 'Székesfehérvár', sched: T0 + 900, dep: T0 + 900, delay: 0, realtime: true, platform: '', travel: 52 },
    { trip_id: '1:36103530', date: '20261206', train: '4636 személyvonat', headsign: 'Tárnok',
      trip_headsign: 'Tárnok', sched: T0 + 1200, dep: T0 + 1200, delay: 0, realtime: true, platform: '', travel: 30 },
    { trip_id: '1:36103540', date: '20261206', train: '3399 személyvonat', headsign: 'Pusztaszabolcs',
      trip_headsign: 'Pusztaszabolcs', sched: T0 + 1500, dep: T0 + 1500, delay: 0, realtime: true, platform: '', travel: 40 },
  ];
  const card = mavScreen({
    planner: async () => BkkLib.plannerMavRows(planned, T0, 40),
    elvira: async () => ({ rows: [
      elviraTrain('g', '3536', 'G43', 10, { railKind: 'Sz' }),
      elviraTrain('z', '4528', 'Z30', 15, { railKind: 'Sz' }),
      elviraTrain('s', '4636', 'S30', 20, { railKind: 'Sz' }),
      elviraTrain('n', '3399', '3399', 25, { railKind: 'Sz' }),
    ], error: '', detail: '' }),
  });
  await card.poll();
  const painted = (rows) => rows.map((r) => [r.label, r.color.toUpperCase(), r.text.toUpperCase()]);
  const lines = [
    ['G43', '#AACD46', '#FFFFFF'],
    ['Z30', '#FFCD28', '#3C3C3C'],
    ['S30', '#00AFF0', '#FFFFFF'],
    /* No line from ELVIRA either: it stays a személyvonat, grey. */
    ['Sz', '#5C6B7A', '#FFFFFF'],
  ];
  /* ELVIRA answered within the grace: the very first paint has the lines'
     colours, with no grey Sz flashing before them. */
  const boards = card.shown.filter((b) => b.phase === 'board');
  assert.ok(boards.length >= 1);
  boards.forEach((b) => assert.deepEqual(painted(b.rows), lines));
  assert.deepEqual(painted(card.board.rows), lines);
});

test('a MÁV board keeps the line ELVIRA named last poll while this poll’s ELVIRA is slow', async () => {
  const planned = [
    { trip_id: '1:36103510', date: '20261206', train: '3536 személyvonat', headsign: 'Székesfehérvár',
      trip_headsign: 'Székesfehérvár', sched: T0 + 600, dep: T0 + 600, delay: 0, realtime: true, platform: '', travel: 54 },
  ];
  let slow = false;
  const card = mavScreen({
    planner: async () => BkkLib.plannerMavRows(planned, T0, 40),
    elvira: () => (slow
      ? new Promise(() => {})
      : Promise.resolve({ rows: [elviraTrain('g', '3536', 'G43', 10, { railKind: 'Sz' })], error: '', detail: '' })),
  });
  await card.poll();
  assert.equal(card.board.rows[0].color.toUpperCase(), '#AACD46');
  slow = true;
  const before = card.shown.length;
  card.poll();
  await new Promise((resolve) => { setTimeout(resolve, 1700); });
  const later = card.shown.slice(before).filter((b) => b.phase === 'board');
  assert.ok(later.length >= 1);
  later.forEach((b) => assert.deepEqual([b.rows[0].label, b.rows[0].color.toUpperCase()], ['G43', '#AACD46']));
});

test('a MÁV board opened again paints a train with the line ELVIRA named before, without waiting for it', async () => {
  BkkLib.rememberTrainLines([{ trainNumber: '4636', label: 'S30' }, { trainNumber: '3399', label: '3399' }]);
  const planned = [
    { trip_id: '1:36103530', date: '20261207', train: '4636 személyvonat', headsign: 'Tárnok',
      trip_headsign: 'Tárnok', sched: T0 + 1200, dep: T0 + 1200, delay: 0, realtime: true, platform: '', travel: 30 },
    { trip_id: '1:36103540', date: '20261207', train: '3399 személyvonat', headsign: 'Pusztaszabolcs',
      trip_headsign: 'Pusztaszabolcs', sched: T0 + 1500, dep: T0 + 1500, delay: 0, realtime: true, platform: '', travel: 40 },
  ];
  const card = mavScreen({
    planner: async () => BkkLib.plannerMavRows(planned, T0, 40),
    elvira: () => new Promise(() => {}),
  });
  card.poll();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const first = card.shown.find((b) => b.phase === 'board');
  assert.ok(first, 'painted before ELVIRA answers');
  assert.deepEqual(first.rows.map((r) => [r.label, r.color.toUpperCase()]), [['S30', '#00AFF0'], ['Sz', '#5C6B7A']]);
});

test('a MÁV board is ELVIRA’s as today when the planner has nothing, and without the planner service', async () => {
  const elvira = { rows: [elviraTrain('x', '746', 'BÉKÉS', 10), elviraTrain('z', '3316', '3316', 15, { railKind: 'Sz' })],
    error: '', detail: '' };
  const card = mavScreen({ planner: async () => null, elvira: async () => elvira });
  await card.poll();
  assert.equal(ids(card.board.rows), 'elvira:x,elvira:z');
  assert.ok(card.board.rows.every((r) => r.source === 'elvira'));
  const old = mavScreen({
    hass: { states: {}, services: { hungarian_transport: { elvira_between: {} } } },
    planner: async () => { throw new Error('must not be asked'); },
    elvira: async () => elvira,
  });
  await old.poll();
  assert.equal(old.count('planner'), 0);
  assert.equal(ids(old.board.rows), 'elvira:x,elvira:z');
});

test('a BKK card never asks the planner: its FUTÁR rows and calls are as without the service', async () => {
  const keep = BkkLib.departureBoard;
  const boards = [];
  BkkLib.departureBoard = async (_key, stopId, horizon) => {
    boards.push([stopId, horizon]);
    return {
      data: {
        entry: { stopId, stopTimes: [{ tripId: 'BKK_T1', departureTime: T0 + 300, stopId }] },
        references: { trips: { BKK_T1: { routeId: 'BKK_0090', tripHeadsign: 'Zugló' } },
          routes: { BKK_0090: { shortName: '9', type: 'BUS', color: '1E90FF', textColor: 'FFFFFF' } }, stops: {} },
      },
    };
  };
  try {
    const run = async (hass) => {
      boards.length = 0;
      const noIndex = async () => { throw new Error('no index here'); };
      const rows = await BkkLib.departures({ volan: noIndex, city: noIndex, mav: noIndex }, 'k', 'BKK_F00940', [], null, {
        mode: 'bkk', originName: 'Báthory utca', minutesAfter: 60, hass, deferGps: true, cache: {},
      });
      return { rows: rows.map((r) => [r.tripId, r.source, r.dep, r.label]), boards: boards.slice() };
    };
    const withPlanner = plannerHass(() => { throw new Error('planner_board asked for a BKK card'); });
    const without = plannerHass(() => ({}), { planner: false });
    const a = await run(withPlanner.hass);
    const b = await run(without.hass);
    assert.equal(withPlanner.calls.length, 0);
    assert.deepEqual(a, b);
    assert.deepEqual(a.rows, [['BKK_T1', 'futar', T0 + 300, '9']]);
  } finally {
    BkkLib.departureBoard = keep;
  }
  /* The board: a BKK card's poll has no planner step. */
  const card = mavScreen({
    mode: 'bkk',
    cfg: { stopId: 'BKK_F00940', stopName: 'Báthory utca', routeIds: [], minutesAfter: 60 },
    planner: async () => { throw new Error('asked'); },
    timetables: async () => [{ tripId: 'BKK_T1', source: 'futar', label: '9', dep: T0 + 300, sched: T0 + 300 }],
  });
  await card.poll();
  assert.equal(card.count('planner'), 0);
  assert.equal(card.count('elvira'), 0);
  assert.equal(ids(card.board.rows), 'BKK_T1');
});
