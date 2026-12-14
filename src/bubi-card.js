/* MOL Bubi map card: every MOL Bubi station on a map, coloured by the bikes
   there, from the integration's bubi_stations action (the station sensors'
   own client and cache). A station's popup shows its bikes, e-bikes and
   free docks, and an admin can add a sensor for it from there
   (bubi_add_station). */
import { ASSET_BASE } from './config.js';
import { BkkLib } from './lib/core.js';
import { addMapTiles } from './lib/map-tiles.js';

export const BUBI_CARD_TAG = 'hungarian-transport-bubi-card';
/* How often the stations are asked again; the integration caches the
   feed's status for 45 s, so less is no fresher. */
export const BUBI_REFRESH_S = 60;
const MIN_REFRESH_S = 30;
/* Budapest's centre: the map before the first answer. */
const CENTER = [47.4979, 19.054];
const LOW_BIKES = 3;

const TEXT = {
  en: {
    title: 'MOL Bubi stations',
    bikes: 'bikes',
    ebikes: 'e-bikes',
    docks: 'free docks',
    capacity: 'capacity',
    closed: 'Not renting now',
    stale: 'No recent report',
    hasSensor: 'Has a sensor',
    add: 'Add sensor',
    adding: 'Adding…',
    added: 'Sensor added',
    failed: 'Could not add it',
    unavailable: 'MOL Bubi’s feed cannot be read now.',
    noService: 'Update Hungarian transport: this version has no MOL Bubi stations action.',
    summary: (n, b) => `${n} stations, ${b} bikes`,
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
    adding: 'Hozzáadás…',
    added: 'Szenzor hozzáadva',
    failed: 'Nem sikerült hozzáadni',
    unavailable: 'A MOL Bubi adatfolyama most nem olvasható.',
    noService: 'Frissítsd a Hungarian transportot: ebben a verzióban nincs MOL Bubi állomás művelet.',
    summary: (n, b) => `${n} állomás, ${b} bringa`,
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

/* The marker's look: how many bikes, and whether the station works. */
export function stationLevel(st) {
  if (!st || st.renting === false || st.stale) return 'off';
  const bikes = Number(st.bikes);
  if (!Number.isFinite(bikes)) return 'off';
  if (bikes <= 0) return 'empty';
  return bikes < LOW_BIKES ? 'low' : 'ok';
}

/* The stations of a bubi_stations answer that can go on the map. */
export function mappableStations(payload) {
  const rows = payload && Array.isArray(payload.stations) ? payload.stations : [];
  return rows.filter((st) => st && st.id != null
    && Number.isFinite(Number(st.lat)) && Number.isFinite(Number(st.lon))
    && Math.abs(Number(st.lat)) <= 90 && Math.abs(Number(st.lon)) <= 180);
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
  leafletPromise.catch(() => { leafletPromise = null; });
  return leafletPromise;
}

export class BubiMapCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = {};
    this._hass = null;
    this._map = null;
    this._markers = new Map();
    this._stations = new Map();
    this._configured = new Set();
    this._timer = null;
    this._fitted = false;
    this._loading = false;
    this._status = '';
    this._busy = new Set();
    this._note = new Map();
  }

  static getStubConfig() {
    return {};
  }

  setConfig(config) {
    const cfg = config && typeof config === 'object' ? config : {};
    const height = Number(cfg.height);
    const refresh = Number(cfg.refresh);
    this._config = {
      title: typeof cfg.title === 'string' ? cfg.title : null,
      height: Number.isFinite(height) && height >= 200 && height <= 1200 ? Math.round(height) : 420,
      refresh: Number.isFinite(refresh) && refresh >= MIN_REFRESH_S ? Math.round(refresh) : BUBI_REFRESH_S,
      only_configured: cfg.only_configured === true,
    };
    this._render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) {
      this._render();
      this._start();
    }
  }

  getCardSize() {
    return Math.ceil(this._config.height / 50) + 1;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: Math.ceil(this._config.height / 56) + 1, min_rows: 4 };
  }

  connectedCallback() {
    if (this._hass) this._start();
  }

  disconnectedCallback() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  _t(key) {
    return TEXT[lang(this._hass)][key];
  }

  _render() {
    if (!this.shadowRoot) return;
    if (this.shadowRoot.querySelector('.bubi-map')) {
      this.shadowRoot.querySelector('.bubi-map').style.height = `${this._config.height}px`;
      this._paintStatus();
      return;
    }
    const css = new URL('leaflet/leaflet.css', ASSET_BASE).href;
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="${esc(css)}">
      <style>
        ha-card{overflow:hidden}
        .bubi-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:12px 16px 8px}
        .bubi-title{font-size:1.15em;font-weight:600}
        .bubi-sum{color:var(--secondary-text-color);font-size:.9em}
        .bubi-msg{padding:0 16px 8px;color:var(--error-color,#c62828);font-size:.9em}
        .bubi-msg:empty{display:none}
        .bubi-map{width:100%;height:${this._config.height}px}
        .bubi-pin{width:28px;height:28px;border-radius:50%;border:2px solid #fff;box-sizing:border-box;display:flex;align-items:center;justify-content:center;font:700 12px/1 sans-serif;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,.45)}
        .bubi-ok{background:#2e7d32}.bubi-low{background:#ef8f00}.bubi-empty{background:#c62828}.bubi-off{background:#757575}
        .bubi-mine{border-color:#1565c0;border-width:3px}
        .bubi-pop{font:13px/1.45 var(--paper-font-body1_-_font-family,sans-serif);min-width:170px}
        .bubi-pop b{font-size:14px}
        .bubi-pop .bubi-warn{color:#c62828}
        .bubi-pop button{margin-top:6px;padding:4px 10px;border-radius:6px;border:0;background:var(--primary-color,#03a9f4);color:var(--text-primary-color,#fff);cursor:pointer;font:inherit}
        .bubi-pop button[disabled]{opacity:.6;cursor:default}
      </style>
      <ha-card>
        <div class="bubi-head"><span class="bubi-title"></span><span class="bubi-sum"></span></div>
        <div class="bubi-msg"></div>
        <div class="bubi-map"></div>
      </ha-card>`;
    this._paintStatus();
  }

  _paintStatus() {
    const root = this.shadowRoot;
    if (!root || !root.querySelector('.bubi-title')) return;
    root.querySelector('.bubi-title').textContent = this._config.title || (this._hass ? this._t('title') : TEXT.en.title);
    root.querySelector('.bubi-msg').textContent = this._status;
    const shown = [...this._stations.values()];
    const bikes = shown.reduce((n, st) => n + (Number.isFinite(Number(st.bikes)) ? Number(st.bikes) : 0), 0);
    root.querySelector('.bubi-sum').textContent = shown.length && this._hass ? this._t('summary')(shown.length, bikes) : '';
  }

  async _start() {
    if (this._timer || !this._hass) return;
    this._timer = setInterval(() => this._refresh(), this._config.refresh * 1000);
    try {
      const L = await loadLeaflet();
      this._ensureMap(L);
    } catch (_e) {
      /* No Leaflet (offline for a moment): the next refresh tries again. */
    }
    this._refresh();
  }

  _ensureMap(L) {
    if (this._map) return this._map;
    const el = this.shadowRoot.querySelector('.bubi-map');
    if (!el) return null;
    this._L = L;
    this._map = L.map(el, { scrollWheelZoom: false }).setView(CENTER, 12);
    addMapTiles(L, this._map, this._hass);
    /* Laid out after the card is: Leaflet measured it at 0 × 0. */
    setTimeout(() => this._map && this._map.invalidateSize(), 0);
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
    try {
      const res = await BkkLib.callServiceResponse(hass, 'hungarian_transport', 'bubi_stations', {});
      const payload = BkkLib.servicePayload(res);
      if (payload && payload.error) {
        this._status = this._t('unavailable');
      } else {
        this._status = '';
        this._configured = new Set((payload.configured || []).map(String));
        let rows = mappableStations(payload);
        if (this._config.only_configured) rows = rows.filter((st) => this._configured.has(String(st.id)));
        this._stations = new Map(rows.map((st) => [String(st.id), st]));
      }
    } catch (_e) {
      this._status = this._t('unavailable');
    } finally {
      this._loading = false;
    }
    this._paintStatus();
    if (!this._map) {
      try {
        this._ensureMap(await loadLeaflet());
      } catch (_e) {
        return;
      }
    }
    this._drawMarkers();
  }

  _pinHtml(st) {
    const mine = this._configured.has(String(st.id)) ? ' bubi-mine' : '';
    const bikes = Number.isFinite(Number(st.bikes)) ? String(st.bikes) : '–';
    return `<div class="bubi-pin bubi-${stationLevel(st)}${mine}">${esc(bikes)}</div>`;
  }

  _popupHtml(st) {
    const id = String(st.id);
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : '–');
    const lines = [`<b>${esc(st.name || id)}</b>`];
    lines.push(`🚲 ${num(st.bikes)} ${esc(this._t('bikes'))}${st.ebikes != null ? ` · ⚡ ${num(st.ebikes)} ${esc(this._t('ebikes'))}` : ''}`);
    lines.push(`🅿️ ${num(st.docks)} ${esc(this._t('docks'))}${st.capacity != null ? ` · ${esc(this._t('capacity'))} ${num(st.capacity)}` : ''}`);
    if (st.renting === false) lines.push(`<span class="bubi-warn">${esc(this._t('closed'))}</span>`);
    if (st.stale) lines.push(`<span class="bubi-warn">${esc(this._t('stale'))}</span>`);
    const note = this._note.get(id);
    if (this._configured.has(id)) {
      lines.push(`✔ ${esc(this._t('hasSensor'))}`);
    } else if (this._hass && this._hass.user && this._hass.user.is_admin) {
      const busy = this._busy.has(id);
      lines.push(`<button data-add="${esc(id)}"${busy ? ' disabled' : ''}>${esc(this._t(busy ? 'adding' : 'add'))}</button>`);
    }
    if (note) lines.push(`<span class="bubi-warn">${esc(note)}</span>`);
    return `<div class="bubi-pop">${lines.join('<br>')}</div>`;
  }

  _bindPopup(marker, id) {
    marker.on('popupopen', (ev) => {
      const el = ev.popup && ev.popup.getElement && ev.popup.getElement();
      const btn = el && el.querySelector('button[data-add]');
      if (btn) btn.addEventListener('click', () => this._add(id, marker));
    });
  }

  async _add(id, marker) {
    if (this._busy.has(id) || !this._hass) return;
    this._busy.add(id);
    this._note.delete(id);
    marker.setPopupContent(this._popupHtml(this._stations.get(id)));
    try {
      await BkkLib.callServiceResponse(this._hass, 'hungarian_transport', 'bubi_add_station', { station_id: id });
      this._configured.add(id);
    } catch (err) {
      this._note.set(id, `${this._t('failed')}: ${BkkLib.elviraErrText(err) || ''}`.replace(/: $/, ''));
    } finally {
      this._busy.delete(id);
    }
    const st = this._stations.get(id);
    if (st) {
      marker.setIcon(this._icon(st));
      marker.setPopupContent(this._popupHtml(st));
      if (marker.isPopupOpen && marker.isPopupOpen()) {
        const el = marker.getPopup().getElement();
        const btn = el && el.querySelector('button[data-add]');
        if (btn) btn.addEventListener('click', () => this._add(id, marker));
      }
    }
  }

  _icon(st) {
    return this._L.divIcon({ className: '', html: this._pinHtml(st), iconSize: [28, 28], iconAnchor: [14, 14], popupAnchor: [0, -14] });
  }

  _drawMarkers() {
    const L = this._L;
    const map = this._map;
    if (!L || !map) return;
    for (const [id, marker] of this._markers) {
      if (!this._stations.has(id)) {
        map.removeLayer(marker);
        this._markers.delete(id);
      }
    }
    for (const [id, st] of this._stations) {
      const ll = [Number(st.lat), Number(st.lon)];
      let marker = this._markers.get(id);
      if (!marker) {
        marker = L.marker(ll, { icon: this._icon(st), title: String(st.name || id) });
        marker.bindPopup(this._popupHtml(st));
        this._bindPopup(marker, id);
        marker.addTo(map);
        this._markers.set(id, marker);
      } else {
        marker.setLatLng(ll);
        marker.setIcon(this._icon(st));
        if (!(marker.isPopupOpen && marker.isPopupOpen())) marker.setPopupContent(this._popupHtml(st));
      }
    }
    if (!this._fitted && this._stations.size) {
      const pts = [...this._stations.values()].map((st) => [Number(st.lat), Number(st.lon)]);
      map.fitBounds(L.latLngBounds(pts), { padding: [20, 20], maxZoom: 16 });
      this._fitted = true;
    }
  }
}
