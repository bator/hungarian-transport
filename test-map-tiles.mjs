/* The maps' base tiles (src/lib/map-tiles.js), straight from src/: a fake
   Leaflet that asks for its first tiles inside addTo, as Leaflet does, a
   fake Home Assistant websocket and a clock that only moves when told. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { CREDIT_OPEN_MS } from './src/lib/map-credit.js';
import { TILE_FAIL_SWITCH, TILE_RENEW_GAP_MS, TILE_RENEW_TRIES, TILE_WAIT_MS, addMapTiles, resetMapTiles } from './src/lib/map-tiles.js';

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
};

function fakeClock() {
  let t = 1_000_000;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      seq += 1;
      timers.push({ id: seq, at: t + ms, fn });
      return seq;
    },
    clearTimeout: (id) => { timers = timers.filter((x) => x.id !== id); },
    advance(ms) {
      t += ms;
      const due = timers.filter((x) => x.at <= t);
      timers = timers.filter((x) => x.at > t);
      due.forEach((x) => x.fn());
    },
  };
}

/* `firstTiles` tiles are asked for inside addTo. */
function fakeLeaflet(firstTiles = 6) {
  const layers = [];
  const L = {
    tileLayer(url, opts) {
      const handlers = {};
      const layer = {
        url,
        opts,
        on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return layer; },
        fire(ev, n = 1) { for (let i = 0; i < n; i += 1) (handlers[ev] || []).forEach((fn) => fn()); },
        addTo(map) {
          map.layers.add(layer);
          layer.fire('loading');
          layer.fire('tileloadstart', firstTiles);
          return layer;
        },
        setUrl(u) { layer.url = u; layer.setUrls = (layer.setUrls || 0) + 1; return layer; },
      };
      layers.push(layer);
      return layer;
    },
  };
  const map = {
    layers: new Set(),
    hasLayer: (l) => map.layers.has(l),
    removeLayer: (l) => { map.layers.delete(l); },
  };
  return { L, map, layers };
}

function fakeHass(tokens) {
  const hass = {
    asks: 0,
    auth: { data: { hassUrl: 'http://ha.local:8123/' } },
    connection: {
      sendMessagePromise: (msg) => {
        assert.equal(msg.type, 'map_tiles/access_token');
        hass.asks += 1;
        const next = tokens.length > 1 ? tokens.shift() : tokens[0];
        return next instanceof Error ? Promise.reject(next) : Promise.resolve({ token: next });
      },
    },
  };
  return hass;
}

const onMap = ({ map, layers }) => layers.filter((l) => map.hasLayer(l));
const isOsmFr = (l) => l.url.includes('tile.openstreetmap.fr/osmfr/');
const isProxy = (l, tok) => l.url === `http://ha.local:8123/api/map_tiles/raster/{z}/{x}/{y}.png?token=${tok}`;

test('healthy OSM France tiles stay; the proxy is not asked', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass(['tok1']);
  const layer = addMapTiles(f.L, f.map, hass, clock);
  layer.fire('tileload', 6);
  clock.advance(TILE_WAIT_MS);
  await flush();
  assert.equal(hass.asks, 0);
  assert.deepEqual(onMap(f), [layer]);
  assert.ok(isOsmFr(layer));
});

test('tiles that hang (no error, no load) switch to the proxy after the wait', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass(['tok1']);
  addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS - 1);
  await flush();
  assert.equal(onMap(f).length, 1);
  assert.ok(isOsmFr(onMap(f)[0]));
  clock.advance(1);
  await flush();
  const now = onMap(f);
  assert.equal(now.length, 1);
  assert.ok(isProxy(now[0], 'tok1'), now[0].url);
});

test('a server that limps (fewer than half the tiles) switches too', async () => {
  resetMapTiles();
  const f = fakeLeaflet(6);
  const clock = fakeClock();
  const hass = fakeHass(['tok1']);
  const layer = addMapTiles(f.L, f.map, hass, clock);
  layer.fire('tileload', 2);
  clock.advance(TILE_WAIT_MS);
  await flush();
  assert.ok(isProxy(onMap(f)[0], 'tok1'));
});

test('failing tiles switch at once, before the wait', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass(['tok1']);
  const layer = addMapTiles(f.L, f.map, hass, clock);
  layer.fire('tileerror', TILE_FAIL_SWITCH);
  await flush();
  assert.ok(isProxy(onMap(f)[0], 'tok1'));
});

test('without the proxy (older Home Assistant) OSM France stays', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass([new Error('unknown command')]);
  const layer = addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  assert.equal(hass.asks, 1);
  assert.deepEqual(onMap(f), [layer]);
  /* A second map within the retry time does not ask again. */
  const g = fakeLeaflet();
  addMapTiles(g.L, g.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  assert.equal(hass.asks, 1);
  assert.ok(isOsmFr(onMap(g)[0]));
});

test('after a switch, the next map starts on the proxy', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass(['tok1']);
  addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  const g = fakeLeaflet();
  const layer = addMapTiles(g.L, g.map, hass, clock);
  assert.ok(isProxy(layer, 'tok1'));
  assert.equal(g.layers.length, 1);
});

test('a refused token is renewed on the first refused tile', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const hass = fakeHass(['tok1', 'tok2']);
  addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  const proxy = onMap(f)[0];
  assert.ok(isProxy(proxy, 'tok1'));
  proxy.fire('tileerror');
  await flush();
  assert.ok(isProxy(proxy, 'tok2'), proxy.url);
});

test('refused tiles with no new token yet try again after the gap, by themselves', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  /* Home Assistant restarting: the first renewal fails, the next answers. */
  const hass = fakeHass(['tok1', new Error('not ready'), 'tok3']);
  addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  const proxy = onMap(f)[0];
  proxy.fire('tileerror', 4);
  await flush();
  assert.ok(isProxy(proxy, 'tok1'));
  const asked = hass.asks;
  clock.advance(TILE_RENEW_GAP_MS);
  await flush();
  assert.equal(hass.asks, asked + 1);
  assert.ok(isProxy(proxy, 'tok3'), proxy.url);
});

test('a map that gave up tries again on the next pan or zoom', async () => {
  resetMapTiles();
  const f = fakeLeaflet();
  const clock = fakeClock();
  const down = Array.from({ length: TILE_RENEW_TRIES }, () => new Error('down'));
  const hass = fakeHass(['tok1', ...down, new Error('down'), 'tok9']);
  addMapTiles(f.L, f.map, hass, clock);
  clock.advance(TILE_WAIT_MS);
  await flush();
  const proxy = onMap(f)[0];
  proxy.fire('tileerror');
  await flush();
  for (let i = 0; i < TILE_RENEW_TRIES + 2; i += 1) {
    clock.advance(TILE_RENEW_GAP_MS);
    await flush();
  }
  const asked = hass.asks;
  assert.equal(asked, 1 + TILE_RENEW_TRIES);
  proxy.fire('tileerror');
  clock.advance(TILE_RENEW_GAP_MS);
  await flush();
  assert.equal(hass.asks, asked, 'gave up');
  /* Home Assistant is back; the user pans. */
  proxy.fire('loading');
  proxy.fire('tileerror');
  await flush();
  assert.equal(hass.asks, asked + 1);
  clock.advance(TILE_RENEW_GAP_MS);
  await flush();
  assert.ok(isProxy(proxy, 'tok9'), proxy.url);
});

test('the credit of openstreetmap.org’s own tiles, over the proxy, is not folded away', async () => {
  resetMapTiles();
  const { document } = new JSDOM('<div class="corner"><div class="line">© OpenStreetMap</div></div>').window;
  const before = globalThis.document;
  globalThis.document = document;
  try {
    const line = document.querySelector('.line');
    const f = fakeLeaflet();
    const clock = fakeClock();
    f.map.attributionControl = { getContainer: () => line, setPrefix() {} };
    addMapTiles(f.L, f.map, fakeHass(['tok1']), clock);
    clock.advance(CREDIT_OPEN_MS);
    assert.equal(line.style.display, 'none');
    clock.advance(TILE_WAIT_MS);
    await flush();
    assert.ok(isProxy(onMap(f)[0], 'tok1'));
    assert.notEqual(line.style.display, 'none');
    assert.equal(document.querySelector('button'), null);
    /* The next map starts on the proxy. */
    const next = fakeLeaflet();
    next.map.attributionControl = f.map.attributionControl;
    addMapTiles(next.L, next.map, fakeHass(['tok1']), clock);
    clock.advance(CREDIT_OPEN_MS);
    assert.notEqual(line.style.display, 'none');
  } finally {
    globalThis.document = before;
  }
});

test('the credit loses Leaflet’s name and folds into a button, which opens it again', () => {
  resetMapTiles();
  const { window } = new JSDOM('<div class="corner"><div class="line">© <a href="https://osm.org">OpenStreetMap</a></div></div>');
  const { document } = window;
  const before = globalThis.document;
  globalThis.document = document;
  try {
    const f = fakeLeaflet();
    const clock = fakeClock();
    const line = document.querySelector('.line');
    let prefix = 'Leaflet';
    f.map.attributionControl = { getContainer: () => line, setPrefix: (p) => { prefix = p; } };
    addMapTiles(f.L, f.map, fakeHass(['tok1']), clock);
    assert.equal(prefix, false);
    clock.advance(CREDIT_OPEN_MS - 1);
    assert.equal(document.querySelector('button'), null);
    assert.notEqual(line.style.display, 'none', 'readable at first');
    clock.advance(1);
    const button = document.querySelector('.corner button');
    assert.equal(line.style.display, 'none');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    const link = line.querySelector('a');
    assert.equal(link.tabIndex, -1, 'a folded link is no stop of the Tab key');
    button.click();
    assert.notEqual(line.style.display, 'none');
    assert.equal(link.tabIndex, 0);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    button.click();
    assert.equal(line.style.display, 'none');
    /* A mouse needs no click, and may move on to the line's links. */
    const mouse = (el, type) => {
      const ev = new window.Event(type);
      ev.pointerType = 'mouse';
      el.dispatchEvent(ev);
    };
    mouse(button, 'pointerenter');
    assert.notEqual(line.style.display, 'none');
    mouse(button, 'pointerleave');
    mouse(line, 'pointerenter');
    clock.advance(1000);
    assert.notEqual(line.style.display, 'none', 'open while the mouse is on it');
    mouse(line, 'pointerleave');
    clock.advance(1000);
    assert.equal(line.style.display, 'none');
  } finally {
    globalThis.document = before;
  }
});
