/* The coupons before both stops are picked: the same ticket, not filled in
   yet. Two fields beside the coupons' rail, and under the tear the user's
   frequent stops or what a search found. Markup and styles; the planner card
   owns the fields and what a tap does. */
import { t } from './i18n.js';
import { BkkLib } from './lib/core.js';
import { BORDER, INK, SUB } from './planner-quiet.js';

const esc = (s) => BkkLib.esc(s);
const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/* Whose stop it is, in a word; "" for a place on the map. */
export function stopOwner(stop, lang) {
  const own = { mav: 'MÁV', volan: 'Volán', bkk: 'BKK', city: t(lang, 'helyiLabel') };
  return own[BkkLib.stopIdFamily(stop)] || '';
}

/* A name with the typed text marked in it, accents and case aside. */
export function markHtml(name, q) {
  const text = String(name || '').normalize('NFC');
  const want = fold(String(q || '').trim());
  /* Letter by letter, so that a place in the folded text is one in the name. */
  const at = want && [...text].every((ch) => fold(ch).length === ch.length) ? fold(text).indexOf(want) : -1;
  if (at < 0) return esc(text);
  return `${esc(text.slice(0, at))}<mark>${esc(text.slice(at, at + want.length))}</mark>${esc(text.slice(at + want.length))}`;
}

/* A search's hit: the name, and what it is at the other end of the line. */
export function hitHtml(stop, q, lang, more) {
  const kind = stop.kind === 'address' ? t(lang, 'plannerAddress') : stop.kind === 'place' ? t(lang, 'plannerPlace') : stopOwner(stop, lang);
  const tail = [more, kind].filter(Boolean).join(', ');
  return `<span>${markHtml(stop.label || stop.name, q)}</span>${tail ? `<small>${esc(tail)}</small>` : ''}`;
}

const FIELD = 'ha-card.tk-cp .plan .place';
export const BLANK_CSS = `
  ha-card.tk-cp .plan .route { grid-template-columns: 12px minmax(0, 1fr); column-gap: 10px; padding: 0; }
  ha-card.tk-cp #pswap { display: none; }
  ha-card.tk-cp .rail { padding: 15px 0 16px; }
  ha-card.tk-cp .rail .dot { width: 11px; height: 11px; border: 2px solid ${SUB}; background: none; }
  ha-card.tk-cp .rail .line { border-left: 3px solid var(--divider-color); opacity: 1; margin: 0; }
  ha-card.tk-cp .route:has(#pstop.show) .dot.from, ha-card.tk-cp .route:has(#pdest.show) .dot.to { border-color: ${INK}; }
  ha-card.tk-cp .places { gap: 6px; }
  ${FIELD} { position: relative; }
  /* An empty field asks in its own text; once in use, which one it is stands
     above what is typed or picked. */
  ${FIELD} .label { position: absolute; z-index: 1; left: 13px; top: 4px; margin: 0; color: ${SUB}; font-size: 11px; font-weight: 500; line-height: 14px;
    letter-spacing: 0; text-transform: none; pointer-events: none; }
  ${FIELD}:has(> input:placeholder-shown:not(:focus, .compact-hide)) .label { width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  ${FIELD} :is(input:is(:focus, :not(:placeholder-shown)), .picked) { padding-top: 15px; }
  ${FIELD} :is(input, .picked) { height: 42px; border: 0; border-radius: 8px; background: rgba(127, 127, 127, 0.16); color: ${INK};
    font-size: 19px; letter-spacing: -0.01em; text-overflow: ellipsis; }
  ${FIELD} .picked { font-weight: 700; padding-right: 44px; }
  ${FIELD} input:not(.compact-hide) ~ :is(.picked, .pclr) { display: none; }
  ${FIELD} :is(input:focus, .picked:focus-visible), .plan.blank .place.on :is(input, .picked) {
    outline: 2px solid transparent; box-shadow: inset 0 0 0 2px var(--ht-ac); }
  .pclr { display: none; }
  ha-card.tk-cp .plan .picked.show ~ .pclr { position: absolute; right: 5px; top: 5px; width: 32px; height: 32px; display: grid; place-items: center;
    padding: 0; border: 0; border-radius: 6px; background: none; color: ${SUB}; cursor: pointer; }
  .pclr svg { width: 18px; height: 18px; fill: currentColor; }
  .pclr:focus-visible { outline: 2px solid var(--ht-ac); }
  @media (hover: hover) { ha-card.tk-cp .plan .pclr:hover { color: ${INK}; } }

  .plan .stub { display: none; }
  .plan.blank { gap: 0; }
  .plan.blank:not(.more) .when { display: none; }
  .plan.blank .when { margin-top: 10px; }
  ha-card.tk-cp .plan.blank:not(.more) { margin-bottom: 0; }
  ha-card.tk-cp .plan.blank .route { padding: 14px 16px; background: var(--tk-bg); border: ${BORDER} solid var(--tk-line); border-radius: var(--tk-r); }
  ha-card.tk-cp .plan.blank .route:has(+ .stub:not([hidden])) { padding-bottom: 8px; border-bottom: 0; border-radius: var(--tk-r) var(--tk-r) 0 0; }
  .plan.blank .stub:not([hidden]) { display: block; }
  .plan.blank .stub > .tq-pc { padding: 4px 16px 14px; border-bottom-width: ${BORDER}; border-radius: 0 0 var(--tk-r) var(--tk-r); }
  .plan.blank .stub [hidden] { display: none; }
  .plan.blank .suggest { margin: 0; }
  .plan.blank .suggest-stop { align-items: baseline; gap: 6px; height: 34px; padding: 0 11px; border: 0; border-radius: 8px;
    background: rgba(127, 127, 127, 0.16); color: ${INK}; font-size: 15px; font-weight: 500; line-height: 34px; text-align: left; }
  .plan.blank .suggest-near { align-items: center; }
  .plan.blank .suggest-near ha-icon { --mdc-icon-size: 16px; }
  .plan.blank .suggest-stop:focus-visible, .plan.blank .hit:focus-visible { outline: 2px solid var(--ht-ac); outline-offset: -2px; }
  @media (hover: hover) { .plan.blank .suggest-stop:hover { background: rgba(127, 127, 127, 0.28); } }
  .plan.blank :is(.suggest-stop, .hit) small { font-size: 12px; font-weight: 400; color: ${SUB}; }
  .plan.blank .list { max-height: 234px; margin: 0; }
  .plan.blank .list .hit { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin: 0; padding: 9px 0; border-radius: 0;
    background: none; color: ${INK}; font-size: 15px; font-weight: 500; line-height: 1.3; }
  .plan.blank .list .hit + .hit { border-top: 1px solid var(--divider-color); }
  .plan.blank .hit span { min-width: 0; overflow-wrap: anywhere; }
  .plan.blank .hit small { flex: none; }
  .plan.blank .hit mark { background: none; color: inherit; font-weight: 700; text-decoration: underline 2px var(--ht-ac); text-underline-offset: 3px; }
  @media (hover: hover) { .plan.blank .hit:hover span { text-decoration: underline; text-underline-offset: 3px; } }
  .plan.blank .hint { padding: 4px 0; }
`;
