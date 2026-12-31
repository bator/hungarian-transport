import { departureStillDue, vehicleIcon } from '../config.js';
import './alerts.js';
import { BkkLib, register } from '../lib/core.js';

/* A departure row is one departure towards the destination, whichever
   source listed it (GLOSSARY.md). Its `source` says whose trip it is:
   'futar', 'gtfs' (a Volán or city timetable), 'elvira' (MÁV's boards,
   elvira-rows.js), 'mavplusz' (MÁV's journey planner, planner-board.js)
   or 'motis' (Transitous). A trip id keeps its source's prefix (FUTÁR's
   has none; a planner row joined to its timetable trip keeps that trip's
   'gtfs:' id): it is a cache, route pattern and realtime key, and
   decisions read `source` (rowRole) instead. */
const SOURCES = new Set(['futar', 'gtfs', 'elvira', 'mavplusz', 'motis']);
const SOURCE_PREFIX = /^(gtfs|elvira|mavplusz|motis):/;

/* Lists hosts, then pairs each extra row with the host it is the same
   departure as (overlay) or lists it too. overlayOnly: an extra row that
   pairs with no host is dropped, or added as addUnmatched maps it. Host
   rows are filled in place. */
function combine(hosts, extra, limit, overlayOnly, addUnmatched) {
  const out = [];
  const byTime = new Map();
  const byNum = new Map();
  const byLoose = new Map();
  const trainNumberMatchWindowMin = 5;
  const generic = (c) => {
    const x = String(c || '').replace('#', '').toLowerCase();
    return !x || x === '4477aa';
  };
  const timeOf = (row) => `${String(row.label || '').toUpperCase()}|${Math.round(Number(row.sched || row.dep || 0) / 60)}`;
  /* byMinute: the pair shares a minute, not a train number. A number the
     host takes then may be another train's (cancelledOther). */
  const overlay = (prev, row, byMinute) => {
    if (!prev || !row) return;
    const prevNum = String(prev.trainNumber || '').trim();
    const prevNumFromId = !!prevNum && BkkLib.rowSource(prev) === 'futar'
      && prevNum === BkkLib.trainNumberFromTripId(prev.tripId);
    if (generic(prev.color) && row.color && !generic(row.color)) {
      prev.color = row.color;
      if (row.text) prev.text = row.text;
    }
    const prevLab = String(prev.label || '');
    const rowLab = String(row.label || '');
    const brandedLab = (lab) => {
      const s = String(lab || '').trim();
      return !!(s && !BkkLib.genericRailLabel(s) && !/^\d+$/.test(s));
    };
    if (!brandedLab(prevLab) && brandedLab(rowLab)) {
      prev.label = rowLab;
    }
    const prevHasGps = !!BkkLib.mapGpsLatLon(prev.lat, prev.lon);
    const rowHasGps = !!BkkLib.mapGpsLatLon(row.lat, row.lon);
    const rowSource = BkkLib.rowSource(row);
    const rowElvira = BkkLib.rowRole(row) === 'elvira';
    if (rowHasGps && (!prevHasGps || rowElvira)) {
      prev.lat = Number(row.lat);
      prev.lon = Number(row.lon);
    }
    /* FUTÁR's trip id goes onto the host (its trip details, vehicle and
       realtime match), Transitous' onto one without GPS; the source goes
       with it, since it names whose trip the row is. */
    const tid = String(row.tripId || '');
    if (tid && (rowSource === 'futar' || (rowSource === 'motis' && !prevHasGps))) {
      /* FUTÁR's delay comes with its trip: from here on the row counts as
         FUTÁR's, which the realtime feed is not asked about (_rtMayDelay),
         so a timetable row left on time would stay so. A host with a live
         time of its own keeps that. */
      if (rowSource === 'futar' && BkkLib.rowRole(prev) === 'gtfs' && Number(row.delay || 0) !== 0
          && !Number(prev.delay || 0) && !prev.rtDelay && !prev.plannerLive && row.dep) {
        prev.dep = row.dep;
        prev.sched = row.sched;
        prev.delay = row.delay;
      }
      prev.tripId = tid;
      prev.source = rowSource;
    }
    if ((!Array.isArray(prev.shape) || prev.shape.length < 2)
        && Array.isArray(row.shape) && row.shape.length >= 2) {
      prev.shape = row.shape;
    }
    ['vehicleId', 'licensePlate', 'model', 'vehicleStatus', 'stopDistancePercent'].forEach((k) => {
      if ((prev[k] == null || prev[k] === '') && row[k] != null && row[k] !== '') prev[k] = row[k];
    });
    if (!prev.platform && row.platform) prev.platform = String(row.platform);
    if (row.booking) prev.booking = true;
    if (row.nationalPass) prev.nationalPass = true;
    if (row.reservationFreeSection) prev.reservationFreeSection = true;
    /* ELVIRA's number is the train's own; one read off a FUTÁR trip id
       may carry a digit too many (BKK_8624_67 is IC 862). */
    if (row.trainNumber && (!prevNum || (rowElvira && prevNumFromId))) {
      prev.trainNumber = String(row.trainNumber);
      if (byMinute && !prevNum) prev.numberByMinute = true;
    }
    if (prev.travel == null && row.travel != null) prev.travel = row.travel;
    if (row.wheelchair) prev.wheelchair = true;
    if (row.bikesAllowed) prev.bikesAllowed = true;
    if (row.canceled != null) prev.canceled = !!row.canceled;
    if (Array.isArray(row.alerts) && row.alerts.length) {
      prev.alerts = BkkLib.mergeAlerts(prev.alerts, row.alerts);
    }
  };
  const minuteOf = (row) => Math.round(Number((row && (row.sched || row.dep)) || 0) / 60);
  const numberKey = (number) => {
    const raw = String(number || '').trim();
    return BkkLib.emmaTrainNumber(raw) || raw.replace(/^0+/, '') || raw;
  };
  const registerNumber = (number, index, map = byNum) => {
    const key = numberKey(number);
    if (!key) return;
    const rows = map.get(key) || [];
    if (rows.indexOf(index) < 0) rows.push(index);
    map.set(key, rows);
  };
  const findNumberMatch = (number, row, map = byNum) => {
    const minute = minuteOf(row);
    const rows = (map.get(numberKey(number)) || []).filter((index) => !cancelledOther(out[index], row));
    if (!minute || !rows.length) return -1;
    let best = -1;
    let distance = trainNumberMatchWindowMin + 1;
    rows.forEach((index) => {
      const delta = Math.abs(minuteOf(out[index]) - minute);
      if (delta < distance) {
        best = index;
        distance = delta;
      }
    });
    return distance <= trainNumberMatchWindowMin ? best : -1;
  };
  /* A FUTÁR IC/EC whose only number is its trip id is also filed under
     the id less its last digit (BKK_8624_67: 862), for a number of the
     train's own (ELVIRA) to find within the same window. Suburban and Sz
     ids stay whole: BKK_4541_108 is train 4541, not 454. */
  const looseNumber = (row) => {
    if (!BkkLib.isTrainRow(row)) return '';
    if (!/^(IC|EC|IR|RJX)$/i.test(String(row.label || '').trim())) return '';
    const fromId = BkkLib.trainNumberFromTripId(row.tripId);
    const direct = String(row.trainNumber || '').trim();
    if (!fromId || (direct && direct !== fromId)) return '';
    return BkkLib.trainNumberLooseFromTripId(row.tripId);
  };
  const ownNumber = (row) => BkkLib.isTrainRow(row)
    && !!String(row.trainNumber || '').trim()
    && BkkLib.rowSource(row) !== 'futar'
    && !BkkLib.suburbanLineLabel(row.label);
  /* Pairing by minute (branded/numbered, named IC, label) is for one
     departure seen twice. Two rows with train numbers of their own that
     differ are two trains: ELVIRA lists the whole station, so G44 4711 to
     Budapest-Déli leaves Kelenföld in the same minute as 8738 to Siófok. */
  const numbersOf = (row) => [BkkLib.rowTrainNumber(row), looseNumber(row)]
    .map(numberKey).filter(Boolean);
  /* Two trips of FUTÁR, of mavplusz.hu or of one timetable feed are two
     departures, whatever their label and minute: paired, one row would carry
     one's trip id under the other's headsign, or one of a line's two buses
     would be gone (Miskolc). The Volán and a city timetable can both have the
     same bus. */
  const feedOf = (row) => String((row && row.rt && row.rt.feed) || '');
  const otherTrain = (a, b) => {
    const ta = String((a && a.tripId) || '');
    const tb = String((b && b.tripId) || '');
    const source = BkkLib.rowSource(a);
    if (ta && tb && ta !== tb && source === BkkLib.rowSource(b) && (source === 'futar' || source === 'mavplusz'
      || (source === 'gtfs' && feedOf(a) && feedOf(a) === feedOf(b)))) return true;
    const x = numbersOf(a);
    const y = numbersOf(b);
    return !!x.length && !!y.length && !x.some((n) => y.indexOf(n) >= 0);
  };
  const brandedHost = (row) => BkkLib.isTrainRow(row)
    && !BkkLib.numberedRailBadge(row)
    && (BkkLib.suburbanLineLabel(row && row.label)
      || (!BkkLib.genericRailLabel(row && row.label) && String((row && row.label) || '').trim()));
  /* The kind a row's train is: ELVIRA's railKind, FUTÁR's label. FUTÁR's
     bare S is a személyvonat and ELVIRA's S a sebesvonat, so S, Sz, SV
     and Gy are one kind here; a number for a label is no kind at all. */
  const railKindOf = (row) => {
    const elvira = BkkLib.rowRole(row) === 'elvira';
    const k = String((elvira && row.railKind) || (row && row.label) || '').trim().toUpperCase().normalize('NFC');
    if (!k || /^\d+$/.test(k)) return '';
    return /^(S|SZ|SV|GY)$/.test(k) ? 'S' : k;
  };
  const terminusOf = (row) => String((BkkLib.rowRole(row) === 'elvira' ? row.end || row.head : row.head) || '').trim();
  /* An ELVIRA train the card would add stands for a host row with no
     number to pair by (an ad-hoc FUTÁR trip) only when both leave in the
     same minute, of the same kind, for the same terminus. */
  const sameTrain = (p, row) => BkkLib.isTrainRow(p) && minuteOf(p) === minuteOf(row)
    && !!railKindOf(p) && railKindOf(p) === railKindOf(row)
    && !!terminusOf(p) && BkkLib.nameEq(terminusOf(p), terminusOf(row))
    && !otherTrain(p, row);
  /* A train that does not run is no reason to strike out one that may be
     another: a host without a number of its own (an ad-hoc FUTÁR trip) is
     that train only when it goes to the same terminus. */
  const cancelledOther = (p, row) => !!row.canceled
    && !(numbersOf(p).length && numbersOf(row).length && !p.numberByMinute)
    && !(terminusOf(p) && BkkLib.nameEq(terminusOf(p), terminusOf(row)));
  /* Two trips of one line can leave in the same minute: byTime keeps
     every row under its label and minute, and a row pairs with the one
     of its own trip id, else one not paired yet, else any it may be. A
     host pairs only with one of its own source: a list of several sources
     is a merged one, whose rows are departures of their own. */
  const byTimePaired = new Set();
  const timeMatch = (tk, row, isHost) => {
    const rows = (byTime.get(tk) || []).filter((i) => !otherTrain(out[i], row)
      && !(isHost && BkkLib.rowSource(out[i]) !== BkkLib.rowSource(row)));
    const tid = String(row.tripId || '');
    const own = tid ? rows.find((i) => String(out[i].tripId || '') === tid) : undefined;
    if (own !== undefined) return own;
    const free = rows.find((i) => !byTimePaired.has(i));
    if (free !== undefined) return free;
    return rows.length ? rows[0] : -1;
  };
  /* skipUnmatched: an overlay-only row, dropped when nothing pairs it.
     asNew: the row added in its place when nothing does; it pairs as
     strictly as an overlay-only row, plus sameTrain. */
  const add = (row, skipUnmatched, asNew, isHost) => {
    const strict = skipUnmatched || !!asNew;
    if (!row || !departureStillDue(row.dep || row.sched)) return;
    const n = BkkLib.rowTrainNumber(row);
    const min = minuteOf(row);
    let numberMatch = n ? findNumberMatch(n, row) : -1;
    if (numberMatch < 0 && n && ownNumber(row)) numberMatch = findNumberMatch(n, row, byLoose);
    if (numberMatch >= 0) {
      overlay(out[numberMatch], row);
      return;
    }
    if (BkkLib.numberedRailBadge(row) && min) {
      const host = out.findIndex((p) => brandedHost(p) && minuteOf(p) === min
        && !otherTrain(p, row) && !cancelledOther(p, row));
      if (host >= 0) {
        overlay(out[host], row, true);
        registerNumber(n, host);
        return;
      }
    } else if (brandedHost(row) && min) {
      const numbered = out.findIndex((p) => BkkLib.numberedRailBadge(p) && minuteOf(p) === min
        && !otherTrain(p, row) && !cancelledOther(p, row));
      if (numbered >= 0) {
        overlay(out[numbered], row, true);
        registerNumber(n, numbered);
        return;
      }
    }
    /* Named IC (GÖCSEJ) vs generic FUTÁR IC at the same minute, when the
       train number on one side did not parse. Suburban G43/Z30 stay out.
       overlayOnly must not use this: GEMENC at the same minute would steal
       a FUTÁR IC and copy booking. Spec is trainNumber (+ minute). */
    if (!strict && BkkLib.isTrainRow(row) && min) {
      const namedIc = (r) => BkkLib.isTrainRow(r)
        && !BkkLib.suburbanLineLabel(r && r.label)
        && !BkkLib.genericRailLabel(r && r.label)
        && !/^\d+$/.test(String((r && r.label) || '').trim());
      const genericIc = (r) => BkkLib.isTrainRow(r) && BkkLib.genericRailLabel(r && r.label);
      let pair = -1;
      if (namedIc(row)) {
        pair = out.findIndex((p) => genericIc(p) && minuteOf(p) === min && !otherTrain(p, row));
      } else if (genericIc(row)) {
        pair = out.findIndex((p) => namedIc(p) && minuteOf(p) === min && !otherTrain(p, row));
      }
      if (pair >= 0) {
        overlay(out[pair], row);
        const pn = BkkLib.rowTrainNumber(out[pair]) || n;
        registerNumber(pn, pair);
        registerNumber(n, pair);
        return;
      }
    }
    /* overlayOnly must not pair by label+minute: two ICs at the same
       minute would copy booking onto the other FUTÁR train. Spec is
       trainNumber (byNum) plus branded/numbered pairing above. */
    const tk = timeOf(row);
    const timed = strict ? -1 : timeMatch(tk, row, isHost);
    if (timed >= 0) {
      overlay(out[timed], row);
      byTimePaired.add(timed);
      return;
    }
    if (skipUnmatched) return;
    if (asNew && BkkLib.isTrainRow(row) && min) {
      const same = out.findIndex((p) => sameTrain(p, row));
      if (same >= 0) {
        overlay(out[same], row);
        registerNumber(n, same);
        return;
      }
    }
    const idx = out.length;
    out.push(asNew || row);
    byTime.set(tk, (byTime.get(tk) || []).concat(idx));
    registerNumber(n, idx);
    registerNumber(looseNumber(row), idx, byLoose);
  };
  hosts.forEach((row) => add(row, false, null, true));
  extra.forEach((row) => {
    const own = addUnmatched ? addUnmatched(row) : null;
    add(row, overlayOnly && !own, own);
  });
  out.sort((a, b) => (a.dep || 0) - (b.dep || 0));
  const cap = Number(limit);
  return out.slice(0, (Number.isFinite(cap) && cap > 0) ? cap : 12);
}

register({
  /* The source of a trip id, by its prefix: '' for none. */
  tripIdSource(tripId) {
    const t = String(tripId || '');
    if (!t) return '';
    const m = t.match(SOURCE_PREFIX);
    return m ? m[1] : 'futar';
  },
  /* A trip id FUTÁR's own API knows (trip details, vehicles). */
  isFutarTripId(tripId) {
    return BkkLib.tripIdSource(tripId) === 'futar';
  },
  /* Every producer sets `source`; an object built elsewhere (a vehicle, a
     leg, a test's row) is read off its trip id. A coach position's own
     `source` ('volan') is not a row's. */
  rowSource(row) {
    if (!row) return '';
    return SOURCES.has(row.source) ? row.source : BkkLib.tripIdSource(row.tripId);
  },
  /* What a row stands for in the decisions that ask what kind of trip it
     is (coach GPS, the vehicle bucket, the shape, the rail pairing): a
     planner row (mavplusz) is a train as ELVIRA's are, and a coach or a
     city bus as the timetables' are; every other source is its own. */
  rowRole(row) {
    const source = BkkLib.rowSource(row);
    if (source !== 'mavplusz') return source;
    return String((row && row.vehicle) || '') === 'rail' ? 'elvira' : 'gtfs';
  },
  rowTrainNumber(row) {
    const direct = String((row && row.trainNumber) || '').trim();
    if (direct) return direct.replace(/^0+/, '') || direct;
    return BkkLib.trainNumberFromTripId(row && row.tripId);
  },
  /* One list from two sources' rows: the hosts', then each extra row on the
     host it is the same departure as (its colour, platform, booking, GPS,
     FUTÁR trip id fill the host's gaps), or as a row of its own. Sorted by
     departure, at most limit rows (12 without one). */
  mergeRows(hosts, extra, limit) {
    return combine(hosts || [], extra || [], limit, false, null);
  },
  /* The hosts with what an overlay source knows about the same departures
     (ELVIRA's booking and platform on FUTÁR's trains). An overlay row pairs
     only by train number, or numbered with branded (not by label and
     minute: GEMENC would land on a FUTÁR IC). One that pairs with no host
     is dropped, unless addUnmatched maps it to a row of its own (an ELVIRA
     train the destination's board confirms): that one also pairs as the
     same train (minute, kind, terminus) or is added. */
  overlayRows(hosts, overlay, limit, addUnmatched) {
    return combine(hosts || [], overlay || [], limit, true,
      typeof addUnmatched === 'function' ? addUnmatched : null);
  },
  /* One departure in the shape the card renders: display strings plus the raw
     epoch seconds, so the countdown can tick without refetching. */
  /* ctx: the card's stopId and destStopId, for the live feed's skipped-stop
     mark of a row asked by train number (realtime.js). */
  asRow(r, destName, lang, ctx) {
    BkkLib.applyRailBadge(r);
    const dep = r.dep;
    let type = String(r.rawType || r.vehicle || 'BUS').toUpperCase();
    if (type.indexOf('SUBURBAN') >= 0 || type === 'TRAIN' || type === 'RAILWAY') type = 'RAIL';
    let head = String(r.head || destName || '').trim();
    const plat = r.platform ? String(r.platform) : BkkLib.platformFromText(head);
    head = BkkLib.stripPlatform(head);
    const lat = Number(r.lat);
    const lon = Number(r.lon);
    const gps = BkkLib.mapGpsLatLon(lat, lon);
    const hasGps = !!gps;
    const shape = Array.isArray(r.shape) ? r.shape : undefined;
    /* Cancelled by ELVIRA (`canceled`, which a feed that does not know it
       leaves), or by the feed's answer on this row, else by what it said
       about the trip on an earlier poll (realtime.js). */
    const known = r.rtCanceled == null && r.rtSkipped == null && typeof BkkLib.rtKnownFlags === 'function'
      ? BkkLib.rtKnownFlags(r, null, ctx) : null;
    const canceled = !!r.canceled || (r.rtCanceled != null ? !!r.rtCanceled : !!(known && known.canceled));
    const skipped = !canceled && (r.rtSkipped != null ? !!r.rtSkipped : !!(known && known.skipped));
    return {
      type: type,
      icon: vehicleIcon(type),
      label: r.label,
      headsign: head,
      tripId: r.tripId || '',
      source: BkkLib.rowSource(r),
      depTs: dep || 0,
      schedTs: r.sched || dep || 0,
      attime: BkkLib.hm(r.sched || dep),
      predicted_attime: BkkLib.hm(dep),
      wheelchair: !!r.wheelchair,
      bikesAllowed: !!r.bikesAllowed,
      color: String(r.color || '').replace('#', ''),
      textcolor: String(r.text || r.textcolor || '').replace('#', ''),
      platform: plat || '',
      trainNumber: r.trainNumber || '',
      delay: Number(r.delay || 0),
      booking: !!r.booking,
      nationalPass: !!r.nationalPass,
      reservationFreeSection: !!r.reservationFreeSection,
      travelMin: r.travel,
      lat: hasGps ? gps[0] : null,
      lon: hasGps ? gps[1] : null,
      hasGps: hasGps,
      shape: shape,
      gtfs: r.gtfs || null,
      vehicle: r.vehicle || '',
      vehicleId: r.vehicleId || '',
      licensePlate: r.licensePlate || '',
      model: r.model || '',
      vehicleStatus: r.vehicleStatus || '',
      stopDistancePercent: r.stopDistancePercent,
      canceled,
      skipped,
      alerts: Array.isArray(r.alerts) ? r.alerts : [],
    };
  },
});
