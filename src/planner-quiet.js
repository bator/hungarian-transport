/* The planner's two quiet looks, `design: coupons` and `design: times`: one
   open itinerary on a paper ticket, a line's colour only on its badge and on
   a thin line, the other itineraries as text below it. Markup and styles;
   the planner card owns the data and hands in how it writes times and
   badges (`view`, built by _quietView). */
import { t } from './i18n.js';
import { BkkLib } from './lib/core.js';
import { DESIGN_COUPONS, notch } from './ticket.js';

const esc = (s) => BkkLib.esc(s);
const ridesOf = (journey) => (journey.legs || []).filter((leg) => !leg.walk);
const sumWalk = (legs) => legs.reduce((n, leg) => n + (leg.walk ? Number(leg.minutes) || 0 : 0), 0);
/* A line's name among others: "TramTrain 33141" is its name and a train
   number, and "FlixBus N982" is long. The badge has it in full. */
const shortLabel = (leg) => String(leg.label || '?').replace(/(\D)\s+\d{4,}$/, '$1').replace(/^FlixBus /, 'Flix ');
const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);
/* The lines of an itinerary in words, one that cannot be taken with why. */
const labelsOf = (journey, view) => ridesOf(journey).map((leg) => {
  const mark = view.mark(leg);
  return shortLabel(leg) + (mark ? ` ${lower(mark.text)}` : '');
}).join(', ') || t(view.lang, 'plannerJourneyWalk');
/* The same for the eye: that line struck through. */
const offHtml = (leg, mark) => `<s>${esc(shortLabel(leg))}</s> <span class="late">${esc(lower(mark.text))}</span>`;
const linesHtml = (journey, view) => ridesOf(journey).map((leg) => {
  const mark = view.mark(leg);
  return mark ? offHtml(leg, mark) : esc(shortLabel(leg));
}).join(', ') || esc(t(view.lang, 'plannerJourneyWalk'));

/* A delay in its colour and in words. */
function lateness(sec, lang, early) {
  const min = Math.round(Number(sec || 0) / 60);
  return min >= 1 ? { cls: 'late', text: t(lang, 'tipDelay', min) }
    : min <= -1 ? { cls: 'early', text: t(lang, early, -min) } : { cls: '', text: '' };
}
const noted = ({ cls, text }) => (text ? `, <span class="${cls}">${esc(text)}</span>` : '');

/* Two itineraries of one way: the same lines between the same stops, by
   name, since a later train may use another platform. */
export function sameWay(a, b) {
  const way = (journey) => JSON.stringify(ridesOf(journey).map((leg) => [leg.label, leg.from, leg.to]));
  return way(a) === way(b);
}

/* What lies between a ride and the one before it: the walk, the wait, the
   whole gap, and by how much a missed ride leaves too early. */
export function changeBefore(journey, ride) {
  const legs = journey.legs || [];
  const at = legs.indexOf(ride);
  let prev = at - 1;
  while (prev >= 0 && legs[prev].walk) prev -= 1;
  const walk = sumWalk(legs.slice(prev + 1, at));
  const gap = prev >= 0 ? Math.round((ride.startMs - legs[prev].endMs) / 60000) : walk;
  return { first: prev < 0, walk, wait: Number(ride.waitMin) || 0, gap: Math.max(0, gap), short: Math.max(0, walk - gap) };
}

function changeText(journey, ride, lang) {
  const c = changeBefore(journey, ride);
  if (ride.missed) return { bad: true, text: c.short ? t(lang, 'plannerMissedBy', c.short) : t(lang, 'plannerMissed') };
  if (c.first) return { text: c.walk ? t(lang, 'plannerWalkToStop', c.walk) : '' };
  const parts = [];
  if (c.walk) parts.push(t(lang, 'plannerWalkShort', c.walk));
  if (c.wait) parts.push(t(lang, 'plannerWaitShort', c.wait));
  return { text: parts.join(', ') || t(lang, 'plannerChangeNow') };
}

const walkEnd = (journey, lang) => {
  const last = (journey.legs || []).slice(-1)[0];
  return last && last.walk && ridesOf(journey).length ? t(lang, 'plannerWalkToEnd', last.minutes) : '';
};

const tear = (text, bad) => `<div class="tq-tear${bad ? ' bad' : ''}">${text ? `<span>${esc(text)}</span>` : ''}</div>`;
const aside = ({ text, bad }) => (text ? `<div class="tq-aside${bad ? ' bad' : ''}">${esc(text)}</div>` : '');

/* A ride: its two stops on a thin line in its colour. */
function rideHtml(leg, view) {
  const { lang } = view;
  const mark = leg.missed ? null : view.mark(leg);
  const dep = lateness(mark ? 0 : leg.delay, lang, 'tipEarly');
  const arr = lateness(mark ? 0 : leg.arrDelay, lang, 'plannerEarlyArr');
  const live = mark ? `, <span class="late" title="${esc(mark.tip)}">${esc(mark.text)}</span>` : noted(dep);
  /* As late as it left needs no second word. */
  const end = arr.text === dep.text ? '' : noted(arr);
  return `<div class="tq-ride${mark ? mark.cls : ''}" style="--c:${esc(view.tone(leg))}">`
    + '<span class="tq-rail" aria-hidden="true"><i></i><i></i></span>'
    + `<span class="tq-t ${dep.cls}">${esc(view.clock(leg.startMs))}</span>`
    + `<span class="tq-stop">${esc(leg.from || '')}</span><span class="tq-badge">${view.badge(leg)}</span>`
    + `<span class="tq-to-head"><span class="tq-dir">${esc(t(lang, 'plannerTowards', leg.headsign || leg.to || ''))}</span>, `
    + `${esc(t(lang, 'plannerDuration', leg.minutes))}${live}</span>`
    + `<span class="tq-t tq-t2 ${arr.cls}">${esc(view.clock(leg.endMs))}</span>`
    + `<span class="tq-stop tq-stop2">${esc(leg.to || '')}${end && `<span class="tq-note">${end}</span>`}</span>`
    + `${view.alerts(leg)}</div>`;
}

/* The line between the two times: a stretch for each ride, all of one
   length. Up to two fit their badge on it, more have their names above. */
function lineHtml(journey, view) {
  const rides = ridesOf(journey);
  const labels = labelsOf(journey, view);
  const parts = rides.length
    ? rides.map((leg) => `<span class="tq-part${leg.canceled || leg.skipped ? ' off' : ''}" style="--c:${esc(view.tone(leg))}">${
      rides.length > 2 ? `<b>${esc(shortLabel(leg))}</b>` : view.badge(leg)}</span>`)
    : [`<span class="tq-part walk"><b>${esc(labels)}</b></span>`];
  return `<div class="tq-line${rides.length > 2 || !rides.length ? ' above' : ''}" role="img" aria-label="${esc(labels)}"><i></i>${parts.join('<i></i>')}<i></i></div>`;
}

/* Filled in by the card, now and on every tick: a countdown in the markup
   would redraw the ticket, and its map, every minute. */
const leaveHtml = (journey, view, other) => (view.now
  ? `<span class="tq-go" data-at="${Number(journey.startMs) || 0}" data-else="${esc(other)}"></span>` : `<span>${esc(other)}</span>`);

/* How long until the traveller has to set out; '' once that is past. */
export function leaveText(atMs, nowMs, lang) {
  const min = Math.floor((atMs - nowMs) / 60000);
  if (!atMs || min < -1) return '';
  return min < 1 ? t(lang, 'plannerLeaveNow') : t(lang, 'plannerLeaveIn', t(lang, 'plannerDurationLong', min));
}

/* The itineraries not open: those of the same way as times in a line, each
   other one a row. */
function othersHtml(list, open, view) {
  const { lang } = view;
  const journey = list[open];
  const all = list.map((j, i) => ({ j, i })).filter((x) => x.i !== open);
  const same = all.filter((x) => sameWay(x.j, journey));
  const rest = all.filter((x) => !same.includes(x));
  /* A time has no lines beside it, so only those that cannot be taken. */
  const offOf = (j) => {
    const off = ridesOf(j).filter((leg) => view.mark(leg));
    return off.length ? ` (${off.map((leg) => offHtml(leg, view.mark(leg))).join(', ')})` : '';
  };
  let html = '';
  if (same.length) {
    const key = same.every((x) => x.j.startMs >= journey.startMs) ? 'plannerSameLater' : 'plannerSameOther';
    html += `<div class="tq-same">${esc(t(lang, key))} ${same.map(({ j, i }) => (
      `<button type="button" data-i="${i}" title="${esc(`${view.clock(j.startMs)} \u2013 ${view.clock(j.endMs)}`)}"><span class="tq-at">${view.times(j).start}</span>${offOf(j)}</button>`)).join(', ')}</div>`;
  }
  return html + rest.map(({ j, i }) => {
    const time = view.times(j);
    return `<button type="button" class="tq-row" data-i="${i}"><span class="tq-span">${time.start}<i>\u2013</i>${time.end}</span>`
      + `<span class="tq-lines">${linesHtml(j, view)}</span><span class="tq-dur">${esc(t(lang, 'plannerDuration', j.durationMin))}</span></button>`;
  }).join('');
}

/* The ticket's two ends. Each time is the button that sets it, on a ground
   of its own so that it looks like one; without an itinerary it says what
   it would be. */
function endsHtml(view, start, end) {
  const { lang } = view;
  const edit = esc(t(lang, 'plannerEdit'));
  const swap = esc(t(lang, 'plannerSwap'));
  const time = (mode, key, html) => `<button type="button" class="tq-set" data-set="${mode}" aria-haspopup="dialog" aria-expanded="false">${
    html ? `<span class="say">${esc(t(lang, key))} </span><span class="tq-v">${html}</span>` : `<span class="tq-v none">${esc(t(lang, key))}</span>`}</button>`;
  return `<div class="tq-ends" tabindex="-1"><b>${esc(view.from)}</b>`
    + `<button type="button" class="tq-ic" data-act="edit" aria-label="${edit}" title="${edit}">${view.icons.edit}</button>${time('depart', 'plannerDepartAt', start)}`
    + `<b>${esc(view.to)}</b>`
    + `<button type="button" class="tq-ic" data-act="swap" aria-label="${swap}" title="${swap}"${view.canSwap ? '' : ' disabled'}>${view.icons.swap}</button>${
      time('arrive', 'plannerArriveBy', end)}</div>`;
}

/* The time that was set, with the way back to now. */
const setHtml = (view) => (view.set
  ? `<button type="button" class="tq-clear" data-act="now" title="${esc(t(view.lang, 'plannerBackToNow'))}" aria-label="${
    esc(`${view.set}, ${t(view.lang, 'plannerBackToNow')}`)}">${esc(view.set)}${view.icons.clear}</button>` : '');

/* The same piece while there is no itinerary to show: a search under way or
   in vain, or direct departures, which the board below lists. */
export function couponStubHtml(view, msg) {
  const { start, end } = view.asked;
  const below = (msg ? `<span class="j-msg">${esc(msg)}</span>` : '') + setHtml(view);
  return `<div class="tq"><div class="tq-pc">${endsHtml(view, start, end)}${below ? `<div class="tq-meta">${below}</div>` : ''}</div></div>`;
}

/* Coupons: the map, the two ends, and a coupon for every ride with what
   lies before it on the tear. */
function couponsHtml(list, open, view) {
  const { lang } = view;
  const journey = list[open];
  const time = view.times(journey);
  const others = othersHtml(list, open, view);
  const end = walkEnd(journey, lang);
  const length = `${t(lang, 'plannerDurationLong', journey.durationMin)}, ${t(lang, 'plannerTransfers', journey.transfers)}`;
  return `<div class="tq-map"><div id="pjmap" class="j-map" hidden></div><button type="button" id="pmap" aria-label="${esc(t(lang, 'plannerShowMap'))}" title="${esc(t(lang, 'plannerShowMap'))}"><span>${esc(t(lang, 'plannerShowMap'))}</span></button></div>`
    + `<div class="tq-pc">${endsHtml(view, time.start, time.end)}`
    + `<div class="tq-meta"><span>${esc(length)}</span>${setHtml(view) || leaveHtml(journey, view, journey.walkMin ? t(lang, 'plannerWalkTotal', journey.walkMin) : '')}</div></div>`
    + ridesOf(journey).map((leg) => {
      const change = changeText(journey, leg, lang);
      return `${tear(change.text, change.bad)}<div class="tq-pc">${rideHtml(leg, view)}</div>`;
    }).join('')
    + (others ? `${tear(end)}<div class="tq-pc tq-others">${others}</div>`
      : end ? `<div class="tq-pc tq-last">${aside({ text: end })}</div>` : '');
}

/* Two times: when to leave and when one is there, large; the rides on a
   line between them, the changes in words, the rest under Details. */
function timesHtml(list, open, view) {
  const { lang } = view;
  const journey = list[open];
  const time = view.times(journey);
  const rides = ridesOf(journey);
  const others = othersHtml(list, open, view);
  /* What is off about a ride, or its delay: seen with Details closed too. */
  const news = (leg) => {
    const mark = leg.missed ? changeText(journey, leg, lang) : view.mark(leg);
    return mark ? { cls: 'late', text: lower(mark.text) } : lateness(leg.delay, lang, 'tipEarly');
  };
  const changes = rides.map((leg, i) => {
    const now = news(leg);
    if (!i) return now.text ? `<div><b>${esc(shortLabel(leg))}</b>${noted(now)}</div>` : '';
    return `<div>${esc(t(lang, 'plannerChangeAt'))} <b>${esc(leg.from || '')}</b>, ${leg.missed
      ? '' : `${esc(t(lang, 'plannerRide', changeBefore(journey, leg).gap))}, `}`
      + `${esc(t(lang, 'plannerOnwards'))} <b class="${now.cls}">${esc(view.clock(leg.startMs))}</b>${noted(now)}</div>`;
  }).join('');
  const details = view.details && rides.length ? `<div class="tq-legs">${rides.map((leg) => (
    aside(changeText(journey, leg, lang)) + rideHtml(leg, view))).join('')}${aside({ text: walkEnd(journey, lang) })}</div>` : '';
  return `<div class="tq-pc"><div class="tq-big" tabindex="-1"><span>${time.start}</span><span>${time.end}</span>`
    + `<b>${esc(view.from)}</b><b>${esc(view.to)}</b></div>${lineHtml(journey, view)}`
    + `${changes ? `<div class="tq-changes">${changes}</div>` : ''}`
    + `<div class="tq-meta">${leaveHtml(journey, view, t(lang, 'plannerDurationLong', journey.durationMin))}<span class="tq-links">`
    + `<button type="button" id="pmap">${esc(t(lang, 'plannerShowMap'))}</button>${rides.length
      ? `<button type="button" id="plegs" aria-expanded="${!!view.details}">${esc(t(lang, 'ticketDetails'))}</button>` : ''}`
    + `</span></div>${details}</div>${others ? `${tear('')}<div class="tq-pc tq-others">${others}</div>` : ''}`;
}

export function quietHtml(design, list, open, view) {
  return `<div class="tq">${(design === DESIGN_COUPONS ? couponsHtml : timesHtml)(list, open, view)}</div>`;
}

export const INK = 'var(--primary-text-color)';
export const SUB = 'var(--secondary-text-color)';
export const BORDER = 'var(--ha-card-border-width, 1px)';

export const QUIET_CSS = `
  /* One line over the ticket: when, swap, edit. The route is its title only
     while no ticket names it. */
  ha-card.tk-q .head.route-head { flex-wrap: wrap; gap: 2px 4px; }
  ha-card.tk-q .head .rt { flex: 0 0 100%; }
  ha-card.tk-q .head .rt-a { font-size: 17px; padding-bottom: 2px; }
  ha-card.tk-q .head.named .rt { display: none; }
  .head .rt-when { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 7px; min-height: 36px; padding: 0;
    border: 0; background: none; cursor: pointer; text-align: left; color: ${INK};
    font: inherit; font-size: 15px; font-weight: 500; letter-spacing: 0; line-height: 1.25; }
  .head .rt-when svg { flex: none; width: 18px; height: 18px; fill: var(--ht-head-sec, ${SUB}); }
  .head .rt-when svg:last-child { margin-right: 4px; }
  .head .rt-when[aria-expanded="true"] svg:last-child { transform: rotate(180deg); }
  .head .rt-when:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: 1px; border-radius: 6px; }
  ha-card.tk-q .head .rt-btn { background: none; }
  ha-card.tk-q .head .rt-btn.on { background: var(--ht-fill); }
  .plan.when-folded .when { display: none; }
  .plan.folded.when-folded { display: none; }

  .tq { border-radius: var(--tk-r); overflow: hidden; color: ${INK}; font-size: 14px; line-height: 1.35;
    font-variant-numeric: tabular-nums; }
  .tq button { font: inherit; color: inherit; border: 0; background: none; padding: 0; margin: 0; cursor: pointer; text-align: left; }
  .tq button:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: -2px; border-radius: 4px; }
  .tq [tabindex="-1"]:focus { outline: none; }
  .tq-pc, .tq-tear { box-sizing: border-box; background: var(--tk-bg); border: 0 solid var(--tk-line); border-width: 0 ${BORDER}; }
  .tq-pc { padding: 0 16px; }
  .tq > .tq-pc:first-child, .tq-map:has(.j-map[hidden]) + .tq-pc { border-top-width: ${BORDER}; border-radius: var(--tk-r) var(--tk-r) 0 0; }
  .tq > .tq-pc:last-child { border-bottom-width: ${BORDER}; border-radius: 0 0 var(--tk-r) var(--tk-r); padding-bottom: 12px; }
  .tq > .tq-pc:only-child { border-radius: var(--tk-r); }
  .tq .late { color: var(--ht-late); }
  .tq .early { color: var(--ht-early); }
  .tq small { font-size: 12px; font-weight: 500; letter-spacing: 0; color: ${SUB}; margin-right: 4px; }
  .tq sup { font-size: 10px; font-weight: 600; margin-left: 1px; line-height: 0; color: ${SUB}; }

  /* The tear: a dashed line from notch to notch, what lies between two
     rides written on it. */
  .tq-tear { display: flex; align-items: center; gap: 12px; min-height: 30px; padding: 3px 18px; color: ${SUB}; font-size: 13px;
    -webkit-mask: ${notch('50%')}; mask: ${notch('50%')}; }
  .tq-tear::before, .tq-tear::after { content: ''; flex: 1 1 12px; border-top: 2px dashed var(--divider-color); }
  .tq-tear:empty::after { display: none; }
  .tq-tear span { flex: 0 1 auto; text-align: center; }
  .tq-tear.bad, .tq-aside.bad { color: var(--ht-late); font-weight: 600; }

  .tq-meta { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 2px 14px; color: ${SUB}; }
  .tq-go.soon { color: ${INK}; font-weight: 700; }

  .tq-ride { display: grid; grid-template-columns: 42px 12px minmax(0, 1fr) auto; column-gap: 10px; align-items: baseline;
    padding: 5px 0; position: relative; }
  .tq-t { grid-column: 1; grid-row: 1; font-size: 15px; font-weight: 500; }
  .tq-t2 { grid-row: 3; }
  /* Its lower ring is on the first line of the last stop's name. */
  .tq-rail { grid-column: 2; grid-row: 1 / 3; align-self: stretch; position: relative; margin: 10px 0 -10px; }
  .tq-rail::before { content: ''; position: absolute; left: 4.5px; top: 0; bottom: 0; width: 3px; background: var(--c); }
  .tq-rail i, .tq-line > i { box-sizing: border-box; width: 11px; height: 11px; border-radius: 50%; border: 2px solid ${INK};
    background: linear-gradient(var(--tk-bg), var(--tk-bg)), var(--primary-background-color, #fff); }
  .tq-rail i { position: absolute; left: 0.5px; top: -5.5px; }
  .tq-rail i:last-child { top: auto; bottom: -5.5px; }
  .tq-stop { grid-column: 3; grid-row: 1; font-size: 15px; font-weight: 500; line-height: 1.3; overflow-wrap: anywhere; }
  .tq-stop2 { grid-column: 3 / -1; grid-row: 3; }
  .tq-badge { grid-column: 4; grid-row: 1; display: flex; flex-direction: row-reverse; align-items: baseline; gap: 6px; }
  .tq .j-badge { box-sizing: border-box; min-width: 28px; height: 21px; padding: 0 6px; border-radius: 4px; font-size: 12px; line-height: 21px;
    text-align: center; }
  .tq .num { margin: 0; font-size: 12px; font-weight: 400; color: ${SUB}; }
  .tq-note { font-size: 13px; font-weight: 400; color: ${SUB}; }
  .tq-to-head { grid-column: 3 / -1; grid-row: 2; padding: 1px 0 7px; font-size: 13px; color: ${SUB}; overflow-wrap: anywhere; }
  .tq-ride.gone :is(.tq-t, .tq-stop, .tq-dir) { text-decoration: line-through; }
  .tq-ride.gone .tq-rail { opacity: 0.5; }
  .tq-ride.gone .j-badge { text-decoration: line-through; }
  .tq .tl-alerts { grid-column: 3 / -1; grid-row: 4; margin: 4px 0 0; padding: 0; background: none; }
  .tq-aside { padding: 3px 0 3px 74px; font-size: 13px; color: ${SUB}; }
  .tq-last { padding-top: 2px; }
  ha-card.tk-q .journey-plan > .j-msg { padding: 12px 16px; border: ${BORDER} solid var(--tk-line); border-radius: var(--tk-r);
    background: var(--tk-bg); }

  .tq-others { padding-bottom: 6px; }
  .tq > .tq-others:last-child { padding-bottom: 7px; }
  .tq-same { padding: 2px 0 4px; color: ${SUB}; line-height: 2; }
  .tq-same button { padding: 0 1px; }
  .tq-at { font-weight: 500; color: ${INK}; }
  /* Buttons that look like text say so without a pointer over them. */
  .tq-at, .tk .tq .tq-links button, .tq-map.failed #pmap { text-decoration: underline; text-underline-offset: 3px; }
  .tq .tq-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 2px 14px; align-items: baseline; width: 100%; padding: 8px 0; }
  .tq-span { font-size: 15px; font-weight: 500; white-space: nowrap; }
  .tq-span i { font-style: normal; font-weight: 400; color: ${SUB}; padding: 0 4px; }
  .tq-lines { font-weight: 500; overflow-wrap: anywhere; }
  .tq-dur { white-space: nowrap; color: ${SUB}; }
  @media (hover: hover) { .tq-row:hover .tq-span { text-decoration: underline; text-underline-offset: 3px; } }

  /* Coupons. */
  .tq-map { position: relative; isolation: isolate; }
  .tk .tq .tq-map .j-map, .tk .tq .tq-map .j-map.leaflet-container { background: #f2efe9; height: 112px; min-height: 0; margin: 0; border-radius: 0; }
  .tk .tq .tq-map #pmap { position: absolute; inset: 0; z-index: 900; width: 100%; height: auto; margin: 0; padding: 0; border-radius: 0; background: none; }
  .tq-map #pmap span { display: none; }
  .tq-map:has(.j-map[hidden]) { height: 0; overflow: hidden; }
  /* No map could be drawn: its button stays as a line of text, to try again. */
  .tq-map.failed:has(.j-map[hidden]) { height: auto; text-align: right; }
  .tk .tq .tq-map.failed:has(.j-map[hidden]) #pmap { position: static; width: auto; padding: 4px 6px 8px; border-radius: 4px; color: ${INK};
    font-size: 14px; font-weight: 500; }
  .tq-map.failed:has(.j-map[hidden]) #pmap span { display: inline; }
  .tq-ends { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 4px 8px; align-items: start; padding: 10px 0 5px;
    font-size: 20px; font-weight: 700; line-height: 27px; letter-spacing: -0.01em; }
  .tq-ends b { font-weight: 700; line-height: 1.25; padding-top: calc((27px - 1.25em) / 2); overflow-wrap: anywhere; }
  .tq .tq-ends button { position: relative; height: 27px; }
  /* A finger gets the gaps around it too. */
  .tq-ends button::after { content: ''; position: absolute; inset: -2px -4px; }
  .tq .tq-ic { display: grid; place-items: center; width: 30px; color: ${SUB}; }
  .tq-ic svg { width: 18px; height: 18px; fill: currentColor; }
  .tq .tq-ic:disabled { opacity: 0.4; cursor: default; }
  .tq .tq-set { margin-right: -4px; padding: 0 9px; border-radius: 7px; background: rgba(127, 127, 127, 0.16); text-align: right; white-space: nowrap; }
  .tq .tq-set[aria-expanded="true"] { background: color-mix(in srgb, var(--ht-ac) 16%, transparent); color: var(--ht-ac); }
  .tq-v.none { font-size: 15px; font-weight: 500; letter-spacing: 0; }
  @media (hover: hover) {
    .tq .tq-set:not([aria-expanded="true"]):hover { background: rgba(127, 127, 127, 0.28); }
    .tq .tq-ic:not(:disabled):hover { color: ${INK}; }
  }
  .tq .tq-clear { position: relative; display: inline-flex; align-items: center; gap: 4px; color: ${INK}; font-weight: 500; }
  .tq-clear::after { content: ''; position: absolute; inset: -4px 0; }
  .tq-clear svg { width: 15px; height: 15px; fill: currentColor; opacity: 0.65; }
  .journey-plan .tq-meta .j-msg { padding: 0; }

  /* The coupon names the route and sets the time, so the card's own head
     and the time's row are only there while the stops are being changed. */
  ha-card.tk-cp .head.own:not(.editing), ha-card.tk-cp .head.own :is(.rt-when, [data-act="swap"]) { display: none; }
  ha-card.tk-cp .head.own .rt { display: flex; flex: 1 1 0; }
  ha-card.tk-cp .head.own.editing ~ .pjourney .tq-ic[data-act="edit"] { visibility: hidden; }
  ha-card.tk-cp .plan :is(#pwhen, #pat) { display: none; }
  ha-card.tk-cp .plan .horizon .label:not([hidden]) { position: static; width: auto; height: auto; margin: 0; clip: auto; text-transform: none; letter-spacing: 0;
    font-size: 13px; font-weight: 500; }
  .tq-map + .tq-pc .tq-meta { padding-bottom: 8px; }

  /* Two times. */
  .tq-big { display: grid; grid-template-columns: 1fr 1fr; gap: 3px 16px; padding-top: 13px; }
  .tq-big > :nth-child(2n) { text-align: right; }
  .tq-big span { font-size: 34px; font-weight: 500; line-height: 1.1; letter-spacing: -0.02em; white-space: nowrap; }
  .tq-big small { display: block; line-height: 1.3; margin: 0; }
  .tq-big span { align-self: end; }
  .tq-big sup { font-size: 13px; vertical-align: top; line-height: 1.4; }
  .tq-big b { font-size: 15px; font-weight: 500; line-height: 1.3; overflow-wrap: anywhere; }
  .tq-line { display: flex; align-items: center; margin: 14px 0 9px; height: 24px; }
  .tq-line > i { flex: none; z-index: 1; margin: 0 -1px; }
  .tq-part { flex: 1 1 0; min-width: 0; display: flex; align-items: center; justify-content: center; gap: 5px; position: relative; }
  .tq-part::before, .tq-part::after { content: ''; flex: 1 1 8px; height: 3px; background: var(--c); }
  .tq-part.off::before, .tq-part.off::after { opacity: 0.5; }
  .tq-part.off :is(b, .j-badge) { text-decoration: line-through; }
  .tq-part .num { display: none; }
  .tq-line.above { height: 11px; margin-top: 32px; margin-bottom: 11px; }
  .tq-line.above .tq-part { gap: 0; }
  .tq-line.above b { position: absolute; left: 3px; right: 3px; bottom: 6px; text-align: center; font-size: 13px; font-weight: 600;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tq-part.walk::before { background: none; height: 0; border-top: 3px dotted ${SUB}; }
  .tq-part.walk::after { display: none; }
  .tq-changes { color: ${SUB}; line-height: 1.5; }
  .tq-changes b { font-weight: 500; }
  .tq-changes b:not(.late, .early) { color: ${INK}; }
  .tq-big ~ .tq-meta { padding-top: 7px; }
  .tq > .tq-pc:not(:last-child) .tq-big ~ .tq-meta { padding-bottom: 5px; }
  .tq-links { display: flex; gap: 16px; margin-left: auto; }
  .tk .tq .tq-links :is(#pmap, #plegs) { height: auto; min-height: 0; margin: -6px 0; padding: 6px 0; border: 0; border-radius: 4px;
    background: none; color: ${INK}; font-size: 14px; font-weight: 500; }
  .tk .tq #plegs::after { margin-right: 2px; }
  .tq-legs { padding: 4px 0 2px; }

  /* A dark line's colour (a city bus in navy) does not show on a dark card. */
  @supports (color: oklch(from red l c h)) {
    ha-card.tk-dark .tq :is(.tq-rail, .tq-part)::before, ha-card.tk-dark .tq .tq-part::after { background: oklch(from var(--c) max(l, 0.58) c h); }
    ha-card.tk-dark .tq .tq-part.walk::before { background: none; }
  }

  /* The pins as the ticket's rings. The map is a light one on a dark card
     too, and so are they, and what shows between its tiles. */
  ha-card.tk-q .tq .ht-stop-mark { width: 11px; height: 11px; border: 2px solid #141414; box-shadow: none; background: #fff; }

  /* Direct departures: the ticket's board in the same quiet hand. */
  ha-card.tk-q .tk-l1 .tk-name { font-size: 15px; font-weight: 500; }
  ha-card.tk-q .tk-l2 span { font-weight: 500; }
  ha-card.is-planner.tk-q .deps-label { margin: 10px 4px 6px; font-size: 13px; font-weight: 500; letter-spacing: 0; text-transform: none; }
  ha-card.tk-q .tk-count .cd { font-size: 34px; font-weight: 500; letter-spacing: -0.02em; }
  ha-card.tk-q .tk-count .cd.word { font-size: 22px; }
  ha-card.tk-q .tk-in .cd { font-size: 15px; font-weight: 500; letter-spacing: 0; }
  ha-card.tk-q :is(.tk-hero, .tk-row) .badge { border-radius: 4px; font-size: 12px; }

  @container ht-plan (max-width: 360px) {
    .tq-pc { padding-left: 13px; padding-right: 13px; }
    .tq .tq-row { grid-template-columns: minmax(0, 1fr) auto; }
    .tq-row .tq-lines { grid-row: 2; grid-column: 1 / -1; }
    .tq-big span { font-size: 30px; }
    .tq-line.above b { font-size: 12px; }
    .tq-tear { gap: 8px; padding-left: 15px; padding-right: 15px; }
  }
  @container ht-plan (max-width: 250px) {
    .tq-ends { font-size: 16px; column-gap: 4px; }
    .tq-ends button::after { inset: -2px; }
    .tq .tq-set { padding: 0 6px; }
    .tq .tq-ic { width: 24px; }
    .tq-big span { font-size: 22px; }
    .tq-big b { font-size: 13px; }
    .tq-ride { grid-template-columns: 36px 12px minmax(0, 1fr); column-gap: 7px; }
    .tq-t, .tq-stop { font-size: 13px; }
    .tq-badge { grid-column: 3; grid-row: 2; justify-content: flex-end; padding-top: 3px; }
    .tq-to-head { grid-row: 3; }
    .tq-rail { grid-row: 1 / 4; margin: 9px 0 -9px; }
    .tq-t2, .tq-stop2 { grid-row: 4; }
    .tq .tl-alerts { grid-row: 5; }
    .tq-aside { padding-left: 62px; }
  }
`;
