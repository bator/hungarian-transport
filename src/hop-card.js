import { ASSET_BASE, DEFAULT_MINUTES_AFTER, clampMinutesAfter, configDataKey, departureReachable, departureStillDue, maxDepartureRows, normalizeCardConfig, refreshSeconds, sameBoard, withDataOf } from './config.js';
import { codedError, errText, resolveLang, t } from './i18n.js';
import { cardContext } from './lib/context.js';
import './lib/alert-map.js';
import './lib/alerts.js';
import { BkkLib } from './lib/core.js';
import { generation } from './lib/generation.js';
import { addMapTiles, overlayRouteRenderer } from './lib/map-tiles.js';
import { createMap } from './lib/map-view.js';
import { inCardEditor, previewBefore, previewGone, samplePair, sampleRide, sampleRows } from './preview.js';
import { BKK_HOP_EDITOR } from './tags.js';
import { BIKE_ICON, DESIGN_TICKET, GRAY_MAP_CSS, TICKET_CSS, TICKET_MAP_CSS, WHEELCHAIR_ICON, leafletPaneCss, rideProgress, splitCount } from './ticket.js';
import { ridePart, routeLines, TicketMap } from './ticket-map.js';
import { THEME_CSS, THEME_VAR_KEYS, inkVars, resolveTheme, themeVars } from './themes.js';

let leafletPromise = null;

/* Departure board width (the card minus its padding) below which rows switch
   to the two-line phone layout. A 500 px desktop section column stays above it. */
export const NARROW_ROWS_PX = 440;

/* Board width of a half-width card (half a section, a two-column grid card):
   the time columns leave the headsign no room, so it takes a line of its own. */
export const TINY_ROWS_PX = 235;

/* A sibling card's key that was not found is looked for again after a
   minute (apiKeyFromDashboard keeps a miss that long), then less often. */
const KEY_RETRY_MS = 60 * 1000;
const KEY_RETRY_MAX_MS = 15 * 60 * 1000;

/* A vehicle this close (along the route) to the boarding stop is there:
   the map footer gives no distance. */
const MAP_AT_STOP_M = 50;
/* A ride shorter than this much of its line (a stop or two of a long one)
   could not be seen on the whole of it: the map window opens on the ride. */
const TINY_RIDE = 0.08;
/* FUTÁR's vehicle states, as the map footer words them; another is left out. */
const VEHICLE_STATUS = { STOPPED_AT: 'mapAtStop', INCOMING_AT: 'mapArriving', IN_TRANSIT_TO: 'mapBetweenStops' };
/* mdi:alert-outline and mdi:chevron-down. */
/* mdi:sign-caution, a road-closure barrier. */
const ALERT_ICON = 'M2,3H22V13H18V21H16V13H8V21H6V13H2V3M18.97,11L20,9.97V7.15L16.15,11H18.97M13.32,11L19.32,5H16.5L10.5,11H13.32M7.66,11L13.66,5H10.83L4.83,11H7.66M5.18,5L4,6.18V9L8,5H5.18Z';
/* mdi:map-marker-outline, as on the rows' map buttons. */
const MAP_ICON = 'M12,6.5A2.5,2.5 0 0,1 14.5,9A2.5,2.5 0 0,1 12,11.5A2.5,2.5 0 0,1 9.5,9A2.5,2.5 0 0,1 12,6.5M12,2A7,7 0 0,1 19,9C19,14.25 12,22 12,22C12,22 5,14.25 5,9A7,7 0 0,1 12,2M12,4A5,5 0 0,0 7,9C7,10 7,12 12,18.71C17,12 17,10 17,9A5,5 0 0,0 12,4Z';
/* mdi:open-in-new. */
const OPEN_ICON = 'M14,3V5H17.59L7.76,14.83L9.17,16.24L19,6.41V10H21V3M19,19H5V5H12V3H5C3.89,3 3,3.9 3,5V19A2,2 0 0,0 5,21H19A2,2 0 0,0 21,19V12H19V19Z';
/* The vehicle's marker opens nothing: no stop for the Tab key. */
const vehicleMarker = (icon) => ({ icon, zIndexOffset: 600, keyboard: false });
/* A departure this late stands out as a whole row: the delay event's step
   (event.py DELAY_STEP). */
const LATE_MARK_MIN = 5;

/* A row's delay in minutes, as the difference of the two times it shows: each
   is cut to its minute, so 09:59:50 for 09:55:10 reads 4 minutes, though it
   is 4:40. A row without a timetable time of its own has the delay alone. */
function shownDelayMin(r) {
  const dep = Number(r.depTs);
  const sched = Number(r.schedTs);
  if (dep > 0 && sched > 0 && dep !== sched) return Math.floor(dep / 60) - Math.floor(sched / 60);
  return Math.round(Number(r.delay || 0) / 60);
}
/* An alert's stops are named on its map up to this many: more would lie
   on top of each other. */
const ALERT_NAMED_STOPS = 4;
/* From this many on the stop marks are smaller. */
const ALERT_MANY_STOPS = 12;
const CHEVRON_ICON = 'M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z';

/* Line badges beside the title (`headerBadges`) before the rest folds into "+N". */
export const HEAD_BADGES_MAX = 4;

export class BKKHopCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = {};
    this._configDataKey = null;
    this._poll = null;
    this._tick = null;
    this._onVisibility = null;
    this._hass = null;
    this._tripCache = {};
    /* What the library reads of this card (lib/context.js): its config,
       key, Home Assistant, trip cache and index URLs. */
    this._ctx = cardContext({
      cfg: () => this._config,
      apiKey: () => this._apiKey(),
      hass: () => this._hass,
      tripCache: () => this._tripCache,
    });
    this._rows = [];
    this._rawRows = [];
    this._err = '';
    this._loading = false;
    /* The shown rows are a Transitous fill under an error banner. */
    this._rowsFilled = false;
    this._painted = false;
    /* Board runs: a reload makes the one before it stale. */
    this._runs = generation();
    this._keyRetryAt = 0;
    this._keyBackoff = 0;
    this._keyFilling = false;
    this._reloadActive = false;
    /* FUTÁR or ELVIRA access showed up while a run was in flight. */
    this._accessArrived = false;
    this._mapOverlay = null;
    this._map = null;
    this._mapMarker = null;
    this._mapBoardMarker = null;
    this._mapAlightMarker = null;
    this._openMapKey = null;
    this._onMapKey = null;
    this._mapClicksBound = false;
    this._openingMap = '';
    this._mapRef = null;
    this._mapState = null;
    this._mapL = null;
    this._mapReturnFocus = null;
    /* Map opens: a close (and so every new open) makes one still loading stale. */
    this._mapOpens = generation();
    /* The open map's timetable estimate (shape and timed stops), moved on
       each poll while the vehicle reports no position. */
    this._mapEstimate = null;
    /* The open map's route and stops, kept for a live vehicle whose GPS
       goes silent: the timetable takes over from them. */
    this._mapGeo = null;
    /* The open map's row as the last poll listed it: once it has left the
       board, the timetable places it from there. */
    this._mapRow = null;
    /* Its stops' names, for the ticket window's panel. */
    this._mapStops = null;
    this._hiddenAt = 0;
    this._pollRun = null;
    /* Until then a MÁV card with a key reads FUTÁR: the entry was not loaded. */
    /* The board module's memory across polls (lib/board.js). */
    this._boardState = { viaFutarUntil: 0 };
    /* The map on top of a `design: ticket` board. */
    this._ticketMap = null;
    /* The last poll failed: the rows, and the GPS on them, are older. */
    this._gpsSilent = false;
    /* In the card editor (preview.js; null until the card is on a page), and
       the stop pair of the sample it shows there. */
    this._inEditor = null;
    this._sample = null;
    this._sampleCity = '';
  }

  static async getConfigElement() {
    if (!customElements.get(BKK_HOP_EDITOR)) await customElements.whenDefined(BKK_HOP_EDITOR);
    return document.createElement(BKK_HOP_EDITOR);
  }

  static getStubConfig() {
    return {
      name: '',
      design: DESIGN_TICKET,
      stopId: '',
      stopName: '',
      routeIds: [],
      destKey: '',
      destName: '',
      mav: false,
      volan: false,
      helyi: false,
      city: '',
      language: 'auto',
      minutesAfter: DEFAULT_MINUTES_AFTER,
    };
  }

  _lang() {
    return resolveLang((this._config || {}).language, this._hass);
  }

  setConfig(config) {
    if (!this.shadowRoot) {
      try { this.attachShadow({ mode: 'open' }); } catch (_e) { /* already attached */ }
    }
    /* Home Assistant builds a card (setConfig) before it attaches it, and
       some it never attaches. Only a card on the page takes a gate slot,
       ticks and fetches; connectedCallback starts all three. */
    if (this.isConnected) this._holdGate();
    const next = normalizeCardConfig(config);
    /* Against the config the card shows now, not the one last set: picks
       made in the card change it, and re-applying the configured stops (a
       title edit in the editor preview) must bring them back. */
    const prevKey = this._configDataKey != null ? configDataKey(this._config) : null;
    const nextKey = configDataKey(next);
    this._config = next;
    this._configDataKey = nextKey;
    BkkLib.warnCardApiKey(next);
    /* Only the title or the language changed (the editor emits on every
       keystroke): redraw with the rows and timers it already has. */
    if (prevKey != null && prevKey === nextKey && this._painted) {
      try {
        this._render();
      } catch (err) {
        this._showErr(err);
      }
      return;
    }
    this._tripCache = {};
    this._err = '';
    this._keyRetryAt = 0;
    this._keyBackoff = 0;
    /* The rows on screen belong to the old pair. Kept, a first fetch for
       the new one that fails would leave them under the new title. */
    this._rows = [];
    this._rawRows = [];
    this._pollRun = null;
    if (this._inEditor) this._startSample();
    try {
      this._render();
    } catch (err) {
      this._showErr(err);
      return;
    }
    if (this.isConnected) {
      this._reloadSafe();
      return;
    }
    /* A run still in flight from before a detach is for the old config. */
    this._runs.bump();
    this._reloadActive = false;
  }

  /* _reload is async, so its rejections need an owner. Mark in-flight
     synchronously: a detach and re-attach in the same turn (Home Assistant
     re-parenting a card) must not start a second fetch. */
  _reloadSafe() {
    this._reloadActive = true;
    Promise.resolve()
      .then(() => {
        /* A run that starts now sees whatever access is there by now. */
        this._accessArrived = false;
        return this._reload();
      })
      .catch((err) => this._showErr(err))
      .then(() => this._reloadForNewAccess());
  }

  /* FUTÁR access (or ELVIRA) that showed up while a run was in flight came
     too late for it: the run decided without it ("no API key", no BKK rows).
     A card that polls would pick it up on the next tick, the planner does
     not poll, so the run is repeated once it ends, unless a newer one is
     already on its way (that one sees the access). */
  _reloadForNewAccess() {
    if (!this._accessArrived || this._reloadActive || !this.isConnected) return;
    this._accessArrived = false;
    this._reloadSafe();
  }

  /* The integration's futar service or elvira_between just showed up.
     Home Assistant keeps handing hass to a card it has taken out of the
     page (a card hidden by a visibility condition stays in its hui-card
     wrapper, detached), so access can show up while the card is away:
     that is remembered for connectedCallback, which otherwise reloads the
     planner only once its plan is stale. */
  _accessShowedUp() {
    if (!this._painted) return;
    if (this._reloadActive || !this.isConnected) {
      this._accessArrived = true;
      return;
    }
    this._reloadSafe();
  }

  /* The card's own key, or a key borrowed from a sibling card while the
     integration has none. Empty when FUTÁR goes through the integration. */
  _apiKey() {
    return BkkLib.cardApiKey(this._config, this._hass, this._borrowedKey);
  }

  /* The key set on this card itself, as cardApiKey reads it: a blank or
     whitespace-only apiKey is no key, so the card still borrows one or
     goes through the integration. */
  _ownApiKey() {
    return String((this._config || {}).apiKey || '').trim();
  }

  _hasFutar() {
    return BkkLib.hasFutar(this._apiKey(), this._hass);
  }

  set hass(hass) {
    const first = !this._hass;
    const langBefore = this._hass ? this._lang() : '';
    const viaBefore = this._viaIntegration;
    this._hass = hass;
    BkkLib._hass = hass;
    this._syncDark();
    if (this._lang() !== langBefore) this._langChanged();
    /* The integration's futar service can register after the first paint
       (key added in the options flow): reload once it shows up. */
    this._viaIntegration = !this._ownApiKey() && BkkLib.integrationHasKey(hass);
    if (this._viaIntegration && !viaBefore) this._accessShowedUp();
    /* So can elvira_between, a MÁV card's own source (a key-less one said
       "no API key" without it): reload once that shows up too. The planner
       ("all") asks ELVIRA as well and does not poll, so it would otherwise
       go without MÁV's board until its plan went stale. */
    const elviraBefore = this._viaElvira;
    this._viaElvira = BkkLib.hasElvira(hass);
    const mode = this._departMode();
    if (this._viaElvira && !elviraBefore && (mode === 'mav' || mode === 'all')) this._accessShowedUp();
    if (first && this._rawRows && this._rawRows.length) {
      BkkLib.enrichFromHass(this._hass, this._rawRows);
      const cfg = this._config || {};
      this._rows = this._rawRows.map((r) => BkkLib.asRow(r, cfg.destName, this._lang(), { stopId: cfg.stopId, destStopId: cfg.destStopId || '' }));
      this._paint();
    }
    this._maybeFillKey();
  }

  /* With `language: auto` Home Assistant calls setConfig before hass, so the
     first paint is in the browser's language: redraw in the user's. */
  _langChanged() {
    this._paint();
  }

  /* hass is set on every state change, so a sibling card's key is looked for
     once at a time, never in the key-less modes, and once found not again.
     A miss, or a lovelace/config read that failed (a reconnect, say), is
     asked again later, less and less often: not on every state change, and
     not never (the card stayed on "no API key" until a page reload). */
  _maybeFillKey() {
    const mode = BkkLib.mode(this._config || {});
    if (mode === 'volan' || mode === 'helyi') return;
    if (this._ownApiKey() || BkkLib.integrationHasKey(this._hass)) return;
    if (this._keyFilling || Date.now() < this._keyRetryAt) return;
    this._keyFilling = true;
    this._fillKey().catch(() => { /* dashboard config not readable */ }).then(() => {
      this._keyFilling = false;
      if (this._borrowedKey) {
        this._keyRetryAt = Infinity;
        return;
      }
      this._keyBackoff = Math.min(KEY_RETRY_MAX_MS, this._keyBackoff ? this._keyBackoff * 2 : KEY_RETRY_MS);
      this._keyRetryAt = Date.now() + this._keyBackoff;
    });
  }

  getCardSize() {
    const rows = Math.max(1, (this._rows || []).length);
    /* The ticket: its map, the next ride, then a line each. */
    if (this._isTicket()) return Math.round((300 + rows * 33) / 50);
    return Math.max(1, Math.round((44 + rows * 30) / 50));
  }

  /* Sections view: a departure board needs half a 12-column row at least
     (TINY_ROWS_PX is its layout there); its height follows the rows. */
  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 'auto' };
  }

  /* A row count set in the Layout tab makes the cell that high, whatever the
     card holds: it fills the cell and scrolls inside. Without one the card
     keeps its natural height. */
  _applyHeight() {
    const { grid_options: grid, layout_options: old } = this._config || {};
    const rows = grid ? grid.rows : (old || {}).grid_rows;
    this.toggleAttribute('fit-rows', typeof rows === 'number');
  }

  /* Home Assistant re-parents cards while editing a dashboard, so the timers
     have to come back after a detach. */
  _holdGate() {
    if (this._gateHeld) return;
    this._gateHeld = true;
    BkkLib._gateCards += 1;
  }

  connectedCallback() {
    this._holdGate();
    this._bindVisibility();
    if (!this._painted) return;
    if (this._inEditor === null) {
      this._inEditor = inCardEditor(this);
      if (this._inEditor) this._previewed();
    }
    this._startTick();
    this._bindMapClicks();
    this._syncTicketMap();
    if (this._poll || this._reloadActive) return;
    if (this._accessArrived || this._shouldReloadOnConnect()) this._reloadSafe();
  }

  /* ---- In the card editor (preview.js) ---- */

  /* A choice in the form made this card: it goes on from the one it
     replaces, or shows the sample. */
  _previewed() {
    const before = previewBefore(this);
    if (before) this._takeOver(before);
    this._startSample();
    this._render();
  }

  _takeOver(before) {
    const same = before._configDataKey === this._configDataKey;
    if (same) {
      this._config = withDataOf(this._config, before._config);
      this._sample = before._sample;
    } else if (!sameBoard(before._config, this._config)) return;
    this._borrowedKey = this._borrowedKey || before._borrowedKey;
    const { destName, stopId, destStopId, minutesAfter } = this._config;
    const until = Date.now() / 1000 + clampMinutesAfter(minutesAfter) * 60;
    this._rawRows = (before._rawRows || []).filter((r) => same || r.dep <= until);
    this._rows = this._rawRows.map((r) => BkkLib.asRow(r, destName, this._lang(), { stopId, destStopId: destStopId || '' }));
    this._rowsFilled = before._rowsFilled;
    this._boardState = before._boardState;
    this._boardAt = before._boardAt;
    this._gpsSilent = before._gpsSilent;
  }

  /* No pair to list yet: a sample one, so that every setting has something
     to change. */
  _startSample() {
    const cfg = this._config || {};
    if (this._sampling() || (cfg.stopId && cfg.destKey) || BkkLib.hasNamedStops(cfg)) return;
    this._sample = samplePair(this._departMode(), cfg.stopName);
    /* The origin picked is on it by its name, unless the sample ends there. */
    const named = cfg.stopName && BkkLib.norm(cfg.stopName) !== BkkLib.norm(this._sample.destName);
    this._config = Object.assign({}, cfg, this._sample, named ? { stopName: cfg.stopName } : {});
    this._loadSample();
    this._nameSampleCity(cfg.city);
  }

  _loadSample() {
    const cfg = this._config;
    this._rawRows = sampleRows(this._departMode(), clampMinutesAfter(cfg.minutesAfter), cfg.stopName);
    this._rows = this._rawRows.map((r) => BkkLib.asRow(r, cfg.destName, this._lang(), {}));
  }

  /* The sample's pair is the card's: not once another is picked on it. */
  _sampling() {
    const { stopId, destKey } = this._config || {};
    return !!this._sample && stopId === this._sample.stopId && destKey === this._sample.destKey;
  }

  /* The sample is one town's: the note over it says which one was picked. */
  async _nameSampleCity(city) {
    this._sampleCity = '';
    if (!city || this._departMode() !== 'helyi') return;
    try {
      const { ops } = await this._ctx.indexes().city();
      const op = (ops || []).find((o) => o.id === city);
      this._sampleCity = (op && op.name) || '';
      this._paintNote();
    } catch (_e) { /* the note goes without it */ }
  }

  _noteText() {
    return t(this._lang(), 'previewSample', this._sampleCity);
  }

  _paintNote() {
    const on = this._sampling();
    this.toggleAttribute('sample', on);
    this._elNote.hidden = !on;
    this._elNote.textContent = on ? this._noteText() : '';
  }

  _pageHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  _bindVisibility() {
    if (this._onVisibility || typeof document === 'undefined') return;
    this._onVisibility = () => this._visibilityChanged();
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  _unbindVisibility() {
    if (!this._onVisibility || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this._onVisibility);
    this._onVisibility = null;
  }

  /* A background tab must not poll the APIs or repaint countdowns nobody
     sees. Back in front: the timers again, and a fresh run only after an
     absence longer than the poll interval. A quick tab switch would
     otherwise refetch everything each time; the poll picks up instead. */
  _visibilityChanged() {
    if (this._pageHidden()) {
      if (!this._hiddenAt) this._hiddenAt = Date.now();
      if (this._poll) { clearInterval(this._poll); this._poll = null; }
      if (this._tick) { clearInterval(this._tick); this._tick = null; }
      return;
    }
    const away = this._hiddenAt ? Date.now() - this._hiddenAt : Infinity;
    this._hiddenAt = 0;
    if (!this.isConnected || !this._painted) return;
    this._startTick();
    this._tickPaint();
    this._syncTicketMap();
    if (this._poll || this._reloadActive || !this._shouldReloadOnConnect()) return;
    if (away < refreshSeconds((this._config || {}).refresh) * 1000 && this._resumePoll()) return;
    this._reloadSafe();
  }

  /* The poll repeats the reload's own run. A run slower than the interval
     (a stalled ELVIRA call) skips the next tick instead of racing it: two
     runs could paint out of order. The busy flag lives with the run, so a
     poll picked up again after a tab switch still waits for it. */
  _armPoll(pollRun) {
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
    this._pollRun = pollRun;
    const cfg = this._config || {};
    const every = refreshSeconds(cfg.refresh) * 1000;
    this._poll = setInterval(() => {
      this._runPoll(pollRun);
    }, every);
  }

  _runPoll(pollRun) {
    if (pollRun.busy) return;
    pollRun.busy = true;
    pollRun.run()
      .catch((err) => { if (!this._runs.stale(pollRun.gen)) this._showErr(err); })
      .finally(() => { pollRun.busy = false; });
  }

  /* The poll of the current reload again, if there is one to pick up. */
  _resumePoll() {
    const p = this._pollRun;
    if (!p || this._runs.stale(p.gen) || !this._shouldPoll()) return false;
    this._armPoll(p);
    return true;
  }

  _shouldPoll() {
    return true;
  }

  _shouldReloadOnConnect() {
    return true;
  }

  disconnectedCallback() {
    if (this._inEditor) previewGone(this);
    this._unbindVisibility();
    if (this._gateHeld) {
      this._gateHeld = false;
      BkkLib._gateCards = Math.max(0, BkkLib._gateCards - 1);
    }
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
    if (this._tick) { clearInterval(this._tick); this._tick = null; }
    /* The overlay hangs off <html>, outside the card: navigating away (or
       the back gesture) must not leave it over the next view. */
    this._closeVehicleMap();
    if (this._ticketMap) this._ticketMap.drop();
  }

  /* Keep the rows on screen and put the failure in a banner above them: a
     single failed refresh should not wipe a timetable that is still useful. */
  _showErr(err) {
    this._err = err || '';
    this._paint();
  }

  /* The error is kept as thrown and worded at paint, so a language change
     (hass arriving, the editor's switch) rewords the banner too. */
  _errMessage(lang) {
    return this._err ? errText(lang || this._lang(), this._err) : '';
  }

  /* Kept apart from the config: once the integration's futar service shows
     up (HA still starting, entry reloading), it wins over a borrowed key. */
  async _fillKey() {
    const key = await BkkLib.apiKeyFromDashboard(this._hass);
    if (!key || this._ownApiKey()) return;
    /* The same key found again (setConfig restarts the lookup) changes
       nothing: the reload setConfig started already has it. */
    if (key === this._borrowedKey) return;
    this._borrowedKey = key;
    if (this.isConnected) this._reloadSafe();
  }

  _header() {
    const cfg = this._config || {};
    const ready = cfg.stopId && cfg.destKey;
    if (cfg.name) return cfg.name;
    if (ready) return `${cfg.stopName || ''} \u2192 ${cfg.destName || ''}`;
    return t(this._lang(), 'cardTitle');
  }

  _rowTone(row) {
    return BkkLib.lineTone(BkkLib.mapRouteColor(row, {}), row.textcolor);
  }

  _isTicket() {
    return (this._config || {}).design === DESIGN_TICKET;
  }

  /* The data source the `operator` theme follows. */
  _themeMode() {
    return BkkLib.mode(this._config || {});
  }

  /* A theme only restyles: the vars go on the host so every rule in the
     shadow tree (and the editor preview) picks them up on the next paint. */
  /* Home Assistant's dark mode: a gray map turns dark with it, and the
     planner's quiet designs lighten a dark line (QUIET_CSS). */
  _syncDark() {
    const themes = (this._hass && this._hass.themes) || {};
    if (this._elCard) this._elCard.classList.toggle('tk-dark', themes.darkMode === true);
  }

  _applyTheme() {
    const cfg = this._config || {};
    const theme = resolveTheme(cfg.theme, this._themeMode(), cfg.city);
    const vars = themeVars(theme);
    if (vars !== (this._themeVars || '')) {
      THEME_VAR_KEYS.forEach((k) => this.style.removeProperty(k));
      vars.split(';').filter(Boolean).forEach((decl) => {
        const i = decl.indexOf(':');
        this.style.setProperty(decl.slice(0, i), decl.slice(i + 1));
      });
      this._themeVars = vars;
    }
    if (!this._elCard) return;
    this._elCard.classList.toggle('themed', !!theme);
    this._elCard.classList.toggle('tk', this._isTicket());
    this._elCard.classList.toggle('map-gray', cfg.mapColor === 'gray');
    this._syncDark();
  }

  _render() {
    if (!this._rows) this._rows = [];
    if (!this._tripCache) this._tripCache = {};
    const root = this.shadowRoot;
    if (!root) return;
    this._applyHeight();
    if (this._painted) { this._applyTheme(); this._paint(); return; }
    while (root.firstChild) root.removeChild(root.firstChild);
    const style = document.createElement('style');
    style.textContent = `
      :host { display: block; pointer-events: auto; }
      ha-card { overflow: visible; pointer-events: auto; }
      :host([fit-rows]) { position: relative; height: 100%; }
      :host([fit-rows]) ha-card { height: 100%; box-sizing: border-box; overflow: hidden auto; }
      .note { padding: 0 4px 8px; font-size: 12px; line-height: 1.4; color: var(--secondary-text-color); }
      :host([fit-rows][sample]) { display: flex; flex-direction: column; }
      :host([fit-rows][sample]) ha-card { flex: 1 1 0; min-height: 0; height: auto; }
      .wrap { padding: 10px 12px 11px; }
      .head { font-weight: 700; margin-bottom: 7px; overflow-wrap: break-word; }
      .head.with-badges { display: flex; align-items: center; gap: 8px; }
      .head .ttl { flex: 1; min-width: 0; }
      .head .hb { display: flex; gap: 4px; flex: none; }
      .head .hb .badge { min-width: 2em; padding: 1px 5px; font-size: 10px; }
      .head .hb .badge.more { background: none; color: var(--secondary-text-color);
        box-shadow: inset 0 0 0 1px var(--divider-color, rgba(127, 127, 127, 0.5)); }
      .err { font-size: 12px; color: var(--ht-late); margin-bottom: 6px; }
      .err:empty { margin: 0; }
      .msg { font-size: 12px; color: var(--secondary-text-color); }
      .body { pointer-events: auto; position: relative; container: ht-deps / inline-size; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; pointer-events: auto; }
      tbody tr, tr.row-clickable { cursor: pointer; }
      @media (hover: hover) {
        tr.row-clickable:hover td { background: color-mix(in srgb, var(--ht-fill) 8%, transparent); }
      }
      tr + tr td { border-top: 1px solid var(--divider-color); }
      td { padding: 6px 3px; vertical-align: middle; }
      td.icon { width: 20px; color: var(--secondary-text-color); }
      td.icon ha-icon, td.mapbtn ha-icon { --mdc-icon-size: 18px; display: block; pointer-events: none; }
      td.mapbtn { width: 28px; color: var(--secondary-text-color); }
      td.mapbtn .map-open {
        appearance: none; border: 0; background: transparent; color: inherit;
        padding: 2px; margin: 0; cursor: pointer; display: flex;
        align-items: center; justify-content: center; pointer-events: auto;
      }
      td.route { width: 1%; white-space: nowrap; }
      .badge { display: inline-block; min-width: 2.4em; padding: 2px 6px;
        border-radius: 6px; font-weight: 800; font-size: 12px; line-height: 1.35;
        text-align: center; }
      .badge.long { font-size: 10px; padding: 2px 5px; letter-spacing: -0.02em; }
      td.dest { max-width: 0; overflow: hidden; white-space: nowrap;
        text-overflow: ellipsis; }
      .num { margin-left: 5px; font-size: 11px; color: var(--secondary-text-color); }
      td.flags { width: 1%; white-space: nowrap; }
      td.when { width: 1%; white-space: nowrap; text-align: right;
        font-variant-numeric: tabular-nums; }
      .at { font-weight: 700; }
      .at.late { color: var(--ht-late); }
      .at.early { color: var(--ht-early); }
      .sched { margin-left: 5px; font-size: 11px; text-decoration: line-through;
        color: var(--secondary-text-color); }
      /* A trip the live feed cancelled: struck through in the quiet text
         colour, with a tag in place of the countdown. One that passes the card's stop by
         keeps its line and headsign; its time is struck through. */
      tr.canceled td.dest, tr.canceled .at, tr.skipped .at { text-decoration: line-through; }
      tr.canceled td.dest, tr.canceled td.when { color: var(--secondary-text-color); }
      tr.canceled .at.late, tr.canceled .at.early, tr.skipped .at.late, tr.skipped .at.early {
        color: inherit; }
      .rt-tag { display: inline-block; padding: 0 5px; border-radius: 2px; font-size: 11px;
        font-weight: 700; line-height: 1.45; white-space: nowrap;
        color: var(--ht-late);
        box-shadow: inset 0 0 0 1px var(--ht-late); }
      td.in { width: 1%; white-space: nowrap; text-align: right; font-weight: 700;
        font-variant-numeric: tabular-nums; }
      .travel { display: block; font-size: 11px; font-weight: 400;
        color: var(--secondary-text-color); }
      .pictos { display: inline-flex; gap: 4px; align-items: center; }
      .picto { position: relative; font-size: 11px; line-height: 1.2; cursor: help; }
      .picto.booking { color: var(--ht-late); font-weight: 800; font-size: 13px; }
      .picto.alert { color: var(--ht-warn); display: inline-flex;
        align-items: center; justify-content: center; box-sizing: border-box; width: 24px; height: 24px;
        border-radius: 50%; background: rgba(var(--rgb-warning-color, 255, 166, 0), 0.18); }
      .picto.alert svg { width: 15px; height: 15px; fill: currentColor; }
      button.picto.alert { appearance: none; border: 0; padding: 0; margin: 0; font-family: inherit;
        cursor: pointer; }
      @media (hover: hover) {
        button.picto.alert:hover { background: rgba(var(--rgb-warning-color, 255, 166, 0), 0.32); }
      }
      /* How late, in words under the time; from LATE_MARK_MIN on the whole
         row is marked at its edge too. The mark hangs on the first cell: on
         the row itself a table would take it for one more cell. */
      .delay { display: block; width: fit-content; margin: 2px 0 0 auto; padding: 0 7px;
        border-radius: 999px; font-size: 11px; font-weight: 700; line-height: 1.5;
        color: var(--ht-late);
        background: color-mix(in srgb, var(--error-color, #e66) 10%, transparent); }
      tr.very-late .delay { color: #fff; background: var(--ht-alarm); }
      tr.very-late td.icon { position: relative; }
      tr.very-late td.icon::before { content: ''; position: absolute; left: -7px; top: 5px; bottom: 5px;
        width: 3px; border-radius: 2px; background: var(--ht-alarm); }
      /* Service changes: one quiet line, Home Assistant's warning colour on
         the icon only; a tap opens the list with the descriptions. */
      .alerts { margin: 0 0 6px; border-radius: 8px; font-size: 13px; line-height: 1.35;
        background: rgba(var(--rgb-warning-color, 255, 166, 0), 0.08); }
      .alerts summary, .alerts .alert-one { display: flex; align-items: center; gap: 10px;
        padding: 6px 10px; list-style: none; }
      .alerts summary { cursor: pointer; border-radius: 8px; }
      .alerts summary::-webkit-details-marker { display: none; }
      .alerts summary:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: -2px; }
      .alerts svg { width: 18px; height: 18px; flex: none; fill: currentColor; }
      /* The icon in a round tinted chip, as HA's tile cards show theirs. */
      .alerts .alert-icon { flex: none; width: 28px; height: 28px; border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        color: var(--ht-warn);
        background: rgba(var(--rgb-warning-color, 255, 166, 0), 0.2); }
      .alerts .alert-head { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
        white-space: nowrap; }
      /* One alert with nothing to open: its whole header shows, wrapped. */
      .alerts .alert-one .alert-head { white-space: normal; overflow: visible; }
      .alerts .alert-count { flex: none; padding: 0 7px; border-radius: 9px; font-size: 11px;
        font-weight: 600; line-height: 18px; color: var(--secondary-text-color);
        background: var(--secondary-background-color, rgba(127, 127, 127, 0.15)); }
      .alerts .alert-chevron { color: var(--secondary-text-color); }
      @media (prefers-reduced-motion: no-preference) {
        .alerts .alert-chevron { transition: transform 0.15s; }
      }
      .alerts[open] .alert-chevron { transform: rotate(180deg); }
      .alerts .alert-all { display: none; flex: 1; font-weight: 500; }
      .alerts[open] .alert-head, .alerts[open] .alert-count { display: none; }
      .alerts[open] .alert-all { display: block; }
      .alerts ul { list-style: none; margin: 0; padding: 0 10px 8px 48px; }
      .alerts li + li { margin-top: 8px; }
      .alerts li .alert-title { font-weight: 500; }
      .alerts li .alert-desc { color: var(--secondary-text-color); font-size: 12px; margin-top: 2px; }
      .alerts a { color: var(--ht-ac); }
      .alerts .alert-lines { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin-top: 4px;
        color: var(--secondary-text-color); font-size: 12px; }
      .alerts .alert-map { appearance: none; display: inline-flex; align-items: center; gap: 4px;
        margin-top: 6px; padding: 4px 12px 4px 8px; border: 0; border-radius: 999px; cursor: pointer;
        font: inherit; font-size: 12px; font-weight: 600; color: var(--primary-text-color);
        background: color-mix(in srgb, var(--ht-ac) 14%, transparent); }
      @media (hover: hover) {
        .alerts .alert-map:hover { background: color-mix(in srgb, var(--ht-ac) 24%, transparent); }
      }
      .alerts .alert-map:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: 1px; }
      .alerts .alert-map svg { width: 16px; height: 16px; color: var(--ht-ac); }
      .picto.pass {
        padding: 0 3px; border-radius: 2px; background: #2e7d32; color: #fff;
        font-size: 10px; font-weight: 800; letter-spacing: 0.02em; line-height: 1.45;
      }
      .plat {
        display: inline-block; margin-right: 4px; padding: 0 5px; border-radius: 2px;
        background: #2E5EA8; color: #fff; font-size: 11px; font-weight: 700;
        line-height: 1.45; white-space: nowrap;
      }
      .plat.stand {
        background: none; color: var(--secondary-text-color); font-weight: 600;
        box-shadow: inset 0 0 0 1px var(--divider-color, rgba(127, 127, 127, 0.5));
      }
      /* An alert's tooltip is its whole text, so it wraps. A bubble that is
         only invisible would still widen the page: it is not there at all
         until it is asked for. */
      .picto::after {
        content: attr(data-tip); position: absolute; left: 50%; top: calc(100% + 7px);
        transform: translateX(-50%); background: var(--primary-text-color, #222);
        color: var(--primary-background-color, #fff); padding: 4px 7px; border-radius: 6px;
        font-size: 11px; font-weight: 500; letter-spacing: normal; line-height: 1.35;
        white-space: normal; overflow-wrap: anywhere; box-sizing: border-box;
        width: max-content; max-width: 280px; pointer-events: none;
        display: none; z-index: 30; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
      }
      .picto::before {
        content: ''; position: absolute; left: 50%; top: calc(100% + 2px);
        transform: translateX(-50%); border: 5px solid transparent;
        border-bottom-color: var(--primary-text-color, #222); pointer-events: none;
        display: none; z-index: 30;
      }
      /* On every pointer: a tap's hover is how a finger opens one. */
      .picto:hover::after, .picto:hover::before,
      .picto:focus-visible::after, .picto:focus-visible::before { display: block; }
      /* A card of a fixed height is a scroll box: a bubble in it would be cut
         at its edge, or make it scroll. There the one bubble lies over the
         card, where _placeTip puts it. */
      :host([fit-rows]) .picto::after, :host([fit-rows]) .picto::before { display: none; }
      .tip { display: none; }
      :host([fit-rows]) .tip:not([hidden]) {
        display: block; position: absolute; z-index: 30; pointer-events: none;
        background: var(--primary-text-color, #222); color: var(--primary-background-color, #fff);
        padding: 4px 7px; border-radius: 6px; font-size: 11px; font-weight: 500; line-height: 1.35;
        overflow-wrap: anywhere; box-sizing: border-box; width: max-content; max-width: min(280px, 100% - 24px);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
      }
      .tip::before {
        content: ''; position: absolute; left: var(--at); bottom: 100%; transform: translateX(-50%);
        border: 5px solid transparent; border-bottom-color: var(--primary-text-color, #222);
      }
      /* On a phone the fixed columns (badge, pictograms, map pin, time,
         countdown) left the headsign a letter or two. Below ${NARROW_ROWS_PX}px each
         row becomes two lines on a shared grid: badge over vehicle icon, the
         headsign across the middle with pictograms and the map pin under it,
         and the time columns still aligned from row to row. */
      @container ht-deps (max-width: ${NARROW_ROWS_PX}px) {
        table { display: block; }
        tbody {
          display: grid; column-gap: 8px;
          grid-template-columns: auto minmax(0, 1fr) auto auto auto;
        }
        /* Without subgrid each row keeps the same tracks, just unaligned. */
        tr {
          display: grid; grid-column: 1 / -1;
          grid-template-columns: auto minmax(0, 1fr) auto auto auto;
          grid-template-columns: subgrid;
          grid-template-rows: auto auto; row-gap: 2px; align-items: center;
          padding: 6px 0;
        }
        tr + tr { border-top: 1px solid var(--divider-color); }
        tr + tr td { border-top: 0; }
        @media (hover: hover) {
          tr.row-clickable:hover td { background: none; }
          tr.row-clickable:hover { background: color-mix(in srgb, var(--ht-fill) 8%, transparent); }
        }
        td { padding: 0; }
        td.icon, td.route, td.flags, td.mapbtn, td.when, td.in { width: auto; }
        td.route { grid-area: 1 / 1; justify-self: center; }
        td.icon { grid-area: 2 / 1; justify-self: center; }
        tr.very-late { position: relative; }
        tr.very-late td.icon { position: static; }
        td.dest {
          grid-area: 1 / 2 / 2 / 4; min-width: 0; max-width: none;
          white-space: normal; overflow-wrap: break-word; line-height: 1.3;
          display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
        }
        .num { white-space: nowrap; }
        td.flags { grid-area: 2 / 2; min-width: 0; white-space: normal; }
        .pictos { flex-wrap: wrap; }
        /* Centred on its icon a bubble would leave the card: it keeps the
           icon's height, but is placed across the board. */
        .picto { position: static; display: flex; }
        .picto::after {
          left: 0; right: 0; top: auto; transform: none;
          width: fit-content; max-width: min(320px, 100%); margin: 21px auto 0;
        }
        .picto::before { left: auto; top: auto; transform: none; margin: 16px 0 0 1px; }
        td.mapbtn { grid-area: 2 / 3; }
        td.when { grid-area: 1 / 4 / 3 / 5; align-self: start; }
        td.in { grid-area: 1 / 5 / 3 / 6; align-self: start; }
        .sched { display: block; margin-left: 0; }
      }
      /* Half a section on a phone: badge, time and countdown on the first
         line (the countdown wraps rather than leaving the card), the headsign
         across the second, the icon, the pictograms and the map pin under it. */
      @container ht-deps (max-width: ${TINY_ROWS_PX}px) {
        tbody { display: block; }
        tr { display: flex; flex-wrap: wrap; gap: 3px 8px; }
        td.route { order: 1; }
        td.when { order: 2; align-self: center; text-align: left; }
        .delay { margin-left: 0; }
        td.in { order: 3; align-self: center; margin-left: auto; }
        td.dest { order: 4; flex: 0 0 100%; }
        td.icon { order: 5; }
        td.flags { order: 6; flex: 1 1 0; }
        td.mapbtn { order: 7; }
      }
    ` + THEME_CSS + leafletPaneCss('.tk-map') + GRAY_MAP_CSS + this._vehicleCss() + this._stopPinCss() + TICKET_CSS;
    const card = document.createElement('ha-card');
    this._elCard = card;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    this._elHead = document.createElement('div');
    this._elHead.className = 'head';
    this._elErr = document.createElement('div');
    this._elErr.className = 'err';
    /* Always there, empty without an error: a screen reader reads out what
       is written into it. */
    this._elErr.setAttribute('role', 'status');
    this._elBody = document.createElement('div');
    this._elBody.className = 'body';
    this._bodyHtml = null;
    wrap.appendChild(this._elHead);
    wrap.appendChild(this._elErr);
    this._elMap = document.createElement('div');
    this._elMap.className = 'tk-map';
    this._elMap.hidden = true;
    this._ticketMap = new TicketMap(this, this._elMap);
    wrap.appendChild(this._elMap);
    wrap.appendChild(this._elBody);
    card.appendChild(wrap);
    this._elTip = document.createElement('div');
    this._elTip.className = 'tip';
    this._elTip.hidden = true;
    this._elTip.setAttribute('aria-hidden', 'true');
    ['mouseover', 'mouseout', 'focusin', 'focusout'].forEach((type) => {
      this._elBody.addEventListener(type, () => this._placeTip());
    });
    card.addEventListener('scroll', () => this._placeTip(), { passive: true });
    this._elNote = document.createElement('div');
    this._elNote.className = 'note';
    this._elNote.hidden = true;
    root.appendChild(style);
    root.appendChild(this._elNote);
    root.appendChild(card);
    root.appendChild(this._elTip);
    this._painted = true;
    this._applyTheme();
    this._bindMapClicks();
    this._paint();
    this._startTick();
  }

  /* The countdown is derived from the epoch seconds, so it stays honest
     between refreshes without hitting the API again. */
  _startTick() {
    if (this._tick) clearInterval(this._tick);
    this._tick = null;
    if (this._pageHidden() || !this.isConnected) return;
    this._tick = setInterval(() => this._tickPaint(), 15000);
  }

  /* The rows the card shows at nowSec: not yet gone, and with walkMinutes
     set, those the walk to the stop still catches: the board has more rows
     then (maxDepartureRows), so they are cut to its usual length here. */
  _reachableRows(nowSec) {
    const { walkMinutes: walk, minutesAfter } = this._config || {};
    const rows = (this._rows || []).filter((r) => departureReachable(r.depTs, nowSec, walk));
    return BkkLib.nameRows(walk ? rows.slice(0, maxDepartureRows(minutesAfter)) : rows);
  }

  /* Asks ELVIRA for the trains it has not named yet, one round at a time
     (train-names.js says which are due); done() when one got a name. What
     was asked meanwhile, for a stop pair changed since, has its turn after. */
  _askNames(trains, done) {
    if (!this.isConnected || !trains.length) return;
    if (this._naming) { this._namingNext = { trains, done }; return; }
    this._naming = true;
    BkkLib.askTrainNames(this._ctx.indexes(), this._ctx.hass(), trains, { apiKey: this._apiKey() })
      .catch(() => false /* the trains keep their kind and number */)
      .then((named) => {
        const next = this._namingNext;
        this._naming = false;
        this._namingNext = null;
        if (named && this.isConnected) done();
        if (next) this._askNames(next.trains, next.done);
      });
  }

  /* A MÁV board and the planner's ask ELVIRA themselves (board.js). */
  _askBoardNames() {
    if (this._departMode() !== 'bkk') return;
    const cfg = this._config || {};
    this._askNames(BkkLib.rowTrains(this._shownRows, { id: cfg.stopId || '', name: cfg.stopName || '' },
      { id: cfg.destStopId || '', name: cfg.destName || '' }), () => this._paint());
  }

  /* Between refreshes only the countdowns change. Rewriting the whole table
     every 15 s dropped hover, keyboard focus and open tooltips, so update the
     text in place and repaint only when a departure falls off the list. */
  _tickPaint() {
    this._paintMapFloat();
    this._askBoardNames();
    const shown = this._shownRows || [];
    if (!shown.length || !this._elBody) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const due = this._reachableRows(nowSec);
    if (due.length !== shown.length || due.some((r, i) => r !== shown[i])) {
      this._paint();
      return;
    }
    this._syncTicketMap();
    this._paintCountdowns();
  }

  _paintCountdowns() {
    const lang = this._lang();
    this._elBody.querySelectorAll('[data-row-index]').forEach((tr) => {
      const row = (this._shownRows || [])[Number(tr.getAttribute('data-row-index'))];
      const cell = tr.querySelector('.cd');
      if (!row || !cell) return;
      const unit = tr.querySelector('.cdu');
      const count = unit ? splitCount(this._countdown(row.depTs, lang)) : { n: this._countdown(row.depTs, lang) };
      if (cell.textContent !== count.n) cell.textContent = count.n;
      if (!unit) return;
      if (unit.textContent !== count.unit) unit.textContent = count.unit;
      cell.classList.toggle('word', !count.unit);
    });
  }

  /* The focused control of the board (a row's map pin or pictogram, the
     alerts' line or a link in it), as what finds it again in a new table. */
  _bodyFocus(rows) {
    const el = this.shadowRoot.activeElement;
    if (!el || !this._elBody.contains(el)) return null;
    const tr = el.closest('[data-row-index]');
    return {
      ref: tr ? this._mapRefOf((rows || [])[Number(tr.getAttribute('data-row-index'))]) : null,
      tag: el.localName, cls: el.className, tip: el.getAttribute('data-tip'), href: el.getAttribute('href'),
      alert: el.getAttribute('data-alert'),
    };
  }

  /* Only the same control of the same departure gets the focus back: with
     that gone, another row's button must not wait under the Enter key. */
  _refocusBody(was) {
    let within = this._elBody.querySelector('.alerts');
    if (was.ref) {
      const rows = this._shownRows || [];
      const idx = rows.indexOf(this._findMapRow(was.ref, rows));
      within = this._elBody.querySelector(`[data-row-index="${idx}"]`);
    }
    const like = within ? [...within.querySelectorAll(was.tag)].filter((el) => el.className === was.cls) : [];
    const el = like.find((e) => e.getAttribute('data-tip') === was.tip && e.getAttribute('href') === was.href
      && e.getAttribute('data-alert') === was.alert)
      || (like.length === 1 ? like[0] : null);
    if (el) el.focus({ preventScroll: true });
  }

  _paint() {
    if (!this._painted || !this._elBody) return;
    const lang = this._lang();
    const cfg = this._config || {};
    this._paintNote();
    this._paintHead();
    const errMsg = this._errMessage(lang);
    if (this._elErr.textContent !== errMsg) this._elErr.textContent = errMsg;
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = this._reachableRows(nowSec);
    /* data-row-index points into this list, not into _rows: departed rows
       are filtered out, so the two indexes differ once a bus has left. */
    const before = this._shownRows;
    this._shownRows = rows;
    this._askBoardNames();
    let html;
    if (rows.length && this._isTicket()) {
      html = this._ticketHtml(rows, lang);
    } else if (rows.length) {
      html = `${this._alertsHtml(rows, lang)}<table><tbody>${
        rows.map((r, i) => this._rowHtml(r, lang, i)).join('')
      }</tbody></table>`;
    } else {
      const msg = this._emptyBodyMessage(lang, cfg);
      html = msg ? `<div class="msg">${BkkLib.esc(msg)}</div>` : '';
      if (html && this._isTicket()) html = `<div class="tk-top">${html}</div>`;
    }
    /* A poll sends several snapshots of the same rows: the same table is
       not written again, which would drop hover and keyboard focus. The
       countdowns move on between two polls: they are left out of the
       comparison and written in place. */
    const key = html.replace(/<span class="cd(?: word)?">[^<]*/g, '<span class="cd">')
      .replace(/(<small class="cdu">)[^<]*/g, '$1');
    this._syncTicketMap();
    if (key === this._bodyHtml) { this._paintCountdowns(); return; }
    this._bodyHtml = key;
    const focused = this._bodyFocus(before);
    this._elBody.innerHTML = html;
    if (focused) this._refocusBody(focused);
    this._placeTip();
  }

  /* The departure the ticket opens with: the next one that runs, -1 for none. */
  _ticketIndex(rows) {
    return rows.findIndex((r) => !r.canceled && !r.skipped);
  }

  /* The ride the ticket's map shows; null for a board without one. */
  _ticketMapRow() {
    const rows = this._shownRows || [];
    return rows[this._ticketIndex(rows)] || null;
  }

  /* Whether the rows' GPS fixes are of now: not after a failed poll, nor once
     a poll or two are missing (the planner's board does not poll). */
  _gpsIsLive() {
    return !this._gpsSilent
      && Date.now() - (this._boardAt || 0) < 2 * refreshSeconds((this._config || {}).refresh) * 1000;
  }

  _syncTicketMap() {
    const map = this._ticketMap;
    if (!map) return;
    const row = this._isTicket() ? this._ticketMapRow() : null;
    if (!row) { map.drop(); return; }
    /* Nobody looks: loaded when the card is back on the page. */
    if (this.isConnected && !this._pageHidden()) map.show(row);
  }

  /* The bubble of a card of a fixed height (fit-rows): under the pictogram
     that has the pointer or the keyboard focus, as wide as the board at most
     (12px: .wrap's padding). It goes with its pictogram, also when that is
     scrolled out of the card. */
  _placeTip() {
    const tip = this._elTip;
    tip.hidden = true;
    if (!this.hasAttribute('fit-rows')) return;
    const el = this._elBody.querySelector('.picto:hover') || this._elBody.querySelector('.picto:focus-visible');
    if (!el) return;
    const at = el.getBoundingClientRect();
    const box = this.getBoundingClientRect();
    if (at.bottom <= box.top || at.top >= box.bottom) return;
    tip.textContent = el.getAttribute('data-tip');
    tip.hidden = false;
    const mid = at.left + at.width / 2 - box.left;
    const left = Math.max(12, Math.min(mid - tip.offsetWidth / 2, box.width - 12 - tip.offsetWidth));
    tip.style.left = `${left}px`;
    tip.style.top = `${at.bottom + 7 - box.top}px`;
    tip.style.setProperty('--at', `${mid - left}px`);
  }

  /* With `headerBadges` the title shares its line with the lines on the
     board, as badges in their own colours: up to four, then "+N". */
  _paintHead() {
    const head = this._elHead;
    const title = this._header();
    const cfg = this._config || {};
    const nowSec = Math.floor(Date.now() / 1000);
    const seen = new Map();
    if (cfg.headerBadges) {
      this._reachableRows(nowSec).forEach((r) => {
        const key = String(r.label || '');
        if (key && !seen.has(key)) seen.set(key, r);
      });
    }
    head.classList.toggle('with-badges', seen.size > 0);
    if (!seen.size) {
      head.textContent = title;
      return;
    }
    const esc = BkkLib.esc;
    const lines = Array.from(seen.values());
    const shown = lines.slice(0, HEAD_BADGES_MAX).map((r) =>
      `<span class="badge" style="${esc(this._badgeStyle(r))}">${esc(r.label)}</span>`).join('');
    const more = lines.length > HEAD_BADGES_MAX ? `<span class="badge more">+${lines.length - HEAD_BADGES_MAX}</span>` : '';
    head.innerHTML = `<span class="ttl">${esc(title)}</span><span class="hb">${shown}${more}</span>`;
  }

  _emptyBodyMessage(lang, cfg) {
    if (BkkLib.hasNamedStops(cfg)) {
      if (this._loading) return t(lang, 'cardLoading');
      if (this._missingStop) return t(lang, 'cardStopNotFound', this._missingStop);
      if (this._err) return '';
    }
    if (!cfg.stopId || !cfg.destKey) return t(lang, 'cardPickStops');
    if (this._loading) return t(lang, 'cardLoading');
    if (this._err) return '';
    const nowSec = Math.floor(Date.now() / 1000);
    if (cfg.walkMinutes && (this._rows || []).some((r) => departureStillDue(r.depTs, nowSec))) {
      return t(lang, 'cardNoneReachable', cfg.walkMinutes);
    }
    return t(lang, 'cardNoDepartures');
  }

  /* A train's number beside its badge, unless the badge says it. */
  _trainNum(train, lang) {
    const num = String(train.trainNumber || '');
    if (!num || String(train.label || '').split(/\s+/).includes(num)) return '';
    const esc = BkkLib.esc;
    return `<span class="num" title="${esc(t(lang, 'tipTrain', num))}">${esc(num)}</span>`;
  }

  _badgeStyle(row) {
    const hex = (v, fallback) => {
      const s = String(v || '').replace('#', '');
      return /^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(s) ? '#' + s : fallback;
    };
    /* No line colour: the card's accent fill and its label colour. */
    const bg = hex(row.color, '');
    if (!bg) return 'background:var(--ht-fill, var(--primary-color));color:var(--ht-fill-ink, #fff)';
    const fg = BkkLib.lineInk(bg, row.textcolor);
    /* A badge the source leaves white has an edge. */
    const edge = BkkLib.lineTone(bg, row.textcolor) === bg ? '' : ';box-shadow:inset 0 0 0 1px var(--divider-color, #c3c8ce)';
    return `background:${bg};color:${fg}${edge}`;
  }

  /* The disruptions of the rows shown (alerts.js), above the rows, but
     for those about one trip alone (a train's delay reason: its row's
     icon tells it). One line: an icon, the first header and how many
     more; a tap opens every one with its description and link. */
  _alertsHtml(rows, lang) {
    const esc = BkkLib.esc;
    const all = BkkLib.rowsAlerts(rows).filter((a) => !a.trip);
    if (!all.length) return '';
    const label = esc(t(lang, 'alertsLabel'));
    const icon = '<span class="alert-icon"><svg viewBox="0 0 24 24" aria-hidden="true">'
      + `<path d="${ALERT_ICON}"/></svg></span>`;
    const first = BkkLib.alertText(all[0], lang);
    const firstDesc = BkkLib.alertText(all[0], lang, 'desc');
    /* Something to open: more alerts, a link, or a description the list
       shows (one that only repeats the header is left out there). */
    const hasMore = all.length > 1 || (firstDesc && firstDesc !== first) || all[0].url || all[0].map;
    if (!hasMore) {
      return `<div class="alerts" role="note" aria-label="${label}"><div class="alert-one">${icon}`
        + `<span class="alert-head">${esc(first)}</span></div></div>`;
    }
    const items = all.map((a) => {
      const head = BkkLib.alertText(a, lang);
      const desc = BkkLib.alertText(a, lang, 'desc');
      const more = desc && desc !== head ? `<div class="alert-desc">${esc(desc)}</div>` : '';
      const link = a.url
        ? ` <a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(t(lang, 'alertsLink'))}</a>`
        : '';
      return `<li><div class="alert-title">${esc(head)}${link}</div>${more}${this._alertPlace(a, lang)}</li>`;
    });
    const count = all.length > 1
      ? `<span class="alert-count" title="${esc(t(lang, 'alertsMore', all.length - 1))}">+${all.length - 1}</span>`
      : '';
    const chevron = `<svg class="alert-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="${CHEVRON_ICON}"/></svg>`;
    return `<details class="alerts" aria-label="${label}"${this._alertsOpen ? ' open' : ''}>`
      + `<summary>${icon}<span class="alert-head">${esc(first)}</span>`
      + `<span class="alert-all">${label} (${all.length})</span>${count}${chevron}</summary>`
      + `<ul>${items.join('')}</ul></details>`;
  }

  /* The lines an alert hits, each with what BKK says of it, and the button
     of its map; '' for an alert that names no place (alerts.js `map`). */
  _alertPlace(alert, lang) {
    if (!alert.map) return '';
    const esc = BkkLib.esc;
    const lines = this._alertLines(alert.map.routes, lang);
    return `${lines ? `<div class="alert-lines">${lines}</div>` : ''}`
      + `<button type="button" class="alert-map" data-alert="${esc(alert.id)}" title="${esc(t(lang, 'alertMapTip'))}">`
      + `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${MAP_ICON}"/></svg>${esc(t(lang, 'alertMapOpen'))}</button>`;
  }

  /* Line badges with the alert's words after the lines they are said of:
     "33A 10 nem közlekedik". */
  _alertLines(routes, lang) {
    const esc = BkkLib.esc;
    const groups = new Map();
    (routes || []).forEach((r) => {
      if (!r.label) return;
      const note = BkkLib.alertText({ header: r.note }, lang);
      groups.set(note, (groups.get(note) || '')
        + `<span class="badge" style="${esc(this._badgeStyle({ color: r.color, textcolor: r.text }))}">${esc(r.label)}</span>`);
    });
    return Array.from(groups).map(([note, badges]) => badges + (note ? `<span>${esc(note)}</span>` : '')).join('');
  }

  /* An alert pictogram: the same icon as the banner's, its headers as the
     tooltip. A button of the map of the first alert that has one. */
  _alertPicto(tip, mapped) {
    const esc = BkkLib.esc;
    const icon = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ALERT_ICON}"/></svg>`;
    return mapped
      ? `<button type="button" class="picto alert" data-alert="${esc(mapped.id)}" aria-label="${esc(tip)}" data-tip="${esc(tip)}">${icon}</button>`
      : `<span class="picto alert" tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}">${icon}</span>`;
  }

  _picto(glyph, tip, cls, path) {
    const extra = cls ? ` ${cls}` : '';
    return `<span class="picto${extra}" tabindex="0" role="img" aria-label="${BkkLib.esc(tip)}"`
      + ` data-tip="${BkkLib.esc(tip)}">${path
        ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>` : BkkLib.esc(glyph)}</span>`;
  }

  _countdown(ts, lang) {
    if (!ts) return '';
    const mins = Math.round((ts * 1000 - Date.now()) / 60000);
    return mins <= 0 ? t(lang, 'now') : t(lang, 'minutes', mins);
  }

  /* What a row says, as the pieces of markup the table and the ticket lay
     out each in its own way. */
  _rowParts(r, lang) {
    const esc = BkkLib.esc;
    const ticket = this._isTicket();
    const delayMin = shownDelayMin(r);
    let atClass = 'at';
    let sched = '';
    let atTip = '';
    if (delayMin >= 1) {
      atClass += ' late';
      atTip = t(lang, 'tipDelay', delayMin);
      if (r.attime && r.attime !== r.predicted_attime) sched = r.attime;
    } else if (delayMin <= -1) {
      atClass += ' early';
      atTip = t(lang, 'tipEarly', Math.abs(delayMin));
      if (r.attime && r.attime !== r.predicted_attime) sched = r.attime;
    } else if (r.attime) {
      atTip = t(lang, 'tipScheduled', r.attime);
    }
    /* The live feed's cancellation or skipped stop (realtime.js): the time
       shown is the timetable's, struck through, and no delay is claimed. */
    const canceled = !!r.canceled;
    const skipped = !canceled && !!r.skipped;
    if (canceled || skipped) {
      atClass = 'at';
      sched = '';
      atTip = t(lang, canceled ? 'tipCanceled' : 'tipSkipped');
    }
    const pictos = [];
    if (r.wheelchair) pictos.push(this._picto('\u267f', t(lang, 'tipWheelchair'), '', ticket && WHEELCHAIR_ICON));
    if (r.bikesAllowed) pictos.push(this._picto('\ud83d\udeb2', t(lang, 'tipBike'), '', ticket && BIKE_ICON));
    if (Array.isArray(r.alerts) && r.alerts.length) {
      /* Each alert's header, description and link: a trip's own alerts are
         not in the banner, so the row's tooltip is where they are read. */
      pictos.push(this._alertPicto(r.alerts.map((a) => {
        const head = BkkLib.alertText(a, lang);
        const desc = BkkLib.alertText(a, lang, 'desc');
        return [head, desc && desc !== head ? desc : '', a.url || ''].filter(Boolean).join(' \u2013 ');
      }).join(' \u00b7 '), r.alerts.find((a) => a.map)));
    }
    if (r.booking) {
      const tip = r.reservationFreeSection
        ? `${t(lang, 'tipBooking')} \u00b7 ${t(lang, 'tipBookingFreeSection')}`
        : t(lang, 'tipBooking');
      pictos.push(this._picto('H', tip, 'booking'));
      /* Seat-reservation trains mostly still take the national pass; say so
         where ELVIRA lists it, since that is what pass holders look for. */
      if (r.nationalPass) pictos.push(this._picto('OB', t(lang, 'tipNationalPass'), 'pass'));
    }
    /* Only a train has a track. FUTÁR gives tram, bus and metro poles a
       stand code (B1, I1) as well: that one is shown plain, as a stop. */
    const rail = BkkLib.isTrainRow(r);
    const plat = r.platform
      ? `<span class="plat${rail ? (ticket ? ' track' : '') : ' stand'}" title="${
        esc(t(lang, rail ? 'tipPlatform' : 'tipStand', r.platform))}">${
        esc(ticket && rail ? t(lang, 'ticketTrack', r.platform) : r.platform)}</span>`
      : '';
    const travel = r.travelMin
      ? `<span class="travel" title="${esc(t(lang, 'tipTravel', r.travelMin))}">${
        esc(t(lang, 'minutes', r.travelMin))}</span>`
      : '';
    const num = this._trainNum(r, lang);
    const tip = esc(t(lang, 'mapOpenTip'));
    const time = canceled || skipped ? (r.attime || r.predicted_attime || '') : (r.predicted_attime || r.attime || '');
    /* Which departure's map, for those who meet the button without its row. */
    const mapName = esc(t(lang, 'mapOpenRow', [r.label, r.headsign, time].filter(Boolean).join(', ')));
    const rowClass = 'row-clickable' + (canceled ? ' canceled'
      : (skipped ? ' skipped' : (delayMin >= LATE_MARK_MIN ? ' very-late' : '')));
    const rtTag = canceled || skipped
      ? `<span class="rt-tag" title="${esc(atTip)}">${esc(t(lang, canceled ? 'rowCanceled' : 'rowSkipped'))}</span>`
      : '';
    const late = delayMin >= 1 && !canceled && !skipped
      ? `<span class="delay" title="${esc(atTip)}">+${esc(t(lang, 'minutes', delayMin))}</span>` : '';
    return {
      atClass, atTip, sched, plat, travel, num, tip, rowClass, rtTag, late, time,
      pictos: pictos.length ? `<span class="pictos">${pictos.join('')}</span>` : '',
      badge: `<span class="badge${String(r.label || '').length > 4 ? ' long' : ''}" style="${esc(this._badgeStyle(r))}">${
        esc(r.label || '?')}</span>`,
      mapBtn: `<button type="button" class="map-open" aria-label="${mapName}" title="${tip}"><ha-icon icon="mdi:map-marker-outline"></ha-icon></button>`,
    };
  }

  _rowHtml(r, lang, idx) {
    const esc = BkkLib.esc;
    const p = this._rowParts(r, lang);
    return `<tr class="${p.rowClass}" data-row-index="${idx}" title="${p.tip}">
      <td class="icon"><ha-icon icon="${esc(r.icon || 'mdi:bus')}"></ha-icon></td>
      <td class="route">${p.badge}</td>
      <td class="dest" title="${esc(r.headsign || '')}">${esc(r.headsign || '')}${p.num}</td>
      <td class="flags">${p.plat}${p.pictos}</td>
      <td class="mapbtn">${p.mapBtn}</td>
      <td class="when"><span class="${p.atClass}" title="${esc(p.atTip)}">${esc(p.time)}</span>${
      p.sched ? `<span class="sched">${esc(p.sched)}</span>` : ''}${p.late}</td>
      <td class="in">${p.rtTag || `<span class="cd">${esc(this._countdown(r.depTs, lang))}</span>${p.travel}`}</td>
    </tr>`;
  }

  /* `design: ticket`: the next departure large, the change notices under
     it, and the rest of the board below the perforation. */
  _ticketHtml(rows, lang) {
    const first = this._ticketIndex(rows);
    const rest = rows.map((r, i) => (i === first ? '' : this._ticketRowHtml(r, lang, i))).join('');
    /* None runs: the list alone, without a large one or its map. */
    if (first < 0) return `<div class="tk-top">${this._alertsHtml(rows, lang)}<div class="tk-list" role="list">${rest}</div></div>`;
    return `<div class="tk-top">${this._ticketHeroHtml(rows[first], lang, first)}${this._alertsHtml(rows, lang)}</div>`
      + (rest ? `<div class="tk-rest"><div class="tk-list" role="list">${rest}</div></div>` : '');
  }

  _ticketCount(r, p, lang) {
    if (p.rtTag) return p.rtTag;
    const count = splitCount(this._countdown(r.depTs, lang));
    return `<span class="cd${count.unit ? '' : ' word'}">${BkkLib.esc(count.n)}</span><small class="cdu">${BkkLib.esc(count.unit)}</small>`;
  }

  _ticketHeroHtml(r, lang, idx) {
    const esc = BkkLib.esc;
    const p = this._rowParts(r, lang);
    const rides = Number(r.travelMin) > 0 && Number(r.depTs) > 0 && !p.rtTag;
    const rail = rides
      ? `<span class="tk-rail"></span><span class="tk-arr">${esc(BkkLib.hm(Number(r.depTs) + Number(r.travelMin) * 60))}</span>` : '';
    const note = `<span>${p.sched ? `<span class="sched">${esc(p.sched)}</span>` : ''}${p.late}</span>`;
    const ride = rides ? `<span title="${esc(t(lang, 'tipTravel', r.travelMin))}">${esc(t(lang, 'ticketRide', r.travelMin))}</span>` : '';
    return `<div class="tk-hero ${p.rowClass}" data-row-index="${idx}" title="${p.tip}">`
      + `<div class="tk-ride"><div class="tk-l1">${p.badge}<span class="tk-name">${esc(r.headsign || '')}${p.num}</span>${p.plat}${p.pictos}</div>`
      + `<div class="tk-l2" style="--c:${esc(this._rowTone(r))}"><span class="${p.atClass}" title="${esc(p.atTip)}">${esc(p.time)}</span>`
      + `<ha-icon icon="${esc(r.icon || 'mdi:bus')}"></ha-icon>${rail}</div>`
      + `${p.sched || p.late || ride ? `<div class="tk-l3">${note}${ride}</div>` : ''}</div>`
      + `<div class="tk-count">${this._ticketCount(r, p, lang)}</div>${p.mapBtn}</div>`;
  }

  _ticketRowHtml(r, lang, idx) {
    const esc = BkkLib.esc;
    const p = this._rowParts(r, lang);
    return `<div role="listitem" class="tk-row ${p.rowClass}" data-row-index="${idx}" title="${p.tip}">${p.badge}`
      + `<span class="tk-dest"><span class="tk-name">${esc(r.headsign || '')}${p.num}</span>${p.plat}${p.pictos}</span>`
      + `<span class="tk-when">${p.sched ? `<span class="sched">${esc(p.sched)}</span> ` : ''}`
      + `<span class="${p.atClass}" title="${esc(p.atTip)}">${esc(p.time)}</span></span>`
      + `<span class="tk-in">${this._ticketCount(r, p, lang)}</span>${p.mapBtn}</div>`;
  }

  _bindMapClicks() {
    if (this._mapClicksBound) return;
    if (!this._elBody) return;
    this._mapClicksBound = true;
    /* Capture on the host sees every click in the shadow tree first. */
    this.addEventListener('click', (ev) => this._onRowClick(ev), true);
  }

  _rowFromClick(ev) {
    const path = (typeof ev.composedPath === 'function') ? ev.composedPath() : [];
    let tr = null;
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (n && n.nodeType === 1 && n.getAttribute && n.getAttribute('data-row-index') != null
        && (n.tagName === 'TR' || (n.classList && n.classList.contains('row-clickable')))) {
        tr = n;
        break;
      }
    }
    if (!tr) {
      const start = ev.target;
      if (start && start.closest) tr = start.closest('[data-row-index]');
    }
    if (!tr) return null;
    const idx = Number(tr.getAttribute('data-row-index'));
    return (this._shownRows || [])[idx] || null;
  }

  _onRowClick(ev) {
    const path = (typeof ev.composedPath === 'function') ? ev.composedPath() : [];
    const summary = path.find((n) => n && n.tagName === 'SUMMARY');
    if (summary && summary.parentNode && summary.parentNode.classList.contains('alerts')) {
      /* The banner opens or closes; the next repaint keeps it so. */
      this._alertsOpen = !summary.parentNode.open;
      return;
    }
    const mapped = path.find((n) => n && n.getAttribute && n.getAttribute('data-alert') != null);
    if (mapped) {
      ev.preventDefault();
      ev.stopPropagation();
      const alert = BkkLib.rowsAlerts(this._shownRows).find((a) => a.id === mapped.getAttribute('data-alert'));
      if (alert) this._openAlertMap(alert, this._rowFromClick(ev));
      return;
    }
    const row = this._rowFromClick(ev);
    if (!row) return;
    ev.preventDefault();
    ev.stopPropagation();
    this._openVehicleMap(row);
  }

  _mapTypeLabel(kind, lang) {
    const k = String(kind || '').toLowerCase();
    if (k === 'tram') return t(lang, 'mapTypeTram');
    if (k === 'trolleybus' || k === 'trolley') return t(lang, 'mapTypeTrolley');
    if (k === 'subway' || k === 'metro') return t(lang, 'mapTypeSubway');
    if (k === 'rail' || k === 'train') return t(lang, 'mapTypeRail');
    if (k === 'coach') return t(lang, 'mapTypeCoach');
    if (k === 'bus') return t(lang, 'mapTypeBus');
    if (k === 'ferry') return t(lang, 'mapTypeFerry');
    if (k === 'funicular') return t(lang, 'mapTypeFunicular');
    if (k === 'aerial') return t(lang, 'mapTypeAerial');
    return t(lang, 'mapTypeVehicle');
  }

  _mapGlyph(kind) {
    const k = String(kind || '').toLowerCase();
    if (k === 'tram') return '\ud83d\ude8a';
    if (k === 'trolleybus' || k === 'trolley') return '\ud83d\ude8e';
    if (k === 'subway' || k === 'metro') return '\ud83d\ude87';
    if (k === 'rail' || k === 'train') return '\ud83d\ude86';
    if (k === 'bus' || k === 'coach') return '\ud83d\ude8c';
    if (k === 'ferry') return '\u26f4';
    if (k === 'funicular') return '\ud83d\ude9e';
    if (k === 'aerial') return '\ud83d\udea1';
    return '\ud83d\udccd';
  }

  _ensureLeaflet() {
    const isLeaflet = (L) => !!(L && typeof L.map === 'function' && typeof L.tileLayer === 'function' && typeof L.divIcon === 'function');
    /* The stylesheet goes into the page even when a Leaflet is already
       there: Home Assistant's own map sets window.L but keeps its CSS in
       its shadow root, and the overlay map lives in the page. Without the
       zoom rules (transform-origin 0 0) a wheel zoom jumps around. */
    const cssId = 'hungarian-transport-leaflet-css';
    if (typeof document !== 'undefined' && !document.getElementById(cssId)) {
      const link = document.createElement('link');
      link.id = cssId;
      link.rel = 'stylesheet';
      link.href = new URL('leaflet/leaflet.css', ASSET_BASE).href;
      document.head.appendChild(link);
    }
    if (typeof window !== 'undefined' && isLeaflet(window.L)) return Promise.resolve(window.L);
    if (leafletPromise) return leafletPromise;
    leafletPromise = new Promise((resolve, reject) => {
      if (typeof window !== 'undefined' && isLeaflet(window.L)) {
        resolve(window.L);
        return;
      }
      const existing = typeof document !== 'undefined'
        ? document.getElementById('hungarian-transport-leaflet-js') : null;
      if (existing) {
        existing.addEventListener('load', () => {
          if (isLeaflet(window.L)) resolve(window.L);
          else reject(new Error('leaflet'));
        });
        existing.addEventListener('error', reject);
        return;
      }
      const script = document.createElement('script');
      script.id = 'hungarian-transport-leaflet-js';
      script.src = new URL('leaflet/leaflet.js', ASSET_BASE).href;
      script.onload = () => {
        if (isLeaflet(window.L)) resolve(window.L);
        else reject(new Error('leaflet'));
      };
      script.onerror = reject;
      document.head.appendChild(script);
    });
    /* A failed load (offline for a moment) is tried again on the next open,
       not remembered until the page reloads. */
    leafletPromise.catch(() => {
      leafletPromise = null;
      const el = typeof document !== 'undefined' ? document.getElementById('hungarian-transport-leaflet-js') : null;
      if (el && !isLeaflet(window.L)) el.remove();
    });
    return leafletPromise;
  }

  /* Every close (and so every new open) makes the open before it stale. An
     open still awaiting Leaflet or a route checks after each await, so a
     superseded open never adds a second overlay that nothing can close. */
  _closeVehicleMap() {
    this._mapOpens.bump();
    const hadOverlay = !!this._mapOverlay;
    if (this._onMapKey && typeof document !== 'undefined') {
      document.removeEventListener('keydown', this._onMapKey);
      this._onMapKey = null;
    }
    [this._mapBoardMarker, this._mapAlightMarker].forEach((marker) => {
      if (!marker || !this._map) return;
      try { this._map.removeLayer(marker); } catch (_e) { /* ignore */ }
    });
    this._mapBoardMarker = null;
    this._mapAlightMarker = null;
    (this._mapRouteLayers || []).forEach((layer) => {
      if (!this._map || !layer) return;
      try { this._map.removeLayer(layer); } catch (_e) { /* ignore */ }
    });
    this._mapRouteLayers = [];
    if (this._map) {
      try { this._map.remove(); } catch (_e) { /* ignore */ }
      this._map = null;
      this._mapMarker = null;
    }
    if (this._mapOverlay && this._mapOverlay.parentNode) {
      this._mapOverlay.parentNode.removeChild(this._mapOverlay);
    }
    this._mapOverlay = null;
    this._openMapKey = null;
    this._openingMap = '';
    this._mapRef = null;
    this._mapState = null;
    this._mapL = null;
    this._mapEstimate = null;
    this._mapGeo = null;
    this._mapRow = null;
    this._mapStops = null;
    const back = this._mapReturnFocus;
    this._mapReturnFocus = null;
    if (hadOverlay) this._restoreFocus(back);
  }

  _mapStale(seq) {
    return this._mapOpens.stale(seq) || !this.isConnected;
  }

  _mapKey(row) {
    return `${row.label || ''}|${row.headsign || ''}|${row.vehicleId || row.tripId || ''}`;
  }

  /* What the open map shows, fixed when it opens. _mapKey is not: the
     vehicle id arrives with GPS, and an ELVIRA row takes the FUTÁR trip id,
     so a poll would no longer find the row. */
  _mapRefOf(row) {
    return {
      tripId: String((row && row.tripId) || ''),
      label: String((row && row.label) || ''),
      headsign: String((row && row.headsign) || ''),
      sched: Number((row && (row.schedTs || row.depTs)) || 0),
    };
  }

  _findMapRow(ref, rows) {
    if (!ref || !rows) return null;
    const byTrip = ref.tripId && rows.find((r) => String(r.tripId || '') === ref.tripId);
    if (byTrip) return byTrip;
    if (!ref.sched) return null;
    /* The same departure merged with another source keeps its time, and
       its line or its headsign. */
    return rows.find((r) => Number(r.schedTs || r.depTs || 0) === ref.sched
      && (String(r.label || '') === ref.label || String(r.headsign || '') === ref.headsign)) || null;
  }

  /* The focused element in this card's own tree (a row's map button, for a
     keyboard user), to come back to when the overlay closes. */
  _focusTarget() {
    const el = this.shadowRoot && this.shadowRoot.activeElement;
    return el ? { el, ref: null } : null;
  }

  /* Back where the overlay was opened from. A poll repaints the table, so
     the row's map button may be a new element by then: find that one. */
  _restoreFocus(back) {
    if (!back || !back.el) return;
    let el = back.el;
    if (!el.isConnected && (back.alert || back.ref) && this._elBody) {
      const rows = this._shownRows || [];
      const idx = back.ref ? rows.indexOf(this._findMapRow(back.ref, rows)) : -1;
      const tr = idx >= 0 ? this._elBody.querySelector(`[data-row-index="${idx}"]`) : null;
      const same = (root) => (back.alert ? [...root.querySelectorAll('[data-alert]')] : [])
        .find((b) => b.getAttribute('data-alert') === back.alert && b.className === back.el.className);
      /* Its own row first: departures share a change. The change is over
         and its button gone: the row's map button. The row is gone:
         another button of the change. */
      el = tr ? same(tr) || tr.querySelector('.map-open') : same(this._elBody);
    }
    if (!el || !el.isConnected || typeof el.focus !== 'function') return;
    try { el.focus(); } catch (_e) { /* ignore */ }
  }

  /* The side of the pin its name goes on: towards the middle of the map, or
     the names of a ride from east to west leave it on both sides. Of two
     stops next to each other (a transfer between platforms) the western
     one's goes left and the eastern one's right, so both show. */
  _pinSides(pins, points) {
    const all = pins.map((p) => p.pt).concat(points || []);
    if (pins.length < 2) return pins;
    const lats = all.map((pt) => pt[0]);
    const lons = all.map((pt) => pt[1]);
    const [south, north] = [Math.min(...lats), Math.max(...lats)];
    const [west, east] = [Math.min(...lons), Math.max(...lons)];
    const squeeze = Math.cos((south + north) / 2 * Math.PI / 180);
    const near = 0.15 * Math.max((east - west) * squeeze, north - south);
    pins.forEach((p) => { p.left = p.pt[1] > (west + east) / 2; });
    pins.forEach((p, i) => {
      const next = pins[i + 1];
      if (!next || p.kind === 'start' || next.kind === 'end' || p.left !== next.left) return;
      if (Math.hypot((p.pt[1] - next.pt[1]) * squeeze, p.pt[0] - next.pt[0]) >= near) return;
      p.left = p.pt[1] <= next.pt[1];
      next.left = !p.left;
    });
    return pins;
  }

  /* Stops in the style of a metro map: boarding is a dot in the line's colour,
     alighting a ring, a transfer a neutral ring; the journey's start is a
     blue dot and its end a target. */
  _stopPinIcon(L, pin, lang, withLabel) {
    const esc = BkkLib.esc;
    const word = {
      board: 'mapBoardStop', alight: 'mapAlightStop', transfer: 'mapTransferStop',
      start: 'mapStartPoint', end: 'mapEndPoint',
    }[pin.kind] || 'mapBoardStop';
    const tip = t(lang, word) + (pin.name ? ': ' + pin.name : '');
    const line = BkkLib.normMapHex(pin.color) || '#1a1a1a';
    const ink = BkkLib.lineInk(line, pin.text);
    const badge = pin.label && pin.kind !== 'alight'
      ? `<b class="ht-stop-line">${esc(pin.label)}</b>` : '';
    const label = withLabel && pin.name
      ? `<span class="ht-stop-lbl${pin.left ? ' ht-lbl-left' : ''}">${badge}<span class="ht-stop-name">${esc(pin.name)}</span></span>` : '';
    return L.divIcon({
      className: 'ht-stop-pin-wrap',
      html: `<div class="ht-stop-pin ht-stop-${esc(pin.kind)}" style="--line:${esc(line)};--ink:${esc(ink)}"`
        + ` title="${esc(tip)}"><span class="ht-stop-mark"></span>${label}</div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
  }

  /* The card's own map overlay lives outside the shadow root, an inline
     map inside it: both include these rules. */
  _stopPinCss() {
    return `
        .ht-stop-pin{position:relative;width:20px;height:20px;display:flex;align-items:center;justify-content:center}
        .ht-stop-mark{width:16px;height:16px;box-sizing:border-box;border-radius:50%;background:var(--line,#1a1a1a);border:3px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.25),0 1px 4px rgba(0,0,0,.4)}
        .ht-stop-alight .ht-stop-mark{background:#fff;border:4px solid var(--line,#1a1a1a)}
        .ht-stop-transfer .ht-stop-mark{width:18px;height:18px;background:#fff;border:4px solid #1a1a1a}
        .ht-stop-start .ht-stop-mark{width:14px;height:14px;background:#1a73e8;border:3px solid #fff;box-shadow:0 0 0 4px rgba(26,115,232,.25),0 1px 4px rgba(0,0,0,.4)}
        .ht-stop-end .ht-stop-mark{width:18px;height:18px;background:#1a1a1a;border:3px solid #fff;box-shadow:0 0 0 2px #1a1a1a,0 1px 5px rgba(0,0,0,.45)}
        .ht-stop-lbl{position:absolute;left:19px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:5px;box-sizing:border-box;width:max-content;max-width:220px;white-space:normal;padding:3px 9px 3px 4px;border-radius:11px;background:#fff;color:#1f1f1f;font:600 12px/1.2 system-ui,sans-serif;box-shadow:0 1px 4px rgba(0,0,0,.3);pointer-events:none}
        .ht-stop-lbl:not(:has(.ht-stop-line)){padding-left:9px}
        .ht-stop-lbl.ht-lbl-left{left:auto;right:19px}
        .ht-stop-name{min-width:0;overflow-wrap:break-word}
        .ht-stop-line{flex:none;min-width:14px;padding:1px 6px;border-radius:999px;background:var(--line,#1a1a1a);color:var(--ink,#fff);font:800 11px/1.25 system-ui,sans-serif;text-align:center}
    `;
  }

  /* The vehicle: a larger disc with its type icon (bus, tram, …), so it is
     not mistaken for the boarding stop's dot in the same colour. */
  _dotIcon(row, live, lang, colorHex) {
    const esc = BkkLib.esc;
    const color = BkkLib.normMapHex(colorHex || (row && row.color)) || '#2E5EA8';
    const ink = BkkLib.lineInk(color, row && row.textcolor);
    const pulse = live ? 'ht-veh-dot-live' : 'ht-veh-dot-est';
    const tip = live ? t(lang, 'mapLiveDot') : t(lang, 'mapEstDot');
    const icon = String((row && row.icon) || 'mdi:bus');
    return `<div class="ht-veh-dot ${pulse}" style="--bg:${esc(color)};--ink:${esc(ink)}" title="${esc(tip)}">`
      + `<span class="ht-veh-dot-core"><ha-icon icon="${esc(icon)}"></ha-icon></span></div>`;
  }

  /* Its look, in the map window and on the ticket's own map. */
  _vehicleCss() {
    return `
        .ht-veh-dot{width:32px;height:32px;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 1px 3px rgba(0,0,0,.45))}
        .ht-veh-dot-core{width:26px;height:26px;border-radius:50%;background:var(--bg,#2E5EA8);color:var(--ink,#fff);border:2.5px solid #fff;box-sizing:border-box;display:flex;align-items:center;justify-content:center}
        .ht-veh-dot-core ha-icon{--mdc-icon-size:15px;display:flex}
        .ht-veh-dot-live .ht-veh-dot-core{box-shadow:0 0 0 4px color-mix(in srgb, var(--bg,#2E5EA8) 35%, transparent)}
        .ht-veh-dot-est .ht-veh-dot-core{border-style:dashed;opacity:.95}
    `;
  }

  /* The card's colour for a window over the page. A theme's may be
     translucent, so it is laid over the opaque page colour. */
  _windowBg() {
    const card = 'var(--card-background-color,#fff)';
    return `linear-gradient(${card},${card}),var(--primary-background-color,#fff)`;
  }

  _mapChromeCss() {
    /* Leaflet CSS (shipped next to the card) can still fail to apply. Without pane
       positioning the SVG route is laid out below the tiles and clipped. */
    /* The panel leaves the map 420 px where the screen has them; on a lower one
       the map gives way, never the header or the footer. */
    return `${inkVars('.ht-map-overlay')}
        .ht-map-overlay{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
        .ht-map-panel{width:min(720px,100%);height:clamp(516px,70vh,560px);max-height:100%;background:${this._windowBg()};border-radius:28px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.35);color:var(--primary-text-color,#222)}
        .ht-map-head{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid var(--divider-color,rgba(0,0,0,.08));font:600 14px/1.3 system-ui,sans-serif}
        .ht-map-head .meta{flex:1;min-width:0}
        .ht-map-head .sub{font-weight:400;font-size:12px;opacity:.75;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .ht-map-close{border:0;background:transparent;font-size:22px;line-height:1;cursor:pointer;padding:4px 8px;opacity:.7;color:inherit}
        .ht-map-canvas{flex:1;min-height:0;position:relative}
        .ht-map-foot{padding:8px 12px;font:12px/1.35 system-ui,sans-serif;opacity:.85;border-top:1px solid var(--divider-color,rgba(0,0,0,.08))}
        .ht-alert-sign{flex:none;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--ht-warn);background:rgba(var(--rgb-warning-color,255,166,0),.18)}
        .ht-alert-sign svg{width:20px;height:20px;fill:currentColor}
        .ht-alert-lines{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;max-height:88px;overflow:auto;overscroll-behavior:contain;box-sizing:border-box;padding:8px 14px;font:13px/1.4 system-ui,sans-serif}
        .ht-alert-lines:empty{display:none}
        .ht-alert-lines .badge{min-width:2.4em;padding:2px 6px;border-radius:6px;font-weight:800;font-size:12px;text-align:center;box-sizing:border-box}
        .ht-alert-view{flex:1;min-height:0;position:relative;display:flex}
        .ht-alert-key{position:absolute;left:10px;bottom:10px;z-index:1000;max-width:calc(100% - 60px);box-sizing:border-box;display:flex;flex-direction:column;gap:5px;padding:6px 12px 6px 7px;border-radius:16px;background:#fff;color:#1a1a1a;box-shadow:0 1px 5px rgba(0,0,0,.35);font:600 12px/1.35 system-ui,sans-serif;pointer-events:none}
        .ht-alert-key[hidden]{display:none}
        .ht-alert-key>span{display:flex;align-items:center;gap:7px}
        .ht-alert-key>span:not(:has(.ht-alert-stop)){padding-left:5px}
        .ht-map-foot.ht-alert-foot{display:flex;align-items:center;gap:10px 18px;padding:14px 18px;opacity:1;font:14px/1.5 system-ui,sans-serif}
        .ht-alert-desc{flex:1;min-width:0;max-height:6em;overflow:auto;overscroll-behavior:contain}
        .ht-alert-desc:focus-visible,.ht-alert-lines:focus-visible{outline:2px solid var(--ht-ac);outline-offset:-2px}
        .ht-alert-more{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:7px;margin-left:auto;padding:8px 16px;border-radius:999px;font-weight:600;font-size:13px;text-decoration:none;color:var(--primary-text-color,#222);background:color-mix(in srgb,var(--ht-ac) 14%,transparent)}
        @media (hover:hover){.ht-alert-more:hover{background:color-mix(in srgb,var(--ht-ac) 24%,transparent)}}
        .ht-alert-more svg{width:15px;height:15px;fill:var(--ht-ac)}
        @media (max-width:520px){.ht-map-foot.ht-alert-foot{flex-wrap:wrap}.ht-alert-foot .ht-alert-desc{flex:0 0 100%}.ht-alert-foot .ht-alert-more{flex:1}}
        .ht-alert-bare{height:auto}
        .ht-alert-sign+.meta .sub{white-space:normal}
        .ht-alert-stop{flex:none;width:20px;height:20px;box-sizing:border-box;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:#ffd100;color:#1a1a1a;border:2px solid #1a1a1a;font:800 13px/1 system-ui,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.4)}
        .ht-alert-closed{color:#b3121b;border-color:#b3121b;font-size:18px}
        .ht-alert-many .ht-stop-pin .ht-alert-stop{width:15px;height:15px;border-width:1.5px;font-size:11px}
        .ht-alert-many .ht-stop-pin .ht-alert-closed{font-size:14px}
${this._vehicleCss()}
${this._stopPinCss()}
        .ht-map-canvas .leaflet-container{width:100%;height:100%;overflow:hidden}
        .ht-map-canvas .leaflet-pane,.ht-map-canvas .leaflet-tile,.ht-map-canvas .leaflet-marker-icon,.ht-map-canvas .leaflet-marker-shadow,.ht-map-canvas .leaflet-tile-container,.ht-map-canvas .leaflet-zoom-box,.ht-map-canvas .leaflet-image-layer,.ht-map-canvas .leaflet-layer{position:absolute;left:0;top:0}
        .ht-map-canvas .leaflet-pane>svg,.ht-map-canvas .leaflet-pane>canvas{position:absolute}
        .ht-map-canvas .leaflet-container svg{max-width:none!important;max-height:none!important}
        .ht-map-canvas .leaflet-tile-pane{z-index:200}
        .ht-map-canvas .leaflet-overlay-pane{z-index:400}
        .ht-map-canvas .leaflet-marker-pane{z-index:600}
        .ht-map-canvas .leaflet-container{touch-action:none}
        .ht-map-canvas .leaflet-tile{visibility:hidden}
        .ht-map-canvas .leaflet-tile-loaded{visibility:inherit}
        .ht-map-canvas .leaflet-zoom-animated{transform-origin:0 0}
        .ht-map-canvas .leaflet-zoom-anim .leaflet-zoom-animated{will-change:transform;transition:transform .25s cubic-bezier(0,0,.25,1)}
        .ht-map-canvas .leaflet-zoom-anim .leaflet-tile,.ht-map-canvas .leaflet-pan-anim .leaflet-tile{transition:none}
        .ht-map-canvas .leaflet-zoom-anim .leaflet-zoom-hide{visibility:hidden}
    `;
  }

  /* True once the rider has zoomed, dragged or keyed the map: the delayed
     refits (route loaded, layout settled) must not snap the view back. A
     plain click (a stop pin, the close area) is no view change: a pointer
     counts only once it moves a few px, or as the second finger of a pinch. */
  _mapUserTouched(el) {
    let touched = false;
    const down = new Map();
    const mark = () => { touched = true; };
    const on = (type, fn) => {
      try { el.addEventListener(type, fn, { passive: true, capture: true }); } catch (_e) { /* ignore */ }
    };
    ['wheel', 'keydown', 'dblclick'].forEach((type) => on(type, mark));
    on('pointerdown', (ev) => {
      down.set(ev.pointerId, [ev.clientX, ev.clientY]);
      if (down.size > 1) mark();
    });
    on('pointermove', (ev) => {
      const at = down.get(ev.pointerId);
      if (at && Math.hypot(ev.clientX - at[0], ev.clientY - at[1]) > 4) mark();
    });
    const up = (ev) => { down.delete(ev.pointerId); };
    on('pointerup', up);
    on('pointercancel', up);
    return () => touched;
  }

  _mapFootText(row, hasShape, hasGps, estimated, lang, hasBoard, hasAlight, toBoardM) {
    const bits = [];
    if (hasShape) bits.push(t(lang, 'mapFullRoute'));
    if (hasBoard) bits.push('\u25cf ' + t(lang, 'mapBoardStop'));
    if (hasAlight) bits.push('\u25cb ' + t(lang, 'mapAlightStop'));
    if (hasGps) bits.push(t(lang, 'mapLivePos'));
    else if (estimated === 'waiting') bits.push(t(lang, 'mapWaiting'));
    else if (estimated) bits.push(t(lang, 'mapEstPos'));
    else if (hasShape) bits.push(t(lang, 'mapNoGps'));
    if (Number.isFinite(toBoardM) && toBoardM >= MAP_AT_STOP_M) {
      bits.push(t(lang, 'mapToBoard', this._mapDistanceText(toBoardM, lang)));
    }
    if (row.stopDistancePercent != null && row.stopDistancePercent !== '') {
      bits.push(t(lang, 'mapUntilStop', row.stopDistancePercent));
    }
    const status = VEHICLE_STATUS[String(row.vehicleStatus || '').toUpperCase()];
    if (status) bits.push(t(lang, status));
    if (row.licensePlate) bits.push(String(row.licensePlate));
    if (row.predicted_attime && row.attime && row.predicted_attime !== row.attime) {
      bits.push(t(lang, 'mapExpectedVs', [row.predicted_attime, row.attime]));
    } else if (row.predicted_attime || row.attime) {
      bits.push(t(lang, 'mapExpected', row.predicted_attime || row.attime));
    }
    return bits.join(' \u00b7 ') || t(lang, 'mapFootFallback');
  }

  /* The keys of an open window (a map or a notice), which covers the page:
     Escape closes it, and Tab goes round inside it instead of on to the
     controls behind. */
  _bindWindowKeys(overlay) {
    this._onMapKey = (ev) => {
      if (ev.key === 'Escape') { this._closeVehicleMap(); return; }
      if (ev.key !== 'Tab') return;
      const stops = [...overlay.querySelectorAll('button, a[href], [tabindex]')].filter((el) => el.tabIndex >= 0);
      const at = stops.findIndex((el) => el.matches(':focus'));
      const leaves = at < 0 || at === (ev.shiftKey ? 0 : stops.length - 1);
      if (!leaves || !stops.length) return;
      ev.preventDefault();
      stops[ev.shiftKey ? stops.length - 1 : 0].focus();
    };
    document.addEventListener('keydown', this._onMapKey);
  }

  _showMapNotice(message) {
    const back = this._mapReturnFocus || this._focusTarget();
    this._closeVehicleMap();
    this._mapReturnFocus = back;
    const overlay = document.createElement('div');
    overlay.className = 'ht-map-overlay';
    overlay.innerHTML = `
      <style>${inkVars('.ht-map-overlay')}
        .ht-map-overlay{position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px}
        .ht-map-notice{background:${this._windowBg()};padding:16px 18px;border-radius:10px;max-width:360px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.3);color:var(--primary-text-color,#222)}
        .ht-map-notice button{margin-top:12px;border:0;background:var(--ht-fill);color:var(--ht-fill-ink);font:inherit;padding:8px 12px;border-radius:6px;cursor:pointer}
      </style>
      <div class="ht-map-notice" role="dialog" aria-modal="true" aria-label="${BkkLib.esc(message)}">${BkkLib.esc(message)}<br><button type="button">${BkkLib.esc(t(this._lang(), 'mapOk'))}</button></div>
    `;
    document.body.appendChild(overlay);
    this._mapOverlay = overlay;
    const close = () => this._closeVehicleMap();
    const ok = overlay.querySelector('button');
    ok.addEventListener('click', close);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) close(); });
    this._bindWindowKeys(overlay);
    try { ok.focus(); } catch (_e) { /* ignore */ }
  }

  /* The ride map's geometry (lib/ride-map.js) from this card's stop pair,
     context and sensor vehicle; the card only draws it. */
  async _loadRowMapShape(row) {
    if (this._sampling()) return sampleRide(this._departMode(), (this._config || {}).stopName);
    return BkkLib.rideMap({
      row,
      cfg: this._config || {},
      hasFutar: this._hasFutar(),
      vehicle: this._hassVehicleFor(row),
      ctx: this._ctx,
    });
  }

  async _openVehicleMap(row) {
    const lang = this._lang();
    const cfg = this._config || {};
    const key = this._mapKey(row);
    if (this._openingMap === key) return;
    if (this._mapOverlay && this._openMapKey === key) return;
    const back = this._mapReturnFocus || this._focusTarget();
    this._closeVehicleMap();
    if (back && !back.ref) back.ref = this._mapRefOf(row);
    this._mapReturnFocus = back;
    this._openingMap = key;
    const seq = this._mapOpens.token();
    const gps0 = BkkLib.mapGpsLatLon(row.lat, row.lon);
    let lat = gps0 ? gps0[0] : NaN;
    let lon = gps0 ? gps0[1] : NaN;
    let hasGps = !!gps0;
    let shape = BkkLib.validMapShape(row.shape);
    let hasShape = shape.length >= 2;
    let positionEstimated = false;
    const tripId = row.tripId || '';
    if (!hasGps && !tripId && !hasShape) {
      this._showMapNotice(t(lang, 'mapNoData'));
      return;
    }
    let L;
    try {
      L = await this._ensureLeaflet();
    } catch (_e) {
      if (!this._mapStale(seq)) this._showMapNotice(t(lang, 'mapLeafletFail'));
      return;
    }
    if (this._mapStale(seq)) return;
    /* Leaflet throwing while it draws (a map closed under it, a tile or
       marker it cannot place) is the failed-map notice, not an unhandled
       rejection with the open still marked as running. */
    try {
      const overlay = document.createElement('div');
      overlay.className = 'ht-map-overlay';
      const sub = this._mapTypeLabel(row.vehicle || row.type, lang)
        + (row.model ? ' \u00b7 ' + row.model : '');
      const title = `${row.label || ''} \u2192 ${row.headsign || ''}`;
      const ticket = this._isTicket();
      const close = `<button type="button" class="ht-map-close" aria-label="${BkkLib.esc(t(lang, 'mapClose'))}">\u00d7</button>`;
      const foot0 = `<div class="ht-map-foot">${BkkLib.esc(t(lang, 'mapLoadingRoute'))}</div>`;
      overlay.innerHTML = `
        <style>${this._mapChromeCss()}${ticket ? TICKET_MAP_CSS : ''}</style>
        <div class="ht-map-panel${ticket ? ' ht-map-tk' : ''}" role="dialog" aria-modal="true" aria-label="${BkkLib.esc(title)}">
          ${ticket ? '' : `<div class="ht-map-head">
            <div class="meta">
              <div>${BkkLib.esc(this._mapGlyph(row.vehicle || row.type))} ${BkkLib.esc(title)}</div>
              <div class="sub">${BkkLib.esc(sub)}</div>
            </div>${close}
          </div>`}
          <div class="ht-map-canvas"></div>
          ${ticket ? `${close}<div class="ht-map-float"><div class="ht-float-body"></div>${foot0}</div>` : foot0}
        </div>
      `;
      (document.documentElement || document.body).appendChild(overlay);
      this._mapOverlay = overlay;
      this._openMapKey = key;
      this._mapRef = this._mapRefOf(row);
      this._mapRow = row;
      this._mapL = L;
      /* What the footer says, filled in as the open learns it; a poll's GPS
         update rewords it from the same state. */
      const st = {
        ready: false, hasShape: false, approx: false, hasGps, estimated: false,
        hasBoard: false, hasAlight: false, hasPosition: hasGps,
      };
      this._mapState = st;
      this._bindWindowKeys(overlay);
      const closeBtn = overlay.querySelector('.ht-map-close');
      closeBtn.addEventListener('click', () => this._closeVehicleMap());
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) this._closeVehicleMap();
      });
      try { closeBtn.focus(); } catch (_e) { /* ignore */ }
      const canvas = overlay.querySelector('.ht-map-canvas');
      const foot = overlay.querySelector('.ht-map-foot');
      this._paintMapFloat();
      const startLat = hasGps ? lat : 47.5;
      const startLon = hasGps ? lon : 19.05;
      let map;
      try {
        map = createMap(L, canvas, { scrollWheelZoom: true, preferCanvas: false, renderer: overlayRouteRenderer(L) }, lang)
          .setView([startLat, startLon], hasGps ? 12 : 8);
        addMapTiles(L, map, this._hass);
      } catch (_e) {
        this._showMapNotice(t(lang, 'mapLeafletFail'));
        return;
      }
      this._map = map;
      this._mapRouteLayers = [];
      const touched = this._mapUserTouched(canvas);
      const resizeMap = () => {
        if (this._map !== map) return;
        try { map.invalidateSize(); } catch (_e) { /* ignore */ }
      };
      requestAnimationFrame(() => { resizeMap(); requestAnimationFrame(resizeMap); });
      const drawMarker = () => {
        if (!this._map || this._map !== map) return;
        const here = BkkLib.mapGpsLatLon(lat, lon);
        if (!here) return;
        if (this._mapMarker) {
          try { this._map.removeLayer(this._mapMarker); } catch (_e) { /* ignore */ }
        }
        const icon = L.divIcon({
          className: '',
          html: this._dotIcon(row, hasGps && !positionEstimated, lang),
          iconSize: [32, 32],
          iconAnchor: [16, 16],
        });
        this._mapMarker = L.marker(here, vehicleMarker(icon)).addTo(map);
      };
      if (hasGps) {
        drawMarker();
        if (!ticket) foot.textContent = this._mapFootText(row, false, true, false, lang);
      }
      let board = BkkLib.mapGpsLatLon(cfg.stopLat, cfg.stopLon)
        || BkkLib.knownStopCoords({ id: cfg.stopId, name: cfg.stopName });
      let alight = null;
      let via;
      let approx = false;
      /* The trip's own stops where it stops elsewhere than the card's
         (a coach at the Volán stop beside a city stop). */
      let boardName = '';
      let alightName = '';
      try {
        const got = await this._loadRowMapShape(row);
        shape = BkkLib.validMapShape(got.shape);
        hasShape = shape.length >= 2;
        approx = hasShape && !!got.approx;
        if (got.board) board = got.board;
        alight = got.alight || null;
        via = got.via;
        boardName = String(got.boardName || '');
        alightName = String(got.alightName || '');
      } catch (_e) { /* timetable row still shows the live dot */ }
      /* No vehicle reports a position (MÁV trains outside BKK's feed, Volán
         and city rows): the timetable says where it should be, drawn as a
         dashed marker (mapEstPos). */
      let timed = [];
      if (!hasGps) {
        try {
          timed = await this._rowTimedStops(row);
        } catch (_e) { timed = []; }
      }
      /* No stop list (a MÁV train known from Transitous and ELVIRA only, or a
         list that failed to load): the row's own departure and travel time
         still place it between the boarding and alighting stops. */
      if (timed.length < 2 && !hasGps) timed = this._rideTimes(row, board, alight);
      /* Same spot as the boarding stop (a loop line, a bad lookup): one pin. */
      if (alight && board && BkkLib.haversineMeters(board, alight) < 30) alight = null;
      if (this._mapStale(seq) || !this._map || this._map !== map || !this._mapOverlay) return;
      /* A poll may have placed or moved the vehicle while the route loaded. */
      if (st.hasGps && this._mapMarker && typeof this._mapMarker.getLatLng === 'function') {
        const at = this._mapMarker.getLatLng();
        const got = at && BkkLib.mapGpsLatLon(at.lat, at.lng);
        if (got) {
          lat = got[0];
          lon = got[1];
          hasGps = true;
        }
      }
      if (!BkkLib.mapGpsLatLon(lat, lon) && timed.length >= 2) {
        const est = BkkLib.estimateShapePosition(shape, timed, Date.now() / 1000);
        if (est) {
          lat = est.pt[0];
          lon = est.pt[1];
          /* 'waiting': at its first stop before departure (mapWaiting). */
          positionEstimated = est.waiting ? 'waiting' : true;
        }
      }
      this._mapEstimate = !hasGps && timed.length >= 2 ? { shape, timed, row, board, alight } : null;
      this._mapGeo = { shape, board, alight };
      const pos = BkkLib.mapGpsLatLon(lat, lon);
      const hasPosition = !!pos;
      if (hasPosition) {
        lat = pos[0];
        lon = pos[1];
      }
      const routeColor = this._rowTone(row);
      const lineBase = {
        lineJoin: 'round', lineCap: 'round', noClip: true, pane: 'overlayPane',
      };
      const part = approx ? shape : ridePart(shape, board, alight, via);
      const tiny = hasShape && part.length > 1
        && BkkLib.shapeSpanMeters(part) < BkkLib.shapeSpanMeters(shape) * TINY_RIDE;
      const applyView = () => {
        try { map.invalidateSize(); } catch (_e) { /* ignore */ }
        if (touched()) return;
        const pad = { paddingTopLeft: [36, 36], paddingBottomRight: [36, 36 + this._mapFloatHeight()] };
        const points = [board, alight, hasPosition ? [lat, lon] : null].filter(Boolean);
        if (hasShape) {
          const bounds = tiny ? L.latLngBounds(part).pad(1) : L.latLngBounds(shape);
          points.forEach((pt) => bounds.extend(pt));
          map.fitBounds(bounds, { ...pad, maxZoom: tiny ? 16 : 12, animate: false });
        } else if (points.length >= 2) {
          map.fitBounds(L.latLngBounds(points), { ...pad, maxZoom: 12, animate: false });
        } else if (points.length) {
          map.setView(points[0], 13, { animate: false });
        }
        (this._mapRouteLayers || []).forEach((layer) => {
          if (layer && typeof layer.redraw === 'function') {
            try { layer.redraw(); } catch (_e) { /* ignore */ }
          }
        });
      };
      if (hasShape) {
        const dash = approx ? { dashArray: '10 10' } : {};
        routeLines(shape, part, routeColor).forEach(([pts, style]) => {
          this._mapRouteLayers.push(L.polyline(pts, Object.assign({ interactive: false }, lineBase, dash, style)).addTo(map));
        });
      }
      const stopPin = (pin) => L.marker(pin.pt, {
        icon: this._stopPinIcon(L, pin, lang, true), zIndexOffset: 500, keyboard: false,
      }).addTo(map);
      const line = { color: routeColor, label: row.label || '', text: row.textcolor || '' };
      const boardPin = board && Object.assign({ kind: 'board', pt: board, name: boardName || cfg.stopName || '' }, line);
      const alightPin = alight && { kind: 'alight', pt: alight, name: alightName || cfg.destName || '', color: routeColor, left: true };
      this._pinSides([boardPin, alightPin].filter(Boolean), hasShape ? shape : []);
      if (alightPin) this._mapAlightMarker = stopPin(alightPin);
      if (boardPin) this._mapBoardMarker = stopPin(boardPin);
      if (hasPosition && !this._mapMarker) drawMarker();
      applyView();
      Object.assign(st, {
        ready: true, hasShape, approx, hasGps, estimated: positionEstimated,
        hasBoard: !!board, hasAlight: !!alight, hasPosition,
      });
      this._mapStops = [boardPin, alightPin].map((pin) => (pin ? pin.name : ''));
      this._paintMapFoot(row, st, lang);
      /* Closed within these 80 ms, the map is gone: fitBounds on it throws. */
      setTimeout(() => { if (this._map === map) applyView(); }, 80);
      this._openingMap = '';
    } catch (_e) {
      if (this._mapStale(seq)) return;
      this._openingMap = '';
      this._showMapNotice(t(lang, 'mapLeafletFail'));
    }
  }

  /* A service change on a map, in the ride map's window: its lines with the
     affected part drawn strong, and the affected stops, crossed out where a
     line does not stop. */
  async _openAlertMap(alert, row) {
    const lang = this._lang();
    const esc = BkkLib.esc;
    const key = `alert|${alert.id}`;
    if (this._openingMap === key || (this._mapOverlay && this._openMapKey === key)) return;
    const back = this._focusTarget() || this._mapReturnFocus;
    this._closeVehicleMap();
    if (back) Object.assign(back, { alert: alert.id, ref: back.ref || (row ? this._mapRefOf(row) : null) });
    this._mapReturnFocus = back;
    this._openingMap = key;
    const seq = this._mapOpens.token();
    let L;
    let geo;
    try {
      const title = BkkLib.alertText(alert, lang);
      const desc = BkkLib.alertText(alert, lang, 'desc');
      const text = desc && desc !== title ? `<div class="ht-alert-desc" role="region" aria-label="${esc(t(lang, 'alertMapDesc'))}">${esc(desc)}</div>` : '';
      const more = alert.url
        ? `<a class="ht-alert-more" href="${esc(alert.url)}" target="_blank" rel="noopener noreferrer">${esc(t(lang, 'alertsLink'))}`
          + `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${OPEN_ICON}"/></svg></a>` : '';
      const overlay = document.createElement('div');
      overlay.className = 'ht-map-overlay';
      overlay.innerHTML = `
        <style>${this._mapChromeCss()}</style>
        <div class="ht-map-panel" role="dialog" aria-modal="true" aria-label="${esc(title)}">
          <div class="ht-map-head">
            <span class="ht-alert-sign"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ALERT_ICON}"/></svg></span>
            <div class="meta">
              <div>${esc(title)}</div>
              <div class="sub">${esc(this._alertPeriod(alert, lang))}</div>
            </div>
            <button type="button" class="ht-map-close" aria-label="${esc(t(lang, 'mapClose'))}">\u00d7</button>
          </div>
          <div class="ht-alert-lines" role="region" aria-label="${esc(t(lang, 'alertMapLines'))}">${this._alertLines(alert.map.routes, lang)}</div>
          <div class="ht-alert-view"><div class="ht-map-canvas"></div>
            <div class="ht-alert-key" aria-live="polite"><span>${esc(t(lang, 'alertMapLoading'))}</span></div></div>
          ${text || more ? `<div class="ht-map-foot ht-alert-foot">${text}${more}</div>` : ''}
        </div>
      `;
      /* The window hangs on the page, not on the card: it takes the card's accent along. */
      overlay.style.setProperty('--ht-ac', getComputedStyle(this._elCard || this).getPropertyValue('--ht-ac').trim());
      (document.documentElement || document.body).appendChild(overlay);
      this._mapOverlay = overlay;
      this._openMapKey = key;
      this._bindWindowKeys(overlay);
      const closeBtn = overlay.querySelector('.ht-map-close');
      closeBtn.addEventListener('click', () => this._closeVehicleMap());
      overlay.addEventListener('click', (ev) => { if (ev.target === overlay) this._closeVehicleMap(); });
      try { closeBtn.focus(); } catch (_e) { /* ignore */ }
      /* Safari's Tab key does not stop at a scrolling box by itself. */
      const scrolls = (box) => { if (box && box.scrollHeight > box.clientHeight) box.tabIndex = 0; };
      scrolls(overlay.querySelector('.ht-alert-desc'));
      [L, geo] = await Promise.all([this._ensureLeaflet(), BkkLib.alertMap(alert, this._ctx)]);
      if (this._mapStale(seq) || this._mapOverlay !== overlay) return;
      const list = overlay.querySelector('.ht-alert-lines');
      list.innerHTML = this._alertLines(geo.routes, lang);
      scrolls(list);
      this._drawAlertMap(L, overlay, geo, lang);
      this._openingMap = '';
    } catch (err) {
      if (this._mapStale(seq)) return;
      console.warn('Hungarian transport: the map of a service change failed', err);
      this._openingMap = '';
      this._showMapNotice(t(lang, 'mapLeafletFail'));
    }
  }

  _drawAlertMap(L, overlay, geo, lang) {
    const esc = BkkLib.esc;
    const keyLine = overlay.querySelector('.ht-alert-key');
    const canvas = overlay.querySelector('.ht-map-canvas');
    const points = geo.stops.map((s) => s.pt);
    geo.lines.forEach((line) => { if (line.hit || !geo.stops.length) points.push(...line.shape); });
    if (!points.length) {
      const note = document.createElement('div');
      note.className = 'ht-alert-lines';
      note.textContent = t(lang, geo.partial ? 'alertMapPartial' : 'alertMapNone');
      overlay.querySelector('.ht-alert-view').replaceWith(note);
      overlay.querySelector('.ht-map-panel').classList.add('ht-alert-bare');
      return;
    }
    const map = createMap(L, canvas, { scrollWheelZoom: true, preferCanvas: false, renderer: overlayRouteRenderer(L) }, lang)
      .setView(points[0], 13);
    addMapTiles(L, map, this._hass);
    this._map = map;
    this._mapRouteLayers = [];
    const touched = this._mapUserTouched(canvas);
    const base = { lineJoin: 'round', lineCap: 'round', noClip: true, pane: 'overlayPane', interactive: false };
    geo.lines.forEach((line) => {
      const color = BkkLib.normMapHex(line.color) || '#2E5EA8';
      if (line.hit) {
        this._mapRouteLayers.push(L.polyline(line.shape, Object.assign({ color: '#fff', weight: 9, opacity: 0.9 }, base)).addTo(map));
      }
      this._mapRouteLayers.push(L.polyline(line.shape, Object.assign({
        color, weight: line.hit ? 6 : 4, opacity: line.hit ? 1 : 0.4,
      }, base)).addTo(map));
    });
    const sign = (closed) => `<span class="ht-alert-stop${closed ? ' ht-alert-closed' : ''}">${closed ? '\u00d7' : '!'}</span>`;
    const item = (closed, words) => `<span>${sign(closed)}${esc(words)}</span>`;
    const pins = this._pinSides(geo.stops.map((s) => Object.assign({ kind: 'alert' }, s)), points);
    const named = pins.length <= ALERT_NAMED_STOPS;
    canvas.classList.toggle('ht-alert-many', pins.length >= ALERT_MANY_STOPS);
    const partial = geo.partial ? `<span>${esc(t(lang, 'alertMapPartial'))}</span>` : '';
    pins.forEach((s) => {
      const word = t(lang, s.closed ? 'alertMapClosed' : 'alertMapChanged').toLowerCase();
      const label = named && s.name
        ? `<span class="ht-stop-lbl${s.left ? ' ht-lbl-left' : ''}"><span class="ht-stop-name">${esc(s.name)}</span></span>` : '';
      const marker = L.marker(s.pt, {
        icon: L.divIcon({
          className: 'ht-stop-pin-wrap',
          html: `<div class="ht-stop-pin" title="${esc(`${s.name} \u2013 ${word}`)}">${sign(s.closed)}${label}</div>`,
          iconSize: [20, 20],
          iconAnchor: [10, 10],
        }),
        zIndexOffset: s.closed ? 600 : 500,
        keyboard: true,
      }).addTo(map);
      /* A finger and a keyboard have no tooltip: the stop tapped or tabbed
         to is named in the key. */
      const name = () => { keyLine.innerHTML = item(s.closed, `${s.name} \u2013 ${word}`) + partial; };
      marker.on('click', name);
      const pin = marker.getElement();
      if (!pin) return;
      pin.setAttribute('aria-label', `${s.name} \u2013 ${word}`);
      pin.addEventListener('focus', name);
    });
    const words = [true, false].filter((closed) => pins.some((s) => s.closed === closed))
      .map((closed) => item(closed, t(lang, closed ? 'alertMapClosed' : 'alertMapChanged')));
    if (partial) words.push(partial);
    keyLine.innerHTML = words.join('');
    keyLine.hidden = !words.length;
    const view = () => {
      if (this._map !== map) return;
      try { map.invalidateSize(); } catch (_e) { /* ignore */ }
      if (!touched()) map.fitBounds(L.latLngBounds(points), {
        paddingTopLeft: [44, 36], paddingBottomRight: [36, 52], maxZoom: 15, animate: false,
      });
    };
    view();
    setTimeout(view, 80);
  }

  /* When an alert is in force: BKK's own words ("december 28., hétfő
     üzemkezdettől"), else its times, in Budapest's. */
  _alertPeriod(alert, lang) {
    const fmt = new Intl.DateTimeFormat(lang === 'hu' ? 'hu-HU' : 'en-GB', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Budapest',
    });
    const say = (words, sec) => BkkLib.alertText({ header: words }, lang)
      || (sec ? fmt.format(new Date(sec * 1000)) : '');
    const from = say(alert.map.from, alert.start);
    const to = say(alert.map.to, alert.end);
    return from || to ? `${from} \u2013 ${to}`.trim() : '';
  }

  /* The sensor vehicle (ELVIRA, with its FUTÁR trip) of a displayed row.
     matchHassVehicle reads the raw row's sched/dep; a displayed row has
     them as schedTs/depTs, and without them the time never matched. */
  _hassVehicleFor(row) {
    if (!row || !this._hass) return null;
    const raw = Object.assign({}, row, {
      sched: row.sched != null ? row.sched : row.schedTs,
      dep: row.dep != null ? row.dep : row.depTs,
    });
    return BkkLib.matchHassVehicle(BkkLib.collectHassVehicles(this._hass), raw);
  }

  /* The row's stops with their times, for the timetable position: a GTFS
     row carries them in its index geometry; a FUTÁR trip (the row's own id,
     or the sensor vehicle's for an ELVIRA train) has trip-details. */
  async _rowTimedStops(row) {
    if (!row || this._sampling()) return [];
    if (row.gtfs) return BkkLib.gtfsTimedStops(row.gtfs);
    if (!this._hasFutar()) return [];
    let tripId = BkkLib.isFutarTripId(row.tripId) ? String(row.tripId) : '';
    if (!tripId && this._hass) {
      const hit = this._hassVehicleFor(row);
      if (hit && BkkLib.isFutarTripId(hit.tripId)) tripId = String(hit.tripId);
    }
    if (!tripId) return [];
    const cfg = this._config || {};
    const timed = await BkkLib.tripTimedStops(this._apiKey(), this._tripCache || {}, tripId,
      { id: cfg.stopId, name: cfg.stopName });
    /* The trip details are cached for the session; the row's departure is
       this poll's. A delay that grew since the details were read moves
       every stop by the same amount. */
    const origin = timed.find((s) => s.origin);
    const shift = origin && Number(row.depTs) > 0 ? Number(row.depTs) - origin.dep : 0;
    return shift ? timed.map((s) => ({ pt: s.pt, arr: s.arr + shift, dep: s.dep + shift })) : timed;
  }

  /* A ride's two stops with the times the row itself has; none without both.
     fromBoard: the trip starts somewhere up the line, so before this
     departure there is no position (not "waiting" at the rider's stop). */
  _rideTimes(row, board, alight) {
    const dep = Number(row.depTs);
    const ride = Number(row.travelMin) * 60;
    if (!board || !alight || !(dep > 0) || !(ride > 0)) return [];
    return [{ pt: board, arr: dep, dep, fromBoard: true }, { pt: alight, arr: dep + ride, dep: dep + ride }];
  }

  /* A poll's turn for the dashed marker: the timetable (re-read with this
     poll's departure: a delay that grew moves it) has moved the vehicle on;
     at its last stop the marker goes. */
  async _syncEstimatedMarker(row, lang) {
    const est = this._mapEstimate;
    if (!est || !this._map) return;
    if (row && row !== est.row) {
      try {
        const timed = await this._rowTimedStops(row);
        if (this._mapEstimate !== est) return;
        if (timed.length >= 2) est.timed = timed;
        else {
          const ride = this._rideTimes(row, est.board, est.alight);
          if (ride.length) est.timed = ride;
        }
        est.row = row;
      } catch (_e) { /* the stored times still place it */ }
    }
    const st = this._mapState;
    if (!st || !this._map || this._mapEstimate !== est) return;
    row = row || est.row;
    const got = BkkLib.estimateShapePosition(est.shape, est.timed, Date.now() / 1000);
    if (!got) {
      if (this._mapMarker) {
        try { this._map.removeLayer(this._mapMarker); } catch (_e) { /* ignore */ }
        this._mapMarker = null;
      }
      st.estimated = false;
      st.hasPosition = false;
    } else if (this._mapMarker) {
      this._mapMarker.setLatLng(got.pt);
      st.estimated = got.waiting ? 'waiting' : true;
      st.hasPosition = true;
    } else {
      const L = this._mapL || (typeof window !== 'undefined' ? window.L : null);
      if (!L || typeof L.divIcon !== 'function' || typeof L.marker !== 'function') return;
      try {
        const icon = L.divIcon({ className: '', html: this._dotIcon(row, false, lang), iconSize: [32, 32], iconAnchor: [16, 16] });
        this._mapMarker = L.marker(got.pt, vehicleMarker(icon)).addTo(this._map);
      } catch (_e) {
        return;
      }
      st.estimated = got.waiting ? 'waiting' : true;
      st.hasPosition = true;
    }
    if (!st.ready) return;
    this._paintMapFoot(row, st, lang);
  }

  /* How far the vehicle on the map still has to go along the route to the
     boarding stop; null when it has passed it, or nothing places it. */
  _mapToBoardMeters(st) {
    const geo = this._mapGeo;
    if (!st.hasPosition || !geo || !geo.board || !this._mapMarker
      || typeof this._mapMarker.getLatLng !== 'function') return null;
    const at = this._mapMarker.getLatLng();
    if (!at) return null;
    return BkkLib.shapeMetersTo(geo.shape, [at.lat, at.lng], geo.board);
  }

  _mapDistanceText(m, lang) {
    if (m < 1000) return `${Math.round(m / 10) * 10} m`;
    const km = (m / 1000).toFixed(m < 10000 ? 1 : 0);
    return `${lang === 'hu' ? km.replace('.', ',') : km} km`;
  }

  /* The map window's words: a line under the map, or in the ticket's
     window the panel over its foot. */
  _paintMapFoot(row, st, lang) {
    const foot = this._mapOverlay && this._mapOverlay.querySelector('.ht-map-foot');
    if (!foot) return;
    foot.textContent = this._isTicket() ? this._mapFloatText(row, st, lang) : this._mapFoot(row, st, lang);
    this._paintMapFloat();
  }

  /* What the floating panel's stops, times and line do not show already. */
  _mapFloatText(row, st, lang) {
    if (!st.hasShape) return this._mapFoot(row, st, lang);
    const bits = [this._mapTypeLabel(row.vehicle || row.type, lang) + (row.model ? ` ${row.model}` : '')];
    const late = shownDelayMin(row);
    if (late) bits.push(t(lang, late > 0 ? 'tipDelay' : 'tipEarly', Math.abs(late)));
    const status = VEHICLE_STATUS[String(row.vehicleStatus || '').toUpperCase()];
    if (st.hasGps && status) bits.push(t(lang, status));
    else if (st.hasGps) bits.push(t(lang, 'mapLivePos'));
    else bits.push(t(lang, st.estimated === 'waiting' ? 'mapWaiting' : (st.estimated ? 'mapEstPos' : 'mapNoGps')));
    const toBoard = this._mapToBoardMeters(st);
    if (Number.isFinite(toBoard) && toBoard >= MAP_AT_STOP_M) bits.push(t(lang, 'mapToBoard', this._mapDistanceText(toBoard, lang)));
    if (row.licensePlate) bits.push(String(row.licensePlate));
    if (st.approx) bits.push(t(lang, 'mapApproxLine'));
    return bits.join(' \u00b7 ');
  }

  /* The room the floating panel takes of the map. */
  _mapFloatHeight() {
    const el = this._mapOverlay && this._mapOverlay.querySelector('.ht-map-float');
    return el ? el.offsetHeight + 12 : 0;
  }

  /* The ride on the floating panel: its line, when it leaves, and how far
     it has got between the two stops. */
  _paintMapFloat() {
    const el = this._mapOverlay && this._mapOverlay.querySelector('.ht-float-body');
    const row = this._mapRow;
    if (!el || !row) return;
    const esc = BkkLib.esc;
    const lang = this._lang();
    const p = this._rowParts(row, lang);
    const [from, to] = this._mapStops || [];
    const at = Math.round(rideProgress(row.depTs, row.travelMin, Date.now() / 1000) * 100);
    const line = from && to
      ? `<div class="ht-float-line" style="--line:${esc(this._rowTone(row))}"><i class="at" style="left:${at}%"></i><i></i></div>`
        + `<div class="ht-float-stops"><span>${esc(from)}</span><span>${esc(to)}</span></div>` : '';
    const html = `<div class="ht-float-ride">${p.badge}<b>${esc(row.headsign || '')}${p.num}</b>`
      + `<span><strong class="${p.atClass}">${esc(p.time)}</strong>${p.rtTag || esc(this._countdown(row.depTs, lang))}</span></div>${line}`;
    if (el.innerHTML !== html) el.innerHTML = html;
    /* The credit line stays in sight above the panel. */
    this._mapOverlay.querySelector('.ht-map-canvas').style.setProperty('--float', `${this._mapFloatHeight()}px`);
  }

  _mapFoot(row, st, lang) {
    if (!st.hasShape && !st.hasBoard && !st.hasPosition) return t(lang, 'mapNothingToShow');
    if (!st.hasShape) return t(lang, 'mapNoGeometry');
    const text = this._mapFootText(row, st.hasShape, st.hasGps, st.estimated, lang, st.hasBoard, st.hasAlight,
      this._mapToBoardMeters(st));
    return st.approx ? t(lang, 'mapApproxLine') + ' \u00b7 ' + text : text;
  }

  /* A poll moves the vehicle on the open map, and puts it there once GPS
     shows up for a row that had none when the map opened. After a failed
     poll (noFix) the row's position is the one an earlier poll got, so it
     counts as gone silent: the timetable places the vehicle until a poll
     brings a fresh fix. */
  _syncOpenMap(noFix) {
    const st = this._mapState;
    if (!this._map || !this._openMapKey || !st) return;
    const row = this._findMapRow(this._mapRef, this._rows || []);
    if (row) this._mapRow = row;
    /* The row has left the board (departed): the dashed marker still runs
       on the times it had. */
    if (!row || !row.hasGps || noFix) {
      /* A vehicle that reported a position and went silent, or left the
         board with it: its last fix is not live any more; the timetable
         places it (from the row as last listed), or nothing does. */
      const known = row || this._mapRow;
      if (known && st.hasGps && !this._mapEstimate && this._mapGeo) {
        st.hasGps = false;
        st.estimated = false;
        if (this._mapMarker) {
          try { this._map.removeLayer(this._mapMarker); } catch (_e) { /* ignore */ }
          this._mapMarker = null;
        }
        st.hasPosition = false;
        this._mapEstimate = Object.assign({ timed: [], row: null }, this._mapGeo);
      }
      if (row || this._mapEstimate) this._syncEstimatedMarker(known, this._lang()).catch(() => {});
      return;
    }
    const gps = BkkLib.mapGpsLatLon(row.lat, row.lon);
    if (!gps) return;
    /* A reported position replaces the timetable's for good. */
    this._mapEstimate = null;
    const lang = this._lang();
    const L = this._mapL || (typeof window !== 'undefined' ? window.L : null);
    const icon = L && typeof L.divIcon === 'function' ? L.divIcon({
      className: '',
      html: this._dotIcon(row, true, lang),
      iconSize: [32, 32],
      iconAnchor: [16, 16],
    }) : null;
    if (this._mapMarker) {
      this._mapMarker.setLatLng(gps);
      if (icon) this._mapMarker.setIcon(icon);
    } else if (icon && typeof L.marker === 'function') {
      try {
        this._mapMarker = L.marker(gps, vehicleMarker(icon)).addTo(this._map);
      } catch (_e) {
        return;
      }
    } else {
      return;
    }
    st.hasGps = true;
    st.hasPosition = true;
    st.estimated = false;
    if (!st.ready) return;
    this._paintMapFoot(row, st, lang);
  }

  _departMode() {
    return BkkLib.mode(this._config || {});
  }

  /* A card that only names its stops (a sensor's suggestion, YAML) finds
     their ids first. false: a newer run took over meanwhile. A stop not
     found leaves the card as it is, saying which; a search that failed is
     repeated at the card's poll interval (_reload clears it, as a poll). */
  async _nameStops(mode, gen) {
    const cfg = this._config;
    if ((mode === 'bkk' || mode === 'mav') && !this._hasFutar()) {
      this._err = codedError('errNoApiKey');
      return true;
    }
    this._err = '';
    this._loading = true;
    this._paint();
    let found = null;
    try {
      found = await BkkLib.resolveNamedStops(this._ctx.indexes(), this._apiKey(), cfg);
    } catch (err) {
      if (!this._runs.stale(gen)) this._err = err;
    }
    if (this._runs.stale(gen)) return false;
    this._loading = false;
    if (found && found.missing) this._missingStop = found.missing;
    /* Onto the config of now: a title or theme set meanwhile started no run. */
    else if (found) this._config = Object.assign({}, this._config, found);
    /* Hidden or detached: the card reloads once it is back. */
    else if (this.isConnected && !this._pageHidden()) {
      this._poll = setInterval(() => this._reloadSafe(), refreshSeconds(cfg.refresh) * 1000);
    }
    return true;
  }

  async _reload() {
    /* Overlapping reloads (config edits, reconnects) must not leave an orphan
       interval behind, so every run is tagged with the generation that owns it. */
    const gen = this._runs.bump();
    this._reloadActive = true;
    if (this._poll) { clearInterval(this._poll); this._poll = null; }
    this._pollRun = null;
    if (this._sampling()) {
      this._loadSample();
      this._err = '';
      this._loading = false;
      this._paint();
      this._reloadActive = false;
      return;
    }
    const mode = this._departMode();
    this._missingStop = '';
    if (BkkLib.hasNamedStops(this._config) && !(await this._nameStops(mode, gen))) return;
    const cfg = this._config || {};
    /* A MÁV card reads MÁV's own board (ELVIRA); FUTÁR only without the
       integration, or while its entry is not loaded and the card has a key. */
    const ready = cfg.stopId && cfg.destKey
      && (this._hasFutar() || (mode === 'mav' && BkkLib.hasElvira(this._hass))
        || mode === 'volan' || mode === 'helyi' || mode === 'all');
    if (!ready) {
      this._rows = [];
      this._loading = false;
      /* Both stops are set, so the only thing missing is FUTÁR access (bkk
         or mav mode, no key on the card or in the integration): say that
         instead of "no departures". */
      if (cfg.stopId && cfg.destKey) this._err = codedError('errNoApiKey');
      this._paint();
      if (!this._runs.stale(gen)) this._reloadActive = false;
      return;
    }
    /* The board's rules are the board module's (lib/board.js): this card
       only keeps the board on screen, paints what a poll sends, and drops
       what a reload since made stale. */
    const state = this._boardState || (this._boardState = { viaFutarUntil: 0 });
    const current = () => !this._runs.stale(gen);
    const show = (board) => {
      if (!current()) return;
      this._rawRows = board.rows;
      this._rowsFilled = board.filled;
      this._err = board.banner;
      this._loading = board.loading;
      if (board.phase === 'board' || board.phase === 'done') this._gpsSilent = false;
      if (board.phase === 'failed') this._gpsSilent = true;
      if (!board.quiet) {
        this._rows = (this._rawRows || []).map((r) => BkkLib.asRow(r, cfg.destName, this._lang(), { stopId: cfg.stopId, destStopId: cfg.destStopId || '' }));
        this._paint();
      }
      if (board.phase === 'place' || board.phase === 'settled') this._boardSettled();
      if (board.phase === 'done') this._syncOpenMap();
      /* A failed poll keeps the rows it had, and with them their last GPS
         fix: the open map must not go on showing it as live. */
      if (board.phase === 'failed') this._syncOpenMap(true);
    };
    const run = () => {
      this._boardAt = Date.now();
      return BkkLib.nextBoard({
        ctx: this._ctx,
        mode,
        state,
        board: () => ({
          rows: this._rawRows, banner: this._err, loading: this._loading, filled: this._rowsFilled,
        }),
        show,
        current,
      });
    };
    this._loading = !(this._rows || []).length;
    this._paint();
    try {
      await run();
      if (!this.isConnected || !current()) return;
      this._pollRun = { gen, run, busy: false };
      /* Hidden tab: the visibilitychange handler picks the poll up again. */
      if (!this._shouldPoll() || this._pageHidden()) return;
      this._armPoll(this._pollRun);
    } finally {
      if (current()) this._reloadActive = false;
    }
  }

  /* The rows on screen are this poll's, or the origin is a place with no
     board of its own: a card that builds on the board starts from here. */
  _boardSettled() {}
}
