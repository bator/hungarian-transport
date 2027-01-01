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

/* The numbers a row's train may have: one, or two where it is read off a
   FUTÁR trip id, which may have a digit too many on a long-distance train
   (BKK_8624_67 is IC 862). The one ELVIRA lists is the train's. */
const numbersOf = (row) => {
  const own = row.named || row;
  const said = kindOf(own.label);
  if (!said) return [];
  const number = said.number || String((row.named ? own.number : row.trainNumber) || '');
  const loose = !row.named && !said.number && !/^(Sz|)$/.test(said.kind) && BkkLib.rowSource(row) === 'futar'
    && number === BkkLib.trainNumberFromTripId(row.tripId) ? BkkLib.trainNumberLooseFromTripId(row.tripId) : '';
  return [number, loose].filter(Boolean);
};

/* ELVIRA has listed the train. Of two numbers only one with a name of its own
   tells: a stopping train (G43, or none) is not the long-distance one meant. */
const heard = (n, numbers) => {
  const line = BkkLib.knownTrainLine(n);
  return numbers.length > 1 ? !!line && !BkkLib.suburbanLineLabel(line) : line != null;
};

/* ELVIRA's answer is a station's whole board: one call for each station
   trains are boarded at, this many at a time, and a train it did not list is not asked for again for a while. */
const ASK_STATIONS = 4;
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
      const numbers = numbersOf(row);
      if (numbers.length > 1) {
        const known = numbers.filter((n) => heard(n, numbers));
        if (known.length !== 1) return;
        row.trainNumber = known[0];
      }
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
  /* The itineraries' trains, as askTrainNames takes them. */
  journeyTrains(journeys) {
    return (journeys || []).flatMap((journey) => ((journey && journey.legs) || [])
      .filter((leg) => leg && leg.rail && !leg.walk && leg.startMs)
      .map((leg) => ({
        numbers: numbersOf(leg),
        at: leg.startMs / 1000,
        from: { id: leg.fromId || '', name: leg.from || '' },
        to: { id: leg.toId || '', name: leg.to || '' },
      })));
  },
  /* A board's trains from one stop to another, the same. */
  rowTrains(rows, from, to) {
    return (rows || []).filter((row) => BkkLib.isTrainRow(row) && row.depTs)
      .map((row) => ({ numbers: numbersOf(row), at: Number(row.schedTs || row.depTs), from, to }));
  },
  /* Asks ELVIRA for the names of the trains it has not listed yet, each at
     the station it is boarded at. True when it named any. */
  async askTrainNames(ix, hass, trains, opts) {
    if (!BkkLib.hasElvira(hass)) return false;
    const now = Date.now();
    const unknown = (train) => train.numbers.length > 0
      && !train.numbers.some((n) => heard(n, train.numbers));
    const stations = new Map();
    trains.forEach((train) => {
      if (!unknown(train) || train.numbers.every((n) => now - (askedAt.get(n) || 0) < ASK_AGAIN_MS)) return;
      const key = train.from.id || train.from.name;
      if (!stations.has(key)) stations.set(key, []);
      stations.get(key).push(train);
    });
    let named = false;
    for (const boarded of [...stations.values()].slice(0, ASK_STATIONS)) {
      const wanted = boarded.filter(unknown);
      if (!wanted.length) continue;
      wanted.forEach((train) => train.numbers.forEach((n) => askedAt.set(n, now)));
      const { from, to } = wanted[0];
      const at = Math.min(...wanted.map((train) => train.at)) - 300;
      const span = Math.ceil((Math.max(...wanted.map((train) => train.at)) - at) / 60) + 5;
      const answer = await BkkLib.elviraBoard(ix, hass, from.id, to.id,
        Math.min(ASK_MINUTES[1], Math.max(ASK_MINUTES[0], span)), to.name,
        { apiKey: opts && opts.apiKey, originName: from.name, at });
      if (answer.error || !answer.rows.length) continue;
      BkkLib.rememberTrainLines(answer.rows);
      named = named || wanted.some((train) => !unknown(train));
    }
    return named;
  },
});
