import { t } from '../i18n.js';

/* A map that zooms and glides only for those who have not asked their
   system for less motion. */
const NO_MOTION = { zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, inertia: false };
const lessMotion = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* A Leaflet map in `el`, its zoom buttons named in the card's language. */
export function createMap(L, el, options, lang) {
  const still = lessMotion();
  const map = L.map(el, Object.assign({}, options, still ? NO_MOTION : null));
  /* A pan (a popup's, an arrow key's) glides whatever the options say. */
  if (still && typeof map.panBy === 'function') {
    const panBy = map.panBy;
    map.panBy = (by, opts) => panBy.call(map, by, Object.assign({}, opts, { animate: false }));
  }
  nameZoomButtons(el, lang);
  return map;
}

export function nameZoomButtons(el, lang) {
  [['in', 'mapZoomIn'], ['out', 'mapZoomOut']].forEach(([way, key]) => {
    const btn = el.querySelector(`.leaflet-control-zoom-${way}`);
    if (!btn) return;
    btn.title = t(lang, key);
    btn.setAttribute('aria-label', t(lang, key));
  });
}
