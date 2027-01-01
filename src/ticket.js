/* The `design: ticket` look of the departure card and the planner: the next
   ride's map, the ride itself under it, and the rest of the board below a
   perforation. Styles and the pure parts; the cards own the data. */
import { MIX_SUPPORTS } from './themes.js';

export const DESIGN_TABLE = 'table';
export const DESIGN_TICKET = 'ticket';
/* The planner's alone (planner-quiet.js). */
export const DESIGN_COUPONS = 'coupons';
export const DESIGN_TIMES = 'times';

/* mdi:wheelchair and mdi:bicycle, in the text's colour. */
export const WHEELCHAIR_ICON = 'M14 16L15.32 17.76C14.32 19.68 12.31 21 10 21C6.69 21 4 18.31 4 15C4 12.57 5.46 10.5 7.55 9.55L7.76 11.72C6.71 12.44 6 13.63 6 15C6 17.21 7.79 19 10 19C11.86 19 13.41 17.72 13.86 16H14M19.55 16.11L18.3 16.73L15.5 13H10.91L10.71 11H14V9H10.5L10.2 6C11.21 5.88 12 5.04 12 4C12 2.9 11.11 2 10 2S8 2.9 8 4C8 4.03 8 4.07 8 4.1H8L9.1 15H14.5L17.7 19.27L20.45 17.9L19.55 16.11Z';
export const BIKE_ICON = 'M19 10C18.44 10 17.91 10.11 17.41 10.28L14.46 4.5H11V6H13.54L14.42 7.72L12 13.13L10.23 8.95C10.5 8.85 10.74 8.58 10.74 8.25C10.74 7.84 10.41 7.5 10 7.5H8C7.58 7.5 7.24 7.84 7.24 8.25S7.58 9 8 9H8.61L10.86 14.25H9.92C9.56 11.85 7.5 10 5 10C2.24 10 0 12.24 0 15S2.24 20 5 20C7.5 20 9.56 18.15 9.92 15.75H12.5L15.29 9.43L16.08 10.96C14.82 11.87 14 13.34 14 15C14 17.76 16.24 20 19 20S24 17.76 24 15 21.76 10 19 10M5 18.5C3.07 18.5 1.5 16.93 1.5 15S3.07 11.5 5 11.5C6.67 11.5 8.07 12.68 8.41 14.25H4V15.75H8.41C8.07 17.32 6.67 18.5 5 18.5M19 18.5C17.07 18.5 15.5 16.93 15.5 15C15.5 13.92 16 12.97 16.77 12.33L18.57 15.85L19.89 15.13L18.1 11.63C18.39 11.56 18.69 11.5 19 11.5C20.93 11.5 22.5 13.07 22.5 15S20.93 18.5 19 18.5Z';

/* A vehicle this far from the boarding stop is still on the map however
   short the ride; beyond it, only within the ride's own length. */
const VEHICLE_NEAR_M = 1500;

/* Whether the vehicle belongs in the small map's view: far up the line it
   would shrink the ride to a dot. Distances in metres. */
export function vehicleInView(toBoard, rideLength) {
  return Number.isFinite(toBoard) && toBoard <= Math.max(VEHICLE_NEAR_M, Number(rideLength) || 0);
}

/* How far along the ride, 0 to 1: at the boarding stop until it leaves. */
export function rideProgress(depTs, travelMin, nowSec) {
  const dep = Number(depTs);
  const ride = Number(travelMin) * 60;
  if (!(dep > 0) || !(ride > 0)) return 0;
  return Math.max(0, Math.min(1, (nowSec - dep) / ride));
}

/* "5 perc" as its number and its unit, to set them in two sizes; a text
   without a number ("most") has no unit. */
export function splitCount(text) {
  const m = /^(\d+)\s*(.*)$/.exec(String(text || ''));
  return m ? { n: m[1], unit: m[2] } : { n: String(text || ''), unit: '' };
}

/* Leaflet's own stylesheet is in the page, not in a card's shadow tree: what
   a still map inside one needs of it. `box` is the map's selector. */
export function leafletPaneCss(box) {
  const all = (names) => names.map((n) => `${box} .leaflet-${n}`).join(',');
  return `
  ${all(['pane', 'tile', 'marker-icon', 'marker-shadow', 'tile-container', 'zoom-box', 'image-layer', 'layer'])}{position:absolute;left:0;top:0}
  ${box} .leaflet-pane>svg,${box} .leaflet-pane>canvas{position:absolute}
  ${box} .leaflet-pane>svg{max-width:none!important;max-height:none!important}
  ${box} .leaflet-tile{max-width:none!important}
  ${box} .leaflet-tile-pane{z-index:200}
  ${box} .leaflet-overlay-pane{z-index:400}
  ${box} .leaflet-marker-pane{z-index:600}
  ${all(['top', 'bottom'])}{position:absolute;z-index:1000;pointer-events:none}
  ${box} .leaflet-top{top:0}
  ${box} .leaflet-bottom{bottom:0}
  ${box} .leaflet-left{left:0}
  ${box} .leaflet-right{right:0}
  ${box} .leaflet-control{position:relative;z-index:800;float:left;clear:both;pointer-events:auto}
  ${box} .leaflet-right .leaflet-control{float:right}
  ${box} .leaflet-control-attribution{margin:0;padding:0 5px;font-size:10px;line-height:1.4;color:#333;background:rgba(255,255,255,.72)}
  ${box} .leaflet-control-attribution a{color:#0078a8;text-decoration:none}
`;
}

/* `mapColor: gray`: the maps on the card (not the large one a tap opens)
   without colour, dark on a dark theme. Only the tiles: the route and its
   stops keep theirs. */
export const GRAY_MAP_CSS = `
  ha-card.map-gray :is(.tk-map, .j-map) .leaflet-tile-pane { filter: grayscale(1) contrast(0.7) brightness(1.16); }
  ha-card.map-gray.tk-dark :is(.tk-map, .j-map) .leaflet-tile-pane { filter: grayscale(1) invert(1) contrast(0.8) brightness(0.8); }
  /* Light ground shows between the tiles as thin lines. */
  ha-card.map-gray.tk-dark :is(.tk-map, .tk .tq .tq-map .j-map, .journey-plan .j-map).leaflet-container { background: #242424; }
  /* A dark line on the dark map: the other maps draw a white edge themselves. */
  ha-card.map-gray.tk-dark:not(.tk-q) .j-map .leaflet-overlay-pane { filter: drop-shadow(0 0 1px #fff) drop-shadow(0 0 1px #fff); }
`;

/* Notches of NOTCH_PX at the perforation: real holes in the surface, so
   whatever is behind the card shows through. The surface is a layer of its
   own: a mask on the content would cut its tooltips too. */
const NOTCH_PX = 8;
export const notch = (edge) => ['0', '100%'].map((x) => (
  `radial-gradient(circle ${NOTCH_PX}px at ${x} ${edge}, #0000 97%, #000)`
  + ` ${x === '0' ? 'left' : 'right'} / 51% 100% no-repeat`)).join(', ');

export const TICKET_CSS = `
  .tk-map { display: none; }
  ha-card.tk {
    background: none; border-color: transparent; box-shadow: none;
    -webkit-backdrop-filter: none; backdrop-filter: none;
    --tk-r: var(--ha-card-border-radius, 12px);
    --tk-bg: var(--ha-card-background, var(--card-background-color, #fff));
    --tk-line: var(--ha-card-border-color, var(--divider-color, #e0e0e0));
  }
  ha-card.tk .wrap { --ht-band-top: 0px; --ht-band-side: 0px; padding: 0; }
  ha-card.tk:not(.themed) .head { padding: 2px 4px; margin-bottom: 8px; }
  ha-card.tk.themed .head { margin: 0 0 8px; padding: 9px 14px 8px; border-radius: var(--tk-r); }
  ha-card.tk .err, ha-card.tk .msg { padding: 0 4px; }
  ha-card.tk .tk-map:not([hidden]) {
    display: block; position: relative; height: 180px; overflow: hidden; cursor: pointer;
    border-radius: var(--tk-r) var(--tk-r) 0 0; background: var(--secondary-background-color, #eee);
    isolation: isolate; container-type: inline-size;
  }
  /* Too small for names: the title has them. */
  @container (max-width: 250px) { .tk-map .ht-stop-lbl { display: none; } }
  .tk-top, .tk-rest { position: relative; isolation: isolate; }
  .tk-top { z-index: 1; padding: 11px 16px 12px; }
  .tk-rest { padding: 8px 16px 9px; }
  .tk-top::before, .tk-rest::before {
    content: ''; position: absolute; inset: 0; z-index: -1; box-sizing: border-box;
    background: var(--tk-bg); border: var(--ha-card-border-width, 1px) solid var(--tk-line);
    -webkit-backdrop-filter: var(--ha-card-backdrop-filter, none); backdrop-filter: var(--ha-card-backdrop-filter, none);
  }
  .tk-top::before { border-radius: var(--tk-r) var(--tk-r) 0 0; border-bottom: 0; }
  .tk-map:not([hidden]) ~ .body .tk-top::before { border-radius: 0; border-top: 0; }
  .tk-top:last-child::before { border-radius: 0 0 var(--tk-r) var(--tk-r);
    border-bottom: var(--ha-card-border-width, 1px) solid var(--tk-line); }
  .tk-map[hidden] ~ .body .tk-top:last-child::before { border-radius: var(--tk-r); }
  .tk-rest::before { border-top: 0; border-radius: 0 0 var(--tk-r) var(--tk-r); }
  .tk-top:not(:last-child)::before { -webkit-mask: ${notch('100%')}; mask: ${notch('100%')}; }
  .tk-rest::before { -webkit-mask: ${notch('0')}; mask: ${notch('0')}; }
  .tk-rest::after {
    content: ''; position: absolute; left: 14px; right: 14px; top: -1px;
    border-top: 2px dashed var(--divider-color); pointer-events: none;
  }

  /* The next departure. */
  .tk-hero { display: flex; align-items: center; gap: 12px; cursor: pointer; position: relative; }
  .tk-ride { flex: 1; min-width: 0; }
  .tk-l1, .tk-l2, .tk-l3 { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .tk-l1 { flex-wrap: wrap; row-gap: 3px; }
  .tk-l1 .badge { font-size: 13px; }
  .tk-l1 .tk-name { flex: 1 1 7em; min-width: 0; font-size: 15px; font-weight: 650; line-height: 1.25;
    overflow-wrap: break-word; }
  .tk-l2 { margin-top: 3px; gap: 9px; font-size: 24px; line-height: 1.2; letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums; }
  .tk-l2 .tk-arr { font-weight: 700; }
  .tk-l3 { justify-content: space-between; font-size: 12px; color: var(--secondary-text-color); }
  .tk-l3 .delay { display: inline-block; margin: 0 0 0 5px; }
  .tk-l3 .sched { margin-left: 0; font-size: 12px; }
  .tk-rail { flex: 1; min-width: 34px; height: 3px; border-radius: 2px; position: relative;
    background: var(--c, var(--divider-color)); }
  .tk-rail::after { content: ''; position: absolute; right: 0; top: -4px; width: 11px; height: 11px;
    border-radius: 50%; background: inherit; }
  .tk-l2 ha-icon { --mdc-icon-size: 20px; display: flex; flex: none; color: var(--secondary-text-color); pointer-events: none; }
  .tk-count { flex: none; border-left: 2px dashed var(--divider-color); padding-left: 13px;
    min-height: 46px; display: flex; align-items: baseline; gap: 4px; white-space: nowrap;
    font-variant-numeric: tabular-nums; }
  .tk-count .cd { font-size: 44px; line-height: 46px; font-weight: 750; letter-spacing: -0.04em; }
  .tk-count .cd.word { font-size: 24px; letter-spacing: -0.02em; }
  .tk-count small { font-size: 13px; font-weight: 600; color: var(--secondary-text-color); }
  .tk-count .rt-tag { align-self: center; font-size: 13px; }
  .tk-top .alerts { margin: 10px 0 0; }

  /* The departures after it, on shared columns. */
  .tk-list { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; column-gap: 9px; }
  .tk-row { display: grid; grid-column: 1 / -1; align-items: center; min-height: 33px; cursor: pointer;
    grid-template-columns: auto minmax(0, 1fr) auto auto; grid-template-columns: subgrid;
    column-gap: 9px; position: relative; font-size: 14px; border-radius: 6px; }
  .tk-row > .badge { box-sizing: border-box; min-width: 34px; }
  .tk-dest { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; column-gap: 6px; line-height: 1.25;
    padding: 3px 0; }
  .tk-name { min-width: 0; overflow-wrap: break-word; }
  .tk-when { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums;
    color: var(--secondary-text-color); }
  .tk-when .at { font-weight: 500; }
  .tk-row.very-late .at { padding: 1px 6px; border-radius: 6px; color: #fff; background: var(--ht-alarm); }
  .tk-in { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .tk-in .cd { font-size: 18px; font-weight: 750; letter-spacing: -0.02em; }
  .tk-in .cd.word { font-size: 14px; letter-spacing: 0; }
  .tk-in small { margin-left: 3px; font-size: 12px; color: var(--secondary-text-color); }
  .tk .plat.track { background: none; padding: 0; margin: 0; color: var(--primary-text-color); font-size: 12px; }
  .tk-dest .plat.track { color: var(--secondary-text-color); font-weight: 500; }
  .tk .plat.stand { margin: 0; }
  .tk .picto svg { display: block; width: 14px; height: 14px; fill: currentColor; }
  .tk .picto.alert svg { width: 15px; height: 15px; }
  .tk .picto.booking { font-size: 12px; }
  .tk .canceled :is(.tk-name, .at, .tk-arr), .tk .skipped :is(.at, .tk-arr) { text-decoration: line-through; }
  .tk .canceled :is(.tk-name, .at, .tk-arr) { color: var(--secondary-text-color); }
  .tk .very-late .delay { color: #fff; background: var(--ht-alarm); }
  ${MIX_SUPPORTS} {
    @media (hover: hover) {
      .tk-row:hover { background: color-mix(in srgb, var(--ht-fill) 8%, transparent); }
    }
  }
  /* The whole ride is a button of the mouse; the keyboard has this one, as
     large as the ride: only its focus ring shows, and covers nothing. */
  .tk .map-open { appearance: none; border: 0; margin: 0; padding: 0; border-radius: 6px; background: none;
    position: absolute; left: 0; top: 0; width: 100%; height: 100%; opacity: 0; pointer-events: none; }
  .tk .map-open ha-icon { display: none; }
  .tk .map-open:focus-visible { opacity: 1; outline: 2px solid var(--ht-ac); outline-offset: 1px; }
  .tk .tk-hero .map-open:focus-visible { outline-offset: 4px; }

  .tk .sched { display: inline; }
  /* A set row count: the map takes the room the board leaves. */
  :host([fit-rows]) ha-card.tk .wrap { height: 100%; display: flex; flex-direction: column; }
  :host([fit-rows]) ha-card.tk .wrap > * { flex: none; }
  :host([fit-rows]) ha-card.tk .tk-map:not([hidden]) { flex: 1 1 180px; height: auto; min-height: 110px; }

  @container ht-deps (max-width: 340px) {
    .tk-top, .tk-rest { padding-left: 12px; padding-right: 12px; }
    .tk-hero { gap: 9px; }
    .tk-l2 { font-size: 20px; gap: 6px; }
    .tk-count { padding-left: 9px; }
    .tk-count .cd { font-size: 34px; }
    .tk-list, .tk-row { column-gap: 7px; }
    /* The time goes under the countdown, where the headsign may wrap. */
    .tk-list, .tk-row { grid-template-columns: auto minmax(0, 1fr) auto; }
    .tk-row { grid-template-columns: subgrid; padding: 3px 0; }
    .tk-row > :is(.badge, .tk-dest) { grid-row: 1 / 3; }
    .tk-in { grid-area: 1 / 3; line-height: 1.15; }
    .tk-when { grid-area: 2 / 3; font-size: 12px; line-height: 1.3; }
  }
  @container ht-deps (max-width: 235px) {
    .tk-hero { flex-wrap: wrap; row-gap: 0; }
    .tk-ride { flex-basis: 100%; }
    .tk-count { border-left: 0; padding-left: 0; }
    .tk .tk-when .sched { display: block; margin: 0; }
  }

  /* The planner: the open itinerary is the ticket's torn-open part, its map
     on top, then the times, the bar of its legs and the timeline. */
  ha-card.is-planner.tk .wrap { padding: 0; }
  ha-card.is-planner.tk:not(.themed) .head { margin: 0 0 10px; padding: 0 4px; }
  ha-card.is-planner.tk.themed .head { margin: 0 0 10px; padding: 10px 14px 9px; }
  .tk .plan { margin-bottom: 12px; }
  .tk .journey-plan.j-map-only { display: none; }
  .tk .itin-cols { display: none; }
  .tk .journey-plan .j-title { margin: 12px 4px 8px; }
  /* The pieces of the ticket: the open itinerary and the runs of closed ones.
     A piece paints the surface, its rows do not: at a screen's fractional
     scale the edges of two painted rows leave a line. */
  .tk .itins > * { background: var(--tk-bg); border-radius: 0;
    border: 0 solid var(--tk-line); border-width: 0 var(--ha-card-border-width, 1px); }
  .tk .itin-run .itin, .tk .itin-run .itin:nth-child(even) { background: none; border-radius: 0; }
  .tk .itins .itin.open { background: var(--tk-bg); box-shadow: none; display: flex; flex-direction: column; overflow: hidden; }
  .tk .itins > :first-child { border-top-width: var(--ha-card-border-width, 1px); border-radius: var(--tk-r) var(--tk-r) 0 0; }
  .tk .itins > :last-child { border-bottom-width: var(--ha-card-border-width, 1px); padding-bottom: 5px;
    border-radius: 0 0 var(--tk-r) var(--tk-r); }
  .tk .itins > :only-child { border-radius: var(--tk-r); }
  .tk .itins > * + * { position: relative; padding-top: 5px; }
  .tk .itins > * + *::before { content: ''; position: absolute; left: 14px; right: 14px;
    top: -1px; border-top: 2px dashed var(--divider-color); }
  .tk .itin.open + .itin-run { -webkit-mask: ${notch('0')}; mask: ${notch('0')}; }
  .tk .itin.open:first-child:not(:last-child) { -webkit-mask: ${notch('100%')}; mask: ${notch('100%')}; }
  .tk .itin-head { display: flex; align-items: center; gap: 9px; padding: 5px 16px; border-radius: 0; }
  .tk .itin-head:focus-visible { outline-offset: -2px; }
  .tk .itin-time, .tk .itin-end { font-size: 15px; white-space: nowrap; }
  .tk .itin-time small { display: inline; margin-right: 4px; }
  .tk .itin-end { font-weight: 700; }
  .tk .itin-end::before { content: '\\2192'; margin-right: 8px; font-weight: 400; color: var(--secondary-text-color); }
  .tk .itin-legs { flex: 1; order: 3; justify-content: flex-end; }
  .tk .itin-x { display: none; }
  .tk .itin-dur { order: 4; min-width: 58px; }
  .tk .itin-dur b { font-size: 18px; font-weight: 750; letter-spacing: -0.02em; color: var(--primary-text-color); }
  .tk .itin.open .itin-head { flex-wrap: wrap; row-gap: 5px; padding: 12px 16px 4px; position: relative; padding-right: 130px; }
  .tk .itin.open :is(.itin-time, .itin-end) { font-size: 22px; letter-spacing: -0.02em; }
  .tk .itin.open .itin-legs { flex: 0 0 100%; justify-content: flex-start; }
  .tk .itin.open .itin-dur { position: absolute; right: 16px; top: 12px; bottom: 4px; display: flex; align-items: baseline;
    gap: 4px; padding-left: 13px; border-left: 2px dashed var(--divider-color); font-size: 13px; }
  .tk .itin.open .itin-dur b { font-size: 42px; line-height: 50px; letter-spacing: -0.04em; }
  .tk .itin.open .itin-body { display: contents; }
  .tk .itin.open .itin-body > * { margin-left: 16px; margin-right: 16px; }
  .tk .itin.open .itin-body > .j-map { order: -1; margin: 0; border-radius: 0; }
  .tk .itin.open .itin-meta { margin-top: 2px; margin-bottom: 12px; }
  .tk .itin-body.brief .tl { display: none; }
  .tk .itin-body.brief .itin-meta { margin-bottom: 4px; }
  .tk .itin-acts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; margin-bottom: 12px; }
  .tk .itin.open #pmap, .tk #plegs { margin: 0; min-height: 32px; padding: 0 12px; border: 1px solid var(--divider-color);
    border-radius: 999px; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600;
    background: none; color: var(--primary-text-color); }
  .tk #plegs::after { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 0 3px 8px;
    border: solid currentColor; border-width: 0 2px 2px 0; transform: rotate(45deg); }
  .tk #plegs[aria-expanded="true"]::after { margin-bottom: -1px; transform: rotate(225deg); }
  .tk :is(#pmap, #plegs):focus-visible { outline: 2px solid var(--ht-ac); outline-offset: -2px; }
  .tk .leg-bar { display: flex; gap: 3px; height: 7px; margin-top: 8px; margin-bottom: 6px; }
  .tk .leg-bar i { border-radius: 4px; min-width: 5px; background: var(--c); }
  .tk .leg-bar i.gap { background: repeating-linear-gradient(90deg, var(--divider-color) 0 5px, transparent 5px 9px); }
  @container ht-plan (max-width: 360px) {
    .tk .itin-head { flex-wrap: wrap; row-gap: 4px; padding: 9px 12px; }
    .tk .itin-legs { order: 5; flex: 0 0 100%; justify-content: flex-start; }
    .tk .itin-dur { margin-left: auto; }
    .tk .itin.open .itin-head { padding-right: 104px; }
    .tk .itin.open :is(.itin-time, .itin-end) { font-size: 17px; }
    .tk .itin.open .itin-dur { right: 12px; padding-left: 9px; }
    .tk .itin.open .itin-dur b { font-size: 32px; }
  }
`;

/* The ride map's window in this design: the map fills it, the ride floats
   over its foot. Goes after the card's own map styles. */
export const TICKET_MAP_CSS = `
  .ht-map-tk{position:relative}
  .ht-map-tk .ht-map-close{position:absolute;right:12px;top:12px;z-index:1100;width:38px;height:38px;padding:0;border-radius:50%;opacity:1;background:var(--card-background-color,#fff);color:var(--primary-text-color,#222);box-shadow:0 1px 6px rgba(0,0,0,.35)}
  .ht-map-float{position:absolute;left:12px;right:12px;bottom:12px;z-index:1100;box-sizing:border-box;padding:13px 16px 12px;border-radius:16px;background:linear-gradient(var(--card-background-color,#fff),var(--card-background-color,#fff)),var(--primary-background-color,#fff);color:var(--primary-text-color,#222);box-shadow:0 3px 14px rgba(0,0,0,.28);font:14px/1.35 system-ui,sans-serif;font-variant-numeric:tabular-nums}
  .ht-float-ride{display:flex;align-items:center;gap:10px}
  .ht-float-ride .badge{flex:none;min-width:2.2em;padding:2px 8px;border-radius:6px;font-weight:800;font-size:15px;text-align:center;box-sizing:border-box}
  .ht-float-ride b{flex:1;min-width:0;font-size:17px;font-weight:650;overflow-wrap:break-word}
  .ht-float-ride span:last-child{flex:none;text-align:right;font-size:12px;color:var(--secondary-text-color,#727272)}
  .ht-float-ride strong{display:block;font-size:17px;color:var(--primary-text-color,#222)}
  .ht-float-ride .num{margin-left:6px;font-size:12px;font-weight:400;color:var(--secondary-text-color,#727272)}
  .ht-float-ride .late{color:var(--ht-late)}
  .ht-float-ride .early{color:var(--ht-early)}
  .ht-float-line{position:relative;height:5px;border-radius:3px;margin:15px 7px 8px;background:var(--line)}
  .ht-float-line i{position:absolute;top:50%;width:14px;height:14px;box-sizing:border-box;border-radius:50%;transform:translate(-50%,-50%);border:3px solid var(--primary-text-color,#222);background:var(--card-background-color,#fff)}
  .ht-float-line i:last-child{left:100%}
  .ht-float-line i.at{background:var(--primary-text-color,#222)}
  .ht-float-stops{display:flex;justify-content:space-between;gap:16px;font-size:13px}
  .ht-float-stops span:last-child{text-align:right}
  .ht-map-tk .ht-map-foot{border:0;padding:5px 0 0;opacity:1;color:var(--secondary-text-color,#727272)}
  .ht-map-tk .ht-map-canvas .leaflet-bottom{bottom:var(--float,0px)}
  @media (max-width:520px){.ht-map-tk .ht-float-ride b{font-size:15px}}
`;
