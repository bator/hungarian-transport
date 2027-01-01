/* Hungarian transport Lovelace cards. Built into dist/hungarian-transport.js
   with `npm run build`; edit these sources, not the bundle. */
import './lib/names.js';
import './lib/alerts.js';
import './lib/futar.js';
import './lib/transitous.js';
import './lib/journey.js';
import './lib/geo.js';
import './lib/dashboard-key.js';
import './lib/gtfs.js';
import './lib/services.js';
import './lib/departures.js';
import './lib/vehicles.js';
import './lib/realtime.js';
import './lib/stop-history.js';
import './lib/rows.js';
import './lib/elvira-rows.js';
import './lib/planner-board.js';
import './lib/train-names.js';
import './lib/board.js';
import './lib/journey-plan.js';
import './lib/ride-map.js';
import './lib/named-stops.js';
import { BKK_PLANNER_TAG, BKK_PLANNER_TAG_ALIAS, CARD_VERSION } from './config.js';
import { BUBI_CARD_TAG, BUBI_EDITOR_TAG, BubiMapCard, BubiMapCardEditor } from './bubi-card.js';
import { BKKHopCardEditor } from './editor.js';
import { BKKHopCard } from './hop-card.js';
import { BkkLib } from './lib/core.js';
import { BKKPlannerCard } from './planner-card.js';
import { BKKPlannerCardEditor } from './planner-editor.js';
import { BKK_HOP_EDITOR, BKK_HOP_EDITOR_ALIAS, BKK_HOP_TAG, BKK_HOP_TAG_ALIAS, BKK_PLANNER_EDITOR, BKK_PLANNER_EDITOR_ALIAS } from './tags.js';
import { DESIGN_TICKET } from './ticket.js';



/* `bkk-stop-card-r3` and its editor stay registered so dashboards written
   before the rename keep working. Aliases get their own subclass: a class
   can back only one tag per registry. */
const ELEMENTS = [
  [BKK_HOP_EDITOR, BKKHopCardEditor],
  [BKK_HOP_EDITOR_ALIAS, class extends BKKHopCardEditor {}],
  [BKK_PLANNER_EDITOR, BKKPlannerCardEditor],
  [BKK_PLANNER_EDITOR_ALIAS, class extends BKKPlannerCardEditor {}],
  [BKK_HOP_TAG, BKKHopCard],
  [BKK_HOP_TAG_ALIAS, class extends BKKHopCard {}],
  [BKK_PLANNER_TAG, BKKPlannerCard],
  [BKK_PLANNER_TAG_ALIAS, class extends BKKPlannerCard {}],
  [BUBI_EDITOR_TAG, BubiMapCardEditor],
  [BUBI_CARD_TAG, BubiMapCard],
];

/* Looked up at call time on purpose: the registry may have been replaced. */
function registerElements() {
  ELEMENTS.forEach(([tag, cls]) => {
    if (customElements.get(tag)) return;
    try {
      customElements.define(tag, cls);
    } catch (err) {
      console.warn(`Hungarian transport: could not register <${tag}>`, err);
    }
  });
}

/* Home Assistant's app bundle installs a scoped custom element registry
   polyfill that replaces window.customElements. The integration loads this
   module next to that bundle at boot, so it can run first; a tag defined in
   the native registry before the swap is invisible to the polyfill's get(),
   and every card then shows "Custom element doesn't exist" (Configuration
   error) until the next lucky reload. HA defines its own root element only
   after the swap, so wait for that one. Loaded later (a Lovelace resource,
   or outside HA), register at once. */
const haRoot = typeof document !== 'undefined' && document.querySelector
  ? document.querySelector('home-assistant, hc-main')
  : null;
if (haRoot && !customElements.get(haRoot.localName)) {
  customElements.whenDefined(haRoot.localName).then(registerElements, registerElements);
} else {
  registerElements();
}

console.info(`%c HUNGARIAN-TRANSPORT %c ${CARD_VERSION} `,
  'color:#fff;background:#0f6fc6;font-weight:700',
  'color:#0f6fc6;background:#fff;font-weight:700');

globalThis.HungarianTransportLib = BkkLib;

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === BKK_HOP_TAG)) {
  window.customCards.push({
    type: BKK_HOP_TAG,
    name: 'Hungarian transport',
    description: 'BKK, M\u00c1V, Vol\u00e1n and local-city departures between two stops',
    preview: false,
    /* Home Assistant 2026.6: offered when a next departure sensor is picked. */
    getEntitySuggestion: (hass, entityId) => {
      const config = BkkLib.sensorCardConfig(hass, entityId, BKK_HOP_TAG);
      return config ? { config: Object.assign(config, { design: DESIGN_TICKET }) } : null;
    },
  });
}
if (!window.customCards.some((c) => c.type === BKK_PLANNER_TAG)) {
  window.customCards.push({
    type: BKK_PLANNER_TAG,
    name: 'Hungarian transit stop planner',
    description: 'Pick two stops; every BKK, Vol\u00e1n and M\u00c1V service between them is listed',
    preview: false,
  });
}
if (!window.customCards.some((c) => c.type === BUBI_CARD_TAG)) {
  window.customCards.push({
    type: BUBI_CARD_TAG,
    name: 'Bike share stations map',
    description: 'Every station of MOL Bubi or a GBFS system added by URL on a map, with its bikes and free docks; add a station sensor from its panel',
    preview: false,
  });
}
