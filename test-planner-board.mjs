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
  const dep = day.mins + 20;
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

test('the cards’ calls failing in one moment are one strike: only three rounds in a row pause the planner', async () => {
  const keepNow = Date.now;
  const warn = console.warn;
  console.warn = () => {};
  BkkLib._plannerReset();
  let ms = keepNow();
  Date.now = () => ms;
  try {
    let down = true;
    const { hass, calls } = plannerHass(() => {
      if (down) throw new Error('Connection lost');
      return { feed: 'hkir', departures: [] };
    });
    const cards = [1, 2, 3, 4].map((n) => ({ feed: 'hkir', origin: { stops: [`hkir_${n}`] } }));
    const round = () => Promise.all(cards.map((data) => BkkLib.plannerBoard(hass, data)));
    await round();
    assert.equal(calls.length, 4);
    /* The connection is back: every card asks at its next poll. */
    ms += 45000;
    down = false;
    assert.deepEqual(await round(), [[], [], [], []]);
    assert.equal(calls.length, 8);
    /* An answer ends the streak; three failed rounds pause it. */
    down = true;
    for (let i = 0; i < 3; i++) {
      ms += 45000;
      await round();
    }
    assert.equal(calls.length, 20);
    ms += 45000;
    await round();
    assert.equal(calls.length, 20);
    ms += 2 * 60000;
    down = false;
    await round();
    assert.equal(calls.length, 24);
  } finally {
    Date.now = keepNow;
    console.warn = warn;
    BkkLib._plannerReset();
  }
});

test('a Volán or city card keeps the planner’s late departure and delays through a short failure, not through a long one', async (t) => {
  const warn = console.warn;
  console.warn = () => {};
  /* Noon, so no minute of the board is past midnight. */
  const noon = new Date();
  noon.setHours(12, 0, 20, 0);
  t.mock.timers.enable({ apis: ['Date'], now: noon.getTime() });
  const line = (at) => (b) => `${b.label}@${Math.round((b.sched - at) / 60)}+${Math.round((b.dep - b.sched) / 60)}`;
  try {
    for (const mode of ['volan', 'helyi']) {
      for (const failure of ['throw', 'gone', 'planner_unavailable', 'planner_rate_limited', 'planner_off']) {
        const what = `${mode} ${failure}`;
        t.mock.timers.setTime(noon.getTime());
        const day = BkkLib.volanDay(0);
        const at = day.base + day.mins * 60;
        const city = mode === 'helyi' ? 'volan-szekesfehervar' : '';
        const id = (stop) => (city ? `${city}:${stop}` : stop);
        const trip = (label, min, tid) => [0, label, [0, 1], [day.mins + min, day.mins + min + 9], 3, -1, tid];
        const idx = {
          v: 29, feed: 'test', sh: {}, o: city ? [[city, 'Székesfehérvár']] : [],
          s: city
            ? [[id('hkir_1'), 'Székesfehérvár, autóbusz-állomás', '1', 0], [id('hkir_2'), 'Székesfehérvár, Halász utca', '2', 0]]
            : [['hkir_1', 'Székesfehérvár, autóbusz-állomás', 1], ['hkir_2', 'Székesfehérvár, Halász utca', 2]],
          g: [4718854, 1840948, 4718700, 1841500],
          c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
          t: [trip('31', -4, 'hkir_a'), trip('44', 12, 'hkir_b'), trip('44', 15, 'hkir_c')],
        };
        const told = (tid, route, min, delay) => ({ trip_id: `hkir:${tid}`, date: day.ymd, route, route_type: 3, headsign: 'Halász utca',
          sched: at + min * 60, dep: at + (min + delay) * 60, delay: delay * 60, realtime: true, platform: '', travel: 9 });
        /* The 31 left the timetable's list four minutes ago and is still to
           come; the 45 is the planner's alone. */
        let list = [told('hkir_a', '31', -4, 12), told('hkir_b', '44', 12, 5), told('hkir_c', '44', 15, 0), told('hkir_d', '45', 20, 2)];
        const all = '31@-4+12 44@15+0 44@12+5 45@20+2';
        const plain = '44@12+0 44@15+0';
        let fail = '';
        const { hass } = plannerHass(() => {
          if (fail === 'throw') throw new Error('Connection lost');
          return { feed: city || 'hkir', departures: fail ? [] : list, error: fail };
        });
        const services = hass.services;
        await withIndex(idx, async () => {
          const ix = BkkLib.indexResolver({ cityIndex: 'https://own.invalid/szfv-city.json.gz', volanIndex: 'https://own.invalid/volan.json.gz' });
          const cfg = { stopId: id('hkir_1'), stopName: 'Székesfehérvár, autóbusz-állomás', destStopId: id('hkir_2'),
            destKey: 'halász utca', destName: 'Székesfehérvár, Halász utca', routeIds: [], minutesAfter: 60, [mode]: true, city };
          const ctx = BkkLib.cardContext({ cfg: () => cfg, hass: () => hass, apiKey: () => '', tripCache: () => ({}), indexes: () => ix });
          const src = Object.assign({}, BkkLib.boardSources(ctx), { transitous: async () => [], coachGps: async (_h, rows) => rows });
          const board = { rows: [], banner: '', loading: true, filled: false };
          const state = { viaFutarUntil: 0 };
          let shown = [];
          const poll = async () => {
            shown = [];
            await BkkLib.nextBoard({ ctx, mode, state, board: () => board, current: () => true, sources: src, show: (b) => {
              Object.assign(board, { rows: b.rows, banner: b.banner, loading: b.loading, filled: b.filled });
              shown.push(b.rows.map(line(at)).join(' '));
            } });
            assert.ok(!board.banner, what);
            return shown[shown.length - 1];
          };
          assert.equal(await poll(), all, what);
          fail = failure === 'gone' ? '' : failure;
          if (failure === 'gone') hass.services = { hungarian_transport: {} };
          if (failure === 'planner_off') {
            /* Not a failure: the owner's board is the timetable. */
            t.mock.timers.setTime(noon.getTime() + 45000);
            assert.equal(await poll(), plain, what);
            return;
          }
          /* Three failed polls and the pause after them. */
          for (let sec = 45; sec < 300; sec += 45) {
            t.mock.timers.setTime(noon.getTime() + sec * 1000);
            await poll();
            assert.deepEqual([...new Set(shown)], [all], `${what} after ${sec} s`);
          }
          t.mock.timers.setTime(noon.getTime() + 315000);
          assert.equal(await poll(), plain, what);
          /* Its next answer is the board again, what it lacks is gone. */
          fail = '';
          hass.services = services;
          BkkLib._plannerReset();
          t.mock.timers.setTime(noon.getTime() + 360000);
          assert.equal(await poll(), all, what);
          list = list.slice(1);
          t.mock.timers.setTime(noon.getTime() + 405000);
          assert.equal(await poll(), all.split(' ').slice(1).join(' '), what);
        });
      }
    }
  } finally {
    console.warn = warn;
  }
});

test('a timetable row the planner’s last answer left out does not come back while the planner fails', async (t) => {
  const noon = new Date();
  noon.setHours(12, 0, 20, 0);
  t.mock.timers.enable({ apis: ['Date'], now: noon.getTime() });
  for (const mode of ['volan', 'helyi']) {
    BkkLib._plannerReset();
    t.mock.timers.setTime(noon.getTime());
    const day = BkkLib.volanDay(0);
    const at = day.base + day.mins * 60;
    const city = mode === 'helyi' ? 'volan-szekesfehervar' : '';
    const id = (stop) => (city ? `${city}:${stop}` : stop);
    const names = ['Székesfehérvár, autóbusz-állomás', 'Székesfehérvár, Halász utca'];
    const trip = (label, min, tid) => [0, label, [0, 1], [day.mins + min, day.mins + min + 9], 3, -1, tid];
    /* The planner's timetable is newer than the index: the 44s have other
       ids and leave two or three minutes off, the 48 does not run. The 46
       comes into the card's hour only while the planner fails. */
    const idx = {
      v: 29, feed: 'test', sh: {}, o: city ? [[city, 'Székesfehérvár']] : [],
      s: names.map((name, i) => (city ? [id(`hkir_${i + 1}`), name, String(i + 1), 0] : [`hkir_${i + 1}`, name, i + 1])),
      g: [4718854, 1840948, 4718700, 1841500],
      c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
      t: [trip('44', 12, 'hkir_a'), trip('47', 25, 'hkir_b'), trip('48', 30, 'hkir_c'), trip('44', 43, 'hkir_d'), trip('46', 62, 'hkir_e')],
    };
    const told = (tid, route, min) => ({ trip_id: `hkir:${tid}`, date: day.ymd, route, route_type: 3, headsign: 'Halász utca',
      sched: at + min * 60, dep: at + min * 60, delay: 0, realtime: true, platform: '', travel: 9 });
    const known = '44@14 47@25 44@40';
    let fail = '';
    const { hass } = plannerHass(() => ({ feed: city || 'hkir', error: fail,
      departures: fail ? [] : [told('hkir_a2', '44', 14), told('hkir_b', '47', 25), told('hkir_d2', '44', 40)] }));
    await withIndex(idx, async () => {
      const ix = BkkLib.indexResolver({ cityIndex: 'https://own.invalid/szfv-city.json.gz', volanIndex: 'https://own.invalid/volan.json.gz' });
      const cfg = { stopId: id('hkir_1'), stopName: names[0], destStopId: id('hkir_2'), destKey: 'halász utca', destName: names[1],
        routeIds: [], minutesAfter: 60, [mode]: true, city };
      const ctx = BkkLib.cardContext({ cfg: () => cfg, hass: () => hass, apiKey: () => '', tripCache: () => ({}), indexes: () => ix });
      const src = Object.assign({}, BkkLib.boardSources(ctx), { transitous: async () => [], coachGps: async (_h, rows) => rows });
      const board = { rows: [], banner: '', loading: true, filled: false };
      const state = { viaFutarUntil: 0 };
      const poll = async (sec) => {
        t.mock.timers.setTime(noon.getTime() + sec * 1000);
        const shown = [];
        await BkkLib.nextBoard({ ctx, mode, state, board: () => board, current: () => true, sources: src, show: (b) => {
          Object.assign(board, { rows: b.rows, banner: b.banner, loading: b.loading, filled: b.filled });
          shown.push(b.rows.map((r) => `${r.label}@${Math.round((r.sched - at) / 60)}`).join(' '));
        } });
        return shown;
      };
      assert.equal((await poll(0)).pop(), known, mode);
      fail = 'planner_unavailable';
      /* On no paint of the failed polls either. */
      for (const sec of [45, 90]) assert.deepEqual([...new Set(await poll(sec))], [known], `${mode} after ${sec} s`);
      for (const sec of [135, 180, 225, 270]) assert.equal((await poll(sec)).pop(), `${known} 46@62`, `${mode} after ${sec} s`);
      assert.equal((await poll(315)).pop(), '44@12 47@25 48@30 44@43 46@62', mode);
    });
  }
});

test('a planner trip the timetable lacks does not take the row of another trip of the answer', () => {
  const day = BkkLib.volanDay(0);
  const base = day.base + 600 * 60;
  const row = { tripId: 'gtfs:44:1', source: 'gtfs', label: '44', sched: base, dep: base, delay: 0,
    rt: { trip: 'hkir_b', date: day.ymd } };
  const told = (tid, sched) => ({ trip_id: `hkir:${tid}`, date: day.ymd, route: '44', route_type: 3, headsign: 'X', sched, dep: sched, delay: 0 });
  const rows = BkkLib.mergePlannerGtfs([told('hkir_extra', base - 30), told('hkir_b', base)], [row], () => ({}), null, 20, base - 600);
  assert.deepEqual(rows.map((r) => [r.tripId, r.sched - base]), [[`mavplusz:hkir:hkir_extra:${day.ymd}`, -30], ['gtfs:44:1', 0]]);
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

test('a planner coach at a time the timetable lacks takes the trip nearest to it by Budapest’s clock', () => {
  const day = BkkLib.volanDay(0);
  const names = ['Eger', 'Gyöngyös', 'Hatvan', 'Kerülő falu'];
  const vidx = {
    stops: names.map((name, i) => ({
      i, id: `hkir_${i + 1}`, name, op: 0, key: BkkLib.norm(name), fold: BkkLib.fold(name), lat: 47 + i / 10, lon: 19,
    })),
    ops: [], byNum: new Map(), byKey: new Map(),
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    /* 7:10 by a detour, 8:00 straight: at 8:05 the timetable's minutes read
       as UTC gave the 7:10's map (winter; two hours off in summer). */
    t: [[0, '1010', [1, 3, 2], [430, 460, 490], 3, -1, 'A'], [0, '1010', [1, 2], [480, 520], 3, -1, 'B'],
      [0, '1010', [1, 3, 2], [365, 390, 420], 3, -1, 'C']],
  };
  const row = { source: 'mavplusz', tripId: 'mavplusz:x', label: '1010', sched: day.base + 485 * 60 };
  BkkLib.plannerRowsGeo(vidx, [row], { id: 'hkir_2', name: 'Gyöngyös' }, { key: BkkLib.norm('Hatvan'), name: 'Hatvan' });
  assert.equal(row.gtfs.stops.length, 2);
});

/* An index of named stops ([id, name, lat, lon]) and trips ([line, stop
   numbers, first departure in minutes from now, trip id], five minutes a
   hop), of a city operator, or the Volán one without. */
function smallIndex(stops, trips, op) {
  const day = BkkLib.volanDay(0);
  const at = day.mins;
  const deg = (v) => Math.round(v * 1e5);
  return {
    day,
    ts: (min) => day.base + (at + min) * 60,
    idx: {
      v: 29, feed: 'test', sh: {}, o: op ? [[op, op]] : [],
      s: stops.map(([id, name]) => [id, name, BkkLib.stopNum(id)].concat(op ? [0] : [])),
      g: stops.flatMap(([, , lat, lon]) => [deg(lat), deg(lon)]),
      c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
      t: trips.map(([line, ps, min, trip]) => [0, line, ps, ps.map((_p, k) => at + min + 5 * k), 3, -1, trip]),
    },
  };
}
const readIndex = (idx) => withIndex(idx, (ix) => ix.city());
const picked = (st) => ({ key: st.key, name: st.name, id: st.id, lat: st.lat, lon: st.lon });

const CSORNA = [
  ['hkir_100001', 'Győr, autóbusz-állomás', 47.6833, 17.6351],
  ['hkir_100002', 'Csorna, kórház', 47.6105, 17.2502],
  ['hkir_100003', 'Csorna, vasútállomás', 47.6186, 17.2468],
  ['hkir_100004', 'Budapest, Csorna utca', 47.5301, 19.0702],
];

test('a Volán card’s station picked as a stop is that stop, on the timetable and in the planner request; a town by name stays a town', async () => {
  const idx = await readIndex(smallIndex(CSORNA, [
    ['5905', [0, 1], 20, 'hkir_a'],
    ['5906', [0, 1, 2], 30, 'hkir_b'],
    ['1050', [0, 3], 40, 'hkir_c'],
  ]).idx);
  const board = (dest) => BkkLib.gtfsDepartures(idx, 'hkir_100001', dest, 'Győr, autóbusz-állomás', null,
    '#F9AB13', '#000000', 'coach', 'COACH', 120).map((r) => [r.label, r.travel]);
  const asked = (dest) => BkkLib.plannerGtfsRequest(idx, 'hkir_100001', '', null, dest, 60).dest.stops;
  const station = picked(idx.stops[2]);
  assert.deepEqual(board(station), [['5906', 10]]);
  assert.deepEqual(asked(station), ['hkir_100003']);
  /* The same stop's id as Transitous, a town network's feed and an older
     card write it; a card without coordinates too. */
  ['hu-volan-helykozi_hkir:hkir_100003_1', 'volan-csorna:hkir_100003_2', 'volan_100003'].forEach((id) => {
    assert.deepEqual(board({ key: station.key, name: station.name, id }), [['5906', 10]], id);
  });
  /* The town by its name, with no id, with one that is no stop of the
     index, or with the station's (one row of the search). */
  [undefined, 'BKK_005501234', 'hkir_100003'].forEach((id) => {
    const dest = { key: 'csorna', name: 'Csorna', id };
    assert.deepEqual(board(dest), [['5905', 5], ['5906', 5], ['1050', 5]]);
    assert.deepEqual(asked(dest), ['hkir_100002', 'hkir_100003', 'hkir_100004']);
  });
});

test('a station saved by its full name, without a stop id, is that stop too', async () => {
  const idx = await readIndex(smallIndex(CSORNA, [['5905', [0, 1], 20, 'hkir_a'], ['5906', [0, 1, 2], 30, 'hkir_b']]).idx);
  const board = (dest) => BkkLib.gtfsDepartures(idx, 'hkir_100001', dest, 'Győr, autóbusz-állomás', null,
    '#F9AB13', '#000000', 'coach', 'COACH', 120).map((r) => [r.label, r.travel]);
  const asked = (dest) => BkkLib.plannerGtfsRequest(idx, 'hkir_100001', '', null, dest, 60).dest.stops;
  /* The key alone has lost the word; an id of another feed says nothing. */
  [{ key: 'csorna', name: 'Csorna, vasútállomás' }, { key: 'csorna, vasútállomás' },
    { key: 'csorna', name: 'Csorna, vasútállomás', id: 'BKK_005501234', lat: 47.6186, lon: 17.2468 }].forEach((dest) => {
    assert.deepEqual(board(dest), [['5906', 10]], JSON.stringify(dest));
    assert.deepEqual(asked(dest), ['hkir_100003']);
  });
  /* A station the index has no stop of stays with its town. */
  const gone = await readIndex(smallIndex(CSORNA.slice(0, 2), [['5905', [0, 1], 20, 'hkir_a']]).idx);
  assert.deepEqual(BkkLib.gtfsDepartures(gone, 'hkir_100001', { key: 'csorna', name: 'Csorna, vasútállomás' }, '', null,
    '', '', 'coach', 'COACH', 120).map((r) => r.label), ['5905']);
});

test('a Volán card keeps its timetable when none of the planner’s rows is a ride to its destination', async () => {
  /* Saved by name only, both cross streets are asked for; a planner's trip
     the timetable lacks, of a line that calls at the other one, is no ride. */
  const { idx: raw, day, ts } = smallIndex([
    ['hkir_400001', 'Orosháza, autóbusz-állomás', 46.5600, 20.6600],
    ['hkir_400002', 'Békéscsaba, Rózsa utca (Veres Péter utca)', 46.6800, 21.1000],
    ['hkir_400003', 'Békéscsaba, Rózsa utca (Kolozsvári utca)', 46.6876, 21.1000],
  ], [['4401', [0, 1], 30, 'hkir_a'], ['4402', [0, 2], 10, 'hkir_b']]);
  const volan = await readIndex(raw);
  const { hass, calls } = plannerHass(() => ({
    feed: 'volan',
    departures: [{ trip_id: 'hkir:hkir_z', date: day.ymd, route: '4402', route_type: 3, headsign: 'Békéscsaba', sched: ts(60), dep: ts(60), travel: 5 }],
  }));
  const { key, name } = volan.stops[1];
  const rows = await BkkLib.departures({ volan: async () => volan, city: async () => null, mav: async () => null }, '', 'hkir_400001', [], { key, name },
    { mode: 'volan', originName: 'Orosháza, autóbusz-állomás', minutesAfter: 90, hass, deferGps: true });
  assert.deepEqual(calls[0].service_data.dest.stops, ['hkir_400002', 'hkir_400003']);
  assert.deepEqual(rows.map((r) => [r.label, r.source, r.sched]), [['4402', 'gtfs', ts(10)], ['4401', 'gtfs', ts(30)]]);
});

test('a city card asks the planner for the picked stop, not for every stop of its village', async () => {
  const { idx: raw, day, ts } = smallIndex([
    ['kaposvar:1', 'Kaposfüredi utca 244.', 46.3950, 17.7800],
    ['kaposvar:2', 'Kaposfüred, központ', 46.4110, 17.7800],
    ['kaposvar:3', 'Kaposfüred, vasútállomás', 46.4110, 17.7990],
  ], [['23', [0, 1], 10, 'k1'], ['70', [0, 1, 2], 20, 'k2']], 'kaposvar');
  await withIndex(raw, async (ix) => {
    const { hass, calls } = plannerHass(() => ({
      feed: 'kaposvar',
      departures: [
        { trip_id: 'kaposvar:k2', date: day.ymd, route: '70', route_type: 3, headsign: 'Kaposfüred', sched: ts(20), dep: ts(20), travel: 10 },
        /* A trip the index lacks, of a line that never gets to the station. */
        { trip_id: 'kaposvar:k9', date: day.ymd, route: '23', route_type: 3, headsign: 'Kaposfüred', sched: ts(40), dep: ts(40), travel: 5 },
      ],
    }));
    const dest = picked((await ix.city()).stops[2]);
    const rows = await BkkLib.departures(ix, '', 'kaposvar:1', [], dest, {
      mode: 'helyi', city: 'kaposvar', originName: 'Kaposfüredi utca 244.', minutesAfter: 90, hass, deferGps: true,
    });
    assert.deepEqual(calls[0].service_data.dest.stops, ['kaposvar:3']);
    assert.deepEqual(rows.map((r) => [r.label, r.source]), [['70', 'mavplusz']]);
  });
});

test('a card of a city the index lacks takes the planner’s rows of its own stop ids, and none of another town’s', async () => {
  const { idx: raw, day, ts } = smallIndex([
    ['pecs:38401', 'Autóbusz-állomás', 46.0600, 18.2300],
    ['pecs:2', 'Kórház', 46.0400, 18.2100],
  ], [['3', [0, 1], 10, 'p1']], 'pecs');
  await withIndex(raw, async (ix) => {
    let departures = [
      { trip_id: 'kaposvar:2506631', date: day.ymd, route: '31', route_type: 3, headsign: 'Egyenesi út, forduló',
        sched: ts(20), dep: ts(22), delay: 120, realtime: true, stop: 'kaposvar:720886', at_origin: true, travel: 9 },
    ];
    const { hass, calls } = plannerHass(() => ({ feed: 'kaposvar', departures }));
    const board = (dest) => BkkLib.departures(Object.assign({}, ix, { volan: async () => null }), '', 'kaposvar:720886', [], dest, {
      mode: 'helyi', city: 'kaposvar', originName: 'Autóbusz-állomás', minutesAfter: 90, hass, deferGps: true,
    });
    const rows = await board(null);
    assert.deepEqual(calls[0].service_data, {
      feed: 'kaposvar', origin: { stops: ['kaposvar:720886'], name: 'Autóbusz-állomás' },
      minutes_after: 90, limit: maxDepartureRows(90),
    });
    assert.deepEqual(rows.map((r) => [r.label, r.source, r.dep, r.head]), [['31', 'mavplusz', ts(22), 'Egyenesi út, forduló']]);
    await board({ key: 'kórház', name: 'Kórház', id: 'kaposvar:632229' });
    assert.deepEqual(calls[1].service_data.dest, { stops: ['kaposvar:632229'], name: 'Kórház' });
    /* A destination without an id of the city's cannot be asked for by its
       name, and a planner with nothing leaves the board empty. */
    assert.deepEqual(await board({ key: 'kórház', name: 'Kórház' }), []);
    assert.equal(calls.length, 2);
    departures = [];
    BkkLib._plannerReset();
    assert.deepEqual(await board(null), []);
  });
});

test('a picked stop is not its namesake at another cross street, but is its pole at the same spot', async () => {
  const op = 'volan-bekescsaba';
  const idx = await readIndex(smallIndex([
    [op + ':hkir_200001', 'Békéscsaba, autóbusz-állomás', 46.6720, 21.0880],
    [op + ':hkir_200002', 'Békéscsaba, Rózsa utca (Veres Péter utca)', 46.6800, 21.1000],
    [op + ':hkir_200003', 'Békéscsaba, Rózsa utca (Kolozsvári utca)', 46.6876, 21.1000],
    [op + ':hkir_200004', 'Békéscsaba, Rózsa utca', 46.6804, 21.1000],
  ], [['74A', [0, 2], 10, 'b1'], ['7', [0, 1], 20, 'b2'], ['8', [0, 3], 30, 'b3']], op).idx);
  const board = (dest) => BkkLib.gtfsDepartures(idx, op + ':hkir_200001', dest, '', 0, '', '', 'bus', 'BUS', 120).map((r) => r.label);
  const asked = (dest) => BkkLib._plannerDestStops(idx, dest, 0);
  const veres = picked(idx.stops[1]);
  assert.deepEqual(board(veres), ['7', '8']);
  assert.deepEqual(asked(veres), [1, 3]);
  assert.deepEqual(board(picked(idx.stops[2])), ['74A']);
  /* Saved by its name only, the bracket does not tell. */
  const named = { key: veres.key, name: veres.name };
  assert.deepEqual(board(named), ['74A', '7', '8']);
  assert.deepEqual(asked(named), [1, 2, 3]);
});

test('the destination’s stops are found again in an index loaded again from the same URL', async () => {
  const stops = [['pecs:10001', 'Alfa sor', 46.07, 18.21], ['pecs:10002', 'Béta sor', 46.08, 18.22]];
  const before = await readIndex(smallIndex(stops, [], 'pecs').idx);
  const after = await readIndex(smallIndex([['pecs:10003', 'Alma köz', 46.06, 18.2]].concat(stops), [], 'pecs').idx);
  assert.equal(before.url, after.url);
  const asked = (idx) => BkkLib.plannerGtfsRequest(idx, 'pecs:10001', '', 0, { key: 'béta sor', name: 'Béta sor' }, 60).dest.stops;
  assert.deepEqual(asked(before), ['pecs:10002']);
  assert.deepEqual(asked(after), ['pecs:10002']);
  assert.deepEqual(asked(before), ['pecs:10002']);
});

/* A small index's times before today are yesterday's (just after midnight). */
function wrapped(idx) {
  idx.t.forEach((t) => {
    const start = t[3][0];
    t[3] = t[3].map((min) => min - start + ((start + 1440) % 1440));
  });
  return idx;
}

/* Kecskemét's 480 is a Volán coach's number around Budapest too. */
test('a city’s own bus is no Volán coach of the same number; coaches elsewhere go, and the timetable stays when none is left', async () => {
  const city = smallIndex([
    ['kecskemet:1', 'Széchenyi tér', 46.9070, 19.6920], ['kecskemet:2', 'Miklovicsfalu', 46.8900, 19.6500],
  ], [['480', [0, 1], 10, 'c1'], ['480', [0, 1], -5, 'c0']], 'kecskemet');
  wrapped(city.idx);
  let overdue = null;
  const volan = await readIndex(smallIndex([
    ['hkir_300001', 'Göd, Duna út', 47.6900, 19.1300], ['hkir_300002', 'Budapest, Újpest-Városkapu', 47.5580, 19.0800],
  ], [['480', [0, 1], 10, 'hkir_v1']]).idx);
  const run = (trip) => withIndex(city.idx, async (ix) => {
    const { hass } = plannerHass(() => ({
      feed: 'kecskemet',
      departures: [{ trip_id: trip, date: city.day.ymd, route: '480', route_type: 3, headsign: 'Miklovicsfalu',
        sched: city.ts(13), dep: city.ts(13), travel: 5 }],
    }));
    hass.services.hungarian_transport.realtime = {};
    overdue = [];
    const dest = picked((await ix.city()).stops[1]);
    return BkkLib.departures(Object.assign({}, ix, { city: ix.city, volan: async () => volan }), '', 'kecskemet:1', [], dest, {
      mode: 'helyi', city: 'kecskemet', originName: 'Széchenyi tér', minutesAfter: 90, hass, deferGps: true,
      onOverdue: (list) => { overdue = list; },
    });
  });
  /* The planner's board lists the late ones itself; the timetable's does
     not, so its passed departures are asked about. */
  const own = await run('kecskemet:new-1');
  assert.deepEqual(own.map((r) => [r.label, r.source, r.sched]), [['480', 'mavplusz', city.ts(13)]]);
  assert.deepEqual(overdue, []);
  const coach = await run('hkir:hkir_v9');
  assert.deepEqual(coach.map((r) => [r.label, r.source, r.sched]), [['480', 'gtfs', city.ts(10)]]);
  assert.deepEqual(overdue.map((r) => [r.label, r.sched]), [['480', city.ts(-5)]]);
});

test('a card’s chosen line is asked about however many others have just left', async () => {
  const stops = CSORNA.slice(0, 2);
  const others = Array.from({ length: 45 }, (_x, i) => ['1' + (100 + i), [0, 1], -4, 'hkir_x' + i]);
  const small = smallIndex(stops, others.concat([['5905', [0, 1], -20, 'hkir_a']]));
  const volan = await readIndex(wrapped(small.idx));
  const asked = async (routes) => {
    let overdue = [];
    const { hass } = plannerHass(() => null, { planner: false });
    hass.services.hungarian_transport.realtime = {};
    await BkkLib.departures({ volan: async () => volan, city: async () => { throw new Error('no city index'); }, mav: async () => null },
      '', 'hkir_100001', routes, picked(volan.stops[1]), {
        mode: 'all', originName: stops[0][1], minutesAfter: 60, hass, deferGps: true, onOverdue: (list) => { overdue = list; },
      });
    return overdue.map((r) => r.label);
  };
  assert.deepEqual(await asked(['gtfs:5905']), ['5905']);
  /* Without a choice the latest ones, no more than one request takes. */
  const all = await asked([]);
  assert.equal(all.length, 40);
  assert.ok(!all.includes('5905'));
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

test('a train ELVIRA says does not run is cancelled, whatever mavplusz.hu says, on both MÁV boards', async () => {
  const painted = (row) => BkkLib.asRow(Object.assign({}, row), '', 'hu').canceled;
  const answer = (canceled) => ({ rows: [elviraTrain('x', '746', 'BÉKÉS', 10, { canceled }),
    elviraTrain('y', '3316', 'S50', 15, { canceled: false })], error: '', detail: '' });
  /* mavplusz.hu lists the train as running, and so says its realtime
     answer (Kelenföld, 3522 on 2026-12-27). */
  const realtime = async (_h, rows) => {
    rows.forEach((row) => BkkLib.applyRealtimeRow(row, { canceled: false, delay: 0 }, T0));
    return true;
  };
  for (const planner of [async () => BkkLib.plannerMavRows(PLANNED, T0, 40), async () => null]) {
    let elvira = async () => answer(true);
    const card = mavScreen({ planner, elvira: () => elvira(), realtime });
    await card.poll();
    assert.ok(card.count('realtime') > 0);
    assert.deepEqual(card.board.rows.map(painted), [true, false]);
    /* The next poll's rows have it from their first paint, and keep it
       when ELVIRA does not answer. */
    const before = card.shown.length;
    elvira = async () => ({ rows: [], error: 'elvira_unavailable', detail: 'down' });
    await card.poll();
    card.shown.slice(before).forEach((b) => assert.deepEqual(b.rows.map(painted), [true, false], b.phase));
    /* Withdrawn by ELVIRA: running again. */
    elvira = async () => answer(false);
    await card.poll();
    assert.deepEqual(card.board.rows.map(painted), [false, false]);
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

test('a planner train with its line is painted in the line’s colour at once, and ELVIRA does not rename it', async () => {
  const train = (id, n, route, min) => ({ trip_id: `1:3610999${id}`, date: '20261206', train: `${n} személyvonat`, route,
    headsign: 'Székesfehérvár', trip_headsign: 'Székesfehérvár', sched: T0 + min * 60, dep: T0 + min * 60, delay: 0,
    realtime: true, platform: '', travel: 54 });
  /* A kind for a route (Sz) names no line. */
  const planned = [train(1, '9536', 'G43', 10), train(2, '9399', 'Sz', 15)];
  const painted = (rows) => rows.map((r) => [r.label, r.color.toUpperCase()]);
  const want = [['G43', '#AACD46'], ['Sz', '#5C6B7A']];
  let elvira = () => new Promise(() => {});
  const card = mavScreen({ planner: async () => BkkLib.plannerMavRows(planned, T0, 40), elvira: () => elvira() });
  card.poll();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const first = card.shown.find((b) => b.phase === 'board');
  assert.ok(first, 'painted before ELVIRA answers');
  assert.deepEqual(painted(first.rows), want);
  elvira = async () => ({ rows: [elviraTrain('g', '9536', 'G43 gyorsított', 10, { railKind: 'Sz', booking: true })],
    error: '', detail: '' });
  await card.poll();
  assert.deepEqual(painted(card.board.rows), want);
  assert.equal(card.board.rows[0].booking, true);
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

test('a train a partial ELVIRA answer says does not run is cancelled on the planner’s board, the others are left as they are', async () => {
  const elvira = { rows: [
    elviraTrain('a', '746', 'BÉKÉS', 10, { canceled: true }), elviraTrain('b', '3316', 'S50', 15, { platform: '9', canceled: false }),
  ], error: 'elvira_partial', detail: '1 of 2 boards failed' };
  const card = mavScreen({ planner: async () => BkkLib.plannerMavRows(PLANNED, T0, 40), elvira: async () => elvira });
  await card.poll();
  assert.deepEqual(card.board.rows.map((r) => [r.trainNumber, r.platform, !!r.canceled]), [
    ['746', '3', true], ['3316', '', false],
  ]);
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

test('a walk to the stop asks for more rows, up to what the service gives', () => {
  assert.equal(maxDepartureRows(30), 12);
  assert.equal(maxDepartureRows(30, 20), 52);
  assert.equal(maxDepartureRows(480, 60), 80);
  assert.equal(BkkLib.plannerMavRequest('005503269', '', 30, null, 20).limit, 52);
  assert.equal(BkkLib.plannerBareRequest({ city: 'pecs', stopId: 'pecs:1', minutesAfter: 30, walkMinutes: 20 }).limit, 52);
});

test('a MÁV card’s scheduled trains come from planner_board with timetable, by code or by name', async () => {
  const row = {
    trip_id: '1:T849', date: '20261230', route: 'IC', route_type: 2, train: '849 TÓPART', headsign: 'Budapest-Déli',
    trip_headsign: 'Budapest-Déli', stop: '1:005503269_1', platform: '', sched: T0 + 1200, dep: T0 + 1200, delay: 0,
    realtime: false, arrival: T0 + 3300, travel: 35, at_origin: true, color: '', text_color: '',
  };
  const { hass, calls } = plannerHass(() => ({ feed: 'mav', departures: [row], timetable: true }));
  const rows = await BkkLib.mavTimetableBoard(hass, 'BKK_005503269', 'BKK_005501024', 120,
    { originName: 'Székesfehérvár', destName: 'Budapest-Kelenföld' }, T0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trainNumber, '849');
  assert.equal(rows[0].dep, T0 + 1200);
  assert.deepEqual(calls[0].service_data, {
    feed: 'mav', origin: { code: '005503269', name: 'Székesfehérvár' }, dest: { code: '005501024', name: 'Budapest-Kelenföld' },
    minutes_after: 120, limit: maxDepartureRows(120), timetable: true,
  });
  /* A stop without a station code goes by its name; one with neither is not asked. */
  await BkkLib.mavTimetableBoard(hass, 'BKK_F01', '', 120, { originName: 'Sehonnai' }, T0);
  assert.deepEqual(calls[1].service_data.origin, { name: 'Sehonnai' });
  assert.equal('dest' in calls[1].service_data, false);
  assert.equal(await BkkLib.mavTimetableBoard(hass, 'BKK_F01', '', 120, {}, T0), null);
  assert.equal(calls.length, 2);
  /* An error, or an integration without planner_board: null. */
  const none = plannerHass(() => ({ feed: 'mav', departures: [], error: 'planner_unavailable' }));
  assert.equal(await BkkLib.mavTimetableBoard(none.hass, 'BKK_005503269', '', 120, {}, T0), null);
  const old = plannerHass(() => null, { planner: false });
  assert.equal(await BkkLib.mavTimetableBoard(old.hass, 'BKK_005503269', '', 120, {}, T0), null);
});

test('a BKK card’s scheduled departures come from planner_board with timetable', async () => {
  const row = {
    trip_id: 'gtfs:bkk:3040:20261230:994:F02477:Újbuda-központ M', route: '4', route_id: 'BKK_3040', route_type: 0,
    color: 'FFD800', text_color: '000000', headsign: 'Újbuda-központ M', stop: 'BKK_F02477', platform: '',
    sched: T0 + 600, dep: T0 + 600, delay: 0, realtime: false, arrival: T0 + 1260, travel: 11,
  };
  const { hass, calls } = plannerHass(() => ({ feed: 'bkk', departures: [row, { ...row, dep: T0 - 600 }], timetable: true }));
  const rows = await BkkLib.bkkTimetableBoard(hass, 'BKK_CSF02477', { id: '', name: 'Oktogon M', key: 'oktogon m' },
    ['BKK_3040'], 60, 'Széll Kálmán tér M', T0);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].label, rows[0].vehicle, rows[0].color, rows[0].text, rows[0].travel, rows[0].source],
    ['4', 'tram', '#FFD800', '#000000', 11, 'gtfs']);
  assert.deepEqual(calls[0].service_data, {
    feed: 'bkk', origin: { stops: ['BKK_CSF02477'], name: 'Széll Kálmán tér M' }, dest: { name: 'Oktogon M' },
    minutes_after: 60, limit: maxDepartureRows(60), timetable: true,
  });
  /* The card's routes are its filter only without a destination. */
  await BkkLib.bkkTimetableBoard(hass, 'BKK_CSF02477', { id: '', name: '', key: '' }, ['BKK_3040'], 60, '', T0);
  assert.deepEqual([calls[1].service_data.routes, calls[1].service_data.dest], [['BKK_3040'], undefined]);
  const none = plannerHass(() => ({ feed: 'bkk', departures: [], error: 'planner_unavailable' }));
  assert.equal(await BkkLib.bkkTimetableBoard(none.hass, 'BKK_F1', null, [], 60, '', T0), null);
});

test('a MÁV card tells a planner that answered without a train from one that did not answer', async () => {
  /* A window of its own each: an answer is cached by its request. */
  let minutes = 60;
  for (const [answer, want] of [
    [{ feed: 'mav', departures: [] }, []],
    [{ feed: 'mav', departures: [], error: 'planner_rate_limited' }, []],
    [{ feed: 'mav', departures: [], error: 'planner_unavailable' }, null],
    [{ feed: 'mav', departures: [], error: 'planner_off' }, null],
  ]) {
    const { hass } = plannerHass(() => answer);
    const rows = await BkkLib.plannerMavBoard(null, hass, 'BKK_005510017', 'BKK_005513748', minutes, {}, T0);
    minutes += 60;
    assert.deepEqual(rows, want, JSON.stringify(answer));
  }
  BkkLib._plannerSkip.delete('mav');
});
