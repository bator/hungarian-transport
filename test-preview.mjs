/* The cards in Home Assistant's card editor, which builds a new preview card
   for every choice in its form: the modules in src/ and jsdom. */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:8123/local/hungarian-transport/', pretendToBeVisual: true,
});
for (const key of ['window', 'document', 'customElements', 'HTMLElement', 'Element',
  'navigator', 'getComputedStyle', 'CSSStyleDeclaration', 'Node', 'Event', 'CustomEvent', 'localStorage']) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.fetch = async () => { throw new Error('offline'); };
await import('./src/index.js');
const { MINUTES_AFTER_PRESETS, WALK_MINUTES_PRESETS } = await import('./src/config.js');
const { BkkLib } = await import('./src/lib/core.js');
const { inCardEditor } = await import('./src/preview.js');

const DEPARTURES = 'hungarian-transport-card';
const PLANNER = 'hungarian-transit-stop-card-plan';
const BUBI = 'hungarian-transport-bubi-card';
console.warn = () => {};
const settle = () => new Promise((r) => { setTimeout(r, 25); });
const hass = { states: {}, language: 'hu', services: {}, connection: { sendMessagePromise: async () => ({ response: {} }) } };

const dialogs = [];
afterEach(async () => {
  dialogs.splice(0).forEach((d) => d.remove());
  /* The next edit's card is not the next one of this. */
  await new Promise((r) => { setTimeout(r, 1050); });
});

/* The dialog as Home Assistant has it: the card is in a hui-card, in the
   dialog's shadow tree; `show` is a choice in the form. */
const editor = (tag, ha = hass) => {
  const dialog = document.createElement('hui-dialog-edit-card');
  const host = document.createElement('hui-card');
  dialog.attachShadow({ mode: 'open' }).appendChild(host);
  document.body.appendChild(dialog);
  dialogs.push(dialog);
  return (config, before = () => {}) => {
    const card = document.createElement(tag);
    before(card);
    card.setConfig({ type: `custom:${tag}`, ...config });
    card.hass = ha;
    card.preview = true;
    host.replaceChildren(card);
    return card;
  };
};
const q = (card, sel) => card.shadowRoot.querySelector(sel);
const count = (card, sel) => card.shadowRoot.querySelectorAll(sel).length;
const note = (card) => (q(card, '.note').hidden ? '' : q(card, '.note').textContent);
const PAIR = { stopId: 'pecs:1', stopName: 'Főpályaudvar', destKey: 'uranvaros', destName: 'Uránváros', destStopId: 'pecs:2', helyi: true, city: 'pecs' };

test('the card editor is told from a dashboard in edit mode', () => {
  const view = document.createElement('hui-view');
  const card = document.createElement(DEPARTURES);
  view.attachShadow({ mode: 'open' }).appendChild(card);
  document.body.appendChild(view);
  dialogs.push(view);
  card.setConfig({});
  card.hass = hass;
  card.preview = true;
  assert.equal(inCardEditor(card), false);
  assert.deepEqual([note(card), card._rows.length, card._config.stopId], ['', 0, undefined]);
  assert.equal(inCardEditor(editor(DEPARTURES)({})), true);
});

test('departures: with no stops the preview shows a sample of the kind picked', () => {
  const show = editor(DEPARTURES);
  const card = show({ design: 'ticket' });
  assert.match(note(card), /^Minta\. /);
  assert.match(q(card, '.head').textContent, /Rákóczi tér M → Nyugati/);
  assert.equal(count(card, '.tk-list [role="listitem"]') > 3, true);
  const labels = (mode) => new Set(show({ [mode]: true })._rows.map((r) => r.label));
  assert.deepEqual([...labels('mav')].sort(), ['G43', 'S36']);
  assert.equal(labels('volan').has('7350'), true);
  assert.equal(labels('helyi').has('4Y'), true);
  assert.equal(show({ name: 'Haza' }).shadowRoot.querySelector('.head').textContent, 'Haza');
  assert.equal(show({ headerBadges: true }).shadowRoot.querySelectorAll('.hb .badge').length, 2);
  assert.match(note(show({ language: 'en' })), /^Sample\. /);
  /* An origin alone is on the sample by its name. */
  assert.match(q(show({ stopId: 'BKK_1', stopName: 'Bosnyák tér' }), '.head').textContent, /^Bosnyák tér → /);
});

test('the sample does not end where the picked origin is', async () => {
  const show = editor(DEPARTURES);
  const ends = { bkk: 'Nyugati pályaudvar M', mav: 'Budapest-Kelenföld', volan: 'Balatonfüred, Arany Csillag', helyi: 'Uránváros' };
  for (const [mode, stopName] of Object.entries(ends)) {
    const there = show({ [mode]: true });
    const { stopName: began, stopLat, stopLon } = there._config;
    const way = (await there._loadRowMapShape(there._rows[0])).shape;
    const back = show({ [mode]: true, stopId: 'picked', stopName });
    assert.equal(q(back, '.head').textContent, `${stopName} → ${began}`, mode);
    assert.match(note(back), /^Minta/);
    assert.deepEqual([back._config.destLat, back._config.destLon], [stopLat, stopLon], mode);
    assert.deepEqual([...new Set(back._rawRows.map((r) => r.head))], [began], mode);
    assert.deepEqual((await back._loadRowMapShape(back._rows[0])).shape, way.slice().reverse(), mode);
  }
  const planner = editor(PLANNER)({ stopId: 'picked', stopName: 'Budapest-Nyugati' });
  assert.notEqual(planner._config.stopName, planner._config.destName);
});

test('departures: every look-ahead and every walk lists other rides of the sample', () => {
  const show = editor(DEPARTURES);
  const now = Date.now;
  const minute = Math.floor(now() / 60000) * 60000;
  try {
    for (const sec of [0, 59, 60 + 59, 5 * 60 + 30]) {
      Date.now = () => minute + sec * 1000;
      for (const [key, presets] of [['minutesAfter', MINUTES_AFTER_PRESETS], ['walkMinutes', WALK_MINUTES_PRESETS]]) {
        const counts = presets.map((n) => show({ [key]: n })._shownRows.length);
        assert.equal(new Set(counts).size, presets.length, `${key} at ${sec} s: ${counts}`);
      }
    }
  } finally {
    Date.now = now;
  }
});

test('planner: the sample trip, under the title set in the form, changes with the layout', async () => {
  const show = editor(PLANNER);
  show({ design: 'coupons' });
  await settle();
  const coupons = show({ design: 'coupons', name: 'Hazaút' });
  assert.match(note(coupons), /^Mintaút\. /);
  assert.equal(coupons._elTitle.textContent, 'Hazaút');
  assert.equal(count(coupons, '.tq-ride'), 2);
  assert.equal(count(show({ design: 'times' }), '.tq-line'), 1);
  assert.equal(count(show({}), '.itins'), 1);
  const gray = show({ design: 'ticket', mapColor: 'gray' });
  assert.equal(q(gray, 'ha-card').classList.contains('map-gray'), true);
  assert.equal(count(gray, '#pjmap'), 1);
});

test('planner: a choice keeps the plan on screen and does not ask for it again', async () => {
  const show = editor(PLANNER);
  let asked = 0;
  const plan = (card) => {
    card._reloadSafe = () => { asked += 1; };
  };
  const pair = { ...PAIR, design: 'ticket' };
  const first = show(pair, plan);
  assert.equal(asked, 1);
  assert.equal(note(first), '');
  const journey = { startMs: Date.now() + 6e5, endMs: Date.now() + 12e5, durationMin: 10, transfers: 0, walkMin: 10,
    legs: [{ walk: true, startMs: Date.now() + 6e5, endMs: Date.now() + 12e5, minutes: 10, from: 'A', to: 'B' }] };
  first._plan.begin();
  first._plan.adopt(journey);
  const next = show({ ...pair, theme: 'bkk' }, plan);
  assert.equal(next._plan.shown, journey);
  assert.equal(asked, 1);
  /* One still being searched for is asked for by the next card: its answer
     would come to the card that is gone. The old plan stays meanwhile. */
  next._planner.now = () => new Promise(() => {});
  next._plan.begin();
  next._considerJourney();
  const row = { label: '4', head: 'B', dep: Date.now() / 1000 + 600, sched: Date.now() / 1000 + 600 };
  next._rawRows = [row];
  const searching = show({ ...pair, theme: 'mav' }, plan);
  assert.deepEqual([searching._plan.shown, asked], [journey, 2]);
  const again = show({ ...pair, theme: 'volan' }, plan);
  assert.deepEqual([again._plan.shown, asked], [journey, 3]);
  again._plan.begin();
  again._plan.adopt(journey);
  /* Another pair is another plan. */
  const other = show({ ...pair, destName: 'Kertváros', destKey: 'kertvaros' }, plan);
  assert.equal(other._plan.shown, null);
  assert.equal(asked, 4);
});

test('planner: stops picked on the preview stay there through the next choice', async () => {
  const show = editor(PLANNER);
  const card = show({ design: 'coupons' });
  await settle();
  card._reloadSafe = () => {};
  card._swapPlan();
  assert.deepEqual([note(card), count(card, '.head')], ['', 1]);
  const next = show({ design: 'coupons', theme: 'mav' }, (c) => { c._reloadSafe = () => {}; });
  assert.deepEqual([next._config.stopName, next._config.destName, note(next)], ['Budapest-Nyugati', 'Kelenföld vasútállomás', '']);
});

test('departures: the board stays through a choice, cut to a shorter look-ahead at once', () => {
  const show = editor(DEPARTURES);
  const quiet = (c) => { c._reloadSafe = () => {}; };
  const first = show(PAIR, quiet);
  const now = Math.floor(Date.now() / 1000);
  first._rawRows = [10, 50].map((min) => ({ label: `${min}`, head: 'Uránváros', rawType: 'BUS', dep: now + min * 60, sched: now + min * 60 }));
  const labels = (card) => card._shownRows.map((r) => r.label);
  assert.deepEqual(labels(show({ ...PAIR, theme: 'tuke' }, quiet)), ['10', '50']);
  assert.deepEqual(labels(show({ ...PAIR, theme: 'tuke', minutesAfter: 30 }, quiet)), ['10']);
  assert.deepEqual(labels(show({ ...PAIR, destKey: 'kertvaros', destName: 'Kertváros' }, quiet)), []);
});

test('Bubi: a choice keeps the stations, and the form offers what the card has', async () => {
  const stations = ['a', 'b'].map((id, i) => ({ id, name: id, lat: 47.5 + i / 100, lon: 19, bikes: 3, docks: 4, renting: true }));
  const keep = BkkLib.callServiceResponse;
  BkkLib.callServiceResponse = async () => ({ response: { stations, configured: [] } });
  const ha = { ...hass, services: { hungarian_transport: { bubi_stations: {} } } };
  try {
    const show = editor(BUBI, ha);
    show({ show_map: false });
    await settle();
    BkkLib.callServiceResponse = () => new Promise(() => {});
    const next = show({ show_map: false, title: 'Bringák', stations: ['b'] });
    assert.deepEqual([...next._stations.keys()], ['b']);
    assert.match(q(next, '.bubi-sum').textContent, /^1 állomás, 3 bringa/);
    BkkLib.callServiceResponse = async () => ({ response: { stations, configured: [] } });
    const form = document.createElement('hungarian-transport-bubi-card-editor');
    form.hass = ha;
    const offered = (config) => {
      form.setConfig(config);
      return form._schema().flatMap((f) => (f.schema || [f]).map((s) => s.name)).join();
    };
    assert.equal(offered({}), 'system,title,design,stations,show_map,cluster,scroll_zoom,height,refresh');
    assert.equal(offered({ stations: ['a'], show_map: false }), 'system,title,stations,show_map,show_list,refresh');
    assert.match(offered({ stations: ['a'] }), /show_list,show_others/);
  } finally {
    BkkLib.callServiceResponse = keep;
  }
});
