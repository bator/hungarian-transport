import { BkkLib, register } from '../lib/core.js';
import './planner-board.js';
import './vehicles.js';

/* One name for a train on every card: the MÁV timetable's (ELVIRA), its line
   (G43, Z30) or its own name (TÓPART), with the number beside it. FUTÁR and
   Transitous call the same train "SZ 3522" or "InterCity 852"; the number in
   it finds the name ELVIRA gave that train (planner-board.js, trainLinesStored).
   Until ELVIRA has named it, the kind stands there as the MÁV card writes one. */
const KINDS = [
  ['IC', 'ic|intercity'], ['EC', 'ec|eurocity'], ['EN', 'en|euronight'], ['EX', 'ex'],
  ['RJX', 'rjx|railjet xpress'], ['RJ', 'rj|railjet'], ['IR', 'ir|interregio'],
  ['Gy', 'gy|gyors|gyorsvonat'], ['SV', 'sv|sebes|sebesvonat'],
  ['Sz', 's|sz|szemely|szemelyvonat'],
].map(([short, words]) => [short, new RegExp(`^(?:${words})(?:\\s+0*(\\d{2,6}))?$`)]);

/* {kind, number} of "SZ 3522" or a bare "IC"; null for a line or a name. */
const kindOf = (label) => {
  const s = String(label || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLowerCase().replace(/\s+/g, ' ');
  for (const [kind, re] of KINDS) {
    const m = s.match(re);
    if (m) return { kind, number: m[1] || '' };
  }
  return /^\d+$/.test(s) ? { kind: '', number: s.replace(/^0+/, '') } : null;
};

/* ELVIRA's answer is one call to MÁV per station pair: this many for one
   plan, and a train it did not list is not asked for again for a while. */
const ASK_PAIRS = 4;
const ASK_AGAIN_MS = 600000;
const ASK_MINUTES = [30, 480];
const askedAt = new Map();

/* The source's own words stay on the object: a name learned later, or taken
   back, is worked out from them and not from the last one shown. */
const ownOf = (item, text) => {
  if (!item.named) {
    item.named = { label: item.label, number: item.trainNumber || '', color: item.color, text: item[text] };
  }
  return item.named;
};
const wear = (item, text) => {
  const own = ownOf(item, text);
  const look = BkkLib.mavTrain(own.label, own.number, own.color, own.text);
  item.label = look.label;
  item.trainNumber = look.number;
  item.color = look.color;
  item[text] = look.text;
};

register({
  /* What a card shows for a train: {label, number, color, text}. */
  mavTrain(label, number, color, text) {
    const own = { label, number: String(number || ''), color, text };
    const said = kindOf(label);
    const shade = BkkLib.mavBadge(label, color, text);
    if (!said) return Object.assign(own, shade);
    const num = said.number || own.number;
    const line = num ? BkkLib.knownTrainLine(num) : '';
    /* A badge that is the number alone has it once. */
    if (line || said.kind) own.number = num;
    if (!line) return Object.assign(own, said.kind ? { label: said.kind } : null, shade);
    const badge = BkkLib.applyRailBadge({ label: line, color: '', vehicle: 'rail', rawType: 'RAIL' });
    const hex = (v) => String(v || '').replace('#', '');
    return Object.assign(own, { label: line }, badge.color
      ? { color: hex(badge.color), text: hex(badge.text) } : shade);
  },
  /* A board's trains, in place. */
  nameRows(rows) {
    rows.forEach((row) => {
      if (!BkkLib.isTrainRow(row)) return;
      /* A number read off a FUTÁR trip id may have a digit too many on a
         long-distance train (BKK_8624_67 is IC 862): another train's name. */
      const said = !row.named && kindOf(row.label);
      if (said && !said.number && !/^(Sz|)$/.test(said.kind) && BkkLib.rowSource(row) === 'futar'
        && String(row.trainNumber || '') === BkkLib.trainNumberFromTripId(row.tripId)
        && BkkLib.trainNumberLooseFromTripId(row.tripId)) return;
      wear(row, 'textcolor');
    });
    return rows;
  },
  /* The trains of itineraries, in place. */
  nameJourneys(journeys) {
    (journeys || []).forEach((journey) => ((journey && journey.legs) || []).forEach((leg) => {
      if (leg && leg.rail && !leg.walk) wear(leg, 'text');
    }));
  },
  /* Asks ELVIRA for the names of the itineraries' trains it has not listed
     yet, each at the station it is boarded at. True when it named any. */
  async askTrainNames(ix, hass, journeys, opts) {
    if (!BkkLib.hasElvira(hass)) return false;
    const now = Date.now();
    const pairs = new Map();
    (journeys || []).forEach((journey) => ((journey && journey.legs) || []).forEach((leg) => {
      const said = leg && leg.rail && leg.startMs ? kindOf((leg.named || leg).label) : null;
      const number = said ? said.number || leg.trainNumber : '';
      if (!number || BkkLib.knownTrainLine(number) != null || now - (askedAt.get(number) || 0) < ASK_AGAIN_MS) return;
      const key = `${leg.fromId || leg.from}>${leg.toId || leg.to}`;
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push({ leg, number, at: leg.startMs / 1000 });
    }));
    let named = false;
    for (const rides of [...pairs.values()].slice(0, ASK_PAIRS)) {
      const wanted = rides.filter((ride) => BkkLib.knownTrainLine(ride.number) == null);
      if (!wanted.length) continue;
      wanted.forEach((ride) => askedAt.set(ride.number, now));
      const { leg } = wanted[0];
      const at = Math.min(...wanted.map((ride) => ride.at)) - 300;
      const span = Math.ceil((Math.max(...wanted.map((ride) => ride.at)) - at) / 60) + 5;
      const answer = await BkkLib.elviraBoard(ix, hass, leg.fromId || '', leg.toId || '',
        Math.min(ASK_MINUTES[1], Math.max(ASK_MINUTES[0], span)), leg.to || '',
        { apiKey: opts && opts.apiKey, originName: leg.from || '', at });
      if (answer.error || !answer.rows.length) continue;
      BkkLib.rememberTrainLines(answer.rows);
      named = named || wanted.some((ride) => BkkLib.knownTrainLine(ride.number));
    }
    return named;
  },
});
