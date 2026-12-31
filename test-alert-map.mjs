/* A service change's map: what of a FUTÁR alert says where it is
   (src/lib/alerts.js) and the geometry made of it (src/lib/alert-map.js),
   straight from src/ on fake line details, no DOM or Leaflet. The line runs
   along the 19.0 meridian, a stop at every hundredth of a degree. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BkkLib } from './src/lib/core.js';
import './src/lib/alerts.js';
import './src/lib/geo.js';
import { MAX_DRAWN_LINES, alertGeometry } from './src/lib/alert-map.js';

const LON = 19.0;
const lat = (i) => Math.round(4740 + i) / 100;
const NOW = 1798700000;
const words = (hu, en) => ({ translations: { hu, en } });

/* Google's polyline encoding, as FUTÁR sends a path (precision 5). */
function encode(points) {
  let out = '';
  let prev = [0, 0];
  points.forEach((p) => {
    const cur = p.map((v) => Math.round(v * 1e5));
    cur.forEach((v, i) => {
      const d = v - prev[i];
      let n = d < 0 ? ~(d << 1) : d << 1;
      for (; n >= 32; n >>= 5) out += String.fromCharCode((32 | (n & 31)) + 63);
      out += String.fromCharCode(n + 63);
    });
    prev = cur;
  });
  return out;
}

/* A line of the stops S0…S5, there and (reversed) back. */
const IDS = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5'];
const STOPS = Object.fromEntries(IDS.map((id, i) => [id, { name: `Stop ${i}`, lat: lat(i), lon: LON }]));
const PATH = encode(IDS.map((_id, i) => [lat(i), LON]));
const details = (over) => Object.assign({
  label: '33', color: '009EE3', text: 'FFFFFF', variants: [{ ids: IDS, points: PATH }], stops: STOPS,
}, over);
const route = (over) => Object.assign({ id: 'R33', label: '', color: '', text: '', note: {}, closed: true, stops: [] }, over);
const alertOf = (routes, stops, places) => ({ id: 'A', map: { routes, stops: stops || [], places: places || {}, from: {}, to: {} } });
const from = (table) => ({
  routeDetails: async (id) => { if (!table[id]) throw new Error('BKK timeout'); return table[id]; },
});
const span = (line) => [line.shape[0][0], line.shape[line.shape.length - 1][0]].map((v) => Math.round(v * 100) / 100);

test('a FUTÁR alert names its lines, how each is hit, and its stops', () => {
  const refs = {
    routes: { R10: { iconDisplayText: '10', color: '009EE3', textColor: 'FFFFFF' } },
    stops: { S1: STOPS.S1 },
    alerts: {
      A: {
        id: 'A', header: words('Nem jár a 10-es', 'No bus 10'), start: NOW - 60, end: NOW + 60,
        startText: words('üzemkezdettől', 'from start of service'),
        routeIds: ['R10', 'R33'], stopIds: ['S1', 'S1', null],
        routes: [{ routeId: 'R10', effectType: 'NO_SERVICE', header: words('nem közlekedik', 'does not run'), stopIds: ['S1', 'S2'] }],
      },
    },
  };
  const [{ map }] = BkkLib.futarAlerts(refs, ['A'], NOW);
  assert.deepEqual(map.routes.map((r) => [r.id, r.label, r.closed, r.stops]), [
    ['R10', '10', true, ['S1', 'S2']],
    ['R33', '', false, []],
  ]);
  assert.equal(BkkLib.alertText({ header: map.routes[0].note }, 'en'), 'does not run');
  assert.equal(BkkLib.alertText({ header: map.from }, 'hu'), 'üzemkezdettől');
  assert.deepEqual(map.stops, ['S1']);
  assert.deepEqual(map.places, { S1: { name: 'Stop 1', lat: lat(1), lon: LON } });
});

test('an alert that names no line and no stop has no map', () => {
  const alerts = { A: { id: 'A', header: words('Ünnepi menetrend', 'Holiday timetable'), start: NOW - 60 } };
  const [alert] = BkkLib.futarAlerts({ alerts }, ['A'], NOW);
  assert.ok(alert);
  assert.equal(alert.map, undefined);
});

test('the affected section of a line is cut out, its stops are crossed out', async () => {
  const geo = await alertGeometry(alertOf([route({ stops: ['S2', 'S3'] })]), from({ R33: details() }));
  assert.deepEqual(geo.stops.map((s) => [s.id, s.name, s.closed]), [['S2', 'Stop 2', true], ['S3', 'Stop 3', true]]);
  assert.deepEqual(geo.lines.map((l) => [l.hit, span(l)]), [[false, [lat(0), lat(5)]], [true, [lat(2), lat(3)]]]);
  assert.deepEqual([geo.routes[0].label, geo.routes[0].color], ['33', '009EE3']);
  assert.equal(geo.partial, false);
});

test('only stops next to each other make a section', async () => {
  const geo = await alertGeometry(alertOf([route({ stops: ['S0', 'S1', 'S3', 'S5'] })]), from({ R33: details() }));
  assert.deepEqual(geo.lines.filter((l) => l.hit).map(span), [[lat(0), lat(1)]]);
  assert.equal(geo.stops.length, 4);
});

test('a line out as a whole is drawn whole, with or without its stops named', async () => {
  for (const stops of [[], IDS]) {
    const geo = await alertGeometry(alertOf([route({ stops })]), from({ R33: details() }));
    assert.deepEqual(geo.lines.map((l) => [l.hit, span(l)]), [[true, [lat(0), lat(5)]]]);
  }
});

test('a line that runs with a change: its stop is marked, not crossed out', async () => {
  const geo = await alertGeometry(alertOf([route({ closed: false, stops: ['S4'] })], ['S4']), from({ R33: details() }));
  assert.deepEqual(geo.stops.map((s) => [s.id, s.closed]), [['S4', false]]);
  assert.deepEqual(geo.lines.map((l) => l.hit), [false]);
});

test('branches the named stops are not on stay off the map', async () => {
  const branch = { ids: ['S0', 'X'], points: encode([[lat(0), LON], [47.3, LON]]) };
  const both = details({ variants: [{ ids: IDS, points: PATH }, branch] });
  const geo = await alertGeometry(alertOf([route({ stops: ['S2', 'S3'] })]), from({ R33: both }));
  assert.equal(geo.lines.filter((l) => !l.hit).length, 1);
});

test('variants on one path with different stops: each section once', async () => {
  const some = details({ variants: [['S0', 'S2', 'S5'], IDS, IDS].map((ids) => ({ ids, points: PATH })) });
  const geo = await alertGeometry(alertOf([route({ stops: ['S2', 'S3'] })]), from({ R33: some }));
  assert.deepEqual(geo.lines.map((l) => [l.hit, span(l)]), [[false, [lat(0), lat(5)]], [true, [lat(2), lat(3)]]]);
});

test('a line out as a whole beside another line’s stops is still drawn', async () => {
  const other = details({ label: '10', variants: [{ ids: ['X', 'Y'], points: encode([[47.3, LON], [47.31, LON]]) }], stops: {} });
  const geo = await alertGeometry(
    alertOf([route({ stops: ['S2', 'S3'] }), route({ id: 'R10' })], ['S2', 'S3']),
    from({ R33: details(), R10: other }),
  );
  assert.deepEqual(geo.lines.filter((l) => l.hit).map(span), [[lat(2), lat(3)], [47.3, 47.31]]);
});

test('a line whose named stops are on none of its variants is drawn pale', async () => {
  const places = { T: { name: 'Temporary', lat: lat(2), lon: LON } };
  const geo = await alertGeometry(alertOf([route({ stops: ['T'] })], [], places), from({ R33: details() }));
  assert.deepEqual(geo.lines.map((l) => [l.hit, span(l)]), [[false, [lat(0), lat(5)]]]);
  assert.deepEqual(geo.stops.map((s) => s.id), ['T']);
});

test('a line whose details fail leaves the rest, and says so', async () => {
  const places = { S1: { name: 'Stop 1', lat: lat(1), lon: LON } };
  const geo = await alertGeometry(
    alertOf([route({ stops: ['S2', 'S3'] }), route({ id: 'R10', label: '10', stops: ['S1'] })], [], places),
    from({ R33: details() }),
  );
  assert.equal(geo.partial, true);
  assert.deepEqual(geo.stops.map((s) => s.id), ['S2', 'S3', 'S1']);
  assert.deepEqual(geo.routes.map((r) => r.label), ['33', '10']);
});

test('a change of more lines than are drawn lists them all, and says so', async () => {
  const many = Array.from({ length: MAX_DRAWN_LINES + 3 }, (_v, i) => route({ id: `L${i}`, label: String(i) }));
  const asked = [];
  const geo = await alertGeometry(alertOf(many), { routeDetails: async (id) => { asked.push(id); return details(); } });
  assert.equal(asked.length, MAX_DRAWN_LINES);
  assert.equal(geo.routes.length, many.length);
  assert.equal(geo.partial, true);
});

test('nothing known of the place gives an empty map, not an error', async () => {
  const geo = await alertGeometry(alertOf([route({ stops: ['S1'] })]), from({}));
  assert.deepEqual([geo.stops, geo.lines, geo.partial], [[], [], true]);
});
