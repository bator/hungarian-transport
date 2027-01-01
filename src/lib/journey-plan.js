import { BkkLib, register } from '../lib/core.js';
import { generation } from './generation.js';

/* After this long the "now" plan is stale: the planner plans again on its
   countdown tick, or when it is shown again. */
export const NOW_PLAN_STALE_MS = 5 * 60 * 1000;

/* A chosen time's search window, in minutes. */
const TIMED_WINDOW_MIN = 120;

const NOW = { mode: 'now', at: 0 };

/* The journey plan (GLOSSARY.md) of the planner's stop pair: the plan for
   now, made again on every reload of the board, or a chosen time's
   itineraries. Which answer is current lives here: a reload or a new pair
   makes the running one stale, and the "now" plan on screen stays there
   while the same pair plans again, until the new one lands. The planning
   comes in through an adapter (journeyPlanSources below), so a test runs
   it on a fake planner and clock, without a card.
   deps: planner {now(pair) -> journey or null, at(pair, when) -> [journey],
   shapes(journey): the route shapes filled in place}, now() the clock in
   ms, and changed(part) once something shows differently: 'card' for the
   whole card, 'journey' for the journey box only.
   A pair is {origin, dest, horizon}: two stops {id, name, lat, lon} and the
   look-ahead in minutes. A when is {mode: now | depart | arrive, at: ms}. */
export function journeyPlan(deps) {
  /* Answers of the running plan: every reload and every new pair. */
  const runs = generation();
  /* A new stop pair only: a journey map opening for the old one stops. */
  const pairs = generation();
  let when = NOW;
  /* This run's plan; for a chosen time, the open itinerary. */
  let own = null;
  /* The "now" plan of the last run, shown until this run's lands. */
  let held = null;
  let list = [];
  let open = 0;
  /* What the running or landed plan is for (pair, look-ahead, when). */
  let key = '';
  let loading = false;
  let done = false;
  let failed = false;
  let loadedAt = 0;
  /* The card this one replaced was still planning (restore): plan here. */
  let cut = false;
  /* The language the plan of `key` was asked in. */
  let lang = '';
  const timed = () => when.mode !== 'now' && when.at > 0;
  const shown = () => own || (timed() ? null : held);

  const planAt = (pair, token) => {
    list = [];
    own = null;
    open = 0;
    deps.changed('journey');
    deps.planner.at(pair, when).then((found) => {
      if (runs.stale(token)) return;
      loading = false;
      done = true;
      list = found || [];
      failed = false;
      open = 0;
      own = list[0] || null;
      deps.changed('card');
    }).catch(() => {
      if (runs.stale(token)) return;
      /* A search that failed (Transitous or FUTÁR down) is not "no route
         for this time": the view says to try again. Nor is it done: the
         next reload asks again instead of keeping the failure. */
      loading = false;
      done = false;
      key = '';
      failed = true;
      list = [];
      deps.changed('card');
    });
  };

  const planNow = (pair, token) => {
    deps.planner.now(pair).then(async (journey) => {
      if (runs.stale(token)) return;
      loading = false;
      done = true;
      failed = false;
      held = null;
      own = journey;
      deps.changed('card');
      if (!journey) return;
      try {
        await deps.planner.shapes(journey);
      } catch (_e) { /* draw the endpoint fallback */ }
      if (runs.stale(token)) return;
      own = journey;
      deps.changed('journey');
    }).catch(() => {
      if (runs.stale(token)) return;
      loading = false;
      /* Asked again by the next reload (begin), not by this one's board. */
      done = true;
      /* The held plan is the one this replaced: a stale one is no answer. */
      held = null;
      failed = true;
      /* The planner does not poll: a board left on "Loading…" would stay. */
      deps.changed('card');
    });
  };

  return {
    get when() { return when; },
    /* A chosen time, not now. */
    get timed() { return timed(); },
    /* The journey on screen: for now this run's plan or the last one's,
       for a chosen time the open itinerary (null: all folded). */
    get shown() { return shown(); },
    /* A chosen time's itineraries. */
    get list() { return list; },
    get openIndex() { return open; },
    get loading() { return loading; },
    /* The last search failed (try again, not "no route"). */
    get failed() { return failed; },
    /* The "now" plan is old enough to plan again. */
    get stale() {
      return !timed() && loadedAt > 0 && deps.now() - loadedAt > NOW_PLAN_STALE_MS;
    },

    /* A new stop pair (picked, swapped, reset, or from the editor): what was
       planned, and every answer or map still coming, is the old pair's. */
    reset() {
      runs.bump();
      pairs.bump();
      own = null;
      held = null;
      list = [];
      open = 0;
      key = '';
      loading = false;
      done = false;
      failed = false;
    },

    /* Most, Indulás, Érkezés or another time. Most once more plans now
       again with the plan on screen kept until the new one lands; a chosen
       time has other itineraries. */
    setWhen(next) {
      const keep = !timed() && next.mode === 'now' ? shown() : null;
      when = next;
      key = '';
      own = null;
      held = keep;
      list = [];
      done = false;
      failed = false;
      loading = false;
    },

    /* A reload starts: an answer still coming is for the last run. For now
       the plan on screen is held over until this run's lands. */
    begin() {
      loadedAt = deps.now();
      cut = false;
      runs.bump();
      key = '';
      failed = false;
      if (timed()) {
        held = null;
        return;
      }
      if (own) held = own;
      own = null;
      loading = false;
    },

    /* Plan for the pair, unless that plan is running or has answered: a
       reload asks for it twice, as it starts and once its board is in. */
    consider(pair) {
      const isTimed = timed();
      const at = isTimed ? `${when.mode}@${when.at}` : 'now';
      const next = [pair.origin.id, pair.dest.id || '', pair.dest.name, pair.horizon, at].join('|');
      if (!pair.origin.id || !pair.dest.name) return;
      if (key === next && (loading || own || done)) return;
      key = next;
      lang = pair.lang || '';
      loading = true;
      done = false;
      const token = runs.token();
      if (isTimed) planAt(pair, token);
      else planNow(pair, token);
    },

    /* The card's language may have changed: the plan's alerts are in the
       one it was asked in, so a plan made is asked again, and the answer of
       one still running is not for this card any more. */
    relang(pair) {
      if (!key || (pair.lang || '') === lang) return;
      runs.bump();
      key = '';
      this.consider(pair);
    },

    /* A chosen time's itinerary i opens (-1: all folded). */
    openItinerary(i) {
      open = i;
      own = list[i] || null;
    },

    /* A plan for now made outside the run (the journey map's own) is the
       one on screen, held over too while a reload plans again. */
    adopt(journey) {
      own = journey;
      if (held) held = journey;
    },

    /* The plan as it stands, for the card that takes this one's place in
       the card editor (preview.js). A search still running answers only
       the card that asked: `cut` has the next one ask again. */
    save() {
      return { when, own: shown(), list, open, key: loading ? '' : key, done, failed, loadedAt, lang, cut: cut || loading };
    },
    restore(saved) {
      ({ when, own, list, open, key, done, failed, loadedAt, lang, cut } = saved);
      held = null;
      loading = false;
    },

    /* The stop pair a task started on; samePair(token) is false once a new
       pair came (reset). */
    pairToken() { return pairs.token(); },
    samePair(token) { return !pairs.stale(token); },

    /* Back on the view: plan again when nothing is on screen, "now" is
       stale or a search was cut off. A chosen time does not go stale, nor do its itineraries when
       all are folded or none was found. */
    wantsReload(boardHasRows) {
      const planned = timed() && (list.length || done);
      const idle = !(planned || shown() || loading || boardHasRows);
      return idle || cut || this.stale;
    },
  };
}

register({
  journeyPlan,
  /* The production planner of a card's journey plan (ctx: the card's
     context, context.js): Transitous, FUTÁR and the timetables (journey.js)
     with the card's index resolver, FUTÁR key and Home Assistant, each read
     when a plan starts. */
  journeyPlanSources(ctx) {
    const stops = (pair) => [pair.origin, pair.dest];
    return {
      now: (pair) => BkkLib.planJourney(ctx.indexes(),
        ctx.apiKey(), ...stops(pair), ctx.hass(), { minutesAfter: pair.horizon, lang: pair.lang }),
      at: (pair, when) => BkkLib.planJourneys(ctx.indexes(),
        ctx.apiKey(), ...stops(pair), ctx.hass(), {
          time: when.at,
          arriveBy: when.mode === 'arrive',
          minutesAfter: TIMED_WINDOW_MIN,
          lang: pair.lang,
        }),
      shapes: (journey) => BkkLib.fillJourneyShapes(journey),
    };
  },
});
