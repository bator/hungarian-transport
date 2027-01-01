/* The small map on top of a `design: ticket` board: the next ride between
   its two stops, and the vehicle once it is near. It only looks: a tap opens
   the card's own map window. */
import { BkkLib } from './lib/core.js';
import { generation } from './lib/generation.js';
import { addMapTiles } from './lib/map-tiles.js';
import { vehicleInView } from './ticket.js';

/* A ride whose map failed to load is tried again this much later. */
const RETRY_MS = 60 * 1000;
/* One drawn on an approximate line (the route sources did not answer) asks
   for the real one this often: some rides have none. */
const BETTER_MS = 5 * 60 * 1000;
const STILL = {
  scrollWheelZoom: false, dragging: false, touchZoom: false, doubleClickZoom: false, boxZoom: false,
  keyboard: false, zoomSnap: 0.5, zoomControl: false, zoomAnimation: false, attributionControl: true,
};

/* `card`: the departure card, which loads the geometry and draws the pins. */
export class TicketMap {
  constructor(card, el) {
    this.card = card;
    this.el = el;
    this.loads = generation();
    this.map = null;
    this.drop();
  }

  /* No map, and no box for one. */
  drop() {
    this.loads.bump();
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
    this.loadedAt = 0;
    this.tone = '';
    this.el.hidden = true;
  }

  /* The ride to show; the one on the map already only moves its vehicle. */
  show(row) {
    if (!row || !(row.tripId || BkkLib.mapGpsLatLon(row.lat, row.lon) || BkkLib.validMapShape(row.shape).length > 1)) {
      this.drop();
      return;
    }
    const same = this.ref && this.card._findMapRow(this.ref, [row]) === row;
    if (same && !(this.failedAt && Date.now() - this.failedAt >= RETRY_MS)) {
      this.row = row;
      this.ref = this.card._mapRefOf(row);
      if (this.ride && this.ride.approx && Date.now() - this.loadedAt >= BETTER_MS) this.load(row, true);
      /* A name learned later brings its line's colour. */
      else if (this.ride && this.card._rowTone(row) !== this.tone) this.draw(this.L, this.ride);
      else this.place();
      return;
    }
    this.load(row);
  }

  /* again: the same ride, whose map stands until a better one is in. */
  async load(row, again) {
    const card = this.card;
    /* The old ride's map stays until this one is in. */
    const seq = this.loads.bump();
    this.row = row;
    this.ref = card._mapRefOf(row);
    this.failedAt = 0;
    this.loadedAt = Date.now();
    if (!again) this.ride = null;
    this.el.hidden = false;
    try {
      const [L, geo] = await Promise.all([card._ensureLeaflet(), card._loadRowMapShape(row)]);
      const timed = await card._rowTimedStops(row).catch(() => []);
      if (this.loads.stale(seq)) return;
      const ride = this.rideOf(row, geo || {}, timed);
      if (again && (!ride || ride.approx)) { this.place(); return; }
      if (!ride) throw new Error('no geometry');
      this.draw(L, ride);
    } catch (_e) {
      if (this.loads.stale(seq)) return;
      if (again) { this.place(); return; }
      this.drop();
      this.row = row;
      this.ref = card._mapRefOf(row);
      this.failedAt = Date.now();
    }
  }

  rideOf(row, geo, timed) {
    const cfg = this.card._config || {};
    const shape = BkkLib.validMapShape(geo.shape);
    const board = geo.board || BkkLib.mapGpsLatLon(cfg.stopLat, cfg.stopLon)
      || BkkLib.knownStopCoords({ id: cfg.stopId, name: cfg.stopName });
    let alight = geo.alight || null;
    if (alight && board && BkkLib.haversineMeters(board, alight) < 30) alight = null;
    const part = board && alight ? BkkLib.clipShapeToBoardDest(shape, board, alight) : shape;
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
    if (ride.shape.length > 1) line(ride.shape, { color, weight: 3, opacity: 0.4 });
    if (ride.part.length > 1) {
      line(ride.part, { color: '#fff', weight: 9, opacity: 1, dashArray: null });
      line(ride.part, { color, weight: 5, opacity: 1 });
    }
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

  /* Where the vehicle is: its own report, else the timetable's estimate. */
  position() {
    const { row, ride } = this;
    const gps = BkkLib.mapGpsLatLon(row.lat, row.lon);
    if (gps) return { pt: gps, live: true };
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
      if (this.marker) bounds.extend(this.marker.getLatLng());
      map.fitBounds(bounds, { padding: [Math.min(40, size.x / 8), 24], maxZoom: 16, animate: false });
    } catch (_e) { /* the map is gone */ }
  }
}
