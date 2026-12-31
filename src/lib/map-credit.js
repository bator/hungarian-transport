import { resolveLang, t } from '../i18n.js';

/* The maps' credit line, kept out of the way: without Leaflet's own name
   (its licence ships beside it, dist/leaflet), and folded into an "i"
   button once it has been read. The credit of the map's data has to stay
   within reach: OpenStreetMap's guidelines let an interactive map fold it
   away by itself after five seconds, not leave it out
   (osmfoundation.org/wiki/Attribution). That goes for OpenStreetMap
   France's tiles; openstreetmap.org's, which Home Assistant's proxy
   fetches, must not have it behind a toggle at all
   (operations.osmfoundation.org/policies/tiles): the caller unfolds it. */
export const CREDIT_OPEN_MS = 5 * 1000;
/* The mouse crosses from the button to the line within this. */
const CREDIT_LEAVE_MS = 300;

const BUTTON_CSS = 'float:right;clear:none;box-sizing:border-box;width:24px;height:24px;margin:0 6px 6px 0;'
  + 'padding:0;border:0;border-radius:50%;cursor:pointer;pointer-events:auto;'
  + 'font:italic 700 14px/24px Georgia,serif;text-align:center;color:#333;'
  + 'background:rgba(255,255,255,.8);box-shadow:0 1px 3px rgba(0,0,0,.3)';

/* Returns what puts the line back for good. */
export function foldMapCredit(L, map, hass, clock) {
  const control = map && map.attributionControl;
  const line = control && typeof control.getContainer === 'function' ? control.getContainer() : null;
  if (!line) return () => {};
  control.setPrefix(false);
  let button = null;
  let kept = false;
  const folding = clock.setTimeout(() => {
    /* The map is gone. */
    if (!line.parentNode) return;
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'ht-map-credit';
    button.textContent = 'i';
    button.style.cssText = BUTTON_CSS;
    const label = t(resolveLang('', hass), 'mapCredit');
    button.title = label;
    button.setAttribute('aria-label', label);
    const show = (wanted) => {
      const open = wanted || kept;
      const root = line.getRootNode();
      const held = !open && root.activeElement && line.contains(root.activeElement);
      line.style.display = open ? '' : 'none';
      /* A window's Tab loop goes by tabIndex: folded links are not in it. */
      line.querySelectorAll('a').forEach((a) => { a.tabIndex = open ? 0 : -1; });
      if (held) button.focus();
      button.setAttribute('aria-expanded', String(open));
    };
    if (L.DomEvent) L.DomEvent.disableClickPropagation(button);
    /* A mouse opens the line by pointing at the button and keeps it while
       it is on either, so its links can be reached; a tap or a key
       toggles it. A tap's own pointerenter must not open what its click
       would then close. */
    let away = null;
    const point = (on) => (ev) => {
      if (ev.pointerType !== 'mouse') return;
      clock.clearTimeout(away);
      if (on) show(true);
      else away = clock.setTimeout(() => show(false), CREDIT_LEAVE_MS);
    };
    [button, line].forEach((el) => {
      el.addEventListener('pointerenter', point(true));
      el.addEventListener('pointerleave', point(false));
    });
    button.addEventListener('click', (ev) => {
      if (ev.pointerType === 'mouse') return;
      show(line.style.display === 'none');
    });
    /* Both float right: the line opens to the left of the button. */
    line.style.clear = 'none';
    line.parentNode.insertBefore(button, line);
    show(false);
  }, CREDIT_OPEN_MS);
  return () => {
    kept = true;
    clock.clearTimeout(folding);
    if (button) button.remove();
    line.style.display = '';
    line.querySelectorAll('a').forEach((a) => { a.tabIndex = 0; });
  };
}
