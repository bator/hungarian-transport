/* MOL Bubi map card: every MOL Bubi station on a map, coloured by the bikes
   there, from the integration's bubi_stations action (the station sensors'
   own client and cache). A station tapped has its bikes, e-bikes and free
   docks in a panel at the map's foot, where an admin can add a sensor for it
   (bubi_add_station). `system: donkey` shows Donkey Republic's Budapest
   stations instead, and `system: gbfs_...` a GBFS system added to the
   integration by its URL (the editor lists those the integration names). */
import { ASSET_BASE } from './config.js';
import { BkkLib } from './lib/core.js';
import { addMapTiles } from './lib/map-tiles.js';
import { createMap } from './lib/map-view.js';
import { inCardEditor, previewBefore, previewGone } from './preview.js';
import { inkVars } from './themes.js';

export const BUBI_CARD_TAG = 'hungarian-transport-bubi-card';
/* How often the stations are asked again; the integration caches the
   feed's status for 45 s, so less is no fresher. */
export const BUBI_REFRESH_S = 60;
const MIN_REFRESH_S = 30;
/* Budapest's centre: the map before the first answer. */
const CENTER = [47.4979, 19.054];
const DEFAULT_HEIGHT = 420;
const LOW_BIKES = 3;
/* The station systems of the bubi_stations action, by their names. */
export const BUBI_SYSTEMS = { molbubi: 'MOL Bubi', donkey: 'Donkey Republic' };
/* Systems a card editor no longer offers (their feeds list nothing now). */
const RETIRED_SYSTEMS = new Set(['donkey']);
/* A GBFS system added by its URL: its id, as the integration makes it. */
const CUSTOM_SYSTEM = /^gbfs_[0-9a-f]{10}$/;
/* The names of the systems added by URL, from the action's answers. */
const SYSTEM_NAMES = new Map();

export function isBubiSystem(system) {
  return Object.prototype.hasOwnProperty.call(BUBI_SYSTEMS, system) || (typeof system === 'string' && CUSTOM_SYSTEM.test(system));
}

/* The systems of a bubi_stations answer (an integration from before
   them gives none): the names of those added by URL remembered. */
export function rememberSystems(payload) {
  const out = [];
  for (const row of (payload && Array.isArray(payload.systems) ? payload.systems : [])) {
    if (!row || !isBubiSystem(row.id)) continue;
    const name = String(row.name || row.id).slice(0, 60);
    if (CUSTOM_SYSTEM.test(row.id)) SYSTEM_NAMES.set(row.id, name);
    out.push({ value: row.id, label: name });
  }
  return out;
}

function systemName(system) {
  return BUBI_SYSTEMS[system] || SYSTEM_NAMES.get(system) || (CUSTOM_SYSTEM.test(system || '') ? 'GBFS' : BUBI_SYSTEMS.molbubi);
}

/* The action data for a system: none for MOL Bubi, so an integration
   from before the system option answers as ever. */
export function systemData(system, data = {}) {
  return system && system !== 'molbubi' ? { ...data, system } : { ...data };
}

/* A text of TEXT with the system's name in place of MOL Bubi's. */
function systemText(text, system) {
  return typeof text === 'string' ? text.replace(/MOL Bubi/g, systemName(system)) : text;
}

const TEXT = {
  en: {
    title: 'MOL Bubi stations',
    bikes: 'bikes',
    ebikes: 'e-bikes',
    docks: 'free docks',
    one: { bikes: 'bike', ebikes: 'e-bike', docks: 'free dock' },
    capacity: 'capacity',
    closed: 'Not renting now',
    stale: 'No recent report',
    hasSensor: 'Has a sensor',
    add: 'Add sensor',
    sensor: 'Sensor',
    close: 'Close',
    home: (d) => `${d} from home`,
    adding: 'Adding…',
    added: 'Sensor added',
    failed: 'Could not add it',
    unavailable: 'MOL Bubi’s feed cannot be read now. The card tries again on the next refresh.',
    mapFailed: 'The map could not be loaded. The card tries again on the next refresh.',
    noService: 'Update Hungarian transport: this version has no MOL Bubi stations action.',
    summary: (n, b) => `${n} stations, ${b} bikes`,
    noStations: 'Pick stations in the card editor, or leave the list empty to show every station.',
    cluster: (n, b) => `${n} stations, ${b} bikes: zoom in`,
    edTitle: 'Title',
    edStations: 'Stations (empty: every station)',
    edOthers: 'Show the other stations on the map too',
    edMap: 'Show the map',
    edList: 'Show the list of the picked stations',
    edHeight: `Map height (px, empty: ${DEFAULT_HEIGHT})`,
    edRefresh: `Refresh (seconds, empty: ${BUBI_REFRESH_S})`,
    edCluster: 'Group nearby stations when zoomed out',
    edScroll: 'Zoom with the mouse wheel',
    edLoading: 'Loading MOL Bubi’s stations…',
    edSystem: 'System',
    edDesign: 'Layout',
    edPanels: 'Full map with panels',
    edClassic: 'Title, map and list',
    /* After the large number of the bikes. */
    nearSum: (n) => `bikes at ${n} stations`,
  },
  hu: {
    title: 'MOL Bubi állomások',
    bikes: 'bringa',
    ebikes: 'e-bringa',
    docks: 'szabad dokk',
    capacity: 'kapacitás',
    closed: 'Most nem kölcsönöz',
    stale: 'Nincs friss jelentés',
    hasSensor: 'Van szenzora',
    add: 'Szenzor hozzáadása',
    sensor: 'Szenzor',
    close: 'Bezárás',
    home: (d) => `otthontól ${d}`,
    adding: 'Hozzáadás…',
    added: 'Szenzor hozzáadva',
    failed: 'Nem sikerült hozzáadni',
    unavailable: 'A MOL Bubi adatfolyama most nem olvasható. A kártya a következő frissítésnél újra próbálja.',
    mapFailed: 'A térkép nem töltődött be. A kártya a következő frissítésnél újra próbálja.',
    noService: 'Frissítsd a Hungarian transportot: ebben a verzióban nincs MOL Bubi állomás művelet.',
    summary: (n, b) => `${n} állomás, ${b} bringa`,
    noStations: 'Válassz állomásokat a kártya szerkesztőjében, vagy hagyd üresen a listát, és minden állomás látszik.',
    cluster: (n, b) => `${n} állomás, ${b} bringa: nagyíts rá`,
    edTitle: 'Cím',
    edStations: 'Állomások (üres: az összes)',
    edOthers: 'A többi állomás is látsszon a térképen',
    edMap: 'Térkép mutatása',
    edList: 'A kiválasztott állomások listája',
    edHeight: `Térkép magassága (px, üres: ${DEFAULT_HEIGHT})`,
    edRefresh: `Frissítés (másodperc, üres: ${BUBI_REFRESH_S})`,
    edCluster: 'Közeli állomások csoportosítása kicsinyítve',
    edScroll: 'Nagyítás egérgörgővel',
    edLoading: 'A MOL Bubi állomások betöltése…',
    edSystem: 'Rendszer',
    edDesign: 'Megjelenés',
    edPanels: 'Teljes térkép, panelekkel',
    edClassic: 'Cím, térkép és lista',
    nearSum: (n) => `bringa ${n} állomáson`,
  },
};

function lang(hass) {
  const l = String((hass && (hass.locale && hass.locale.language)) || (hass && hass.language) || 'en');
  return l.toLowerCase().startsWith('hu') ? 'hu' : 'en';
}

function esc(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

/* A coordinate or a count as a number; NaN for none (null, "", a boolean),
   which Number() would take for 0: a pin in the Gulf of Guinea, "0 free
   docks" at a station that did not say how many. */
const numeric = (v) => (v == null || v === '' || typeof v === 'boolean' ? NaN : Number(v));
/* A count as shown: a dash when it is not known. */
const count = (v) => (Number.isFinite(numeric(v)) ? numeric(v) : '–');

/* The marker's look: how many bikes, and whether the station works. */
export function stationLevel(st) {
  if (!st || st.renting === false || st.stale) return 'off';
  const bikes = numeric(st.bikes);
  if (!Number.isFinite(bikes)) return 'off';
  if (bikes <= 0) return 'empty';
  return bikes < LOW_BIKES ? 'low' : 'ok';
}

/* The stations of a bubi_stations answer that can go on the map. */
export function mappableStations(payload) {
  const rows = payload && Array.isArray(payload.stations) ? payload.stations : [];
  return rows.filter((st) => st && st.id != null
    && Number.isFinite(numeric(st.lat)) && Number.isFinite(numeric(st.lon))
    && Math.abs(numeric(st.lat)) <= 90 && Math.abs(numeric(st.lon)) <= 180);
}

let leafletPromise = null;
function loadLeaflet() {
  const isLeaflet = (L) => !!(L && typeof L.map === 'function' && typeof L.tileLayer === 'function' && typeof L.divIcon === 'function');
  if (isLeaflet(window.L)) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    /* The hop card loads the same script under the same id. */
    const existing = document.getElementById('hungarian-transport-leaflet-js');
    if (existing) {
      existing.addEventListener('load', () => (isLeaflet(window.L) ? resolve(window.L) : reject(new Error('leaflet'))));
      existing.addEventListener('error', reject);
      return;
    }
    const script = document.createElement('script');
    script.id = 'hungarian-transport-leaflet-js';
    script.src = new URL('leaflet/leaflet.js', ASSET_BASE).href;
    script.onload = () => (isLeaflet(window.L) ? resolve(window.L) : reject(new Error('leaflet')));
    script.onerror = reject;
    document.head.appendChild(script);
  });
  /* A failed script goes too: one left in the page has fired its error
     already, so the next try would wait on it forever. */
  leafletPromise.catch(() => {
    leafletPromise = null;
    const el = document.getElementById('hungarian-transport-leaflet-js');
    if (el && !isLeaflet(window.L)) el.remove();
  });
  return leafletPromise;
}

/* A card config as the card uses it: every option checked, defaults
   filled in. `stations`: the picked station ids (empty: every station). */
export function normalizeBubiConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const height = Number(cfg.height);
  const refresh = Number(cfg.refresh);
  /* One id not in a list (`stations: 2101`) is a list of it. */
  const listed = ['string', 'number'].includes(typeof cfg.stations) ? [cfg.stations] : cfg.stations;
  const stations = Array.isArray(listed)
    ? [...new Set(listed.map((v) => String(v == null ? '' : v).trim()).filter(Boolean))]
    : [];
  return {
    system: isBubiSystem(cfg.system) ? cfg.system : 'molbubi',
    /* `panels`: the map fills the card, the sum and the nearest station
       float over it. A card without a map has nothing to float over. */
    panels: cfg.design === 'panels' && cfg.show_map !== false,
    title: typeof cfg.title === 'string' && cfg.title.trim() ? cfg.title : null,
    stations,
    show_others: cfg.show_others === true,
    show_map: cfg.show_map !== false,
    show_list: cfg.show_list !== false,
    cluster: cfg.cluster !== false,
    scroll_zoom: cfg.scroll_zoom !== false,
    height: Number.isFinite(height) && height >= 200 && height <= 1200 ? Math.round(height) : DEFAULT_HEIGHT,
    refresh: Number.isFinite(refresh) && refresh >= MIN_REFRESH_S ? Math.round(refresh) : BUBI_REFRESH_S,
    /* Before the station picker: only the stations with a sensor. */
    only_configured: cfg.only_configured === true,
  };
}

/* Stations close on screen as one group: [{lat, lon, items}]. `toPx`
   projects a station to screen pixels; `cell`: the group's size in px. */
export function clusterStations(rows, toPx, cell) {
  const cells = new Map();
  for (const st of rows) {
    const p = toPx(st);
    const key = `${Math.floor(p.x / cell)}:${Math.floor(p.y / cell)}`;
    let c = cells.get(key);
    if (!c) {
      c = { items: [] };
      cells.set(key, c);
    }
    c.items.push(st);
  }
  return [...cells.values()].map((c) => ({
    lat: c.items.reduce((a, st) => a + Number(st.lat), 0) / c.items.length,
    lon: c.items.reduce((a, st) => a + Number(st.lon), 0) / c.items.length,
    items: c.items,
  }));
}

/* Zoomed in this far, every station has its own pin. */
const CLUSTER_UNTIL_ZOOM = 15;
const CLUSTER_PX = 44;

/* More docks than this are one bar, in proportion, not a mark each. */
const RACK_MAX = 40;
const svg = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="${d}"/></svg>`;
const ADD_SVG = svg('M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z');
const DONE_SVG = svg('M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z');
const CLOSE_SVG = svg('M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z');

/* The station's docks as they stand: the bikes, the e-bikes among them, the
   free docks, and those that are neither. Empty when a count is not known. */
export function rackOf(st) {
  const [bikes, docks] = [numeric(st.bikes), numeric(st.docks)];
  if (!(bikes >= 0) || !(docks >= 0)) return [];
  const electric = Math.min(bikes, Math.max(0, numeric(st.ebikes) || 0));
  const rest = Math.max(0, (numeric(st.capacity) || 0) - bikes - docks);
  return [['bike', bikes - electric], ['ebike', electric], ['free', docks], ['none', rest]].filter(([, n]) => n > 0);
}

function bikesOf(st) {
  return Number.isFinite(numeric(st.bikes)) ? numeric(st.bikes) : 0;
}

export class BubiMapCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = normalizeBubiConfig({});
    this._hass = null;
    this._map = null;
    this._layer = null;
    this._all = new Map();
    this._stations = new Map();
    this._configured = new Set();
    this._timer = null;
    this._fitted = false;
    this._loading = false;
    this._loaded = false;
    this._status = '';
    this._mapFailed = false;
    this._busy = new Set();
    this._note = new Map();
    /* The station in the panel: its id. */
    this._open = null;
    /* The markers on the map by key: `s:<station id>`, `g:<its stations>`. */
    this._markers = new Map();
    /* In the card editor (preview.js); null until the card is on a page. */
    this._inEditor = null;
  }

  static getStubConfig() {
    return { design: 'panels', stations: [] };
  }

  static getConfigElement() {
    return document.createElement(BUBI_EDITOR_TAG);
  }

  setConfig(config) {
    const before = JSON.stringify(this._config);
    this._config = normalizeBubiConfig(config);
    /* A row count set in the Layout tab is a cell of that height, which the
       card fills (Home Assistant's layout_options before 2024.11). */
    const { grid_options: grid, layout_options: old } = config || {};
    this.toggleAttribute('fit-rows', typeof (grid ? grid.rows : (old || {}).grid_rows) === 'number');
    if (before !== JSON.stringify(this._config)) {
      this._fitted = false;
      this._open = null;
      if (this.shadowRoot) this.shadowRoot.innerHTML = '';
      if (this._resize) {
        this._resize.disconnect();
        this._resize = null;
      }
      if (this._map) {
        this._map.remove();
        this._map = null;
        this._layer = null;
        this._markers = new Map();
      }
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
      }
      if (!before.includes(`"system":"${this._config.system}"`)) {
        // Another system: none of the stations known are its.
        this._all = new Map();
        this._stations = new Map();
        this._configured = new Set();
        this._loaded = false;
      }
    }
    this._render();
    if (this._hass && this.isConnected) this._start();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._render();
      /* Not attached (hidden by a visibility condition): no polling, which
         only disconnectedCallback ends; connectedCallback starts it. */
      if (this.isConnected) this._start();
    }
  }

  getCardSize() {
    const list = this._config.show_list ? Math.ceil(this._config.stations.length / 2) : 0;
    return (this._config.show_map ? Math.ceil(this._config.height / 50) : 0) + list + 1;
  }

  /* Sections view: the card's own height, the map's set one and the list's.
     Counted in grid rows it left a gap under the card. */
  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 'auto', min_rows: this._config.show_map ? 4 : 2 };
  }

  connectedCallback() {
    if (this._inEditor === null) {
      this._inEditor = inCardEditor(this);
      const before = this._inEditor && previewBefore(this);
      if (before) this._takeOver(before);
    }
    if (this._hass) this._start();
  }

  /* Every choice in the card editor makes a new card: this one starts with
     the stations of the one it replaces. */
  _takeOver(before) {
    if (!before._loaded || before._shownSystem !== this._config.system) return;
    this._configured = before._configured;
    this._loaded = true;
    this._showStations([...before._all.values()]);
    this._paintStatus();
  }

  disconnectedCallback() {
    if (this._inEditor) previewGone(this);
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  _t(key) {
    return systemText(TEXT[lang(this._hass)][key], this._config.system);
  }

  /* "bikes", or "bike" for one of them. */
  _unit(key, n) {
    const { one } = TEXT[lang(this._hass)];
    return numeric(n) === 1 && one ? one[key] : this._t(key);
  }

  _render() {
    if (!this.shadowRoot || this.shadowRoot.querySelector('ha-card')) {
      this._paintStatus();
      return;
    }
    const css = new URL('leaflet/leaflet.css', ASSET_BASE).href;
    const map = this._config.show_map ? '<div class="bubi-map"></div><div class="bubi-float bubi-st" role="group" hidden></div>' : '';
    const top = `<div class="bubi-head"><span class="bubi-title"></span><span class="bubi-sum"></span></div>
        <div class="bubi-msg" role="status"></div>`;
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="${esc(css)}">
      <style>${inkVars('ha-card')}
        :host{display:block}
        ha-card{overflow:hidden}
        .bubi-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:12px 16px 8px}
        .bubi-title{font-size:1.15em;font-weight:600}
        .bubi-sum{color:var(--secondary-text-color);font-size:.9em}
        .bubi-msg{padding:0 16px 8px;color:var(--secondary-text-color);font-size:.9em}
        .bubi-msg:empty{padding:0}
        .bubi-map{width:100%;height:${this._config.height}px}
        .bubi-list{padding:4px 8px 8px}
        .bubi-list:empty{display:none}
        /* A set row count: the map takes what the rest leaves of the cell, a
           long list scrolls. */
        :host([fit-rows]){height:100%}
        :host([fit-rows]) ha-card{height:100%;box-sizing:border-box;display:flex;flex-direction:column}
        :host([fit-rows]) :is(.bubi-head,.bubi-msg){flex:none}
        :host([fit-rows]) .bubi-map{height:auto;flex:1 1 ${this._config.height}px;min-height:120px}
        :host([fit-rows]) .bubi-box{flex:1 1 ${this._config.height}px;min-height:120px;display:flex;flex-direction:column}
        :host([fit-rows]) .bubi-list{min-height:0;overflow-y:auto}
        .bubi-row{display:flex;align-items:center;gap:10px;padding:6px 8px;border-radius:8px;width:100%;box-sizing:border-box;border:0;background:none;color:inherit;font:inherit;text-align:start}
        button.bubi-row{cursor:pointer}
        @media (hover:hover){.bubi-row:hover{background:var(--secondary-background-color)}}
        .bubi-row .bubi-pin{flex:none}
        .bubi-row-text{flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;column-gap:10px}
        .bubi-row-name{flex:1 1 8em;min-width:0;overflow-wrap:break-word}
        .bubi-row-num{color:var(--secondary-text-color);font-size:.92em}
        .bubi-row-num span{white-space:nowrap}
        .bubi-pin{width:28px;height:28px;border-radius:50%;border:2px solid #fff;box-sizing:border-box;display:flex;align-items:center;justify-content:center;font:700 12px/1 sans-serif;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.45)}
        .bubi-ok{background:#2e7d32}.bubi-low{background:#a85f00}.bubi-empty{background:#c62828}.bubi-off{background:#757575}
        .bubi-mine{border-color:#1565c0;border-width:3px}
        .bubi-picked{width:32px;height:32px;border-color:#ffd600;border-width:3px;font-size:13px}
        .bubi-group{border-radius:50%;background:rgba(21,101,192,.88);color:#fff;border:2px solid #fff;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;font:700 12px/1.05 sans-serif;box-shadow:0 1px 4px rgba(0,0,0,.45)}
        .bubi-group small{font-weight:400;font-size:10px}
        .bubi-open{transform:scale(1.25);box-shadow:0 0 0 3px #141414,0 0 0 4px rgba(255,255,255,.7),0 3px 9px rgba(0,0,0,.6)}
        .bubi-box{position:relative;isolation:isolate}
        .bubi-box .leaflet-bottom{bottom:var(--near,0px)}
        .bubi-float{position:absolute;left:12px;z-index:1000;box-sizing:border-box;max-width:calc(100% - 24px);border:0;border-radius:14px;padding:9px 14px;background:linear-gradient(var(--card-background-color,#fff),var(--card-background-color,#fff)),var(--primary-background-color,#fff);color:var(--primary-text-color,#212121);box-shadow:0 2px 10px rgba(0,0,0,.25);font:inherit;text-align:start}
        .bubi-float[hidden]{display:none}
        .bubi-top{top:12px;max-width:calc(100% - 70px);display:flex;align-items:center;gap:12px;pointer-events:none}
        .bubi-total{font-size:38px;line-height:1;font-weight:750;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
        .bubi-total:empty{display:none}
        .bubi-top .bubi-head{display:block;padding:0}
        .bubi-top :is(.bubi-title,.bubi-sum){display:block;line-height:1.3}
        .bubi-top .bubi-title{font-size:15px}
        .bubi-top :is(.bubi-sum,.bubi-msg){font-size:12.5px;padding:0}
        .bubi-near{bottom:12px;right:12px;max-width:460px;display:flex;align-items:center;gap:11px;cursor:pointer}
        .bubi-near:focus-visible{outline:2px solid var(--ht-ac);outline-offset:2px}
        .bubi-near .bubi-pin{flex:none;width:32px;height:32px;font-size:14px;box-shadow:none}
        .bubi-near-text{flex:1;min-width:0}
        .bubi-near-text b{display:block;font-size:15px;font-weight:650;overflow-wrap:break-word}
        .bubi-near small{font-size:12.5px;color:var(--secondary-text-color,#727272)}
        .bubi-near>small{flex:none}
        .bubi-st{bottom:12px;right:12px;max-width:460px;max-height:calc(100% - 24px);overflow-y:auto;overscroll-behavior:contain;padding:11px 14px 13px;font-size:13px;line-height:1.3;container-type:inline-size}
        .bubi-st-head{display:flex;align-items:flex-start;gap:6px}
        .bubi-st-text{flex:1;min-width:0}
        .bubi-st-name{display:block;font-size:17px;font-weight:700;line-height:1.25;overflow-wrap:break-word}
        .bubi-st-sub{display:flex;flex-wrap:wrap;column-gap:10px;margin-top:1px;color:var(--secondary-text-color,#727272)}
        .bubi-st .bubi-warn{color:var(--ht-late);font-weight:600}
        .bubi-st-e{display:inline-flex;align-items:center;gap:5px}
        .bubi-st-e::before{content:'';width:5px;height:11px;border-radius:2px;background:var(--ht-ac)}
        .bubi-st button{flex:none;height:34px;box-sizing:border-box;display:flex;align-items:center;gap:4px;padding:0 11px 0 7px;border:0;border-radius:8px;background:var(--secondary-background-color,#e5e5e5);color:var(--primary-text-color,#212121);font:inherit;font-size:14px;font-weight:500;cursor:pointer}
        .bubi-st button[aria-disabled]{opacity:.6;cursor:default}
        .bubi-st button:focus-visible{outline:2px solid var(--ht-ac);outline-offset:1px}
        .bubi-st .bubi-st-x{width:32px;padding:0;margin-right:-8px;justify-content:center;background:none;color:var(--secondary-text-color,#727272)}
        .bubi-st-has{display:flex;align-items:center;gap:4px;min-height:34px;color:var(--secondary-text-color,#727272)}
        .bubi-st-nums{display:flex;align-items:center;gap:12px;margin-top:9px}
        .bubi-st-num{flex:none;display:flex;align-items:baseline;gap:5px;white-space:nowrap;color:var(--secondary-text-color,#727272)}
        .bubi-st-num b{font-size:26px;line-height:1;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;color:var(--primary-text-color,#212121)}
        .bubi-st-off b:not(.bubi-st-name){color:inherit}
        .bubi-rack{flex:0 1 calc(var(--n)*12px);min-width:0;display:flex;gap:3px;color:var(--secondary-text-color,#727272)}
        .bubi-rack i{flex:1 1 0;max-width:9px;height:18px;box-sizing:border-box;border:1.5px solid currentColor;border-radius:2.5px}
        .bubi-rack .r-bike{color:var(--primary-text-color,#212121);background:currentColor}
        .bubi-st-off .r-bike{color:inherit}
        .bubi-rack .r-ebike{color:var(--ht-ac);background:currentColor}
        .bubi-rack .r-free{opacity:.75}
        .bubi-rack .r-none{border-style:dotted;opacity:.5}
        .bubi-rack.bar{flex:1 1 0;gap:0}
        .bubi-rack.bar i{flex-grow:var(--w);max-width:none;border-radius:0}
        .bubi-st-note{margin-top:8px}
        @container (max-width:330px){
          /* A narrow card keeps its height for the map: small type, and no
             marks for the docks, whose numbers stand there. */
          .bubi-st-head{flex-wrap:wrap}
          .bubi-st-text{display:contents}
          .bubi-st-name{flex:1 0 100%;font-size:15px}
          .bubi-st-sub{flex:1 1 0;min-width:0;margin-top:0;align-self:center}
          .bubi-st button[data-add]:not([aria-disabled]){width:34px;padding:0;justify-content:center}
          .bubi-st button[data-add]:not([aria-disabled]) span,.bubi-rack{display:none}
          .bubi-st-nums{margin-top:2px;gap:16px}
          .bubi-st-num b{font-size:20px}
        }
        .bubi-view .bubi-empty{background:#6f757b}
        .bubi-view .bubi-map .bubi-empty:not(.bubi-picked){width:20px;height:20px;margin:4px;font-size:10px}
        .bubi-view{container-type:inline-size}
        @container (max-width:360px){
          .bubi-top{padding:6px 12px;gap:9px}
          .bubi-total{font-size:26px}
          .bubi-top .bubi-title{font-size:13px}
          .bubi-top :is(.bubi-sum,.bubi-msg){font-size:12px}
          .bubi-near{padding:6px 12px 6px 9px;gap:9px}
          .bubi-near-text b{font-size:14px}
          .bubi-near small{font-size:12px}
        }
        .bubi-view .leaflet-top.leaflet-left{left:auto;right:0;top:0;bottom:auto}
        :host([fit-rows]) .bubi-view{min-height:180px}
      </style>
      <ha-card>
        ${this._config.panels ? `<div class="bubi-box bubi-view">${map}
          <div class="bubi-float bubi-top"><b class="bubi-total"></b><div>${top}</div></div>
          <button type="button" class="bubi-float bubi-near" hidden></button></div>` : `${top}
        ${map && `<div class="bubi-box">${map}</div>`}`}
        <div class="bubi-list"></div>
      </ha-card>`;
    const near = this.shadowRoot.querySelector('.bubi-near');
    if (near) near.addEventListener('click', () => this._focus(near.getAttribute('data-id')));
    const panel = this.shadowRoot.querySelector('.bubi-st');
    if (panel) {
      panel.addEventListener('click', (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (btn && btn.hasAttribute('data-add')) this._add(btn.getAttribute('data-add'));
        else if (btn) this._close();
      });
      panel.parentNode.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape' || !this._open) return;
        ev.stopPropagation();
        this._close();
      });
    }
    this.shadowRoot.querySelector('.bubi-list').addEventListener('click', (ev) => {
      const row = ev.target && ev.target.closest ? ev.target.closest('[data-id]') : null;
      if (row) this._focus(row.getAttribute('data-id'));
    });
    this._paintStatus();
  }

  _picked() {
    return this._config.stations;
  }

  _paintStatus() {
    const root = this.shadowRoot;
    if (!root || !root.querySelector('.bubi-title')) return;
    root.querySelector('.bubi-title').textContent = this._config.title || (this._hass ? this._t('title') : systemText(TEXT.en.title, this._config.system));
    let msg = this._status || (this._config.show_map && this._mapFailed ? this._t('mapFailed') : '');
    if (!msg && this._loaded && this._picked().length && !this._picked().some((id) => this._all.has(id))) {
      msg = this._t('noStations');
    }
    const said = root.querySelector('.bubi-msg');
    if (said.textContent !== msg) said.textContent = msg;
    const shown = this._picked().length ? this._picked().map((id) => this._all.get(id)).filter(Boolean) : [...this._stations.values()];
    const bikes = shown.reduce((n, st) => n + bikesOf(st), 0);
    const sum = shown.length && this._hass ? this._t('summary')(shown.length, bikes) : '';
    if (this._config.panels) this._paintPanels(shown, bikes, sum);
    else root.querySelector('.bubi-sum').textContent = sum;
    this._paintList();
  }

  /* Metres from home to a station; NaN without a home. */
  _fromHome(st) {
    const { latitude, longitude } = (this._hass && this._hass.config) || {};
    const home = [numeric(latitude), numeric(longitude)];
    return home.every(Number.isFinite) ? BkkLib.haversineMeters(home, [Number(st.lat), Number(st.lon)]) : NaN;
  }

  _distance(m) {
    if (m < 1000) return `${Math.round(m)} m`;
    const km = (m / 1000).toFixed(m < 10000 ? 1 : 0);
    return `${lang(this._hass) === 'hu' ? km.replace('.', ',') : km} km`;
  }

  /* A station that does not rent, or has not been heard of: why its numbers
     are not to be trusted. */
  _troubleText(st) {
    return st.renting === false ? this._t('closed') : (st.stale ? this._t('stale') : '');
  }

  /* "5 bikes, 2 e-bikes, 7 free docks". */
  _countsText(st) {
    return [`${count(st.bikes)} ${this._unit('bikes', st.bikes)}`, numeric(st.ebikes) > 0 ? `${count(st.ebikes)} ${this._unit('ebikes', st.ebikes)}` : '',
      this._troubleText(st) || `${count(st.docks)} ${this._unit('docks', st.docks)}`].filter(Boolean).join(', ');
  }

  /* The panels over the map: the bikes of the stations shown, and the
     station nearest home (the first picked one without a home). */
  _paintPanels(shown, bikes, sum) {
    const root = this.shadowRoot;
    const near = root.querySelector('.bubi-near');
    const picked = this._picked().map((id) => this._all.get(id)).filter(Boolean);
    const first = shown.reduce((a, st) => (a && !(this._fromHome(st) < this._fromHome(a)) ? a : st), null);
    const far = first ? this._fromHome(first) : NaN;
    const st = Number.isFinite(far) ? first : picked[0];
    root.querySelector('.bubi-total').textContent = shown.length ? bikes : '';
    root.querySelector('.bubi-sum').textContent = sum && Number.isFinite(far) && shown.length > 1
      ? this._t('nearSum')(shown.length) : sum;
    /* A station opened takes its place, and the sum of them all makes room
       for the map; a message stays. */
    near.hidden = !st || !!this._open;
    root.querySelector('.bubi-top').hidden = !!this._open && !root.querySelector('.bubi-msg').textContent;
    if (st) {
      const html = `${this._pinHtml(st, false)}<span class="bubi-near-text"><b>${esc(st.name || st.id)}</b>`
        + `<small>${esc(this._countsText(st))}</small></span>`
        + (Number.isFinite(far) ? `<small>${esc(this._distance(far))}</small>` : '');
      if (near.innerHTML !== html) near.innerHTML = html;
      near.setAttribute('data-id', String(st.id));
    } else {
      near.removeAttribute('data-id');
    }
    this._placeCredit();
  }

  /* The credit line stays in sight above the panel at the map's foot. */
  _placeCredit() {
    const box = this.shadowRoot.querySelector('.bubi-box');
    if (box) box.style.setProperty('--near', `${this._panelRoom().bottom}px`);
  }

  /* What the panels cover of the map, at its top and its foot. */
  _panelRoom() {
    const high = (name) => {
      const el = this.shadowRoot.querySelector(name);
      return el && !el.hidden ? el.offsetHeight + 12 : 0;
    };
    return { top: high('.bubi-top'), bottom: high('.bubi-st') || high('.bubi-near') };
  }

  _paintList() {
    const el = this.shadowRoot && this.shadowRoot.querySelector('.bubi-list');
    if (!el) return;
    if (!this._config.show_list || !this._picked().length || !this._hass) {
      el.innerHTML = '';
      return;
    }
    /* The rows are drawn again at every refresh: the focused one stays so. */
    const at = this._focused();
    const focusedId = at && el.contains(at) ? at.getAttribute('data-id') : null;
    /* A row opens its station on the map: no button without one. */
    const tag = this._config.show_map ? 'button' : 'div';
    /* The panel over the map has the nearest station already. */
    const near = this.shadowRoot.querySelector('.bubi-near');
    const above = near ? near.getAttribute('data-id') : null;
    el.innerHTML = this._picked().filter((id) => id !== above).map((id) => {
      const st = this._all.get(id);
      if (!st) return '';
      const nums = [`🚲 ${count(st.bikes)}`, st.ebikes != null ? `⚡ ${count(st.ebikes)}` : '', this._troubleText(st) ? esc(this._troubleText(st)) : `🅿️ ${count(st.docks)}`];
      return `<${tag}${this._config.show_map ? ' type="button"' : ''} class="bubi-row" data-id="${esc(id)}">${this._pinHtml(st, false)}`
        /* The counts go under the name where the card is narrow. */
        + `<span class="bubi-row-text"><span class="bubi-row-name">${esc(st.name || id)}</span>`
        + `<span class="bubi-row-num">${nums.filter(Boolean).map((n) => `<span>${n}</span>`).join(' · ')}</span></span></${tag}>`;
    }).join('');
    if (focusedId === null) return;
    const row = [...el.children].find((r) => r.getAttribute('data-id') === focusedId);
    if (row) row.focus({ preventScroll: true });
  }

  /* The element of the card that has the keyboard focus. */
  _focused() {
    return this.shadowRoot ? this.shadowRoot.activeElement : null;
  }

  async _start() {
    if (this._timer || !this._hass) return;
    this._timer = setInterval(() => this._refresh(), this._config.refresh * 1000);
    if (this._config.show_map) {
      try {
        this._ensureMap(await loadLeaflet());
        if (this._map && this._loaded) this._drawMarkers();
      } catch (_e) {
        /* No Leaflet (offline for a moment): the next refresh tries again. */
        this._mapFailed = true;
      }
    }
    this._refresh();
  }

  _ensureMap(L) {
    if (this._map || !this._config.show_map) return this._map;
    const el = this.shadowRoot.querySelector('.bubi-map');
    if (!el) return null;
    this._L = L;
    /* The ResizeObserver below follows the map's size. Leaflet's own listener
       on the window would keep a card taken off the page alive for good. */
    const observed = typeof ResizeObserver === 'function';
    this._map = createMap(L, el, { scrollWheelZoom: this._config.scroll_zoom, trackResize: !observed }, lang(this._hass))
      .setView(CENTER, 12);
    addMapTiles(L, this._map, this._hass);
    this._layer = L.layerGroup().addTo(this._map);
    if (this._mapFailed) {
      this._mapFailed = false;
      this._paintStatus();
    }
    this._map.on('zoomend moveend', () => this._drawMarkers());
    this._map.on('click', () => this._close());
    /* Laid out after the card is: Leaflet measured it at 0 × 0. */
    setTimeout(() => this._map && this._map.invalidateSize(), 0);
    if (observed) {
      /* One per map, gone with it (a settings change rebuilds the map). */
      if (this._resize) this._resize.disconnect();
      this._resize = new ResizeObserver(() => this._map && this._map.invalidateSize());
      this._resize.observe(el);
    }
    return this._map;
  }

  async _refresh() {
    const hass = this._hass;
    if (!hass || this._loading) return;
    const domain = hass.services && hass.services.hungarian_transport;
    if (domain && typeof domain === 'object' && !domain.bubi_stations) {
      this._status = this._t('noService');
      this._paintStatus();
      return;
    }
    this._loading = true;
    /* The system asked: an answer for it is dropped once the card shows
       another (the editor switched it meanwhile), and the new one asked. */
    const system = this._config.system;
    let stale = false;
    try {
      const res = await BkkLib.callServiceResponse(hass, 'hungarian_transport', 'bubi_stations', systemData(system));
      if (system !== this._config.system) {
        stale = true;
        return;
      }
      const payload = BkkLib.servicePayload(res);
      rememberSystems(payload);
      if (payload && payload.error) {
        this._status = this._t('unavailable');
      } else {
        this._status = '';
        this._loaded = true;
        this._configured = new Set((payload.configured || []).map(String));
        this._showStations(mappableStations(payload));
      }
    } catch (_e) {
      if (system !== this._config.system) stale = true;
      else this._status = this._t('unavailable');
    } finally {
      this._loading = false;
      if (stale) this._refresh();
    }
    if (stale) return;
    this._paintStatus();
    if (!this._config.show_map) return;
    if (!this._map) {
      try {
        this._ensureMap(await loadLeaflet());
      } catch (_e) {
        this._mapFailed = true;
        this._paintStatus();
        return;
      }
    }
    /* The first view is fitted to the map as it is now: in a cell of a set
       height the list just painted has taken room from it. */
    if (!this._fitted) this._map.invalidateSize();
    if (this._open && !this._all.has(this._open)) this._close();
    this._paintStation();
    this._drawMarkers();
  }

  /* Every station of the system, and the ones the card is set to show. */
  _showStations(rows) {
    this._all = new Map(rows.map((st) => [String(st.id), st]));
    let shown = rows;
    const picked = new Set(this._picked());
    if (picked.size && !this._config.show_others) shown = rows.filter((st) => picked.has(String(st.id)));
    else if (this._config.only_configured) shown = rows.filter((st) => this._configured.has(String(st.id)));
    this._stations = new Map(shown.map((st) => [String(st.id), st]));
    this._shownSystem = this._config.system;
  }

  _pinHtml(st, onMap = true) {
    const id = String(st.id);
    const mine = this._configured.has(id) ? ' bubi-mine' : '';
    const picked = onMap && this._config.show_others && this._picked().includes(id) ? ' bubi-picked' : '';
    const open = onMap && this._open === id ? ' bubi-open' : '';
    return `<div class="bubi-pin bubi-${stationLevel(st)}${mine}${picked}${open}">${count(st.bikes)}</div>`;
  }

  /* The station's panel: its name, how far it is, and between the bikes and
     the free docks the docks themselves. */
  _stationHtml(st) {
    const id = String(st.id);
    const far = this._fromHome(st);
    const trouble = this._troubleText(st);
    const sub = [trouble ? `<span class="bubi-warn">${esc(trouble)}</span>` : '',
      !trouble && Number.isFinite(far) ? `<span>${esc(this._t('home')(this._distance(far)))}</span>` : '',
      numeric(st.ebikes) > 0 ? `<span class="bubi-st-e">${count(st.ebikes)} ${esc(this._unit('ebikes', st.ebikes))}</span>` : ''].join('');
    let action = '';
    if (this._configured.has(id)) {
      action = `<span class="bubi-st-has">${DONE_SVG}${esc(this._t('hasSensor'))}</span>`;
    } else if (this._hass && this._hass.user && this._hass.user.is_admin) {
      action = this._busy.has(id)
        ? `<button type="button" data-add="${esc(id)}" aria-disabled="true">${ADD_SVG}${esc(this._t('adding'))}</button>`
        : `<button type="button" data-add="${esc(id)}" aria-label="${esc(this._t('add'))}" title="${esc(this._t('add'))}">${ADD_SVG}<span>${esc(this._t('sensor'))}</span></button>`;
    }
    const num = (key) => `<span class="bubi-st-num"><b>${count(st[key])}</b> ${esc(this._unit(key, st[key]))}</span>`;
    const rack = rackOf(st);
    const total = rack.reduce((n, [, part]) => n + part, 0);
    const bar = total > RACK_MAX;
    const marks = rack.map(([kind, n]) => (bar ? `<i class="r-${kind}" style="--w:${n}"></i>` : `<i class="r-${kind}"></i>`.repeat(n))).join('');
    const size = st.capacity != null ? `${this._t('capacity')}: ${count(st.capacity)}` : '';
    const note = this._note.get(id);
    return `<div class="bubi-st-head"><div class="bubi-st-text"><b class="bubi-st-name">${esc(st.name || id)}</b>`
      + `<div class="bubi-st-sub">${sub}</div></div>${action}`
      + `<button type="button" class="bubi-st-x" aria-label="${esc(this._t('close'))}" title="${esc(this._t('close'))}">${CLOSE_SVG}</button></div>`
      + `<div class="bubi-st-nums${total > 8 ? ' long' : ''}${trouble ? ' bubi-st-off' : ''}" style="--n:${total}">${num('bikes')}`
      + `${total ? `<span class="bubi-rack${bar ? ' bar' : ''}"${size ? ` role="img" aria-label="${esc(size)}" title="${esc(size)}"` : ' aria-hidden="true"'}>${marks}</span>` : ''}${num('docks')}</div>`
      + `${note ? `<div class="bubi-st-note bubi-warn" role="alert">${esc(note)}</div>` : ''}`;
  }

  async _add(id) {
    if (this._busy.has(id) || !this._hass) return;
    /* The station is the one of the system the map shows: none while the
       card waits for another system's stations. */
    const system = this._shownSystem;
    if (system === undefined || system !== this._config.system) return;
    this._busy.add(id);
    this._note.delete(id);
    this._paintStation();
    try {
      await BkkLib.callServiceResponse(
        this._hass, 'hungarian_transport', 'bubi_add_station', systemData(system, { station_id: id }),
      );
      if (system === this._config.system) this._configured.add(id);
    } catch (err) {
      this._note.set(id, `${this._t('failed')}: ${BkkLib.elviraErrText(err) || ''}`.replace(/: $/, ''));
    } finally {
      this._busy.delete(id);
    }
    this._paintStation();
    this._drawMarkers();
  }

  /* The panel with the open station as it is now, or none. Drawn again only
     when something changed; the Add button keeps the focus (so it is never
     `disabled`, _add() refuses a second press), and once it is gone the
     close button has it. */
  _paintStation() {
    const el = this.shadowRoot.querySelector('.bubi-st');
    if (!el) return;
    const st = this._open && this._all.get(this._open);
    const html = st ? this._stationHtml(st) : '';
    if (el.hidden === !st && this._drawn === html) return;
    this._drawn = html;
    const at = this._focused();
    const held = !!at && el.contains(at);
    const add = held && at.hasAttribute('data-add');
    el.innerHTML = html;
    el.hidden = !st;
    el.setAttribute('aria-label', st ? String(st.name || st.id) : '');
    if (held && st) ((add && el.querySelector('[data-add]')) || el.querySelector('.bubi-st-x')).focus({ preventScroll: true });
    this._placeCredit();
  }

  /* Opens a station (a list row, the nearest one's panel, or a pin). The map
     moves only when the pin would not be seen clear of the panels. */
  _focus(id) {
    const st = this._all.get(String(id));
    if (!st || !this._map || !this._L) return;
    const at = this._focused();
    this._open = String(st.id);
    this._paintStation();
    this._paintStatus();
    /* The nearest station's panel has gone with the focus on it. */
    if (at && at.classList.contains('bubi-near')) this.shadowRoot.querySelector('.bubi-st-x').focus({ preventScroll: true });
    const map = this._map;
    const ll = [Number(st.lat), Number(st.lon)];
    const zoom = Math.max(map.getZoom(), CLUSTER_UNTIL_ZOOM + 1);
    const room = this._panelRoom();
    const size = map.getSize();
    const p = map.latLngToContainerPoint(ll);
    const edge = 26;
    const seen = p.x >= edge && p.x <= size.x - edge && p.y >= room.top + edge && p.y <= size.y - room.bottom - edge;
    if (seen && zoom === map.getZoom()) {
      this._drawMarkers();
      return;
    }
    const middle = map.project(ll, zoom).add([0, (room.bottom - room.top) / 2]);
    map.setView(map.unproject(middle, zoom), zoom);
    this._drawMarkers();
  }

  /* Closes the station's panel. Left from the keyboard, the focus goes back
     to the station's pin, not to the page's top. */
  _close() {
    const id = this._open;
    if (!id) return;
    const at = this._focused();
    const panel = this.shadowRoot.querySelector('.bubi-st');
    const held = !!at && !!panel && panel.contains(at);
    this._open = null;
    this._paintStation();
    this._paintStatus();
    this._drawMarkers();
    const m = this._markers.get(`s:${id}`);
    if (held && m) m.getElement().focus({ preventScroll: true });
  }

  /* One marker of the map, by its key. One already there is changed in
     place: a marker drawn anew at every refresh and move lost the keyboard
     focus, and with it the way out of the map. */
  _putMarker(key, latlng, { icon, title, name = title, zIndexOffset = 0 }, open) {
    const L = this._L;
    let m = this._markers.get(key);
    if (!m) {
      m = L.marker(latlng, { icon, title, zIndexOffset, autoPanOnFocus: false });
      m.on('click', () => m.open());
      /* Leaflet makes a marker a button to focus, but its Enter opens only a
         popup bound to it. */
      m.on('keypress', (ev) => {
        if (ev.originalEvent.key !== 'Enter' && ev.originalEvent.key !== ' ') return;
        L.DomEvent.stop(ev.originalEvent);
        m.open();
      });
      this._markers.set(key, m);
      m.addTo(this._layer);
    } else {
      if (!m.getLatLng().equals(latlng)) m.setLatLng(latlng);
      if (m.options.icon.options.html !== icon.options.html || m.options.title !== title) {
        m.options.title = title;
        m.setIcon(icon);
      }
      if (m.options.zIndexOffset !== zIndexOffset) m.setZIndexOffset(zIndexOffset);
    }
    m.open = open;
    const el = m.getElement();
    if (el.getAttribute('aria-label') !== name) el.setAttribute('aria-label', name);
    /* The Tab key stops at the markers in view only. */
    el.tabIndex = this._map.getBounds().contains(latlng) ? 0 : -1;
  }

  _drawMarkers() {
    const L = this._L;
    const map = this._map;
    if (!L || !map || !this._layer) return;
    const rows = [...this._stations.values()];
    const size = map.getSize();
    /* A map not laid out (0 × 0) would fit at the closest zoom: fitted once
       it has a size, by the moveend of the ResizeObserver's invalidateSize. */
    if (!this._fitted && rows.length && size.x && size.y) {
      /* The picked stations when there are any, else all shown. */
      const own = this._picked().map((id) => this._all.get(id)).filter(Boolean);
      const pts = (own.length ? own : rows).map((st) => [Number(st.lat), Number(st.lon)]);
      this._fitted = true;
      const room = this._panelRoom();
      map.fitBounds(L.latLngBounds(pts), {
        paddingTopLeft: [24, 24 + room.top], paddingBottomRight: [24, 24 + room.bottom], maxZoom: 16,
      });
    }
    const focused = this._focused();
    const keys = new Set();
    const picked = new Set(this._picked());
    const groupable = this._config.cluster && map.getZoom() < CLUSTER_UNTIL_ZOOM;
    const apart = (st) => picked.has(String(st.id)) || this._open === String(st.id);
    /* Picked stations, and the open one, keep their own pins, never grouped. A group is of the
       zoom alone (project, not the layer point), so a pan keeps it. */
    const loose = groupable ? rows.filter((st) => !apart(st)) : [];
    const single = groupable ? rows.filter(apart) : rows;
    const groups = groupable
      ? clusterStations(loose, (st) => map.project([Number(st.lat), Number(st.lon)]), CLUSTER_PX)
      : [];
    for (const g of groups) {
      if (g.items.length === 1) {
        single.push(g.items[0]);
        continue;
      }
      const bikes = g.items.reduce((n, st) => n + bikesOf(st), 0);
      const size = Math.min(52, 30 + Math.round(Math.sqrt(g.items.length) * 3));
      const icon = L.divIcon({
        className: '',
        html: `<div class="bubi-group" style="width:${size}px;height:${size}px">${bikes}<small>${g.items.length}</small></div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
      const key = `g:${g.items.map((st) => st.id).join()}`;
      keys.add(key);
      this._putMarker(key, [g.lat, g.lon], { icon, title: this._t('cluster')(g.items.length, bikes) }, () => {
        /* One level closer at least: on a low map (120 px) the fit with its
           padding can be the zoom the map has already. */
        const bounds = L.latLngBounds(g.items.map((st) => [Number(st.lat), Number(st.lon)]));
        const fit = Math.max(map.getZoom() + 1, map.getBoundsZoom(bounds, false, [60, 60]));
        map.setView(bounds.getCenter(), Math.min(fit, CLUSTER_UNTIL_ZOOM + 1));
      });
    }
    for (const st of single) {
      const id = String(st.id);
      const big = st && this._config.show_others && picked.has(id);
      const px = big ? 32 : 28;
      const icon = L.divIcon({ className: '', html: this._pinHtml(st), iconSize: [px, px], iconAnchor: [px / 2, px / 2] });
      keys.add(`s:${id}`);
      this._putMarker(`s:${id}`, [Number(st.lat), Number(st.lon)], {
        icon, title: String(st.name || id), name: `${st.name || id}: ${this._countsText(st)}`, zIndexOffset: this._open === id ? 1000 : big ? 500 : 0,
      }, () => this._focus(id));
    }
    for (const [key, m] of this._markers) {
      if (keys.has(key)) continue;
      /* A group opened, or a station gone: the focus stays on the map. */
      if (focused && m.getElement() === focused) map.getContainer().focus({ preventScroll: true });
      this._markers.delete(key);
      m.remove();
    }
  }
}

export const BUBI_EDITOR_TAG = 'hungarian-transport-bubi-card-editor';

/* The card's visual editor: Home Assistant's own form, the stations from
   the bubi_stations action (searchable, several at once). */
export class BubiMapCardEditor extends HTMLElement {
  constructor() {
    super();
    this._config = {};
    this._hass = null;
    this._options = null;
    this._asked = false;
  }

  setConfig(config) {
    const system = normalizeBubiConfig(this._config).system;
    this._config = { ...(config || {}) };
    if (this._asked && normalizeBubiConfig(this._config).system !== system) this._reload();
    this._paint();
  }

  /* The stations to pick from are another system's: asked again, the
     form built anew once they are in. */
  _reload() {
    this._options = null;
    this._form = null;
    this._loadOptions();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._asked) {
      this._asked = true;
      this._loadOptions();
    }
    if (this._form) this._form.hass = hass;
  }

  _t(key) {
    return systemText(TEXT[lang(this._hass)][key], normalizeBubiConfig(this._config).system);
  }

  async _loadOptions() {
    const system = normalizeBubiConfig(this._config).system;
    try {
      const res = await BkkLib.callServiceResponse(this._hass, 'hungarian_transport', 'bubi_stations', systemData(system));
      if (normalizeBubiConfig(this._config).system !== system) return;
      const payload = BkkLib.servicePayload(res);
      this._systems = rememberSystems(payload);
      const rows = mappableStations(payload);
      this._options = rows
        .map((st) => ({ value: String(st.id), label: String(st.name || st.id) }))
        .sort((a, b) => a.label.localeCompare(b.label, 'hu'));
    } catch (_e) {
      /* The answer of a system picked before this one says nothing of it. */
      if (normalizeBubiConfig(this._config).system !== system) return;
      this._options = [];
    }
    this._paint();
  }

  _schema() {
    const { stations: picked, system: current, show_map: map } = normalizeBubiConfig(this._config);
    const known = new Set((this._options || []).map((o) => o.value));
    /* A picked station the feed no longer lists stays removable. */
    const options = [...(this._options || []), ...picked.filter((id) => !known.has(id)).map((id) => ({ value: id, label: id }))];
    /* Donkey Republic lists no Budapest station (December 2026): offered
       only to a card that already shows it. */
    const offered = (value) => !RETIRED_SYSTEMS.has(value) || value === current;
    const systems = Object.entries(BUBI_SYSTEMS).filter(([value]) => offered(value)).map(([value, label]) => ({ value, label }));
    for (const row of this._systems || []) if (offered(row.value) && !systems.some((o) => o.value === row.value)) systems.push(row);
    if (!systems.some((o) => o.value === current)) systems.push({ value: current, label: systemName(current) });
    const number = (min, max, step, unit) => ({ number: { min, max, step, mode: 'box', unit_of_measurement: unit } });
    /* Only what changes the card as it is set: the map's own options go with
       it, the list and the other stations need a picked one. */
    return [
      { name: 'system', selector: { select: { mode: 'dropdown', options: systems } } },
      { name: 'title', selector: { text: {} } },
      ...(map ? [{ name: 'design', selector: { select: { mode: 'dropdown', options: [
        { value: 'panels', label: this._t('edPanels') }, { value: 'classic', label: this._t('edClassic') },
      ] } } }] : []),
      { name: 'stations', selector: { select: { multiple: true, mode: 'dropdown', options, sort: false } } },
      {
        type: 'grid',
        name: '',
        schema: [
          'show_map', ...(picked.length ? ['show_list'] : []), ...(picked.length && map ? ['show_others'] : []),
          ...(map ? ['cluster', 'scroll_zoom'] : []),
        ].map((name) => ({ name, selector: { boolean: {} } })),
      },
      {
        type: 'grid',
        name: '',
        schema: [
          ...(map ? [{ name: 'height', selector: number(200, 1200, 10, 'px') }] : []),
          { name: 'refresh', selector: number(MIN_REFRESH_S, 3600, 5, 's') },
        ],
      },
    ];
  }

  _paint() {
    if (!this._hass) return;
    if (this._options === null) {
      this.textContent = this._t('edLoading');
      return;
    }
    if (!this._form) {
      this.textContent = '';
      this._form = document.createElement('ha-form');
      this._form.computeLabel = (s) => ({
        system: this._t('edSystem'),
        title: this._t('edTitle'),
        design: this._t('edDesign'),
        stations: this._t('edStations'),
        show_others: this._t('edOthers'),
        show_map: this._t('edMap'),
        show_list: this._t('edList'),
        cluster: this._t('edCluster'),
        scroll_zoom: this._t('edScroll'),
        height: this._t('edHeight'),
        refresh: this._t('edRefresh'),
      })[s.name] || s.name;
      this._form.addEventListener('value-changed', (ev) => {
        const value = { ...this._config, ...(ev.detail && ev.detail.value) };
        for (const key of Object.keys(value)) {
          if (value[key] === '' || value[key] == null) delete value[key];
        }
        if (Array.isArray(value.stations) && !value.stations.length) delete value.stations;
        if (value.system === 'molbubi') delete value.system;
        if (value.design !== 'panels') delete value.design;
        if ((value.system || 'molbubi') !== (this._config.system || 'molbubi')) {
          // Another system's station ids mean nothing here.
          delete value.stations;
        }
        const switched = (value.system || 'molbubi') !== (this._config.system || 'molbubi');
        this._config = value;
        this.dispatchEvent(new CustomEvent('config-changed', { detail: { config: value }, bubbles: true, composed: true }));
        if (switched) this._reload();
      });
      this.appendChild(this._form);
    }
    const cfg = normalizeBubiConfig(this._config);
    this._form.hass = this._hass;
    this._form.schema = this._schema();
    this._form.data = {
      system: cfg.system,
      title: this._config.title || '',
      design: this._config.design === 'panels' ? 'panels' : 'classic',
      stations: cfg.stations,
      show_others: cfg.show_others,
      show_map: cfg.show_map,
      show_list: cfg.show_list,
      cluster: cfg.cluster,
      scroll_zoom: cfg.scroll_zoom,
      /* As configured, half-typed or none: the form fires on every
         keystroke, and the card's own value put back would replace the
         number being typed. */
      height: this._config.height,
      refresh: this._config.refresh,
    };
  }
}
