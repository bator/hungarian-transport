import { BkkLib, register } from './core.js';

/* The next departure sensors' operators (planner_board.FEEDS and
   timetable_departure.FEEDS) as the departure card's mode. Any other is a
   city network, named as in the city index. */
const FEED_MODES = { bkk: {}, volan: { volan: true }, mav: { mav: true }, gysev: { mav: true } };
/* A FUTÁR stop id, which a BKK sensor takes in place of a name. */
const FUTAR_ID = /^[A-Z]+_[A-Z0-9_]+$/;

const text = (v) => (typeof v === 'string' ? v.trim() : '');

register({
  /* The card for a next departure sensor (the card picker's suggestion), or
     null for any other entity. The sensor knows its stops by name: the card
     finds their ids (resolveNamedStops). The card lists the departures
     between two stops, so a sensor without a destination has none; nor has a
     MÁV or GYSEV sensor without the BKK key: only FUTÁR's search finds their
     stations by name, so the card would just ask for the key. */
  sensorCardConfig(hass, entityId, type) {
    const entry = ((hass || {}).entities || {})[entityId];
    if (!entry || entry.platform !== 'hungarian_transport' || entry.translation_key !== 'next_departure') return null;
    const attrs = (((hass || {}).states || {})[entityId] || {}).attributes || {};
    const feed = text(attrs.feed);
    const stopName = text(attrs.origin);
    const destName = text(attrs.destination);
    if (!feed || !stopName || !destName || FUTAR_ID.test(stopName) || FUTAR_ID.test(destName)) return null;
    if ((feed === 'mav' || feed === 'gysev') && !BkkLib.integrationHasKey(hass)) return null;
    const own = Object.prototype.hasOwnProperty.call(FEED_MODES, feed);
    return Object.assign({ type: `custom:${type}` }, own ? FEED_MODES[feed] : { helyi: true, city: feed }, { stopName, destName });
  },

  /* A config that names its stops and has no id for the first. */
  hasNamedStops(cfg) {
    return !!(cfg && !cfg.stopId && text(cfg.stopName) && text(cfg.destName));
  },

  /* What a pick of the two named stops in the editor would save, or
     { missing: name } when the mode has no stop of that name. It rejects
     when the stops could not be searched. */
  async resolveNamedStops(ix, apiKey, cfg) {
    const mode = BkkLib.mode(cfg);
    /* A city's index leaves the town out of its stops' names or not, as its
       feed does: "Pécs, Árkád" and "Árkád" are one. The other searches list
       the stops of one place under one of their names (groupStops): "Keleti
       pályaudvar M" is found as "Keleti pályaudvar". */
    const keys = (name) => {
      const parts = mode === 'helyi' ? BkkLib.splitCityPrefix(name) : null;
      const other = mode === 'helyi' ? (parts && parts.rest) : BkkLib.stationKey(name);
      return [BkkLib.fold(name)].concat(other ? [BkkLib.fold(other)] : []);
    };
    const find = async (name) => {
      const want = keys(name);
      for (const q of mode === 'helyi' ? [name, (BkkLib.splitCityPrefix(name) || {}).rest] : [name]) {
        if (!q) continue;
        const how = {};
        const hits = (await BkkLib.searchStops(ix, apiKey, q, mode, cfg.city, how)) || [];
        const hit = hits.find((s) => BkkLib.fold(s.name) === want[0])
          || hits.find((s) => keys(s.name).some((k) => want.includes(k)));
        if (hit) return hit;
        /* An index that could not be read does not say there is no such stop. */
        if (how.indexError) throw how.indexError;
      }
      return null;
    };
    const from = await find(text(cfg.stopName));
    if (!from) return { missing: text(cfg.stopName) };
    const to = await find(text(cfg.destName));
    if (!to) return { missing: text(cfg.destName) };
    const place = (stop, prefix) => {
      const lat = Number(stop.lat);
      const lon = Number(stop.lon);
      if (stop.lat == null || stop.lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return {};
      return { [`${prefix}Lat`]: lat, [`${prefix}Lon`]: lon };
    };
    return Object.assign({
      stopId: String(from.id),
      stopName: from.name,
      destKey: BkkLib.norm(to.name),
      destName: to.name,
      destStopId: String(to.id),
    }, place(from, 'stop'), place(to, 'dest'));
  },
});
