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

/* What a row or a leg says of its train: {numbers, guessed, slow, head}, null
   for a line or a name. guessed: the number is only read off a FUTÁR trip id,
   by a rule of thumb, and may be another train's (BKK_87141 is not the 8714 to
   Siófok). A long-distance train has two readings then: the id may have a
   digit too many (BKK_8624_67 is IC 862). */
const readingOf = (item) => {
  const own = item.named || item;
  const said = kindOf(own.label);
  if (!said) return null;
  const number = said.number || String((item.named ? own.number : item.trainNumber) || '');
  if (said.number || !number || BkkLib.rowSource(item) !== 'futar'
    || number !== BkkLib.trainNumberFromTripId(item.tripId)) {
    return { numbers: number ? [number] : [], guessed: false };
  }
  const slow = /^(Sz|)$/.test(said.kind);
  return {
    numbers: [number, slow ? '' : BkkLib.trainNumberLooseFromTripId(item.tripId)].filter(Boolean),
    guessed: true,
    slow,
    head: String(item.headsign || ''),
  };
};

/* What ELVIRA said of the train's number: {label, ts, end}, null for
   nothing. A guessed number is the train's only where ELVIRA's ends where
   this one goes, and is no stopping train (G43) for a long-distance one. */
const heardOf = (n, reading) => {
  const entry = BkkLib.knownTrain(n);
  if (!entry || !reading.guessed) return entry;
  if (!entry.end || !BkkLib.nameEq(entry.end, reading.head)) return null;
  return !reading.slow && BkkLib.suburbanLineLabel(entry.label) ? null : entry;
};

/* The one number of the train ELVIRA has a name for: {number, label}. */
const namedBy = (reading) => {
  const hits = ((reading && reading.numbers) || [])
    .map((n) => ({ number: n, label: (heardOf(n, reading) || {}).label }))
    .filter((hit) => hit.label);
  return hits.length === 1 ? hits[0] : null;
};

/* ELVIRA's answer is a station's whole board: one call for each station
   trains are boarded at, this many a round. A name is asked for again once
   it is a week old: a new timetable may give the number to another line. A
   train the answer did not name waits an hour, one whose call failed a minute. */
const ASK_STATIONS = 4;
const ASK_ANSWERED_MS = 3600000;
const ASK_FAILED_MS = 60000;
const RENEW_MS = 7 * 86400000;
/* The station's board is the same request for any window: a long one names
   the trains the cards will list next, too. */
const ASK_MINUTES = [180, 480];
/* Of trains boarded at one station, so many destinations are tried until
   one has a station code. */
const ASK_DESTS = 3;
/* A train number's next turn, and the round that is asking for it now. */
const nextAsk = new Map();
const asking = new Map();

/* One station's trains. Every one of them has its answer with it. */
const askStation = async (ix, hass, boarded, opts) => {
  const first = Math.min(...boarded.map((train) => train.at));
  const trains = boarded.filter((train) => train.at - first <= (ASK_MINUTES[1] - 10) * 60);
  const at = first - 300;
  const span = Math.ceil((Math.max(...trains.map((train) => train.at)) - at) / 60) + 5;
  const minutes = Math.min(ASK_MINUTES[1], Math.max(ASK_MINUTES[0], span));
  const { from } = trains[0];
  const dests = [...new Map(trains.map(({ to }) => [to.id || to.name, to])).values()].slice(0, ASK_DESTS);
  let answer = { rows: [], error: 'no_code' };
  try {
    for (const to of dests) {
      answer = await BkkLib.elviraBoard(ix, hass, from.id, to.id, minutes, to.name,
        { apiKey: opts && opts.apiKey, originName: from.name, at });
      if (answer.error !== 'no_code') break;
    }
  } catch (_e) {
    answer = { rows: [], error: 'elvira_call_failed' };
  }
  /* Without the destination's board (dest_error) the trains are still the
     station's, by their names. */
  if (answer.rows.length) BkkLib.rememberTrainLines(answer.rows);
  const answered = answer.rows.length || !answer.error || answer.error === 'no_code';
  const next = Date.now() + (answered ? ASK_ANSWERED_MS : ASK_FAILED_MS);
  trains.forEach((train) => train.numbers.forEach((n) => nextAsk.set(n, next)));
};

/* A leg that runs abroad from end to end: its "IC 852" is not MÁV's. */
const abroad = (leg) => [leg.fromId, leg.toId].every((id) => /^(?!hu[-_])[a-z]{2}[-_]/i.test(String(id || '')));
const isTrainLeg = (leg) => !!leg && !!leg.rail && !leg.walk && !abroad(leg);

/* The source's own words stay on the object: a name learned later, or taken
   back, is worked out from them and not from the last one shown. True when
   the train is called otherwise than before. */
const wear = (item, text) => {
  const was = item.label;
  if (!item.named) {
    item.named = { label: item.label, number: item.trainNumber || '', color: item.color, text: item[text] };
  }
  const own = item.named;
  const hit = namedBy(readingOf(item));
  const look = BkkLib.mavTrain(own.label, hit ? hit.number : own.number, own.color, own.text, hit ? hit.label : '');
  item.label = look.label;
  item.trainNumber = look.number;
  item.color = look.color;
  item[text] = look.text;
  return item.label !== was;
};

register({
  /* What a card shows for a train: {label, number, color, text}. `line`: the
     name ELVIRA gave it, looked up by its number when left out. */
  mavTrain(label, number, color, text, line) {
    const own = { label, number: String(number || ''), color, text };
    const said = kindOf(label);
    const shade = BkkLib.mavBadge(label, color, text);
    if (!said) return Object.assign(own, shade);
    const num = said.number || own.number;
    if (line === undefined) line = num ? BkkLib.knownTrainLine(num) : '';
    /* A badge that is the number alone keeps the source's: the cards write
       it once (_trainNum). */
    if (line || said.kind) own.number = num;
    if (!line) return Object.assign(own, said.kind ? { label: said.kind } : null, shade);
    const badge = BkkLib.applyRailBadge({ label: line, color: '', vehicle: 'rail', rawType: 'RAIL' });
    const hex = (v) => String(v || '').replace('#', '');
    return Object.assign(own, { label: line }, badge.color
      ? { color: hex(badge.color), text: hex(badge.text) } : shade);
  },
  /* A board's trains, in place. */
  nameRows(rows) {
    rows.forEach((row) => { if (BkkLib.isTrainRow(row)) wear(row, 'textcolor'); });
    return rows;
  },
  /* The trains of itineraries, in place. True when one is called otherwise
     than before. */
  nameJourneys(journeys) {
    return (journeys || []).flatMap((journey) => (journey && journey.legs) || [])
      .filter(isTrainLeg).map((leg) => wear(leg, 'text')).some(Boolean);
  },
  /* The itineraries' trains, as askTrainNames takes them. */
  journeyTrains(journeys) {
    return (journeys || []).flatMap((journey) => (journey && journey.legs) || [])
      .filter((leg) => isTrainLeg(leg) && leg.startMs)
      .map((leg) => Object.assign({ numbers: [] }, readingOf(leg), {
        at: leg.startMs / 1000,
        from: { id: leg.fromId || '', name: leg.from || '' },
        to: { id: leg.toId || '', name: leg.to || '' },
      }));
  },
  /* A board's trains from one stop to another, the same. */
  rowTrains(rows, from, to) {
    return (rows || []).filter((row) => BkkLib.isTrainRow(row) && row.depTs)
      .map((row) => Object.assign({ numbers: [] }, readingOf(row), { at: Number(row.schedTs || row.depTs), from, to }));
  },
  /* Asks ELVIRA for the names of the trains it has not listed yet, or long
     ago, each at the station it is boarded at. Trains another card is asking
     for are waited for. True when one is called otherwise than before. */
  async askTrainNames(ix, hass, trains, opts) {
    if (!BkkLib.hasElvira(hass)) return false;
    const now = Date.now();
    const settled = (train) => train.numbers.some((n) => {
      const entry = heardOf(n, train);
      return !!entry && now - entry.ts < RENEW_MS;
    });
    const nameOf = (train) => (namedBy(train) || {}).label || '';
    const open = trains.filter((train) => train.numbers.length > 0 && !settled(train));
    const before = open.map(nameOf);
    const rounds = new Set();
    const stations = new Map();
    open.forEach((train) => {
      const round = train.numbers.map((n) => asking.get(n)).find(Boolean);
      if (round) { rounds.add(round); return; }
      if (train.numbers.every((n) => (nextAsk.get(n) || 0) > now)) return;
      const key = train.from.id || train.from.name;
      if (!stations.has(key)) stations.set(key, []);
      stations.get(key).push(train);
    });
    const turn = [...stations.values()].slice(0, ASK_STATIONS);
    if (turn.length) {
      const numbers = turn.flat().flatMap((train) => train.numbers);
      const round = (async () => {
        for (const boarded of turn) await askStation(ix, hass, boarded, opts);
      })().finally(() => numbers.forEach((n) => asking.delete(n)));
      numbers.forEach((n) => asking.set(n, round));
      rounds.add(round);
    }
    if (!rounds.size) return false;
    await Promise.all(rounds);
    return open.some((train, i) => nameOf(train) !== before[i]);
  },
});
