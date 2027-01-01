/* The departure board (src/lib/board.js), straight from src/: one poll on
   fake sources and a clock that stands still, no card, DOM or Home
   Assistant. The board on screen is a plain object the snapshots land on. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
import './src/lib/dashboard-key.js';
import { elviraSource } from './src/lib/board.js';
import { migrateRetiredCity, normalizeCardConfig } from './src/config.js';
import { RETIRED_CITIES } from './src/retired-cities.js';
import { operatorTheme } from './src/themes.js';
import { gzipSync } from 'node:zlib';

/* Row helpers compare departures with the real clock (still due?), so the
   fake one stands still at the moment the file started. */
const T0 = Math.floor(Date.now() / 1000);
const ELVIRA_HASS = { states: {}, services: { hungarian_transport: { elvira_between: {} } } };
const NO_SERVICES = { states: {}, services: {} };
/* An index resolver with no index: the ELVIRA source only hands it on. */
const noIndex = async () => { throw new Error('no index here'); };
const NO_INDEXES = { volan: noIndex, city: noIndex, mav: noIndex };
const KELENFOLD = {
  stopId: 'BKK_005501024', stopName: 'Budapest-Kelenföld',
  destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269', routeIds: [],
};
const rail = (extra) => Object.assign({
  vehicle: 'rail', rawType: 'RAIL', color: '#4477aa', text: '#ffffff', platform: '', delay: 0, travel: null,
}, extra);
const ic = (id, n, label, depMin, extra) => rail(Object.assign({
  tripId: `elvira:${id}`, label, trainNumber: n, dep: T0 + depMin * 60, sched: T0 + depMin * 60, travel: 39, destHit: true,
}, extra));
const bus = (id, depMin, extra) => Object.assign({
  tripId: id, label: '7', head: 'Zugló', vehicle: 'bus', rawType: 'BUS', dep: T0 + depMin * 60, sched: T0 + depMin * 60, travel: null,
}, extra);
const ids = (rows) => (rows || []).map((r) => r.tripId).join(',');
const errKey = (banner) => (banner && banner.i18nKey) || '';

/* Fake sources with a call log; over replaces any of them. */
function sources(over) {
  const calls = [];
  const clock = { ms: T0 * 1000 };
  const base = {
    now: () => clock.ms,
    timetables: async () => [],
    elvira: async () => ({ rows: [], error: '', detail: '' }),
    transitous: async (rows) => rows,
    planner: async () => null,
    mavTimetable: async () => null,
    bkkTimetable: async () => null,
    coachGps: async (_hass, rows) => rows,
    realtime: async () => null,
    rideTime: async () => null,
    sensors: () => {},
  };
  const src = {};
  Object.keys(base).forEach((k) => {
    const fn = (over && over[k]) || base[k];
    src[k] = k === 'now' ? fn : (...args) => { calls.push([k, args]); return fn(...args); };
  });
  const count = (k) => calls.filter((c) => c[0] === k).length;
  return { src, calls, clock, count };
}

/* A card in one object: the board on screen, its memory and generation. */
function screen(cfg, opts) {
  opts = opts || {};
  const board = Object.assign({ rows: [], banner: '', loading: false, filled: false }, opts.board);
  const shown = [];
  const gen = { now: 1 };
  const state = opts.state || { viaFutarUntil: 0 };
  const poll = (src, mine) => {
    const own = mine || gen.now;
    const tripCache = {};
    return BkkLib.nextBoard({
      ctx: BkkLib.cardContext({
        cfg: () => cfg,
        hass: () => opts.hass || NO_SERVICES,
        apiKey: () => opts.apiKey || '',
        tripCache: () => tripCache,
      }),
      mode: opts.mode || BkkLib.mode(cfg),
      state,
      board: () => board,
      show: (b) => {
        shown.push(b);
        Object.assign(board, { rows: b.rows, banner: b.banner, loading: b.loading, filled: b.filled });
      },
      current: () => own === gen.now,
      sources: src,
    });
  };
  return { board, shown, state, gen, poll, phases: () => shown.map((b) => b.phase) };
}

test('a MÁV board lists ELVIRA’s trains that reach the destination, without FUTÁR', async () => {
  let skipFutar = null;
  const { src, count } = sources({
    timetables: async (_k, _s, _r, _d, o) => { skipFutar = o.skipFutar; return []; },
    elvira: async () => ({ error: '', detail: '', rows: [
      ic('topart', '849', 'TÓPART', 20),
      ic('evening', '871', 'BALATON', 45),
      ic('other', '8312', 'GEMENC', 45, { destHit: false, travel: null }),
    ] }),
  });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS });
  await card.poll(src);
  assert.equal(skipFutar, true);
  assert.equal(ids(card.board.rows), 'elvira:topart,elvira:evening');
  assert.equal(card.board.rows[0].source, 'elvira');
  assert.equal(card.board.banner, '');
  assert.equal(count('transitous'), 0);
  assert.deepEqual(card.phases(), ['listed', 'board', 'gps', 'settled', 'done']);
  assert.ok(card.shown.filter((b) => b.quiet).every((b) => ['listed', 'settled'].includes(b.phase)));
});

test('a board with a walk to the stop keeps the departures after the ones the walk hides', async () => {
  /* One a minute for 30 minutes, more than the 12 rows of that look-ahead. */
  const trains = Array.from({ length: 30 }, (_x, i) => ic(`t${i}`, String(8000 + i), 'S', i + 1));
  const last = async (walkMinutes) => {
    const { src } = sources({ planner: async () => trains.map((row) => Object.assign({}, row, { source: 'mavplusz' })) });
    const cfg = Object.assign({ mav: true, minutesAfter: 30, walkMinutes }, KELENFOLD);
    const hass = { states: {}, services: { hungarian_transport: { elvira_between: {}, planner_board: {} } } };
    const card = screen(cfg, { hass });
    await card.poll(src);
    return Math.max(...card.board.rows.map((row) => row.dep));
  };
  assert.equal(await last(0), T0 + 12 * 60);
  assert.equal(await last(20), T0 + 30 * 60);
});

test('the look-ahead counts from the stop: every source is asked for the walk on top, up to the services’ limit', async () => {
  const hass = { states: {}, services: { hungarian_transport: { elvira_between: {}, planner_board: {} } } };
  const asked = async (minutesAfter, walkMinutes) => {
    const got = {};
    const { src } = sources({
      planner: async (_h, _o, _d, minutes) => { got.planner = minutes; return null; },
      elvira: async (_h, _o, _d, minutes) => { got.elvira = minutes; return { rows: [], error: '', detail: '' }; },
      timetables: async (_k, _s, _r, _d, o) => { got.timetables = o.minutesAfter; return []; },
      transitous: async (_rows, _o, _d, o) => { got.transitous = o.minutesAfter; return []; },
    });
    await screen(Object.assign({ mav: true, minutesAfter, walkMinutes }, KELENFOLD), { hass }).poll(src);
    assert.ok(got.planner && got.elvira && got.timetables && got.transitous, JSON.stringify(got));
    return [...new Set(Object.values(got))];
  };
  assert.deepEqual(await asked(15, 20), [35]);
  assert.deepEqual(await asked(60, undefined), [60]);
  assert.deepEqual(await asked(480, 20), [480]);
});

test('a MÁV card with a key reads FUTÁR while the integration answers not_loaded, and asks ELVIRA once for it', async () => {
  const skips = [];
  const { src, clock, count } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      skips.push(o.skipFutar);
      return o.skipFutar ? [] : [rail({ tripId: 'BKK_8494_1', label: 'IC', trainNumber: '849', dep: T0 + 1200, sched: T0 + 1200 })];
    },
    elvira: async () => ({ rows: [], error: 'not_loaded', detail: '' }),
  });
  const card = screen(Object.assign({ mav: true, apiKey: 'k' }, KELENFOLD), { hass: ELVIRA_HASS, apiKey: 'k' });
  await card.poll(src);
  assert.deepEqual(skips, [true, false]);
  assert.equal(count('elvira'), 1);
  assert.equal(ids(card.board.rows), 'BKK_8494_1');
  assert.equal(card.board.banner, '');
  assert.equal(card.state.viaFutarUntil, clock.ms + 3 * 60000);
  /* Within the three minutes the next poll stays on FUTÁR (ELVIRA only
     overlays it); past them the card tries its MÁV board again. */
  clock.ms += 20000;
  await card.poll(src);
  assert.deepEqual(skips, [true, false, false]);
  assert.equal(ids(card.board.rows), 'BKK_8494_1');
  clock.ms += 3 * 60000;
  await card.poll(src);
  assert.deepEqual(skips, [true, false, false, true, false]);
  assert.equal(ids(card.board.rows), 'BKK_8494_1');
});

test('ELVIRA answering again while the MÁV card reads FUTÁR sends it back to its board', async () => {
  const { src } = sources({
    timetables: async () => [rail({ tripId: 'BKK_8494_1', label: 'IC', trainNumber: '849', dep: T0 + 1200, sched: T0 + 1200 })],
  });
  const state = { viaFutarUntil: T0 * 1000 + 60000 };
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, apiKey: 'k', state });
  await card.poll(src);
  assert.equal(state.viaFutarUntil, 0);
});

test('a key-less MÁV card whose elvira_between is briefly gone keeps its trains under the banner, without FUTÁR', async () => {
  let skipFutar = null;
  const { src, count } = sources({ timetables: async (_k, _s, _r, _d, o) => { skipFutar = o.skipFutar; return []; } });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), {
    hass: { states: {}, services: {} },
    board: { rows: [ic('849', '849', 'TÓPART', 20, { source: 'elvira' })] },
  });
  await card.poll(src);
  assert.equal(skipFutar, true);
  assert.equal(count('elvira'), 0);
  assert.equal(ids(card.board.rows), 'elvira:849');
  assert.equal(errKey(card.board.banner), 'errElviraDown');
});

test('the planner’s trains kept beside a partial ELVIRA answer are not listed twice', async () => {
  /* The last board was mavplusz.hu's; now it does not answer, and ELVIRA
     lacks tomorrow's board only (a window past midnight). */
  const own = (n, label, depMin, extra) => ic(n, n, label, depMin, Object.assign({
    tripId: `mavplusz:1:${n}:20261227`, source: 'mavplusz',
  }, extra));
  const before = [
    own('849', 'TÓPART', 20), own('871', 'BALATON', 45, { sched: T0 + 40 * 60, delay: 300 }),
    /* Only the planner had it; and one ELVIRA's number of another run. */
    own('777', 'IC', 50), own('9128', 'S30', 90), own('', 'Sz', 95),
  ];
  const { src } = sources({ elvira: async () => ({
    rows: [ic('T849', '0849', 'TÓPART', 20), ic('T871', '871', 'BALATON', 40), ic('T9128', '9128', 'S30', 30)],
    error: 'elvira_unavailable', detail: 'Székesfehérvár: elvira_unavailable',
  }) });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { rows: before } });
  const want = 'elvira:T849,elvira:T9128,elvira:T871,mavplusz:1:777:20261227,mavplusz:1:9128:20261227,mavplusz:1::20261227';
  await card.poll(src);
  assert.equal(ids(card.board.rows), want);
  assert.equal(errKey(card.board.banner), 'errElviraDown');
  await card.poll(src);
  assert.equal(ids(card.board.rows), want);
});

test('a MÁV board ELVIRA did not refresh keeps the trains still due under the banner', async () => {
  const before = [ic('849', '849', 'TÓPART', 20, { source: 'elvira' }), ic('871', '871', 'BALATON', 45, { source: 'elvira' })];
  const answers = {
    down: { rows: [], error: 'elvira_unavailable', detail: 'HTTP 503' },
    limited: { rows: [], error: 'elvira_rate_limited', detail: 'rate limited' },
    dest: { rows: [ic('871', '871', 'BALATON', 45)], error: 'elvira_unavailable', detail: 'Székesfehérvár: elvira_unavailable' },
  };
  for (const [name, answer] of Object.entries(answers)) {
    const { src, count } = sources({ elvira: async () => answer });
    const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { rows: before.map((r) => Object.assign({}, r)) } });
    await card.poll(src);
    assert.equal(ids(card.board.rows), 'elvira:849,elvira:871', name);
    assert.equal(errKey(card.board.banner), 'errElviraDown', name);
    assert.equal(count('transitous'), 0, name);
  }
  /* A call that failed (the adapter rejected): its reason is the banner's. */
  const { src } = sources({ elvira: async () => { throw { type: 'result', success: false, error: { code: 3, message: 'Connection lost' } }; } });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { rows: before.map((r) => Object.assign({}, r)) } });
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'elvira:849,elvira:871');
  assert.equal(card.board.banner.i18nArg, 'Connection lost');
  /* Departed trains, and Transitous rows of a filled board, are not kept. */
  const gone = screen(Object.assign({ mav: true }, KELENFOLD), {
    hass: ELVIRA_HASS,
    board: { rows: [ic('800', '800', 'OLD', -30, { source: 'elvira' }), ic('871', '871', 'BALATON', 45, { source: 'elvira' })] },
  });
  await gone.poll(sources({ elvira: async () => answers.down }).src);
  assert.equal(ids(gone.board.rows), 'elvira:871');
  const filled = screen(Object.assign({ mav: true }, KELENFOLD), {
    hass: ELVIRA_HASS, board: { rows: before.map((r) => Object.assign({}, r)), filled: true },
  });
  const fill = sources({
    elvira: async () => answers.down,
    transitous: async () => [rail({ tripId: 'motis:hu-mav_9702', label: '9702', trainNumber: '9702', dep: T0 + 1200, sched: T0 + 1200 })],
  });
  await filled.poll(fill.src);
  assert.equal(ids(filled.board.rows), 'motis:hu-mav_9702');
  assert.equal(fill.count('transitous'), 1);
});

test('the MÁV banner says why: no station code, a failed station search, or ELVIRA down', async () => {
  const cases = [
    [{ error: 'no_code', detail: 'Győr' }, 'errElviraNoCode', 'Győr'],
    [{ error: 'code_search_failed', detail: 'Győrkeresx' }, 'errFutarDown', 'Győrkeresx'],
    [{ error: 'elvira_unavailable', detail: 'HTTP 503' }, 'errElviraDown', 'HTTP 503'],
    [{ error: 'elvira_timeout', detail: '' }, 'errElviraDown', 'elvira_timeout'],
  ];
  for (const [answer, key, arg] of cases) {
    const { src } = sources({ elvira: async () => Object.assign({ rows: [] }, answer) });
    const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS });
    await card.poll(src);
    assert.equal(errKey(card.board.banner), key, answer.error);
    assert.equal(card.board.banner.i18nArg, arg, answer.error);
  }
});

test('a MÁV card whose first ELVIRA answer failed shows the Transitous fill under the banner, filled once', async () => {
  const fillRow = rail({ tripId: 'motis:hu-mav_9702', label: '9702', trainNumber: '9702', dep: T0 + 1200, sched: T0 + 1200 });
  const { src, count } = sources({
    elvira: async () => ({ rows: [], error: 'elvira_unavailable', detail: 'TimeoutError' }),
    transitous: async () => [Object.assign({}, fillRow)],
  });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { loading: true } });
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'motis:hu-mav_9702');
  assert.equal(errKey(card.board.banner), 'errElviraDown');
  assert.equal(card.board.filled, true);
  assert.equal(card.board.loading, false);
  assert.equal(count('transitous'), 1);
  assert.deepEqual(card.phases(), ['listed', 'gps', 'filled', 'settled', 'done']);
});

test('an empty board is filled from Transitous once, a city board (helyi) as well', async () => {
  const motis = bus('motis:7', 9);
  const bkk = sources({ transitous: async (rows) => ((rows && rows.length) ? rows : [Object.assign({}, motis)]) });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  await card.poll(bkk.src);
  assert.equal(ids(card.board.rows), 'motis:7');
  assert.equal(card.board.filled, true);
  assert.equal(bkk.count('transitous'), 1);
  const city = sources();
  const helyi = screen(Object.assign({ helyi: true }, KELENFOLD));
  await helyi.poll(city.src);
  assert.equal(city.count('transitous'), 1);
  /* The planner's mode all: one train only ELVIRA confirms is no reason to
     skip the fill that brings the buses beside it. */
  const all = sources({
    elvira: async () => ({ error: '', detail: '', rows: [ic('4011', '4011', 'S36', 10, { end: 'Esztergom', platform: '2' })] }),
    transitous: async () => [bus('motis:bus187', 11), rail({ tripId: 'motis:hu-mav_4011', label: '4011', trainNumber: '4011', dep: T0 + 600, sched: T0 + 600 })],
  });
  const planner = screen(KELENFOLD, { mode: 'all', hass: ELVIRA_HASS });
  await planner.poll(all.src);
  assert.equal(all.count('transitous'), 1);
  assert.equal(ids(planner.board.rows), 'motis:hu-mav_4011,motis:bus187');
  assert.equal(planner.board.rows[0].platform, '2');
});

test('an empty board is not listed before its Transitous fill answers: no "no departures" flash', async () => {
  let release = null;
  const { src } = sources({
    transitous: async () => { await new Promise((r) => { release = r; }); return [bus('motis:7', 9)]; },
  });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), {
    apiKey: 'k', board: { rows: [bus('motis:7', 9)], filled: true },
  });
  const done = card.poll(src);
  for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
  assert.ok(card.shown.every((b) => b.rows.length), JSON.stringify(card.phases()));
  release();
  await done;
  assert.ok(!card.phases().includes('board'));
  assert.equal(ids(card.board.rows), 'motis:7');
  /* The first load keeps its spinner until the fill answers. */
  let open = null;
  const first = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board: { loading: true } });
  const loading = first.poll(sources({
    transitous: async () => { await new Promise((r) => { open = r; }); return []; },
  }).src);
  for (let i = 0; i < 20 && !open; i++) await Promise.resolve();
  assert.equal(first.board.loading, true);
  open();
  await loading;
  assert.deepEqual([first.board.loading, ids(first.board.rows)], [false, '']);
});

test('a board ELVIRA is not asked for lists its rows once: one GPS and realtime pass', async () => {
  const { src, count } = sources({
    timetables: async () => [bus('BKK_C1', 1), bus('BKK_C2', 5)],
    realtime: async () => true,
  });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  await card.poll(src);
  assert.deepEqual(card.phases().filter((p) => p === 'board'), ['board']);
  assert.deepEqual([count('coachGps'), count('realtime'), count('sensors'), count('elvira')], [1, 1, 1, 0]);
  assert.equal(ids(card.board.rows), 'BKK_C1,BKK_C2');
});

test('a live delay moves its row: the board is in the order of departure after the realtime pass too', async () => {
  const delayed = async (_hass, rows) => {
    const row = rows.find((r) => r.tripId === 'elvira:700');
    if (!row || row.delay) return false;
    row.delay = 2400;
    row.dep += 2400;
    return true;
  };
  const { src } = sources({
    elvira: async () => ({ error: '', detail: '', rows: [ic('700', '700', 'A', 10), ic('701', '701', 'B', 15), ic('702', '702', 'C', 20)] }),
    realtime: delayed,
  });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS });
  for (let i = 0; i < 2; i++) {
    card.shown.length = 0;
    await card.poll(src);
    const after = card.shown.filter((b) => ['realtime', 'done'].includes(b.phase));
    assert.deepEqual(after.map((b) => b.phase), ['realtime', 'done']);
    after.forEach((b) => assert.equal(ids(b.rows), 'elvira:701,elvira:702,elvira:700', b.phase));
  }
  /* Coach positions come in a new list: the last pass sorts its own. */
  const copy = sources({
    timetables: async () => [bus('BKK_C1', 1), bus('elvira:700', 2), bus('BKK_C2', 5)],
    coachGps: async (_hass, rows) => rows.slice(),
    realtime: delayed,
  });
  const other = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  await other.poll(copy.src);
  assert.equal(ids(other.board.rows), 'BKK_C1,BKK_C2,elvira:700');
});

test('a train only ELVIRA added stays beside the other rows until ELVIRA answers without it', async () => {
  const added = () => ic('t', '849', 'TÓPART', 20, { end: 'Tapolca' });
  const other = ic('u', '871', 'BALATON', 45, { end: 'Keszthely' });
  let answer = { rows: [added()], error: '', detail: '' };
  let own = [bus('BKK_1', 30, { source: 'futar' })];
  let release = null;
  const { src } = sources({
    timetables: async () => own.map((row) => Object.assign({}, row)),
    elvira: () => new Promise((r) => { release = () => r(answer); }),
    transitous: async () => [],
  });
  const run = async (card) => {
    /* A MÁV card reads FUTÁR while the integration was not loaded. */
    card.state.viaFutarUntil = (T0 + 600) * 1000;
    card.shown.length = 0;
    release = null;
    const done = card.poll(src);
    for (let i = 0; i < 50 && !card.phases().includes('gps'); i++) await Promise.resolve();
    const waiting = ids(card.board.rows);
    release();
    await done;
    return [waiting, ids(card.board.rows), card.board.banner];
  };
  const down = { rows: [], error: 'elvira_unavailable', detail: 'HTTP 503' };
  for (const [mode, cfg] of [['all', KELENFOLD], ['mav', Object.assign({ mav: true }, KELENFOLD)]]) {
    const card = screen(cfg, { hass: ELVIRA_HASS, mode, apiKey: 'k' });
    answer = { rows: [added()], error: '', detail: '' };
    assert.deepEqual(await run(card), ['BKK_1', 'elvira:t,BKK_1', ''], mode);
    answer = down;
    assert.deepEqual(await run(card), ['elvira:t,BKK_1', 'elvira:t,BKK_1', ''], mode);
    /* The destination's board did not arrive: which trains get there is not
       sure, except for the one known before. */
    answer = { rows: [Object.assign(added(), { destHit: false }), Object.assign({}, other, { destHit: false })], error: 'elvira_unavailable', detail: '' };
    assert.deepEqual(await run(card), ['elvira:t,BKK_1', 'elvira:t,BKK_1', ''], mode);
    /* No row of the board's own this time: the train is still there. */
    own = [];
    answer = down;
    assert.equal((await run(card))[1], 'elvira:t', mode);
    own = [bus('BKK_1', 30, { source: 'futar' })];
    /* ELVIRA answers again, without the train. */
    answer = { rows: [other], error: '', detail: '' };
    assert.deepEqual(await run(card), ['elvira:t,BKK_1', 'BKK_1,elvira:u', ''], mode);
  }
  const gone = screen(KELENFOLD, { mode: 'all', hass: ELVIRA_HASS, board: { rows: [ic('t', '849', 'TÓPART', -30, { source: 'elvira' })] } });
  answer = down;
  assert.equal((await run(gone))[1], 'BKK_1');
  /* The poll that finds the integration not loaded goes on with FUTÁR: a
     train FUTÁR lists too is one row. */
  const both = sources({
    timetables: async () => [rail({ tripId: 'BKK_849_1', label: 'IC', trainNumber: '849', dep: T0 + 1200, sched: T0 + 1200, source: 'futar' })],
    elvira: async () => ({ rows: [], error: 'not_loaded', detail: '' }),
  });
  const mav = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, apiKey: 'k', board: {
    rows: [ic('t', '849', 'TÓPART', 20, { source: 'elvira' }), ic('u', '871', 'BALATON', 45, { source: 'elvira' })],
  } });
  await mav.poll(both.src);
  assert.deepEqual([ids(mav.board.rows), mav.board.banner], ['BKK_849_1,elvira:u', '']);
});

test('a train only ELVIRA added stays while the timetables are painted before FUTÁR answers', async () => {
  const coach = () => bus('gtfs:1', 35, { label: '8', source: 'gtfs' });
  const { src } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.onPartial([coach()]);
      return [bus('BKK_1', 30, { source: 'futar' }), coach()];
    },
    elvira: async () => ({ rows: [ic('t', '849', 'TÓPART', 20, { end: 'Tapolca' })], error: '', detail: '' }),
  });
  const card = screen(KELENFOLD, { mode: 'all', hass: ELVIRA_HASS, apiKey: 'k' });
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'elvira:t,BKK_1,gtfs:1');
  card.shown.length = 0;
  await card.poll(src);
  assert.equal(card.shown[0].phase, 'partial');
  card.shown.forEach((b) => assert.equal(ids(b.rows), 'elvira:t,BKK_1,gtfs:1', b.phase));
});

test('a train kept from ELVIRA’s last answer pairs with FUTÁR’s line as ELVIRA’s own row does', async () => {
  const g43 = () => rail({
    tripId: 'BKK_1792439004037', source: 'futar', label: 'G43', head: 'Budapest-Déli', dep: T0 + 600, sched: T0 + 600,
  });
  const train = (id, n, min) => ic(id, n, n, min, { railKind: 'Sz', end: 'Székesfehérvár' });
  const rows = () => [train('1', '4711', 10), train('2', '4713', 40)];
  for (const mode of ['mav', 'all']) {
    let futar = [];
    let answer = { rows: rows(), error: '', detail: '' };
    const { src } = sources({ timetables: async () => futar.map((row) => Object.assign({}, row)), elvira: async () => answer });
    const card = screen(KELENFOLD, { hass: ELVIRA_HASS, mode, apiKey: 'k' });
    await card.poll(src);
    assert.deepEqual(card.board.rows.map((r) => r.label), ['Sz', 'Sz'], mode);
    futar = [g43()];
    answer = { rows: [], error: 'not_loaded', detail: '' };
    for (let i = 0; i < 2; i++) {
      await card.poll(src);
      assert.deepEqual(card.board.rows.map((r) => [r.tripId, r.label]), [['BKK_1792439004037', 'G43'], ['elvira:2', 'Sz']], mode);
    }
  }
});

test('a coach GPS lookup that fails after the poll went stale is no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (err) => { unhandled.push(err); };
  process.on('unhandledRejection', onUnhandled);
  let answer = null;
  const { src, count } = sources({
    timetables: async () => [bus('BKK_C1', 1)],
    elvira: () => new Promise((r) => { answer = r; }),
    coachGps: async () => { throw new Error('gps broke'); },
  });
  const card = screen(KELENFOLD, { mode: 'all', hass: ELVIRA_HASS });
  const done = card.poll(src);
  for (let i = 0; i < 50 && !count('coachGps'); i++) await Promise.resolve();
  card.gen.now += 1;
  answer({ rows: [], error: '', detail: '' });
  await done;
  await new Promise((r) => setTimeout(r, 10));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(count('coachGps'), 1);
  assert.deepEqual(unhandled, []);
});

test('a Transitous fill that failed keeps the fill-ins still due instead of blanking the board', async () => {
  const { src } = sources({ transitous: async () => null });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), {
    apiKey: 'k', board: { rows: [bus('motis:7', 9), bus('motis:gone', -60)], filled: true },
  });
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'motis:7');
  assert.equal(card.board.filled, true);
  /* A board FUTÁR listed is no fill to keep. */
  const own = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board: { rows: [bus('BKK_T1', -60)] } });
  await own.poll(sources({ transitous: async () => null }).src);
  assert.deepEqual([ids(own.board.rows), own.board.filled], ['', false]);
  /* A failed poll whose fill failed too shows the banner alone. */
  const failing = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  await failing.poll(sources({ timetables: async () => { throw new Error('HTTP 503'); }, transitous: async () => null }).src);
  assert.deepEqual([ids(failing.board.rows), failing.board.banner.message], ['', 'HTTP 503']);
});

/* Through the production sources (departures() and the real fill): a
   city board's fill used to happen inside departures(), where a failed
   one became an empty list and the board went blank. */
test('a city board whose Transitous fill failed keeps its fill-ins still due, as every other board', async () => {
  const keep = { cityDepartures: BkkLib.cityDepartures, transitousDepartures: BkkLib.transitousDepartures };
  let asked = 0;
  let answer = [bus('motis:hu-x_12', 10), bus('motis:hu-x_13', 25)];
  BkkLib.cityDepartures = async () => [];
  BkkLib.transitousDepartures = async () => { asked += 1; return answer && answer.map((r) => Object.assign({}, r)); };
  BkkLib._transitousEmptyAt.clear();
  BkkLib._transitousFailed.clear();
  const cfg = {
    helyi: true, city: 'szfv', stopId: 'szfv:1', stopName: 'Kossuth tér', destKey: 'piac', destName: 'Piac', routeIds: [],
  };
  const card = screen(cfg);
  const src = Object.assign(BkkLib.boardSources(BkkLib.cardContext({ cfg: () => cfg, indexes: () => NO_INDEXES })), {
    coachGps: async (_hass, rows) => rows,
    realtime: async () => null,
    sensors: () => {},
  });
  try {
    await card.poll(src);
    const first = [ids(card.board.rows), card.board.filled];
    answer = null;
    /* The next poll after the fill's two minutes. */
    BkkLib._transitousFilled.clear();
    card.gen.now += 1;
    await card.poll(src);
    assert.deepEqual(first, ['motis:hu-x_12,motis:hu-x_13', true]);
    assert.deepEqual([ids(card.board.rows), card.board.filled, asked], ['motis:hu-x_12,motis:hu-x_13', true, 2]);
  } finally {
    Object.assign(BkkLib, keep);
    BkkLib._transitousEmptyAt.clear();
    BkkLib._transitousFailed.clear();
    BkkLib._transitousFilled.clear();
  }
});

test('a failed poll keeps the FUTÁR rows still due; an empty, departed or filled board is filled under the banner', async () => {
  const fail = () => sources({
    timetables: async () => { throw new Error('HTTP 503'); },
    transitous: async () => [bus('motis:BAA', 15)],
  });
  const kept = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board: { rows: [bus('BKK_T1', 5)] } });
  const a = fail();
  await kept.poll(a.src);
  assert.equal(ids(kept.board.rows), 'BKK_T1');
  assert.equal(kept.board.banner.message, 'HTTP 503');
  assert.equal(kept.board.filled, false);
  assert.equal(a.count('transitous'), 0);
  for (const board of [{ rows: [] }, { rows: [bus('BKK_T1', -60)] }, { rows: [bus('motis:BAB1', 5)], filled: true }]) {
    const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board });
    const f = fail();
    await card.poll(f.src);
    assert.equal(ids(card.board.rows), 'motis:BAA');
    assert.equal(card.board.filled, true);
    assert.equal(card.board.banner.message, 'HTTP 503');
    assert.equal(f.count('transitous'), 1);
    assert.deepEqual(card.phases(), ['failing', 'failed']);
  }
});

test('a source that failed beside the others keeps its rows still due, under the banner', async () => {
  const before = () => [
    bus('BKK_T1', 5, { lat: 47.5, lon: 19.05, vehicleId: 'v1' }), bus('BKK_T2', -60),
    bus('gtfs:9', 7, { label: '9', source: 'gtfs' }), bus('gtfs:8', 8, { label: '8', source: 'gtfs' }),
  ];
  const run = async (failed, board) => {
    const s = sources({
      timetables: async (_k, _s, _r, _d, o) => {
        if (failed) o.onSourceError(failed.err, failed.source);
        return failed && failed.rows ? failed.rows : [bus('gtfs:9', 7, { label: '9', source: 'gtfs' })];
      },
      transitous: async () => [bus('motis:BAA', 15)],
    });
    const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k', board });
    await card.poll(s.src);
    return { rows: ids(card.board.rows), banner: card.board.banner && card.board.banner.message, card, fills: s.count('transitous') };
  };
  const err = new Error('BKK timeout');
  const futar = await run({ err, source: 'futar' }, { rows: before() });
  assert.deepEqual([futar.rows, futar.banner, futar.fills], ['BKK_T1,gtfs:9', 'BKK timeout', 0]);
  /* Its position is the last poll's: not a live one. */
  assert.deepEqual([futar.card.board.rows[0].lat, futar.card.board.rows[0].vehicleId], [null, 'v1']);
  const gtfs = await run({ err: new Error('HTTP 404'), source: 'gtfs', rows: [bus('BKK_T1', 5)] }, { rows: before() });
  assert.deepEqual([gtfs.rows, gtfs.banner], ['BKK_T1,gtfs:9,gtfs:8', 'HTTP 404']);
  /* A source the board does without: its rows stay, nobody is alarmed. */
  const optional = await run({ err: null, source: 'futar' }, { rows: before() });
  assert.deepEqual([optional.rows, optional.banner], ['BKK_T1,gtfs:9', '']);
  /* Nothing to keep: the Transitous fill, still under the banner; rows
     Transitous had filled are no source's to keep. */
  const empty = await run({ err, source: 'futar', rows: [] }, { rows: [bus('BKK_T1', 5)], filled: true });
  assert.deepEqual([empty.rows, empty.banner, empty.card.board.filled], ['motis:BAA', 'BKK timeout', true]);
  /* The source answers again: its rows are this poll's, the banner goes. */
  const back = await run(null, { rows: before(), banner: err });
  assert.deepEqual([back.rows, back.banner], ['gtfs:9', '']);
});

test('a departure the failed source listed too takes the delay of the source that answers', async () => {
  const at = (sec) => ({ dep: T0 + 300 + sec, sched: T0 + 300, delay: sec });
  const futar = (sec) => bus('VOLAN_1', 5, Object.assign({ label: '710', source: 'futar', vehicleStatus: 'STOPPED_AT' }, at(sec)));
  const coach = (source, sec, extra) => bus('gtfs:1', 5, Object.assign({ label: '710', source }, at(sec), extra));
  let fresh = [];
  let feed = null;
  let err = new Error('BKK timeout');
  let lost = 'futar';
  const s = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      const list = () => fresh.map((row) => Object.assign({}, row));
      /* FUTÁR fails after the timetables' rows, an index before the others'. */
      if (lost === 'gtfs') o.onSourceError(err, lost);
      if (fresh.length) o.onPartial(list());
      if (lost === 'futar') o.onSourceError(err, lost);
      return list();
    },
    realtime: async (_h, rows) => {
      rows.forEach((row) => { if (feed != null && row.tripId === 'gtfs:1') Object.assign(row, at(feed), { rtDelay: true }); });
      return feed != null;
    },
  });
  const show = (card) => card.board.rows.map((r) => [r.tripId, r.source, r.delay, r.dep - T0 - 300]);
  const poll = async (card) => { card.shown.length = 0; await card.poll(s.src); return show(card); };

  /* mavplusz.hu's new time on a Volán card, on time included. */
  err = null;
  for (const sec of [720, 0]) {
    fresh = [coach('mavplusz', sec, { plannerLive: true })];
    const card = screen(Object.assign({ volan: true }, KELENFOLD), { apiKey: 'k', board: { rows: [futar(120)] } });
    assert.deepEqual(await poll(card), [['gtfs:1', 'mavplusz', sec, sec]]);
    assert.equal(card.board.rows[0].vehicleStatus || '', '');
  }
  /* The timetable's row gets its own feed's delay. */
  err = new Error('BKK timeout');
  fresh = [coach('gtfs', 0)];
  feed = 720;
  for (const known of [0, 120]) {
    const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k', board: { rows: [futar(known)] } });
    assert.deepEqual(await poll(card), [['gtfs:1', 'gtfs', 720, 720]]);
    assert.equal(card.board.banner.message, 'BKK timeout');
  }
  /* No live word but the failed source's last one: it stays on the row, on
     every snapshot of the next poll too, and after the timetable's time. */
  feed = null;
  const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k', board: { rows: [futar(540)] } });
  assert.deepEqual(await poll(card), [['gtfs:1', 'gtfs', 540, 540]]);
  assert.deepEqual(await poll(card), [['gtfs:1', 'gtfs', 540, 540]]);
  assert.ok(card.shown.every((b) => b.rows.length === 1 && b.rows[0].delay === 540), JSON.stringify(card.phases()));
  fresh = [bus('gtfs:2', 20, { label: '8', source: 'gtfs' })];
  assert.deepEqual((await poll(card)).map((r) => r[0]), ['gtfs:1', 'gtfs:2']);
  /* The source answers again: its word, or none, is this poll's. */
  lost = '';
  fresh = [coach('gtfs', 0)];
  assert.deepEqual(await poll(card), [['gtfs:1', 'gtfs', 0, 0]]);
  /* A coach kept from a failed timetable is on every snapshot; its position
     is carried, not live. */
  lost = 'gtfs';
  fresh = [bus('gtfs:pecs:2', 20, { label: '8', source: 'gtfs' })];
  const kept = screen(KELENFOLD, { mode: 'all', apiKey: 'k', board: { rows: [coach('gtfs', 0, { lat: 47.5, lon: 19.05, gpsAt: T0 - 90 })] } });
  await poll(kept);
  assert.ok(kept.shown.every((b) => ids(b.rows) === 'gtfs:1,gtfs:pecs:2'), JSON.stringify(kept.shown.map((b) => ids(b.rows))));
  assert.deepEqual([kept.board.rows[0].lat, kept.board.rows[0].gpsCarried, kept.board.rows[0].gpsAt], [47.5, true, T0 - 90]);
});

/* The timetable's new rows know no realtime alerts: without the last answer's
   the alerts' line went at every poll, and the keyboard focus on it. */
test('the realtime alerts of the last poll stay on the rows until the feed answers again', async () => {
  const alert = (id, extra) => Object.assign({ id, header: id }, extra);
  let answer = null;
  const { src } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.onPartial([bus('gtfs:1', 5, { source: 'gtfs' })]);
      return [bus('gtfs:1', 5, { source: 'gtfs' })];
    },
    realtime: async (_h, rows) => {
      if (!answer) return false;
      rows.forEach((row) => { row.rtAnswered = true; });
      return BkkLib._rtSetAlerts(rows[0], answer, T0);
    },
  });
  const card = screen({ helyi: true, city: 'volan-pecs', stopId: 'volan-pecs:1', stopName: 'A', destKey: 'b', destName: 'B' });
  /* The alerts of the row on every painted snapshot of one poll. */
  const poll = async (list) => {
    answer = list;
    card.shown.length = 0;
    await card.poll(src);
    return card.shown.filter((b) => !b.quiet).map((b) => (b.rows[0].alerts || []).map((a) => a.id).join('+'));
  };
  const every = (seen, want) => assert.ok(seen.length > 2 && seen.every((s) => s === want), JSON.stringify(seen));
  assert.equal((await poll([alert('detour')])).pop(), 'detour');
  every(await poll([alert('detour')]), 'detour');
  /* The answer is the word: a new alert comes, a withdrawn one goes. */
  const changed = await poll([alert('works')]);
  assert.deepEqual([changed[0], changed.at(-1)], ['detour', 'works']);
  /* A silent feed keeps them for one poll, not for good. */
  every(await poll(null), 'works');
  every(await poll(null), '');
  /* One that has ended does not come back. */
  await poll([alert('over', { end: T0 + 60 })]);
  assert.equal(card.board.rows[0].alerts.length, 1);
  card.board.rows[0].alerts[0].end = T0 - 1;
  assert.equal((await poll([]))[0], '');
});

test('two FUTÁR trips of one line in the same minute stay two departures while FUTÁR fails', async () => {
  /* On a whole minute: the pairing rounds to it. */
  const at = (Math.floor(T0 / 60) + 10) * 60;
  const seven = (id, source, delay) => bus(id, 0, { source, sched: at, dep: at + delay, delay });
  const coach = () => seven('gtfs:1', 'gtfs', 0);
  for (const first of [0, 60]) {
    let down = false;
    const { src } = sources({
      timetables: async (_k, _s, _r, _d, o) => {
        o.onPartial([coach()]);
        if (!down) return BkkLib.mergeRows([seven('BKK_1', 'futar', first), seven('BKK_2', 'futar', 240)], [coach()], 40);
        o.onSourceError(new Error('BKK timeout'), 'futar');
        return [coach()];
      },
    });
    const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k' });
    const poll = async () => { card.shown.length = 0; await card.poll(src); };
    await poll();
    assert.equal(ids(card.board.rows), 'BKK_1,BKK_2');
    down = true;
    for (let i = 0; i < 3; i++) {
      await poll();
      assert.deepEqual(card.board.rows.map((r) => [r.tripId, r.source, r.delay]),
        [['gtfs:1', 'gtfs', first], ['BKK_2', 'futar', 240]], `poll ${i}`);
      card.shown.forEach((b) => assert.equal(b.rows.length, 2, `poll ${i} ${b.phase}`));
    }
    /* FUTÁR answers again: its two trips, the timetable's on one of them. */
    down = false;
    await poll();
    assert.equal(ids(card.board.rows), 'BKK_1,BKK_2');
    card.shown.forEach((b) => assert.equal(b.rows.length, 2, b.phase));
  }
});

test('two trips of one line in the same minute stay two while the failing source changes', async () => {
  const at = (Math.floor(T0 / 60) + 10) * 60;
  const seven = (id, source) => bus(id, 0, { source, sched: at, dep: at, delay: 0 });
  let fails = [];
  const { src } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      fails.forEach((source) => o.onSourceError(new Error('timeout'), source));
      /* The timetable's error may be of one index: this one still lists. */
      const coach = fails.length > 1 ? [] : [seven('gtfs:1', 'gtfs')];
      o.onPartial(coach);
      const futar = fails.includes('futar') ? [] : [seven('BKK_1', 'futar'), seven('BKK_2', 'futar')];
      return BkkLib.mergeRows(futar, coach, 40);
    },
  });
  const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k' });
  for (const [failing, expected] of [
    [[], 'BKK_1,BKK_2'], [['futar'], 'BKK_2,gtfs:1'], [['futar', 'gtfs'], 'BKK_2,gtfs:1'],
    [['gtfs'], 'BKK_1,BKK_2'], [['gtfs'], 'BKK_1,BKK_2'], [['futar', 'gtfs'], 'BKK_1,BKK_2'], [[], 'BKK_1,BKK_2'],
  ]) {
    const first = !card.board.rows.length;
    fails = failing;
    card.shown.length = 0;
    await card.poll(src);
    assert.equal(card.board.rows.map((r) => r.tripId).sort().join(), expected, failing.join());
    /* The very first paint is the timetable alone. */
    if (!first) card.shown.forEach((b) => assert.equal(b.rows.length, 2, `${failing.join()} ${b.phase}`));
  }
});

test('a feed’s on-time answer stands against the failed source’s old delay', async () => {
  let release = null;
  /* The rows as listed: a later realtime pass writes on the same ones. */
  const listed = [];
  const { src } = sources({
    sensors: (_h, rows) => { listed.push(rows.map((r) => [r.tripId, r.dep - T0])); },
    timetables: async (_k, _s, _r, _d, o) => {
      o.onSourceError(new Error('BKK timeout'), 'futar');
      return [bus('gtfs:1', 5, { source: 'gtfs' })];
    },
    realtime: async (_h, rows) => {
      rows.forEach((row) => Object.assign(row, { dep: row.sched, delay: 0, rtDelay: true, delayFrom: undefined }));
      return true;
    },
    elvira: () => new Promise((r) => { release = () => r({ rows: [], error: '', detail: '' }); }),
  });
  const card = screen(KELENFOLD, { mode: 'all', hass: ELVIRA_HASS, apiKey: 'k', board: {
    rows: [bus('BKK_1', 5, { source: 'futar', dep: T0 + 420, delay: 120 })],
  } });
  const done = card.poll(src);
  for (let i = 0; i < 50 && !card.phases().includes('realtime'); i++) await Promise.resolve();
  assert.equal(card.board.rows[0].delay, 0);
  /* ELVIRA's answer lists the board anew. */
  release();
  await done;
  assert.deepEqual(listed, [[['gtfs:1', 420]], [['gtfs:1', 300]]]);
});

/* A FUTÁR board through the production sources: departures() on a fake
   FUTÁR (BkkLib.fetch) with two poles, a stop's own and a far one. */
async function futarBoard(cfg, opts, fn) {
  const keep = { fetch: BkkLib.fetch, originPoles: BkkLib.originPoles, volanDepartures: BkkLib.volanDepartures };
  const fut = { boards: {}, trips: {}, failBoard: {}, failTrip: {}, asked: [], volan: opts.volan };
  const S = {
    [cfg.stopId]: { id: cfg.stopId, name: cfg.stopName }, FAR: { id: 'FAR', name: opts.farName || 'Far' },
    DEST: { id: 'DEST', name: cfg.destName }, END: { id: 'END', name: 'Végállomás' },
  };
  BkkLib.originPoles = async () => ['FAR'];
  BkkLib.volanDepartures = async (ix) => (fut.volan ? fut.volan() : (await ix.volan(), []));
  BkkLib.fetch = async (_k, path, params) => {
    if (path === 'trip-details.json') {
      fut.asked.push(params.tripId);
      if (fut.failTrip[params.tripId]) throw fut.failTrip[params.tripId];
      return { data: { entry: { stopTimes: fut.trips[params.tripId] }, references: { stops: S } } };
    }
    if (path !== 'arrivals-and-departures-for-stop.json') throw new Error('BKK HTTP 404');
    if (fut.failBoard[params.stopId]) throw fut.failBoard[params.stopId];
    const trips = {};
    const stopTimes = (fut.boards[params.stopId] || []).map(([tripId, min, head]) => {
      trips[tripId] = { routeId: 'BKK_R', tripHeadsign: head || cfg.destName };
      return { tripId, stopId: params.stopId, departureTime: T0 + min * 60 };
    });
    return { data: { entry: { stopTimes }, references: { trips, routes: { BKK_R: { id: 'BKK_R', shortName: '7', type: 'BUS' } }, stops: S } } };
  };
  const card = screen(cfg, { mode: opts.mode, apiKey: 'k' });
  const src = Object.assign(BkkLib.boardSources(BkkLib.cardContext({ cfg: () => cfg, indexes: () => (
    opts.volanIndex ? Object.assign({}, NO_INDEXES, { volan: opts.volanIndex }) : NO_INDEXES) })), {
    coachGps: async (_hass, rows) => rows,
    realtime: async () => null,
    sensors: () => {},
    transitous: async () => null,
  });
  const poll = async () => {
    BkkLib._boards.clear();
    await card.poll(src);
    return [ids(card.board.rows), card.board.banner ? card.board.banner.message : ''];
  };
  try {
    await fn(fut, poll, card);
  } finally {
    Object.assign(BkkLib, keep);
    BkkLib._boards.clear();
  }
}
const FUTAR_PAIR = {
  stopId: 'BKK_BQ1', stopName: 'Bqhely', destKey: 'bqcel', destName: 'Bqcel', destStopId: 'DEST', routeIds: ['BKK_R'],
};
const timeout = () => new Error('BKK timeout');

test('one pole’s board failing keeps that pole’s rows still due and says so', async () => {
  await futarBoard(FUTAR_PAIR, {}, async (fut, poll) => {
    fut.boards = { BKK_BQ1: [['BKK_BQ_A', 5]], FAR: [['BKK_BQ_Z', 3], ['BKK_BQ_Y', 9]] };
    assert.deepEqual(await poll(), ['BKK_BQ_Z,BKK_BQ_A,BKK_BQ_Y', '']);
    fut.failBoard.FAR = timeout();
    assert.deepEqual(await poll(), ['BKK_BQ_Z,BKK_BQ_A,BKK_BQ_Y', 'BKK timeout']);
    /* The pole left has nothing now: that is not "no departures". */
    delete fut.failBoard.FAR;
    fut.boards.BKK_BQ1 = [];
    assert.deepEqual(await poll(), ['BKK_BQ_Z,BKK_BQ_Y', '']);
    fut.failBoard.FAR = timeout();
    assert.deepEqual(await poll(), ['BKK_BQ_Z,BKK_BQ_Y', 'BKK timeout']);
  });
});

test('one pole’s board failing does not bring back what another pole’s withdrew', async () => {
  await futarBoard(FUTAR_PAIR, {}, async (fut, poll) => {
    fut.boards = { BKK_BQ1: [['BKK_BW_A', 5], ['BKK_BW_B', 12]], FAR: [['BKK_BW_Z', 3]] };
    assert.deepEqual(await poll(), ['BKK_BW_Z,BKK_BW_A,BKK_BW_B', '']);
    fut.boards.BKK_BQ1 = [['BKK_BW_B', 12]];
    fut.failBoard.FAR = timeout();
    for (let i = 0; i < 2; i++) assert.deepEqual(await poll(), ['BKK_BW_Z,BKK_BW_B', 'BKK timeout']);
    fut.boards.BKK_BQ1 = [];
    assert.deepEqual(await poll(), ['BKK_BW_Z', 'BKK timeout']);
    /* The stop's own board fails: its rows stay. */
    fut.boards = { BKK_BQ1: [['BKK_BW_B', 12]], FAR: [['BKK_BW_Z', 3]] };
    fut.failBoard = {};
    assert.deepEqual(await poll(), ['BKK_BW_Z,BKK_BW_B', '']);
    fut.boards.FAR = [];
    fut.failBoard.BKK_BQ1 = timeout();
    assert.deepEqual(await poll(), ['BKK_BW_B', 'BKK timeout']);
  });
});

test('a board cut at its row cap says nothing of later departures while another pole fails', async () => {
  await futarBoard(FUTAR_PAIR, {}, async (fut, poll) => {
    fut.boards = { BKK_BQ1: [['BKK_BC_A', 5], ['BKK_BC_W', 20], ['BKK_BC_L', 40]], FAR: [] };
    assert.deepEqual(await poll(), ['BKK_BC_A,BKK_BC_W,BKK_BC_L', '']);
    /* 55 rows, the last at 30 minutes: W is withdrawn, L is past the cut. */
    const others = Array.from({ length: 54 }, (_, i) => [`BKK_BC_o${i}`, 6 + Math.floor(i * 24 / 53), 'Végállomás']);
    others.forEach(([id, min]) => {
      fut.trips[id] = [{ stopId: 'BKK_BQ1', departureTime: T0 + min * 60 }, { stopId: 'END', arrivalTime: T0 + min * 60 + 600 }];
    });
    fut.boards.BKK_BQ1 = [['BKK_BC_A', 5], ...others];
    fut.failBoard.FAR = timeout();
    assert.deepEqual(await poll(), ['BKK_BC_A,BKK_BC_L', 'BKK timeout']);
    /* A whole board (to the end of the window) does say so. */
    fut.boards.BKK_BQ1 = [['BKK_BC_A', 5]];
    assert.deepEqual(await poll(), ['BKK_BC_A', 'BKK timeout']);
  });
});

test('mavplusz.hu’s two trips of one line in the same minute are two rows on the card', async () => {
  const at = (Math.floor(T0 / 60) + 10) * 60;
  const one = (id, pole) => bus(`mavplusz:mvkzrt:${id}`, 0, { source: 'mavplusz', label: '1', sched: at, dep: at, pole });
  const { src } = sources({ timetables: async () => [one('T1', 'SP1'), one('T2', 'SP2')] });
  const card = screen({ stopId: 'miskolc:1', stopName: 'Tiszai pályaudvar', destKey: '', destName: '', routeIds: [] }, { mode: 'helyi', city: 'miskolc' });
  for (let i = 0; i < 2; i++) {
    card.shown.length = 0;
    await card.poll(src);
    assert.equal(ids(card.board.rows), 'mavplusz:mvkzrt:T1,mavplusz:mvkzrt:T2');
    card.shown.filter((b) => b.rows.length).forEach((b) => assert.equal(b.rows.length, 2, b.phase));
  }
});

test('a trip that could not be asked is not taken for one that does not go there', async () => {
  const through = (min) => [
    { stopId: 'BKK_BQ1', departureTime: T0 + min * 60 }, { stopId: 'DEST', arrivalTime: T0 + min * 60 + 600 }, { stopId: 'END', arrivalTime: T0 + min * 60 + 900 },
  ];
  const run = async (tag, failing, fn) => futarBoard(FUTAR_PAIR, {}, async (fut, poll) => {
    const list = [[`BKK_${tag}1`, 5, 'Végállomás'], [`BKK_${tag}2`, 15, 'Végállomás'], [`BKK_${tag}3`, 25, 'Végállomás']];
    fut.boards = { BKK_BQ1: list };
    list.forEach(([id, min]) => { fut.trips[id] = through(min); });
    failing.forEach((n) => { fut.failTrip[`BKK_${tag}${n}`] = timeout(); });
    await fn(fut, poll);
  });
  /* None could be asked: the banner, not a clean "no departures". */
  await run('BRA', [1, 2, 3], async (fut, poll) => {
    assert.deepEqual(await poll(), ['', 'BKK timeout']);
    fut.failTrip = {};
    assert.deepEqual(await poll(), ['BKK_BRA1,BKK_BRA2,BKK_BRA3', '']);
  });
  /* The next departure may be the one missing. */
  await run('BRB', [1], async (fut, poll) => {
    assert.deepEqual(await poll(), ['BKK_BRB2,BKK_BRB3', 'BKK timeout']);
  });
  /* The next departure is known: a later gap is no alarm. */
  await run('BRC', [2], async (fut, poll) => {
    assert.deepEqual(await poll(), ['BKK_BRC1,BKK_BRC3', '']);
  });
});

test('a trip that calls at the stop twice is asked from the call its row leaves from', async () => {
  const at = (stopId, min) => ({ stopId, departureTime: T0 + min * 60, arrivalTime: T0 + min * 60 });
  /* FAR is the same stop's other pole. */
  const run = async (tag, trip, rows) => {
    let out = null;
    await futarBoard(FUTAR_PAIR, { farName: FUTAR_PAIR.stopName }, async (fut, poll, card) => {
      fut.boards = rows;
      fut.trips[`BKK_${tag}`] = trip;
      await poll();
      /* Twice: from the trip's details, then from the cached ones. */
      const [got] = await poll();
      out = got ? [got, card.board.rows[0].travel] : [got];
    });
    return out;
  };
  /* The destination is behind it by the call on the board. */
  assert.deepEqual(await run('BUA', [at('FAR', -15), at('DEST', -5), at('BKK_BQ1', 5), at('END', 15)],
    { BKK_BQ1: [['BKK_BUA', 5, 'Végállomás']] }), ['']);
  /* Still ahead: the ride starts at that call, not at the earlier one. */
  assert.deepEqual(await run('BUB', [at('FAR', -15), at('BKK_BQ1', 5), at('DEST', 15), at('END', 20)],
    { BKK_BQ1: [['BKK_BUB', 5, 'Végállomás']] }), ['BKK_BUB', 10]);
  /* Twice at one pole: the call at the row's own time. */
  assert.deepEqual(await run('BUC', [at('BKK_BQ1', -30), at('DEST', -20), at('BKK_BQ1', 5), at('END', 15)],
    { BKK_BQ1: [['BKK_BUC', 5, 'Végállomás']] }), ['']);
  /* A pole the trip's details do not name: the stop by its area or name. */
  assert.deepEqual(await run('BUD', [at('FAR', 5), at('DEST', 17)],
    { BKK_BQ1: [['BKK_BUD', 5, 'Végállomás']] }), ['BKK_BUD', 12]);
});

test('a trip on two poles’ boards is listed once, from the call that gets to the destination', async () => {
  const at = (stopId, min) => ({ stopId, departureTime: T0 + min * 60, arrivalTime: T0 + min * 60 });
  const run = async (trip, own, far, head) => {
    let out = null;
    await futarBoard(FUTAR_PAIR, { farName: FUTAR_PAIR.stopName }, async (fut, poll, card) => {
      fut.boards = { BKK_BQ1: [[trip.id, own, head]], FAR: [[trip.id, far, head]] };
      fut.trips[trip.id] = trip.calls;
      const seen = [];
      /* From the trip's details, then from the cached ones. */
      for (let i = 0; i < 2; i++) {
        await poll();
        seen.push(card.board.rows.map((r) => [r.tripId, r.pole, (r.dep - T0) / 60]));
      }
      assert.deepEqual(seen[0], seen[1]);
      assert.ok(fut.asked.length <= 1, fut.asked.join());
      out = seen[0];
    });
    return out;
  };
  /* The stop's own board lists the call after the destination. */
  const loop = { id: 'BKK_BVA', calls: [at('FAR', 5), at('DEST', 15), at('BKK_BQ1', 20), at('END', 30)] };
  assert.deepEqual(await run(loop, 20, 5, 'Végállomás'), [['BKK_BVA', 'FAR', 5]]);
  /* Both calls get there: the stop's own. */
  const both = { id: 'BKK_BVB', calls: [at('FAR', 5), at('BKK_BQ1', 7), at('DEST', 15), at('END', 30)] };
  assert.deepEqual(await run(both, 7, 5, 'Végállomás'), [['BKK_BVB', 'BKK_BQ1', 7]]);
  assert.deepEqual(await run(Object.assign({}, both, { id: 'BKK_BVC' }), 7, 5), [['BKK_BVC', 'BKK_BQ1', 7]]);
});

test('the planner’s board says which source failed beside the others, except one it does without', async () => {
  const coach = () => [bus('gtfs:bs', 12, { label: '800', vehicle: 'coach', source: 'gtfs' })];
  const pair = Object.assign({}, FUTAR_PAIR, { routeIds: [] });
  const coded = (i18nKey) => Object.assign(new Error(i18nKey), { i18nKey });
  await futarBoard(pair, { mode: 'all', volan: coach }, async (fut, poll) => {
    fut.boards = { BKK_BQ1: [['BKK_BS_A', 5]] };
    assert.deepEqual(await poll(), ['BKK_BS_A,gtfs:bs', '']);
    fut.failBoard = { BKK_BQ1: coded('errApiKeyBad'), FAR: coded('errApiKeyBad') };
    assert.deepEqual(await poll(), ['BKK_BS_A,gtfs:bs', 'errApiKeyBad']);
    /* The planner works with no BKK key. */
    fut.failBoard = { BKK_BQ1: coded('errNoApiKey'), FAR: coded('errNoApiKey') };
    assert.deepEqual(await poll(), ['BKK_BS_A,gtfs:bs', '']);
  });
  /* The indexes beside a BKK stop's own board: extra departures. */
  await futarBoard(pair, { mode: 'all' }, async (fut, poll) => {
    fut.boards = { BKK_BQ1: [['BKK_BT_A', 5]] };
    assert.deepEqual(await poll(), ['BKK_BT_A', '']);
    fut.volan = coach;
    await poll();
    fut.volan = null;
    assert.deepEqual(await poll(), ['BKK_BT_A,gtfs:bs', '']);
  });
  /* A Volán or city stop's own index is no extra. */
  for (const stopId of ['volan_1', 'hkir_1', 'szeged:1']) {
    await futarBoard(Object.assign({}, pair, { stopId }), { mode: 'all' }, async (_fut, poll) => {
      assert.deepEqual(await poll(), ['', 'no index here'], stopId);
    });
  }
  /* A Volán card reads the timetables; FUTÁR only adds to them. */
  await futarBoard(pair, { mode: 'volan', volan: coach }, async (fut, poll) => {
    fut.failBoard = { BKK_BQ1: timeout(), FAR: timeout() };
    assert.deepEqual(await poll(), ['gtfs:bs', '']);
  });
});

test('the through-check starts after the first rows are painted; its trips get ride time and GPS', async () => {
  const order = [];
  const through = { fire: null };
  const { src, count } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.armThroughCheck(() => {
        order.push('through-check');
        through.fire = () => o.onFutarUpdate([bus('BKK_T1', 2), bus('BKK_T2', 5, { head: 'Óbuda' })]);
      });
      return [bus('BKK_T1', 2)];
    },
    rideTime: async (_k, tripId) => (tripId === 'BKK_T2' ? 15 : 7),
    transitous: async (rows) => { order.push('fill'); return rows; },
  });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  const done = card.poll(Object.assign({}, src, {
    coachGps: (hass, rows) => { order.push('gps:' + ids(rows)); return src.coachGps(hass, rows); },
  }));
  for (let i = 0; i < 10 && !through.fire; i++) await Promise.resolve();
  /* The sure row is on screen before the check runs; nothing waits on it
     but the fill and the last pass. */
  assert.equal(ids(card.board.rows), 'BKK_T1');
  assert.deepEqual(order, ['gps:BKK_T1', 'through-check']);
  through.fire();
  await done;
  assert.equal(ids(card.board.rows), 'BKK_T1,BKK_T2');
  assert.deepEqual(card.board.rows.map((r) => r.travel), [7, 15]);
  assert.deepEqual(order, ['gps:BKK_T1', 'through-check', 'gps:BKK_T1,BKK_T2']);
  assert.equal(count('transitous'), 0);
  assert.equal(card.phases().at(-1), 'done');
});

test('a poll waiting on the through-check after a failed one shows the spinner, not "no departures"', async () => {
  let fire = null;
  const { src, count } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.armThroughCheck(() => { fire = () => o.onFutarUpdate([bus('BKK_BAE_T1', 10)]); });
      return [];
    },
  });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), {
    apiKey: 'k', board: { rows: [bus('motis:old', 5)], filled: true, banner: new Error('BKK timeout') },
  });
  const done = card.poll(src);
  for (let i = 0; i < 10 && !fire; i++) await Promise.resolve();
  assert.equal(card.phases().at(-1), 'waiting');
  /* An empty list before the check answers is no empty board: no fill. */
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(count('transitous'), 0);
  assert.deepEqual([ids(card.board.rows), card.board.banner, card.board.loading, card.board.filled], ['', '', true, false]);
  fire();
  await done;
  assert.equal(ids(card.board.rows), 'BKK_BAE_T1');
  assert.equal(card.board.loading, false);
  assert.equal(count('transitous'), 0);
});

test('GTFS rows painted before FUTÁR answers keep the last poll’s FUTÁR rows', async () => {
  let release = null;
  const { src } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.onPartial([Object.assign(bus('gtfs:820', 15), { label: '820', vehicle: 'coach', source: 'gtfs' })]);
      await new Promise((r) => { release = r; });
      return [bus('BKK_800', 10, { label: '800' }), Object.assign(bus('gtfs:820', 15), { label: '820', vehicle: 'coach' })];
    },
  });
  const card = screen(Object.assign({ volan: true, apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board: { rows: [bus('BKK_800', 10, { label: '800' })] } });
  const done = card.poll(src);
  for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
  assert.equal(card.phases()[0], 'partial');
  assert.equal(ids(card.board.rows), 'BKK_800,gtfs:820');
  release();
  await done;
  assert.equal(ids(card.board.rows), 'BKK_800,gtfs:820');
});

test('the timetable is painted while mavplusz.hu answers on a first load only, not over its rows still due', async () => {
  const late = (extra) => bus('gtfs:2', 0, Object.assign({
    label: '2', source: 'mavplusz', sched: T0 - 270, dep: T0 + 30, delay: 300, plannerLive: true,
  }, extra));
  const timetable = () => [bus('gtfs:27', 3, { label: '27', source: 'gtfs' })];
  const run = async (board, planned) => {
    const { src } = sources({
      timetables: async (_k, _s, _r, _d, o) => {
        o.onPartial(timetable());
        return planned || timetable();
      },
    });
    const card = screen(Object.assign({ helyi: true, city: 'pecs' }, KELENFOLD), { board });
    await card.poll(src);
    return card;
  };
  /* The late 2 leaves the timetable (its time is past), not the card. */
  const next = await run({ rows: [late()] }, [late(), ...timetable()]);
  assert.ok(!next.phases().includes('partial'), JSON.stringify(next.phases()));
  assert.ok(next.shown.every((b) => ids(b.rows).startsWith('gtfs:2')), JSON.stringify(next.shown.map((b) => ids(b.rows))));
  assert.equal(next.board.rows[0].delay, 300);
  /* A planner that cannot answer this time leaves the timetable. */
  assert.equal(ids((await run({ rows: [late()] })).board.rows), 'gtfs:27');
  for (const board of [{ rows: [], loading: true }, { rows: [late({ dep: T0 - 3600 })] }, { rows: [late()], filled: true }]) {
    assert.equal((await run(board)).phases()[0], 'partial', JSON.stringify(board));
  }
});

test('mavplusz.hu’s new delays are painted on a Volán card at a BKK stop while FUTÁR still answers', async () => {
  const names = ['hasPlannerBoard', 'plannerGtfsRows', 'plannerRowsGeo'];
  const keep = Object.fromEntries(names.map((k) => [k, BkkLib[k]]));
  const coach = (dep, source) => bus('gtfs:bv', dep, { label: '800', vehicle: 'coach', source, sched: T0 + 300 });
  const pair = Object.assign({}, FUTAR_PAIR, { routeIds: [] });
  let late = 5;
  let release = null;
  let hold = null;
  try {
    await futarBoard(pair, { mode: 'volan', volan: () => [coach(5, 'gtfs')], volanIndex: async () => ({}) }, async (fut, poll, card) => {
      BkkLib.hasPlannerBoard = () => true;
      BkkLib.plannerRowsGeo = (_idx, rows) => rows;
      BkkLib.plannerGtfsRows = async () => [coach(late, 'mavplusz')];
      const fetch = BkkLib.fetch;
      BkkLib.fetch = async (...args) => { await hold; return fetch(...args); };
      await poll();
      card.shown.length = 0;
      late = 12;
      hold = new Promise((r) => { release = r; });
      const done = poll();
      await new Promise((r) => setTimeout(r, 10));
      const painted = card.shown.map((b) => [b.phase, (b.rows[0].dep - T0) / 60]);
      release();
      await done;
      /* The timetable's own +5 is not painted before it. */
      assert.deepEqual(painted, [['partial', 12]]);
      assert.equal((card.board.rows[0].dep - T0) / 60, 12);
    });
  } finally {
    Object.assign(BkkLib, keep);
  }
});

test('each poll carries the last list’s ride time and coach position over to the new rows', async () => {
  const fix = T0 - 30;
  const before = [
    bus('BKK_AZX_T1', 5, { travel: 12, travelSched: 11 }),
    { tripId: 'gtfs:azx', label: '1300', vehicle: 'coach', rawType: 'BUS', dep: T0 + 400, sched: T0 + 400, travel: 20, lat: 47.2, lon: 18.4, gpsAt: fix },
    { tripId: 'motis:azy', label: '1400', vehicle: 'coach', rawType: 'BUS', dep: T0 + 500, sched: T0 + 500, lat: 47.3, lon: 18.5 },
  ];
  /* The GPS and ride-time lookups have not answered yet when the rows paint. */
  const hold = new Promise(() => {});
  const { src } = sources({
    timetables: async () => [
      bus('BKK_AZX_T1', 5),
      { tripId: 'gtfs:azx', label: '1300', vehicle: 'coach', rawType: 'BUS', dep: T0 + 400, sched: T0 + 400, travel: 20 },
      { tripId: 'motis:azy', label: '1400', vehicle: 'coach', rawType: 'BUS', dep: T0 + 500, sched: T0 + 500 },
    ],
    coachGps: () => hold,
  });
  const card = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k', board: { rows: before } });
  card.poll(src);
  for (let i = 0; i < 20 && !card.shown.some((b) => b.phase === 'board'); i++) await Promise.resolve();
  const [t1, coach, motis] = card.board.rows;
  assert.notEqual(t1, before[0]);
  assert.equal(t1.travel, 11);
  assert.deepEqual([coach.lat, coach.lon, coach.gpsCarried, coach.gpsAt], [47.2, 18.4, true, fix]);
  /* A position without its fix time is stamped with the poll's clock. */
  assert.deepEqual([motis.lat, motis.gpsCarried, motis.gpsAt], [47.3, true, T0]);
});

test('a reload since the poll started drops its results and stops its requests', async () => {
  let answer = null;
  const { src, count } = sources({
    elvira: () => new Promise((r) => { answer = r; }),
    transitous: async () => [bus('motis:late', 5)],
  });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS });
  const done = card.poll(src);
  for (let i = 0; i < 10 && !card.shown.length; i++) await Promise.resolve();
  assert.deepEqual(card.phases(), ['listed']);
  card.gen.now += 1;
  answer({ rows: [ic('849', '849', 'TÓPART', 20)], error: '', detail: '' });
  await done;
  assert.deepEqual(card.phases(), ['listed']);
  assert.equal(ids(card.board.rows), '');
  assert.equal(count('transitous') + count('coachGps') + count('rideTime'), 0);
  /* A through-check that answers after the reload paints nothing. */
  let fire = null;
  const t = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.armThroughCheck(() => { fire = () => o.onFutarUpdate([bus('BKK_T9', 9)]); });
      return [bus('BKK_T1', 2)];
    },
  });
  const other = screen(Object.assign({ apiKey: 'k' }, KELENFOLD), { apiKey: 'k' });
  const run = other.poll(t.src);
  for (let i = 0; i < 10 && !fire; i++) await Promise.resolve();
  const seen = other.shown.length;
  other.gen.now += 1;
  fire();
  await run;
  assert.equal(other.shown.length, seen);
  assert.equal(ids(other.board.rows), 'BKK_T1');
});

test('a place as origin has no board of its own', async () => {
  const { src, count } = sources();
  const card = screen({ stopId: 'geo:47.5,19.0', stopKind: 'place', stopName: 'Itthon', destKey: 'x', destName: 'X' }, { board: { rows: [bus('BKK_T1', 2)], banner: new Error('old') } });
  await card.poll(src);
  assert.deepEqual(card.phases(), ['place']);
  assert.deepEqual([ids(card.board.rows), card.board.banner], ['', '']);
  assert.equal(count('timetables'), 0);
});

/* The ELVIRA source (elviraSource): one per page, shared by every MÁV
   card and the planner. */
function elvira(answer, resolve) {
  const sent = [];
  const warns = [];
  const clock = { ms: T0 * 1000 };
  const source = elviraSource({
    call: async (_hass, data) => {
      sent.push(data);
      const a = typeof answer === 'function' ? answer(data) : answer;
      if (a instanceof Error || (a && a.reject)) throw (a.reject || a);
      return a;
    },
    now: () => clock.ms,
    warn: (...args) => warns.push(args.map(String).join(' ')),
    resolve: resolve || (async () => { throw new Error('every stop here has its station code'); }),
  });
  const ask = (destId, opts) => source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_005501024', destId || 'BKK_005503269', 60, 'Székesfehérvár', opts || {});
  return { source, sent, warns, clock, ask };
}

test('ELVIRA is not asked without the elvira_between service', async () => {
  const e = elvira({ response: { departures: [] } });
  const board = await e.source.board(NO_INDEXES, { states: {}, services: { hungarian_transport: { futar: {} } } }, 'BKK_005501024', 'BKK_005503269', 60, '', {});
  assert.deepEqual([board.error, e.sent.length], ['', 0]);
});

test('a failed ELVIRA call is asked again; three failed poll rounds pause it for minutes and warn once', async () => {
  let fail = true;
  const e = elvira(() => (fail ? new Error('unavailable') : { response: { departures: [{ tripId: 'elvira:1' }] } }));
  const poll = () => { e.clock.ms += 20000; return e.ask(); };
  assert.equal((await poll()).error, 'elvira_call_failed');
  await poll();
  assert.equal(e.sent.length, 2);
  await poll();
  const paused = await poll();
  assert.equal(e.sent.length, 3);
  assert.deepEqual([paused.error, paused.detail], ['elvira_call_failed', 'unavailable']);
  e.clock.ms += 4 * 60000;
  await poll();
  assert.equal(e.sent.length, 4);
  e.clock.ms += 4 * 60000;
  fail = false;
  const back = await poll();
  assert.deepEqual([back.error, back.rows.length, e.warns.length], ['', 1, 1]);
});

test('MÁV cards failing in one moment are one failed round; timeouts are no strike at all', async () => {
  let fail = true;
  const e = elvira(() => (fail ? { reject: { code: 'unknown_error', message: 'Connection lost' } } : { response: { departures: [{ tripId: 'elvira:1' }] } }));
  const pairs = ['BKK_005503269', 'BKK_005510009', 'BKK_005510017'];
  const pollAll = () => Promise.all(pairs.map((d) => e.ask(d)));
  const dropped = await pollAll();
  assert.ok(dropped.every((b) => b.error === 'elvira_call_failed' && b.detail === 'Connection lost'));
  e.clock.ms += 20000;
  fail = false;
  const before = e.sent.length;
  const back = await pollAll();
  assert.equal(e.sent.length - before, 3);
  assert.ok(back.every((b) => b.error === '' && b.rows.length === 1));
  fail = true;
  for (let round = 0; round < 3; round++) {
    e.clock.ms += 20000;
    await pollAll();
  }
  const asked = e.sent.length;
  e.clock.ms += 20000;
  await pollAll();
  assert.equal(e.sent.length, asked, 'paused for every card');
  const timeout = Object.assign(new Error('elvira_between did not answer in time'), { code: 'elvira_timeout' });
  const t = elvira(() => timeout);
  for (let round = 0; round < 4; round++) {
    t.clock.ms += 20000;
    assert.equal((await t.ask()).error, 'elvira_timeout');
  }
  assert.equal(t.sent.length, 4);
});

test('an ELVIRA outage warns once per station pair; rate limits neither warn nor end it', async () => {
  let answer = { response: { departures: [], error: 'elvira_unavailable', detail: 'HTTP 503' } };
  const e = elvira(() => answer);
  const first = await e.ask();
  await e.ask();
  assert.deepEqual([first.rows.length, first.error, first.detail], [0, 'elvira_unavailable', 'HTTP 503']);
  assert.equal(e.warns.length, 1);
  assert.match(e.warns[0], /elvira_unavailable \(HTTP 503\)/);
  assert.equal(e.sent.length, 2, 'an error payload is an answer: no pause');
  answer = { response: { departures: [{ label: 'IC 712' }] } };
  assert.equal((await e.ask()).rows[0].label, 'IC 712');
  answer = { response: { departures: [], error: 'elvira_unavailable', detail: 'TimeoutError' } };
  await e.ask();
  assert.equal(e.warns.length, 2);
  await e.ask('BKK_005517228');
  assert.equal(e.warns.length, 3, 'each pair has its own outage');
  answer = { response: { departures: [], error: 'elvira_rate_limited', detail: 'rate limited' } };
  const limited = await e.ask();
  answer = { response: { departures: [], error: 'elvira_unavailable', detail: 'TimeoutError' } };
  await e.ask();
  assert.deepEqual([limited.error, e.warns.length], ['elvira_rate_limited', 3]);
  /* dest_error: the destination's board, or the origin's of tomorrow. The
     answer does not say which, so the banner names no station. */
  answer = { response: { departures: [{ tripId: 'elvira:2' }], dest_error: 'elvira_unavailable' } };
  const dest = await e.ask();
  assert.deepEqual([dest.rows.length, dest.error, dest.detail], [1, 'elvira_unavailable', 'elvira_unavailable']);
});

test('elvira_between gets a planned time as at, and a destination name cut to 100 characters', async () => {
  const e = elvira({ response: { departures: [] } });
  const later = T0 + 10 * 3600;
  await e.ask(null, { at: later });
  await e.ask(null, { at: later - 11 * 3600 });
  await e.ask();
  assert.equal(e.sent[0].at, later);
  assert.ok(!('at' in e.sent[1]) && !('at' in e.sent[2]));
  const longName = 'Székesfehérvár '.repeat(10);
  await e.source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_005501024', 'BKK_005503269', 60, longName, {});
  assert.equal(e.sent[3].dest_name, longName.slice(0, 100));
});

test('a stop without a station code says so; a station search that failed is not that', async () => {
  const codes = { Győr: '', Győrkeresx: null };
  const asked = [];
  const e = elvira({ response: { departures: [] } }, async (ix, _key, _id, name) => {
    asked.push(ix);
    return codes[name];
  });
  const noCode = await e.source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_005501024', '', 60, 'Győr', {});
  const failed = await e.source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_005501024', 'BKK_F0GYRX', 60, 'Győrkeresx', {});
  assert.ok(asked.length === 2 && asked.every((ix) => ix === NO_INDEXES));
  assert.deepEqual([noCode.error, noCode.detail], ['no_code', 'Győr']);
  assert.deepEqual([failed.error, failed.detail], ['code_search_failed', 'Győrkeresx']);
  assert.equal(e.sent.length, 0);
});

/* Issue #121: FUTÁR names some halts with a pole suffix (Erdőkertes is
   BKK_005510579_0, its area BKK_CS005510579_0, both picked by the MÁV
   editor). The code is the nine digits before it: the board asks ELVIRA
   with it, not "no station code". */
test('a FUTÁR station id with a pole suffix still carries its ELVIRA code (Erdőkertes, #121)', async () => {
  const e = elvira({ response: { departures: [] } });
  const fromArea = await e.source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_CS005510579_0', 'BKK_005510009', 60, 'Budapest-Nyugati',
    { originName: 'Erdőkertes' });
  const fromPole = await e.source.board(NO_INDEXES, ELVIRA_HASS, 'BKK_005510579_0', 'BKK_005510009', 60, 'Budapest-Nyugati',
    { originName: 'Erdőkertes' });
  assert.deepEqual([fromArea.error, fromPole.error], ['', '']);
  assert.deepEqual(e.sent.map((d) => [d.origin_code, d.dest_code]),
    [['005510579', '005510009'], ['005510579', '005510009']]);
  assert.equal(BkkLib.elviraStationCode('hu-mav_005501289_4'), '005501289');
  /* Transitous's ids since the end of 2026: MÁV's agency before the code. */
  assert.equal(BkkLib.elviraStationCode('hu-mav_1:005513748'), '005513748');
  assert.equal(BkkLib.elviraStationCode('hu-mav_1:005501024_0'), '005501024');
  assert.equal(BkkLib.elviraStationCode('hu-mav_x:005501024'), '');
  /* Still nine digits exactly, and only behind a station prefix. */
  assert.equal(BkkLib.elviraStationCode('BKK_0055105790_0'), '');
  assert.equal(BkkLib.elviraStationCode('005510579_0'), '');
  assert.equal(BkkLib.elviraStationCode('volan_777770_1'), '');
});

test('an elvira_between call that never answers ends at the card’s own timeout, as elvira_timeout', async () => {
  const hung = { connection: { sendMessagePromise: () => new Promise(() => {}) } };
  const keep = BkkLib._elviraTimeoutMs;
  BkkLib._elviraTimeoutMs = 5;
  try {
    await assert.rejects(BkkLib._elviraCall(hung, {}), (err) => err.code === 'elvira_timeout');
  } finally {
    BkkLib._elviraTimeoutMs = keep;
  }
});

test('ELVIRA is asked through the integration’s own service, with a response', async () => {
  const sent = [];
  const hass = { connection: { sendMessagePromise: async (msg) => { sent.push(msg); return { response: { departures: [] } }; } } };
  await BkkLib._elviraCall(hass, { origin_code: '005501024' });
  assert.deepEqual(sent, [{
    type: 'call_service', domain: 'hungarian_transport', service: 'elvira_between',
    service_data: { origin_code: '005501024' }, return_response: true,
  }]);
});

/* The Transitous fill (fillTransitousIfEmpty): what it asks the
   volunteer-run service for, and how often. */

/* A clean fill state, Date.now standing at ms, and transitousDepartures
   answering answer() and counting. */
function fillBench(answer) {
  const keep = { transitousDepartures: BkkLib.transitousDepartures, now: Date.now };
  const bench = { asked: 0, ms: T0 * 1000 };
  [BkkLib._transitousEmptyAt, BkkLib._transitousFailed, BkkLib._transitousFilled, BkkLib._transitousFillInflight]
    .forEach((m) => m.clear());
  Date.now = () => bench.ms;
  BkkLib.transitousDepartures = async () => { bench.asked += 1; return answer(); };
  bench.restore = () => {
    BkkLib.transitousDepartures = keep.transitousDepartures;
    Date.now = keep.now;
    [BkkLib._transitousEmptyAt, BkkLib._transitousFailed, BkkLib._transitousFilled, BkkLib._transitousFillInflight]
      .forEach((m) => m.clear());
  };
  return bench;
}
const FILL_FROM = { id: 'szfv:1', name: 'Kossuth tér' };
const FILL_TO = { key: 'piac', name: 'Piac' };
const FILL_OPTS = { mode: 'helyi', minutesAfter: 60 };

test('a fill that found departures serves the polls of the next two minutes without asking again', async () => {
  const bench = fillBench(() => [bus('motis:hu-x_12', 10), bus('motis:hu-x_13', 25)]);
  try {
    const polls = [];
    for (let i = 0; i < 3; i += 1) {
      bench.ms = (T0 + i * 45) * 1000;
      polls.push(await BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS));
    }
    assert.equal(bench.asked, 1);
    assert.deepEqual(polls.map(ids), Array(3).fill('motis:hu-x_12,motis:hu-x_13'));
    /* Each poll has row objects of its own to write ride times onto. */
    assert.notEqual(polls[0][0], polls[1][0]);
    /* After the two minutes it asks again. */
    bench.ms = (T0 + 121) * 1000;
    await BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS);
    assert.equal(bench.asked, 2);
  } finally {
    bench.restore();
  }
});

test('a kept fill whose departures have all left asks again, and another pair is no hit', async () => {
  const bench = fillBench(() => [bus('motis:hu-x_12', -5)]);
  try {
    await BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS);
    await BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS);
    assert.equal(bench.asked, 2);
    await BkkLib.fillTransitousIfEmpty([], FILL_FROM, { key: 'vasutallomas', name: 'Vasútállomás' }, FILL_OPTS);
    assert.equal(bench.asked, 3);
  } finally {
    bench.restore();
  }
});

test('three cards filling the same pair at once share one plan', async () => {
  const bench = fillBench(() => [bus('motis:hu-x_12', 10)]);
  try {
    const got = await Promise.all([1, 2, 3].map(() => BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS)));
    assert.equal(bench.asked, 1);
    assert.deepEqual(got.map(ids), Array(3).fill('motis:hu-x_12'));
    assert.equal(BkkLib._transitousFillInflight.size, 0);
  } finally {
    bench.restore();
  }
});

test('three cards failing at once pause the pair a minute and a half, not six minutes', async () => {
  const bench = fillBench(() => null);
  try {
    const got = await Promise.all([1, 2, 3].map(() => BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS)));
    assert.deepEqual(got, [null, null, null]);
    const key = BkkLib._transitousFillKey(FILL_FROM, FILL_TO, FILL_OPTS);
    assert.equal(BkkLib._transitousFailed.get(key).wait, 90 * 1000);
    /* Failures within one round count once, however they come in; the
       next round's doubles the pause. */
    BkkLib._transitousFillFailed(key);
    BkkLib._transitousFillFailed(key);
    assert.equal(BkkLib._transitousFailed.get(key).wait, 90 * 1000);
    bench.ms += 91 * 1000;
    assert.equal(await BkkLib.fillTransitousIfEmpty([], FILL_FROM, FILL_TO, FILL_OPTS), null);
    assert.equal(BkkLib._transitousFailed.get(key).wait, 180 * 1000);
    assert.equal(bench.asked, 2);
  } finally {
    bench.restore();
  }
});

test('a city board without stop coordinates fills from its GTFS stop’s coordinates and its town', async () => {
  const keep = { cityDepartures: BkkLib.cityDepartures, fillTransitousIfEmpty: BkkLib.fillTransitousIfEmpty };
  const asked = [];
  BkkLib.cityDepartures = async () => [];
  BkkLib.fillTransitousIfEmpty = async (rows, origin, dest) => {
    if (rows.length) return rows;
    asked.push([origin, dest]);
    return [];
  };
  const town = { i: 0, id: 'szfv', name: 'Székesfehérvár — helyi' };
  const stop = { id: 'szfv:1', name: 'Kossuth tér', op: 0, lat: 47.19, lon: 18.41 };
  const cityIx = { ops: [town], stops: [stop], byId: new Map([['szfv:1', stop]]) };
  let loads = 0;
  const indexes = Object.assign({}, NO_INDEXES, { city: async () => { loads += 1; return cityIx; } });
  const cfg = {
    helyi: true, city: 'szfv', stopId: 'szfv:1', stopName: 'Kossuth tér', destKey: 'piac', destName: 'Piac', routeIds: [],
  };
  try {
    const src = BkkLib.boardSources(BkkLib.cardContext({ cfg: () => cfg, indexes: () => indexes }));
    await src.transitous([], { id: 'szfv:1', name: 'Kossuth tér' }, { key: 'piac', name: 'Piac', id: '' }, { mode: 'helyi' });
    const [origin, dest] = asked[0];
    assert.deepEqual([origin.lat, origin.lon, origin.area], [47.19, 18.41, 'Székesfehérvár']);
    /* The destination by name only: no coordinates, but the board's town. */
    assert.deepEqual([dest.lat, dest.area], [undefined, 'Székesfehérvár']);
    /* A board with rows of its own asks nothing. */
    const before = loads;
    const own = [bus('gtfs:1', 5)];
    assert.equal(await src.transitous(own, origin, dest, { mode: 'helyi' }), own);
    assert.equal(loads, before);
    assert.equal(asked.length, 1);
    /* A Volán board's stop names carry their town: passed on as they are. */
    const volan = BkkLib.boardSources(BkkLib.cardContext({ cfg: () => ({ volan: true }), indexes: () => indexes }));
    const bare = { id: 'volan_1', name: 'Győr, autóbusz-állomás' };
    await volan.transitous([], bare, FILL_TO, { mode: 'volan' });
    assert.equal(asked[1][0], bare);
  } finally {
    Object.assign(BkkLib, keep);
  }
});

/* A feed whose calendar ended is left out of the index (Kaposvár, December
   2026), and a card of that city stays: its board looked its stop up in
   every city, and showed Pécs's buses. */
const GONE_CITY = {
  v: 29,
  s: [['pecs:38401', 'Autóbusz-állomás', '38401', 0], ['pecs:2', 'Kertváros', '2', 0], ['szeged:3', 'Autóbusz-állomás', '3', 1]],
  g: [4606000, 1823000, 4604000, 1821000, 4625000, 2014000],
  o: [['pecs', 'Pécs — Tüke Busz'], ['szeged', 'Szeged — SZKT']],
  c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
  t: [[0, '3', [0, 1], [0, 5], 3, -1, 'p1']],
};
const kaposvarBoard = async (raw, run) => {
  const keep = { fetch: BkkLib._fetchIndexBytes, geo: BkkLib.transitousGeocode, get: BkkLib.transitousFetch };
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  try {
    const idx = await BkkLib._loadGtfsIndex('http://x/city-index.json?v=20261227', 'errCityHttp', 'errCityGunzip');
    await run(idx, Object.assign({}, NO_INDEXES, { city: async () => idx }));
  } finally {
    Object.assign(BkkLib, { _fetchIndexBytes: keep.fetch, transitousGeocode: keep.geo, transitousFetch: keep.get });
  }
};

test('a card of a city the index lacks finds no stop, departure or destination of another city', async () => {
  const day = BkkLib.volanDay(0);
  const at = Math.max(0, day.mins + 10);
  const raw = Object.assign({}, GONE_CITY, { t: [[0, '3', [0, 1], [at, at + 5], 3, -1, 'p1']] });
  await kaposvarBoard(raw, async (idx, ix) => {
    const gone = { id: 'kaposvar:720886', name: 'Autóbusz-állomás' };
    assert.equal(BkkLib.opIx(idx, 'kaposvar'), -1);
    assert.equal(BkkLib.volanMatchStop(idx, gone, -1), null);
    assert.deepEqual(BkkLib.cityStopIndexes(idx, gone, -1), []);
    assert.deepEqual(await BkkLib.departures(ix, '', gone.id, [], null,
      { mode: 'helyi', city: 'kaposvar', originName: gone.name, minutesAfter: 60, deferGps: true }), []);
    assert.deepEqual((await BkkLib.cityReachableDests(ix, gone, 'kaposvar')).dests, []);
    /* The other city's own card is as it was. */
    assert.deepEqual((await BkkLib.departures(ix, '', 'pecs:38401', [], null,
      { mode: 'helyi', city: 'pecs', originName: gone.name, minutesAfter: 60, deferGps: true })).map((r) => r.label), ['3']);
  });
});

test('the stop search of a city the index lacks offers no other city’s stops', async () => {
  await kaposvarBoard(GONE_CITY, async (_idx, ix) => {
    const names = async (q, city) => (await BkkLib.searchStops(ix, '', q, 'helyi', city)).map((s) => s.id);
    assert.deepEqual(await names('Autóbusz', 'kaposvar'), []);
    assert.deepEqual(await names('', 'kaposvar'), []);
    assert.deepEqual(await names('Autóbusz', 'pecs'), ['pecs:38401']);
  });
});

test('a city board Transitous fills is looked up in its own town only, also one the index lacks', async () => {
  await kaposvarBoard(GONE_CITY, async (_idx, ix) => {
    const cfg = { helyi: true, city: 'kaposvar', stopId: 'kaposvar:720886', stopName: 'Autóbusz-állomás', routeIds: [] };
    const src = BkkLib.boardSources(BkkLib.cardContext({ cfg: () => cfg, indexes: () => ix }));
    const queries = [];
    const plans = [];
    let hits = [{ id: 'hu-pecs_38401', name: 'Autóbusz-állomás', lat: 46.06, lon: 18.23, areas: [{ name: 'Pécs' }] }];
    BkkLib.transitousGeocode = async (q) => { queries.push(q); return hits; };
    BkkLib.transitousFetch = async (_path, params) => { plans.push(params.fromPlace); return { itineraries: [] }; };
    const from = { id: cfg.stopId, name: cfg.stopName };
    const to = { id: 'kaposvar:632229', key: 'kórház', name: 'Kórház' };
    assert.deepEqual(await src.transitous([], from, to, { mode: 'helyi', minutesAfter: 61 }), []);
    assert.deepEqual(plans, []);
    assert.ok(queries.indexOf('Autóbusz-állomás kaposvar') >= 0);
    hits = hits.concat({ id: 'hu-kaposvar_1', name: 'Autóbusz-állomás', lat: 46.35416, lon: 17.79016, areas: [{ name: 'Kaposvár' }] });
    await src.transitous([], from, to, { mode: 'helyi', minutesAfter: 62 });
    assert.deepEqual(plans, ['46.35416,17.79016']);
  });
});

test('on a card of every operator a city stop is a coach stop of its own town only', async () => {
  const volan = (names) => Object.assign({}, GONE_CITY, {
    s: names.map((name, i) => [`hkir_10000${i}`, name, `10000${i}`]), g: names.flatMap(() => [4600000, 1800000]), o: undefined, t: [],
  });
  const pecs = { id: 'pecs:38401', name: 'Autóbusz-állomás' };
  await kaposvarBoard(volan(['Fót, autóbusz-állomás', 'Pécs, autóbusz-állomás']), async (idx) => {
    assert.equal((BkkLib.volanMatchStop(idx, pecs, null) || {}).name, 'Pécs, autóbusz-állomás');
    /* A stop saved by name alone has no town to go by. */
    assert.equal((BkkLib.volanMatchStop(idx, { name: pecs.name }, null) || {}).name, 'Fót, autóbusz-állomás');
  });
  await kaposvarBoard(volan(['Fót, autóbusz-állomás']), async (idx) => {
    assert.equal(BkkLib.volanMatchStop(idx, pecs, null), null);
  });
});

/* Debrecen, December 2026: line 33 calls at "Nagymacs. vasútállomás" and
   three minutes on at "Nagymacs", 1.3 km away. Both fold to "nagymacs". */
test('a city stop and its "… vasútállomás" namesake are two stops, on the board and in the editor', async () => {
  const at = Math.max(0, BkkLib.volanDay(0).mins + 10);
  const raw = {
    v: 29,
    s: [['debrecen:SP428', 'Nagymacs', 'SP428', 0], ['debrecen:SP431', 'Nagymacs. vasútállomás', 'SP431', 0],
      ['debrecen:SP432', 'Nagymacs. vasútállomás', 'SP432', 0], ['debrecen:SP9', 'Segner tér', 'SP9', 0]],
    g: [4760000, 2150000, 4761000, 2151000, 4761010, 2151010, 4753000, 2162000],
    o: [['debrecen', 'Debrecen — DKV']],
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    t: [[0, '33', [0, 2, 3], [at, at + 3, at + 28], 3, -1, 'in'], [0, '33', [1, 0, 3], [at + 5, at + 8, at + 40], 3, -1, 'out']],
  };
  await kaposvarBoard(raw, async (idx, ix) => {
    const deps = (id, name) => BkkLib.cityDepartures(ix, id, { key: 'segner tér', name: 'Segner tér' }, name, 'debrecen', 60)
      .then((rows) => rows.map((r) => [r.gtfs.fromName, Number(r.tripId.split(':')[3]) - at, r.travel]));
    const station = [['Nagymacs. vasútállomás', 3, 25], ['Nagymacs. vasútállomás', 5, 35]];
    assert.deepEqual(await deps('debrecen:SP428', 'Nagymacs'), [['Nagymacs', 0, 28], ['Nagymacs', 8, 32]]);
    assert.deepEqual(await deps('debrecen:SP431', 'Nagymacs. vasútállomás'), station);
    assert.deepEqual(await deps('debrecen:SP432', 'Nagymacs. vasútállomás'), station);
    assert.deepEqual(await deps('', 'Nagymacs. vasútállomás'), station);
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'debrecen:SP432', name: 'Nagymacs. vasútállomás' }, 0), idx.stops[2]);
    assert.deepEqual((await BkkLib.searchStops(ix, '', '', 'helyi', 'debrecen')).map((s) => s.id),
      ['debrecen:SP428', 'debrecen:SP431', 'debrecen:SP9']);
  });
});

/* Kiskunhalas, line 4: Szénás u. at 05:30 and again at 06:12, the school at
   06:29. The board had the 05:30 alone until it had left. */
test('a loop trip is listed at each of its departures from the stop, once for both sides of a street', async () => {
  const at = Math.max(0, BkkLib.volanDay(0).mins + 10);
  const raw = {
    v: 29,
    s: [['kiskunhalas:A1', 'Szénás u.', 'A1', 0], ['kiskunhalas:A2', 'Szénás u.', 'A2', 0], ['kiskunhalas:B', 'Kórház', 'B', 0],
      ['kiskunhalas:C', 'Felsővárosi Iskola', 'C', 0], ['kiskunhalas:D', 'Buszállomás', 'D', 0]],
    g: [4643000, 1948000, 4643010, 1948010, 4644000, 1949000, 4645000, 1950000, 4642000, 1947000],
    o: [['kiskunhalas', 'Kiskunhalas — helyi']],
    c: [['1111111', '20200101', '20991231'], ['1111111', '20200101', '20991231']], a: [[], []], r: [[], []],
    /* The trip filed under two calendars: its copy's call across the street
       is no departure either. */
    t: ['KHL_T_4', 'KHL_T_4b'].map((id, sv) => (
      [sv, '4', [0, 1, 2, 0, 3, 0, 4], [at, at + 2, at + 20, at + 42, at + 59, at + 70, at + 80], 3, -1, id])),
  };
  await kaposvarBoard(raw, async (_idx, ix) => {
    const listed = (dest) => BkkLib.cityDepartures(ix, 'kiskunhalas:A1', dest, 'Szénás u.', 'kiskunhalas', 120);
    const minutes = (rows) => rows.map((r) => [Math.round((r.sched - rows[0].sched) / 60), r.travel]);
    const school = await listed({ key: 'felsővárosi iskola', name: 'Felsővárosi Iskola' });
    assert.deepEqual(minutes(school), [[0, 59], [42, 17]]);
    assert.equal(new Set(school.map((r) => r.tripId)).size, 2);
    assert.deepEqual(minutes(await listed(null)), [[0, null], [42, null], [70, null]]);
    /* mavplusz.hu lists the trip at each call too: each on its own row, a
       call the timetable lists as one with the first on no row. */
    const planned = [0, 2, 42].map((min) => ({
      trip_id: 'kiskunhalas:KHL_T_4', date: school[0].rt.date, route: '4', sched: school[0].sched + min * 60,
      dep: school[0].sched + min * 60, stop: 'kiskunhalas:A1', at_origin: true,
    }));
    const look = { color: '', text: '', vehicle: 'bus', rawType: 'BUS' };
    const joined = (list) => BkkLib.mergePlannerGtfs(list, school, look, null, 40).map((r) => r.tripId);
    assert.deepEqual(joined(planned), school.map((r) => r.tripId));
    assert.deepEqual(joined(planned.slice(2)), [school[1].tripId]);
  });
});

/* Székesfehérvár, vasútállomás: line 34 calls at stand 13 and a minute later
   at stand 11, both the card's stop. Every such bus was listed twice. */
test('a trip the planner lists at two stands of the station is one departure', () => {
  const at = (Math.floor(T0 / 60) + 10) * 60;
  const look = { color: '', text: '', vehicle: 'bus', rawType: 'BUS' };
  const row = (min, stand, extra) => Object.assign({
    trip_id: 'szfvar:t34', date: '20261231', route: '34', sched: at + min * 60, dep: at + min * 60 + 60,
    stop: 'szfvar:' + stand, platform: stand, at_origin: true, realtime: true,
  }, extra);
  const timetable = [{ tripId: 'gtfs:34', source: 'gtfs', label: '34', sched: at, dep: at, rt: { trip: 't34', date: '20261231' } }];
  const merged = (rows, gtfs) => BkkLib.mergePlannerGtfs(rows, gtfs, look, null, 40, T0, ['szfvar:13', 'szfvar:11'])
    .map((r) => [r.tripId, r.platform, Math.round((r.sched - at) / 60)]);
  assert.deepEqual(merged([row(0, '13'), row(1, '11')], timetable), [['gtfs:34', '13', 0]]);
  /* The planner's own trip, which the timetable has no row of. */
  assert.deepEqual(merged([row(0, '13'), row(1, '11')], []), [['mavplusz:szfvar:t34:20261231', '13', 0]]);
  /* The loop's next round is another departure, as are another trip's and
     the same trip's on the next day. */
  assert.equal(merged([row(0, '13'), row(1, '11'), row(42, '13')], timetable).length, 2);
  assert.equal(merged([row(0, '13'), row(1, '11', { trip_id: 'szfvar:t35' })], []).length, 2);
  assert.equal(merged([row(0, '13'), row(1, '11', { date: '20270101' })], []).length, 2);
  /* A pole elsewhere, left out, does not hide the card's own. */
  assert.deepEqual(merged([row(0, '99', { at_origin: false }), row(1, '11')], []).map((r) => r[1]), ['11']);
});

/* A BKK stop whose card reads the Volán timetable too: the coach listed
   first by its timetable, then by FUTÁR, 8 minutes late. */
test('a late coach stays late when FUTÁR’s trip lands on its timetable row', async () => {
  const at = (Math.floor(T0 / 60) + 10) * 60;
  const coach = (id, source, delay) => bus(id, 0, {
    label: '800', head: 'Esztergom', source, vehicle: 'coach', rawType: 'COACH', sched: at, dep: at + delay, delay,
  });
  const { src } = sources({
    timetables: async (_k, _s, _r, _d, o) => {
      o.armThroughCheck(() => o.onFutarUpdate([coach('BKK_VP1', 'futar', 480)]));
      return [coach('gtfs:1', 'gtfs', 0)];
    },
  });
  const card = screen(KELENFOLD, { mode: 'all', apiKey: 'k' });
  await card.poll(src);
  assert.deepEqual(card.board.rows.map((r) => [r.tripId, r.source, r.delay, r.dep - at]), [['BKK_VP1', 'futar', 480, 480]]);
});

/* Bátonyterenye, Volánbusz telephely: a stand 668 m from the stop. */
test('a call at a stand far from its stop is placed at the stand', async () => {
  const raw = {
    v: 29,
    s: [['hkir_1', 'Bátonyterenye, telephely', '1'], ['hkir_2', 'Salgótarján', '2']],
    g: [4798000, 1983000, 4810000, 1980000],
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    t: [[0, '3166', [0, 1], [600, 630], 3, -1, 'a', [[], [], [], [0, 1]]], [0, '3166', [0, 1], [660, 690], 3, -1, 'b']],
    pp: [4700000, 1900000, 4798500, 1983400],
  };
  await kaposvarBoard(raw, async (idx) => {
    const stops = (t) => BkkLib.gtfsTripGeo(idx, t, 0, 1, 1).stops;
    assert.deepEqual(stops(idx.t[0]), [[47.985, 19.834], [48.1, 19.8]]);
    assert.deepEqual(stops(idx.t[1]), [[47.98, 19.83], [48.1, 19.8]]);
    /* An index built before "pp", or one that lost it: the stop. */
    delete idx.pp;
    assert.deepEqual(stops(idx.t[0]), [[47.98, 19.83], [48.1, 19.8]]);
  });
});

/* Székesfehérvár, line 37 at 07:08: one bus is at the hospital in 12 minutes,
   the other goes round first and takes 57. The board had the one the index
   lists first. */
test('two trips of one line in the same minute are two departures, one trip under two calendars is one', async () => {
  const at = Math.max(0, BkkLib.volanDay(0).mins + 10);
  const slow = [[0, 1, 2], [at, at + 20, at + 57]];
  const raw = {
    v: 29,
    s: [['hkir_100001', 'Székesfehérvár, autóbusz-állomás', '100001'], ['hkir_100002', 'Székesfehérvár, Fő utca', '100002'],
      ['hkir_100003', 'Székesfehérvár, Kórház', '100003']],
    g: [4718000, 1841000, 4719000, 1842000, 4720000, 1843000],
    c: [['1111111', '20200101', '20991231'], ['1111111', '20200101', '20991231']], a: [[], []], r: [[], []],
    t: [[0, '37', ...slow, 3, -1, '669'], [1, '37', ...slow, 3, -1, '669b'], [0, '37', [0, 2], [at, at + 12], 3, -1, '737']],
  };
  await kaposvarBoard(raw, async (volan) => {
    const ix = Object.assign({}, NO_INDEXES, { volan: async () => volan });
    const dest = { key: 'székesfehérvár, kórház', name: 'Székesfehérvár, Kórház' };
    const rows = await BkkLib.departures(ix, '', 'hkir_100001', [], dest,
      { mode: 'volan', originName: 'Székesfehérvár, autóbusz-állomás', minutesAfter: 60, deferGps: true });
    assert.deepEqual(rows.map((r) => [r.label, r.travel, r.rt.trip]), [['37', 57, '669'], ['37', 12, '737']]);
    assert.equal(new Set(rows.map((r) => r.tripId)).size, 2);
    /* mavplusz.hu's rows each join the timetable row of their own trip. */
    const planned = ['737', '669'].map((id, i) => ({
      trip_id: 'hkir:' + id, date: rows[0].rt.date, route: '37', sched: rows[0].sched, dep: rows[0].sched, travel: [12, 57][i],
    }));
    const joined = BkkLib.mergePlannerGtfs(planned, rows, { color: '', text: '', vehicle: 'coach', rawType: 'COACH' }, dest, 40);
    assert.deepEqual(joined.map((r) => [r.travel, r.rt.trip]), [[12, '737'], [57, '669']]);
    /* The bus filed twice is late: its row stays that trip's, with its delay
       (the other copy, on time by the timetable, took its place). */
    BkkLib._rtRemember(rows[0].tripId, 420);
    try {
      const late = await BkkLib.departures(ix, '', 'hkir_100001', [], dest,
        { mode: 'volan', originName: 'Székesfehérvár, autóbusz-állomás', minutesAfter: 60, deferGps: true });
      assert.deepEqual(late.map((r) => [r.rt.trip, r.dep - r.sched]).sort(), [['669', 420], ['737', 0]]);
    } finally {
      BkkLib._rtKnown.clear();
    }
  });
});

/* fold() drops a closing "vasútállomás": the station was "eger" to the
   search, behind every other stop of the town and the cut at 20. */
test('the stop search finds a town’s railway station by its name and by a word of it', async () => {
  const names = Array.from({ length: 30 }, (_x, i) => `Eger, ${10 + i}. utca`).concat('Eger, autóbusz-állomás', 'Eger, vasútállomás');
  const stops = (id, op) => names.map((name, i) => [`${id}10000${i}`, name, `10000${i}`].concat(op));
  const base = { v: 29, g: names.flatMap(() => [4790000, 2037000]), c: [], a: [], r: [], t: [] };
  const queries = ['Eger, vasútállomás', 'Eger, vasút', 'vasútállomás', 'Eger vasutallomas'];
  const keep = BkkLib.addTransitousVolanStops;
  /* Transitous names more of the town's stops: another cut at 20. */
  BkkLib.addTransitousVolanStops = async (_ix, byId) => {
    for (let i = 0; i < 9; i++) byId.set(`volan_9${i}`, { id: `volan_9${i}`, name: `Eger, ${i}. tér` });
  };
  try {
    await kaposvarBoard(Object.assign({}, base, { s: stops('hkir_', []) }), async (volan, ix) => {
      const nat = Object.assign({}, ix, { volan: async () => volan });
      for (const q of queries) {
        assert.equal((await BkkLib.searchStops(nat, '', q, 'volan'))[0].name, 'Eger, vasútállomás', q);
      }
      /* The town alone is still its coach station first. */
      assert.equal(BkkLib.gtfsSearchStops(volan, 'Eger', null)[0].name, 'Eger, autóbusz-állomás');
    });
    await kaposvarBoard(Object.assign({}, base, { s: stops('volan-eger:hkir_', [0]), o: [['volan-eger', 'Eger — helyi']] }), async (idx, ix) => {
      for (const q of queries) {
        assert.equal((await BkkLib.searchStops(ix, '', q, 'helyi', 'volan-eger'))[0].name, 'Eger, vasútállomás', q);
        assert.deepEqual(BkkLib.citySearchAll(idx, q).map((s) => s.name), ['Eger, vasútállomás'], q);
        assert.equal(BkkLib.destHitsForQuery(names.map((name) => ({ key: BkkLib.norm(name), name })), q, [])[0].name, 'Eger, vasútállomás', q);
      }
    });
  } finally {
    BkkLib.addTransitousVolanStops = keep;
  }
});

/* The planner's search over a city index and the Volán's, nothing online. */
const plannerSearch = async (run) => {
  const row = (id, name, lat, lon, op) => ({ stop: [id, name, id.split(/[:_]/).pop()].concat(op == null ? [] : [op]), at: [Math.round(lat * 1e5), Math.round(lon * 1e5)] });
  const raw = (rows, rest) => Object.assign({ v: 29, s: rows.map((r) => r.stop), g: rows.flatMap((r) => r.at), c: [], a: [], r: [], t: [] }, rest);
  const coaches = raw([
    row('hkir_1', 'Kecskemét, Széchenyi tér', 46.9075, 19.6915), row('hkir_2', 'Debrecen, Sámsoni út', 47.5600, 21.6600),
    row('hkir_3', 'Kecskemét, autóbusz-állomás', 46.9115, 19.6995),
  ]);
  const cities = raw([
    row('kecskemet:1', 'Széchenyi tér', 46.9070, 19.6910, 0), row('kecskemet:2', 'Autóbusz-állomás', 46.9113, 19.6990, 0),
    row('debrecen:1', 'Sámsoni út', 47.5460, 21.6560, 1), row('debrecen:2', 'Nagymacs', 47.6000, 21.5400, 1),
    row('debrecen:3', 'Nagymacsi út', 47.5700, 21.5700, 1), row('debrecen:4', 'Nagymacs, Kastélykert utca', 47.6010, 21.5450, 1),
    row('pecs:1', 'Széchenyi tér', 46.0760, 18.2280, 2),
  ], { o: [['kecskemet', 'Kecskemét — KeKo'], ['debrecen', 'Debrecen — DKV'], ['pecs', 'Pécs — Tüke Busz']] });
  const keep = BkkLib.addTransitousVolanStops;
  BkkLib.addTransitousVolanStops = async () => {};
  try {
    await kaposvarBoard(coaches, async (volan) => {
      await kaposvarBoard(cities, async (_idx, ix) => {
        BkkLib.transitousGeocode = async () => [];
        const all = Object.assign({}, ix, { volan: async () => volan });
        await run(async (q) => (await BkkLib.searchPlannerStops(all, '', q)).map((s) => [s.id, s.label || s.name]));
      });
    });
  } finally {
    BkkLib.addTransitousVolanStops = keep;
  }
};

test('the planner’s search offers a city’s stop, not the coaches’ of its name', async () => {
  await plannerSearch(async (search) => {
    /* 90 m apart: one stop, the one the city's lines are at. */
    const square = await search('Széchenyi tér');
    assert.deepEqual(square.map(([id]) => id).sort(), ['kecskemet:1', 'pecs:1']);
    assert.ok((await search('autóbusz-állomás')).some(([id]) => id === 'kecskemet:2'));
    /* 1.6 km apart: two stops. */
    assert.deepEqual((await search('Sámsoni út')).map(([id]) => id).sort(), ['debrecen:1', 'hkir_2']);
  });
});

test('the planner’s search finds a city’s stop typed with its town', async () => {
  await plannerSearch(async (search) => {
    for (const q of ['Kecskemét Széchenyi tér', 'Kecskemét, Széchenyi tér', 'széchenyi tér kecskemét']) {
      assert.equal((await search(q))[0][0], 'kecskemet:1', q);
    }
    assert.deepEqual(await search('Pécs Széchenyi tér'), [['pecs:1', 'Széchenyi tér (Pécs)']]);
  });
});

test('the planner’s search lists every stop of a city a text finds', async () => {
  await plannerSearch(async (search) => {
    assert.deepEqual((await search('Nagymacs')).map(([id]) => id), ['debrecen:2', 'debrecen:4', 'debrecen:3']);
  });
});

/* A card of every operator: the coaches of its stop, by the stop's place. */
const coachIndexes = async (run) => {
  const at = Math.max(0, BkkLib.volanDay(0).mins + 10);
  const stops = [
    ['Budapest, Budagyöngye', 47.5208, 19.0031], ['Zsámbék, autóbusz-állomás', 47.5480, 18.7180],
    ['Környe, AGC üveggyár', 47.5627, 18.3491], ['Tatabánya, AGC üveggyár porta', 47.5900, 18.4300],
    ['Halászcsárda', 46.7600, 18.9900], ['Fót, Vörösmarty utca', 47.6180, 19.1890],
    ['Eger, Homok utca', 47.9000, 20.3700], ['Szentendre, autóbusz-állomás', 47.6600, 19.0760],
  ];
  const calendar = { c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]] };
  const load = (raw) => {
    BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
    return BkkLib._loadGtfsIndex('http://x/index.json?v=20261228', 'errVolanHttp', 'errVolanGunzip');
  };
  const points = (list) => list.flatMap((p) => p.slice(1).map((x) => Math.round(x * 1e5)));
  const keep = BkkLib._fetchIndexBytes;
  try {
    const volan = await load(Object.assign({
      v: 29,
      s: stops.map(([name], i) => [`hkir_10000${i}`, name, `10000${i}`]),
      g: points(stops),
      t: stops.map((_s, i) => [0, `80${i}`, [i, i === 1 ? 0 : 1], [at, at + 30], 3, -1, `v${i}`]),
    }, calendar));
    const own = [['Budagyöngye', 47.5212, 19.0036], ['AGC üveggyár', 47.5627, 18.3492], ['Halászcsárda', 46.6200, 18.8600]];
    const city = await load(Object.assign({
      v: 29,
      s: [['budapest-villamos-kiallas:008003', own[0][0], '008003', 0], ['tatabanya:SP17353', own[1][0], '17353', 1], ['paks:SP843', own[2][0], '843', 2]],
      g: points(own),
      o: [['budapest-villamos-kiallas', 'Budapest — kiálló villamosok'], ['tatabanya', 'Tatabánya — helyi'], ['paks', 'Paks — helyi']],
      t: [],
    }, calendar));
    await run(volan, Object.assign({}, NO_INDEXES, { volan: async () => volan, city: async () => city }));
  } finally {
    BkkLib._fetchIndexBytes = keep;
  }
};

test('a city stop on a card of every operator keeps the coaches of a stop by its side, whatever its feed or the place is called', async () => {
  await coachIndexes(async (volan, ix) => {
    const board = async (id, name) => (await BkkLib.departures(ix, '', id, [], null,
      { mode: 'all', originName: name, minutesAfter: 60, deferGps: true })).map((r) => r.label);
    /* The feed's id is more than its town's name. */
    assert.deepEqual(await board('budapest-villamos-kiallas:008003', 'Budagyöngye'), ['800']);
    /* The coach stop is filed under the next village; the town's own stop
       of that name in part is 7 km off. */
    assert.deepEqual(await board('tatabanya:SP17353', 'AGC üveggyár'), ['802']);
    assert.equal((await BkkLib.reachableDests(ix, '', null, { id: 'tatabanya:SP17353', name: 'AGC üveggyár' }, 'all')).dests.length, 1);
    /* The very same name 18 km off is another place. */
    assert.deepEqual(await board('paks:SP843', 'Halászcsárda'), []);
    /* Without the city index the feed's town is all there is to go by. */
    const name = (id, own) => (BkkLib.volanMatchStop(volan, { id, name: own }, null) || {}).name;
    assert.equal(name('budapest-villamos-kiallas:1', 'Budagyöngye'), 'Budapest, Budagyöngye');
    assert.equal(name('volan-tatabanya:1', 'AGC üveggyár'), 'Tatabánya, AGC üveggyár porta');
    assert.equal(name('tatabanya:1', 'Budagyöngye'), undefined);
  });
});

test('an alert missing from partial answers goes after ten minutes, and reworded ones do not pile up', () => {
  const row = { tripId: 'gtfs:1', rtPartial: true, alerts: [{ id: 'own', header: { hu: 'Más forrás' } }] };
  const set = (list, min) => {
    const changed = BkkLib._rtSetAlerts(row, list, T0 + min * 60);
    return [changed, row.alerts.map((a) => a.id).join('+')];
  };
  const alert = { id: 'detour', header: 'Terelés' };
  assert.deepEqual(set([alert], 0), [true, 'own+detour']);
  assert.deepEqual(set([alert], 5), [false, 'own+detour']);
  /* Withdrawn, or its feed down: not known, so it stays for a while. */
  assert.deepEqual(set([], 14), [false, 'own+detour']);
  assert.deepEqual(set([], 16), [true, 'own']);
  for (let i = 1; i <= 7; i++) set([{ header: `Késés oka ${i}` }], 16 + i);
  const texts = row.alerts.map((a) => JSON.stringify(a.header));
  assert.equal(texts.length, 5);
  assert.ok(texts[1].includes('Késés oka 7') && texts[4].includes('Késés oka 4'), texts.join());
});

test('with the planner and the realtime feed down, the planner’s newer delay is not replaced by the feed’s older one', async () => {
  const keep = new Map(BkkLib._rtKnown);
  let clock = T0;
  let fails = false;
  /* The delay the timetable puts on its row, as gtfsDepartures does. */
  const timetable = (id, min) => {
    const delay = BkkLib.rtKnownDelay(id, clock * 1000);
    const row = bus(id, min, { source: 'gtfs', delay, rtDelay: !!delay });
    return Object.assign(row, { dep: row.sched + delay });
  };
  const planner = (id, min, delay) => bus(id, min, {
    source: 'mavplusz', plannerLive: true, plannerAt: clock, plannerTo: T0 + 3600, delay, dep: T0 + min * 60 + delay,
  });
  const { src } = sources({ timetables: async (_k, _s, _r, _d, o) => {
    if (!fails) return [planner('gtfs:1', 2, 720), planner('gtfs:2', 30, 0)];
    o.onSourceError(null, 'mavplusz', (row) => BkkLib.plannerStillKnown(row, clock));
    return [timetable('gtfs:1', 2), timetable('gtfs:2', 30)].filter((r) => r.dep > clock);
  } });
  const card = screen({ helyi: true, city: 'volan-pecs', stopId: 'volan-pecs:1', stopName: 'A', destKey: 'b', destName: 'B' });
  const poll = async (sec) => {
    clock = T0 + sec;
    src.now = () => clock * 1000;
    await card.poll(src);
    return card.board.rows.map((r) => `${r.tripId}+${Math.round((r.dep - r.sched) / 60)}`).join(' ');
  };
  try {
    BkkLib._rtKnown.clear();
    BkkLib._rtRemember('gtfs:1', 540, T0 * 1000);
    BkkLib._rtRemember('gtfs:2', 180, T0 * 1000);
    assert.equal(await poll(45), 'gtfs:1+12 gtfs:2+0');
    fails = true;
    for (const sec of [90, 170, 215, 300]) assert.equal(await poll(sec), 'gtfs:1+12 gtfs:2+0', `${sec} s`);
    /* A delay the feed gave after the planner's answer is the newer one. */
    BkkLib._rtRemember('gtfs:1', 600, (T0 + 310) * 1000);
    assert.equal((await poll(320)).split(' ')[0], 'gtfs:1+10');
  } finally {
    BkkLib._rtKnown.clear();
    keep.forEach((v, k) => BkkLib._rtKnown.set(k, v));
  }
});

test('two trips only the planner listed, leaving together, stay two when the timetable has one of them', async () => {
  let fails = false;
  const trip = (id) => ({ plannerTrip: { id, date: '20261227' } });
  const planned = (n) => bus(`mavplusz:hkir:${n}:20261227`, 20, Object.assign(
    { source: 'mavplusz', plannerLive: true, plannerAt: T0, plannerTo: T0 + 3600, delay: 0 }, trip(`hkir:${n}`),
  ));
  for (const own of ['hkir:1', 'hkir:2', 'hkir:9']) {
    const { src } = sources({ timetables: async (_k, _s, _r, _d, o) => {
      if (!fails) return [planned(1), planned(2)];
      o.onSourceError(null, 'mavplusz', null);
      return [bus('gtfs:7:x', 20, Object.assign({ source: 'gtfs', delay: 0 }, trip(own)))];
    } });
    const card = screen({ volan: true, stopId: 'hkir_1', stopName: 'A', destKey: 'b', destName: 'B' });
    fails = false;
    await card.poll(src);
    assert.equal(card.board.rows.length, 2);
    fails = true;
    for (let i = 0; i < 2; i++) {
      await card.poll(src);
      const rows = card.board.rows.map((r) => r.tripId);
      assert.equal(new Set(rows).size, 2, `${own}: ${rows.join()}`);
      assert.ok(rows.includes('gtfs:7:x'), rows.join());
      /* The one the timetable has is its own trip's row, whichever is first. */
      if (own !== 'hkir:9') assert.ok(rows.includes(`mavplusz:hkir:${own === 'hkir:1' ? 2 : 1}:20261227`), `${own}: ${rows.join()}`);
    }
  }
});

test('a destination FUTÁR lists has its place, so a swapped card keeps the coaches of a stop in the next town', async () => {
  await coachIndexes(async (volan, ix) => {
    const origin = { id: 'BKK_1', name: 'Újpest-Központ M' };
    const stop = { id: 'BKK_2', name: 'Vörösmarty utca', lat: 47.6181, lon: 19.1892 };
    const stops = { BKK_1: { name: origin.name, lat: 47.5610, lon: 19.0900 }, BKK_2: stop, BKK_3: { name: 'Hol?' } };
    const times = [{ stopId: 'BKK_1', departureTime: 1000 }, { stopId: 'BKK_2', arrivalTime: 2000 }, { stopId: 'BKK_3', arrivalTime: 2100 }];
    const keep = [BkkLib.loadRoutePattern, BkkLib.tripDetails];
    BkkLib.loadRoutePattern = async () => ({ variants: [{ ids: ['BKK_1', 'BKK_2', 'BKK_3'] }], stops });
    BkkLib.tripDetails = async () => ({ sts: times, stops });
    try {
      for (const list of [await BkkLib.remainingNames('', {}, origin, 'BKK_r'), await BkkLib.tripRemainingNames('', {}, 'BKK_t', origin)]) {
        assert.deepEqual(list.map((d) => [d.id, d.lat, d.lon]), [['BKK_2', stop.lat, stop.lon], ['BKK_3', undefined, undefined]]);
        const dest = BkkLib.destHitsForQuery(BkkLib.mergeDestIndex({ dests: list }, null).dests, 'Vörösmarty', [])[0];
        const rows = await BkkLib.departures(ix, '', dest.id, [], null,
          { mode: 'all', originName: dest.name, originLat: dest.lat, originLon: dest.lon, minutesAfter: 60, deferGps: true });
        assert.deepEqual(rows.map((r) => r.label), ['805']);
      }
    } finally {
      [BkkLib.loadRoutePattern, BkkLib.tripDetails] = keep;
    }
  });
});

test('a MÁV station saved without coordinates has its coaches by its place in the MÁV index', async () => {
  await coachIndexes(async (volan, ix) => {
    const board = async (mav) => (await BkkLib.departures(Object.assign({}, ix, { mav }), '', 'BKK_005510017', [], null,
      { mode: 'all', originName: 'Vörösmarty utca', minutesAfter: 60, deferGps: true })).map((r) => r.label);
    assert.deepEqual(await board(async () => ({ st: [['Máshol', 4700000, 1900000], ['Vörösmarty utca', 4761810, 1918920]] })), ['805']);
    /* Not in the index, or none: no guess at a town. */
    assert.deepEqual(await board(async () => ({ n: {}, l: {}, p: [] })), []);
    assert.deepEqual(await board(async () => { throw new Error('no index'); }), []);
  });
});

test('a board hands its stop’s saved coordinates to the timetables', async () => {
  let at = null;
  const { src } = sources({ timetables: async (_k, _s, _r, _d, o) => { at = [o.originLat, o.originLon]; return []; } });
  await screen({ stopId: 'BKK_F00002', stopName: 'Budagyöngye', stopLat: 47.5211, stopLon: 19.0035 }).poll(src);
  assert.deepEqual(at, [47.5211, 19.0035]);
});

test('a BKK stop on a card of every operator takes no other town’s coaches', async () => {
  await coachIndexes(async (_volan, ix) => {
    const board = async (id, name, at) => (await BkkLib.departures(ix, '', id, [], null, Object.assign(
      { mode: 'all', originName: name, minutesAfter: 60, deferGps: true, skipFutar: true }, at,
    ))).map((r) => r.label);
    const near = { originLat: 47.5211, originLon: 19.0035 };
    assert.deepEqual(await board('BKK_F00001', 'Vörösmarty utca', near), []);
    assert.deepEqual(await board('BKK_F00001', 'Vörösmarty utca'), []);
    /* Its number is BKK's own, not the Volán stop's. */
    assert.deepEqual(await board('BKK_100006', 'Béke utca', near), []);
    assert.deepEqual(await board('BKK_F00002', 'Budagyöngye', near), ['800']);
    assert.deepEqual(await board('BKK_F00002', 'Budagyöngye'), ['800']);
    assert.deepEqual(await board('BKK_F00003', 'Szentendre'), ['807']);
  });
});

test('the stop of the very name far away does not replace the one at the card’s place', async () => {
  const raw = {
    v: 29,
    s: [['hkir_1', 'Újtelep', '1'], ['hkir_2', 'Újtelep, vasútállomás', '2']],
    g: [4752110, 1900350, 4610000, 1820000],
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]], t: [],
  };
  await kaposvarBoard(raw, async (volan) => {
    const at = (lat, lon) => BkkLib.volanMatchStop(volan, { id: 'BKK_F1', name: 'Újtelep, vasútállomás', lat, lon }, null).name;
    assert.equal(at(47.5212, 19.0036), 'Újtelep');
    assert.equal(at(46.1, 18.2), 'Újtelep, vasútállomás');
  });
});

/* Loading a GTFS index (gtfs.js _loadGtfsIndex): its stops and lookup
   maps are built in slices, the page getting the event loop back in
   between. */

test('an index’s stops are built in slices that hand the event loop back, into the same stops and maps', async () => {
  const names = ['Kossuth tér', 'Győr, autóbusz-állomás', 'Kossuth tér', 'Széchenyi István tér', 'Pécs vasútállomás', ''];
  const raw = {
    v: 1,
    s: Array.from({ length: 60 }, (_v, i) => [`city:${i % 55}`, names[i % names.length], i % 7 ? String(i % 9) : '', i % 3]),
    g: Array.from({ length: 120 }, (_v, i) => (i % 11 ? 4700000 + i : 0)),
    o: [['a', 'A — helyi'], ['b', 'B'], ['c', 'C']],
    t: [],
  };
  const keep = { fetch: BkkLib._fetchIndexBytes, slice: BkkLib._sliceMs, next: BkkLib._nextTask };
  let yields = 0;
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  try {
    BkkLib._sliceMs = Infinity;
    BkkLib._nextTask = async () => { yields += 1; };
    const whole = await BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
    assert.equal(yields, 0);
    BkkLib._sliceMs = 0;
    const sliced = await BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
    assert.equal(yields, raw.s.length - 1);
    assert.deepEqual(sliced.stops, whole.stops);
    for (const m of ['byNum', 'byKey', 'byId']) {
      assert.deepEqual([...sliced[m].keys()], [...whole[m].keys()]);
      assert.deepEqual([...sliced[m].values()].map((st) => st.i), [...whole[m].values()].map((st) => st.i));
    }
    /* Each stop as the index always had it: its name's norm(), fold() and
       wholeFold(). */
    whole.stops.forEach((st, i) => {
      const g = raw.g[2 * i] || raw.g[2 * i + 1];
      assert.deepEqual(st, {
        i, id: raw.s[i][0], name: raw.s[i][1], num: raw.s[i][2], op: raw.s[i][3],
        key: BkkLib.norm(raw.s[i][1]), fold: BkkLib.fold(raw.s[i][1]),
        whole: BkkLib.wholeFold(raw.s[i][1]),
        lat: g ? raw.g[2 * i] / 1e5 : null, lon: g ? raw.g[2 * i + 1] / 1e5 : null,
      });
    });
    assert.equal(whole.byId.get('city:3'), whole.stops[3]);
    assert.equal(whole.s, null);
    assert.equal(whole.g, null);
  } finally {
    Object.assign(BkkLib, { _fetchIndexBytes: keep.fetch, _sliceMs: keep.slice, _nextTask: keep.next });
  }
});

/* A feed that renumbered its stops (Szeged's new source, November 2026):
   the index's "al" maps each old id to the stop that took its place, so a
   card saved with the old id and the old name still finds its stop. */
test('a card saved with a renumbered stop’s old id finds the new stop by the index’s aliases, of its own operator only', async () => {
  const raw = {
    v: 29,
    s: [['szeged:SZ_1', 'Anna-kút', '62367', 0], ['szeged:SZ_2', 'Anna-kút', '62368', 0],
      ['szeged:SZ_3', 'Széchenyi tér', '62400', 0], ['pecs:1', 'Széchenyi tér', '1', 1]],
    g: [4625000, 2014000, 4625010, 2014000, 4625300, 2014000, 4607000, 1823000],
    o: [['szeged', 'Szeged — SZKT'], ['pecs', 'Pécs — Tüke Busz']],
    al: [['szeged:2430584836', 0], ['szeged:SZ_3', 0], ['szeged:999', 9], ['pecs:old', 3]],
    t: [],
  };
  const keep = BkkLib._fetchIndexBytes;
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  try {
    const idx = await BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
    const saved = { id: 'szeged:2430584836', name: 'Anna-kút (Kossuth Lajos sugárút)' };
    assert.equal(BkkLib.gtfsStopById(idx, saved.id), idx.stops[0]);
    assert.equal(BkkLib.cityOpId(idx, saved), 'szeged');
    assert.equal(BkkLib.volanMatchStop(idx, saved, 0), idx.stops[0]);
    /* The stop's other poles of the same name come with it, as for a stop
       picked afresh. */
    assert.deepEqual(BkkLib.cityStopIndexes(idx, saved, 0), [0, 1]);
    /* An alias leads to its own operator's stop only. */
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'pecs:old', name: '' }, 0), null);
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'pecs:old', name: '' }, 1), idx.stops[3]);
    /* An id the index still has is that stop, never an alias; one naming
       no stop is dropped. */
    assert.equal(BkkLib.gtfsStopById(idx, 'szeged:SZ_3'), idx.stops[2]);
    assert.equal(BkkLib.gtfsStopById(idx, 'szeged:999'), null);
    assert.deepEqual([...idx.byAlias.keys()], ['szeged:2430584836', 'pecs:old']);
    assert.equal(idx.al, null);
    /* Without the table, the old name of the stop finds nothing: the
       bracket the old feed had is not part of the new name. */
    const bare = Object.assign({}, idx, { byAlias: new Map() });
    assert.equal(BkkLib.volanMatchStop(bare, saved, 0), null);
  } finally {
    BkkLib._fetchIndexBytes = keep;
  }
});

/* Szeged's buses left the city feed (November 2026): a local-bus card
   saved with a stop the index no longer has finds no stop rather than one
   whose name merely contains the saved name. */
test('a saved city stop the index dropped matches its own name only, not a stop whose name contains it', async () => {
  const raw = {
    v: 29,
    s: [['szeged:2429618700', 'Körtöltés utca', '2429618700', 0], ['szeged:2429618701', 'Rókusi templom', '2429618701', 0],
      ['szeged:2429618702', 'Anna-kút', '2429618702', 0], ['pecs:1', 'Töltés utca', '1', 1]],
    g: [4626000, 2013000, 4625700, 2013900, 4625000, 2014000, 4607000, 1823000],
    o: [['szeged', 'Szeged — SZKT'], ['pecs', 'Pécs — Tüke Busz']],
    t: [],
  };
  const keep = BkkLib._fetchIndexBytes;
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  try {
    const idx = await BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260102', 'errCityHttp', 'errCityGunzip');
    const gone = { id: 'szeged:2429103599', name: 'Töltés utca' };
    assert.equal(BkkLib.gtfsStopById(idx, gone.id), null);
    assert.equal(BkkLib.volanMatchStop(idx, gone, 0), null);
    assert.deepEqual(BkkLib.cityStopIndexes(idx, gone, 0), []);
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'szeged:2429103600', name: 'Rókus vasútállomás' }, 0), null);
    /* Its own name, exactly, is still that stop. */
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'szeged:2429103601', name: 'Anna-kút' }, 0), idx.stops[2]);
    /* A stop saved by name alone still matches part of a name, and an id
       of another operator is not this one's. */
    assert.equal(BkkLib.volanMatchStop(idx, { id: '', name: 'Töltés utca' }, 0), idx.stops[0]);
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'pecs:9', name: 'Töltés utca' }, 0), idx.stops[0]);
    /* The Volán index (no operator) keeps matching a name in part. */
    assert.equal(BkkLib.volanMatchStop(idx, { id: 'hkir_334999', name: 'Körtöltés' }, null), idx.stops[0]);
  } finally {
    BkkLib._fetchIndexBytes = keep;
  }
});

test('the event loop is handed back by scheduler.yield, else a message to the page, else a timer', async () => {
  const keep = { scheduler: globalThis.scheduler, MessageChannel: globalThis.MessageChannel };
  try {
    let yielded = 0;
    globalThis.scheduler = { yield() { yielded += 1; return Promise.resolve(); } };
    await BkkLib._nextTask();
    assert.equal(yielded, 1);
    globalThis.scheduler = undefined;
    let ports = 0;
    globalThis.MessageChannel = class extends keep.MessageChannel {
      constructor() { super(); ports += 1; }
    };
    await BkkLib._nextTask();
    assert.equal(ports, 1);
    globalThis.MessageChannel = undefined;
    let timer = false;
    setTimeout(() => { timer = true; }, 0);
    await BkkLib._nextTask();
    assert.ok(timer);
  } finally {
    globalThis.scheduler = keep.scheduler;
    globalThis.MessageChannel = keep.MessageChannel;
  }
});

/* A stand-in for the browser's Worker: it runs the script behind the Blob
   URL it is given, on its own scope, its messages copied as postMessage
   copies them and delivered each in a task of its own. */
async function blobText(url) {
  const { resolveObjectURL } = await import('node:buffer');
  return resolveObjectURL(url).text();
}
function fakeWorkers(over) {
  const made = [];
  class FakeWorker {
    constructor(url) {
      if (over && over.refuse) throw new Error('SecurityError');
      this.url = url;
      this.terminated = false;
      this.delivered = 0;
      made.push(this);
      const worker = this;
      this.scope = {
        postMessage(msg) {
          const copy = structuredClone(msg);
          setTimeout(() => {
            if (worker.terminated || !worker.onmessage) return;
            worker.delivered += 1;
            worker.onmessage({ data: copy });
          }, 0);
        },
      };
      this.ready = blobText(url).then((code) => { new Function('self', code)(this.scope); });
    }
    postMessage(msg) {
      if (over && over.silent) return;
      const copy = structuredClone(msg);
      const run = () => this.ready.then(() => this.scope.onmessage({ data: copy }));
      if (over && over.late) over.late.then(run);
      else run();
    }
    terminate() { this.terminated = true; }
  }
  return { FakeWorker, made };
}

test('an index is parsed in a worker when the page can start one, and comes back the same, in slices', async () => {
  const { gzipSync } = await import('node:zlib');
  const raw = {
    v: 1,
    feed: 'test',
    s: Array.from({ length: 30 }, (_v, i) => [`city:${i}`, `Megálló ${i % 4}`, String(i), i % 2]),
    g: Array.from({ length: 60 }, (_v, i) => 4700000 + i),
    o: [['a', 'A — helyi'], ['b', 'B']],
    t: Array.from({ length: 25 }, (_v, i) => [i, 'x', [0, 1], [0, 5]]),
  };
  const bytes = new Uint8Array(gzipSync(JSON.stringify(raw)));
  const keep = {
    fetch: BkkLib._fetchIndexBytes, slice: BkkLib._indexWorkerSlice, Worker: globalThis.Worker,
    broken: BkkLib._indexWorkerBroken, url: BkkLib._indexWorkerUrl,
  };
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes });
  const load = () => BkkLib._loadGtfsIndex('http://x/city-index.json.gz?v=20260101', 'errCityHttp', 'errCityGunzip');
  try {
    BkkLib._indexWorkerBroken = false;
    BkkLib._indexWorkerUrl = '';
    /* No Worker (node, an older browser): parsed on the page. */
    globalThis.Worker = undefined;
    const page = await load();
    const workers = fakeWorkers();
    globalThis.Worker = workers.FakeWorker;
    BkkLib._indexWorkerSlice = 10;
    const viaWorker = await load();
    assert.equal(workers.made.length, 1);
    assert.ok(workers.made[0].terminated);
    /* head, then 30 stops, 60 coordinates and 25 trips in slices of 10, then done. */
    assert.equal(workers.made[0].delivered, 1 + 3 + 6 + 3 + 1);
    assert.deepEqual(Object.keys(viaWorker), Object.keys(page));
    assert.deepEqual(viaWorker.t, raw.t);
    assert.deepEqual(viaWorker.stops, page.stops);
    assert.deepEqual([...viaWorker.byId.keys()], [...page.byId.keys()]);
    assert.equal(BkkLib._indexWorkerBroken, false);
  } finally {
    Object.assign(BkkLib, {
      _fetchIndexBytes: keep.fetch, _indexWorkerSlice: keep.slice, _indexWorkerBroken: keep.broken, _indexWorkerUrl: keep.url,
    });
    globalThis.Worker = keep.Worker;
  }
});

test('a file the worker cannot read keeps its error; a worker that cannot start is not asked again', async () => {
  const keep = {
    fetch: BkkLib._fetchIndexBytes, Worker: globalThis.Worker, broken: BkkLib._indexWorkerBroken,
    url: BkkLib._indexWorkerUrl, timeout: BkkLib._indexWorkerTimeoutMs,
  };
  let body = '<html>502 Bad Gateway</html>';
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(body) });
  const load = () => BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
  try {
    BkkLib._indexWorkerBroken = false;
    BkkLib._indexWorkerUrl = '';
    /* An HTML page: the worker gives up on it, and the page's own parse
       names the error as always. */
    const reading = fakeWorkers();
    globalThis.Worker = reading.FakeWorker;
    await assert.rejects(load(), (err) => err.i18nKey === 'errIndexParse');
    assert.equal(reading.made.length, 1);
    assert.equal(BkkLib._indexWorkerBroken, false);
    body = JSON.stringify({ v: 1, s: [['city:1', 'A']], t: [] });
    /* A policy that refuses the worker: parsed on the page, and no worker
       is started again. */
    const refused = fakeWorkers({ refuse: true });
    globalThis.Worker = refused.FakeWorker;
    assert.equal((await load()).stops.length, 1);
    assert.equal(BkkLib._indexWorkerBroken, true);
    const later = fakeWorkers();
    globalThis.Worker = later.FakeWorker;
    assert.equal((await load()).stops.length, 1);
    assert.equal(later.made.length, 0);
  } finally {
    Object.assign(BkkLib, {
      _fetchIndexBytes: keep.fetch, _indexWorkerBroken: keep.broken, _indexWorkerUrl: keep.url, _indexWorkerTimeoutMs: keep.timeout,
    });
    globalThis.Worker = keep.Worker;
  }
});

test('a worker past its time is asked again next load; the page reads alongside it and the first answer wins', async () => {
  const keep = {
    fetch: BkkLib._fetchIndexBytes, Worker: globalThis.Worker, broken: BkkLib._indexWorkerBroken,
    url: BkkLib._indexWorkerUrl, timeout: BkkLib._indexWorkerTimeoutMs, text: BkkLib._indexText,
  };
  const body = JSON.stringify({ v: 1, s: [['city:1', 'A']], t: [] });
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(body) });
  const load = () => BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
  try {
    BkkLib._indexWorkerBroken = false;
    BkkLib._indexWorkerUrl = '';
    BkkLib._indexWorkerTimeoutMs = 20;
    /* A worker that does not answer in time: the page's parse is used, the
       worker stopped, and workers stay in use. */
    const silent = fakeWorkers({ silent: true });
    globalThis.Worker = silent.FakeWorker;
    assert.equal((await load()).stops[0].name, 'A');
    assert.ok(silent.made[0].terminated);
    assert.equal(BkkLib._indexWorkerBroken, false);
    /* The next load asks a worker again; this one answers late, while the
       page is still reading: its index is the one used, and the page's
       own text is never parsed. */
    let release;
    const late = new Promise((r) => { release = r; });
    const slowPage = fakeWorkers({ late });
    globalThis.Worker = slowPage.FakeWorker;
    let pageRead;
    const pageDone = new Promise((r) => { pageRead = r; });
    BkkLib._indexText = async () => {
      release();
      await new Promise((r) => setTimeout(r, 80));
      pageRead();
      return JSON.stringify({ v: 1, s: [['city:1', 'from the page']], t: [] });
    };
    const realParse = JSON.parse;
    let pageParsed = 0;
    JSON.parse = (text, ...rest) => {
      if (String(text).indexOf('from the page') >= 0) pageParsed += 1;
      return realParse(text, ...rest);
    };
    try {
      const idx = await load();
      assert.equal(slowPage.made.length, 1);
      assert.equal(idx.stops[0].name, 'A');
      assert.ok(slowPage.made[0].terminated);
      await pageDone;
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(pageParsed, 0);
    } finally {
      JSON.parse = realParse;
    }
    assert.equal(BkkLib._indexWorkerBroken, false);
  } finally {
    Object.assign(BkkLib, {
      _fetchIndexBytes: keep.fetch, _indexWorkerBroken: keep.broken, _indexWorkerUrl: keep.url,
      _indexWorkerTimeoutMs: keep.timeout, _indexText: keep.text,
    });
    globalThis.Worker = keep.Worker;
  }
});

/* A worker program that sends the head of an index and two slices of
   its stops, then nothing more for now: one still busy on a slow tablet. */
function stallingIndexWorker(scope) {
  scope.onmessage = () => {
    scope.postMessage({ head: { v: 1, s: null, t: [] }, long: { s: 200 } });
    scope.postMessage({ key: 's', rows: [['city:0', 'from the worker']] });
    scope.postMessage({ key: 's', rows: [['city:1', 'from the worker']] });
  };
}

test('a worker still sending slices is stopped before the page parses the index, not after', async () => {
  const keep = {
    fetch: BkkLib._fetchIndexBytes, Worker: globalThis.Worker, broken: BkkLib._indexWorkerBroken,
    url: BkkLib._indexWorkerUrl, timeout: BkkLib._indexWorkerTimeoutMs, text: BkkLib._indexText,
    main: BkkLib._indexWorkerMain,
  };
  const raw = {
    v: 1,
    s: Array.from({ length: 200 }, (_v, i) => [`city:${i}`, `Megálló ${i}`]),
    t: Array.from({ length: 200 }, (_v, i) => [i, 'x', [0, 1], [0, 5]]),
  };
  BkkLib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  const load = () => BkkLib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
  const realParse = JSON.parse;
  try {
    BkkLib._indexWorkerBroken = false;
    BkkLib._indexWorkerUrl = '';
    BkkLib._indexWorkerTimeoutMs = 20;
    BkkLib._indexWorkerMain = stallingIndexWorker;
    /* The worker starts past its time, as the page starts reading; the
       page finishes gunzipping while the worker is a few slices in. */
    let release;
    const late = new Promise((r) => { release = r; });
    const workers = fakeWorkers({ late });
    globalThis.Worker = workers.FakeWorker;
    const pageText = JSON.stringify({ ...raw, s: [['city:0', 'from the page'], ...raw.s.slice(1)] });
    BkkLib._indexText = async () => {
      release();
      while (workers.made[0].delivered < 3) await new Promise((r) => setTimeout(r, 0));
      return pageText;
    };
    let atParse = null;
    JSON.parse = (text, ...rest) => {
      if (text === pageText) {
        const w = workers.made[0];
        atParse = { terminated: w.terminated, delivered: w.delivered };
      }
      return realParse(text, ...rest);
    };
    const idx = await load();
    JSON.parse = realParse;
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(atParse, 'the page parsed its own text');
    assert.equal(atParse.delivered, 3);
    assert.equal(atParse.terminated, true);
    assert.equal(workers.made[0].delivered, atParse.delivered);
    assert.equal(idx.stops[0].name, 'from the page');
    assert.equal(idx.stops.length, 200);
    assert.equal(BkkLib._indexWorkerBroken, false);
  } finally {
    JSON.parse = realParse;
    Object.assign(BkkLib, {
      _fetchIndexBytes: keep.fetch, _indexWorkerBroken: keep.broken, _indexWorkerUrl: keep.url,
      _indexWorkerTimeoutMs: keep.timeout, _indexText: keep.text, _indexWorkerMain: keep.main,
    });
    globalThis.Worker = keep.Worker;
  }
});

test('stopping an index worker tells whether it had finished with the index', async () => {
  const keep = { Worker: globalThis.Worker, broken: BkkLib._indexWorkerBroken, url: BkkLib._indexWorkerUrl, main: BkkLib._indexWorkerMain };
  const raw = { v: 1, s: Array.from({ length: 50 }, (_v, i) => [`city:${i}`, 'A']), t: [] };
  const bytes = new TextEncoder().encode(JSON.stringify(raw));
  try {
    BkkLib._indexWorkerBroken = false;
    BkkLib._indexWorkerUrl = '';
    BkkLib._indexWorkerMain = stallingIndexWorker;
    /* Stopped a few slices in: no index, and the worker had not won. */
    const midway = fakeWorkers();
    globalThis.Worker = midway.FakeWorker;
    const job = BkkLib._startIndexWorker(bytes);
    while (midway.made[0].delivered < 3) await new Promise((r) => setTimeout(r, 0));
    assert.equal(job.stop(), false);
    assert.equal(await job.done, null);
    assert.equal(midway.made[0].terminated, true);
    assert.equal(midway.made[0].onmessage, null);
    /* Stopped after its answer: stop() says the worker has the index. */
    BkkLib._indexWorkerMain = keep.main;
    BkkLib._indexWorkerUrl = '';
    const whole = fakeWorkers();
    globalThis.Worker = whole.FakeWorker;
    const job2 = BkkLib._startIndexWorker(bytes);
    const idx = await job2.done;
    assert.equal(idx.s.length, 50);
    assert.equal(job2.stop(), true);
  } finally {
    Object.assign(BkkLib, { _indexWorkerBroken: keep.broken, _indexWorkerUrl: keep.url, _indexWorkerMain: keep.main });
    globalThis.Worker = keep.Worker;
  }
});

/* What Transitous answered for a bare "Vasútállomás" (2026-11): ten stops,
   none in Győr, Eger or Pécs; the bare name is listed in Kecskemét first. */
const VASUTALLOMAS = [
  ['Szob, Vasútállomás', 'de-DELFI_000005500006', 47.821, 18.862057, 'Szob'],
  ['Dorog, vasútállomás', 'hu-volan-helykozi_hkir:hkir_669153_11', 47.723915, 18.73174, 'Dorog'],
  ['Vasútállomás', 'hu-Kecskemét_SA2536', 46.913128, 19.700514, 'Kecskemét'],
  ['Vasútállomás', 'hu-Tatabánya_SA8987', 47.5826, 18.3965, 'Tatabánya'],
  ['Vasútállomás', 'hu-Várpalota_26', 47.1878, 18.1391, 'Várpalota'],
  ['Vasútállomás', 'hu-blaguss-agora_51150', 47.2381, 16.6276, 'Szombathely'],
  ['Vasútállomás', 'hu-kaposvár_632312', 46.3553, 17.7887, 'Kaposvár'],
  ['Vasútállomás', 'hu-kiskunhalas_KHL_M_37', 46.4321, 19.4776, 'Kiskunhalas'],
  ['Sárvár, vasútállomás', 'hu-volan-helykozi_hkir:hkir_553625', 47.2514, 16.9318, 'Sárvár'],
  ['Monor, vasútállomás', 'hu-volan-helykozi_hkir:hkir_778298', 47.3488, 19.4442, 'Monor'],
].map(([name, id, lat, lon, town]) => ({
  type: 'STOP', name, id, lat, lon, country: 'HU',
  areas: [{ name: 'Magyarország', adminLevel: 2 }, { name: town, adminLevel: 8 }],
}));
const GYOR_STATION = {
  type: 'STOP', name: 'Vasútállomás', id: 'hu-gyor_120', lat: 47.6838, lon: 17.6340, country: 'HU',
  areas: [{ name: 'Magyarország', adminLevel: 2 }, { name: 'Győr', adminLevel: 8 }],
};

async function placing(answers, run) {
  const keep = BkkLib.transitousGeocode;
  const asked = [];
  BkkLib.transitousGeocode = async (q) => {
    asked.push(q);
    const a = answers(q);
    if (a instanceof Error) throw a;
    return a;
  };
  try {
    return await run(asked);
  } finally {
    BkkLib.transitousGeocode = keep;
  }
}

test('a name-only stop is geocoded with its town first: a Győr "Vasútállomás" is not Kecskemét’s', async () => {
  const stop = { id: '', name: 'Vasútállomás', key: 'vasutallomas', area: 'Győr' };
  await placing((q) => (q === 'Vasútállomás Győr' ? [GYOR_STATION, ...VASUTALLOMAS] : VASUTALLOMAS), async (asked) => {
    assert.equal(await BkkLib.transitousPlace(stop), '47.6838,17.634');
    assert.deepEqual(asked, ['Vasútállomás Győr']);
  });
  /* A town answer with nothing in the town: the bare name is asked, and a
     stop in the town there is taken. */
  await placing((q) => (q === 'Vasútállomás' ? [...VASUTALLOMAS, GYOR_STATION] : VASUTALLOMAS), async (asked) => {
    assert.equal(await BkkLib.transitousPlace(stop), '47.6838,17.634');
    assert.deepEqual(asked, ['Vasútállomás Győr', 'Vasútállomás']);
  });
  /* A name that already names its town is asked as it is. */
  await placing(() => [GYOR_STATION], async (asked) => {
    await BkkLib.transitousPlace({ name: 'Győr, vasútállomás', area: 'Győr' });
    assert.deepEqual(asked, ['Győr, vasútállomás']);
  });
  /* Szombathely is in the bare answer: its town query finds it too. */
  await placing(() => VASUTALLOMAS, async () => {
    assert.equal(await BkkLib.transitousPlace({ name: 'Vasútállomás', area: 'Szombathely' }), '47.2381,16.6276');
  });
});

test('a failed town query is no stop in another town: with nothing in the town the place rejects', async () => {
  const down = new Error('HTTP 503');
  const stop = { name: 'Vasútállomás', area: 'Eger' };
  await placing((q) => (q === 'Vasútállomás Eger' ? down : VASUTALLOMAS), async () => {
    await assert.rejects(BkkLib.transitousPlace(stop), (err) => err === down);
  });
  /* The bare answer has the town's stop: that is good enough. */
  const eger = Object.assign({}, GYOR_STATION, { id: 'hu-eger_1', lat: 47.8892, lon: 20.3733, areas: [{ name: 'Eger', adminLevel: 8 }] });
  await placing((q) => (q === 'Vasútállomás Eger' ? down : [...VASUTALLOMAS, eger]), async () => {
    assert.equal(await BkkLib.transitousPlace(stop), '47.8892,20.3733');
  });
  /* Both failed: the outage still rejects, as before. */
  await placing(() => down, async () => {
    await assert.rejects(BkkLib.transitousPlace(stop));
  });
});

test('a feed area that is no town (Bahart’s Balaton) is not put in the query, and the bare answer stands', async () => {
  const siofok = {
    type: 'STOP', name: 'Siófok', id: 'hu-bahart_1', lat: 46.9077, lon: 18.0496,
    areas: [{ name: 'Siófok', adminLevel: 8 }],
  };
  const port = { id: 'bahart:SIO', name: 'Siófok', area: 'Balaton' };
  /* The town query would fail: it is not asked, and the bare name's stop
     is the answer, not a "try again". */
  await placing((q) => (q === 'Siófok' ? [siofok] : new Error('HTTP 503')), async (asked) => {
    assert.equal(await BkkLib.transitousPlace(port), '46.9077,18.0496');
    assert.deepEqual(asked, ['Siófok']);
  });
  await placing((q) => (q === 'Siófok' ? [siofok] : new Error('HTTP 503')), async (asked) => {
    assert.equal((await BkkLib.transitousStopRef(port, 'ferry')).lat, 46.9077);
    assert.deepEqual(asked, ['Siófok']);
  });
  /* A feed whose id names its town keeps the town-first query. */
  for (const stop of [
    { id: 'kecskemet-kisvasut:1', name: 'Vasútállomás', area: 'Kecskemét' },
    { id: 'volan-eger:5', name: 'Vasútállomás', area: 'Eger' },
    { id: 'hodmezovasarhely:9', name: 'Vasútállomás', area: 'Hódmezővásárhely' },
  ]) {
    await placing(() => VASUTALLOMAS, async (asked) => {
      await BkkLib.transitousPlace(stop);
      assert.equal(asked[0], `Vasútállomás ${stop.area}`);
    });
  }
  assert.equal(BkkLib.transitousTown({ id: 'volan-helyi:3', area: 'Volán helyi' }), '');
  assert.equal(BkkLib.transitousTown({ id: 'budapest-siklo:1', area: 'Budapest' }), 'Budapest');
  assert.equal(BkkLib.transitousTown({ id: 'hkir_123', area: 'Tata' }), 'Tata');
});

test('an apiKey of only spaces is no key and does not hide a sibling card’s real one', () => {
  const dash = {
    views: [{
      cards: [
        { type: 'custom:hungarian-transport-card', apiKey: '   ' },
        { type: 'custom:hungarian-transport-card', apiKey: 'real-key' },
        { type: 'custom:someone-else', apiKey: 'not-ours' },
      ],
    }],
  };
  assert.deepEqual(BkkLib.findApiKey(dash), ['real-key']);
  assert.deepEqual(BkkLib.findApiKey({ type: 'hungarian-transport-card', apiKey: '\t\n' }), []);
});

/* Székesfehérvár's menetbrand feed (`szekesfehervar`) left the city index:
   the Volán feed gives the same network as volan-szekesfehervar, with the
   trip ids the realtime feeds know. A card saved with the old feed moves
   over (config.js migrateRetiredCity, retired-cities.js). */
const OLD_SZFV_RAIL = {
  type: 'custom:hungarian-transport-card', name: 'Vasútállomás → Autóbusz-állomás',
  stopId: 'szekesfehervar:B283', stopName: 'Vasútállomás', routeIds: ['13G', '34', '44'],
  destKey: 'autóbusz-állomás', destName: 'Autóbusz-állomás', helyi: true, city: 'szekesfehervar',
  stopLat: 47.1837, stopLon: 18.4233, destStopId: 'szekesfehervar:B268d', destLat: 47.18824, destLon: 18.4101,
};
const OLD_SZFV_BUS = {
  type: 'custom:hungarian-transport-card', name: 'Autóbusz-állomás → Vasútállomás',
  stopId: 'szekesfehervar:B268a', stopName: 'Autóbusz-állomás', routeIds: ['44'],
  destKey: 'vasútállomás', destName: 'Vasútállomás', helyi: true, city: 'szekesfehervar',
  stopLat: 47.18883, stopLon: 18.40885, destStopId: 'szekesfehervar:B284', destLat: 47.1838, destLon: 18.42453,
};

test('a card saved with the retired Székesfehérvár feed takes volan-szekesfehervar and its stops', () => {
  const rail = normalizeCardConfig(OLD_SZFV_RAIL);
  assert.equal(rail.city, 'volan-szekesfehervar');
  assert.equal(rail.stopId, 'volan-szekesfehervar:hkir_666084_11');
  assert.equal(rail.stopName, 'Székesfehérvár, vasútállomás');
  assert.deepEqual([rail.stopLat, rail.stopLon], [47.18366, 18.42317]);
  assert.equal(rail.destStopId, 'volan-szekesfehervar:hkir_665908');
  assert.equal(rail.destName, 'Székesfehérvár, autóbusz-állomás');
  assert.equal(rail.destKey, 'székesfehérvár, autóbusz-állomás');
  assert.deepEqual([rail.destLat, rail.destLon], [47.18854, 18.40948]);
  /* The title and everything else the user set stay. */
  assert.equal(rail.name, OLD_SZFV_RAIL.name);
  assert.deepEqual(rail.routeIds, OLD_SZFV_RAIL.routeIds);
  const bus = normalizeCardConfig(OLD_SZFV_BUS);
  assert.equal(bus.stopId, 'volan-szekesfehervar:hkir_665908');
  assert.equal(bus.destStopId, 'volan-szekesfehervar:hkir_666084');
  assert.equal(bus.destKey, 'székesfehérvár, vasútállomás');
  /* The saved config itself is not touched. */
  assert.equal(OLD_SZFV_RAIL.city, 'szekesfehervar');
});

test('a retired-feed destination saved without its stop id is found by its name', () => {
  const cfg = normalizeCardConfig(Object.assign({}, OLD_SZFV_RAIL, { destStopId: undefined }));
  assert.equal(cfg.destStopId, 'volan-szekesfehervar:hkir_665908');
  assert.equal(cfg.destName, 'Székesfehérvár, autóbusz-állomás');
  assert.equal(cfg.destKey, 'székesfehérvár, autóbusz-állomás');
  const slash = normalizeCardConfig({ city: 'szekesfehervar', destKey: 'kassai utca / nagyszombati utca' });
  assert.equal(slash.destName, 'Székesfehérvár, Kassai utca/Nagyszombati utca');
  /* The old names carry no town: a comma in one is the stop's own. */
  const hospital = normalizeCardConfig({ city: 'szekesfehervar', destKey: 'kórház, rendelőintézet', destName: 'Kórház, Rendelőintézet' });
  assert.equal(hospital.destName, 'Székesfehérvár, Kórház, Rendelőintézet');
  assert.equal(hospital.destStopId, 'volan-szekesfehervar:hkir_665998');
  /* The Volán feed spells it "lakóngyed", with or without a saved place. */
  [{ destLat: 47.1825, destLon: 18.4105 }, {}].forEach((at) => {
    const typo = normalizeCardConfig(Object.assign({ city: 'szekesfehervar', destKey: 'tóvárosi lakónegyed',
      destName: 'Tóvárosi lakónegyed' }, at));
    assert.equal(typo.destName, 'Székesfehérvár, Tóvárosi lakóngyed');
    assert.equal(typo.destKey, 'székesfehérvár, tóvárosi lakóngyed');
  });
  /* Another name at the saved place: the stop there. */
  const place = normalizeCardConfig({ city: 'szekesfehervar', destKey: 'tóváros', destName: 'Tóváros', destLat: 47.1825, destLon: 18.4105 });
  assert.equal(place.destStopId, 'volan-szekesfehervar:hkir_666081');
  /* Nothing of that name and no place within 100 m: the destination stays. */
  const far = normalizeCardConfig({ city: 'szekesfehervar', destKey: 'sehol', destName: 'Sehol', destLat: 47.3, destLon: 18.6 });
  assert.equal(far.destName, 'Sehol');
});

test('a migrated card whose destination was saved by name goes to the railway station, not to any stop of the town', () => {
  const cfg = normalizeCardConfig(Object.assign({}, OLD_SZFV_BUS, { destStopId: undefined, destLat: undefined, destLon: undefined }));
  assert.equal(cfg.destName, 'Székesfehérvár, vasútállomás');
  const st = (i, id, name, lat, lon) => ({ i, op: 0, id: 'volan-szekesfehervar:' + id, num: id.slice(5), name,
    key: BkkLib.norm(name), fold: BkkLib.fold(name), lat, lon });
  const stops = [
    st(0, 'hkir_665908', 'Székesfehérvár, autóbusz-állomás', 47.18854, 18.40948),
    st(1, 'hkir_665935', 'Székesfehérvár, Csapó utca', 47.1935, 18.4137),
    st(2, 'hkir_666084', 'Székesfehérvár, vasútállomás', 47.18366, 18.42317),
  ];
  const at = BkkLib.volanDay(0).mins;
  const idx = {
    c: [['1111111', '20000101', '20991231']], ops: [{ i: 0, id: 'volan-szekesfehervar', name: 'Székesfehérvár' }],
    byNum: new Map(stops.map((s) => ['0:' + s.num, s])), byKey: new Map(), byId: new Map(stops.map((s) => [s.id, s])), stops,
    t: [[0, '44', [0, 1, 2], [at + 5, at + 7, at + 14]], [0, '12', [0, 1], [at + 6, at + 8]]],
  };
  const board = (c) => BkkLib.gtfsDepartures(idx, c.stopId, { key: c.destKey, name: c.destName, id: c.destStopId }, c.stopName,
    0, '#0F6FC6', '#ffffff', 'bus', 'BUS', 120).map((r) => [r.label, r.travel]);
  assert.deepEqual(board(cfg), [['44', 9]]);
  /* One migrated and saved again in the editor before the id was filled. */
  const saved = normalizeCardConfig(Object.assign({}, cfg, { destStopId: '' }));
  assert.equal(saved.destStopId, '');
  assert.deepEqual(board(saved), [['44', 9]]);
});

test('a stop the retired-feed table does not know keeps its id; other cities are untouched', () => {
  const odd = normalizeCardConfig({ city: 'szekesfehervar', stopId: 'szekesfehervar:NOPE', stopName: 'Sehol' });
  assert.equal(odd.city, 'volan-szekesfehervar');
  assert.equal(odd.stopId, 'szekesfehervar:NOPE');
  assert.equal(odd.stopName, 'Sehol');
  const miskolc = { city: 'miskolc', stopId: 'miskolc:1', stopName: 'Aba utca', destKey: 'x' };
  assert.deepEqual(normalizeCardConfig(miskolc), Object.assign({ routeIds: [] }, miskolc));
  assert.deepEqual(migrateRetiredCity({ city: 'constructor' }), { city: 'constructor' });
  /* Every stop the table names is one of the new feed's. */
  Object.values(RETIRED_CITIES).forEach((ret) => {
    assert.ok(ret.to.length > 100);
    Object.values(ret.from).forEach((n) => assert.ok(Array.isArray(ret.to[n]) && /^hkir_/.test(ret.to[n][0])));
  });
});

test('Székesfehérvár keeps its look after the move: the city blue, no Volán yellow theme', () => {
  assert.equal(operatorTheme('helyi', 'volan-szekesfehervar'), 'fehervar');
  assert.equal(operatorTheme('helyi', 'szekesfehervar'), 'fehervar');
  /* The other Volánbusz town networks keep the Volán theme. */
  assert.equal(operatorTheme('helyi', 'volan-gyor'), 'volan');
  assert.equal(operatorTheme('helyi', 'miskolc'), 'mvk');
});

test('a migrated Székesfehérvár card lists the Volán town trips, asked by their trip id', async () => {
  const day = BkkLib.volanDay(0);
  /* A departure 20 minutes from now; late at night one of today's service
     day past 24:00. */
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
    t: [[0, '44', [0, 1, 2], [dep, dep + 3, dep + 6], 3, -1, 'hkir_44_1-3']],
  };
  const body = gzipSync(Buffer.from(JSON.stringify(idx)));
  const keepFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200 });
  BkkLib._idx.clear();
  try {
    const cfg = normalizeCardConfig(OLD_SZFV_RAIL);
    const ix = BkkLib.indexResolver({ cityIndex: 'https://own.invalid/szfv-city.json.gz' });
    const rows = await BkkLib.cityDepartures(ix, cfg.stopId, { key: cfg.destKey, name: cfg.destName },
      cfg.stopName, cfg.city, 120);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, '44');
    assert.equal(rows[0].color, '#0F6FC6');
    assert.equal(rows[0].text, '#ffffff');
    assert.equal(rows[0].rt.feed, 'volan-szekesfehervar');
    assert.equal(rows[0].rt.trip, 'hkir_44_1-3');
    /* The old card, as saved, finds nothing in the Volán town feed. */
    const old = await BkkLib.cityDepartures(ix, OLD_SZFV_RAIL.stopId,
      { key: OLD_SZFV_RAIL.destKey, name: OLD_SZFV_RAIL.destName }, OLD_SZFV_RAIL.stopName, 'volan-szekesfehervar', 120);
    assert.equal(old.length, 0);
  } finally {
    globalThis.fetch = keepFetch;
    BkkLib._idx.clear();
  }
});

/* A town with two lines (times in minutes from now), its realtime feed's
   answers by trip id and, when it has one, mavplusz.hu's (planner). */
async function lateBoard(times, answers, opts) {
  opts = opts || {};
  const day = BkkLib.volanDay(0);
  const at = (min) => (day.mins + min + 1440) % 1440;
  const idx = {
    v: 29, feed: 'test', sh: {}, o: [['oroshaza', 'Orosháza']],
    s: [['oroshaza:1', 'A tér', '1', 0], ['oroshaza:2', 'B tér', '2', 0], ['oroshaza:3', 'A tér', '3', 0]],
    g: [4656000, 2066000, 4657000, 2068000, 4656010, 2066010],
    c: [['1111111', '20200101', '20991231']], a: [[]], r: [[]],
    t: times.map(([label, min, id, stops]) => [0, label, stops || [0, 1],
      (stops || [0, 1]).map((_s, i) => at(min) + i * 9), 3, -1, id]),
  };
  const body = gzipSync(Buffer.from(JSON.stringify(idx)));
  const keepFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200 });
  const clear = () => ['_idx', '_rtKnown', '_rtCache', '_rtFlags'].forEach((k) => BkkLib[k].clear());
  clear();
  const asked = [];
  const hass = {
    states: {},
    services: { hungarian_transport: Object.assign({ realtime: {} }, opts.services) },
    connection: { sendMessagePromise: async (msg) => {
      if (msg.service !== 'realtime') return { response: opts.planner };
      const trips = {};
      msg.service_data.trips.forEach((trip) => {
        asked.push(trip.trip_id);
        if (answers[trip.trip_id]) trips[trip.key] = answers[trip.trip_id];
      });
      return { response: { trips } };
    } },
  };
  try {
    const ix = BkkLib.indexResolver({ cityIndex: 'https://own.invalid/late-city.json.gz' });
    const cfg = {
      stopId: 'oroshaza:1', stopName: 'A tér', destStopId: 'oroshaza:2', destKey: 'b tér', destName: 'B tér',
      routeIds: [], minutesAfter: 60, helyi: true, city: 'oroshaza',
    };
    const own = BkkLib.boardSources(BkkLib.cardContext({
      cfg: () => cfg, hass: () => hass, apiKey: () => '', tripCache: () => ({}), indexes: () => ix,
    }));
    let fills = 0;
    const src = Object.assign({}, own, {
      transitous: async (rows) => { fills += 1; return rows; }, coachGps: async (_h, rows) => rows,
    }, opts.own ? { timetables: async (...args) => (await own.timetables(...args)).concat(opts.own) } : {});
    const card = screen(cfg, { hass, mode: 'helyi', board: { rows: opts.before || [] } });
    await card.poll(src);
    const first = card.board.rows.map((r) => [r.label, r.delay / 60]);
    await card.poll(src);
    return { first, second: card.board.rows.map((r) => [r.label, r.delay / 60]), rows: card.board.rows, asked, fills };
  } finally {
    globalThis.fetch = keepFetch;
    clear();
  }
}

test('a card just opened lists the late bus whose timetable time has passed', async () => {
  const times = [['10', -4, 'late'], ['11', -6, 'left'], ['12', -8, 'off'], ['13', -9, 'silent'],
    ['14', -5, 'passed'], ['15', -50, 'old'], ['20', 40, 'ok']];
  const answers = {
    late: { delay: 600 }, left: { delay: 60 }, off: { canceled: true },
    /* The vehicle's delay now, past the stop maybe. */
    passed: { delay: 900, approx: true }, old: { delay: 3600 }, ok: { delay: 0 },
  };
  const got = await lateBoard(times, answers);
  assert.deepEqual(got.first, [['10', 10], ['20', 0]]);
  /* The next poll has it from the feed's known delay, once. */
  assert.deepEqual(got.second, [['10', 10], ['20', 0]]);
  assert.equal(got.fills, 0);
  assert.ok(!got.asked.includes('old'));
});

test('a late bus is the board when nothing else is due, not "no departures"', async () => {
  const got = await lateBoard([['10', -4, 'late']], { late: { delay: 600 } });
  assert.deepEqual([got.first, got.second, got.fills], [[['10', 10]], [['10', 10]], 0]);
  const none = await lateBoard([['10', -4, 'left']], { left: { delay: 0 } });
  assert.deepEqual([none.first, none.fills], [[], 2]);
});

test('a trip that calls at the stop twice within minutes is not listed late beside its call still due', async () => {
  /* A tér at -4, the pole across at +5: one departure. */
  const got = await lateBoard([['10', -4, 'loop', [0, 2, 1]]], { loop: { delay: 600 } });
  assert.equal(got.first.length, 1);
});

test('two late buses of a line in one minute: another source’s row stands for one of them, not both', async () => {
  const day = BkkLib.volanDay(0);
  const sched = day.base + (day.mins - 4) * 60;
  const known = (extra) => bus('fill:1', 0, Object.assign({
    label: '10', source: 'futar', sched, dep: sched + 660, delay: 660, head: 'B tér',
  }, extra));
  const answers = { a: { delay: 600 }, b: { delay: 900 } };
  const late = async (times, row) => (await lateBoard(times, answers, { own: [row] })).first;
  assert.deepEqual(await late([['10', -4, 'a'], ['10', -4, 'b', [0, 1, 2]]], known()), [['10', 11], ['10', 15]]);
  assert.deepEqual(await late([['10', -4, 'a']], known()), [['10', 11]]);
  assert.deepEqual(await late([['10', -4, 'a']], known({ label: '11' })), [['10', 10], ['11', 11]]);
});

/* No internet: neither mavplusz.hu nor ELVIRA answers. */
const scheduledTrain = (n, depMin) => rail({
  tripId: `mavplusz:1:${n}:20261230`, label: 'Sz', trainNumber: String(n), head: 'Budapest-Déli', source: 'mavplusz',
  dep: T0 + depMin * 60, sched: T0 + depMin * 60, travel: 39,
});
const PLANNER_HASS = { states: {}, services: { hungarian_transport: { elvira_between: {}, planner_board: {} } } };
const ELVIRA_DOWN = { rows: [], error: 'elvira_unavailable', detail: 'no network' };

test('a MÁV board without internet lists the timetable’s trains, and ELVIRA’s again once it answers', async () => {
  let answer = ELVIRA_DOWN;
  const { src, clock, count } = sources({
    elvira: async () => answer,
    transitous: async () => null,
    mavTimetable: async () => [scheduledTrain(849, 20), scheduledTrain(871, 45), scheduledTrain(4711, 60)],
  });
  const card = screen(Object.assign({ mav: true }, KELENFOLD), {
    hass: ELVIRA_HASS,
    board: { rows: [ic('849', '849', 'TÓPART', 20, { source: 'elvira', delay: 4 })] },
  });
  /* A blip: the train known stays, the timetable is not read. */
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'elvira:849');
  assert.equal(errKey(card.board.banner), 'errElviraDown');
  assert.equal(count('mavTimetable'), 0);
  /* A longer outage: the timetable adds the trains not known, once. */
  clock.ms += 3 * 60000;
  for (let i = 0; i < 2; i += 1) {
    await card.poll(src);
    assert.equal(ids(card.board.rows), 'elvira:849,mavplusz:1:871:20261230,mavplusz:1:4711:20261230');
    assert.equal(card.board.rows[0].delay, 4);
    assert.equal(errKey(card.board.banner), 'errMavTimetable');
    assert.equal(card.board.filled, false);
  }
  /* mavplusz.hu answers again, without a train, and ELVIRA does not: no
     outage, and the timetable's trains go; the one known stays. */
  const back = sources({
    elvira: async () => ELVIRA_DOWN, planner: async () => [], transitous: async () => null,
    mavTimetable: async () => [scheduledTrain(849, 20)],
  });
  back.clock.ms = clock.ms;
  const half = screen(Object.assign({ mav: true }, KELENFOLD), {
    hass: PLANNER_HASS, board: { rows: card.board.rows.map((row) => Object.assign({}, row)) },
  });
  await half.poll(back.src);
  assert.equal(ids(half.board.rows), 'elvira:849');
  assert.equal(errKey(half.board.banner), 'errElviraDown');
  assert.equal(back.count('mavTimetable'), 0);
  /* The connection is back: the live board alone. */
  answer = { rows: [ic('871', '871', 'BALATON', 45)], error: '', detail: '' };
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'elvira:871');
  assert.equal(card.board.banner, '');
  assert.equal(card.state.mavDownSince, 0);
});

test('an empty MÁV board without internet asks Transitous, then the timetable at once', async () => {
  const over = { elvira: async () => ELVIRA_DOWN, transitous: async () => null, mavTimetable: async () => [scheduledTrain(849, 20)] };
  const card = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { loading: true } });
  await card.poll(sources(over).src);
  assert.equal(ids(card.board.rows), 'mavplusz:1:849:20261230');
  assert.equal(errKey(card.board.banner), 'errMavTimetable');
  assert.equal(card.board.loading, false);
  /* The next poll reads it again, under the same banner. */
  await card.poll(sources(Object.assign({}, over, { mavTimetable: async () => [scheduledTrain(849, 20), scheduledTrain(871, 45)] })).src);
  assert.equal(ids(card.board.rows), 'mavplusz:1:849:20261230,mavplusz:1:871:20261230');
  assert.equal(errKey(card.board.banner), 'errMavTimetable');
  /* Every train cancelled at the planner: none from the timetable. */
  const cancelled = screen(Object.assign({ mav: true }, KELENFOLD), { hass: PLANNER_HASS, board: { loading: true } });
  await cancelled.poll(sources(Object.assign({}, over, { planner: async () => [] })).src);
  assert.equal(ids(cancelled.board.rows), '');
  assert.equal(errKey(cancelled.board.banner), 'errElviraDown');
  /* Transitous answers: its rows have live times. */
  const fill = sources(Object.assign({}, over, {
    transitous: async () => [rail({ tripId: 'motis:hu-mav_9702', label: '9702', trainNumber: '9702', dep: T0 + 1200, sched: T0 + 1200 })],
  }));
  const online = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { loading: true } });
  await online.poll(fill.src);
  assert.equal(ids(online.board.rows), 'motis:hu-mav_9702');
  assert.equal(fill.count('mavTimetable'), 0);
  /* No timetable either, or a refusal that is no outage: ELVIRA's banner. */
  for (const own of [{ mavTimetable: async () => { throw new Error('gone'); } },
    { elvira: async () => ({ rows: [], error: 'elvira_rate_limited', detail: '' }) }]) {
    const none = screen(Object.assign({ mav: true }, KELENFOLD), { hass: ELVIRA_HASS, board: { loading: true } });
    await none.poll(sources(Object.assign({}, over, own)).src);
    assert.equal(ids(none.board.rows), '');
    assert.equal(errKey(none.board.banner), 'errElviraDown');
  }
});

test('a BKK board without internet goes on from the timetable, and FUTÁR’s again once it answers', async () => {
  const planned = (id, depMin, label = '7') => bus(`gtfs:bkk:${id}`, depMin, { source: 'gtfs', label });
  const live = bus('BKK_1', 10, { source: 'futar', dep: T0 + 720, delay: 120 });
  let answer = async () => [Object.assign({}, live)];
  const { src, clock, count, calls } = sources({
    timetables: async () => answer(),
    transitous: async () => null,
    bkkTimetable: async () => [planned('a', 10), planned('b', 10, '8'), planned('c', 25)],
  });
  const cfg = { stopId: 'BKK_F00941', stopName: 'Oktogon M', destKey: 'zuglo', destName: 'Zugló', destStopId: 'BKK_F1', routeIds: ['BKK_0070'] };
  const card = screen(cfg, { mode: 'bkk', apiKey: 'k' });
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'BKK_1');
  /* A blip: FUTÁR's banner over the departures known. */
  answer = async () => { throw new TypeError('Failed to fetch'); };
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'BKK_1');
  assert.equal(count('bkkTimetable'), 0);
  /* A longer outage: the timetable's other departures, once each. */
  clock.ms += 3 * 60000;
  for (let i = 0; i < 2; i += 1) {
    await card.poll(src);
    assert.equal(ids(card.board.rows), 'gtfs:bkk:b,BKK_1,gtfs:bkk:c');
    assert.equal(errKey(card.board.banner), 'errBkkTimetable');
    assert.equal(card.board.loading, false);
  }
  assert.deepEqual(calls.find((c) => c[0] === 'bkkTimetable')[1][1], {
    stopId: 'BKK_F00941', stopName: 'Oktogon M', dest: { id: 'BKK_F1', name: 'Zugló', key: 'zuglo' }, routeIds: ['BKK_0070'], minutesAfter: 180,
    walkMinutes: undefined,
  });
  /* The timetable ends or FUTÁR refuses: its rows go, the known one stays. */
  const both = { rows: card.board.rows, banner: card.board.banner };
  for (const [err, timetable] of [[new TypeError('Failed to fetch'), null], [{ i18nKey: 'errApiKeyBad' }, [planned('a', 10)]]]) {
    Object.assign(card.board, both);
    await card.poll(sources({
      now: () => clock.ms, timetables: async () => { throw err; }, transitous: async () => null, bkkTimetable: async () => timetable,
    }).src);
    assert.equal(ids(card.board.rows), 'BKK_1');
    assert.notEqual(errKey(card.board.banner), 'errBkkTimetable');
  }
  answer = async () => [Object.assign({}, live)];
  await card.poll(src);
  assert.equal(ids(card.board.rows), 'BKK_1');
  assert.equal(card.board.banner, '');
  assert.equal(card.state.futarDownSince, 0);
  /* A first poll without internet; a refused key is no outage. */
  const outage = { i18nKey: 'errFutarDown' };
  for (const [err, rows] of [[outage, 3], [{ i18nKey: 'errApiKeyBad' }, 0]]) {
    const first = screen(cfg, { mode: 'bkk', apiKey: 'k', board: { loading: true } });
    /* The second poll reads the timetable again: its rows are not kept as
       FUTÁR's. */
    for (let i = 0; i < 2; i += 1) {
      await first.poll(sources({
        timetables: async () => { throw err; },
        transitous: async () => null,
        bkkTimetable: async () => [planned('a', 10), planned('b', 10, '8'), planned('c', 25)],
      }).src);
      assert.equal(first.board.rows.length, rows);
      assert.equal(first.board.loading, false);
      assert.equal(errKey(first.board.banner), rows ? 'errBkkTimetable' : 'errApiKeyBad');
    }
  }
});
