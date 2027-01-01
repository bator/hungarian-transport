import { BKK_RAIL_BADGE, PLATFORM_IN_HEAD, PLATFORM_STRIP, RAIL_KIND_BADGE } from '../config.js';
import { BkkLib, register } from '../lib/core.js';

/* FUTÁR's word for a train's kind, as the MÁV board's badge (config.js). */
const KIND_BADGE = {
  INTERCITY: 'IC', IC: 'IC', EUROCITY: 'IC', EC: 'IC', EURONIGHT: 'IC', EN: 'IC', EX: 'IC',
  RAILJET: 'IC', RJ: 'IC', RJX: 'IC', INTERREGIO: 'IC', IR: 'IC',
  SEBES: 'SV', SEBESVONAT: 'SV', SV: 'SV', GYORS: 'GY', GYORSVONAT: 'GY', GY: 'GY',
};
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hasHue = (hex) => !!hex && Math.max(...rgbOf(hex)) - Math.min(...rgbOf(hex)) >= 40;

register({
  trainNumberFromTripId(tripId) {
    const s = String(tripId || '');
    /* BKK_90681_106 is train 9068 (trailing 1 on a 5-digit body).
       West/south IC trips are BKK_8661_47 for train 866, BKK_8741_47 for 874.
       Suburban 4xxx ids (BKK_4541_108) must keep all four digits.
       No train number has more than five digits: BKK_1792439004037 is an
       ad-hoc FUTÁR trip (a millisecond timestamp), not a train. */
    const long = s.match(/^BKK_([89]\d{3})1(?:_|$)/);
    if (long) return long[1];
    const ic = s.match(/^BKK_([89]\d{2})1(?:_|$)/);
    if (ic) return ic[1];
    const m = s.match(/^BKK_(\d{1,5})(?:_|$)/);
    return m ? m[1] : '';
  },
  /* The other reading of a 4–5 digit id body: the train number plus one
     digit, where the rule above kept every digit (BKK_8624_67 is IC 862,
     BKK_2461_311 is EC 246). '' when both readings agree. Ambiguous on its
     own: mergeRows tries it only for long-distance rows, within its
     train-number window, against a number from another source, and
     train-names.js against where ELVIRA's train of that number ends. */
  trainNumberLooseFromTripId(tripId) {
    const m = String(tripId || '').match(/^BKK_(\d{4,5})(?:_|$)/);
    if (!m) return '';
    const loose = m[1].slice(0, -1);
    return loose === BkkLib.trainNumberFromTripId(tripId) ? '' : loose;
  },
  emmaTrainNumber(text) {
    const s = String(text || '').trim();
    const lead = s.match(/^(\d+)/);
    if (lead) return lead[1].replace(/^0+/, '') || lead[1];
    const mid = s.match(/\b(\d{3,5})\b/);
    return mid ? (mid[1].replace(/^0+/, '') || mid[1]) : '';
  },
  /* What a vehicle is matched on, worked out once per vehicle rather than
     once per row and vehicle pair. */
  _emmaVehicleKey(vehicle) {
    const trip = vehicle.trip || {};
    return {
      n: BkkLib.emmaTrainNumber(trip.tripShortName || vehicle.label || ''),
      blob: [
        trip.tripShortName, trip.tripHeadsign,
        (trip.route || {}).longName, (trip.route || {}).shortName, vehicle.label,
      ].join(' ').toUpperCase(),
    };
  },
  /* A row's train number, and its named label as a whole-word pattern
     (BALATON, not Balatonfüred; TISZA, not Tiszaújváros: an accented
     letter is part of the word): one RegExp per row. */
  _emmaRowKey(row) {
    const name = String(row.label || '').trim().toUpperCase();
    const named = !!name && name.length >= 3 && !BkkLib.genericRailLabel(name);
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return {
      num: BkkLib.rowTrainNumber(row),
      re: named ? new RegExp('(?:^|[^\\p{L}\\p{N}])' + esc + '(?:[^\\p{L}\\p{N}]|$)', 'u') : null,
    };
  },
  _emmaKeysMatch(rk, vk) {
    if (rk.num && vk.n && rk.num === vk.n) return true;
    if (!rk.re || !rk.re.test(vk.blob)) return false;
    return !rk.num || !vk.n;
  },
  _emmaKeyed(vehicles) {
    return (Array.isArray(vehicles) ? vehicles : [])
      .filter(Boolean)
      .map((v) => ({ v, k: BkkLib._emmaVehicleKey(v) }));
  },
  /* One EMMA vehicle is one train: it goes to one row only. Train-number
     matches are paired first, so a row with the same name but no number
     does not take the numbered row's train; among same-named rows the
     first (soonest) one gets it. The position is enrichment's own, so it
     is no longer the last poll's carried coach GPS (gpsCarried). */
  _applyEmmaKeyed(list, keyed) {
    if (!keyed.length) return list;
    const entries = list.map((row) => (row ? { row, rk: BkkLib._emmaRowKey(row) } : null));
    const usedVehicle = new Set();
    const placed = new Set();
    const assign = (byNumber) => entries.forEach((entry, ri) => {
      if (!entry || placed.has(ri)) return;
      for (let i = 0; i < keyed.length; i++) {
        if (usedVehicle.has(i)) continue;
        const k = keyed[i].k;
        const hit = byNumber
          ? !!(entry.rk.num && k.n && entry.rk.num === k.n)
          : BkkLib._emmaKeysMatch(entry.rk, k);
        if (!hit) continue;
        const v = keyed[i].v;
        const gps = BkkLib.mapGpsLatLon(v.lat, v.lon);
        if (!gps) continue;
        const row = entry.row;
        row.lat = gps[0];
        row.lon = gps[1];
        row.gpsAt = Math.floor(Date.now() / 1000);
        delete row.gpsCarried;
        if (v.heading != null) row.heading = v.heading;
        if (v.speed != null) row.speed = v.speed;
        usedVehicle.add(i);
        placed.add(ri);
        break;
      }
    });
    assign(true);
    assign(false);
    return list;
  },
  coachRouteKeys(route) {
    const raw = String(route || '').trim().toUpperCase();
    const keys = [];
    const add = (value) => {
      const key = String(value || '');
      if (key && keys.indexOf(key) < 0) keys.push(key);
    };
    add(raw);
    const body = raw.indexOf('SZ') === 0 ? raw.slice(2) : raw;
    add(body);
    const stripped = body.replace(/^0+/, '');
    add(stripped);
    if (stripped) add('SZ' + stripped);
    return keys;
  },
  /* How long a carried coach position (gpsCarried) stands in while the
     lookup keeps failing: past this it is no live position any more. */
  COACH_GPS_STALE_S: 120,
  applyCoachGps(rows, vehicles, nowSec) {
    const list = Array.isArray(rows) ? rows : [];
    const now = Number.isFinite(Number(nowSec)) ? Number(nowSec) : Math.floor(Date.now() / 1000);
    /* null: the lookup failed. The carried positions stay (still marked
       gpsCarried) until a lookup answers, but only while their fix (gpsAt)
       is fresh: an old one is dropped, not shown as live. */
    if (vehicles === null) {
      list.forEach((row) => {
        if (!row || !row.gpsCarried) return;
        const at = Number(row.gpsAt);
        if (at > 0 && now - at <= BkkLib.COACH_GPS_STALE_S) return;
        row.lat = null;
        row.lon = null;
        delete row.gpsCarried;
        delete row.gpsAt;
      });
      return list;
    }
    const vehs = Array.isArray(vehicles) ? vehicles : [];
    const byRoute = new Map();
    const fold = (value) => String(value || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
    vehs.forEach((vehicle) => {
      if (!vehicle) return;
      if (!BkkLib.mapGpsLatLon(vehicle.lat, vehicle.lon)) return;
      BkkLib.coachRouteKeys(vehicle.route).forEach((key) => {
        if (!byRoute.has(key)) byRoute.set(key, []);
        byRoute.get(key).push(vehicle);
      });
    });
    const rowHead = (row) => fold(row.headsign || row.head);
    const vehicleClassOk = (row, vehicle) => {
      const route = String(vehicle.route || '').trim().toUpperCase();
      const kind = String(row.vehicle || '').toLowerCase();
      if (route.indexOf('SZ') === 0) return kind === 'bus';
      if (/^\d{4}$/.test(route)) return kind === 'coach';
      return true;
    };
    const pairOk = (row, vehicle) => {
      if (!vehicleClassOk(row, vehicle)) return false;
      const head = rowHead(row);
      const vehicleHead = fold(vehicle.head);
      if (head && vehicleHead && (head.indexOf(vehicleHead) >= 0 || vehicleHead.indexOf(head) >= 0)) return true;
      if (!vehicleHead) {
        const dep = Number(row.dep || row.sched || 0);
        return dep > 0 && Math.abs(dep - now) <= 20 * 60;
      }
      return false;
    };
    const groups = new Map();
    list.forEach((row, idx) => {
      const source = BkkLib.rowRole(row);
      if (source !== 'gtfs' && source !== 'motis') return;
      if (BkkLib.mapGpsLatLon(row.lat, row.lon) && !row.gpsCarried) return;
      let key = '';
      BkkLib.coachRouteKeys(row.label).some((candidate) => {
        if (!byRoute.has(candidate)) return false;
        key = candidate;
        return true;
      });
      if (!key) return;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(idx);
    });
    /* A vehicle filed under two keys (12 and SZ12) is one bus: pairs from
       every group compete for it, and it goes to one row only. */
    const vehicleId = (vehicle) => String(vehicle.tripId || (vehicle.lat + ',' + vehicle.lon));
    const pairs = [];
    groups.forEach((indexes, key) => {
      const uniq = [];
      const seen = new Set();
      byRoute.get(key).forEach((vehicle) => {
        const id = vehicleId(vehicle);
        if (seen.has(id)) return;
        seen.add(id);
        uniq.push(vehicle);
      });
      indexes.forEach((idx) => {
        uniq.forEach((vehicle) => {
          if (!pairOk(list[idx], vehicle)) return;
          const dep = Number(list[idx].dep || list[idx].sched || 0);
          const head = rowHead(list[idx]);
          const vehicleHead = fold(vehicle.head);
          const headMatch = !!(head && vehicleHead && (head.indexOf(vehicleHead) >= 0 || vehicleHead.indexOf(head) >= 0));
          const distance = Math.abs((dep || now) - now);
          pairs.push({ idx: idx, vehicle: vehicle, score: (headMatch ? 0 : 1) * 1e12 + distance });
        });
      });
    });
    pairs.sort((a, b) => a.score - b.score);
    const usedRow = new Set();
    const usedVehicle = new Set();
    pairs.forEach((pair) => {
      const vid = vehicleId(pair.vehicle);
      if (usedRow.has(pair.idx) || usedVehicle.has(vid)) return;
      usedRow.add(pair.idx);
      usedVehicle.add(vid);
      const gps = BkkLib.mapGpsLatLon(pair.vehicle.lat, pair.vehicle.lon);
      if (!gps) return;
      list[pair.idx].lat = gps[0];
      list[pair.idx].lon = gps[1];
      list[pair.idx].gpsAt = now;
      delete list[pair.idx].gpsCarried;
    });
    /* The last poll's position (gpsCarried) only bridged this lookup: a row
       no vehicle matched now has none. */
    list.forEach((row) => {
      if (!row || !row.gpsCarried) return;
      row.lat = null;
      row.lon = null;
      delete row.gpsCarried;
      delete row.gpsAt;
    });
    return list;
  },
  async attachCoachGps(hass, rows) {
    const list = Array.isArray(rows) ? rows : [];
    const needs = list.some((row) => row
      && ['gtfs', 'motis'].includes(BkkLib.rowRole(row))
      && (row.gpsCarried || !BkkLib.mapGpsLatLon(row.lat, row.lon)));
    if (!hass || !needs) return list;
    return BkkLib.applyCoachGps(list, await BkkLib.coachPositions(hass));
  },
  keepFutarCandidate(rt, selected, mode, destKey) {
    if (!selected || !selected.size || mode === 'volan') return true;
    if (destKey && (mode === 'bkk' || mode === 'mav' || mode === 'all')) return true;
    const rid = (rt && rt.id) || '';
    return selected.has(rid);
  },
  genericRailLabel(label) {
    return /^(IC|EC|IR|EX|EN|RJX|S|SZ)$/i.test(String(label || '').trim());
  },
  suburbanLineLabel(label) {
    return /^[SGZ]\d/i.test(String(label || '').trim());
  },
  /* True when the row's visible jelzés is a MÁV train number (16907) or
     generic EX/EN plus a long number. These stay on the hop; merge them
     onto a branded suburban/named row when they are the same departure. */
  numberedRailBadge(row) {
    if (!row || !BkkLib.isTrainRow(row)) return false;
    const label = String(row.label || '').trim();
    if (/^\d+$/.test(label)) return true;
    if (/^(EX|EN)$/i.test(label) && /^\d{4,}$/.test(BkkLib.rowTrainNumber(row))) return true;
    return false;
  },
  platformFromText(text) {
    const m = String(text || '').match(PLATFORM_IN_HEAD);
    return m ? m[1] : '';
  },
  stripPlatform(text) {
    return String(text || '').replace(PLATFORM_STRIP, '').replace(/\s+/g, ' ').trim();
  },
  /* Home Assistant hands over a new states object on every change and the
     same one in between, so one scan of all states serves every paint of
     every card until something changes. The list is shared: read only. */
  _hassVehicles: new WeakMap(),
  collectHassVehicles(hass) {
    const states = hass && hass.states;
    if (!states || typeof states !== 'object') return [];
    const hit = BkkLib._hassVehicles.get(states);
    if (hit) return hit.all;
    const out = [];
    Object.keys(states).forEach((eid) => {
      if (eid.indexOf('sensor.') !== 0) return;
      const vehs = ((states[eid] || {}).attributes || {}).vehicles;
      if (!Array.isArray(vehs)) return;
      vehs.forEach((v) => { if (v) out.push(v); });
    });
    BkkLib._hassVehicles.set(states, { all: out, emma: null });
    return out;
  },
  /* The EMMA (non-FUTÁR) vehicles of the same scan, keyed for matching. */
  _hassEmmaKeyed(hass, pool) {
    const memo = hass && hass.states && BkkLib._hassVehicles.get(hass.states);
    if (memo && memo.all === pool && memo.emma) return memo.emma;
    const keyed = BkkLib._emmaKeyed(pool.filter((v) => !BkkLib.isFutarTripId(v && v.tripId)).map((v) => ({
      lat: v.lat,
      lon: v.lon,
      heading: v.heading,
      speed: v.speed,
      label: v.label || v.trainNumber,
      trip: {
        tripShortName: String(
          (v.trip && (v.trip.tripShortName || v.trip.shortName))
          || v.trainNumber || v.shortName || v.label || '',
        ),
      },
    })));
    if (memo && memo.all === pool) memo.emma = keyed;
    return keyed;
  },
  /* Whether a sensor train's time is the row's own departure: true, false,
     or null for no evidence either way. A time with its date and offset
     ("2027-10-31T02:10:00+02:00") is an instant and compared as one. A
     bare "HH:MM" is read on the wall clock, and in the hour the clocks go
     back it names two instants an hour apart: there it is no evidence, so
     the 02:10 before the change cannot pass for the 02:10 after it. */
  hassTimeAgrees(v, ts) {
    const at = String((v && v.attime) || '').trim();
    if (!at || !ts) return false;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/.test(at)) {
      const ms = Date.parse(at);
      if (Number.isFinite(ms)) return Math.floor(ms / 60000) === Math.floor(ts / 60);
    }
    if (at !== BkkLib.hm(ts)) return false;
    return BkkLib.hm(ts - 3600) === at || BkkLib.hm(ts + 3600) === at ? null : true;
  },
  matchHassVehicle(pool, row) {
    const trip = String(row.tripId || '');
    const futarTrip = BkkLib.isFutarTripId(trip) ? trip : '';
    const num = String(row.trainNumber || BkkLib.trainNumberFromTripId(row.tripId) || '');
    const hm = BkkLib.hm(row.sched || row.dep);
    const label = String(row.label || '').toUpperCase();
    const numKey = BkkLib.emmaTrainNumber(num);
    /* A number read off the FUTÁR trip id has a second reading, one digit
       shorter (BKK_8624_67 is IC 862): a sensor train with that number is
       the same train, not another. It counts only with the time agreeing:
       BKK_4541_108 is train 4541, and a 454 at another time is not it. */
    const looseKey = row.trainNumber ? ''
      : BkkLib.emmaTrainNumber(BkkLib.trainNumberLooseFromTripId(row.tripId));
    let best = null;
    let bestScore = 0;
    pool.forEach((v) => {
      const sameTrip = !!trip && !!v.tripId && String(v.tripId) === trip;
      /* Two trip ids of FUTÁR are two buses, though of one line in one
         minute: the 7 to Albertfalva and, on another stop's sensor, the 7
         to Újpalota. */
      if (futarTrip && !sameTrip && BkkLib.isFutarTripId(v.tripId)) return;
      /* Another train number is another train, whatever its time and
         route: 2620 does not take 2621's platform or position. The same
         trip id is the same train whatever number either side read. */
      const vNum = BkkLib.emmaTrainNumber(v.trainNumber);
      const looseHit = !!looseKey && vNum === looseKey;
      if (numKey && vNum && vNum !== numKey && !looseHit && !sameTrip) return;
      /* A bare time in the hour the clocks go back still pairs a train
         with no number, or the same one, as on any night; the shorter
         reading of a number rests on the time alone, and needs a time
         that names one instant. */
      const agrees = BkkLib.hassTimeAgrees(v, row.sched || row.dep);
      const timeHit = agrees === true || (agrees === null && !(looseHit && vNum !== numKey));
      let s = 0;
      if (sameTrip) s += 5;
      if ((numKey && vNum === numKey) || (looseHit && timeHit)) s += 3;
      if (timeHit) s += 2;
      const vr = String(v.routeid || '').toUpperCase();
      if (label && vr && label === vr) s += 1;
      if (s > bestScore) {
        bestScore = s;
        best = v;
      }
    });
    if (!best) return null;
    if (bestScore >= 5) return best;
    if (num && bestScore >= 3) return best;
    if (hm && label && bestScore >= 3) return best;
    return null;
  },
  /* BKK has no live track or IC seat-reservation flag. Those live on the
     bkk_stop sensors (ELVIRA). Copy them onto the same departure. */
  enrichFromHass(hass, rows) {
    const pool = BkkLib.collectHassVehicles(hass);
    if (!pool.length || !rows || !rows.length) return rows;
    rows.forEach((row) => {
      const v = BkkLib.matchHassVehicle(pool, row);
      if (!v) return;
      if (!row.platform && v.platform) row.platform = String(v.platform);
      if (!row.platform) {
        const fromHead = BkkLib.platformFromText(v.headsign);
        if (fromHead) row.platform = fromHead;
      }
      if (v.booking) row.booking = true;
      if (!row.trainNumber && v.trainNumber) row.trainNumber = String(v.trainNumber);
      if (v.tripId && BkkLib.isFutarTripId(v.tripId) && BkkLib.rowSource(row) !== 'futar') {
        row.tripId = String(v.tripId);
        row.source = 'futar';
      }
      if (v.bikesAllowed === true || v.bikesallowed === true) row.bikesAllowed = true;
      /* A carried coach position (gpsCarried) is only the last poll's: the
         sensor's own position replaces it, and is not the coach lookup's
         to drop when no coach matches. */
      const incoming = BkkLib.mapGpsLatLon(v.lat, v.lon);
      if (incoming && (row.gpsCarried || !BkkLib.mapGpsLatLon(row.lat, row.lon))) {
        row.lat = incoming[0];
        row.lon = incoming[1];
        row.gpsAt = Math.floor(Date.now() / 1000);
        delete row.gpsCarried;
      }
    });
    BkkLib._applyEmmaKeyed(rows, BkkLib._hassEmmaKeyed(hass, pool));
    return rows;
  },
  /* FUTÁR labels a személyvonat S (1.4.5): it shows as Sz. ELVIRA's kinds
     come as SV (sebesvonat) and Gy (gyorsvonat, elviraBoardRows), in MÁV's
     own colours for them, the ones its GTFS gives. */
  applyRailBadge(row) {
    if (!row) return row;
    let key = String(row.label || '').trim().toUpperCase().normalize('NFC');
    if (key === 'S') {
      row.label = 'Sz';
      key = 'SZ';
    }
    /* SV and Gy are train kinds only: a bus line of that name keeps its own colour. */
    let badge = BKK_RAIL_BADGE[key] || (BkkLib.isTrainRow(row) ? RAIL_KIND_BADGE[key] : null);
    if (!badge && BkkLib.isTrainRow(row) && key
        && !BkkLib.suburbanLineLabel(key)
        && !BkkLib.genericRailLabel(key)
        && !/^\d+$/.test(key)) {
      badge = BKK_RAIL_BADGE.IC;
    }
    if (!badge) return row;
    const cur = String(row.color || '').replace('#', '').toLowerCase();
    if (!cur || cur === '4477aa') {
      row.color = '#' + badge[0];
      row.text = '#' + badge[1];
    }
    return row;
  },
  /* A train's badge in the MÁV board's colours, on every card. FUTÁR
     writes the line's colour on white or black ("InterCity 852", "SZ 3542")
     where the MÁV board fills the badge with it: the kind's colours, or the
     line's whose shade it is (G43, Z30), or that shade itself. null where
     the source's colours stay: a fill of its own (a HÉV), or no hue at all. */
  mavBadge(label, color, text) {
    const word = BkkLib.fold(label).toUpperCase().split(' ')[0];
    const pair = (b) => ({ color: b[0], text: b[1] });
    if (BKK_RAIL_BADGE[word] && word !== 'SZ') return pair(BKK_RAIL_BADGE[word]);
    const kind = KIND_BADGE[word] || (/^IR\d+$/.test(word) ? 'IC' : '');
    if (kind) return pair(BKK_RAIL_BADGE[kind] || RAIL_KIND_BADGE[kind]);
    const bg = BkkLib.normMapHex(color);
    const stopping = /^(SZ|S|SZEMELY|SZEMELYVONAT)$/.test(word);
    if (!stopping && hasHue(bg)) return null;
    const hue = [bg, BkkLib.normMapHex(text)].find(hasHue);
    if (!hue) return stopping ? pair(BKK_RAIL_BADGE.SZ) : null;
    const near = [...Object.values(BKK_RAIL_BADGE), ...Object.values(RAIL_KIND_BADGE)]
      .find((b) => rgbOf('#' + b[0]).every((v, i) => Math.abs(v - rgbOf(hue)[i]) <= 48));
    return near ? pair(near) : { color: hue.slice(1), text: BkkLib.mapTextOn(hue).slice(1) };
  },
});
