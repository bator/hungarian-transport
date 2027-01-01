/* The cards' ticket layout and the trains' names, as a card shows them: the
   modules in src/, jsdom and the real Leaflet. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:8123/local/hungarian-transport/', pretendToBeVisual: true,
});
for (const key of ['window', 'document', 'customElements', 'HTMLElement', 'Element',
  'navigator', 'getComputedStyle', 'CSSStyleDeclaration', 'Node', 'Event', 'CustomEvent', 'localStorage']) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
const observers = new Set();
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.ResizeObserver = class {
  observe() { observers.add(this); }

  disconnect() { observers.delete(this); }
};
{
  const module = { exports: {} };
  new Function('module', 'exports', readFileSync(new URL('./dist/leaflet/leaflet.js', import.meta.url), 'utf8'))(module, module.exports);
  dom.window.L = module.exports;
}
await import('./src/index.js');
const { BkkLib } = await import('./src/lib/core.js');
const { TICKET_CSS } = await import('./src/ticket.js');

/* The clock can be moved on. */
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const later = (sec) => { skew += sec * 1000; };
const settle = () => new Promise((r) => { setTimeout(r, 25); });

const warnings = [];
console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
const cards = [];
afterEach(() => {
  cards.splice(0).forEach((c) => c.remove());
  warnings.length = 0;
  skew = 0;
});

/* ELVIRA: `answer(data)` gives the departures of a call, or throws. */
const withElvira = (answer) => {
  const calls = [];
  return {
    calls,
    hass: {
      states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } },
      connection: { sendMessagePromise: async (msg) => {
        if (msg.service !== 'elvira_between') return { response: {} };
        calls.push(msg.service_data);
        return { response: { departures: await answer(msg.service_data) } };
      } },
    },
  };
};
const make = (tag, config, hass) => {
  const card = document.createElement(tag);
  cards.push(card);
  document.body.appendChild(card);
  card._reloadSafe = () => {};
  card._ensureDests = () => {};
  card.hass = hass || { states: {}, language: 'hu' };
  card.setConfig({ language: 'hu', stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: 'y',
    destStopId: 'BKK_005503269', destName: 'Székesfehérvár', ...config });
  card._boardAt = Date.now();
  return card;
};
const q = (card, sel) => card.shadowRoot.querySelector(sel);
const count = (card, sel) => card.shadowRoot.querySelectorAll(sel).length;

const sec = () => Math.floor(Date.now() / 1000);
const busRow = (label, min, more) => ({
  type: 'BUS', label, headsign: `Cél ${label}`, depTs: sec() + min * 60, schedTs: sec() + min * 60, attime: '08:00',
  predicted_attime: '08:00', color: '009EE3', textcolor: 'FFFFFF', icon: 'mdi:bus', tripId: `T${label}`, travelMin: 10, ...more,
});
const LINE = [[47.48, 19.05], [47.49, 19.06], [47.50, 19.07], [47.51, 19.08]];
const GEO = { shape: LINE, board: LINE[1], alight: LINE[2] };
const live = (card) => count(card, '.tk-map .ht-veh-dot-live');
const lines = (card) => (card._ticketMap.layer ? card._ticketMap.layer.getLayers().filter((l) => l.getLatLngs) : []);

/* A departure card as a ticket, its route sources in hand. */
const ticket = (rows, sources = {}, config = {}) => {
  const card = make('hungarian-transport-card', { design: 'ticket', ...config });
  const asked = [];
  card._loadRowMapShape = async (row) => { asked.push(row.label); return (sources.shape || (() => GEO))(row); };
  card._rowTimedStops = async (row) => (sources.timed || (() => []))(row);
  card._rows = rows;
  card._paint();
  return { card, asked };
};

/* One itinerary of the planner; `fake` stands in for its plan. */
const leg = (label, from, more) => ({
  rail: true, label, color: '000000', text: 'b0cb1f', from: 'Kelenföld', fromId: from || 'hu-mav_005501024',
  to: 'Székesfehérvár', toId: 'hu-mav_005503269', headsign: 'Székesfehérvár',
  startMs: Date.now() + 3600000, endMs: Date.now() + 7200000, minutes: 60, tripId: `t-${label}`, ...more,
});
const trip = (...legs) => ({ startMs: legs[0].startMs, endMs: legs[0].endMs, durationMin: 60, transfers: 0, legs });
const planner = (list, hass, more) => {
  const card = document.createElement('hungarian-transit-stop-card-plan');
  const real = card._plan;
  const fake = {
    timed: true, list, openIndex: 0, shown: list[0], loading: false, failed: false, stale: false, pair: 1,
    when: { mode: 'depart', at: Date.now() }, ...more,
  };
  card._plan = new Proxy(real, { get: (o, k) => {
    if (k === 'pairToken') return () => fake.pair;
    if (k === 'samePair') return (p) => p === fake.pair;
    if (k in fake) return fake[k];
    return typeof o[k] === 'function' ? o[k].bind(o) : o[k];
  } });
  cards.push(card);
  document.body.appendChild(card);
  card._reloadSafe = () => {};
  card._ensureDests = () => {};
  card._mountPlannerInlineMap = () => {};
  card.hass = hass || { states: {}, language: 'hu' };
  card.setConfig({ language: 'hu', design: 'ticket', stopId: 'x', destKey: 'y', stopName: 'A', destName: 'B' });
  card._boardAt = Date.now();
  card._paint();
  return { card, fake };
};
const badges = (card) => [...card.shadowRoot.querySelectorAll('.itin-head .j-badge')].map((b) => b.textContent);

/* ---- The trains' names ---- */

const railRow = (label, more) => ({
  ...busRow(label, 20), type: 'RAIL', vehicle: 'RAIL', color: '000000', textcolor: 'b0cb1f', headsign: 'Székesfehérvár',
  source: 'motis', tripId: `motis:${label}`, ...more,
});

test('a BKK board asks ELVIRA once and shows the name it gave', async () => {
  const { hass, calls } = withElvira(() => [{ trainNumber: '41001', label: 'G43', end: 'Székesfehérvár' }]);
  const card = make('hungarian-transport-card', {}, hass);
  card._rows = [railRow('SZ 41001')];
  card._paint();
  assert.equal(q(card, '.badge').textContent, 'Sz');
  assert.equal(q(card, '.num').textContent, '41001');
  await settle();
  assert.equal(q(card, '.badge').textContent, 'G43');
  card._paint();
  card._tickPaint();
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].origin_code, '005501024');
  assert.equal(calls[0].dest_code, '005503269');
});

test('the planner asks for its itineraries\' trains, also with a train on its board', async () => {
  const { hass, calls } = withElvira(() => [{ trainNumber: '41101', label: 'G43' }]);
  const { card } = planner([trip(leg('SZ 41101'))], hass);
  card._rows = [railRow('SZ 41102')];
  card._paint();
  await settle();
  card._paint();
  assert.deepEqual(badges(card), ['G43']);
  /* Its board's trains are the board module's to ask for. */
  assert.equal(calls.length, 1);
});

test('the trains of a stop pair changed while ELVIRA answers have their turn', async () => {
  const gates = [];
  const { hass, calls } = withElvira((data) => new Promise((r) => {
    gates.push(() => r([{ trainNumber: data.origin_code === '005501024' ? '41201' : '41202', label: 'Z30' }]));
  }));
  const { card, fake } = planner([trip(leg('SZ 41201'))], hass);
  await settle();
  fake.pair = 2;
  fake.list = [trip(leg('SZ 41202', 'hu-mav_005510009'))];
  fake.shown = fake.list[0];
  card._paint();
  await settle();
  assert.equal(calls.length, 1);
  gates.shift()();
  await settle();
  assert.equal(calls.length, 2);
  gates.shift()();
  await settle();
  assert.deepEqual(badges(card), ['Z30']);
});

test('a name another card asked for reaches the planner that waited for it', async () => {
  const gates = [];
  const { hass, calls } = withElvira(() => new Promise((r) => { gates.push(() => r([{ trainNumber: '41301', label: 'Z30' }])); }));
  const one = planner([trip(leg('SZ 41301'))], hass).card;
  const two = planner([trip(leg('SZ 41301'))], hass).card;
  await settle();
  gates.forEach((open) => open());
  await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual([badges(one), badges(two)], [['Z30'], ['Z30']]);
});

const trains = (...legs) => BkkLib.journeyTrains([{ legs }]);
const ix = BkkLib.indexResolver();

test('four stations a round, one call each, and the rest the next time', async () => {
  const { hass, calls } = withElvira(() => [{ trainNumber: '1', label: 'X' }]);
  const six = trains(...[0, 1, 2, 3, 4, 5].flatMap((i) => [
    leg(`SZ 4140${i}`, `hu-mav_00550200${i}`), leg(`SZ 4141${i}`, `hu-mav_00550200${i}`),
  ]));
  await BkkLib.askTrainNames(ix, hass, six);
  assert.deepEqual(calls.map((c) => c.origin_code), ['005502000', '005502001', '005502002', '005502003']);
  await BkkLib.askTrainNames(ix, hass, six);
  assert.deepEqual(calls.slice(4).map((c) => c.origin_code), ['005502004', '005502005']);
});

test('a train ELVIRA does not list waits an hour, one whose call failed a minute', async () => {
  let down = true;
  const { hass, calls } = withElvira(() => {
    if (down) throw new Error('dropped');
    return [{ trainNumber: '1', label: 'X' }];
  });
  const one = trains(leg('SZ 41501'));
  const ask = () => BkkLib.askTrainNames(ix, hass, one);
  await ask();
  down = false;
  await ask();
  assert.equal(calls.length, 1);
  later(61);
  await ask();
  assert.equal(calls.length, 2);
  later(3500);
  await ask();
  assert.equal(calls.length, 2);
  later(200);
  await ask();
  assert.equal(calls.length, 3);
});

test('a destination without a station code does not keep the station from being asked', async () => {
  const { hass, calls } = withElvira(() => [{ trainNumber: '41602', label: 'G10' }]);
  const two = trains(leg('SZ 41601', '', { to: 'Wien Hbf', toId: 'at-x_1' }), leg('SZ 41602'));
  assert.equal(await BkkLib.askTrainNames(ix, hass, two), true);
  assert.deepEqual(calls.map((c) => c.dest_code), ['005503269']);
});

test('a name is kept between page loads and asked for again after a week', async () => {
  let line = 'G43';
  const { hass, calls } = withElvira(() => [{ trainNumber: '41701', label: line }]);
  const legs = [leg('SZ 41701')];
  const journeys = [{ legs }];
  const ask = () => BkkLib.askTrainNames(ix, hass, trains(...legs));
  await ask();
  assert.equal(JSON.parse(localStorage.getItem('hungarian_transport_train_lines'))['41701'].label, 'G43');
  line = 'Z30';
  later(6 * 86400);
  assert.equal(await ask(), false);
  assert.equal(calls.length, 1);
  later(2 * 86400);
  BkkLib.nameJourneys(journeys);
  assert.equal(legs[0].label, 'G43');
  assert.equal(await ask(), true);
  assert.equal(BkkLib.nameJourneys(journeys), true);
  assert.equal(legs[0].label, 'Z30');
});

test('a day of trains fits among the names kept', () => {
  BkkLib.rememberTrainLines([{ trainNumber: '41801', label: 'G43' }]);
  later(1);
  BkkLib.rememberTrainLines(Array.from({ length: 2000 }, (_, i) => ({ trainNumber: String(50000 + i), label: 'S10' })));
  assert.equal(BkkLib.knownTrainLine('41801'), 'G43');
});

test('a number read off a FUTÁR trip id names the train only where ELVIRA\'s ends where it goes', async () => {
  /* BKK_87141 is not the 8714 to Siófok. */
  const row = (more) => ({ type: 'RAIL', vehicle: 'rail', label: 'Sz', trainNumber: '8714', tripId: 'BKK_87141_212', source: 'futar',
    headsign: 'Budapest-Déli', color: '', textcolor: '', depTs: sec() + 600, ...more });
  const named = (r) => { BkkLib.nameRows([r]); return r.label; };
  BkkLib.rememberTrainLines([{ trainNumber: '8714', label: 'S36', end: 'Siófok' }]);
  assert.equal(named(row()), 'Sz');
  assert.equal(named(row({ headsign: 'Siófok' })), 'S36');
  /* FUTÁR's own number needs no such proof; a long-distance train is no stopping one. */
  assert.equal(named(row({ label: 'SZ 8714' })), 'S36');
  assert.equal(named(row({ label: 'IC', headsign: 'Siófok' })), 'IC');
  /* A name kept by an older version has no terminus: asked for once more. */
  BkkLib.rememberTrainLines([{ trainNumber: '8715', label: 'S36' }]);
  const { hass, calls } = withElvira(() => [{ trainNumber: '8715', label: 'S36', end: 'Budapest-Déli' }]);
  const old = row({ trainNumber: '8715', tripId: 'BKK_87151_212' });
  assert.equal(named(old), 'Sz');
  const ends = [{ id: 'BKK_005501024', name: 'K' }, { id: 'BKK_005503269', name: 'S' }];
  assert.equal(await BkkLib.askTrainNames(ix, hass, BkkLib.rowTrains([old], ...ends)), true);
  assert.equal(named(old), 'S36');
  assert.equal(await BkkLib.askTrainNames(ix, hass, BkkLib.rowTrains([old], ...ends)), false);
  assert.equal(calls.length, 1);
});

test('a listed train without a name of its own is not asked for over and over', async () => {
  const { hass, calls } = withElvira(() => [{ trainNumber: '863', label: '863', end: 'Székesfehérvár' }]);
  const row = railRow('IC', { trainNumber: '8634', tripId: 'BKK_8634_67', source: 'futar' });
  for (let i = 0; i < 6; i += 1) {
    await BkkLib.askTrainNames(ix, hass, BkkLib.rowTrains([row], { id: 'BKK_005501024', name: 'K' }, { id: 'BKK_005503269', name: 'S' }));
    later(601);
  }
  assert.equal(calls.length, 1);
});

test('only trains are asked for, and one that runs abroad keeps its name', () => {
  BkkLib.rememberTrainLines([{ trainNumber: '41901', label: 'TÓPART' }]);
  const foreign = leg('IC 41901', 'de-DELFI_1', { toId: 'de-DELFI_2' });
  const home = leg('IC 41901', 'at-x_1');
  const bus = leg('41901', '', { rail: undefined });
  BkkLib.nameJourneys([{ legs: [foreign, home, bus] }]);
  assert.deepEqual([foreign.label, home.label, bus.label], ['IC 41901', 'TÓPART', '41901']);
  assert.deepEqual(trains(foreign, bus), []);
});

test('the sources\' own trains can be asked for: their station and kind are on the leg', () => {
  const at = (min) => new Date(Date.UTC(2027, 0, 4, 8, min)).toISOString();
  const motis = BkkLib.motisJourney({ duration: 2400, startTime: at(0), endTime: at(40), legs: [
    { mode: 'REGIONAL_RAIL', routeShortName: 'SZ 42001', duration: 2400, startTime: at(0), endTime: at(40),
      from: { name: 'A', stopId: 'hu-mav_005501024' }, to: { name: 'B', stopId: 'hu-mav_005503269' } },
  ] });
  const futar = BkkLib.futarJourney({ startTime: 1, duration: 60, legs: [
    { mode: 'RAIL', routeShortName: 'SZ 42002', duration: 600000, startTime: 1e12, endTime: 1e12 + 600000,
      from: { name: 'A', stopId: 'BKK_005501024' }, to: { name: 'B', stopId: 'BKK_005503269' } },
  ] });
  assert.deepEqual(BkkLib.journeyTrains([motis, futar]).map((x) => [x.numbers[0], x.from.id, x.to.id]), [
    ['42001', 'hu-mav_005501024', 'hu-mav_005503269'], ['42002', 'BKK_005501024', 'BKK_005503269'],
  ]);
});

test('a badge that is the number has no number beside it; InterRégió has its colour', () => {
  const { card } = planner([trip(leg('4636', '', { trainNumber: '4636' }), leg('IC 42101', '', { trainNumber: '42101' }))]);
  const head = q(card, '.itin-head');
  assert.deepEqual([...head.querySelectorAll('.num')].map((n) => n.textContent), ['42101']);
  assert.equal(BkkLib.mavTrain('InterRégió 1234', '', 'FFFFFF', '1E1E1E').color, '2E5EA8');
});

/* ---- The ticket's map ---- */

test('a departure that skips the stop is never the large one', () => {
  const { card } = ticket([busRow('1', 2, { skipped: true }), busRow('2', 5)]);
  assert.equal(q(card, '.tk-hero .badge').textContent, '2');
});

test('a white line is drawn in the colour of its text', async () => {
  const { card } = ticket([busRow('1', 5, { color: 'fefefe', textcolor: 'c82227' })]);
  await settle();
  assert.deepEqual([...new Set(lines(card).map((l) => l.options.color))], ['#c82227', '#fff']);
});

test('the vehicle is live only while its fix is of now', async () => {
  const gps = { lat: 47.489, lon: 19.059, hasGps: true };
  const timed = () => [{ pt: LINE[0], arr: sec() - 300, dep: sec() - 300 }, { pt: LINE[3], arr: sec() + 600, dep: sec() + 600 }];
  const { card } = ticket([busRow('1', 5, gps)], { timed });
  await settle();
  assert.equal(live(card), 1);
  /* No poll since (the planner's board, a stalled one): the timetable's place. */
  later(600);
  card._rows[0].depTs += 600;
  card._ticketMap.ride.dep += 600;
  card._ticketMap.ride.timed = timed();
  card._tickPaint();
  assert.equal(live(card), 0);
  assert.equal(count(card, '.tk-map [class*="ht-veh-dot"]') > 0, true);
});

test('a failed poll takes the live mark off, the next good one puts it back', async () => {
  const card = make('hungarian-transport-card', { design: 'ticket' });
  card._loadRowMapShape = async () => GEO;
  card._rowTimedStops = async () => [];
  card._hasFutar = () => true;
  delete card._reloadSafe;
  const raw = [{ rawType: 'BUS', vehicle: 'bus', label: '1', head: 'Cél', dep: sec() + 300, sched: sec() + 300, tripId: 'BKK_T1', lat: 47.489, lon: 19.059 }];
  const real = BkkLib.nextBoard;
  const seen = [];
  let phases = ['board', 'done'];
  BkkLib.nextBoard = async ({ show }) => {
    phases.forEach((phase) => show({ phase, rows: raw, banner: '', loading: false, filled: false, quiet: false }));
  };
  try {
    for (const next of [['board', 'done'], ['failed'], ['board', 'done']]) {
      phases = next;
      await card._reload();
      await settle();
      seen.push(live(card));
    }
  } finally {
    BkkLib.nextBoard = real;
  }
  assert.deepEqual(seen, [1, 0, 1]);
});

test('a vehicle far up the line is not on the small map, nor once it has gone far', async () => {
  const at = (lat) => [busRow('1', 5, { lat, lon: 19.06, hasGps: true })];
  const { card } = ticket(at(47.49));
  await settle();
  assert.equal(live(card), 1);
  card._rows = at(47.9);
  card._paint();
  assert.equal(live(card), 0);
});

test('a map that failed is tried again on the tick: after one minute, five, then fifteen', async () => {
  let down = true;
  const { card, asked } = ticket([busRow('1', 50)], { shape: () => { if (down) throw new Error('down'); return GEO; } });
  const shown = [];
  const box = q(card, '.tk-map');
  await settle();
  const tick = async (after) => {
    later(after);
    card._boardAt = Date.now();
    card._tickPaint();
    shown.push(!box.hidden);
    await settle();
    shown.push(!box.hidden);
    return asked.length;
  };
  assert.equal(asked.length, 1);
  assert.deepEqual([await tick(30), await tick(31), await tick(61), await tick(240), await tick(301)], [1, 2, 2, 3, 3]);
  /* The dashboard under it does not move for a try, and one line says why. */
  assert.deepEqual([...new Set(shown)], [false]);
  assert.equal(warnings.filter((w) => w.includes('ticket map failed')).length, 1);
  down = false;
  assert.equal(await tick(600), 4);
  assert.equal(box.hidden, false);
});

test('a ride without a route is no failure to log', async () => {
  const { card } = ticket([busRow('1', 5)], { shape: () => ({ shape: [], board: null, alight: null }) });
  await settle();
  assert.equal(q(card, '.tk-map').hidden, true);
  assert.deepEqual(warnings, []);
});

test('stop times that did not arrive are asked for again, on the same map', async () => {
  let down = true;
  let asks = 0;
  const timed = () => {
    asks += 1;
    if (down) throw new Error('timeout');
    return [{ pt: LINE[0], arr: sec() - 300, dep: sec() - 300 }, { pt: LINE[3], arr: sec() + 600, dep: sec() + 600 }];
  };
  const { card } = ticket([busRow('1', 50)], { timed });
  await settle();
  assert.equal(count(card, '.tk-map [class*="ht-veh-dot"]'), 0);
  down = false;
  card._tickPaint();
  await settle();
  assert.equal(asks, 1);
  later(301);
  card._tickPaint();
  await settle();
  assert.equal(asks, 2);
  assert.equal(count(card, '.tk-map [class*="ht-veh-dot"]') > 0, true);
});

test('a better route without its stops\' times keeps the ones known', async () => {
  let down = false;
  const timed = () => {
    if (down) throw new Error('timeout');
    return [{ pt: LINE[0], arr: sec() - 300, dep: sec() - 300 }, { pt: LINE[3], arr: sec() + 3600, dep: sec() + 3600 }];
  };
  const { card } = ticket([busRow('1', 50, { travelMin: 0 })], { shape: () => ({ ...GEO, approx: !down }), timed });
  await settle();
  const dashed = () => lines(card).some((l) => l.options.dashArray);
  const seen = () => [dashed(), count(card, '.tk-map [class*="ht-veh-dot"]') > 0];
  assert.deepEqual(seen(), [true, true]);
  down = true;
  later(301);
  card._boardAt = Date.now();
  card._tickPaint();
  await settle();
  assert.deepEqual(seen(), [false, true]);
});

test('the last ride\'s vehicle goes at once, its route when the next takes long; a late answer draws nothing', async () => {
  const gps = { lat: 47.489, lon: 19.059, hasGps: true };
  const gates = {};
  const far = { shape: LINE.map(([a, b]) => [a + 1, b]), board: [48.49, 19.06], alight: [48.50, 19.07] };
  const { card } = ticket([busRow('1', 5, gps)], {
    shape: (row) => (row.label === '1' ? GEO : new Promise((r) => { gates[row.label] = r; })),
  });
  await settle();
  const slow = [];
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 10000 ? (slow.push(fn), 0) : realTimeout(fn, ms, ...rest));
  try {
    card._rows = [busRow('2', 5)];
    card._paint();
  } finally {
    globalThis.setTimeout = realTimeout;
  }
  assert.equal(live(card), 0);
  assert.ok(lines(card).length > 0);
  slow.forEach((fn) => fn());
  assert.equal(lines(card).length, 0);
  card._rows = [busRow('3', 5)];
  card._paint();
  gates[3](GEO);
  await settle();
  gates[2](far);
  await settle();
  assert.equal(lines(card)[0].getLatLngs()[0].lat, LINE[0][0]);
});

test('a small map that throws does not stop the board', async () => {
  const { card } = ticket([busRow('1', 5, { lat: 47.489, lon: 19.059, hasGps: true }), busRow('2', 9)]);
  await settle();
  card._ticketMap.map.getBounds = () => { throw new Error('leaflet broke'); };
  card._rows = [busRow('1', 8, { lat: 47.489, lon: 19.059, hasGps: true }), busRow('2', 9)];
  card._paint();
  assert.equal(q(card, '.tk-hero .cd').textContent, '8');
  assert.equal(q(card, '.tk-map').hidden, true);
});

test('a card taken off the page takes its map along, also one still loading', async () => {
  const { card } = ticket([busRow('1', 5)]);
  await settle();
  const { map } = card._ticketMap;
  let removed = 0;
  const remove = map.remove.bind(map);
  map.remove = () => { removed += 1; remove(); };
  assert.equal(observers.size, 1);
  card.remove();
  assert.equal(removed, 1);
  assert.equal(observers.size, 0);
  let open;
  const other = ticket([busRow('1', 5)], { shape: () => new Promise((r) => { open = r; }) }).card;
  other.remove();
  open(GEO);
  await settle();
  assert.equal(other._ticketMap.map, null);
  /* Back on the page it is drawn again. */
  document.body.appendChild(card);
  await settle();
  assert.equal(q(card, '.tk-map').hidden, false);
});

test('the large map of a ticket has its details on a panel, and closes', async () => {
  const { card } = ticket([busRow('7', 5, { licensePlate: 'ABC-123' })]);
  await settle();
  await card._openVehicleMap(card._rows[0]);
  await settle();
  const overlay = document.querySelector('.ht-map-overlay');
  assert.equal(overlay.querySelector('.ht-map-head'), null);
  assert.equal(overlay.querySelector('.ht-float-ride .badge').textContent, '7');
  assert.match(overlay.querySelector('.ht-map-foot').textContent, /ABC-123/);
  overlay.querySelector('.ht-map-close').click();
  assert.equal(document.querySelector('.ht-map-overlay'), null);
});

/* ---- The planner's ticket ---- */

const brief = (card) => q(card, '.itin-body').classList.contains('brief');

test('an alert opens the timeline by itself', () => {
  const alert = { id: 'a', header: { hu: 'Pótlóbusz' }, desc: {}, url: '' };
  assert.equal(brief(planner([trip(leg('G43'))]).card), true);
  assert.equal(brief(planner([trip(leg('G43', '', { alerts: [alert] }))]).card), false);
});

test('a cancelled ride\'s times and destination are struck through', () => {
  const { card } = planner([trip(leg('G43', '', { canceled: true }))]);
  /* jsdom styles the page, not a shadow tree. */
  const page = document.createElement('div');
  page.innerHTML = card.shadowRoot.innerHTML;
  document.body.appendChild(page);
  const struck = ['.tl-t', '.tl-head'].map((sel) => getComputedStyle(page.querySelector(`.tl-ride.gone ${sel}`)).textDecoration);
  page.remove();
  assert.deepEqual(struck, ['line-through', 'line-through']);
});

test('the choice under Details is the one itinerary\'s', () => {
  const { card, fake } = planner([trip(leg('G43')), trip(leg('G43', '', { tripId: 'other' }))]);
  q(card, '#plegs').click();
  card._paintJourney();
  assert.equal(brief(card), false);
  fake.openIndex = 1;
  fake.shown = fake.list[1];
  card._paintJourney();
  assert.equal(brief(card), true);
});

test('one map on the planner: an itinerary\'s own, else the board\'s', () => {
  const now = planner([], null, { timed: false, shown: null }).card;
  now._rows = [busRow('1', 5)];
  now._loadRowMapShape = async () => GEO;
  now._paint();
  assert.equal(now._ticketMapRow().label, '1');
  const timed = planner([trip(leg('G43'))]).card;
  timed._rows = [busRow('1', 5)];
  timed._shownRows = timed._rows;
  assert.equal(timed._ticketMapRow(), null);
});

test('the planner\'s large map has its summary on a panel, and closes', async () => {
  const { card, fake } = planner([trip(leg('G43', '', { shape: LINE, fromPt: LINE[0], toPt: LINE[3] }))]);
  const real = BkkLib.fillJourneyShapes;
  BkkLib.fillJourneyShapes = async () => {};
  try {
    await card._openJourneyMap(fake.shown);
  } finally {
    BkkLib.fillJourneyShapes = real;
  }
  const overlay = document.querySelector('.ht-map-overlay');
  assert.equal(overlay.querySelector('.ht-map-head'), null);
  assert.equal(overlay.querySelector('.ht-map-float .ht-float-ride').textContent, 'A \u2192 B');
  assert.ok(overlay.querySelector('.ht-map-float .ht-map-foot').textContent);
  overlay.querySelector('.ht-map-close').click();
  assert.equal(document.querySelector('.ht-map-overlay'), null);
});

test('new cards start with the new layout, the one a sensor suggests too', () => {
  const stub = (tag) => customElements.get(tag).getStubConfig().design;
  const offer = window.customCards.find((c) => c.type === 'hungarian-transport-card').getEntitySuggestion({
    entities: { 'sensor.x': { platform: 'hungarian_transport', translation_key: 'next_departure' } },
    states: { 'sensor.x': { attributes: { feed: 'bkk', origin: 'A', destination: 'B' } } },
  }, 'sensor.x');
  assert.deepEqual([stub('hungarian-transport-card'), stub('hungarian-transit-stop-card-plan'), offer.config.design],
    ['ticket', 'ticket', 'ticket']);
});

/* ---- What a narrow card, a keyboard and a screen reader get ---- */

/* jsdom styles the page, not a shadow tree. */
const styled = (card, sel, read) => {
  const page = document.createElement('div');
  page.innerHTML = card.shadowRoot.innerHTML;
  document.body.appendChild(page);
  const out = read(getComputedStyle(page.querySelector(sel)));
  page.remove();
  return out;
};

test('a late ride keeps its timetable time in the list, on a narrow card too', () => {
  const { card } = ticket([busRow('1', 2), busRow('2', 9, { schedTs: sec() + 2 * 60, attime: '08:00', predicted_attime: '08:07' })]);
  assert.equal(q(card, '.tk-row .sched').textContent, '08:00');
  /* jsdom knows no container query, so the rule itself is looked for. */
  assert.doesNotMatch(TICKET_CSS, /\.sched\s*\{[^}]*display:\s*none/);
});

test('the later rides are a list, the next one is not in it', () => {
  const { card } = ticket([busRow('1', 2), busRow('2', 5), busRow('3', 9)]);
  const list = q(card, '[role="list"]');
  assert.deepEqual([...list.children].map((el) => el.getAttribute('role')), ['listitem', 'listitem']);
  assert.equal(list.querySelector('.tk-hero'), null);
});

test('the keyboard\'s map button is as large as its ride and hides nothing of it', () => {
  const { card } = ticket([busRow('1', 2), busRow('2', 5)]);
  const look = (s) => [s.position, s.width, s.height, s.transform || 'none'];
  assert.deepEqual(styled(card, '.tk-row .map-open', look), ['absolute', '100%', '100%', 'none']);
  assert.equal(styled(card, '.tk-row .map-open ha-icon', (s) => s.display), 'none');
});

test('Map and Details share one row, in the text\'s own colour', () => {
  const { card } = planner([trip(leg('G43'))]);
  assert.deepEqual([...q(card, '.itin-acts').children].map((b) => b.id), ['pmap', 'plegs']);
  const rule = TICKET_CSS.match(/#pmap, \.tk #plegs \{[^}]*\}/)[0];
  assert.match(rule, /color: var\(--primary-text-color\)/);
  assert.doesNotMatch(TICKET_CSS, /#plegs \{[^}]*margin-(top|left): -?\d/);
});

test('closed itineraries share one surface, so no line shows between them', () => {
  const list = ['1', '2', '3', '4'].map((n) => trip(leg(n)));
  const shape = (openIndex) => {
    const { card } = planner(list, null, { openIndex, shown: list[openIndex] || null });
    return [...q(card, '.itins').children].map((el) => (el.matches('.itin.open') ? 'open' : el.children.length));
  };
  assert.deepEqual([shape(0), shape(1), shape(3), shape(-1)], [['open', 3], [1, 'open', 2], [3, 'open'], [4]]);
  assert.match(TICKET_CSS, /\.tk \.itin-run \.itin, [^{]*\{ background: none;/);
  assert.doesNotMatch(TICKET_CSS, /\.itin[^{}]*\{ margin-top: -1px/);
});
