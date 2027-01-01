/* The journey plan (src/lib/journey-plan.js), straight from src/: one stop
   pair on a fake planner and a clock the test moves, no card, DOM or Home
   Assistant. The planner's answers wait until the test releases them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BkkLib } from './src/lib/core.js';
import './src/lib/futar.js';
import './src/lib/services.js';
import './src/lib/journey.js';
import { generation } from './src/lib/generation.js';
import { NOW_PLAN_STALE_MS, journeyPlan } from './src/lib/journey-plan.js';

const T0 = Date.UTC(2026, 10, 10, 7, 0);
const PAIR = {
  origin: { id: 'BKK_A', name: 'Alpha', lat: 47.5, lon: 19.0 },
  dest: { id: 'BKK_B', name: 'Beta', lat: 47.6, lon: 19.1 },
  horizon: 60,
};
const SWAPPED = { origin: PAIR.dest, dest: PAIR.origin, horizon: 60 };
const DEPART = { mode: 'depart', at: T0 + 3600e3 };
const ride = (label) => ({ durationMin: 20, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label }] });
const settle = () => new Promise((r) => setTimeout(r, 0));

/* A plan on a fake planner: every call is logged and answered by the test
   (answer(i, value) or fail(i)), shapes resolve at once. */
function setup() {
  const clock = { now: T0 };
  const calls = [];
  const changes = [];
  const pending = (kind, args) => new Promise((resolve, reject) => {
    calls.push({ kind, args, resolve, reject });
  });
  const shaped = [];
  const plan = journeyPlan({
    planner: {
      now: (pair) => pending('now', [pair]),
      at: (pair, when) => pending('at', [pair, when]),
      shapes: async (journey) => { shaped.push(journey); },
    },
    now: () => clock.now,
    changed: (part) => changes.push(part),
  });
  const answer = async (i, value) => { calls[i].resolve(value); await settle(); };
  const fail = async (i) => { calls[i].reject(new Error('down')); await settle(); };
  return { plan, clock, calls, changes, shaped, answer, fail };
}

test('generation: a bump makes every earlier token stale, the current one is not', () => {
  const g = generation();
  const first = g.token();
  assert.equal(g.stale(first), false);
  const second = g.bump();
  assert.equal(g.stale(first), true);
  assert.equal(g.stale(second), false);
  assert.equal(g.token(), second);
});

test('now: a reload plans once per pair and horizon; the answer lands with its shapes', async () => {
  const { plan, calls, changes, shaped, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  plan.consider(PAIR);
  assert.equal(calls.length, 1, 'a plan already running is not asked for again');
  assert.deepEqual(calls[0].args, [PAIR]);
  assert.equal(plan.loading, true);
  /* A new look-ahead is another plan, even while one runs. */
  plan.consider(Object.assign({}, PAIR, { horizon: 240 }));
  assert.equal(calls.length, 2);
  const j = ride('7');
  await answer(1, j);
  assert.equal(plan.shown, j);
  assert.equal(plan.loading, false);
  assert.deepEqual(shaped, [j]);
  assert.deepEqual(changes, ['card', 'journey']);
  /* Planned and on screen: nothing to ask until the next reload. */
  plan.consider(Object.assign({}, PAIR, { horizon: 240 }));
  assert.equal(calls.length, 2);
});

test('now: the board settling after the plan answered asks nothing more, the next reload does', async () => {
  for (const end of ['none', 'down']) {
    const { plan, calls, answer, fail } = setup();
    plan.begin();
    plan.consider(PAIR);
    if (end === 'none') await answer(0, null);
    else await fail(0);
    plan.consider(PAIR);
    assert.equal(calls.length, 1, `no second plan after ${end}`);
    assert.equal(plan.failed, end === 'down');
    plan.begin();
    plan.consider(PAIR);
    assert.equal(calls.length, 2, `a reload plans again after ${end}`);
  }
});

test('a change of the card’s language plans again, once, and only what was planned', async () => {
  const { plan, calls, answer } = setup();
  const hu = Object.assign({ lang: 'hu' }, PAIR);
  const en = Object.assign({ lang: 'en' }, PAIR);
  plan.relang(en);
  assert.equal(calls.length, 0, 'nothing planned yet: the reload asks');
  plan.begin();
  plan.consider(hu);
  await answer(0, null);
  plan.relang(hu);
  assert.equal(calls.length, 1, 'the same language');
  plan.relang(en);
  plan.relang(en);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, [en]);
  const j = ride('7');
  await answer(1, j);
  plan.relang(hu);
  assert.equal(plan.shown, j, 'the plan on screen stays until the new one lands');
  /* A chosen time's itineraries too. */
  plan.setWhen(DEPART);
  plan.begin();
  plan.consider(hu);
  await answer(3, [j]);
  plan.relang(en);
  assert.deepEqual(calls.slice(3).map((c) => [c.kind, c.args[0].lang]), [['at', 'hu'], ['at', 'en']]);
});

test('an answer in the old language after a language change is dropped', async () => {
  const hu = { ...PAIR, lang: 'hu' };
  const en = { ...PAIR, lang: 'en' };
  for (const when of [null, DEPART]) {
    const found = (j) => (when ? [j] : j);
    /* The old one answers, or fails, before the new one or after it. */
    for (const old of [found(ride('hu')), new Error('timeout')]) {
      for (const order of [[0, 1], [1, 0]]) {
        const { plan, answer, fail } = setup();
        if (when) plan.setWhen(when);
        plan.begin();
        plan.consider(hu);
        plan.relang(en);
        const said = ride('en');
        for (const i of order) {
          if (i) await answer(1, found(said));
          else if (old instanceof Error) await fail(0, old);
          else await answer(0, old);
          if (!i && order[0] === 0) {
            assert.deepEqual([plan.shown, plan.loading, plan.failed], [null, true, false]);
          }
        }
        assert.deepEqual([plan.shown, plan.loading, plan.failed], [said, false, false]);
      }
    }
  }
});

test('now: a stop pair is required', () => {
  const { plan, calls } = setup();
  plan.consider({ origin: { id: '' }, dest: { id: 'B', name: 'Beta' }, horizon: 60 });
  plan.consider({ origin: { id: 'A' }, dest: { id: 'B', name: '' }, horizon: 60 });
  assert.equal(calls.length, 0);
  assert.equal(plan.loading, false);
});

test('now: the plan goes stale after five minutes and asks for a reload', async () => {
  const { plan, clock, calls, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  await answer(0, ride('7'));
  assert.equal(plan.stale, false);
  assert.equal(plan.wantsReload(false), false, 'a plan on screen is no reason to reload');
  clock.now += NOW_PLAN_STALE_MS;
  assert.equal(plan.stale, false);
  clock.now += 1;
  assert.equal(plan.stale, true);
  assert.equal(plan.wantsReload(true), true);
  /* The reload plans the same pair again. */
  plan.begin();
  assert.equal(plan.stale, false);
  plan.consider(PAIR);
  assert.equal(calls.length, 2);
});

test('now: the plan on screen stays while the same pair plans again, until the new one lands', async () => {
  const { plan, calls, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  const first = ride('FIRST');
  await answer(0, first);
  plan.begin();
  assert.equal(plan.shown, first, 'held over by the reload');
  plan.consider(PAIR);
  assert.equal(calls.length, 2, 'one plan per reload');
  assert.equal(plan.shown, first, 'held over while the new plan runs');
  assert.equal(plan.loading, true);
  const second = ride('SECOND');
  await answer(1, second);
  assert.equal(plan.shown, second);
  /* A replan that finds no route leaves nothing: the held plan is old. */
  plan.begin();
  plan.consider(PAIR);
  await answer(2, null);
  assert.equal(plan.shown, null);
});

test('now: a failed replan drops the held plan and stops loading', async () => {
  const { plan, fail, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  await answer(0, ride('7'));
  plan.begin();
  plan.consider(PAIR);
  await fail(1);
  assert.equal(plan.shown, null);
  assert.equal(plan.loading, false);
});

test('now: a failed plan says so until something else is planned', async () => {
  const { plan, calls, fail, answer } = setup();
  const failNow = async () => {
    plan.begin();
    plan.consider(PAIR);
    await fail(calls.length - 1);
    assert.equal(plan.failed, true);
  };
  await failNow();
  plan.begin();
  assert.equal(plan.failed, false, 'a reload asks again');
  plan.consider(PAIR);
  await answer(calls.length - 1, null);
  assert.equal(plan.failed, false, 'no route is an answer');
  await failNow();
  plan.setWhen(DEPART);
  assert.equal(plan.failed, false, 'another time');
  plan.setWhen({ mode: 'now', at: 0 });
  await failNow();
  plan.reset();
  assert.equal(plan.failed, false, 'another pair');
});

test('now: Most pressed again holds the plan on screen; a chosen time does not', async () => {
  const { plan, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  const j = ride('7');
  await answer(0, j);
  plan.setWhen({ mode: 'now', at: 0 });
  assert.equal(plan.shown, j);
  plan.setWhen(DEPART);
  assert.equal(plan.shown, null);
  plan.setWhen({ mode: 'now', at: 0 });
  assert.equal(plan.shown, null, 'nothing was planned for now since');
});

test('a new pair drops the plan, and the old pair\'s answer when it comes', async () => {
  const { plan, calls, changes, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  const token = plan.pairToken();
  plan.reset();
  assert.equal(plan.samePair(token), false);
  assert.equal(plan.loading, false);
  plan.begin();
  plan.consider(SWAPPED);
  await answer(0, ride('OLD'));
  assert.equal(plan.shown, null, 'the old pair\'s answer is not used');
  assert.deepEqual(changes, []);
  const fresh = ride('NEW');
  await answer(1, fresh);
  assert.equal(plan.shown, fresh);
  assert.equal(calls.length, 2);
});

test('a reload of the same pair drops the last run\'s answer but keeps the pair', async () => {
  const { plan, calls, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  const token = plan.pairToken();
  plan.begin();
  assert.equal(plan.samePair(token), true);
  plan.consider(PAIR);
  await answer(0, ride('LATE'));
  assert.equal(plan.shown, null);
  assert.equal(plan.loading, true, 'this run is still planning');
  await answer(1, ride('NOW'));
  assert.equal(plan.shown.legs[0].label, 'NOW');
  assert.equal(calls.length, 2);
});

test('a plan made by the journey map is the one on screen, held over too', async () => {
  const { plan, answer } = setup();
  plan.begin();
  plan.consider(PAIR);
  await answer(0, ride('7'));
  plan.begin();
  const map = ride('MAP');
  plan.adopt(map);
  assert.equal(plan.shown, map);
});

test('a chosen time plans its itineraries once, opens the first and does not go stale', async () => {
  const { plan, clock, calls, changes, answer } = setup();
  plan.setWhen(DEPART);
  plan.begin();
  plan.consider(PAIR);
  assert.equal(plan.timed, true);
  assert.equal(calls[0].kind, 'at');
  assert.deepEqual(calls[0].args, [PAIR, DEPART]);
  assert.deepEqual(changes, ['journey'], 'the box says it is searching');
  const list = [ride('A'), ride('B')];
  await answer(0, list);
  assert.equal(plan.list, list);
  assert.equal(plan.openIndex, 0);
  assert.equal(plan.shown, list[0]);
  plan.consider(PAIR);
  plan.openItinerary(-1);
  assert.equal(plan.shown, null, 'all folded');
  plan.consider(PAIR);
  assert.equal(calls.length, 1, 'planned: neither a repeat nor a folded list asks again');
  clock.now += 3 * NOW_PLAN_STALE_MS;
  assert.equal(plan.stale, false);
  assert.equal(plan.wantsReload(false), false, 'its itineraries are still the answer');
  plan.openItinerary(1);
  assert.equal(plan.shown, list[1]);
});

test('a chosen time with no route found is done; another time plans again', async () => {
  const { plan, calls, answer } = setup();
  plan.setWhen(DEPART);
  plan.begin();
  plan.consider(PAIR);
  await answer(0, []);
  assert.equal(plan.failed, false);
  assert.equal(plan.wantsReload(false), false);
  plan.consider(PAIR);
  assert.equal(calls.length, 1);
  plan.setWhen({ mode: 'arrive', at: DEPART.at });
  plan.begin();
  plan.consider(PAIR);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args[1], { mode: 'arrive', at: DEPART.at });
});

test('a chosen time whose search failed says so and asks again on the next reload', async () => {
  const { plan, calls, fail, answer } = setup();
  plan.setWhen(DEPART);
  plan.begin();
  plan.consider(PAIR);
  await fail(0);
  assert.equal(plan.failed, true);
  assert.equal(plan.loading, false);
  assert.deepEqual(plan.list, []);
  assert.equal(plan.wantsReload(false), true);
  plan.consider(PAIR);
  assert.equal(calls.length, 2);
  await answer(1, [ride('A')]);
  assert.equal(plan.failed, false);
});

test('nothing planned or on screen: a reload is wanted', () => {
  const { plan } = setup();
  assert.equal(plan.wantsReload(false), true);
  assert.equal(plan.wantsReload(true), false, 'board rows on screen are an answer too');
});

test('FUTÁR plan-trip: both ends as places, the request\'s own parameters; null without a place or FUTÁR', async () => {
  const keep = { planPlace: BkkLib.planPlace, fetch: BkkLib.fetch };
  const asked = [];
  BkkLib.planPlace = async (_key, stop) => (stop.name === 'Nowhere' ? '' : `${stop.name}::1,2`);
  BkkLib.fetch = async (key, path, params, viaKey) => {
    asked.push({ key, path, params, viaKey });
    return { data: {} };
  };
  try {
    const got = await BkkLib.futarPlanTrip('k', { name: 'Alpha' }, { name: 'Beta' }, { numItineraries: '6' });
    assert.deepEqual(got, { data: {} });
    assert.deepEqual(asked, [{
      key: 'k',
      path: 'plan-trip.json',
      params: { fromPlace: 'Alpha::1,2', toPlace: 'Beta::1,2', mode: 'TRANSIT,WALK', numItineraries: '6' },
      viaKey: true,
    }]);
    assert.equal(Object.keys(asked[0].params).join(), 'fromPlace,toPlace,mode,numItineraries');
    assert.equal(await BkkLib.futarPlanTrip('k', { name: 'Alpha' }, { name: 'Nowhere' }, {}), null);
    assert.equal(await BkkLib.futarPlanTrip('', { name: 'Alpha' }, { name: 'Beta' }, {}), null);
    assert.equal(asked.length, 1);
    BkkLib.fetch = async () => { throw new Error('HTTP 503'); };
    await assert.rejects(BkkLib.futarPlanTrip('k', { name: 'Alpha' }, { name: 'Beta' }, {}));
  } finally {
    Object.assign(BkkLib, keep);
  }
});

/* The planner card's live refresh (journey.js refreshLiveJourneys): a
   timetable journey on screen retimed in place by its rides' live times,
   on a stubbed realtime call. Two city rides, then a station walk and the
   train; each ride carries its (non-enumerable) realtime lookup. */
const MIN = 60e3;
function liveJourney() {
  const at = (m) => T0 + m * MIN;
  const withLive = (leg, id) => Object.defineProperty(leg, 'live', { value: { tripId: id }, writable: true, configurable: true });
  const legs = [
    { walk: true, minutes: 5, startMs: at(0), endMs: at(5), waitMin: 0 },
    withLive({ walk: false, label: '1', minutes: 10, startMs: at(5), endMs: at(15), waitMin: 0 }, 'A'),
    { walk: true, minutes: 3, startMs: at(15), endMs: at(18), waitMin: 0 },
    withLive({ walk: false, label: '2', minutes: 10, startMs: at(20), endMs: at(30), waitMin: 2 }, 'B'),
    { walk: true, stationWalk: true, minutes: 6, startMs: at(30), endMs: at(36), waitMin: 0 },
    { walk: false, label: 'IC', minutes: 60, startMs: at(40), endMs: at(100), waitMin: 4 },
  ];
  return { durationMin: 100, walkMin: 14, waitMin: 6, transfers: 2, startMs: at(0), endMs: at(100), legs };
}
/* liveCityLegs stubbed: answers(legs) gives the map, by leg, of one poll. */
async function withLiveStub(answers, run) {
  const keep = { hasRealtime: BkkLib.hasRealtime, liveCityLegs: BkkLib.liveCityLegs };
  const asked = [];
  BkkLib.hasRealtime = () => true;
  BkkLib.liveCityLegs = async (_hass, legs) => {
    asked.push(legs.filter((leg) => leg.live).length);
    return answers(legs);
  };
  try {
    return await run(asked);
  } finally {
    Object.assign(BkkLib, keep);
  }
}
const liveHit = (leg, delayMin, arrDelayMin = delayMin) => ({
  startMs: leg.startMs + delayMin * MIN,
  endMs: leg.endMs + arrDelayMin * MIN,
  delay: delayMin * 60,
  arrDelay: arrDelayMin * 60,
});

test('live refresh: a later delay moves the ride, the walks and waits after it, and the journey', async () => {
  const j = liveJourney();
  const rideA = j.legs[1];
  const base = { start: rideA.startMs, end: rideA.endMs };
  let delay = 1;
  await withLiveStub((legs) => {
    const a = legs.find((leg) => leg.live && leg.live.tripId === 'A');
    return new Map([[a, liveHit({ startMs: base.start, endMs: base.end }, delay)]]);
  }, async (asked) => {
    let res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.changed, [j]);
    assert.deepEqual(res.broken, []);
    assert.equal(j.legs[1].startMs, T0 + 6 * MIN);
    assert.equal(j.legs[1].delay, 60);
    assert.equal(j.legs[0].endMs, T0 + 6 * MIN, 'the walk to the first ride ends as it leaves');
    assert.equal(j.legs[0].startMs, T0 + 1 * MIN);
    assert.equal(j.legs[2].startMs, T0 + 16 * MIN, 'the walk after it follows');
    assert.equal(j.legs[3].waitMin, 1, 'the wait for the next ride shrinks');
    assert.equal(j.legs[3].startMs, T0 + 20 * MIN, 'a ride without an answer keeps its times');
    assert.equal(j.startMs, T0 + 1 * MIN);
    assert.equal(j.endMs, T0 + 100 * MIN, 'the train keeps its time');
    assert.equal(j.durationMin, 99);
    /* The next poll: later still. */
    delay = 2;
    res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.changed, [j]);
    assert.equal(j.legs[1].startMs, T0 + 7 * MIN);
    assert.equal(j.legs[2].endMs, T0 + 20 * MIN);
    assert.equal(j.legs[3].waitMin, 0);
    /* And back on time: the timetable's minutes again, with a zero delay. */
    delay = 0;
    res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.changed, [j]);
    assert.equal(j.legs[1].startMs, base.start);
    assert.equal(j.legs[1].delay, 0);
    assert.equal(j.legs[3].waitMin, 2);
    assert.equal(j.startMs, T0);
    /* The same answer again changes nothing. */
    res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.changed, []);
    assert.deepEqual(asked, [2, 2, 2, 2], 'both rides asked every poll, the train never');
  });
});

test('live refresh: no answer at all, or no realtime, keeps the journey as it is', async () => {
  const j = liveJourney();
  const before = JSON.stringify(j);
  await withLiveStub(() => new Map(), async () => {
    const res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res, { changed: [], broken: [] });
  });
  assert.equal(JSON.stringify(j), before);
  const keep = BkkLib.hasRealtime;
  BkkLib.hasRealtime = () => false;
  try {
    assert.deepEqual(await BkkLib.refreshLiveJourneys({}, [j]), { changed: [], broken: [] });
  } finally {
    BkkLib.hasRealtime = keep;
  }
  assert.equal(Object.keys(j.legs[1]).indexOf('live'), -1, 'the lookup stays out of copies');
});

test('live refresh: a missed train or a cancelled ride is broken, and marked until it runs again', async () => {
  const late = liveJourney();
  const cancelled = liveJourney();
  const plain = { durationMin: 30, legs: [{ walk: false, label: 'M2', startMs: T0, endMs: T0 + 30 * MIN }] };
  const beforeCancelled = JSON.stringify(cancelled);
  let round = 1;
  await withLiveStub((legs) => {
    const out = new Map();
    if (round === 2) return out;
    legs.forEach((leg) => {
      if (!leg.live || leg.live.tripId !== 'B') return;
      /* 10 minutes late: at the station 40 + 1, the train leaves at 40. */
      if (late.legs.includes(leg)) out.set(leg, round === 1 ? liveHit(leg, 10) : liveHit(leg, -8));
      else out.set(leg, round === 1 ? { gone: true, canceled: true } : { timeless: true, alerts: [] });
    });
    return out;
  }, async (asked) => {
    const res = await BkkLib.refreshLiveJourneys({}, [late, cancelled, plain]);
    assert.deepEqual(res.changed, [late, cancelled], 'the card draws the marks');
    assert.deepEqual(res.broken, [late, cancelled]);
    assert.deepEqual(asked, [4], 'one call for every journey together, the FUTÁR one not asked');
    assert.equal(late.legs[3].delay, 600);
    assert.deepEqual(late.legs.map((leg) => !!leg.missed), [false, false, false, false, false, true], 'the train is missed');
    assert.equal(cancelled.legs[3].canceled, true);
    assert.equal(cancelled.legs[3].startMs, T0 + 20 * MIN, 'the cancelled ride keeps its times');
    /* No answer: still cancelled, still in need of another plan. */
    round = 2;
    const none = await BkkLib.refreshLiveJourneys({}, [cancelled]);
    assert.deepEqual(none, { changed: [], broken: [] }, 'a feed that says nothing changes nothing');
    assert.equal(cancelled.legs[3].canceled, true);
    /* Running after all, and the late one back early enough: no marks. */
    round = 3;
    const back = await BkkLib.refreshLiveJourneys({}, [late, cancelled]);
    assert.deepEqual(back.broken, []);
    assert.equal(late.legs[5].missed, false);
    assert.equal(cancelled.legs[3].canceled, false);
  });
  delete cancelled.legs[3].canceled;
  assert.equal(JSON.stringify(cancelled), beforeCancelled);
});

test('live refresh: a ride passing its stop by is marked so', async () => {
  const j = liveJourney();
  await withLiveStub((legs) => new Map([[legs.find((leg) => leg.live && leg.live.tripId === 'A'), { gone: true, canceled: false }]]), async () => {
    const res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.broken, [j]);
    assert.equal(j.legs[1].skipped, true);
    assert.equal('canceled' in j.legs[1], false);
  });
});

test('live refresh: a partial answer without a word of the ride leaves its mark, a whole one clears it', async () => {
  for (const canceled of [true, false]) {
    const j = liveJourney();
    const key = canceled ? 'canceled' : 'skipped';
    let hit = { gone: true, canceled };
    await withLiveStub((legs) => new Map([[legs.find((leg) => leg.live && leg.live.tripId === 'B'), hit]]), async () => {
      await BkkLib.refreshLiveJourneys({}, [j]);
      assert.equal(j.legs[3][key], true);
      hit = { timeless: true, partial: true, alerts: [] };
      const res = await BkkLib.refreshLiveJourneys({}, [j]);
      assert.equal(j.legs[3][key], true, 'the feed that failed may be the one that said so');
      assert.deepEqual(res.broken, [j]);
      hit = { timeless: true, alerts: [] };
      assert.deepEqual((await BkkLib.refreshLiveJourneys({}, [j])).broken, []);
      assert.equal(j.legs[3][key], false);
    });
  }
});

test('live refresh: the same alert is no change, and one missing from partial answers goes after ten minutes', async () => {
  const keep = { now: Date.now, has: BkkLib.hasRealtime, call: BkkLib.callServiceResponse };
  let clock = T0 - 30 * MIN;
  let alerts = [{ id: 'detour', header: 'Terelés' }];
  let partial = false;
  Date.now = () => clock;
  BkkLib.hasRealtime = () => true;
  BkkLib.callServiceResponse = async (_hass, _domain, _service, data) => ({ response: {
    feed: data.feed, partial, trips: Object.fromEntries(data.trips.map((t) => [t.key, { alerts_only: true, alerts }])),
  } });
  const leg = { walk: false, startMs: T0 + 5 * MIN, endMs: T0 + 25 * MIN, minutes: 20, label: '5', live: {
    tripId: 'A', alight: 1, sched: T0 / 1000 + 300, schedArr: T0 / 1000 + 1500,
    rt: { feed: 'x', tripId: 'A', stops: ['a', 'b'], from: 0, to: 1 },
  } };
  const j = { startMs: leg.startMs, endMs: leg.endMs, durationMin: 20, legs: [leg] };
  const poll = async (min) => {
    clock += min * MIN;
    const res = await BkkLib.refreshLiveJourneys({}, [j]);
    return [res.changed.length, (leg.liveAlerts || []).map((a) => a.id).join('+')];
  };
  try {
    assert.deepEqual(await poll(0), [1, 'detour']);
    assert.deepEqual(await poll(1), [0, 'detour']);
    /* Heard again after a while: the ten minutes count from then. */
    assert.deepEqual(await poll(8), [0, 'detour']);
    partial = true;
    alerts = [];
    assert.deepEqual(await poll(9), [0, 'detour']);
    assert.deepEqual(await poll(2), [1, '']);
    for (let i = 1; i <= 6; i++) {
      alerts = [{ id: `a${i}`, header: `Késés oka ${i}` }];
      await poll(1);
    }
    assert.deepEqual(await poll(1), [0, 'a6+a5+a4+a3']);
  } finally {
    Date.now = keep.now;
    BkkLib.hasRealtime = keep.has;
    BkkLib.callServiceResponse = keep.call;
  }
});

test('live refresh: a delay the change still absorbs is no broken journey', async () => {
  const j = liveJourney();
  await withLiveStub((legs) => {
    const b = legs.find((leg) => leg.live && leg.live.tripId === 'B');
    return new Map([[b, liveHit(b, 4)]]);
  }, async () => {
    const res = await BkkLib.refreshLiveJourneys({}, [j]);
    assert.deepEqual(res.broken, []);
    assert.deepEqual(res.changed, [j]);
    assert.equal(j.legs[4].endMs, T0 + 40 * MIN, 'at the station as the train leaves');
    assert.equal(j.legs[5].waitMin, 0);
    assert.equal(j.waitMin, 6, 'the longer wait for ride 2, none for the train');
  });
});
