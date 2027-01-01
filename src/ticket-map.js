/* The small map on top of a `design: ticket` board: the next ride between
   its two stops, and the vehicle once it is near. It only looks: a tap opens
   the card's own map window. */
import { contrastRatio } from './lib/contrast.js';
import { BkkLib } from './lib/core.js';
import { generation } from './lib/generation.js';
import { addMapTiles } from './lib/map-tiles.js';
import { vehicleInView } from './ticket.js';

/* A ride whose map failed to load is tried again after the first of these,
   then the next: some rides have no route at all. */
const RETRY_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
/* One drawn on an approximate line, or without its stops' times (the sources
   did not answer), asks for the real ones this often. */
const BETTER_MS = 5 * 60 * 1000;
/* The last ride's route goes when the new one's takes longer than this. */
const SLOW_MS = 10 * 1000;
const STILL = {
  scrollWheelZoom: false, dragging: false, touchZoom: false, doubleClickZoom: false, boxZoom: false,
  keyboard: false, zoomSnap: 0.5, zoomControl: false, zoomAnimation: false, attributionControl: true,
};

/* The rest of the line, before the boarding stop and after the alighting
   one: pale, on white of its own. A translucent line alone was lost on a
   road of its own colour (Volán's amber on the trunk roads, a town bus's
   blue on the motorways). */
const REST_CASE = { color: '#fff', weight: 7, opacity: 0.9, dashArray: null };
const REST = { weight: 4, opacity: 0.65 };
const RIDE_CASE = { color: '#fff', weight: 9, opacity: 1, dashArray: null };
const RIDE = { weight: 5, opacity: 1 };
/* A light colour (the trams' yellow, Volán's amber) is lost on that white:
   it gets a thin dark edge between the two. */
const EDGE = { color: '#1a1a1a', dashArray: null };
const REST_EDGE = { ...EDGE, weight: 5.5, opacity: 0.35 };
const RIDE_EDGE = { ...EDGE, weight: 7, opacity: 0.55 };
const LIGHT = 3;
/* The map has room for this much of it at each end, of the ride's length. */
const REST_ROOM = 0.08;

/* The part of a route the rider rides: the whole of it without both stops.
   via: the trip's stops between them, where known. */
export const ridePart = (shape, board, alight, via) => (
  board && alight ? BkkLib.clipShapeToBoardDest(shape, board, alight, via) : shape);

/* A route as its lines in drawing order, [points, style] each: the rest of
   it, where it goes on past the ride, and the ride over that. */
export function routeLines(shape, part, color) {
  const at = (pts, i) => String(pts[i < 0 ? pts.length + i : i]);
  const goesOn = shape.length > 1
    && (shape.length !== part.length || at(shape, 0) !== at(part, 0) || at(shape, -1) !== at(part, -1));
  const hex = BkkLib.normMapHex(color);
  const light = !!hex && contrastRatio(hex, '#ffffff') < LIGHT;
  const line = (pts, under, edge, style) => [[pts, under], ...(light ? [[pts, edge]] : []), [pts, { color, ...style }]];
  return [
    ...(goesOn ? line(shape, REST_CASE, REST_EDGE, REST) : []),
    ...(part.length > 1 ? line(part, RIDE_CASE, RIDE_EDGE, RIDE) : []),
  ];
}

/* `card`: the departure card, which loads the geometry and draws the pins. */
export class TicketMap {
  constructor(card, el) {
    this.card = card;
    this.el = el;
    this.loads = generation();
    this.map = null;
    this.slow = null;
    /* The box stays shut while nothing but failures came: opened for each
       try it would move the whole dashboard. */
    this.shut = false;
    this.drop();
  }

  /* No map, and no box for one. */
  drop() {
    this.loads.bump();
    clearTimeout(this.slow);
    if (this.resize) this.resize.disconnect();
    this.resize = null;
    const map = this.map;
    this.map = null;
    if (map) {
      try { map.remove(); } catch (_e) { /* ignore */ }
    }
    this.row = null;
    this.ref = null;
    this.ride = null;
    this.marker = null;
    this.layer = null;
    this.failedAt = 0;
    this.tries = 0;
    this.loadedAt = 0;
    this.tone = '';
    this.el.hidden = true;
  }

  /* The ride to show. The one on the map already moves its vehicle and takes
     a new colour; it is loaded again only after a failure (RETRY_MS) or for
     what was missing (BETTER_MS). The board goes on without a map that
     throws. */
  show(row) {
    try {
      this.sync(row);
    } catch (err) {
      this.fail(row, err);
    }
  }

  sync(row) {
    if (!row || !(row.tripId || BkkLib.mapGpsLatLon(row.lat, row.lon) || BkkLib.validMapShape(row.shape).length > 1)) {
      this.drop();
      return;
    }
    const same = this.ref && this.card._findMapRow(this.ref, [row]) === row;
    if (!same) { this.tries = 0; this.load(row); return; }
    this.row = row;
    this.ref = this.card._mapRefOf(row);
    if (this.failedAt) {
      const wait = RETRY_MS[Math.min(this.tries, RETRY_MS.length) - 1];
      if (Date.now() - this.failedAt >= wait) this.load(row);
      return;
    }
    if (!this.ride) return;
    if ((this.ride.approx || this.ride.untimed) && Date.now() - this.loadedAt >= BETTER_MS) this.load(row, true);
    /* A name learned later brings its line's colour. */
    else if (this.card._rowTone(row) !== this.tone) this.draw(this.L, this.ride);
    else this.place();
  }

  /* No map for this ride, for now. */
  fail(row, err) {
    const tries = this.tries + 1;
    this.drop();
    this.shut = true;
    this.row = row;
    this.ref = this.card._mapRefOf(row);
    this.tries = tries;
    this.failedAt = Date.now();
    if (err && tries === 1) console.warn('Hungarian transport: the ticket map failed', err);
  }

  /* again: the same ride, whose map stands until a better one is in. */
  async load(row, again) {
    const card = this.card;
    const seq = this.loads.bump();
    this.row = row;
    this.ref = card._mapRefOf(row);
    this.failedAt = 0;
    this.loadedAt = Date.now();
    if (!again) {
      /* The last ride's route stays for the moment this one takes to load,
         but not its vehicle. */
      this.ride = null;
      if (this.marker) this.marker.remove();
      this.marker = null;
      clearTimeout(this.slow);
      this.slow = setTimeout(() => {
        if (!this.loads.stale(seq) && this.layer) this.layer.clearLayers();
      }, SLOW_MS);
    }
    if (!this.shut) this.el.hidden = false;
    try {
      const [L, geo] = await Promise.all([card._ensureLeaflet(), card._loadRowMapShape(row)]);
      const timed = await card._rowTimedStops(row).catch(() => null);
      if (this.loads.stale(seq)) return;
      clearTimeout(this.slow);
      const ride = this.rideOf(row, geo || {}, timed || []);
      if (ride) ride.untimed = !timed;
      if (again) this.improve(L, ride);
      else if (ride) this.draw(L, ride);
      else this.fail(row);
    } catch (err) {
      if (this.loads.stale(seq)) return;
      clearTimeout(this.slow);
      /* The map on screen stays; the next turn is BETTER_MS away. */
      if (!again) this.fail(row, err);
    }
  }

  /* What a second load brought for the ride on the map: a real line for an
     approximate one, the stops' times for none. What it did not bring stays. */
  improve(L, ride) {
    const old = this.ride;
    if (!ride || !old) return;
    const times = ({ timed, dep, untimed }) => ({ timed, dep, untimed });
    if (ride.untimed && !old.untimed) Object.assign(ride, times(old));
    if (!ride.approx) { this.draw(L, ride); return; }
    Object.assign(old, times(ride));
    this.place();
  }

  rideOf(row, geo, timed) {
    const cfg = this.card._config || {};
    const shape = BkkLib.validMapShape(geo.shape);
    const board = geo.board || BkkLib.mapGpsLatLon(cfg.stopLat, cfg.stopLon)
      || BkkLib.knownStopCoords({ id: cfg.stopId, name: cfg.stopName });
    let alight = geo.alight || null;
    if (alight && board && BkkLib.haversineMeters(board, alight) < 30) alight = null;
    const part = ridePart(shape, board, alight, geo.via);
    const view = part.length > 1 ? part : [board, alight].filter(Boolean);
    if (view.length < 2) return null;
    return {
      shape, part, view, board, alight,
      approx: !!geo.approx,
      boardName: String(geo.boardName || cfg.stopName || ''),
      alightName: String(geo.alightName || cfg.destName || ''),
      length: view.reduce((m, pt, i) => (i ? m + BkkLib.haversineMeters(view[i - 1], pt) : 0), 0),
      timed: timed.length > 1 ? timed : this.card._rideTimes(row, board, alight),
      dep: Number(row.depTs) || 0,
    };
  }

  draw(L, ride) {
    const card = this.card;
    const row = this.row;
    this.shut = false;
    this.el.hidden = false;
    if (!this.map) {
      this.map = L.map(this.el, STILL).setView(ride.view[0], 13);
      addMapTiles(L, this.map, card._hass);
      this.map.on('click', () => { if (this.row) card._openVehicleMap(this.row); });
      if (typeof ResizeObserver === 'function') {
        this.resize = new ResizeObserver(() => this.fit());
        this.resize.observe(this.el);
      }
    }
    if (this.layer) this.layer.remove();
    this.layer = L.layerGroup().addTo(this.map);
    this.L = L;
    this.ride = ride;
    this.marker = null;
    const color = card._rowTone(row);
    this.tone = color;
    const line = (pts, style) => L.polyline(pts, Object.assign({
      lineJoin: 'round', lineCap: 'round', interactive: false,
    }, ride.approx ? { dashArray: '8 8' } : {}, style)).addTo(this.layer);
    routeLines(ride.shape, ride.part, color).forEach(([pts, style]) => line(pts, style));
    const pins = [
      ride.board && { kind: 'board', pt: ride.board, name: ride.boardName, color },
      ride.alight && { kind: 'alight', pt: ride.alight, name: ride.alightName, color },
    ].filter(Boolean);
    card._pinSides(pins, ride.view).forEach((pin) => {
      L.marker(pin.pt, {
        icon: card._stopPinIcon(L, pin, card._lang(), true), interactive: false, keyboard: false, zIndexOffset: 500,
      }).addTo(this.layer);
    });
    this.place();
    this.fit();
  }

  /* Where the vehicle is: its own report while that is of now, else the
     timetable's estimate. */
  position() {
    const { row, ride } = this;
    const gps = BkkLib.mapGpsLatLon(row.lat, row.lon);
    if (gps && this.card._gpsIsLive()) return { pt: gps, live: true };
    /* A delay that changed since the ride was loaded moves every stop. */
    const shift = ride.dep && Number(row.depTs) ? Number(row.depTs) - ride.dep : 0;
    const est = ride.timed.length > 1
      ? BkkLib.estimateShapePosition(ride.shape, ride.timed, Date.now() / 1000 - shift) : null;
    return est ? { pt: est.pt, live: false } : null;
  }

  place() {
    const { L, map, ride, row } = this;
    if (!map || !ride || !row) return;
    const at = this.position();
    const near = at && ride.board && vehicleInView(BkkLib.haversineMeters(at.pt, ride.board), ride.length);
    if (!near) {
      if (this.marker) this.marker.remove();
      this.marker = null;
      return;
    }
    const icon = L.divIcon({
      className: '', html: this.card._dotIcon(row, at.live, this.card._lang()), iconSize: [32, 32], iconAnchor: [16, 16],
    });
    if (this.marker) {
      this.marker.setLatLng(at.pt);
      this.marker.setIcon(icon);
    } else {
      this.marker = L.marker(at.pt, { icon, interactive: false, keyboard: false, zIndexOffset: 600 }).addTo(this.layer);
    }
    if (!map.getBounds().contains(at.pt)) this.fit();
  }

  fit() {
    const { L, map, ride } = this;
    if (!map || !ride) return;
    try {
      map.invalidateSize({ animate: false });
      const size = map.getSize();
      if (!size.x || !size.y) return;
      const bounds = L.latLngBounds(ride.view);
      const ends = [ride.board, ride.alight].filter(Boolean);
      ride.shape.forEach((pt) => {
        if (ends.some((end) => BkkLib.haversineMeters(end, pt) <= ride.length * REST_ROOM)) bounds.extend(pt);
      });
      if (this.marker) bounds.extend(this.marker.getLatLng());
      map.fitBounds(bounds, { padding: [Math.min(40, size.x / 8), 24], maxZoom: 16, animate: false });
    } catch (_e) { /* the map is gone */ }
  }
}
