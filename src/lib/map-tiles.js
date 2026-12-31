/* The base tiles of every map (a ride's, a journey's, the inline one):
   OpenStreetMap France's, or Home Assistant's own tile proxy once those
   fail. A map whose tiles never load showed only the route on a blank
   background. No DOM beyond window.location (the credit line is map-credit.js's); Leaflet and the clock come in
   from the caller, so test-map-tiles.mjs runs it on fakes. */
import { MAP_TILES, MAP_TILE_OPTIONS, MAP_TILE_PROXY_OPTIONS, MAP_TILES_PROXY_PATH } from '../config.js';
import { foldMapCredit } from './map-credit.js';

/* More tiles failed than loaded, this many at least, or fewer than half
   the map asked for loaded in TILE_WAIT_MS (a server that hangs gives no
   error for minutes, and one that limps loads a tile in ten): the tile
   server is down or blocked, and the map turns to Home Assistant's proxy. */
export const TILE_FAIL_SWITCH = 3;
export const TILE_WAIT_MS = 8 * 1000;
/* The proxy's access token: Home Assistant rotates it every 30 minutes and
   keeps two live, so one asked for is good for 30 more. */
export const TILE_TOKEN_TTL_MS = 20 * 60 * 1000;
/* A Home Assistant without the proxy is not asked again for this long. */
export const TILE_TOKEN_RETRY_MS = 10 * 60 * 1000;
/* A proxy map whose tiles are refused asks for a new token at most this
   often, and gives up after TILE_RENEW_TRIES asks that brought no new one
   (the next pan or zoom tries again). */
export const TILE_RENEW_GAP_MS = 30 * 1000;
export const TILE_RENEW_TRIES = 5;

const state = {
  /* Set once OpenStreetMap France's tiles failed on this page: every map
     after that starts on the proxy, where it has one. */
  fellBack: false,
  token: null,
  tokenAt: 0,
  failAt: 0,
  ask: null,
};

/* For tests: forget the page's fallback and token. */
export function resetMapTiles() {
  state.fellBack = false;
  state.token = null;
  state.tokenAt = 0;
  state.failAt = 0;
  state.ask = null;
}

/* The proxy's access token, or null where Home Assistant has no proxy.
   `renew` asks again although the one held is still young (it was refused). */
export function mapTilesToken(hass, renew, now = Date.now) {
  const t0 = now();
  if (!renew && state.token && t0 - state.tokenAt < TILE_TOKEN_TTL_MS) return Promise.resolve(state.token);
  if (!renew && !state.token && state.failAt && t0 - state.failAt < TILE_TOKEN_RETRY_MS) return Promise.resolve(null);
  const conn = hass && hass.connection;
  if (!conn || typeof conn.sendMessagePromise !== 'function') return Promise.resolve(null);
  if (!state.ask) {
    let asking;
    try {
      asking = Promise.resolve(conn.sendMessagePromise({ type: 'map_tiles/access_token' }));
    } catch (err) {
      asking = Promise.reject(err);
    }
    state.ask = asking
      .then((res) => {
        const tok = res && typeof res.token === 'string' && res.token ? res.token : null;
        if (!tok) throw new Error('no token');
        state.token = tok;
        state.tokenAt = now();
        return tok;
      })
      .catch(() => {
        state.failAt = now();
        /* A refused renewal keeps a token young enough to be one of the
           two live ones. */
        return state.token && now() - state.tokenAt < 2 * TILE_TOKEN_TTL_MS ? state.token : null;
      })
      .finally(() => { state.ask = null; });
  }
  return state.ask;
}

export function mapTilesProxyUrl(hass, token) {
  const auth = hass && hass.auth && hass.auth.data;
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
  const base = String((auth && auth.hassUrl) || origin).replace(/\/+$/, '');
  return `${base}${MAP_TILES_PROXY_PATH}?token=${encodeURIComponent(token)}`;
}

/* Home Assistant's proxy layer on the map, its token renewed as it ages
   and when tiles are refused (a token gone stale while the map sat open,
   or one from before Home Assistant restarted). */
function addProxyTiles(L, map, hass, token, clock) {
  const layer = L.tileLayer(mapTilesProxyUrl(hass, token), MAP_TILE_PROXY_OPTIONS);
  if (!layer || typeof layer.on !== 'function' || typeof layer.setUrl !== 'function') {
    if (layer) layer.addTo(map);
    return layer;
  }
  let current = token;
  let urlAt = clock.now();
  let renewing = false;
  /* When the last refused-tile ask went out; 0: none yet, so the first
     refusal asks at once. */
  let triedAt = 0;
  let tries = 0;
  let retry = null;
  const renew = (refused) => {
    if (renewing || !map.hasLayer(layer)) return;
    const t0 = clock.now();
    if (refused) {
      if (tries >= TILE_RENEW_TRIES) return;
      const wait = triedAt ? triedAt + TILE_RENEW_GAP_MS - t0 : 0;
      if (wait > 0) {
        /* Refused tiles are not asked for again by themselves: come back
           when the gap is over. */
        if (!retry) {
          retry = clock.setTimeout(() => {
            retry = null;
            renew(true);
          }, wait);
        }
        return;
      }
      triedAt = t0;
      tries += 1;
    } else if (t0 - urlAt < TILE_TOKEN_TTL_MS) {
      return;
    }
    renewing = true;
    let again = false;
    mapTilesToken(hass, refused, clock.now).then((tok) => {
      urlAt = clock.now();
      if (!map.hasLayer(layer)) return;
      if (tok && tok !== current) {
        current = tok;
        tries = 0;
        /* Redraws: tiles the old token lost are asked for again. */
        layer.setUrl(mapTilesProxyUrl(hass, tok));
      } else {
        /* No new token yet (Home Assistant still starting): try again
           once the gap is over. */
        again = refused;
      }
    }).finally(() => {
      renewing = false;
      if (again) renew(true);
    });
  };
  layer.on('tileerror', () => renew(true));
  layer.on('loading', () => {
    /* A pan or zoom asks for tiles again: a map that gave up (Home
       Assistant down for longer than its tries) tries again with them. */
    if (tries >= TILE_RENEW_TRIES) tries = 0;
    renew(false);
  });
  layer.addTo(map);
  return layer;
}

/* The base tiles of a map. `hass` is the card's Home Assistant object;
   `clock` ({ now, setTimeout, clearTimeout }) is for tests. */
export function addMapTiles(L, map, hass, clock) {
  const c = clock || { now: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
  const unfoldCredit = foldMapCredit(L, map, hass, c);
  if (state.fellBack && state.token && c.now() - state.tokenAt < TILE_TOKEN_TTL_MS) {
    unfoldCredit();
    return addProxyTiles(L, map, hass, state.token, c);
  }
  const layer = L.tileLayer(MAP_TILES, MAP_TILE_OPTIONS);
  if (!layer || typeof layer.on !== 'function') {
    if (layer) layer.addTo(map);
    return layer;
  }
  let asked = 0;
  let loaded = 0;
  let failed = 0;
  let timer = null;
  let switching = false;
  const fallBack = () => {
    c.clearTimeout(timer);
    if (switching) return;
    switching = true;
    mapTilesToken(hass, false, c.now).then((tok) => {
      /* No proxy (Home Assistant before 2026.9): OpenStreetMap France's
         tiles stay, and load once their server answers again. */
      if (!tok || !map.hasLayer(layer)) return;
      state.fellBack = true;
      map.removeLayer(layer);
      unfoldCredit();
      addProxyTiles(L, map, hass, tok, c);
    }).catch(() => { /* the map is gone */ });
  };
  /* Before addTo: Leaflet asks for the first tiles inside it. */
  layer.on('tileloadstart', () => { asked += 1; });
  layer.on('tileload', () => { loaded += 1; });
  layer.on('tileerror', () => {
    failed += 1;
    if (failed >= TILE_FAIL_SWITCH && failed > loaded) fallBack();
  });
  layer.addTo(map);
  timer = c.setTimeout(() => {
    if (loaded * 2 < asked) fallBack();
  }, TILE_WAIT_MS);
  return layer;
}

/* The route lines of a pop-up map. Leaflet's SVG renderer covers the view
   plus 10% on each side, so a wheel zoom out (one notch is two levels)
   shrinks it to a small box mid-animation and the line pops back in full
   at the end. 1.5 view widths on each side still cover the view after two
   levels out, and a drag shows the line beyond the edge. */
export function overlayRouteRenderer(L) {
  return typeof L.svg === 'function' ? L.svg({ padding: 1.5 }) : undefined;
}
