import { DEFAULT_FAVORITES, DEFAULT_MINUTES_AFTER, MINUTES_AFTER_PRESETS, WALK_MINUTES_PRESETS, clampMinutesAfter, clampWalkMinutes, destRouteIds, normalizeCardConfig } from './config.js';
import { codedError, errText, modeCopy, resolveLang, t } from './i18n.js';
import { cardContext } from './lib/context.js';
import { BkkLib } from './lib/core.js';
import { generation } from './lib/generation.js';
import { DESIGN_COUPONS, DESIGN_TABLE, DESIGN_TICKET, DESIGN_TIMES } from './ticket.js';
import { THEMES, THEME_DEFAULT, THEME_IDS, THEME_OPERATOR, inkVars, themeKey } from './themes.js';

const DESIGN_NAMES = {
  [DESIGN_TICKET]: 'designTicket', [DESIGN_COUPONS]: 'designCoupons', [DESIGN_TIMES]: 'designTimes', [DESIGN_TABLE]: 'designTable',
};

const DEST_RETRY_MS = 30 * 1000;
/* A list loaded without FUTÁR's part waits twice as long after each such
   load in a row for the same stop, and after this many retries stays as it
   is: an error FUTÁR keeps answering for that stop must not reload the list
   for as long as the editor is open. Another stop, mode, city or FUTÁR
   access starts over. */
const DEST_RETRIES = 6;

export class BKKHopCardEditor extends HTMLElement {
  constructor() {
    super();
    this._config = { routeIds: [] };
    /* What the library's searches read of the card being edited
       (lib/context.js): its config (index URLs), key and Home Assistant. */
    this._ctx = cardContext({
      cfg: () => this._config,
      apiKey: () => this._apiKey(),
      hass: () => this._hass,
      tripCache: () => this._cache,
    });
    this._built = false;
    this._searchTimer = null;
    this._destTimer = null;
    this._loadingKey = false;
    this._cache = {};
    this._dests = [];
    this._destRoutes = {};
    this._loadedStop = '';
    this._loadedAccess = '';
    /* When the list loaded lacked FUTÁR's destinations (0: it did not),
       and how many loads in a row for it have (the retry back-off). */
    this._loadedPartialAt = 0;
    this._loadedPartials = 0;
    this._loadingStop = '';
    /* The mode and city a list was loaded (or is loading) for: the same
       stop gives other destinations in another mode. */
    this._loadedScope = '';
    this._loadingScope = '';
    this._destsLoading = false;
    this._keyOk = null;
    this._probingKey = false;
    /* A probe that could not reach FUTÁR (a timeout, an outage) says
       nothing about the key: it is asked again after this long. */
    this._probeRetryMs = 30000;
    this._probeRetryAt = 0;
    this._fillKeyP = null;
    this._keyDirty = false;
    this._userEditedKey = false;
    this._keyReveal = false;
    this._keyVisible = false;
    /* The stop search, the destination list load and the city list: a
       newer one makes the one still running stale. */
    this._stopSearch = generation();
    this._destLoad = generation();
    this._cityLoad = generation();
    this._autoTitle = '';
  }

  disconnectedCallback() {
    this._cancelSearches();
  }

  /* A pick, a reset or a mode change ends the searches still typed or in
     flight: their hits belong to the old field and must not paint under it. */
  _cancelSearches() {
    if (this._searchTimer) { clearTimeout(this._searchTimer); this._searchTimer = null; }
    if (this._destTimer) { clearTimeout(this._destTimer); this._destTimer = null; }
    this._stopSearch.bump();
  }

  setConfig(config) {
    const prev = this._config;
    this._config = normalizeCardConfig(config);
    BkkLib.warnCardApiKey(this._config);
    if (!this._cache) this._cache = {};
    if (!this._dests) this._dests = [];
    if (!this._destRoutes) this._destRoutes = {};
    if (!this._built) this._build();
    this._syncLang();
    this._syncTexts();
    this._syncName();
    this._syncStopLabel();
    this._syncDestLabel();
    this._syncMinutesAfter();
    this._syncApiKey();
    this._syncMode();
    this._probeKey();
    /* A mode, city or origin changed in the YAML: the list loaded (or still
       loading) is the old one's, and picking from it saved BKK route ids on
       a MÁV card. The editor's own toggles and picks drop it themselves and
       set _config before their config comes back here, so this sees only
       changes from outside. */
    if (prev && (String(prev.stopId || '') !== String(this._config.stopId || '')
        || this._destScope(prev) !== this._destScope())) this._dropDestLoad();
    /* Every keystroke in the name field comes back as a setConfig: a load
       already running for this stop must not be restarted. */
    const stopId = this._config.stopId;
    const loading = this._loadingDestsFor(stopId);
    /* Nor a load that failed for this stop with the same key access: one
       request and one banner per keystroke otherwise. A stop pick, a new or
       fixed key, the integration's key showing up, or an edit after
       DEST_RETRY_MS (a passing FUTÁR error) loads again. */
    const failed = this._failedStop === stopId && this._failedAccess === this._keyAccess()
      && Date.now() - (this._failedAt || 0) < DEST_RETRY_MS;
    if (stopId && this._canLoadDests() && this._destsStale(stopId) && !loading && !failed) {
      this._loadDests();
    }
    this._adoptNamedStops();
  }

  /* Stops only named (a sensor's suggestion, YAML) are saved as picked, so
     the fields show them. Once for a pair: a name not found stays as it is,
     and a search that failed is repeated DEST_RETRY_MS later at the soonest
     (hass comes with every state change), or with another key. */
  async _adoptNamedStops() {
    const cfg = this._config;
    if (!this._hass || !BkkLib.hasNamedStops(cfg)) return;
    const mode = this._mode();
    if ((mode === 'bkk' || mode === 'mav') && !this._hasFutar()) return;
    const key = JSON.stringify([mode, cfg.city, cfg.stopName, cfg.destName]);
    if (this._namedKey === key) return;
    const access = this._keyAccess();
    const failed = this._namedFailed;
    if (failed && failed.key === key && failed.access === access && Date.now() - failed.at < DEST_RETRY_MS) return;
    this._namedKey = key;
    let found = null;
    try {
      found = await BkkLib.resolveNamedStops(this._ctx.indexes(), this._apiKey(), cfg);
    } catch (_e) {
      if (this._namedKey === key) {
        this._namedKey = '';
        this._namedFailed = { key, access, at: Date.now() };
      }
      return;
    }
    const now = this._config;
    if (found.missing || !BkkLib.hasNamedStops(now)
      || key !== JSON.stringify([this._mode(), now.city, now.stopName, now.destName])) return;
    this._emit(found);
    this._syncStopLabel();
    this._syncDestLabel();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    BkkLib._hass = hass;
    // "auto" resolves against hass.language, which is only known once hass lands.
    if (first && this._built && this._lang() !== resolveLang(this._config.language, null)) {
      this._syncTexts();
      this._syncMode();
    }
    /* A sibling card's key is only borrowed for the editor's own lookups,
       never written into this card's config: a card-level key is deprecated,
       and keeping it out of dashboards is the point. */
    const viaIntegration = BkkLib.integrationHasKey(hass);
    if (!this._userEditedKey && !this._ownApiKey() && !this._borrowedKey && !this._loadingKey
        && !viaIntegration && !this._keyless()) this._fillKey();
    else if (this._hasFutar()) this._probeKey();
    /* The integration's FUTÁR coming up after a keyless ("all") list was
       loaded adds the BKK destinations. Only a loaded list is redone, so a
       failed load does not retry on every state update. */
    const stopId = this._config.stopId;
    const retry = this._failedStop === stopId && this._failedAccess !== this._keyAccess() && this._canLoadDests();
    if (stopId && (this._loadedStop === stopId || retry) && this._destsStale(stopId)
        && !this._loadingDestsFor(stopId)) this._loadDests();
    this._adoptNamedStops();
  }

  /* What a destination list depends on besides the stop. */
  _destScope(cfg) {
    const c = cfg || this._config;
    return `${this._mode(c)}|${c.city || ''}`;
  }

  /* The list on screen is the current stop's, mode's and city's: a load
     again for it (a retry, new FUTÁR access) keeps it offered meanwhile
     instead of the loading hint, as the planner does. */
  _destsShown() {
    return this._dests.length > 0 && this._loadedStop === this._config.stopId
      && this._loadedScope === this._destScope();
  }

  /* A load in flight for this stop in the current mode and city. */
  _loadingDestsFor(stopId) {
    return this._destsLoading && this._loadingStop === stopId
      && this._loadingScope === this._destScope();
  }

  /* A mode or city change: a list still loading is for the old one, and
     picking from it would save the old mode's routes (BKK route ids on a
     MÁV card). It must neither paint nor block the new mode's load. */
  _dropDestLoad() {
    this._destLoad.bump();
    this._destsLoading = false;
    this._loadingStop = '';
    this._loadingScope = '';
    this._dests = [];
    this._destRoutes = {};
    this._loadedStop = '';
    /* A load that failed was the old mode's: it must not hold back the new
       one's for DEST_RETRY_MS on the same stop. */
    this._failedStop = '';
  }

  _apiKey() {
    return BkkLib.cardApiKey(this._config, this._hass, this._borrowedKey);
  }

  /* The card's own key, trimmed as cardApiKey reads it: a whitespace-only
     apiKey does not stop a sibling's key from being borrowed. */
  _ownApiKey() {
    return String(this._config.apiKey || '').trim();
  }

  _hasFutar() {
    return BkkLib.hasFutar(this._apiKey(), this._hass);
  }

  /* What a probe result belongs to: this card's key, or the integration. */
  _keyAccess() {
    const key = this._apiKey();
    if (key) return `key:${key}`;
    return BkkLib.integrationHasKey(this._hass) ? 'integration' : '';
  }

  _lang() { return resolveLang(this._config.language, this._hass); }

  /* The card's mode, or the one a given config would have. */
  _mode(cfg) { return BkkLib.mode(cfg || this._config); }

  /* Volán and city boards come from the GTFS indexes: no FUTÁR key, and
     none copied in from a sibling card (the card itself never asks). */
  _keyless() {
    const mode = this._mode();
    return mode === 'volan' || mode === 'helyi';
  }

  /* Only the BKK and MÁV modes need FUTÁR: "all" falls back to the GTFS
     indexes without a key, as the card itself does. */
  _needsKey() {
    const mode = this._mode();
    return mode === 'bkk' || mode === 'mav';
  }

  _canLoadDests() {
    return this._hasFutar() || !this._needsKey();
  }

  _destsStale(stopId) {
    if (this._loadedStop !== stopId || this._loadedScope !== this._destScope()) return true;
    /* Loaded while FUTÁR failed: the next edit or hass update after
       DEST_RETRY_MS (doubled for each partial load in a row, DEST_RETRIES
       times at most) asks again for the BKK destinations. */
    const partials = this._loadedPartials;
    if (this._loadedPartialAt && partials <= DEST_RETRIES
        && Date.now() - this._loadedPartialAt >= DEST_RETRY_MS * 2 ** Math.max(0, partials - 1)) return true;
    /* Loaded before any key was there ("all" needs none): a key borrowed
       or set later adds the BKK destinations. */
    return !this._loadedAccess && !this._keyless() && !!this._keyAccess();
  }

  _build() {
    this._built = true;
    this.innerHTML = `
      <style>${inkVars('.card-config')}
        .card-config { padding: 8px 0 4px; }
        .card-config .f { margin-bottom: 18px; }
        .card-config label, .card-config .lbl {
          display: block; font-weight: 500; margin-bottom: 8px;
          color: var(--primary-text-color);
        }
        .card-config input, .card-config select {
          width: 100%; box-sizing: border-box; font: inherit;
          background: var(--mdc-text-field-fill-color, var(--secondary-background-color, rgba(128,128,128,.12)));
          color: var(--primary-text-color);
          border: 0; border-bottom: 1px solid var(--divider-color);
          border-radius: 4px 4px 0 0; padding: 12px 12px 10px;
        }
        .card-config .hint { font-size: 12px; color: var(--secondary-text-color); margin: 6px 0 0; }
        .card-config .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
        .card-config .chip {
          font: inherit; font-size: 14px; min-height: 32px; padding: 4px 12px; cursor: pointer;
          background: transparent; color: var(--primary-text-color);
          border: 1px solid var(--divider-color); border-radius: 999px;
        }
        .card-config .chip.on {
          color: var(--ht-fill-ink); background: var(--ht-fill); border-color: var(--ht-fill);
        }
        .card-config .hit {
          display: block; width: 100%; text-align: left; font: inherit;
          background: transparent; color: var(--primary-text-color);
          border: 0; border-bottom: 1px solid var(--divider-color);
          padding: 10px 8px; cursor: pointer;
        }
        @media (hover: hover) {
          .card-config .hit:hover { background: var(--secondary-background-color); }
        }
        .card-config .list { max-height: 280px; overflow: auto; }
        .card-config .picked { font-weight: 600; margin-top: 6px; }
        .card-config .err { color: var(--ht-late); font-size: 12px; margin-top: 8px; }
        .card-config .switch {
          display: flex; align-items: center; gap: 10px; font-weight: 500;
        }
        .card-config .switch input { width: auto; margin: 0; }
        .card-config .row { display: flex; gap: 18px; flex-wrap: wrap; }
        .card-config .row .switch { margin-right: 8px; }
        .card-config .hb-switch { margin-top: 8px; }
        .card-config .keyrow { display: flex; gap: 6px; align-items: stretch; }
        .card-config .keyrow input { flex: 1 1 auto; min-width: 0; }
        .card-config .reveal {
          flex: 0 0 auto; font: inherit; cursor: pointer; padding: 0 12px;
          background: transparent; color: var(--ht-ac);
          border: 1px solid var(--divider-color); border-radius: 4px;
        }
        .card-config a { color: var(--ht-ac); }
        /* iOS zooms the page in on a field with smaller text. */
        @media (max-width: 600px), (pointer: coarse) {
          .card-config input, .card-config select { font-size: 16px; }
        }
      </style>
      <div class="card-config">
        <div class="f">
          <label id="lblLang" for="lang"></label>
          <select id="lang">
            <option value="auto"></option>
            <option value="hu"></option>
            <option value="en"></option>
          </select>
        </div>
        <div class="f">
          <label id="lblTheme" for="theme"></label>
          <select id="theme">${this._themeIds().map((id) => `<option value="${id}"></option>`).join('')}</select>
          <div class="hint" id="hintTheme"></div>
        </div>
        <div class="f">
          <label id="lblDesign" for="design"></label>
          <select id="design">${this._designIds().map((id) => `<option value="${id}"></option>`).join('')}</select>
          <div class="hint" id="hintDesign"></div>
        </div>
        <div class="f" id="mapColorWrap">
          <label id="lblMapColor" for="mapColor"></label>
          <select id="mapColor"><option value="color"></option><option value="gray"></option></select>
          <div class="hint" id="hintMapColor"></div>
        </div>
        <div class="f" id="apiKeyWrap">
          <label id="lblApiKey" for="apiKey"></label>
          <div class="keyrow">
            <input id="apiKey" type="password" autocomplete="off" spellcheck="false">
            <button type="button" class="reveal" id="apiKeyShow" aria-pressed="false"></button>
          </div>
          <div class="hint"><span id="hintApiKey"></span>
            <a href="https://opendata.bkk.hu/data-sources" target="_blank" rel="noopener">opendata.bkk.hu/data-sources</a>
          </div>
        </div>
        <div class="f" id="apiKeyOkWrap" style="display:none">
          <div class="hint"><span id="apiKeyOkText"></span>
            <a href="#" id="apiKeyEdit"></a>
          </div>
        </div>
        <div class="f" id="apiKeyDeprecatedWrap" style="display:none">
          <div class="hint" id="apiKeyDeprecated"></div>
        </div>
        <div class="f">
          <label id="lblName" for="name"></label>
          <input id="name" type="text" placeholder="Hungarian transport">
          <label class="switch hb-switch"><input id="headerBadges" type="checkbox"> <span id="lblHeaderBadges"></span></label>
        </div>
        <div class="f">
          <div class="row" id="modeSwitches" role="group">
            <label class="switch"><input id="mav" type="checkbox"> M\u00c1V</label>
            <label class="switch"><input id="volan" type="checkbox"> Vol\u00e1n</label>
            <label class="switch"><input id="helyi" type="checkbox"> <span id="lblHelyi"></span></label>
          </div>
          <div class="hint" id="modeHint"></div>
        </div>
        <div class="f" id="cityWrap" style="display:none">
          <label id="lblCity" for="city"></label>
          <select id="city"></select>
        </div>
        <div class="f">
          <label id="lblStop" for="q"></label>
          <input id="q" type="search">
          <div class="chips" id="fav"></div>
          <div class="picked" id="stopPicked" tabindex="-1"></div>
          <div class="list" id="hits"></div>
        </div>
        <div class="f">
          <label id="lblDest" for="dq"></label>
          <input id="dq" type="search">
          <div class="picked" id="destPicked" tabindex="-1"></div>
          <div class="list" id="destHits"></div>
        </div>
        <div class="f">
          <div class="lbl" id="lblMinutesAfter"></div>
          <div class="chips" id="minutesAfterChips" role="group" aria-labelledby="lblMinutesAfter"></div>
          <div class="hint" id="hintMinutesAfter"></div>
        </div>
        <div class="f">
          <div class="lbl" id="lblWalkMinutes"></div>
          <div class="chips" id="walkMinutesChips" role="group" aria-labelledby="lblWalkMinutes"></div>
          <div class="hint" id="hintWalkMinutes"></div>
        </div>
        <div class="err" id="err" role="status"></div>
      </div>
    `;
    this._el('headerBadges').addEventListener('change', (ev) => {
      this._emit({ headerBadges: ev.target.checked ? true : undefined });
    });
    this._el('theme').addEventListener('change', (ev) => {
      this._emit({ theme: ev.target.value === THEME_DEFAULT ? undefined : ev.target.value });
    });
    this._el('design').addEventListener('change', (ev) => {
      this._emit({ design: ev.target.value === DESIGN_TABLE ? undefined : ev.target.value });
      this._syncMapColor();
    });
    this._el('mapColor').addEventListener('change', (ev) => {
      this._emit({ mapColor: ev.target.value === 'gray' ? 'gray' : undefined });
    });
    this._el('lang').addEventListener('change', (ev) => {
      this._emit({ language: ev.target.value });
      this._syncTexts();
      this._syncMode();
      this._paintDestHits(this._el('dq') ? this._el('dq').value.trim() : '');
    });
    this._el('name').addEventListener('input', (ev) => {
      this._emit({ name: ev.target.value });
    });
    this._el('apiKey').addEventListener('input', () => {
      this._keyDirty = true;
      this._userEditedKey = true;
    });
    this._el('apiKey').addEventListener('change', (ev) => {
      this._keyDirty = false;
      this._userEditedKey = true;
      this._keyOk = null;
      this._probedKey = '';
      this._error('');
      this._emit({ apiKey: ev.target.value.trim() });
      this._probeKey();
    });
    this._el('apiKeyShow').addEventListener('click', () => {
      this._keyVisible = !this._keyVisible;
      this._syncKeyReveal();
    });
    this._el('apiKeyEdit').addEventListener('click', (ev) => {
      ev.preventDefault();
      this._keyReveal = true;
      this._syncApiKey();
      const el = this._el('apiKey');
      if (el) el.focus();
    });
    this._el('mav').addEventListener('change', () => this._onModeToggle('mav'));
    this._el('volan').addEventListener('change', () => this._onModeToggle('volan'));
    this._el('helyi').addEventListener('change', () => this._onModeToggle('helyi'));
    this._el('city').addEventListener('change', (ev) => {
      this._cancelSearches();
      this._keepAutoTitle();
      this._dropDestLoad();
      this._emit(Object.assign({ city: ev.target.value }, this._noStops()));
      this._syncStopLabel();
      this._syncDestLabel();
    });
    this._el('q').addEventListener('input', () => {
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._search(this._el('q').value.trim(), 'origin'), 280);
    });
    this._el('dq').addEventListener('input', () => {
      clearTimeout(this._destTimer);
      this._destTimer = setTimeout(() => this._search(this._el('dq').value.trim(), 'dest'), 280);
    });
    /* The list opens on focus: a city's every stop, or how to search. */
    this._el('q').addEventListener('focus', () => {
      const q = this._el('q');
      /* A local card starts from the whole list; the picked name stays
         selected, so typing replaces it as a filter. */
      if (this._mode() === 'helyi' && this._config.city) {
        if (q.value) q.select();
        this._search('', 'origin');
        return;
      }
      this._search(q.value.trim(), 'origin');
    });
    this._el('dq').addEventListener('focus', () => {
      this._search(this._el('dq').value.trim(), 'dest');
    });
    this._paintFav();
  }

  _el(id) { return this.querySelector('#' + id); }

  /* The editor lives in HA's shadow tree. document.activeElement is the host,
     so walking only shadowRoots never reaches these light-DOM inputs. */
  _focusedEl() {
    try {
      return this.querySelector(':focus');
    } catch (_e) {
      return null;
    }
  }

  _isEditing(el) {
    if (!el) return false;
    const focused = this._focusedEl();
    if (focused === el) return true;
    if (focused && el.contains && el.contains(focused)) return true;
    try {
      if (typeof el.matches === 'function' && el.matches(':focus, :focus-within')) return true;
    } catch (_e) { /* jsdom */ }
    return false;
  }

  _syncName() {
    const el = this._el('name');
    if (!el || this._isEditing(el)) return;
    el.value = this._config.name || '';
  }

  _syncStopLabel() {
    const el = this._el('stopPicked');
    if (el) el.textContent = this._config.stopName || '';
    const q = this._el('q');
    if (q && !this._isEditing(q) && this._config.stopName) {
      q.placeholder = this._config.stopName;
    }
  }

  _syncDestLabel() {
    const el = this._el('destPicked');
    if (el) el.textContent = this._config.destName || '';
    const q = this._el('dq');
    if (q && !this._isEditing(q) && this._config.destName) {
      q.placeholder = this._config.destName;
    }
  }

  _syncMinutesAfter() {
    this._syncMinuteChips('minutesAfterChips', MINUTES_AFTER_PRESETS,
      () => clampMinutesAfter(this._config.minutesAfter), (n) => this._emit({ minutesAfter: n }));
    /* 0 is the default: it leaves the option out. */
    this._syncMinuteChips('walkMinutesChips', WALK_MINUTES_PRESETS,
      () => clampWalkMinutes(this._config.walkMinutes), (n) => this._emit({ walkMinutes: n || undefined }));
  }

  _syncMinuteChips(id, presets, current, pick) {
    const cur = current();
    const box = this._el(id);
    if (!box) return;
    /* A value set in YAML that no preset has (a look-ahead of 45) gets a
       chip of its own, marked, so the editor shows what the card uses. */
    const values = presets.includes(cur) ? presets : presets.concat([cur]).sort((x, y) => x - y);
    const mark = () => Array.from(box.children).forEach((b) => {
      const on = Number(b.getAttribute('data-min')) === cur;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    /* The same chips stay, so the pressed one keeps the focus. */
    const signature = values.join();
    if (box.dataset.values === signature && box.childElementCount) { mark(); return; }
    const focused = box.querySelector(':focus');
    box.innerHTML = '';
    box.dataset.values = signature;
    values.forEach((n) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.type = 'button';
      b.setAttribute('data-min', String(n));
      b.textContent = String(n);
      b.addEventListener('click', () => {
        if (n !== current()) pick(n);
      });
      box.appendChild(b);
      if (focused && focused.getAttribute('data-min') === String(n)) b.focus({ preventScroll: true });
    });
    mark();
  }

  _syncApiKey() {
    this._syncApiKeyVisibility();
    const wrap = this._el('apiKeyWrap');
    const hidden = wrap && wrap.style.display === 'none';
    const el = this._el('apiKey');
    if (!el || this._isEditing(el) || this._keyDirty) return;
    el.value = hidden ? '' : (this._config.apiKey || '');
  }

  /* A working key is noise in the form, but it still has to be replaceable
     without hand-editing YAML, hence the "change" link. */
  _syncApiKeyVisibility() {
    const wrap = this._el('apiKeyWrap');
    const okWrap = this._el('apiKeyOkWrap');
    if (!wrap) return;
    const depWrap = this._el('apiKeyDeprecatedWrap');
    const dep = this._el('apiKeyDeprecated');
    const showDeprecated = (on) => {
      if (depWrap) depWrap.style.display = on ? '' : 'none';
      if (dep) dep.textContent = on ? t(this._lang(), 'apiKeyDeprecated') : '';
    };
    /* A key in the card YAML still works, but it is deprecated (J-3): say so
       while this card has one, in every mode (a Volán or city card does not
       use it, but the YAML still holds it). A key borrowed from a sibling
       card is not this card's to remove; the "ok" line says where it is. */
    const own = (this._config.apiKey || '').trim();
    const mode = this._mode();
    if (mode === 'volan' || mode === 'helyi') {
      wrap.style.display = 'none';
      if (okWrap) okWrap.style.display = 'none';
      showDeprecated(!!own);
      return;
    }
    const viaIntegration = !own && BkkLib.integrationHasKey(this._hass);
    const borrowed = !own && !viaIntegration && !!String(this._borrowedKey || '').trim();
    /* A rejected integration key shows the field again, so a card key can
       be entered while the integration's key is fixed. */
    const settled = !this._keyReveal
      && ((viaIntegration && this._keyOk !== false) || ((!!own || borrowed) && this._keyOk === true));
    wrap.style.display = settled ? 'none' : '';
    if (okWrap) okWrap.style.display = settled ? '' : 'none';
    const okText = this._el('apiKeyOkText');
    if (okText) {
      const okKey = viaIntegration ? 'apiKeyIntegration' : (borrowed ? 'apiKeyBorrowed' : 'apiKeyOk');
      okText.textContent = t(this._lang(), okKey);
    }
    showDeprecated(!!own);
  }

  /* The key is a password field; the button shows it to check a paste. */
  _syncKeyReveal() {
    const el = this._el('apiKey');
    const btn = this._el('apiKeyShow');
    if (el) el.type = this._keyVisible ? 'text' : 'password';
    if (!btn) return;
    const label = t(this._lang(), this._keyVisible ? 'apiKeyHide' : 'apiKeyShow');
    btn.textContent = label;
    btn.setAttribute('aria-pressed', this._keyVisible ? 'true' : 'false');
  }

  _modeCopy(mode) {
    return modeCopy(this._lang(), mode);
  }

  _syncLang() {
    const el = this._el('lang');
    if (!el) return;
    const lang = this._lang();
    el.options[0].textContent = t(lang, 'langAuto');
    el.options[1].textContent = t(lang, 'langHu');
    el.options[2].textContent = t(lang, 'langEn');
    const pref = (this._config.language === 'hu' || this._config.language === 'en')
      ? this._config.language
      : 'auto';
    if (!this._isEditing(el)) el.value = pref;
  }

  /* The themes the select offers (the planner drops `operator`). */
  _themeIds() {
    return THEME_IDS;
  }

  /* The layouts the select offers, and the key of its hint (the planner has
     two of its own). */
  _designIds() { return [DESIGN_TICKET, DESIGN_TABLE]; }

  _designHint() { return 'designHint'; }

  /* Whether the layout has a map on the card: only then is there a colour to
     choose for it. */
  _designHasMap(design) { return design === DESIGN_TICKET; }

  _syncMapColor() {
    const el = this._el('mapColor');
    if (!el) return;
    this._el('mapColorWrap').style.display = this._designHasMap(this._config.design) ? '' : 'none';
    const lang = this._lang();
    Array.from(el.options).forEach((opt) => {
      opt.textContent = t(lang, opt.value === 'gray' ? 'mapColorGray' : 'mapColorFull');
    });
    if (!this._isEditing(el)) el.value = this._config.mapColor === 'gray' ? 'gray' : 'color';
  }

  /* Operator names are proper nouns: only the two generic entries are worded. */
  _syncTheme() {
    const el = this._el('theme');
    if (!el) return;
    const lang = this._lang();
    Array.from(el.options).forEach((opt) => {
      if (opt.value === THEME_DEFAULT) opt.textContent = t(lang, 'themeHa');
      else if (opt.value === THEME_OPERATOR) opt.textContent = t(lang, 'themeOperator');
      else opt.textContent = THEMES[opt.value].name;
    });
    const want = themeKey(this._config.theme);
    const cur = this._themeIds().indexOf(want) >= 0 ? want : THEME_DEFAULT;
    if (!this._isEditing(el)) el.value = cur;
    const design = this._el('design');
    if (design) {
      Array.from(design.options).forEach((opt) => {
        opt.textContent = t(lang, DESIGN_NAMES[opt.value]);
      });
      const id = this._designIds().indexOf(this._config.design) >= 0 ? this._config.design : DESIGN_TABLE;
      if (!this._isEditing(design)) design.value = id;
    }
    this._syncMapColor();
    const hb = this._el('headerBadges');
    if (hb && !this._isEditing(hb)) hb.checked = this._config.headerBadges === true;
  }

  _syncTexts() {
    const lang = this._lang();
    this._syncLang();
    this._syncTheme();
    const set = (id, text) => {
      const el = this._el(id);
      if (el) el.textContent = text;
    };
    set('lblLang', t(lang, 'langLabel'));
    set('lblTheme', t(lang, 'themeLabel'));
    set('lblHeaderBadges', t(lang, 'headerBadgesLabel'));
    set('hintTheme', t(lang, 'themeHint'));
    set('lblDesign', t(lang, 'designLabel'));
    set('hintDesign', t(lang, this._designHint()));
    set('lblMapColor', t(lang, 'mapColorLabel'));
    set('hintMapColor', t(lang, 'mapColorHint'));
    set('lblApiKey', t(lang, 'apiKeyLabel'));
    set('hintApiKey', t(lang, 'apiKeyHint'));
    set('apiKeyOkText', t(lang, 'apiKeyOk'));
    set('apiKeyEdit', t(lang, 'apiKeyChange'));
    set('lblName', t(lang, 'nameLabel'));
    set('lblHelyi', t(lang, 'helyiLabel'));
    const modes = this._el('modeSwitches');
    if (modes) modes.setAttribute('aria-label', t(lang, 'editorModes'));
    set('lblCity', t(lang, 'cityLabel'));
    set('lblMinutesAfter', t(lang, 'minutesAfterLabel'));
    set('hintMinutesAfter', t(lang, 'minutesAfterHint', DEFAULT_MINUTES_AFTER));
    set('lblWalkMinutes', t(lang, 'walkMinutesLabel'));
    set('hintWalkMinutes', t(lang, 'walkMinutesHint'));
    this._syncMinutesAfter();
    const key = this._el('apiKey');
    if (key) key.placeholder = t(lang, 'apiKeyPlaceholder');
    this._syncKeyReveal();
    const name = this._el('name');
    if (name) name.placeholder = t(lang, 'namePlaceholder');
    this._syncErr();
  }

  _syncMode() {
    const mode = this._mode();
    const mav = this._el('mav');
    const volan = this._el('volan');
    const helyi = this._el('helyi');
    if (mav && !this._isEditing(mav)) mav.checked = mode === 'mav';
    if (volan && !this._isEditing(volan)) volan.checked = mode === 'volan';
    if (helyi && !this._isEditing(helyi)) helyi.checked = mode === 'helyi';
    const wrap = this._el('cityWrap');
    if (wrap) wrap.style.display = mode === 'helyi' ? '' : 'none';
    if (mode === 'helyi') this._fillCities();
    const copy = this._modeCopy(mode);
    const hint = this._el('modeHint');
    if (hint) hint.textContent = copy.hint;
    const lblStop = this._el('lblStop');
    if (lblStop) lblStop.textContent = copy.stop;
    const lblDest = this._el('lblDest');
    if (lblDest) lblDest.textContent = copy.dest;
    const q = this._el('q');
    if (q && !this._isEditing(q) && !this._config.stopName) q.placeholder = copy.originPh;
    const dq = this._el('dq');
    if (dq && !this._isEditing(dq) && !this._config.destName) dq.placeholder = copy.destPh;
    this._syncApiKeyVisibility();
    this._paintFav();
  }

  _paintFav() {
    const fav = this._el('fav');
    if (!fav) return;
    const mode = this._mode();
    const custom = Array.isArray(this._config.favorites) ? this._config.favorites : null;
    const list = (custom || DEFAULT_FAVORITES[mode] || []).filter((f) => f && f.id && f.name);
    const shown = (!custom && mode === 'all') ? BkkLib.collapseSameNameStops(list) : list;
    /* The same chips stay, so the pressed one keeps the focus. */
    const signature = JSON.stringify(shown);
    if (fav.dataset.shown === signature) return;
    fav.dataset.shown = signature;
    fav.innerHTML = '';
    shown.forEach((f) => {
      const b = document.createElement('button');
      b.className = 'chip';
      b.type = 'button';
      b.textContent = String(f.name).split(' / ')[0];
      b.addEventListener('click', () => this._pickStop(f, 'origin'));
      fav.appendChild(b);
    });
  }

  _onModeToggle(which) {
    const mavOn = !!(this._el('mav') && this._el('mav').checked);
    const volanOn = !!(this._el('volan') && this._el('volan').checked);
    const helyiOn = !!(this._el('helyi') && this._el('helyi').checked);
    let mav = mavOn;
    let volan = volanOn;
    let helyi = helyiOn;
    if (which === 'mav' && mav) { volan = false; helyi = false; }
    if (which === 'volan' && volan) { mav = false; helyi = false; }
    if (which === 'helyi' && helyi) { mav = false; volan = false; }
    if (this._el('mav')) this._el('mav').checked = mav;
    if (this._el('volan')) this._el('volan').checked = volan;
    if (this._el('helyi')) this._el('helyi').checked = helyi;
    const q = this._el('q');
    const dq = this._el('dq');
    if (q) q.value = '';
    if (dq) dq.value = '';
    const hits = this._el('hits');
    const destHits = this._el('destHits');
    if (hits) hits.innerHTML = '';
    if (destHits) destHits.innerHTML = '';
    this._cancelSearches();
    this._dropDestLoad();
    this._cache = {};
    this._keepAutoTitle();
    this._emit(Object.assign({
      mav: mav,
      volan: volan,
      helyi: helyi,
      city: helyi ? (this._config.city || '') : '',
    }, this._noStops()));
    this._syncMode();
    this._syncStopLabel();
    this._syncDestLabel();
  }

  async _fillCities() {
    const sel = this._el('city');
    if (!sel || this._isEditing(sel)) return;
    const seq = this._cityLoad.bump();
    try {
      const idx = await this._ctx.indexes().city();
      if (this._cityLoad.stale(seq)) return;
      const ops = (idx.ops || []).slice().sort((a, b) => a.name.localeCompare(b.name, 'hu'));
      const cur = this._config.city || '';
      const lang = this._lang();
      /* The placeholder option is worded too: a language switch redraws. */
      const signature = lang + ':' + ops.map((o) => o.id).join('|');
      if (sel.dataset.ops === signature && sel.options.length > 1) {
        /* No city picks the placeholder: Local switched off and on again
           has none, and the old one left showing could not be picked. */
        if (sel.value !== cur) sel.value = cur;
        return;
      }
      const ph = t(lang, 'cityPlaceholder');
      sel.innerHTML = `<option value="">${BkkLib.esc(ph)}</option>` + ops.map((o) => (
        `<option value="${BkkLib.esc(o.id)}">${BkkLib.esc(o.name)}</option>`
      )).join('');
      sel.dataset.ops = signature;
      if (cur) sel.value = cur;
    } catch (err) {
      if (this._cityLoad.stale(seq)) return;
      this._error(err);
    }
  }

  /* An error is kept as thrown and worded in the editor's language, now
     and after a language switch. */
  _error(err) {
    this._lastErr = err || '';
    this._syncErr();
  }

  _syncErr() {
    const el = this._el('err');
    const text = this._lastErr ? errText(this._lang(), this._lastErr) : '';
    if (el && el.textContent !== text) el.textContent = text;
  }

  /* undefined in a patch removes the key, so a new pick leaves nothing of
     the old stop (coordinates, kind) behind in the card's YAML. */
  _emit(patch) {
    const cfg = Object.assign({}, this._config, patch);
    Object.keys(patch || {}).forEach((k) => { if (patch[k] === undefined) delete cfg[k]; });
    this._config = cfg;
    this.dispatchEvent(new CustomEvent('config-changed', {
      bubbles: true,
      composed: true,
      detail: { config: cfg },
    }));
  }

  /* One lookup at a time: a search typed while the hass setter's lookup
     runs waits for that one instead of starting a second (and a second
     _loadDests). */
  _fillKey() {
    if (!this._fillKeyP) {
      this._fillKeyP = this._fillKeyRun().finally(() => { this._fillKeyP = null; });
    }
    return this._fillKeyP;
  }

  async _fillKeyRun() {
    if (this._keyless()) return;
    this._loadingKey = true;
    try {
      const key = await BkkLib.apiKeyFromDashboard(this._hass);
      if (key && !this._ownApiKey() && !this._userEditedKey) {
        /* Kept in memory, like the card's own borrowed key: the card reads
           the sibling's key again at runtime, so nothing needs saving here. */
        this._borrowedKey = key;
        /* A keyless list ("all" mode) loaded meanwhile lacks the BKK stops. */
        const stopId = this._config.stopId;
        if (stopId && this._destsStale(stopId)) this._loadDests();
        await this._probeKey();
      }
    } finally {
      this._loadingKey = false;
    }
  }

  async _probeKey() {
    const mode = this._mode();
    if (mode === 'volan' || mode === 'helyi') {
      this._syncApiKey();
      return;
    }
    const access = this._keyAccess();
    if (!access) {
      this._keyOk = false;
      /* No access is no answer about a key: the one that comes back is
         probed again, not taken as already refused. */
      this._probedKey = '';
      this._syncApiKey();
      return;
    }
    if (this._probingKey) return;
    if (this._probedKey === access && (this._keyOk != null || Date.now() < this._probeRetryAt)) {
      this._syncApiKey();
      return;
    }
    this._probingKey = true;
    this._probedKey = access;
    try {
      const result = await BkkLib.probeApiKey(this._apiKey());
      if (this._keyAccess() !== access) return;
      const unreached = !result.ok && result.code === 'errApiKeyProbe';
      this._keyOk = unreached ? null : !!result.ok;
      this._probeRetryAt = unreached ? Date.now() + this._probeRetryMs : 0;
      this._syncApiKey();
      if (!result.ok && result.code) this._error(codedError(result.code));
      else if (result.ok) this._error('');
    } finally {
      this._probingKey = false;
      const latest = this._keyAccess();
      if (latest && latest !== this._probedKey) this._probeKey();
    }
  }

  async _search(q, which) {
    const box = this._el(which === 'dest' ? 'destHits' : 'hits');
    if (!box) return;
    if (which === 'dest') {
      this._paintDestHits(q);
      return;
    }
    /* A cleared or too short query also cancels the search still running.
       A local card lists its city's stops without one; the national
       networks are too big for that, so they say what to type. */
    const seq = this._stopSearch.bump();
    const wholeCity = this._mode() === 'helyi' && !!this._config.city;
    if (!wholeCity && (!q || q.length < 2)) {
      box.innerHTML = '<span class="hint">' + BkkLib.esc(t(this._lang(), 'stopTypeHint')) + '</span>';
      return;
    }
    try {
      this._error('');
      if (!this._hasFutar() && !this._userEditedKey) await this._fillKey();
      if (this._stopSearch.stale(seq)) return;
      /* No key on the card, in the integration or on a sibling card: say
         so, instead of "no stops found" for a search that never ran. */
      if (!this._hasFutar() && this._needsKey()) {
        box.innerHTML = '';
        this._error(codedError('errNoApiKey'));
        return;
      }
      const mode = this._mode();
      const hits = await BkkLib.searchStops(this._ctx.indexes(), this._apiKey(), q, mode, this._config.city);
      if (this._stopSearch.stale(seq)) return;
      if (!hits.length) {
        box.innerHTML = '<span class="hint">' + BkkLib.esc(this._modeCopy(mode).empty) + '</span>';
        return;
      }
      box.innerHTML = hits.map((s) => (
        `<button class="hit" type="button" data-id="${BkkLib.esc(s.id)}">${BkkLib.esc(s.label || s.name)}</button>`
      )).join('');
      box.querySelectorAll('.hit').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-id');
          const st = hits.find((h) => h.id === id);
          if (st) this._pickStop(st, which);
        });
      });
    } catch (err) {
      if (this._stopSearch.stale(seq)) return;
      this._error(err);
    }
  }

  /* Rank the reachable destinations by how much of the query they share, so an
     unreachable search still ends with something usable. */
  _suggestDests(f) {
    const dests = this._dests || [];
    if (!dests.length) return [];
    if (!f || f.length < 3) return dests.slice(0, 6);
    const grams = new Set();
    for (let i = 0; i + 3 <= f.length; i++) grams.add(f.slice(i, i + 3));
    const scored = dests.map((d) => {
      const fold = BkkLib.fold(d.name);
      let score = 0;
      grams.forEach((g) => { if (fold.indexOf(g) >= 0) score += 1; });
      return { d, score };
    }).filter((x) => x.score > 0);
    scored.sort((a, b) => b.score - a.score);
    const picked = scored.slice(0, 6).map((x) => x.d);
    return picked.length ? picked : dests.slice(0, 6);
  }

  _paintDestHits(q) {
    const box = this._el('destHits');
    if (!box) return;
    const copy = this._modeCopy(this._mode());
    if (!this._config.stopId) {
      box.innerHTML = '<span class="hint">' + BkkLib.esc(copy.destNeedOrigin) + '</span>';
      return;
    }
    if (this._destsLoading && !this._destsShown()) {
      box.innerHTML = '<span class="hint">' + BkkLib.esc(t(this._lang(), 'destLoading')) + '</span>';
      return;
    }
    /* A list loaded for another mode or city is not this one's, whatever
       is left of it after a failed load. */
    if (!this._dests.length || this._loadedScope !== this._destScope()) {
      box.innerHTML = '<span class="hint">' + BkkLib.esc(copy.destNone) + '</span>';
      return;
    }
    const f = BkkLib.fold(q || '');
    const rank = BkkLib.nameSearch(q || '');
    const hits = f
      ? this._dests.map((d) => ({ d, at: rank(d.name) })).filter((x) => x.at >= 0)
        .sort((a, b) => a.at - b.at).map((x) => x.d)
      : this._dests;
    if (!hits.length) {
      /* A stop can exist and still be unreachable from this origin, so name a
         few destinations that do have a direct service. */
      const alts = this._suggestDests(f);
      const msg = alts.length
        ? t(this._lang(), 'destEmptySuggest', alts.map((d) => d.name).join(', '))
        : copy.destEmpty;
      box.innerHTML = '<span class="hint">' + BkkLib.esc(msg) + '</span>';
      return;
    }
    const shown = hits.slice(0, 50);
    box.innerHTML = shown.map((s) => (
      `<button class="hit" type="button" data-key="${BkkLib.esc(s.key)}">${BkkLib.esc(s.name)}</button>`
    )).join('');
    box.querySelectorAll('.hit').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-key');
        const st = this._dests.find((d) => d.key === key);
        if (!st) return;
        this._pickStop(st, 'dest');
      });
    });
  }

  async _loadDests() {
    if (!this._config.stopId) return;
    if (!this._canLoadDests()) return;
    const stopId = this._config.stopId;
    const access = this._keyAccess();
    const scope = this._destScope();
    const seq = this._destLoad.bump();
    this._destsLoading = true;
    this._loadingStop = stopId;
    this._loadingScope = scope;
    this._failedStop = '';
    const box = this._el('destHits');
    if (box && !this._destsShown()) box.innerHTML = '<span class="hint">' + BkkLib.esc(t(this._lang(), 'destLoading')) + '</span>';
    try {
      this._error('');
      const idx = await BkkLib.reachableDests(
        this._ctx.indexes(),
        this._apiKey(),
        this._cache,
        { id: this._config.stopId, name: this._config.stopName, lat: this._config.stopLat, lon: this._config.stopLon },
        this._mode(),
        this._config.city,
      );
      /* Accepted for the stop, mode and city it was asked for only. */
      if (this._destLoad.stale(seq) || this._config.stopId !== stopId
          || this._destScope() !== scope) return;
      const sameList = this._loadedStop === stopId && this._loadedScope === scope
        && this._loadedAccess === access;
      this._loadedStop = stopId;
      this._loadedScope = scope;
      this._loadedAccess = access;
      /* FUTÁR's part failed (lib reachableDests): the GTFS destinations are
         offered, and the list counts as stale DEST_RETRY_MS later (longer
         after each partial load in a row), as a failed load is tried again
         then. */
      this._loadedPartials = idx.partial ? (sameList && this._loadedPartialAt ? this._loadedPartials + 1 : 1) : 0;
      this._loadedPartialAt = idx.partial ? Date.now() : 0;
      /* Done before the paint below, or it repaints the loading hint. */
      this._destsLoading = false;
      this._loadingStop = '';
      this._dests = idx.dests || [];
      this._destRoutes = idx.destRoutes || {};
      /* Reachable routes are what runs in the next few hours: at night the
         night bus stands in for the day lines. Opening the editor must not
         rewrite (and dirty) a configured card with them, so only a card
         without routes is filled; a destination pick sets its own. */
      const cur = this._config.routeIds || [];
      const saved = this._config.destKey ? this._savedDestRoutes() : null;
      if (saved && !cur.length) this._emit({ routeIds: destRouteIds(saved, this._mode()) });
      const dq = this._el('dq');
      this._paintDestHits(dq ? dq.value.trim() : '');
    } catch (err) {
      if (this._destLoad.stale(seq)) return;
      this._loadedStop = '';
      this._failedStop = stopId;
      this._failedAccess = this._keyAccess();
      this._failedAt = Date.now();
      this._error(err);
      if (box) box.innerHTML = '';
    } finally {
      if (!this._destLoad.stale(seq)) {
        this._destsLoading = false;
        this._loadingStop = '';
      }
    }
  }

  /* What a pick knows of a stop: its id, coordinates and kind replace the
     old stop's, or clear them. Hand-written stopLat / destKind left over from
     an earlier stop would otherwise keep placing pins and Transitous
     lookups there, and the planner's swap needs destStopId. */
  _stopPatch(stop, prefix) {
    const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
    const lat = num(stop && stop.lat);
    const lon = num(stop && stop.lon);
    const both = lat !== undefined && lon !== undefined;
    return {
      [`${prefix}Lat`]: both ? lat : undefined,
      [`${prefix}Lon`]: both ? lon : undefined,
      [`${prefix}Kind`]: (stop && stop.kind) ? String(stop.kind) : undefined,
    };
  }

  /* Both stops gone (mode or city change). */
  _noStops() {
    return Object.assign({
      stopId: '',
      stopName: '',
      destKey: '',
      destName: '',
      destStopId: undefined,
      routeIds: [],
    }, this._stopPatch(null, 'stop'), this._stopPatch(null, 'dest'));
  }

  /* The hop card's title names the pair it was set up for. */
  _autoName() {
    return true;
  }

  _pairTitle(stopName, destName) {
    return stopName && destName ? `${stopName} \u2192 ${destName}` : '';
  }

  /* A title the editor wrote (or one reading just like it) follows the
     next pair; a title the user typed stays. */
  _titleIsAuto(name) {
    if (!name) return true;
    if (this._autoTitle && name === this._autoTitle) return true;
    return name === this._pairTitle(this._config.stopName, this._config.destName);
  }

  /* The old pair's title, if the editor wrote it, is replaced once the
     next pair is picked: remembered here, before the pair is cleared and
     _titleIsAuto can no longer tell it from a typed one. */
  _keepAutoTitle() {
    if (this._config.name && this._titleIsAuto(this._config.name)) this._autoTitle = this._config.name;
  }

  /* The routes of the configured destination. A town's bus station is
     saved under its town-prefixed key ("győr, autóbusz-állomás", see
     _pickStop) while the list keys its routes "aut all": both are tried. */
  _savedDestRoutes() {
    const routes = this._destRoutes || {};
    const key = this._config.destKey;
    const name = this._config.destName || '';
    if (routes[key]) {
      /* "Kertváros vasútállomás" saved under the key it shares with
         "Kertváros" (gtfsReachableDests) has a key of its own there. */
      const whole = BkkLib.wholeFold(name);
      const named = (d) => !!d && !!whole && BkkLib.wholeFold(d.name) === whole;
      const dests = this._dests || [];
      const other = named(dests.find((d) => d && d.key === key)) ? null : dests.find((d) => named(d) && routes[d.key]);
      return routes[other ? other.key : key];
    }
    if (!name) return null;
    const hit = (this._dests || []).find((d) => d && d.key && BkkLib.norm(d.name) === BkkLib.norm(name));
    const listKey = (hit && hit.key) || BkkLib.placeNameKey({ name }) || BkkLib.norm(name);
    return (listKey && routes[listKey]) || null;
  }

  _pickStop(stop, which) {
    this._cancelSearches();
    /* The pressed hit goes with its list: whoever had the focus on it finds
       it on the picked name (the search field would open its list again). */
    const inList = (list) => !!(list && list.querySelector(':focus'));
    const toPicked = (id) => { const el = this._el(id); if (el) el.focus({ preventScroll: true }); };
    if (which === 'dest') {
      const box = this._el('destHits');
      const dq = this._el('dq');
      const focused = inList(box);
      if (box) box.innerHTML = '';
      if (dq) dq.value = stop.label || stop.name;
      const listKey = stop.key || BkkLib.norm(stop.name);
      /* FUTÁR keys every town's bus station as "aut all": a key without its
         town matches all of them, so a named town stays in the key (as the
         planner's _pickDest does); the routes are looked up by the list key. */
      const key = BkkLib.splitCityPrefix(stop.name || '') ? BkkLib.norm(stop.name) : listKey;
      const patch = Object.assign({
        destKey: key,
        destName: stop.name,
        destStopId: stop.id ? String(stop.id) : undefined,
        routeIds: destRouteIds(this._destRoutes[listKey] || this._destRoutes[key] || [], this._mode()),
      }, this._stopPatch(stop, 'dest'));
      if (this._autoName() && this._config.stopName && this._titleIsAuto(this._config.name || '')) {
        patch.name = this._pairTitle(this._config.stopName, stop.name);
        this._autoTitle = patch.name;
      }
      this._emit(patch);
      this._syncName();
      this._syncDestLabel();
      if (focused) toPicked('destPicked');
      return;
    }
    const box = this._el('hits');
    const q = this._el('q');
    const focused = inList(box);
    if (box) box.innerHTML = '';
    if (q) q.value = stop.label || stop.name;
    this._keepAutoTitle();
    this._cache = {};
    this._dests = [];
    this._destRoutes = {};
    this._loadedStop = '';
    const patch = Object.assign({}, this._noStops(), {
      stopId: stop.id,
      stopName: stop.name,
    }, this._stopPatch(stop, 'stop'));
    this._emit(patch);
    this._syncStopLabel();
    this._syncDestLabel();
    const dq = this._el('dq');
    if (dq) dq.value = '';
    if (focused) toPicked('stopPicked');
    /* setConfig, called after config-changed, loads destinations once. */
  }
}
