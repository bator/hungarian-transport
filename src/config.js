
import { RETIRED_CITIES } from './retired-cities.js';

export const CARD_VERSION = '1.4.7-rev.3';

export const BKK_PLANNER_TAG = 'hungarian-transit-stop-card-plan';
export const BKK_PLANNER_TAG_ALIAS = 'bkk-stop-card-plan';
export const BKK_API = 'https://go.bkk.hu/api/query/v1/ws/otp/api/where';
export const TRANSITOUS = 'https://api.transitous.org';
/* Default departure look-ahead. Override per card with `minutesAfter`.
   The Kelenfold-Szekesfehervar hop lists trains past 2h, so 180 is the
   floor that still fills travelMin on those rows. */
export const DEFAULT_MINUTES_AFTER = 180;
export const MIN_MINUTES_AFTER = 15;
export const MAX_MINUTES_AFTER = 480;
export const MINUTES_AFTER_PRESETS = [30, 60, 90, 120, 180, 240, 360, 480];
export const DEPART_MINUTES_AFTER = String(DEFAULT_MINUTES_AFTER);

/* A departure stays on the card until a minute after it was due.
   Anything older is a bus that already left. */
export const DEPARTURE_GRACE_SEC = 60;

export function departureStillDue(dep, nowSec) {
  const ts = Number(dep);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return ts >= (nowSec || Math.floor(Date.now() / 1000)) - DEPARTURE_GRACE_SEC;
}

export function clampMinutesAfter(value) {
  if (value == null || value === '') return DEFAULT_MINUTES_AFTER;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MINUTES_AFTER;
  return Math.min(MAX_MINUTES_AFTER, Math.max(MIN_MINUTES_AFTER, Math.round(n)));
}

/* The walk to the stop in minutes: a departure sooner than that is not
   shown. 0 (the default) shows every one. */
export const MAX_WALK_MINUTES = 60;
export const WALK_MINUTES_PRESETS = [0, 3, 5, 8, 10, 15, 20];

export function clampWalkMinutes(value) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_WALK_MINUTES, Math.round(n));
}

/* Whether someone setting off now is at the stop in time. Without a walk it
   is due as before, its minute of grace included. */
export function departureReachable(dep, nowSec, walkMinutes) {
  if (!departureStillDue(dep, nowSec)) return false;
  const walk = clampWalkMinutes(walkMinutes);
  const ts = Number(dep);
  if (!walk || !Number.isFinite(ts) || ts <= 0) return true;
  return ts >= (nowSec || Math.floor(Date.now() / 1000)) + walk * 60;
}

/* Keys that only change how the card looks: a change to them alone must not
   refetch the departures. Everything else selects or filters the data.
   Home Assistant hands its own layout keys (sections grid, visibility,
   card-mod) to setConfig too. */
export const PRESENTATION_KEYS = [
  'name', 'language', 'theme', 'design', 'mapColor', 'headerBadges', 'type',
  'grid_options', 'view_layout', 'visibility', 'layout_options', 'card_mod',
];
const STRING_KEYS = ['name', 'stopId', 'stopName', 'destKey', 'destName', 'destStopId', 'city', 'apiKey', 'language', 'theme', 'stopKind', 'destKind'];

/* Hand-written YAML arrives as whatever the user typed: `routeIds: "9,109"`
   would otherwise be split into characters by new Set(). */
export function normalizeRouteIds(value) {
  if (Array.isArray(value)) return value.filter((v) => v != null && v !== '').map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  /* `routeIds: 109` in YAML is a number, not "no filter". */
  if (typeof value === 'number' && Number.isFinite(value)) return [String(value)];
  return [];
}

/* The route ids a destination pick saves, from the reachable-destination
   list's routes. In the "all" mode a GTFS (Volán, city) departure is kept by
   `gtfs:<label>` (departures.js), so a bare label goes in with that prefix
   as well; FUTÁR (BKK_), Volán stop (volan_) and HKIR ids stay as they are.
   The planner and both editors save through here. */
export function destRouteIds(ids, mode) {
  const out = [];
  const add = (v) => { if (v && out.indexOf(v) < 0) out.push(v); };
  normalizeRouteIds(ids).forEach((id) => {
    add(id);
    if (mode === 'all' && id.indexOf('gtfs:') !== 0 && !/^(BKK_|volan_|hkir_)/i.test(id)) add('gtfs:' + id);
  });
  return out;
}

/* A stop name without its town ("Székesfehérvár, Vasútállomás" →
   "vasútállomás"), lowercase, for a saved destination key. Only the feed's
   own town (`city`, its id) goes: the old feed's names carry none, and
   "Kórház, Rendelőintézet" is whole. The Volán feed's "lakóngyed" is
   "lakónegyed". */
function retiredNameKey(name, city) {
  const t = String(name || '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  const at = t.indexOf(', ');
  const town = at >= 0 && t.slice(0, at).normalize('NFD').replace(/[\u0300-\u036f]/g, '') === city;
  return (town ? t.slice(at + 2) : t).replace(/\s*\/\s*/g, '/').replace(/\.$/, '').replace('lakóngyed', 'lakónegyed');
}

/* The stop of `stops` ([id, name, lat, lon]) nearest to lat, lon within
   RETIRED_NEAR_M (scripts/retired_city_map.py NEAR_M), or null. */
const RETIRED_NEAR_M = 100;
function retiredNearest(stops, lat, lon) {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || (la === 0 && lo === 0)) return null;
  let best = null;
  let bestM = RETIRED_NEAR_M;
  stops.forEach((s) => {
    const dy = (s[2] - la) * 111195;
    const dx = (s[3] - lo) * 111195 * Math.cos((la * Math.PI) / 180);
    const m = Math.hypot(dx, dy);
    if (m <= bestM) {
      best = s;
      bestM = m;
    }
  });
  return best;
}

/* A card saved with a city feed the index no longer carries
   (retired-cities.js: Székesfehérvár's menetbrand zip, whose network the
   Volán feed gives as volan-szekesfehervar) takes the feed that took its
   place, and its boarding and alighting stops the stops that took theirs:
   id, name and place, and the destination key the editor saves for that
   stop. A destination saved without its stop id is found by its name, else
   by its saved place, and gets that stop's id, as a picked one has (gtfs.js
   _pickedDestStop). A stop the table does not know keeps what it has. */
export function migrateRetiredCity(cfg) {
  const city = String((cfg && cfg.city) || '');
  if (!city || !Object.prototype.hasOwnProperty.call(RETIRED_CITIES, city)) return cfg;
  const ret = RETIRED_CITIES[city];
  const oldPre = city + ':';
  const newPre = ret.into + ':';
  const stopOf = (id) => {
    const s = String(id || '');
    if (s.indexOf(oldPre) !== 0) return null;
    const key = s.slice(oldPre.length);
    const n = Object.prototype.hasOwnProperty.call(ret.from, key) ? ret.from[key] : null;
    return Number.isInteger(n) && ret.to[n] ? ret.to[n] : null;
  };
  cfg.city = ret.into;
  const from = stopOf(cfg.stopId);
  if (from) {
    cfg.stopId = newPre + from[0];
    cfg.stopName = from[1];
    if ('stopLat' in cfg || 'stopLon' in cfg) {
      cfg.stopLat = from[2];
      cfg.stopLon = from[3];
    }
  }
  let to = stopOf(cfg.destStopId);
  if (!to && !cfg.destStopId && (cfg.destKey || cfg.destName)) {
    const want = retiredNameKey(cfg.destName || cfg.destKey, city);
    const hits = ret.to.filter((s) => retiredNameKey(s[1], city) === want);
    /* Two poles of one name are one destination (gtfs.js volanDestHit
       takes its poles): either gives it. A name the new feed spells
       otherwise is found by the saved place. */
    to = hits.length ? hits[0] : retiredNearest(ret.to, cfg.destLat, cfg.destLon);
  }
  if (to) {
    cfg.destStopId = newPre + to[0];
    cfg.destName = to[1];
    cfg.destKey = String(to[1]).normalize('NFC').toLowerCase();
    if ('destLat' in cfg || 'destLon' in cfg) {
      cfg.destLat = to[2];
      cfg.destLon = to[3];
    }
  }
  return cfg;
}

export function normalizeCardConfig(config) {
  const cfg = Object.assign({}, config || {});
  cfg.routeIds = normalizeRouteIds(cfg.routeIds);
  STRING_KEYS.forEach((k) => {
    if (!(k in cfg) || typeof cfg[k] === 'string') return;
    cfg[k] = cfg[k] == null ? '' : String(cfg[k]);
  });
  migrateRetiredCity(cfg);
  if (cfg.minutesAfter != null && cfg.minutesAfter !== '') cfg.minutesAfter = clampMinutesAfter(cfg.minutesAfter);
  if ('walkMinutes' in cfg) cfg.walkMinutes = clampWalkMinutes(cfg.walkMinutes);
  /* YAML may carry "true"/"false" as text. */
  if ('headerBadges' in cfg) cfg.headerBadges = cfg.headerBadges === true || cfg.headerBadges === 'true';
  /* `ticket`, the planner's `coupons` and `times`, or the table of every
     card made before them (the default). */
  if ('design' in cfg && !['ticket', 'coupons', 'times'].includes(cfg.design)) delete cfg.design;
  /* `gray`, or the map's own colours (the default). */
  if ('mapColor' in cfg) {
    if (/^gr[ae]y$/i.test(String(cfg.mapColor))) cfg.mapColor = 'gray';
    else delete cfg.mapColor;
  }
  return cfg;
}

/* A stable text for the data-selecting part of a config, to tell a cosmetic
   edit (title, language) from one that needs a reload. */
export function configDataKey(config) {
  const cfg = config || {};
  return JSON.stringify(Object.keys(cfg).filter((k) => PRESENTATION_KEYS.indexOf(k) < 0).sort()
    .map((k) => [k, cfg[k]]));
}

/* `config` with the data of `other`: its stops and what is asked for them,
   the presentation its own. */
export function withDataOf(config, other) {
  const pick = (cfg, shown) => Object.fromEntries(Object.entries(cfg || {})
    .filter(([k]) => PRESENTATION_KEYS.includes(k) === shown));
  return Object.assign(pick(config, true), pick(other, false));
}

/* Whether two configs list the same departures, within other times. */
const LIST_KEYS = ['minutesAfter', 'walkMinutes', 'refresh', 'apiKey'];
export function sameBoard(a, b) {
  const key = (cfg) => configDataKey(Object.fromEntries(Object.entries(cfg || {}).filter(([k]) => !LIST_KEYS.includes(k))));
  return key(a) === key(b);
}

/* Poll interval in seconds from the card's `refresh`. A value that is not a
   number ("30s") must not reach setInterval as NaN, which polls at once and
   forever. The floor is the shared departure board's lifetime (futar.js):
   polling faster would only read the same board again. */
export const DEFAULT_REFRESH_S = 45;
export const MIN_REFRESH_S = 20;
export function refreshSeconds(value) {
  if (value == null || value === '') return DEFAULT_REFRESH_S;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REFRESH_S;
  return Math.min(3600, Math.max(MIN_REFRESH_S, Math.round(n)));
}

/* A loop trip calling at the stop again this many minutes after its last
   listed call is another departure, sooner the same one (LOOP_GAP in
   planner_board.py). */
export const LOOP_GAP_MIN = 10;

/* Two stops of one place that a feed names by their own cross streets
   ("Honvéd tér" and "Honvéd tér (Tisza Lajos körút)", 44 m apart) are poles
   of one stop within this many metres. Farther off the bracket is what
   tells two stops apart (Békéscsaba's two "Rózsa utca", 843 m). */
export const SAME_SPOT_M = 150;

/* The rows of a board. With a walk to the stop (walkMinutes) more are asked
   for, two a minute of it: the ones it hides must not use up the board. 80 is
   the most the planner_board service gives (MAX_LIMIT). */
export function maxDepartureRows(horizon, walkMinutes) {
  const h = clampMinutesAfter(horizon);
  const cap = h >= 480 ? 80 : 40;
  const rows = Math.min(cap, Math.max(12, Math.round(h / 2.5)));
  return Math.min(80, rows + 2 * clampWalkMinutes(walkMinutes));
}
/* How far ahead a board is asked for: the card's window counts from the stop,
   so the walk there comes on top (up to the services' longest). Without it a
   15-minute window with a 20-minute walk had nothing left to show. */
export function boardMinutes(minutesAfter, walkMinutes) {
  return clampMinutesAfter(clampMinutesAfter(minutesAfter) + clampWalkMinutes(walkMinutes));
}
export const PLATFORM_IN_HEAD = /(?:\u00b7\s*)?(?:v\u00e1g|pl)\.(\S+)/i;
export const PLATFORM_STRIP = /\s*(?:\u00b7\s*)?(?:v\u00e1g|pl)\.\S+/gi;

/* Shortcut chips in the editor: national hubs only. Override them per card with
   `favorites: [{ id, name }]` if your own stops are elsewhere. */
export const BKK_FAVORITES = [
  { id: 'BKK_CSF01131', name: 'Keleti p\u00e1lyaudvar' },
  { id: 'BKK_CS007896', name: 'Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s' },
];
export const MAV_FAVORITES = [
  { id: 'BKK_005510017', name: 'Budapest-Keleti' },
  { id: 'BKK_005501024', name: 'Budapest-Kelenf\u00f6ld' },
  { id: 'BKK_005503269', name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r' },
];
export const VOLAN_FAVORITES = [
  { id: 'hkir_773521', name: 'Budapest, N\u00e9pliget aut\u00f3busz-p\u00e1lyaudvar' },
  { id: 'volan_773538_99', name: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s' },
];
export const FAVORITES = BKK_FAVORITES.concat(VOLAN_FAVORITES, MAV_FAVORITES);
export const DEFAULT_FAVORITES = {
  bkk: BKK_FAVORITES,
  mav: MAV_FAVORITES,
  volan: VOLAN_FAVORITES,
  helyi: [],
  all: FAVORITES,
};

export const VEHICLE_ICONS = {
  BUS: 'mdi:bus',
  TRAM: 'mdi:tram',
  TROLLEYBUS: 'mdi:bus-electric',
  SUBWAY: 'mdi:subway-variant',
  METRO: 'mdi:subway-variant',
  RAIL: 'mdi:train',
  TRAIN: 'mdi:train',
  FERRY: 'mdi:ferry',
  /* MDI has no funicular: the Sikló's car on its rails reads as a tram. */
  FUNICULAR: 'mdi:tram',
  AERIAL_LIFT: 'mdi:gondola',
};

export function vehicleIcon(type) {
  const key = String(type || '').toUpperCase();
  if (VEHICLE_ICONS[key]) return VEHICLE_ICONS[key];
  if (key.indexOf('RAIL') >= 0 || key.indexOf('TRAIN') >= 0) return 'mdi:train';
  if (key.indexOf('TRAM') >= 0) return 'mdi:tram';
  if (key.indexOf('TROLLEY') >= 0) return 'mdi:bus-electric';
  if (key.indexOf('SUBWAY') >= 0 || key.indexOf('METRO') >= 0) return 'mdi:subway-variant';
  return 'mdi:bus';
}

/* BKK GO rail-line badge colours. ELVIRA rows have no route color (always
   #4477aa); FUTÁR is often empty on a MÁV hop, so the label is the source. */
export const BKK_RAIL_BADGE = {
  G43: ['AACD46', 'FFFFFF'],
  Z30: ['FFCD28', '3C3C3C'],
  S10: ['00AFF0', 'FFFFFF'],
  S12: ['00AFF0', 'FFFFFF'],
  S30: ['00AFF0', 'FFFFFF'],
  S36: ['00AFF0', 'FFFFFF'],
  S40: ['00AFF0', 'FFFFFF'],
  IC: ['2E5EA8', 'FFFFFF'],
  EC: ['2E5EA8', 'FFFFFF'],
  SZ: ['5C6B7A', 'FFFFFF'],
};

/* ELVIRA's train kinds a number-only train shows (sebesvonat, gyorsvonat,
   elviraBoardRows), in MÁV's own colours for them. Train rows only. */
export const RAIL_KIND_BADGE = {
  SV: ['29803C', 'FFFFFF'],
  GY: ['C82227', 'FFFFFF'],
};

/* Assets live next to this module, so the card works from /hacsfiles/, /local/
   or wherever the Lovelace resource points. Requires `type: module`. */
export const ASSET_BASE = new URL('.', import.meta.url).href;

/* Every map (a ride's, a journey's, the inline one): OpenStreetMap France
   tiles, credited as they ask. */
export const MAP_TILES = 'https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png';
export const MAP_TILE_OPTIONS = Object.freeze({
  maxZoom: 20,
  subdomains: 'abc',
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    + ' &copy; <a href="https://www.openstreetmap.fr/">OpenStreetMap France</a>',
});
/* Tiles a map turns to when OpenStreetMap France's fail (its servers are
   old and do go down): Home Assistant's own tile proxy (the map_tiles
   integration, HA 2026.9+), which fetches openstreetmap.org's raster tiles
   for the browser. Home Assistant's pages send no Referer to other sites,
   so openstreetmap.org cannot be asked directly; CARTO now wants a key. */
export const MAP_TILES_PROXY_PATH = '/api/map_tiles/raster/{z}/{x}/{y}.png';
export const MAP_TILE_PROXY_OPTIONS = Object.freeze({
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
});
export let VOLAN_INDEX_OVERRIDE = '';
export let CITY_INDEX_OVERRIDE = '';
export let MAV_INDEX_OVERRIDE = '';

export function setVolanIndexUrl(url) {
  VOLAN_INDEX_OVERRIDE = String(url || '');
}

export function setCityIndexUrl(url) {
  CITY_INDEX_OVERRIDE = String(url || '');
}

export function setMavIndexUrl(url) {
  MAV_INDEX_OVERRIDE = String(url || '');
}

/* DEPRECATED, kept for callers outside this bundle: sets the module-wide
   fallback. The cards no longer use it: a module-wide setting read after an
   await could hand one card's index to another (review J-2, 2026-10-19).
   Each card now hands its own index resolver (lib/context.js) to every
   index-reading function, with that card's volanIndex / cityIndex /
   mavIndex. */
export function applyIndexOverrides(cfg) {
  const c = cfg || {};
  setVolanIndexUrl(c.volanIndex);
  setCityIndexUrl(c.cityIndex);
  setMavIndexUrl(c.mavIndex);
}

/* Hungarian timetables are published in Budapest wall-clock time. Deriving the
   service day and the minute offsets from the browser's zone breaks the card
   for anyone whose Home Assistant is set to a different timezone. */
export const TZ = 'Europe/Budapest';
export const TZ_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export const pad2 = (n) => String(n).padStart(2, '0');

export function tzFields(date) {
  const out = {};
  TZ_PARTS.formatToParts(date).forEach((p) => {
    if (p.type !== 'literal') out[p.type] = p.value;
  });
  return {
    y: Number(out.year),
    mo: Number(out.month),
    d: Number(out.day),
    h: Number(out.hour) % 24,
    mi: Number(out.minute),
  };
}

export function tzParts(date) {
  const f = tzFields(date);
  return { ymd: `${f.y}${pad2(f.mo)}${pad2(f.d)}`, mins: f.h * 60 + f.mi };
}

/* Epoch seconds for a Budapest wall-clock moment given as YYYYMMDD plus minutes
   from midnight. GTFS uses 24:xx and beyond for after-midnight trips, so mins
   may exceed 1440. Two passes settle the DST offset. */
export function tzEpochSec(ymd, mins) {
  const y = Number(ymd.slice(0, 4));
  const mo = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const target = Date.UTC(y, mo - 1, d) + (mins || 0) * 60000;
  let utc = target;
  for (let i = 0; i < 2; i++) {
    const f = tzFields(new Date(utc));
    utc += target - Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi);
  }
  return Math.round(utc / 1000);
}

export function tzShiftYmd(ymd, days) {
  const y = Number(ymd.slice(0, 4));
  const mo = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const t = new Date(Date.UTC(y, mo - 1, d + (days || 0)));
  return `${t.getUTCFullYear()}${pad2(t.getUTCMonth() + 1)}${pad2(t.getUTCDate())}`;
}

/* GTFS calendar.txt starts the week on Monday. */
export function tzDow(ymd) {
  const y = Number(ymd.slice(0, 4));
  const mo = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const js = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return js === 0 ? 6 : js - 1;
}

export function dayBuster(base) {
  return `${base}${base.includes('?') ? '&' : '?'}v=${tzParts(new Date()).ymd}`;
}

/* `own` is the looking-up card's override (BkkLib.indexResolver); the module-wide
   one is only a fallback for callers outside the cards. */
export function volanIndexUrl(own) {
  const base = own || VOLAN_INDEX_OVERRIDE || new URL('volan-index.json.gz', ASSET_BASE).href;
  return dayBuster(base);
}

export function cityIndexUrl(own) {
  const base = own || CITY_INDEX_OVERRIDE || new URL('city-index.json.gz', ASSET_BASE).href;
  return dayBuster(base);
}

export function mavIndexUrl(own) {
  const base = own || MAV_INDEX_OVERRIDE || new URL('mav-index.json.gz', ASSET_BASE).href;
  return dayBuster(base);
}
