/* A card in Home Assistant's card editor. The editor builds a new card for
   every change made in its form, so each choice would start from an empty
   card that loads again; and a card with no stops picked has nothing on it
   that a layout, a theme or a map colour could change. Here: whether a card
   stands in the editor, the card it took the place of there, and the sample
   ride shown until stops are picked. */
import { BkkLib } from './lib/core.js';

const DIALOG = 'hui-dialog-edit-card';
/* The next card is in the editor within a moment of the last one; one that
   comes later is another edit's. */
const NEXT_MS = 1000;

/* Not a dashboard in edit mode: that one's cards are the real ones. */
export function inCardEditor(el) {
  for (let node = el; node; node = node.parentNode || node.host) {
    if (node.localName === DIALOG) return true;
  }
  return false;
}

/* The last card of each tag in the editor. */
const last = new Map();

/* The card this one replaces in the editor, or null. */
export function previewBefore(card) {
  const before = last.get(card.localName);
  last.set(card.localName, card);
  return before && before !== card ? before : null;
}

export function previewGone(card) {
  if (last.get(card.localName) !== card) return;
  setTimeout(() => {
    if (last.get(card.localName) === card && !card.isConnected) last.delete(card.localName);
  }, NEXT_MS);
}

/* Real rides of 2027-01-01, their routes thinned out (encoded polylines). */
const TRAM = 'm}z`H}yksBkW|A_KxBkIjFeQdR{HpJ_S|[mJhNuAvC';
const RIDES = {
  bkk: {
    from: ['sample_from', 'Rákóczi tér M'], to: ['sample_to', 'Nyugati pályaudvar M'], line: TRAM,
    rides: [['4', 'Széll Kálmán tér M', 8], ['6', 'Széll Kálmán tér M', 8]],
    look: { rawType: 'TRAM', color: 'ffd800', text: '000000', wheelchair: true },
  },
  mav: {
    from: ['sample_from', 'Székesfehérvár'], to: ['sample_to', 'Budapest-Kelenföld'],
    line: 'sn~~G}rmoBoOmcAtBkj@fKsYn_AqyAvKka@zDaf@si@mgNcIsh@ucDarKwiEizJwjOwdR}Xkh@o`I{lTi`@woDa{AygCyDa^aKmiHk{AitFuS}JynAzHkdCruA_Yl`@ys@bF',
    rides: [['S36', 'Kőbánya-Kispest', 54], ['G43', 'Budapest-Déli', 42]],
    look: { rawType: 'RAIL', bikesAllowed: true },
  },
  volan: {
    from: ['sample_from', 'Veszprém, autóbusz-állomás'], to: ['sample_to', 'Balatonfüred, Arany Csillag'],
    line: '_jm~G_xilBcCYPxAvFbBbLoBzEbMpo@}IzX}L`DpAb_@eUvf@iPhy@a_@zJnDty@l}@dWdGlq@kBzaA`p@nFOfEaDtPe`@pGyFhgAwBvRhE|X_MzLbFbIrT|QnJjI}Da@_UrJwT~KgL`XmCKyAbW{TzIuTzO_TfGzSjBpbAlAzJ`Nl\\di@ff@~C|LDdTjAjIbMh_@xInI',
    rides: [['7350', 'Balatonfüred, autóbusz-állomás', 33], ['7346', 'Balatonfüred, autóbusz-állomás', 40], ['1806', 'Szombathely, autóbusz-állomás', 23]],
    look: { rawType: 'BUS', color: 'f6ac00', text: '152b32' },
  },
  helyi: {
    from: ['sample_from', 'Rét utca'], to: ['sample_to', 'Uránváros'], line: 'gndxGm`fnBhAvFpRzpA?tI_Bbm@zB~f@CfCi@`Di@nA}FlEPlIUr@[XwAUC{A',
    rides: [['4', 'Uránváros', 9], ['4Y', 'Uránváros', 9]],
    look: { rawType: 'BUS', color: '2fb457', text: 'ffffff', wheelchair: true },
  },
};
/* Minutes from now: one between any two look-aheads, and any two walks, that
   the editor offers, so that each lists other ones. The second is late. */
const LEAVES = [2, 4, 7, 9, 13, 18, 45, 75, 110, 160, 220, 320, 440];

const WALK = ['', '', ''];
const TRIP = {
  from: ['BKK_CS007896', 'Kelenföld vasútállomás'], to: ['BKK_005510033', 'Budapest-Nyugati'],
  /* minutes, metres on foot, line, [label, colour, text], headsign, its end */
  legs: [
    [10, 0, 'sju`Hu}asBr@{OXwOIiJg@iIuD_Y}Ikh@sAcHwAiE{DwFwEyDyn@oPkF}B_DkCoBmC{Sub@yByCyB_CcQuK{BaCgGiNmP{k@uAkIy@uI', ['M4', '4ca22f', 'ffffff'], 'Keleti pályaudvar', 'Rákóczi tér'],
    [2, 129, '{|z`H_blsB\\nCi@LEdB', WALK, '', 'Rákóczi tér M'],
    [8, 0, TRAM, ['4', 'ffd800', '000000'], 'Széll Kálmán tér M', 'Nyugati pályaudvar M'],
    [3, 145, 'ij~`H_|hsBg@j@Gw@d@{@_@m@NU_@u@', WALK, '', 'Budapest-Nyugati'],
  ],
  waits: [0, 0, 1, 0],
};

/* The minute the sample counts from: always this one, or the rides would
   slip past the walk times that LEAVES tells apart. */
const sampleStart = () => Math.floor(Date.now() / 60000) * 60000;

const line = (points) => BkkLib.decodePolyline(points);

/* A mode's sample ride. From the stop where it ends, when that is the origin
   picked, it goes the other way: to where it began, as do its lines. */
function rideOf(mode, origin) {
  const ride = RIDES[mode];
  const { from, to, rides } = ride;
  const way = line(ride.line);
  if (!origin || BkkLib.norm(origin) !== BkkLib.norm(to[1])) return { ...ride, way };
  return { ...ride, from: to, to: from, way: way.reverse(), rides: rides.map(([label, , travel]) => [label, from[1], travel]) };
}

/* The config's stop pair of a sample: `of` is a departure card's mode, or
   'all' for the planner; `origin` is the stop picked so far, if any. */
export function samplePair(of, origin) {
  const { from, to, legs, way = line(legs[0][2]).concat(line(legs[legs.length - 1][2])) } = of === 'all' ? TRIP : rideOf(of, origin);
  const [a, b] = [way[0], way[way.length - 1]];
  return {
    stopId: from[0], stopName: from[1], stopLat: a[0], stopLon: a[1],
    destKey: BkkLib.norm(to[1]), destName: to[1], destStopId: to[0], destLat: b[0], destLon: b[1],
  };
}

/* A sample's departures as the sources list them. */
export function sampleRows(mode, minutesAfter, origin) {
  const { rides, look, way: shape } = rideOf(mode, origin);
  const now = sampleStart() / 1000;
  return LEAVES.filter((min) => min <= minutesAfter).map((min, i) => {
    const [label, head, travel] = rides[i % rides.length];
    const dep = now + min * 60;
    const late = i === 1 ? 120 : 0;
    return Object.assign({ label, head, travel, dep, sched: dep - late, delay: late, shape }, look);
  });
}

/* The route of its next one, as rideMap answers. */
export function sampleRide(mode, origin) {
  const { way: shape } = rideOf(mode, origin);
  return { shape, approx: false, board: shape[0], alight: shape[shape.length - 1] };
}

/* The planner's sample: a journey with a change, as its planner answers. */
export function sampleJourney() {
  const startMs = sampleStart() + 6 * 60000;
  let at = startMs;
  let from = TRIP.from[1];
  const legs = TRIP.legs.map(([minutes, meters, points, [label, color, text], headsign, to], i) => {
    const shape = line(points);
    const [a, b] = [shape[0], shape[shape.length - 1]];
    const waitMin = TRIP.waits[i];
    at += waitMin * 60000;
    const leg = {
      walk: !label, startMs: at, endMs: at + minutes * 60000, minutes, meters, label, headsign, color, text, from, to,
      waitMin, tripId: '', shape, fromLat: a[0], fromLon: a[1], toLat: b[0], toLon: b[1], alerts: [],
    };
    at = leg.endMs;
    from = to;
    return leg;
  });
  const sum = (list) => list.reduce((n, v) => n + v, 0);
  return {
    durationMin: (at - startMs) / 60000, walkMin: sum(legs.filter((l) => l.walk).map((l) => l.minutes)),
    waitMin: sum(TRIP.waits), transfers: 1, startMs, endMs: at, legs,
  };
}
