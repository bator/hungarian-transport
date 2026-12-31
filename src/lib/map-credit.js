import { resolveLang, t } from '../i18n.js';

/* The maps' credit line, kept out of the way: without Leaflet's own name
   (its licence ships beside it, dist/leaflet), and folded into an "i"
   button once it has been read. The credit of the map's data has to stay
   within reach: OpenStreetMap's guidelines let an interactive map fold it
   away by itself after five seconds, not leave it out
   (osmfoundation.org/wiki/Attribution). */
export const CREDIT_OPEN_MS = 5 * 1000;

const BUTTON_CSS = 'float:right;clear:none;box-sizing:border-box;width:24px;height:24px;margin:0 6px 6px 0;'
  + 'padding:0;border:0;border-radius:50%;cursor:pointer;pointer-events:auto;'
  + 'font:italic 700 14px/24px Georgia,serif;text-align:center;color:#333;'
  + 'background:rgba(255,255,255,.8);box-shadow:0 1px 3px rgba(0,0,0,.3)';

export function foldMapCredit(L, map, hass, clock) {
  const control = map && map.attributionControl;
  const line = control && typeof control.getContainer === 'function' ? control.getContainer() : null;
  if (!line) return;
  control.setPrefix(false);
  clock.setTimeout(() => {
    /* The map is gone. */
    if (!line.parentNode) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ht-map-credit';
    button.textContent = 'i';
    button.style.cssText = BUTTON_CSS;
    const label = t(resolveLang('', hass), 'mapCredit');
    button.title = label;
    button.setAttribute('aria-label', label);
    const show = (open) => {
      line.style.display = open ? '' : 'none';
      button.setAttribute('aria-expanded', String(open));
    };
    if (L.DomEvent) L.DomEvent.disableClickPropagation(button);
    button.addEventListener('click', () => show(line.style.display === 'none'));
    /* Both float right: the line opens to the left of the button. */
    line.style.clear = 'none';
    line.parentNode.insertBefore(button, line);
    show(false);
  }, CREDIT_OPEN_MS);
}
