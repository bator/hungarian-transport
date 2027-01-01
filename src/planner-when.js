/* The planner's time wheels: a small panel over the card, opened by the
   departure or the arrival time on the ticket. Day, hour and minute, each a
   list that snaps to its middle row; nothing changes until Done or Now.
   The card owns the clock and the plan, and hands in the days and the time
   to start from. */
import { pad2 } from './config.js';
import { t } from './i18n.js';
import { BkkLib } from './lib/core.js';

const ROW = 36;
const WHEEL_H = 150;
/* A typed "1" waits this long for the "8". */
const TYPED_MS = 900;
const STEP = 5;

/* The next five-minute mark, where the wheels can stand. */
export const nextMark = (ms) => Math.ceil(ms / (STEP * 60000)) * STEP * 60000;

const listHtml = (key, name, options) => `<div class="wp-c" data-c="${key}" role="listbox" tabindex="0" aria-label="${BkkLib.esc(name)}">${
  options.map((o, i) => `<span role="option" id="wp-${key}-${i}" aria-selected="false">${BkkLib.esc(o.label)}</span>`).join('')}</div>`;

export class WhenWheels {
  /* `days` are { value, label }, `start` is { ymd, min }; `on` has change(),
     done(), now() and close(toButton). */
  constructor(host, { lang, title, days, start, on }) {
    this._on = on;
    this._typed = { text: '', at: 0 };
    const hours = Array.from({ length: 24 }, (_x, h) => ({ value: h, label: pad2(h) }));
    const minutes = Array.from({ length: 60 / STEP }, (_x, i) => ({ value: i * STEP, label: pad2(i * STEP) }));
    const el = document.createElement('div');
    el.className = 'wp';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', title);
    el.innerHTML = `<div class="wp-w">${listHtml('day', t(lang, 'plannerDay'), days)}${listHtml('hour', t(lang, 'plannerHour'), hours)}${
      listHtml('minute', t(lang, 'plannerMinute'), minutes)}</div>`
      + `<div class="wp-b"><button type="button" class="wp-now">${BkkLib.esc(t(lang, 'plannerNow'))}</button>`
      + `<button type="button" class="wp-ok">${BkkLib.esc(t(lang, 'plannerEditDone'))}</button></div>`;
    host.appendChild(el);
    this.el = el;
    const first = {
      day: Math.max(0, days.findIndex((d) => d.value === start.ymd)),
      hour: Math.floor(start.min / 60),
      minute: Math.floor((start.min % 60) / STEP),
    };
    this._cols = {};
    [['day', days], ['hour', hours], ['minute', minutes]].forEach(([key, options]) => this._bind(key, options, first[key]));
    el.querySelector('.wp-now').addEventListener('click', () => on.now());
    el.querySelector('.wp-ok').addEventListener('click', () => on.done());
    el.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      on.close(true);
    });
    /* A tap anywhere else, or tabbing on, leaves the time as it was. The
       ticket's own time buttons decide for themselves. */
    const own = (x) => x === el || (x.hasAttribute && x.hasAttribute('data-set') && x.getRootNode() === el.getRootNode());
    this._away = (ev) => { if (!ev.composedPath().some(own)) on.close(false); };
    document.addEventListener('pointerdown', this._away, true);
    el.addEventListener('focusout', (ev) => { if (ev.relatedTarget && !el.contains(ev.relatedTarget) && !own(ev.relatedTarget)) on.close(false); });
  }

  _bind(key, options, index) {
    const list = this.el.querySelector(`[data-c="${key}"]`);
    const col = { list, options, index: -1 };
    this._cols[key] = col;
    this._pick(col, index, true);
    list.addEventListener('scroll', () => this._pick(col, Math.round(list.scrollTop / ROW), false), { passive: true });
    list.addEventListener('click', (ev) => {
      const i = [...list.children].indexOf(ev.target);
      if (i >= 0) this._pick(col, i, true);
    });
    /* One notch of a mouse wheel is one row, not the three it would scroll. */
    let turned = 0;
    list.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      turned += ev.deltaMode ? ev.deltaY * ROW : ev.deltaY;
      if (Math.abs(turned) < ROW) return;
      this._pick(col, col.index + Math.sign(turned), true);
      turned = 0;
    }, { passive: false });
    list.addEventListener('keydown', (ev) => this._onKey(col, ev));
  }

  _onKey(col, ev) {
    const to = {
      ArrowDown: col.index + 1, ArrowUp: col.index - 1, PageDown: col.index + 3, PageUp: col.index - 3, Home: 0, End: col.options.length - 1,
    }[ev.key];
    if (to !== undefined) {
      ev.preventDefault();
      this._pick(col, to, true);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      this._on.done();
    } else if (ev.key.length === 1 && ev.key !== ' ' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const now = Date.now();
      const typed = this._typed;
      typed.text = typed.col === col && now - typed.at < TYPED_MS ? typed.text + ev.key.toLowerCase() : ev.key.toLowerCase();
      typed.at = now;
      typed.col = col;
      const find = (text) => col.options.findIndex((o) => o.label.toLowerCase().startsWith(text));
      let i = find(typed.text);
      /* No hour starts with a 7: the one it means is 07. */
      if (i < 0) i = find(`0${typed.text}`);
      if (i >= 0) this._pick(col, i, true);
    }
  }

  _pick(col, to, scroll) {
    const index = Math.min(col.options.length - 1, Math.max(0, to));
    if (scroll) col.list.scrollTop = index * ROW;
    if (index === col.index) return;
    const old = col.list.children[col.index];
    if (old) old.setAttribute('aria-selected', 'false');
    col.index = index;
    col.list.children[index].setAttribute('aria-selected', 'true');
    col.list.setAttribute('aria-activedescendant', col.list.children[index].id);
    if (this._cols.minute && this._cols.minute.index >= 0) this._on.change();
  }

  get value() {
    const at = (key) => this._cols[key].options[this._cols[key].index].value;
    return { ymd: at('day'), min: at('hour') * 60 + at('minute') };
  }

  focus() { this._cols.hour.list.focus({ preventScroll: true }); }

  /* Under its time, their right edges in line, and inside the card. */
  place(button) {
    const at = button.getBoundingClientRect();
    const box = this.el.offsetParent ? this.el.offsetParent.getBoundingClientRect() : at;
    this.el.style.top = `${Math.round(at.bottom - box.top + 6)}px`;
    const room = box.width - this.el.getBoundingClientRect().width;
    this.el.style.right = `${Math.max(0, Math.round(Math.min(box.right - at.right, room)))}px`;
  }

  remove() {
    document.removeEventListener('pointerdown', this._away, true);
    this.el.remove();
  }
}

const INK = 'var(--primary-text-color)';
const SUB = 'var(--secondary-text-color)';

export const WHEN_CSS = `
  /* Over the cards that follow this one, under Home Assistant's header. */
  :host(.when-open) { position: relative; z-index: 1; }
  ha-card.is-planner.tk-cp .wrap { position: relative; }
  .wp { position: absolute; z-index: 950; box-sizing: border-box; width: 232px; max-width: 100%; padding: 0 10px; border-radius: 14px; color: ${INK};
    background: var(--ha-dialog-surface-background, var(--card-background-color, #fff)); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
    font-variant-numeric: tabular-nums; }
  ha-card.tk-dark .wp { background: linear-gradient(rgba(255, 255, 255, 0.075), rgba(255, 255, 255, 0.075)), var(--primary-background-color, #111); }
  .wp-w { position: relative; display: grid; grid-template-columns: 1.5fr 1fr 1fr; }
  .wp-w::before { content: ''; position: absolute; left: 0; right: 0; top: ${(WHEEL_H - ROW) / 2}px; height: ${ROW}px; border-radius: 8px;
    background: rgba(127, 127, 127, 0.18); }
  .wp-c { position: relative; box-sizing: border-box; height: ${WHEEL_H}px; padding: ${(WHEEL_H - ROW) / 2}px 0; overflow-y: auto; overscroll-behavior: contain;
    scroll-snap-type: y mandatory; scrollbar-width: none; text-align: center; cursor: pointer; border-radius: 8px;
    -webkit-mask: linear-gradient(transparent, #000 32%, #000 68%, transparent); mask: linear-gradient(transparent, #000 32%, #000 68%, transparent); }
  .wp-c::-webkit-scrollbar { display: none; }
  .wp-c:focus { outline: none; }
  .wp-c span { display: block; height: ${ROW}px; line-height: ${ROW}px; scroll-snap-align: center; font-size: 17px; color: ${SUB}; white-space: nowrap;
    user-select: none; -webkit-user-select: none; }
  .wp-c[data-c="day"] span { font-size: 15px; }
  .wp-c span[aria-selected="true"] { color: ${INK}; font-weight: 700; }
  .wp-c:focus-visible span[aria-selected="true"] { border-radius: 8px; outline: 2px solid var(--ht-ac); outline-offset: -2px; }
  .wp-b { display: flex; justify-content: space-between; border-top: 1px solid var(--divider-color); }
  .wp-b button { height: 44px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: inherit; cursor: pointer; font: inherit; font-size: 15px;
    font-weight: 500; }
  .wp-b .wp-ok { font-weight: 700; color: var(--ht-ac); }
  .wp-b button:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: -4px; }
`;
