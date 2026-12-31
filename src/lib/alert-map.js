import { BkkLib, register } from './core.js';
import './alerts.js';
import './geo.js';

/* Where a service change is, for the map a tap on it opens: the stops it
   hits, and the lines there. FUTÁR names both on the alert (alerts.js,
   alert.map); their places come with the line's route-details, the same
   answer the boards ask for (departures.js loadRoutePattern), which holds
   every variant's stops and path. No DOM and no Leaflet: hop-card.js draws
   it. sources stand in for FUTÁR in a test. */

/* A line's details are good for this long: the map is opened again, or for
   another change of the same line. */
const DETAILS_TTL_MS = 60 * 60 * 1000;

/* Lines drawn at most, each a request of its own: a holiday's change names
   dozens. The rest are listed, and the map says that it lacks some. */
export const MAX_DRAWN_LINES = 12;

/* Consecutive affected stops of a variant, as [first, last] positions. */
function runsOf(ids, hit) {
  const out = [];
  ids.forEach((id, i) => {
    if (!hit.has(id)) return;
    const last = out[out.length - 1];
    if (last && last[1] === i - 1) last[1] = i;
    else out.push([i, i]);
  });
  return out;
}

/* { stops, lines, routes, partial } of an alert:
   - stops: { id, name, pt, closed } — closed: a line does not call there;
   - lines: { shape, color, hit } — hit: the affected part, else the rest of
     the line, for orientation;
   - routes: the alert's, with the name and colours its details know;
   - partial: a line is not drawn (its details could not be read, or it is
     past MAX_DRAWN_LINES). */
export async function alertGeometry(alert, sources) {
  const map = (alert && alert.map) || { routes: [], stops: [] };
  const got = await Promise.all(map.routes.slice(0, MAX_DRAWN_LINES).map((r) => (
    sources.routeDetails(r.id).catch(() => null)
  )));
  const known = {};
  got.forEach((d) => Object.assign(known, d && d.stops));
  const stops = new Map();
  const addStop = (id, closed) => {
    const at = known[id] || map.places[id];
    const pt = at && BkkLib.mapGpsLatLon(at.lat, at.lon);
    if (!pt) return;
    const old = stops.get(id);
    if (old) old.closed = old.closed || closed;
    else stops.set(id, { id, name: String(at.name || ''), pt, closed });
  };
  map.routes.forEach((r) => r.stops.forEach((id) => addStop(id, r.closed)));
  /* A stop no line lists: closed only where every line of the alert is out. */
  const allClosed = map.routes.length > 0 && map.routes.every((r) => r.closed);
  map.stops.forEach((id) => { if (!stops.has(id)) addStop(id, allClosed); });

  const rest = [];
  const hits = [];
  const routes = map.routes.map((r, i) => {
    const d = got[i];
    if (!d) return r;
    const color = r.color || d.color;
    /* Its own stops, else the alert's, as far as it calls at them (a
       temporary stop is on none of its variants). A line with none is drawn
       whole: as hit where it is out and names no stop, else pale. */
    const calls = new Set(d.variants.flatMap((v) => v.ids));
    const hit = new Set((r.stops.length ? r.stops : map.stops).filter((id) => calls.has(id)));
    /* Variants share paths but not always stops: each path and each section
       is drawn once. */
    const drawn = new Set();
    const once = (key) => !drawn.has(key) && Boolean(drawn.add(key));
    d.variants.forEach((v) => {
      const touches = v.ids.some((id) => hit.has(id));
      /* Stops of the line are named: its branches without them say nothing. */
      if (hit.size && !touches) return;
      const shape = BkkLib.validMapShape(BkkLib.decodePolyline(v.points));
      if (shape.length < 2) return;
      const runs = runsOf(v.ids, hit);
      /* The whole line: no stop is named, or every one is. */
      const whole = hit.size ? runs.length === 1 && runs[0][1] - runs[0][0] === v.ids.length - 1 : r.closed && !r.stops.length;
      if (whole) {
        if (once(`whole|${v.points}`)) hits.push({ shape, color, hit: true });
        return;
      }
      if (once(`rest|${v.points}`)) rest.push({ shape, color, hit: false });
      const place = (n) => {
        const st = known[v.ids[n]];
        return st && BkkLib.mapGpsLatLon(st.lat, st.lon);
      };
      runs.forEach(([a, b]) => {
        const from = place(a);
        const to = place(b);
        if (a === b || !from || !to || !once(`${v.ids.slice(a, b + 1).join()}|${v.points}`)) return;
        const via = [];
        for (let n = a + 1; n < b; n++) if (place(n)) via.push(place(n));
        hits.push({ shape: BkkLib.sliceShapeBetween(shape, from, to, via), color, hit: true });
      });
    });
    return Object.assign({}, r, {
      label: r.label || d.label, color, text: r.text || d.text,
    });
  });
  return {
    stops: Array.from(stops.values()),
    lines: rest.concat(hits),
    routes,
    partial: got.length < map.routes.length || got.some((d) => !d),
  };
}

register({
  /* A line's variants with their paths, its stops with their places, and
     its name and colours, from route-details. */
  async alertRouteDetails(apiKey, cache, routeId) {
    const key = `alertroute:${routeId}`;
    const hit = BkkLib._cached(cache, key);
    if (hit && Date.now() - hit.at < DETAILS_TTL_MS) return hit;
    const data = await BkkLib.fetch(apiKey, 'route-details.json', { routeId, includeReferences: 'true' }, true);
    const entry = (data.data || {}).entry || {};
    return BkkLib._store(cache, key, {
      at: Date.now(),
      label: String(entry.iconDisplayText || entry.shortName || ''),
      color: String(entry.color || ''),
      text: String(entry.textColor || ''),
      variants: (entry.variants || []).map((v) => ({
        ids: Array.isArray(v.stopIds) ? v.stopIds : [],
        points: String((v.polyline && v.polyline.points) || ''),
      })),
      stops: ((data.data || {}).references || {}).stops || {},
    });
  },
  /* An alert's map (alertGeometry), asked through the card's context. */
  alertMap(alert, ctx) {
    return alertGeometry(alert, {
      routeDetails: (id) => BkkLib.alertRouteDetails(ctx.apiKey(), ctx.tripCache(), id),
    });
  },
});
