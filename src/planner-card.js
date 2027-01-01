import { DEFAULT_MINUTES_AFTER, MINUTES_AFTER_PRESETS, clampMinutesAfter, configDataKey, departureStillDue, destRouteIds, normalizeCardConfig, pad2, refreshSeconds, tzEpochSec, tzFields, tzShiftYmd } from './config.js';
import { BKKHopCard, NARROW_ROWS_PX, TINY_ROWS_PX } from './hop-card.js';
import { addMapTiles, overlayRouteRenderer } from './lib/map-tiles.js';
import { createMap } from './lib/map-view.js';
import { errText, t } from './i18n.js';
import { sampleJourney } from './preview.js';
import { MIX_SUPPORTS } from './themes.js';
import './lib/alerts.js';
import { BkkLib } from './lib/core.js';
import { generation } from './lib/generation.js';
import { BKK_PLANNER_EDITOR } from './tags.js';
import { QUIET_CSS, couponStubHtml, leaveText, quietHtml } from './planner-quiet.js';
import { BLANK_CSS, hitHtml, stopOwner } from './planner-blank.js';
import { WHEN_CSS, WhenWheels, nextMark } from './planner-when.js';
import { DESIGN_COUPONS, DESIGN_TICKET, DESIGN_TIMES, TICKET_MAP_CSS, leafletPaneCss } from './ticket.js';

/* After a failed stop-history read, the next one waits this long: hass
   changes many times a minute. */
const HISTORY_RETRY_MS = 60 * 1000;
/* Day and clock picks wait this long for the next arrow-key step. */
const PICK_DEBOUNCE_MS = 300;
/* A failed stop search or destination list load says so for this long
   (cleared on the countdown tick), or until a search or load succeeds. */
const SEARCH_ERR_MS = 30 * 1000;
const NEAR_RETRY_MS = 30 * 1000;
/* A "now" journey whose live times broke it plans again at most this often. */
const LIVE_REPLAN_MS = 2 * 60 * 1000;
/* A destination list load that failed for the origin still picked is tried
   again this long after the failure, on the next hass update or paint (the
   editor's DEST_RETRY_MS): a passing FUTÁR or index error must not leave
   the destination picker empty until the origin is picked again. */
const DEST_RETRY_MS = 30 * 1000;
/* Each failure in a row for the same origin doubles that wait, and after
   this many retries the list stays as it is until the origin or the FUTÁR
   access changes: an error that does not pass (one FUTÁR keeps answering
   for that stop) must not reload the list for as long as the page is open. */
const DEST_RETRIES = 6;
/* Share of the HA secondary text colour in the themed title band's
   secondary text (the rest is the HA text colour). */
const HEAD_SEC_PCT = 50;
const SWAP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9,3L5,7H8V14H10V7H13M16,17V10H14V17H11L15,21L19,17H16Z"/></svg>';
const EDIT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.71,7.04C21.1,6.65 21.1,6 20.71,5.63L18.37,3.29C18,2.9 17.35,2.9 16.96,3.29L15.12,5.12L18.87,8.87M3,17.25V21H6.75L17.81,9.93L14.06,6.18L3,17.25Z"/></svg>';
const DONE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21,7L9,19L3.5,13.5L4.91,12.09L9,16.17L19.59,5.59L21,7Z"/></svg>';
const CLEAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/></svg>';

const CLOCK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12,20A8,8 0 0,0 20,12A8,8 0 0,0 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20M12,2A10,10 0 0,1 22,12A10,10 0 0,1 12,22C6.47,22 2,17.5 2,12A10,10 0 0,1 12,2M12.5,7V12.25L17,14.92L16.25,16.15L11,13V7H12.5Z"/></svg>';
const CHEVRON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z"/></svg>';

/* How long a direct plan waits for the pair's first board, which most likely
   lists the same ride (_journeyWaits). */
const DIRECT_PLAN_WAIT_MS = 1000;

export class BKKPlannerCard extends BKKHopCard {
  constructor() {
    super();
    this._searchTimer = null;
    this._destTimer = null;
    this._pickTimer = null;
    /* The blank coupon: the field used since the last pick ('from', 'to'),
       and whether the stops nearby are listed. */
    this._fill = '';
    this._nearOpen = false;
    /* The Budapest day the time pickers' "ma" and "holnap" were painted on. */
    this._whenPaintedFor = '';
    /* The Budapest day the itinerary box was painted on. */
    this._journeyPaintedFor = '';
    /* A failed stop search or destination load, kept apart from the
       board's error: the board's banner stays while a search fails or
       succeeds, and the search's own goes away on its own. */
    this._searchErr = '';
    this._searchErrAt = 0;
    /* The origin search, the destination search and the destination list
       load: a newer one (or a pick) makes the one still running stale. */
    this._originSearch = generation();
    this._destSearch = generation();
    this._destLoad = generation();
    this._dests = [];
    this._destRoutes = {};
    this._destHits = [];
    this._destsLoading = false;
    /* The origin whose reachable destinations are loaded (or loading). */
    this._destsFor = '';
    /* The FUTÁR access that list was loaded with: one loaded before the
       integration's service showed up (HA starting, an entry reload) lacks
       the BKK destinations, and loads again when it does. */
    this._destsAccess = '';
    /* When the load for _destsFor failed (0: it did not), and how many
       loads in a row for it have (the retry back-off). */
    this._destsFailedAt = 0;
    this._destsFailures = 0;
    this._pickersMounted = false;
    /* The journey plan (lib/journey-plan.js): the plan for now or for a
       chosen time, and which answer is current. The planning time lives on
       the card only: a saved time would be stale on the next visit. */
    const sources = BkkLib.journeyPlanSources(this._ctx);
    this._planner = { ...sources, now: async (pair) => (this._sampling() ? sampleJourney() : sources.now(pair)) };
    this._plan = BkkLib.journeyPlan({
      planner: this._planner,
      now: () => this._ctx.now(),
      changed: (part) => (part === 'journey' ? this._paintJourney() : this._paint()),
    });
    /* The timer of a first board still on its way: a direct plan waits for
       that board until it ends (_journeyWaits). */
    this._boardWait = null;
    /* Taken off the page while that timer ran. */
    this._waitCut = false;
    /* The itinerary a journey map open still waiting draws (_openJourneyMap). */
    this._openingJourney = null;
    /* With both ends picked the title names the route and the pickers fold
       away; the edit button opens them again until the next destination. */
    this._editRoute = false;
    /* In the quiet designs the time's controls fold away too. */
    this._editWhen = false;
    /* The coupons' open time wheels (planner-when.js): which time they set,
       and that time's button with what stood on it. */
    this._wheels = null;
    this._wheelsFor = '';
    this._wheelsOn = null;
  }

  static async getConfigElement() {
    if (!customElements.get(BKK_PLANNER_EDITOR)) {
      await customElements.whenDefined(BKK_PLANNER_EDITOR);
    }
    return document.createElement(BKK_PLANNER_EDITOR);
  }

  static getStubConfig() {
    return {
      name: '',
      design: DESIGN_TICKET,
      language: 'auto',
      minutesAfter: DEFAULT_MINUTES_AFTER,
      stopId: '',
      stopName: '',
      destKey: '',
      destName: '',
      destStopId: '',
      routeIds: [],
    };
  }

  getCardSize() {
    return Math.max(6, super.getCardSize() + 3);
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 'auto', min_rows: 6 };
  }

  _departMode() {
    return 'all';
  }

  _shouldPoll() {
    return false;
  }

  /* Back on the view after a while, the departures and countdowns on screen
     are stale: plan again (the journey plan's rule). */
  _shouldReloadOnConnect() {
    return this._plan.wantsReload(!!(this._rows && this._rows.length));
  }

  /* A board left in front (a wall tablet, a tab kept open) goes stale too:
     with no poll, its rows run out one by one and the itinerary under them has
     left long ago. "Now" plans again on the countdown tick once the plan
     is as stale as one seen again after a while away. */
  _tickPaint() {
    super._tickPaint();
    this._paintLeave();
    /* No poll repaints the itineraries: a name asked for in vain before, or
       one another card got meanwhile. */
    if (this._nameTrains()) this._paintJourney();
    this._rollWhenPickers();
    if (this._searchErr && Date.now() - this._searchErrAt >= SEARCH_ERR_MS) this._showSearchErr('');
    /* A ride's alert ran out: the journey without it. */
    if (this._alertEdge && Date.now() / 1000 > this._alertEdge) this._paintJourney();
    const cfg = this._config || {};
    if (!cfg.stopId || !cfg.destKey) return;
    if (this._reloadActive || !this.isConnected || this._pageHidden()) return;
    if (this._plan.stale) {
      this._reloadSafe();
      return;
    }
    this._refreshLive();
    this._followMap();
  }

  /* The board does not poll here, but a vehicle on an open map moves: while
     one is up, the board runs again once every poll interval, and the map
     follows its rows as on a departure card (_syncOpenMap). The plan under
     the board stays (_boardSettled). */
  _followMap() {
    const p = this._pollRun;
    if (!p || p.busy || this._runs.stale(p.gen) || this._plan.timed) return;
    if (!this._mapState || this._openMapKey === 'journey') return;
    if (Date.now() - this._boardAt < refreshSeconds((this._config || {}).refresh) * 1000) return;
    this._runPoll(p);
  }

  /* The quiet designs stand on the ticket's paper, its board included. */
  _isTicket() {
    return super._isTicket() || this._isQuiet();
  }

  _isQuiet() {
    const { design } = this._config || {};
    return design === DESIGN_COUPONS || design === DESIGN_TIMES;
  }

  /* The coupons carry what the head otherwise does (the route, the time,
     swap and edit) once there is a pair to plan. */
  _isCoupons() {
    return (this._config || {}).design === DESIGN_COUPONS;
  }

  _headOnCoupon() {
    return this._isCoupons() && this._pickersMounted && this._routePicked() && !!this._config.stopId;
  }

  /* The coupons with a stop still missing, or its stops being changed: a
     ticket to fill in. */
  _isBlank() {
    return this._isCoupons() && this._pickersMounted && (this._editRoute || !this._routePicked());
  }

  /* The framed field, which a tap on a stop fills: the one used last, else
     the first empty one. */
  _fillTo() {
    return this._fill || ((this._config || {}).stopName ? 'to' : 'from');
  }

  /* The blank ticket's parts: the suggestions and both fields' hits share
     the place under the tear, where the field in use has its own. In the
     other layouts each stands under its field. */
  _syncBlank() {
    const plan = this._planEl('pplan');
    if (!plan) return;
    const on = this._isBlank();
    const fav = this._planEl('pfav');
    const boxes = { from: this._planEl('phits'), to: this._planEl('pdhits') };
    const stub = this._planEl('pstub');
    const home = on ? stub.lastElementChild : null;
    plan.classList.toggle('blank', on);
    plan.classList.toggle('tq', on);
    plan.classList.toggle('more', on && this._routePicked());
    if ((fav.parentNode === stub.lastElementChild) !== on) {
      if (on) home.append(fav, boxes.from, boxes.to);
      else {
        this._planEl('pstop').parentNode.append(fav, boxes.from);
        this._planEl('pdest').parentNode.append(boxes.to);
      }
    }
    const to = this._fillTo();
    ['pq', 'pdq'].forEach((id) => {
      const input = this._planEl(id);
      input.closest('.place').classList.toggle('on', on && (id === 'pq') === (to === 'from'));
    });
    if (!on) {
      fav.hidden = false;
      Object.values(boxes).forEach((box) => { box.hidden = false; });
      return;
    }
    this._paintFav();
    const lang = this._lang();
    const box = boxes[to];
    const typed = (this._planEl(to === 'from' ? 'pq' : 'pdq').value || '').trim().length > 1;
    const near = to === 'from' && this._nearOpen;
    const list = !!box.childNodes.length && (typed || near || !fav.childNodes.length);
    fav.classList.remove('hidden');
    fav.hidden = list;
    Object.values(boxes).forEach((b) => { b.hidden = !(list && b === box); });
    stub.hidden = !list && !fav.childNodes.length;
    const title = !list ? 'plannerOften' : typed ? 'plannerFound' : near ? 'plannerNearby' : box.querySelector('.hit') ? 'plannerReach' : '';
    const text = title ? t(lang, title) : '';
    const tear = stub.firstElementChild;
    if (tear.textContent !== text) tear.innerHTML = text ? `<span>${BkkLib.esc(text)}</span>` : '';
  }

  /* One end of the route taken off the ticket; the other stays. */
  _clearEnd(end, ev) {
    const byKey = this._pickedByKey(ev);
    const gone = end === 'from'
      ? { stopId: '', stopName: '', stopLat: undefined, stopLon: undefined, stopKind: '' }
      : { destKey: '', destName: '', destStopId: '', destLat: undefined, destLon: undefined, destKind: '' };
    this._config = Object.assign({}, this._config, gone, { routeIds: [] });
    this._fill = end;
    this._invalidatePlan();
    if (end === 'from') this._dropDests();
    this._clearPickerInputs();
    this._paint();
    if (byKey) this._planEl(end === 'from' ? 'pq' : 'pdq').focus({ preventScroll: true });
    if (end === 'to') this._ensureDests();
  }

  /* The destinations of an origin that is no longer there; a load still
     running belongs to it too. */
  _dropDests() {
    this._dests = [];
    this._destRoutes = {};
    this._destsFor = '';
    this._destLoad.bump();
    this._destsLoading = false;
  }

  _applyTheme() {
    super._applyTheme();
    if (!this._elCard) return;
    this._elCard.classList.toggle('tk-q', this._isQuiet());
    this._elCard.classList.toggle('tk-cp', this._isCoupons());
  }

  /* The rows, and the positions on them, may be minutes old by now. */
  async _openVehicleMap(row) {
    await super._openVehicleMap(row);
    this._followMap();
  }

  /* The timetable journey on screen (a chosen time's itineraries too)
     follows its city rides' live delays between plans, as the departure
     card's rows do: once every poll interval, on the countdown tick, its
     rides are asked of the realtime feeds again and the journey retimed in
     place (journey.js, refreshLiveJourneys). A ride now cancelled, or late
     enough to miss its change, is marked so and needs another plan: "now"
     plans again, at most once in LIVE_REPLAN_MS, so a journey the
     timetable keeps broken does not plan on every poll; a chosen time
     keeps the marked itinerary. */
  _refreshLive() {
    if (this._liveBusy) return;
    const now = Date.now();
    if (now - (this._liveAt || 0) < refreshSeconds((this._config || {}).refresh) * 1000) return;
    const plan = this._plan;
    const journeys = plan.timed ? plan.list.slice() : [plan.shown].filter(Boolean);
    if (!journeys.some((j) => (j.legs || []).some((leg) => leg && !leg.walk && leg.live))) return;
    this._liveAt = now;
    this._liveBusy = true;
    const pair = plan.pairToken();
    BkkLib.refreshLiveJourneys(this._ctx.hass(), journeys).then((res) => {
      if (!plan.samePair(pair) || !this.isConnected) return;
      if (res.changed.length) this._paintJourney();
      const shown = plan.shown;
      if (!plan.timed && shown && res.broken.indexOf(shown) >= 0
        && Date.now() - (this._liveReplanAt || 0) >= LIVE_REPLAN_MS && !this._reloadActive) {
        this._liveReplanAt = Date.now();
        this._reloadSafe();
      }
    }).catch(() => { /* the plan keeps its times */ })
      .finally(() => { this._liveBusy = false; });
  }

  /* The editor (every stop pick) or a dashboard reload hands the card a new
     pair: the itinerary on screen, and a journey map still opening, belong
     to the old one. The base class drops the rows; this drops the plan. */
  setConfig(given) {
    /* The walk to the stop is the departure card's option: here the trip is
       planned from the door, and rows it hid would just be missing. */
    const config = Object.assign({}, given);
    delete config.walkMinutes;
    const prevKey = this._configDataKey != null ? configDataKey(this._config) : null;
    if (prevKey != null && prevKey !== configDataKey(normalizeCardConfig(config))) {
      this._plan.reset();
      this._editRoute = false;
    }
    super.setConfig(config);
    this._plan.relang(this._planPair());
  }

  /* In the card editor: the plan goes over to the next card too. */
  _takeOver(before) {
    super._takeOver(before);
    if (before._configDataKey !== this._configDataKey) return;
    this._editRoute = before._editRoute;
    this._editWhen = before._editWhen;
    this._legsOpen = before._legsOpen;
    this._plan.restore(before._plan.save());
    this._plan.relang(this._planPair());
    /* A plan is not asked again for a new colour. */
    if (this._plan.shown && !before._accessArrived) this._accessArrived = false;
  }

  /* Itineraries are the planner's sample, no board of rides. */
  _loadSample() {
    this._rawRows = [];
    this._rows = [];
  }

  _noteText() {
    return t(this._lang(), 'previewSamplePlanner');
  }

  /* A planner's own title gives way to the route: over the sample both are
     there, as the form sets it. */
  _paintNote() {
    super._paintNote();
    if (!this._elTitle) {
      this._elTitle = document.createElement('div');
      this._elTitle.className = 'head';
    }
    if (this._sampling() && this._pickersMounted) this._elHead.before(this._elTitle);
    else this._elTitle.remove();
    this._elTitle.textContent = this._header();
  }

  /* A new origin, destination or a swap: whatever the running reload or
     journey lookup still fetches belongs to the old pair and must not paint. */
  _invalidatePlan() {
    this._runs.bump();
    this._plan.reset();
    /* So do the searches typed or still running: their hits would paint
       under a field that was just picked or cleared. */
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    if (this._destTimer) { clearTimeout(this._destTimer); this._destTimer = null; }
    this._originSearch.bump();
    this._destSearch.bump();
    this._reloadActive = false;
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
    this._rows = [];
    this._rawRows = [];
    this._err = '';
    this._searchErr = '';
  }

  /* A search or destination load that failed: worded at paint, like the
     board's error. An empty err clears it (repainting only if one was up). */
  _showSearchErr(err) {
    if (!err && !this._searchErr) return;
    this._searchErr = err || '';
    this._searchErrAt = err ? Date.now() : 0;
    this._paint();
  }

  /* The board's error and a search's, both when both are up. */
  _errMessage(lang) {
    const board = super._errMessage(lang);
    const search = this._searchErr ? errText(lang || this._lang(), this._searchErr) : '';
    if (!search || search === board) return board;
    return board ? `${board} \u00b7 ${search}` : search;
  }

  /* A chosen time plans itineraries for that moment. The live departure
     board stays for "now": FUTÁR, the GTFS indexes and ELVIRA all answer
     for the present. The plan for now is asked beside the board, not after
     it: the board waits for its slowest source (ELVIRA, FUTÁR's name
     searches, a Transitous fill), which the plan needs nothing of. */
  /* Its stops are picked on the card, never only named. */
  async _nameStops() { return true; }

  async _reload() {
    this._plan.begin();
    /* A plan made now has this moment's live delays already. */
    this._liveAt = Date.now();
    this._endBoardWait();
    if (!this._plan.timed) return this._reloadNow();
    const gen = this._runs.bump();
    this._reloadActive = true;
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
    this._rows = [];
    this._rawRows = [];
    this._err = '';
    this._loading = false;
    this._paint();
    this._considerJourney();
    if (!this._runs.stale(gen)) this._reloadActive = false;
  }

  async _reloadNow() {
    const cfg = this._config || {};
    if (cfg.stopId && cfg.destKey) {
      /* What is on screen stays there while the pair loads again. */
      if (!this._plan.shown && !this._visibleRows().length) {
        this._boardWait = setTimeout(() => this._boardArrived(), DIRECT_PLAN_WAIT_MS);
      }
      this._considerJourney();
    }
    const run = super._reload();
    const gen = this._runs.token();
    try {
      await run;
    } finally {
      /* A board that failed never settled. */
      if (!this._runs.stale(gen)) this._boardArrived();
    }
  }

  _boardSettled() {
    /* A run for the open map (_followMap) is no new plan. */
    if (this._pollRun && this._pollRun.busy) return;
    this._considerJourney();
    this._boardArrived();
  }

  /* The board has its rows, or has none, or takes too long: a direct plan
     that waited shows. */
  _boardArrived() {
    if (this._endBoardWait() && this._plan.shown) this._paint();
  }

  _endBoardWait() {
    const waited = this._boardWait !== null;
    clearTimeout(this._boardWait);
    this._boardWait = null;
    return waited;
  }

  /* The stop pair as the journey plan takes it. */
  _planPair() {
    const cfg = this._config || {};
    return {
      origin: { id: cfg.stopId, name: cfg.stopName || '', lat: cfg.stopLat, lon: cfg.stopLon },
      dest: { id: cfg.destStopId || '', name: cfg.destName || '', lat: cfg.destLat, lon: cfg.destLon },
      horizon: clampMinutesAfter(cfg.minutesAfter),
      lang: this._lang(),
    };
  }

  _considerJourney() {
    this._plan.consider(this._planPair());
  }

  set hass(hass) {
    super.hass = hass;
    if (!this._pickersMounted) return;
    /* The suggestions are this user's stops: they wait for hass to say who
       that is, and follow a new login. */
    /* "Near me" shows once the place it looks from has coordinates, and
       goes when they do. */
    const near = !!this._nearPlace();
    if (this._historyDue((hass && hass.connection) || null) || near !== !!this._nearShown) {
      this._nearShown = near;
      this._paintFav();
      this._syncBlank();
    }
    this._ensureDests();
  }

  /* Language from hass after the pickers were drawn: their labels, the
     time switch and the hints under the fields follow, not only the board. */
  _langChanged() {
    if (this._pickersMounted) this._syncPickerLabels();
    super._langChanged();
    this._plan.relang(this._planPair());
  }

  /* A hint under a search field keeps its i18n key, so a language change
     rewrites the same hint (a typed query's "no results" stays that). */
  _hintText(key) {
    const lang = this._lang();
    return key.indexOf('mode.') === 0 ? t(lang, 'mode').all[key.slice(5)] : t(lang, key);
  }

  _hint(box, key) {
    box.innerHTML = `<span class="hint" data-hint="${BkkLib.esc(key)}">${BkkLib.esc(this._hintText(key))}</span>`;
    this._sayAt(box, this._hintText(key));
  }

  /* How many hits a search ended with. */
  _sayHits(box, n) {
    this._sayAt(box, t(this._lang(), 'plannerHitsSay', n));
  }

  /* What happened under a search field, read out only while the focus is at
     that field. With the focus elsewhere it takes back its own last message,
     never the other field's. */
  _sayAt(box, text) {
    /* What it lists is there by then. */
    Promise.resolve().then(() => this._syncBlank());
    const active = this.shadowRoot.activeElement;
    const field = this._planEl(box.id === 'phits' ? 'pq' : 'pdq').closest('.place');
    const here = field.contains(active) || box.contains(active);
    if (here) this._sayBox = box;
    if (this._sayBox === box) this._say('psay', here ? text : '');
  }

  /* Reads a message out: into a region that is always there, since one that
     arrives with its text is often not announced. */
  _say(id, text) {
    const region = this._planEl(id);
    if (region && region.textContent !== text) region.textContent = text;
  }

  _repaintHints() {
    ['phits', 'pdhits'].forEach((id) => {
      const box = this._planEl(id);
      const span = box && !box.querySelector('.hit') ? box.querySelector('.hint[data-hint]') : null;
      if (span) span.textContent = this._hintText(span.getAttribute('data-hint'));
    });
  }

  _emptyBodyMessage(lang, cfg) {
    if (this._plan.timed) return '';
    /* The pickers above already ask for both stops. */
    if (!cfg.stopId || !cfg.destKey) return '';
    const journey = this._plan.shown;
    if (journey && journey.legs && journey.legs.length && !this._journeyWaits(journey)) return '';
    if (this._plan.loading) return t(lang, 'cardLoading');
    /* An outage is not "no departures"; the board's own state comes first. */
    if (this._plan.failed && !this._loading && !this._err) return t(lang, 'plannerSearchFailed');
    return super._emptyBodyMessage(lang, cfg);
  }

  disconnectedCallback() {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    if (this._destTimer) { clearTimeout(this._destTimer); this._destTimer = null; }
    if (this._pickTimer) { clearTimeout(this._pickTimer); this._pickTimer = null; }
    this._closeWheels();
    this._waitCut = this._endBoardWait();
    this._teardownPlannerInlineMap();
    super.disconnectedCallback();
  }

  connectedCallback() {
    super.connectedCallback();
    if (!this._painted) return;
    /* Detached across Budapest midnight (another view, a closed dashboard),
       the title and the pickers still say yesterday's "ma": roll them now,
       not on the first tick up to 15 s later. */
    this._rollWhenPickers();
    this._ensureDests();
    /* Moved while a direct plan waited for the board: nothing else paints
       it before that board is in. */
    const cut = this._waitCut;
    this._waitCut = false;
    if (cut && this._plan.shown) {
      this._paint();
      return;
    }
    if (this._plannerMap) return;
    const host = this._journeyHost && this._journeyHost.querySelector('.journey-plan');
    if (host && host.querySelector('#pjmap')) this._mountPlannerInlineMap(host);
  }

  /* A destination list held back while the tab was in the background
     (_ensureDests) loads once it is in front again. */
  _visibilityChanged() {
    super._visibilityChanged();
    if (!this._pageHidden()) this._ensureDests();
  }

  _teardownPlannerInlineMap() {
    const map = this._plannerMap;
    this._plannerMap = null;
    if (map) {
      try { map.remove(); } catch (_e) { /* ignore */ }
    }
  }

  _drawJourneyPolylines(L, map, segs, opts) {
    if (!Array.isArray(segs) || !segs.length) return [];
    opts = opts || {};
    const clickable = !!opts.interactive;
    const allPts = [];
    const lineBase = { lineJoin: 'round', lineCap: 'round', noClip: true };
    segs.forEach((seg) => {
      const shape = seg.shape;
      shape.forEach((pt) => allPts.push(pt));
      if (opts.quiet) {
        /* White under the thin line: a green or yellow one is lost on the map. */
        L.polyline(shape, { color: '#fff', weight: 6.5, opacity: 0.9, interactive: false, ...lineBase }).addTo(map);
        L.polyline(shape, Object.assign(seg.walk
          ? { color: '#888888', weight: 2.5, dashArray: '1 6', interactive: false }
          : { color: seg.color, weight: 3.5, interactive: false }, lineBase)).addTo(map);
      } else if (seg.walk) {
        L.polyline(shape, Object.assign({
          color: '#1a1a1a', weight: 5, opacity: 0.35, dashArray: '8 8', interactive: false,
        }, lineBase)).addTo(map);
        L.polyline(shape, Object.assign({
          color: '#888888', weight: 3, opacity: 0.95, dashArray: '8 8', interactive: clickable,
        }, lineBase)).addTo(map);
      } else {
        L.polyline(shape, Object.assign({
          color: '#1a1a1a', weight: 7, opacity: 0.45, interactive: false,
        }, lineBase)).addTo(map);
        L.polyline(shape, Object.assign({
          color: seg.color, weight: 5, opacity: 0.98, interactive: clickable,
        }, lineBase)).addTo(map);
      }
    });
    /* Boarding and alighting stop of every ride. The big map names them all,
       the ticket's small one the first and the last, the table's none. */
    const lang = this._lang();
    const pins = BkkLib.journeyStopPins(segs);
    const ends = opts.labels === 'ends' ? pins.filter((_pin, i) => i === 0 || i === pins.length - 1) : pins;
    this._pinSides(ends, allPts);
    pins.forEach((pin) => {
      const named = !!opts.labels && ends.includes(pin);
      L.marker(pin.pt, {
        icon: this._stopPinIcon(L, opts.labels === 'ends' ? { ...pin, label: '' } : pin, lang, named),
        zIndexOffset: pin.kind === 'alight' ? 500 : 520,
        keyboard: false,
        interactive: clickable || opts.labels === true,
      }).addTo(map);
    });
    return allPts;
  }

  /* Refits once the layout settles. No animation: a zoom animation ends on
     a 250 ms timer of Leaflet's own that throws once the map is removed (an
     itinerary folded or swapped right away), and remove() cannot cancel it.
     A refit due after that skips the removed map. */
  _fitJourneyView(L, map, allPts, pad, alive, touched, below = 0) {
    if (!map || !allPts || allPts.length < 2) return;
    const bounds = L.latLngBounds(allPts);
    const apply = () => {
      if (!alive()) return;
      try {
        map.invalidateSize();
        /* The rider already zoomed or dragged: keep their view. */
        if (touched && touched()) return;
        map.fitBounds(bounds, { paddingTopLeft: [pad, pad], paddingBottomRight: [pad, pad + below], maxZoom: 14, animate: false });
      } catch (_e) { /* ignore */ }
    };
    apply();
    requestAnimationFrame(() => { apply(); requestAnimationFrame(apply); });
    setTimeout(apply, 200);
  }

  _fmtClock(ms) {
    return ms ? BkkLib.hm(Math.round(ms / 1000)) : '';
  }

  /* "ma 07:30", "holnap 07:30", or "h 10.20. 07:30" in Budapest time. */
  _whenText(ms) {
    const lang = this._lang();
    const f = tzFields(new Date(ms));
    const today = tzFields(new Date(Date.now()));
    /* Calendar tomorrow, not now + 24 h: on a DST day those differ. */
    const tomorrow = (() => {
      const ymd = tzShiftYmd(`${today.y}${pad2(today.mo)}${pad2(today.d)}`, 1);
      return { y: Number(ymd.slice(0, 4)), mo: Number(ymd.slice(4, 6)), d: Number(ymd.slice(6, 8)) };
    })();
    const clock = `${pad2(f.h)}:${pad2(f.mi)}`;
    const same = (a, b) => a.y === b.y && a.mo === b.mo && a.d === b.d;
    if (same(f, today)) return `${t(lang, 'plannerToday')} ${clock}`;
    if (same(f, tomorrow)) return `${t(lang, 'plannerTomorrow')} ${clock}`;
    const day = new Intl.DateTimeFormat(lang === 'hu' ? 'hu-HU' : 'en-GB', {
      timeZone: 'Europe/Budapest', weekday: 'short', month: 'numeric', day: 'numeric',
    }).format(new Date(ms));
    return `${day} ${clock}`;
  }

  /* Departure → arrival as a vertical timeline in the line colours. */
  _legTimeline(journey) {
    const lang = this._lang();
    const esc = BkkLib.esc;
    const legs = journey.legs || [];
    const items = [];
    legs.forEach((leg) => {
      if (leg.walk) {
        const walkKey = leg.stationWalk ? 'plannerStationWalk' : 'plannerWalk';
        items.push(`<li class="tl-walk"><span class="tl-t">${esc(this._fmtClock(leg.startMs))}</span>`
          + `<div class="tl-b"><ha-icon icon="mdi:walk"></ha-icon>${esc(t(lang, walkKey, [leg.minutes, leg.meters]))}</div></li>`);
        return;
      }
      if (leg.waitMin >= 1) {
        items.push(`<li class="tl-wait"><span class="tl-t"></span>`
          + `<div class="tl-b">${esc(t(lang, 'plannerWait', leg.waitMin))}</div></li>`);
      }
      const hex = String(leg.color || '').replace('#', '');
      const tone = /^[0-9a-fA-F]{6}$/.test(hex) ? BkkLib.rideMapColor(leg) : 'var(--ht-ac)';
      /* A timetable ride the realtime feeds answered: its live times, in
         the departure board's red (late) or green (early). */
      const liveAt = (sec, early) => {
        const min = Math.round(Number(sec || 0) / 60);
        if (min >= 1) return { cls: ' late', tip: t(lang, 'tipDelay', min) };
        if (min <= -1) return { cls: ' early', tip: t(lang, early, Math.abs(min)) };
        return { cls: '', tip: '' };
      };
      const dep = liveAt(leg.delay, 'tipEarly');
      const arr = liveAt(leg.arrDelay, 'plannerEarlyArr');
      const mark = this._legMark(leg);
      /* In words too, but for a ride that cannot be taken. */
      const word = (x) => (x.tip && !mark ? ` <span class="tl-dly${x.cls}">${esc(x.tip)}</span>` : '');
      const markTag = mark ? `<span class="rt-tag" title="${esc(mark.tip)}">${esc(mark.text)}</span>` : '';
      const tipAttr = (x) => (x.tip ? ` title="${esc(x.tip)}"` : '');
      items.push(`<li class="tl-ride${mark ? mark.cls : ''}" style="--c:${esc(tone)}">`
        + `<span class="tl-t${dep.cls}"${tipAttr(dep)}>${esc(this._fmtClock(leg.startMs))}</span>`
        + `<div class="tl-b"><div class="tl-from"><span class="tl-stop">${esc(leg.from || '')}</span>${word(dep)}</div>`
        + `<div class="tl-line">${this._legBadge(leg)}`
        + `<span class="tl-head">${esc(leg.headsign || leg.to || '')}</span>`
        + `${markTag}<span class="tl-min">${esc(t(lang, 'plannerRide', leg.minutes))}</span></div>`
        + `<div class="tl-off"><span class="tl-at${arr.cls}"${tipAttr(arr)}>${esc(this._fmtClock(leg.endMs))}</span> ${esc(leg.to || '')}${word(arr)}</div>`
        + `${this._legAlertsHtml(leg, lang)}</div></li>`);
    });
    const last = legs[legs.length - 1];
    if (last) {
      items.push(`<li class="tl-end"><span class="tl-t">${esc(this._fmtClock(journey.endMs || last.endMs))}</span>`
        + `<div class="tl-b"><div class="tl-stop">${esc(last.to || '')}</div></div></li>`);
    }
    return `<ol class="tl">${items.join('')}</ol>`;
  }

  /* A ride's disruptions (alerts.js, from Transitous): each header, its
     description as the tooltip, linked where the source gives a link. */
  _legAlertsHtml(leg, lang) {
    const esc = BkkLib.esc;
    /* Those in force during the ride and not over yet: an itinerary kept on
       screen outlives its alerts. The next end is when the tick paints
       again. */
    const now = Date.now() / 1000;
    const from = Math.max(now, (Number(leg && leg.startMs) || 0) / 1000);
    const until = (Number(leg && leg.endMs) || 0) / 1000;
    /* Transitous' (alerts) and the realtime feeds' (liveAlerts). */
    const alerts = BkkLib.mergeAlerts(leg && leg.alerts, leg && leg.liveAlerts)
      .filter((a) => BkkLib.alertActive(a, from, until));
    alerts.forEach((a) => {
      const end = Number(a.end) || 0;
      if (end > now && (!this._alertEdge || end < this._alertEdge)) this._alertEdge = end;
    });
    if (!alerts.length) return '';
    const items = alerts.map((a) => {
      const head = BkkLib.alertText(a, lang);
      const desc = BkkLib.alertText(a, lang, 'desc');
      const tip = desc && desc !== head ? ` title="${esc(desc)}"` : '';
      const text = a.url
        ? `<a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(head)}</a>`
        : esc(head);
      return `<li${tip}><svg class="tl-alert-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2,3H22V13H18V21H16V13H8V21H6V13H2V3M18.97,11L20,9.97V7.15L16.15,11H18.97M13.32,11L19.32,5H16.5L10.5,11H13.32M7.66,11L13.66,5H10.83L4.83,11H7.66M5.18,5L4,6.18V9L8,5H5.18Z"/></svg><span>${text}</span></li>`;
    }).join('');
    return `<ul class="tl-alerts" aria-label="${esc(t(lang, 'legAlerts', alerts.length))}">${items}</ul>`;
  }

  /* What the live data says against a timetable ride: cancelled, passing
     its stop by, or gone before the ride ahead of it arrives. */
  _legMark(leg) {
    const lang = this._lang();
    if (leg.canceled) return { cls: ' gone', text: t(lang, 'rowCanceled'), tip: t(lang, 'tipCanceled') };
    if (leg.skipped) return { cls: ' gone', text: t(lang, 'rowSkipped'), tip: t(lang, 'tipSkipped') };
    if (leg.missed) return { cls: ' missed', text: t(lang, 'plannerMissed'), tip: t(lang, 'tipMissed') };
    return null;
  }

  /* The rides of a journey as badges for its table row (one that cannot be
     taken struck through); a walk-only trip shows its walk. */
  _rideChips(journey) {
    const esc = BkkLib.esc;
    const legs = journey.legs || [];
    const rides = legs.filter((leg) => !leg.walk);
    if (!rides.length) {
      const min = legs.reduce((n, leg) => n + (Number(leg.minutes) || 0), 0);
      return `<span class="chip-walk"><ha-icon icon="mdi:walk"></ha-icon>${esc(min)}</span>`;
    }
    return rides.map((leg) => this._legBadge(leg, this._legMark(leg))).join('<span class="chip-sep">\u203a</span>');
  }

  /* An itinerary's departure and arrival as markup. */
  _itineraryTimes(journey) {
    const esc = BkkLib.esc;
    let start = '';
    let end = '';
    if (journey.startMs && journey.endMs) {
      /* Name the day when the trip does not start on the asked-for day, and
         mark an arrival after midnight with +1. */
      const ref = this._plan.timed ? this._plan.when.at : Date.now();
      const day = (ms) => {
        const f = tzFields(new Date(ms));
        return Date.UTC(f.y, f.mo - 1, f.d) / 86400000;
      };
      const clock = this._fmtClock(journey.startMs);
      if (day(journey.startMs) === day(ref)) {
        start = esc(clock);
      } else {
        const label = this._whenText(journey.startMs);
        start = `<small>${esc(label.slice(0, label.length - clock.length).trim())}</small>${esc(clock)}`;
      }
      const plus = day(journey.endMs) - day(journey.startMs);
      end = `${esc(this._fmtClock(journey.endMs))}${plus > 0 ? `<sup>+${plus}</sup>` : ''}`;
    }
    return { start, end };
  }

  /* On a ticket the closed rows before and after the open one are a piece each,
     which paints their surface once. */
  _itineraryRuns(rows, open) {
    if (!this._isTicket()) return rows.join('');
    const at = open >= 0 && open < rows.length ? open : rows.length;
    const run = (part) => (part.length ? `<div class="itin-run">${part.join('')}</div>` : '');
    return run(rows.slice(0, at)) + (rows[at] || '') + run(rows.slice(at + 1));
  }

  /* One itinerary as a table row (departure, rides, transfers, arrival,
     duration); open, it unfolds in place into its summary, inline map,
     timeline and full-map button. */
  _itineraryHtml(journey, idx, open) {
    const lang = this._lang();
    const esc = BkkLib.esc;
    const { start, end } = this._itineraryTimes(journey);
    const meta = [t(lang, 'plannerTransfers', journey.transfers)];
    if (journey.walkMin) meta.push(t(lang, 'plannerWalkTotal', journey.walkMin));
    if (journey.waitMin) meta.push(t(lang, 'plannerWait', journey.waitMin));
    const mapBtn = `<button type="button" id="pmap">${esc(t(lang, 'plannerShowMap'))}</button>`;
    const body = open
      ? `<div class="itin-body${this._isTicket() && !this._legsShown(journey) ? ' brief' : ''}">${this._isTicket() ? this._legBar(journey) : ''}<div class="itin-meta">${esc(meta.join(' \u00b7 '))}</div>`
        + `<div id="pjmap" class="j-map" hidden></div>${this._legTimeline(journey)}`
        + `${this._isTicket() ? `<div class="itin-acts">${mapBtn}<button type="button" id="plegs" aria-expanded="${
          this._legsShown(journey)}">${esc(t(lang, 'ticketDetails'))}</button></div>` : mapBtn}</div>`
      : '';
    return `<div class="itin${open ? ' open' : ''}">`
      + `<button type="button" class="itin-head" data-i="${idx}" aria-expanded="${open ? 'true' : 'false'}">`
      + `<span class="itin-time">${start}</span>`
      + `<span class="itin-legs">${this._rideChips(journey)}</span>`
      + `<span class="itin-x">${esc(Number(journey.transfers) || 0)}</span>`
      + `<span class="itin-end">${end}</span>`
      + `<span class="itin-dur">${this._durationHtml(journey)}</span>`
      + `</button>${body}</div>`;
  }

  /* Column heads over the itinerary rows. */
  _itineraryCols() {
    const lang = this._lang();
    const esc = BkkLib.esc;
    return `<div class="itin-cols"><span>${esc(t(lang, 'plannerColDepart'))}</span>`
      + `<span>${esc(t(lang, 'plannerColLines'))}</span><span>${esc(t(lang, 'plannerColTransfers'))}</span>`
      + `<span>${esc(t(lang, 'plannerColArrive'))}</span><span>${esc(t(lang, 'plannerColTime'))}</span></div>`;
  }

  /* Whether the plan for now has an itinerary to show over the board. */
  _journeyLeads(visible) {
    const journey = this._plan.shown;
    return !!(journey && journey.legs && journey.legs.length
      && (visible.length ? BkkLib.journeyBeatsBoard(journey, visible) : !this._journeyWaits(journey)));
  }

  /* A plan without a change is a ride the first board most likely lists
     itself: shown before it, the box would give way to the rows a moment
     later. One with a change is no row of the board and shows at once. */
  _journeyWaits(journey) {
    return this._boardWait !== null && journey.legs.filter((leg) => !leg.walk).length < 2;
  }

  /* One map on the card: an itinerary brings its own. */
  _ticketMapRow() {
    if (this._plan.timed || this._journeyLeads(this._visibleRows())) return null;
    /* `times` has no map on the card, only the large one. */
    if (this._config.design === DESIGN_TIMES) return null;
    return super._ticketMapRow();
  }

  /* The ticket's bar of an itinerary: each leg as long as it takes. */
  _legBar(journey) {
    const part = (min, color) => (min > 0
      ? `<i${color ? ` style="flex-grow:${min};--c:${BkkLib.esc(color)}"` : ` class="gap" style="flex-grow:${min}"`}></i>` : '');
    return `<div class="leg-bar" aria-hidden="true">${(journey.legs || []).map((leg) => {
      const min = Number(leg.minutes) || 0;
      if (leg.walk) return part(min);
      return part(Number(leg.waitMin) || 0) + part(min, BkkLib.normMapHex(leg.color) ? BkkLib.rideMapColor(leg) : 'var(--ht-ac)');
    }).join('')}</div>`;
  }

  /* The ticket folds the timeline away until asked for, but not one that has
     something to say: a disruption, or a ride that cannot be taken. The
     reader's own choice holds for that itinerary with what it said then. */
  _legsShown(journey) {
    const now = this._legsState(journey);
    return this._legsOpen && this._legsOpen.of === now.of ? this._legsOpen.open : now.news;
  }

  _legsState(journey) {
    const lang = this._lang();
    const rides = (journey.legs || []).filter((leg) => !leg.walk);
    const said = rides.map((leg) => ((this._legMark(leg) || {}).text || '') + this._legAlertsHtml(leg, lang));
    return { news: said.some(Boolean), of: JSON.stringify([rides.map((leg) => leg.tripId || leg.label), said]) };
  }

  /* An itinerary's length: in the ticket its number stands out. */
  _durationHtml(journey) {
    const lang = this._lang();
    const esc = BkkLib.esc;
    const min = Number(journey.durationMin) || 0;
    if (!this._isTicket() || !min) return esc(t(lang, 'plannerDuration', journey.durationMin));
    return min < 100 ? `<b>${min}</b> ${esc(t(lang, 'ticketMin'))}`
      : `<b>${Math.floor(min / 60)}:${pad2(min % 60)}</b> ${esc(t(lang, 'ticketHour'))}`;
  }

  /* What the quiet designs (planner-quiet.js) ask the card for. */
  _quietView(journey) {
    const cfg = this._config || {};
    const lang = this._lang();
    return {
      lang,
      from: cfg.stopName || '',
      to: cfg.destName || '',
      now: !this._plan.timed,
      details: this._legsShown(journey),
      clock: (ms) => this._fmtClock(ms),
      times: (j) => this._itineraryTimes(j),
      badge: (leg) => this._legBadge(leg),
      mark: (leg) => this._legMark(leg),
      alerts: (leg) => this._legAlertsHtml(leg, lang),
      tone: (leg) => (BkkLib.normMapHex(leg.color) ? BkkLib.rideMapColor(leg) : 'var(--ht-ac)'),
      ...this._endsView(),
    };
  }

  /* What the coupon's two ends need: the time set ("" for now), what the
     times say with no itinerary, and the buttons. */
  _endsView() {
    const cfg = this._config || {};
    const lang = this._lang();
    const { when, timed } = this._plan;
    const arrive = when.mode === 'arrive';
    const clock = timed ? BkkLib.esc(this._fmtClock(when.at)) : '';
    let set = '';
    if (timed) {
      const today = `${t(lang, 'plannerToday')} `;
      const at = this._whenText(when.at);
      set = t(lang, arrive ? 'plannerWhenBy' : 'plannerWhenFrom', at.startsWith(today) ? at.slice(today.length) : at);
      set = set.charAt(0).toLowerCase() + set.slice(1);
    }
    return {
      lang,
      from: cfg.stopName || '',
      to: cfg.destName || '',
      set,
      asked: { start: timed ? (arrive ? '' : clock) : BkkLib.esc(t(lang, 'plannerNow')), end: arrive ? clock : '' },
      canSwap: this._canSwap(),
      icons: { edit: EDIT_SVG, swap: SWAP_SVG, clear: CLEAR_SVG },
    };
  }

  /* The coupon without an itinerary. */
  _couponStub(msg) {
    return { className: 'journey-plan', html: couponStubHtml(this._endsView(), msg), useBoard: false, named: true, empty: !msg };
  }

  _quietBox(list, open) {
    return {
      className: 'journey-plan',
      html: quietHtml(this._config.design, list, open, this._quietView(list[open])),
      useBoard: false,
      named: true,
    };
  }

  /* "3 perc múlva indulj" on a quiet ticket; the length of the trip (or
     its walk) once it has left. */
  _paintLeave() {
    const el = this._journeyHost && this._journeyHost.querySelector('.tq-go');
    if (!el) return;
    const text = leaveText(Number(el.getAttribute('data-at')), Date.now(), this._lang());
    const next = text || el.getAttribute('data-else');
    if (el.textContent !== next) el.textContent = next;
    el.classList.toggle('soon', !!text);
  }

  /* What the journey box shows: its class and markup, and whether its map
     button opens the board's first row. Null for nothing. */
  _journeyView() {
    const cfg = this._config || {};
    if (!cfg.stopId || !cfg.destName) return null;
    const lang = this._lang();
    const esc = BkkLib.esc;
    const plan = this._plan;
    if (plan.timed) {
      /* The asked-for time is in the title's second line (_routeMeta). */
      let inner = '';
      const list = plan.list;
      if (this._headOnCoupon() && (plan.loading || !list.length)) {
        return this._couponStub(t(lang, plan.loading ? 'plannerSearching' : plan.failed ? 'plannerSearchFailed' : 'plannerNoJourneys'));
      }
      if (plan.loading) {
        inner += `<div class="j-msg">${esc(t(lang, 'plannerSearching'))}</div>`;
      } else if (!list.length) {
        inner += `<div class="j-msg">${esc(t(lang, plan.failed ? 'plannerSearchFailed' : 'plannerNoJourneys'))}</div>`;
      } else if (this._isQuiet()) {
        return this._quietBox(list, Math.max(0, plan.openIndex));
      } else {
        inner += this._itineraryCols() + '<div class="itins">'
          + this._itineraryRuns(list.map((j, i) => this._itineraryHtml(j, i, i === plan.openIndex)), plan.openIndex) + '</div>';
      }
      return { className: 'journey-plan', html: inner, useBoard: false };
    }
    const visible = this._visibleRows();
    const journey = plan.shown;
    const showJourney = this._journeyLeads(visible);
    if (!showJourney && this._headOnCoupon()) return this._couponStub('');
    if (visible.length && !showJourney) {
      return {
        className: 'journey-plan j-map-only',
        html: `<button type="button" id="pmap">${esc(t(lang, 'plannerShowMap'))}</button>`,
        useBoard: true,
      };
    }
    if (!showJourney) return null;
    if (this._isQuiet()) return this._quietBox([journey], 0);
    /* "With a transfer" only when there is one; a direct ride or a walk
       says so. */
    const rides = ((journey && journey.legs) || []).filter((leg) => !leg.walk).length;
    const titleKey = rides > 1 ? 'plannerJourneyTitle' : (rides === 1 ? 'plannerJourneyDirect' : 'plannerJourneyWalk');
    return {
      className: 'journey-plan',
      html: `<div class="j-title">${esc(t(lang, titleKey))}</div>` + this._itineraryCols()
        + `<div class="itins">${this._itineraryHtml(journey, 0, true)}</div>`,
      useBoard: false,
    };
  }

  _visibleRows() {
    const nowSec = Math.floor(Date.now() / 1000);
    return (this._rows || []).filter((r) => departureStillDue(r.depTs, nowSec));
  }

  /* Redrawn only when what it shows changes: a board repaint (an error
     banner, a late hass) keeps the box and its inline map as they are. */
  _paintJourney() {
    /* An itinerary that takes the board's place takes its map's too. */
    this._syncTicketMap();
    const host = this._journeyHost;
    if (!host) return;
    this._nameTrains();
    /* The Budapest day its "ma" and "holnap" are read against. */
    this._journeyPaintedFor = this._whenParts(Date.now()).ymd;
    this._alertEdge = 0;
    /* A quiet ticket always has one itinerary open. */
    if (this._isQuiet() && this._plan.timed && this._plan.list.length && this._plan.openIndex < 0) this._plan.openItinerary(0);
    const view = this._journeyView();
    const sig = view ? view.className + '\n' + view.html : '';
    if (this._elHead) this._elHead.classList.toggle('named', !!(view && view.named));
    const shown = this._plan.shown;
    if (sig === this._journeySig && this._journeySigOf === shown && host.childNodes.length === (view ? 1 : 0)) {
      this._paintLeave();
      return;
    }
    this._journeySig = sig;
    this._journeySigOf = shown;
    this._teardownPlannerInlineMap();
    /* The button in use (an itinerary's row, the map's) is drawn anew: a
       keyboard user stays on it. */
    const active = this.shadowRoot.activeElement;
    const focus = !active || !host.contains(active) ? ''
      : active.id === 'pmap' || active.id === 'plegs' ? `#${active.id}`
        : ['data-i', 'data-act', 'data-set', 'tabindex'].filter((a) => active.hasAttribute(a)).map((a) => `[${a}="${active.getAttribute(a)}"]`)[0] || '';
    host.innerHTML = '';
    if (!view) { this._say('pjsay', ''); return; }
    const box = document.createElement('div');
    box.className = view.className;
    box.innerHTML = view.html;
    host.appendChild(box);
    const msg = box.querySelector('.j-msg');
    /* The end of a search that was read out as running, in words too. */
    const said = this._planEl('pjsay');
    const found = this._plan.timed ? this._plan.list.length : 1;
    this._say('pjsay', msg ? msg.textContent : (said && said.textContent && !view.empty ? t(this._lang(), 'plannerRoutesSay', found) : ''));
    this._bindJourneyBox(box, view.useBoard);
    this._paintLeave();
    this._showWheelTime();
    const again = focus && box.querySelector(focus);
    if (again) again.focus({ preventScroll: true });
    /* The quiet ticket's itinerary just opened has no button any more. */
    else if (focus && view.named) box.querySelector('[tabindex="-1"]').focus();
  }

  /* ---- The coupons' time wheels ---- */

  _whenButton(mode) {
    return this._journeyHost && this._journeyHost.querySelector(`[data-set="${mode}"]`);
  }

  /* They start from the time set before, or from the one on the ticket, at
     the next five-minute mark. */
  _openWheels(mode) {
    const again = this._wheelsFor === mode;
    this._closeWheels();
    const button = this._whenButton(mode);
    const wrap = this.shadowRoot.querySelector('.wrap');
    if (again || !button || !wrap) return;
    const lang = this._lang();
    const { when, shown } = this._plan;
    const ticket = shown ? (mode === 'arrive' ? shown.endMs : shown.startMs) : 0;
    const from = when.mode === mode ? when.at : ticket;
    const start = this._whenParts(nextMark(from > Date.now() - 3600000 ? from : Date.now()));
    this._wheelsFor = mode;
    this._wheelsDay = this._whenParts(Date.now()).ymd;
    this._wheels = new WhenWheels(wrap, {
      lang,
      title: t(lang, mode === 'arrive' ? 'plannerArriveBy' : 'plannerDepartAt'),
      days: this._whenDays(start.ymd).map(({ ymd, label }) => ({ value: ymd, label })),
      start,
      on: {
        change: () => this._showWheelTime(),
        done: () => this._useWheels(),
        now: () => { this._closeWheels(true); if (this._plan.timed) this._setWhen('now'); },
        close: (back) => this._closeWheels(back),
      },
    });
    this.classList.add('when-open');
    this._showWheelTime();
    this._wheels.focus();
    if (this._wheels.el.scrollIntoView) this._wheels.el.scrollIntoView({ block: 'nearest' });
  }

  /* The time on the wheels shows on its button too, also on one that a
     repaint has just drawn. */
  _showWheelTime() {
    const wheels = this._wheels;
    const button = wheels && this._whenButton(this._wheelsFor);
    if (!button) {
      if (wheels) this._closeWheels();
      return;
    }
    if (!this._wheelsOn || this._wheelsOn.button !== button) this._wheelsOn = { button, html: button.innerHTML };
    button.setAttribute('aria-expanded', 'true');
    const { min } = wheels.value;
    const time = button.querySelector('.tq-v');
    time.classList.remove('none');
    time.textContent = `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
    wheels.place(button);
  }

  _closeWheels(back) {
    const wheels = this._wheels;
    if (!wheels) return;
    const { button, html } = this._wheelsOn || {};
    /* First of all: taking the focused panel away fires focusout. */
    this._wheels = null;
    this._wheelsFor = '';
    this._wheelsOn = null;
    this.classList.remove('when-open');
    if (button) {
      button.innerHTML = html;
      button.setAttribute('aria-expanded', 'false');
      if (back) button.focus({ preventScroll: true });
    }
    wheels.remove();
  }

  _useWheels() {
    const mode = this._wheelsFor;
    const { ymd, min } = this._wheels.value;
    this._closeWheels(true);
    const { when } = this._plan;
    const cur = this._whenParts(when.at || 0);
    /* The time already set stays itself: the repeated hour of the autumn
       clock change is not moved to its second occurrence. */
    if (when.mode === mode && cur.ymd === ymd && cur.min === min) return;
    const at = this._whenFromParts(ymd, min);
    if (at) this._applyWhen({ mode, at });
  }

  _bindJourneyBox(box, useBoard) {
    const btn = box.querySelector('#pmap');
    if (btn) {
      btn.addEventListener('click', () => {
        if (!useBoard) return this._openJourneyMap();
        const first = this._visibleRows()[0];
        if (first) return this._openVehicleMap(first);
        this._showMapNotice(t(this._lang(), 'mapNoData'));
      });
    }
    const legs = box.querySelector('#plegs');
    if (legs) {
      legs.addEventListener('click', () => {
        const open = legs.getAttribute('aria-expanded') !== 'true';
        const shown = this._plan.timed ? this._plan.list[this._plan.openIndex] : this._plan.shown;
        this._legsOpen = { open, of: this._legsState(shown || {}).of };
        if (this._isQuiet()) {
          this._paintJourney();
          return;
        }
        legs.setAttribute('aria-expanded', String(open));
        legs.closest('.itin-body').classList.toggle('brief', !open);
        /* The box as it is now: the next paint has nothing to redraw. */
        const view = this._journeyView();
        this._journeySig = view ? view.className + '\n' + view.html : '';
      });
    }
    box.querySelectorAll('[data-i]').forEach((head) => {
      head.addEventListener('click', () => {
        const plan = this._plan;
        if (!plan.timed) return;
        const i = Number(head.getAttribute('data-i'));
        if (!Number.isInteger(i) || !plan.list[i]) return;
        plan.openItinerary(plan.openIndex === i ? -1 : i);
        this._paintJourney();
      });
    });
    box.querySelectorAll('.tq-ends [data-act], .tq-clear').forEach((el) => {
      el.addEventListener('click', (ev) => this._onHeadClick(ev));
    });
    box.querySelectorAll('.tq-set').forEach((el) => {
      el.addEventListener('click', () => this._openWheels(el.getAttribute('data-set')));
      el.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape' || !this._wheels) return;
        ev.stopPropagation();
        this._closeWheels(true);
      });
    });
    if (box.querySelector('#pjmap')) this._mountPlannerInlineMap(box);
  }

  async _mountPlannerInlineMap(host) {
    const el = host && host.querySelector('#pjmap');
    if (!el) return;
    const fail = () => {
      el.hidden = true;
      el.parentElement.classList.add('failed');
    };
    try {
      const cfg = this._config || {};
      const journey = this._plan.shown;
      try {
        await BkkLib.fillJourneyShapes(journey);
      } catch (_e) { /* draw the endpoint fallback */ }
      if (!el.isConnected) return;
      const segs = BkkLib.journeyMapSegments(journey, cfg, cfg);
      if (!segs.length) {
        fail();
        return;
      }
      let L;
      try {
        L = await this._ensureLeaflet();
      } catch (_e) {
        fail();
        return;
      }
      if (!el.isConnected) return;
      this._teardownPlannerInlineMap();
      el.hidden = false;
      el.parentElement.classList.remove('failed');
      const quiet = this._isQuiet();
      const start = segs[0].shape[0];
      const map = L.map(el, {
        scrollWheelZoom: false,
        dragging: false,
        touchZoom: false,
        doubleClickZoom: false,
        boxZoom: false,
        keyboard: false,
        preferCanvas: false,
        attributionControl: true,
        zoomControl: false,
        zoomAnimation: false,
        /* In whole steps a low map would show twice the country around it. */
        zoomSnap: quiet ? 0 : 1,
      }).setView(start, 8);
      this._plannerMap = map;
      addMapTiles(L, map, this._hass);
      const allPts = this._drawJourneyPolylines(L, map, segs, { interactive: false, labels: this._isTicket() && !quiet && 'ends', quiet });
      map.on('click', () => this._openJourneyMap());
      this._fitJourneyView(L, map, allPts, 16, () => this._plannerMap === map);
    } catch (_e) {
      this._teardownPlannerInlineMap();
      fail();
    }
  }

  async _openJourneyMap() {
    /* "Now" has one plan: when the card's changes while the map opens (its
       own plan landing, a newer one), the map opens for the one it shows. */
    let again = true;
    while (again) again = await this._openJourneyMapOnce();
  }

  /* A journey map's button may be gone when it closes: an open that
     replaced one still waiting kept that one's button, and another
     itinerary or a new plan repaints the box. Focus goes to the Map button
     the box has now. */
  _restoreFocus(back) {
    if (back && back.journey && back.el && !back.el.isConnected) {
      const el = this._journeyHost && this._journeyHost.querySelector('#pmap');
      super._restoreFocus(el ? { el, ref: null } : null);
      return;
    }
    super._restoreFocus(back);
  }

  /* True when the open has to start again for the card's new "now" plan. */
  async _openJourneyMapOnce() {
    const lang = this._lang();
    const cfg = this._config || {};
    const plan = this._plan;
    /* A Map click on another itinerary than the one still opening is a
       new open: it makes the old one stale, which stops at its next check. */
    if (this._openingMap === 'journey' && this._openingJourney === plan.shown) return false;
    if (this._mapOverlay && this._openMapKey === 'journey') return false;
    /* Focus goes to the dialog's close button and comes back on close, as
       with the vehicle map; left on the button under the backdrop, Tab
       would walk the page behind the dialog. */
    const back = this._mapReturnFocus || this._focusTarget();
    if (back) back.journey = true;
    this._closeVehicleMap();
    this._mapReturnFocus = back;
    this._openingMap = 'journey';
    const seq = this._mapOpens.token();
    /* A swap or a new origin or destination while this open still waits
       (_invalidatePlan) makes it one for the old pair: its plan must not
       replace the new pair's journey, paint, or open a map. A reload of
       the same pair (a key showing up, back on the view) does not. */
    const pair = plan.pairToken();
    const timed = plan.timed;
    /* The plan this open draws. A "Mikor" change meanwhile (_applyWhen)
       drops it for one still to come: without a plan the map would be a
       bare line from origin to destination under a summary of nothing.
       Another itinerary opened meanwhile replaces it: the map would draw
       one the card no longer shows. A new plan for now starts it again; a
       reload of the same pair still planning keeps the one on screen
       (the journey plan's shown one), and one that found no route leaves
       nothing to draw. */
    let journey = plan.shown;
    this._openingJourney = journey;
    let again = false;
    const stale = () => {
      if (this._mapStale(seq)) return true;
      if (plan.samePair(pair) && plan.shown === journey) return false;
      this._openingMap = '';
      if (plan.samePair(pair) && !timed && !plan.timed && plan.shown) {
        again = true;
        return true;
      }
      /* No map opened: the button kept for this open must not take the
         focus when some later map closes. */
      this._mapReturnFocus = null;
      return true;
    };
    try {
      await BkkLib.fillJourneyShapes(journey);
    } catch (_e) { /* draw the endpoint fallback */ }
    if (stale()) return again;
    let segs = BkkLib.journeyMapSegments(journey, cfg, cfg);
    /* Only "now" plans again for a map: a chosen time's open itinerary is
       one of several, and a plan for now would replace it with another. */
    if (!segs.length && cfg.stopId && cfg.destName && !plan.timed) {
      try {
        const planned = await this._planner.now(this._planPair());
        if (stale()) return again;
        if (planned) {
          journey = this._openingJourney = planned;
          /* Held over too: a reload still running keeps this one in the box. */
          plan.adopt(planned);
        }
        try {
          await BkkLib.fillJourneyShapes(journey);
        } catch (_e) { /* draw the endpoint fallback */ }
        if (stale()) return again;
        /* The card's own box shows the journey the map now draws, not the
           one this replan replaced. */
        if (planned) this._paintJourney();
        segs = BkkLib.journeyMapSegments(journey, cfg, cfg);
      } catch (_e) { /* fall through to the no-geometry notice */ }
    }
    if (stale()) return again;
    if (!segs.length) {
      this._openingMap = '';
      this._showMapNotice(t(lang, 'mapNoData'));
      return false;
    }
    let L;
    try {
      L = await this._ensureLeaflet();
    } catch (_e) {
      if (stale()) return again;
      this._openingMap = '';
      this._showMapNotice(t(lang, 'mapLeafletFail'));
      return false;
    }
    if (stale()) return again;
    /* Leaflet throwing while it draws is the failed-map notice, not an
       unhandled rejection with the open still marked as running. */
    try {
      const overlay = document.createElement('div');
      overlay.className = 'ht-map-overlay';
      const title = `${cfg.stopName || ''} \u2192 ${cfg.destName || ''}`;
      const footText = t(lang, 'plannerJourneySummary', [
        journey && journey.durationMin,
        journey && journey.transfers,
        journey && journey.walkMin,
        (journey && journey.waitMin) || 0,
      ]);
      const ticket = this._isTicket();
      const close = `<button type="button" class="ht-map-close" aria-label="${BkkLib.esc(t(lang, 'mapClose'))}">\u00d7</button>`;
      const foot = `<div class="ht-map-foot">${BkkLib.esc(footText)}</div>`;
      overlay.innerHTML = `
        <style>${this._mapChromeCss()}${ticket ? TICKET_MAP_CSS : ''}</style>
        <div class="ht-map-panel${ticket ? ' ht-map-tk' : ''}" role="dialog" aria-modal="true" aria-label="${BkkLib.esc(title)}">
          ${ticket ? '' : `<div class="ht-map-head"><div class="meta">${BkkLib.esc(title)}</div>${close}</div>`}
          <div class="ht-map-canvas"></div>
          ${ticket ? `${close}<div class="ht-map-float"><div class="ht-float-ride"><b>${BkkLib.esc(title)}</b></div>${foot}</div>` : foot}
        </div>
      `;
      (document.documentElement || document.body).appendChild(overlay);
      this._mapOverlay = overlay;
      this._openMapKey = 'journey';
      this._bindWindowKeys(overlay);
      const closeBtn = overlay.querySelector('.ht-map-close');
      closeBtn.addEventListener('click', () => this._closeVehicleMap());
      try { closeBtn.focus(); } catch (_e) { /* ignore */ }
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) this._closeVehicleMap();
      });
      const canvas = overlay.querySelector('.ht-map-canvas');
      canvas.style.setProperty('--float', `${this._mapFloatHeight()}px`);
      const start = segs[0].shape[0];
      let map;
      try {
        map = createMap(L, canvas, { scrollWheelZoom: true, preferCanvas: false, renderer: overlayRouteRenderer(L) }, lang).setView(start, 8);
        addMapTiles(L, map, this._hass);
      } catch (_e) {
        this._openingMap = '';
        this._showMapNotice(t(lang, 'mapLeafletFail'));
        return false;
      }
      this._map = map;
      const allPts = this._drawJourneyPolylines(L, map, segs, { labels: true });
      this._fitJourneyView(L, map, allPts, 36, () => this._map === map, this._mapUserTouched(canvas), this._mapFloatHeight());
      this._openingMap = '';
      return false;
    } catch (_e) {
      if (this._mapStale(seq)) return false;
      this._openingMap = '';
      this._showMapNotice(t(lang, 'mapLeafletFail'));
      return false;
    }
  }

  /* While a pair is still being picked the card keeps its own name (or
     "Tervező") as a title; see _paintHead for a picked pair. */
  _header() {
    const cfg = this._config || {};
    return cfg.name || t(this._lang(), 'plannerTitle');
  }

  _routePicked() {
    const cfg = this._config || {};
    return !!(cfg.stopName && cfg.destName);
  }

  /* The title's second line: the live board's look-ahead, or the time the
     itineraries are for. */
  _routeMeta() {
    const lang = this._lang();
    const plan = this._plan;
    if (plan.timed) {
      const when = this._whenText(plan.when.at);
      return plan.when.mode === 'arrive' ? t(lang, 'plannerRoutesBy', when) : t(lang, 'plannerRoutesFrom', when);
    }
    return t(lang, 'plannerLiveMeta', t(lang, 'plannerHorizon', clampMinutesAfter((this._config || {}).minutesAfter)));
  }

  /* The quiet designs' line over the ticket says the same as a sentence of
     its own. */
  _whenLine() {
    const lang = this._lang();
    const { when, timed } = this._plan;
    if (!timed) return t(lang, 'plannerWhenNow');
    return t(lang, when.mode === 'arrive' ? 'plannerWhenBy' : 'plannerWhenFrom', this._whenText(when.at));
  }

  /* A picked pair is the title, origin → destination, with swap and edit
     buttons; the pickers below fold away until edit opens them. The head
     is built once per pair and then updated in place: every poll repaints
     it, and rebuilding would drop the keyboard focus from its buttons. */
  _paintHead() {
    const head = this._elHead;
    if (!head) return;
    const picked = this._pickersMounted && this._routePicked();
    if (!picked) this._editRoute = false;
    const plan = this._planEl('pplan');
    const quiet = picked && this._isQuiet();
    if (plan) {
      plan.classList.toggle('folded', picked && !this._editRoute);
      plan.classList.toggle('when-folded', quiet && !this._editRoute && !this._editWhen);
    }
    /* A name given to the card stays over the blank ticket. */
    const blank = !picked && this._isBlank();
    head.classList.toggle('own', blank ? !(this._config || {}).name : picked && this._headOnCoupon());
    head.classList.toggle('editing', this._editRoute);
    this._syncBlank();
    if (!picked) {
      head.classList.remove('route-head');
      super._paintHead();
      return;
    }
    const cfg = this._config || {};
    const lang = this._lang();
    head.classList.remove('with-badges');
    if (!head.classList.contains('route-head') || !head.querySelector('.rt') || quiet !== !!head.querySelector('.rt-when')) {
      head.classList.add('route-head');
      head.innerHTML = '<span class="rt"><span class="rt-a"><span class="rt-n rt-from"></span>'
        + '<span class="rt-arrow" aria-hidden="true">\u2192</span><span class="rt-n rt-to"></span></span>'
        + `${quiet ? '' : '<span class="rt-meta"></span>'}</span>`
        + (quiet ? `<button type="button" class="rt-when" data-act="when" aria-controls="pplan">${CLOCK_SVG}<span class="rt-say"></span>${CHEVRON_SVG}</button>` : '')
        + `<button type="button" class="rt-btn" data-act="swap">${SWAP_SVG}</button>`
        + '<button type="button" class="rt-btn" data-act="edit" aria-controls="pplan"></button>';
    }
    const set = (sel, text) => {
      const el = head.querySelector(sel);
      if (el && el.textContent !== text) el.textContent = text;
    };
    set('.rt-from', cfg.stopName);
    set('.rt-to', cfg.destName);
    set('.rt-meta', this._routeMeta());
    if (quiet) {
      set('.rt-say', this._whenLine());
      head.querySelector('.rt-when').setAttribute('aria-expanded', String(this._editRoute || this._editWhen));
    }
    const swap = head.querySelector('[data-act="swap"]');
    swap.setAttribute('aria-label', t(lang, 'plannerSwap'));
    swap.setAttribute('title', t(lang, 'plannerSwap'));
    this._syncSwapState(swap);
    const edit = head.querySelector('[data-act="edit"]');
    edit.classList.toggle('on', this._editRoute);
    edit.setAttribute('aria-expanded', this._editRoute ? 'true' : 'false');
    const editName = t(lang, this._editRoute ? 'plannerEditDone' : 'plannerEdit');
    edit.setAttribute('aria-label', editName);
    edit.setAttribute('title', editName);
    const icon = this._editRoute ? 'done' : 'edit';
    if (edit.getAttribute('data-icon') !== icon) {
      edit.setAttribute('data-icon', icon);
      edit.innerHTML = this._editRoute ? DONE_SVG : EDIT_SVG;
    }
  }

  _onHeadClick(ev) {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
    if (!btn) return;
    this._closeWheels();
    if (btn.getAttribute('data-act') === 'swap') {
      this._swapPlan();
      return;
    }
    if (btn.getAttribute('data-act') === 'now') {
      this._setWhen('now');
      return;
    }
    if (btn.getAttribute('data-act') === 'when') {
      /* With the stops open the time is too: both fold. */
      this._editWhen = !(this._editRoute || this._editWhen);
      this._editRoute = false;
      this._paintHead();
      return;
    }
    this._editRoute = !this._editRoute;
    this._paintHead();
    /* Its button is on the coupon while closed, over the stops while open. */
    if (this._headOnCoupon()) this._editButton().focus({ preventScroll: !this._editRoute });
    this._ensureDests();
  }

  _editButton() {
    const coupon = this._headOnCoupon() && !this._editRoute && this._journeyHost.querySelector('[data-act="edit"]');
    return coupon || this._elHead.querySelector('[data-act="edit"]');
  }

  /* The planner spans every operator: `operator` keeps Home Assistant's look. */
  _themeMode() { return 'all'; }

  /* The itineraries' trains by the MÁV timetable's names; the ones it has
     not named yet are asked for, and drawn again when it has. */
  _nameTrains() {
    const plan = this._plan;
    const journeys = (plan.list || []).concat(plan.shown || []);
    const renamed = BkkLib.nameJourneys(journeys);
    const pair = plan.pairToken();
    this._askNames(BkkLib.journeyTrains(journeys), () => { if (plan.samePair(pair)) this._paint(); });
    return renamed;
  }

  /* A ride's badge, a train's with its number beside it as on a departure. */
  _legBadge(leg, mark) {
    const esc = BkkLib.esc;
    const num = leg.rail ? this._trainNum(leg, this._lang()) : '';
    return `<span class="j-badge${mark ? ' off' : ''}"${mark ? ` title="${esc(mark.text)}"` : ''} style="${
      esc(this._badgeStyle({ color: leg.color, textcolor: leg.text }))}">${esc(leg.label || '?')}</span>${num}`;
  }

  _render() {
    const first = !this._painted;
    super._render();
    const card = this.shadowRoot && this.shadowRoot.querySelector('ha-card');
    if (card) card.classList.add('is-planner');
    if (first) this._mountPickers();
    else this._syncPickerLabels();
    this._paintHead();
    this._ensureDepartureCaption();
    this._ensureDests();
  }

  /* An origin from the YAML or the editor needs its reachable destinations
     too, not only one picked in the card. The list only feeds the
     destination picker, and it costs a board and dozens of trip and route
     lookups: a picked pair, its pickers folded, waits until edit opens them.
     Only a card on the page loads it: Home Assistant hands hass to cards it
     keeps out of the page (a visibility condition) as well, and a card in a
     background tab has nobody to offer it to. connectedCallback and the tab
     coming back to the front ask again. */
  _ensureDests() {
    const cfg = this._config || {};
    if (!this._pickersMounted || !this._hass || !cfg.stopId) return;
    if (!this.isConnected || this._pageHidden()) return;
    if (this._routePicked() && !this._editRoute) return;
    if (this._destsFor === cfg.stopId) {
      /* Losing access (the service gone for a moment) keeps the list; a
         load that failed is tried again DEST_RETRY_MS later, twice that
         after a second failure and so on, DEST_RETRIES times at most: not
         on every hass update. */
      const access = this._futarAccess();
      const fails = this._destsFailures;
      const retry = this._destsFailedAt && fails <= DEST_RETRIES
        && Date.now() - this._destsFailedAt >= DEST_RETRY_MS * 2 ** Math.max(0, fails - 1);
      if (!retry && (!access || access === this._destsAccess)) return;
    }
    this._loadDests();
  }

  /* What a destination list's FUTÁR stops came through: this card's or a
     borrowed key, the integration, or nothing. */
  _futarAccess() {
    const key = this._apiKey();
    if (key) return `key:${key}`;
    return BkkLib.integrationHasKey(this._hass) ? 'integration' : '';
  }

  /* Itineraries sit between the pickers and the departure board. */
  _ensureDepartureCaption() {
    if (!this.shadowRoot || !this._elBody) return;
    if (!this._journeyHost || !this._journeyHost.isConnected) {
      this._journeyHost = document.createElement('div');
      this._journeyHost.className = 'pjourney';
      this._elBody.parentNode.insertBefore(this._journeyHost, this._elMap);
      const say = document.createElement('div');
      say.id = 'pjsay';
      say.className = 'say';
      say.setAttribute('role', 'status');
      this._elBody.parentNode.insertBefore(say, this._journeyHost);
    }
    if (this.shadowRoot.getElementById('pdeps')) return;
    const cap = document.createElement('div');
    cap.id = 'pdeps';
    cap.className = 'deps-label';
    cap.textContent = t(this._lang(), 'plannerDepartures');
    this._elBody.parentNode.insertBefore(cap, this._elMap);
  }

  _paint() {
    super._paint();
    const timed = this._plan.timed;
    const cap = this._planEl('pdeps');
    if (cap) cap.hidden = timed || !(this._rows || []).length;
    if (this._elBody) this._elBody.hidden = timed;
    this._paintJourney();
  }

  _planEl(id) {
    return this.shadowRoot ? this.shadowRoot.getElementById(id) : null;
  }

  _mountPickers() {
    if (this._pickersMounted || !this.shadowRoot) return;
    const wrap = this.shadowRoot.querySelector('.wrap');
    const head = this._elHead;
    if (!wrap || !head) return;
    const style = document.createElement('style');
    style.textContent = `
      ha-card.is-planner { overflow: visible; }
      ha-card.is-planner .wrap { padding: 14px 14px 12px; }
      ha-card.is-planner .head {
        font-size: 18px; font-weight: 700; letter-spacing: -0.01em; line-height: 1.25;
        margin: 0 2px 12px; padding: 0;
      }
      ha-card.is-planner.themed .head {
        margin: -14px -14px 12px; padding: 12px 16px 10px;
      }
      /* A picked pair: origin → destination as the title, its look-ahead or
         time under it, swap and edit at the right. */
      ha-card.is-planner { --ht-stripe: rgba(127, 127, 127, 0.1); }
      /* On a themed band the HA secondary text is too faint: half of it is
         the text colour there (the title band's own contrast test). */
      ha-card.is-planner.themed .head { --ht-head-sec: var(--primary-text-color); }
      ${MIX_SUPPORTS} {
        ha-card.is-planner {
          --ht-stripe: color-mix(in srgb, var(--primary-text-color, #000) 6%, transparent);
        }
        ha-card.is-planner.themed .head {
          --ht-head-sec: color-mix(in srgb, var(--secondary-text-color) ${HEAD_SEC_PCT}%, var(--primary-text-color));
        }
      }
      ha-card.is-planner .head.route-head {
        display: flex; align-items: center; gap: 8px; cursor: default;
        white-space: normal; overflow: visible;
      }
      .head .rt { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .head .rt-a { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 6px; font-size: 19px; line-height: 1.2; }
      .head .rt-n { min-width: 0; overflow-wrap: anywhere; }
      .head .rt-arrow { color: var(--ht-head-sec, var(--secondary-text-color)); font-weight: 500; }
      .head .rt-meta { font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--ht-head-sec, var(--secondary-text-color)); }
      .head .rt-btn {
        flex: 0 0 auto; width: 34px; height: 34px; border-radius: 50%; padding: 0; cursor: pointer;
        display: flex; align-items: center; justify-content: center; border: 0;
        background: var(--ht-stripe); color: var(--ht-head-sec, var(--secondary-text-color));
      }
      .head .rt-btn:disabled { opacity: .4; cursor: default; }
      .head .rt-btn svg { width: 18px; height: 18px; fill: currentColor; }
      .head .rt-btn.on { background: var(--ht-fill); color: var(--ht-fill-ink); }
      .head .rt-btn:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: 1px; }
      @media (prefers-reduced-motion: no-preference) {
        .head .rt-btn[data-act="swap"]:active svg { transform: rotate(180deg); transition: transform .2s; }
        #pswap:active { transform: rotate(180deg); transition: transform .2s; }
      }
      .plan.folded .route { display: none; }
      ha-card.is-planner .err { margin: 8px 2px 0; }
      ha-card.is-planner .deps-label, .journey-plan .j-title {
        display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
        margin: 16px 2px 6px; font-size: 12px; font-weight: 700;
        letter-spacing: 0.06em; text-transform: uppercase; color: var(--secondary-text-color);
      }
      ha-card.is-planner .deps-label[hidden], ha-card.is-planner .body[hidden] { display: none; }
      ha-card.is-planner .body { padding: 0; }
      ha-card.is-planner .msg { padding: 10px 2px; font-size: 14px; }
      ha-card.is-planner table { font-size: 15px; }
      ha-card.is-planner td { padding: 11px 5px; }
      ha-card.is-planner td.route .badge {
        min-width: 2.6em; text-align: center; border-radius: 8px;
        padding: 4px 8px; font-weight: 700;
      }
      /* The live board as the same striped table as the itineraries. */
      ha-card.is-planner tr + tr td { border-top: 0; }
      ha-card.is-planner tbody tr:nth-child(even) td { background: var(--ht-stripe); }
      @media (hover: hover) {
        ha-card.is-planner tbody tr.row-clickable:hover td {
          background: color-mix(in srgb, var(--ht-fill) 10%, transparent);
        }
      }
      ha-card.is-planner td:first-child { border-radius: 10px 0 0 10px; padding-left: 8px; }
      ha-card.is-planner td:last-child { border-radius: 0 10px 10px 0; padding-right: 8px; }
      ha-card.is-planner td.when .at { font-size: 17px; }
      @container ht-deps (max-width: ${NARROW_ROWS_PX}px) {
        ha-card.is-planner td { padding: 0; }
        ha-card.is-planner tr { padding: 9px 8px; border-radius: 10px; }
        ha-card.is-planner tr + tr { border-top: 0; }
        ha-card.is-planner tbody tr:nth-child(even) td { background: transparent; }
        ha-card.is-planner tbody tr:nth-child(even) { background: var(--ht-stripe); }
        @media (hover: hover) {
          ha-card.is-planner tbody tr.row-clickable:hover td { background: transparent; }
          ha-card.is-planner tbody tr.row-clickable:hover {
            background: color-mix(in srgb, var(--ht-fill) 10%, transparent);
          }
        }
      }
      @container ht-deps (max-width: ${TINY_ROWS_PX}px) {
        ha-card.is-planner table { font-size: 13px; }
        ha-card.is-planner tr { padding: 9px 6px; column-gap: 6px; }
        ha-card.is-planner td:first-child, ha-card.is-planner td:last-child { padding: 0; }
        ha-card.is-planner td.route .badge { min-width: 2.4em; padding: 3px 6px; }
        ha-card.is-planner td.when .at { font-size: 14px; }
      }

      .plan { display: flex; flex-direction: column; gap: 10px; }
      /* Scoped to .plan: a bare .route / .when also matched the departure
         board's td.route and td.when and squeezed the headsign to a letter. */
      .plan .route {
        display: grid; grid-template-columns: 14px minmax(0, 1fr) 40px; column-gap: 10px;
        padding: 0 0 0 4px;
      }
      .rail { display: flex; flex-direction: column; align-items: center; padding: 30px 0 18px; }
      .rail .dot { width: 12px; height: 12px; border-radius: 50%; box-sizing: border-box; flex: 0 0 auto; }
      .rail .dot.from { background: var(--ht-ac); }
      .rail .dot.to { border: 3px solid var(--ht-ac); background: var(--card-background-color, #fff); }
      .rail .line {
        flex: 1 1 auto; width: 0; margin: 4px 0;
        border-left: 2px dotted var(--secondary-text-color); opacity: .55;
      }
      .places { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
      .plan .label {
        display: block; font-size: 11px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase;
        color: var(--secondary-text-color); margin: 0 0 4px 2px;
      }
      .plan input, .plan select, .plan .picked {
        width: 100%; box-sizing: border-box; height: 40px; margin: 0;
        font: inherit; font-size: 15px; color: var(--primary-text-color);
        background: var(--ht-stripe);
        border: 1px solid var(--divider-color); border-radius: 10px; padding: 0 12px;
      }
      .plan input:focus, .plan select:focus, .plan .picked:focus-visible,
      .seg button:focus-visible, #pswap:focus-visible, .itin-head:focus-visible {
        outline: 2px solid var(--ht-ac); outline-offset: 1px;
      }
      .plan input::placeholder { color: var(--secondary-text-color); opacity: 1; }
      .plan input.compact-hide { display: none; }
      .plan .picked {
        display: none; text-align: left; font-weight: 600; cursor: pointer;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-color: transparent;
      }
      .plan .picked.show { display: block; }
      #pswap {
        grid-column: 3; align-self: center; justify-self: center;
        width: 40px; height: 40px; border-radius: 50%; padding: 0; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        border: 0; background: var(--ht-stripe);
        color: var(--secondary-text-color);
      }
      #pswap:disabled { opacity: .4; cursor: default; }
      #pswap svg { width: 22px; height: 22px; fill: currentColor; }

      /* When: one row of pills (Most, Indulás, Érkezés, then the look-ahead
         or the time). */
      .plan .when { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px; }
      .seg { display: flex; flex-wrap: wrap; gap: 6px; }
      .seg button, .plan .horizon select {
        height: 30px; border: 1px solid var(--divider-color); border-radius: 999px; padding: 0 12px; cursor: pointer;
        font: inherit; font-size: 13px; font-weight: 600; width: auto;
        background: transparent; color: var(--secondary-text-color);
      }
      .seg button.on {
        background: var(--primary-text-color); border-color: var(--primary-text-color);
        color: var(--primary-background-color, #fff);
      }
      .plan .horizon { display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
      .plan .horizon .label {
        position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap;
      }
      .plan .horizon select { flex: 0 1 auto; min-width: 0; }
      .plan .horizon .at-pick { display: inline-flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
      .plan .horizon .at-pick[hidden] { display: none; }
      .plan .horizon [hidden] { display: none; }
      .plan #preset {
        flex: 0 0 auto; margin-left: auto; border: 0; background: transparent; cursor: pointer; padding: 6px 4px;
        font: inherit; font-size: 13px; font-weight: 700; color: var(--ht-ac);
      }

      .plan .suggest { margin-top: 6px; display: flex; flex-direction: row; flex-wrap: wrap; gap: 6px; }
      .plan .suggest.hidden, .plan .suggest:empty { display: none; }
      .plan .suggest-row, .plan .suggest-stops { display: contents; }
      .plan .suggest-kind { display: none; }
      .plan .suggest-stop {
        display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
        border: 1px solid var(--divider-color); border-radius: 999px;
        font: inherit; font-size: 12px; font-weight: 600; padding: 4px 10px 4px 6px;
        background: var(--card-background-color, #fff); color: var(--primary-text-color);
      }
      .plan .suggest-feed {
        display: inline-flex; align-items: center; justify-content: center;
        width: 16px; height: 16px; border-radius: 50%;
        font-size: 9px; font-weight: 800; line-height: 1;
        background: var(--ht-fill); color: var(--ht-fill-ink);
      }
      .plan .suggest-list { display: contents; }
      .plan .suggest-near ha-icon { --mdc-icon-size: 14px; color: var(--ht-ac); }
      .plan .hit .hit-dist { font-weight: 400; font-size: 12px; color: var(--secondary-text-color); }
      .plan .list { max-height: 220px; overflow: auto; margin-top: 4px; }
      .plan .list:empty { display: none; }
      .plan .hit {
        display: block; width: 100%; text-align: left; cursor: pointer; margin-top: 4px;
        font: inherit; font-size: 14px; font-weight: 600; padding: 9px 12px;
        background: var(--card-background-color, #fff); color: var(--primary-text-color);
        border: 0; border-radius: 10px;
      }
      .plan .list .hit { background: transparent; }
      .plan .list .hit:nth-child(even) { background: var(--ht-stripe); }
      .plan .hint { display: block; padding: 6px 4px; font-size: 13px; color: var(--secondary-text-color); }
      .plan #pdest.show ~ #pdhits .hint { display: none; }

      .journey-plan .j-title { margin-top: 16px; }
      .journey-plan .j-msg { padding: 12px 2px; font-size: 14px; color: var(--secondary-text-color); }
      .journey-plan.j-map-only { margin: 8px 0 0; }
      /* Itineraries: a striped table, a row per itinerary on shared
         columns (departure, rides, transfers, arrival, duration); the open
         one is outlined and unfolds in place. */
      .itin-cols, .itin-head {
        display: grid; grid-template-columns: 54px minmax(0, 1fr) 22px 54px 62px;
        column-gap: 6px; align-items: center;
      }
      .itin-cols {
        padding: 12px 8px 6px; font-size: 10px; font-weight: 700; letter-spacing: 0.06em;
        text-transform: uppercase; color: var(--secondary-text-color);
      }
      .itin-cols span:nth-child(3) { text-align: center; }
      .itin-cols span:last-child { text-align: right; }
      .itin { border-radius: 10px; }
      .itins .itin:nth-child(even) { background: var(--ht-stripe); }
      .itins .itin.open { background: transparent; box-shadow: inset 0 0 0 2px var(--ht-ac); }
      .itin-head {
        width: 100%; text-align: left; border: 0; background: transparent; color: inherit; font: inherit;
        padding: 10px 8px; cursor: pointer; border-radius: 10px;
      }
      .itin-time { font-size: 18px; font-weight: 700; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; line-height: 1.1; }
      .itin-time small { display: block; font-size: 10px; font-weight: 600; color: var(--secondary-text-color); letter-spacing: 0; }
      /* A third or fourth ride wraps to a second line rather than being cut. */
      .itin-legs { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; min-width: 0; }
      .itin-x { text-align: center; font-size: 12px; font-weight: 700; color: var(--secondary-text-color); }
      .itin-end { font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .itin-end sup { font-size: 9px; font-weight: 700; margin-left: 1px; color: var(--secondary-text-color); }
      .itin-dur { text-align: right; font-size: 12px; font-weight: 600; white-space: nowrap; color: var(--secondary-text-color); }
      .itin-meta { font-size: 12px; color: var(--secondary-text-color); margin: 0 0 10px; }
      /* A narrow card drops the transfer column (the open row's summary
         still counts them) and lets the duration take two lines. */
      .pjourney { container: ht-plan / inline-size; }
      @container ht-plan (max-width: 360px) {
        .itin-cols, .itin-head { grid-template-columns: 44px minmax(0, 1fr) 50px 46px; column-gap: 5px; }
        .itin-cols span:nth-child(3), .itin-x { display: none; }
        .itin-time { font-size: 16px; }
        .itin-end { font-size: 14px; }
        .itin-dur { font-size: 11px; white-space: normal; line-height: 1.2; }
      }
      /* Half a section on a phone: the times on one line, the rides under them. */
      @container ht-plan (max-width: 215px) {
        .itin-cols, .itin-head { grid-template-columns: 44px 46px minmax(0, 1fr); row-gap: 4px; }
        .itin-cols span:nth-child(2) { display: none; }
        .itin-legs { grid-row: 2; grid-column: 1 / -1; }
        .pjourney .itin-body { padding: 0 6px 12px; }
        .pjourney .tl > li { grid-template-columns: 34px minmax(0, 1fr); column-gap: 7px; }
        .pjourney .tl .tl-b { padding-left: 10px; overflow-wrap: anywhere; }
      }
      @container ht-plan (max-width: 130px) {
        .itin-cols span:last-child { display: none; }
        .itin-dur { grid-row: 3; grid-column: 1 / -1; text-align: left; }
      }
      .j-badge {
        display: inline-block; flex: 0 0 auto; border-radius: 6px; padding: 2px 7px;
        font-size: 13px; font-weight: 700; line-height: 1.35; white-space: nowrap;
      }
      .chip-walk {
        display: inline-flex; align-items: center; gap: 1px; font-size: 12px; font-weight: 600;
        color: var(--secondary-text-color);
      }
      .chip-walk ha-icon, .tl ha-icon { --mdc-icon-size: 16px; }
      .chip-sep { color: var(--secondary-text-color); font-size: 14px; }
      .itin-body { padding: 0 10px 12px; }
      .journey-plan .j-map,
      .journey-plan .j-map.leaflet-container {
        height: 200px; min-height: 200px; margin: 0 0 12px; border-radius: 12px;
        overflow: hidden; position: relative; cursor: pointer;
        background: var(--secondary-background-color, #eee);
      }
      .journey-plan .j-map[hidden] { display: none; }
      .journey-plan .j-map.leaflet-container,
      .journey-plan .j-map .leaflet-container{width:100%;height:100%;min-height:200px;overflow:hidden}
${leafletPaneCss('.journey-plan .j-map')}
      .journey-plan .j-map .leaflet-attribution-flag{display:inline!important;vertical-align:baseline!important;width:1em;height:.6669em}
${this._stopPinCss()}
      .journey-plan #pmap {
        margin-top: 10px; border: 0; cursor: pointer; font: inherit; font-size: 13px; font-weight: 700;
        border-radius: 999px; padding: 8px 14px;
        background: var(--ht-fill); color: var(--ht-fill-ink);
      }
      .journey-plan.j-map-only #pmap {
        margin: 0; height: 30px; padding: 0 12px; background: transparent; color: var(--ht-ac);
        border: 1px solid var(--divider-color);
      }

      .tl { list-style: none; margin: 0; padding: 0; }
      .tl > li { display: grid; grid-template-columns: 44px minmax(0, 1fr); column-gap: 10px; }
      .tl .tl-t {
        font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums;
        text-align: right; padding-top: 1px;
      }
      .tl .tl-b { position: relative; padding: 0 0 12px 14px; min-width: 0; font-size: 14px; }
      .tl .late { color: var(--ht-late); }
      .tl .early { color: var(--ht-early); }
      .tl .tl-dly { font-size: 12px; font-weight: 600; white-space: nowrap; }
      .tl .tl-ride.gone .tl-t, .tl .tl-ride.gone .tl-at, .tl .tl-ride.gone .tl-head,
      .j-badge.off { text-decoration: line-through; }
      .j-badge + .num { margin: 0 2px 0 0; }
      .tl .tl-b::before {
        content: ''; position: absolute; left: 0; top: 4px; bottom: -4px;
        border-left: 4px solid var(--c, var(--divider-color)); border-radius: 2px;
      }
      .tl .tl-walk .tl-b::before, .tl .tl-wait .tl-b::before {
        border-left: 3px dotted var(--secondary-text-color); left: 1px; opacity: .6;
      }
      .tl .tl-walk .tl-b, .tl .tl-wait .tl-b { color: var(--secondary-text-color); font-size: 13px; }
      .tl .tl-walk ha-icon { vertical-align: -3px; margin-right: 2px; }
      .tl .tl-end .tl-b::before {
        top: 3px; bottom: auto; width: 10px; height: 10px; left: -3px; border: 3px solid var(--ht-ac);
        border-radius: 50%; box-sizing: border-box; background: var(--card-background-color, #fff);
      }
      .tl .tl-end .tl-b { padding-bottom: 0; }
      .tl .tl-stop { font-weight: 700; overflow-wrap: anywhere; }
      .tl .tl-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 4px 0 2px; }
      .tl .tl-head { flex: 1 1 auto; min-width: 0; color: var(--secondary-text-color); }
      .tl-alerts { list-style: none; margin: 4px 0 0; padding: 4px 8px;
        font-size: 12px; line-height: 1.35;
        background: rgba(var(--rgb-warning-color, 230, 161, 0), 0.12);
        border-radius: 8px; }
      .tl-alerts li { display: flex; align-items: flex-start; gap: 6px; }
      .tl-alert-icon { flex: none; width: 14px; height: 14px; margin-top: 1px;
        fill: var(--ht-warn); }
      .tl-alerts a { color: inherit; }
      .tl .tl-min { font-weight: 700; font-size: 13px; }
      .tl .tl-off { font-size: 12px; color: var(--secondary-text-color); }
      .say { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      /* iOS zooms the page in on a field with smaller text. */
      @media (max-width: 600px), (pointer: coarse) {
        .plan input, .plan select, .plan .horizon select { font-size: 16px; }
      }
    ` + QUIET_CSS + BLANK_CSS + WHEN_CSS;
    this.shadowRoot.appendChild(style);
    const lang = this._lang();
    const esc = BkkLib.esc;
    const plan = document.createElement('div');
    plan.className = 'plan';
    plan.id = 'pplan';
    plan.innerHTML = `
      <div class="route journey">
        <div class="rail spine"><span class="dot from"></span><span class="line"></span><span class="dot to"></span></div>
        <div class="places">
          <div class="place">
            <label class="label" id="plab1" for="pq">${esc(t(lang, 'plannerStep1'))}</label>
            <input id="pq" type="search" placeholder="${esc(t(lang, 'plannerSearchPlaceholder'))}">
            <button type="button" class="picked" id="pstop" aria-labelledby="plab1 pstop"></button>
            <button type="button" class="pclr" id="pstopx">${CLEAR_SVG}</button>
            <div class="suggest" id="pfav"></div>
            <div class="list" id="phits"></div>
          </div>
          <div class="place">
            <label class="label" id="plab2" for="pdq">${esc(t(lang, 'plannerStep2'))}</label>
            <input id="pdq" type="search" placeholder="${esc(t(lang, 'plannerDestPlaceholder'))}">
            <button type="button" class="picked" id="pdest" aria-labelledby="plab2 pdest"></button>
            <button type="button" class="pclr" id="pdestx">${CLEAR_SVG}</button>
            <div class="list" id="pdhits"></div>
          </div>
        </div>
        <button id="pswap" type="button" aria-label="${esc(t(lang, 'plannerSwap'))}" title="${esc(t(lang, 'plannerSwap'))}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9,3L5,7H8V14H10V7H13M16,17V10H14V17H11L15,21L19,17H16Z"/></svg>
        </button>
      </div>
      <div class="stub" id="pstub"><div class="tq-tear"></div><div class="tq-pc"></div></div>
      <div class="when">
        <div class="seg" role="radiogroup" id="pwhen" aria-label="${esc(t(lang, 'plannerWhen'))}">
          <button type="button" role="radio" data-when="now"></button>
          <button type="button" role="radio" data-when="depart"></button>
          <button type="button" role="radio" data-when="arrive"></button>
        </div>
        <div class="horizon">
          <div class="label" id="plab3">${esc(t(lang, 'plannerStep3'))}</div>
          <select id="pmin" aria-label="${esc(t(lang, 'plannerStep3'))}"></select>
          <span id="pat" class="at-pick" hidden>
            <select id="pday" aria-label="${esc(t(lang, 'plannerDay'))}"></select>
            <select id="ptime" aria-label="${esc(t(lang, 'plannerTime'))}"></select>
          </span>
          <button id="preset" type="button">${esc(t(lang, 'plannerReset'))}</button>
        </div>
      </div>
      <div class="say" id="psay" role="status"></div>
    `;
    wrap.insertBefore(plan, head.nextSibling);
    head.addEventListener('click', (ev) => this._onHeadClick(ev));
    this._pickersMounted = true;
    this._bindPickers();
    this._syncPickerLabels();
    this._paintDestHits('');
  }

  _bindPickers() {
    const q = this._planEl('pq');
    const dq = this._planEl('pdq');
    const reset = this._planEl('preset');
    const swap = this._planEl('pswap');
    if (q) {
      q.addEventListener('input', () => {
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => this._searchOrigin(q.value.trim()), 280);
      });
      q.addEventListener('focus', () => this._fieldUsed('from'));
      q.addEventListener('blur', () => {
        if ((this._config || {}).stopName && !q.value.trim()) q.classList.add('compact-hide');
        this._syncAsk();
      });
    }
    if (dq) {
      dq.addEventListener('input', () => {
        clearTimeout(this._destTimer);
        this._destTimer = setTimeout(() => this._searchDest(dq.value.trim()), 280);
      });
      dq.addEventListener('focus', () => {
        this._fieldUsed('to');
        this._searchDest(dq.value.trim());
      });
      dq.addEventListener('blur', () => {
        if ((this._config || {}).destName && !dq.value.trim()) dq.classList.add('compact-hide');
        this._syncAsk();
      });
    }
    [q, dq].forEach((input) => input && input.addEventListener('keydown', (ev) => this._toStub(ev, input)));
    const stop = this._planEl('pstop');
    const dest = this._planEl('pdest');
    if (stop && q) {
      stop.addEventListener('click', () => {
        q.classList.remove('compact-hide');
        q.focus();
      });
    }
    if (dest && dq) {
      dest.addEventListener('click', () => {
        dq.classList.remove('compact-hide');
        dq.focus();
      });
    }
    this._planEl('pstopx').addEventListener('click', (ev) => this._clearEnd('from', ev));
    this._planEl('pdestx').addEventListener('click', (ev) => this._clearEnd('to', ev));
    if (reset) reset.addEventListener('click', () => this._resetPlan());
    if (swap) swap.addEventListener('click', () => this._swapPlan());
    const seg = this._planEl('pwhen');
    if (seg) {
      seg.querySelectorAll('button[data-when]').forEach((btn) => {
        btn.addEventListener('click', () => this._setWhen(btn.getAttribute('data-when')));
      });
    }
    const day = this._planEl('pday');
    const time = this._planEl('ptime');
    /* Arrow keys on a closed select fire change on every step: plan once
       the user stops. A pick that names the time already set keeps it, so
       the repeated hour of the autumn clock change is not moved to its
       second occurrence. */
    const onPick = () => {
      clearTimeout(this._pickTimer);
      this._pickTimer = setTimeout(() => {
        this._pickTimer = null;
        /* The pickers only show for Indulás / Érkezés. */
        const when = this._plan.when;
        if (!this._plan.timed) return;
        const ymd = this._pickedDay(day.value);
        const ms = this._whenFromParts(ymd, time.value);
        if (!ms) return;
        const cur = this._whenParts(when.at);
        if (cur.ymd === ymd && String(cur.min) === time.value) return;
        this._applyWhen({ mode: when.mode, at: ms });
      }, PICK_DEBOUNCE_MS);
    };
    if (day && time) {
      day.addEventListener('change', onPick);
      time.addEventListener('change', onPick);
    }
    this._paintMinutesAfter();
  }

  /* A field gets the focus: the next stop goes there, and an empty one
     shows the suggestions again, not the stops nearby. */
  _fieldUsed(end) {
    this._fill = end;
    if (end === 'to' || !this._planEl('pq').value.trim()) this._nearOpen = false;
    this._syncAsk();
    this._syncBlank();
  }

  /* The blank ticket's list stands under both fields: the down arrow steps
     into it, and so does Tab from the origin's hits, which going on to the
     destination would close. */
  _toStub(ev, input) {
    if (!this._isBlank()) return;
    const hits = this._planEl('phits');
    const tab = ev.key === 'Tab' && !ev.shiftKey && input.id === 'pq' && !hits.hidden;
    if (ev.key !== 'ArrowDown' && !tab) return;
    const first = [...this._planEl('pstub').querySelectorAll('button')].find((b) => !b.closest('[hidden]'));
    if (!first) return;
    ev.preventDefault();
    first.focus();
  }

  /* The blank ticket's fields ask; the one typed in says what it takes. */
  _syncAsk() {
    const lang = this._lang();
    const ask = this._isCoupons();
    const active = this.shadowRoot.activeElement;
    [['pq', 'plannerAskFrom', 'plannerSearchPlaceholder'], ['pdq', 'plannerAskTo', 'plannerDestPlaceholder']].forEach(([id, question, takes]) => {
      const input = this._planEl(id);
      if (input) input.placeholder = t(lang, ask && active !== input ? question : takes);
    });
  }

  /* Most: live board. Indulás / Érkezés: itineraries for the picked time,
     starting from the next five-minute mark. */
  _setWhen(mode) {
    if (mode !== 'depart' && mode !== 'arrive') {
      this._applyWhen({ mode: 'now', at: 0 });
      return;
    }
    let at = this._plan.when.at;
    if (!(at > Date.now() - 3600000)) {
      const step = 5 * 60000;
      at = Math.ceil(Date.now() / step) * step;
    }
    this._applyWhen({ mode, at });
  }

  _applyWhen(when) {
    /* A day or time pick still waiting out its debounce belongs to the old
       choice: Most or a reset after it must not be undone 300 ms later. */
    if (this._pickTimer) { clearTimeout(this._pickTimer); this._pickTimer = null; }
    this._plan.setWhen(when);
    this._syncWhen();
    this._reloadSafe();
  }

  /* The time is picked as a day and a clock in the card's language: a
     datetime-local field follows the browser's locale instead (10/31/2026,
     09:05 AM on an English browser under a Hungarian card). Both are
     Budapest wall clock, like every time here. */
  _whenParts(ms) {
    const f = tzFields(new Date(ms));
    return { ymd: `${f.y}${pad2(f.mo)}${pad2(f.d)}`, min: f.h * 60 + f.mi };
  }

  _whenFromParts(ymd, min) {
    const m = Number(min);
    if (!/^\d{8}$/.test(String(ymd || '')) || !Number.isInteger(m) || m < 0 || m >= 1440) return 0;
    return tzEpochSec(String(ymd), m) * 1000;
  }

  /* The days to pick from, and the picked one when it lies outside them. */
  _whenDays(picked) {
    const lang = this._lang();
    const today = this._whenParts(Date.now()).ymd;
    const fmt = new Intl.DateTimeFormat(lang === 'hu' ? 'hu-HU' : 'en-GB', {
      timeZone: 'Europe/Budapest', weekday: 'short', month: 'short', day: 'numeric',
    });
    const days = [];
    for (let k = 0; k < 7; k += 1) days.push(tzShiftYmd(today, k));
    if (!days.includes(picked)) days.push(picked);
    return days.sort().map((ymd) => ({
      ymd,
      label: ymd === today ? t(lang, 'plannerToday')
        : ymd === tzShiftYmd(today, 1) ? t(lang, 'plannerTomorrow')
          : fmt.format(new Date(tzEpochSec(ymd, 720) * 1000)),
    }));
  }

  /* Today and the six days after it ("ma", "holnap", "h 11. 3."), plus the
     picked day when it lies outside them; every five minutes of the day,
     plus the picked minute when it is off the grid. The picked time is
     the plan's unless given. */
  _paintWhenPickers(at) {
    const day = this._planEl('pday');
    const time = this._planEl('ptime');
    if (!day || !time) return;
    const lang = this._lang();
    const cur = this._whenParts(at || this._plan.when.at || Date.now());
    const today = this._whenParts(Date.now()).ymd;
    this._whenPaintedFor = today;
    day.innerHTML = this._whenDays(cur.ymd).map(({ ymd, label }) => `<option value="${ymd}">${BkkLib.esc(label)}</option>`).join('');
    day.value = cur.ymd;
    const mins = [];
    for (let m = 0; m < 1440; m += 5) mins.push(m);
    if (cur.min % 5) mins.splice(Math.floor(cur.min / 5) + 1, 0, cur.min);
    time.innerHTML = mins.map((m) => `<option value="${m}">${pad2(Math.floor(m / 60))}:${pad2(m % 60)}</option>`).join('');
    time.value = String(cur.min);
    day.setAttribute('aria-label', t(lang, 'plannerDay'));
    time.setAttribute('aria-label', t(lang, 'plannerTime'));
  }

  /* "ma" and "holnap" are the days the pickers were painted on: past
     Budapest midnight "ma" would be yesterday, and a time picked under it
     would plan yesterday. The tick paints them again for the new day; the
     planned time stays selected (as a dated day once it is no longer
     today). The title's line and the itinerary box say "ma" and "holnap"
     too, so they are painted again with them.
     A picker with focus is rolled as well: a native select keeps the focus
     after a pick, so on a wall tablet it would keep yesterday's "ma" until
     someone tapped elsewhere. With no pick waiting, the pickers hold the
     plan's time, and painting them again keeps it. Only a pick still
     waiting out its debounce is left alone; it reads its day against the
     day the pickers were painted for (_pickedDay).
     "Now" has no pickers to roll, but its itinerary says "holnap 00:10"
     as well: on a new day it is painted again, not only with the next
     plan up to five minutes later. */
  _rollWhenPickers() {
    const today = this._whenParts(Date.now()).ymd;
    /* The wheels' "ma" would be yesterday. */
    if (this._wheels && this._wheelsDay !== today) this._closeWheels();
    if (!this._plan.timed) {
      if (this._journeyPaintedFor && this._journeyPaintedFor !== today) {
        this._paintHead();
        this._paintJourney();
      }
      return;
    }
    if (!this._whenPaintedFor || today === this._whenPaintedFor) return;
    this._paintHead();
    this._paintJourney();
    const day = this._planEl('pday');
    const time = this._planEl('ptime');
    if (!day || !time || this._pickTimer) return;
    this._paintWhenPickers();
  }

  /* The day a pick means. Picked before the tick rolled the pickers past
     midnight, "ma" and "holnap" are read as the user read them, today and
     tomorrow, not as the day they were painted on and the one after;
     a dated day is that date. */
  _pickedDay(ymd) {
    const painted = this._whenPaintedFor;
    const today = this._whenParts(Date.now()).ymd;
    if (!painted || painted === today) return ymd;
    if (ymd === painted) return today;
    if (ymd === tzShiftYmd(painted, 1)) return tzShiftYmd(today, 1);
    return ymd;
  }

  _syncWhen() {
    const lang = this._lang();
    const timed = this._plan.timed;
    const labels = { now: 'plannerNow', depart: 'plannerDepartAt', arrive: 'plannerArriveBy' };
    const seg = this._planEl('pwhen');
    if (seg) {
      seg.setAttribute('aria-label', t(lang, 'plannerWhen'));
      seg.querySelectorAll('button[data-when]').forEach((btn) => {
        const mode = btn.getAttribute('data-when');
        const on = mode === (this._plan.when.mode || 'now');
        btn.textContent = t(lang, labels[mode]);
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    }
    const sel = this._planEl('pmin');
    const lab = this._planEl('plab3');
    const at = this._planEl('pat');
    if (sel) sel.hidden = timed;
    if (lab) lab.hidden = timed;
    if (at) {
      at.hidden = !timed;
      if (timed) this._paintWhenPickers();
    }
    this._paintHead();
  }

  /* A new login reads the suggestions at once; a failed read again only
     after HISTORY_RETRY_MS. */
  _historyDue(conn) {
    return this._historyFor !== conn || (this._historyRetryAt > 0 && Date.now() >= this._historyRetryAt);
  }

  /* The stops this user picks most, from their own Home Assistant storage
     (see stop-history.js); nothing until they have picked one. */
  _paintFav() {
    const box = this._planEl('pfav');
    if (!box) return;
    const cfg = this._config || {};
    /* Before hass there is no user to load suggestions for. */
    if (!this._hass) {
      box.innerHTML = '';
      delete box.dataset.shown;
      return;
    }
    const conn = this._hass.connection || null;
    if (this._historyDue(conn)) {
      this._historyFor = conn;
      this._historyRetryAt = 0;
      const hass = this._hass;
      /* A failed read showed this browser's copy: a hass a minute later
         asks again. */
      const retry = () => { if (this._historyFor === conn) this._historyRetryAt = Date.now() + HISTORY_RETRY_MS; };
      BkkLib.loadStopHistory(hass).then((list) => {
        if (this._historyFor !== conn) return;
        this._historyList = list;
        this._paintFav();
        this._syncBlank();
        if (!BkkLib.stopHistoryKept(hass)) retry();
      }).catch(retry);
    }
    const shortName = (name) => String(name || '')
      .replace(/^Budapest,\s*/, '')
      .replace(/^Budapest-/, '')
      .replace(/\s+aut\u00f3busz-p\u00e1lyaudvar$/, '')
      .replace(/\s+vas\u00fat\u00e1llom\u00e1s$/, '')
      .replace(/\s+p\u00e1lyaudvar$/, '');
    const blank = this._isBlank();
    const list = BkkLib.frequentStops((this._historyList || []).filter((e) => !blank || !e || e.id !== cfg.destStopId),
      { excludeId: cfg.stopId, limit: 6 });
    const here = blank && this._fillTo() === 'to' ? null : this._nearPlace();
    /* The same chips stay: a repaint must not take the focus off one. */
    const shown = JSON.stringify([this._lang(), blank, here ? here.name : null, list]);
    if (box.dataset.shown === shown) return;
    box.dataset.shown = shown;
    box.innerHTML = '';
    if (!list.length && !here) return;
    const marks = { mav: 'M', volan: 'V', bkk: 'B', city: 'H' };
    const row = document.createElement('div');
    row.className = 'suggest-row';
    const stops = document.createElement('span');
    stops.className = 'suggest-stops';
    if (here) {
      const near = document.createElement('button');
      near.type = 'button';
      near.className = 'suggest-stop suggest-near';
      near.title = t(this._lang(), 'plannerNearTip', here.name);
      near.innerHTML = '<ha-icon icon="mdi:crosshairs-gps"></ha-icon>';
      near.appendChild(document.createTextNode(t(this._lang(), 'plannerNearMe')));
      near.addEventListener('click', () => { this._nearOpen = true; this._showNearStops(); });
      stops.appendChild(near);
    }
    list.forEach((fav) => {
      const mark = marks[BkkLib.stopIdFamily(fav)] || '';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'suggest-stop';
      button.title = fav.label || fav.name;
      if (mark && !blank) {
        const feed = document.createElement('span');
        feed.className = 'suggest-feed';
        feed.textContent = mark;
        button.appendChild(feed);
      }
      button.appendChild(document.createTextNode(shortName(fav.name)));
      const owner = blank && stopOwner(fav, this._lang());
      if (owner) {
        const own = document.createElement('small');
        own.textContent = owner;
        button.appendChild(own);
      }
      button.addEventListener('click', (ev) => {
        if (this._isBlank() && this._fillTo() === 'to') this._pickDest(Object.assign({ key: BkkLib.stationKey(fav.name) }, fav), ev);
        else this._pickOrigin(fav, ev);
      });
      stops.appendChild(button);
    });
    row.appendChild(stops);
    box.appendChild(row);
  }

  /* Where "near me" looks from: the card's `nearEntity` (a person, a
     device tracker, a zone), else the person of the user looking at the
     dashboard; null without coordinates. */
  _nearPlace() {
    const hass = this._hass;
    if (!hass || !hass.states) return null;
    const cfg = this._config || {};
    let state = cfg.nearEntity ? hass.states[cfg.nearEntity] : null;
    if (!cfg.nearEntity && hass.user && hass.user.id) {
      /* The user's person, kept while it is still theirs (hass changes
         often); a miss is looked up again at most every NEAR_RETRY_MS, a
         person added later is found then. */
      const uid = hass.user.id;
      const mine = (id) => id && ((hass.states[id] || {}).attributes || {}).user_id === uid;
      const kept = this._nearPersonFor === uid && (this._nearPerson
        ? mine(this._nearPerson)
        : Date.now() - (this._nearMissAt || 0) < NEAR_RETRY_MS);
      if (!kept) {
        const hit = Object.keys(hass.states).find((id) => id.indexOf('person.') === 0 && mine(id));
        this._nearPerson = hit || null;
        this._nearPersonFor = uid;
        this._nearMissAt = hit ? 0 : Date.now();
      }
      state = this._nearPerson ? hass.states[this._nearPerson] : null;
    }
    const attrs = (state && state.attributes) || {};
    const pt = BkkLib.mapGpsLatLon(attrs.latitude, attrs.longitude);
    if (!pt) return null;
    return { lat: pt[0], lon: pt[1], name: attrs.friendly_name || (state && state.entity_id) || '' };
  }

  /* The stops nearest to _nearPlace, as hits under the origin field with
     their walking distance; a pick is an origin like any other. */
  async _showNearStops() {
    const box = this._planEl('phits');
    const here = this._nearPlace();
    if (!box || !here) return;
    /* A typed search still waiting would run after this and take the box. */
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    const seq = this._originSearch.bump();
    this._hint(box, 'plannerNearLoading');
    try {
      const hits = await BkkLib.nearbyPlannerStops(this._ctx.indexes(), here.lat, here.lon);
      if (this._originSearch.stale(seq)) return;
      if (!hits.length) {
        this._hint(box, 'plannerNearNone');
        return;
      }
      const lang = this._lang();
      this._sayHits(box, hits.length);
      box.innerHTML = hits.map((st) => (
        `<button class="hit" type="button" data-id="${BkkLib.esc(st.id)}">${
          this._isBlank() ? hitHtml(st, '', lang, t(lang, 'plannerNearDistance', st.distance))
            : `${BkkLib.esc(BkkLib.plannerHitLabel(st, lang))} <span class="hit-dist">${
              BkkLib.esc(t(lang, 'plannerNearDistance', st.distance))}</span>`}</button>`
      )).join('');
      box.querySelectorAll('.hit').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          const st = hits.find((h) => h.id === btn.getAttribute('data-id'));
          if (st) this._pickOrigin(st, ev);
        });
      });
    } catch (err) {
      if (this._originSearch.stale(seq)) return;
      this._sayAt(box, '');
      box.innerHTML = '';
      this._showSearchErr(err);
    }
  }

  _syncPickerLabels() {
    const cfg = this._config || {};
    const lang = this._lang();
    const stop = this._planEl('pstop');
    const dest = this._planEl('pdest');
    const q = this._planEl('pq');
    const dq = this._planEl('pdq');
    if (stop) {
      stop.textContent = cfg.stopName || '';
      stop.classList.toggle('show', !!cfg.stopName);
    }
    const fav = this._planEl('pfav');
    if (fav) fav.classList.toggle('hidden', !!cfg.stopName);
    const sel = this._planEl('pmin');
    if (sel) sel.setAttribute('aria-label', t(lang, 'plannerStep3'));
    if (dest) {
      dest.textContent = cfg.destName || '';
      dest.classList.toggle('show', !!cfg.destName);
    }
    if (q) {
      const editing = this.shadowRoot.activeElement === q || !!(q.value || '').trim();
      q.classList.toggle('compact-hide', !!cfg.stopName && !editing);
    }
    if (dq) {
      const editing = this.shadowRoot.activeElement === dq || !!(dq.value || '').trim();
      dq.classList.toggle('compact-hide', !!cfg.destName && !editing);
    }
    this._syncAsk();
    [['pstopx', cfg.stopName], ['pdestx', cfg.destName]].forEach(([id, name]) => {
      const btn = this._planEl(id);
      if (!btn) return;
      btn.setAttribute('aria-label', t(lang, 'plannerClearStop', name || ''));
      btn.setAttribute('title', t(lang, 'plannerClearStop', name || ''));
    });
    /* The suggestions follow the user's picks, so they are drawn again
       whenever the pickers change (a reset shows them again). */
    this._paintFav();
    this._syncBlank();
    const lab1 = this._planEl('plab1');
    const lab2 = this._planEl('plab2');
    if (lab1) lab1.textContent = t(lang, 'plannerStep1');
    if (lab2) lab2.textContent = t(lang, 'plannerStep2');
    const lab3 = this._planEl('plab3');
    if (lab3) lab3.textContent = t(lang, 'plannerStep3');
    const deps = this._planEl('pdeps');
    if (deps) deps.textContent = t(lang, 'plannerDepartures');
    const swap = this._planEl('pswap');
    const reset = this._planEl('preset');
    if (swap) {
      swap.setAttribute('aria-label', t(lang, 'plannerSwap'));
      swap.setAttribute('title', t(lang, 'plannerSwap'));
      this._syncSwapState(swap);
    }
    if (reset) reset.textContent = t(lang, this._headOnCoupon() ? 'plannerResetRoute' : 'plannerReset');
    this._paintMinutesAfter();
    this._syncWhen();
    this._repaintHints();
  }

  _paintMinutesAfter() {
    const sel = this._planEl('pmin');
    if (!sel || sel.tagName !== 'SELECT') return;
    const current = clampMinutesAfter(this._config && this._config.minutesAfter);
    if (!sel.options.length) {
      MINUTES_AFTER_PRESETS.forEach((n) => {
        const o = document.createElement('option');
        o.value = String(n);
        sel.appendChild(o);
      });
      sel.addEventListener('change', () => {
        const n = clampMinutesAfter(sel.value);
        this._config = Object.assign({}, this._config, { minutesAfter: n });
        this._paintHead();
        this._reloadSafe();
      });
    }
    /* A configured look-ahead that is not a preset (45, 200) gets its own
       option, so the select does not show blank. */
    if (!Array.from(sel.options).some((o) => Number(o.value) === current)) {
      const o = document.createElement('option');
      o.value = String(current);
      const after = Array.from(sel.options).find((x) => Number(x.value) > current);
      sel.insertBefore(o, after || null);
    }
    const lang = this._lang();
    Array.from(sel.options).forEach((o) => { o.textContent = t(lang, 'plannerHorizon', Number(o.value)); });
    sel.value = String(current);
  }

  /* A swap needs the destination's stop id: a pair from older YAML (no
     destStopId) cannot be turned round, so its swap buttons are off. */
  _canSwap() {
    const cfg = this._config || {};
    return !!(cfg.stopId && cfg.destStopId && cfg.destName);
  }

  _syncSwapState(btn) {
    const off = !this._canSwap();
    btn.disabled = off;
    btn.setAttribute('aria-disabled', off ? 'true' : 'false');
  }

  _swapPlan() {
    const cfg = this._config || {};
    const newOriginId = cfg.destStopId;
    const newOriginName = cfg.destName;
    if (!this._canSwap()) return;
    this._config = Object.assign({}, cfg, {
      stopId: newOriginId,
      stopName: newOriginName,
      stopLat: cfg.destLat,
      stopLon: cfg.destLon,
      stopKind: cfg.destKind || '',
      destKey: BkkLib.stationKey(cfg.stopName || ''),
      destName: cfg.stopName || '',
      destStopId: cfg.stopId,
      destLat: cfg.stopLat,
      destLon: cfg.stopLon,
      destKind: cfg.stopKind || '',
      routeIds: [],
    });
    this._invalidatePlan();
    this._dests = [];
    this._destRoutes = {};
    /* The new origin's destinations load when edit opens the pickers; a
       load still running belongs to the old one. */
    this._destsFor = '';
    this._destLoad.bump();
    this._destsLoading = false;
    this._editRoute = false;
    this._clearPickerInputs();
    this._paint();
    /* The swapped pair needs no route list (routeIds is empty): plan now. */
    this._reloadSafe();
  }

  _resetPlan() {
    this._fill = '';
    this._nearOpen = false;
    if (this._pickTimer) { clearTimeout(this._pickTimer); this._pickTimer = null; }
    this._plan.setWhen({ mode: 'now', at: 0 });
    this._dests = [];
    this._destRoutes = {};
    this._destsFor = '';
    /* A destination load still running belongs to the cleared origin. */
    this._destLoad.bump();
    this._destsLoading = false;
    this._config = Object.assign({}, this._config, {
      stopId: '',
      stopName: '',
      stopKind: '',
      destKey: '',
      destName: '',
      destStopId: '',
      destKind: '',
      routeIds: [],
    });
    this._invalidatePlan();
    this._clearPickerInputs();
    this._paintDestHits('');
    this._paint();
  }

  /* After a pick, a swap or a reset: both fields empty, the origin's hits
     gone, the picked names on the buttons. */
  _clearPickerInputs() {
    const q = this._planEl('pq');
    const dq = this._planEl('pdq');
    const hits = this._planEl('phits');
    if (q) q.value = '';
    if (dq) dq.value = '';
    if (hits) hits.innerHTML = '';
    this._syncPickerLabels();
  }

  _hitHtml(stop, q) {
    return this._isBlank() ? hitHtml(stop, q, this._lang()) : BkkLib.esc(BkkLib.plannerHitLabel(stop, this._lang()));
  }

  async _searchOrigin(q) {
    const box = this._planEl('phits');
    if (!box) return;
    /* A cleared or too short query also cancels the search still running. */
    const seq = this._originSearch.bump();
    this._sayAt(box, '');
    this._nearOpen = false;
    if (!q || q.length < 2) { box.innerHTML = ''; return; }
    try {
      if (!this._hasFutar()) await this._fillKey();
      if (this._originSearch.stale(seq)) return;
      const hits = await BkkLib.searchPlannerStops(this._ctx.indexes(), this._apiKey(), q);
      if (this._originSearch.stale(seq)) return;
      this._showSearchErr('');
      if (!hits.length) {
        this._hint(box, 'mode.empty');
        return;
      }
      this._sayHits(box, hits.length);
      box.innerHTML = hits.map((s) => (
        `<button class="hit" type="button" data-id="${BkkLib.esc(s.id)}">${this._hitHtml(s, q)}</button>`
      )).join('');
      box.querySelectorAll('.hit').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          const id = btn.getAttribute('data-id');
          const st = hits.find((h) => h.id === id);
          if (st) this._pickOrigin(st, ev);
        });
      });
    } catch (err) {
      if (this._originSearch.stale(seq)) return;
      this._sayAt(box, '');
      box.innerHTML = '';
      this._showSearchErr(err);
    }
  }

  /* Every picked stop counts towards the user's suggestions. */
  _rememberStop(stop) {
    const hass = this._hass;
    BkkLib.recordStop(hass, stop).then((list) => {
      this._historyList = list;
      this._paintFav();
      /* Written without the server's list: read it again a minute later. */
      if (!BkkLib.stopHistoryKept(hass)) this._historyRetryAt = Date.now() + HISTORY_RETRY_MS;
    }).catch(() => { /* suggestions only */ });
  }

  /* A pick removes the pressed button. A keyboard user (such a click has no
     detail) goes on at the next step; a tap must not open the on-screen
     keyboard of a search field. */
  _pickedByKey(ev) {
    return !!ev && ev.detail === 0 && !!ev.currentTarget && this.shadowRoot.activeElement === ev.currentTarget;
  }

  async _pickOrigin(stop, ev) {
    const byKey = this._pickedByKey(ev);
    this._rememberStop(stop);
    /* On the blank ticket the destination may have come first. */
    const keep = this._isBlank() && !!(this._config || {}).destName;
    this._config = Object.assign({}, this._config, {
      stopId: stop.id,
      stopName: stop.name,
      stopLat: stop.lat,
      stopLon: stop.lon,
      stopKind: stop.kind || '',
      routeIds: [],
    }, keep ? {} : {
      destKey: '',
      destName: '',
      destStopId: '',
      destLat: undefined,
      destLon: undefined,
      destKind: '',
    });
    this._nearOpen = false;
    this._fill = '';
    this._invalidatePlan();
    this._dropDests();
    this._clearPickerInputs();
    this._paint();
    if (keep) {
      this._editRoute = false;
      this._paintHead();
      /* No route list, as after a swap: plan now. */
      this._reloadSafe();
      if (byKey) this._editButton().focus({ preventScroll: true });
      return;
    }
    const next = byKey && this._planEl('pdq');
    if (next) next.focus({ preventScroll: true });
    await this._loadDests();
  }

  async _loadDests() {
    const cfg = this._config || {};
    if (!cfg.stopId) return;
    const again = this._destsFor === cfg.stopId;
    const access = this._futarAccess();
    /* Another origin or FUTÁR access starts the retry back-off over. */
    if (!again || access !== this._destsAccess) this._destsFailures = 0;
    this._destsFor = cfg.stopId;
    this._destsAccess = access;
    this._destsFailedAt = 0;
    const seq = this._destLoad.bump();
    /* The last origin's destinations must not be offered while this
       one's load (an origin changed in the editor). The same origin's
       list loading again (a retry, new FUTÁR access) stays offered. */
    if (!again) {
      this._dests = [];
      this._destRoutes = {};
    }
    this._destsLoading = true;
    this._paintDestHits('');
    try {
      if (!this._hasFutar()) await this._fillKey();
      /* A newer load (the integration's service showing up while the
         dashboard was read) asks for the list itself. */
      if (this._destLoad.stale(seq)) return;
      /* A key borrowed just now is what this list loads with. */
      this._destsAccess = this._futarAccess();
      if (BkkLib.isPlaceStop({ id: cfg.stopId, kind: cfg.stopKind })) {
        this._dests = [];
        this._destRoutes = {};
        this._destsFailures = 0;
      } else {
        const out = await BkkLib.reachableDests(
          this._ctx.indexes(),
          this._apiKey(),
          this._tripCache || {},
          { id: cfg.stopId, name: cfg.stopName || '', lat: cfg.stopLat, lon: cfg.stopLon },
          'all',
          '',
        );
        if (this._destLoad.stale(seq)) return;
        this._dests = (out && out.dests) || [];
        this._destRoutes = (out && out.destRoutes) || {};
        /* FUTÁR's part failed (a 429, a timeout): the GTFS destinations
           are offered meanwhile, and the list loads again DEST_RETRY_MS
           later (longer after each failure in a row), as a failed one
           does, for the BKK destinations. */
        if (out && out.partial) this._destsFailed();
        else this._destsFailures = 0;
      }
      this._showSearchErr('');
    } catch (err) {
      if (this._destLoad.stale(seq)) return;
      this._showSearchErr(err);
      this._dests = [];
      this._destRoutes = {};
      this._destsFailed();
    } finally {
      if (!this._destLoad.stale(seq)) {
        this._destsLoading = false;
        this._searchDest((this._planEl('pdq') || {}).value || '');
      }
    }
  }

  /* The load for _destsFor failed, or lacked FUTÁR's part. */
  _destsFailed() {
    this._destsFailedAt = Date.now();
    this._destsFailures += 1;
  }

  _idsForDest(keys) {
    const raw = [];
    (Array.isArray(keys) ? keys : [keys]).forEach((key) => {
      (this._destRoutes[key] || []).forEach((id) => raw.push(id));
    });
    return destRouteIds(raw, 'all');
  }

  async _searchDest(q) {
    const box = this._planEl('pdhits');
    if (!box) return;
    const cfg = this._config || {};
    if (!cfg.stopId && !this._isCoupons()) {
      this._hint(box, 'plannerPickAll');
      return;
    }
    const seq = this._destSearch.bump();
    this._sayAt(box, '');
    if (!q || q.length < 2) {
      this._paintDestHits(q || '');
      return;
    }
    try {
      if (!this._hasFutar()) await this._fillKey();
      const extras = await BkkLib.searchPlannerStops(this._ctx.indexes(), this._apiKey(), q);
      if (this._destSearch.stale(seq)) return;
      this._showSearchErr('');
      const hits = BkkLib.destHitsForQuery(this._dests, q, extras);
      if (!hits.length && this._destsLoading) {
        this._hint(box, 'destLoading');
        return;
      }
      this._renderDestHits(hits, 'mode.empty');
    } catch (err) {
      if (this._destSearch.stale(seq)) return;
      this._showSearchErr(err);
      /* The origin's own destinations can still be matched. */
      const known = BkkLib.destHitsForQuery(this._dests, q, []);
      if (known.length) this._renderDestHits(known, 'mode.empty');
      else box.innerHTML = '';
    }
  }

  _renderDestHits(hits, emptyKey) {
    const box = this._planEl('pdhits');
    if (!box) return;
    this._destHits = hits || [];
    if (!this._destHits.length) {
      this._hint(box, emptyKey);
      return;
    }
    const shown = this._destHits.slice(0, 20);
    this._sayHits(box, shown.length);
    /* By position: two towns' "autóbusz-állomás" can share a key. */
    box.innerHTML = shown.map((d, i) => (
      `<button class="hit" type="button" data-ix="${i}" data-key="${BkkLib.esc(d.key)}" data-id="${BkkLib.esc(d.id || '')}">${this._hitHtml(d, (this._planEl('pdq').value || '').trim())}</button>`
    )).join('');
    box.querySelectorAll('.hit').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        const d = shown[Number(btn.getAttribute('data-ix'))];
        if (d) this._pickDest(Object.assign({}, d), ev);
      });
    });
  }

  _paintDestHits(q) {
    const box = this._planEl('pdhits');
    if (!box) return;
    const cfg = this._config || {};
    if (!cfg.stopId) {
      if (this._isCoupons()) {
        this._sayAt(box, '');
        box.innerHTML = '';
      } else this._hint(box, 'plannerPickAll');
      return;
    }
    if (this._destsLoading && !this._dests.length) {
      this._hint(box, 'destLoading');
      return;
    }
    if (!this._dests.length) {
      this._hint(box, 'plannerTypeDest');
      return;
    }
    const hits = BkkLib.destHitsForQuery(this._dests, q, []);
    this._renderDestHits(hits, 'mode.destEmpty');
  }

  _pickDest(dest, ev) {
    const byKey = this._pickedByKey(ev);
    this._rememberStop(dest);
    /* A key without its town ("aut all") matches every town's bus station;
       a named town stays in the destination key. */
    const destKey = BkkLib.splitCityPrefix(dest.name || '') ? BkkLib.norm(dest.name) : dest.key;
    const routeKeys = dest.routeKeys && dest.routeKeys.length ? dest.routeKeys : [dest.key];
    this._config = Object.assign({}, this._config, {
      destKey,
      destName: dest.name,
      destStopId: dest.id || '',
      destLat: dest.lat,
      destLon: dest.lon,
      destKind: dest.kind || '',
      routeIds: this._idsForDest(routeKeys),
    });
    this._invalidatePlan();
    const dq = this._planEl('pdq');
    const hits = this._planEl('pdhits');
    if (dq) dq.value = '';
    if (hits) hits.innerHTML = '';
    this._editRoute = false;
    this._fill = '';
    this._syncPickerLabels();
    if (!this._routePicked()) {
      /* The blank ticket's destination came first. */
      this._paint();
      if (byKey) this._planEl('pq').focus({ preventScroll: true });
      return;
    }
    this._reloadSafe();
    const edit = byKey && this._editButton();
    if (edit) edit.focus({ preventScroll: true });
  }
}
