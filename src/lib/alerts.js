import { BkkLib, register } from '../lib/core.js';

/* Service alerts (disruptions) on departure rows and planner legs, from
   three sources, all brought to one shape:
     { id, header: { hu, en, '': any }, desc: { … }, url, start, end }
   (start and end in epoch seconds, 0 when open). FUTÁR's also say which
   lines and stops are hit: `map` (affected), for the change's own map
   (alert-map.js).
   - BKK FUTÁR: references.alerts by the ids a stop time (alertIds) or the
     board's entry lists (futarAlerts);
   - GTFS-Realtime Alert entities, as the integration's realtime service
     answers them per trip (realtime.py, rtAlerts);
   - Transitous (MOTIS) alerts on a leg or a stop (motisAlerts).
   A row keeps at most MAX_ROW_ALERTS; the card shows the distinct ones. */
const MAX_ROW_ALERTS = 4;
const MAX_TEXT = 600;
/* What of a text is read at all: bounds the passes of stripTags. */
const MAX_RAW = 20000;

/* Some feeds write HTML (BKK's descriptions, by way of Transitous): its
   text. A block's tag parts words, an inline one does not; the entities
   come after the tags, so an escaped "<" stays a character. Tags are taken
   out until none is left: removing one can join the pieces around it into
   another ("<scr<b>ipt>"). The cards escape the text on top of this. */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…' };
const MARKS = { acute: '\u0301', uml: '\u0308' };
const stripTags = (s) => {
  let text = s.slice(0, MAX_RAW);
  let before;
  do {
    before = text;
    text = text.replace(/<\/?[a-z][^<>]*>/gi, '');
  } while (text !== before);
  return text;
};
const plain = (s) => stripTags(String(s == null ? '' : s)
  .replace(/<\/?(?:p|br|div|li|ul|ol|h[1-6]|t[dhr]|table)\b[^<>]*>/gi, ' '))
  .replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z])(acute|uml)|([a-z]+));/gi, (all, dec, hex, letter, mark, name) => {
    if (letter) return (letter + MARKS[mark.toLowerCase()]).normalize('NFC');
    if (name) return ENTITIES[name.toLowerCase()] || all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

const clip = (s) => {
  const text = plain(s).replace(/\s+/g, ' ').trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
};

/* {hu, en} out of FUTÁR's { translations: { hu, en } }, a plain string, or
   an already mapped object. */
const translations = (value) => {
  if (value == null) return {};
  const src = typeof value === 'string' ? { '': value }
    : (typeof value.translations === 'object' && value.translations) || value;
  const out = {};
  Object.keys(src || {}).forEach((lang) => {
    const text = clip(src[lang]);
    if (text) out[String(lang).toLowerCase().slice(0, 2)] = text;
  });
  return out;
};

const secs = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n >= 1e11 ? Math.floor(n / 1000) : Math.floor(n);
};

/* The lines and stops a FUTÁR alert names, or null when it names none:
     { routes: [{ id, label, color, text, note, closed, stops: [id] }],
       stops: [id], places: { id: { name, lat, lon } }, from, to }
   closed: the line does not run there (effectType NO_SERVICE), else it
   runs with a change; note: how the alert words it ("nem közlekedik");
   from and to: its period in BKK's words; places: the stops this answer
   has, for one that is on none of the alert's lines. */
const MAX_MAP_ROUTES = 100;
const MAX_MAP_STOPS = 300;
const idList = (value) => Array.from(new Set((Array.isArray(value) ? value : [])
  .filter((id) => id && typeof id === 'string'))).slice(0, MAX_MAP_STOPS);
const affected = (raw, refs) => {
  const byId = new Map();
  (Array.isArray(raw.routes) ? raw.routes : []).forEach((r) => {
    if (r && r.routeId && !byId.has(r.routeId)) byId.set(r.routeId, r);
  });
  idList(raw.routeIds).forEach((id) => { if (!byId.has(id)) byId.set(id, { routeId: id }); });
  const lines = (refs && refs.routes) || {};
  const routes = Array.from(byId.values()).slice(0, MAX_MAP_ROUTES).map((r) => {
    const line = lines[r.routeId] || {};
    return {
      id: String(r.routeId),
      label: String(line.iconDisplayText || line.shortName || ''),
      color: String(line.color || ''),
      text: String(line.textColor || ''),
      note: translations(r.header),
      closed: r.effectType === 'NO_SERVICE',
      stops: idList(r.stopIds),
    };
  });
  const stops = idList(raw.stopIds);
  if (!routes.length && !stops.length) return null;
  const places = {};
  const known = (refs && refs.stops) || {};
  stops.concat(...routes.map((r) => r.stops)).forEach((id) => {
    const st = known[id];
    if (st) places[id] = { name: String(st.name || ''), lat: st.lat, lon: st.lon };
  });
  /* A stop alone, of no known place, is nothing to draw. */
  if (!routes.length && !Object.keys(places).length) return null;
  return { routes, stops, places, from: translations(raw.startText), to: translations(raw.endText) };
};

register({
  /* One alert in the common shape, or null when it says nothing. */
  normAlert(raw, fallbackId) {
    if (!raw || typeof raw !== 'object') return null;
    const header = translations(raw.header != null ? raw.header : raw.headerText);
    const desc = translations(raw.description != null ? raw.description
      : (raw.desc != null ? raw.desc : raw.descriptionText));
    if (!Object.keys(header).length && !Object.keys(desc).length) return null;
    const urlText = typeof raw.url === 'string' ? raw.url
      : (Object.values(translations(raw.url))[0] || '');
    const url = /^https:\/\//i.test(urlText) ? urlText : '';
    const id = String(raw.id || fallbackId || '');
    return {
      /* No id: the whole texts are one (two notices alike in their first
         words stay two). */
      id: id || `${Object.values(header)[0] || ''}|${Object.values(desc)[0] || ''}`,
      header,
      desc,
      url,
      start: secs(raw.start),
      end: secs(raw.end),
      /* About one trip alone (a train's delay reason): its row shows it,
         the card's banner does not (realtime.py). */
      ...(raw.trip === true ? { trip: true } : {}),
    };
  },
  /* An alert in force at `nowSec`, or at some moment from then until
     `untilSec` (a ride's length); no period: always. */
  alertActive(alert, nowSec, untilSec) {
    if (!alert) return false;
    const now = Number(nowSec) || Math.floor(Date.now() / 1000);
    if (alert.start && Math.max(now, Number(untilSec) || 0) < alert.start) return false;
    if (alert.end && now > alert.end) return false;
    return true;
  },
  /* The text of an alert's header (or description) in `lang`, else in the
     other language, else whatever it has. */
  alertText(alert, lang, part) {
    const map = (alert && alert[part || 'header']) || {};
    const want = lang === 'en' ? ['en', 'hu', ''] : ['hu', '', 'en'];
    for (let i = 0; i < want.length; i++) {
      if (map[want[i]]) return map[want[i]];
    }
    const any = Object.values(map)[0];
    return any || (part ? '' : BkkLib.alertText(alert, lang, 'desc'));
  },
  /* Distinct alerts of several lists (by id), the order kept. */
  mergeAlerts(...lists) {
    const out = [];
    const seen = new Set();
    lists.forEach((list) => {
      (Array.isArray(list) ? list : []).forEach((a) => {
        if (!a || !a.id || seen.has(a.id)) return;
        seen.add(a.id);
        out.push(a);
      });
    });
    return out;
  },
  /* FUTÁR's references.alerts named by `ids`, in force now. */
  futarAlerts(refs, ids, nowSec) {
    const table = (refs && refs.alerts) || {};
    const out = [];
    const seen = new Set();
    (Array.isArray(ids) ? ids : []).forEach((id) => {
      if (!id || seen.has(id) || out.length >= MAX_ROW_ALERTS) return;
      seen.add(id);
      const alert = BkkLib.normAlert(table[id], id);
      if (!alert || !BkkLib.alertActive(alert, nowSec)) return;
      const map = affected(table[id], refs);
      if (map) alert.map = map;
      out.push(alert);
    });
    return out;
  },
  /* The realtime service's alerts of one trip (realtime.py _alerts_json). */
  rtAlerts(list, nowSec) {
    return (Array.isArray(list) ? list : [])
      /* No id of its own: its texts are (rt0 of two rows would be one). */
      .map((a) => {
        const alert = BkkLib.normAlert(a);
        if (alert) alert.src = 'rt';
        return alert;
      })
      .filter((a) => a && BkkLib.alertActive(a, nowSec))
      .slice(0, MAX_ROW_ALERTS);
  },
  /* MOTIS alerts (a leg's or a stop's Alert): headerText,
     descriptionText, url, impactPeriod / communicationPeriod
     [{ start, end }] as ISO times; no id or language of their own. Those
     in force now, or from `nowSec` until `untilSec` (a ride planned for
     another time is asked about its own). */
  motisAlerts(list, nowSec, untilSec) {
    const now = nowSec == null ? Date.now() / 1000 : Number(nowSec);
    const until = Math.max(now, Number(untilSec) || 0);
    const when = (iso) => {
      const ms = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(ms) ? ms / 1000 : 0;
    };
    return (Array.isArray(list) ? list : []).map((a) => {
      if (!a || typeof a !== 'object') return null;
      /* communicationPeriod is when to show it (impactPeriod when the
         service is hit): any of its intervals in force will do. */
      const comm = Array.isArray(a.communicationPeriod) && a.communicationPeriod.length
        ? a.communicationPeriod : null;
      const periods = (comm || (Array.isArray(a.impactPeriod) ? a.impactPeriod : []))
        .filter((p) => p && typeof p === 'object')
        .map((p) => ({ start: when(p.start), end: when(p.end) }));
      const found = periods.find((p) => (!p.start || p.start <= until) && (!p.end || now <= p.end))
        || (periods.length ? null : { start: 0, end: 0 });
      if (!found) return null;
      /* The stretch in force: later intervals that touch or overlap it carry
         its end on (an itinerary kept on screen drops it at that end). */
      const period = { start: found.start, end: found.end };
      for (let grew = true; grew && period.end;) {
        grew = false;
        const next = periods.find((p) => p.start <= period.end && (!p.end || p.end > period.end));
        if (next) { period.end = next.end; grew = true; }
      }
      return BkkLib.normAlert({
        id: '',
        header: a.headerText || '',
        description: a.descriptionText || '',
        url: a.url,
        start: period.start,
        end: period.end,
      });
    }).filter((a) => a && BkkLib.alertActive(a, now, until)).slice(0, MAX_ROW_ALERTS);
  },
  /* The distinct alerts of the rows shown (a card's banner). */
  rowsAlerts(rows) {
    return BkkLib.mergeAlerts(...(rows || []).map((r) => r && r.alerts));
  },
});
