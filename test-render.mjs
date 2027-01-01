/* Renders the card in jsdom: it must draw its own rows, with no dependency on
   any other custom element. */
import { JSDOM } from 'jsdom';
import { errText, t as i18nT } from './src/i18n.js';
import { tzEpochSec, tzShiftYmd } from './src/config.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:8123/local/hungarian-transport/',
  pretendToBeVisual: true,
});
for (const key of ['window', 'document', 'customElements', 'HTMLElement', 'Element',
  'navigator', 'CSSStyleDeclaration', 'Node', 'Event', 'CustomEvent']) {
  /* Node 21+ ships a getter-only globalThis.navigator, so plain assignment throws. */
  Object.defineProperty(globalThis, key, {
    value: dom.window[key], configurable: true, writable: true,
  });
}

await import('./dist/hungarian-transport.js');

/* Source-text checks read the modules in src/; behaviour checks run the built bundle. */
const readSources = async () => {
  const { readdir, readFile: rf } = await import('node:fs/promises');
  const files = (await readdir('./src', { recursive: true }))
    .filter((f) => f.endsWith('.js')).sort();
  return (await Promise.all(files.map((f) => rf(`./src/${f}`, 'utf8')))).join('\n');
};
const src = await readSources();

let failed = false;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed = true;
};

const card = document.createElement('hungarian-transport-card');
document.body.appendChild(card);
card.hass = { states: {}, language: 'hu' };
card.setConfig({ name: 'Kelenf\u00f6ld \u2192 Sz\u00e9kesfeh\u00e9rv\u00e1r', language: 'hu' });

const html = () => card.shadowRoot.innerHTML;
check('unconfigured card asks for stops', html().includes('honnan hová mész'),
  html().slice(0, 120));

const now = Math.floor(Date.now() / 1000);
card._rows = [
  {
    type: 'RAIL',
    icon: 'mdi:train',
    label: 'S40',
    headsign: 'Sz\u00e9kesfeh\u00e9rv\u00e1r \u00b7 v\u00e1g.3',
    depTs: now + 5 * 60,
    schedTs: now + 3 * 60,
    attime: '10:03',
    predicted_attime: '10:05',
    wheelchair: true,
    bikesAllowed: true,
    booking: false,
    color: '4477aa',
    textcolor: 'ffffff',
    trainNumber: '903',
    delay: 120,
    travelMin: 47,
  },
  {
    type: 'BUS',
    icon: 'mdi:bus',
    label: '<script>x</script>',
    headsign: 'Duna\u00fajv\u00e1ros',
    depTs: now + 60,
    schedTs: now + 60,
    attime: '10:01',
    predicted_attime: '10:01',
    wheelchair: false,
    bikesAllowed: false,
    booking: true,
    color: 'F9AB13',
    textcolor: '000000',
    trainNumber: '',
    delay: 0,
    travelMin: null,
  },
  {
    type: 'BUS',
    icon: 'mdi:bus',
    label: '99',
    headsign: 'Mar elment',
    depTs: now - 40 * 60,
    schedTs: now - 40 * 60,
    attime: '07:20',
    predicted_attime: '07:20',
    wheelchair: false,
    bikesAllowed: false,
    booking: false,
    color: 'F9AB13',
    textcolor: '000000',
    trainNumber: '',
    delay: 0,
    travelMin: null,
  },
];
card._paint();

const out = html();
check('renders one row per departure', (out.match(/<tr[\s>]/g) || []).length === 2);
check('hides a bus that already left', !out.includes('Mar elment') && !out.includes('07:20'));
check('a train line has the MÁV board’s colour, under text that reads on it', out.includes('background:#00AFF0;color:#1a1a1a'));
check('vehicle icon rendered', out.includes('mdi:train') && out.includes('mdi:bus'));
check('delay shown as late with struck scheduled time',
  out.includes('at late') && out.includes('class="sched">10:03'));
check('countdown from the epoch', out.includes('5 perc'));

{
  /* The delay said is the difference of the two times on the row: each is
     cut to its minute, so 4:40 late from 09:55:10 reads 4 minutes. */
  const minute = Math.floor(now / 60) * 60 + 20 * 60;
  const late = (sched, dep) => {
    const row = Object.assign({}, card._rows[0], { schedTs: minute + sched, depTs: minute + dep, delay: dep - sched,
      attime: '09:55', predicted_attime: '09:59' });
    const el = document.createElement('table');
    el.innerHTML = card._rowHtml(row, 'hu', 0);
    return { min: (el.textContent.match(/\+(\d+)/) || [])[1], marked: !!el.querySelector('.very-late') };
  };
  const short = late(10, 290);
  const long = late(50, 305);
  check('the delay is the difference of the times shown, and so is the mark of a late row',
    short.min === '4' && !short.marked && long.min === '5' && long.marked, JSON.stringify({ short, long }));
}
check('travel time shown', out.includes('47 perc'));
check('pictogram tooltip is a data-tip bubble, not a title',
  out.includes('data-tip="Akad\u00e1lymentes, alacsonypadl\u00f3s j\u00e1rm\u0171"'));
check('booking pictogram rendered',
  out.includes('class="picto booking"') && out.includes('>H<')
    && out.includes('data-tip="Helyjegy v\u00e1lt\u00e1sa k\u00f6telez\u0151"'));
check('row data is escaped', !out.includes('<script>') && out.includes('&lt;script&gt;'));
check('card size grows with the rows', card.getCardSize() >= 2, String(card.getCardSize()));

{
  /* jsdom has no layout engine, so the phone layout is checked on the
     stylesheet: the board is a size container, and below its breakpoint the
     headsign owns the one flexible track instead of getting what the fixed
     columns leave (a letter or two at 320-400 px). */
  const rulesOf = (cssText) => {
    const el = document.createElement('style');
    el.textContent = cssText;
    document.head.appendChild(el);
    const rules = [...el.sheet.cssRules];
    el.remove();
    return rules;
  };
  const ruleFor = (rules, sel) => rules.find((r) => r.selectorText === sel);
  const prop = (rule, name) => (rule ? rule.style.getPropertyValue(name).trim() : '');
  const hopRules = rulesOf(card.shadowRoot.querySelector('style').textContent);
  check('departure board is a named inline-size container',
    /^ht-deps\s*\/\s*inline-size$/.test(prop(ruleFor(hopRules, '.body'), 'container')),
    prop(ruleFor(hopRules, '.body'), 'container'));
  const narrow = hopRules.find((r) => /^ht-deps\s*\(max-width:\s*\d+px\)$/.test(r.conditionText || ''));
  const breakpoint = narrow ? Number(/(\d+)px/.exec(narrow.conditionText)[1]) : 0;
  /* A 320-400 px card leaves a 296-376 px board; a 500 px desktop section
     column leaves 476 px and keeps the table layout. */
  check('narrow rows cover phone cards and spare a desktop column',
    breakpoint >= 376 && breakpoint < 476, narrow ? narrow.conditionText : 'no @container ht-deps rule');
  const inner = narrow ? [...narrow.cssRules] : [];
  const tracks = prop(ruleFor(inner, 'tbody'), 'grid-template-columns').split(/\s+(?![^(]*\))/);
  const flexible = tracks.map((tr, i) => (/\dfr\b/.test(tr) ? i + 1 : 0)).filter(Boolean);
  check('narrow grid has exactly one flexible track and it may shrink to fit',
    flexible.length === 1 && /^minmax\(0(px)?,\s*1fr\)$/.test(tracks[flexible[0] - 1])
      && prop(ruleFor(inner, 'tr'), 'grid-template-columns') === 'subgrid',
    JSON.stringify(tracks));
  const narrowDest = ruleFor(inner, 'td.dest');
  const area = prop(narrowDest, 'grid-area').split('/').map((s) => Number(s.trim()));
  check('narrow headsign takes the flexible track and the map column beside it',
    area.length === 4 && area[0] === 1 && area[1] === flexible[0] && area[3] > area[1] + 1,
    prop(narrowDest, 'grid-area'));
  check('narrow headsign may shrink, wraps once and then ellipsizes',
    /^0(px)?$/.test(prop(narrowDest, 'min-width')) && prop(narrowDest, 'max-width') === 'none'
      && prop(narrowDest, 'white-space') === 'normal'
      && prop(narrowDest, '-webkit-line-clamp') === '2',
    narrowDest ? narrowDest.style.cssText : 'no narrow td.dest rule');
  const startCol = (sel) => Number(prop(ruleFor(inner, sel), 'grid-area').split('/')[1]);
  check('narrow pictograms sit under the headsign and the times keep their own columns',
    startCol('td.flags') === flexible[0] && Number(prop(ruleFor(inner, 'td.flags'), 'grid-area').split('/')[0]) === 2
      && startCol('td.when') > flexible[0] + 1 && startCol('td.in') > startCol('td.when'),
    ['td.flags', 'td.when', 'td.in'].map((s) => prop(ruleFor(inner, s), 'grid-area')).join(' | '));
  const wideDest = ruleFor(hopRules, 'td.dest');
  check('wide headsign keeps the one-line ellipsis table cell',
    /^0(px)?$/.test(prop(wideDest, 'max-width')) && prop(wideDest, 'white-space') === 'nowrap'
      && prop(wideDest, 'text-overflow') === 'ellipsis');
  /* An alert's tooltip holds its whole text: it wraps, takes no room (the
     page scrolled sideways) until it is shown, and stays inside a narrow card. */
  const bubble = ruleFor(hopRules, '.picto::after');
  const shownTip = hopRules.find((r) => /\.picto:hover::after/.test(r.selectorText || ''));
  check('a pictogram tooltip wraps and takes no room until it is shown',
    prop(bubble, 'white-space') === 'normal' && /^\d+px$/.test(prop(bubble, 'max-width'))
      && prop(bubble, 'display') === 'none' && prop(shownTip, 'display') === 'block'
      && /\.picto:focus-visible::after/.test(shownTip.selectorText),
    bubble ? bubble.style.cssText : 'no .picto::after rule');
  check('a pictogram tooltip on a narrow card is placed on the board, not on the icon',
    prop(ruleFor(hopRules, '.body'), 'position') === 'relative' && prop(ruleFor(inner, '.picto'), 'position') === 'static'
      && ['left', 'right'].every((p) => /^0(px)?$/.test(prop(ruleFor(inner, '.picto::after'), p)))
      && /100%/.test(prop(ruleFor(inner, '.picto::after'), 'max-width')),
    (ruleFor(inner, '.picto::after') || { cssText: 'no narrow .picto::after rule' }).cssText);

  /* Half a section on a phone (a 144-230 px card): the time columns alone are
     wider than what the badge leaves, so the row wraps onto lines of its own. */
  const tiny = hopRules.find((r) => /^ht-deps\s*\(max-width:/.test(r.conditionText || '') && r !== narrow);
  const tinyInner = tiny ? [...tiny.cssRules] : [];
  const order = (sel) => Number(prop(ruleFor(tinyInner, sel), 'order')) || 0;
  check('a half-width card wraps its rows and gives the headsign a line of its own',
    Number(/(\d+)px/.exec(tiny ? tiny.conditionText : '0px')[1]) >= 206
      && hopRules.indexOf(tiny) > hopRules.indexOf(narrow)
      && prop(ruleFor(tinyInner, 'tr'), 'display') === 'flex' && prop(ruleFor(tinyInner, 'tr'), 'flex-wrap') === 'wrap'
      && /100%$/.test(prop(ruleFor(tinyInner, 'td.dest'), 'flex')),
    tiny ? tiny.cssText.slice(0, 200) : 'no second @container ht-deps rule');
  check('a half-width card keeps every cell of a row',
    ['td.route', 'td.when', 'td.in', 'td.dest', 'td.icon', 'td.flags', 'td.mapbtn'].map(order).join() === '1,2,3,4,5,6,7'
      && !tinyInner.some((r) => prop(r, 'display') === 'none'),
    tinyInner.map((r) => r.selectorText).join());

  /* The map window: header, map and footer share a panel that never leaves
     the screen, so the map has no height of its own to push the footer out. */
  const mapRules = rulesOf(card._mapChromeCss());
  const panel = ruleFor(mapRules, '.ht-map-panel');
  const mapBox = ruleFor(mapRules, '.ht-map-canvas');
  check('the map window keeps its footer on a low screen',
    prop(panel, 'max-height') === '100%' && /^0(px)?$/.test(prop(mapBox, 'min-height')) && !prop(mapBox, 'height')
      && !prop(ruleFor(mapRules, '.ht-map-canvas .leaflet-container'), 'min-height'),
    `${panel ? panel.style.cssText : ''} | ${mapBox ? mapBox.style.cssText : ''}`);

  /* A theme's card colour may be translucent: never the only background of a
     window over the page, nor a text colour. */
  card._showMapNotice('x');
  const noticeCss = document.querySelector('.ht-map-overlay style').textContent;
  card._closeVehicleMap();
  const backgrounds = [card._mapChromeCss(), noticeCss].map((css) =>
    /\.ht-map-(?:panel|notice)\{[^}]*?background:(.*?);/.exec(css)[1]);
  check('the map windows stay opaque with a translucent card colour',
    backgrounds.every((bg) => /^linear-gradient\(.*--card-background-color.*\),var\(--primary-background-color,#fff\)$/.test(bg)),
    backgrounds.join(' | '));
  check('the card colour is not used as a text colour',
    !/[^-]color:\s*var\(--card-background-color/.test(src) && /--primary-background-color/.test(prop(bubble, 'color')),
    prop(bubble, 'color'));

  /* The planner shares the board; its own picker rules must not reach the
     departure cells (a bare .route / .when once turned td.route into a grid). */
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc.hass = { states: {}, language: 'hu', services: {} };
  pc.setConfig({ language: 'hu' });
  pc._rows = card._rows;
  pc._paint();
  const cells = [...pc.shadowRoot.querySelectorAll('tr[data-row-index] td')];
  const plannerRules = [...pc.shadowRoot.querySelectorAll('style')].slice(1)
    .flatMap((el) => rulesOf(el.textContent));
  const leaks = plannerRules.filter((r) => r.selectorText && !/\btd\b/.test(r.selectorText)
    && cells.some((td) => { try { return td.matches(r.selectorText); } catch { return false; } }));
  check('planner rows render departure cells', cells.length >= 7, String(cells.length));
  check('planner picker rules do not style departure cells',
    plannerRules.length > 20 && leaks.length === 0, leaks.map((r) => r.selectorText).join(', '));
  const plannerNarrow = plannerRules.find((r) => r.conditionText === narrow?.conditionText);
  const plannerCellPad = prop(ruleFor([...(plannerNarrow ? plannerNarrow.cssRules : [])], 'ha-card.is-planner td'), 'padding');
  check('planner drops its roomy cell padding on the narrow board',
    ['0', '0px'].includes(plannerCellPad),
    plannerNarrow ? plannerNarrow.cssText.slice(0, 160) : 'no matching planner @container rule');
  const planTiny = plannerRules.filter((r) => /^ht-plan\s*\(max-width:/.test(r.conditionText || ''))[1];
  const planInner = planTiny ? [...planTiny.cssRules] : [];
  check('a half-width planner puts the rides under the times',
    prop(ruleFor(planInner, '.itin-legs'), 'grid-row').startsWith('2')
      && prop(ruleFor(planInner, '.itin-cols, .itin-head'), 'grid-template-columns').split(/\s+(?![^(]*\))/).length === 3,
    planTiny ? planTiny.cssText.slice(0, 200) : 'no second @container ht-plan rule');
  pc.remove();
}

{
  /* The 15 s tick only rewrites countdown text; a full repaint happens only
     when a departure leaves the list. */
  /* The clock is set from `now`, the second the rows were built from, so a
     slow CI runner cannot push the bus past its grace minute. */
  const realNow = Date.now;
  const firstRow = () => card.shadowRoot.querySelector('tr[data-row-index]');
  const before = firstRow();
  /* +100 s: the S40 (+300 s) shows 3 perc, the bus (+60 s) is 40 s late,
     still inside its grace minute. */
  Date.now = () => (now + 100) * 1000;
  card._tickPaint();
  const cds = [...card.shadowRoot.querySelectorAll('tr[data-row-index] .cd')].map((el) => el.textContent);
  check('tick keeps the table and updates countdowns in place',
    firstRow() === before && cds.includes('3 perc'), JSON.stringify(cds));
  /* +3 min: the bus due at +1 min is past its grace minute, the S40 due at
     +5 min stays. */
  Date.now = () => (now + 180) * 1000;
  card._tickPaint();
  const left = [...card.shadowRoot.querySelectorAll('tr[data-row-index]')];
  const leftHtml = left.map((tr) => tr.innerHTML).join('');
  check('tick repaints once a departure leaves the list',
    firstRow() !== before && left.length === 1
      && leftHtml.includes('>S40<') && leftHtml.includes('2 perc')
      && !leftHtml.includes('&lt;script&gt;'),
    JSON.stringify({ rows: left.length, html: leftHtml.slice(0, 200) }));
  Date.now = realNow;

  /* Row index follows the rows on screen, not _rows with departed entries. */
  const saved = card._rows;
  const gone = Object.assign({}, saved[2]);
  const live = Object.assign({}, saved[0], { headsign: 'Clicked train' });
  card._rows = [gone, live];
  card._paint();
  const tr = firstRow();
  const picked = card._rowFromClick({ target: tr });
  check('clicking the first visible row opens that row, not a departed one',
    !!picked && picked.headsign === 'Clicked train', picked && picked.headsign);
  card._rows = saved;
  card._paint();
  /* A poll's next snapshot of the same rows (new row objects) keeps the table. */
  const kept = firstRow();
  card._rows = saved.map((r) => Object.assign({}, r));
  card._paint();
  const same = firstRow();
  card._rows = saved.map((r, i) => (i ? r : Object.assign({}, r, { headsign: 'Elsewhere' })));
  card._paint();
  check('the same rows painted again keep the table; a changed row repaints it',
    same === kept && firstRow() !== kept && card._shownRows[0].headsign === 'Elsewhere',
    JSON.stringify({ same: same === kept }));
  card._rows = saved;
  card._paint();

  /* walkMinutes: a departure one would no longer catch is not shown, and
     one leaves the list as the clock runs, not at the next poll. */
  const cfgWas = card._config;
  const withStops = Object.assign({}, cfgWas, { stopId: 'BKK_1', destKey: 'x' });
  const shownIn = (sec, walk) => {
    Date.now = () => (now + sec) * 1000;
    card._config = Object.assign({}, withStops, { walkMinutes: walk });
    card._tickPaint();
    card._paint();
    return (card._shownRows || []).map((r) => r.label).join();
  };
  const all = shownIn(0, 0);
  const atLeaving = shownIn(0, 5);
  Date.now = () => (now + 1) * 1000;
  card._tickPaint();
  const late = (card._shownRows || []).length;
  const said = card.shadowRoot.innerHTML;
  check('a walk hides the departures sooner than it, and only those',
    all.split(',').length === 2 && atLeaving === 'S40', JSON.stringify([all, atLeaving]));
  check('a departure leaves the list once the walk is too long for it', late === 0, String(late));
  check('an empty list after a walk says so', said.includes('5 perc s\u00e9t\u00e1val'), said.slice(-300));
  Date.now = realNow;
  card._config = cfgWas;
  card._paint();
}

card._showErr(new Error('boom'));
const withErr = html();
check('error keeps the rows and adds a banner',
  withErr.includes('boom') && (withErr.match(/<tr[\s>]/g) || []).length === 2);

card.remove();
check('timers cleared on detach', card._poll === null && card._tick === null);

const en = document.createElement('hungarian-transport-card');
document.body.appendChild(en);
en.hass = { states: {}, language: 'en' };
en.setConfig({ language: 'en' });
check('english locale used', en.shadowRoot.innerHTML.includes('Pick where you go from and to'),
  en.shadowRoot.innerHTML.slice(0, 120));

const editor = document.createElement('hungarian-transport-card-editor');
document.body.appendChild(editor);
editor.hass = { states: {}, language: 'hu' };
editor.setConfig({ language: 'hu', minutesAfter: 90 });
const pickOption = (ed, id, value) => {
  const el = ed.querySelector('#' + id);
  el.value = value;
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
};
const ahead = editor.querySelector('#minutesAfter');
check('editor offers the look-ahead presets in words, the saved one picked',
  ahead.options.length === 8 && ahead.value === '90' && ahead.selectedOptions[0].textContent === '1,5 óra', ahead.innerHTML);
let emitted = null;
editor.addEventListener('config-changed', (ev) => { emitted = ev.detail.config.minutesAfter; });
pickOption(editor, 'minutesAfter', '180');
check('a picked look-ahead is saved', emitted === 180, String(emitted));

const Lib = globalThis.HungarianTransportLib;
{
  const walk = editor.querySelector('#walkMinutes');
  let saved = null;
  editor.addEventListener('config-changed', (ev) => { saved = ev.detail.config; });
  check('editor shows no walk by default', walk.value === '0');
  pickOption(editor, 'walkMinutes', '8');
  check('a picked walk saves walkMinutes', saved.walkMinutes === 8, JSON.stringify(saved));
  editor.setConfig(Object.assign({}, saved, { walkMinutes: '12' }));
  check('a walk set in YAML has an option of its own, picked', walk.value === '12' && walk.options.length === 8);
  pickOption(editor, 'walkMinutes', '0');
  check('no walk leaves the option out', !('walkMinutes' in saved), JSON.stringify(saved));
}

/* The card picker's suggestion for a next departure sensor (HA 2026.6). */
{
  const offer = globalThis.window.customCards.find((c) => c.type === 'hungarian-transport-card').getEntitySuggestion;
  const hassWith = (attributes, entry) => ({
    entities: { 'sensor.x': Object.assign({ platform: 'hungarian_transport', translation_key: 'next_departure' }, entry) },
    states: { 'sensor.x': { attributes } },
  });
  const conf = (attributes, entry) => (offer(hassWith(attributes, entry), 'sensor.x') || {}).config;
  const design = 'ticket';
  const pair = { origin: 'Eger, aut\u00f3busz-\u00e1llom\u00e1s', destination: 'Miskolc, B\u00faza t\u00e9r' };
  const named = { stopName: pair.origin, destName: pair.destination };
  const type = 'custom:hungarian-transport-card';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check('a Vol\u00e1n sensor suggests a Vol\u00e1n card of its stops',
    same(conf({ feed: 'volan', ...pair }), { type, volan: true, ...named, design }));
  check('a BKK sensor suggests a BKK card', same(conf({ feed: 'bkk', ...pair }), { type, ...named, design }));
  /* Only FUTÁR's search finds a MÁV station by its name: without the key the
     suggested card would just ask for it. */
  const rail = { origin: 'Szolnok', destination: 'Kecskem\u00e9t' };
  const railCard = (feed, services) => (offer(Object.assign(hassWith({ feed, ...rail }), { services }), 'sensor.x') || {}).config;
  check('a M\u00c1V or GYSEV sensor suggests a card only with the BKK key set up',
    ['mav', 'gysev'].every((feed) => railCard(feed, { hungarian_transport: { elvira_between: {} } }) === undefined)
      && same(railCard('mav', { hungarian_transport: { futar: {} } }),
        { type, mav: true, stopName: rail.origin, destName: rail.destination, design }));
  check('a city sensor suggests that city\u2019s card',
    same(conf({ feed: 'pecs', ...pair }), { type, helyi: true, city: 'pecs', ...named, design }));
  check('no card is suggested without a destination, for a FUT\u00c1R id or another entity',
    [conf({ feed: 'volan', origin: 'Eger' }), conf({ feed: 'bkk', origin: 'BKK_F00941', destination: 'X' }),
      conf({ feed: 'volan', ...pair }, { platform: 'other' }), conf({ feed: 'volan', ...pair }, { translation_key: 'volan_timetable' }),
      (offer({}, 'sensor.none') || {}).config].every((c) => c === undefined));

  /* The stops named are found as a pick in the editor finds them. */
  const search = Lib.searchStops;
  const asked = [];
  Lib.searchStops = async (_ix, _key, q, mode, city) => {
    asked.push([q, mode, city].join('|'));
    return [{ id: 'pecs:1', name: '\u00c1rk\u00e1d parkol\u00f3' }, { id: 'pecs:2', name: '\u00c1rk\u00e1d', lat: 46.07, lon: 18.23 },
      { id: 'pecs:3', name: 'F\u0151t\u00e9r' }];
  };
  const city = { helyi: true, city: 'pecs', stopName: 'P\u00e9cs, \u00c1rk\u00e1d', destName: 'F\u0151t\u00e9r' };
  const got = await Lib.resolveNamedStops({}, '', city);
  check('a named pair becomes the stops of those names, the town left out or not',
    same(got, { stopId: 'pecs:2', stopName: '\u00c1rk\u00e1d', destKey: 'f\u0151t\u00e9r', destName: 'F\u0151t\u00e9r', destStopId: 'pecs:3',
      stopLat: 46.07, stopLon: 18.23 }) && asked[0] === 'P\u00e9cs, \u00c1rk\u00e1d|helyi|pecs', JSON.stringify([got, asked]));
  check('a name with no stop is told, a similar one is not taken',
    same(await Lib.resolveNamedStops({}, '', { ...city, destName: '\u00c1rk\u00e1d park' }), { missing: '\u00c1rk\u00e1d park' }));
  const pecsStops = Lib.searchStops;
  /* The search lists a street stop and its metro under one name. */
  Lib.searchStops = async () => [{ id: 'BKK_CSF01131', name: 'Keleti p\u00e1lyaudvar' }, { id: 'BKK_CSF1', name: 'Blaha Lujza t\u00e9r' }];
  const metro = await Lib.resolveNamedStops({}, 'k', { stopName: 'Keleti p\u00e1lyaudvar M', destName: 'Blaha Lujza t\u00e9r M' });
  check('a BKK stop named with its metro\u2019s M is found', metro.stopId === 'BKK_CSF01131' && metro.destStopId === 'BKK_CSF1', JSON.stringify(metro));
  Lib.searchStops = async (_ix, _key, _q, _mode, _city, how) => { how.indexError = new Error('HTTP 503'); return []; };
  check('an index that cannot be read is an error, not a missing stop',
    await Lib.resolveNamedStops({}, '', city).then(() => false, (err) => err.message === 'HTTP 503'));
  Lib.searchStops = pecsStops;

  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  let out = null;
  ed.addEventListener('config-changed', (ev) => { out = ev.detail.config; });
  ed.setConfig({ type, ...city });
  ed.hass = { states: {}, language: 'hu' };
  await new Promise((r) => setTimeout(r, 20));
  check('the editor saves the stops a suggestion only named', out && out.stopId === 'pecs:2' && out.destStopId === 'pecs:3', JSON.stringify(out));
  ed.remove();

  const lone = document.createElement('hungarian-transport-card');
  const board = Lib.nextBoard;
  let boards = 0;
  Lib.nextBoard = async () => { boards += 1; };
  lone.hass = { states: {}, language: 'en' };
  lone.setConfig({ type, ...city });
  document.body.appendChild(lone);
  await new Promise((r) => setTimeout(r, 20));
  check('a card that names its stops reads their board', boards > 0 && lone._config.stopId === 'pecs:2', JSON.stringify([boards, lone._config]));
  boards = 0;
  lone.setConfig({ type, ...city, destName: 'Nincs' });
  await new Promise((r) => setTimeout(r, 20));
  check('a stop not found is named on the card, with no board asked',
    boards === 0 && lone.shadowRoot.innerHTML.includes('Stop not found: Nincs'), String(boards));

  /* A search that failed is repeated by itself, at the poll's interval. */
  const keepInterval = globalThis.setInterval;
  const timers = [];
  globalThis.setInterval = (fn, ms) => { timers.push([fn, ms]); return keepInterval(() => {}, 1e6); };
  const again = () => timers.filter(([, ms]) => ms === 60000);
  Lib.searchStops = async () => { throw new Error('HTTP 503'); };
  lone.setConfig({ type, ...city, refresh: 60 });
  await new Promise((r) => setTimeout(r, 20));
  check('a failed stop search is told and tried again later',
    boards === 0 && again().length === 1 && lone.shadowRoot.innerHTML.includes('503'), JSON.stringify([boards, again().length]));
  Lib.searchStops = pecsStops;
  again()[0][0]();
  await new Promise((r) => setTimeout(r, 20));
  check('the card reads its board once the search answers', boards > 0 && lone._config.stopId === 'pecs:2', JSON.stringify([boards, lone._config]));
  globalThis.setInterval = keepInterval;

  /* A title set while the stops are looked up stays. */
  let answer = null;
  Lib.searchStops = async (...args) => { await new Promise((r) => { answer = r; }); return pecsStops(...args); };
  lone.setConfig({ type, ...city, name: 'Old' });
  await new Promise((r) => setTimeout(r, 20));
  lone.setConfig({ type, ...city, name: 'New' });
  Lib.searchStops = pecsStops;
  answer();
  await new Promise((r) => setTimeout(r, 20));
  check('a title set during the stop search is kept', lone._config.name === 'New' && lone._config.stopId === 'pecs:2', JSON.stringify(lone._config));
  lone.remove();

  /* The editor gets hass at every state change: no search at each. */
  const busy = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(busy);
  let searches = 0;
  Lib.searchStops = async () => { searches += 1; throw new Error('HTTP 503'); };
  busy.setConfig({ type, ...city });
  for (let i = 0; i < 4; i += 1) {
    busy.hass = { states: {}, language: 'hu' };
    await new Promise((r) => setTimeout(r, 5));
  }
  check('a failed stop search in the editor waits before the next', searches === 1, String(searches));
  busy.remove();
  Lib.searchStops = search;
  Lib.nextBoard = board;
}

/* EMMA matching as enrichFromHass runs it: a row's keys against a vehicle's,
   and the positions onto the rows, one vehicle to one row. */
const matchEmma = (row, vehicle) => Lib._emmaKeysMatch(Lib._emmaRowKey(row), Lib._emmaVehicleKey(vehicle));
const applyEmma = (rows, vehicles) => Lib._applyEmmaKeyed(rows, Lib._emmaKeyed(vehicles));
/* Index resolvers for direct lib calls (lib/context.js): the indexes a check
   gives (ix.city = ...), every other one missing. IX gives none. */
const noIndex = async () => { throw new Error('no such index in this check'); };
const indexes = (given) => Object.assign({ volan: noIndex, city: noIndex, mav: noIndex }, given);
const IX = Object.freeze(indexes());
check('lib is exported for tests', !!(Lib && typeof Lib.polesFromPatterns === 'function'));
const origin = { id: 'BKK_CSF01131', name: 'Keleti p\u00e1lyaudvar' };
const patterns = [{
  variants: [
    { ids: ['BKK_F01159', 'BKK_MID', 'BKK_DEST'] },
    { ids: ['BKK_IN', 'BKK_F01314'] },
  ],
  stops: {
    BKK_F01159: { id: 'BKK_F01159', name: 'Keleti p\u00e1lyaudvar', parentStationId: 'BKK_CSF01131' },
    BKK_MID: { id: 'BKK_MID', name: 'Th\u00f6k\u00f6ly \u00fat' },
    BKK_DEST: { id: 'BKK_DEST', name: 'R\u00e1kospatak utca / Cs\u00f6m\u00f6ri \u00fat' },
    BKK_IN: { id: 'BKK_IN', name: 'R\u00e1kospatak utca / Cs\u00f6m\u00f6ri \u00fat' },
    BKK_F01314: { id: 'BKK_F01314', name: 'Keleti p\u00e1lyaudvar', parentStationId: 'BKK_CSF01131' },
  },
}];
const destPoles = Lib.polesFromPatterns(patterns, origin, 'r\u00e1kospatak utca / cs\u00f6m\u00f6ri \u00fat');
check('dest poles keep only outbound', destPoles.length === 1 && destPoles[0] === 'BKK_F01159',
  JSON.stringify(destPoles));
const allPoles = Lib.polesFromPatterns(patterns, origin, '');
check('undirected poles include both directions', allPoles.length === 2, JSON.stringify(allPoles));
const shaped = Lib.journeyFromPlan({
  data: { entry: { plan: { itineraries: [
    { duration: 2000, walkTime: 400, transfers: 2, legs: [
      { mode: 'BUS', duration: 900000, distance: 1000, routeShortName: '9', headsign: 'Hosszabb', from: { name: 'A' }, to: { name: 'B' } },
    ] },
    { duration: 1532, walkTime: 199, transfers: 1, startTime: 1700000000000, legs: [
      { mode: 'TROLLEYBUS', duration: 780000, distance: 4267, routeShortName: '81', routeColor: '009EE3', routeTextColor: 'FFFFFF', headsign: 'Mexik\u00f3i \u00fat', from: { name: 'Miskolci' }, to: { name: 'Mexik\u00f3i' }, startTime: 1700000120000, endTime: 1700000900000 },
      { mode: 'WALK', duration: 78000, distance: 85, from: { name: 'Mexik\u00f3i' }, to: { name: 'Oktogon' }, startTime: 1700000900000, endTime: 1700000978000 },
      { mode: 'SUBWAY', duration: 447000, distance: 2818, routeShortName: 'M1', headsign: 'V\u00f6r\u00f6smarty t\u00e9r', from: { name: 'Mexik\u00f3i' }, to: { name: 'Oktogon' }, startTime: 1700001158000, endTime: 1700001605000 },
    ] },
  ] } } },
});
check('fastest itinerary is kept', shaped && shaped.durationMin === 26 && shaped.transfers === 1 && shaped.walkMin === 3,
  JSON.stringify(shaped && { durationMin: shaped.durationMin, walkMin: shaped.walkMin }));
check('walk leg is minutes', shaped.legs[1].walk && shaped.legs[1].minutes === 1 && shaped.legs[1].meters === 85);
check('ride leg keeps the route number', shaped.legs[0].label === '81' && shaped.legs[0].minutes === 13);
const shortWalk = Lib.journeyFromPlan({
  data: { entry: { plan: { itineraries: [{
    duration: 20, walkTime: 20, transfers: 0, startTime: 1700000000000,
    legs: [
      {
        mode: 'WALK', duration: 20000, distance: 40,
        from: { name: 'A' }, to: { name: 'B' },
        startTime: 1700000000000, endTime: 1700000020000,
      },
      {
        mode: 'BUS', duration: 600000, distance: 1000, routeShortName: '1',
        from: { name: 'B' }, to: { name: 'C' },
        startTime: 1700000020000, endTime: 1700000620000,
      },
    ],
  }] } } },
});
check('journeyFromPlan keeps a short walk',
  shortWalk && shortWalk.legs[0].walk && shortWalk.legs[0].minutes === 1
  && shortWalk.legs[0].meters === 40,
  JSON.stringify(shortWalk && shortWalk.legs && shortWalk.legs[0]));
const futarGeom = Lib.journeyFromPlan({
  data: { entry: { plan: { itineraries: [{
    duration: 780, walkTime: 0, transfers: 0, startTime: 1700000000000,
    legs: [{
      mode: 'SUBWAY', duration: 780000, distance: 4000, routeShortName: 'M4',
      routeColor: '4CA22F',
      from: { name: 'Keleti', lat: 47.500114, lon: 19.080723 },
      to: { name: 'Kelenfold', lat: 47.464516, lon: 19.019617 },
      startTime: 1700000000000, endTime: 1700000780000,
      legGeometry: { points: 'uj|`HoumsBl}Ez|J', length: 2 },
    }],
  }] } } },
});
check('journeyFromPlan keeps FUTAR legGeometry and stop coords',
  Array.isArray(futarGeom && futarGeom.legs[0].shape) && futarGeom.legs[0].shape.length >= 2
  && futarGeom.legs[0].fromLat === 47.500114 && futarGeom.legs[0].toLon === 19.019617,
  JSON.stringify(futarGeom && futarGeom.legs[0] && {
    n: futarGeom.legs[0].shape && futarGeom.legs[0].shape.length,
    first: futarGeom.legs[0].shape && futarGeom.legs[0].shape[0],
    fromLat: futarGeom.legs[0].fromLat,
  }));
const futarSegs = Lib.journeyMapSegments(futarGeom, {}, {});
check('FUTAR planner map has a Hungary segment',
  futarSegs.length >= 1 && futarSegs[0].shape[0][0] > 45 && futarSegs[0].shape[0][0] < 49,
  JSON.stringify(futarSegs[0] && futarSegs[0].shape.slice(0, 2)));
check('wait is the gap after arrival',
  shaped.legs[0].waitMin === 2 && shaped.legs[2].waitMin === 3 && shaped.waitMin === 5,
  JSON.stringify(shaped && { first: shaped.legs[0].waitMin, next: shaped.legs[2] && shaped.legs[2].waitMin, total: shaped.waitMin }));
check('bkk id becomes a plan vertex',
  Lib.planPlaceVertex('Keleti', 'BKK_CSF01131') === 'Keleti::BKK:CSF01131');
const motisShaped = Lib.journeyFromMotis({
  itineraries: [{
    duration: 12540,
    transfers: 3,
    startTime: '2026-09-22T10:39:00Z',
    endTime: '2026-09-22T14:08:00Z',
    legs: [
      { mode: 'WALK', duration: 60, distance: 80, from: { name: 'START' }, to: { name: 'Miskolci \u00c1llatkert' }, startTime: '2026-09-22T10:39:00Z', endTime: '2026-09-22T10:40:00Z' },
      { mode: 'BUS', duration: 420, routeShortName: 'ZOO', from: { name: 'Miskolci \u00c1llatkert', lat: 47.5, lon: 19.05 }, to: { name: 'Fels\u0151-Majl\u00e1th', lat: 47.51, lon: 19.06 }, startTime: '2026-09-22T10:40:00Z', endTime: '2026-09-22T10:47:00Z', legGeometry: { points: '_mdryA_`vic@_pR_pR', precision: 6 } },
      { mode: 'WALK', duration: 120, distance: 160, from: { name: 'Fels\u0151-Majl\u00e1th' }, to: { name: 'Fels\u0151-Majl\u00e1th' }, startTime: '2026-09-22T10:47:00Z', endTime: '2026-09-22T10:49:00Z' },
      { mode: 'TRAM', duration: 1980, routeShortName: '1V', from: { name: 'Fels\u0151-Majl\u00e1th' }, to: { name: 'Tiszai p\u00e1lyaudvar' }, startTime: '2026-09-22T10:52:00Z', endTime: '2026-09-22T11:25:00Z' },
      { mode: 'REGIONAL_RAIL', duration: 7920, routeShortName: '', displayName: '187 HERN\u00c1D - ZEMPL\u00c9N', from: { name: 'Miskolc-Tiszai' }, to: { name: 'Budapest-Keleti' }, startTime: '2026-09-22T11:30:00Z', endTime: '2026-09-22T13:42:00Z' },
      { mode: 'SUBWAY', duration: 780, routeShortName: 'M4', routeColor: '4ca22f', routeTextColor: 'FFFFFF', from: { name: 'Keleti p\u00e1lyaudvar' }, to: { name: 'Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s' }, startTime: '2026-09-22T13:50:00Z', endTime: '2026-09-22T14:03:00Z' },
    ],
  }],
});
check('MOTIS fastest itinerary uses seconds',
  motisShaped && motisShaped.durationMin === 209 && motisShaped.transfers === 3 && motisShaped.walkMin === 3,
  JSON.stringify(motisShaped && { durationMin: motisShaped.durationMin, walkMin: motisShaped.walkMin, transfers: motisShaped.transfers }));
check('journeyFromMotis keeps a short street walk', (() => {
  const j = Lib.journeyFromMotis({
    itineraries: [{
      duration: 600,
      transfers: 0,
      startTime: '2026-09-22T10:00:00Z',
      legs: [
        { mode: 'WALK', duration: 20, distance: 80, from: { name: 'Kossuth utca' }, to: { name: 'Meg\u00e1ll\u00f3' }, startTime: '2026-09-22T10:00:00Z', endTime: '2026-09-22T10:00:20Z' },
        { mode: 'BUS', duration: 300, routeShortName: '1', from: { name: 'Meg\u00e1ll\u00f3' }, to: { name: 'C\u00e9l' }, startTime: '2026-09-22T10:01:00Z', endTime: '2026-09-22T10:06:00Z' },
      ],
    }],
  });
  return j && j.legs[0].walk && j.legs[0].meters === 80 && j.walkMin >= 1;
})());
check('MOTIS ZOO bus is seven minutes',
  motisShaped.legs[1].label === 'ZOO' && motisShaped.legs[1].minutes === 7);
check('MOTIS rail uses displayName when short name is empty',
  motisShaped.legs[4].label === '187 HERN\u00c1D - ZEMPL\u00c9N');
check('MOTIS M4 keeps route colour',
  String(motisShaped.legs[5].color).toLowerCase() === '4ca22f');
check('MOTIS wait is the gap after arrival',
  motisShaped.legs[3].waitMin === 3 && motisShaped.legs[4].waitMin === 5
  && motisShaped.legs[5].waitMin === 8 && motisShaped.waitMin === 16,
  JSON.stringify(motisShaped && motisShaped.legs.map((l) => l.waitMin)));
check('journeyFromMotis keeps a non-empty MOTIS shape',
  Array.isArray(motisShaped.legs[1].shape) && motisShaped.legs[1].shape.length >= 2
  && motisShaped.legs[1].shape[0][0] > 45 && motisShaped.legs[1].shape[0][0] < 49
  && motisShaped.legs[1].fromLat === 47.5 && motisShaped.legs[1].toLon === 19.06,
  JSON.stringify(motisShaped.legs[1].shape && motisShaped.legs[1].shape.slice(0, 2)));
const hopSoon = new Date(Date.now() + 12 * 60000).toISOString();
const hopSooner = new Date(Date.now() + 28 * 60000).toISOString();
const hopLater = new Date(Date.now() + 40 * 60000).toISOString();
const hopEnd = new Date(Date.now() + 20 * 60000).toISOString();
const hopEnd2 = new Date(Date.now() + 36 * 60000).toISOString();
const motisBoard = Lib.rowsFromMotis({
  itineraries: [
    {
      transfers: 0,
      duration: 480,
      startTime: hopSoon,
      legs: [
        { mode: 'WALK', duration: 60, startTime: hopSoon, endTime: hopSoon },
        {
          mode: 'BUS', duration: 420, routeShortName: 'ZOO', tripId: 'hu-bkk_zoo',
          routeColor: '009EE3', routeTextColor: 'FFFFFF', headsign: 'Fels\u0151-Majl\u00e1th',
          startTime: hopSoon, endTime: hopEnd,
          legGeometry: { points: '_mdryA_`vic@_pR_pR', precision: 6 },
        },
      ],
    },
    {
      transfers: 0,
      duration: 480,
      startTime: hopSooner,
      legs: [{
        mode: 'BUS', duration: 480, routeShortName: '1', tripId: 'hu-bkk_1',
        startTime: hopSooner, endTime: hopEnd2, headsign: 'Kelenf\u00f6ld',
      }],
    },
    {
      transfers: 1,
      duration: 900,
      startTime: hopLater,
      legs: [
        { mode: 'BUS', duration: 300, routeShortName: 'X', startTime: hopLater, endTime: hopLater },
        { mode: 'SUBWAY', duration: 600, routeShortName: 'M4', startTime: hopLater, endTime: hopLater },
      ],
    },
  ],
}, { name: 'Kelenf\u00f6ld' }, 'all', 180);
check('rowsFromMotis keeps two direct hops and drops a transfer',
  motisBoard.length === 2 && motisBoard[0].label === 'ZOO' && motisBoard[1].label === '1'
  && motisBoard[0].dep > 1e9 && motisBoard[0].dep < 1e12
  && motisBoard[0].tripId.indexOf('motis:') === 0
  && Array.isArray(motisBoard[0].shape) && motisBoard[0].shape.length >= 2
  && motisBoard[0].shape[0][0] > 45 && motisBoard[0].shape[0][0] < 49,
  JSON.stringify(motisBoard.map((r) => ({ label: r.label, dep: r.dep, tripId: r.tripId }))));
{
  /* A ride with live times: startTime is the live one. */
  const board = (leg) => Lib.rowsFromMotis({ itineraries: [{ transfers: 0, legs: [Object.assign({
    mode: 'BUS', duration: 480, routeShortName: '1', startTime: hopSooner, endTime: hopEnd2,
  }, leg)] }] }, { name: 'X' }, 'all', 180)[0];
  const late = board({ realTime: true, scheduledStartTime: hopSoon });
  const planned = board({ realTime: false, scheduledStartTime: hopSooner });
  const bare = board({ realTime: true });
  check('rowsFromMotis tells the timetable time and the delay of a live ride',
    late.sched === Math.round(Date.parse(hopSoon) / 1000) && late.dep === Math.round(Date.parse(hopSooner) / 1000)
    && late.delay === late.dep - late.sched && Lib._rtMayDelay(late) === false
    && [planned, bare].every((r) => r.delay === 0 && r.sched === r.dep),
    JSON.stringify([late, planned, bare].map((r) => [r.sched, r.dep, r.delay])));
}
const mavOnly = Lib.rowsFromMotis({
  itineraries: [{
    transfers: 0, duration: 420, startTime: hopSoon,
    legs: [{
      mode: 'BUS', duration: 420, routeShortName: 'ZOO', startTime: hopSoon, endTime: hopEnd,
    }],
  }],
}, { name: 'X' }, 'mav', 180);
check('rowsFromMotis mav mode drops a bus', mavOnly.length === 0, String(mavOnly.length));
const agramPast = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
const agramPastEnd = new Date(Date.now() - 90 * 60 * 1000).toISOString();
const agramIt = {
  itineraries: [{
    transfers: 0, duration: 18000, startTime: agramPast,
    legs: [{
      mode: 'RAIL', duration: 18000, displayName: '204 AGRAM - T\u00d3PART',
      tripId: '20260922_15:35_hu-mav_35051884_2656.',
      startTime: agramPast, endTime: agramPastEnd,
      legGeometry: { points: '_mdryA_`vic@_pR_pR', precision: 6 },
    }],
  }],
};
const agramDropped = Lib.rowsFromMotis(agramIt, { name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r' }, 'all', 180);
const agramKept = Lib.rowsFromMotis(agramIt, { name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r' }, 'all', 180, {
  now: Math.floor(Date.parse(agramPast) / 1000), keepPast: true,
});
check('rowsFromMotis drops a past AGRAM without keepPast', agramDropped.length === 0);
check('rowsFromMotis keeps AGRAM when anchored to its dep',
  agramKept.length === 1 && /AGRAM/i.test(agramKept[0].label));
let motisFetch = 0;
const origMotisFetch = Lib.transitousFetch;
const origMotisPlace = Lib.transitousPlace;
Lib.transitousPlace = async () => '47.5,19.05';
Lib.transitousFetch = async () => {
  motisFetch += 1;
  return { itineraries: [] };
};
const kept = await Lib.fillTransitousIfEmpty(
  [{ label: '7', dep: Math.floor(Date.now() / 1000) + 120, sched: Math.floor(Date.now() / 1000) + 120 }],
  { name: 'A' }, { name: 'B' }, { minutesAfter: 60, mode: 'all' },
);
check('fillTransitousIfEmpty skips Transitous when rows exist',
  motisFetch === 0 && kept.length === 1 && kept[0].label === '7',
  String(motisFetch));
Lib.transitousFetch = async () => {
  motisFetch += 1;
  return {
    itineraries: [{
      transfers: 0, duration: 420, startTime: hopSoon,
      legs: [{
        mode: 'BUS', duration: 420, routeShortName: 'ZOO', tripId: 'hu-bkk_zoo',
        startTime: hopSoon, endTime: hopEnd, headsign: 'Kelenf\u00f6ld',
        legGeometry: { points: '_mdryA_`vic@_pR_pR', precision: 6 },
      }],
    }],
  };
};
const filled = await Lib.fillTransitousIfEmpty([], { name: 'A' }, { name: 'B' }, { minutesAfter: 180, mode: 'all' });
check('fillTransitousIfEmpty uses MOTIS when the board is empty',
  motisFetch === 1 && filled.length === 1 && filled[0].label === 'ZOO'
  && filled[0].tripId.indexOf('motis:') === 0,
  JSON.stringify(filled.map((r) => r.label)));
Lib.transitousFetch = origMotisFetch;
Lib.transitousPlace = origMotisPlace;
check('BKK id prefers a hu-bkk Transitous hit',
  Lib.pickTransitousHit([
    { id: 'hu-volanbusz_1', name: 'Keleti p\u00e1lyaudvar', lat: 1, lon: 1 },
    { id: 'hu-bkk_CS056233', name: 'Keleti p\u00e1lyaudvar', lat: 47.5, lon: 19.08 },
  ], { id: 'BKK_CSF01131', name: 'Keleti p\u00e1lyaudvar' }).id === 'hu-bkk_CS056233');
check('Kelenf\u00f6ld MAV id prefers rail over coach station',
  Lib.pickTransitousHit([
    { id: 'at-Railway-x', name: 'Budapest-Kelenf\u00f6ld', lat: 47.46, lon: 19.02 },
    { id: 'hu-volanbusz_773538', name: 'Budapest, Kelenf\u00f6ld aut.\u00e1ll.', lat: 47.46, lon: 19.02 },
    { id: 'hu-bkk_CS056215', name: 'Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s', lat: 47.46, lon: 19.02 },
  ], { id: 'BKK_005501024', name: 'Kelenf\u00f6ld' }).id === 'at-Railway-x');
check('BKK CSF parent maps to Transitous child F stop',
  Lib.bkkTransitousStopIds('BKK_CSF01507').indexOf('hu-bkk_F01507') >= 0
  && Lib.bkkTransitousStopIds('BKK_005501024').length === 0);
check('Mester / Konyves geocode prefers the named stop over Kobanyai BKK hit',
  Lib.pickTransitousHit([
    { id: 'hu-Kecskemét_SA445', name: 'Könyves Kálmán körút 55.', lat: 46.89, lon: 19.67 },
    { id: 'hu-volanbusz_hkir_773520', name: 'Mester utca / Könyves Kálmán körút', lat: 47.47, lon: 19.08 },
    { id: 'hu-bkk_008148', name: 'Kőbányai út / Könyves Kálmán körút', lat: 47.486, lon: 19.107 },
  ], { id: 'BKK_CSF01507', name: 'Mester utca / Könyves Kálmán körút' }, 'tram').id === 'hu-volanbusz_hkir_773520');
check('Transitous keeps Hungarian stops',
  Lib.transitousInHungary({ id: 'hu-mvk_1', name: 'X' })
  && !Lib.transitousInHungary({ id: 'de-db_1', name: 'Berlin' }));
check('Transitous keeps Hungarian addresses without a hu- id',
  Lib.transitousInHungary({ name: 'Kossuth', lat: 47.19, lon: 18.41, type: 'ADDRESS' })
  && !Lib.transitousInHungary({ name: 'Berlin', lat: 52.52, lon: 13.40, type: 'ADDRESS' }));
check('place origins are geo, node, address and place',
  Lib.isPlaceStop({ id: 'geo:47.1,18.4' })
  && Lib.isPlaceStop({ id: 'node/[1]' })
  && Lib.isPlaceStop({ id: 'x', kind: 'address' })
  && !Lib.isPlaceStop({ id: 'BKK_1' }));
const origGeo = Lib.transitousGeocode;
const origSearchStops = Lib.searchStops;
Lib.transitousGeocode = async () => [{
  id: 'hu-mvk_643641', name: 'Miskolci \u00c1llatkert', lat: 48.12, lon: 20.65,
  areas: [{ name: 'Miskolc', adminLevel: 8, unique: true }],
}];
Lib.searchStops = async () => [];
const plannerHits = await Lib.searchPlannerStops(IX, 'k', '\u00c1llatkert');
check('planner search keeps Transitous when GTFS is empty',
  plannerHits.some((h) => h.id === 'hu-mvk_643641')
  && plannerHits.find((h) => h.id === 'hu-mvk_643641').lat === 48.12
  && plannerHits.find((h) => h.id === 'hu-mvk_643641').label.indexOf('Miskolc') >= 0,
  JSON.stringify(plannerHits.map((h) => h.id)));
Lib.transitousGeocode = async () => [{
  id: 'hu-bkk_CS056215', name: 'Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s', lat: 47.46, lon: 19.02,
  areas: [{ name: 'Magyarorsz\u00e1g' }],
}];
Lib.searchStops = async () => [{
  id: 'volan_773538_99', name: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s',
  label: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s (Vol\u00e1n)',
}];
const mergedHits = await Lib.searchPlannerStops(IX, 'k', 'Kelenf\u00f6ld');
check('planner search remaps Transitous BKK onto a FUTAR id',
  mergedHits.filter((h) => /kelenf/i.test(h.name || h.label || '')).length === 1
  && mergedHits.some((h) => h.id === 'BKK_CS056215')
  && !mergedHits.some((h) => h.id === 'volan_773538_99')
  && !mergedHits.some((h) => h.id === 'hu-bkk_CS056215')
  && Number(mergedHits.find((h) => h.id === 'BKK_CS056215').lat) === 47.46,
  JSON.stringify(mergedHits.map((h) => ({ id: h.id, lat: h.lat }))));
Lib.transitousGeocode = async () => [];
let bkkSearch = 0;
Lib.searchStops = async () => {
  bkkSearch += 1;
  return [{ id: 'BKK_X', name: 'Fallback' }];
};
const fallbackHits = await Lib.searchPlannerStops(IX, 'k', 'zzzz');
check('empty Transitous search falls back to BKK',
  fallbackHits[0] && fallbackHits[0].id === 'BKK_X' && bkkSearch === 1);
{
  const offline = async () => { throw new Error('offline'); };
  const search = () => Lib.searchPlannerStops(IX, 'k', 'zzzz').then((hits) => hits.length, (err) => err.i18nKey);
  const got = {};
  Lib.searchStops = async () => [];
  got.none = await search();
  Lib.transitousGeocode = offline;
  got.oneDown = await search();
  Lib.searchStops = offline;
  got.bothDown = await search();
  check('planner search: no source to ask is an error, not an empty list',
    got.none === 0 && got.oneDown === 0 && got.bothDown === 'errStopSearch', JSON.stringify(got));
}
Lib.transitousGeocode = origGeo;
Lib.searchStops = origSearchStops;
const kelenfoldGtfs = {
  i: 0,
  id: 'volan_773538_99',
  name: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s',
  num: '773538',
  op: 0,
  key: Lib.norm('Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s'),
  fold: Lib.fold('Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s'),
};
const mockVolanIdx = {
  s: [],
  t: [],
  stops: [kelenfoldGtfs],
  ops: [{ i: 0, id: 'volan', name: 'Vol\u00e1n' }],
  byNum: new Map([['0:773538', kelenfoldGtfs]]),
  byKey: new Map([['0:' + kelenfoldGtfs.key, kelenfoldGtfs]]),
};
const kelenIx = indexes();
kelenIx.volan = async () => mockVolanIdx;
kelenIx.city = async () => { throw new Error('skip-city'); };
Lib.transitousGeocode = async () => [];
const hopGtfs = await Lib.searchStops(kelenIx, '', 'Kelenf\u00f6ld', 'all');
check('hop searchStops all returns Vol\u00e1n GTFS from mock index',
  hopGtfs.some((h) => h.id === 'volan_773538_99'),
  JSON.stringify(hopGtfs.map((h) => h.id)));
Lib.transitousGeocode = async () => [{
  id: 'hu-volanbusz_hkir_773538',
  name: 'Budapest, Kelenf\u00f6ld aut.\u00e1ll.',
  lat: 47.464,
  lon: 19.023,
  areas: [{ name: 'Magyarorsz\u00e1g' }],
}];
const hopMotis = await Lib.searchStops(kelenIx, '', 'Kelenf\u00f6ld aut', 'all');
check('hop searchStops remaps Transitous Vol\u00e1n id to GTFS',
  hopMotis.some((h) => h.id === 'volan_773538_99')
  && !hopMotis.some((h) => /^hu-volanbusz_/i.test(h.id)),
  JSON.stringify(hopMotis.map((h) => h.id)));
Lib.searchStops = async () => [];
const plannerRemap = await Lib.searchPlannerStops(kelenIx, '', 'Kelenf\u00f6ld aut');
check('planner remaps Transitous Vol\u00e1n id to GTFS',
  plannerRemap.some((h) => h.id === 'volan_773538_99')
  && !plannerRemap.some((h) => /^hu-volanbusz_/i.test(h.id))
  && plannerRemap.find((h) => h.id === 'volan_773538_99').lat === 47.464,
  JSON.stringify(plannerRemap.map((h) => ({ id: h.id, lat: h.lat }))));
Lib.transitousGeocode = async () => Array.from({ length: 20 }, (_, i) => ({
  id: 'hu-bkk_CS' + String(i).padStart(6, '0'),
  name: 'Stop ' + i,
  lat: 47.5,
  lon: 19.0,
  areas: [{ name: 'Magyarorsz\u00e1g' }],
}));
Lib.searchStops = async () => Array.from({ length: 12 }, (_, i) => ({
  id: 'szombathely:x' + i, name: 'City ' + i, city: true, label: 'City ' + i,
})).concat([{
  id: 'volan_773538_99',
  name: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s',
  label: 'Budapest, Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s (Vol\u00e1n)',
}]);
const capped = await Lib.searchPlannerStops(kelenIx, 'k', 'allomas');
check('planner cap keeps Vol\u00e1n GTFS among Transitous hits',
  capped.some((h) => h.id === 'volan_773538_99') && capped.length <= 24,
  JSON.stringify(capped.map((h) => h.id)));
Lib.transitousGeocode = async () => [{
  type: 'ADDRESS', id: '', name: 'Kossuth Lajos utca', lat: 47.191, lon: 18.411,
  areas: [
    { name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r', adminLevel: 8, unique: true },
    { name: 'Magyarorsz\u00e1g' },
  ],
}];
Lib.searchStops = async () => [];
const streetHits = await Lib.searchPlannerStops(kelenIx, 'k', 'Kossuth Lajos utca');
check('planner search includes a street address',
  streetHits.some((h) => h.kind === 'address' && /^geo:/.test(h.id)
    && h.label.indexOf('Sz\u00e9kesfeh\u00e9rv\u00e1r') >= 0),
  JSON.stringify(streetHits.map((h) => ({ id: h.id, kind: h.kind, label: h.label }))));
Lib.transitousGeocode = async () => [{
  type: 'PLACE', id: 'node/[1]', name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r', lat: 47.19, lon: 18.41,
  areas: [{ name: 'Magyarorsz\u00e1g' }, { name: 'Sz\u00e9kesfeh\u00e9rv\u00e1r', adminLevel: 8, unique: true }],
}];
const cityHits = await Lib.searchPlannerStops(kelenIx, 'k', 'Sz\u00e9kesfeh\u00e9rv\u00e1r');
check('planner search includes a city place',
  cityHits.some((h) => h.kind === 'place' && h.id === 'node/[1]'),
  JSON.stringify(cityHits.map((h) => ({ id: h.id, kind: h.kind }))));
check('plannerHitLabel tags an address',
  Lib.plannerHitLabel({ kind: 'address', name: 'Kossuth', label: 'Kossuth (X)' }, 'hu').indexOf('c\u00edm') >= 0);
Lib.searchStops = origSearchStops;
Lib.transitousGeocode = origGeo;
let seenStopOpts = null;
Lib.searchStops = async function (_ix, apiKey, q, mode, city, opts) {
  seenStopOpts = opts;
  return [];
};
Lib.transitousGeocode = async () => [{
  id: 'hu-bkk_1', name: 'X', lat: 47.5, lon: 19.08,
  areas: [{ name: 'Magyarorsz\u00e1g' }],
}];
await Lib.searchPlannerStops(IX, 'k', 'X');
check('planner search skips a second Transitous volan geocode',
  seenStopOpts && seenStopOpts.skipTransitousVolan === true,
  JSON.stringify(seenStopOpts));
Lib.searchStops = origSearchStops;
{
  /* A common street name: the Volán index has it in every town and the
     cities' indexes too, all before Budapest by label or by group. The BKK
     stop FUTÁR found is still among the planner's hits. */
  const keep = {
    volanSearchStops: Lib.volanSearchStops, citySearchAll: Lib.citySearchAll, cityOpId: Lib.cityOpId,
    withGtfsCoords: Lib.withGtfsCoords, fetch: Lib.fetch, transitousGeocode: Lib.transitousGeocode,
  };
  const names = Array.from({ length: 30 }, (_, i) => String.fromCharCode(65 + (i % 26)) + (i > 25 ? 'b' : 'a') + 'falva');
  Lib.volanSearchStops = async () => names.map((n, i) => ({
    id: 'volan_' + (700000 + i), name: n + ', Pet\u0151fi utca', lat: 46 + i / 20, lon: 18 + i / 20,
  }));
  Lib.citySearchAll = () => names.map((n, i) => ({ id: 'c' + i + ':1', name: 'Pet\u0151fi utca ' + n, lat: 46 + i / 20, lon: 20 + i / 20 }));
  Lib.cityOpId = (_idx, stop) => String(stop.id).split(':')[0];
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  Lib.fetch = async () => ({ data: { references: { stops: {
    BKK_F1: { id: 'BKK_F1', name: 'Pet\u0151fi h\u00edd, budai h\u00eddf\u0151', lat: 47.4777, lon: 19.0617, type: 'BUS' },
  } } } });
  const ix = indexes();
  ix.city = async () => ({ ops: names.map((n, i) => ({ id: 'c' + i, name: n })) });
  Lib.transitousGeocode = async () => [];
  const all = await Lib.searchStops(ix, 'k', 'Pet\u0151fi', 'all', '', { skipTransitousVolan: true });
  const down = await Lib.searchPlannerStops(ix, 'k', 'Pet\u0151fi');
  /* Transitous answering with a full list that lacks the stop. */
  Lib.transitousGeocode = async () => Array.from({ length: 20 }, (_, i) => ({
    id: 'hu-x_' + i, name: 'Pet\u0151fi t\u00e9r ' + i, lat: 46 + i / 20, lon: 22, areas: [{ name: 'Magyarorsz\u00e1g' }],
  }));
  const up = await Lib.searchPlannerStops(ix, 'k', 'Pet\u0151fi');
  Object.assign(Lib, keep);
  const has = (hits) => hits.some((h) => h.id === 'BKK_F1');
  const count = (hits, re) => hits.filter((h) => re.test(h.id)).length;
  check('a common name\u2019s Vol\u00e1n and city stops leave room for the BKK stop FUT\u00c1R found',
    has(all) && has(down) && has(up)
    && count(all, /^volan_/) === 20 && count(all, /^c\d/) === 30
    && down.length === 24 && count(down, /^volan_/) > 5 && count(down, /^c\d/) > 5
    && up.length === 24 && up[0].id === 'hu-x_0' && count(up, /^hu-x_/) > 5,
    JSON.stringify({ all: all.length, down: down.map((h) => h.id), up: up.map((h) => h.id) }));
}
Lib.transitousGeocode = origGeo;
check('dest extras keep Transitous coordinates', (() => {
  const rows = Lib.destHitsForQuery([], 'kelen', [{
    id: 'hu-bkk_CS056215', name: 'Kelenf\u00f6ld vas\u00fat\u00e1llom\u00e1s', lat: 47.46, lon: 19.02,
  }]);
  return rows[0] && rows[0].lat === 47.46 && rows[0].lon === 19.02;
})());

const origPlace = Lib.planPlace;
const origFetch = Lib.fetch;
const origMotis = Lib.transitousJourney;
const origCityRail = Lib.cityRailJourney;
Lib.planPlace = async () => 'Keleti::BKK:CSF01131';
Lib.cityRailJourney = async () => null;
let motisCalls = 0;
let futarCalls = 0;
Lib.transitousJourney = async () => {
  motisCalls += 1;
  return { durationMin: 99, walkMin: 0, waitMin: 0, transfers: 0, legs: [{ walk: false, label: 'ZOO', minutes: 7 }] };
};
Lib.fetch = async () => {
  futarCalls += 1;
  return {
    data: { entry: { plan: { itineraries: [{
      duration: 600, walkTime: 0, transfers: 0,
      startTime: 1700000000000,
      legs: [{
        mode: 'BUS', duration: 600000, routeShortName: '7',
        from: { name: 'A' }, to: { name: 'B' },
        startTime: 1700000000000, endTime: 1700000600000,
      }],
    }] } } },
  };
};
const motisFirst = await Lib.planJourney(IX, 'k', { id: 'BKK_A', name: 'A' }, { id: 'BKK_B', name: 'B' });
check('Transitous ride skips FUTAR',
  motisFirst && motisFirst.legs[0].label === 'ZOO' && motisCalls === 1 && futarCalls === 0,
  JSON.stringify({ label: motisFirst && motisFirst.legs[0] && motisFirst.legs[0].label, motisCalls, futarCalls }));
Lib.transitousJourney = async () => {
  motisCalls += 1;
  return null;
};
const futarNext = await Lib.planJourney(IX, 'k', { id: 'miskolc:zoo', name: 'Miskolci \u00c1llatkert' }, { id: 'BKK_005501024', name: 'Kelenf\u00f6ld' });
check('empty Transitous falls back to FUTAR',
  futarNext && futarNext.legs[0].label === '7' && futarCalls === 1,
  JSON.stringify({ label: futarNext && futarNext.legs[0] && futarNext.legs[0].label, futarCalls }));
Lib.planPlace = origPlace;
Lib.fetch = origFetch;
Lib.transitousJourney = origMotis;
Lib.cityRailJourney = origCityRail;
const cityIdx = {
  c: [['1111111', '20000101', '20991231']],
  ops: [{ i: 0, id: 'miskolc', name: 'Miskolc \u2014 MVK' }],
  byNum: new Map(),
  byKey: new Map(),
  stops: [
    { i: 0, op: 0, id: 'miskolc:zoo', name: 'Miskolci \u00c1llatkert', fold: Lib.fold('Miskolci \u00c1llatkert') },
    { i: 1, op: 0, id: 'miskolc:fm1', name: 'Fels\u0151-Majl\u00e1th', fold: Lib.fold('Fels\u0151-Majl\u00e1th') },
    { i: 2, op: 0, id: 'miskolc:fm2', name: 'Fels\u0151-Majl\u00e1th', fold: Lib.fold('Fels\u0151-Majl\u00e1th') },
    { i: 3, op: 0, id: 'miskolc:tiszai', name: 'Tiszai p\u00e1lyaudvar', fold: Lib.fold('Tiszai p\u00e1lyaudvar') },
    { i: 4, op: 0, id: 'miskolc:buza', name: 'B\u00faza t\u00e9r aut\u00f3busz-\u00e1llom\u00e1s', fold: Lib.fold('B\u00faza t\u00e9r aut\u00f3busz-\u00e1llom\u00e1s') },
  ],
  t: [
    [0, 'ZOO', [0, 1], [940, 947]],
    [0, '1', [2, 3], [100, 122]],
    [0, '2', [0, 4], [0, 5]],
  ],
};
const hubPath = Lib.cityHubPaths(cityIdx, cityIdx.stops[0], 1)[0];
check('city feed reaches the station in two rides',
  hubPath && hubPath.hubName === 'Tiszai p\u00e1lyaudvar'
  && hubPath.edges.some((edge) => edge.route === 'ZOO')
  && hubPath.edges.some((edge) => edge.walk)
  && hubPath.edges.some((edge) => edge.route === '1'),
  JSON.stringify(hubPath && { hub: hubPath.hubName, minutes: hubPath.minutes, edges: hubPath.edges.map((e) => e.route || 'walk') }));
check('cheaper bus station is not a rail hub',
  !Lib.isRailHubName('B\u00faza t\u00e9r aut\u00f3busz-\u00e1llom\u00e1s')
  && Lib.isRailHubName('Tiszai p\u00e1lyaudvar')
  && hubPath && hubPath.hubName === 'Tiszai p\u00e1lyaudvar');
check('Tiszai tokens match Miskolc-Tiszai',
  Lib.foldTokenMatch('tiszai palyaudvar', 'Miskolc-Tiszai')
  && !Lib.foldTokenMatch('tiszai palyaudvar', 'Miskolc-G\u00f6m\u00f6ri'));
check('Kelenf\u00f6ld is a rail dest, Pap\u00edrgy\u00e1r is not',
  Lib.isRailDest({ name: 'Kelenf\u00f6ld' }) && !Lib.isRailDest({ name: 'Pap\u00edrgy\u00e1r' }));

let depCalls = 0;
const origDep = Lib.departures;
const origFillMotis = Lib.fillTransitousIfEmpty;
Lib.fillTransitousIfEmpty = async (rows) => rows || [];
Lib.departures = async () => {
  depCalls += 1;
  await new Promise((r) => setTimeout(r, 40));
  return [];
};
const c2 = document.createElement('hungarian-transport-card');
c2.hass = { states: {}, language: 'hu' };
c2.setConfig({
  stopId: 'BKK_CSF01131',
  destKey: 'kelenf\u00f6ld',
  destName: 'Kelenf\u00f6ld',
  stopName: 'Keleti',
  routeIds: ['BKK_5400'],
  apiKey: 'k',
  language: 'hu',
});
document.body.appendChild(c2);
await new Promise((r) => setTimeout(r, 80));
check('setConfig then attach fetches once', depCalls === 1, String(depCalls));
Lib.departures = origDep;
Lib.fillTransitousIfEmpty = origFillMotis;

const pts = Lib.decodePolyline('_p~iF~ps|U');
check('decodePolyline yields coordinates',
  Array.isArray(pts) && pts.length >= 1 && Number.isFinite(pts[0][0]) && Number.isFinite(pts[0][1]),
  JSON.stringify(pts.slice(0, 2)));
const motisPts = Lib.decodePolyline({ points: '_mdryA_`vic@_pR_pR', precision: 6 });
check('decodePolyline honors MOTIS precision 6 near Hungary',
  Array.isArray(motisPts) && motisPts.length >= 2
  && motisPts[0][0] > 46 && motisPts[0][0] < 49
  && motisPts[0][1] > 16 && motisPts[0][1] < 23,
  JSON.stringify(motisPts.slice(0, 2)));
const scaledWrong = Lib.decodePolyline('_p~iF~ps|U');
check('string polyline still uses Google 1e5',
  Array.isArray(scaledWrong) && scaledWrong.length >= 1
  && scaledWrong[0][0] > 38 && scaledWrong[0][0] < 39
  && scaledWrong[0][1] < -120,
  JSON.stringify(scaledWrong.slice(0, 1)));
check('decodePolyline retries precision 6 when 1e5 is off the globe',
  (() => {
    const recovered = Lib.decodePolyline('_mdryA_`vic@_pR_pR');
    return Array.isArray(recovered) && recovered.length >= 2
      && recovered[0][0] > 46 && recovered[0][0] < 49
      && recovered[0][1] > 16 && recovered[0][1] < 23;
  })());
check('FUTAR {points,length} is not retried as MOTIS precision 6',
  (() => {
    const pts = Lib.decodePolyline({ points: '_mdryA_`vic@_pR_pR', length: 2 });
    return !pts.length;
  })());
check('FUTAR Google object stays in Hungary at 1e5',
  (() => {
    const pts = Lib.decodePolyline({ points: 'uj|`HoumsBl}Ez|J', length: 2 });
    return Array.isArray(pts) && pts.length >= 2
      && pts[0][0] > 46 && pts[0][0] < 49
      && pts[0][1] > 16 && pts[0][1] < 23;
  })());
check('finiteLatLon rejects off-globe MOTIS-as-1e5 coords',
  Lib.finiteLatLon(475.18, 190.78) == null
  && Lib.finiteLatLon(47.5, 19.05) != null);
check('finiteLatLon rejects null-island from Number(null)',
  Lib.finiteLatLon(null, null) == null
  && Lib.finiteLatLon(0, 0) == null
  && Lib.finiteLatLon('', '') == null
  && Lib.finiteLatLon(undefined, undefined) == null);
check('mapGpsLatLon drops null-island and Gulf of Guinea',
  Lib.mapGpsLatLon(0, 0) == null
  && Lib.mapGpsLatLon('', '') == null
  && Lib.mapGpsLatLon(null, null) == null
  && Lib.mapGpsLatLon(0.47, 0.19) == null
  && Lib.mapGpsLatLon(47.5, 19.05) != null
  && Lib.mapGpsLatLon(48.2, 16.37) != null);
const loc = Lib.vehicleLoc({ location: { lat: 47.5, lon: 19.05 } });
check('vehicleLoc reads BKK location', loc.lat === 47.5 && loc.lon === 19.05, JSON.stringify(loc));
const locZero = Lib.vehicleLoc({ location: { lat: '', lon: '' } });
check('vehicleLoc empty strings are not GPS',
  !Number.isFinite(locZero.lat) && !Number.isFinite(locZero.lon), JSON.stringify(locZero));
{
  const painted = Lib.asRow({
    label: '7', lat: 0, lon: 0, dep: Math.floor(Date.now() / 1000) + 120, rawType: 'BUS',
  }, 'Csepel', 'hu');
  check('asRow 0,0 is not live GPS',
    painted.hasGps === false && painted.lat == null && painted.lon == null);
}
check('no basemap comes from CARTO or needs an API key', !/cartocdn|carto\.com|\?key=|api_key=/.test(src));

const mapped = document.createElement('hungarian-transport-card');
document.body.appendChild(mapped);
mapped.hass = { states: {}, language: 'hu' };
mapped.setConfig({ language: 'hu' });
mapped._rows = [{
  type: 'BUS', icon: 'mdi:bus', label: '7', headsign: 'Csepel',
  depTs: now + 120, schedTs: now + 120, attime: '10:02', predicted_attime: '10:02',
  color: '009EE3', textcolor: 'ffffff', hasLocation: true, tripId: 'BKK_X',
  wheelchair: false, bikesAllowed: false, booking: false, delay: 0, travelMin: null,
}];
mapped._paint();
check('mapped trip rows are clickable', mapped.shadowRoot.innerHTML.includes('row-clickable'));
check('map marker button is rendered',
  mapped.shadowRoot.innerHTML.includes('mdi:map-marker-outline')
  && mapped.shadowRoot.innerHTML.includes('class="map-open"'));
let vehicleOpened = 0;
mapped._openVehicleMap = () => { vehicleOpened += 1; };
const tr = mapped.shadowRoot.querySelector('tr[data-row-index]');
if (tr) tr.dispatchEvent(new Event('click', { bubbles: true, composed: true }));
check('row click opens the vehicle map', vehicleOpened === 1, String(vehicleOpened));
const btn = mapped.shadowRoot.querySelector('button.map-open');
vehicleOpened = 0;
if (btn) btn.dispatchEvent(new Event('click', { bubbles: true, composed: true }));
check('map button click opens the vehicle map', vehicleOpened === 1, String(vehicleOpened));

check('all mode keeps volan coaches',
  Lib.routeMatchesMode({ type: 'COACH', id: 'volan_1' }, 'all'));
check('all mode keeps city buses',
  Lib.routeMatchesMode({ type: 'BUS', id: 'BKK_0085' }, 'all'));
check('all mode keeps mav trains',
  Lib.routeMatchesMode({ type: 'RAIL', id: 'BKK_0055' }, 'all'));
check('bkk mode still drops volan',
  !Lib.routeMatchesMode({ type: 'COACH', id: 'volan_1' }, 'bkk'));

const plan = document.createElement('hungarian-transit-stop-card-plan');
document.body.appendChild(plan);
plan.hass = { states: {}, language: 'hu' };
plan.setConfig({ language: 'hu' });
plan.setConfig({ language: 'hu', walkMinutes: 12 });
check('the planner card drops the departure card’s walk to the stop', !plan._config.walkMinutes, String(plan._config.walkMinutes));
plan.setConfig({ language: 'hu' });
check('planner does not auto-refresh, but its countdowns tick',
  plan._shouldPoll() === false
  && plan._tick !== null
  && card._shouldPoll() === true,
  JSON.stringify({ planPoll: plan._shouldPoll(), planTick: !!plan._tick, hopPoll: card._shouldPoll() }));
const planHtml = plan.shadowRoot.innerHTML;
check('planner title is Tervezo', planHtml.includes('Tervez\u0151'));
check('planner has origin and destination fields',
  planHtml.includes('id="pq"') && planHtml.includes('id="pdq"') && !planHtml.includes('id="routes"'));
check('planner has look-ahead chips', planHtml.includes('id="pmin"') && planHtml.includes('El\u0151retekint\u00e9s'));
check('planner has swap button', planHtml.includes('id="pswap"') && planHtml.includes('Csere'));
const origPlannerSearch = Lib.searchPlannerStops;
Lib.searchPlannerStops = async () => [];
plan.setConfig({ language: 'en' });
await plan._searchOrigin('zzzzzz');
const originHint = (plan.shadowRoot.querySelector('#phits') || {}).innerHTML || '';
check('planner empty origin is not a BKK-only message',
  /No stop matches this search/i.test(originHint) && !/No BKK stop/i.test(originHint),
  originHint.slice(0, 160));
Lib.searchPlannerStops = origPlannerSearch;
plan.setConfig({ language: 'hu' });
plan._rows = [];
plan._loading = false;
plan._err = '';
plan._config = Object.assign({}, plan._config, {
  stopId: 'geo:47.19,18.41', destKey: 'cel', destName: 'C\u00e9l',
});
plan._plan.adopt(shaped);
plan._paint();
let journeyMapOpened = 0;
plan._openJourneyMap = () => { journeyMapOpened += 1; };
{
  const pmapNow = plan.shadowRoot.querySelector('#pmap');
  if (pmapNow) pmapNow.dispatchEvent(new Event('click', { bubbles: true, composed: true }));
}
check('empty planner shows the transfer journey',
  plan.shadowRoot.innerHTML.includes('\u00c1tsz\u00e1ll\u00e1ssal')
  && plan.shadowRoot.innerHTML.includes('Gyalogl\u00e1s')
  && plan.shadowRoot.innerHTML.includes('>81<')
  && plan.shadowRoot.innerHTML.includes('background:#009EE3')
  && plan.shadowRoot.innerHTML.includes('V\u00e1rakoz\u00e1s 2 perc'));
check('empty planner does not show no-departures over a journey',
  !/Nincs k\u00f6zelg\u0151 indul\u00e1s/.test(plan.shadowRoot.innerHTML)
  && !/No upcoming departures/.test(plan.shadowRoot.innerHTML));
check('empty planner journey paint includes the map button',
  plan.shadowRoot.innerHTML.includes('id="pmap"')
  && plan.shadowRoot.innerHTML.includes('T\u00e9rk\u00e9p'));
check('empty planner transfer summary includes an inline map',
  plan.shadowRoot.innerHTML.includes('id="pjmap"')
  && !!plan.shadowRoot.querySelector('#pjmap')
  && plan.shadowRoot.querySelector('#pjmap').classList.contains('j-map'));
{
  const noGeom = Lib.journeyMapSegments(
    { legs: [{ walk: true, from: 'A', to: 'B', minutes: 5 }] },
    { stopLat: 48.1, stopLon: 20.7 },
    { destLat: 47.5, destLon: 19.04 },
  );
  check('city-rail journey still maps origin to dest',
    noGeom.length === 1 && noGeom[0].shape[0][0] === 48.1 && noGeom[0].shape[1][0] === 47.5);
}
{
  const twoRide = {
    legs: [
      {
        walk: false, label: 'M3', color: '005CA5',
        shape: [[47.53, 19.07], [47.49, 19.06]],
      },
      {
        walk: false, label: 'M4', color: '4CA22F',
        fromLat: 47.49, fromLon: 19.06, toLat: 47.46, toLon: 19.02,
      },
    ],
  };
  const twoSegs = Lib.journeyMapSegments(twoRide, {}, {});
  check('two ride legs both become map segments',
    twoSegs.length === 2
    && twoSegs[0].shape[0][0] === 47.53
    && twoSegs[1].shape[1][0] === 47.46
    && twoSegs[0].color.toLowerCase() === '#005ca5'
    && twoSegs[1].color.toLowerCase() === '#4ca22f',
    JSON.stringify(twoSegs.map((s) => ({ n: s.shape.length, color: s.color, last: s.shape[s.shape.length - 1] }))));
  const lats = twoSegs.flatMap((s) => s.shape.map((p) => p[0]));
  check('two-vehicle bounds cover both rides',
    Math.min(...lats) === 47.46 && Math.max(...lats) === 47.53);
}
{
  const used = {};
  const a = Lib.mapRouteColor({ label: '7', color: '009EE3' }, used);
  const b = Lib.mapRouteColor({ label: '110', color: '009EE3' }, used);
  const c = Lib.mapRouteColor({ label: '7', color: '009EE3' }, used);
  check('same hex on two labels becomes two colors',
    a === c && a !== b && a === '#009ee3',
    JSON.stringify({ a, b, c }));
}
{
  const chained = {
    legs: [
      { walk: false, label: '81', fromLat: 47.50, fromLon: 19.08, toLat: 47.51, toLon: 19.09 },
      { walk: false, label: 'M1' },
    ],
  };
  Lib.stitchJourneyLegCoords(chained);
  check('stitch copies the previous ride end onto the next leg',
    chained.legs[1].fromLat === 47.51 && chained.legs[1].fromLon === 19.09);
}
{
  const origShape = Lib.motisTripShape;
  Lib.motisTripShape = async (id) => (
    String(id).indexOf('m4') >= 0 ? [[47.49, 19.06], [47.464, 19.02]] : []
  );
  const filled = {
    legs: [
      { walk: false, label: 'M3', shape: [[47.53, 19.07], [47.49, 19.06]] },
      { walk: false, label: 'M4', tripId: 'hu-bkk_m4' },
    ],
  };
  await Lib.fillJourneyShapes(filled);
  Lib.motisTripShape = origShape;
  check('fillJourneyShapes loads the second vehicle polyline',
    Lib.validMapShape(filled.legs[1].shape).length >= 2
    && filled.legs[1].shape[1][0] === 47.464);
}
const pmap = plan.shadowRoot.querySelector('#pmap');
if (pmap) pmap.dispatchEvent(new Event('click', { bubbles: true, composed: true }));
check('pmap click opens the journey map', journeyMapOpened >= 1, String(journeyMapOpened));
plan._rows = [{
  type: 'BUS', icon: 'mdi:bus', label: '7', headsign: 'Csepel',
  depTs: now + 180, schedTs: now + 180, attime: '10:03', predicted_attime: '10:03',
  color: '009EE3', textcolor: 'ffffff', hasLocation: true, tripId: 'BKK_C007',
  wheelchair: false, bikesAllowed: false, booking: false, delay: 0, travelMin: null,
}];
plan._plan.adopt(futarGeom);
plan._paint();
check('planner with BKK departures still has the map button',
  plan.shadowRoot.innerHTML.includes('id="pmap"')
  && plan.shadowRoot.innerHTML.includes('T\u00e9rk\u00e9p')
  && plan.shadowRoot.querySelector('.j-map-only'));
check('planner with BKK departures does not show the transfer itinerary',
  !plan.shadowRoot.innerHTML.includes('\u00c1tsz\u00e1ll\u00e1ssal'));
check('planner with BKK departures has no inline transfer map',
  !plan.shadowRoot.querySelector('#pjmap'));
journeyMapOpened = 0;
let vehicleMapOpened = 0;
plan._openVehicleMap = () => { vehicleMapOpened += 1; };
const pmapBoard = plan.shadowRoot.querySelector('#pmap');
if (pmapBoard) pmapBoard.dispatchEvent(new Event('click', { bubbles: true, composed: true }));
check('planner BKK-board map button opens a single-vehicle map', vehicleMapOpened === 1, String(vehicleMapOpened));
{
  const mixed = Lib.journeyFromMotis({
    itineraries: [
      {
        duration: 2760, transfers: 0, startTime: '2026-09-23T06:02:00Z',
        legs: [
          { mode: 'WALK', duration: 600, from: { name: 'START' }, to: { name: 'Zugló' } },
          { mode: 'TRAM', duration: 1920, routeShortName: '1', from: { name: 'Zugló' }, to: { name: 'Kelenföld' } },
        ],
      },
      {
        duration: 1560, transfers: 1, startTime: '2026-09-23T06:11:00Z',
        legs: [
          { mode: 'WALK', duration: 300, from: { name: 'START' }, to: { name: 'Bosnyák tér' } },
          {
            mode: 'BUS', duration: 300, routeShortName: '7E',
            from: { name: 'Bosnyák tér' }, to: { name: 'Keleti pályaudvar M' },
            startTime: '2026-09-23T06:11:00Z', endTime: '2026-09-23T06:16:00Z',
          },
          { mode: 'WALK', duration: 120, from: { name: 'Keleti pályaudvar M' }, to: { name: 'Keleti pályaudvar' } },
          {
            mode: 'SUBWAY', duration: 780, routeShortName: 'M4',
            from: { name: 'Keleti pályaudvar' }, to: { name: 'Kelenföld vasútállomás' },
            startTime: '2026-09-23T06:18:00Z', endTime: '2026-09-23T06:31:00Z',
          },
        ],
      },
    ],
  });
  check('MOTIS keeps 7E+M4 over the slower 1 tram',
    mixed && mixed.durationMin === 26 && mixed.transfers === 1
    && mixed.legs.some((leg) => !leg.walk && leg.label === 'M4'),
    JSON.stringify(mixed && { durationMin: mixed.durationMin, labels: mixed.legs.map((l) => l.label) }));
  check('faster metro transfer beats a 32 min direct',
    Lib.journeyBeatsBoard(mixed, [{ label: '1', travelMin: 32 }]));
  check('slower transfer does not replace a 20 min direct',
    !Lib.journeyBeatsBoard(mixed, [{ label: '108E', travelMin: 20 }]));
  check('direct-only itinerary stays off the board',
    !Lib.journeyBeatsBoard(futarGeom, [{ label: '7', travelMin: null }]));
}
{
  plan._config = Object.assign({}, plan._config, {
    stopId: 'BKK_F02831', stopName: 'Bosnyák tér', destKey: 'kelenfold', destName: 'Kelenföld',
  });
  plan._rows = [{
    type: 'TRAM', icon: 'mdi:tram', label: '1', headsign: 'Kelenföld',
    depTs: now + 180, schedTs: now + 180, attime: '10:03', predicted_attime: '10:03',
    color: 'FFD800', textcolor: '000000', hasLocation: true, tripId: 'BKK_1',
    wheelchair: false, bikesAllowed: false, booking: false, delay: 0, travelMin: 32,
  }];
  plan._plan.adopt({
    durationMin: 26, walkMin: 8, waitMin: 0, transfers: 1,
    legs: [
      { walk: true, minutes: 5, meters: 400, from: 'Bosnyák tér', to: 'Bosnyák tér' },
      { walk: false, label: '7E', minutes: 5, color: '009EE3', text: 'ffffff', from: 'Bosnyák tér', to: 'Keleti' },
      { walk: true, minutes: 2, meters: 120, from: 'Keleti M', to: 'Keleti' },
      { walk: false, label: 'M4', minutes: 13, color: '4CA22F', text: 'ffffff', from: 'Keleti', to: 'Kelenföld' },
    ],
  });
  plan._paint();
  const html = plan.shadowRoot.innerHTML;
  check('faster metro itinerary is shown above direct board rows',
    html.includes('\u00c1tsz\u00e1ll\u00e1ssal') && html.includes('M4') && html.includes('7E')
    && !plan.shadowRoot.querySelector('.j-map-only'),
    html.slice(0, 400));
}
check('planner has no preset origin suggestions',
  plan.shadowRoot.querySelectorAll('#pfav .suggest-stop').length === 0);
check('planner dest search lists MAV stations outside the live sample',
  Lib.destHitsForQuery(
    [{ key: 'godollo', name: 'G\u00f6d\u00f6ll\u0151' }],
    'Miskolc-Tiszai',
    [{ id: 'BKK_005511387', name: 'Miskolc-Tiszai' }],
  ).some((h) => h.name === 'Miskolc-Tiszai'));
check('planner dest filter matches a shorter query against Miskolc-Tiszai',
  Lib.destHitsForQuery(
    [{ key: 'miskolc-tiszai', name: 'Miskolc-Tiszai' }],
    'Miskolc',
    [],
  ).some((h) => /miskolc/i.test(h.name)));
check('elvira station code from BKK MAV id',
  Lib.elviraStationCode('BKK_005511387') === '005511387');
check('elvira station code from CS parent id',
  Lib.elviraStationCode('BKK_CS005511387') === '005511387');
check('BKK Keleti parent has no 9-digit ELVIRA code',
  Lib.elviraStationCode('BKK_CSF01131') === '');
check('Keleti palyaudvar name maps to Budapest-Keleti station code',
  Lib.elviraCodeFromName('Keleti pályaudvar') === '005510017');
check('Kelenfold name maps to Budapest-Kelenfold station code',
  Lib.elviraCodeFromName('Kelenföld vasútállomás') === '005501024');
check('Debrecen railway station shares a key with Debrecen',
  Lib.stationKey('Debrecen, vasútállomás') === Lib.stationKey('Debrecen'));
check('planner dest search merges Debrecen volan stop onto the MAV id',
  Lib.destHitsForQuery(
    [],
    'Debrecen, vasútállomás',
    [
      { id: 'hkir_217186', name: 'Debrecen, vasútállomás' },
      { id: 'BKK_005513912', name: 'Debrecen' },
    ],
  )[0].id === 'BKK_005513912');
check('destHitsForQuery merges hyphen MAV key onto Keleti pályaudvar', (() => {
  const hits = Lib.destHitsForQuery(
    [
      { key: 'budapest-keleti', name: 'Budapest-Keleti', id: 'BKK_005510017' },
      { key: 'keleti', name: 'Keleti pályaudvar', id: 'BKK_CSF01131' },
    ],
    'keleti',
    [],
  );
  return hits.length === 1 && hits[0].id === 'BKK_CSF01131';
})());
check('nameEq matches a folded dest key to Kelenföld vasútállomás',
  Lib.nameEq('Kelenföld vasútállomás', 'kelenfold')
  && Lib.nameEq('Budapest-Kelenföld', 'Kelenföld vasútállomás')
  && Lib.nameEq('Keleti pályaudvar', 'keleti')
  && !Lib.nameEq('Blaha Lujza tér', 'Deák Ferenc tér'));
check('destHitsForQuery merges city-prefix Kelenföld onto the short name', (() => {
  const hits = Lib.destHitsForQuery(
    [],
    'Kelenföld',
    [
      { id: 'volan_773538_99', name: 'Budapest, Kelenföld vasútállomás' },
      { id: 'BKK_005501024', name: 'Kelenföld vasútállomás' },
    ],
  );
  return hits.length === 1 && hits[0].id === 'BKK_005501024';
})());
{
  const ormezo = Lib.collapseSameNameStops([
    { id: 'BKK_CS007896', name: 'Budapest-Kelenföld', lat: 47.4637, lon: 19.0212 },
    { id: 'BKK_CS007896', name: 'Budapest, Kelenföld vá. (Őrmező)', lat: 47.4648, lon: 19.0182 },
  ]);
  check('Őrmező bay does not split Kelenföld into two hits',
    ormezo.length === 1 && ormezo[0].id === 'BKK_CS007896',
    JSON.stringify(ormezo.map((h) => ({ id: h.id, name: h.name }))));
}
check('hyphen MAV name shares a place key with Kelenföld vasútállomás',
  Lib.placeNameKey({ name: 'Budapest-Kelenföld' }) === 'kelenfold'
  && Lib.placeNameKey({ name: 'Kelenföld vasútállomás' }) === 'kelenfold'
  && Lib.placeNameKey({ name: 'Budapest, Kelenföld vá. (Őrmező)' }) === 'kelenfold');
{
  const hyphen = Lib.collapseSameNameStops([
    { id: 'at-Railway-x', name: 'Budapest-Kelenföld', lat: 47.4637, lon: 19.0212 },
    { id: 'hu-bkk_CS056215', name: 'Kelenföld vasútállomás', lat: 47.4643, lon: 19.0197 },
    { id: 'BKK_005501024', name: 'Budapest, Kelenföld vasútállomás', lat: 47.464, lon: 19.022 },
    { id: 'BKK_CS007896', name: 'Kelenföld vasútállomás', lat: 47.4643, lon: 19.0197 },
    { id: 'way/[1]', name: 'Budapest-Kelenföld', lat: 47.4654, lon: 19.0216, kind: 'place' },
  ]);
  check('Budapest-Kelenföld railway names collapse onto the BKK parent',
    hyphen.length === 1 && hyphen[0].id === 'BKK_CS007896',
    JSON.stringify(hyphen.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const keleti = Lib.collapseSameNameStops([
    { id: 'BKK_005510017', name: 'Budapest-Keleti', lat: 47.500, lon: 19.084 },
    { id: 'BKK_CSF01131', name: 'Keleti pályaudvar', lat: 47.500, lon: 19.084 },
  ]);
  check('Budapest-Keleti merges onto the BKK Keleti parent',
    keleti.length === 1 && keleti[0].id === 'BKK_CSF01131',
    JSON.stringify(keleti.map((h) => h.id)));
}
{
  const osm = Lib.collapseSameNameStops([
    { id: 'way/[1]', name: 'Blaha Lujza tér', lat: 47.4965, lon: 19.0700, kind: 'place' },
    { id: 'hu-bkk_CSF01291', name: 'Blaha Lujza tér', lat: 47.4965, lon: 19.0700 },
  ]);
  check('OSM place does not beat a Transitous BKK stop',
    osm.length === 1 && osm[0].id === 'hu-bkk_CSF01291',
    JSON.stringify(osm.map((h) => h.id)));
}
{
  const stopJunk = Lib.groupStops([
    { id: 'STOP_773064_1-F01165', name: 'Blaha Lujza tér M', locationType: 1, lat: 47.4968, lon: 19.0700 },
    { id: 'BKK_F01165', name: 'Blaha Lujza tér M', lat: 47.4968, lon: 19.0700 },
    { id: 'BKK_CSF01116', name: 'Blaha Lujza tér', locationType: 1, lat: 47.4968, lon: 19.0700 },
  ]);
  check('groupStops prefers BKK parent over STOP_ area',
    stopJunk.length === 1 && stopJunk[0].id === 'BKK_CSF01116',
    JSON.stringify(stopJunk.map((h) => h.id)));
}
{
  const collapsedStop = Lib.collapseSameNameStops([
    { id: 'STOP_773541_2-F02192', name: 'Móricz Zsigmond körtér M', lat: 47.4778, lon: 19.047 },
    { id: 'BKK_CS056221', name: 'Móricz Zsigmond körtér', lat: 47.4778, lon: 19.047 },
  ]);
  check('STOP_ id does not beat BKK CS in collapse',
    collapsedStop.length === 1 && collapsedStop[0].id === 'BKK_CS056221',
    JSON.stringify(collapsedStop.map((h) => h.id)));
}
{
  const kind = Lib.collapseSameNameStops([
    { id: 'BKK_CS007896', name: 'Kelenföld vasútállomás', lat: 47.464, lon: 19.02 },
    { id: 'way/[1]', name: 'Budapest-Kelenföld', lat: 47.465, lon: 19.021, kind: 'place' },
  ]);
  check('OSM place kind does not stick on a BKK stop',
    kind.length === 1 && kind[0].id === 'BKK_CS007896' && kind[0].kind !== 'place',
    JSON.stringify(kind));
}
{
  const mixed = Lib.collapseSameNameStops([
    { id: 'volan_1', name: 'Budapest, Kelenföld aut.áll.', lat: 47.464, lon: 19.023 },
    { id: 'BKK_005501024', name: 'Kelenföld vasútállomás', lat: 47.465, lon: 19.022 },
  ]);
  check('coach station and railway station stay two hits',
    mixed.length === 2
    && mixed.some((h) => /aut/i.test(h.name))
    && mixed.some((h) => h.id === 'BKK_005501024'),
    JSON.stringify(mixed.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const cities = Lib.collapseSameNameStops([
    { id: 'miskolc:1', name: 'Kossuth tér', label: 'Kossuth tér (Miskolc)', lat: 48.1, lon: 20.78, city: true },
    { id: 'pecs:1', name: 'Kossuth tér', label: 'Kossuth tér (Pécs)', lat: 46.07, lon: 18.23, city: true },
  ]);
  check('same stop name in two cities stays two hits',
    cities.length === 2,
    JSON.stringify(cities.map((h) => h.label || h.name)));
}
{
  const near = Lib.collapseSameNameStops([
    { id: 'BKK_A', name: 'Blaha Lujza tér', lat: 47.4965, lon: 19.0700 },
    { id: 'hu-bkk_B', name: 'Blaha Lujza tér', lat: 47.4976, lon: 19.0700 },
  ]);
  check('same name 150m apart collapses to one hit',
    near.length === 1 && near[0].id === 'BKK_A' && Number(near[0].lat) === 47.4965,
    JSON.stringify(near));
}
{
  const far = Lib.collapseSameNameStops([
    { id: 'BKK_A', name: 'Kossuth Lajos utca', lat: 47.500, lon: 19.050 },
    { id: 'BKK_B', name: 'Kossuth Lajos utca', lat: 47.518, lon: 19.050 },
  ]);
  check('same name 2km apart stays two hits',
    far.length === 2,
    JSON.stringify(far.map((h) => h.id)));
}
{
  const district = Lib.collapseSameNameStops([
    {
      id: 'BKK_CS007896', name: 'Kelenföld vasútállomás',
      label: 'Kelenföld vasútállomás (Budapest)', lat: 47.4637, lon: 19.0212,
    },
    {
      id: 'node/[269800455]', name: 'Kelenföld',
      label: 'Kelenföld (Budapest)', lat: 47.4652, lon: 19.0411, kind: 'place',
    },
  ]);
  check('OSM district Kelenföld merges onto the railway station',
    district.length === 1
    && district[0].id === 'BKK_CS007896'
    && /vasútállomás/i.test(district[0].name)
    && district[0].kind !== 'place',
    JSON.stringify(district.map((h) => ({ id: h.id, name: h.name, kind: h.kind }))));
}
check('Nyugati pu and train-station aliases share the railway key',
  Lib.placeNameKey({ name: 'Budapest-Nyugati pu' }) === 'nyugati'
  && Lib.placeNameKey({ name: 'Nyugati pályaudvar' }) === 'nyugati'
  && Lib.placeNameKey({ name: 'Budapest Keleti train station' }) === 'keleti');
check('Kőbánya-Kispest hyphen is not treated as a city prefix',
  Lib.placeNameKey({ name: 'Kőbánya-Kispest' }) === 'kobanya kispest'
  && Lib.placeNameKey({ name: 'Budapest, Kőbánya-Kispest' }) === 'kobanya kispest'
  && Lib.placeNameKey({ name: 'Corvin-negyed' }) === 'corvin negyed');
check('coach station aliases share one key',
  Lib.placeNameKey({ name: 'Budapest, Népliget aut.áll.' }) === 'nepliget aut all'
  && Lib.placeNameKey({ name: 'Budapest, Népliget autóbusz-pályaudvar' }) === 'nepliget aut all'
  && Lib.placeNameKey({ name: 'Budapest Népliget bus station' }) === 'nepliget aut all'
  && Lib.placeNameKey({ name: 'Székesfehérvár, autóbusz-állomás' }) === 'aut all');
{
  const nepliget = Lib.collapseSameNameStops([
    { id: 'hu-volanbusz_hkir_773521', name: 'Budapest, Népliget autóbusz-pályaudvar', lat: 47.47447, lon: 19.09861 },
    { id: 'al-ShowMeBus_x', name: 'Budapest Népliget bus station', lat: 47.47437, lon: 19.09855 },
    { id: 'sk-Regiojet_S-1', name: 'Budapešť, Népliget aut.áll.', lat: 47.47451, lon: 19.09858 },
  ]);
  check('Népliget coach aliases collapse onto the Hungarian Volán stop',
    nepliget.length === 1 && nepliget[0].id === 'hu-volanbusz_hkir_773521',
    JSON.stringify(nepliget.map((h) => h.id)));
}
{
  const pu = Lib.collapseSameNameStops([
    { id: 'BKK_CSF00936', name: 'Nyugati pályaudvar', lat: 47.51077, lon: 19.05611 },
    { id: 'sk-zsr_5500728', name: 'Budapest-Nyugati pu', lat: 47.51250, lon: 19.05893 },
  ]);
  check('Nyugati pu merges onto the BKK parent',
    pu.length === 1 && pu[0].id === 'BKK_CSF00936',
    JSON.stringify(pu.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const ors = Lib.collapseSameNameStops([
    { id: 'BKK_CSF01580', name: 'Örs vezér tere', lat: 47.503586, lon: 19.137192 },
    { id: 'BKK_008020', name: 'Örs vezér tere M+H', lat: 47.50093, lon: 19.136307 },
  ]);
  check('Örs vezér tere M+H merges onto the parent',
    ors.length === 1 && ors[0].id === 'BKK_CSF01580',
    JSON.stringify(ors.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const kk = Lib.collapseSameNameStops([
    { id: 'ua-ukrzaliznytsya_5500005', name: 'Kőbánya-Kispest', lat: 47.46365, lon: 19.14967 },
    { id: 'hu-volanbusz_hkir_773528', name: 'Budapest, Kőbánya-Kispest', lat: 47.46329, lon: 19.14758 },
    { id: 'BKK_CSF01552', name: 'Kőbánya-Kispest', lat: 47.4634, lon: 19.1492 },
  ]);
  check('Kőbánya-Kispest railway names collapse onto the BKK parent',
    kk.length === 1 && kk[0].id === 'BKK_CSF01552',
    JSON.stringify(kk.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const shops = Lib.collapseSameNameStops([
    { id: 'BKK_CS007896', name: 'Kelenföld vasútállomás', lat: 47.4637, lon: 19.0212 },
    { id: 'node/[1]', name: 'Borháló Kelenföld', lat: 47.4507, lon: 19.0401, kind: 'place' },
    { id: 'node/[2]', name: 'Elektro Kelenföld', lat: 47.4653, lon: 19.0246, kind: 'place' },
  ]);
  check('OSM shop places drop when a real stop exists',
    shops.length === 1 && shops[0].id === 'BKK_CS007896',
    JSON.stringify(shops.map((h) => ({ id: h.id, name: h.name }))));
}
{
  const czech = Lib.collapseSameNameStops([
    { id: 'hu-volanbusz_hkir_773538', name: 'Budapest, Kelenföld aut.áll.', lat: 47.46381, lon: 19.02275 },
    { id: 'cz-JDF-merged_JDFS-31574', name: 'Budapest,Kelenföld aut.áll.', lat: 47.47451, lon: 19.09858 },
  ]);
  check('foreign coach feed merges onto the Hungarian aut.áll.',
    czech.length === 1 && czech[0].id === 'hu-volanbusz_hkir_773538',
    JSON.stringify(czech.map((h) => h.id)));
}
check('elvira result parser reads response.departures',
  Lib.elviraRowsFromResult({ context: {}, response: { departures: [{ label: 'TOKAJ' }] } }).length === 1);
check('elvira result parser reads REST service_response',
  Lib.elviraRowsFromResult({ service_response: { departures: [{ label: 'HERNÁD' }, { label: 'TOKAJ' }] } }).length === 2);
check('elvira result parser reads top-level departures',
  Lib.elviraRowsFromResult({ departures: [{ label: 'IC' }] })[0].label === 'IC');
{
  const g = Lib.applyRailBadge({
    label: 'GÖCSEJ', color: '#4477aa', text: '#ffffff', vehicle: 'rail',
  });
  const t = Lib.applyRailBadge({
    label: 'TÓPART', color: '#4477aa', text: '#ffffff', vehicle: 'rail',
  });
  const s = Lib.applyRailBadge({
    label: 'S', color: '#4477aa', text: '#ffffff', vehicle: 'rail',
  });
  check('named IC Göcsej gets IC badge colours',
    String(g.color).replace('#', '').toUpperCase() === '2E5EA8'
    && String(g.text).replace('#', '').toUpperCase() === 'FFFFFF');
  check('named IC Tópart gets IC badge colours',
    String(t.color).replace('#', '').toUpperCase() === '2E5EA8');
  check('generic S becomes Sz with személy colours',
    s.label === 'Sz'
    && String(s.color).replace('#', '').toUpperCase() === '5C6B7A');
  {
    const card = document.createElement('hungarian-transport-card');
    card.setConfig({ language: 'hu' });
    const gHtml = card._rowHtml(g, 'hu', 0);
    const tHtml = card._rowHtml(t, 'hu', 1);
    check('named long-distance badges use the long CSS class',
      gHtml.includes('class="badge long"') && tHtml.includes('class="badge long"'),
      JSON.stringify({ g: gHtml.includes('badge long'), t: tHtml.includes('badge long') }));
  }
  check('S40 keeps suburban cyan not IC blue',
    String(Lib.applyRailBadge({ label: 'S40', color: '#4477aa', vehicle: 'rail' }).color)
      .replace('#', '').toUpperCase() === '00AFF0');
}
check('Székesfehérvár name maps to ELVIRA station code',
  Lib.elviraCodeFromName('Székesfehérvár') === '005503269');
check('MOTIS scheduledTrack becomes the row platform', (() => {
  const start = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const end = new Date(Date.now() + 70 * 60 * 1000).toISOString();
  const rows = Lib.rowsFromMotis({
    itineraries: [{
      transfers: 0,
      startTime: start,
      endTime: end,
      legs: [{
        mode: 'RAIL',
        routeShortName: 'IC',
        tripShortName: '914',
        headsign: 'Szombathely',
        startTime: start,
        endTime: end,
        duration: 3600,
        from: { scheduledTrack: '4' },
        tripId: 'hu-mav_914',
      }],
    }],
  }, { name: 'Székesfehérvár' }, 'mav', 180);
  return rows.length === 1 && rows[0].platform === '4';
})());
check('asRow keeps platform badge and helyjegy flag', (() => {
  const painted = Lib.asRow({
    label: 'IC', rawType: 'RAIL', dep: Math.floor(Date.now() / 1000) + 120,
    platform: '4', booking: true, head: 'Székesfehérvár',
  }, 'Székesfehérvár', 'hu');
  const html = (() => {
    const card = document.createElement('hungarian-transport-card');
    card.setConfig({ language: 'hu' });
    return card._rowHtml(painted, 'hu', 0);
  })();
  return painted.platform === '4' && painted.booking === true
    && html.includes('class="plat"') && html.includes('>4<')
    && html.includes('class="picto booking"') && html.includes('>H<');
})());
check('ELVIRA-only G43/Z30 get BKK badge colours', (() => {
  const g = Lib.applyRailBadge({ label: 'G43', color: '#4477aa' });
  const z = Lib.applyRailBadge({ label: 'Z30', color: '#4477aa' });
  const painted = Lib.asRow({
    label: 'G43', color: '#4477aa', rawType: 'RAIL', dep: Math.floor(Date.now() / 1000) + 120,
  }, 'Székesfehérvár', 'hu');
  return String(g.color).toUpperCase().indexOf('AACD46') >= 0
    && String(z.color).toUpperCase().indexOf('FFCD28') >= 0
    && String(z.text).toUpperCase().indexOf('3C3C3C') >= 0
    && String(painted.color).toUpperCase() === 'AACD46';
})());
check('FUTAR trip id from BKK_4541_108 is 4541', Lib.trainNumberFromTripId('BKK_4541_108') === '4541');
check('west IC BKK_8661_47 is train 866 not 8661',
  Lib.trainNumberFromTripId('BKK_8661_47') === '866'
  && Lib.trainNumberFromTripId('BKK_8741_47') === '874'
  && Lib.trainNumberFromTripId('BKK_865_74') === '865');
check('BKK_90681_106 is train 9068 not 906',
  Lib.trainNumberFromTripId('BKK_90681_106') === '9068'
  && Lib.trainNumberFromTripId('BKK_4541_108') === '4541');
check('loose trip-id number drops one digit only where the readings differ',
  Lib.trainNumberLooseFromTripId('BKK_8624_67') === '862'
  && Lib.trainNumberLooseFromTripId('BKK_2461_311') === '246'
  && Lib.trainNumberLooseFromTripId('BKK_8661_47') === ''
  && Lib.trainNumberLooseFromTripId('BKK_90681_106') === ''
  && Lib.trainNumberLooseFromTripId('BKK_865_74') === ''
  && Lib.trainNumberLooseFromTripId('elvira:2889849') === '');
/* Rákospatak utca, 2026-10-19: bus 7 to Albertfalva ran on the ad-hoc
   FUTÁR trip BKK_1792439004037 (a millisecond timestamp), which was shown
   as a train number. No Hungarian train number has more than five digits. */
check('a trip id body longer than five digits is no train number',
  Lib.trainNumberFromTripId('BKK_1792439004037') === ''
  && Lib.trainNumberFromTripId('BKK_179243') === ''
  && Lib.trainNumberFromTripId('BKK_25431_12') === '25431'
  && Lib.trainNumberLooseFromTripId('BKK_1792439004037') === ''
  && Lib.rowTrainNumber({ tripId: 'BKK_1792439004037' }) === ''
  && Lib.vehicleBucket({ tripId: 'BKK_1792439004037' }) === 'bus');
await (async () => {
  /* FUTÁR rows read a train number off the trip id only when they are rail:
     a bus on a numeric ad-hoc trip id has none. */
  const keep = { departureBoard: Lib.departureBoard, originPoles: Lib.originPoles };
  const now = Math.floor(Date.now() / 1000);
  const board = { data: {
    entry: { stopTimes: [
      { tripId: 'BKK_1792439004037', departureTime: now + 120 },
      { tripId: 'BKK_17924', departureTime: now + 180 },
      { tripId: 'BKK_4541_108', departureTime: now + 240 },
      { tripId: 'BKK_8624_67', departureTime: now + 300 },
      { tripId: 'BKK_2461_311', departureTime: now + 360 },
    ] },
    references: {
      trips: {
        BKK_1792439004037: { routeId: 'R7', tripHeadsign: 'Albertfalva vasútállomás' },
        BKK_17924: { routeId: 'R7', tripHeadsign: 'Albertfalva vasútállomás' },
        BKK_4541_108: { routeId: 'RS', tripHeadsign: 'Albertfalva vasútállomás' },
        BKK_8624_67: { routeId: 'RIC', tripHeadsign: 'Albertfalva vasútállomás' },
        BKK_2461_311: { routeId: 'RIC', tripHeadsign: 'Albertfalva vasútállomás', tripShortName: '246' },
      },
      routes: {
        R7: { id: 'R7', shortName: '7', type: 'BUS' },
        RS: { id: 'RS', shortName: 'S30', type: 'SUBURBAN_RAILWAY' },
        RIC: { id: 'RIC', shortName: 'IC', type: 'RAIL' },
      },
      stops: {},
    },
  } };
  Lib.departureBoard = async () => board;
  Lib.originPoles = async () => [];
  const dest = { key: 'albertfalva vasútállomás', name: 'Albertfalva vasútállomás' };
  const rows = await Lib.departures(IX, 'k', 'BKK_F1', [], dest, { mode: 'all', minutesAfter: 60, cache: {} });
  Object.assign(Lib, keep);
  const num = (id) => (rows.find((r) => r.tripId === id) || {}).trainNumber;
  check('a FUTÁR bus row takes no train number from its trip id; rail rows still do',
    rows.length === 5 && num('BKK_1792439004037') === '' && num('BKK_17924') === ''
    && num('BKK_4541_108') === '4541' && num('BKK_8624_67') === '8624'
    && num('BKK_2461_311') === '246',
    JSON.stringify(rows.map((r) => [r.tripId, r.trainNumber])));
})();
/* An ELVIRA train row of Kelenföld → Székesfehérvár: platform 4, seat
   reservation, the destination's board lists it. */
const icElvira = (extra) => Object.assign({
  vehicle: 'rail', rawType: 'RAIL', color: '#4477aa', text: '#ffffff',
  head: 'Székesfehérvár', platform: '4', booking: true, destHit: true, delay: 0,
}, extra);
check('MAV+dest keeps unlisted S30/S40/EC',
  Lib.keepFutarCandidate({ id: 'BKK_S30' }, new Set(['BKK_G43']), 'mav', 'székesfehérvár')
  && Lib.keepFutarCandidate({ id: 'BKK_S40' }, new Set(['BKK_G43']), 'mav', 'székesfehérvár')
  && Lib.keepFutarCandidate({ id: 'BKK_EC' }, new Set(['BKK_G43']), 'all', 'székesfehérvár'));
check('BKK+dest keeps a bus omitted from routeIds',
  Lib.keepFutarCandidate({ id: 'BKK_1335' }, new Set(['BKK_0070', 'BKK_1100']), 'bkk', 'keleti'));
check('BKK without dest still filters unselected buses',
  !Lib.keepFutarCandidate({ id: 'BKK_1335' }, new Set(['BKK_0070']), 'bkk', ''));
check('EMMA tripShortName 861 BALATON yields train number 861',
  Lib.emmaTrainNumber('861 BALATON InterCity') === '861');
check('emmaTrainNumber reads IC 856 TÓPART',
  Lib.emmaTrainNumber('IC 856 TÓPART') === '856'
  && Lib.emmaTrainNumber('S40') === '');
check('pickMotisVehicle matches generic IC to IC 856 TÓPART', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    { label: 'IC 856 TÓPART', trainNumber: '856', dep, shape: [[47.465, 19.021], [47.183, 18.424]] },
    { label: 'G43', trainNumber: '3546', dep: dep + 60, shape: [[47.46, 19.15], [47.18, 18.42]] },
  ], { label: 'IC', trainNumber: '856', dep, vehicle: 'rail' });
  return hit && hit.trainNumber === '856';
})());
check('BALATON 861 matches EMMA vehicle by train number',
  matchEmma(
    { label: 'BALATON', trainNumber: '861', tripId: 'elvira:2890602' },
    { lat: 47.229, lon: 18.668, trip: { tripShortName: '861 BALATON InterCity' } },
  ));
check('BALATON does not match a Balatonfured headsign',
  !matchEmma(
    { label: 'BALATON', tripId: 'elvira:1' },
    { lat: 46.9, lon: 17.8, trip: { tripShortName: '9724 szemelyvonat', tripHeadsign: 'Balatonf\u00fcred' } },
  ));
check('BAKONY 901 matches EMMA named IC by number',
  matchEmma(
    { label: 'BAKONY', trainNumber: '901', tripId: 'elvira:1' },
    { lat: 47.15, lon: 18.04, trip: { tripShortName: '901 BAKONY InterCity', route: { longName: 'IC BAKONY' } } },
  ));
check('BAKONY does not match a different train number',
  !matchEmma(
    { label: 'BAKONY', trainNumber: '901', tripId: 'elvira:1' },
    { lat: 47.18, lon: 18.56, trip: { tripShortName: '918 BAKONY InterCity' } },
  ));
check('EMMA positions fill ELVIRA lat/lon from EMMA', (() => {
  const rows = [{ label: 'BALATON', trainNumber: '861', tripId: 'elvira:2890602' }];
  applyEmma(rows, [{
    lat: 47.2290993, lon: 18.6682205, heading: 12,
    trip: { tripShortName: '861 BALATON InterCity' },
  }]);
  return rows[0].lat === 47.2290993 && rows[0].lon === 18.6682205 && rows[0].tripId === 'elvira:2890602';
})());
check('an EMMA position replaces an existing FUTAR pin with EMMA', (() => {
  const rows = [{
    label: 'BALATON', trainNumber: '861', tripId: 'elvira:2890602',
    lat: 47.5, lon: 19.05,
  }];
  applyEmma(rows, [{
    lat: 47.2290993, lon: 18.6682205,
    trip: { tripShortName: '861 BALATON InterCity' },
  }]);
  return rows[0].lat === 47.2290993 && rows[0].lon === 18.6682205;
})());
check('mavShapeIndexKey prefers suburban line over colliding train numbers', (() => {
  const idx = { n: { 19707: 1, 9068: 2, 861: 3 }, l: { G43: 10, S40: 11 } };
  const g43 = Lib.mavShapeIndexKey({ label: 'G43', trainNumber: '19707', vehicle: 'rail' }, idx);
  const g43long = Lib.mavShapeIndexKey(
    { label: 'G43 19707', trainNumber: '19707', vehicle: 'rail' }, idx,
  );
  const ic = Lib.mavShapeIndexKey({ label: 'BALATON', trainNumber: '861', vehicle: 'rail' }, idx);
  const sz = Lib.mavShapeIndexKey({ label: 'Sz', trainNumber: '9068', vehicle: 'rail' }, idx);
  const s40 = Lib.mavShapeIndexKey({ label: 'S40', trainNumber: '4343', vehicle: 'rail' }, idx);
  return g43 && g43.kind === 'l' && g43.key === 'G43'
    && g43long && g43long.kind === 'l' && g43long.key === 'G43'
    && ic && ic.kind === 'n' && ic.key === '861'
    && sz && sz.kind === 'n' && sz.key === '9068'
    && s40 && s40.kind === 'l' && s40.key === 'S40';
})());
check('mavShapeIndexKey reads a three-digit line whole (S210 is not S21)', (() => {
  const idx = { n: { 62: 1, 210: 2 }, l: { S21: 10, S210: 11, IR87: 12 } };
  const key = (label, trainNumber) => (Lib.mavShapeIndexKey({ label, trainNumber, vehicle: 'rail' }, idx) || {}).key;
  return key('S210', '32110') === 'S210' && key('S210 32110', '32110') === 'S210'
    && key('S21', '2110') === 'S21' && key('IR87', '5407') === 'IR87' && key('RJX', '62') === '62';
})());
{
  /* An empty or failed MÁV index is kept for a while: every train-row map
     open must not wait 45 s on a stalled server again. */
  const keepLoad = Lib._loadMavIndex;
  Lib._mavP.clear();
  Lib._mavEmptyAt.clear();
  let loads = 0;
  const mav = () => Lib.indexResolver().mav();
  Lib._loadMavIndex = async () => { loads += 1; return { n: {}, l: {}, p: [] }; };
  const first = await mav();
  await mav();
  check('an empty MÁV index is not refetched at once',
    loads === 1 && Array.isArray(first.p) && first.p.length === 0 && Lib._mavEmptyAt.size === 1,
    JSON.stringify({ loads, emptyAt: Lib._mavEmptyAt.size }));
  const url = Array.from(Lib._mavEmptyAt.keys())[0];
  Lib._mavEmptyAt.set(url, Date.now() - Lib._mavEmptyRetryMs - 1);
  Lib._loadMavIndex = async () => { loads += 1; throw new Error('stalled'); };
  const retried = await mav();
  await mav();
  check('after the hold the MÁV index is fetched again, and a failure is held too',
    loads === 2 && retried.p.length === 0 && Lib._mavEmptyAt.has(url),
    JSON.stringify({ loads }));
  Lib._mavEmptyAt.set(url, Date.now() - Lib._mavEmptyRetryMs - 1);
  Lib._loadMavIndex = async () => { loads += 1; return { v: 2, st: [], n: { 1: 0 }, l: {}, p: ['abc'] }; };
  const good = await mav();
  await mav();
  check('a loaded MÁV index clears the hold and stays cached',
    loads === 3 && good.p.length === 1 && !Lib._mavEmptyAt.has(url),
    JSON.stringify({ loads, held: Lib._mavEmptyAt.has(url) }));
  Lib._mavP.clear();
  Lib._mavEmptyAt.clear();
  Lib._loadMavIndex = keepLoad;
}
check('isTrainRow is rail and elvira only',
  Lib.isTrainRow({ vehicle: 'rail', tripId: 'elvira:1', trainNumber: '866' })
  && Lib.isTrainRow({ vehicle: 'rail', label: 'S40', tripId: 'BKK_4343_70', trainNumber: '4343' })
  && !Lib.isTrainRow({ vehicle: 'bus', label: '7', tripId: 'BKK_C007' }));
check('pickMotisVehicle matches ELVIRA ADRIA to Transitous AGRAM', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: '204 AGRAM - TÓPART', trainNumber: '204', dep, vehicle: 'rail',
      shape: [[47.498, 19.025], [46.249, 16.956]],
      motisTripId: '20260922_15:35_hu-mav_35051884_2656.',
    },
    {
      label: 'IC 856 TÓPART', trainNumber: '856', dep: dep + 7200, vehicle: 'rail',
      shape: [[47.465, 19.021], [47.183, 18.424]],
    },
  ], { label: 'ADRIA', trainNumber: '1240', dep, vehicle: 'rail' });
  return hit && /AGRAM/i.test(hit.label);
})());
check('pickMotisVehicle does not alias TÓPART onto AGRAM at another hour', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: '204 AGRAM - TÓPART', trainNumber: '204', dep, vehicle: 'rail',
      shape: [[47.498, 19.025], [46.249, 16.956]],
    },
    {
      label: 'IC 856 TÓPART', trainNumber: '856', dep: dep + 7200, vehicle: 'rail',
      shape: [[47.465, 19.021], [47.183, 18.424]],
    },
  ], { label: 'TÓPART', trainNumber: '856', dep: dep + 7200, vehicle: 'rail' });
  return hit && hit.trainNumber === '856';
})());
check('pickMotisVehicle unique close rail dep matches a renamed IC', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: '204 AGRAM - TÓPART', trainNumber: '204', dep, vehicle: 'rail',
      shape: [[47.498, 19.025], [46.249, 16.956]],
    },
  ], { label: 'FOO', trainNumber: '9999', dep, vehicle: 'rail' });
  return hit && /AGRAM/i.test(hit.label);
})());
check('namedTrainAliasMatch is ADRIA↔AGRAM only',
  Lib.namedTrainAliasMatch('ADRIA', '204 AGRAM - TÓPART')
  && Lib.namedTrainAliasMatch('AGRAM', 'ADRIA')
  && !Lib.namedTrainAliasMatch('TÓPART', '204 AGRAM - TÓPART')
  && !Lib.namedTrainAliasMatch('BALATON', '204 AGRAM - TÓPART'));
check('pickMotisVehicle matches Adria by dest stop and time without a shared name', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'Z30', dep, vehicle: 'rail', motisTripId: 'z30',
      nextNames: ['Budapest-Déli'], head: 'Budapest-Déli',
    },
    {
      label: '204 AGRAM - TÓPART', trainNumber: '204', dep, vehicle: 'rail',
      motisTripId: 'agram', nextNames: ['Székesfehérvár', 'Siófok', 'Gyékényes'],
      head: 'Gyékényes',
    },
  ], { label: 'ADRIA', trainNumber: '1240', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return hit && hit.motisTripId === 'agram';
})());
check('pickMotisVehicle rejects a same-number train that runs elsewhere', (() => {
  /* FUTÁR trip BKK_87141 implies number 8714; the real 8714 at Székesfehérvár
     leaves for Siófok, while the row runs Ajka → Budapest-Déli. */
  const dep = Math.floor(Date.now() / 1000) + 3540;
  const list = [
    {
      label: 'Sz', trainNumber: '8714', dep: dep + 420, vehicle: 'rail', motisTripId: 'siofok',
      nextNames: ['Szabadbattyán', 'Siófok'], head: 'Siófok', tripTo: 'Siófok',
    },
    {
      label: 'Sz', trainNumber: '9053', dep, vehicle: 'rail', motisTripId: 'deli',
      nextNames: ['Velence', 'Kelenföld vasútállomás', 'Budapest-Déli'], head: 'Budapest-Déli', tripTo: 'Budapest-Déli',
    },
  ];
  const row = { label: 'Sz', tripId: 'BKK_87141_212', head: 'Budapest-Déli', dep, vehicle: 'rail' };
  const hit = Lib.pickMotisVehicle(list, row, { name: 'Budapest-Kelenföld', key: 'budapest-kelenföld' });
  const alone = Lib.pickMotisVehicle([list[0]], row, { name: 'Budapest-Kelenföld', key: 'budapest-kelenföld' });
  const blind = Lib.pickMotisVehicle([{ label: 'Sz', trainNumber: '8714', dep: dep + 420, vehicle: 'rail', motisTripId: 'x' }], row, { name: 'Budapest-Kelenföld' });
  return hit && hit.motisTripId === 'deli' && !alone && blind && blind.motisTripId === 'x';
})(), 'same number is not the same train when its stops run elsewhere');
check('motisTripElsewhere decides nothing without listed stops', (() => {
  const row = { label: 'Sz', head: 'Budapest-Déli', vehicle: 'rail' };
  return !Lib.motisTripElsewhere({ label: 'Sz' }, row, { name: 'Kelenföld' })
    && Lib.motisTripElsewhere({ tripTo: 'Siófok' }, row, { name: 'Kelenföld' })
    && !Lib.motisTripElsewhere({ tripTo: 'Budapest-Déli' }, row, { name: 'Kelenföld' })
    && !Lib.motisTripElsewhere({ nextNames: ['Kelenföld vasútállomás'] }, row, { name: 'Budapest-Kelenföld' })
    && !Lib.motisTripElsewhere({ tripTo: 'Siófok' }, { label: 'Sz', vehicle: 'rail' }, null);
})());
check('pickMotisVehicle does not treat hop dest headsign as destOn', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'G43', dep: dep + 180, vehicle: 'rail', head: 'Székesfehérvár',
      shape: [[47.46, 19.14], [47.18, 18.42]], motisTripId: 'g43',
    },
    {
      label: '204 AGRAM - TÓPART', trainNumber: '204', dep, vehicle: 'rail',
      head: 'Gyékényes', shape: [[47.5, 19.02], [46.25, 16.95]], motisTripId: 'agram',
    },
  ], { label: 'ADRIA', trainNumber: '1240', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return hit && hit.motisTripId === 'agram';
})());
check('pickMotisVehicle prefers a same-label S40 over a destOn IC', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'IC 916 BAKONY', trainNumber: '916', dep: dep + 600, vehicle: 'rail',
      motisTripId: 'bakony', nextNames: ['Székesfehérvár', 'Szombathely'],
    },
    {
      /* Transitous lists the stops to the terminus (fetchStops): a list
         without the alighting station is another train (#78, and the lone
         train fallback since). */
      label: 'S40', dep, vehicle: 'rail', motisTripId: 's40',
      nextNames: ['Tárnok', 'Martonvásár', 'Székesfehérvár'],
    },
  ], { label: 'S40', trainNumber: '4343', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return hit && hit.motisTripId === 's40';
})());
check('pickMotisVehicle does not put Göcsej on a nearby G43', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'G43', dep: dep + 120, vehicle: 'rail', motisTripId: 'g43',
      nextNames: ['Székesfehérvár'], head: 'Székesfehérvár',
      shape: [[47.46, 19.02], [47.18, 18.42]],
    },
    {
      label: 'Z30', dep: dep + 60, vehicle: 'rail', motisTripId: 'z30',
      nextNames: ['Székesfehérvár'],
      shape: [[47.46, 19.02], [47.18, 18.42]],
    },
  ], { label: 'GÖCSEJ', trainNumber: '954', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return !hit;
})());
check('pickMotisVehicle unique nearby G43 does not bind named IC past 90s', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'G43', dep: dep + 120, vehicle: 'rail', motisTripId: 'g43',
      nextNames: ['Székesfehérvár'], head: 'Székesfehérvár',
      shape: [[47.46, 19.02], [47.18, 18.42]],
    },
  ], { label: 'GÖCSEJ', trainNumber: '954', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return !hit;
})());
check('pickMotisVehicle still matches Göcsej by train number', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    {
      label: 'G43', dep, vehicle: 'rail', motisTripId: 'g43',
      nextNames: ['Székesfehérvár'],
    },
    {
      label: 'GÖCSEJ', trainNumber: '954', dep, vehicle: 'rail', motisTripId: 'gocsej',
      nextNames: ['Székesfehérvár', 'Szombathely'],
    },
  ], { label: 'GÖCSEJ', trainNumber: '954', dep, vehicle: 'rail' }, { name: 'Székesfehérvár' });
  return hit && hit.motisTripId === 'gocsej';
})());
{
  const gap = Lib.shapeGpsGapMeters(
    [[47.18, 18.42], [47.46, 19.02]],
    47.50, 19.55,
  );
  check('GPS far from a suburban hop is a large shape gap',
    gap > 40000, String(gap));
}
check('pickMotisVehicle matches a bus route number', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    { label: '7', dep, vehicle: 'bus', shape: [[47.48, 19.05], [47.42, 19.07]] },
    { label: '7E', dep: dep + 120, vehicle: 'bus', shape: [[47.50, 19.06], [47.40, 19.08]] },
  ], { label: '7', dep, vehicle: 'bus' });
  return hit && hit.label === '7';
})());
check('pickMotisVehicle does not match bus 7 to 17 or 7E', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    { label: '17', dep, vehicle: 'bus', shape: [[47.48, 19.05], [47.42, 19.07]], motisTripId: '17' },
    { label: '7E', dep: dep + 30, vehicle: 'bus', shape: [[47.50, 19.06], [47.40, 19.08]], motisTripId: '7e' },
    { label: '7', dep: dep + 60, vehicle: 'bus', shape: [[47.49, 19.04], [47.41, 19.06]], motisTripId: '7' },
  ], { label: '7', dep, vehicle: 'bus' });
  return hit && hit.motisTripId === '7';
})());
check('pickMotisVehicle matches train number not a later same-label hop', (() => {
  const dep = Math.floor(Date.now() / 1000) + 600;
  const hit = Lib.pickMotisVehicle([
    { label: 'S40', trainNumber: '4343', dep, shape: [[47.465, 19.021], [47.183, 18.424]] },
    { label: 'S40', trainNumber: '4350', dep: dep + 3600, shape: [[47.46, 19.15], [47.18, 18.42]] },
  ], { label: 'S40', trainNumber: '4343', dep, vehicle: 'rail' });
  return hit && hit.trainNumber === '4343' && hit.shape[0][1] < 19.05;
})());
{
  const orig = Lib.transitousFetch;
  let path = '';
  Lib.transitousFetch = async (p) => {
    if (String(p).indexOf('/trip') >= 0) path = p;
    return {
      legs: [{
        mode: 'REGIONAL_RAIL',
        from: { name: 'Kobanya-Kispest' },
        to: { name: 'Szekesfehervar' },
        legGeometry: { points: '_mdryA_`vic@_pR_pR', precision: 6 },
      }],
    };
  };
  const pts = await Lib.motisTripShape('motis:hu-mav_x');
  Lib.transitousFetch = orig;
  check('motisTripShape loads the full Transitous trip',
    path === '/api/v6/trip' && pts.length >= 2 && pts[0][0] > 45 && pts[0][0] < 49,
    JSON.stringify({ path, n: pts.length, first: pts[0] }));
}
{
  const css = card._mapChromeCss();
  check('map overlay CSS pins Leaflet SVG over tiles',
    /\.leaflet-tile-pane\{z-index:200\}/.test(css) && /\.leaflet-overlay-pane\{z-index:400\}/.test(css)
    && /\.leaflet-container svg\{max-width:none!important/.test(css));
}
{
  /* The bkk_stop companion is optional: without it (or without the service)
     no call_service round trip is made, the call resolves empty at once. */
  let calls = 0;
  const conn = { sendMessagePromise: async () => { calls += 1; return { vehicles: [{ id: 'v1' }], points: 'abc' }; } };
  const bare = { connection: conn, services: { hungarian_transport: { futar: {} } } };
  const withCompanion = { connection: conn, services: { bkk_stop: { coach_positions: {}, coach_shape: {} } } };
  check('hasCompanionService reads hass.services.bkk_stop',
    !Lib.hasCompanionService(bare, 'coach_positions') && !Lib.hasCompanionService(null, 'coach_shape')
    && !Lib.hasCompanionService({ connection: conn, services: { bkk_stop: {} } }, 'coach_shape')
    && Lib.hasCompanionService(withCompanion, 'coach_positions'));
  Lib._coachPosCache = null;
  const noPos = await Lib.coachPositions(bare);
  const noShape = await Lib.coachShape(bare, '1050', 'Győr');
  const noSvc = await Lib.hassService(bare, 'coach_positions', {});
  check('without the companion coachPositions and coachShape return empty with no service call',
    calls === 0 && Array.isArray(noPos) && noPos.length === 0 && noShape === '' && noSvc === null,
    JSON.stringify({ calls, noPos, noShape, noSvc }));
  Lib._coachPosCache = null;
  const pos = await Lib.coachPositions(withCompanion);
  const shape = await Lib.coachShape(withCompanion, '1050', 'Győr');
  check('with the companion the coach services are called',
    calls === 2 && pos.length === 1 && pos[0].id === 'v1' && shape === 'abc',
    JSON.stringify({ calls, pos, shape }));
  Lib._coachPosCache = null;
}
check('coach route keys match SZ009 with 9',
  Lib.coachRouteKeys('SZ009').indexOf('9') >= 0
  && Lib.coachRouteKeys('9').indexOf('SZ9') >= 0);
check('Volán 6990 GPS lands on the in-progress gtfs row only', (() => {
  const now = 1_790_000_000;
  const rows = [
    { label: '6990', tripId: 'gtfs:6990:a', vehicle: 'coach', dep: now - 5 * 60, sched: now - 5 * 60 },
    { label: '6990', tripId: 'gtfs:6990:b', vehicle: 'coach', dep: now + 40 * 60, sched: now + 40 * 60 },
  ];
  Lib.applyCoachGps(rows, [{ route: '6990', lat: 46.96, lon: 16.27, source: 'volan' }], now);
  return rows[0].lat === 46.96 && rows[0].lon === 16.27
    && rows[0].tripId === 'gtfs:6990:a'
    && rows[1].lat == null;
})());
check('Volán GPS also lands on a motis hop row', (() => {
  const now = 1_790_000_000;
  const rows = [{
    label: '6990', tripId: 'motis:hu-volanbusz_1', vehicle: 'coach',
    head: 'Sz\u00e9kesfeh\u00e9rv\u00e1r', dep: now + 4 * 60,
  }];
  Lib.applyCoachGps(rows, [{
    route: '6990', head: 'Sz\u00e9kesfeh\u00e9rv\u00e1r, aut\u00f3busz-\u00e1llom\u00e1s',
    lat: 47.19, lon: 18.41,
  }], now);
  return rows[0].lat === 47.19 && rows[0].lon === 18.41;
})());
check('Szombathely SZ009 matches a city row labelled 9', (() => {
  const now = 1_790_000_000;
  const rows = [{ label: '9', tripId: 'gtfs:9:a', vehicle: 'bus', dep: now + 4 * 60 }];
  Lib.applyCoachGps(rows, [{ route: 'SZ009', lat: 47.23, lon: 16.62, source: 'szombathely' }], now);
  return rows[0].lat === 47.23 && rows[0].lon === 16.62;
})());
check('a Volán row does not take a bus going somewhere else', (() => {
  const now = 1_790_000_000;
  const rows = [{
    label: '4218', tripId: 'gtfs:4218:a', vehicle: 'coach', head: 'Kocsord, hídfő',
    dep: now + 61 * 60,
  }];
  Lib.applyCoachGps(rows, [{
    route: '4218', head: 'Mátészalka, autóbusz-állomás', lat: 47.8383, lon: 22.1182,
  }], now);
  return rows[0].lat == null;
})());
check('matching headsign still gets the live GPS', (() => {
  const now = 1_790_000_000;
  const rows = [{
    label: '4218', tripId: 'gtfs:4218:b', vehicle: 'coach', head: 'Fehérgyarmat, autóbusz-állomás',
    dep: now + 61 * 60,
  }];
  Lib.applyCoachGps(rows, [{
    route: '4218', head: 'Fehérgyarmat, autóbusz-állomás', lat: 47.84, lon: 22.12,
  }], now);
  return rows[0].lat === 47.84;
})());
check('Szombathely SZ012 does not paint a Volán route 12', (() => {
  const now = 1_790_000_000;
  const rows = [{ label: '12', tripId: 'gtfs:12:v', vehicle: 'coach', head: 'Valahol', dep: now + 5 * 60 }];
  Lib.applyCoachGps(rows, [{ route: 'SZ012', head: 'Herény, Béke tér', lat: 47.23, lon: 16.62 }], now);
  return rows[0].lat == null;
})());
check('an empty-head vehicle only dots a departure within 20 minutes', (() => {
  const now = 1_790_000_000;
  const rows = [
    { label: '30Y', tripId: 'gtfs:30Y:soon', vehicle: 'bus', dep: now + 5 * 60 },
    { label: '30Y', tripId: 'gtfs:30Y:later', vehicle: 'bus', dep: now + 6 * 3600 },
  ];
  Lib.applyCoachGps(rows, [
    { route: 'SZ30Y', lat: 47.25, lon: 16.61, tripId: 'v1' },
    { route: 'SZ30Y', head: 'Másik vég', lat: 47.20, lon: 16.50, tripId: 'v2' },
  ], now);
  return rows[0].lat === 47.25 && rows[1].lat == null;
})());
check('coach GPS does not overwrite an existing train coordinate', (() => {
  const now = 1_790_000_000;
  const rows = [{
    label: '861', tripId: 'elvira:2890602', trainNumber: '861',
    dep: now, lat: 47.229, lon: 18.668,
  }];
  Lib.applyCoachGps(rows, [{ route: '861', lat: 46.1, lon: 18.1 }], now);
  return rows[0].lat === 47.229 && rows[0].lon === 18.668;
})());
check('enrichFromHass copies FUTAR trip id onto an ELVIRA GPS row', (() => {
  const rows = [{
    label: 'Sz', tripId: 'elvira:9068', trainNumber: '9068',
    lat: 47.464, lon: 19.021, attime: '22:47',
  }];
  Lib.enrichFromHass({
    states: {
      'sensor.vonatok_pestrol': {
        attributes: {
          vehicles: [{ tripId: 'BKK_90681_106', trainNumber: '9068', attime: '22:47' }],
        },
      },
    },
  }, rows);
  return rows[0].tripId === 'BKK_90681_106' && rows[0].lat === 47.464;
})());
check('enrichFromHass keeps EMMA GPS over a FUTAR vehicle pin', (() => {
  const rows = [{
    label: 'Sz', tripId: 'elvira:9068', trainNumber: '9068',
    lat: 47.464, lon: 19.021, attime: '22:47',
  }];
  Lib.enrichFromHass({
    states: {
      'sensor.vonatok_pestrol': {
        attributes: {
          vehicles: [{
            tripId: 'BKK_90681_106', trainNumber: '9068', attime: '22:47',
            lat: 47.5, lon: 19.05,
          }],
        },
      },
    },
  }, rows);
  return rows[0].tripId === 'BKK_90681_106'
    && rows[0].lat === 47.464
    && rows[0].lon === 19.021;
})());
check('decodePolyline accepts a FUTAR polyline object',
  Lib.decodePolyline({ points: '_p~iF~ps|U' }).length >= 1);
check('pickFullerShape keeps the longer Veszprem branch', (() => {
  const motis = [[47.4989, 19.0250], [47.4643, 19.0206], [47.1833, 18.4250]];
  const futar = [[47.4989, 19.0250], [47.4643, 19.0206], [47.1833, 18.4250], [47.0960, 17.9090]];
  const picked = Lib.pickFullerShape(motis, futar);
  return picked[picked.length - 1][1] === 17.9090;
})());
check('stitchShapes appends the Veszprem tail after MOTIS Szekesfehervar', (() => {
  const motis = [[47.4989, 19.0250], [47.4643, 19.0206], [47.1833, 18.4250]];
  const futar = [
    [47.4989, 19.0250],
    [47.4643, 19.0206],
    [47.1833, 18.4250],
    [47.2000, 18.1400],
    [47.0960, 17.9090],
  ];
  const stitched = Lib.stitchShapes(motis, futar);
  return stitched[0][0] === 47.4989
    && stitched[stitched.length - 1][1] === 17.9090
    && stitched.length >= motis.length;
})());
check('combineHopShapes stitches when MOTIS misses the Veszprem headsign', (() => {
  const motis = [[47.4989, 19.0250], [47.4643, 19.0206], [47.1833, 18.4250]];
  const futar = [
    [47.4989, 19.0250],
    [47.4643, 19.0206],
    [47.1833, 18.4250],
    [47.2000, 18.1400],
    [47.0960, 17.9090],
  ];
  const combined = Lib.combineHopShapes(motis, futar, false, []);
  return combined[combined.length - 1][1] === 17.9090
    && combined.length > motis.length;
})());
check('combineHopShapes keeps MOTIS hop when FUTAR G43 starts at Kobanya', (() => {
  const motis = [[47.4651, 19.0208], [47.35, 18.8], [47.185, 18.414]];
  const futar = [
    [47.463, 19.1498], [47.464, 19.08], [47.4651, 19.0208], [47.35, 18.8], [47.185, 18.414],
  ];
  const combined = Lib.combineHopShapes(motis, futar, true, futar);
  return combined[0][1] < 19.05 && combined[0][1] > 19.00;
})());
check('combineHopShapes keeps MOTIS inbound from Deli on 9068', (() => {
  const motis = [
    [47.4996, 19.0247],
    [47.4643, 19.0206],
    [47.1833, 18.4250],
    [47.0960, 17.9090],
  ];
  const futar = [
    [47.463, 19.1498],
    [47.4643, 19.0206],
    [47.1833, 18.4250],
    [47.0960, 17.9090],
  ];
  const combined = Lib.combineHopShapes(motis, futar, true, futar);
  return combined[0][0] > 47.49 && combined[combined.length - 1][1] === 17.9090;
})());
check('clipShapeToBoardDest keeps 2B hop Mester to Timot, drops Jaszai and Pacsirtatelep', (() => {
  const full = [
    [47.5144, 19.0469],
    [47.4816, 19.0687],
    [47.469814, 19.082997],
    [47.4606, 19.0871],
    [47.452218, 19.09187],
    [47.4330, 19.1050],
  ];
  const clipped = Lib.clipShapeToBoardDest(
    full,
    [47.469814, 19.082997],
    [47.452218, 19.09187],
  );
  const lats = clipped.map((pt) => pt[0]);
  return clipped.length >= 2
    && Math.max(...lats) < 47.48
    && Math.min(...lats) > 47.44
    && clipped[0][0] > 47.46
    && clipped[clipped.length - 1][0] < 47.46;
})());
check('keepsFullLineShape is tram/metro/trolley/bus/coach/rail',
  Lib.keepsFullLineShape({ vehicle: 'tram', label: '2B' })
  && Lib.keepsFullLineShape({ type: 'TRAM', label: '1' })
  && Lib.keepsFullLineShape({ vehicle: 'rail' })
  && Lib.keepsFullLineShape({ type: 'SUBWAY' })
  && Lib.keepsFullLineShape({ type: 'TROLLEYBUS' })
  && Lib.keepsFullLineShape({ vehicle: 'bus', label: '8E' })
  && Lib.keepsFullLineShape({ type: 'BUS' })
  && Lib.keepsFullLineShape({ vehicle: 'coach' }));
check('clipShapeToBoardDest refuses a collapsed dest geocode', (() => {
  const full = [
    [47.5144, 19.0469],
    [47.469814, 19.082997],
    [47.452218, 19.09187],
    [47.4330, 19.1050],
  ];
  const clipped = Lib.clipShapeToBoardDest(
    full,
    [47.469814, 19.082997],
    [47.4699, 19.0830],
  );
  return clipped.length === full.length && clipped[0][0] === 47.5144;
})());
check('clipRideShape tram keeps full 2B line', (() => {
  const full = [
    [47.5144, 19.0469],
    [47.469814, 19.082997],
    [47.4330, 19.1050],
  ];
  const clipped = Lib.clipRideShape(
    full,
    [47.469814, 19.082997],
    [47.452218, 19.09187],
    { vehicle: 'tram', label: '2B' },
  );
  return clipped.length === full.length && clipped[0][0] === 47.5144;
})());
check('clipRideShape bus 8E Keleti hop keeps full Ujpalota line', (() => {
  const full = [
    [47.5690, 19.1520],
    [47.5310, 19.1200],
    [47.5004, 19.0840],
    [47.4940, 19.0600],
    [47.4896, 19.0617],
    [47.4860, 19.0570],
    [47.4830, 19.0530],
    [47.4770, 19.0470],
    [47.4645, 19.0220],
  ];
  const clipped = Lib.clipRideShape(
    full,
    [47.5004, 19.0840],
    [47.4645, 19.0220],
    { vehicle: 'bus', label: '8E', type: 'BUS' },
  );
  const coach = Lib.clipRideShape(
    full,
    [47.5004, 19.0840],
    [47.4645, 19.0220],
    { vehicle: 'coach', type: 'COACH' },
  );
  return clipped.length === full.length
    && clipped[0][0] === 47.5690
    && clipped[clipped.length - 1][0] === 47.4645
    && coach.length === full.length
    && coach[0][0] === 47.5690;
})());
check('clipRideShape train keeps full G43 line', (() => {
  const full = [
    [47.183, 18.425],
    [47.46445, 19.0219],
    [47.464, 19.150],
  ];
  const clipped = Lib.clipRideShape(
    full,
    [47.46445, 19.0219],
    [47.1853, 18.4142],
    { vehicle: 'rail', label: 'G43' },
  );
  return clipped.length === full.length && clipped[clipped.length - 1][1] === 19.150;
})());
check('pickPublishedLineShape keeps FUTAR 8E over MOTIS hop chord', (() => {
  const hop = [[47.5004, 19.0840], [47.4645, 19.0220]];
  const line = [
    [47.5690, 19.1520],
    [47.5310, 19.1200],
    [47.5004, 19.0840],
    [47.4940, 19.0600],
    [47.4896, 19.0617],
    [47.4860, 19.0570],
    [47.4830, 19.0530],
    [47.4770, 19.0470],
    [47.4645, 19.0220],
  ];
  const picked = Lib.pickPublishedLineShape(
    hop, line, { vehicle: 'bus', label: '8E', type: 'BUS' }, true,
  );
  const train = Lib.pickPublishedLineShape(
    hop, line, { vehicle: 'rail', label: 'G43' }, true,
  );
  return picked.length === line.length
    && picked[0][0] === 47.5690
    && picked[picked.length - 1][0] === 47.4645
    && train[0][0] === hop[0][0];
})());
{
  const cache = {
    'trip:BKK_SHAPETEST': { sts: [], stops: {}, polyline: 'gyiaH_s{sBvkL~gLj_FnbK', vehicle: null, nowSec: 0 },
    'trip:BKK_NOSHAPE': { sts: [], stops: {}, polyline: '', vehicle: null, nowSec: 0 },
  };
  const line = await Lib.futarTripShape('test-key', cache, 'BKK_SHAPETEST');
  const none = await Lib.futarTripShape('test-key', cache, 'BKK_NOSHAPE');
  const gtfs = await Lib.futarTripShape('test-key', cache, 'gtfs:1');
  check('futarTripShape decodes the trip details’ polyline, and is empty without one',
    JSON.stringify(line) === '[[47.569,19.152],[47.5004,19.084],[47.4645,19.022]]' && !none.length && !gtfs.length,
    JSON.stringify({ line, none, gtfs }));
}
check('knownStopCoords resolves destKey without a BKK id',
  Lib.knownStopCoords({ key: 'székesfehérvár' })[0] > 47.18
  && Lib.knownStopCoords({ name: 'Budapest-Kelenföld' })[1] < 19.03
  && Lib.knownStopCoords({ key: 'keleti' })[0] > 47.49);
check('motisCoversHead is false when 9068 tripTo is Szekesfehervar',
  !Lib.motisCoversHead(
    { tripTo: 'Székesfehérvár', nextNames: ['Martonvásár', 'Velence'] },
    { head: 'Veszprém', headsign: 'Veszprém' },
  )
  && Lib.motisCoversHead(
    { tripTo: 'Zagreb', nextNames: [] },
    { head: 'Zagreb' },
  )
  && Lib.motisCoversHead(
    { tripTo: 'Székesfehérvár', nextNames: ['Várpalota', 'Veszprém'] },
    { headsign: 'Veszprém' },
  ));
check('planner dest search prefers a 9-digit MAV id over a volan id',
  Lib.destHitsForQuery(
    [],
    'Miskolc',
    [
      { id: 'volan_12345', name: 'Miskolc-Tiszai' },
      { id: 'BKK_005511387', name: 'Miskolc-Tiszai' },
    ],
  )[0].id === 'BKK_005511387');

const planCfg = await customElements.get('hungarian-transit-stop-card-plan').getConfigElement();
check('planner getConfigElement is not null', !!planCfg, String(planCfg));
check('planner getConfigElement returns planner editor',
  planCfg && planCfg.tagName.toLowerCase() === 'hungarian-transit-stop-card-plan-editor',
  planCfg && planCfg.tagName);

const ped = document.createElement('hungarian-transit-stop-card-plan-editor');
document.body.appendChild(ped);
ped.hass = { states: {}, language: 'hu' };
ped.setConfig({ language: 'hu', minutesAfter: 90 });
const pedHidden = (id) => { const el = ped.querySelector('#' + id); return !!(el && el.closest('.off')); };
check('planner editor hides the operator, the city, the stops and the look-ahead: the card picks them',
  ['modeSwitches', 'city', 'q', 'dq', 'hits', 'destHits', 'fav', 'minutesAfter', 'walkMinutes'].every(pedHidden));
check('planner editor hides the line-badge switch: its title is the route', pedHidden('headerBadges'));
check('planner editor has the looks open', ped.querySelector('#looks').open && !pedHidden('design') && !pedHidden('name'));

check('planner in-card minutesAfter is a select',
  plan.shadowRoot.querySelector('#pmin')
  && plan.shadowRoot.querySelector('#pmin').tagName === 'SELECT'
  && plan.shadowRoot.querySelectorAll('#pmin option').length === 8,
  String(plan.shadowRoot.querySelectorAll('#pmin option').length));
check('look-ahead is a compact select row',
  !!plan.shadowRoot.querySelector('.horizon #preset')
  && plan.shadowRoot.querySelector('.horizon > #pmin'));
check('planner picked stops are buttons',
  plan.shadowRoot.querySelector('#pstop')
  && plan.shadowRoot.querySelector('#pstop').tagName === 'BUTTON'
  && plan.shadowRoot.querySelector('#pdest').tagName === 'BUTTON');
check('city search gives each city’s best stop first, then the others', (() => {
  const idx = {
    ops: [
      { id: 'miskolc', name: 'Miskolc — MVK' },
      { id: 'pecs', name: 'Pécs — Tüke Busz' },
    ],
    stops: [
      { op: 0, name: 'Tiszai pályaudvar', fold: Lib.fold('Tiszai pályaudvar') },
      { op: 0, name: 'Tiszai pu. másik', fold: Lib.fold('Tiszai pu. másik') },
      { op: 1, name: 'Tiszai tér', fold: Lib.fold('Tiszai tér') },
    ],
  };
  const hits = Lib.citySearchAll(idx, 'Tiszai');
  return hits.map((s) => s.name).join('; ') === 'Tiszai pályaudvar; Tiszai tér; Tiszai pu. másik';
})());
check('city stop id resolves to the szombathely operator',
  Lib.cityOpId({
    ops: [{ i: 3, id: 'szombathely', name: 'Szombathely — Blaguss' }],
    stops: [{ id: 'szombathely:2171', op: 3 }],
  }, { id: 'szombathely:2171' }) === 'szombathely');
check('same-name city stops in both directions stay together', (() => {
  const fold = Lib.fold('Olad');
  const idx = {
    stops: [
      { i: 1, id: 'szombathely:1', op: 0, fold: fold, name: 'Olad' },
      { i: 2, id: 'szombathely:2', op: 0, fold: fold, name: 'Olad' },
    ],
    byNum: new Map(),
    byKey: new Map(),
  };
  const ids = Lib.cityStopIndexes(idx, { id: 'szombathely:1', name: 'Olad' }, 0);
  return ids.indexOf(1) >= 0 && ids.indexOf(2) >= 0;
})());
const pmin = plan.shadowRoot.querySelector('#pmin');
pmin.value = '60';
pmin.dispatchEvent(new Event('change'));
check('planner look-ahead select sets minutesAfter', plan._config.minutesAfter === 60, String(plan._config && plan._config.minutesAfter));
plan._config = Object.assign({}, plan._config, { stopName: 'Keleti', destName: 'Debrecen' });
plan._syncPickerLabels();
check('picked origin hides the search field',
  plan.shadowRoot.querySelector('#pq').classList.contains('compact-hide')
  && plan.shadowRoot.querySelector('#pdq').classList.contains('compact-hide'));
plan.shadowRoot.querySelector('#pstop').dispatchEvent(new Event('click'));
check('clicking picked origin shows search again',
  !plan.shadowRoot.querySelector('#pq').classList.contains('compact-hide'));

const origPlanJ = Lib.planJourney;
const planJArgs = [];
Lib.planJourney = async function (_ix, _key, _o, _d, _h, opts) {
  planJArgs.push(opts && opts.minutesAfter);
  return {
    durationMin: 20, walkMin: 1, waitMin: 0, transfers: 0,
    legs: [{ walk: false, minutes: 20, label: '1', from: 'A', to: 'B' }],
  };
};
plan._rows = [];
plan._plan.reset();
plan._config = Object.assign({}, plan._config, {
  stopId: 'geo:1,2', stopName: 'Utca', destName: 'Cel', destStopId: 'X', minutesAfter: 60,
});
plan._considerJourney();
check('look-ahead is passed into planJourney', planJArgs[0] === 60, String(planJArgs[0]));
Lib.planJourney = origPlanJ;
plan._plan.reset();
if (plan._poll) { clearInterval(plan._poll); plan._poll = null; }
plan._reloadSafe = () => {};

const origTransitousFetch = Lib.transitousFetch;
const origTransitousPlace = Lib.transitousPlace;
Lib.transitousPlace = async (stop) => (stop && stop.id === 'iso-origin' ? '1,2' : '9,9');
let journeyPlan = null;
Lib.transitousFetch = async (path, params) => {
  if (params && params.fromPlace === '1,2') journeyPlan = params;
  return { itineraries: [] };
};
await Lib.transitousJourney({ id: 'iso-origin' }, { id: 'iso-dest' }, { minutesAfter: 30 });
check('transitous journey uses searchWindow from look-ahead',
  journeyPlan && journeyPlan.searchWindow === '1800',
  JSON.stringify(journeyPlan));
Lib.transitousFetch = origTransitousFetch;
Lib.transitousPlace = origTransitousPlace;

plan._loadDests = async () => {};
plan._reloadSafe = () => {};
plan.setConfig({
  language: 'hu',
  stopId: 'BKK_A',
  stopName: 'Keleti',
  destKey: 'debrecen',
  destName: 'Debrecen',
  destStopId: 'BKK_B',
  minutesAfter: 60,
});
plan._swapPlan();
check('planner swap origin dest',
  plan._config.stopId === 'BKK_B'
  && plan._config.destStopId === 'BKK_A'
  && plan._config.stopName === 'Debrecen'
  && plan._config.destName === 'Keleti',
  JSON.stringify({
    stopId: plan._config.stopId,
    destStopId: plan._config.destStopId,
    stopName: plan._config.stopName,
    destName: plan._config.destName,
  }));

const originZoo = { id: 'miskolc:zoo', name: 'Miskolci \u00c1llatkert' };
const destKelenf = { id: 'BKK_005501024', name: 'Kelenf\u00f6ld' };
const destTiszai = { id: 'miskolc:tiszai', name: 'Tiszai p\u00e1lyaudvar' };
const destLocal = { id: 'miskolc:paper', name: 'Pap\u00edrgy\u00e1r' };
const origRide = Lib.nextCityRide;
const origSearch = Lib.searchStops;
const origElvira = Lib.elviraBetween;
const zooIx = indexes();
zooIx.city = async () => cityIdx;
Lib.nextCityRide = () => {
  const now = Math.floor(Date.now() / 1000);
  return { dep: now + 60, arr: now + 300 };
};
Lib.searchStops = async (_ix, _key, _q, mode) => {
  if (mode !== 'mav') return [];
  return [
    { id: 'BKK_005510001', name: 'Miskolc-G\u00f6m\u00f6ri' },
    { id: 'BKK_005510009', name: 'Miskolc-Tiszai' },
  ];
};
Lib.elviraBetween = async () => [];
const noRail = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destKelenf);
check('cityRailJourney is null without a train', noRail == null, JSON.stringify(noRail));
const toHub = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destTiszai);
check('city legs stand when dest is the hub',
  toHub && toHub.legs.some((leg) => leg.label === 'ZOO') && !toHub.legs.some((leg) => !leg.walk && /^(IC|EC)/.test(leg.label)),
  JSON.stringify(toHub && toHub.legs.map((l) => l.label || (l.walk ? 'walk' : ''))));
const toHubGeo = await Lib.cityRailJourney(zooIx,
  'k', { states: {} },
  { id: 'miskolc:zoo', name: 'Miskolci \u00c1llatkert', lat: 48.12, lon: 20.78 },
  { id: 'miskolc:tiszai', name: 'Tiszai p\u00e1lyaudvar', lat: 48.17, lon: 20.81 },
);
check('cityRailJourney keeps origin dest coordinates',
  toHubGeo && toHubGeo.legs[0].fromLat === 48.12 && toHubGeo.legs[0].fromLon === 20.78
  && toHubGeo.legs[toHubGeo.legs.length - 1].toLat === 48.17
  && toHubGeo.legs[toHubGeo.legs.length - 1].toLon === 20.81,
  JSON.stringify(toHubGeo && toHubGeo.legs.map((l) => ({ from: l.fromLat, to: l.toLat }))));
const destMiskolcTiszai = { id: 'BKK_005510009', name: 'Miskolc-Tiszai' };
const destGomori = { id: 'BKK_005510001', name: 'Miskolc-G\u00f6m\u00f6ri' };
const toMavHub = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destMiskolcTiszai);
check('Miskolc-Tiszai dest is the city hub',
  toMavHub && toMavHub.legs.some((leg) => leg.label === 'ZOO') && !toMavHub.legs.some((leg) => !leg.walk && /^(IC|EC)/.test(leg.label)),
  JSON.stringify(toMavHub && toMavHub.legs.map((l) => l.label || (l.walk ? 'walk' : ''))));
const gomoriMiss = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destGomori);
check('G\u00f6m\u00f6ri is not the Tiszai hub', gomoriMiss == null);
const skipLocal = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destLocal);
check('cityRailJourney skips a non-rail dest', skipLocal == null);
Lib.nextCityRide = () => null;
const noTime = await Lib.cityRailJourney(zooIx, 'k', { states: {} }, originZoo, destTiszai);
check('missing nextCityRide yields null', noTime == null);
Lib.nextCityRide = origRide;
const rail = await Lib.railAfterCity(zooIx,
  'k', { states: {} }, 'Miskolc', hubPath, destKelenf, Math.floor(Date.now() / 1000),
);
check('railAfterCity is null when ELVIRA is empty', rail == null);
Lib.elviraBetween = async () => {
  const dep = Math.floor(Date.now() / 1000) + 20 * 60;
  return [{ label: 'IC', trainNumber: '163', dep, travel: 120, headsign: 'Kelenf\u00f6ld', destHit: true }];
};
const withRail = await Lib.railAfterCity(zooIx,
  'k', { states: {} }, 'Miskolc', hubPath, destKelenf, Math.floor(Date.now() / 1000),
);
{
  let askedAt = null;
  const prevBetween = Lib.elviraBetween;
  Lib.elviraBetween = async (_ix, _h, _o, _d, _m, _n, opts) => { askedAt = opts && opts.at; return []; };
  const ready = Math.floor(Date.now() / 1000) + 11 * 3600;
  await Lib.railAfterCity(zooIx, 'k', { states: {} }, 'Miskolc', hubPath, destKelenf, ready);
  Lib.elviraBetween = prevBetween;
  check('railAfterCity asks ELVIRA from the planned time, not from now',
    askedAt === ready + 6 * 60 - 30, JSON.stringify({ askedAt, want: ready + 6 * 60 - 30 }));
}
check('railAfterCity picks Tiszai not G\u00f6m\u00f6ri',
  withRail && withRail.train && withRail.walk.from === 'Tiszai p\u00e1lyaudvar'
  && withRail.walk.to === 'Miskolc-Tiszai'
  && withRail.train.color.toLowerCase() === '2e5ea8'
  && withRail.walk.stationWalk,
  JSON.stringify(withRail && { from: withRail.walk.from, to: withRail.walk.to, color: withRail.train.color }));
{
  /* The stopping train leaves first, the IC overtakes it; an express later
     is there with the IC; one row has no ride time. */
  const prevBetween = Lib.elviraBetween;
  const now = Math.floor(Date.now() / 1000);
  const tr = (label, inMin, travel) => ({ label, trainNumber: label, dep: now + inMin * 60, travel, headsign: 'Kelenföld', destHit: true });
  const picked = async (rows) => {
    Lib.elviraBetween = async () => rows;
    const got = await Lib.railAfterCity(zooIx, 'k', { states: {} }, 'Miskolc', hubPath, destKelenf, now);
    return got && got.train.label;
  };
  const ic = await picked([tr('S', 10, 200), tr('IC', 25, 120)]);
  const later = await picked([tr('IC', 25, 120), tr('EX', 35, 110), tr('S', 10, 200)]);
  const timed = await picked([tr('S', 10, 0), tr('IC', 25, 120)]);
  const only = await picked([tr('S', 10, 0), tr('Z', 20, 0)]);
  const runs = await picked([Object.assign(tr('IC', 25, 120), { canceled: true }), tr('S', 10, 200)]);
  const none = await picked([Object.assign(tr('IC', 25, 120), { canceled: true })]);
  Lib.elviraBetween = prevBetween;
  check('railAfterCity takes no train ELVIRA says does not run', runs === 'S' && none == null, JSON.stringify({ runs, none }));
  check('railAfterCity takes the train that arrives first',
    ic === 'IC' && later === 'EX' && timed === 'IC' && only === 'S', JSON.stringify({ ic, later, timed, only }));
}
Lib.nextCityRide = origRide;
Lib.searchStops = origSearch;
Lib.elviraBetween = origElvira;

check('enrichFromHass fills GPS from EMMA vehicles', (() => {
  const rows = [{ label: 'BALATON', trainNumber: '861', tripId: 'elvira:1' }];
  Lib.enrichFromHass({
    states: {
      'sensor.x': {
        attributes: {
          vehicles: [{ lat: 47.2, lon: 18.6, trip: { tripShortName: '861 BALATON' } }],
        },
      },
    },
  }, rows);
  return rows[0].lat === 47.2 && rows[0].lon === 18.6;
})());
check('enrichFromHass keeps EMMA tripShortName over a named label', (() => {
  const rows = [{ label: 'IC', trainNumber: '861', tripId: 'elvira:2' }];
  Lib.enrichFromHass({
    states: {
      'sensor.x': {
        attributes: {
          vehicles: [{
            lat: 47.3, lon: 18.7, label: 'BALATON', trainNumber: '861',
            trip: { tripShortName: '861 BALATON' },
          }],
        },
      },
    },
  }, rows);
  return rows[0].lat === 47.3 && rows[0].lon === 18.7;
})());

const ic856 = Lib.encodePolyline
  ? null
  : [[47.498889, 19.025], [47.183611, 18.424722], [46.440833, 16.986667]];
const mavIx = indexes();
mavIx.mav = async () => ({
  n: { 856: 0 },
  l: { G43: 1 },
  p: [
    '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
    Lib.decodePolyline && ic856 ? '' : '',
  ],
});
/* Build a real encoded string via decode round-trip: encode in the test by
   feeding decodePolyline's inverse is not exported, so pack lat/lon as a
   precision-5 polyline generated here. */
function encodePts(pts) {
  const factor = 1e5;
  let plat = 0;
  let plng = 0;
  let out = '';
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : (v << 1);
    let s = '';
    while (v >= 0x20) {
      s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    s += String.fromCharCode(v + 63);
    return s;
  };
  pts.forEach((p) => {
    const ilat = Math.round(p[0] * factor);
    const ilng = Math.round(p[1] * factor);
    out += enc(ilat - plat) + enc(ilng - plng);
    plat = ilat;
    plng = ilng;
  });
  return out;
}
const poly856 = encodePts(ic856);
const polyG43 = encodePts([[47.186, 18.434], [47.478, 19.12]]);
mavIx.mav = async () => ({ n: { 856: 0 }, l: { G43: 1 }, p: [poly856, polyG43] });
const mavIc = ((await Lib.mavRouteForRow(mavIx, { label: 'IC 856 TÓPART', trainNumber: '856', vehicle: 'rail' }, '', '')) || {}).shape || [];
check('mavRouteForRow IC 856 is Déli to Nagykanizsa',
  mavIc.length === 3
  && Math.abs(mavIc[0][1] - 19.025) < 1e-3
  && Math.abs(mavIc[mavIc.length - 1][1] - 16.987) < 1e-2,
  JSON.stringify(mavIc));
const mavG43 = ((await Lib.mavRouteForRow(mavIx, { label: 'G43', vehicle: 'rail' }, '', '')) || {}).shape || [];
check('mavRouteForRow G43 uses the line code',
  mavG43.length === 2 && Math.abs(mavG43[0][1] - 18.434) < 1e-3,
  JSON.stringify(mavG43));

/* BKK key held by the integration: FUTÁR goes through hungarian_transport.futar
   and the key never appears in a browser request or the card config. */
{
  const calls = [];
  const browserFetches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    browserFetches.push(String(url));
    return realFetch ? realFetch(url, init) : { ok: false, status: 599 };
  };
  const hassWithKey = {
    states: {},
    language: 'en',
    services: { hungarian_transport: { futar: {}, elvira_between: {} } },
    callService: async (domain, service, data) => {
      calls.push({ domain, service, data });
      return { context: {}, response: { data: { status: 'OK', data: { list: [] } } } };
    },
  };
  const noKey = { states: {}, language: 'en', services: { hungarian_transport: { elvira_between: {} } } };
  check('card key: own key wins, integration beats a borrowed key',
    Lib.cardApiKey({ apiKey: 'own' }, hassWithKey, 'borrowed') === 'own'
    && Lib.cardApiKey({}, hassWithKey, 'borrowed') === ''
    && Lib.cardApiKey({}, noKey, 'borrowed') === 'borrowed'
    && Lib.hasFutar('', hassWithKey) && !Lib.hasFutar('', noKey) && Lib.hasFutar('k', noKey));

  Lib._hass = hassWithKey;
  const data = await Lib.fetch('', 'search.json', { query: 'Keleti' }, true);
  check('integration key calls hungarian_transport.futar, not BKK from the browser',
    calls.length === 1 && calls[0].domain === 'hungarian_transport' && calls[0].service === 'futar'
    && calls[0].data.path === 'search.json' && calls[0].data.params.query === 'Keleti'
    && data.status === 'OK'
    && !browserFetches.some((u) => u.includes('go.bkk.hu')),
    JSON.stringify({ calls, browserFetches }));

  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  const edEvents = [];
  ed.addEventListener('config-changed', (ev) => edEvents.push(ev.detail.config));
  ed.setConfig({ type: 'custom:hungarian-transport-card', language: 'en' });
  ed.hass = hassWithKey;
  await new Promise((r) => setTimeout(r, 20));
  const okWrap = ed.querySelector('#apiKeyOkWrap') || (ed.shadowRoot && ed.shadowRoot.querySelector('#apiKeyOkWrap'));
  const okText = ed.querySelector('#apiKeyOkText') || (ed.shadowRoot && ed.shadowRoot.querySelector('#apiKeyOkText'));
  check('editor hides the key field and says the integration provides it',
    !!okWrap && okWrap.style.display !== 'none'
    && !!okText && /integration/i.test(okText.textContent),
    okText ? okText.textContent : 'no okText');
  check('editor never writes a key into the card config',
    !edEvents.some((c) => c && c.apiKey),
    JSON.stringify(edEvents));
  ed.remove();

  /* A rejected integration key brings the field back. */
  const hassBadKey = Object.assign({}, hassWithKey, {
    callService: async () => { throw { code: 'home_assistant_error', message: 'BKK FUTÁR rejected the configured key (HTTP 403).' }; },
  });
  Lib._hass = hassBadKey;
  const ed2 = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed2);
  ed2.setConfig({ type: 'custom:hungarian-transport-card', language: 'en' });
  ed2.hass = hassBadKey;
  await new Promise((r) => setTimeout(r, 20));
  const wrap2 = ed2.querySelector('#apiKeyWrap');
  const okWrap2 = ed2.querySelector('#apiKeyOkWrap');
  check('editor shows the key field when the integration key is rejected',
    !!wrap2 && wrap2.style.display !== 'none' && !!okWrap2 && okWrap2.style.display === 'none',
    JSON.stringify({ wrap: wrap2 && wrap2.style.display, ok: okWrap2 && okWrap2.style.display }));
  ed2.remove();

  /* A key borrowed from a sibling card while HA was starting gives way to the
     integration once its futar service appears. */
  const dashboard = { views: [{ cards: [{ type: 'custom:hungarian-transport-card', apiKey: 'sibling-key' }] }] };
  const starting = {
    states: {},
    language: 'en',
    services: { hungarian_transport: { elvira_between: {} } },
    connection: {
      sendMessagePromise: async (msg) => (msg.type === 'lovelace/config' ? dashboard : {}),
    },
  };
  Lib._hass = starting;
  const borrower = document.createElement('hungarian-transport-card');
  document.body.appendChild(borrower);
  borrower.setConfig({ language: 'en' });
  borrower.hass = starting;
  await new Promise((r) => setTimeout(r, 20));
  const borrowed = borrower._apiKey();
  borrower.hass = Object.assign({}, starting, { services: hassWithKey.services });
  check('borrowed sibling key stays out of the config and yields to the integration',
    borrowed === 'sibling-key' && !borrower._config.apiKey
    && borrower._apiKey() === '' && borrower._hasFutar(),
    JSON.stringify({ borrowed, now: borrower._apiKey(), cfg: borrower._config.apiKey || '' }));
  borrower.remove();
  Lib._hass = null;
  globalThis.fetch = realFetch;
}

/* Expected outages are part of the service response, not service errors:
   {data: null, error, detail} from futar, {departures: [], error, detail}
   from elvira_between. */
{
  const viaWs = (response) => ({
    states: {},
    language: 'en',
    services: { hungarian_transport: { futar: {}, elvira_between: {} } },
    connection: { sendMessagePromise: async () => ({ context: {}, response }) },
  });
  const failure = async (hass) => {
    Lib._hass = hass;
    try {
      await Lib.fetch('', 'search.json', { query: 'Keleti' }, true);
      return null;
    } catch (err) {
      return err;
    }
  };
  const down = await failure(viaWs({ data: null, error: 'futar_unavailable', detail: 'HTTP 503' }));
  check('futar_unavailable is a translated outage banner carrying the detail',
    !!down && down.code === 'futar_unavailable' && down.i18nKey === 'errFutarDown'
    && errText('hu', down).includes('HTTP 503') && errText('en', down) === 'BKK FUTÁR is unavailable (HTTP 503). The card tries again on the next refresh.',
    down && errText('en', down));
  const bare = await failure(viaWs({ data: null, error: 'futar_unavailable' }));
  check('futar error without detail names the error key',
    !!bare && errText('hu', bare).includes('futar_unavailable'), bare && bare.message);
  const rejected = await failure(viaWs({ data: null, error: 'futar_auth', detail: 'UNAUTHORIZED' }));
  check('futar_auth is the bad-key banner, in the card\u2019s language',
    !!rejected && rejected.code === 'futar_auth' && rejected.i18nKey === 'errApiKeyBad'
    && errText('hu', rejected).startsWith('A BKK kulcs érvénytelen'),
    rejected && rejected.message);
  Lib._hass = viaWs({ data: null, error: 'futar_auth', detail: 'UNAUTHORIZED' });
  const probe = await Lib.probeApiKey('');
  check('key probe reads futar_auth as a bad key, whatever the detail',
    !probe.ok && probe.code === 'errApiKeyBad', JSON.stringify(probe));
  const limited = await failure(viaWs({ data: null, error: 'futar_rate_limited', detail: 'rate limited' }));
  check('futar_rate_limited keeps its code for the board fallback and reads as transient',
    !!limited && limited.code === 'futar_rate_limited' && limited.i18nKey === 'errFutarRateLimited',
    limited && limited.message);
  const tooLong = await failure(viaWs({ data: null, error: 'futar_bad_request', detail: 'parameter query longer than 256 characters' }));
  check('futar_bad_request is its own message, not a BKK outage',
    !!tooLong && tooLong.code === 'futar_bad_request' && tooLong.i18nKey === 'errFutarBadRequest'
    && errText('hu', tooLong) === 'A kérés túl hosszú, a BKK nem kapta meg.'
    && errText('en', tooLong) === 'The request was too long and was not sent to BKK.'
    && !errText('hu', tooLong).includes('nem érhető el'),
    tooLong && errText('en', tooLong));
  const empty = await failure(viaWs({}));
  check('futar response without data or error is still an empty response',
    !!empty && empty.message === 'BKK empty response', empty && empty.message);
  Lib._hass = null;

}

/* Map routes for GTFS rows: never borrow another line's route. */
{
  const dep = 1800000000;
  const shp = [[46.35, 17.79], [46.36, 17.76]];
  const busRow = { label: '32', dep, vehicle: 'bus', rawType: 'BUS', tripId: 'gtfs:32:20261019:600:1' };
  const other = { label: '5600', dep: dep + 30, vehicle: 'bus', shape: shp };
  const same = { label: '32', dep: dep + 240, vehicle: 'bus', shape: shp };
  check('short bus label does not take another line at the same time',
    Lib.pickMotisVehicle([other], busRow, null) === null);
  check('short bus label takes its own line',
    Lib.pickMotisVehicle([other, same], busRow, null) === same);
  const ferryRow = { label: 'Siófok-Balatonfüred-Tihany', dep, vehicle: 'ferry', rawType: 'FERRY', tripId: 'gtfs:x' };
  check('a ferry is not matched with a bus leaving the same quay',
    Lib.vehicleBucket(ferryRow) === 'ferry'
    && Lib.pickMotisVehicle([{ label: '6038', dep: dep + 20, vehicle: 'bus', shape: shp }], ferryRow, null) === null);
  const kinds = [0, 11, 4, 3, 700, 900].map((rt) => Lib.gtfsRouteKind(rt, 'bus', 'BUS').vehicle);
  check('GTFS route_type picks tram, trolleybus, ferry, or keeps the bus default',
    JSON.stringify(kinds) === JSON.stringify(['tram', 'trolleybus', 'ferry', 'bus', 'bus', 'tram']),
    JSON.stringify(kinds));
  const lifts = [5, 6, 1307, 7, 1400].map((rt) => Lib.gtfsRouteKind(rt, 'bus', 'BUS'));
  check('GTFS route_type: a cable tram is a tram, the Libegő an aerial lift, the Sikló a funicular',
    JSON.stringify(lifts.map((k) => k.vehicle)) === JSON.stringify(['tram', 'aerial', 'aerial', 'funicular', 'funicular'])
    && lifts[1].rawType === 'AERIAL_LIFT' && lifts[3].rawType === 'FUNICULAR',
    JSON.stringify(lifts));
  const libego = { label: 'Libegő', dep, vehicle: 'aerial', rawType: 'AERIAL_LIFT', tripId: 'gtfs:budapest-libego' };
  const siklo = { label: 'Sikló', dep, vehicle: 'funicular', rawType: 'FUNICULAR', tripId: 'gtfs:budapest-siklo' };
  check('the Libegő and the Sikló are not matched with a bus at the same stop',
    Lib.vehicleBucket(libego) === 'aerial' && Lib.vehicleBucket(siklo) === 'funicular'
    && Lib.vehicleBucket('AREAL_LIFT') === 'aerial' && Lib.vehicleBucket('FUNICULAR') === 'funicular'
    && Lib.pickMotisVehicle([{ label: '291', dep: dep + 20, vehicle: 'bus', shape: shp }], libego, null) === null
    && Lib.pickMotisVehicle([{ label: '16', dep: dep + 20, vehicle: 'bus', shape: shp }], siklo, null) === null);
  check('the Libegő and the Sikló rows get their own icons',
    Lib.asRow(Object.assign({}, libego), 'János-hegy', 'hu').icon === 'mdi:gondola'
    && Lib.asRow(Object.assign({}, siklo), 'Szent György tér', 'hu').icon === 'mdi:tram',
    JSON.stringify([Lib.asRow(Object.assign({}, libego), '', 'hu').icon, Lib.asRow(Object.assign({}, siklo), '', 'hu').icon]));
  const hits = [
    { id: 'hu-bkk_F00867', name: 'Béla utca', lat: 47.58, lon: 19.08, areas: [{ name: 'Budapest' }] },
    { id: 'hu-volanbusz_hkir_665919', name: 'Székesfehérvár, Béla utca', lat: 47.22, lon: 18.46,
      areas: [{ name: 'Székesfehérvári járás' }, { name: 'Székesfehérvár' }] },
  ];
  const picked = Lib.pickTransitousHit(hits, { id: 'szekesfehervar:1', name: 'Béla utca', area: 'Székesfehérvár' }, 'bus');
  check('stop lookup stays inside the operator city',
    picked && picked.id === 'hu-volanbusz_hkir_665919', picked && picked.id);
  const kapos = Lib.pickTransitousHit([
    { id: 'hu-kaposvár_720884', name: 'Autóbusz-állomás', areas: [{ name: 'Kaposvár' }] },
    { id: 'hu-volanbusz_hkir_549762', name: 'Kapuvár, autóbusz-állomás', areas: [{ name: 'Kapuvár' }] },
  ], { id: 'kaposvar:1', name: 'Autóbusz-állomás', area: 'Kaposvár' }, 'bus');
  check('a bus station asked by name is not penalised as a bus station',
    kapos && kapos.id === 'hu-kaposvár_720884', kapos && kapos.id);
}

/* GTFS rows draw their shapes.txt route from the sharded shapes folder,
   with no Transitous lookup; without a shape they fall back to the stops. */
{
  const { gzipSync } = await import('node:zlib');
  const base = 'http://localhost:8123/hungarian-transport/';
  const enc = 'oehyG_r|yBg^_jAg^_q@o}@_|B';
  const fixture = {
    v: 29,
    sh: { dir: 'city-shapes-test', n: 64 },
    feed: '',
    s: [['t:1', 'Alpha', '1', 0], ['t:2', 'Beta', '2', 0], ['t:3', 'Gamma', '3', 0]],
    g: [4625000, 2014000, 4626000, 2016000, 4627000, 2018000],
    c: [['1111111', '20200101', '20991231']],
    a: [[]],
    r: [[]],
    t: [[0, '7', [0, 1, 2], [480, 490, 500], 3, 65]],
    o: [['test', 'Test — helyi']],
  };
  const files = {
    [base + 'city-index.json.gz']: gzipSync(JSON.stringify(fixture)),
    [base + 'city-shapes-test/01.json.gz']: gzipSync(JSON.stringify({ v: 1, p: ['', enc] })),
  };
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url).split('?')[0];
    asked.push(u);
    return files[u] ? new Response(files[u], { status: 200 }) : new Response('', { status: 404 });
  };
  try {
    const idx = await Lib._loadGtfsIndex(base + 'city-index.json.gz?v=1', 'errIndexHttp', 'errIndexGunzip');
    check('index stops carry their coordinates',
      idx.stops[1].lat === 46.26 && idx.stops[1].lon === 20.16, JSON.stringify(idx.stops[1]));
    const geo = Lib.gtfsTripGeo(idx, idx.t[0], 0, 2);
    check('departure geometry points at shard 01, slot 1',
      geo.shape && geo.shape.dir === 'city-shapes-test' && geo.shape.id === 65 && geo.stops.length === 3,
      JSON.stringify(geo));
    const geoCard = document.createElement('hungarian-transport-card');
    geoCard._config = { stopId: 't:1', stopName: 'Alpha', destKey: 'gamma', destName: 'Gamma', helyi: true, city: 'test' };
    const row = { tripId: 'gtfs:7:20261019:480:0', label: '7', vehicle: 'bus', rawType: 'BUS', dep: 1800000000, gtfs: geo };
    asked.length = 0;
    const out = await geoCard._loadRowMapShape(row);
    check('GTFS row draws its shapes.txt route without Transitous',
      out.shape.length === 4 && Math.abs(out.shape[1][1] - 20.152) < 1e-6
      && out.board[0] === 46.25 && !asked.some((u) => u.includes('transitous')),
      JSON.stringify({ n: out.shape.length, board: out.board, asked }));
    const asRowKept = Lib.asRow(Object.assign({ head: 'Gamma', text: '#fff', color: '#000' }, row), 'Gamma', 'hu');
    check('asRow keeps the GTFS geometry', asRowKept.gtfs === geo);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* Planner: plan for a chosen time, itinerary list and timeline. */
{
  const iso = (h, m) => Date.UTC(2026, 9, 19, h, m);
  const motis = Lib.journeysFromMotis({ itineraries: [
    { startTime: '2026-10-19T06:00:00Z', endTime: '2026-10-19T07:10:00Z', duration: 4200, transfers: 1, legs: [
      { mode: 'WALK', from: { name: 'START' }, to: { name: 'Népliget' }, startTime: '2026-10-19T06:00:00Z', endTime: '2026-10-19T06:04:00Z', duration: 240, distance: 300 },
      { mode: 'COACH', routeShortName: '1205', from: { name: 'Népliget' }, to: { name: 'END' }, startTime: '2026-10-19T06:05:00Z', endTime: '2026-10-19T07:10:00Z', duration: 3900, headsign: 'Székesfehérvár', routeColor: 'F9AB13', routeTextColor: '000000' },
    ] },
    { startTime: '2026-10-19T05:50:00Z', endTime: '2026-10-19T07:30:00Z', duration: 6000, transfers: 2, legs: [
      { mode: 'BUS', routeShortName: '99', from: { name: 'A' }, to: { name: 'B' }, startTime: '2026-10-19T05:50:00Z', endTime: '2026-10-19T07:30:00Z', duration: 6000 },
    ] },
  ] });
  check('every MOTIS itinerary is kept with its times',
    motis.length === 2 && motis[0].startMs === iso(6, 0) && motis[0].endMs === iso(7, 10)
    && motis[0].legs[1].startMs === iso(6, 5), JSON.stringify(motis.map((j) => [j.startMs, j.endMs])));
  Lib.nameJourneyEnds(motis[0], { name: 'Népliget autóbusz-pályaudvar' }, { name: 'Székesfehérvár' });
  check('START and END become the picked places',
    motis[0].legs[0].from === 'Népliget autóbusz-pályaudvar' && motis[0].legs[1].to === 'Székesfehérvár');
  const kept = Lib.dropDominatedJourneys(motis);
  check('an itinerary that leaves earlier and arrives later than another is dropped',
    kept.length === 1 && kept[0] === motis[0], JSON.stringify(kept.map((j) => j.startMs)));
  const ft = Lib.futarPlanTime({ time: iso(6, 30), arriveBy: true });
  check('FUTÁR plan-trip gets Budapest date and time',
    ft.date === '2026-10-19' && ft.time === '08:30' && ft.arriveBy === 'true', JSON.stringify(ft));

  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc.hass = { states: {}, language: 'hu', services: {} };
  const asked = [];
  const origPlanJourneys = Lib.planJourneys;
  const origPlanJourney = Lib.planJourney;
  Lib.planJourneys = async (_ix, key, o, d, h, opts) => { asked.push(opts); return [motis[0], Object.assign({}, motis[0], { startMs: iso(6, 30), endMs: iso(7, 40) })]; };
  Lib.planJourney = async () => null;
  pc.setConfig({ language: 'hu', stopId: 'hkir_773521', stopName: 'Népliget', destStopId: 'hkir_665908', destName: 'Székesfehérvár', destKey: 'szekesfehervar' });
  await new Promise((r) => setTimeout(r, 20));
  const root = pc.shadowRoot;
  const seg = [...root.querySelectorAll('#pwhen button')].map((b) => b.textContent);
  check('planner offers Most, Indulás and Érkezés', JSON.stringify(seg) === JSON.stringify(['Most', 'Indulás', 'Érkezés']), JSON.stringify(seg));
  const rhead = root.querySelector('.head');
  check('a picked pair is the title, origin → destination, with its look-ahead under it',
    rhead.classList.contains('route-head')
    && [...rhead.querySelectorAll('.rt-n')].map((n) => n.textContent).join('|') === 'Népliget|Székesfehérvár'
    && rhead.querySelector('.rt-meta').textContent.startsWith('élő indulások')
    && !!rhead.querySelector('[data-act="swap"]') && !!rhead.querySelector('[data-act="edit"]'),
    rhead.innerHTML.slice(0, 300));
  check('with a picked pair the pickers fold away',
    root.querySelector('#pplan').classList.contains('folded'));
  const editBtn = rhead.querySelector('[data-act="edit"]');
  editBtn.focus();
  editBtn.click();
  check('edit opens the pickers and turns into Kész',
    !root.querySelector('#pplan').classList.contains('folded')
    && editBtn.getAttribute('aria-expanded') === 'true' && editBtn.getAttribute('aria-controls') === 'pplan'
    && editBtn.getAttribute('title') === 'Kész');
  pc._paint();
  check('the head buttons survive a click and a repaint, so the keyboard focus stays on them',
    root.querySelector('.head [data-act="edit"]') === editBtn && root.activeElement === editBtn);
  editBtn.click();
  check('Kész folds the pickers again',
    root.querySelector('#pplan').classList.contains('folded')
    && editBtn.getAttribute('aria-expanded') === 'false');
  editBtn.click();
  pc.setConfig({ language: 'hu', stopId: 'hkir_773521', stopName: 'Népliget', destStopId: 'hkir_000001', destName: 'Tata', destKey: 'tata' });
  check('a new pair from the editor folds the pickers again',
    root.querySelector('#pplan').classList.contains('folded') && pc._editRoute === false);
  pc.setConfig({ language: 'hu', stopId: 'hkir_773521', stopName: 'Népliget', destStopId: 'hkir_665908', destName: 'Székesfehérvár', destKey: 'szekesfehervar' });
  await new Promise((r) => setTimeout(r, 20));
  check('now mode shows the look-ahead and hides the time field',
    !root.querySelector('#pmin').hidden && root.querySelector('#pat').hidden);
  root.querySelector('[data-when="depart"]').click();
  await new Promise((r) => setTimeout(r, 20));
  const at = root.querySelector('#pat');
  check('Indulás plans for the picked time',
    pc._plan.when.mode === 'depart' && pc._plan.when.at > 0 && asked.length === 1
    && asked[0].time === pc._plan.when.at && !asked[0].arriveBy, JSON.stringify(asked));
  const pday = root.querySelector('#pday');
  const ptime = root.querySelector('#ptime');
  const dayLabels = [...pday.options].map((o) => o.textContent);
  check('time mode shows day and clock pickers in the card language and hides the look-ahead and live board',
    !at.hidden && dayLabels[0] === 'ma' && dayLabels[1] === 'holnap' && dayLabels.length >= 7
    && /^\d{2}:\d{2}$/.test(ptime.selectedOptions[0].textContent) && ptime.options[0].textContent === '00:00'
    && ptime.options.length >= 288 && !/AM|PM/.test(ptime.textContent)
    && root.querySelector('#pmin').hidden && root.querySelector('.body').hidden,
    JSON.stringify({ dayLabels, t: ptime.selectedOptions[0] && ptime.selectedOptions[0].textContent }));
  check('day and clock round-trip through Budapest time',
    (() => { const p = pc._whenParts(iso(6, 5)); return pc._whenFromParts(p.ymd, p.min) === iso(6, 5); })());
  /* The clock and day picked are never the ones already set (the next
     five-minute mark from now, which may be tomorrow's 00:00 just before
     midnight): a pick naming the time already set plans nothing. Nor do
     they (or the arrow-key step before them) fall in 02:00-02:59, the hour
     Budapest skips in spring and repeats in autumn: those clocks have no
     single instant, so the round trip through Budapest time would not give
     the minute back. Two hours on, or four when that lands there. */
  const setMin = pc._whenParts(pc._plan.when.at).min;
  const setMark = Math.floor(setMin / 5) * 5;
  const pickMin = (setMark + (setMark < 65 ? 240 : 120)) % 1440;
  ptime.value = String((pickMin + 1435) % 1440);
  ptime.dispatchEvent(new Event('change'));
  ptime.value = String(pickMin);
  ptime.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 380));
  check('arrow-key steps on the clock plan once, for the last time, on the picked day',
    asked.length === 2 && pc._whenParts(pc._plan.when.at).min === pickMin
    && pc._whenParts(pc._plan.when.at).ymd === pday.value && asked[1].time === pc._plan.when.at,
    JSON.stringify(asked.map((x) => x.time)));
  const otherYmd = [...pday.options].map((o) => o.value).find((v) => v !== pday.value);
  pday.value = otherYmd;
  pday.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 380));
  check('picking another day keeps the clock and plans for that day',
    asked.length === 3 && pc._whenParts(pc._plan.when.at).ymd === otherYmd
    && pc._whenParts(pc._plan.when.at).min === pickMin && asked[2].time === pc._plan.when.at,
    JSON.stringify(asked.map((x) => x.time)));
  ptime.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 380));
  check('a pick naming the time already set does not plan again', asked.length === 3, String(asked.length));
  {
    const far = pc._whenFromParts(tzShiftYmd(pday.options[0].value, 20), 7 * 60 + 7);
    pc._paintWhenPickers(far);
    check('a picked day past the week and an off-grid minute get their own options',
      pday.value === pc._whenParts(far).ymd && ptime.value === String(7 * 60 + 7)
      && ptime.selectedOptions[0].textContent === '07:07'
      && ptime.options[ptime.selectedIndex - 1].value === String(7 * 60 + 5)
      && ptime.options[ptime.selectedIndex + 1].value === String(7 * 60 + 10));
    pc._paintWhenPickers();
  }
  check('a walk-only trip shows its walk instead of badges',
    pc._rideChips({ legs: [{ walk: true, minutes: 4 }, { walk: true, minutes: 3 }] }).includes('chip-walk')
    && pc._rideChips({ legs: [{ walk: true, minutes: 4 }, { walk: true, minutes: 3 }] }).includes('>7<'));
  const heads = root.querySelectorAll('.itin-head');
  check('itineraries are listed with the first one open',
    heads.length === 2 && root.querySelectorAll('.itin.open').length === 1
    && !!root.querySelector('.itin.open #pjmap')
    && [...root.querySelectorAll('.itin-cols span')].map((x) => x.textContent).join('|') === 'Indul|Járatok|Át|Érk.|Idő'
    && root.querySelector('.head .rt-meta').textContent.startsWith('indulás legkorábban'),
    String(heads.length));
  check('itinerary shows times, duration and the line badge',
    /* The fixture's day is not today's: the day is named over the clock. */
    /^\d{2}:\d{2}$/.test(root.querySelector('.itin-time').lastChild.textContent)
    && !!root.querySelector('.itin-time small')
    && /^\d{2}:\d{2}$/.test(root.querySelector('.itin-end').textContent)
    && root.querySelector('.itin-x').textContent === '1'
    && root.querySelector('.itin-dur').textContent === '1 ó 10 p'
    && root.querySelector('.itin-legs').innerHTML.includes('>1205<')
    && !root.querySelector('.itin-legs .chip-walk'),
    root.querySelector('.itin-head').textContent);
  check('timeline lists walk, wait, ride and arrival',
    [...root.querySelectorAll('.itin.open .tl li')].map((li) => li.className).join(',') === 'tl-walk,tl-wait,tl-ride,tl-end'
    && root.querySelector('.tl-ride .tl-stop').textContent === 'Népliget'
    && root.querySelector('.tl-end .tl-stop').textContent === 'Székesfehérvár');
  heads[1].click();
  check('tapping another itinerary opens it instead',
    root.querySelectorAll('.itin.open').length === 1
    && root.querySelectorAll('.itin-head')[1].getAttribute('aria-expanded') === 'true');
  root.querySelector('[data-when="arrive"]').click();
  await new Promise((r) => setTimeout(r, 20));
  check('Érkezés asks for arrival by the same time',
    asked.length === 4 && asked[3].arriveBy === true && asked[3].time === pc._plan.when.at
    && root.innerHTML.includes('-ig'), JSON.stringify(asked[3]));
  root.querySelector('[data-when="now"]').click();
  await new Promise((r) => setTimeout(r, 20));
  check('Most goes back to the live board',
    pc._plan.when.mode === 'now' && root.querySelector('#pat').hidden && !root.querySelector('#pmin').hidden);
  root.querySelector('[data-when="depart"]').click();
  await new Promise((r) => setTimeout(r, 20));
  root.querySelector('#preset').click();
  check('Új resets the time to now', pc._plan.when.mode === 'now');
  Lib.planJourneys = origPlanJourneys;
  Lib.planJourney = origPlanJourney;
  pc.remove();
}

/* National pass (Országbérlet) on seat-reservation trains. */
{
  const pc = document.createElement('hungarian-transport-card');
  document.body.appendChild(pc);
  pc.hass = { states: {}, language: 'hu' };
  pc.setConfig({ language: 'hu' });
  const now2 = Math.floor(Date.now() / 1000);
  const base = { type: 'RAIL', icon: 'mdi:train', headsign: 'Szombathely', depTs: now2 + 600, schedTs: now2 + 600,
    attime: '10:10', predicted_attime: '10:10', color: '4477aa', textcolor: 'ffffff', delay: 0, travelMin: 50 };
  pc._rows = [
    Object.assign({}, base, { label: 'GÖCSEJ', booking: true, nationalPass: true, reservationFreeSection: true }),
    Object.assign({}, base, { label: 'TENKES', booking: true, nationalPass: false, depTs: now2 + 900 }),
    Object.assign({}, base, { label: 'S40', booking: false, nationalPass: true, depTs: now2 + 1200 }),
  ];
  pc._paint();
  const rowsHtml = [...pc.shadowRoot.querySelectorAll('tr[data-row-index]')].map((tr) => tr.innerHTML);
  check('seat-reservation train valid with the pass shows OB next to H',
    rowsHtml[0].includes('class="picto pass"') && rowsHtml[0].includes('>OB<')
    && rowsHtml[0].includes('data-tip="Országbérlettel igénybe vehető"'), rowsHtml[0].slice(0, 300));
  check('H tooltip mentions the reservation-free domestic section',
    rowsHtml[0].includes('Helyjegy váltása kötelező · a kijelölt belföldi szakaszon 2. osztályon helyjegy nélkül is'));
  check('seat-reservation train without the pass gets no OB', rowsHtml[1].includes('>H<') && !rowsHtml[1].includes('>OB<'));
  check('no OB on trains without a seat reservation', !rowsHtml[2].includes('>OB<') && !rowsHtml[2].includes('>H<'));
  pc.remove();
}

/* Map stop pins: boarding and alighting of every ride. */
{
  const pins = Lib.journeyStopPins([
    { walk: true, shape: [[47.496, 18.994], [47.501, 19.001]], from: 'Otthon', to: 'Fő tér' },
    { walk: false, shape: [[47.501, 19.001], [47.520, 19.050]], from: 'Fő tér', to: 'Zugló vasútállomás' },
    { walk: false, shape: [[47.5202, 19.0502], [47.530, 19.090]], from: 'Zugló vasútállomás', to: 'Mester utca' },
    { walk: true, shape: [[47.530, 19.090], [47.534, 19.097]], from: 'Mester utca', to: 'Munkahely' },
  ]);
  check('journey pins: start, board, transfer at the same stop, alight, end',
    JSON.stringify(pins.map((p) => [p.kind, p.name])) === JSON.stringify([
      ['start', 'Otthon'], ['board', 'Fő tér'], ['transfer', 'Zugló vasútállomás'],
      ['alight', 'Mester utca'], ['end', 'Munkahely'],
    ]),
    JSON.stringify(pins.map((p) => [p.kind, p.name])));
  const walked = Lib.journeyStopPins([
    { walk: false, shape: [[47.50, 19.00], [47.52, 19.05]], from: 'A', to: 'B' },
    { walk: true, shape: [[47.52, 19.05], [47.53, 19.06]], from: 'B', to: 'C' },
    { walk: false, shape: [[47.53, 19.06], [47.55, 19.10]], from: 'C', to: 'D' },
  ]);
  check('journey pins: a walk between rides keeps both stops',
    JSON.stringify(walked.map((p) => p.kind + ':' + p.name)) === JSON.stringify(['board:A', 'alight:B', 'board:C', 'alight:D']),
    JSON.stringify(walked.map((p) => p.kind + ':' + p.name)));
  const short = Lib.journeyStopPins([
    { walk: true, shape: [[47.4640, 19.0196], [47.4641, 19.0197]], from: 'Kelenföld vasútállomás', to: 'Kelenföld vasútállomás' },
    { walk: false, shape: [[47.4641, 19.0197], [47.4890, 19.0610]], from: 'Kelenföld vasútállomás', to: 'Astoria M' },
    { walk: true, shape: [[47.4890, 19.0610], [47.4893, 19.0614]], from: 'Astoria M', to: 'Astoria' },
  ]);
  check('journey pins: a few steps to the stop add no start or end pin',
    JSON.stringify(short.map((p) => p.kind)) === JSON.stringify(['board', 'alight']),
    JSON.stringify(short.map((p) => p.kind + ':' + p.name)));
  const sameStop = Lib.journeyStopPins([
    { walk: true, shape: [[47.5425, 19.1375], [47.54095, 19.13916]], from: 'Fő tér', to: 'Fő tér' },
    { walk: false, shape: [[47.54095, 19.13916], [47.51175, 19.09915]], from: 'Fő tér', to: 'Astoria M' },
    { walk: true, shape: [[47.51175, 19.09915], [47.5140, 19.1020]], from: 'Astoria M', to: 'Astoria' },
  ]);
  check('journey pins: a walk across the same stop adds no start or end pin',
    JSON.stringify(sameStop.map((p) => p.kind)) === JSON.stringify(['board', 'alight']),
    JSON.stringify(sameStop.map((p) => p.kind + ':' + p.name)));
  check('journey pins: no rides, no pins',
    Lib.journeyStopPins([{ walk: true, shape: [[47.5, 19], [47.6, 19.1]], from: 'A', to: 'B' }]).length === 0);
}
{
  const cache = {
    'trip:BKK_PINTEST': {
      sts: [{ stopId: 'S0' }, { stopId: 'S1' }, { stopId: 'S2' }, { stopId: 'S3' }],
      stops: {
        S0: { name: 'Kelenföld vasútállomás', lat: 47.4641, lon: 19.0197 },
        S1: { name: 'Fő tér', lat: 47.5701, lon: 19.1202 },
        S2: { name: 'Bosnyák tér', lat: 47.5143, lon: 19.1105 },
        S3: { name: 'Zugló vasútállomás', lat: 47.5163, lon: 19.0889 },
      },
      polyline: '',
      vehicle: null,
      nowSec: 0,
    },
  };
  const hop = await Lib.tripHopStops('test-key', cache, 'BKK_PINTEST', { id: 'BKK_NOPE', name: 'Fő tér' }, 'zugló vasútállomás');
  check('FUTÁR trip gives exact board and alight stops',
    !!hop && hop.board[0] === 47.5701 && hop.alight[0] === 47.5163,
    JSON.stringify(hop));
  const noDest = await Lib.tripHopStops('test-key', cache, 'BKK_PINTEST', { id: 'BKK_NOPE', name: 'Fő tér' }, 'Kelenföld vasútállomás');
  const far = await Lib.tripHopStops('test-key', cache, 'BKK_PINTEST', { id: 'BKK_NOPE', name: 'Kelenföld vasútállomás' }, 'zugló vasútállomás');
  check('FUTÁR trip gives the stops between the two',
    JSON.stringify([hop.via, far.via]) === '[[[47.5143,19.1105]],[[47.5701,19.1202],[47.5143,19.1105]]]', JSON.stringify([hop.via, far.via]));
  check('FUTÁR alight is only a stop after boarding',
    !!noDest && !!noDest.board && noDest.alight === null, JSON.stringify(noDest));
}
{
  const made = [];
  const maps = [];
  const lines = [];
  const drawn = [];
  let fitted = null;
  const layer = () => ({ addTo() { return this; }, setLatLng() {}, setIcon() {}, redraw() {} });
  const fakeMap = {
    setView() { return this; }, invalidateSize() {}, fitBounds(_b, o) { drawn.push('fit'); fitted = o; }, removeLayer() {}, remove() {}, on() {},
  };
  const fakeL = {
    map: (_el, o) => { maps.push(o); return fakeMap; },
    svg: (o) => ({ svg: o }),
    tileLayer: () => layer(),
    divIcon: (o) => o,
    marker: (pt, o) => {
      const m = Object.assign(layer(), { pt, html: o.icon.html, anchor: o.icon.iconAnchor, size: o.icon.iconSize });
      made.push(m);
      return m;
    },
    polyline: (_pts, o) => { lines.push(o); drawn.push('line'); return layer(); },
    latLngBounds: () => ({ extend() {}, pad() { return this; } }),
  };
  const prevL = window.L;
  window.L = fakeL;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const pinCard = document.createElement('hungarian-transport-card');
  document.body.appendChild(pinCard);
  pinCard.setConfig({
    language: 'hu', stopId: 'BKK_CSF03154', stopName: 'Fő tér',
    destKey: 'zugló', destName: 'Zugló vasútállomás', routeIds: [],
  });
  pinCard._loadRowMapShape = async () => ({
    shape: [[47.5701, 19.1202], [47.5163, 19.0889]], board: [47.5701, 19.1202], alight: [47.5163, 19.0889],
  });
  await pinCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', color: '009EE3', tripId: 'BKK_T1' });
  check('the ride is an unclipped SVG line (and its outline) on the overlay pane, drawn before the view is fitted',
    drawn.join() === 'line,line,fit' && lines.every((o) => o.noClip === true && o.pane === 'overlayPane')
    && maps.length === 1 && maps[0].preferCanvas === false && maps[0].renderer.svg.padding > 1,
    JSON.stringify({ drawn, lines, maps }));
  const rideLines = lines.length;
  const board = made.find((m) => m.html.includes('ht-stop-board'));
  const alight = made.find((m) => m.html.includes('ht-stop-alight'));
  check('row map marks the boarding stop with its name',
    !!board && board.pt[0] === 47.5701 && board.html.includes('Fő tér') && board.html.includes('Felszállás'),
    board && board.html);
  check('row map marks the alighting stop with its name',
    !!alight && alight.pt[0] === 47.5163 && alight.html.includes('Zugló vasútállomás') && alight.html.includes('Leszállás'),
    alight && alight.html);
  const foot = document.querySelector('.ht-map-overlay .ht-map-foot');
  check('row map footer explains both pins',
    !!foot && foot.textContent.includes('● Felszállás') && foot.textContent.includes('○ Leszállás'),
    foot && foot.textContent);
  pinCard._closeVehicleMap();
  made.length = 0;
  await pinCard._openVehicleMap({
    label: '1', headsign: 'Kelenföld', color: 'FFD800', textcolor: '000000', icon: 'mdi:tram',
    tripId: 'BKK_T2', hasGps: true, lat: 47.53, lon: 19.11,
  });
  const veh = made.find((m) => m.html.includes('ht-veh-dot'));
  check('the vehicle is a disc with its type icon, not a stop dot',
    !!veh && veh.html.includes('<ha-icon icon="mdi:tram">') && veh.html.includes('--ink:#000000')
    && !veh.html.includes('ht-stop-pin'),
    veh && veh.html);
  check('the vehicle marker is centred on its position',
    !!veh && JSON.stringify(veh.anchor) === JSON.stringify([16, 16]) && JSON.stringify(veh.size) === JSON.stringify([32, 32]),
    veh && JSON.stringify({ anchor: veh.anchor, size: veh.size }));
  pinCard._closeVehicleMap();
  check('closing the map clears both stop markers',
    !pinCard._mapBoardMarker && !pinCard._mapAlightMarker && !document.querySelector('.ht-map-overlay'));

  /* A line that goes on past the alighting stop. */
  lines.length = 0;
  pinCard._loadRowMapShape = async () => ({
    shape: [[47.5701, 19.1202], [47.5163, 19.0889], [47.49, 19.05]], board: [47.5701, 19.1202], alight: [47.5163, 19.0889],
  });
  await pinCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', color: '009EE3', tripId: 'BKK_T3' });
  check('the large map draws the rest of the line paler and thinner than the ride',
    rideLines === 2 && lines.length === 4 && lines[1].opacity < 1 && lines[1].weight < lines[3].weight
    && lines[3].opacity === 1 && lines[1].color === lines[3].color && lines.every((o) => o.noClip === true),
    JSON.stringify(lines));
  const wholeZoom = fitted.maxZoom;
  pinCard._closeVehicleMap();

  /* One stop of a long line (Békéscsaba's 74A, 174 m of 6 km). */
  lines.length = 0;
  pinCard._loadRowMapShape = async () => ({
    shape: [[46.66682, 21.12664], [46.66656, 21.12439], [46.67, 21.05]], via: [],
    board: [46.66682, 21.12664], alight: [46.66656, 21.12439],
  });
  await pinCard._openVehicleMap({ label: '74A', headsign: 'Lencsési', color: '0F6FC6', tripId: 'gtfs:1' });
  check('the large map of a one-stop ride draws the rest pale too, and opens on the ride',
    lines.length === 4 && wholeZoom === 12 && fitted.maxZoom === 16, JSON.stringify({ n: lines.length, wholeZoom, fitted }));
  pinCard._closeVehicleMap();

  pinCard.remove();

  made.length = 0;
  plan._drawJourneyPolylines(fakeL, fakeMap, [
    { walk: false, color: '#005CA5', shape: [[47.50, 19.00], [47.52, 19.05]], from: 'Kelenföld', to: 'Deák Ferenc tér' },
    { walk: false, color: '#FFD800', shape: [[47.52, 19.05], [47.53, 19.06]], from: 'Deák Ferenc tér', to: 'Astoria' },
  ], { labels: true });
  check('journey map pins boarding, transfer and alighting with names',
    made.length === 3
    && made[0].html.includes('ht-stop-board') && made[0].html.includes('Kelenföld')
    && made[1].html.includes('ht-stop-transfer') && made[1].html.includes('Deák Ferenc tér')
    && made[2].html.includes('ht-stop-alight') && made[2].html.includes('Astoria'),
    JSON.stringify(made.map((m) => m.html.replace(/<[^>]+>/g, ' ').trim())));
  made.length = 0;
  plan._drawJourneyPolylines(fakeL, fakeMap, [
    { walk: false, color: '#005CA5', shape: [[47.50, 19.00], [47.52, 19.05]], from: 'Kelenföld', to: 'Deák Ferenc tér' },
  ], { interactive: false });
  check('the small journey preview has pins without labels',
    made.length === 2 && !made.some((m) => m.html.includes('ht-stop-lbl')));

  /* A name opens towards the middle of the map, whichever way the ride goes;
     two platforms of a transfer keep their names apart. */
  const byKind = /\.ht-stop-alight \.ht-stop-lbl/.test(plan._stopPinCss());
  const sides = (stops) => {
    made.length = 0;
    plan._drawJourneyPolylines(fakeL, fakeMap, stops.slice(1).map((s, i) => (
      { walk: !!s[3], color: '#005CA5', shape: [stops[i].slice(0, 2), s.slice(0, 2)], from: stops[i][2], to: s[2] })), { labels: true });
    return made.map((m) => (m.html.includes('ht-lbl-left') || (byKind && /ht-stop-(alight|end)/.test(m.html)) ? '<' : '>')).join('');
  };
  const got = {
    westToEast: sides([[47.5, 19.0, 'A'], [47.52, 19.1, 'B']]),
    eastToWest: sides([[47.5, 19.1, 'A'], [47.52, 19.0, 'B']]),
    transferEast: sides([[47.5, 19.0, 'A'], [47.51, 19.07, 'B'], [47.51, 19.0715, 'C', true], [47.52, 19.1, 'D']]),
    transferWest: sides([[47.5, 19.1, 'A'], [47.51, 19.0715, 'B'], [47.51, 19.07, 'C', true], [47.52, 19.0, 'D']]),
  };
  check('stop names point into the map in both directions and a transfer shows both of its names',
    got.westToEast === '><' && got.eastToWest === '<>' && got.transferEast === '><><' && got.transferWest === '<><>',
    JSON.stringify(got));
  window.L = prevL;
  globalThis.requestAnimationFrame = prevRaf;
}

/* Rail pins: exact station points, and a pin stays on the drawn route. */
{
  const chord = [[47.4643, 19.0206], [47.1836, 18.4247]];
  const mid = [47.32395, 18.72265];
  check('route distance measures to the segment, not just its far-apart vertices',
    Lib.distanceToShapeMeters(mid, chord) < 50 && Lib.distanceToShapeMeters([47.4643, 19.0206], chord) < 1,
    String(Math.round(Lib.distanceToShapeMeters(mid, chord))));
  const route = [[47.2000, 18.4600], [47.1836, 18.4247], [47.1700, 18.3900]];
  const centre = [47.1853, 18.4142];
  const station = [47.18330, 18.42495];
  const picked = Lib.pinOnRoute(centre, [null, station], route);
  check('an off-route pin yields to a source that puts the stop on the route',
    picked[0] === station[0] && picked[1] === station[1], JSON.stringify(picked));
  check('the city-centre point really is off this route',
    Lib.distanceToShapeMeters(centre, route) > 500, String(Math.round(Lib.distanceToShapeMeters(centre, route))));
  const kept = Lib.pinOnRoute([47.1836, 18.4247], [[47.19, 18.40]], route);
  check('an on-route pin is kept', kept[0] === 47.1836, JSON.stringify(kept));
  const alone = Lib.pinOnRoute(centre, [], route);
  check('without a better source the pin is not guessed along the line', alone[0] === centre[0], JSON.stringify(alone));
  const szfv = Lib.knownStopCoords({ id: 'BKK_005503269', name: 'Székesfehérvár' });
  check('Székesfehérvár is the railway station, not the city centre',
    !!szfv && Lib.haversineMeters(szfv, [47.183613, 18.424723]) < 60, JSON.stringify(szfv));
  check('every hub alias points at its station',
    ['kelenföld', 'székesfehérvár', 'keleti', 'déli'].every((n) => {
      const pt = Lib.knownStopCoords({ name: n });
      return !!pt && Lib.distanceToShapeMeters(pt, [[pt[0], pt[1]]]) === 0;
    }));
}

/* MÁV index schema 2: every stop pattern of a train, with its stations. */
{
  const IX = indexes();
  const st = [
    ['Szombathely', 4723510, 1663160], ['Székesfehérvár', 4718361, 1842472],
    ['Martonvásár', 4731570, 1878800], ['Budapest-Kelenföld', 4746432, 1902063],
  ];
  const enc = (pts) => {
    const e = (v) => { let x = v < 0 ? ~(v << 1) : v << 1; let o = ''; while (x >= 0x20) { o += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; } return o + String.fromCharCode(x + 63); };
    let pl = 0; let pg = 0; let out = '';
    pts.forEach(([la, lo]) => { const a = Math.round(la * 1e5); const b = Math.round(lo * 1e5); out += e(a - pl) + e(b - pg); pl = a; pg = b; });
    return out;
  };
  const longLine = [[47.2351, 16.6316], [47.20, 17.5], [47.18361, 18.42472], [47.3157, 18.788], [47.46432, 19.02063]];
  const shortLine = [[47.18361, 18.42472], [47.3157, 18.788], [47.46432, 19.02063]];
  const idx2 = { v: 2, st, p: [enc(longLine), enc(shortLine)], n: { 905: [[0, [0, 1, 2, 3]], [1, [1, 2, 3]]] }, l: {} };
  const pick = Lib.pickMavVariant(idx2.n['905'], st, 'Székesfehérvár', 'Kelenföld vasútállomás');
  check('MÁV variant: serves both stations in order, BKK naming matches',
    !!pick && pick.variant[0] === 0 && pick.board === 1 && pick.alight === 3, JSON.stringify(pick));
  /* The number read off a FUTÁR trip id is another train's (8714, Székesfehérvár
     to Siófok) for an Ajka–Déli train: its patterns serve the boarding station
     but neither the alighting one nor the headsign, so there is no route from
     the index, and the trip's own polyline draws instead. */
  const st3 = st.concat([['Siófok', 4690500, 1805600], ['Budapest-Déli', 4750000, 1902400]]);
  const collide = [[0, [1, 4]], [0, [3, 1, 4]]];
  check('MÁV variant: a pattern serving the boarding station only, towards another terminus, is no match',
    Lib.pickMavVariant(collide, st3, 'Székesfehérvár', 'Budapest-Kelenföld', 'Budapest-Déli') === null);
  const viaHead = [[0, [1, 4]], [0, [0, 1, 5]]];
  const byHead = Lib.pickMavVariant(viaHead, st3, 'Székesfehérvár', 'Kelenföld vasútállomás', 'Budapest-Déli');
  check('MÁV variant: without the alighting station, the pattern ending at the row\u2019s headsign serves',
    !!byHead && byHead.variant[1][2] === 5 && byHead.board === 1 && byHead.alight === -1, JSON.stringify(byHead));
  check('MÁV variant: without a boarding station the first pattern is taken',
    !!Lib.pickMavVariant(collide, st3, '', '', '') && Lib.pickMavVariant([], st3, '', '', '') === null);
  IX.mav = async () => idx2;
  const route = await Lib.mavRouteForRow(IX, { label: 'BAKONY', trainNumber: '905', type: 'RAIL' }, 'Székesfehérvár', 'Budapest-Kelenföld');
  check('MÁV route: the variant’s line and its own station pins',
    !!route && route.shape.length === 5 && route.board[0] === 47.18361 && route.alight[0] === 47.46432,
    JSON.stringify(route && { n: route.shape.length, board: route.board, alight: route.alight }));
  IX.mav = async () => ({ v: 1, p: [enc(shortLine)], n: { 905: 0 }, l: {} });
  const old = await Lib.mavRouteForRow(IX, { label: 'BAKONY', trainNumber: '905', type: 'RAIL' }, '', '');
  check('MÁV route: an old schema-1 index still draws', !!old && old.shape.length === 3 && old.board === null);

  IX.mav = async () => idx2;
  const trainCard = document.createElement('hungarian-transport-card');
  trainCard._ctx.indexes = () => IX;
  document.body.appendChild(trainCard);
  trainCard.setConfig({ language: 'hu', stopId: 'BKK_005503269', stopName: 'Székesfehérvár', mav: true,
    destKey: 'budapest-kelenföld', destName: 'Budapest-Kelenföld', routeIds: [] });
  const got = await trainCard._loadRowMapShape({ label: 'BAKONY', headsign: 'Budapest-Déli', type: 'RAIL', tripId: 'elvira:905', trainNumber: '905' });
  check('a train row draws the index route with pins on its own stations',
    got.shape.length === 5 && got.board[0] === 47.18361 && got.alight[0] === 47.46432 && !got.approx,
    JSON.stringify({ n: got.shape.length, board: got.board, alight: got.alight }));
  trainCard.remove();
}

/* Review fixes (1.9.1): each block runs the real code path the bug was in.
   The maps above still have resize frames queued; from here on they run. */
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
{
  /* The real MÁV loader, not a mocked mavIndex: schema 2 needs its st table. */
  const { gzipSync } = await import('node:zlib');
  const encPts = (pts) => {
    let out = '';
    let plat = 0;
    let plng = 0;
    const one = (v) => {
      let x = v < 0 ? ~(v << 1) : (v << 1);
      let s = '';
      while (x >= 0x20) { s += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; }
      return s + String.fromCharCode(x + 63);
    };
    pts.forEach(([la, lo]) => {
      const a = Math.round(la * 1e5);
      const b = Math.round(lo * 1e5);
      out += one(a - plat) + one(b - plng);
      plat = a;
      plng = b;
    });
    return out;
  };
  const idx = {
    v: 2,
    feed: 'test',
    st: [
      ['Székesfehérvár', 4718361, 1842472],
      ['Budapest-Kelenföld', 4746432, 1902063],
      ['Szombathely', 4723000, 1662000],
      ['Veszprém', 4709000, 1791000],
    ],
    p: [
      encPts([[47.23, 16.62], [47.09, 17.91], [47.18361, 18.42472]]),
      encPts([[47.18361, 18.42472], [47.3, 18.7], [47.46432, 19.02063]]),
    ],
    /* The longest pattern first, as the builder writes it; it does not
       reach Kelenföld, so the card must read st to skip it. */
    n: { 905: [[0, [2, 3, 0]], [1, [0, 1]]] },
    l: {},
  };
  const gz = gzipSync(Buffer.from(JSON.stringify(idx)));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
  });
  Lib._mavP.clear();
  const real = Lib.indexResolver();
  const loaded = await real.mav();
  check('MÁV index loader keeps the station table', Array.isArray(loaded.st) && loaded.st.length === 4 && loaded.v === 2,
    JSON.stringify(Object.keys(loaded)));
  const route = await Lib.mavRouteForRow(real, { label: 'IC', trainNumber: '905', type: 'RAIL' }, 'Székesfehérvár', 'Budapest-Kelenföld');
  check('MÁV variant and pins come from the loaded index',
    !!route && !!route.board && !!route.alight && route.board[0] === 47.18361 && route.alight[0] === 47.46432
    && route.shape[route.shape.length - 1][0] === 47.46432,
    JSON.stringify(route && { board: route.board, alight: route.alight, end: route.shape[route.shape.length - 1] }));
  globalThis.fetch = realFetch;
  Lib._mavP.clear();
}
{
  /* A body that stalls after its headers ends at the timeout. */
  const realFetch = globalThis.fetch;
  const keepMs = Lib._indexTimeoutMs;
  Lib._indexTimeoutMs = 50;
  globalThis.fetch = async (_url, init) => ({
    ok: true, status: 200,
    arrayBuffer: () => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const within = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('hung'), 2000))]);
  const mav = await within(Lib._loadMavIndex('http://x/mav-index.json.gz'));
  check('a stalled MÁV index body times out to an empty index',
    mav !== 'hung' && Array.isArray(mav.p) && mav.p.length === 0, String(mav === 'hung' ? 'hung' : JSON.stringify(mav)));
  const gtfs = await within(Lib._loadGtfsIndex('http://x/volan-index.json.gz', 'errVolanHttp', 'errVolanGunzip')
    .then(() => 'resolved', (err) => err && err.i18nKey));
  check('a stalled GTFS index body times out with a fetch error', gtfs === 'errIndexFetch', String(gtfs));
  globalThis.fetch = realFetch;
  Lib._indexTimeoutMs = keepMs;
  /* The same for a Transitous answer, whose limit is a constant: its timer
     is the one long timeout, run early here. */
  const keepTimeout = globalThis.setTimeout;
  globalThis.fetch = async (_url, init) => ({
    ok: true, status: 200,
    json: () => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  globalThis.setTimeout = (fn, ms, ...args) => keepTimeout(fn, ms === 10000 ? 20 : ms, ...args);
  let transitous;
  try {
    transitous = await within(Lib.transitousGet('/api/v1/geocode', { text: 'x' }).then(() => 'resolved', (err) => err.message));
  } finally {
    globalThis.setTimeout = keepTimeout;
    globalThis.fetch = realFetch;
  }
  check('a stalled Transitous body times out too', transitous === 'Transitous timeout', String(transitous));
}
{
  /* GTFS times count from noon minus 12 h; on DST days that is not midnight. */
  const at = (ymd, mins) => new Date((Lib.gtfsDayBase(ymd) + mins * 60) * 1000).toISOString();
  check('GTFS 08:00 on the autumn DST day is 08:00 CET', at('20261025', 480) === '2026-10-25T07:00:00.000Z', at('20261025', 480));
  check('GTFS 08:00 on the spring DST day is 08:00 CEST', at('20270328', 480) === '2027-03-28T06:00:00.000Z', at('20270328', 480));
  check('GTFS 08:00 on an ordinary day is 08:00 local', at('20261024', 480) === '2026-10-24T06:00:00.000Z', at('20261024', 480));
  check('GTFS 25:30 is 01:30 the next morning', at('20261020', 1530) === '2026-10-20T23:30:00.000Z', at('20261020', 1530));
  const day = Lib.volanDay(0, Date.UTC(2026, 9, 25, 10, 0));
  check('service-day minutes on the DST day follow the GTFS base',
    day.ymd === '20261025' && day.mins === 660 && day.base === Lib.gtfsDayBase('20261025'), JSON.stringify(day));
  const prev = Lib.volanDay(-1, Date.UTC(2026, 9, 25, 10, 0));
  const next = Lib.volanDay(1, Date.UTC(2026, 9, 25, 10, 0));
  check('yesterday runs past 24:00 and tomorrow is still ahead',
    prev.ymd === '20261024' && prev.mins === 660 + 1440 + 60 && next.ymd === '20261026' && next.mins < 0,
    JSON.stringify({ prev, next }));
}
{
  /* Cached trip details: the ride is measured inside one snapshot. */
  const T0 = 1800000000;
  const cache = {
    'trip:BKK_TRAVELTEST': {
      sts: [
        { stopId: 'S1', departureTime: T0, predictedDepartureTime: T0 + 300 },
        { stopId: 'S2', arrivalTime: T0 + 600, predictedArrivalTime: T0 + 900 },
        { stopId: 'S3', arrivalTime: T0 + 900, predictedArrivalTime: T0 + 1200 },
      ],
      stops: { S1: { name: 'Fő tér' }, S2: { name: 'Köztes' }, S3: { name: 'Zugló vasútállomás' } },
      polyline: '', vehicle: null, nowSec: T0,
    },
  };
  /* The delay grew from 5 to 11 minutes since the snapshot. */
  const ride = await Lib.travelMin('test-key', 'BKK_TRAVELTEST', 'Zugló vasútállomás', T0 + 660, { id: 'S1', name: 'Fő tér' }, cache);
  check('a grown delay does not shorten the ride', ride === 15, String(ride));
  cache['trip:BKK_TRAVELPLAN'] = {
    sts: [
      { stopId: 'S1', departureTime: T0 },
      { stopId: 'S3', arrivalTime: T0 + 1080, predictedArrivalTime: T0 + 1500 },
    ],
    stops: cache['trip:BKK_TRAVELTEST'].stops, polyline: '', vehicle: null, nowSec: T0,
  };
  const plan = await Lib.travelMin('test-key', 'BKK_TRAVELPLAN', 'Zugló vasútállomás', T0 + 420, { id: 'S1', name: 'Fő tér' }, cache);
  check('without an origin prediction both ends use the timetable', plan === 18, String(plan));
}
{
  const { refreshSeconds } = await import('./src/config.js');
  check('refresh that is not a number falls back to 45 s',
    refreshSeconds('30s') === 45 && refreshSeconds(undefined) === 45 && refreshSeconds(-5) === 45 && refreshSeconds('') === 45);
  check('refresh is clamped to 20 s (the shared board lifetime) .. 1 h',
    refreshSeconds(5) === 20 && refreshSeconds(15) === 20 && refreshSeconds('60') === 60 && refreshSeconds(99999) === 3600);
  /* A poll run that rejects shows its error and frees the poll for the next tick. */
  const pc = document.createElement('hungarian-transport-card');
  document.body.appendChild(pc);
  pc.setConfig({ language: 'en', stopId: 'BKK_F1', stopName: 'A', routeIds: [], refresh: '90' });
  const keepInterval = globalThis.setInterval;
  let tick = null;
  let every = 0;
  let polls = 0;
  globalThis.setInterval = (fn, ms) => { tick = fn; every = ms; return 1; };
  const pollRun = { gen: pc._runs.token(), run: async () => { polls += 1; throw new Error('poll broke'); }, busy: false };
  try {
    pc._armPoll(pollRun);
  } finally {
    globalThis.setInterval = keepInterval;
  }
  pc._poll = null;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  pollRun.gen = pc._runs.token();
  tick();
  tick();
  check('the card polls at the parsed refresh, one run at a time', every === 90000 && polls === 1,
    JSON.stringify({ every, polls }));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  check('a rejected poll run shows its error and frees the poll',
    !pollRun.busy && pc._err && pc._err.message === 'poll broke', JSON.stringify({ busy: pollRun.busy, err: String(pc._err), stale: pc._runs.stale(pollRun.gen) }));
  pc.remove();
}
{
  /* Two opens racing the first Leaflet load leave one overlay, and it closes. */
  const layer = () => ({ addTo() { return this; }, setLatLng() {}, setIcon() {}, redraw() {} });
  const fakeMap = () => ({
    setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
  });
  const fakeL = {
    map: () => fakeMap(), tileLayer: () => layer(), divIcon: (o) => o, marker: () => layer(),
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const overlays = () => document.querySelectorAll('.ht-map-overlay').length;
  const raceCard = document.createElement('hungarian-transport-card');
  document.body.appendChild(raceCard);
  raceCard.setConfig({ language: 'hu', stopId: 'BKK_CSF03154', stopName: 'Fő tér', routeIds: [] });
  raceCard._loadRowMapShape = async () => ({ shape: [[47.57, 19.12], [47.51, 19.08]], board: [47.57, 19.12], alight: null });
  let release;
  const gate = new Promise((r) => { release = r; });
  raceCard._ensureLeaflet = () => gate;
  const a = raceCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', tripId: 'BKK_RACE_A' });
  const b = raceCard._openVehicleMap({ label: '9', headsign: 'Óbuda', tripId: 'BKK_RACE_B' });
  release(fakeL);
  await Promise.all([a, b]);
  check('two map opens during the Leaflet load leave one overlay',
    overlays() === 1 && raceCard._openMapKey && raceCard._openMapKey.includes('BKK_RACE_B'),
    String(overlays()));
  raceCard._closeVehicleMap();
  check('that overlay closes', overlays() === 0, String(overlays()));
  raceCard._ensureLeaflet = async () => fakeL;
  await raceCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', tripId: 'BKK_RACE_C' });
  raceCard.remove();
  check('a detached card takes its map overlay with it', overlays() === 0, String(overlays()));

  const planCard = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(planCard);
  planCard.setConfig({ language: 'hu', stopId: 'BKK_CSF03154', stopName: 'Fő tér', destName: 'Astoria', routeIds: [] });
  planCard._ensureLeaflet = async () => fakeL;
  planCard._loadRowMapShape = raceCard._loadRowMapShape;
  planCard._plan.adopt({ legs: [], durationMin: 10, transfers: 0, walkMin: 1, waitMin: 0 });
  const keep = { fillJourneyShapes: Lib.fillJourneyShapes, journeyMapSegments: Lib.journeyMapSegments };
  let releaseShapes;
  Lib.fillJourneyShapes = () => new Promise((r) => { releaseShapes = r; });
  Lib.journeyMapSegments = () => [{ walk: false, color: '#005CA5', shape: [[47.5, 19.0], [47.52, 19.05]], from: 'Fő tér', to: 'Astoria' }];
  const journey = planCard._openJourneyMap();
  await planCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', tripId: 'BKK_RACE_D' });
  releaseShapes();
  await journey;
  check('a row map opened while the journey map loads stays the only overlay',
    overlays() === 1 && planCard._openMapKey !== 'journey', String(overlays()));
  planCard._closeVehicleMap();
  check('the row map still closes', overlays() === 0, String(overlays()));
  /* Leaflet throwing mid-draw: the failed-map notice, no rejection, no open left running. */
  const brokenL = Object.assign({}, fakeL, { polyline: () => { throw new Error('leaflet broke'); } });
  planCard._ensureLeaflet = async () => brokenL;
  let threw = null;
  try {
    await planCard._openVehicleMap({ label: '7', headsign: 'Albertfalva', tripId: 'BKK_BROKEN_A' });
  } catch (e) { threw = e; }
  const rowNotice = document.querySelector('.ht-map-notice');
  const rowOk = !threw && !!rowNotice && rowNotice.textContent.includes(i18nT('hu', 'mapLeafletFail')) && planCard._openingMap === '';
  planCard._closeVehicleMap();
  Lib.fillJourneyShapes = async () => {};
  try {
    await planCard._openJourneyMap();
  } catch (e) { threw = e; }
  const journeyNotice = document.querySelector('.ht-map-notice');
  check('Leaflet failing while it draws shows the map notice and clears the open (row and journey map)',
    rowOk && !threw && !!journeyNotice && journeyNotice.textContent.includes(i18nT('hu', 'mapLeafletFail'))
      && planCard._openingMap === '',
    String(threw));
  planCard._closeVehicleMap();
  Object.assign(Lib, keep);
  planCard.remove();
}

/* Review follow-ups: name matching, journey choice, planner state, polling. */
{
  check('a place key does not join two named towns',
    !Lib.nameEq('Győr, autóbusz-állomás', 'Szeged, autóbusz-állomás')
    && !Lib.nameEq('Kecskemét, Széchenyi tér', 'Szeged, Széchenyi tér')
    && Lib.nameEq('Szeged, autóbusz-állomás', 'Szeged, autóbusz-állomás')
    && Lib.nameEq('Budapest-Keleti', 'Keleti pályaudvar')
    && Lib.nameEq('Budapest-Kelenföld', 'Kelenföld vasútállomás'));
  const towns = Lib.destHitsForQuery([
    { key: 'győr, autóbusz-állomás', name: 'Győr, autóbusz-állomás', id: 'volan_1' },
    { key: 'szeged, autóbusz-állomás', name: 'Szeged, autóbusz-állomás', id: 'volan_2' },
  ], '', []);
  check('two towns’ bus stations stay two destinations, each with its own route key',
    towns.length === 2 && towns[0].key === 'győr, autóbusz-állomás' && towns[1].key === 'szeged, autóbusz-állomás',
    JSON.stringify(towns.map((h) => h.key)));
  const merged = Lib.destHitsForQuery([
    { key: 'kelenföld', name: 'Kelenföld vasútállomás', id: 'BKK_005501024' },
  ], 'kelen', [{ id: 'volan_773538_99', name: 'Budapest, Kelenföld vasútállomás' }]);
  check('a search hit and a listed destination merge, keeping the list key for routes',
    merged.length === 1 && merged[0].key === 'kelenföld' && merged[0].routeKeys.join() === 'kelenföld',
    JSON.stringify(merged));
  const fold = (n) => ({ key: Lib.norm(n), fold: Lib.fold(n) });
  check('a destination town matches whole words, not the start of another town',
    !Lib.volanDestHit(fold('Tatabánya, autóbusz-állomás'), 'tata', Lib.fold('Tata'))
    && !Lib.volanDestHit(fold('Egerszalók, posta'), 'eger', Lib.fold('Eger'))
    && Lib.volanDestHit(fold('Tata, vasútállomás'), 'tata', Lib.fold('Tata'))
    && Lib.volanDestHit(fold('Budapest, Kelenföld vasútállomás'), 'kelenföld', Lib.fold('Kelenföld')));
}
{
  const at = (min) => new Date(Date.UTC(2026, 9, 20, 8, min)).toISOString();
  const soon = { startTime: at(5), endTime: at(65), duration: 3600, legs: [{ mode: 'BUS' }] };
  const later = { startTime: at(170), endTime: at(228), duration: 3480, legs: [{ mode: 'BUS' }] };
  check('the journey that arrives first wins, not the shortest of a three-hour window',
    Lib.bestItinerary([later, soon], (it) => Date.parse(it.endTime)) === soon);
  const direct = { endTime: at(65), duration: 3600, legs: [{ mode: 'RAIL' }] };
  const change = { endTime: at(65), duration: 3600, legs: [{ mode: 'BUS' }, { mode: 'WALK' }, { mode: 'TRAM' }] };
  check('an equal arrival prefers fewer rides', Lib.bestItinerary([change, direct], (it) => Date.parse(it.endTime)) === direct);
  const { t } = await import('./src/i18n.js');
  check('the English journey summary counts transfers',
    t('en', 'plannerJourneySummary', [30, 0, 2, 0]).includes('direct')
    && t('hu', 'plannerJourneySummary', [30, 0, 2, 0]).includes('átszállás nélkül')
    && t('en', 'plannerJourneySummary', [30, 1, 2, 0]).includes('1 transfer ')
    && t('en', 'plannerJourneySummary', [30, 2, 2, 0]).includes('2 transfers'));
}
{
  /* After midnight, yesterday's 24:30 trip is tonight's 00:30 ride. */
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 9, 20, 22, 20);
  const idx = { c: [['1111111', '20200101', '20301231']], t: [[0, 'R1', [0, 1], [1470, 1480]]] };
  const ride = Lib.nextCityRide(idx, 0, 1, 'R1', Math.floor(Date.now() / 1000));
  Date.now = realNow;
  check('a city ride from yesterday’s service day is found tonight',
    !!ride && ride.dep === Date.UTC(2026, 9, 20, 22, 30) / 1000, JSON.stringify(ride));
}
{
  const foot = (status, lang) => window.customElements.get('hungarian-transport-card').prototype
    ._mapFootText.call({}, { vehicleStatus: status }, false, true, false, lang, false, false, NaN);
  check('the map footer words FUTÁR’s vehicle status and leaves an unknown one out',
    foot('IN_TRANSIT_TO', 'hu') === 'Élő pozíció · Úton a következő megállóhoz'
    && foot('STOPPED_AT', 'hu') === 'Élő pozíció · Megállóban áll'
    && foot('INCOMING_AT', 'en') === 'Live position · Arriving at a stop'
    && foot('SOMETHING_NEW', 'en') === 'Live position' && foot('', 'en') === 'Live position',
    JSON.stringify(['IN_TRANSIT_TO', 'STOPPED_AT', 'SOMETHING_NEW'].map((s) => foot(s, 'hu'))));
}
{
  const m = new Map();
  Lib._cacheIndex(m, 'http://x/volan-index.json.gz?v=20261017', Promise.resolve(1), 8);
  Lib._cacheIndex(m, 'http://x/city-index.json.gz?v=20261017', Promise.resolve(2), 8);
  Lib._cacheIndex(m, 'http://x/volan-index.json.gz?v=20261018', Promise.resolve(3), 8);
  check('a new day drops yesterday’s copy of the same index, and only that',
    m.size === 2 && m.has('http://x/volan-index.json.gz?v=20261018') && m.has('http://x/city-index.json.gz?v=20261017'),
    JSON.stringify(Array.from(m.keys())));
  let reads = 0;
  const conn = { sendMessagePromise: async () => { reads += 1; return { views: [] }; } };
  const k1 = await Lib.apiKeyFromDashboard({ panelUrl: 'dash-memo', connection: conn });
  const n1 = reads;
  const k2 = await Lib.apiKeyFromDashboard({ panelUrl: 'dash-memo', connection: conn });
  check('a dashboard without a key is not read again on the next update',
    k1 === '' && k2 === '' && n1 === 2 && reads === 2, String(reads));
  const keepSearch = Lib.searchStops;
  let searches = 0;
  Lib.searchStops = async () => { searches += 1; return []; };
  const c1 = await Lib.elviraResolveCode(IX, 'test-key', 'BKK_NOCODE', 'Sehollakó');
  const s1 = searches;
  const c2 = await Lib.elviraResolveCode(IX, 'test-key', 'BKK_NOCODE', 'Sehollakó');
  Lib.searchStops = keepSearch;
  check('a station without an ELVIRA code is not searched on every poll',
    c1 === '' && c2 === '' && s1 > 0 && searches === s1, String(searches));
}
{
  /* 45 direct rows fill the list, yet a through bus leaving sooner belongs in it. */
  const now = Math.floor(Date.now() / 1000);
  const stopTimes = [];
  const trips = {};
  for (let i = 0; i < 45; i++) {
    stopTimes.push({ tripId: `A${i}`, departureTime: now + 120 + i * 60 });
    trips[`A${i}`] = { routeId: 'R_A', tripHeadsign: 'Zugló' };
  }
  stopTimes.push({ tripId: 'B1', departureTime: now + 150 });
  trips.B1 = { routeId: 'R_B', tripHeadsign: 'Rákospalota' };
  const board = { data: { entry: { stopTimes }, references: { trips, routes: { R_A: { shortName: '7', type: 'BUS' }, R_B: { shortName: '9', type: 'BUS' } }, stops: {} } } };
  const keep = { departureBoard: Lib.departureBoard, tripGoesTo: Lib.tripGoesTo, originPoles: Lib.originPoles, loadRoutePattern: Lib.loadRoutePattern };
  Lib.departureBoard = async () => board;
  Lib.originPoles = async () => [];
  Lib.loadRoutePattern = async () => null;
  Lib.tripGoesTo = async (_k, _c, tripId) => tripId === 'B1';
  let armed = null;
  let full = null;
  const early = await Lib.departures(IX, 'test-key', 'BKK_F1', [], { key: 'zugló', name: 'Zugló' }, {
    mode: 'bkk', minutesAfter: 180, cache: {},
    armThroughCheck: (fn) => { armed = fn; },
    onFutarUpdate: (rows) => { full = rows; },
  });
  if (armed) armed();
  await new Promise((r) => setTimeout(r, 20));
  Object.assign(Lib, keep);
  check('a full list of direct rows still checks the through trips leaving before its end',
    !!armed && !!full && full.length === early.length && full.some((r) => r.tripId === 'B1')
    && full.map((r) => r.dep).every((d, i, a) => i === 0 || a[i - 1] <= d),
    JSON.stringify({ armed: !!armed, early: early.length, full: full && full.length, b1: !!(full && full.some((r) => r.tripId === 'B1')) }));
}
{
  /* Direct rows that reach far into the horizon do not fill the list: the
     check goes on until no trip left to ask leaves before the list's last
     row, and no further. */
  const now = Math.floor(Date.now() / 1000);
  const all = [];
  for (let i = 0; i < 12; i++) all.push({ tripId: `D${i}`, departureTime: now + 90 + i * 300 });
  for (let i = 0; i < 60; i++) all.push({ tripId: `T${i}`, departureTime: now + 120 + i * 58 });
  all.sort((a, b) => a.departureTime - b.departureTime);
  const trips = {};
  all.forEach((st) => { trips[st.tripId] = { routeId: 'R_A', tripHeadsign: st.tripId[0] === 'D' ? 'Zugló' : 'Rákospalota' }; });
  const board = { data: { entry: { stopTimes: all }, references: { trips, routes: { R_A: { shortName: '7', type: 'BUS' } }, stops: {} } } };
  const keep = { departureBoard: Lib.departureBoard, tripGoesTo: Lib.tripGoesTo, originPoles: Lib.originPoles, loadRoutePattern: Lib.loadRoutePattern };
  Lib.departureBoard = async () => board;
  Lib.originPoles = async () => [];
  Lib.loadRoutePattern = async () => null;
  let asked = 0;
  Lib.tripGoesTo = async () => { asked += 1; return true; };
  let armed = null;
  let full = null;
  await Lib.departures(IX, 'test-key', 'BKK_F1', [], { key: 'zugló', name: 'Zugló' }, {
    mode: 'bkk', minutesAfter: 60, cache: {},
    armThroughCheck: (fn) => { armed = fn; },
    onFutarUpdate: (rows) => { full = rows; },
  });
  if (armed) armed();
  await new Promise((r) => setTimeout(r, 20));
  Object.assign(Lib, keep);
  const got = (full || []).map((r) => r.tripId).join();
  check('the through-check leaves out no trip that leaves before the last row it lists',
    !!full && full.length > 12 && got === all.slice(0, full.length).map((st) => st.tripId).join() && asked === 32,
    JSON.stringify({ rows: full && full.length, asked, got }));
}
{
  /* A hub's eight lines, six departures each; only line 1 passes the
     destination (mid-route, headed elsewhere), and line 2 only on one of
     its two variants. The other routes' patterns rule their trips out:
     one route-details per route, not a trip-details per departure. */
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZR_P: { id: 'AZR_P', name: 'Azrhub' },
    AZR_X: { id: 'AZR_X', name: 'Azrkoz' },
    AZR_D: { id: 'AZR_D', name: 'Azrcel' },
    AZR_E: { id: 'AZR_E', name: 'Azrvege' },
  };
  const reachIds = ['AZR_P', 'AZR_X', 'AZR_D', 'AZR_E'];
  const shortIds = ['AZR_P', 'AZR_X', 'AZR_E'];
  const stopTimes = [];
  const trips = {};
  const routes = {};
  for (let r = 1; r <= 8; r++) {
    routes[`AZR_R${r}`] = { id: `AZR_R${r}`, shortName: String(r), type: 'BUS' };
    for (let i = 0; i < 6; i++) {
      const tid = `AZR_T${r}_${i}`;
      stopTimes.push({ tripId: tid, stopId: 'AZR_P', departureTime: t0 + 300 + i * 600 + r * 30 });
      trips[tid] = { routeId: `AZR_R${r}`, tripHeadsign: 'Azrvege' };
    }
  }
  const tripStops = (tid) => {
    const [, r, i] = tid.match(/^AZR_T(\d)_(\d)$/).map(Number);
    return (r === 1 || (r === 2 && i % 2 === 0)) ? reachIds : shortIds;
  };
  const counts = { board: 0, route: 0, trip: 0 };
  const keepFetch = Lib.fetch;
  Lib._boards.clear();
  Lib.fetch = async (_k, path, params) => {
    if (path === 'arrivals-and-departures-for-stop.json') {
      counts.board += 1;
      return { data: { entry: { stopTimes }, references: { trips, routes, stops: S } } };
    }
    if (path === 'route-details.json') {
      counts.route += 1;
      const variants = params.routeId === 'AZR_R1' ? [{ name: 'a', stopIds: reachIds }]
        : params.routeId === 'AZR_R2' ? [{ name: 'a', stopIds: reachIds }, { name: 'b', stopIds: shortIds }]
          : [{ name: 'b', stopIds: shortIds }];
      return { data: { entry: { variants }, references: { stops: S } } };
    }
    if (path === 'trip-details.json') {
      counts.trip += 1;
      const ids = tripStops(params.tripId);
      return { data: { entry: { stopTimes: ids.map((id, k) => ({ stopId: id, arrivalTime: t0 + 300 + k * 120, departureTime: t0 + 300 + k * 120 })) }, references: { stops: S } } };
    }
    return { data: {} };
  };
  const cache = {};
  const run = async () => {
    let armed = null;
    let full = null;
    Lib._boards.clear();
    const early = await Lib.departures(IX, 'k', 'AZR_P', [], { key: 'azrcel', name: 'Azrcel' }, {
      mode: 'bkk', minutesAfter: 180, cache, deferGps: true,
      armThroughCheck: (fn) => { armed = fn; },
      onFutarUpdate: (rows) => { full = rows; },
    });
    if (armed) armed();
    for (let i = 0; i < 50 && armed && !full; i++) await new Promise((r) => setTimeout(r, 5));
    /* Trips checked on the first run answer the second from the cache. */
    return (full || early).map((r) => r.tripId);
  };
  const first = await run();
  const cold = Object.assign({}, counts);
  const second = await run();
  const want = [];
  for (let i = 0; i < 6; i++) {
    want.push(`AZR_T1_${i}`);
    if (i % 2 === 0) want.push(`AZR_T2_${i}`);
  }
  Lib.fetch = keepFetch;
  Lib._boards.clear();
  check('the through-check asks trip-details only of the routes whose pattern can reach the destination',
    JSON.stringify(first) === JSON.stringify(want) && JSON.stringify(second) === JSON.stringify(want)
    && cold.route === 8 && cold.trip === 12 && counts.route === 8 && counts.trip === 12,
    JSON.stringify({ first, second, cold, counts }));
}
{
  /* A route pattern that says "never there" is proof only while fresh: a
     dashboard left open past a timetable change reads it again and shows
     the trips that now reach the destination. A trip whose headsign ends
     none of its variants (a detour, an added trip) is asked trip-details
     even when the pattern is fresh. */
  const realNow = Date.now;
  const base = new Date();
  base.setHours(8, 0, 0, 0);
  let offset = 0;
  Date.now = () => base.getTime() + offset;
  const S = {
    AZS_P: { id: 'AZS_P', name: 'Azshub' },
    AZS_D: { id: 'AZS_D', name: 'Azscel' },
    AZS_E: { id: 'AZS_E', name: 'Azsvege' },
  };
  let changed = false;
  const counts = { route: 0, trip: 0 };
  const keepFetch = Lib.fetch;
  Lib.fetch = async (_k, path, params) => {
    const t0 = Math.floor(Date.now() / 1000);
    if (path === 'arrivals-and-departures-for-stop.json') {
      const stopTimes = [];
      const trips = {};
      for (let i = 0; i < 3; i++) {
        stopTimes.push({ tripId: `AZS_T${i}`, stopId: 'AZS_P', departureTime: t0 + 300 + i * 600 });
        trips[`AZS_T${i}`] = { routeId: 'AZS_R', tripHeadsign: 'Azsvege' };
      }
      stopTimes.push({ tripId: 'AZS_DETOUR', stopId: 'AZS_P', departureTime: t0 + 400 });
      trips.AZS_DETOUR = { routeId: 'AZS_R', tripHeadsign: 'Azskerulo' };
      return { data: { entry: { stopTimes }, references: { trips, routes: { AZS_R: { id: 'AZS_R', shortName: '4', type: 'BUS' } }, stops: S } } };
    }
    if (path === 'route-details.json') {
      counts.route += 1;
      const ids = changed ? ['AZS_P', 'AZS_D', 'AZS_E'] : ['AZS_P', 'AZS_E'];
      return { data: { entry: { variants: [{ name: 'Azsvege', stopIds: ids }] }, references: { stops: S } } };
    }
    if (path === 'trip-details.json') {
      counts.trip += 1;
      const ids = (changed || params.tripId === 'AZS_DETOUR') ? ['AZS_P', 'AZS_D', 'AZS_E'] : ['AZS_P', 'AZS_E'];
      return { data: { entry: { stopTimes: ids.map((id, k) => ({ stopId: id, arrivalTime: t0 + 300 + k * 120, departureTime: t0 + 300 + k * 120 })) }, references: { stops: S } } };
    }
    return { data: {} };
  };
  const cache = {};
  const run = async () => {
    let armed = null;
    let full = null;
    Lib._boards.clear();
    const early = await Lib.departures(IX, 'k', 'AZS_P', [], { key: 'azscel', name: 'Azscel' }, {
      mode: 'bkk', minutesAfter: 180, cache, deferGps: true,
      armThroughCheck: (fn) => { armed = fn; },
      onFutarUpdate: (rows) => { full = rows; },
    });
    if (armed) armed();
    for (let i = 0; i < 50 && armed && !full; i++) await new Promise((r) => setTimeout(r, 5));
    return (full || early).map((r) => r.tripId).join(',') + '|' + counts.route + '/' + counts.trip;
  };
  const seen = [];
  try {
    seen.push(await run());
    /* The timetable changes on the server; an hour later the pattern is
       still taken as it is. */
    changed = true;
    offset = 3600000;
    seen.push(await run());
    offset = 4 * 3600000;
    seen.push(await run());
  } finally {
    Date.now = realNow;
    Lib.fetch = keepFetch;
    Lib._boards.clear();
  }
  check('a stale route pattern is read again before it rules trips out; a trip off its variants is asked',
    JSON.stringify(seen) === JSON.stringify(['AZS_DETOUR|1/1', 'AZS_DETOUR|1/1',
      'AZS_T0,AZS_DETOUR,AZS_T1,AZS_T2|2/4']),
    JSON.stringify(seen));
}
{
  /* A headsign that ends a listed variant does not make the trip that
     variant. An ad-hoc FUTÁR trip (a numeric timestamp id) is not in the
     route's pattern at all, and a trip leaving from a pole no variant
     calls at runs some other way: both are asked trip-details, and both
     pass the destination here. The scheduled trips stay ruled out. */
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZTP: { id: 'AZTP', name: 'Azthub', parentStationId: 'AZTCS' },
    AZTQ: { id: 'AZTQ', name: 'Azthub', parentStationId: 'AZTCS' },
    AZTX: { id: 'AZTX', name: 'Aztkoz' },
    AZTD: { id: 'AZTD', name: 'Aztcel' },
    AZTE: { id: 'AZTE', name: 'Aztvege' },
  };
  const counts = { route: 0, trip: 0 };
  const asked = [];
  const keepFetch = Lib.fetch;
  Lib.fetch = async (_k, path, params) => {
    if (path === 'arrivals-and-departures-for-stop.json') {
      const stopTimes = [];
      const trips = {};
      for (let i = 0; i < 4; i++) {
        stopTimes.push({ tripId: `AZT_T${i}`, stopId: 'AZTP', departureTime: t0 + 300 + i * 600 });
        trips[`AZT_T${i}`] = { routeId: 'AZT_R', tripHeadsign: 'Aztvege' };
      }
      stopTimes.push({ tripId: 'BKK_1792439004037', stopId: 'AZTP', departureTime: t0 + 400 });
      trips.BKK_1792439004037 = { routeId: 'AZT_R', tripHeadsign: 'Aztvege' };
      stopTimes.push({ tripId: 'AZT_MOVED', stopId: 'AZTQ', departureTime: t0 + 500 });
      trips.AZT_MOVED = { routeId: 'AZT_R', tripHeadsign: 'Aztvege' };
      return { data: { entry: { stopTimes }, references: { trips, routes: { AZT_R: { id: 'AZT_R', shortName: '9', type: 'BUS' } }, stops: S } } };
    }
    if (path === 'route-details.json') {
      counts.route += 1;
      return { data: { entry: { variants: [{ name: 'Aztvege', headsign: 'Aztvege', stopIds: ['AZTP', 'AZTX', 'AZTE'] }] }, references: { stops: S } } };
    }
    if (path === 'trip-details.json') {
      counts.trip += 1;
      asked.push(params.tripId);
      const ids = params.tripId === 'BKK_1792439004037' ? ['AZTP', 'AZTD', 'AZTE']
        : params.tripId === 'AZT_MOVED' ? ['AZTQ', 'AZTD', 'AZTE'] : ['AZTP', 'AZTX', 'AZTE'];
      return { data: { entry: { stopTimes: ids.map((id, k) => ({ stopId: id, arrivalTime: t0 + 300 + k * 120, departureTime: t0 + 300 + k * 120 })) }, references: { stops: S } } };
    }
    return { data: {} };
  };
  let armed = null;
  let full = null;
  let early = [];
  try {
    Lib._boards.clear();
    early = await Lib.departures(IX, 'k', 'AZTCS', [], { key: 'aztcel', name: 'Aztcel' }, {
      originName: 'Azthub', mode: 'bkk', minutesAfter: 180, cache: {}, deferGps: true,
      armThroughCheck: (fn) => { armed = fn; },
      onFutarUpdate: (rows) => { full = rows; },
    });
    if (armed) armed();
    for (let i = 0; i < 50 && armed && !full; i++) await new Promise((r) => setTimeout(r, 5));
  } finally {
    Lib.fetch = keepFetch;
    Lib._boards.clear();
  }
  const shown = (full || early).map((r) => r.tripId);
  check('a fresh route pattern rules out only the trips that run its variants, not an ad-hoc or moved trip with the same headsign',
    JSON.stringify(shown) === JSON.stringify(['BKK_1792439004037', 'AZT_MOVED'])
    && JSON.stringify(asked.slice().sort()) === JSON.stringify(['AZT_MOVED', 'BKK_1792439004037'])
    && counts.route === 1,
    JSON.stringify({ shown, asked, counts }));
}
{
  /* Trips go first when the cache is full: the route patterns and child
     pole lists every poll needs again stay, so no route-details goes out
     again for them on a dashboard left open all day. */
  const keepFetch = Lib.fetch;
  const keepMem = Lib._mem;
  Lib._mem = {};
  const counts = { route: 0, trip: 0 };
  Lib.fetch = async (_k, path) => {
    if (path === 'route-details.json') counts.route += 1;
    if (path === 'trip-details.json') counts.trip += 1;
    return { data: { entry: { variants: [{ name: 'v', stopIds: ['AZM_P'] }], stopTimes: [] }, references: { stops: {} } } };
  };
  const cache = {};
  const routes = [];
  for (let i = 0; i < 30; i++) routes.push(`AZM_R${i}`);
  await Promise.all(routes.map((rid) => Lib.loadRoutePattern('k', cache, rid)));
  Lib._store(cache, 'children:AZM_CSF', ['AZM_P']);
  for (let i = 0; i < 500; i++) await Lib.tripDetails('k', cache, `AZM_T${i}`);
  const before = counts.route;
  await Promise.all(routes.map((rid) => Lib.loadRoutePattern('k', cache, rid)));
  const kept = Array.isArray(Lib._cached(cache, 'children:AZM_CSF'));
  const sizes = [Object.keys(cache).length, Object.keys(Lib._mem).length];
  const newest = !!Lib._cached(cache, 'trip:AZM_T499');
  Lib.fetch = keepFetch;
  Lib._mem = keepMem;
  check('a full trip cache drops old trips, not the route patterns and child poles',
    before === 30 && counts.route === 30 && kept && newest && sizes.every((n) => n <= 400),
    JSON.stringify({ before, after: counts.route, kept, newest, sizes }));
}
{
  /* A dashboard opened again reads its route patterns from the browser
     (the store: test-route-patterns.mjs): no route-details while a kept
     one may still prove a trip, again once it is three hours old. */
  const { routePatternStore } = await import('./src/lib/route-patterns.js');
  const keepFetch = Lib.fetch;
  const keepMem = Lib._mem;
  const keepStore = Lib.routePatterns;
  const store = new Map();
  const disk = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
  };
  let routeCalls = 0;
  Lib.fetch = async (_k, path) => {
    if (path === 'route-details.json') routeCalls += 1;
    return {
      data: {
        entry: { variants: [{ name: 'Kelenföld', headsign: 'Kelenföld', stopIds: ['AZP_1', 'AZP_2'] }] },
        references: { stops: {
          AZP_1: { id: 'AZP_1', name: 'Keleti', parentStationId: 'AZP_CS', lat: 47.5, lon: 19.08, code: 'F01131' },
          AZP_2: { id: 'AZP_2', name: 'Kelenföld', lat: 47.46, lon: 19.02 },
        } },
      },
    };
  };
  /* A page load: the page's memos are new, the browser's storage is not. */
  const page = async () => {
    Lib.routePatterns.flush();
    Lib._mem = {};
    Lib.routePatterns = routePatternStore({ storage: () => disk, events: null });
    return Lib.loadRoutePattern('k', {}, 'AZP_R1');
  };
  const first = await page();
  const second = await page();
  const afterReload = routeCalls;
  const saved = JSON.parse(store.get('hungarian_transport_route_patterns') || '{}').AZP_R1 || {};
  saved.at -= 4 * 3600000;
  store.set('hungarian_transport_route_patterns', JSON.stringify({ AZP_R1: saved }));
  await page();
  const afterStale = routeCalls;
  Lib.fetch = keepFetch;
  Lib._mem = keepMem;
  Lib.routePatterns = keepStore;
  check('a route pattern from an earlier page load spares its route-details until it is three hours old',
    afterReload === 1 && afterStale === 2
      && first.stops.AZP_1.lat === 47.5 && second.stops.AZP_1.parentStationId === 'AZP_CS'
      && !('lat' in second.stops.AZP_1) && second.variants[0].ids.join() === 'AZP_1,AZP_2',
    JSON.stringify({ afterReload, afterStale, stop: second.stops.AZP_1 }));
}
{
  /* Móricz Zsigmond körtér (2026-10-21): FUTÁR gives the tram poles a stand
     code (49 → Deák from B1). The parent station's board names the pole on
     each stop time; a single pole's board leaves stopId off and names the
     pole in its entry. Both rows carry B1, and the card shows it as a stop,
     not as a rail track. */
  const now = Math.floor(Date.now() / 1000);
  const refs = (stopTimes) => ({
    trips: Object.fromEntries(stopTimes.map((st) => [st.tripId, { routeId: 'BKK_3490', tripHeadsign: 'Deák Ferenc tér M' }])),
    routes: { BKK_3490: { shortName: '49', type: 'TRAM', color: 'FFD800', textColor: '000000' } },
    stops: {
      BKK_CSF02198: { name: 'Móricz Zsigmond körtér' },
      BKK_F02203: { name: 'Móricz Zsigmond körtér M', platformCode: 'B1', parentStationId: 'BKK_CSF02198' },
    },
  });
  const parentTimes = [{ tripId: 'T_PARENT', stopId: 'BKK_F02203', departureTime: now + 120 }];
  const poleTimes = [{ tripId: 'T_POLE', departureTime: now + 240 }];
  const boards = {
    BKK_CSF02198: { data: { entry: { stopId: 'BKK_CSF02198', stopTimes: parentTimes }, references: refs(parentTimes) } },
    BKK_F02203: { data: { entry: { stopId: 'BKK_F02203', stopTimes: poleTimes }, references: refs(poleTimes) } },
  };
  const keep = { departureBoard: Lib.departureBoard, tripGoesTo: Lib.tripGoesTo, originPoles: Lib.originPoles };
  Lib.departureBoard = async (_k, pid) => boards[pid];
  Lib.originPoles = async () => [];
  Lib.tripGoesTo = async () => true;
  const dest = { key: 'deák ferenc tér', name: 'Deák Ferenc tér' };
  const load = (stopId) => Lib.departures(IX, 'test-key', stopId, [], dest, { mode: 'bkk', minutesAfter: 10, cache: {} });
  const fromParent = (await load('BKK_CSF02198')).find((r) => r.tripId === 'T_PARENT');
  const fromPole = (await load('BKK_F02203')).find((r) => r.tripId === 'T_POLE');
  Object.assign(Lib, keep);
  check('a tram row has its pole\'s stand code from the parent board and from the pole\'s own board alike',
    !!fromParent && !!fromPole && fromParent.platform === 'B1' && fromPole.platform === 'B1'
      && fromParent.source === 'futar' && fromPole.source === 'futar',
    JSON.stringify({ parent: fromParent && fromParent.platform, pole: fromPole && fromPole.platform }));
  const card = document.createElement('hungarian-transport-card');
  card.setConfig({ language: 'hu' });
  const tram = Lib.asRow(Object.assign({}, fromPole || {}), 'Deák Ferenc tér', 'hu');
  const train = Lib.asRow({ label: 'S30', rawType: 'RAIL', dep: now + 120, platform: '4', head: 'Székesfehérvár' }, 'Székesfehérvár', 'hu');
  const tramHu = card._rowHtml(tram, 'hu', 0);
  const tramEn = card._rowHtml(tram, 'en', 0);
  const trainHu = card._rowHtml(train, 'hu', 1);
  check('a tram stand code is a stop box with its own tooltip, a train keeps the track box',
    tramHu.includes('class="plat stand" title="Megállóhely B1">B1<')
    && tramEn.includes('class="plat stand" title="Stop B1">B1<')
    && !tramHu.includes('Vágány') && !tramEn.includes('Platform')
    && trainHu.includes('class="plat" title="Vágány 4">4<'),
    JSON.stringify({ tramHu: (tramHu.match(/<span class="plat[^<]*<\/span>/) || [''])[0], trainHu: (trainHu.match(/<span class="plat[^<]*<\/span>/) || [''])[0] }));
}
{
  /* FUTÁR failing, the integration answers the board from mavplusz.hu
     ("source": "mavplusz"): the card reads its rows, but discovers no
     routes from it, whose route-details would go to the dead FUTÁR, each
     with the whole timeout, on every poll. FUTÁR's own board still does. */
  const now = Math.floor(Date.now() / 1000);
  const board = (source) => Object.assign({ data: {
    entry: { stopId: 'BKK_F00940', routeIds: ['BKK_0090', 'BKK_4720'], stopTimes: [
      { tripId: 'T9', stopId: 'BKK_F00940', departureTime: now + 120 },
      { tripId: 'T72', stopId: 'BKK_F00940', departureTime: now + 300 },
    ] },
    references: {
      trips: { T9: { routeId: 'BKK_0090', tripHeadsign: 'Óbuda' }, T72: { routeId: 'BKK_4720', tripHeadsign: 'Óbuda' } },
      routes: { BKK_0090: { shortName: '9', type: 'BUS' }, BKK_4720: { shortName: '72', type: 'TROLLEYBUS' } },
      stops: { BKK_F00940: { name: 'Báthory utca' } },
    },
  } }, source ? { source } : {});
  const keep = { departureBoard: Lib.departureBoard, tripGoesTo: Lib.tripGoesTo, originPoles: Lib.originPoles };
  const discovered = [];
  Lib.originPoles = async (_k, _c, _o, routes) => { discovered.push(routes.slice()); return []; };
  Lib.tripGoesTo = async () => true;
  const dest = { key: 'óbuda', name: 'Óbuda' };
  const load = async (source) => {
    Lib.departureBoard = async () => board(source);
    discovered.length = 0;
    const rows = await Lib.departures(IX, 'test-key', 'BKK_F00940', [], dest, { mode: 'bkk', minutesAfter: 60, cache: {} });
    return { rows: rows.map((r) => r.tripId), asked: discovered.length };
  };
  const planner = await load('mavplusz');
  const futarOwn = await load('');
  Object.assign(Lib, keep);
  check('a board from mavplusz.hu discovers no routes on the failing FUTÁR, FUTÁR\'s own board still does',
    planner.asked === 0 && planner.rows.join() === 'T9,T72' && futarOwn.asked === 1 && futarOwn.rows.join() === 'T9,T72',
    JSON.stringify({ planner, futarOwn }));
}
{
  /* The same outage with a FUTÁR that hangs: route-details, which only
     FUTÁR answers, never settles here. A card on a board from mavplusz.hu
     lists its rows without it: with saved routes (whose poles the patterns
     name) and for a destination mid-route (the through-check). A pattern
     held already still names its pole; FUTÁR's own board asks as before. */
  const now = Math.floor(Date.now() / 1000);
  const keep = { fetch: Lib.fetch, _mem: Lib._mem, _boards: Lib._boards, _inflight: Lib._inflight, kept: Lib.routePatterns.kept };
  const stops = {
    BKK_F1: { id: 'BKK_F1', name: 'Széll Kálmán tér M' }, BKK_F2: { id: 'BKK_F2', name: 'Erkel Ferenc utca' },
    BKK_F3: { id: 'BKK_F3', name: 'Vége' }, BKK_F9: { id: 'BKK_F9', name: 'Széll Kálmán tér M' },
  };
  const dest = { key: 'erkel ferenc utca', name: 'Erkel Ferenc utca' };
  const load = async (routeIds, source, mem) => {
    const asked = [];
    Lib._mem = mem || {};
    Lib._boards = new Map();
    Lib._inflight = {};
    Lib.routePatterns.kept = () => null;
    Lib.fetch = async (_key, path, params) => {
      asked.push(`${path.split('.')[0]} ${params.stopId || params.tripId || params.routeId}`);
      if (path === 'route-details.json') return source ? new Promise(() => {}) : { data: { entry: { variants: [] } } };
      if (path === 'trip-details.json') {
        return { source, data: { entry: { stopTimes: [
          { stopId: params.tripId.slice(1), departureTime: now + 300 }, { stopId: 'BKK_F2', arrivalTime: now + 600 }, { stopId: 'BKK_F3', arrivalTime: now + 900 },
        ] }, references: { stops } } };
      }
      return Object.assign({ data: {
        entry: { stopId: params.stopId, routeIds: ['R1'], stopTimes: [{ tripId: 'T' + params.stopId, stopId: params.stopId, departureTime: now + 300 }] },
        references: { trips: { ['T' + params.stopId]: { routeId: 'R1', tripHeadsign: 'Vége' } }, routes: { R1: { shortName: '128', type: 'BUS' } }, stops },
      } }, source ? { source } : {});
    };
    const run = new Promise((resolve) => {
      let through = null;
      Lib.departures(IX, 'test-key', 'BKK_F1', routeIds, dest, {
        mode: 'bkk', minutesAfter: 60, cache: {}, deferGps: true, originName: 'Széll Kálmán tér M',
        armThroughCheck: (fn) => { through = fn; }, onFutarUpdate: resolve,
      }).then((rows) => { if (through) through(); else resolve(rows); });
    });
    const rows = await Promise.race([run, new Promise((resolve) => { setTimeout(() => resolve(null), 200); })]);
    return { rows: rows && rows.map((r) => r.tripId).join(), asked: asked.join() };
  };
  const plain = await load([], 'mavplusz');
  const saved = await load(['R1', 'R2'], 'mavplusz');
  const heldPole = await load(['R1', 'R2'], 'mavplusz', {
    R1: { variants: [{ name: '', headsign: 'Vége', ids: ['BKK_F9', 'BKK_F2', 'BKK_F3'] }], stops },
  });
  const futarOwn = await load(['R1'], '');
  Object.assign(Lib, { fetch: keep.fetch, _mem: keep._mem, _boards: keep._boards, _inflight: keep._inflight });
  Lib.routePatterns.kept = keep.kept;
  const board = 'arrivals-and-departures-for-stop';
  check('a board from mavplusz.hu lists its rows without waiting for route-details of the hanging FUTÁR',
    plain.rows === 'TBKK_F1' && plain.asked === `${board} BKK_F1,trip-details TBKK_F1`
    && saved.rows === 'TBKK_F1' && saved.asked === `${board} BKK_F1,trip-details TBKK_F1`
    && heldPole.rows === 'TBKK_F1,TBKK_F9'
    && heldPole.asked === `${board} BKK_F1,${board} BKK_F9,trip-details TBKK_F1,trip-details TBKK_F9`
    && futarOwn.rows === 'TBKK_F1' && futarOwn.asked.startsWith(`${board} BKK_F1,route-details R1,`)
    && futarOwn.asked.split(board).length === 2,
    JSON.stringify({ plain, saved, heldPole, futarOwn }));
}
{
  /* The MÁV hop card end to end: its rows are ELVIRA's departures, FUTÁR is
     not asked, and a train FUTÁR lacks (IC 849 TÓPART) is on the board. */
  const keep = { departures: Lib.departures, elviraBoard: Lib.elviraBoard };
  const t0 = Math.floor(Date.now() / 1000) + 1200;
  const t1 = t0 + 25 * 60;
  let askedFutar = null;
  Lib.departures = async (_ix, _k, _s, _r, _d, opts) => {
    askedFutar = !opts.skipFutar;
    return [];
  };
  Lib.elviraBoard = async () => ({ error: '', detail: '', rows: [
    icElvira({ tripId: 'elvira:topart', label: 'TÓPART', trainNumber: '849', dep: t0, sched: t0, travel: 39, destHit: true }),
    icElvira({ tripId: 'elvira:evening', label: 'BALATON', trainNumber: '871', dep: t1, sched: t1, travel: 39, destHit: true }),
    /* The rest of the board goes elsewhere. */
    icElvira({ tripId: 'elvira:other', label: 'GEMENC', trainNumber: '8312', dep: t1, sched: t1, travel: null, destHit: false }),
  ] });
  const hop = document.createElement('hungarian-transport-card');
  hop.hass = { states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } } };
  document.body.appendChild(hop);
  hop.setConfig({
    language: 'hu', mav: true, routeIds: ['BKK_S'],
    stopId: 'BKK_005501024', stopName: 'Budapest-Kelenföld',
    destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269',
  });
  for (let i = 0; i < 50; i++) {
    if (!hop._reloadActive && (hop._rawRows || []).length) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const raw = hop._rawRows || [];
  const at = (tripId) => raw.findIndex((r) => r.tripId === tripId);
  const html = (tripId) => (at(tripId) >= 0 ? hop._rowHtml(hop._rows[at(tripId)], 'hu', at(tripId)) : '');
  check('MÁV hop card lists ELVIRA’s departures towards the destination, without FUTÁR or an API key',
    askedFutar === false && raw.map((r) => r.tripId).join() === 'elvira:topart,elvira:evening'
    && html('elvira:topart').includes('class="plat"') && html('elvira:topart').includes('class="picto booking"')
    && html('elvira:topart').includes('>849</span>'),
    JSON.stringify({ askedFutar, raw: raw.map((r) => ({ id: r.tripId, label: r.label, n: r.trainNumber })) }));
  hop.remove();
  /* Without the integration there is no ELVIRA: the card reads FUTÁR as before. */
  const old = document.createElement('hungarian-transport-card');
  old.hass = { states: {}, language: 'hu', services: {} };
  document.body.appendChild(old);
  askedFutar = null;
  old.setConfig({
    language: 'hu', apiKey: 'test-key', mav: true, routeIds: [],
    stopId: 'BKK_005501024', stopName: 'Budapest-Kelenföld',
    destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269',
  });
  for (let i = 0; i < 50 && askedFutar === null; i++) await new Promise((r) => setTimeout(r, 20));
  check('a MÁV card without the integration still reads FUTÁR', askedFutar === true, String(askedFutar));
  old.remove();
  Object.assign(Lib, keep);
}
/* A card's first load is slower on a busy machine: wait for its poll on
   that condition, with a deadline far past it, and fail one check if it
   never comes, instead of calling a missing _pollRun and ending the suite. */
const waitForPoll = async (hop, ms) => {
  const end = Date.now() + (ms || 10000);
  while (!(!hop._reloadActive && hop._pollRun)) {
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
};
{
  /* The MÁV card end to end through elvira_between (the rules are
     test-board.mjs'): a poll ELVIRA does not answer keeps the trains under
     the banner with its reason, and the next good answer clears it. */
  const keep = { departures: Lib.departures, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty };
  const realWarn = console.warn;
  console.warn = () => {};
  const t0 = Math.floor(Date.now() / 1000) + 1200;
  const t1 = t0 + 25 * 60;
  const topart = icElvira({ tripId: 'elvira:849', label: 'TÓPART', trainNumber: '849', dep: t0, sched: t0, travel: 39 });
  const balaton = icElvira({ tripId: 'elvira:871', label: 'BALATON', trainNumber: '871', dep: t1, sched: t1, travel: 39 });
  let filled = 0;
  Lib.departures = async () => [];
  Lib.fillTransitousIfEmpty = async () => { filled += 1; return []; };
  const answers = [];
  let asked = 0;
  const hass = {
    states: {},
    language: 'hu',
    services: { hungarian_transport: { elvira_between: {} } },
    connection: {
      sendMessagePromise: async (msg) => {
        if (msg.type !== 'call_service') return {};
        asked += 1;
        return { context: {}, response: answers.shift() };
      },
    },
  };
  const mavCard = async (cfg) => {
    const hop = document.createElement('hungarian-transport-card');
    hop.hass = hass;
    document.body.appendChild(hop);
    hop.setConfig(Object.assign({
      language: 'hu', mav: true, routeIds: [],
      stopId: 'BKK_005501024', stopName: 'Budapest-Kelenföld',
      destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269',
    }, cfg || {}));
    await waitForPoll(hop);
    return hop;
  };
  const ids = (hop) => (hop._rawRows || []).map((r) => r.tripId).join();
  const errKey = (hop) => (hop._err && hop._err.i18nKey) || '';
  answers.push({ departures: [topart, balaton] });
  const hop = await mavCard();
  check('the MÁV card finished its first load', !!hop._pollRun);
  const good = { ids: ids(hop), err: errKey(hop) };
  const pollWith = async (answer) => {
    answers.push(answer);
    if (hop._pollRun) await hop._pollRun.run();
    return { ids: ids(hop), err: errKey(hop), html: hop.shadowRoot.innerHTML };
  };
  const down = await pollWith({ departures: [], error: 'elvira_unavailable', detail: 'HTTP 503' });
  const askedBefore = asked;
  const back = await pollWith({ departures: [balaton] });
  check('a MÁV card keeps its trains under the ELVIRA banner, and a good answer clears it',
    good.ids === 'elvira:849,elvira:871' && good.err === ''
    && down.ids === 'elvira:849,elvira:871' && down.err === 'errElviraDown' && down.html.includes('HTTP 503')
    && asked === askedBefore + 1 && back.ids === 'elvira:871' && back.err === '' && filled === 0,
    JSON.stringify({ good, down: [down.ids, down.err], back: [back.ids, back.err], filled }));
  hop.remove();
  /* The card's limit covers the integration's worst case, which elvira.py
     names (ELVIRA_WORST_CASE_SEC; tests/test_elvira.py ties it to the
     rounds a call asks). A slow but whole answer is not cut off as "did
     not answer". */
  {
    const { readFile: rf } = await import('node:fs/promises');
    const py = await rf('./custom_components/hungarian_transport/elvira.py', 'utf8');
    const worst = Number((py.match(/^ELVIRA_WORST_CASE_SEC = (\d+)$/m) || [])[1]);
    check('the card waits for elvira_between past the integration\'s worst case',
      worst > 0 && Lib._elviraTimeoutMs > worst * 1000,
      JSON.stringify({ worst, timeoutMs: Lib._elviraTimeoutMs }));
  }
  /* With a key the name is searched on FUTÁR: a search that failed (a rate
     limit, a timeout) is FUTÁR's outage for one poll, not "pick the
     station in the card editor" on a card set up right. */
  const keepSearch = Lib.searchStops;
  Lib.searchStops = async () => { throw Object.assign(new Error('BKK rate limited'), { code: 'futar_rate_limited' }); };
  const askedSearch = asked;
  const searchDown = await mavCard({ apiKey: 'test-key', destKey: 'gyor', destName: 'Győrkeresx', destStopId: 'BKK_F0GYRX' });
  Lib.searchStops = keepSearch;
  check('a failed FUTÁR station search is no "no MÁV station code" banner',
    errKey(searchDown) === 'errFutarDown' && asked === askedSearch
    && searchDown.shadowRoot.innerHTML.includes('Győrkeresx'),
    JSON.stringify({ err: errKey(searchDown), asked: asked - askedSearch }));
  searchDown.remove();
  console.warn = realWarn;
  Object.assign(Lib, keep);
}
{
  /* A key-less MÁV card loaded while HA was starting (no elvira_between
     yet) says "no API key"; the service showing up reloads it. */
  const keep = { departures: Lib.departures, elviraBoard: Lib.elviraBoard };
  const t0 = Math.floor(Date.now() / 1000) + 1200;
  let asked = 0;
  Lib.departures = async () => [];
  Lib.elviraBoard = async () => {
    asked += 1;
    return { rows: [icElvira({ tripId: 'elvira:849', label: 'TÓPART', trainNumber: '849', dep: t0, sched: t0 })], error: '', detail: '' };
  };
  const hop = document.createElement('hungarian-transport-card');
  hop.hass = { states: {}, language: 'hu', services: { hungarian_transport: {} } };
  document.body.appendChild(hop);
  hop.setConfig({
    language: 'hu', mav: true, routeIds: [],
    stopId: 'BKK_005501024', stopName: 'Budapest-Kelenföld',
    destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269',
  });
  await new Promise((r) => setTimeout(r, 30));
  const before = (hop._err && hop._err.i18nKey) || '';
  hop.hass = { states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } } };
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 10));
    if (!hop._reloadActive && (hop._rawRows || []).length) break;
  }
  check('a key-less MÁV card reloads once elvira_between registers',
    before === 'errNoApiKey' && asked === 1 && !hop._err && !!hop._poll
    && (hop._rawRows || []).map((r) => r.tripId).join() === 'elvira:849',
    JSON.stringify({ before, asked, err: hop._err && hop._err.i18nKey, rows: (hop._rawRows || []).map((r) => r.tripId) }));
  hop.remove();
  Object.assign(Lib, keep);
}
{
  /* Planner, Kelenföld → Székesfehérvár (2026-10-19 21:33): ELVIRA answers
     with the whole Kelenföld StationInfo, so G44 4711 to Budapest-Déli
     (platform 2) leaves in the same minute as Sz 8738 to Siófok (platform 4),
     and S30 4541 with 9068 to Veszprém. The planner's board rows carry the
     train number as their label (Transitous): the branded G44/S30 row must
     not land on them, and each takes its own ELVIRA platform, like the hop card. */
  const keep = {
    departures: Lib.departures, elviraBoard: Lib.elviraBoard, travelMin: Lib.travelMin,
    fillTransitousIfEmpty: Lib.fillTransitousIfEmpty, attachCoachGps: Lib.attachCoachGps,
  };
  const t0 = Math.floor(Date.now() / 1000) + 1200;
  const t1 = t0 + 35 * 60;
  const rail = (extra) => Object.assign({
    vehicle: 'rail', rawType: 'RAIL', color: '#4477aa', text: '#ffffff', platform: '', delay: 0, travel: null,
  }, extra);
  const board = () => [
    rail({ tripId: 'motis:hu-mav_8738', label: '8738', trainNumber: '8738', head: 'Siófok', dep: t0 + 30, sched: t0 }),
    rail({ tripId: 'motis:hu-mav_9068', label: '9068', trainNumber: '9068', head: 'Veszprém', dep: t1 + 30, sched: t1 }),
  ];
  Lib.departures = async () => board();
  Lib.fillTransitousIfEmpty = async (rows) => rows || [];
  Lib.attachCoachGps = async (_h, rows) => rows;
  Lib.elviraBoard = async () => ({ error: '', detail: '', rows: [
    rail({ tripId: 'elvira:4711', label: 'G44', trainNumber: '4711', head: 'Budapest-Déli', platform: '2', dep: t0, sched: t0 }),
    rail({ tripId: 'elvira:8738', label: '8738', trainNumber: '8738', head: 'Siófok', platform: '4', dep: t0 + 30, sched: t0, destHit: true }),
    rail({ tripId: 'elvira:4541', label: 'S30', trainNumber: '4541', head: 'Budapest-Déli', platform: '2', dep: t1, sched: t1 }),
    rail({ tripId: 'elvira:9068', label: '9068', trainNumber: '9068', head: 'Veszprém', platform: '4', dep: t1 + 30, sched: t1, destHit: true }),
  ] });
  Lib.travelMin = async () => null;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc.hass = { states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } } };
  pc._planner.now = async () => null;
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.setConfig({
    language: 'hu', apiKey: 'test-key', routeIds: [],
    stopId: 'hu-mav_005501024', stopName: 'Kelenföld vasútállomás',
    destKey: 'székesfehérvár', destName: 'Székesfehérvár', destStopId: 'hu-mav_005503269',
  });
  for (let i = 0; i < 50; i++) {
    if (!pc._reloadActive && (pc._rawRows || []).some((r) => r.platform)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const raw = pc._rawRows || [];
  const row = (n) => raw.find((r) => r.trainNumber === n) || {};
  check('planner MÁV rows keep their own label and ELVIRA platform, not a same-minute G44/S30',
    raw.length === 2
    && row('8738').label === '8738' && row('8738').platform === '4' && row('8738').head === 'Siófok'
    && row('9068').label === '9068' && row('9068').platform === '4' && row('9068').head === 'Veszprém'
    && !raw.some((r) => /^(G44|S30)$/.test(r.label)),
    JSON.stringify(raw.map((r) => ({ id: r.tripId, label: r.label, n: r.trainNumber, p: r.platform }))));
  pc.remove();
  /* The planner's Now board (mode 'all') lists the trains FUTÁR lacks too
     (TÓPART 847 at :37 from Székesfehérvár): an ELVIRA row its destination's
     board confirms is added once, a train FUTÁR has is not doubled, and a
     row without destHit (GEMENC to Baja) stays overlay-only. */
  Lib.departures = async () => [
    rail({ tripId: 'BKK_8738_1', label: '8738', trainNumber: '8738', head: 'Siófok', dep: t0 + 30, sched: t0 }),
  ];
  Lib.elviraBoard = async () => ({
    rows: [
      rail({ tripId: 'elvira:8738', label: '8738', trainNumber: '8738', head: 'Székesfehérvár', end: 'Siófok', platform: '4', dep: t0 + 30, sched: t0, destHit: true }),
      rail({ tripId: 'elvira:847', label: 'TÓPART', trainNumber: '847', head: 'Székesfehérvár', end: 'Budapest-Déli', platform: '3', dep: t1, sched: t1, destHit: true, travel: 39 }),
      rail({ tripId: 'elvira:8312', label: 'GEMENC', trainNumber: '8312', head: 'Székesfehérvár', end: 'Baja', platform: '5', dep: t1 + 60, sched: t1 + 60 }),
    ],
    error: '',
    detail: '',
  });
  const pn = document.createElement('hungarian-transit-stop-card-plan');
  pn.hass = { states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } } };
  pn._planner.now = async () => null;
  pn._loadDests = async () => {};
  document.body.appendChild(pn);
  pn.setConfig({
    language: 'hu', apiKey: 'test-key', routeIds: [],
    stopId: 'hu-mav_005501024', stopName: 'Kelenföld vasútállomás',
    destKey: 'székesfehérvár', destName: 'Székesfehérvár', destStopId: 'hu-mav_005503269',
  });
  for (let i = 0; i < 50; i++) {
    if (!pn._reloadActive && (pn._rawRows || []).length > 1) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const now2 = (pn._rawRows || []).map((r) => ({ id: r.tripId, label: r.label, head: r.head, p: r.platform }));
  check('the planner Now board adds a train only ELVIRA lists, once, and not one without destHit',
    now2.length === 2 && now2[0].id === 'BKK_8738_1' && now2[0].p === '4'
    && now2[1].id === 'elvira:847' && now2[1].label === 'TÓPART' && now2[1].head === 'Budapest-Déli',
    JSON.stringify(now2));
  pn.remove();
  /* No FUTÁR, Volán or city row for the pair (a key-less planner,
     Kelenföld → Érd): the one train ELVIRA confirms must not stand in for
     the Transitous fill, which brings bus 187 beside it. */
  let fills = 0;
  Lib.departures = async () => [];
  Lib.fillTransitousIfEmpty = async (rows) => {
    if ((rows || []).length) return rows;
    fills += 1;
    return [
      { tripId: 'motis:bus187', label: '187', vehicle: 'bus', rawType: 'BUS', head: 'Érd', dep: t0 + 60, sched: t0 + 60 },
      rail({ tripId: 'motis:hu-mav_4011', label: '4011', trainNumber: '4011', head: 'Érd', dep: t0, sched: t0 }),
    ];
  };
  Lib.elviraBoard = async () => ({ error: '', detail: '', rows: [
    rail({ tripId: 'elvira:4011', label: 'S36', railKind: 'Sz', trainNumber: '4011', head: 'Érd', end: 'Esztergom', platform: '2', dep: t0, sched: t0, destHit: true }),
  ] });
  const pe = document.createElement('hungarian-transit-stop-card-plan');
  pe.hass = { states: {}, language: 'hu', services: { hungarian_transport: { elvira_between: {} } } };
  pe._planner.now = async () => null;
  pe._loadDests = async () => {};
  document.body.appendChild(pe);
  pe.setConfig({
    language: 'hu', routeIds: [],
    stopId: 'hu-mav_005501024', stopName: 'Kelenföld vasútállomás',
    destKey: 'érd', destName: 'Érd', destStopId: 'hu-mav_005501180',
  });
  for (let i = 0; i < 100; i++) {
    if (!pe._reloadActive && (pe._rawRows || []).length > 1) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const erd = (pe._rawRows || []).map((r) => ({ id: r.tripId, label: r.label, p: r.platform }));
  check('a planner Now board with only an ELVIRA-confirmed train is still filled from Transitous (bus 187 too)',
    fills === 1 && erd.length === 2 && erd.some((r) => r.id === 'motis:bus187')
    && erd.some((r) => r.id === 'motis:hu-mav_4011' && r.p === '2'),
    JSON.stringify({ fills, erd }));
  pe.remove();
  Object.assign(Lib, keep);
}
{
  /* A failed Leaflet load is tried again on the next open. */
  const prevL = window.L;
  window.L = undefined;
  const probe = document.createElement('hungarian-transport-card');
  document.body.appendChild(probe);
  const p1 = probe._ensureLeaflet();
  const s1 = document.getElementById('hungarian-transport-leaflet-js');
  s1.dispatchEvent(new window.Event('error'));
  const r1 = await p1.then(() => 'ok', () => 'failed');
  await new Promise((r) => setTimeout(r, 0));
  const p2 = probe._ensureLeaflet();
  const s2 = document.getElementById('hungarian-transport-leaflet-js');
  const css = document.getElementById('hungarian-transport-leaflet-css');
  check('Leaflet and its stylesheet load from the card folder, not a CDN',
    s1.src === new URL('./dist/leaflet/leaflet.js', import.meta.url).href
    && !!css && css.href === new URL('./dist/leaflet/leaflet.css', import.meta.url).href,
    JSON.stringify({ js: s1.src, css: css && css.href }));
  check('a failed Leaflet load is retried, not remembered', r1 === 'failed' && p2 !== p1 && !!s2 && s2 !== s1);
  p2.catch(() => {});
  s2.dispatchEvent(new window.Event('error'));
  await new Promise((r) => setTimeout(r, 0));
  probe.remove();
  window.L = prevL;
}
{
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_F1', stopName: 'Fő tér', minutesAfter: 45 });
  let reloads = 0;
  pc._reloadSafe = () => { reloads += 1; };
  pc._loadDests = async () => {};
  pc._destRoutes = { 'győr, autóbusz-állomás': ['volan_1'], 'aut all': ['BKK_2'] };
  pc._plan.adopt({ legs: [{ walk: false }] });
  pc._rows = [{ label: 'old' }];
  const run0 = pc._runs.token();
  pc._pickDest({ key: 'aut all', name: 'Győr, autóbusz-állomás', id: 'volan_x', routeKeys: ['győr, autóbusz-állomás', 'aut all'] });
  check('a picked town keeps its name in the destination key and all its routes',
    pc._config.destKey === 'győr, autóbusz-állomás'
    && pc._config.routeIds.indexOf('volan_1') >= 0 && pc._config.routeIds.indexOf('BKK_2') >= 0,
    JSON.stringify({ key: pc._config.destKey, ids: pc._config.routeIds }));
  check('picking a destination drops the old pair’s journey and rows',
    pc._plan.shown === null && pc._rows.length === 0 && pc._runs.stale(run0) && reloads === 1);
  pc._plan.adopt({ legs: [{ walk: false }] });
  pc._config = Object.assign({}, pc._config, { destStopId: 'volan_x', destName: 'Győr, autóbusz-állomás' });
  const run1 = pc._runs.token();
  pc._swapPlan();
  check('a swap plans the new pair at once, without the old journey',
    pc._plan.shown === null && pc._runs.stale(run1) && reloads === 2 && pc._config.stopName === 'Győr, autóbusz-állomás');
  /* A plan started ms ago: the journey plan reads the card's clock. */
  const plannedAgo = (ms) => {
    const realNow = Date.now;
    Date.now = () => realNow() - ms;
    try { pc._plan.begin(); } finally { Date.now = realNow; }
  };
  pc._rows = [{ label: 'x' }];
  plannedAgo(0);
  const fresh = pc._shouldReloadOnConnect();
  plannedAgo(10 * 60 * 1000);
  const stale = pc._shouldReloadOnConnect();
  check('the planner plans again when shown after a while', fresh === false && stale === true);
  {
    /* Left in front: no poll, so the countdown tick plans "now" again. */
    pc._reloadActive = false;
    pc._rows = [];
    const r0 = reloads;
    plannedAgo(0);
    pc._tickPaint();
    const freshTick = reloads - r0;
    plannedAgo(10 * 60 * 1000);
    pc._tickPaint();
    const staleTick = reloads - r0;
    pc._plan.setWhen({ mode: 'depart', at: Date.now() + 3600000 });
    pc._tickPaint();
    const timedTick = reloads - r0;
    pc._plan.setWhen({ mode: 'now', at: 0 });
    check('a planner left in front plans "now" again on the tick once its plan is stale, not a chosen time',
      freshTick === 0 && staleTick === 1 && timedTick === 1,
      JSON.stringify({ freshTick, staleTick, timedTick, destKey: pc._config.destKey }));
  }
  pc._paintMinutesAfter();
  const sel = pc._planEl('pmin');
  check('a look-ahead that is not a preset still shows in the select',
    !!sel && sel.value === '45', sel && sel.value);
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 9, 24, 22, 30);
  const label = pc._whenText(Date.UTC(2026, 9, 26, 6, 30));
  Date.now = realNow;
  check('on the DST night, tomorrow is the next calendar day', label.startsWith('holnap'), label);
  pc.remove();
}

/* Origin suggestions: the stops this user picks, from their HA storage. */
{
  const DAY = 86400000;
  const now = Date.now();
  const stored = [
    { id: 'hkir_773521', name: 'Budapest, Népliget autóbusz-pályaudvar', n: 2, t: now - DAY },
    { id: 'BKK_005503269', name: 'Székesfehérvár', n: 5, t: now - 120 * DAY },
    { id: 'BKK_CSF03154', name: 'Fő tér', n: 1, t: now - 2 * DAY },
  ];
  const writes = [];
  const userHass = {
    states: {}, language: 'hu', connection: {},
    callWS: async (msg) => {
      if (msg.type === 'frontend/get_user_data') return { value: msg.key === Lib.STOP_HISTORY_KEY ? stored : null };
      if (msg.type === 'frontend/set_user_data') { writes.push(msg); return null; }
      return null;
    },
  };
  Lib._stopHistory = null;
  const own = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(own);
  own.hass = userHass;
  own.setConfig({ language: 'hu' });
  await new Promise((r) => setTimeout(r, 0));
  /* Drawn by the card itself once the history arrives: no manual paint. */
  const chipsNow = () => Array.from(own.shadowRoot.querySelectorAll('#pfav .suggest-stop')).map((b) => b.textContent);
  const chips = chipsNow();
  check('origin suggestions are the user’s own stops, most used first, with their feed mark',
    chips.length === 3 && chips[0] === 'VNépliget' && chips[1] === 'BFő tér' && chips[2] === 'MSzékesfehérvár'
    && !own.shadowRoot.innerHTML.includes('Keleti pályaudvar'),
    JSON.stringify(chips));
  await own._pickOrigin({ id: 'BKK_CSF03154', name: 'Fő tér', lat: 47.57, lon: 19.12 });
  await new Promise((r) => setTimeout(r, 0));
  const saved = writes.length ? writes[writes.length - 1] : null;
  const foTer = saved && saved.value.find((e) => e.id === 'BKK_CSF03154');
  check('a picked origin is counted and stored for this user',
    !!saved && saved.key === Lib.STOP_HISTORY_KEY && !!foTer && foTer.n === 2 && foTer.lat === 47.57,
    JSON.stringify(saved && saved.value.map((e) => [e.id, e.n])));
  own._pickDest({ key: 'baja, autóbusz-állomás', name: 'Baja, autóbusz-állomás', id: 'volan_baja', routeKeys: [] });
  await new Promise((r) => setTimeout(r, 0));
  const afterDest = writes[writes.length - 1].value;
  check('a picked destination counts too, without its route keys',
    afterDest.some((e) => e.id === 'volan_baja' && !('routeKeys' in e) && !('key' in e)),
    JSON.stringify(afterDest.map((e) => e.id)));
  own._resetPlan();
  const afterReset = chipsNow();
  check('after a reset the suggestions show the stops just picked',
    afterReset.some((c) => c.includes('Baja')) && afterReset[0] === 'BFő tér'
    && !own._planEl('pfav').classList.contains('hidden'),
    JSON.stringify(afterReset));
  own.remove();
  Lib._stopHistory = null;
  const bare = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(bare);
  bare.hass = { states: {}, language: 'hu', connection: {}, callWS: async () => ({ value: null }) };
  bare.setConfig({ language: 'hu' });
  await new Promise((r) => setTimeout(r, 0));
  check('with no history there are no suggestions', bare.shadowRoot.querySelectorAll('#pfav .suggest-stop').length === 0);
  bare.remove();
  Lib._stopHistory = null;
  const capped = [];
  for (let i = 0; i < 30; i++) capped.push({ id: `S${i}`, name: `Stop ${i}`, n: i + 1, t: now });
  Lib._stopHistory = { conn: null, p: Promise.resolve(Lib._cleanStopHistory(capped)) };
  const kept = await Lib.recordStop(null, { id: 'NEW', name: 'New stop' });
  check('the history keeps the 24 most used stops', kept.length === 24 && kept[0].id === 'S29' && !kept.some((e) => e.id === 'S0'),
    JSON.stringify(kept.map((e) => e.id).slice(0, 3)));
  Lib._stopHistory = null;
}

/* ---- Card-side review batch ---- */

/* Sections view sizing. */
{
  const hop = document.createElement('hungarian-transport-card');
  const pl = document.createElement('hungarian-transit-stop-card-plan');
  const g1 = hop.getGridOptions();
  const g2 = pl.getGridOptions();
  check('both cards publish grid options for the sections view',
    g1.columns === 12 && g1.min_columns === 6 && g1.rows === 'auto'
    && g2.columns === 12 && g2.min_columns === 6 && g2.rows === 'auto' && g2.min_rows === 6,
    JSON.stringify({ g1, g2 }));
}

/* setConfig normalises hand-written YAML and tells a cosmetic edit from a data change. */
{
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  let reloads = 0;
  c._reloadSafe = () => { reloads += 1; };
  c.setConfig({ stopId: 42, stopName: 'Fő tér', destKey: 'x', destName: 7, routeIds: '9, 109,,', minutesAfter: 9999, volan: true });
  check('setConfig normalises routeIds, ids, names and minutesAfter',
    c._config.stopId === '42' && c._config.destName === '7'
    && JSON.stringify(c._config.routeIds) === '["9","109"]' && c._config.minutesAfter === 480
    && reloads === 1,
    JSON.stringify({ cfg: c._config, reloads }));
  c.setConfig({ stopId: '42', stopName: 'Fő tér', destKey: 'x', destName: '7', routeIds: { 7: true }, volan: true });
  check('a routeIds that is no list, text or number becomes an empty list', JSON.stringify(c._config.routeIds) === '[]' && reloads === 2,
    JSON.stringify(c._config.routeIds));
  c._tripCache = { keep: 1 };
  c._rows = [{ label: 'kept', headsign: 'x', depTs: Math.floor(Date.now() / 1000) + 600 }];
  c._paint();
  c.setConfig({ stopId: '42', stopName: 'Fő tér', destKey: 'x', destName: '7', routeIds: [], volan: true, name: 'Új cím' });
  check('a title-only change repaints without a reload and keeps the rows and caches',
    reloads === 2 && c._tripCache.keep === 1 && c._rows.length === 1
    && c.shadowRoot.querySelector('.head').textContent === 'Új cím'
    && c.shadowRoot.innerHTML.includes('>kept<'),
    JSON.stringify({ reloads, head: c.shadowRoot.querySelector('.head').textContent }));
  c.setConfig({ stopId: '42', stopName: 'Fő tér', destKey: 'x', destName: '7', routeIds: [], volan: true, name: 'Új cím', language: 'en' });
  check('a language-only change does not reload either', reloads === 2, String(reloads));
  c.setConfig({ stopId: '42', stopName: 'Fő tér', destKey: 'x', destName: '7', routeIds: [], volan: true, name: 'Új cím', language: 'en', minutesAfter: 60 });
  check('a look-ahead change reloads', reloads === 3 && c._tripCache.keep === undefined, String(reloads));
  c.remove();

  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  ed.setConfig({ routeIds: 'a, b', stopId: 5, volan: true });
  check('the editor normalises its config the same way',
    JSON.stringify(ed._config.routeIds) === '["a","b"]' && ed._config.stopId === '5',
    JSON.stringify(ed._config));
  ed.remove();
}

/* Both stops set but FUTÁR out of reach: say so, not "no departures". */
{
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ stopId: 'BKK_F00001', stopName: 'Keleti', destKey: 'blaha', destName: 'Blaha' });
  await new Promise((r) => setTimeout(r, 10));
  const err = c.shadowRoot.querySelector('.err');
  check('without FUTÁR access the card shows the no-API-key error instead of no departures',
    !!err && err.textContent.includes('Nincs BKK kulcs')
    && !c.shadowRoot.innerHTML.includes('Nincs közelgő indulás'),
    JSON.stringify({ err: err && err.textContent, body: c.shadowRoot.querySelector('.body').innerHTML.slice(0, 80) }));
  c.remove();
  const v = document.createElement('hungarian-transport-card');
  document.body.appendChild(v);
  v.hass = { states: {}, language: 'hu', services: {} };
  v._reloadSafe = () => {};
  v.setConfig({ stopId: 'volan_1', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa', volan: true });
  /* The ready branch paints "loading" before its first await; the not-ready
     branch sets the error synchronously. The fetch itself is then discarded. */
  const running = v._reload();
  const readyPath = !v._err && v._loading === true;
  v._runs.bump();
  running.catch(() => {});
  check('a Volán board without a key is not an error', readyPath, JSON.stringify({ err: v._err, loading: v._loading }));
  v.remove();
}

/* Background tab: no polling, no ticking; back in front: one run and the timers again. */
{
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  let reloads = 0;
  c._reloadSafe = () => { reloads += 1; };
  c.setConfig({ stopId: 'volan_1', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa', volan: true });
  c._poll = setInterval(() => {}, 1e6);
  let vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  vis = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  check('a hidden page stops the poll and the tick', c._poll === null && c._tick === null && reloads === 1,
    JSON.stringify({ poll: !!c._poll, tick: !!c._tick, reloads }));
  c._startTick();
  check('the tick does not start while hidden', c._tick === null);
  vis = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  check('back in front the card reloads once and ticks again', reloads === 2 && c._tick !== null,
    JSON.stringify({ reloads, tick: !!c._tick }));
  c.remove();
  c._tick = setInterval(() => {}, 1e6);
  vis = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  check('a detached card no longer listens to visibility', c._tick !== null && reloads === 2);
  clearInterval(c._tick);
  c._tick = null;
  delete document.visibilityState;
}

/* Editor: Local switched off drops the city, and the select shows that. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._ctx = { indexes: () => ({ city: async () => ({ ops: [{ id: 'szeged', name: 'Szeged' }, { id: 'pecs', name: 'Pécs' }] }) }) };
  ed.addEventListener('config-changed', (ev) => ed.setConfig(ev.detail.config));
  ed.setConfig({ helyi: true, city: 'szeged' });
  const wait = () => new Promise((res) => setTimeout(res, 0));
  await wait();
  const city = ed.querySelector('#city');
  const before = city.value;
  for (const id of ['volan', 'helyi']) {
    ed.querySelector('#' + id).click();
    await wait();
  }
  check('Local off and on again: the city select shows no city, as the config has none',
    before === 'szeged' && ed._config.helyi === true && !ed._config.city && city.value === '',
    JSON.stringify({ before, city: ed._config.city, shown: city.value }));
  ed.remove();
}

/* The Bubi map card on the real Leaflet: jsdom lays nothing out, so the
   map's size is what the test says. */
{
  const { readFile: rf } = await import('node:fs/promises');
  const keep = { L: window.L, RO: globalThis.ResizeObserver };
  const proto = dom.window.HTMLElement.prototype;
  const size = { w: 400, h: 420 };
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => size.w });
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => size.h });
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe() {}
    disconnect() {}
  };
  new Function(await rf('./dist/leaflet/leaflet.js', 'utf8'))();
  /* jsdom knows the CSS transforms, so Leaflet would animate a zoom and reach
     it a frame later; the checks read where the map arrives. */
  window.L.Map.mergeOptions({ zoomAnimation: false });
  const restoreBubi = () => {
    delete proto.clientWidth;
    delete proto.clientHeight;
    window.L = keep.L;
    globalThis.ResizeObserver = keep.RO;
  };
  const settle = () => new Promise((res) => setTimeout(res, 20));
  let stations = [];
  let calls = 0;
  const hass = {
    language: 'en',
    states: {},
    services: { hungarian_transport: { bubi_stations: {} } },
    connection: { sendMessagePromise: async () => { calls += 1; return { response: { stations: structuredClone(stations) } }; } },
  };
  const bubiCard = async (config, attach = true) => {
    const c = document.createElement('hungarian-transport-bubi-card');
    c.setConfig(config);
    if (attach) document.body.appendChild(c);
    c.hass = hass;
    await settle();
    /* On a loaded machine the map's own setTimeout(0) can come after the
       first wait: it measures the map again, which rounds its centre. */
    await settle();
    return c;
  };

  stations = [
    { id: '1', name: 'A', lat: 47.5, lon: 19.05, bikes: 3, docks: null },
    { id: '2', name: 'B', lat: 47.51, lon: 19.07, bikes: null, docks: 5 },
    { id: '3', name: 'C', lat: 47.52, lon: 19.09, bikes: 0, docks: 0 },
  ];
  const counted = await bubiCard({ stations: ['1', '2', '3'] });
  const nums = [...counted.shadowRoot.querySelectorAll('.bubi-row-num')].map((el) => el.textContent);
  check('Bubi list: a count the feed does not give is a dash, not 0',
    nums.join('|') === '🚲 3 · 🅿️ –|🚲 – · 🅿️ 5|🚲 0 · 🅿️ 0', nums.join('|'));
  const pins = [...counted.shadowRoot.querySelectorAll('.bubi-map .bubi-pin')].map((el) => `${el.className} ${el.textContent}`);
  check('Bubi pin: unknown bikes are a grey dash, none a red 0',
    pins.join('|') === 'bubi-pin bubi-ok 3|bubi-pin bubi-off –|bubi-pin bubi-empty 0', pins.join('|'));
  const names = [...counted._markers.values()].map((m) => [m.getElement().title, m.getElement().getAttribute('aria-label')].join(' / '));
  check('Bubi pin: its name tells the counts, which the pin shows by colour and number only',
    names[0] === 'A / A: 3 bikes, – free docks', names.join('|'));
  check('the map’s zoom buttons are named in the card’s language',
    counted.shadowRoot.querySelector('.leaflet-control-zoom-in').getAttribute('aria-label') === 'Zoom in');
  counted._focus('1');
  const shownSt = counted.shadowRoot.querySelector('.bubi-st');
  check('Bubi station: unknown docks are a dash, and no docks are drawn', !shownSt.hidden && shownSt.textContent.includes('– free docks')
    && !shownSt.querySelector('.bubi-rack'), shownSt.textContent);
  counted.remove();

  calls = 0;
  const unseen = await bubiCard({ show_map: false }, false);
  check('a Bubi card not attached asks nothing', calls === 0 && !unseen._timer, JSON.stringify({ calls, timer: !!unseen._timer }));
  document.body.appendChild(unseen);
  await settle();
  check('a Bubi card polls once attached', calls === 1 && !!unseen._timer, JSON.stringify({ calls, timer: !!unseen._timer }));
  unseen.remove();
  check('a Bubi card taken off stops polling', !unseen._timer);

  stations = [{ id: '1', name: 'A', lat: 47.5, lon: 19.05, bikes: 3, docks: 4, renting: false }];
  const shut = await bubiCard({ show_map: false, stations: ['1'] });
  const shutRow = shut.shadowRoot.querySelector('.bubi-row-num').textContent;
  check('Bubi list: a closed station says so, not its free docks', shutRow.startsWith('🚲 3') && !shutRow.includes('🅿️'), shutRow);
  shut.remove();

  stations = Array.from({ length: 41 }, (_x, i) => ({
    id: `s${i}`, name: `S${i}`, lat: 47.45 + (i % 7) * 0.015, lon: 19 + Math.floor(i / 7) * 0.02, bikes: 5, docks: 5,
  }));
  const inView = (c) => {
    const b = c._map.getBounds();
    return stations.filter((st) => b.contains([st.lat, st.lon])).length;
  };
  const onWindow = new Set();
  const { addEventListener: addL, removeEventListener: removeL } = window;
  window.addEventListener = function add(type, fn, ...rest) { if (type === 'resize') onWindow.add(fn); return addL.call(this, type, fn, ...rest); };
  window.removeEventListener = function remove(type, fn, ...rest) { onWindow.delete(fn); return removeL.call(this, type, fn, ...rest); };
  const seen = await bubiCard({});
  const zoom = seen._map.getZoom();
  check('the Bubi map opens on every station', inView(seen) === 41, String(inView(seen)));
  seen.remove();
  window.addEventListener = addL;
  window.removeEventListener = removeL;
  check('a Bubi card taken off leaves no listener on the window', onWindow.size === 0, String(onWindow.size));
  Object.assign(size, { w: 0, h: 0 });
  const later = await bubiCard({});
  Object.assign(size, { w: 400, h: 420 });
  observers.at(-1).fn();
  check('a Bubi map drawn while hidden opens on every station once shown',
    inView(later) === 41 && later._map.getZoom() === zoom, JSON.stringify({ inView: inView(later), zoom: later._map.getZoom(), want: zoom }));
  later._map.setZoom(zoom + 2, { animate: false });
  await later._refresh();
  observers.at(-1).fn();
  check('and keeps the user’s zoom after that', later._map.getZoom() === zoom + 2, String(later._map.getZoom()));
  later.remove();

  stations = [{ id: '1', name: 'A', lat: 47.5, lon: 19.05, bikes: 5, docks: 2 }];
  hass.user = { is_admin: true };
  const open = await bubiCard({});
  open._focus('1');
  const stText = () => open.shadowRoot.querySelector('.bubi-st').textContent;
  const firstSt = open.shadowRoot.querySelector('.bubi-st-head');
  await open._refresh();
  check('an open Bubi station is left alone while nothing changes', open.shadowRoot.querySelector('.bubi-st-head') === firstSt);
  open._map.panBy([600, 600], { animate: false });
  const at = open._map.getCenter();
  Object.assign(stations[0], { bikes: 0, docks: 7 });
  await open._refresh();
  check('an open Bubi station follows the refresh', stText().includes('0 bikes') && stText().includes('7 free docks'), stText());
  await settle();
  check('and does not pull the map back to it', open._map.getCenter().equals(at), String(open._map.getCenter()));
  const added = [];
  open._add = (id) => added.push(id);
  open.shadowRoot.querySelector('.bubi-st button[data-add]').click();
  check('the Add button works after a refresh', added.join() === '1', added.join());
  /* A mark for every dock: two bikes, one of them electric, one free, one out
     of use. */
  Object.assign(stations[0], { bikes: 2, ebikes: 1, docks: 1, capacity: 4 });
  await open._refresh();
  const marks = () => [...open.shadowRoot.querySelectorAll('.bubi-rack i')].map((el) => el.className).join();
  const words = () => [...open.shadowRoot.querySelectorAll('.bubi-st-num, .bubi-st-e')].map((el) => el.textContent).join();
  check('the docks of a Bubi station are drawn one by one', marks() === 'r-bike,r-ebike,r-free,r-none'
    && open.shadowRoot.querySelector('.bubi-rack').title === 'capacity: 4', marks());
  check('and one of a kind is not in the plural', words() === '1 e-bike,2 bikes,1 free dock', words());
  Object.assign(stations[0], { bikes: 30, ebikes: 0, docks: 30, capacity: 60 });
  await open._refresh();
  check('a large station is one bar', marks() === 'r-bike,r-free' && words() === '30 bikes,30 free docks', `${marks()} ${words()}`);
  /* Zoomed out it keeps its own pin; a tap on the map closes it. */
  check('the pin of the open station is marked', open.shadowRoot.querySelectorAll('.bubi-open').length === 1);
  open._map.fire('click');
  check('a tap on the map closes the Bubi station',
    open.shadowRoot.querySelector('.bubi-st').hidden && !open.shadowRoot.querySelector('.bubi-open') && open._open === null);
  open._focus('1');
  stations = [];
  await open._refresh();
  check('a station gone from the feed closes too', open.shadowRoot.querySelector('.bubi-st').hidden);
  open.remove();

  /* In a cell of a set height the list, in with the first answer, takes its
     room from the map. */
  stations = Array.from({ length: 41 }, (_x, i) => ({
    id: `s${i}`, name: `S${i}`, lat: 47.45 + (i % 7) * 0.015, lon: 19 + Math.floor(i / 7) * 0.02, bikes: 5, docks: 5,
  }));
  const answer = hass.connection.sendMessagePromise;
  hass.connection.sendMessagePromise = (...args) => { size.h = 150; return answer(...args); };
  const low = await bubiCard({ grid_options: { rows: 6 } });
  hass.connection.sendMessagePromise = answer;
  check('a Bubi map made lower by the list still opens on every station', low._map.getSize().y === 150 && inView(low) === 41,
    JSON.stringify([low._map.getSize().y, inView(low)]));
  low.remove();
  size.h = 120;
  const lowest = await bubiCard({ grid_options: { rows: 4 } });
  const groupsOf = () => [...lowest.shadowRoot.querySelectorAll('.leaflet-marker-icon')].filter((el) => el.querySelector('.bubi-group'));
  const middle = lowest._map.getCenter();
  const opened = [];
  lowest._map.setView(middle, 11, { animate: false });
  for (const title of groupsOf().map((el) => el.title)) {
    lowest._map.setView(middle, 11, { animate: false });
    groupsOf().find((el) => el.title === title).click();
    await settle();
    opened.push(lowest._map.getZoom());
  }
  check('every group of a low Bubi map zooms in', opened.length > 0 && opened.every((z) => z > 11), opened.join());
  lowest.remove();
  size.h = 420;

  /* From the keyboard. */
  stations = Array.from({ length: 41 }, (_x, i) => ({
    id: `s${i}`, name: `S${i}`, lat: 47.45 + (i % 7) * 0.015, lon: 19 + Math.floor(i / 7) * 0.02, bikes: 5, docks: 5,
  }));
  const keyed = await bubiCard({ stations: ['s0', 's1', 's16'], show_others: true });
  const act = () => keyed.shadowRoot.activeElement;
  const pinOf = (name) => [...keyed.shadowRoot.querySelectorAll('.leaflet-marker-icon')].find((el) => el.title === name);
  const press = (el, key) => el.dispatchEvent(new dom.window.KeyboardEvent('keypress', { key, bubbles: true, cancelable: true }));
  const shownNow = () => keyed.shadowRoot.querySelectorAll('.bubi-st:not([hidden])').length;
  const tabStops = () => [...keyed.shadowRoot.querySelectorAll('.leaflet-marker-icon')].filter((el) => el.tabIndex === 0);
  keyed._map.setView([47.48, 19.04], 15, { animate: false });
  const stops = tabStops();
  const view = keyed._map.getBounds();
  check('the Tab key stops at the Bubi pins in view only',
    stops.length > 0 && stops.length < 41 && stops.every((el) => { const st = stations.find((x) => x.name === el.title); return st && view.contains([st.lat, st.lon]); }),
    JSON.stringify(stops.map((el) => el.title)));
  const still = keyed._map.getCenter();
  pinOf('S0').focus();
  await settle();
  check('the focus does not move the Bubi map', keyed._map.getCenter().equals(still) && act() === pinOf('S0'), String(keyed._map.getCenter()));
  pinOf('S16').focus();
  const held = act();
  stations[16].bikes = 1;
  await keyed._refresh();
  check('a refresh keeps the focus on the Bubi pin, with its new count',
    !!held && act() === held && held.isConnected && held.textContent === '1' && held.title === 'S16', held && held.textContent);
  const shownBefore = shownNow();
  press(pinOf('S16'), 'Enter');
  check('Enter opens the station of a Bubi pin', shownBefore === 0 && shownNow() === 1 && keyed._open === 's16', String(shownNow()));
  check('and the focus stays on the pin', act() === pinOf('S16') && !!act());
  const addBtn = () => keyed.shadowRoot.querySelector('.bubi-st button[data-add]');
  if (addBtn()) addBtn().focus();
  stations[16].docks = 9;
  await keyed._refresh();
  check('a refresh keeps the focus on the station’s Add button', !!act() && act() === addBtn());
  if (addBtn()) addBtn().click();
  await settle();
  check('the Add button leaves the station open, the focus on its close button',
    shownNow() === 1 && !addBtn() && !!act() && act().className === 'bubi-st-x', JSON.stringify({ shown: shownNow(), at: act() && act().className }));
  act().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  check('Escape closes the Bubi station and gives the focus back to its pin', shownNow() === 0 && !!act() && act() === pinOf('S16'));
  keyed._map.setZoom(11, { animate: false });
  const group = [...keyed.shadowRoot.querySelectorAll('.leaflet-marker-icon')].find((el) => el.querySelector('.bubi-group'));
  group.focus();
  press(group, ' ');
  await settle();
  check('Space opens a Bubi group, and the focus stays on the map',
    keyed._map.getZoom() > 11 && !group.isConnected && act() === keyed.shadowRoot.querySelector('.bubi-map'), String(keyed._map.getZoom()));
  const row = () => keyed.shadowRoot.querySelectorAll('.bubi-row')[1];
  row().focus();
  await keyed._refresh();
  check('a Bubi list row is a button that keeps the focus over a refresh',
    row().tagName === 'BUTTON' && act() === row() && row().getAttribute('data-id') === 's1', row().tagName);
  row().click();
  check('and opens its station', keyed._open === 's1');
  keyed.remove();
  delete hass.user;

  /* Half a phone's width. */
  size.w = 162;
  const narrow = await bubiCard({ stations: ['s0', 's1'] });
  const texts = [...narrow.shadowRoot.querySelectorAll('.bubi-row-text')];
  check('on a narrow Bubi card the counts go under the station’s name',
    texts.length === 2 && texts.every((el) => el.querySelector('.bubi-row-name') && el.querySelector('.bubi-row-num'))
    && /\.bubi-row-text\{[^}]*flex-wrap:wrap/.test(narrow.shadowRoot.querySelector('style').textContent), String(texts.length));
  check('and the sections view keeps it at half a section', narrow.getGridOptions().min_columns === 6, String(narrow.getGridOptions().min_columns));
  narrow.remove();
  size.w = 400;
  stations = [{ id: '1', name: 'A', lat: 47.5, lon: 19.05, bikes: 5, docks: 2 }];

  const bubiEditor = async (config) => {
    const ed = document.createElement('hungarian-transport-bubi-card-editor');
    /* Home Assistant hands the changed config back to the editor. */
    ed.addEventListener('config-changed', (ev) => ed.setConfig(ev.detail.config));
    ed.setConfig(config);
    ed.hass = hass;
    await settle();
    return ed;
  };
  const sized = document.createElement('hungarian-transport-bubi-card');
  sized.setConfig({ stations: ['1', '2', '3'] });
  check('the Bubi card takes its own height in the sections view', sized.getGridOptions().rows === 'auto', JSON.stringify(sized.getGridOptions()));
  const fits = [{ rows: 5 }, { rows: 'auto' }, undefined].map((grid) => {
    sized.setConfig({ stations: ['1'], ...(grid ? { grid_options: grid } : {}) });
    return sized.matches('[fit-rows]');
  });
  sized.setConfig({ layout_options: { grid_rows: 4 } });
  check('the Bubi card fills a cell of a set row count, and only that',
    fits.join() === 'true,false,false' && sized.matches('[fit-rows]')
    && /:host\(\[fit-rows\]\) \.bubi-map\{height:auto;flex:1 1 420px/.test(sized.shadowRoot.querySelector('style').textContent), fits.join());
  check('and has room for a map in the least rows', sized.getGridOptions().min_rows === 4, String(sized.getGridOptions().min_rows));

  const typed = await bubiEditor({ height: 500, refresh: 90 });
  const type = (key, value) => {
    const form = typed.querySelector('ha-form');
    form.dispatchEvent(new CustomEvent('value-changed', { detail: { value: { ...form.data, [key]: value } } }));
    return form.data[key];
  };
  const steps = [type('height', 50), type('height', undefined), type('height', 6), type('height', 60), type('height', 600), type('refresh', 1)];
  check('Bubi editor: a half-typed or cleared number is not replaced by the default',
    JSON.stringify(steps) === JSON.stringify([50, undefined, 6, 60, 600, 1]), JSON.stringify(steps));
  check('Bubi editor: the default of an empty number is in its label',
    typed.querySelector('ha-form').computeLabel({ name: 'height' }) === 'Map height (px, empty: 420)'
    && typed.querySelector('ha-form').computeLabel({ name: 'refresh' }) === 'Refresh (seconds, empty: 60)');

  for (const [given, want] of [[1, '1'], ['1', '1'], [{ a: 1 }, '']]) {
    const ed = await bubiEditor({ stations: given });
    const form = ed.querySelector('ha-form');
    check(`Bubi editor: stations: ${JSON.stringify(given)} in the YAML still opens the form`,
      !!form && Array.isArray(form.schema) && form.data.stations.join() === want, JSON.stringify(form && form.data));
  }
  {
    /* MOL Bubi's list fails (a timeout) after the next system's has come. */
    const other = 'gbfs_0123456789';
    const fail = [];
    const ed = document.createElement('hungarian-transport-bubi-card-editor');
    ed.setConfig({});
    ed.hass = { ...hass, connection: { sendMessagePromise: (m) => (m.service_data.system
      ? Promise.resolve({ response: { stations: [{ id: '7', name: 'B', lat: 47.5, lon: 19.05 }], systems: [{ id: other, name: 'X' }] } })
      : new Promise((_ok, no) => { fail.push(() => no(new Error('timeout'))); })) } };
    await settle();
    ed.setConfig({ system: other });
    await settle();
    const offered = () => ed.querySelector('ha-form').schema.find((f) => f.name === 'stations').selector.select.options.map((o) => o.label).join();
    const before = offered();
    fail.forEach((no) => no());
    await settle();
    check('Bubi editor: the late failure of the system picked before leaves the new one’s stations',
      fail.length === 1 && before === 'B' && offered() === 'B', JSON.stringify([fail.length, before, offered()]));
  }
  const single = await bubiCard({ stations: 1 });
  check('Bubi card: one station id not in a list is that station', single.shadowRoot.querySelectorAll('.bubi-row').length === 1);
  single.remove();

  /* design: panels. The sum and the nearest station float over the map. */
  stations = [
    { id: '1', name: 'A', lat: 47.5, lon: 19.05, bikes: 3, docks: 4 },
    { id: '2', name: 'B', lat: 47.51, lon: 19.07, bikes: 2, docks: 5 },
  ];
  hass.config = { latitude: 47.5095, longitude: 19.07 };
  const panels = await bubiCard({ design: 'panels', stations: ['1', '2'] });
  const pq = (sel) => panels.shadowRoot.querySelector(sel);
  check('Bubi card, panels: the bikes of the stations and the one nearest home, the rest in the list',
    pq('.bubi-total').textContent === '5' && pq('.bubi-sum').textContent === 'bikes at 2 stations'
      && pq('.bubi-near').textContent === '2B2 bikes, 5 free docks56 m'
      && [...panels.shadowRoot.querySelectorAll('.bubi-row')].map((el) => el.getAttribute('data-id')).join() === '1',
    `${pq('.bubi-sum').textContent} | ${pq('.bubi-near').textContent}`);
  pq('.bubi-near').click();
  check('Bubi card, panels: the nearest station opens in the place of its panel',
    !pq('.bubi-st').hidden && pq('.bubi-st-name').textContent === 'B' && pq('.bubi-st-sub').textContent === '56 m from home' && pq('.bubi-near').hidden && pq('.bubi-top').hidden
      && panels.shadowRoot.querySelectorAll('.bubi-row').length === 1, pq('.bubi-st').textContent);
  pq('.bubi-st-x').click();
  check('and closed, the nearest one and the sum are back', pq('.bubi-st').hidden && !pq('.bubi-near').hidden && !pq('.bubi-top').hidden);
  delete hass.config;
  const homeless = await bubiCard({ design: 'panels' });
  check('Bubi card, panels: no home and no picked station, no panel for one',
    homeless.shadowRoot.querySelector('.bubi-near').hidden
      && homeless.shadowRoot.querySelector('.bubi-sum').textContent === '2 stations, 5 bikes', '');
  const mapless = await bubiCard({ design: 'panels', show_map: false, stations: ['1'] });
  check('Bubi card, panels: without a map it is the plain list',
    !mapless.shadowRoot.querySelector('.bubi-view') && mapless.shadowRoot.querySelectorAll('.bubi-row').length === 1, '');
{
  /* design: ticket. The next departure that runs on top, with its map, the
     rest under it; the table stays what a card without the option shows. */
  const tkNow = Math.floor(Date.now() / 1000);
  const tkRow = (label, min, more) => ({ type: 'BUS', label, headsign: 'Cél ' + label, depTs: tkNow + min * 60 + 5, schedTs: tkNow + min * 60 + 5,
    attime: '08:0' + label, predicted_attime: '08:0' + label, color: '009EE3', textcolor: 'FFFFFF', icon: 'mdi:bus', tripId: 'T' + label, ...more });
  const tk = document.createElement('hungarian-transport-card');
  document.body.appendChild(tk);
  tk.hass = { states: {}, language: 'hu' };
  tk._reloadSafe = () => {};
  const board = [[47.48, 19.05], [47.49, 19.06], [47.50, 19.07], [47.51, 19.08]];
  let loads = 0;
  tk._loadRowMapShape = async () => { loads += 1; return { shape: board, board: board[1], alight: board[2] }; };
  tk._rowTimedStops = async () => [];
  const opened = [];
  tk._openVehicleMap = (r) => { opened.push(r.label); };
  const q = (sel) => tk.shadowRoot.querySelector(sel);
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const cfg = { name: 'A → B', language: 'hu', stopId: 'x', destKey: 'y' };
  const rows = () => [tkRow('1', 2, { canceled: true }), tkRow('2', 5, { travelMin: 10, lat: 47.489, lon: 19.059, hasGps: true }),
    tkRow('3', 9, { platform: '4', type: 'RAIL', vehicle: 'RAIL', wheelchair: true })];
  tk.setConfig(cfg);
  tk._boardAt = Date.now();
  tk._rows = rows();
  tk._paint();
  check('a card without `design` keeps the table and loads no map',
    !!q('table') && !q('.tk-hero') && q('.tk-map').hidden && loads === 0, String(loads));
  tk.setConfig({ ...cfg, design: 'ticket' });
  await settle();
  const list = [...tk.shadowRoot.querySelectorAll('.tk-row .badge')].map((b) => b.textContent);
  check('ticket: the next departure that runs is the large one, a cancelled one stays in the list',
    !q('table') && q('.tk-hero .badge').textContent === '2' && q('.tk-hero .cd').textContent === '5'
      && q('.tk-hero .cdu').textContent === 'perc' && !!q('.tk-hero .tk-arr') && list.join() === '1,3'
      && !!q('.tk-row.canceled .rt-tag') && q('.tk-row .plat').textContent === '4. vg.',
    JSON.stringify({ list, hero: (q('.tk-hero') || {}).textContent }));
  const pins = () => tk.shadowRoot.querySelectorAll('.tk-map .ht-stop-pin').length;
  check('ticket: its map shows the ride, its two stops and the vehicle',
    !q('.tk-map').hidden && loads === 1 && pins() === 2 && tk.shadowRoot.querySelectorAll('.tk-map .ht-veh-dot-live').length === 1,
    JSON.stringify({ hidden: q('.tk-map').hidden, loads, pins: pins() }));
  tk._rows = rows();
  tk._rows[1].lat = 47.4895;
  tk._paint();
  await settle();
  const moved = tk._ticketMap.marker && tk._ticketMap.marker.getLatLng().lat;
  check('ticket: a poll moves the vehicle and loads no route again', loads === 1 && moved === 47.4895, JSON.stringify({ loads, moved }));
  q('.tk-hero').dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: true }));
  tk.shadowRoot.querySelectorAll('.tk-row')[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: true }));
  check('ticket: every departure opens its own map', opened.join() === '2,3', opened.join());
  tk._shownRows[1].depTs = Math.floor(Date.now() / 1000);
  tk._paintCountdowns();
  check('ticket: the countdown moves on in place, "most" without a unit',
    q('.tk-hero .cd').textContent === 'most' && q('.tk-hero .cdu').textContent === '' && q('.tk-hero .cd').classList.contains('word'),
    q('.tk-hero .tk-count').textContent);
  /* The colour learned with a train's name, and the real line after an
     approximate one, reach the map; the route is not asked for on each poll. */
  {
    const tkMap = tk._ticketMap;
    const colours = () => tkMap.layer.getLayers().filter((l) => l.getLatLngs).map((l) => l.options.color);
    tk._rows = rows();
    tk._rows[1].color = 'AACD46';
    const before = loads;
    tk._paint();
    await settle();
    const recoloured = colours();
    tkMap.ride.approx = true;
    tk._paint();
    const soon = loads;
    tkMap.loadedAt -= 6 * 60000;
    tk._loadRowMapShape = async () => { loads += 1; throw new Error('down'); };
    tk._paint();
    await settle();
    const kept = !q('.tk-map').hidden && !!tkMap.ride;
    tkMap.loadedAt -= 6 * 60000;
    tk._loadRowMapShape = async () => { loads += 1; return { shape: board, board: board[1], alight: board[2] }; };
    tk._paint();
    await settle();
    check('ticket: the map takes a new colour without a request, and a better route for an approximate one',
      recoloured.includes('#aacd46') && soon === before && kept && loads === before + 2 && tkMap.ride.approx === false,
      JSON.stringify({ recoloured, before, soon, kept, loads, approx: tkMap.ride && tkMap.ride.approx }));
  }
  tk._rows = rows().map((r) => ({ ...r, canceled: true }));
  tk._paint();
  await settle();
  check('ticket: with no departure that runs, all are in the list, none large and no map',
    !q('.tk-hero') && tk.shadowRoot.querySelectorAll('.tk-row.canceled').length === 3 && q('.tk-map').hidden, q('.body').innerHTML.slice(0, 300));
  tk._loadRowMapShape = async () => ({ shape: [], board: null, alight: null });
  tk._rows = [tkRow('7', 4)];
  tk._paint();
  await settle();
  check('ticket: a ride without a route shows no empty map', q('.tk-map').hidden && !tk._ticketMap.map, String(q('.tk-map').hidden));
  tk._rows = [];
  tk._paint();
  check('ticket: an empty board says so on the ticket', !!q('.tk-top .msg') && q('.tk-map').hidden, q('.body').textContent);
  tk.setConfig({ ...cfg, design: 'kacsa' });
  check('an unknown `design` is the table', !q('ha-card').classList.contains('tk') && !('design' in tk._config), JSON.stringify(tk._config));
  tk.remove();
  check('a new card starts as a ticket', customElements.get('hungarian-transport-card').getStubConfig().design === 'ticket', '');
}
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed.setConfig({ language: 'hu' });
  const emits = [];
  ed.addEventListener('config-changed', (ev) => emits.push(ev.detail.config));
  const sel = ed.querySelector('#design');
  const was = sel.querySelector(':checked').value;
  sel.querySelector('[value=ticket]').click();
  sel.querySelector('[value=table]').click();
  ed.remove();
  check('the editor offers the two layouts; the table drops the key',
    was === 'table' && emits.length === 2 && emits[0].design === 'ticket' && !('design' in emits[1]), JSON.stringify({ was, emits }));
}
{
  /* The planner as a ticket: the open itinerary folds its timeline unless a
     ride has something to say, and no second map shows under its own. */
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc._reloadSafe = () => {};
  pc._ensureDests = () => {};
  pc._mountPlannerInlineMap = () => {};
  const t0 = Date.now() + 600000;
  const ride = { label: 'Gyors 842', color: 'fefefe', text: 'c82227', from: 'A', to: 'B', headsign: 'C', startMs: t0, endMs: t0 + 3600000, minutes: 60 };
  const trip = { startMs: t0, endMs: t0 + 3600000, durationMin: 60, transfers: 0, legs: [ride] };
  const late = { ...trip, durationMin: 145, legs: [{ ...ride, canceled: true }] };
  const real = pc._plan;
  const fake = { timed: true, list: [trip, late], openIndex: 0, shown: trip, loading: false, failed: false, stale: false, when: { mode: 'depart', at: t0 } };
  pc._plan = new Proxy(real, { get: (o, k) => (k in fake ? fake[k] : (typeof o[k] === 'function' ? o[k].bind(o) : o[k])) });
  pc.setConfig({ language: 'hu', design: 'ticket', stopId: 'x', destKey: 'y', stopName: 'A', destName: 'B' });
  pc._paint();
  const pq = (sel) => pc.shadowRoot.querySelector(sel);
  const brief = () => pq('.itin-body').classList.contains('brief');
  const first = { brief: brief(), dur: pq('.itin-dur').textContent, bar: pq('.leg-bar i').getAttribute('style'), map: pc._ticketMapRow() };
  pq('#plegs').click();
  pc._paintJourney();
  const opened = { brief: brief(), aria: pq('#plegs').getAttribute('aria-expanded') };
  /* Folded by hand: that holds for this itinerary until it has news. */
  pq('#plegs').click();
  pc._paintJourney();
  const folded = brief();
  ride.canceled = true;
  pc._paintJourney();
  const news = !brief();
  delete ride.canceled;
  pc._paintJourney();
  check('planner ticket: a fold by hand does not hide a cancellation that came later', folded && news && brief(), JSON.stringify({ folded, news }));
  fake.openIndex = 1;
  fake.shown = late;
  pc._paintJourney();
  const marked = { brief: brief(), dur: pc.shadowRoot.querySelectorAll('.itin-dur')[1].textContent };
  pc.remove();
  check('planner ticket: the timeline folds, opens on request, and stays open for a cancelled ride',
    first.brief && !opened.brief && opened.aria === 'true' && !marked.brief, JSON.stringify({ first, opened, marked }));
  check('planner ticket: the length as a number, the leg in a colour that shows, one map',
    first.dur === '60 perc' && marked.dur === '2:25 óra' && /#c82227/.test(first.bar) && first.map === null, JSON.stringify({ first, marked }));
}
  document.querySelectorAll('hungarian-transport-bubi-card').forEach((el) => el.remove());
  restoreBubi();
}

/* Editor: typing the title must not restart a destination load in flight. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  const keepReach = Lib.reachableDests;
  let loads = 0;
  let release = null;
  Lib.reachableDests = () => { loads += 1; return new Promise((r) => { release = r; }); };
  ed.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'G' });
  ed.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'Gy' });
  ed.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'Győ' });
  check('intermediate setConfigs do not restart the destination load',
    loads === 1 && ed._destsLoading && ed._loadingStop === 'volan_1', JSON.stringify({ loads, loading: ed._destsLoading }));
  release({ dests: [{ key: 'pápa', name: 'Pápa' }], destRoutes: { 'pápa': ['volan_9'] } });
  await new Promise((r) => setTimeout(r, 0));
  ed.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'Győr' });
  check('once loaded the stop is remembered and not loaded again',
    loads === 1 && ed._loadedStop === 'volan_1' && !ed._destsLoading && ed._dests.length === 1,
    JSON.stringify({ loads, loaded: ed._loadedStop }));
  ed.setConfig({ volan: true, stopId: 'volan_2', stopName: 'Pápa', name: 'Győr' });
  check('a new stop loads its destinations', loads === 2 && ed._loadingStop === 'volan_2', String(loads));
  release({ dests: [], destRoutes: {} });
  await new Promise((r) => setTimeout(r, 0));
  Lib.reachableDests = keepReach;
  ed.remove();
}

/* Stop history: per HA user in localStorage, null from HA is an answer, writes queue. */
{
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  const key = Lib.STOP_HISTORY_KEY;
  store.set(key, JSON.stringify([{ id: 'SHARED', name: 'Shared' }]));
  store.set(`${key}:u1`, JSON.stringify([{ id: 'MINE', name: 'Mine' }]));
  Lib._stopHistory = null;
  const failing = { connection: { a: 1 }, user: { id: 'u1' }, callWS: async () => { throw new Error('offline'); } };
  const fallback = await Lib.loadStopHistory(failing);
  check('a failed get_user_data falls back to this user\'s own browser copy',
    fallback.length === 1 && fallback[0].id === 'MINE', JSON.stringify(fallback));
  Lib._stopHistory = null;
  const empty = { connection: { b: 1 }, user: { id: 'u1' }, callWS: async () => ({ value: null }) };
  const none = await Lib.loadStopHistory(empty);
  check('a null answer from Home Assistant shows this user’s own browser picks, never the shared old key',
    none.length === 1 && none[0].id === 'MINE', JSON.stringify(none));
  Lib._stopHistory = null;
  const writes = [];
  const u2 = {
    connection: { c: 1 },
    user: { id: 'u2' },
    callWS: async (msg) => {
      if (msg.type === 'frontend/set_user_data') { writes.push(msg.value); return null; }
      return { value: [] };
    },
  };
  const both = await Promise.all([
    Lib.recordStop(u2, { id: 'P', name: 'Pápa' }),
    Lib.recordStop(u2, { id: 'Q', name: 'Győr' }),
  ]);
  const final = await Lib.loadStopHistory(u2);
  check('two picks in one tick both reach the history',
    final.some((e) => e.id === 'P') && final.some((e) => e.id === 'Q')
    && both[1].length === 2 && writes.length === 2 && writes[1].length === 2,
    JSON.stringify({ final: final.map((e) => e.id), writes: writes.map((w) => w.map((e) => e.id)) }));
  check('the browser copy is keyed by the HA user, and the old shared copy goes',
    store.has(`${key}:u2`) && JSON.parse(store.get(`${key}:u2`)).length === 2
    && !store.has(key),
    JSON.stringify(Array.from(store.keys())));
  Lib._stopHistory = null;
  delete globalThis.localStorage;
}

/* Destination search: a destination whose name is inside the query must not match. */
{
  const dests = [{ key: 'eger', name: 'Eger' }, { key: 'egerszalok', name: 'Egerszalók' }];
  const forEger = Lib.destHitsForQuery(dests, 'Eger', []).map((h) => h.name);
  const forSzalok = Lib.destHitsForQuery(dests, 'Egerszalók', []).map((h) => h.name);
  const words = Lib.destHitsForQuery([{ key: 'kelenfold', name: 'Kelenföld' }], 'kelenföld vasútállomás', []).map((h) => h.name);
  check('destHitsForQuery: "Egerszalók" does not pull Eger, "Eger" still offers both',
    forEger.length === 2 && forSzalok.length === 1 && forSzalok[0] === 'Egerszalók' && words.length === 1,
    JSON.stringify({ forEger, forSzalok, words }));
}

/* Planner: invalidation stops a running destination search, detach clears timers, focus in the shadow root. */
{
  const pl = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pl);
  pl.hass = { states: {}, language: 'hu' };
  pl._reloadSafe = () => {};
  pl.setConfig({ language: 'hu' });
  const seq0 = pl._destSearch.token();
  pl._invalidatePlan();
  check('_invalidatePlan makes a running destination search stale', pl._destSearch.stale(seq0));
  check('the planner ticks its countdowns', pl._tick !== null);
  const q = pl._planEl('pq');
  if (q) q.focus();
  pl._syncPickerLabels();
  check('planner reads focus from its shadow root, not from document',
    !/document\.activeElement/.test(src.replace(/\/\*[\s\S]*?\*\//g, ''))
    && !!q && pl.shadowRoot.activeElement === q,
    String(!!q));
  pl._searchTimer = setTimeout(() => {}, 1e6);
  pl._destTimer = setTimeout(() => {}, 1e6);
  pl.remove();
  check('planner detach clears the search debounce timers', pl._searchTimer === null && pl._destTimer === null);
}

/* The planner's city fallback draws its rides along their own shapes. */
{
  const IX = indexes();
  const st = (i, id, name, lat, lon) => ({ i, op: 0, id, name, fold: Lib.fold(name), key: Lib.norm(name), lat, lon });
  const geoIdx = {
    url: 'http://localhost:8123/hungarian-transport/city-index.json.gz',
    sh: { dir: 'city-shapes-geo', n: 1 },
    c: [['1111111', '20000101', '20991231']],
    ops: [{ i: 0, id: 'miskolc', name: 'Miskolc — MVK' }],
    byNum: new Map(),
    byKey: new Map(),
    stops: [
      st(0, 'miskolc:zoo', 'Miskolci Állatkert', 48.1000, 20.7000),
      st(1, 'miskolc:fm1', 'Felső-Majláth', 48.1100, 20.7100),
      st(2, 'miskolc:fm2', 'Felső-Majláth', 48.1101, 20.7102),
      st(3, 'miskolc:tiszai', 'Tiszai pályaudvar', 48.1200, 20.8000),
    ],
    t: [
      [0, 'ZOO', [0, 1], [940, 947], 3, 0],
      [0, '1', [2, 3], [100, 122], 0, 0],
    ],
  };
  const keep = { nextCityRide: Lib.nextCityRide, gtfsShape: Lib.gtfsShape };
  const now = Math.floor(Date.now() / 1000);
  IX.city = async () => geoIdx;
  Lib.nextCityRide = (idx, fromI, toI, routes) => {
    const t = idx.t.find((x) => [].concat(routes).includes(x[1]));
    return { dep: now + 60, arr: now + 300, trip: t, o: t[2].indexOf(fromI), d: t[2].indexOf(toI) };
  };
  /* One shapes.txt route for both lines: bends between their stops. */
  const bend = [[48.1000, 20.7000], [48.1050, 20.7080], [48.1100, 20.7100], [48.1101, 20.7102], [48.1180, 20.7600], [48.1200, 20.8000]];
  Lib.gtfsShape = async () => bend;
  const journey = await Lib.cityRailJourney(IX, 'k', { states: {} },
    { id: 'miskolc:zoo', name: 'Miskolci Állatkert' },
    { id: 'miskolc:tiszai', name: 'Tiszai pályaudvar' });
  const rides = (journey && journey.legs || []).filter((l) => !l.walk);
  check('city fallback rides carry their trip geometry and stop coordinates',
    rides.length === 2 && rides.every((l) => l.gtfs && l.fromLat != null && l.toLat != null)
    && rides[0].fromLat === 48.1 && rides[1].toLon === 20.8,
    JSON.stringify(rides.map((l) => ({ label: l.label, gtfs: !!l.gtfs, from: [l.fromLat, l.fromLon], to: [l.toLat, l.toLon] }))));
  await Lib.fillJourneyShapes(journey);
  const segs = Lib.journeyMapSegments(journey, {}, {});
  const zoo = segs.find((sg) => sg.label === 'ZOO');
  const one = segs.find((sg) => sg.label === '1');
  check('the map draws each city ride along its shape, not a straight line',
    !!zoo && zoo.shape.length >= 3 && zoo.shape.some((pt) => pt[0] === 48.105)
    && !!one && one.shape.length >= 3 && one.shape.some((pt) => pt[1] === 20.76),
    JSON.stringify(segs.map((sg) => ({ label: sg.label, walk: sg.walk, n: sg.shape.length }))));
  const drawn = Lib.gtfsShape;
  Lib.gtfsShape = async () => { throw new Error('offline'); };
  const cut = await Lib.cityRailJourney(IX, 'k', { states: {} },
    { id: 'miskolc:zoo', name: 'Miskolci Állatkert' },
    { id: 'miskolc:tiszai', name: 'Tiszai pályaudvar' });
  const zooPoints = () => Lib.journeyMapSegments(cut, {}, {}).find((sg) => sg.label === 'ZOO').shape;
  await Lib.fillJourneyShapes(cut);
  const offline = zooPoints();
  Lib.gtfsShape = drawn;
  await Lib.fillJourneyShapes(cut);
  check('a city ride whose shape did not download follows its stops, and its shape once it did',
    offline.length === 2 && offline[1][0] === 48.11 && zooPoints().some((pt) => pt[0] === 48.105),
    JSON.stringify([offline, zooPoints()]));
  Lib.gtfsShape = async () => [];
  const bare = await Lib.cityRailJourney(IX, 'k', { states: {} },
    { id: 'miskolc:zoo', name: 'Miskolci Állatkert' },
    { id: 'miskolc:tiszai', name: 'Tiszai pályaudvar' });
  await Lib.fillJourneyShapes(bare);
  const bareRide = bare.legs.find((l) => l.label === 'ZOO');
  check('without a shape a city ride follows its own stops',
    !!bareRide && Array.isArray(bareRide.shape) && bareRide.shape.length === 2 && bareRide.shape[1][0] === 48.11,
    JSON.stringify(bareRide && bareRide.shape));
  Object.assign(Lib, keep);
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 9, 20, 22, 20);
  const rideIdx = { c: [['1111111', '20200101', '20301231']], t: [[0, 'R1', [0, 1], [1470, 1480]]] };
  const ride = Lib.nextCityRide(rideIdx, 0, 1, 'R1', Math.floor(Date.now() / 1000));
  Date.now = realNow;
  check('nextCityRide names the trip and its stop positions',
    !!ride && ride.trip === rideIdx.t[0] && ride.o === 0 && ride.d === 1, JSON.stringify(ride && { o: ride.o, d: ride.d }));
}

/* ---- Third card review batch ---- */

const tick = () => new Promise((r) => setTimeout(r, 0));
const deferred = () => {
  let resolve;
  const p = new Promise((r) => { resolve = r; });
  return { p, resolve };
};

/* Home Assistant's real order: setConfig first, hass after. With `language:
   auto` the first paint is in the browser's language (jsdom: en-US). */
{
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'auto' });
  const before = pc._planEl('plab1').textContent;
  pc.hass = { states: {}, language: 'hu', services: {} };
  const seg = [...pc._planEl('pwhen').querySelectorAll('button')].map((b) => b.textContent);
  const got = {
    before,
    lab1: pc._planEl('plab1').textContent,
    lab2: pc._planEl('plab2').textContent,
    seg,
    head: pc.shadowRoot.querySelector('.head').textContent,
    hint: pc._planEl('pdhits').textContent,
    reset: pc._planEl('preset').textContent,
  };
  check('a planner set up before hass draws its pickers again in the hass language',
    got.before === 'From' && got.lab1 === 'Honnan' && got.lab2 === 'Hová'
    && got.seg[0] === 'Most' && got.seg[1] === 'Indulás' && got.head === 'Tervező'
    && got.hint === 'Válaszd ki, honnan hová mész.' && got.reset === 'Törlés',
    JSON.stringify(got));
  pc.remove();

  const hop = document.createElement('hungarian-transport-card');
  hop._reloadSafe = () => {};
  document.body.appendChild(hop);
  hop.setConfig({ language: 'auto' });
  const hopBefore = hop.shadowRoot.querySelector('.head').textContent;
  hop.hass = { states: {}, language: 'hu' };
  const hopAfter = hop.shadowRoot.querySelector('.head').textContent;
  check('the hop card title without stops is the product name in every language',
    hopBefore === 'Hungarian transport' && hopAfter === 'Hungarian transport',
    JSON.stringify({ hopBefore, hopAfter }));
  hop.remove();
}

/* Editor picks set or clear the stop's id, coordinates and kind. */
{
  const ped = document.createElement('hungarian-transit-stop-card-plan-editor');
  document.body.appendChild(ped);
  ped.hass = { states: {}, language: 'hu' };
  ped._probeKey = () => {};
  ped._loadDests = async () => {};
  let last = null;
  ped.addEventListener('config-changed', (ev) => { last = ev.detail.config; });
  ped.setConfig({
    language: 'hu', stopId: 'BKK_OLD', stopName: 'Régi', stopLat: 1, stopLon: 2, stopKind: 'place',
    destKey: 'x', destName: 'X', destStopId: 'BKK_OLDD', destLat: 3, destLon: 4, destKind: 'address',
  });
  ped._pickStop({ id: 'BKK_F1', name: 'Fő tér', lat: 47.5, lon: 19.1 }, 'origin');
  check('an origin picked in the editor replaces the old stop’s coordinates and kind, and clears the destination',
    !!last && last.stopId === 'BKK_F1' && last.stopLat === 47.5 && last.stopLon === 19.1
    && !('stopKind' in last) && last.destKey === '' && last.destName === ''
    && !('destStopId' in last) && !('destLat' in last) && !('destLon' in last) && !('destKind' in last),
    JSON.stringify(last));
  ped.setConfig(last);
  ped._destRoutes = { blaha: ['BKK_9'] };
  ped._pickStop({ id: 'BKK_F2', key: 'blaha', name: 'Blaha Lujza tér' }, 'dest');
  check('a destination picked in the editor carries its stop id, and the planner editor bakes in no name',
    last.destStopId === 'BKK_F2' && last.destKey === 'blaha' && JSON.stringify(last.routeIds) === '["BKK_9"]'
    && !('destLat' in last) && !last.name,
    JSON.stringify(last));
  ped.remove();

  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.setConfig(last);
  pc._swapPlan();
  check('a planner set up in the editor can swap its stops',
    pc._config.stopId === 'BKK_F2' && pc._config.stopName === 'Blaha Lujza tér'
    && pc._config.destStopId === 'BKK_F1' && pc._config.destName === 'Fő tér' && pc._config.destLat === 47.5,
    JSON.stringify(pc._config));
  pc.remove();

  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  let hopLast = null;
  ed.addEventListener('config-changed', (ev) => { hopLast = ev.detail.config; });
  ed.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr' });
  ed._pickStop({ id: 'volan_2', key: 'pápa', name: 'Pápa', lat: 47.33, lon: 17.47, kind: 'stop' }, 'dest');
  check('the hop editor still names its card after the pair, with the destination’s coordinates and kind',
    hopLast.name === 'Győr → Pápa' && hopLast.destStopId === 'volan_2'
    && hopLast.destLat === 47.33 && hopLast.destLon === 17.47 && hopLast.destKind === 'stop',
    JSON.stringify(hopLast));
  ed.setConfig(hopLast);
  ed._el('helyi').checked = true;
  ed._onModeToggle('helyi');
  check('a mode change clears both stops with their coordinates',
    hopLast.helyi === true && hopLast.stopId === '' && !('destStopId' in hopLast)
    && !('destLat' in hopLast) && !('destKind' in hopLast) && !('stopLat' in hopLast),
    JSON.stringify(hopLast));
  ed.remove();
}

/* An empty city board: Transitous once, then a ten-minute pause. */
{
  const keep = {
    cityDepartures: Lib.cityDepartures,
    transitousFetch: Lib.transitousFetch,
    fillTransitousIfEmpty: Lib.fillTransitousIfEmpty,
  };
  Lib._geocodeCache.clear();
  Lib._transitousEmptyAt.clear();
  const asked = { geocode: 0, plan: 0 };
  Lib.cityDepartures = async () => [];
  Lib.transitousFetch = async (path, params) => {
    if (/geocode/.test(path)) {
      asked.geocode += 1;
      return [{ id: 'hu-szeged_' + params.text, name: params.text, lat: 46.25, lon: 20.15, areas: [{ name: 'Szeged' }] }];
    }
    if (/plan/.test(path)) asked.plan += 1;
    return { itineraries: [] };
  };
  const c = document.createElement('hungarian-transport-card');
  c._reloadSafe = () => {};
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  c.setConfig({ helyi: true, city: 'szeged', stopId: 'szeged:1', stopName: 'Mars tér', destKey: 'dugonics ter', destName: 'Dugonics tér' });
  await c._reload();
  const first = Object.assign({}, asked);
  await c._reload();
  const second = Object.assign({}, asked);
  check('an empty city board asks Transitous once per pair: two geocodes and one plan, then nothing',
    first.geocode === 2 && first.plan === 1 && second.geocode === 2 && second.plan === 1,
    JSON.stringify({ first, second }));
  c.remove();

  let fills = 0;
  Lib.fillTransitousIfEmpty = async (rows) => { fills += 1; return rows; };
  const v = document.createElement('hungarian-transport-card');
  v._reloadSafe = () => {};
  v.setConfig({ helyi: true, city: 'szeged', stopId: 'szeged:1', stopName: 'Mars tér', destKey: 'x', destName: 'X' });
  await v._reload();
  const helyiFills = fills;
  v.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa' });
  const keepVolan = Lib.volanDepartures;
  Lib.volanDepartures = async () => [];
  await v._reload();
  Lib.volanDepartures = keepVolan;
  check('the hop card fills a city board from Transitous once, and a Volán board as well',
    helyiFills === 1 && fills === 2, JSON.stringify({ helyiFills, fills }));
  if (v._tick) { clearInterval(v._tick); v._tick = null; }
  Lib.fillTransitousIfEmpty = keep.fillTransitousIfEmpty;

  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  Lib._transitousEmptyAt.clear();
  const keepDeps = Lib.transitousDepartures;
  let plans = 0;
  let answer = [];
  Lib.transitousDepartures = async () => { plans += 1; return answer; };
  const o = { id: 'A', name: 'A' };
  const d = { key: 'b', name: 'B' };
  const opts = { mode: 'all', minutesAfter: 60 };
  await Lib.fillTransitousIfEmpty([], o, d, opts);
  await Lib.fillTransitousIfEmpty([], o, d, opts);
  const paused = plans;
  await Lib.fillTransitousIfEmpty([], o, { key: 'c', name: 'C' }, opts);
  const otherPair = plans;
  Date.now = () => t0 + 11 * 60 * 1000;
  answer = [{ label: '7', dep: Math.floor(t0 / 1000) + 900 }];
  const after = await Lib.fillTransitousIfEmpty([], o, d, opts);
  await Lib.fillTransitousIfEmpty([], o, d, opts);
  /* A fill with rows is kept two minutes, then asked again. */
  Date.now = () => t0 + 13 * 60 * 1000 + 1000;
  await Lib.fillTransitousIfEmpty([], o, d, opts);
  Date.now = realNow;
  check('an empty fill pauses that pair for ten minutes; another pair, and a fill with rows, ask again',
    paused === 1 && otherPair === 2 && after.length === 1 && plans === 4,
    JSON.stringify({ paused, otherPair, plans, after: after.length }));
  /* A fill that failed is no empty answer: null, and asked again after a
     short pause, not the ten minutes. */
  Lib._transitousEmptyAt.clear();
  Lib._transitousFailed.clear();
  Lib._transitousFilled.clear();
  plans = 0;
  answer = null;
  Date.now = () => t0;
  const failedFill = await Lib.fillTransitousIfEmpty([], o, d, opts);
  answer = [{ label: '7', dep: Math.floor(t0 / 1000) + 900 }];
  const paused2 = await Lib.fillTransitousIfEmpty([], o, d, opts);
  const plansPaused = plans;
  Date.now = () => t0 + 91 * 1000;
  const retried = await Lib.fillTransitousIfEmpty([], o, d, opts);
  Date.now = realNow;
  Lib._transitousFailed.clear();
  check('a failed Transitous fill returns null and pauses the pair a minute and a half, not ten minutes',
    failedFill === null && paused2 === null && plansPaused === 1 && plans === 2 && retried.length === 1,
    JSON.stringify({ failedFill, paused2, plansPaused, plans, retried: retried && retried.length }));
  Lib.transitousDepartures = keepDeps;
  const keepFetch = Lib.transitousFetch;
  const keepPlace = Lib.transitousPlace;
  Lib.transitousPlace = async () => '47.5,19.0';
  Lib.transitousFetch = async () => { throw new TypeError('network'); };
  const downDeps = await Lib.transitousDepartures(o, d, opts);
  Lib.transitousPlace = async () => { throw new TypeError('network'); };
  const downPlace = await Lib.transitousDepartures(o, d, opts);
  Lib.transitousPlace = async () => '';
  const unknown = await Lib.transitousDepartures(o, d, opts);
  Lib.transitousFetch = keepFetch;
  Lib.transitousPlace = keepPlace;
  check('transitousDepartures: null when Transitous failed, [] for a stop it does not know',
    downDeps === null && downPlace === null && Array.isArray(unknown) && !unknown.length,
    JSON.stringify({ downDeps, downPlace, unknown }));

  Lib._geocodeCache.clear();
  let geo = 0;
  let fail = true;
  Lib.transitousFetch = async () => {
    geo += 1;
    if (fail) throw new Error('Transitous timeout');
    return [{ id: 'hu-x', name: 'Y', lat: 47.1, lon: 19.1 }];
  };
  /* A failed geocode rejects (an outage), it is not "no such stop"; it is
     asked again after a minute and a half, not on the next poll. */
  Lib._geocodeFailedAt.clear();
  const geoT0 = realNow();
  Date.now = () => geoT0;
  const p1 = await Lib.transitousPlace({ name: 'Ismeretlen megálló' }).catch(() => 'rejected');
  fail = false;
  const p1again = await Lib.transitousPlace({ name: 'Ismeretlen megálló' }).catch(() => 'rejected');
  Date.now = () => geoT0 + 91 * 1000;
  const p2 = await Lib.transitousPlace({ name: 'Ismeretlen megálló' });
  const p3 = await Lib.transitousPlace({ name: 'Ismeretlen megálló' });
  Date.now = realNow;
  check('a geocode answer stays for the page, a failed one is asked again after a minute and a half',
    p1 === 'rejected' && p1again === 'rejected' && p2 === '47.1,19.1' && p3 === p2 && geo === 2,
    JSON.stringify({ p1, p1again, p2, p3, geo }));
  Lib._geocodeCache.clear();
  Lib._geocodeFailedAt.clear();
  Lib._transitousEmptyAt.clear();
  Object.assign(Lib, { cityDepartures: keep.cityDepartures, transitousFetch: keep.transitousFetch });
}

/* sliceShapeBetween keeps the ride's direction. */
{
  const same = (p, q) => !!p && !!q && p[0] === q[0] && p[1] === q[1];
  const loop = [];
  for (let i = 0; i < 36; i++) {
    const a = (i * 10 * Math.PI) / 180;
    loop.push([46.25 + 0.01 * Math.sin(a), 20.15 + 0.014 * Math.cos(a)]);
  }
  loop.push(loop[0].slice());
  const round = Lib.sliceShapeBetween(loop, loop[30], loop[5]);
  check('on a closed loop the ride runs on over the shape’s end, the short way round',
    round.length === 12 && same(round[0], loop[30]) && same(round[round.length - 1], loop[5])
    && !round.some((pt) => same(pt, loop[20])),
    JSON.stringify({ n: round.length }));
  const line = [[47.0, 19.0], [47.0, 19.01], [47.0, 19.02], [47.0, 19.03]];
  const back = Lib.sliceShapeBetween(line, line[3], line[1]);
  check('a shape that runs the other way is cut from the boarding stop to the destination',
    back.length === 3 && same(back[0], line[3]) && same(back[2], line[1]), JSON.stringify(back));
  const lasso = [
    [47.0, 19.0], [47.0, 19.01], [47.0, 19.02], [47.01, 19.03],
    [47.02, 19.02], [47.0003, 19.0101], [47.0003, 19.0049],
  ];
  const later = Lib.sliceShapeBetween(lasso, lasso[4], lasso[1]);
  const end = later[later.length - 1];
  check('a line that passes the destination twice takes the pass after the boarding stop',
    later.length === 3 && same(later[0], lasso[4]) && same(later[1], lasso[5])
    && end[0] === 47.0003 && Math.abs(end[1] - 19.01) < 1e-9
    && !later.some((pt) => [0, 1, 2, 3].some((i) => same(pt, lasso[i]))),
    JSON.stringify(later));
  const keepShape = Lib.gtfsShape;
  /* Out through a housing estate and back past the boarding stop, then on:
     the leg's own stops in between say which pass the rider boards at. */
  const estate = [[47.0, 19.0], [47.005, 19.0], [47.01, 19.001], [47.005, 19.0002], [47.0, 19.0002], [47.0, 19.01], [47.0, 19.02]];
  const drawn = async (shape, stops, from, to) => {
    Lib.gtfsShape = async () => shape;
    const j = { legs: [{ walk: false, label: '5T', gtfs: { shape: { dir: 'x', id: 1 }, stops, from, to } }] };
    await Lib.fillJourneyShapes(j);
    return j.legs[0].shape;
  };
  const [stand, top, high, past, station, offLine] = [[47.0, 19.0001], [47.01, 19.001], [47.005, 19.0], [47.005, 19.0002], [47.0, 19.02], [47.05, 19.01]];
  const inEstate = (shape) => shape.some((pt) => same(pt, estate[2]));
  const detour = await drawn(estate, [stand, high, top, null, past, offLine, station], 0, 6);
  const afterIt = await drawn(estate, [stand, top, stand, [47.0, 19.01], station], 2, 4);
  const wrongOrder = await drawn(estate, [stand, top, [47.0, 19.01], high, station], 0, 4);
  const overSeam = await drawn(loop, [loop[30], loop[33], loop[1], loop[5]], 0, 3);
  const otherWay = await drawn(line, [line[3], line[2], line[1]], 0, 2);
  check('a city ride through a detour is drawn past its stops there, one boarded after it is not',
    inEstate(detour) && detour.length === estate.length && !inEstate(afterIt) && inEstate(wrongOrder)
    && overSeam.length === 12 && otherWay.length === 3 && same(otherWay[0], line[3]),
    JSON.stringify({ detour, afterIt, wrongOrder: wrongOrder.length, overSeam: overSeam.length, otherWay }));
  /* Out along a road and back: on the way back the shape has two of the
     timetable's stops the other way round (Szeged 78A). The ride is not
     drawn out to the far end and back for the one in between; a stop that
     is itself at the far end still is on the way. */
  const outBack = [[47.0, 19.0], [47.0, 19.08], [47.0002, 19.08], [47.0002, 19.0]];
  const swapped = await drawn(outBack, [[47.0001, 19.03], [47.0001, 19.034], [47.0001, 19.025]], 0, 2);
  const farEnd = await drawn(outBack, [[47.0001, 19.03], [47.0001, 19.079], [47.0001, 19.025]], 0, 2);
  const east = (shape) => Math.max(...shape.map((pt) => pt[1]));
  check('a stop in between that the shape has in another order draws no way round',
    east(swapped) < 19.0301 && swapped.length === 2 && east(farEnd) === 19.08,
    JSON.stringify({ swapped, farEnd }));
  Lib.gtfsShape = async () => loop;
  const journey = { legs: [{ walk: false, label: '78', gtfs: { shape: { dir: 'x', id: 1 }, stops: [loop[30], loop[5]], from: 0, to: 1 } }] };
  await Lib.fillJourneyShapes(journey);
  Lib.gtfsShape = keepShape;
  const leg = journey.legs[0];
  check('a city ride on a loop line is drawn the short way round',
    Array.isArray(leg.shape) && leg.shape.length === 12 && leg.shape[0][0] === loop[30][0],
    JSON.stringify(leg.shape && leg.shape.length));
}

/* A re-applied config after in-card picks restores its stops and reloads; HA layout keys do not reload. */
{
  const cfg = { language: 'hu', stopId: 'BKK_A', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_B' };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  let reloads = 0;
  pc._reloadSafe = () => { reloads += 1; };
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.setConfig(cfg);
  pc._pickDest({ key: 'c', name: 'C', id: 'BKK_C' });
  const afterPick = reloads;
  pc._rows = [{ label: 'C-row', headsign: 'C', depTs: Math.floor(Date.now() / 1000) + 600 }];
  pc.setConfig(Object.assign({}, cfg, { name: 'Új cím' }));
  check('re-applying the configured stops after an in-card pick brings them back and reloads',
    afterPick === 2 && reloads === 3 && pc._config.destName === 'B' && pc._config.destStopId === 'BKK_B',
    JSON.stringify({ afterPick, reloads, dest: pc._config.destName }));
  const beforeLayout = reloads;
  pc.setConfig(Object.assign({}, cfg, {
    name: 'Új cím', grid_options: { columns: 6 }, visibility: [{ condition: 'screen' }],
    view_layout: { position: 'main' }, layout_options: { grid_rows: 4 }, card_mod: { style: 'x' },
  }));
  check('Home Assistant layout keys alone do not reload', reloads === beforeLayout, String(reloads));
  pc.remove();
  /* A row count from the Layout tab is a cell of that height: the card fills
     it and scrolls. No count (or "auto") keeps the natural height. */
  for (const tag of ['hungarian-transport-card', 'hungarian-transit-stop-card-plan']) {
    const c = document.createElement(tag);
    const fits = (layout) => { c.setConfig(Object.assign({ language: 'hu' }, layout)); return c.matches('[fit-rows]'); };
    const seen = [{ grid_options: { rows: 3 } }, {}, { layout_options: { grid_rows: 4 } },
      { grid_options: { rows: 'auto' } }, { grid_options: { columns: 6 }, layout_options: { grid_rows: 4 } }].map(fits);
    const css = c.shadowRoot.querySelector('style').textContent;
    check(`${tag}: a fixed row count fills its cell and scrolls inside`,
      seen.join() === 'true,false,true,false,false'
        && /:host\(\[fit-rows\]\) \{ position: relative; height: 100%; \}/.test(css)
        && /:host\(\[fit-rows\]\) ha-card \{ height: 100%;[^}]*overflow: hidden auto; \}/.test(css), seen.join());
  }
}

/* Picks, clears and resets cancel the searches still typed or in flight. */
{
  const keepSearch = Lib.searchStops;
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  ed.setConfig({ language: 'hu', volan: true });
  let pending = deferred();
  Lib.searchStops = () => pending.p;
  const running = ed._search('Győr', 'origin');
  ed._searchTimer = setTimeout(() => {}, 1e6);
  ed._destTimer = setTimeout(() => {}, 1e6);
  ed._pickStop({ id: 'volan_1', name: 'Győr' }, 'origin');
  pending.resolve([{ id: 'volan_9', name: 'Győrszentiván' }]);
  await running;
  check('an editor pick drops the origin search in flight and the typed timers',
    ed._el('hits').innerHTML === '' && ed._searchTimer === null && ed._destTimer === null,
    ed._el('hits').innerHTML.slice(0, 80));
  pending = deferred();
  const again = ed._search('Pá', 'origin');
  await tick();
  ed._search('', 'origin');
  pending.resolve([{ id: 'volan_8', name: 'Pápa' }]);
  await again;
  check('clearing the editor’s origin field cancels its search and says what to type',
    !ed._el('hits').innerHTML.includes('Pápa') && ed._el('hits').innerHTML.includes('két betűt'),
    ed._el('hits').innerHTML.slice(0, 80));
  Lib.searchStops = keepSearch;
  ed.remove();
}
{
  /* A local card lists its city's every stop on focus, before any typing. */
  const keepSearch = Lib.searchStops;
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  ed.setConfig({ language: 'hu', helyi: true, city: 'szeged' });
  const asked = [];
  Lib.searchStops = async (ix, key, q, mode, city) => {
    asked.push([q, mode, city]);
    return [{ id: 'c1', name: 'Anna-kút' }, { id: 'c2', name: 'Dugonics tér' }];
  };
  ed._el('q').dispatchEvent(new Event('focus'));
  await tick(); await tick();
  const html = ed._el('hits').innerHTML;
  check('a local editor lists the city’s stops on focus without typing',
    asked.length === 1 && asked[0][0] === '' && asked[0][1] === 'helyi' && asked[0][2] === 'szeged'
    && html.includes('Anna-kút') && html.includes('Dugonics tér'),
    JSON.stringify({ asked, html: html.slice(0, 120) }));
  Lib.searchStops = keepSearch;
  ed.remove();

  const keepPlanner = Lib.searchPlannerStops;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.hass = { states: {}, language: 'hu' };
  pc.setConfig({ language: 'hu' });
  const pending = deferred();
  Lib.searchPlannerStops = () => pending.p;
  const origin = pc._searchOrigin('Kele');
  await pc._pickOrigin({ id: 'BKK_F1', name: 'Fő tér' });
  pending.resolve([{ id: 'BKK_X', name: 'Keleti' }]);
  await origin;
  check('a planner pick drops the origin search in flight', pc._planEl('phits').innerHTML === '',
    pc._planEl('phits').innerHTML.slice(0, 80));
  pc._searchTimer = setTimeout(() => {}, 1e6);
  pc._destTimer = setTimeout(() => {}, 1e6);
  pc._resetPlan();
  check('a planner reset clears the typed search timers', pc._searchTimer === null && pc._destTimer === null);
  pc._destTimer = setTimeout(() => {}, 1e6);
  pc._config = Object.assign({}, pc._config, { stopId: 'BKK_F1', stopName: 'Fő tér' });
  pc._pickDest({ key: 'blaha', name: 'Blaha' });
  check('a planner destination pick clears the destination timer', pc._destTimer === null);
  Lib.searchPlannerStops = keepPlanner;
  pc.remove();
}

/* Stop history waits for hass and never reads the old shared browser key. */
{
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  store.set(Lib.STOP_HISTORY_KEY, JSON.stringify([{ id: 'SHARED', name: 'Shared stop' }]));
  Lib._stopHistory = null;
  const anonymous = await Lib.loadStopHistory(null);
  check('without a user the shared browser key is not read', anonymous.length === 0, JSON.stringify(anonymous));
  Lib._stopHistory = null;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu' });
  await tick();
  const chips = () => [...pc.shadowRoot.querySelectorAll('#pfav .suggest-stop')].map((b) => b.textContent);
  const beforeHass = chips();
  check('before hass the planner loads no suggestions', beforeHass.length === 0 && Lib._stopHistory === null,
    JSON.stringify(beforeHass));
  pc.hass = {
    states: {}, language: 'hu', connection: {}, user: { id: 'u9' },
    callWS: async (msg) => (msg.type === 'frontend/get_user_data' ? { value: [{ id: 'BKK_F9', name: 'Saját megálló' }] } : null),
  };
  await tick();
  await tick();
  const withHass = chips();
  check('with hass the suggestions are this user’s', withHass.length === 1 && withHass[0].includes('Saját megálló'),
    JSON.stringify(withHass));
  pc.remove();
  Lib._stopHistory = null;
  delete globalThis.localStorage;
}

/* An origin from the YAML loads its reachable destinations once hass is there. */
{
  const keepReach = Lib.reachableDests;
  let loads = 0;
  Lib.reachableDests = async (_ix, _k, _c, stop) => {
    loads += 1;
    return { dests: [{ key: 'b', name: 'B from ' + stop.id }], destRoutes: { b: ['BKK_9'] } };
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_X', stopName: 'X' });
  const beforeHass = loads;
  pc.hass = { states: {}, language: 'hu' };
  await tick();
  pc.hass = { states: {}, language: 'hu' };
  await tick();
  const once = loads;
  const listed = pc._planEl('pdhits').textContent;
  pc.setConfig({ language: 'hu', stopId: 'BKK_X', stopName: 'X', name: 'Cím' });
  const titleOnly = loads;
  pc.setConfig({ language: 'hu', stopId: 'BKK_Y', stopName: 'Y' });
  await tick();
  check('a configured origin loads its destinations once hass is set, and again for a new origin',
    beforeHass === 0 && once === 1 && listed.includes('B from BKK_X') && titleOnly === 1 && loads === 2,
    JSON.stringify({ beforeHass, once, titleOnly, loads, listed: listed.slice(0, 40) }));
  Lib.reachableDests = keepReach;
  pc.remove();
}

/* The shared departure board cache drops boards five minutes old (kept that
   long only to stand in for a rate-limited refresh). */
{
  const keepFetch = Lib.fetch;
  const realNow = Date.now;
  const t0 = realNow();
  Lib._boards.clear();
  Lib.fetch = async () => ({ data: { entry: { stopTimes: [] } } });
  Date.now = () => t0;
  await Lib.departureBoard('k', 'S1', 60);
  await Lib.departureBoard('k', 'S2', 60);
  const both = Lib._boards.size;
  Date.now = () => t0 + 5 * 60 * 1000;
  await Lib.departureBoard('k', 'S3', 60);
  const left = Array.from(Lib._boards.keys());
  Date.now = realNow;
  check('an old departure board leaves the cache on the next insert',
    both === 2 && left.length === 1 && left[0] === 'key:k|S3|60', JSON.stringify({ both, left }));
  Lib._boards.clear();
  Lib.fetch = keepFetch;
}

/* futar_rate_limited is the integration's own limit, not BKK down: the last
   board (up to five minutes old) answers instead, so the card shows no
   "BKK rate limited" banner. An outage still fails. */
{
  const keepFetch = Lib.fetch;
  const realNow = Date.now;
  const t0 = realNow();
  Lib._boards.clear();
  const board = { data: { entry: { stopTimes: [{ departureTime: 1 }] } } };
  let fail = null;
  Lib.fetch = async () => {
    if (!fail) return board;
    const err = new Error(`BKK ${fail}`);
    err.code = fail;
    throw err;
  };
  const attempt = async () => {
    try {
      return await Lib.departureBoard('', 'S1', 60);
    } catch (err) {
      return err;
    }
  };
  Date.now = () => t0;
  await attempt();
  Date.now = () => t0 + 30000;
  fail = 'futar_rate_limited';
  const limited = await attempt();
  fail = 'futar_unavailable';
  const down = await attempt();
  fail = 'futar_rate_limited';
  Date.now = () => t0 + 5 * 60 * 1000;
  const tooOld = await attempt();
  Date.now = realNow;
  check('a rate-limited board refresh falls back to the last board, an outage does not',
    limited === board && down instanceof Error && down.code === 'futar_unavailable'
    && tooOld instanceof Error && tooOld.code === 'futar_rate_limited',
    JSON.stringify({ limited: limited === board, down: down && down.code, tooOld: tooOld && tooOld.code }));
  Lib._boards.clear();
  Lib.fetch = keepFetch;
}

/* Small i18n: the Helyi switch, the look-ahead hint, the map notice button, a hidden API key. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'en' };
  ed._probeKey = () => {};
  ed.setConfig({ language: 'en' });
  const enLocal = ed._el('lblHelyi').textContent;
  const ahead = () => ed._el('minutesAfter').selectedOptions[0].textContent;
  const enAhead = ahead();
  const key = ed._el('apiKey');
  const show = ed._el('apiKeyShow');
  const hidden = key.type;
  const showLabel = show.textContent;
  show.click();
  const shown = key.type;
  const hideLabel = show.textContent;
  show.click();
  ed.setConfig({ language: 'hu' });
  check('the editor translates the city switch and the look-ahead',
    enLocal === 'Local' && ed._el('lblHelyi').textContent === 'Helyi'
    && enAhead === '3 hours' && ahead() === '3 óra',
    JSON.stringify({ enLocal, enAhead }));
  check('the API key is a password field with a show/hide button',
    hidden === 'password' && shown === 'text' && key.type === 'password'
    && showLabel === 'Show' && hideLabel === 'Hide' && show.getAttribute('aria-pressed') === 'false',
    JSON.stringify({ hidden, shown, showLabel, hideLabel }));
  ed.remove();

  const c = document.createElement('hungarian-transport-card');
  c._reloadSafe = () => {};
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  c.setConfig({ language: 'hu' });
  c._showMapNotice('Nincs adat');
  const btn = document.querySelector('.ht-map-notice button');
  const huOk = btn && btn.textContent;
  c._closeVehicleMap();
  c.setConfig({ language: 'en' });
  c._showMapNotice('No data');
  const enOk = document.querySelector('.ht-map-notice button').textContent;
  c._closeVehicleMap();
  check('the map notice button is translated', huOk === 'Rendben' && enOk === 'OK', JSON.stringify({ huOk, enOk }));
  c.remove();
}

/* ---- Fourth review: planner and route library ---- */

const settleTicks = async (n) => {
  for (let i = 0; i < (n || 6); i++) await new Promise((r) => setTimeout(r, 0));
};
/* A chosen time's itineraries on a planner, landed through its own journey
   plan: the first one open. */
const showItineraries = async (pc, when, list) => {
  const keepPlanJourneys = Lib.planJourneys;
  Lib.planJourneys = async () => list;
  try {
    pc._plan.setWhen(when);
    pc._considerJourney();
    await settleTicks();
  } finally {
    Lib.planJourneys = keepPlanJourneys;
  }
};
const shapeLen = (pts) => pts.reduce((m, p, i) => (i ? m + Lib.haversineMeters(pts[i - 1], p) : 0), 0);

/* Rides on real city shapes (the live index's polylines) are cut between
   their two stops: the hop, not the whole line nor a detour round it. */
{
  const cases = [
    { line: 'Miskolc ZOO', from: 'Papírgyár', to: 'Majális park', a: [48.11425, 20.66282], b: [48.11561, 20.65928], straight: 303,
      enc: 'khsdHwje}Bt@j@aDvCZxB_f@lcBkArAo@rEy@^aCeAmA\\HvCnAzGcArIsIZ{CsA_AyBi@gGoBwBeKRTr@' },
    { line: 'Miskolc 29', from: 'Egyetemi kollégiumok', to: 'Tanulmányi épületek', a: [48.07844, 20.77096], b: [48.08124, 20.76697], straight: 430,
      enc: 'qwqdHayo}BDxA~Ad@EuKl^uBjA|AZ`P|X}@xFnHfAXz@YxDoHpEo@ZsD{FeG_AkFBeCjD{NpEqKdCgMBgCc@wBgA}AgIAwAmBGiDhCo]c@gFeBqG^oBbAe@vDhDbAJdAoAFwBmAoBiDGuBaAkIyKkA{Ca@gEU{b@x@cObDmKzBoDfDwCvKmDlNsBxHmHlWmEPrA{DlNkApGIjD}AbBwHy@aBbENtArMrN|CWmCsYj@kFfCyL`BqElBw@bD|@l@kGhEkRfDuH`@eG}ElDkI_Cyd@dEuBbB}E`MsChCyb@zDgDvAwD|FqUvBwA`AbFzQtBvEzEtGZtAsLhIoA?yGoHeCeEu@l@HlD[d@kCa@o@kA{@Q}YrB~D|iAtKpfCf@rBj@`L\\h@jBQ]cM' },
    { line: 'Pécs 1', from: 'Vásártér', to: 'Nagy Imre út', a: [46.05033, 18.21308], b: [46.04713, 18.21428], straight: 368,
      enc: 'eedxGuh_nBAn@tBJEyEv@kFbEuDfAaFwBgk@{F`AkPsh@iAaFS_E|N_EtPmB|ShGpEEdDmCrIeO`D_CnpAc[uA{IuAwCyDcYYwD\\yGWyE~ZeLzMhDeFn]m@tVy@nCmAtAqTfJoPpD}EZI`@iFdBam@xNaD~B{IvNyCvCuEH}SiGuPlB}N~Dz@`IzNne@f@lEdHkAzB~f@IpDmAfE}FlEPlIUr@gAVu@w@' },
  ];
  cases.forEach((c) => {
    const shape = Lib.validMapShape(Lib.decodePolyline(c.enc));
    const ride = Lib.sliceShapeBetween(shape, c.a, c.b);
    const m = shapeLen(ride);
    check(`${c.line} ${c.from} → ${c.to} is drawn as its own hop, not the whole line`,
      m >= c.straight - 1 && m < 1.5 * c.straight + 100 && m < shapeLen(shape) / 3
      && Lib.haversineMeters(ride[0], c.a) < 40 && Lib.haversineMeters(ride[ride.length - 1], c.b) < 40,
      JSON.stringify({ ride: Math.round(m), line: Math.round(shapeLen(shape)) }));
  });
  const seg = [[47.0, 19.0], [47.0, 19.02]];
  const piece = Lib.sliceShapeBetween(seg, [47.0001, 19.005], [47.0001, 19.008]);
  check('two stops on one segment give that piece, not the whole segment',
    piece.length === 2 && piece[0][0] === 47.0 && Math.abs(piece[0][1] - 19.005) < 1e-9
    && Math.abs(piece[1][1] - 19.008) < 1e-9,
    JSON.stringify(piece));
  /* Out on one side of the street, back on the other, ending where it
     started: the ride between two stops of the way back is that stretch. */
  const outBack = [[47.0, 19.0], [47.0, 19.01], [47.0, 19.02], [47.0002, 19.02], [47.0002, 19.01], [47.0002, 19.0001]];
  const back = Lib.sliceShapeBetween(outBack, [47.0003, 19.012], [47.0003, 19.006]);
  check('an out-and-back line whose ends meet rides the way back, not round the line',
    shapeLen(back) < 600 && back.every((pt) => pt[0] === 47.0002),
    JSON.stringify({ m: Math.round(shapeLen(back)), back }));
}

/* City stops carry their coordinates and town, so a pick is planned from
   that stop, not from a geocode of its bare name. */
{
  const IX = indexes();
  const keep = {};
  ['_fetchIndexBytes', 'transitousFetch', 'searchStops', 'searchStopsTransitous', 'addTransitousVolanStops']
    .forEach((k) => { keep[k] = Lib[k]; });
  const raw = {
    v: 29,
    o: [['tatabanya', 'Tatabánya — T-Busz'], ['pecs', 'Pécs — Tüke Busz']],
    s: [
      ['tatabanya:SP1', 'Fő tér', '1', 0],
      ['tatabanya:SP2', 'Kórház', '2', 0],
      ['pecs:1', 'Autóbusz-állomás', '1', 1],
    ],
    g: [4758400, 1839400, 4757000, 1840000, 4607000, 1822000],
    c: [['1111111', '20000101', '20991231']],
    t: [[0, '1', [0, 1], [600, 610]]],
  };
  Lib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  const idx = await Lib._loadGtfsIndex('http://x/city-index.json?v=20260101', 'errCityHttp', 'errCityGunzip');
  Lib._fetchIndexBytes = keep._fetchIndexBytes;
  check('a loaded index lets go of its raw stop rows and finds a stop by id',
    idx.s === null && idx.stops.length === 3 && Lib.gtfsStopById(idx, 'pecs:1').name === 'Autóbusz-állomás');
  const tata = Lib.opIx(idx, 'tatabanya');
  const hits = Lib.gtfsSearchStops(idx, 'fő tér', tata);
  check('a city search hit has the stop’s coordinates and town',
    hits.length === 1 && hits[0].lat === 47.584 && hits[0].lon === 18.394 && hits[0].area === 'Tatabánya',
    JSON.stringify(hits));
  const reach = Lib.gtfsReachableDests(idx, { id: 'tatabanya:SP1', name: 'Fő tér' }, tata);
  check('a reachable city destination has coordinates and town',
    reach.dests.length === 1 && reach.dests[0].name === 'Kórház' && reach.dests[0].lat === 47.57
    && reach.dests[0].area === 'Tatabánya' && reach.dests[0].key === Lib.norm('Kórház'),
    JSON.stringify(reach.dests));
  {
    /* Esztergom's Kertváros and its railway station share a key. */
    const name = (i, text, lat) => ({
      i, id: `volan-esztergom:${i}`, name: text, op: 0, key: Lib.norm(text), fold: Lib.fold(text), whole: Lib.wholeFold(text), lat, lon: 18.7,
    });
    const town = {
      ops: [{ id: 'volan-esztergom', name: 'Esztergom' }], byNum: new Map(), byKey: new Map(),
      stops: [name(0, 'Széchenyi tér', 47.79), name(1, 'Kertváros vasútállomás', 47.76), name(2, 'Kertváros', 47.75),
        name(3, 'Suzuki vasútállomás', 47.77)],
      c: [['1111111', '20000101', '20991231']], a: [[]], r: [[]],
      t: [[0, '1', [0, 1, 3], [600, 610, 615]], [0, '2', [0, 2], [600, 612]]],
    };
    const got = Lib.gtfsReachableDests(town, { id: 'volan-esztergom:0', name: 'Széchenyi tér' }, 0);
    const of = (text) => got.dests.find((d) => d.name === text) || {};
    check('two reachable stops told apart by "vasútállomás" are both listed, each with its own lines',
      got.dests.length === 3 && of('Kertváros').key === 'kertváros' && of('Suzuki vasútállomás').key === 'suzuki'
      && got.destRoutes[of('Kertváros').key].join() === '2'
      && got.destRoutes[of('Kertváros vasútállomás').key].join() === '1',
      JSON.stringify(got));
    const ed = document.createElement('hungarian-transport-card-editor');
    ed._dests = got.dests;
    ed._destRoutes = got.destRoutes;
    const saved = (destKey, destName) => {
      ed._config = { destKey, destName };
      return (ed._savedDestRoutes() || []).join();
    };
    check('a destination saved under the shared key finds the lines of its own stop',
      saved('kertváros', 'Kertváros vasútállomás') === '1' && saved('kertváros', 'Kertváros') === '2',
      JSON.stringify([saved('kertváros', 'Kertváros vasútállomás'), saved('kertváros', 'Kertváros')]));
  }
  IX.city = async () => idx;
  const bkk = { id: 'BKK_F01020', name: 'Kossuth Lajos utca' };
  const [placed, same] = await Lib.withGtfsCoords(IX, [{ id: 'tatabanya:SP1', name: 'Fő tér' }, bkk]);
  check('a city stop picked without coordinates gets them from its index',
    placed.lat === 47.584 && placed.lon === 18.394 && placed.area === 'Tatabánya' && same === bkk,
    JSON.stringify(placed));
  Lib._geocodeCache.clear();
  Lib._geocodeEmptyAt.clear();
  const calls = [];
  Lib.transitousFetch = async (path, params) => {
    calls.push({ path, params });
    if (path === '/api/v6/plan') return { itineraries: [] };
    return [{ name: 'Fő tér', lat: 47.5414, lon: 19.0466, type: 'STOP', id: 'hu-bkk_F01234' }];
  };
  await Lib.planJourney(IX, '', { id: 'tatabanya:SP1', name: 'Fő tér' },
    { id: 'BKK_005501024', name: 'Kelenföld', lat: 47.4643, lon: 19.0206 }, null, {});
  const planned = calls.find((c) => c.path === '/api/v6/plan');
  check('Tatabánya’s "Fő tér" is planned from Tatabánya, not geocoded into Budapest',
    !!planned && planned.params.fromPlace === '47.584,18.394' && !calls.some((c) => c.path === '/api/v1/geocode'),
    JSON.stringify(calls.map((c) => `${c.path} ${c.params.fromPlace || c.params.text}`)));
  Lib.searchStopsTransitous = async () => [];
  Lib.addTransitousVolanStops = async () => {};
  Lib.searchStops = async () => [
    { id: 'tatabanya:SP1', name: 'Fő tér', label: 'Fő tér (Tatabánya)', city: true },
    { id: 'BKK_F01234', name: 'Fő tér', lat: 47.5414, lon: 19.0466 },
  ];
  const picker = await Lib.searchPlannerStops(IX, '', 'fő tér');
  const inTata = picker.find((h) => h.id === 'tatabanya:SP1');
  check('Budapest’s "Fő tér" does not swallow Tatabánya’s in the origin search',
    picker.length === 2 && !!inTata && inTata.lat === 47.584 && inTata.area === 'Tatabánya',
    JSON.stringify(picker.map((h) => [h.id, h.lat])));
  Object.assign(Lib, keep);
}

/* One destination row per place and town. */
{
  const gyor = { key: 'győr, autóbusz-állomás', name: 'Győr, autóbusz-állomás', id: 'hkir_100' };
  const pecs = { key: 'autóbusz-állomás', name: 'Autóbusz-állomás', id: 'pecs:1' };
  const two = Lib.destHitsForQuery([gyor, pecs], '', []);
  check('Pécs’s "Autóbusz-állomás" stays its own destination beside Győr’s',
    two.length === 2 && two[0].id === 'hkir_100' && two[1].id === 'pecs:1' && two[1].routeKeys.join() === pecs.key,
    JSON.stringify(two.map((h) => [h.id, h.key])));
  const fo = Lib.destHitsForQuery([], 'fő tér', [
    { id: 'tatabanya:SP1', name: 'Fő tér', label: 'Fő tér (Tatabánya)' },
    { id: 'BKK_F01234', name: 'Fő tér' },
  ]);
  check('Budapest’s "Fő tér" does not join "Fő tér (Tatabánya)"',
    fo.length === 2 && fo[0].id === 'tatabanya:SP1' && fo[1].id === 'BKK_F01234',
    JSON.stringify(fo.map((h) => h.id)));
  const szeged = Lib.destHitsForQuery([
    { key: 'a', name: 'Londoni körút (Bakay Nándor utca)', id: 'szeged:1', lat: 46.25482, lon: 20.13882 },
    { key: 'b', name: 'Londoni körút (Kálvária sugárút)', id: 'szeged:2', lat: 46.25192, lon: 20.13861 },
    { key: 'c', name: 'Londoni körút', id: 'szeged:3', lat: 46.25199, lon: 20.13797 },
  ], '', []);
  check('Szeged’s cross streets keep two "Londoni körút" stops apart, the bare name joins the pole beside it',
    szeged.length === 2 && szeged[0].routeKeys.join() === 'a' && szeged[1].routeKeys.join() === 'b,c',
    JSON.stringify(szeged.map((h) => h.routeKeys)));
  const lujza = Lib.destHitsForQuery([
    { key: 'a', name: 'Lujza utca', id: 'volan-nyiregyhaza:hkir_1', lat: 47.95, lon: 21.7 },
    { key: 'b', name: 'Lujza utca (Tünde utca)', id: 'volan-nyiregyhaza:hkir_2', lat: 47.9565, lon: 21.7 },
    { key: 'c', name: 'Lujza utca (Fő utca)', id: 'volan-nyiregyhaza:hkir_3', lat: 47.9508, lon: 21.7 },
  ], '', []);
  check('a stop of the same feed 700 m off is offered on its own, as the board takes the picked one only',
    lujza.map((h) => h.routeKeys.join()).join('|') === 'a,c|b',
    JSON.stringify(lujza.map((h) => h.routeKeys)));
  check('two cross streets of one town are two stops, a bare name may be either',
    !Lib.nameEq('Szeged, Londoni k\u00f6r\u00fat (Bakay N\u00e1ndor utca)', 'Szeged, Londoni k\u00f6r\u00fat (K\u00e1lv\u00e1ria sug\u00e1r\u00fat)')
    && !Lib.nameEq('Londoni k\u00f6r\u00fat (Bakay N\u00e1ndor utca)', 'Londoni k\u00f6r\u00fat (K\u00e1lv\u00e1ria sug\u00e1r\u00fat)')
    && Lib.nameEq('Londoni k\u00f6r\u00fat', 'Londoni k\u00f6r\u00fat (Bakay N\u00e1ndor utca)'));
  check('a cross street in brackets is part of the stop, not its town',
    Lib.stopTownKey({ id: 'szeged:1', name: 'Londoni körút (Bakay Nándor utca)' }) === 'szeged'
    && Lib.stopTownKey({ id: 'x', name: 'Fő tér', label: 'Fő tér (Tatabánya)' }) === 'tatabanya'
    && Lib.stopTownKey({ id: 'volan-gyor:hkir_1', name: 'Pinty utca' }) === 'gyor');
}

/* The origin search: an address or place gives way only to a stop of its
   own name and place, or of its town; feeds’ namesakes far apart stay two. */
{
  const kept = Lib.collapseSameNameStops([
    { id: 'BKK_F00001', name: 'Kossuth Lajos utca', lat: 47.4935, lon: 19.0603 },
    {
      id: 'geo:47.191000,18.410000', name: 'Kossuth Lajos utca 12', label: 'Kossuth Lajos utca 12 (Székesfehérvár)',
      lat: 47.191, lon: 18.41, kind: 'address',
    },
    {
      id: 'node/[5]', name: 'Vörösmarty Színház', label: 'Vörösmarty Színház (Székesfehérvár)',
      lat: 47.19, lon: 18.41, kind: 'place',
    },
  ]);
  check('a Budapest stop does not hide an address or a place in Székesfehérvár',
    kept.length === 3, JSON.stringify(kept.map((h) => h.id)));
  const own = Lib.collapseSameNameStops([
    { id: 'BKK_F00001', name: 'Kossuth Lajos utca', lat: 47.4935, lon: 19.0603 },
    {
      id: 'geo:47.493600,19.060400', name: 'Kossuth Lajos utca', label: 'Kossuth Lajos utca (Budapest)',
      lat: 47.4936, lon: 19.0604, kind: 'address',
    },
  ]);
  check('an address of the stop’s own name and place goes into that stop',
    own.length === 1 && own[0].id === 'BKK_F00001', JSON.stringify(own.map((h) => h.id)));
  const apart = Lib.collapseSameNameStops([
    { id: 'BKK_F01234', name: 'Fő tér', lat: 47.5414, lon: 19.0466 },
    { id: 'tatabanya:SP1', name: 'Fő tér', lat: 47.584, lon: 18.394 },
  ]);
  check('two feeds’ "Fő tér" 50 km apart stay two stops', apart.length === 2, JSON.stringify(apart.map((h) => h.id)));
  check('a bus station in brackets is not a railway hub',
    !Lib.isRailHubName('Könyvtár (Buszpályaudvar)') && Lib.isRailHubName('Kaposvár vasútállomás'));
}

/* A trip's destination stop: a town by whole word, any other name exactly,
   and with coordinates the namesake in the right town. */
{
  const st = (name, lat, lon) => ({ key: Lib.norm(name), fold: Lib.fold(name), name, lat, lon });
  const korhaz = [Lib.norm('Kórház'), Lib.fold('Kórház')];
  check('"Kórház" is that stop, not "Kórház tér" nor "Megyei Kórház"',
    !Lib.volanDestHit(st('Kórház tér'), ...korhaz)
    && !Lib.volanDestHit(st('Megyei Kórház'), ...korhaz)
    && Lib.volanDestHit(st('Kórház'), ...korhaz));
  const gyorTer = [Lib.norm('Győr, Kossuth tér'), Lib.fold('Győr, Kossuth tér')];
  check('one town’s "Kossuth tér" is not another’s',
    !Lib.volanDestHit(st('Sopron, Kossuth tér'), ...gyorTer) && Lib.volanDestHit(st('Győr, Kossuth tér'), ...gyorTer));
  const near = { lat: 47.687, lon: 17.635 };
  check('a "Kossuth tér" without a town is the one by the picked coordinates',
    !Lib.volanDestHit(st('Sopron, Kossuth tér', 47.685, 16.59), 'kossuth tér', 'kossuth ter', near)
    && Lib.volanDestHit(st('Győr, Kossuth tér', 47.688, 17.634), 'kossuth tér', 'kossuth ter', near));
  const day = Lib.volanDay(0);
  const idx = {
    c: [['1111111', '20000101', '20991231']],
    ops: [],
    byNum: new Map(),
    byKey: new Map(),
    stops: ['Budapest, Népliget', 'Tata, Kórház tér', 'Tata, autóbusz-állomás']
      .map((name, i) => ({ i, op: 0, id: `hkir_${i + 1}`, num: String(i + 1), name, key: Lib.norm(name), fold: Lib.fold(name) })),
    t: [[0, '1000', [0, 1, 2], [day.mins + 5, day.mins + 50, day.mins + 55]]],
  };
  const toTown = Lib.gtfsDepartures(idx, 'hkir_1', { key: 'tata', name: 'Tata' }, 'Budapest, Népliget', null, '#F9AB13', '#000000', 'coach', 'COACH', 120);
  const toKorhaz = Lib.gtfsDepartures(idx, 'hkir_1', { key: Lib.norm('Kórház'), name: 'Kórház' }, 'Budapest, Népliget', null, '#F9AB13', '#000000', 'coach', 'COACH', 120);
  check('a town of the index is any of its stops, a stop name is not a part of another',
    toTown.length === 1 && toTown[0].travel === 45 && toKorhaz.length === 0,
    JSON.stringify({ town: toTown.map((r) => r.travel), korhaz: toKorhaz.length }));
}

/* Stop history: a failed read is not kept, and every write reads the
   server again, so two devices add up instead of overwriting each other. */
{
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  const localKey = `${Lib.STOP_HISTORY_KEY}:u4`;
  store.set(localKey, JSON.stringify([{ id: 'LOCAL', name: 'Local copy', n: 1, t: 1 }]));
  let server = [{ id: 'OTHER', name: 'Other device', n: 3, t: Date.now() - 1000 }];
  let down = true;
  let reads = 0;
  const writes = [];
  const hass = {
    connection: { four: 1 },
    user: { id: 'u4' },
    callWS: async (msg) => {
      if (msg.type === 'frontend/get_user_data') {
        reads += 1;
        if (down) throw new Error('offline');
        return { value: server };
      }
      if (msg.type === 'frontend/set_user_data') {
        writes.push(msg.value);
        server = msg.value;
      }
      return null;
    },
  };
  Lib._stopHistory = null;
  const first = await Lib.loadStopHistory(hass);
  down = false;
  const second = await Lib.loadStopHistory(hass);
  await Lib._stopHistoryWrite;
  check('a failed history read shows the browser copy and is asked again; the browser’s picks then reach the server',
    first.length === 1 && first[0].id === 'LOCAL' && second.some((e) => e.id === 'OTHER') && second.some((e) => e.id === 'LOCAL')
    && writes.length === 1 && reads === 3 && ['OTHER', 'LOCAL'].every((id) => server.some((e) => e.id === id)),
    JSON.stringify({ first: first.map((e) => e.id), second: second.map((e) => e.id), server: server.map((e) => e.id), reads }));
  server = server.concat([{ id: 'LATER', name: 'Picked on the phone', n: 1, t: Date.now() }]);
  await Lib.recordStop(hass, { id: 'MINE', name: 'Picked here' });
  const sent = writes[writes.length - 1] || [];
  check('a pick reads the server again and keeps the other device’s stops',
    writes.length === 2 && ['OTHER', 'LATER', 'MINE', 'LOCAL'].every((id) => sent.some((e) => e.id === id))
    && sent.find((e) => e.id === 'OTHER').n === 3,
    JSON.stringify(sent.map((e) => [e.id, e.n])));
  down = true;
  await Lib.recordStop(hass, { id: 'OFFLINE', name: 'Picked offline' });
  check('when the server cannot be read, a pick stays in the browser and the server copy is left alone',
    writes.length === 2 && JSON.parse(store.get(localKey)).some((e) => e.id === 'OFFLINE'),
    JSON.stringify({ writes: writes.length }));
  Lib._stopHistory = null;
  delete globalThis.localStorage;
}

/* City feed → railway: the station is found for hubs named just
   "Vasútállomás", only a city stop starts it, and the itinerary has its
   own times and the vehicles' real termini. */
{
  const IX = indexes();
  const keep = {};
  ['searchStops', 'elviraBetween', 'volanServiceOk'].forEach((k) => { keep[k] = Lib[k]; });
  const day = Lib.volanDay(0);
  const m = day.mins;
  const szfIdx = {
    c: [['1111111', '20000101', '20991231']],
    ops: [{ i: 0, id: 'szekesfehervar', name: 'Székesfehérvár — helyi' }],
    byNum: new Map(),
    byKey: new Map(),
    stops: [
      ['szekesfehervar:1', 'Kossuth utca', 47.19, 18.41],
      ['szekesfehervar:2', 'Vasútállomás', 47.1838, 18.4245],
      ['szekesfehervar:3', 'Palotaváros', 47.2, 18.4],
    ].map(([id, name, lat, lon], i) => ({ i, op: 0, id, name, key: Lib.norm(name), fold: Lib.fold(name), lat, lon })),
    t: [[0, '32', [0, 1, 2], [m + 10, m + 20, m + 30]]],
  };
  let indexLoads = 0;
  IX.city = async () => { indexLoads += 1; return szfIdx; };
  const stations = [
    { id: 'BKK_005503269', name: 'Székesfehérvár', lat: 47.18361, lon: 18.42472 },
    { id: 'BKK_005503999', name: 'Székesfehérvár-Repülőtér', lat: 47.16, lon: 18.39 },
  ];
  Lib.searchStops = async (_ix, _k, _q, mode) => (mode === 'mav' ? stations : []);
  const rideArr = day.base + (m + 20) * 60;
  const trainDep = rideArr + 16 * 60;
  const asked = [];
  Lib.elviraBetween = async (_ix, _hass, from, to, _mins, destName) => {
    asked.push({ from, to, destName });
    return [{ label: 'IC 900', dep: trainDep, travel: 50, head: 'Budapest-Déli', destHit: true }];
  };
  const fromBkk = await Lib.cityRailJourney(IX, '', { states: {} }, { id: 'BKK_F01020', name: 'Kossuth Lajos utca' },
    { id: 'BKK_005501024', name: 'Budapest-Kelenföld' });
  check('a BKK origin is not matched onto some city feed’s stop',
    fromBkk === null && indexLoads === 0, JSON.stringify({ fromBkk, indexLoads }));
  const j = await Lib.cityRailJourney(IX, '', { states: {} }, { id: 'szekesfehervar:1', name: 'Kossuth utca' },
    { id: 'BKK_005501024', name: 'Budapest-Kelenföld' });
  const bus = j && j.legs.find((leg) => leg.label === '32');
  const train = j && j.legs.find((leg) => leg.label === 'IC 900');
  check('a hub called just "Vasútállomás" reaches its railway station and the train',
    !!train && train.from === 'Székesfehérvár' && asked.length === 1 && asked[0].from === 'BKK_005503269'
    && asked[0].to === '005501024',
    JSON.stringify({ legs: j && j.legs.map((l) => l.label || 'walk'), asked }));
  check('the city ride and the train are headed by their own termini',
    !!bus && bus.headsign === 'Palotaváros' && bus.to === 'Vasútállomás'
    && train.headsign === 'Budapest-Déli' && asked[0].destName === '',
    JSON.stringify({ bus: bus && bus.headsign, train: train && train.headsign }));
  check('the city→rail itinerary runs from the first bus to the arrival',
    !!j && j.startMs === bus.startMs && j.endMs === (trainDep + 50 * 60) * 1000
    && j.durationMin === 76 && bus.waitMin === 0,
    JSON.stringify(j && { start: j.startMs, end: j.endMs, dur: j.durationMin, wait: bus && bus.waitMin }));
  const noCoords = { hubName: 'Vasútállomás', hubFold: 'vasutallomas' };
  Lib.searchStops = async () => stations.map((s) => ({ id: s.id, name: s.name }));
  const byTown = await Lib.railStationAtHub(IX, '', 'Székesfehérvár', noCoords);
  Lib.searchStops = async () => [{ id: 'BKK_005510001', name: 'Pécs-Külváros' }, { id: 'BKK_005510002', name: 'Pécs' }];
  const pecs = await Lib.railStationAtHub(IX, '', 'Pécs', { hubName: 'Főpályaudvar', hubFold: 'fopalyaudvar' });
  Lib.searchStops = async () => [{ id: 'BKK_005510009', name: 'Miskolc-Tiszai' }, { id: 'BKK_005510001', name: 'Miskolc-Gömöri' }];
  const gomori = await Lib.railStationAtHub(IX, '', 'Miskolc', { hubName: 'Gömöri pályaudvar', hubFold: 'gomori palyaudvar' });
  check('a hub’s station by the town when the hub has no word of its own, by the hub’s word in a two-station town',
    byTown && byTown.id === 'BKK_005503269' && pecs && pecs.name === 'Pécs' && gomori && gomori.name === 'Miskolc-Gömöri',
    JSON.stringify([byTown && byTown.name, pecs && pecs.name, gomori && gomori.name]));
  let serviceChecks = 0;
  Lib.volanServiceOk = (...args) => { serviceChecks += 1; return keep.volanServiceOk(...args); };
  const fresh = Object.assign({}, szfIdx);
  const p1 = Lib.cityHubPaths(fresh, fresh.stops[0], 1)[0];
  const built = serviceChecks;
  const p2 = Lib.cityHubPaths(fresh, fresh.stops[0], 1)[0];
  check('a city feed’s ride graph is built once a day, not on every question',
    built > 0 && serviceChecks === built && p1 && p2 && p2.hubName === p1.hubName && p1.hubLat === 47.1838,
    JSON.stringify({ built, after: serviceChecks }));
  Object.assign(Lib, keep);
}

/* Transitous: an empty geocode is asked again later, a trip's route once,
   one journey's shapes once, and both ends are looked up together. */
{
  const keep = {};
  ['transitousFetch', 'transitousPlace', 'transitousJourney', 'planPlace', 'fetch', 'cityRailJourney']
    .forEach((k) => { keep[k] = Lib[k]; });
  const realNow = Date.now;
  Lib._geocodeCache.clear();
  Lib._geocodeEmptyAt.clear();
  let geocodes = 0;
  Lib.transitousFetch = async () => { geocodes += 1; return []; };
  await Lib.transitousGeocode('Sehol sincs');
  await Lib.transitousGeocode('Sehol sincs');
  const once = geocodes;
  const later = realNow() + 11 * 60 * 1000;
  Date.now = () => later;
  try {
    await Lib.transitousGeocode('Sehol sincs');
  } finally {
    Date.now = realNow;
  }
  check('an empty geocode answer is asked again after ten minutes, not kept for the page',
    once === 1 && geocodes === 2, JSON.stringify({ once, geocodes }));
  Lib._geocodeCache.clear();
  Lib._geocodeEmptyAt.clear();
  Lib._motisTrips.clear();
  let trips = 0;
  const line = encodePts([[47.5, 19.0], [47.51, 19.02], [47.52, 19.05]]);
  Lib.transitousFetch = async (path) => {
    if (path === '/api/v6/trip') trips += 1;
    return { legs: [{ mode: 'BUS', legGeometry: { points: line, precision: 5 } }] };
  };
  const journey = { legs: [{ walk: false, label: '7', tripId: 'hu-bkk_T1', fromLat: 47.5, fromLon: 19.0, toLat: 47.52, toLon: 19.05 }] };
  const fillA = Lib.fillJourneyShapes(journey);
  const fillB = Lib.fillJourneyShapes(journey);
  await Promise.all([fillA, fillB]);
  const again = await Lib.motisTripShape('motis:hu-bkk_T1');
  check('one journey’s shapes are filled once and a trip’s route is fetched once',
    fillA === fillB && trips === 1 && again.length === 3 && journey.legs[0].shape.length >= 2,
    JSON.stringify({ trips, shape: journey.legs[0].shape && journey.legs[0].shape.length }));
  let release;
  const gate = new Promise((r) => { release = r; });
  const placing = [];
  Lib.transitousPlace = async (stop) => { placing.push(stop.name); await gate; return '47.5,19.0'; };
  Lib.transitousFetch = async () => ({ itineraries: [] });
  /* Both ends are asked while the gate still holds the first: wait (bounded)
     for two, not a fixed number of ticks, which a loaded machine can miss. */
  const bothPlaced = async (list) => {
    for (let i = 0; i < 200 && list.length < 2; i++) await settleTicks(1);
    return [...list].sort().join(',');
  };
  const board = Lib.transitousDepartures({ name: 'A' }, { name: 'B', key: 'b' }, {});
  const boardBoth = await bothPlaced(placing);
  Lib.transitousJourney = async () => null;
  Lib.cityRailJourney = async () => null;
  Lib.fetch = async () => ({ data: { entry: { plan: { itineraries: [] } } } });
  const planning = [];
  Lib.planPlace = async (_k, stop) => { planning.push(stop.name); await gate; return stop.name + '::47.5,19.0'; };
  const plan = Lib.planJourney(IX, 'k', { id: 'BKK_A', name: 'A' }, { id: 'BKK_B', name: 'B' }, null, {});
  const planBoth = await bothPlaced(planning);
  release();
  await Promise.all([board, plan]);
  check('both ends of a board lookup and of a FUTÁR plan are placed at the same time',
    boardBoth === 'A,B' && planBoth === 'A,B', JSON.stringify({ boardBoth, planBoth }));
  Object.assign(Lib, keep);
}

/* Planner state: hints follow the language, a chosen time's itineraries
   are not planned again on return, and a new origin drops the old one's
   destinations at once. */
{
  const keep = { reachableDests: Lib.reachableDests };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu' });
  const hint = (id) => (pc._planEl(id).querySelector('.hint') || {}).textContent || '';
  const huPick = hint('pdhits');
  pc.setConfig({ language: 'en' });
  check('a language change in the editor rewrites the destination hint',
    huPick === 'Válaszd ki, honnan hová mész.' && hint('pdhits') === 'Pick where you go from and to.',
    JSON.stringify([huPick, hint('pdhits')]));
  pc._loadDests = async () => {};
  pc.setConfig({ language: 'auto', stopId: 'BKK_A', stopName: 'A' });
  pc.hass = { states: {}, language: 'hu' };
  pc._dests = [{ key: 'xaver', name: 'Xavér utca' }];
  pc._planEl('pdq').value = 'zzz';
  pc._renderDestHits([], 'mode.empty');
  pc.hass = { states: {}, language: 'en' };
  check('a language change keeps a typed query’s "no results", in the new language',
    hint('pdhits') === 'No stop matches this search.' && !pc._planEl('pdhits').querySelector('.hit'),
    pc._planEl('pdhits').innerHTML);
  delete pc._loadDests;
  let release;
  Lib.reachableDests = () => new Promise((r) => { release = r; });
  pc._dests = [{ key: 'old', name: 'Old place' }];
  pc._destRoutes = { old: ['R1'] };
  pc.setConfig({ language: 'en', stopId: 'BKK_NEW', stopName: 'New' });
  await settleTicks();
  const during = { dests: pc._dests.length, routes: Object.keys(pc._destRoutes).length, loading: pc._destsLoading };
  if (release) release({ dests: [{ key: 'new', name: 'New place' }], destRoutes: { new: ['R2'] } });
  await settleTicks();
  check('a new origin from the editor drops the old destinations while its own load',
    during.dests === 0 && during.routes === 0 && during.loading && pc._dests.length === 1 && pc._dests[0].key === 'new',
    JSON.stringify(during));
  /* A picked pair folds its pickers: their destination list waits for
     edit, and a swap does not fetch the new origin's either. */
  let scans = 0;
  Lib.reachableDests = async () => { scans += 1; return { dests: [{ key: 'x', name: 'X' }], destRoutes: {} }; };
  pc.setConfig({ language: 'en', stopId: 'BKK_P1', stopName: 'P1', destKey: 'p2', destName: 'P2', destStopId: 'BKK_P2' });
  pc.hass = { states: {}, language: 'en' };
  await settleTicks();
  const unopened = scans;
  pc._swapPlan();
  await settleTicks();
  const swapped = scans;
  pc._onHeadClick({ target: { closest: () => ({ getAttribute: () => 'edit' }) } });
  await settleTicks();
  check('a picked pair loads its destination list only when edit opens the pickers',
    unopened === 0 && swapped === 0 && scans === 1 && pc._destsFor === 'BKK_P2' && pc._dests.length === 1,
    JSON.stringify({ unopened, swapped, scans, destsFor: pc._destsFor }));
  pc._editRoute = false;
  Lib.reachableDests = keep.reachableDests;
  pc.remove();
}

/* The inline journey map stays across board repaints, is replaced with a
   new journey and goes with the card; both maps credit their tiles, and
   Leaflet's controls are laid out inside the shadow root too. */
{
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const made = [];
  const tiles = [];
  const fits = [];
  const layer = () => ({ addTo() { return this; } });
  const L = {
    map: (el, opts) => {
      const map = {
        opts,
        setView() { return this; },
        invalidateSize() {},
        fitBounds(b) { fits.push(b); },
        removeLayer() {},
        remove() { this.removed = true; },
        on() {},
      };
      made.push(map);
      return map;
    },
    tileLayer: (url, o) => { tiles.push({ url, o }); return layer(); },
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'geo:47.19,18.41', stopName: 'A', destKey: 'b', destName: 'B' });
  const ride = { walk: false, label: '7', color: '009EE3', minutes: 20, from: 'A', to: 'B', shape: [[47.5, 19.0], [47.52, 19.05]] };
  pc._rows = [];
  pc._plan.adopt({ durationMin: 20, transfers: 0, walkMin: 0, waitMin: 0, legs: [ride] });
  pc._paint();
  await settleTicks();
  pc._paint();
  pc._showErr(new Error('x'));
  await settleTicks();
  check('a board repaint keeps the inline journey map',
    made.length === 1 && !made[0].removed && !!pc.shadowRoot.querySelector('#pjmap'), String(made.length));
  check('the inline map credits OpenStreetMap France',
    tiles.length === 1 && /OpenStreetMap France/.test(tiles[0].o.attribution) && /openstreetmap\.fr\/osmfr/.test(tiles[0].url));
  pc._plan.adopt({ durationMin: 25, transfers: 0, walkMin: 0, waitMin: 0, legs: [Object.assign({}, ride, { minutes: 25 })] });
  pc._paint();
  await settleTicks();
  check('another journey replaces the inline map', made.length === 2 && made[0].removed && !made[1].removed, String(made.length));
  await pc._openJourneyMap();
  const big = made[made.length - 1];
  check('the full journey map is SVG, wheel-zoomable and fitted to the route',
    made.length === 3 && big.opts.preferCanvas === false && big.opts.scrollWheelZoom === true
    && fits.length > 0 && /OpenStreetMap France/.test(tiles[tiles.length - 1].o.attribution),
    JSON.stringify(big.opts));
  const bigPanel = pc._mapOverlay.querySelector('.ht-map-panel');
  check('the full journey map is named by its title',
    bigPanel.getAttribute('aria-label') === bigPanel.querySelector('.meta').textContent, String(bigPanel.getAttribute('aria-label')));
  pc._closeVehicleMap();
  const css = Array.from(pc.shadowRoot.querySelectorAll('style')).map((el) => el.textContent).join('\n');
  const el = document.createElement('style');
  el.textContent = css;
  document.head.appendChild(el);
  const rules = [...el.sheet.cssRules].filter((r) => r.selectorText);
  el.remove();
  /* The value the last rule naming that selector gives, as the cascade would. */
  const prop = (sel, name) => rules
    .filter((r) => r.selectorText.split(',').map((x) => x.trim()).indexOf(sel) >= 0)
    .map((r) => r.style.getPropertyValue(name).trim())
    .filter(Boolean)
    .pop() || '';
  check('Leaflet’s attribution sits in the inline map’s bottom-right corner',
    prop('.journey-plan .j-map .leaflet-bottom', 'position') === 'absolute'
    && /^0(px)?$/.test(prop('.journey-plan .j-map .leaflet-bottom', 'bottom'))
    && /^0(px)?$/.test(prop('.journey-plan .j-map .leaflet-right', 'right'))
    && prop('.journey-plan .j-map .leaflet-right .leaflet-control', 'float') === 'right',
    JSON.stringify([prop('.journey-plan .j-map .leaflet-bottom', 'position'), prop('.journey-plan .j-map .leaflet-bottom', 'bottom')]));
  check('suggestions and the look-ahead are single rows',
    prop('.plan .suggest', 'flex-direction') === 'row' && prop('.plan .horizon', 'flex-direction') === 'row'
    && !rules.some((r) => /\.horizon-bar|\.horizon \.chips/.test(r.selectorText)));
  pc.remove();
  check('leaving the view removes the inline map', made[1].removed);
  globalThis.requestAnimationFrame = prevRaf;
}

/* Transitous itineraries, its fetch, the index fetch and the hop clip. */
{
  const keep = { transitousFetch: Lib.transitousFetch, fetchBytes: Lib._fetchIndexBytes };
  const asked = [];
  Lib.transitousFetch = async (path, params) => { asked.push(params); return { itineraries: [] }; };
  await Lib.transitousPlan({ name: 'A', lat: 47.5, lon: 19.0 }, { name: 'B', lat: 47.4, lon: 19.1 }, {});
  check('a Transitous journey asks for 12 itineraries by default',
    asked.length === 1 && asked[0].numItineraries === '12', JSON.stringify(asked));
  /* The plan for now shows one: searching on for more, hours past the
     look-ahead, only made it slow. The look-ahead stays whole. */
  asked.length = 0;
  await Lib.planJourney(IX, '', { name: 'A', lat: 47.5, lon: 19.0 }, { name: 'B', lat: 47.4, lon: 19.1 }, null, { minutesAfter: 180 });
  check('the plan for now asks Transitous for no more than it needs',
    asked.length === 1 && asked[0].numItineraries === '5' && asked[0].searchWindow === '10800', JSON.stringify(asked));
  Lib.transitousFetch = keep.transitousFetch;
  const prevFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => [], arrayBuffer: async () => new TextEncoder().encode('{}').buffer };
  };
  try {
    await Lib.transitousFetch('/api/v1/geocode', { text: 'x' });
    await Lib._fetchIndexBytes('http://x/volan-index.json.gz');
  } finally {
    globalThis.fetch = prevFetch;
  }
  const headers = (sent[0] && sent[0].init && sent[0].init.headers) || {};
  check('a Transitous fetch goes to api.transitous.org',
    !!sent[0] && sent[0].url === 'https://api.transitous.org/api/v1/geocode?text=x', sent[0] && sent[0].url);
  check('a Transitous fetch sends no User-Agent of its own',
    sent.length === 2 && !Object.keys(headers).some((h) => /user-agent/i.test(h)) && headers.Accept === 'application/json',
    JSON.stringify(headers));
  check('a Transitous fetch sends the page origin as Referer, whatever the page policy',
    !!sent[0] && sent[0].init.referrerPolicy === 'origin', JSON.stringify(sent[0] && sent[0].init));
  check('an index fetch revalidates instead of bypassing the HTTP cache',
    sent[1] && sent[1].init.cache === 'no-cache', JSON.stringify(sent[1] && sent[1].init));
  const viaBytes = [];
  Lib._fetchIndexBytes = async (url) => { viaBytes.push(url); return { status: 404, bytes: null }; };
  await Lib._loadMavIndex('http://x/mav-index.json.gz');
  await Lib._loadGtfsIndex('http://x/city-index.json.gz', 'errCityHttp', 'errCityGunzip').catch(() => null);
  Lib._fetchIndexBytes = keep.fetchBytes;
  check('both index loaders go through that fetch', viaBytes.length === 2, JSON.stringify(viaBytes));
  const full = [[47.5144, 19.0469], [47.469814, 19.082997], [47.452218, 19.09187], [47.4330, 19.1050]];
  const tram = Lib.clipRideShape(full, [47.469814, 19.082997], [47.452218, 19.09187], { vehicle: 'tram', label: '2B' });
  const ferry = Lib.clipRideShape(full, [47.469814, 19.082997], [47.452218, 19.09187], { vehicle: 'ferry', label: 'D11' });
  check('a tram’s hop map keeps the published line, a ferry’s is cut to the hop',
    tram.length === full.length && ferry.length === 2 && ferry[0][0] === 47.469814 && ferry[1][0] === 47.452218,
    JSON.stringify({ tram: tram.length, ferry }));
}

/* Fourth review: hop card and editor. */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (el) => {
  for (let i = 0; i < 100 && el._reloadActive; i++) await wait(10);
};
{
  /* Every FUTÁR board failing is an error, not an empty timetable; one
     pole failing still leaves the others. */
  const keep = { departureBoard: Lib.departureBoard, originPoles: Lib.originPoles };
  const now = Math.floor(Date.now() / 1000);
  const good = { data: {
    entry: { stopTimes: [{ tripId: 'T1', departureTime: now + 300 }] },
    references: { trips: { T1: { routeId: 'R1', tripHeadsign: 'Zugló' } }, routes: { R1: { id: 'R1', shortName: '7', type: 'BUS' } }, stops: {} },
  } };
  Lib.originPoles = async () => ['P1', 'P2'];
  Lib.departureBoard = async () => { throw new Error('BKK HTTP 401'); };
  const dest = { key: 'zugló', name: 'Zugló' };
  let thrown = null;
  try {
    await Lib.departures(IX, 'revoked', 'BKK_F1', ['R1'], dest, { mode: 'bkk', minutesAfter: 60, cache: {} });
  } catch (err) { thrown = err; }
  let mavThrown = null;
  try {
    await Lib.departures(IX, 'revoked', 'BKK_005510017', ['R1'], dest, { mode: 'mav', minutesAfter: 60, cache: {} });
  } catch (err) { mavThrown = err; }
  Lib.departureBoard = async (_k, pid) => {
    if (pid === 'P1') throw new Error('BKK timeout');
    return good;
  };
  const partial = await Lib.departures(IX, 'k', 'BKK_F1', ['R1'], dest, { mode: 'bkk', minutesAfter: 60, cache: {} });
  Object.assign(Lib, keep);
  check('every failed FUTÁR board rejects departures() with the first error (bkk and mav)',
    !!thrown && thrown.message === 'BKK HTTP 401' && !!mavThrown && mavThrown.message === 'BKK HTTP 401',
    JSON.stringify({ bkk: thrown && thrown.message, mav: mavThrown && mavThrown.message }));
  check('one failed pole still returns the other pole\'s rows',
    partial.length === 1 && partial[0].tripId === 'T1', JSON.stringify(partial.map((r) => r.tripId)));
}
{
  /* The shared board cache keeps a card key apart from the integration. */
  const keepFetch = Lib.fetch;
  Lib._boards.clear();
  Lib._boardInflight.clear();
  const calls = [];
  Lib.fetch = async (apiKey) => {
    calls.push(apiKey);
    if (apiKey === 'revoked') throw new Error('BKK HTTP 401');
    return { data: { entry: { stopTimes: [] } } };
  };
  await Lib.departureBoard('', 'S9', 60);
  let err = null;
  try { await Lib.departureBoard('revoked', 'S9', 60); } catch (e) { err = e; }
  await Lib.departureBoard('', 'S9', 60);
  await Lib.departureBoard('good', 'S9', 60);
  Lib.fetch = keepFetch;
  Lib._boards.clear();
  check('a card with its own key never gets the board fetched with another key or the integration',
    JSON.stringify(calls) === JSON.stringify(['', 'revoked', 'good']) && !!err && /401/.test(err.message),
    JSON.stringify({ calls, err: err && err.message }));
}
{
  /* The card shows that error, and still fills the board from Transitous. */
  const keep = { departures: Lib.departures, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty };
  const now = Math.floor(Date.now() / 1000);
  Lib.departures = async () => { throw new Error('BKK HTTP 401'); };
  Lib.fillTransitousIfEmpty = async () => [{
    tripId: 'motis:1', label: '7', vehicle: 'bus', rawType: 'BUS', head: 'Zugló', dep: now + 300, sched: now + 300,
  }];
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  c.setConfig({ language: 'hu', apiKey: 'revoked', stopId: 'BKK_F1', stopName: 'Fő tér', destKey: 'zugló', destName: 'Zugló', routeIds: [] });
  await settle(c);
  const errEl = c.shadowRoot.querySelector('.err');
  check('a failed FUTÁR board shows its error, with Transitous rows under it',
    !!errEl && errEl.textContent.includes('BKK HTTP 401') && errEl.style.display !== 'none'
    && c.shadowRoot.querySelectorAll('tr').length === 1 && !c.shadowRoot.innerHTML.includes('Nincs közelgő indulás'),
    JSON.stringify({ err: errEl && errEl.textContent, rows: c.shadowRoot.querySelectorAll('tr').length }));
  c.remove();
  Object.assign(Lib, keep);
}
{
  /* A new pair drops the old pair's rows, even when its first fetch fails. */
  const keep = { departures: Lib.departures, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty };
  const now = Math.floor(Date.now() / 1000);
  let fail = false;
  Lib.departures = async () => {
    if (fail) throw new Error('BKK timeout');
    return [{ tripId: 'BKK_A1', label: '7', vehicle: 'bus', rawType: 'BUS', head: 'Zugló', dep: now + 300, sched: now + 300 }];
  };
  Lib.fillTransitousIfEmpty = async (rows) => rows || [];
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  c.setConfig({ language: 'hu', apiKey: 'k', stopId: 'BKK_F1', stopName: 'Fő tér', destKey: 'zugló', destName: 'Zugló', routeIds: [] });
  await settle(c);
  const before = c.shadowRoot.querySelectorAll('tr').length;
  fail = true;
  c.setConfig({ language: 'hu', apiKey: 'k', stopId: 'BKK_F2', stopName: 'Astoria', destKey: 'óbuda', destName: 'Óbuda', routeIds: [] });
  await settle(c);
  const head = c.shadowRoot.querySelector('.head').textContent;
  check('a new pair whose first fetch fails shows no rows of the old pair',
    before === 1 && c.shadowRoot.querySelectorAll('tr').length === 0 && (c._rawRows || []).length === 0
    && head.includes('Astoria') && c.shadowRoot.querySelector('.err').textContent.includes('BKK timeout'),
    JSON.stringify({ before, after: c.shadowRoot.querySelectorAll('tr').length, head }));
  c.remove();
  Object.assign(Lib, keep);
}
{
  /* Opening the editor keeps the configured routes; a card without any
     gets them filled in. */
  const keep = { reachableDests: Lib.reachableDests };
  Lib.reachableDests = async () => ({
    dests: [{ key: 'zugló', name: 'Zugló' }], destRoutes: { zugló: ['BKK_NIGHT'] },
  });
  const hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } } };
  const open = async (routeIds) => {
    const ed = document.createElement('hungarian-transport-card-editor');
    document.body.appendChild(ed);
    ed._probeKey = () => {};
    const emitted = [];
    ed.addEventListener('config-changed', (ev) => emitted.push(ev.detail.config));
    ed.hass = hass;
    ed.setConfig({ language: 'hu', stopId: 'BKK_F1', stopName: 'Fő tér', destKey: 'zugló', destName: 'Zugló', routeIds });
    await wait(20);
    ed.remove();
    return emitted;
  };
  const configured = await open(['BKK_7', 'BKK_9']);
  const bare = await open([]);
  Object.assign(Lib, keep);
  Lib._hass = null;
  check('opening the editor does not rewrite a card\'s routes with the ones running now',
    configured.length === 0, JSON.stringify(configured.map((c) => c.routeIds)));
  check('a card without routes gets the reachable ones',
    bare.length === 1 && JSON.stringify(bare[0].routeIds) === '["BKK_NIGHT"]', JSON.stringify(bare.map((c) => c.routeIds)));
}
{
  /* The editor's "A → B" title follows the next pair; a typed one stays. */
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  let last = null;
  ed.addEventListener('config-changed', (ev) => { last = ev.detail.config; });
  ed.setConfig({ language: 'hu', stopId: 'A1', stopName: 'Alfa', destKey: 'béta', destName: 'Béta', name: 'Alfa → Béta', routeIds: ['R'] });
  ed._pickStop({ key: 'gamma', name: 'Gamma' }, 'dest');
  const sameOrigin = last.name;
  ed.setConfig(last);
  ed._pickStop({ id: 'D1', name: 'Delta' }, 'origin');
  ed.setConfig(last);
  const afterOrigin = last.name;
  ed._pickStop({ key: 'eps', name: 'Epszilon' }, 'dest');
  const newPair = last.name;
  ed.setConfig(Object.assign({}, last, { name: 'Munkába' }));
  ed._pickStop({ key: 'zeta', name: 'Zéta' }, 'dest');
  const typed = last.name;
  ed.remove();
  check('the auto title follows a new destination and a new pair, a typed title stays',
    sameOrigin === 'Alfa → Gamma' && afterOrigin === 'Alfa → Gamma' && newPair === 'Delta → Epszilon' && typed === 'Munkába',
    JSON.stringify({ sameOrigin, afterOrigin, newPair, typed }));
}
{
  /* Volán and city editors do not copy a sibling card's key in. */
  const keep = { apiKeyFromDashboard: Lib.apiKeyFromDashboard, searchStops: Lib.searchStops };
  let asked = 0;
  Lib.apiKeyFromDashboard = async () => { asked += 1; return 'sibling-key'; };
  Lib.searchStops = async () => [];
  const make = async (cfg) => {
    const ed = document.createElement('hungarian-transport-card-editor');
    document.body.appendChild(ed);
    ed._probeKey = async () => {};
    ed._loadDests = async () => {};
    ed.setConfig(cfg);
    ed.hass = { states: {}, language: 'hu', connection: {} };
    await ed._search('Győr', 'origin');
    await wait(5);
    ed.remove();
    return { saved: ed._config.apiKey, used: ed._apiKey() };
  };
  const volanKey = (await make({ language: 'hu', volan: true })).used;
  const helyiKey = (await make({ language: 'hu', helyi: true, city: 'gyor' })).used;
  const volanAsked = asked;
  const bkk = await make({ language: 'hu' });
  Object.assign(Lib, keep);
  Lib._hass = null;
  check('a Volán or city editor never borrows a sibling card\'s API key',
    volanAsked === 0 && !volanKey && !helyiKey, JSON.stringify({ volanAsked, volanKey, helyiKey }));
  /* A card-level key is deprecated: the sibling's key serves the editor's
     lookups but is not copied into the new card's YAML. */
  check('a BKK editor borrows it for its lookups without saving it into the card',
    bkk.used === 'sibling-key' && !bkk.saved, JSON.stringify({ used: !!bkk.used, saved: !!bkk.saved }));
}
{
  const IX = indexes();
  /* The banner is worded at paint: a language switch rewords it. */
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ language: 'auto', stopId: 'BKK_F00001', stopName: 'Keleti', destKey: 'blaha', destName: 'Blaha' });
  await settle(c);
  const hu = c.shadowRoot.querySelector('.err').textContent;
  c.hass = { states: {}, language: 'en', services: {} };
  const en = c.shadowRoot.querySelector('.err').textContent;
  c.remove();
  check('the error banner follows a language change',
    hu.startsWith('Nincs BKK kulcs') && en.startsWith('No BKK key'), JSON.stringify({ hu, en }));

  IX.city = async () => ({ ops: [{ id: 'gyor', name: 'Győr' }] });
  const ed = document.createElement('hungarian-transport-card-editor');
  ed._ctx.indexes = () => IX;
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  ed.setConfig({ language: 'hu', helyi: true });
  await wait(5);
  const huCity = ed._el('city').options[0].textContent;
  ed._error(Object.assign(new Error('no key'), { i18nKey: 'errNoApiKey' }));
  const huErr = ed._el('err').textContent;
  ed.setConfig({ language: 'en', helyi: true });
  await wait(5);
  const enCity = ed._el('city').options[0].textContent;
  const enErr = ed._el('err').textContent;
  ed.remove();
  check('the editor rewords the city placeholder and its error after a language switch',
    huCity === 'Válassz várost' && enCity === 'Pick a city'
    && huErr.startsWith('Nincs BKK kulcs') && enErr.startsWith('No BKK key'),
    JSON.stringify({ huCity, enCity, huErr, enErr }));
}
{
  /* The open map: footer state kept across polls, the vehicle placed once
     GPS shows up for a row whose ids changed, no fitBounds after a close,
     focus on the close button and back on the row's button. */
  const made = [];
  let removed = false;
  let fitAfterRemove = 0;
  const layer = (pt) => ({
    pt, addTo() { return this; }, setLatLng(p) { this.pt = p; }, setIcon(i) { this.icon = i; }, redraw() {},
    getLatLng() { return this.pt ? { lat: this.pt[0], lng: this.pt[1] } : null; },
  });
  const fakeMap = {
    setView() { return this; }, invalidateSize() {}, removeLayer() {}, on() {},
    fitBounds() { if (removed) fitAfterRemove += 1; },
    remove() { removed = true; },
  };
  const fakeL = {
    map: () => { removed = false; return fakeMap; },
    tileLayer: () => layer(), divIcon: (o) => o, polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
    marker: (pt, o) => {
      const m = Object.assign(layer(pt), { html: (o.icon && o.icon.html) || '' });
      made.push(m);
      return m;
    },
  };
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const c = document.createElement('hungarian-transport-card');
  c._reloadSafe = () => {};
  document.body.appendChild(c);
  c.setConfig({ language: 'hu', stopId: 'BKK_F1', stopName: 'Fő tér', destKey: 'zugló', destName: 'Zugló', routeIds: [] });
  c._ensureLeaflet = async () => fakeL;
  c._loadRowMapShape = async () => ({
    shape: [[47.57, 19.12], [47.51, 19.08]], approx: true, board: [47.57, 19.12], alight: [47.51, 19.08],
  });
  const now = Math.floor(Date.now() / 1000);
  const row = {
    label: '7', headsign: 'Zugló', tripId: 'elvira:77', depTs: now + 300, schedTs: now + 300,
    attime: '10:05', predicted_attime: '10:05', color: '009EE3', textcolor: 'ffffff', icon: 'mdi:bus', hasGps: false,
  };
  c._rows = [row];
  c._paint();
  c.shadowRoot.querySelector('.map-open').focus();
  const hadFocus = c.shadowRoot.activeElement && c.shadowRoot.activeElement.classList.contains('map-open');
  await c._openVehicleMap(c._shownRows[0]);
  const closeBtn = document.querySelector('.ht-map-overlay .ht-map-close');
  const focusedClose = document.activeElement === closeBtn;
  const foot = () => document.querySelector('.ht-map-overlay .ht-map-foot').textContent;
  const opened = foot();
  const noVehicle = !made.some((m) => m.html.includes('ht-veh-dot'));
  /* A poll: the ELVIRA row now carries the FUTÁR trip id, a vehicle id and GPS. */
  c._rows = [Object.assign({}, row, { tripId: 'BKK_77', vehicleId: 'V1', hasGps: true, lat: 47.55, lon: 19.1 })];
  c._paint();
  c._syncOpenMap();
  const veh = made.find((m) => m.html.includes('ht-veh-dot'));
  const placedAt = veh && veh.pt.slice();
  const synced = foot();
  c._rows = [Object.assign({}, c._rows[0], { lat: 47.56, lon: 19.11 })];
  c._syncOpenMap();
  const moved = veh && veh.pt[0] === 47.56;
  c._closeVehicleMap();
  const backOnRow = c.shadowRoot.activeElement && c.shadowRoot.activeElement.classList.contains('map-open');
  check('the open map keeps its "approximate line" footer when GPS arrives',
    opened.startsWith('Közelítő vonal') && synced.startsWith('Közelítő vonal') && synced.includes('Élő pozíció'),
    JSON.stringify({ opened, synced }));
  check('a vehicle that gets GPS after the map opened is placed, and followed, though its ids changed',
    noVehicle && !!placedAt && placedAt[0] === 47.55 && moved, JSON.stringify({ noVehicle, placedAt, now: veh && veh.pt }));
  check('the map moves focus to its close button and back to the row\'s map button',
    hadFocus && focusedClose && backOnRow, JSON.stringify({ hadFocus, focusedClose, backOnRow }));
  await c._openVehicleMap(c._shownRows[0]);
  /* The window covers the page: it has a name, and Tab goes round inside it
     (the fake map's container and zoom link stand in for Leaflet's). */
  const canvas = document.querySelector('.ht-map-overlay .ht-map-canvas');
  canvas.tabIndex = 0;
  canvas.innerHTML = '<a href="#">+</a>';
  const tab = (shiftKey) => {
    const ev = new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true });
    document.dispatchEvent(ev);
    return (ev.defaultPrevented ? '' : 'native:') + document.activeElement.tagName;
  };
  const windowName = document.querySelector('.ht-map-panel').getAttribute('aria-label');
  const mapTabs = [tab(true), tab(true), tab(false)];
  document.querySelector('.ht-map-overlay .ht-map-close').blur();
  mapTabs.push(tab(false));
  check('the map window has a name and keeps Tab inside',
    windowName === '7 → Zugló' && mapTabs.join() === 'A,native:A,BUTTON,BUTTON', JSON.stringify({ windowName, mapTabs }));
  c._closeVehicleMap();
  await wait(120);
  check('a map closed right after it opened is not fitted any more', removed && fitAfterRemove === 0,
    JSON.stringify({ removed, fitAfterRemove }));
  c._showMapNotice('Nincs adat');
  const ok = document.querySelector('.ht-map-notice button');
  const okFocused = document.activeElement === ok;
  const noticeTabs = [tab(false), tab(true)];
  check('the map notice has a name and keeps Tab inside',
    document.querySelector('.ht-map-notice').getAttribute('aria-label') === 'Nincs adat' && noticeTabs.join() === 'BUTTON,BUTTON',
    JSON.stringify(noticeTabs));
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
  check('the map notice takes focus and closes on Escape',
    okFocused && !document.querySelector('.ht-map-overlay'), JSON.stringify({ okFocused }));
  c.remove();
  globalThis.requestAnimationFrame = prevRaf;
}
{
  /* A card that is built but not on the page holds no gate slot, does not
     tick and does not fetch; attaching it starts all three. */
  const gate0 = Lib._gateCards;
  const c = document.createElement('hungarian-transport-card');
  let reloads = 0;
  c._reload = async () => { reloads += 1; };
  c.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa' });
  await wait(5);
  const idle = { gate: Lib._gateCards - gate0, tick: c._tick !== null, reloads };
  document.body.appendChild(c);
  await wait(5);
  const live = { gate: Lib._gateCards - gate0, tick: c._tick !== null, reloads };
  c.remove();
  check('setConfig on a detached card waits for connectedCallback',
    idle.gate === 0 && !idle.tick && idle.reloads === 0 && live.gate === 1 && live.tick && live.reloads === 1
    && Lib._gateCards === gate0, JSON.stringify({ idle, live }));
}
{
  /* Index overrides belong to the card or editor using them. */
  const keep = { _indexCached: Lib._indexCached, departures: Lib.departures, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty };
  const urls = [];
  Lib._indexCached = (url) => { urls.push(url); return Promise.resolve({ ops: [] }); };
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  /* Each card / editor hands its own index resolver (its context, lib/context.js) to the lib (J-2):
     the module-wide default is never switched by a card, so it stays on the bundled index meanwhile. */
  ed.setConfig({ language: 'hu', volan: true, volanIndex: 'https://example.invalid/editor-volan.json.gz' });
  ed._ctx.indexes().volan();
  Lib.indexResolver().volan();
  ed.setConfig({ language: 'hu', volan: true });
  ed._ctx.indexes().volan();
  ed.remove();
  /* like the real departures(): the index through the resolver the card hands in */
  Lib.departures = async function departuresStub(ix) { ix.volan(); return []; };
  Lib.fillTransitousIfEmpty = async (rows) => rows || [];
  const runCard = async (extra) => {
    const c = document.createElement('hungarian-transport-card');
    c._reloadSafe = () => {};
    document.body.appendChild(c);
    c.setConfig(Object.assign({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa' }, extra));
    await c._reload();
    c.remove();
  };
  await runCard({ volanIndex: 'https://example.invalid/card-volan.json.gz' });
  await runCard({});
  Object.assign(Lib, keep);
  check('a card or editor without its own index URL is back on the bundled index',
    urls.length === 5 && urls[0].includes('editor-volan') && urls[1].includes('/volan-index.json.gz')
    && urls[2].includes('/volan-index.json.gz')
    && urls[3].includes('card-volan') && urls[4].includes('/volan-index.json.gz'),
    JSON.stringify(urls));
}
{
  /* The reason of a failed call, as home-assistant-js-websocket and HA give it. */
  const reasonOf = (e) => (typeof Lib.elviraErrText === 'function' ? Lib.elviraErrText(e) : String(e));
  const texts = [
    reasonOf({ type: 'result', success: false, error: { code: 3, message: 'Connection lost' } }),
    reasonOf(3),
    reasonOf(new Error('unavailable')),
    reasonOf({ code: 'home_assistant_error', message: 'Timeout' }),
    reasonOf({ error: { code: 'unknown_error' } }),
    reasonOf({}),
  ];
  check('a failed ELVIRA call\'s reason is readable text',
    JSON.stringify(texts) === JSON.stringify(['Connection lost', 'Connection lost', 'unavailable', 'Timeout', 'unknown_error', '']),
    JSON.stringify(texts));
  /* FUTÁR through the integration reads the same rejections. */
  const keepHass = Lib._hass;
  const banners = [];
  for (const rej of [{ type: 'result', success: false, error: { code: 3, message: 'Connection lost' } }, 3, {}, new Error('BKK timeout')]) {
    Lib._hass = { states: {}, services: { hungarian_transport: { futar: {} } }, connection: { sendMessagePromise: async () => { throw rej; } } };
    try {
      await Lib._fetchViaIntegration('arrivals-and-departures-for-stop.json', { stopId: 'BKK_F1' });
      banners.push('resolved');
    } catch (e) {
      banners.push(e.message);
    }
  }
  Lib._hass = keepHass;
  check('a FUTÁR call the websocket rejected says why, not "BKK [object Object]" or "BKK 3"',
    JSON.stringify(banners) === JSON.stringify(['BKK Connection lost', 'BKK Connection lost', 'BKK connection lost', 'BKK timeout']),
    JSON.stringify(banners));
}
{
  /* One scan of hass.states per change, and one pattern per row. */
  let scans = 0;
  const target = {
    'sensor.x': { attributes: { vehicles: [
      { lat: 47.2, lon: 18.6, trip: { tripShortName: '861 BALATON' } },
      { lat: 47.3, lon: 18.7, trip: { tripShortName: '9724 személyvonat' } },
      { lat: 47.4, lon: 18.8, trip: { tripShortName: '2000 TÓPART' } },
    ] } },
  };
  const states = new Proxy(target, { ownKeys(tgt) { scans += 1; return Reflect.ownKeys(tgt); } });
  const hass = { states };
  const RealRegExp = globalThis.RegExp;
  let patterns = 0;
  globalThis.RegExp = class extends RealRegExp {
    constructor(...args) { super(...args); patterns += 1; }
  };
  let rows;
  for (let i = 0; i < 4; i++) {
    rows = [
      { label: 'BALATON', trainNumber: '861', tripId: 'elvira:1' },
      { label: 'TÓPART', trainNumber: '', tripId: 'elvira:2' },
    ];
    Lib.enrichFromHass(hass, rows);
  }
  globalThis.RegExp = RealRegExp;
  const fresh = Lib.collectHassVehicles({ states: Object.assign({}, target) });
  check('enrichFromHass scans hass.states once per states object and builds one pattern per row',
    scans === 1 && patterns === 4 * 2 && rows[0].lat === 47.2 && rows[1].lat === 47.4 && fresh.length === 3,
    JSON.stringify({ scans, patterns, lat: rows.map((r) => r.lat) }));
}
{
  /* Back after a short tab switch the poll picks up; after a long one, a run. */
  const keep = { departures: Lib.departures, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty };
  const now = Math.floor(Date.now() / 1000);
  let runs = 0;
  /* Cards left on the page by earlier checks hear the same events. */
  Lib.departures = async (_ix, _k, stopId) => {
    if (stopId === 'volan_vis') runs += 1;
    return [{ tripId: 'gtfs:1', label: '700', vehicle: 'coach', rawType: 'BUS', head: 'Pápa', dep: now + 600, sched: now + 600 }];
  };
  Lib.fillTransitousIfEmpty = async (rows) => rows || [];
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu' };
  c.setConfig({ language: 'hu', volan: true, stopId: 'volan_vis', stopName: 'Győr', destKey: 'pápa', destName: 'Pápa', refresh: 60 });
  await settle(c);
  const first = runs;
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  let vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  vis = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  const stopped = c._poll === null;
  t += 10000;
  vis = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await wait(10);
  const quick = { runs: runs - first, poll: c._poll !== null, tick: c._tick !== null };
  vis = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  t += 120000;
  vis = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await settle(c);
  await wait(10);
  const long = { runs: runs - first, poll: c._poll !== null };
  Date.now = realNow;
  delete document.visibilityState;
  c.remove();
  Object.assign(Lib, keep);
  check('a short tab switch resumes the poll without a refetch, a long one refetches',
    first === 1 && stopped && quick.runs === 0 && quick.poll && quick.tick && long.runs === 1 && long.poll,
    JSON.stringify({ first, stopped, quick, long }));
}
{
  /* The loader retries a download that broke off, not a bundle that threw. */
  const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'ht-loader-eval-'));
  writeFileSync(join(dir, 'hungarian-transport.js'),
    'globalThis.__htEvalRuns = (globalThis.__htEvalRuns || 0) + 1;\n'
    + 'throw new TypeError("Cannot read properties of undefined (reading \'define\')");\n');
  copyFileSync('dist/hungarian-transport-loader.js', join(dir, 'hungarian-transport-loader.js'));
  const warns = [];
  const errors = [];
  const keepWarn = console.warn;
  const keepErr = console.error;
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  console.error = (...a) => errors.push(a.map(String).join(' '));
  await import(`${pathToFileURL(join(dir, 'hungarian-transport-loader.js')).href}?v=9.9.9`);
  for (let i = 0; i < 80 && !warns.length && !errors.length; i++) await wait(25);
  console.warn = keepWarn;
  console.error = keepErr;
  rmSync(dir, { recursive: true, force: true });
  check('the loader does not retry a bundle that threw while running',
    globalThis.__htEvalRuns === 1 && warns.length === 0 && errors.length === 1,
    JSON.stringify({ runs: globalThis.__htEvalRuns, warns, errors }));
}
{
  /* Operator themes: a picked theme paints the title band and the accent,
     `operator` follows the data source, an unknown id keeps HA's look, and
     a theme change alone does not refetch. HA's --primary-color is left
     alone: the accent goes in --ht-accent and friends. */
  const themed = document.createElement('hungarian-transport-card');
  document.body.appendChild(themed);
  themed.hass = { states: {}, language: 'hu' };
  themed.setConfig({ name: 'T', language: 'hu', theme: 'bkk' });
  const band = () => !!themed.shadowRoot.querySelector('ha-card.themed');
  const vars = () => ({
    band: band(),
    brand: themed.style.getPropertyValue('--ht-brand'),
    accent: themed.style.getPropertyValue('--ht-accent'),
    primary: themed.style.getPropertyValue('--primary-color'),
  });
  const bkk = vars();
  themed.setConfig({ name: 'T', language: 'hu', theme: 'operator', volan: true });
  const volan = themed.style.getPropertyValue('--ht-brand');
  themed.setConfig({ name: 'T', language: 'hu', theme: 'operator', helyi: true, city: 'miskolc' });
  const mvk = themed.style.getPropertyValue('--ht-brand');
  themed.setConfig({ name: 'T', language: 'hu', theme: 'operator', helyi: true, city: 'volan-gyor' });
  const town = themed.style.getPropertyValue('--ht-brand');
  /* Feeds with a look of their own since 2026-12: Székesfehérvár (also by
     its retired menetbrand key), the BKV lifts, DKV, T-Busz, Kaposbusz and
     the Dunakeszi ferry. */
  const cityBrand = (city) => {
    themed.setConfig({ name: 'T', language: 'hu', theme: 'operator', helyi: true, city });
    return themed.style.getPropertyValue('--ht-brand');
  };
  const cities = {};
  ['volan-szekesfehervar', 'szekesfehervar', 'budapest-siklo', 'budapest-libego', 'debrecen',
    'tatabanya', 'kaposvar', 'dunakeszi-komp', 'dombovar'].forEach((c) => { cities[c] = cityBrand(c); });
  themed.setConfig({ name: 'T', language: 'hu', theme: 'nincs-ilyen' });
  const none = vars();
  themed.setConfig({ name: 'T', language: 'hu', theme: 'BKK' });
  const upper = vars();
  themed.setConfig({ name: 'T', language: 'hu', theme: 'constructor' });
  const proto = vars();
  themed.remove();
  check('a theme paints the band; operator follows the source; an unknown id keeps HA',
    bkk.band && bkk.brand === '#4C0E5F' && bkk.accent === '#005FA8' && !bkk.primary
      && volan === '#F6AC00' && mvk === '#22365A' && town === '#F6AC00'
      && cities['volan-szekesfehervar'] === '#1D326B' && cities.szekesfehervar === '#1D326B'
      && cities['budapest-siklo'] === '#00316F' && cities['budapest-libego'] === '#00316F'
      && cities.debrecen === '#7CB74E' && cities.tatabanya === '#1887B0'
      && cities.kaposvar === '#6E0A11' && cities['dunakeszi-komp'] === '#092F57' && !cities.dombovar
      && !none.band && !none.brand && !none.accent,
    JSON.stringify({ bkk, volan, mvk, town, cities, none }));
  const { resolveTheme, THEMES, THEME_CSS: themeCss } = await import('./src/themes.js');
  check('a theme id is matched in any case, and Object.prototype keys are no themes',
    upper.band && upper.brand === '#4C0E5F' && !proto.band && !proto.accent
      && resolveTheme('__proto__') === null && resolveTheme('constructor') === null
      && resolveTheme('toString') === null && resolveTheme('operator', 'helyi', 'constructor') === null
      && resolveTheme(' Mav ').id === 'mav' && resolveTheme('OPERATOR', 'bkk').id === 'bkk',
    JSON.stringify({ upper, proto }));
  const { configDataKey: dataKey } = await import('./src/config.js');
  check('a theme change alone is cosmetic', dataKey({ stopId: 'a', theme: 'mav' }) === dataKey({ stopId: 'a' }));

  /* Contrast of the pairs a theme actually paints, on Home Assistant's
     default light (#fff card, #212121 text) and dark (#1c1c1c card, #e1e1e1
     text) themes: accent text on the card and a label on an accent fill at
     4.5:1, the title and its secondary text on the tinted band at 4.5:1,
     accent rings on the band and the head icons at 3:1. */
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lum = (c) => {
    const l = c.map((v) => v / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const mix = (a, b, pct) => a.map((v, i) => Math.round((v * pct + b[i] * (100 - pct)) / 100));
  const modes = {
    light: { bg: rgb('#ffffff'), text: rgb('#212121'), sec: rgb('#727272') },
    dark: { bg: rgb('#1c1c1c'), text: rgb('#e1e1e1'), sec: rgb('#9b9b9b') },
  };
  const tintPct = Number((themeCss.match(/color-mix\(in srgb, var\(--ht-brand\) (\d+)%, var\(--card-background-color/) || [])[1]);
  const probe = document.createElement('hungarian-transit-stop-card-plan');
  probe._reloadSafe = () => {};
  document.body.appendChild(probe);
  probe.hass = { states: {}, language: 'hu' };
  probe.setConfig({ language: 'hu', theme: 'bkk', stopId: 'BKK_A', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_B' });
  const planCss = [...probe.shadowRoot.querySelectorAll('style')].map((el) => el.textContent).join('\n');
  const secPct = Number((planCss.match(/var\(--secondary-text-color\) (\d+)%, var\(--primary-text-color\)\)/) || [])[1]);
  const stripePct = Number((planCss.match(/--ht-stripe: color-mix\(in srgb, var\(--primary-text-color, #000\) (\d+)%, transparent\)/) || [])[1]);
  const worst = {};
  const weak = [];
  Object.keys(THEMES).forEach((id) => {
    probe.setConfig({ language: 'hu', theme: id, stopId: 'BKK_A', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_B' });
    const get = (k) => probe.style.getPropertyValue(k).trim();
    const m = get('--ht-accent-text').match(/^color-mix\(in srgb, (#[0-9A-Fa-f]{6}) (\d+)%, var\(--primary-text-color, #[0-9A-Fa-f]{6}\)\)$/);
    if (!m || !/^#[0-9A-Fa-f]{6}$/.test(get('--ht-accent')) || !/^#[0-9A-Fa-f]{6}$/.test(get('--ht-accent-ink'))) {
      weak.push(`${id}: vars ${JSON.stringify([get('--ht-accent'), get('--ht-accent-ink'), get('--ht-accent-text')])}`);
      return;
    }
    const accent = rgb(get('--ht-accent'));
    const ink = rgb(get('--ht-accent-ink'));
    const brand = rgb(get('--ht-brand'));
    let text = Infinity;
    let nonText = Infinity;
    Object.entries(modes).forEach(([mode, c]) => {
      const tint = mix(brand, c.bg, tintPct);
      const acText = mix(rgb(m[1]), c.text, Number(m[2]));
      const headSec = mix(c.sec, c.text, secPct);
      const pairs = [
        ['accent text on the card', ratio(acText, c.bg), 4.5],
        ['label on the accent fill', ratio(ink, accent), 4.5],
        ['title on the band', ratio(c.text, tint), 4.5],
        ['secondary text on the band', ratio(headSec, tint), 4.5],
        ['accent ring on the band', ratio(acText, tint), 3],
        ['head icon on its button', ratio(headSec, mix(c.text, tint, stripePct)), 3],
      ];
      pairs.forEach(([what, r, min]) => {
        if (min > 3) text = Math.min(text, r); else nonText = Math.min(nonText, r);
        if (!(r >= min)) weak.push(`${id} ${mode}: ${what} ${r.toFixed(2)} < ${min}`);
      });
    });
    worst[id] = `${text.toFixed(2)}/${nonText.toFixed(2)}`;
  });
  probe.remove();
  check('every theme reads in light and dark mode: text and labels 4.5:1, rings and icons 3:1 (worst text/non-text per theme)',
    tintPct > 0 && secPct > 0 && stripePct > 0 && Object.keys(worst).length === Object.keys(THEMES).length && weak.length === 0,
    weak.length ? JSON.stringify(weak) : JSON.stringify(worst));

  /* The card's own CSS paints accents through the theme variables only:
     --primary-color is the unthemed fallback and nothing reads it as text,
     ring or fill directly. */
  const hopProbe = document.createElement('hungarian-transport-card');
  document.body.appendChild(hopProbe);
  hopProbe.hass = { states: {}, language: 'hu' };
  hopProbe.setConfig({ name: 'T', language: 'hu', theme: 'homm' });
  const hopCss = [...hopProbe.shadowRoot.querySelectorAll('style')].map((el) => el.textContent).join('\n');
  hopProbe.remove();
  const direct = [];
  [hopCss, planCss].forEach((css) => {
    css.replace(/(?:^|[;{\s])((?:color|background|outline|border[\w-]*|box-shadow|fill|stroke)\s*:[^;}]*var\(--primary-color\)[^;}]*)/g, (all, decl) => { direct.push(decl.trim()); return all; });
  });
  check('card CSS reads accents through --ht-ac / --ht-fill, not --primary-color',
    direct.length === 0, JSON.stringify(direct));
  const headRule = (themeCss.match(/ha-card\.themed \.head \{[^}]*\}/) || [''])[0];
  const mixBlock = themeCss.slice(themeCss.indexOf('@supports (color: color-mix('));
  check('a themed title is a tint over the card background in the HA text colour, with a plain band where color-mix is missing',
    /background: var\(--secondary-background-color/.test(headRule) && !/color-mix/.test(headRule)
      && /color: var\(--primary-text-color\)/.test(headRule)
      && /ha-card\.themed \.head \{\s*background: color-mix\(in srgb, var\(--ht-brand\) \d+%, var\(--card-background-color/.test(mixBlock)
      && /ha-card\.themed \{ --ht-ac: var\(--ht-accent-text\); \}/.test(mixBlock),
    headRule.replace(/\s+/g, ' '));

  const tEd = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(tEd);
  tEd._probeKey = () => {};
  tEd.setConfig({ language: 'hu', theme: 'mav' });
  const sel = tEd.querySelector('#theme');
  const picked = sel && sel.value;
  const emits = [];
  tEd.addEventListener('config-changed', (ev) => emits.push(ev.detail.config));
  sel.value = 'ha';
  sel.dispatchEvent(new Event('change'));
  tEd.setConfig({ language: 'hu', theme: 'BKK' });
  const upperPick = sel.value;
  tEd.remove();
  check('the editor shows the theme and drops the key for the HA default',
    picked === 'mav' && upperPick === 'bkk' && emits.length === 1 && !('theme' in emits[0])
      && sel.options.length === Object.keys(THEMES).length + 2,
    JSON.stringify({ picked, upperPick, emits }));

  /* The planner spans every operator: `operator` would paint nothing
     there, so its editor does not offer it. */
  const pEd = document.createElement('hungarian-transit-stop-card-plan-editor');
  document.body.appendChild(pEd);
  pEd._probeKey = () => {};
  pEd.hass = { states: {}, language: 'hu' };
  pEd.setConfig({ language: 'hu', theme: 'operator' });
  const pSel = pEd.querySelector('#theme');
  const pOpts = [...pSel.options].map((o) => o.value);
  const pShown = pSel.value;
  pEd.setConfig({ language: 'hu', theme: 'bahart' });
  const pBahart = pSel.value;
  pEd.remove();
  check('the planner editor does not offer the operator theme; a YAML operator shows as the HA theme',
    pOpts.indexOf('operator') < 0 && pOpts[0] === 'ha' && pOpts.length === Object.keys(THEMES).length + 1
      && pShown === 'ha' && pBahart === 'bahart',
    JSON.stringify({ pOpts, pShown, pBahart }));
}
{
  /* headerBadges: the title shares its line with the board's lines, each
     once, in its own colours, four at most then "+N"; off by default. */
  const hbNow = Math.floor(Date.now() / 1000);
  const hbRow = (label, color, min) => ({ type: 'BUS', label, headsign: 'X', depTs: hbNow + min * 60, schedTs: hbNow + min * 60, attime: '', predicted_attime: '', color, textcolor: 'FFFFFF' });
  const hb = document.createElement('hungarian-transport-card');
  document.body.appendChild(hb);
  hb.hass = { states: {}, language: 'hu' };
  hb._reloadSafe = () => {};
  hb.setConfig({ name: 'Miskolci utca → Keleti', language: 'hu' });
  hb._rows = [hbRow('70', 'E41F18', 3), hbRow('133E', '009EE3', 7), hbRow('70', 'E41F18', 14)];
  hb._paint();
  const headOf = () => hb.shadowRoot.querySelector('.head');
  const off = { badges: headOf().querySelectorAll('.badge').length, text: headOf().textContent };
  hb.setConfig({ name: 'Miskolci utca → Keleti', language: 'hu', headerBadges: true });
  hb._rows = [hbRow('70', 'E41F18', 3), hbRow('133E', '009EE3', 7), hbRow('70', 'E41F18', 14)];
  hb._paint();
  const on = {
    labels: [...headOf().querySelectorAll('.hb .badge')].map((b) => b.textContent),
    bg: headOf().querySelector('.hb .badge').style.background,
    title: headOf().querySelector('.ttl').textContent,
  };
  hb._rows = ['1', '2', '3', '4', '5', '6'].map((l, i) => hbRow(l, '2E5EA8', i + 1));
  hb._paint();
  const many = [...headOf().querySelectorAll('.hb .badge')].map((b) => b.textContent);
  hb._rows = [];
  hb._paint();
  const empty = { badges: headOf().querySelectorAll('.badge').length, flex: headOf().classList.contains('with-badges') };
  hb.remove();
  check('headerBadges: off by default; lines once, in their colours; four then +N; none on an empty board',
    off.badges === 0 && off.text === 'Miskolci utca → Keleti'
      && JSON.stringify(on.labels) === '["70","133E"]' && /rgb\(228, 31, 24\)|#e41f18/i.test(on.bg) && on.title === 'Miskolci utca → Keleti'
      && JSON.stringify(many) === '["1","2","3","4","+2"]' && empty.badges === 0 && !empty.flex,
    JSON.stringify({ off, on, many, empty }));
  const { configDataKey: hbKey, normalizeCardConfig: hbNorm } = await import('./src/config.js');
  check('headerBadges is cosmetic and YAML "true" counts',
    hbKey({ stopId: 'a', headerBadges: true }) === hbKey({ stopId: 'a' })
      && hbNorm({ headerBadges: 'true' }).headerBadges === true && hbNorm({ headerBadges: 'no' }).headerBadges === false);

  const hbEd = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(hbEd);
  hbEd._probeKey = () => {};
  hbEd.setConfig({ language: 'hu', headerBadges: true });
  const box = hbEd.querySelector('#headerBadges');
  const shown = box.checked;
  const hbEmits = [];
  hbEd.addEventListener('config-changed', (ev) => hbEmits.push(ev.detail.config));
  box.checked = false;
  box.dispatchEvent(new Event('change'));
  hbEd.remove();
  check('the editor shows headerBadges and drops the key when unticked',
    shown && hbEmits.length === 1 && !('headerBadges' in hbEmits[0]), JSON.stringify({ shown, hbEmits }));
}
{
  /* Every editor label names its control. */
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed.setConfig({ language: 'hu' });
  const labels = [...ed.querySelectorAll('label[id^=lbl]')];
  const missing = labels.filter((l) => !l.htmlFor || !ed.querySelector('#' + l.htmlFor)).map((l) => l.id);
  ed.remove();
  check('editor labels point at their fields', labels.length === 9 && missing.length === 0,
    JSON.stringify({ n: labels.length, missing }));
}

/* ---- Bugs found while shooting the user manual ---- */

/* A Volán coach's map is a coach's, not a train's; a ferry's a ferry's. */
{
  const prevL = window.L;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const layer = () => ({ addTo() { return this; }, setLatLng() {}, setIcon() {}, redraw() {} });
  window.L = {
    map: () => ({ setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} }),
    tileLayer: () => layer(),
    divIcon: (o) => o,
    marker: () => layer(),
    polyline: () => layer(),
    latLngBounds: () => ({ extend() {} }),
  };
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c._reloadSafe = () => {};
  c._loadRowMapShape = async () => ({ shape: [[47.68, 17.63], [47.33, 17.47]], board: [47.68, 17.63], alight: null });
  const head = async (language, row) => {
    c.setConfig({ language, stopId: 'volan_1', stopName: 'Győr', volan: true, routeIds: [] });
    await c._openVehicleMap(row);
    const meta = document.querySelector('.ht-map-overlay .ht-map-head .meta');
    const out = meta ? [meta.firstElementChild.textContent, meta.querySelector('.sub').textContent] : [];
    c._closeVehicleMap();
    return out;
  };
  const coach = { label: '1180', headsign: 'Pápa', vehicle: 'coach', type: 'COACH', tripId: 'gtfs:1180-1' };
  const ferry = { label: 'D12', headsign: 'Római fürdő', vehicle: 'ferry', type: 'FERRY', tripId: 'BKK_D12' };
  const huCoach = await head('hu', coach);
  const enCoach = await head('en', coach);
  check('a Volán map header shows a coach, not a train',
    huCoach[0].startsWith('\u{1F68C} ') && huCoach[1] === 'Távolsági busz'
    && enCoach[0].startsWith('\u{1F68C} ') && enCoach[1] === 'Coach',
    JSON.stringify({ huCoach, enCoach }));
  const huFerry = await head('hu', ferry);
  const enFerry = await head('en', ferry);
  check('a ferry map header shows a ferry, not a vehicle pin',
    huFerry[0].startsWith('⛴ ') && huFerry[1] === 'Hajó'
    && enFerry[0].startsWith('⛴ ') && enFerry[1] === 'Ferry',
    JSON.stringify({ huFerry, enFerry }));
  c.remove();
  window.L = prevL;
  globalThis.requestAnimationFrame = prevRaf;
}

/* The open destination field lists what can be reached as soon as it loads;
   a closed one shows no list. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  const keepReach = Lib.reachableDests;
  let release = null;
  Lib.reachableDests = () => new Promise((r) => { release = r; });
  ed.setConfig({ volan: true, language: 'hu', stopId: 'volan_1', stopName: 'Győr' });
  const box = ed.querySelector('#destHits');
  const closed = box.textContent;
  ed._el('dq').focus();
  const loadingShown = !!box && box.textContent.includes('Elérhető célok betöltése');
  release({ dests: [{ key: 'pápa', name: 'Pápa' }, { key: 'tata', name: 'Tata' }], destRoutes: {} });
  await settleTicks();
  const names = [...box.querySelectorAll('button.hit')].map((b) => b.textContent);
  check('loaded destinations replace the loading hint in the open field, and a closed one has neither',
    closed === '' && loadingShown && !ed._destsLoading && JSON.stringify(names) === '["Pápa","Tata"]'
    && !box.textContent.includes('betöltése'),
    JSON.stringify({ loadingShown, names, box: box && box.textContent }));
  Lib.reachableDests = keepReach;
  ed.remove();
}

/* fold() drops a closing "vasútállomás", so the editor's destination list
   had the station for no word of it, and past its 50 rows for its name. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  const keepReach = Lib.reachableDests;
  const dests = Array.from({ length: 60 }, (_x, i) => ({ key: `eger, ${i}. utca`, name: `Eger, ${10 + i}. utca` }))
    .concat({ key: 'eger', name: 'Eger, vasútállomás' });
  Lib.reachableDests = async () => ({ dests, destRoutes: {} });
  ed.setConfig({ volan: true, language: 'hu', stopId: 'volan_1', stopName: 'Eger, autóbusz-állomás' });
  await settleTicks();
  ed._el('dq').focus();
  const listed = (q) => {
    ed._paintDestHits(q);
    return [...ed.querySelectorAll('#destHits button.hit')].map((b) => b.textContent);
  };
  const got = ['Eger, vasútállomás', 'Eger, vasút', 'vasútállomás'].map((q) => listed(q)[0]);
  check('the editor destination list finds a town\u2019s railway station by its name and by a word of it',
    got.every((n) => n === 'Eger, vasútállomás') && listed('Eger')[0] === 'Eger, 10. utca',
    JSON.stringify(got));
  Lib.reachableDests = keepReach;
  ed.remove();
}

/* The itineraries are drawn again on each fold: a keyboard user stays on
   the row, or on the map button, and a repaint takes no focus from
   elsewhere. */
{
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'geo:47.19,18.41', stopName: 'A', destKey: 'b', destName: 'B' });
  const journey = (min) => ({ durationMin: min, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label: '7', color: '009EE3', minutes: min, from: 'A', to: 'B' }] });
  pc._rows = [];
  await showItineraries(pc, { mode: 'depart', at: Date.now() + 3600 * 1000 }, [journey(20), journey(25)]);
  pc._paint();
  const head = (i) => pc.shadowRoot.querySelectorAll('.itin-head')[i];
  const focused = () => {
    const el = pc.shadowRoot.activeElement;
    return el ? `${el.id || el.className}:${el.getAttribute('data-i') || ''}` : 'none';
  };
  const repaint = () => { pc._journeySig = ''; pc._paintJourney(); return focused(); };
  const seen = [];
  head(1).focus();
  for (let i = 0; i < 2; i++) {
    head(1).click();
    seen.push(focused(), head(1).getAttribute('aria-expanded'));
  }
  head(0).click();
  const map = pc.shadowRoot.querySelector('#pmap');
  if (map) map.focus();
  seen.push(repaint());
  if (pc.shadowRoot.activeElement) pc.shadowRoot.activeElement.blur();
  seen.push(repaint());
  check('folding an itinerary keeps the focus on its row, and a repaint on the map button',
    seen.join() === 'itin-head:1,true,itin-head:1,false,pmap:,none', seen.join());
  pc.remove();
}

/* Folding an itinerary, or opening another, right after its map was drawn
   must not leave Leaflet to throw from a removed map. The fake models
   Leaflet 1.9.4: an animated zoom ends on its own 250 ms timer, which reads
   the map pane remove() has deleted ("reading '_leaflet_pos'"), and any view
   change on a removed map throws. */
{
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const made = [];
  const thrown = [];
  const late = [];
  const layer = () => ({ addTo() { return this; }, setLatLng() {}, setIcon() {}, redraw() {} });
  const L = {
    map: (el, opts) => {
      const map = {
        opts: opts || {},
        loaded: false,
        removed: false,
        view(name, o) {
          if (this.removed) {
            late.push(name);
            throw new TypeError("Cannot read properties of undefined (reading '_leaflet_pos')");
          }
          const animated = this.loaded && this.opts.zoomAnimation !== false && !(o && o.animate === false);
          if (name !== 'invalidateSize') this.loaded = true;
          if (animated) setTimeout(() => { if (this.removed) thrown.push(name); }, 250);
        },
        setView(c, z, o) { this.view('setView', o); return this; },
        fitBounds(b, o) { this.view('fitBounds', o); return this; },
        invalidateSize() { this.view('invalidateSize', { animate: false }); return this; },
        removeLayer() {},
        remove() { this.removed = true; return this; },
        on() {},
      };
      made.push(map);
      return map;
    },
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts, extend() {} }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'geo:47.19,18.41', stopName: 'A', destKey: 'b', destName: 'B' });
  const ride = (minutes) => ({ walk: false, label: '7', color: '009EE3', minutes, from: 'A', to: 'B', shape: [[47.5, 19.0], [47.52, 19.05]] });
  const journey = (min) => ({ durationMin: min, transfers: 0, walkMin: 0, waitMin: 0, legs: [ride(min)] });
  pc._rows = [];
  await showItineraries(pc, { mode: 'depart', at: Date.now() + 3600 * 1000 }, [journey(20), journey(25)]);
  pc._paint();
  await settleTicks();
  const first = made[0];
  const heads = () => pc.shadowRoot.querySelectorAll('.itin-head');
  heads()[0].click();
  heads()[1].click();
  await settleTicks();
  await new Promise((r) => setTimeout(r, 320));
  check('folding an itinerary, or opening another, right after its map was drawn throws nothing',
    made.length === 2 && first.removed && !made[1].removed && pc._plannerMap === made[1]
    && thrown.length === 0 && late.length === 0,
    JSON.stringify({ maps: made.length, thrown, late }));
  check('the inline map never animates a zoom', made.every((m) => m.opts.zoomAnimation === false),
    JSON.stringify(made.map((m) => m.opts.zoomAnimation)));

  await pc._openJourneyMap();
  pc._closeVehicleMap();
  pc._loadRowMapShape = async () => ({ shape: [[47.5, 19.0], [47.52, 19.05]], board: [47.5, 19.0], alight: null });
  await pc._openVehicleMap({ label: '7', headsign: 'B', color: '009EE3', tripId: 'BKK_T7' });
  pc._closeVehicleMap();
  await new Promise((r) => setTimeout(r, 320));
  check('closing the journey or a vehicle map right after it opened throws nothing',
    made.length === 4 && made[2].removed && made[3].removed && thrown.length === 0 && late.length === 0,
    JSON.stringify({ maps: made.length, thrown, late }));
  pc.remove();
  globalThis.requestAnimationFrame = prevRaf;
}

/* J-2: the index overrides (volanIndex / cityIndex / mavIndex) belong to ONE card. Two editors search
   at the same time, only one of them with its own Volán index; the search reads the index again after
   a Transitous round trip, i.e. after an await, when the other card has already run its own lookup. */
{
  const keep = { fetchIdx: Lib._fetchIndexBytes, geo: Lib.transitousGeocode };
  const asked = [];
  Lib._fetchIndexBytes = async (url) => { asked.push(String(url)); return { status: 404, bytes: null }; };
  const gates = [];
  Lib.transitousGeocode = () => { const d = deferred(); gates.push(d); return d.p; };
  const mk = (extra) => {
    const ed = document.createElement('hungarian-transport-card-editor');
    document.body.appendChild(ed);
    ed.hass = { states: {}, language: 'hu' };
    ed._probeKey = () => {};
    ed._loadDests = async () => {};
    ed._fillKey = async () => {};
    ed.setConfig({ language: 'hu', volan: true, ...extra });
    return ed;
  };
  const own = 'https://a.invalid/own/volan-index.json.gz';
  const a = mk({ volanIndex: own });
  const b = mk({});
  const runA = a._search('Győr', 'origin');
  await tick();
  const runB = b._search('Pápa', 'origin');
  await tick();
  gates.forEach((g) => g.resolve([]));
  await tick();
  gates.forEach((g) => g.resolve([]));
  await Promise.all([runA, runB]);
  const volanAsked = asked.filter((u) => /volan-index\.json\.gz/.test(u));
  const ownAsked = volanAsked.filter((u) => u.startsWith(own));
  const bundledAsked = volanAsked.filter((u) => !u.startsWith(own));
  check('an index override stays with its own card across awaits (two editors, one override)',
    ownAsked.length >= 2 && ownAsked.length === bundledAsked.length,
    JSON.stringify({ own: ownAsked.length, bundled: bundledAsked.length, gates: gates.length }));
  a.remove();
  b.remove();
  Lib._fetchIndexBytes = keep.fetchIdx;
  Lib.transitousGeocode = keep.geo;
}

/* O-1: a favourite whose name is not text in the YAML (`name: 1234`) must not break the editor. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  let thrown = null;
  try {
    ed.setConfig({ language: 'hu', favorites: [{ id: 'BKK_F1', name: 1234 }, { id: 'BKK_F2', name: 'Deák tér / M1' }] });
    ed._paintFav();
  } catch (err) { thrown = String(err && err.message || err); }
  const chips = Array.from(ed._el('fav') ? ed._el('fav').querySelectorAll('button.chip') : []).map((b) => b.textContent);
  check('a non-text favourite name (name: 1234) paints as text, nothing throws',
    thrown === null && chips[0] === '1234' && chips[1] === 'Deák tér', JSON.stringify({ thrown, chips }));
  ed.remove();
}

/* J-3: a BKK key in the card YAML is deprecated (it travels in the request URL and any logged-in Home
   Assistant user can read it from lovelace/config). It still works; the card warns once per page,
   without the key in the text, and the editor says so next to the field. */
{
  const secret = 'deadbeef-1111-2222-3333-cafebabe0000';
  const warns = [];
  const keepWarn = console.warn;
  console.warn = (...args) => { warns.push(args.map(String).join(' ')); };
  Lib._warnedCardKey = false;
  const mkCard = (extra) => {
    const c = document.createElement('hungarian-transport-card');
    c._reloadSafe = () => {};
    c.setConfig(Object.assign({ language: 'hu', stopId: 'BKK_F01', stopName: 'Deák tér' }, extra));
    return c;
  };
  mkCard({ apiKey: secret });
  mkCard({ apiKey: secret });
  mkCard({});
  console.warn = keepWarn;
  const mine = warns.filter((w) => /apiKey/.test(w) && /deprecated/i.test(w));
  check('a card-level apiKey warns once per page that it is deprecated, without the key itself',
    mine.length === 1 && !warns.some((w) => w.includes(secret)), JSON.stringify({ n: mine.length, any: warns.length }));
  check('the card-level apiKey still reaches the card (no behaviour change)',
    mkCard({ apiKey: secret })._config.apiKey === secret);

  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  ed._fillKey = async () => {};
  ed.setConfig({ language: 'hu', apiKey: secret });
  const note = ed._el('apiKeyDeprecatedWrap');
  const shownWithKey = !!note && note.style.display !== 'none' && /elavult/i.test(ed._el('apiKeyDeprecated').textContent);
  ed.setConfig({ language: 'hu' });
  const hiddenWithout = !!note && note.style.display === 'none';
  ed.setConfig({ language: 'en', apiKey: secret });
  const english = /deprecated/i.test(ed._el('apiKeyDeprecated').textContent);
  check('the editor marks a card-level key as deprecated (hu/en), and only when the card has one',
    shownWithKey && hiddenWithout && english && !ed._el('apiKeyDeprecated').textContent.includes(secret),
    JSON.stringify({ shownWithKey, hiddenWithout, english }));
  /* The note follows the YAML key in every mode: a Volán or city card does
     not use the key, but its config still holds it. */
  const shown = () => note.style.display !== 'none' && !!ed._el('apiKeyDeprecated').textContent;
  ed.setConfig({ language: 'hu', apiKey: secret });
  const bkkShown = shown();
  ed.setConfig({ language: 'hu', apiKey: secret, volan: true });
  const volanShown = shown();
  ed.setConfig({ language: 'hu', volan: true });
  const volanHidden = !shown();
  ed.setConfig({ language: 'hu', apiKey: secret, helyi: true, city: 'gyor' });
  const helyiShown = shown();
  ed.setConfig({ language: 'hu', helyi: true, city: 'gyor' });
  const helyiHidden = !shown();
  ed.remove();
  const opened = (cfg) => {
    const e = document.createElement('hungarian-transport-card-editor');
    document.body.appendChild(e);
    e.hass = { states: {}, language: 'hu' };
    e._probeKey = () => {};
    e._loadDests = async () => {};
    e._fillKey = async () => {};
    e.setConfig(cfg);
    const w = e._el('apiKeyDeprecatedWrap');
    const on = !!w && w.style.display !== 'none' && /elavult/i.test(e._el('apiKeyDeprecated').textContent);
    e.remove();
    return on;
  };
  const opensVolan = opened({ language: 'hu', volan: true, apiKey: secret });
  const opensHelyi = opened({ language: 'hu', helyi: true, city: 'gyor', apiKey: secret });
  const opensVolanBare = opened({ language: 'hu', volan: true });
  check('the deprecation note follows the card key across BKK, Volán and Local modes',
    bkkShown && volanShown && volanHidden && helyiShown && helyiHidden
    && opensVolan && opensHelyi && !opensVolanBare,
    JSON.stringify({ bkkShown, volanShown, volanHidden, helyiShown, helyiHidden, opensVolan, opensHelyi, opensVolanBare }));
  /* A borrowed key is not this card's to remove: the "ok" line says where it
     comes from, and the card's own note stays off. */
  const eb = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(eb);
  eb.hass = { states: {}, language: 'en' };
  eb._probeKey = () => {};
  eb._loadDests = async () => {};
  eb._fillKey = async () => {};
  eb.setConfig({ language: 'en' });
  eb._borrowedKey = secret;
  eb._keyOk = true;
  eb._syncApiKey();
  const okText = eb._el('apiKeyOkText').textContent;
  check('a borrowed key folds the field with its own line and no card-key note',
    eb._el('apiKeyWrap').style.display === 'none' && /another card/i.test(okText) && !okText.includes(secret)
    && eb._el('apiKeyDeprecatedWrap').style.display === 'none' && eb._el('apiKey').value === '',
    JSON.stringify({ okText }));
  eb.remove();
}

/* ---- Planner A–Z review (2026-10-21) ---- */

/* City → rail: every route of a stop pair is kept, and the ride (and the
   station) is chosen by when it gets there, not by ride time alone. */
{
  const IX = indexes();
  const keep = {};
  ['railAfterCity'].forEach((k) => { keep[k] = Lib[k]; });
  const realNow = Date.now;
  const cityOf = (names, trips) => {
    const stops = names.map((n, i) => ({
      i, id: 'miskolc:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 48.1 + i * 0.01, lon: 20.78,
    }));
    return {
      stops, t: trips, c: [['1111111', '20200101', '20991231']], a: [], r: [],
      ops: [{ i: 0, id: 'miskolc', name: 'Miskolc — helyi' }],
      byId: new Map(stops.map((s) => [s.id, s])), byNum: new Map(), byKey: new Map(),
    };
  };
  /* X: 5 minutes, hourly 06:00–19:00. Y: 10 minutes, every 10 minutes. */
  const pairTrips = () => {
    const t = [];
    for (let h = 6; h <= 19; h++) t.push([0, 'X', [0, 1], [h * 60, h * 60 + 5], 3]);
    for (let m = 0; m < 24 * 60; m += 10) t.push([0, 'Y', [0, 1], [m, m + 10], 3]);
    return t;
  };
  const at = (h, min) => Date.UTC(2026, 9, 20, h - 2, min);
  const rideAt = async (h, min) => {
    Date.now = () => at(h, min);
    IX.city = async () => cityOf(['Búza tér', 'Tiszai pályaudvar'], pairTrips());
    try {
      const j = await Lib.cityRailJourney(IX, '', null, { id: 'miskolc:0', name: 'Búza tér' }, { id: '', name: 'Tiszai pályaudvar' });
      const ride = j && j.legs.find((l) => !l.walk);
      return ride ? [ride.label, ride.startMs, ride.endMs] : null;
    } finally {
      Date.now = realNow;
    }
  };
  const morning = await rideAt(8, 17);
  const evening = await rideAt(20, 17);
  const onTheHour = await rideAt(8, 57);
  check('a city ride takes the line that arrives first, not the fastest that runs at dawn or ended for the day',
    !!morning && morning[0] === 'Y' && morning[1] === at(8, 20) && morning[2] === at(8, 30)
    && !!evening && evening[0] === 'Y' && evening[1] === at(20, 20)
    && !!onTheHour && onTheHour[0] === 'X' && onTheHour[2] === at(9, 5),
    JSON.stringify({ morning, evening, onTheHour }));

  /* Tiszai: 5 minutes, once at 06:00. Gömöri: 10 minutes, every 10. */
  const hubTrips = [[0, 'X', [0, 1], [360, 365], 3]];
  for (let m = 0; m < 24 * 60; m += 10) hubTrips.push([0, 'Y', [0, 2], [m, m + 10], 3]);
  const asked = [];
  /* A train from each station, by when the city gets there, or per station. */
  let trainFrom = (_hub, ready) => ({ dep: ready + 600, arr: ready + 4200 });
  Lib.railAfterCity = async (_ix, _k, _h, _city, path, dest, ready) => {
    asked.push(path.hubName);
    const tr = trainFrom(path.hubName, ready);
    if (!tr) return null;
    return {
      walk: { walk: true, stationWalk: true, minutes: 6, from: path.hubName, to: 'station', startMs: ready * 1000, endMs: (ready + 360) * 1000 },
      train: { walk: false, label: 'IC', minutes: 60, from: 'station', to: dest.name, startMs: tr.dep * 1000, endMs: tr.arr * 1000 },
      ready: tr.arr,
    };
  };
  const viaHubAt = async (trips, hass = null) => {
    IX.city = async () => cityOf(['Búza tér', 'Tiszai pályaudvar', 'Gömöri pályaudvar'], trips);
    Date.now = () => at(8, 17);
    try {
      return await Lib.cityRailJourney(IX, '', hass, { id: 'miskolc:0', name: 'Búza tér' }, { id: 'BKK_005501024', name: 'Kelenföld' });
    } finally {
      Date.now = realNow;
    }
  };
  const viaHub = await viaHubAt(hubTrips);
  const hubRide = viaHub && viaHub.legs.find((l) => !l.walk);
  const hubWalk = viaHub && viaHub.legs.find((l) => l.stationWalk);
  check('the station is the one the city reaches first, waits included',
    !!hubWalk && hubWalk.from === 'Gömöri pályaudvar' && !!hubRide && hubRide.label === 'Y' && hubRide.startMs === at(8, 20),
    JSON.stringify({ from: hubWalk && hubWalk.from, ride: hubRide && [hubRide.label, hubRide.startMs] }));

  /* Tiszai now hourly (there 09:05), Gömöri at 08:30: the train decides. */
  const hourly = [];
  for (let h = 6; h <= 19; h++) hourly.push([0, 'X', [0, 1], [h * 60, h * 60 + 5], 3]);
  for (let m = 0; m < 24 * 60; m += 10) hourly.push([0, 'Y', [0, 2], [m, m + 10], 3]);
  const sec = (h, min) => at(h, min) / 1000;
  trainFrom = (hub) => (hub === 'Gömöri pályaudvar'
    ? { dep: sec(10, 0), arr: sec(12, 0) }
    : { dep: sec(9, 20), arr: sec(11, 0) });
  const laterTrain = await viaHubAt(hourly);
  trainFrom = (hub) => (hub === 'Gömöri pályaudvar' ? null : { dep: sec(9, 20), arr: sec(11, 0) });
  asked.length = 0;
  const noTrain = await viaHubAt(hourly);
  const fromOf = (j) => { const w = j && j.legs.find((l) => l.stationWalk); return w ? w.from : null; };
  check('the station is chosen by the arrival at the destination, and one without a train is not the end',
    fromOf(laterTrain) === 'Tiszai pályaudvar' && laterTrain.endMs === at(11, 0)
    && fromOf(noTrain) === 'Tiszai pályaudvar' && noTrain.endMs === at(11, 0)
    && asked.length === 2,
    JSON.stringify({ later: fromOf(laterTrain), none: fromOf(noTrain), asked }));

  /* The rides planned at 08:17 from stop 0 to the station, stop 1. */
  const ridesTo = async (names, trips, coords) => {
    const idx = cityOf(names, trips);
    (coords || []).forEach((lat, i) => { idx.stops[i].lat = lat; });
    IX.city = async () => idx;
    Date.now = () => at(8, 17);
    try {
      const j = await Lib.cityRailJourney(IX, '', null, idx.stops[0], { id: '', name: 'Tiszai pályaudvar' });
      return j && j.legs.filter((l) => !l.walk).map((l) => `${l.label} ${Lib.hm(l.startMs / 1000)}-${Lib.hm(l.endMs / 1000)}`).join(', ');
    } finally {
      Date.now = realNow;
    }
  };
  const mids = [0, 1, 2, 3, 4, 5, 6].map((n) => 'Megálló ' + n);
  const hubNames = ['Búza tér', 'Tiszai pályaudvar'].concat(mids);
  const all = (route, stops, mins) => {
    const out = [];
    for (let m = 0; m < 24 * 60; m += 10) out.push([0, route, stops, mins.map((x) => m + x), 3]);
    return out;
  };
  /* Seven faster ways with a change, all of them at dawn only. */
  const dawn = [];
  mids.forEach((_n, i) => {
    dawn.push([0, 'F' + i, [0, 2 + i], [300, 302], 3]);
    dawn.push([0, 'G' + i, [2 + i, 1], [303, 305], 3]);
  });
  const direct = await ridesTo(hubNames, dawn.concat(all('2', [0, 1], [0, 25])));
  /* The same with six direct ones at dawn, and now only with a change. */
  const dawnDirect = mids.map((_n, i) => [0, 'D' + i, [0, 1], [300, 302 + i], 3]);
  const change = await ridesTo(hubNames.concat('Szinva'),
    dawn.concat(dawnDirect, all('3', [0, 9], [0, 10]), all('4', [9, 1], [0, 10])));
  check('faster ways to the station that do not run now leave room for the one that does',
    direct === '2 08:20-08:45' && change === '3 08:20-08:30, 4 08:30-08:40', JSON.stringify({ direct, change }));

  /* Miskolc's Búza tér has ten poles: a change between any two of them. */
  const square = ['Avas', 'Tiszai pályaudvar'].concat(Array(10).fill('Búza tér'));
  const manyPoles = await ridesTo(square, all('28', [0, 2], [0, 5]).concat(all('3', [11, 1], [8, 12])),
    [48.1, 48.2].concat(Array.from({ length: 10 }, (_x, i) => 48.11 + i * 0.0002)));
  check('a change at a stop of ten poles is found', manyPoles === '28 08:20-08:25, 3 08:28-08:32', JSON.stringify(manyPoles));

  /* Two stations 0.9 km apart: the ride ends at the one named, else at the
     nearer one, not at whichever is sooner reached. */
  const endAt = async (dest) => {
    const idx = cityOf(['Búza tér', 'Tiszai pályaudvar', 'Gömöri pályaudvar'],
      all('1', [0, 1], [0, 5]).concat(all('32', [0, 2], [0, 15])));
    [48.09, 48.1, 48.108].forEach((lat, i) => { idx.stops[i].lat = lat; });
    IX.city = async () => idx;
    Date.now = () => at(8, 17);
    try {
      const j = await Lib.cityRailJourney(IX, '', null, idx.stops[0], { id: 'BKK_005510000', lon: 20.78, ...dest });
      return j && j.legs.filter((l) => !l.walk).map((l) => l.to).join(', ');
    } finally {
      Date.now = realNow;
    }
  };
  const ends = [
    await endAt({ name: 'Miskolc-Gömöri', lat: 48.107 }),
    await endAt({ name: 'Miskolc-Tiszai', lat: 48.101 }),
    /* Its name says which, also from nearer the other. */
    await endAt({ name: 'Miskolc-Gömöri', lat: 48.103 }),
    /* Neither is named so. */
    await endAt({ name: 'Miskolc', lat: 48.107 }),
    await endAt({ name: 'Miskolc', lat: 48.101 }),
  ];
  check('of two stations near each other the ride ends at the destination, not at the other one',
    JSON.stringify(ends) === JSON.stringify(['Gömöri', 'Tiszai', 'Gömöri', 'Gömöri', 'Tiszai'].map((n) => n + ' pályaudvar')),
    JSON.stringify(ends));

  /* A line of 40 stops; the origin and the station are its last two. */
  const long = ['Búza tér', 'Tiszai pályaudvar'];
  for (let i = 0; i < 38; i++) long.push('Megálló ' + i);
  const order = long.map((_n, i) => i).slice(2).concat([0, 1]);
  const farEnd = await ridesTo(long, all('B', order, order.map((_s, i) => 2 * i)));
  check('a ride at the end of a long line is found', farEnd === 'B 08:26-08:28', JSON.stringify(farEnd));

  /* The other "Búza tér" is 1.1 km away, then 220 m, then without a place. */
  const poles = [];
  for (const d of [0.01, 0.002, null]) {
    poles.push(await ridesTo(['Búza tér', 'Tiszai pályaudvar', 'Búza tér'],
      all('1', [2, 1], [5, 15]).concat([[0, '9', [0, 1], [600, 610], 3]]), [48.1, 48.2, d == null ? undefined : 48.1 + d]));
  }
  check('a same-named stop is the origin’s other pole within 400 m only',
    poles[0] === '9 10:00-10:10' && poles[1] === '1 08:25-08:35' && poles[2] === '1 08:25-08:35',
    JSON.stringify(poles));
  /* A change between two stops of one name 1.1 km apart is no 3 minute walk. */
  const farChange = await ridesTo(['Búza tér', 'Tiszai pályaudvar', 'Vámos', 'Vámos'],
    all('5', [0, 2], [0, 5]).concat(all('6', [3, 1], [0, 5]), [[0, '9', [0, 1], [600, 610], 3]]), [48.1, 48.2, 48.13, 48.14]);
  check('nor is a change between far same-named stops', farChange === '9 10:00-10:10', JSON.stringify(farChange));

  /* The same rides with the realtime feed: `feed(trip id, call number)`
     answers a delay in minutes, 'x' for a cancelled trip, null for none. */
  const keepCall = Lib.callServiceResponse;
  const liveHass = { states: {}, services: { hungarian_transport: { realtime: {} } } };
  const freshFeeds = () => ['_rtCache', '_rtKnown', '_rtFlags', '_rtFeeds'].forEach((k) => Lib[k].clear());
  let feedCalls = [];
  const useFeed = (feed) => {
    freshFeeds();
    feedCalls = [];
    Lib.callServiceResponse = async (_h, _d, _s, data) => {
      feedCalls.push(data.trips.map((r) => r.trip_id));
      const out = {};
      data.trips.forEach((r) => {
        const got = feed(r.trip_id, feedCalls.length);
        if (got != null) out[r.key] = got === 'x' ? { canceled: true } : { delay: got * 60, dest_delay: got * 60 };
      });
      return { response: { trips: out } };
    };
  };
  const trip = (route, stops, mins) => [0, route, stops, mins, 3, 0, `${route}@${Lib.hm(Date.UTC(2026, 9, 19, 22, mins[0]) / 1000)}`];
  const hm = (h, m) => h * 60 + m;
  const say = (j) => j && j.legs.filter((l) => !l.walk).map((l) => `${l.label} ${Lib.hm(l.startMs / 1000)}-${Lib.hm(l.endMs / 1000)}${
    l.delay ? ` +${l.delay / 60}` : ''}${l.canceled ? ' cancelled' : ''}${l.missed ? ' missed' : ''}`).join(', ');
  const planLive = async (names, trips, h, m, oneDay) => {
    const idx = cityOf(names, trips);
    if (oneDay) idx.c = [['1111111', '20261020', '20261020']];
    IX.city = async () => idx;
    Date.now = () => at(h, m);
    try {
      return await Lib.cityRailJourney(IX, '', liveHass, idx.stops[0], { id: '', name: 'Tiszai pályaudvar' });
    } finally {
      Date.now = realNow;
    }
  };
  const three = ['Búza tér', 'Tiszai pályaudvar', 'Vámos'];
  const nine = [];
  for (let m = hm(8, 0); m <= hm(11, 0); m += 10) nine.push(trip('B', [2, 1], [m, m + 10]));
  useFeed((id) => (id === 'A@08:20' ? 40 : 0));
  const lateChange = say(await planLive(three, [trip('A', [0, 2], [hm(8, 20), hm(8, 30)])].concat(nine), 8, 17));
  check('a ride too late for the trips near its change takes the line’s next one',
    lateChange === 'A 09:00-09:10 +40, B 09:10-09:20', JSON.stringify(lateChange));
  useFeed((id) => (id === 'A@08:20' ? 'x' : 0));
  const hourlyA = [trip('A', [0, 1], [hm(8, 20), hm(8, 30)]), trip('A', [0, 1], [hm(9, 20), hm(9, 30)])];
  const nextHour = say(await planLive(three, hourlyA, 8, 17));
  check('a cancelled bus gives way to the line’s next one an hour later, asked too',
    nextHour === 'A 09:20-09:30' && feedCalls.flat().includes('A@09:20'), JSON.stringify({ nextHour, feedCalls }));
  const lastOne = say(await planLive(three, hourlyA.slice(0, 1), 8, 17, true));
  freshFeeds();
  useFeed((id) => (id === 'A@08:20' ? 15 : 0));
  const lastChange = say(await planLive(three,
    [trip('A', [0, 2], [hm(8, 20), hm(8, 30)]), trip('B', [2, 1], [hm(8, 40), hm(8, 50)])], 8, 17, true));
  check('with nothing else to take the plan says which ride is cancelled or missed',
    lastOne === 'A 08:20-08:30 cancelled' && lastChange === 'A 08:35-08:45 +15, B 08:40-08:50 missed',
    JSON.stringify({ lastOne, lastChange }));
  /* Seven ways of two lines each, every 10 minutes: more trips than one
     call takes. Those of the first call are cancelled, the rest late. */
  const many = [];
  for (let m = hm(8, 0); m <= hm(10, 0); m += 10) {
    mids.forEach((_n, i) => {
      many.push(trip('F' + i, [0, 2 + i], [m, m + 5 + i]), trip('G' + i, [2 + i, 1], [m + 5, m + 15 + i]));
    });
  }
  useFeed((_id, call) => (call === 1 ? 'x' : 2));
  const crowded = await planLive(hubNames, many, 8, 17);
  const crowdedRides = crowded.legs.filter((l) => !l.walk);
  check('a plan never takes a trip the feed was not asked about, and asks at most 40 a call, five calls',
    feedCalls.length > 1 && feedCalls.length <= 5 && feedCalls.every((c) => c.length <= 40)
    && crowdedRides.every((l) => l.delay === 120), JSON.stringify({ calls: feedCalls.map((c) => c.length), plan: say(crowded) }));
  /* A bus every two minutes, each one asked about cancelled: after five
     calls the next of them is still unknown. */
  const fast = [];
  for (let m = hm(8, 20); m <= hm(10, 0); m += 2) fast.push(trip('A', [0, 1], [m, m + 5]));
  useFeed((id) => (id[0] === 'A' ? 'x' : 0));
  const sureRide = await planLive(three, fast.concat([trip('Z', [0, 1], [hm(8, 25), hm(9, 40)])]), 8, 17);
  const sureCalls = feedCalls.length;
  useFeed(() => 'x');
  const onlyUnasked = await planLive(three, fast, 8, 17);
  const wasAsked = (j) => feedCalls.flat().includes(`A@${Lib.hm(j.legs.find((l) => !l.walk).startMs / 1000)}`);
  check('after the last call a ride asked about is taken before one nobody asked about, which stays when it is the only one',
    say(sureRide) === 'Z 08:25-09:40' && sureCalls === 5
    && /^A \d\d:\d\d-\d\d:\d\d$/.test(say(onlyUnasked)) && !wasAsked(onlyUnasked) && feedCalls.length === 5,
    JSON.stringify({ sure: say(sureRide), sureCalls, only: say(onlyUnasked), calls: feedCalls.length }));
  /* The poll learns that it is cancelled too: the next plan goes on. */
  Date.now = () => at(8, 18);
  let refreshed;
  try { refreshed = await Lib.refreshLiveJourneys(liveHass, [onlyUnasked]); } finally { Date.now = realNow; }
  const calledOff = say(onlyUnasked);
  feedCalls = [];
  const nextPlan = await planLive(three, fast, 8, 18);
  check('the plan made after a poll found its ride cancelled does not take that ride again',
    refreshed.broken.length === 1 && calledOff.endsWith(' cancelled') && feedCalls.length <= 5
    && nextPlan.startMs > onlyUnasked.startMs, JSON.stringify({ calledOff, next: say(nextPlan), calls: feedCalls.length }));
  /* The feed (or the call) fails just then: the cancellation is still
     known, for the whole trip (not only to the stop it was asked for), and
     no further call goes to a feed that said nothing. With no other bus the
     plan shows the cancelled one as cancelled. */
  const callOff = async (trips, fail, oneDay) => {
    useFeed(() => 0);
    const planned = await planLive(three, trips, 8, 17, oneDay);
    useFeed((id) => (id === 'A@08:20' ? 'x' : 0));
    Date.now = () => at(8, 18);
    try { await Lib.refreshLiveJourneys(liveHass, [planned]); } finally { Date.now = realNow; }
    const polled = say(planned);
    let calls = 0;
    const warn = console.warn;
    console.warn = () => {};
    Lib.callServiceResponse = async () => { calls += 1; return fail(); };
    try { return [polled, say(await planLive(three, trips, 8, 19, oneDay)), calls]; } finally { console.warn = warn; }
  };
  const viaVamos = [trip('A', [0, 2, 1], [hm(8, 20), hm(8, 30), hm(8, 40)]), trip('A', [0, 2, 1], [hm(9, 0), hm(9, 10), hm(9, 20)]),
    trip('C', [2, 1], [hm(8, 45), hm(8, 55)])];
  const rtDown = async () => ({ response: { trips: {}, error: 'rt_unavailable' } });
  const calledOffDown = [await callOff(viaVamos, rtDown), await callOff(viaVamos, async () => { throw new Error('timeout'); }),
    await callOff(viaVamos.slice(0, 1), rtDown, true)];
  check('nor does it when the feed fails for that plan, to or from another stop of the trip either',
    JSON.stringify(calledOffDown) === JSON.stringify([
      ['A 08:20-08:40 cancelled', 'A 09:00-09:20', 1], ['A 08:20-08:40 cancelled', 'A 09:00-09:20', 1],
      ['A 08:20-08:40 cancelled', 'A 08:20-08:40 cancelled', 1]]), JSON.stringify(calledOffDown));
  /* The same buses to Tiszai, one on time to Gömöri; both have a train. */
  trainFrom = (_hub, ready) => ({ dep: ready + 600, arr: ready + 4200 });
  useFeed((id) => (id[0] === 'A' ? 'x' : 0));
  const sureHub = await viaHubAt(fast.concat([trip('Y', [0, 2], [hm(8, 25), hm(9, 40)])]), liveHass);
  trainFrom = (hub, ready) => (hub === 'Gömöri pályaudvar' ? null : { dep: ready + 600, arr: ready + 4200 });
  useFeed((id) => (id[0] === 'A' ? 'x' : 0));
  const onlyHub = await viaHubAt(fast.concat([trip('Y', [0, 2], [hm(8, 25), hm(9, 40)])]), liveHass);
  check('nor is the station reached on a ride nobody asked about chosen, unless only it has a train',
    fromOf(sureHub) === 'Gömöri pályaudvar' && fromOf(onlyHub) === 'Tiszai pályaudvar',
    JSON.stringify({ sure: say(sureHub), only: say(onlyHub) }));
  /* At 08:40 the 08:20 bus is 25 minutes late: due at 08:45. */
  useFeed((id) => (id === 'A@08:20' ? 25 : 0));
  const stillDue = say(await planLive(three, [trip('A', [0, 1], [hm(8, 20), hm(8, 22)]), trip('A', [0, 1], [hm(9, 5), hm(9, 7)])], 8, 40));
  check('a bus long past its timetable arrival but still to come is taken', stillDue === 'A 08:45-08:47 +25', JSON.stringify(stillDue));
  /* On screen: 14 minutes after its timetable arrival the bus is still
     followed, as it is known to be later than that; once it has arrived,
     no longer. */
  useFeed(() => 0);
  const onScreen = await planLive(three, [trip('A', [0, 1], [hm(8, 20), hm(8, 25)])], 8, 17);
  const poll = async (h, m, late) => {
    useFeed(() => late);
    Date.now = () => at(h, m);
    try { await Lib.refreshLiveJourneys(liveHass, [onScreen]); } finally { Date.now = realNow; }
    return `${say(onScreen)} ${feedCalls.length}`;
  };
  const followed = [await poll(8, 30, 12), await poll(8, 39, 22), await poll(8, 58, 22)];
  check('a late bus on screen is followed until it has arrived',
    followed.join('|') === 'A 08:32-08:37 +12 1|A 08:42-08:47 +22 1|A 08:42-08:47 +22 0', JSON.stringify(followed));
  freshFeeds();
  Lib.callServiceResponse = keepCall;
  {
    const card = document.createElement('hungarian-transit-stop-card-plan');
    card.setConfig({ language: 'hu' });
    const ride = (extra) => ({ walk: false, label: '7', from: 'A', to: 'B', minutes: 5, startMs: at(8, 0), endMs: at(8, 5), ...extra });
    const drawn = [{}, { canceled: true }, { skipped: true }, { missed: true }, { canceled: false, missed: false }].map((extra) => {
      const box = document.createElement('div');
      const j = { legs: [ride(extra)] };
      box.innerHTML = card._legTimeline(j) + card._rideChips(j);
      const tag = box.querySelector('.rt-tag');
      return [tag ? tag.textContent : '', !!box.querySelector('.tl-ride.gone'), !!box.querySelector('.j-badge.off')].join();
    });
    check('the planner marks a cancelled, a not stopping and a missed ride in its timeline and row',
      drawn.join('|') === ',false,false|Törölve,true,true|Nem áll meg,true,true|Nem éred el,false,true|,false,false', JSON.stringify(drawn));
  }
  Object.assign(Lib, keep);
}

/* City → rail on the map: the walk to the station and the train start at
   the station's own place, so both are drawn. */
{
  const IX = indexes();
  const keep = {};
  ['searchStops', 'elviraResolveCode', 'elviraBetween', 'gtfsShape', 'hasFutar'].forEach((k) => { keep[k] = Lib[k]; });
  const names = ['Búza tér', 'Tiszai pályaudvar'];
  const stops = names.map((n, i) => ({
    i, id: 'miskolc:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 48.10 + i * 0.01, lon: 20.78 + i * 0.02,
  }));
  const t = [];
  for (let m = 0; m < 24 * 60; m += 10) t.push([0, 'Y', [0, 1], [m, m + 10], 3]);
  const idx = {
    stops, t, c: [['1111111', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'miskolc', name: 'Miskolc — helyi' }],
    byId: new Map(stops.map((s) => [s.id, s])), byNum: new Map(), byKey: new Map(),
  };
  Lib.hasFutar = () => true;
  IX.city = async () => idx;
  Lib.gtfsShape = async () => [];
  Lib.searchStops = async () => [{ id: 'BKK_005510009', name: 'Miskolc-Tiszai', lat: 48.1035, lon: 20.8104 }];
  Lib.elviraResolveCode = async () => '005501024';
  Lib.elviraBetween = async () => [{
    label: 'IC', trainNumber: '563', dep: Math.floor(Date.now() / 1000) + 3600, travel: 140, head: 'Kelenföld', destHit: true,
  }];
  /* A fixed weekday morning, not the wall clock: the trips above fill one
     service day of 24 hours counted from noon - 12 h, and the 25-hour day
     the clocks go back starts at 01:00, so its eve has an hour after
     midnight with no tram at all. */
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 9, 20, 8, 17);
  let j;
  try {
    j = await Lib.cityRailJourney(IX, 'k', { states: {} },
      { id: 'miskolc:0', name: 'Búza tér', lat: 48.10, lon: 20.78 },
      { id: 'BKK_005501024', name: 'Kelenföld', lat: 47.4643, lon: 19.0206 });
  } finally {
    Date.now = realNow;
  }
  if (j) await Lib.fillJourneyShapes(j);
  const segs = j ? Lib.journeyMapSegments(j, {}, {}) : [];
  const walk = j && j.legs.find((l) => l.stationWalk);
  const train = j && j.legs.find((l) => l.label === 'IC');
  check('the map of a city → rail journey draws the walk to the station and the train',
    !!walk && walk.toLat === 48.1035 && !!train && train.fromLon === 20.8104
    && segs.some((sg) => sg.walk) && segs.some((sg) => sg.label === 'IC') && segs.some((sg) => sg.label === 'Y'),
    JSON.stringify(segs.map((sg) => (sg.walk ? 'walk' : sg.label))));
  Object.assign(Lib, keep);
}

/* A coach station leads a town's stops: fold() turns its hyphen into a space. */
{
  const mk = (names) => ({
    stops: names.map((n, i) => ({ i, id: 's' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n) })),
    byNum: new Map(), byKey: new Map(), byId: new Map(),
  });
  const listed = Lib.gtfsSearchStops(mk(['Győr, Szent István út', 'Győr, Árpád út', 'Győr, Adyváros', 'Győr, autóbusz-állomás']), 'Győr', null)
    .map((s) => s.name);
  const matched = Lib.volanMatchStop(mk(['Gyor alma', 'Győr, autóbusz-állomás']), { id: '', name: 'Győr' }, null);
  check('a town’s coach station comes first in the stop search and the name match',
    listed[0] === 'Győr, autóbusz-állomás' && !!matched && matched.name === 'Győr, autóbusz-állomás',
    JSON.stringify({ listed, matched: matched && matched.name }));
  const closed = Lib.gtfsSearchStops(mk(['Győr, Adyváros', 'Győr, autóbuszállomás']), 'Győr', null).map((s) => s.name);
  check('a coach station written closed ("autóbuszállomás") leads too',
    closed[0] === 'Győr, autóbuszállomás' && Lib.isCoachStationFold(Lib.fold('Győr autóbusz-állomás')), JSON.stringify(closed));
}

/* Stop history: a pick written while the server could not be read is not
   kept as this connection's list, and the planner reads again on the next
   hass instead of keeping the browser copy. */
{
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  let up = false;
  let reads = 0;
  let server = [{ id: 'S1', name: 'Other device stop', n: 9, t: Date.now() }];
  const callWS = async (m) => {
    if (m.type === 'frontend/get_user_data') {
      reads += 1;
      if (!up) throw new Error('ws down');
      return { value: server };
    }
    if (m.type === 'frontend/set_user_data') server = m.value;
    return null;
  };
  const hass = { states: {}, language: 'hu', user: { id: 'u13' }, connection: { az: 1 }, callWS };
  Lib._stopHistory = null;
  await Lib.recordStop(hass, { id: 'L1', name: 'Local pick' });
  up = true;
  const shown = (await Lib.loadStopHistory(hass)).map((e) => e.id);
  await Lib._stopHistoryWrite;
  check('after a pick made offline, the server’s list is read once the websocket is back',
    shown.includes('S1'), JSON.stringify(shown));
  check('a pick made offline stays in the suggestions and reaches the server once it can be read',
    shown.includes('L1') && server.some((e) => e.id === 'L1') && server.some((e) => e.id === 'S1'),
    JSON.stringify({ shown, server: server.map((e) => e.id) }));

  up = false;
  reads = 0;
  Lib._stopHistory = null;
  store.clear();
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  document.body.appendChild(pc);
  pc.hass = hass;
  pc.setConfig({ language: 'hu' });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  const failedReads = reads;
  up = true;
  /* hass changes many times a minute: no new read, nor a repaint, before
     the minute is up. */
  let paints = 0;
  const paint = pc._paintFav.bind(pc);
  pc._paintFav = () => { paints += 1; paint(); };
  for (let i = 0; i < 5; i++) pc.hass = Object.assign({}, hass);
  await new Promise((r) => setTimeout(r, 0));
  const readsInMinute = reads;
  const paintsInMinute = paints;
  const realNow = Date.now;
  Date.now = () => realNow() + 61 * 1000;
  try {
    pc.hass = Object.assign({}, hass);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    Date.now = realNow;
  }
  const chips = Array.from(pc.shadowRoot.querySelectorAll('#pfav .suggest-stop')).map((b) => b.textContent);
  check('after a failed history read the planner waits a minute, then asks again',
    readsInMinute === failedReads && paintsInMinute === 0 &&
    failedReads >= 1 && reads > failedReads && chips.some((c) => c.includes('Other device stop')),
    JSON.stringify({ failedReads, readsInMinute, paintsInMinute, reads, chips }));
  pc.remove();
  Lib._stopHistory = null;
  delete globalThis.localStorage;
}

/* City → rail: a station farther away is still a candidate when the
   nearest one has many more ways in; and a ride is chosen by arrival
   across service days. */
{
  const IX = indexes();
  const keep = {};
  ['railAfterCity'].forEach((k) => { keep[k] = Lib[k]; });
  const realNow = Date.now;
  /* 0 origin, 1 Tiszai, 2 Gömöri, 3..32 stops between origin and Tiszai:
     31 two-minute ways to Tiszai, one eleven-minute ride to Gömöri. */
  const names = ['Babits Mihály utca', 'Tiszai pályaudvar', 'Gömöri pályaudvar'];
  for (let i = 0; i < 30; i++) names.push('Köztes ' + i);
  const stops = names.map((n, i) => ({
    i, id: 'miskolc:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 48.1 + i * 0.001, lon: 20.78,
  }));
  const t = [];
  for (let r = 0; r < 30; r++) {
    for (let h = 5; h < 23; h++) t.push([0, 'T' + r, [0, 3 + r, 1], [h * 60 + r, h * 60 + r + 1, h * 60 + r + 2], 3]);
  }
  for (let m = 0; m < 24 * 60; m += 10) t.push([0, 'G', [0, 2], [m, m + 11], 3]);
  const idx = {
    stops, t, c: [['1111111', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'miskolc', name: 'Miskolc — helyi' }],
    byId: new Map(stops.map((s) => [s.id, s])), byNum: new Map(), byKey: new Map(),
  };
  const asked = [];
  IX.city = async () => idx;
  Lib.railAfterCity = async (_ix, _k, _h, _c, path) => { asked.push(path.hubName); return null; };
  Date.now = () => Date.UTC(2026, 9, 20, 6, 17);
  let j;
  try {
    j = await Lib.cityRailJourney(IX, '', null, { id: 'miskolc:0', name: 'Babits Mihály utca' }, { id: 'BKK_005510124', name: 'Miskolc-Gömöri' });
  } finally {
    Date.now = realNow;
  }
  const hubs = new Set(Lib.cityHubPaths(idx, stops[0]).map((p) => p.hubName));
  check('a farther station is not crowded out by the nearest one’s many ways in, and is the trip when it is the destination',
    hubs.has('Gömöri pályaudvar') && !!j && j.legs.length === 1 && j.legs[0].label === 'G' && asked.length === 0,
    JSON.stringify({ hubs: Array.from(hubs), legs: j && j.legs.map((l) => l.label || 'walk'), asked }));
  Object.assign(Lib, keep);

  /* 23:45: route A leaves 23:50 and arrives 00:40; route B leaves 00:05
     tomorrow and arrives 00:15. */
  Date.now = () => Date.UTC(2026, 9, 20, 21, 45);
  const rideIdx = { c: [['1111111', '20200101', '20301231']], t: [[0, 'A', [0, 1], [1430, 1480]], [0, 'B', [0, 1], [5, 15]]] };
  let ride;
  try {
    ride = Lib.nextCityRide(rideIdx, 0, 1, ['A', 'B'], Math.floor(Date.now() / 1000));
  } finally {
    Date.now = realNow;
  }
  check('a ride arriving after midnight loses to tomorrow’s earlier arrival on another route',
    !!ride && ride.trip === rideIdx.t[1] && ride.arr === Date.UTC(2026, 9, 20, 22, 15) / 1000,
    JSON.stringify(ride && { route: ride.trip[1], arr: ride.arr }));
}

/* ---- A–Z review: hop card and editor ---- */

/* A through trip (the destination mid-route, headsign elsewhere) is found
   only by the through-check: the first load keeps its spinner until it
   answers, and a poll keeps the trips it already checked while a new
   trip's details are still on the way. */
{
  const keepFetch = Lib.fetch;
  const keepFill = Lib.fillTransitousIfEmpty;
  const t0 = Math.floor(Date.now() / 1000);
  let trips = ['AZTHRU_T1', 'AZTHRU_T2'];
  const held = new Set(trips);
  const gates = new Map();
  const stops = {
    AZTHRU_O: { id: 'AZTHRU_O', name: 'Azorigo' },
    AZTHRU_D: { id: 'AZTHRU_D', name: 'Azcelpont' },
    AZTHRU_E: { id: 'AZTHRU_E', name: 'Azvegallomas' },
  };
  Lib._boards.clear();
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  Lib.fetch = async (key, path, params) => {
    if (path === 'arrivals-and-departures-for-stop.json') {
      return { data: {
        entry: { stopTimes: trips.map((t, i) => ({ tripId: t, stopId: 'AZTHRU_O', departureTime: t0 + 300 + i * 600 })) },
        references: {
          trips: Object.fromEntries(trips.map((t) => [t, { routeId: 'AZTHRU_R', tripHeadsign: 'Azvegallomas' }])),
          routes: { AZTHRU_R: { id: 'AZTHRU_R', shortName: '7', type: 'BUS' } },
          stops: { AZTHRU_O: stops.AZTHRU_O },
        },
      } };
    }
    if (path === 'trip-details.json') {
      if (held.has(params.tripId)) await new Promise((r) => gates.set(params.tripId, r));
      const i = trips.indexOf(params.tripId);
      return { data: { entry: { stopTimes: [
        { stopId: 'AZTHRU_O', departureTime: t0 + 300 + i * 600 },
        { stopId: 'AZTHRU_D', arrivalTime: t0 + 900 + i * 600 },
        { stopId: 'AZTHRU_E', arrivalTime: t0 + 1500 + i * 600 },
      ] }, references: { stops } } };
    }
    return { data: { entry: {}, references: {} } };
  };
  const release = () => {
    gates.forEach((r, id) => { held.delete(id); r(); });
    gates.clear();
  };
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ language: 'hu', stopId: 'AZTHRU_O', stopName: 'Azorigo', destKey: 'azcelpont', destName: 'Azcelpont', apiKey: 'k' });
  await settleTicks(30);
  const body = () => c.shadowRoot.querySelector('.body').textContent;
  const firstText = body();
  const firstLoading = c._loading && !/Nincs közelgő/.test(firstText);
  release();
  await settleTicks(30);
  const loaded = c._rows.length;
  trips = ['AZTHRU_T1', 'AZTHRU_T2', 'AZTHRU_T3'];
  held.add('AZTHRU_T3');
  Lib._boards.clear();
  const poll = c._pollRun && c._pollRun.run();
  await settleTicks(30);
  const midPoll = c._rows.length;
  const waited = gates.has('AZTHRU_T3');
  release();
  await poll;
  await settleTicks(30);
  const afterPoll = c._rows.length;
  check('a through-trip board keeps loading, then keeps its rows while a poll checks a new trip',
    firstLoading && loaded === 2 && waited && midPoll === 2 && afterPoll === 3,
    JSON.stringify({ firstText: firstText.trim(), loaded, waited, midPoll, afterPoll }));
  c.remove();
  release();
  Lib.fetch = keepFetch;
  Lib.fillTransitousIfEmpty = keepFill;
  Lib._boards.clear();
}

/* Saved routeIds are what ran in the next three hours when the card was set
   up: at night only the night bus. They must not hide a day line that
   leaves from another pole of the same hub. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZP_P1: { id: 'AZP_P1', name: 'Azhub', parentStationId: 'AZP_CSF1' },
    AZP_P2: { id: 'AZP_P2', name: 'Azhub', parentStationId: 'AZP_CSF1' },
    AZP_D: { id: 'AZP_D', name: 'Azpcel' },
  };
  Lib._boards.clear();
  Lib.fetch = async (key, path, params) => {
    if (path === 'route-details.json') {
      const pole = params.routeId === 'AZP_N' ? 'AZP_P1' : 'AZP_P2';
      return { data: { entry: { variants: [{ name: 'v', stopIds: [pole, 'AZP_D'] }] }, references: { stops: S } } };
    }
    if (path === 'arrivals-and-departures-for-stop.json') {
      /* The parent's board lists its child poles' rows too, as FUTÁR's does. */
      const parent = params.stopId === 'AZP_CSF1';
      const day = params.stopId !== 'AZP_P1';
      const tid = day ? 'AZP_DAY1' : 'AZP_NIGHT1';
      const stopTimes = [{ tripId: tid, stopId: parent ? 'AZP_P2' : params.stopId, departureTime: t0 + 600 }];
      if (parent) stopTimes.push({ tripId: 'AZP_NIGHT1', stopId: 'AZP_P1', departureTime: t0 + 900 });
      return { data: {
        entry: { stopTimes },
        references: {
          trips: { [tid]: { routeId: day ? 'AZP_D7' : 'AZP_N', tripHeadsign: 'Azpcel' }, AZP_NIGHT1: { routeId: 'AZP_N', tripHeadsign: 'Azpcel' } },
          routes: { AZP_D7: { id: 'AZP_D7', shortName: '7', type: 'BUS' }, AZP_N: { id: 'AZP_N', shortName: '907', type: 'BUS' } },
          stops: S,
        },
      } };
    }
    return { data: {} };
  };
  const rows = await Lib.departures(IX, 'k', 'AZP_CSF1', ['AZP_N'], { key: 'azpcel', name: 'Azpcel' },
    { originName: 'Azhub', mode: 'bkk', minutesAfter: 180, deferGps: true });
  const labels = rows.map((r) => r.label).sort();
  check('saved night routeIds do not hide a day line from another pole',
    JSON.stringify(labels) === '["7","907"]', JSON.stringify(labels));
  Lib.fetch = keepFetch;
  Lib._boards.clear();
}

/* An "A → B" title the editor wrote follows the next pair after a mode or
   city change, which clears the pair first. A typed title stays. */
{
  const keepReach = Lib.reachableDests;
  Lib.reachableDests = async () => ({ dests: [], destRoutes: {} });
  const mk = () => {
    const ed = document.createElement('hungarian-transport-card-editor');
    document.body.appendChild(ed);
    ed._probeKey = () => {};
    ed.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } } };
    ed.addEventListener('config-changed', (e) => { ed._last = e.detail.config; });
    return ed;
  };
  const pickPair = (ed) => {
    ed._pickStop({ id: 'volan_az1', name: 'Azkelenföld' }, 'origin');
    ed.setConfig(ed._last);
    ed._pickStop({ key: 'azfehervar', name: 'Azfehérvár' }, 'dest');
    return ed._last.name;
  };
  const a = mk();
  a.setConfig({ language: 'hu', name: 'Keleti → Szolnok', stopId: 'BKK_A', stopName: 'Keleti', destKey: 'szolnok', destName: 'Szolnok' });
  a._el('volan').checked = true;
  a._onModeToggle('volan');
  a.setConfig(a._last);
  const afterMode = pickPair(a);
  a.remove();
  const b = mk();
  b.setConfig({ language: 'hu', helyi: true, city: 'gyor', name: 'Győr A → Győr B', stopId: 'gyor_1', stopName: 'Győr A', destKey: 'gyor b', destName: 'Győr B' });
  const sel = b._el('city');
  const opt = document.createElement('option');
  opt.value = 'pecs';
  sel.appendChild(opt);
  sel.value = 'pecs';
  sel.dispatchEvent(new Event('change'));
  b.setConfig(b._last);
  const afterCity = pickPair(b);
  b.remove();
  const c = mk();
  c.setConfig({ language: 'hu', name: 'Munkába', stopId: 'BKK_A', stopName: 'Keleti', destKey: 'szolnok', destName: 'Szolnok' });
  c._el('volan').checked = true;
  c._onModeToggle('volan');
  c.setConfig(c._last);
  const typed = pickPair(c);
  c.remove();
  check('an auto title follows the next pair after a mode or city change; a typed one stays',
    afterMode === 'Azkelenföld → Azfehérvár' && afterCity === 'Azkelenföld → Azfehérvár' && typed === 'Munkába',
    JSON.stringify({ afterMode, afterCity, typed }));
  Lib.reachableDests = keepReach;
}

/* The planner editor (mode "all") lists destinations without any BKK key:
   the GTFS indexes need none, as the planner card itself allows. */
{
  const keepReach = Lib.reachableDests;
  let calls = 0;
  Lib.reachableDests = async () => { calls += 1; return { dests: [{ key: 'azfehervar', name: 'Azfehérvár' }], destRoutes: {} }; };
  const ed = document.createElement('hungarian-transit-stop-card-plan-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed._fillKey = async () => {};
  ed.hass = { states: {}, language: 'hu', services: {} };
  ed.setConfig({ language: 'hu', stopId: 'volan_az2', stopName: 'Azkelenföld' });
  await settleTicks();
  const names = ed._dests.map((d) => d.name);
  check('the planner editor loads destinations without a BKK key',
    calls === 1 && JSON.stringify(names) === '["Azfehérvár"]', JSON.stringify({ calls, names }));
  ed.remove();
  Lib.reachableDests = keepReach;
}

/* BKK and MÁV searches with no key anywhere say the key is missing, not
   "no stops found" for a search that never ran. */
{
  const keepFetch = Lib.fetch;
  let calls = 0;
  Lib.fetch = async () => { calls += 1; throw new Error('no request expected'); };
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = () => {};
  ed._fillKey = async () => {};
  ed.hass = { states: {}, language: 'hu', services: {} };
  const said = async (cfg) => {
    ed.setConfig(Object.assign({ language: 'hu' }, cfg));
    await ed._search('Keleti', 'origin');
    return { hits: ed.querySelector('#hits').textContent, err: ed.querySelector('#err').textContent };
  };
  const bkk = await said({});
  const mav = await said({ mav: true });
  const missing = (r) => /Nincs BKK kulcs/.test(r.err) && !/Nincs BKK megálló|Nincs/.test(r.hits);
  check('a keyless BKK or MÁV search names the missing key and sends nothing',
    missing(bkk) && missing(mav) && calls === 0, JSON.stringify({ bkk, mav, calls }));
  ed.remove();
  Lib.fetch = keepFetch;
}

/* A sibling pole listed before the stop itself still leaves the stop's own
   board first, and discovery from it finds the rest of the hub. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZQ_P0: { id: 'AZQ_P0', name: 'Azqhub' },
    AZQ_P1: { id: 'AZQ_P1', name: 'Azqhub' },
    AZQ_P3: { id: 'AZQ_P3', name: 'Azqhub' },
    AZQ_D: { id: 'AZQ_D', name: 'Azqcel' },
  };
  const firstPole = { AZQ_A: 'AZQ_P0', AZQ_B: 'AZQ_P1', AZQ_D7: 'AZQ_P3' };
  const boardTrip = {
    AZQ_P0: ['AZQ_TA', 'AZQ_A', 600],
    AZQ_P1: ['AZQ_T7A', 'AZQ_D7', 700],
    AZQ_P3: ['AZQ_T7B', 'AZQ_D7', 1300],
  };
  const boards = [];
  Lib._boards.clear();
  Lib.fetch = async (key, path, params) => {
    if (path === 'route-details.json') {
      return { data: { entry: { variants: [{ name: 'v', stopIds: [firstPole[params.routeId], 'AZQ_D'] }] }, references: { stops: S } } };
    }
    if (path === 'arrivals-and-departures-for-stop.json') {
      boards.push(params.stopId);
      const [tid, rid, at] = boardTrip[params.stopId] || [];
      return { data: {
        entry: { stopTimes: tid ? [{ tripId: tid, stopId: params.stopId, departureTime: t0 + at }] : [] },
        references: {
          trips: tid ? { [tid]: { routeId: rid, tripHeadsign: 'Azqcel' } } : {},
          routes: { AZQ_A: { id: 'AZQ_A', shortName: '1', type: 'BUS' }, AZQ_D7: { id: 'AZQ_D7', shortName: '7', type: 'BUS' } },
          stops: S,
        },
      } };
    }
    return { data: {} };
  };
  const rows = await Lib.departures(IX, 'k', 'AZQ_P1', ['AZQ_A', 'AZQ_B'], { key: 'azqcel', name: 'Azqcel' },
    { originName: 'Azqhub', mode: 'bkk', minutesAfter: 180, deferGps: true });
  check('the stop\'s own board goes first even when a sibling pole is listed before it',
    boards[0] === 'AZQ_P1' && boards.includes('AZQ_P3') && rows.length === 3 && rows.every((r) => r.head === 'Azqcel'),
    JSON.stringify({ boards, rows: rows.map((r) => r.label) }));
  Lib.fetch = keepFetch;
  Lib._boards.clear();
}

/* "all" lists destinations at once without a key; a sibling card's key
   borrowed afterwards reloads the list with the BKK destinations. */
{
  const keepDash = Lib.apiKeyFromDashboard;
  const keepReach = Lib.reachableDests;
  let giveKey = null;
  Lib.apiKeyFromDashboard = () => new Promise((r) => { giveKey = r; });
  const keys = [];
  Lib.reachableDests = async (_ix, apiKey) => {
    keys.push(apiKey || '');
    return apiKey
      ? { dests: [{ key: 'azkeleti', name: 'Azkeleti' }, { key: 'azfehervar', name: 'Azfehérvár' }], destRoutes: {} }
      : { dests: [{ key: 'azfehervar', name: 'Azfehérvár' }], destRoutes: {} };
  };
  const ed = document.createElement('hungarian-transit-stop-card-plan-editor');
  document.body.appendChild(ed);
  ed._probeKey = async () => {};
  ed.hass = { states: {}, language: 'hu', services: {} };
  ed.setConfig({ language: 'hu', stopId: 'volan_az3', stopName: 'Azkelenföld' });
  await settleTicks();
  const before = ed._dests.map((d) => d.name);
  giveKey('azsibling');
  await settleTicks();
  const after = ed._dests.map((d) => d.name);
  check('a key borrowed after a keyless destination load reloads the list',
    JSON.stringify(before) === '["Azfehérvár"]' && keys.length === 2 && keys[1] === 'azsibling'
    && JSON.stringify(after) === '["Azkeleti","Azfehérvár"]',
    JSON.stringify({ before, after, calls: keys.length, last: keys[keys.length - 1] === 'azsibling' }));
  ed.remove();
  Lib.apiKeyFromDashboard = keepDash;
  Lib.reachableDests = keepReach;
}

/* A failed run's banner and Transitous rows go once FUTÁR answers again,
   even while the through-check is still running. */
{
  const keepFetch = Lib.fetch;
  const keepFill = Lib.fillTransitousIfEmpty;
  const t0 = Math.floor(Date.now() / 1000);
  let down = true;
  const gates = [];
  const stops = { AZE_O: { id: 'AZE_O', name: 'Azeorigo' }, AZE_D: { id: 'AZE_D', name: 'Azecel' }, AZE_E: { id: 'AZE_E', name: 'Azevege' } };
  Lib._boards.clear();
  Lib.fillTransitousIfEmpty = async (rows) => (rows.length ? rows : [{
    tripId: 'motis:aze1', label: 'T9', dep: t0 + 400, sched: t0 + 400, head: 'Azecel', vehicle: 'bus', rawType: 'BUS',
    color: '#000000', text: '#ffffff', travel: null,
  }]);
  Lib.fetch = async (key, path) => {
    if (path === 'arrivals-and-departures-for-stop.json') {
      if (down) throw new Error('HTTP 503');
      return { data: {
        entry: { stopTimes: [{ tripId: 'AZE_T1', stopId: 'AZE_O', departureTime: t0 + 300 }] },
        references: {
          trips: { AZE_T1: { routeId: 'AZE_R', tripHeadsign: 'Azevege' } },
          routes: { AZE_R: { id: 'AZE_R', shortName: '5', type: 'BUS' } },
          stops: { AZE_O: stops.AZE_O },
        },
      } };
    }
    if (path === 'trip-details.json') {
      await new Promise((r) => gates.push(r));
      return { data: { entry: { stopTimes: [
        { stopId: 'AZE_O', departureTime: t0 + 300 },
        { stopId: 'AZE_D', arrivalTime: t0 + 900 },
        { stopId: 'AZE_E', arrivalTime: t0 + 1500 },
      ] }, references: { stops } } };
    }
    return { data: { entry: {}, references: {} } };
  };
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ language: 'hu', stopId: 'AZE_O', stopName: 'Azeorigo', destKey: 'azecel', destName: 'Azecel', apiKey: 'k' });
  await settleTicks(30);
  const broke = !!c._err && c._rows.length === 1;
  down = false;
  Lib._boards.clear();
  const poll = c._pollRun ? c._pollRun.run() : c._reload();
  await settleTicks(30);
  const mid = { err: !!c._err, rows: c._rows.length, loading: c._loading, waiting: gates.length };
  gates.splice(0).forEach((r) => r());
  await poll;
  await settleTicks(30);
  const end = c._rows.map((r) => r.label);
  check('a recovered board drops the old error and Transitous rows while the through-check runs',
    broke && !mid.err && mid.rows === 0 && mid.loading && mid.waiting === 1 && JSON.stringify(end) === '["5"]',
    JSON.stringify({ broke, mid, end }));
  c.remove();
  gates.splice(0).forEach((r) => r());
  Lib.fetch = keepFetch;
  Lib.fillTransitousIfEmpty = keepFill;
  Lib._boards.clear();
}

/* FUTÁR rows a failed poll kept under its banner stay when the next poll
   recovers and its through-check is still running; only the banner goes. */
{
  const keepFetch = Lib.fetch;
  const keepFill = Lib.fillTransitousIfEmpty;
  const t0 = Math.floor(Date.now() / 1000);
  let phase = 'ok';
  let trip = 'AZK_T1';
  const gates = [];
  const stops = { AZK_O: { id: 'AZK_O', name: 'Azkorigo' }, AZK_D: { id: 'AZK_D', name: 'Azkcel' }, AZK_E: { id: 'AZK_E', name: 'Azkvege' } };
  Lib._boards.clear();
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  Lib.fetch = async (key, path, params) => {
    if (path === 'arrivals-and-departures-for-stop.json') {
      if (phase === 'down') throw new Error('HTTP 503');
      return { data: {
        entry: { stopTimes: [{ tripId: trip, stopId: 'AZK_O', departureTime: t0 + 300 }] },
        references: {
          trips: { [trip]: { routeId: 'AZK_R', tripHeadsign: 'Azkvege' } },
          routes: { AZK_R: { id: 'AZK_R', shortName: '5', type: 'BUS' } },
          stops: { AZK_O: stops.AZK_O },
        },
      } };
    }
    if (path === 'trip-details.json') {
      if (params.tripId !== 'AZK_T1') await new Promise((r) => gates.push(r));
      return { data: { entry: { stopTimes: [
        { stopId: 'AZK_O', departureTime: t0 + 300 },
        { stopId: 'AZK_D', arrivalTime: t0 + 900 },
        { stopId: 'AZK_E', arrivalTime: t0 + 1500 },
      ] }, references: { stops } } };
    }
    return { data: { entry: {}, references: {} } };
  };
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ language: 'hu', stopId: 'AZK_O', stopName: 'Azkorigo', destKey: 'azkcel', destName: 'Azkcel', apiKey: 'k' });
  await settleTicks(30);
  const ids = () => c._rawRows.map((r) => r.tripId);
  const first = ids();
  phase = 'down';
  Lib._boards.clear();
  await c._pollRun.run();
  await settleTicks(30);
  const kept = { err: !!c._err, ids: ids() };
  phase = 'ok';
  trip = 'AZK_T2';
  Lib._boards.clear();
  const poll = c._pollRun.run();
  await settleTicks(30);
  const mid = { err: !!c._err, ids: ids(), loading: c._loading, waiting: gates.length };
  gates.splice(0).forEach((r) => r());
  await poll;
  await settleTicks(30);
  const end = ids();
  check('FUTÁR rows kept under a banner stay while the recovered poll checks a new trip',
    JSON.stringify(first) === '["AZK_T1"]' && kept.err && JSON.stringify(kept.ids) === '["AZK_T1"]'
    && !mid.err && JSON.stringify(mid.ids) === '["AZK_T1"]' && !mid.loading && mid.waiting === 1
    && JSON.stringify(end) === '["AZK_T2"]',
    JSON.stringify({ first, kept, mid, end }));
  c.remove();
  gates.splice(0).forEach((r) => r());
  Lib.fetch = keepFetch;
  Lib.fillTransitousIfEmpty = keepFill;
  Lib._boards.clear();
}

/* The integration's FUTÁR coming up after a keyless "all" list loaded
   reloads the destinations once, not on every later state update. */
{
  const keepReach = Lib.reachableDests;
  const access = [];
  Lib.reachableDests = async () => {
    access.push(ed._keyAccess());
    return { dests: [{ key: 'azfehervar', name: 'Azfehérvár' }], destRoutes: {} };
  };
  const ed = document.createElement('hungarian-transit-stop-card-plan-editor');
  document.body.appendChild(ed);
  ed._probeKey = async () => {};
  ed._fillKey = async () => {};
  ed.hass = { states: {}, language: 'hu', services: {} };
  ed.setConfig({ language: 'hu', stopId: 'volan_az4', stopName: 'Azkelenföld' });
  await settleTicks();
  const futarHass = () => ({ states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } } });
  ed.hass = futarHass();
  await settleTicks();
  ed.hass = futarHass();
  await settleTicks();
  check('FUTÁR appearing in hass reloads a keyless destination list once',
    JSON.stringify(access) === '["","integration"]', JSON.stringify(access));
  ed.remove();
  Lib.reachableDests = keepReach;
}

/* A parent station's own board already lists its child poles: an uncapped
   one is not read again pole by pole on every poll. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZC_P1: { id: 'AZC_P1', name: 'Azchub', parentStationId: 'AZC_CSF' },
    AZC_D: { id: 'AZC_D', name: 'Azccel' },
  };
  const boards = [];
  Lib._boards.clear();
  Lib.fetch = async (key, path) => {
    if (path === 'route-details.json') {
      return { data: { entry: { variants: [{ name: 'v', stopIds: ['AZC_P1', 'AZC_D'] }] }, references: { stops: S } } };
    }
    if (path === 'arrivals-and-departures-for-stop.json') {
      boards.push(1);
      return { data: {
        entry: { stopTimes: [
          { tripId: 'AZC_T1', stopId: 'AZC_P1', departureTime: t0 + 600 },
          { tripId: 'AZC_T2', stopId: 'AZC_P1', departureTime: t0 + 59 * 60 },
        ] },
        references: {
          trips: { AZC_T1: { routeId: 'AZC_R', tripHeadsign: 'Azccel' }, AZC_T2: { routeId: 'AZC_R', tripHeadsign: 'Azccel' } },
          routes: { AZC_R: { id: 'AZC_R', shortName: '9', type: 'BUS' } },
          stops: S,
        },
      } };
    }
    return { data: {} };
  };
  const rows = await Lib.departures(IX, 'k', 'AZC_CSF', ['AZC_R'], { key: 'azccel', name: 'Azccel' },
    { originName: 'Azchub', mode: 'bkk', minutesAfter: 60, deferGps: true });
  check('an uncapped parent board is not read again through its saved child pole',
    boards.length === 1 && rows.length === 2, JSON.stringify({ boards: boards.length, rows: rows.length }));
  Lib.fetch = keepFetch;
  Lib._boards.clear();
}

/* A quiet parent board's last departure is well before the horizon's end
   (one bus every 15 minutes): it is complete, not capped, so no poll
   reads its child poles again or looks up the routes on it. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZQK_P1: { id: 'AZQK_P1', name: 'Azqkhub', parentStationId: 'AZQK_CSF' },
    AZQK_D: { id: 'AZQK_D', name: 'Azqkcel' },
  };
  const calls = [];
  Lib._boards.clear();
  Lib.fetch = async (key, path, params) => {
    calls.push(path === 'route-details.json' ? 'route:' + params.routeId : 'board:' + params.stopId);
    if (path === 'route-details.json') {
      return { data: { entry: { variants: [{ name: 'v', stopIds: ['AZQK_P1', 'AZQK_D'] }] }, references: { stops: S } } };
    }
    const stopTimes = [];
    const trips = {};
    for (let i = 0; i < 11; i++) {
      stopTimes.push({ tripId: `AZQK_T${i}`, stopId: 'AZQK_P1', departureTime: t0 + 300 + i * 15 * 60 });
      trips[`AZQK_T${i}`] = { routeId: 'AZQK_R', tripHeadsign: 'Azqkcel' };
    }
    return { data: {
      entry: { stopTimes },
      references: { trips, routes: { AZQK_R: { id: 'AZQK_R', shortName: '9', type: 'BUS' } }, stops: S },
    } };
  };
  const counts = [];
  /* Discovery looks the board's route up once, for poles of the same name
     elsewhere; with a saved route its own pattern lookup is expected. */
  for (const saved of [[], ['AZQK_R']]) {
    for (let poll = 0; poll < 2; poll++) {
      calls.length = 0;
      Lib._boards.clear();
      const rows = await Lib.departures(IX, 'k', 'AZQK_CSF', saved, { key: 'azqkcel', name: 'Azqkcel' },
        { originName: 'Azqkhub', mode: 'bkk', minutesAfter: 180, deferGps: true, cache: {} });
      counts.push(rows.length + ':' + calls.filter((c) => c !== 'route:AZQK_R' || !saved.length).join(','));
    }
  }
  check('a complete parent board is read alone on every poll, its routes looked up once',
    JSON.stringify(counts) === JSON.stringify(['11:board:AZQK_CSF,route:AZQK_R', '11:board:AZQK_CSF',
      '11:board:AZQK_CSF', '11:board:AZQK_CSF']), JSON.stringify(counts));
  Lib.fetch = keepFetch;
  Lib._boards.clear();
}

/* A complete board still finds a pole of the same name in another stop
   area: line 7 leaves the stop's own pole away from the destination, its
   other variant leaves the other area's pole towards it. Only the stop's
   own child pole, whose rows are on the board, is not read again. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZWA_F1: { id: 'AZWA_F1', name: 'Azwhub', parentStationId: 'AZWA_CS' },
    AZWB_F9: { id: 'AZWB_F9', name: 'Azwhub', parentStationId: 'AZWB_CS' },
    AZW_X: { id: 'AZW_X', name: 'Azwmashol' },
    AZW_D: { id: 'AZW_D', name: 'Azwcel' },
  };
  const calls = [];
  Lib._boards.clear();
  Lib.fetch = async (key, path, params) => {
    calls.push(path === 'route-details.json' ? 'route:' + params.routeId
      : path === 'trip-details.json' ? 'trip:' + params.tripId : 'board:' + params.stopId);
    if (path === 'route-details.json') {
      return { data: { entry: { variants: [
        { name: 'Azwmashol', stopIds: ['AZWA_F1', 'AZW_X'] },
        { name: 'Azwcel', stopIds: ['AZWB_F9', 'AZW_D'] },
      ] }, references: { stops: S } } };
    }
    if (path !== 'arrivals-and-departures-for-stop.json') return { data: {} };
    const far = params.stopId === 'AZWB_F9';
    const stopTimes = [];
    const trips = {};
    for (let i = 0; i < 4; i++) {
      const tid = (far ? 'AZW_TC' : 'AZW_TA') + i;
      stopTimes.push({ tripId: tid, stopId: far ? 'AZWB_F9' : 'AZWA_F1', departureTime: t0 + 300 + i * 600 });
      trips[tid] = { routeId: 'AZW_R7', tripHeadsign: far ? 'Azwcel' : 'Azwmashol' };
    }
    return { data: {
      entry: { stopTimes },
      references: { trips, routes: { AZW_R7: { id: 'AZW_R7', shortName: '7', type: 'BUS' } }, stops: S },
    } };
  };
  const cache = {};
  const polls = [];
  for (let poll = 0; poll < 2; poll++) {
    calls.length = 0;
    Lib._boards.clear();
    const rows = await Lib.departures(IX, 'k', 'AZWA_CS', [], { key: 'azwcel', name: 'Azwcel' },
      { originName: 'Azwhub', mode: 'bkk', minutesAfter: 180, deferGps: true, cache });
    polls.push({ rows: rows.map((r) => r.tripId).join(','), calls: calls.join(',') });
  }
  Lib.fetch = keepFetch;
  Lib._boards.clear();
  check('a complete board still reads a same-named pole of another stop area, not its own child pole',
    polls.every((p) => p.rows === 'AZW_TC0,AZW_TC1,AZW_TC2,AZW_TC3')
    && polls[0].calls === 'board:AZWA_CS,route:AZW_R7,board:AZWB_F9'
    && polls[1].calls === 'board:AZWA_CS,board:AZWB_F9',
    JSON.stringify(polls));
}

/* A parent board a few rows short of 60 that ends well before the horizon
   is still cut off: its saved route's child pole fills the rest. */
{
  const keepFetch = Lib.fetch;
  const t0 = Math.floor(Date.now() / 1000);
  const S = {
    AZV_P1: { id: 'AZV_P1', name: 'Azvhub', parentStationId: 'AZV_CSF' },
    AZV_D: { id: 'AZV_D', name: 'Azvcel' },
  };
  const boards = [];
  Lib._boards.clear();
  Lib.fetch = async (key, path, params) => {
    if (path === 'route-details.json') {
      return { data: { entry: { variants: [{ name: 'v', stopIds: ['AZV_P1', 'AZV_D'] }] }, references: { stops: S } } };
    }
    if (path !== 'arrivals-and-departures-for-stop.json') return { data: {} };
    boards.push(params.stopId);
    const pole = params.stopId === 'AZV_P1';
    const stopTimes = [];
    const trips = {};
    if (pole) {
      stopTimes.push({ tripId: 'AZV_LATE', stopId: 'AZV_P1', departureTime: t0 + 50 * 60 });
      trips.AZV_LATE = { routeId: 'AZV_R', tripHeadsign: 'Azvcel' };
    } else {
      for (let i = 0; i < 57; i++) {
        stopTimes.push({ tripId: `AZV_X${i}`, stopId: 'AZV_PX', departureTime: t0 + 120 + i * 20 });
        trips[`AZV_X${i}`] = { routeId: 'AZV_OTHER', tripHeadsign: 'Azvmashol' };
      }
    }
    return { data: {
      entry: { stopTimes },
      references: { trips, routes: { AZV_R: { id: 'AZV_R', shortName: '5', type: 'BUS' }, AZV_OTHER: { id: 'AZV_OTHER', shortName: '6', type: 'BUS' } }, stops: S },
    } };
  };
  const rows = await Lib.departures(IX, 'k', 'AZV_CSF', ['AZV_R'], { key: 'azvcel', name: 'Azvcel' },
    { originName: 'Azvhub', mode: 'bkk', minutesAfter: 90, deferGps: true, cache: {} });
  Lib.fetch = keepFetch;
  Lib._boards.clear();
  check('a parent board a few rows under the 60-row cap still has its child poles read',
    boards.join(',') === 'AZV_CSF,AZV_P1' && rows.some((r) => r.tripId === 'AZV_LATE'),
    JSON.stringify({ boards, rows: rows.map((r) => r.tripId) }));
}

/* ---- Planner review, fifth round: city → rail ---- */

/* A destination named only by its town ends at the town's own station,
   not the nearer Rókus or Kiskundorozsma one of the same feed; an origin
   that cannot reach it does not end at another station instead. */
{
  const IX = indexes();
  const keep = {};
  ['railAfterCity'].forEach((k) => { keep[k] = Lib[k]; });
  const realNow = Date.now;
  const names = ['Tisza Lajos körút', 'Szeged vasútállomás', 'Rókus vasútállomás', 'Kiskundorozsma vasútállomás', 'Dorozsmai út'];
  const stops = names.map((n, i) => ({
    i, id: 'szeged:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 46.2 + i * 0.02, lon: 20.1,
  }));
  const t = [];
  for (let m = 0; m < 24 * 60; m += 10) {
    t.push([0, 'R', [0, 2], [m, m + 5], 3]);
    t.push([0, 'S', [0, 1], [m, m + 15], 3]);
    t.push([0, 'K', [4, 3], [m, m + 4], 3]);
  }
  const idx = {
    stops, t, c: [['1111111', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'szeged', name: 'Szeged — SZKT' }],
    byId: new Map(stops.map((s) => [s.id, s])), byNum: new Map(), byKey: new Map(),
  };
  IX.city = async () => idx;
  const asked = [];
  Lib.railAfterCity = async (_ix, _k, _h, _c, path) => { asked.push(path.hubName); return null; };
  Date.now = () => Date.UTC(2026, 9, 20, 8, 3);
  let main;
  let far;
  try {
    main = await Lib.cityRailJourney(IX, '', null, { id: 'szeged:0', name: 'Tisza Lajos körút' }, { id: 'BKK_005517228', name: 'Szeged' });
    far = await Lib.cityRailJourney(IX, '', null, { id: 'szeged:4', name: 'Dorozsmai út' }, { id: 'BKK_005517228', name: 'Szeged' });
  } finally {
    Date.now = realNow;
  }
  const lastRide = main && [...main.legs].reverse().find((l) => !l.walk);
  check('a destination named by its town ends at that town’s own station, not the first one reached',
    !!lastRide && lastRide.to === 'Szeged vasútállomás' && lastRide.label === 'S',
    JSON.stringify(main && main.legs.map((l) => [l.label || 'walk', l.to])));
  check('an origin that cannot reach the town’s station does not end at another one of the town',
    far == null || !far.legs.some((l) => l.to === 'Kiskundorozsma vasútállomás'),
    JSON.stringify({ legs: far && far.legs.map((l) => [l.label || 'walk', l.to]), asked }));
  Object.assign(Lib, keep);
}

/* The city index's stop row carries the feed's own id as its fifth element
   when the build kept an older id for the stop (keep_stop_ids, Szeged's
   new source): the loader keeps it as fid, and the realtime request names
   the stop by it, as the feed does. */
{
  const keepFetch = Lib._fetchIndexBytes;
  const raw = {
    v: 29,
    o: [['szeged', 'Szeged — SZKT']],
    s: [['szeged:A', 'Anna-kút', '1', 0], ['szeged:OLD', 'Név', '1', 0, 'szeged:NEW'], ['szeged:C', 'Mars tér', '3', 0, '']],
    c: [['1111111', '20000101', '20991231']],
    t: [[0, '1', [0, 1, 2], [480, 482, 484], 3, -1, 'T1']],
  };
  Lib._fetchIndexBytes = async () => ({ status: 200, bytes: new TextEncoder().encode(JSON.stringify(raw)) });
  let idx;
  try {
    idx = await Lib._loadGtfsIndex('http://x/city-index.json?v=20261119', 'errCityHttp', 'errCityGunzip');
  } finally {
    Lib._fetchIndexBytes = keepFetch;
  }
  const d = Lib.rtGtfsDescriptor('szeged', idx, idx.t[0], 0, 2, '20261119');
  const ask = Lib.rtRequest({ tripId: 'gtfs:1:20261119:480:0', rt: d }, {});
  check('a loaded stop row’s fifth element is the stop’s feed id, sent in the realtime request',
    idx.stops[1].id === 'szeged:OLD' && idx.stops[1].fid === 'szeged:NEW'
      && !('fid' in idx.stops[0]) && !('fid' in idx.stops[2])
      && JSON.stringify(ask.req.stops) === '["A","NEW","C"]' && Lib.gtfsStopById(idx, 'szeged:OLD') === idx.stops[1],
    JSON.stringify({ stops: idx.stops.map((st) => [st.id, st.fid]), req: ask && ask.req }));
}

/* A city→rail plan from a saved stop Szeged's feed dropped (November 2026)
   finds no origin: not "Körtöltés utca", whose name contains the saved
   "Töltés utca" and which does reach the station. */
{
  const IX = indexes();
  const keep = { railAfterCity: Lib.railAfterCity };
  const realNow = Date.now;
  const names = ['Körtöltés utca', 'Szeged vasútállomás'];
  const stops = names.map((n, i) => ({
    i, id: 'szeged:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 46.24 + i * 0.01, lon: 20.14,
  }));
  const t = [];
  for (let m = 0; m < 24 * 60; m += 10) t.push([0, 'S', [0, 1], [m, m + 12], 3]);
  const idx = {
    stops, t, c: [['1111111', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'szeged', name: 'Szeged — SZKT' }],
    byId: new Map(stops.map((st) => [st.id, st])), byNum: new Map(), byKey: new Map(stops.map((st) => ['0:' + st.key, st])),
    byAlias: new Map(),
  };
  IX.city = async () => idx;
  Lib.railAfterCity = async () => null;
  Date.now = () => Date.UTC(2026, 10, 19, 8, 3);
  let own;
  let gone;
  try {
    own = await Lib.cityRailJourney(IX, '', null, { id: 'szeged:0', name: 'Körtöltés utca' }, { id: 'BKK_005517228', name: 'Szeged' });
    gone = await Lib.cityRailJourney(IX, '', null, { id: 'szeged:2429103599', name: 'Töltés utca' }, { id: 'BKK_005517228', name: 'Szeged' });
  } finally {
    Date.now = realNow;
    Object.assign(Lib, keep);
  }
  check('Körtöltés utca itself reaches the station', !!own && own.legs.some((l) => l.to === 'Szeged vasútállomás'),
    JSON.stringify(own && own.legs.map((l) => [l.label || 'walk', l.to])));
  check('a gone stop named “Töltés utca” plans nothing, not from Körtöltés utca', gone == null,
    JSON.stringify(gone && gone.legs.map((l) => [l.label || 'walk', l.from, l.to])));
}

/* The origin's other pole is a start of its own: no 3 minute walk to it
   duplicates its paths and eats the station's budget, and a walk that is
   taken first is part of the path it costs. */
{
  const names = ['Fő tér', 'Fő tér', 'Vasútállomás'];
  for (let i = 0; i < 6; i++) names.push('Köztes ' + i);
  const stops = names.map((n, i) => ({
    i, id: 'pecs:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 46.07 + i * 0.001, lon: 18.23,
  }));
  const t = [];
  /* Five ways in from pole 0 (10–13 minutes), one from pole 1 (20): the
     six the station's budget holds, when no walk between the poles
     copies pole 0's at 13–16. */
  for (let r = 0; r < 4; r++) {
    for (let h = 5; h < 23; h++) t.push([0, 'A' + r, [0, 3 + r, 2], [h * 60, h * 60 + 5, h * 60 + 10 + r], 3]);
  }
  for (let h = 5; h < 23; h++) t.push([0, 'B', [1, 2], [h * 60, h * 60 + 20], 3]);
  const idx = { stops, t, c: [['1111111', '20200101', '20991231']], a: [], r: [], ops: [{ i: 0, id: 'pecs', name: 'Pécs — Tüke Busz' }] };
  const paths = Lib.cityHubPaths(idx, stops[0]);
  const sig = (p) => p.edges.map((e) => (e.walk ? 'walk' : e.fromI + '>' + e.toI + ':' + e.routes.join(','))).join('/');
  const sigs = paths.map(sig);
  check('the origin’s other pole adds no walked duplicate, and its own line keeps a place',
    new Set(sigs).size === sigs.length && sigs.some((x) => x === '1>2:B')
    && paths.every((p) => p.edges.reduce((sum, e) => sum + e.minutes, 0) === p.minutes),
    JSON.stringify(paths.map((p) => [p.minutes, sig(p)])));

  const keepGraph = Lib._cityHubGraph;
  const two = [
    { i: 0, op: 0, fold: 'fo ter', name: 'Fő tér' },
    { i: 1, op: 0, fold: 'fo ter b', name: 'Fő tér B' },
    { i: 2, op: 0, fold: 'vasutallomas', name: 'Vasútállomás' },
  ];
  Lib._cityHubGraph = () => ({
    rideAt: new Map([[1, [{ from: 1, to: 2, ride: 10, route: '7', routes: ['7'] }]]]),
    nightAt: new Map(),
    nightUntil: -1,
    walkAt: new Map([[0, [1]], [1, [0]]]),
  });
  let walked;
  try {
    walked = Lib.cityHubPaths({ stops: two }, two[0]);
  } finally {
    Lib._cityHubGraph = keepGraph;
  }
  check('a walk to a neighbouring pole before the first ride is one of the path’s edges',
    walked.length === 1 && walked[0].minutes === 13 && walked[0].edges.length === 2
    && walked[0].edges[0].walk && walked[0].edges[0].minutes === 3 && walked[0].edges[0].from === 'Fő tér',
    JSON.stringify(walked));
}

/* Sunday 03:00: Saturday's night line still runs (27:20, 40 minutes),
   while the day lines, faster and many, start at 05:00. */
{
  const IX = indexes();
  const realNow = Date.now;
  const names = ['Malomvölgyi út', 'Főpályaudvar'];
  for (let i = 0; i < 8; i++) names.push('Köztes ' + i);
  const stops = names.map((n, i) => ({
    i, id: 'pecs:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 46.07 + i * 0.001, lon: 18.23,
  }));
  const t = [];
  for (let r = 0; r < 8; r++) {
    for (let h = 5; h < 23; h++) t.push([0, 'D' + r, [0, 2 + r, 1], [h * 60, h * 60 + 3, h * 60 + 6 + r], 3]);
  }
  /* Calendar 1: Saturdays only. */
  t.push([1, 'N', [0, 1], [27 * 60 + 20, 28 * 60], 3]);
  const idx = {
    stops, t, c: [['1111111', '20200101', '20991231'], ['0000010', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'pecs', name: 'Pécs — Tüke Busz' }],
    byId: new Map(stops.map((s) => [s.id, s])), byNum: new Map(), byKey: new Map(),
  };
  IX.city = async () => idx;
  Date.now = () => Date.UTC(2026, 10, 1, 2, 0);
  let j;
  let noon;
  try {
    j = await Lib.cityRailJourney(IX, '', null, { id: 'pecs:0', name: 'Malomvölgyi út' }, { id: 'BKK_005515131', name: 'Pécs' });
    Date.now = () => Date.UTC(2026, 10, 1, 11, 0);
    noon = Lib.cityHubPaths(idx, stops[0]);
  } finally {
    Date.now = realNow;
  }
  check('after midnight yesterday’s night line is ridden, not the first day line at dawn',
    !!j && j.legs.length === 1 && j.legs[0].label === 'N'
    && j.legs[0].startMs === Date.UTC(2026, 10, 1, 2, 20) && j.legs[0].endMs === Date.UTC(2026, 10, 1, 3, 0),
    JSON.stringify(j && j.legs.map((l) => [l.label || 'walk', l.startMs, l.endMs])));
  check('once the night is over its line is not offered',
    noon.length > 0 && noon.every((p) => p.edges.every((e) => e.routes.indexOf('N') < 0)),
    JSON.stringify(noon.map((p) => p.edges.map((e) => e.routes.join(',')))));
}

/* At a chosen time the full map of an itinerary without geometry does not
   plan again for "now" and replace the open itinerary. */
{
  const keep = { planJourney: Lib.planJourney, fillJourneyShapes: Lib.fillJourneyShapes };
  let planned = 0;
  const fresh = { durationMin: 9, transfers: 0, walkMin: 0, waitMin: 0, legs: [] };
  Lib.planJourney = async () => { planned += 1; return fresh; };
  Lib.fillJourneyShapes = async () => {};
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_A', stopName: 'A', destKey: 'b', destName: 'B' });
  const open = { durationMin: 30, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label: '7', minutes: 30, from: 'A', to: 'B' }] };
  await showItineraries(pc, { mode: 'depart', at: Date.now() + 3600 * 1000 }, [open]);
  try {
    await pc._openJourneyMap();
  } finally {
    Object.assign(Lib, keep);
  }
  check('a chosen time’s itinerary map does not plan for now or replace the open itinerary',
    planned === 0 && pc._plan.shown === open && pc._plan.list[0] === open,
    JSON.stringify({ planned, replaced: pc._plan.shown !== open }));
  pc._closeVehicleMap();
  pc.remove();
}

/* With a destination and every saved pole a child of the parent, only the
   parent's board is read: when it fails, the child poles' boards stand in
   instead of the whole board failing. */
{
  const keep = { op: Lib.originPoles, kids: Lib.childPolesOf, board: Lib.departureBoard };
  const t0 = Math.floor(Date.now() / 1000);
  const board = (pid) => ({ data: {
    entry: { stopId: pid, stopTimes: [{ stopId: pid, tripId: 'AZP_T' + pid, departureTime: t0 + (pid === 'AZP_K1' ? 300 : 900) }] },
    references: {
      trips: { ['AZP_T' + pid]: { routeId: 'AZP_R', tripHeadsign: 'Azpcel' } },
      routes: { AZP_R: { id: 'AZP_R', shortName: '7', type: 'BUS' } },
      stops: {},
    },
  } });
  const calls = [];
  let opCalls = 0;
  Lib.originPoles = async () => {
    opCalls += 1;
    return ['AZP_P', 'AZP_K1', 'AZP_K2'];
  };
  Lib.childPolesOf = () => new Set(['AZP_K1', 'AZP_K2']);
  Lib.departureBoard = async (_k, pid) => {
    calls.push(pid);
    if (pid === 'AZP_P') throw new Error('parent timeout');
    return board(pid);
  };
  let rows = null;
  let threw = '';
  try {
    rows = await Lib.departures(IX, 'k', 'AZP_P', ['AZP_R'], { key: 'azpcel', name: 'Azpcel' },
      { originName: 'Azporigo', mode: 'bkk', minutesAfter: 60, deferGps: true, cache: {} });
  } catch (err) {
    threw = String(err && err.message);
  }
  check('a failed parent board falls back to its saved child poles',
    !threw && rows && rows.length === 2 && calls.indexOf('AZP_K1') >= 0 && calls.indexOf('AZP_K2') >= 0,
    JSON.stringify({ threw, rows: rows && rows.map((r) => r.tripId), calls }));
  /* The failed parent board has no span: it is not "capped", so the
     outage does not set off discovery's extra lookups. */
  check('a failed parent board does not set off route discovery',
    opCalls === 1 && calls.length === 3, JSON.stringify({ opCalls, calls }));
  Object.assign(Lib, { originPoles: keep.op, childPolesOf: keep.kids, departureBoard: keep.board });
}

/* Only a MÁV station's id carries an ELVIRA code: a Szeged city stop's
   longer number is not one, and does not make the destination a station. */
check('a city stop number is not an ELVIRA station code',
  Lib.elviraStationCode('szeged:2430584836') === ''
  && !Lib.isRailDest({ id: 'szeged:2430584836', name: 'Azr utca' })
  && Lib.elviraStationCode('hu-mav_005501024') === '005501024'
  && Lib.elviraStationCode('005510017') === '005510017'
  && Lib.elviraStationCode('BKK_0055110170') === '');

/* A stop without coordinates (lat: null) is looked up by name, not
   planned from 0,0. */
{
  const keep = { geo: Lib.transitousGeocode, fetch: Lib.fetch };
  Lib.transitousGeocode = async () => [{ id: 'azs', name: 'Azsplace', lat: 47.49, lon: 19.06, type: 'STOP' }];
  Lib.fetch = async () => ({ data: { references: { stops: {} } } });
  const place = await Lib.transitousPlace({ id: 'BKK_AZS', name: 'Azsplace', lat: null, lon: null });
  const vertex = await Lib.planPlace('k', { id: '', name: 'Azsplace', lat: null, lon: null });
  check('missing coordinates are not 0,0 for Transitous or the FUTÁR planner',
    place === '47.49,19.06' && vertex === '', JSON.stringify({ place, vertex }));
  Object.assign(Lib, { transitousGeocode: keep.geo, fetch: keep.fetch });
}

/* One vehicle filed under two route keys (12 and SZ12) goes to one row. */
{
  const t0 = Math.floor(Date.now() / 1000);
  const rows = [
    { tripId: 'gtfs:azu1', label: '12', headsign: '', dep: t0 + 60, vehicle: 'bus' },
    { tripId: 'gtfs:azu2', label: 'SZ12', headsign: '', dep: t0 + 120, vehicle: 'bus' },
  ];
  Lib.applyCoachGps(rows, [{ route: 'SZ12', lat: 47.2, lon: 18.4, head: '', tripId: 'azuv1' }], t0);
  const withGps = rows.filter((r) => Lib.mapGpsLatLon(r.lat, r.lon)).length;
  check('one coach GPS position is given to one row only', withGps === 1,
    JSON.stringify(rows.map((r) => [r.label, r.lat, r.lon])));
}

/* A carried coach position only bridges the lookup: matched, it is
   replaced; unmatched, it goes. */
{
  const t0 = Math.floor(Date.now() / 1000);
  const rows = [
    { tripId: 'gtfs:azv1', label: '1100', headsign: '', dep: t0 + 60, vehicle: 'coach', lat: 47.1, lon: 18.1, gpsCarried: true },
    { tripId: 'gtfs:azv2', label: '1200', headsign: '', dep: t0 + 60, vehicle: 'coach', lat: 47.3, lon: 18.3, gpsCarried: true },
  ];
  Lib.applyCoachGps(rows, [{ route: '1100', lat: 47.15, lon: 18.15, head: '', tripId: 'azvv1' }], t0);
  check('a carried coach position is replaced or dropped by the lookup',
    rows[0].lat === 47.15 && !rows[0].gpsCarried && rows[1].lat == null && !rows[1].gpsCarried,
    JSON.stringify(rows));
}

/* A poll's GTFS rows arrive before FUTÁR: the FUTÁR rows on screen stay
   beside them until FUTÁR answers. */
{
  const keep = {
    op: Lib.originPoles, board: Lib.departureBoard, volan: Lib.volanDepartures,
    fill: Lib.fillTransitousIfEmpty, gps: Lib.attachCoachGps, travel: Lib.travelMin,
  };
  const t0 = Math.floor(Date.now() / 1000);
  const board = { data: {
    entry: { stopId: 'BKK_AZW_O', stopTimes: [{ tripId: 'BKK_AZW_T1', departureTime: t0 + 600 }] },
    references: {
      trips: { BKK_AZW_T1: { routeId: 'AZW_R', tripHeadsign: 'Azwcel' } },
      routes: { AZW_R: { id: 'AZW_R', shortName: '800', type: 'COACH' } },
      stops: {},
    },
  } };
  let gate = null;
  Lib.originPoles = async () => [];
  Lib.departureBoard = async () => {
    if (gate) await gate.p;
    return board;
  };
  Lib.volanDepartures = async () => [{ tripId: 'gtfs:azw', label: '820', head: 'Azwcel', dep: t0 + 900, sched: t0 + 900, vehicle: 'coach', rawType: 'BUS', travel: 30 }];
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  Lib.attachCoachGps = async (_h, rows) => rows;
  Lib.travelMin = async () => null;
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { states: {}, language: 'hu', services: {} };
  c.setConfig({ language: 'hu', stopId: 'BKK_AZW_O', stopName: 'Azworigo', destKey: 'azwcel', destName: 'Azwcel', volan: true, apiKey: 'k' });
  await settleTicks(30);
  const first = c._rows.map((r) => r.label).sort().join(',');
  const seen = [];
  const paint = c._paint.bind(c);
  c._paint = () => {
    seen.push(c._rows.map((r) => r.label).sort().join(','));
    paint();
  };
  let release = null;
  gate = { p: new Promise((r) => { release = r; }) };
  const poll = c._pollRun.run();
  await settleTicks(30);
  release();
  await poll;
  await settleTicks(30);
  check('GTFS rows painted before FUTÁR answers keep the FUTÁR rows',
    first === '800,820' && seen.length > 0 && seen.every((s) => s === '800,820'),
    JSON.stringify({ first, seen }));
  c.remove();
  Object.assign(Lib, {
    originPoles: keep.op, departureBoard: keep.board, volanDepartures: keep.volan,
    fillTransitousIfEmpty: keep.fill, attachCoachGps: keep.gps, travelMin: keep.travel,
  });
}

/* A key probe that could not reach FUTÁR is asked again after a while:
   the key is not marked bad, and it does not stay unverified for good. */
{
  const IX = indexes();
  const keep = { probe: Lib.probeApiKey };
  let calls = 0;
  let fail = true;
  Lib.probeApiKey = async () => {
    calls += 1;
    return fail ? { ok: false, code: 'errApiKeyProbe' } : { ok: true };
  };
  IX.city = async () => ({ ops: [] });
  const hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } } };
  const ed = document.createElement('hungarian-transport-card-editor');
  ed._ctx.indexes = () => IX;
  document.body.appendChild(ed);
  ed.setConfig({ type: 'custom:hungarian-transport-card', language: 'hu' });
  ed.hass = hass;
  await settleTicks();
  const afterFail = { calls, keyOk: ed._keyOk };
  ed.hass = Object.assign({}, hass, { states: { x: 1 } });
  await settleTicks();
  const inWindow = calls;
  fail = false;
  ed._probeRetryMs = 0;
  ed._probeRetryAt = 0;
  ed.hass = Object.assign({}, hass, { states: { x: 2 } });
  await settleTicks();
  check('an unreachable key probe is retried later, not marked bad for good',
    afterFail.calls === 1 && afterFail.keyOk == null && inWindow === 1 && calls === 2 && ed._keyOk === true
    && !ed.querySelector('#err').textContent,
    JSON.stringify({ afterFail, inWindow, calls, keyOk: ed._keyOk, err: ed.querySelector('#err').textContent }));
  ed.remove();
  Object.assign(Lib, { probeApiKey: keep.probe });
}

/* A search typed while the sibling-key lookup runs waits for that lookup
   instead of starting a second one. */
{
  const keep = { dash: Lib.apiKeyFromDashboard };
  let calls = 0;
  let release = null;
  Lib.apiKeyFromDashboard = async () => {
    calls += 1;
    await new Promise((r) => { release = r; });
    return '';
  };
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed._probeKey = async () => {};
  ed.setConfig({ type: 'custom:hungarian-transport-card', language: 'hu' });
  ed.hass = { states: {}, language: 'hu', services: {} };
  await settleTicks();
  const search = ed._search('Azy', 'origin');
  await settleTicks();
  const during = calls;
  if (release) release();
  await search;
  await settleTicks();
  check('a search during the sibling-key lookup does not start a second one',
    during === 1, JSON.stringify({ during, calls }));
  ed.remove();
  Lib.apiKeyFromDashboard = keep.dash;
}

/* An index file that is not an index (an HTML page) is not downloaded and
   parsed again on every lookup; a relative index URL still finds shapes. */
{
  const keep = { bytes: Lib._fetchIndexBytes, gz: Lib._fetchJsonGz };
  const fetched = [];
  Lib._fetchIndexBytes = async (url) => {
    fetched.push(url);
    if (/azzbad/.test(url)) return { status: 200, bytes: new TextEncoder().encode('<html>no</html>') };
    return { status: 200, bytes: new TextEncoder().encode(JSON.stringify({ v: 1, s: [], t: [] })) };
  };
  const bad = Lib.indexResolver({ volanIndex: 'http://localhost:8123/local/azzbad/volan-index.json.gz' });
  const errs = [];
  for (let i = 0; i < 3; i++) {
    try {
      await bad.volan();
    } catch (err) {
      errs.push(err && err.i18nKey);
    }
  }
  const badFetches = fetched.filter((u) => /azzbad/.test(u)).length;
  const idx = await Lib.indexResolver({ cityIndex: '/local/azzrel/city-index.json.gz' }).city();
  const shardUrls = [];
  Lib._fetchJsonGz = async (url) => {
    shardUrls.push(url);
    return { p: [] };
  };
  let shapeErr = '';
  try {
    await Lib.gtfsShape({ base: idx.url, dir: 'sh-azz', n: 1, id: 0 });
  } catch (err) {
    shapeErr = String(err && err.message);
  }
  check('a broken index is not refetched on every lookup',
    badFetches === 1 && errs.length === 3 && errs.every((k) => k === 'errIndexParse'),
    JSON.stringify({ badFetches, errs }));
  check('a relative index URL still resolves its shape shards',
    !shapeErr && shardUrls[0] === 'http://localhost:8123/local/azzrel/sh-azz/00.json.gz',
    JSON.stringify({ url: idx.url, shapeErr, shardUrls }));
  Object.assign(Lib, { _fetchIndexBytes: keep.bytes, _fetchJsonGz: keep.gz });
}

/* A corrupt or truncated gzip index is a lasting failure with its own
   message, not a bare TypeError downloaded again on every lookup. */
{
  const keep = Lib._fetchIndexBytes;
  /* A gzip header cut off two bytes into the deflate stream. */
  const cut = new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0x03, 0xab, 0x56]);
  let fetches = 0;
  Lib._fetchIndexBytes = async () => {
    fetches += 1;
    return { status: 200, bytes: cut };
  };
  const bad = Lib.indexResolver({ volanIndex: 'http://localhost:8123/local/azzgz/volan-index.json.gz' });
  const errs = [];
  for (let i = 0; i < 3; i++) {
    try {
      await bad.volan();
    } catch (err) {
      errs.push(err && err.i18nKey);
    }
  }
  check('a corrupt gzip index fails with a coded error and is not refetched',
    fetches === 1 && errs.length === 3 && errs.every((k) => k === 'errIndexParse'),
    JSON.stringify({ fetches, errs }));
  Lib._fetchIndexBytes = keep;
}

/* A shapes folder that answers 404 was replaced by a newer index's (a HACS
   update swaps the whole folder): the index is loaded again, so the next
   poll's rows name the new folder, but not on every map open. */
{
  const keep = { bytes: Lib._fetchIndexBytes, gz: Lib._fetchJsonGz };
  let dir = 'volan-shapes-old';
  const fetched = [];
  Lib._fetchIndexBytes = async (url) => {
    fetched.push(url);
    return { status: 200, bytes: new TextEncoder().encode(JSON.stringify({ v: 1, sh: { dir, n: 64 }, s: [], t: [] })) };
  };
  Lib._fetchJsonGz = async (url) => {
    if (/volan-shapes-old/.test(url)) {
      const err = new Error('HTTP 404');
      err.status = 404;
      throw err;
    }
    return { p: [] };
  };
  const lib = Lib.indexResolver({ volanIndex: 'http://localhost:8123/local/azzsh/volan-index.json.gz' });
  const before = await lib.volan();
  dir = 'volan-shapes-new';
  const ref = { base: before.url, dir: before.sh.dir, n: 64, id: 3 };
  for (let i = 0; i < 2; i++) await Lib.gtfsShape({ ...ref, id: 3 + i }).catch(() => null);
  const after = await lib.volan();
  await Lib.gtfsShape({ ...ref, id: 5 }).catch(() => null);
  await lib.volan();
  check('a 404 shapes folder reloads the index once',
    after.sh.dir === 'volan-shapes-new' && fetched.length === 2,
    JSON.stringify({ dir: after.sh.dir, fetched: fetched.length }));
  Object.assign(Lib, { _fetchIndexBytes: keep.bytes, _fetchJsonGz: keep.gz });
}

/* ---- Sixth review: hop card and its libraries ---- */

/* A position the sensor or EMMA gives a GTFS/MOTIS row is enrichment's
   own: carried to the next poll, it is not dropped by a coach lookup that
   matched no coach (the map dot blinked out every other poll). */
{
  const t0 = Math.floor(Date.now() / 1000);
  const hass = { states: { 'sensor.bac': { attributes: { vehicles: [
    { tripId: 'elvira:bac', trainNumber: '2512', label: '2512', lat: 47.5, lon: 19.0 },
    { label: 'BACNEV', lat: 47.7, lon: 19.3 },
  ] } } } };
  const rows = [
    { tripId: 'gtfs:BAC1', label: 'G20', trainNumber: '2512', vehicle: 'rail', dep: t0 + 600, sched: t0 + 600, lat: 47.4, lon: 18.9, gpsCarried: true },
    { tripId: 'motis:BAC2', label: 'BACNEV', vehicle: 'rail', dep: t0 + 700, sched: t0 + 700, lat: 47.6, lon: 19.2, gpsCarried: true },
  ];
  Lib.enrichFromHass(hass, rows);
  const flags = rows.map((r) => !!r.gpsCarried);
  Lib.applyCoachGps(rows, [], t0);
  check('a sensor or EMMA position is not dropped by an unmatched coach lookup',
    JSON.stringify(flags) === '[false,false]'
    && rows[0].lat === 47.5 && rows[0].lon === 19 && rows[1].lat === 47.7 && rows[1].lon === 19.3,
    JSON.stringify({ flags, rows: rows.map((r) => [r.lat, r.lon, r.gpsCarried]) }));
}

/* The same, through the card's polls: a MOTIS train whose position comes
   from a sensor keeps it on every poll while the coach lookup is slow and
   matches nothing. */
{
  const keep = {
    dep: Lib.departures, fill: Lib.fillTransitousIfEmpty, elvira: Lib.hasElvira,
    coach: Lib.coachPositions, travel: Lib.travelMin,
  };
  const t0 = Math.floor(Date.now() / 1000);
  Lib.departures = async () => [{ tripId: 'motis:BAD', label: 'S70', vehicle: 'rail', rawType: 'RAIL', trainNumber: '5270', dep: t0 + 600, sched: t0 + 600, head: 'Badcel' }];
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  Lib.hasElvira = () => false;
  Lib.coachPositions = async () => {
    await new Promise((r) => setTimeout(r, 5));
    return [];
  };
  Lib.travelMin = async () => null;
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c.hass = { language: 'hu', services: {}, states: { 'sensor.bad': { attributes: { vehicles: [{ trainNumber: '5270', label: 'S70', lat: 47.6, lon: 19.1 }] } } } };
  c.setConfig({ language: 'hu', stopId: 'BKK_BAD_O', stopName: 'Badorigo', destKey: 'badcel', destName: 'Badcel', mav: true, apiKey: 'k' });
  await new Promise((r) => setTimeout(r, 40));
  const seen = [];
  for (let i = 0; i < 3; i++) {
    await c._pollRun.run();
    await new Promise((r) => setTimeout(r, 20));
    seen.push((c._rows || []).map((r) => (r.hasGps ? r.lat + ',' + r.lon : 'none')).join('|'));
  }
  check('a sensor position stays on the card on every poll',
    seen.length === 3 && seen.every((s) => s === '47.6,19.1'), JSON.stringify(seen));
  c.remove();
  Object.assign(Lib, {
    departures: keep.dep, fillTransitousIfEmpty: keep.fill, hasElvira: keep.elvira,
    coachPositions: keep.coach, travelMin: keep.travel,
  });
}

/* One EMMA vehicle is one train: two unnumbered rows with the same name
   do not both get its position, and a numbered row comes first. */
{
  const t0 = Math.floor(Date.now() / 1000);
  const twin = [
    { tripId: 'gtfs:BAF1', label: 'BAFNEV', vehicle: 'rail', dep: t0 + 300 },
    { tripId: 'gtfs:BAF2', label: 'BAFNEV', vehicle: 'rail', dep: t0 + 3900 },
  ];
  applyEmma(twin, [{ label: 'BAFNEV', lat: 46.9, lon: 17.9, trip: { tripShortName: 'BAFNEV' } }]);
  const numbered = [
    { tripId: 'gtfs:BAG1', label: 'BAGNEV', vehicle: 'rail', dep: t0 + 300 },
    { tripId: 'gtfs:BAG2', label: 'BAGNEV', trainNumber: '1952', vehicle: 'rail', dep: t0 + 3900 },
  ];
  applyEmma(numbered, [{ label: 'BAGNEV', lat: 46.8, lon: 17.8, trip: { tripShortName: '1952 BAGNEV' } }]);
  const pos = (list) => list.map((r) => (Lib.mapGpsLatLon(r.lat, r.lon) ? r.lat : null));
  check('one EMMA vehicle is given to one row only',
    JSON.stringify(pos(twin)) === '[46.9,null]' && JSON.stringify(pos(numbered)) === '[null,46.8]',
    JSON.stringify({ twin: pos(twin), numbered: pos(numbered) }));
}

/* City feed → rail: the destination is a hub only by its own place when
   both have one, and by name only in its own town's feed. Székesfehérvár's
   "Vasútállomás" is not Szombathely's, and "Győr" is not Győr-Szabadhegy
   2.2 km off: those journeys take the train, or there is none. */
{
  const IX = indexes();
  const keep = {};
  ['searchStops', 'elviraBetween'].forEach((k) => { keep[k] = Lib[k]; });
  const day = Lib.volanDay(0);
  const m = day.mins;
  const idx = {
    c: [['1111111', '20000101', '20991231']],
    ops: [
      { i: 0, id: 'szekesfehervar', name: 'Székesfehérvár — helyi' },
      { i: 1, id: 'szombathely', name: 'Szombathely — Blaguss' },
      { i: 2, id: 'volan-gyor', name: 'Győr' },
    ],
    byNum: new Map(),
    byKey: new Map(),
    stops: [
      ['szekesfehervar:B419', 'Agyag utca', 47.2, 18.43, 0],
      ['szekesfehervar:2', 'Vasútállomás', 47.1838, 18.4245, 0],
      ['szombathely:51150', 'Vasútállomás', 47.23702, 16.63181, 1],
      ['volan-gyor:1', 'Győr (Gyirmót), Ménfői út', 47.64, 17.66, 2],
      ['volan-gyor:2', 'Győr, Szabadhegy, vasútállomás', 47.6721, 17.6612, 2],
    ].map(([id, name, lat, lon, op], i) => ({ i, op, id, name, key: Lib.norm(name), fold: Lib.fold(name), lat, lon })),
    t: [[0, '38', [0, 1], [m + 10, m + 29]], [0, '37', [3, 4], [m + 10, m + 30]]],
  };
  IX.city = async () => idx;
  /* A bare "Vasútállomás" is answered with some town's station. */
  Lib.searchStops = async (_ix, _k, q, mode) => {
    if (mode !== 'mav') return [];
    if (/szombathely/i.test(q)) return [{ id: 'BKK_005504034', name: 'Szombathely', lat: 47.2335, lon: 16.6297 }];
    if (/győr/i.test(q)) {
      return [
        { id: 'BKK_005504200', name: 'Győr-Szabadhegy', lat: 47.6725, lon: 17.6605 },
        { id: 'BKK_005504209', name: 'Győr', lat: 47.6815, lon: 17.6337 },
      ];
    }
    return [{ id: 'BKK_005503269', name: 'Székesfehérvár', lat: 47.18361, lon: 18.42472 }];
  };
  let asked = [];
  let trains = true;
  Lib.elviraBetween = async (_ix, _hass, from, to) => {
    asked.push({ from, to });
    if (!trains) return [];
    return [{ label: 'IC 900', dep: day.base + (m + 50) * 60, travel: 90, head: 'Terminus', destHit: true }];
  };
  const hass = { states: {} };
  const legsOf = (j) => (j ? j.legs.map((l) => (l.walk ? 'walk' : l.label) + '>' + l.to) : null);
  const agyag = { id: 'szekesfehervar:B419', name: 'Agyag utca' };
  const szhely = { id: 'szombathely:51150', name: 'Vasútállomás', lat: 47.23702, lon: 16.63181 };
  const last = (j) => j && j.legs[j.legs.length - 1];

  const placed = await Lib.cityRailJourney(IX, '', hass, agyag, szhely);
  check('another town’s "Vasútállomás" with coordinates is reached by train, not by the bus to this town’s',
    !!placed && last(placed).label === 'IC 900' && last(placed).to === 'Szombathely'
    && placed.legs.some((l) => l.label === '38' && l.to === 'Vasútállomás')
    && asked.length === 1 && asked[0].from === 'BKK_005503269' && asked[0].to === '005504034',
    JSON.stringify({ legs: legsOf(placed), asked }));
  asked = [];
  const named = await Lib.cityRailJourney(IX, '', hass, agyag, { id: szhely.id, name: szhely.name });
  check('without coordinates another town’s "Vasútállomás" is not this town’s by name',
    !!named && last(named).label === 'IC 900' && asked.length === 1 && asked[0].to === '005504034',
    JSON.stringify({ legs: legsOf(named), asked }));
  trains = false;
  asked = [];
  const noTrain = await Lib.cityRailJourney(IX, '', hass, agyag, szhely);
  check('with no train to another town’s station there is no journey, not a bus ride to the wrong town',
    noTrain === null && asked.length === 1, JSON.stringify({ legs: legsOf(noTrain), asked }));

  const gyirmot = { id: 'volan-gyor:1', name: 'Győr (Gyirmót), Ménfői út' };
  const gyor = { id: 'BKK_005504209', name: 'Győr', lat: 47.6807, lon: 17.634 };
  asked = [];
  const gyorNone = await Lib.cityRailJourney(IX, '', hass, gyirmot, gyor);
  trains = true;
  asked = [];
  const gyorRail = await Lib.cityRailJourney(IX, '', hass, gyirmot, gyor);
  check('"Győr" does not end at Győr-Szabadhegy 2.2 km off: the train takes it on, or there is no journey',
    gyorNone === null && !!gyorRail && last(gyorRail).label === 'IC 900'
    && asked.length === 1 && asked[0].from === 'BKK_005504200' && asked[0].to === '005504209',
    JSON.stringify({ none: legsOf(gyorNone), rail: legsOf(gyorRail), asked }));
  asked = [];
  const atHub = await Lib.cityRailJourney(IX, '', hass, gyirmot,
    { id: 'BKK_005504200', name: 'Győr-Szabadhegy', lat: 47.6725, lon: 17.6605 });
  check('a hub by the destination’s own place is it: the bus ends there, no train',
    !!atHub && last(atHub).label === '37' && last(atHub).to === 'Győr, Szabadhegy, vasútállomás' && asked.length === 0,
    JSON.stringify({ legs: legsOf(atHub), asked }));
  Object.assign(Lib, keep);
}

/* A replan from the journey map redraws the card's own journey box, and an
   OSM way origin (way/…) is a place: no destinations are looked up for it. */
{
  const keep = {
    planJourney: Lib.planJourney,
    fillJourneyShapes: Lib.fillJourneyShapes,
    journeyMapSegments: Lib.journeyMapSegments,
    reachableDests: Lib.reachableDests,
  };
  const layer = () => ({ addTo() { return this; } });
  const L = {
    map: () => ({
      setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
    }),
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  pc._rows = [];
  const stale = { durationMin: 11, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label: 'OLD7', color: '009EE3', minutes: 11, from: 'A', to: 'B' }] };
  const fresh = { durationMin: 23, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label: 'NEW9', color: '009EE3', minutes: 23, from: 'A', to: 'B', shape: [[47.5, 19.0], [47.52, 19.05]] }] };
  pc._plan.adopt(stale);
  pc._paint();
  await settleTicks();
  const box = () => (pc.shadowRoot.querySelector('.journey-plan') || {}).textContent || '';
  const before = box();
  let replans = 0;
  Lib.planJourney = async () => { replans += 1; return fresh; };
  Lib.fillJourneyShapes = async () => {};
  Lib.journeyMapSegments = (j) => (j && j.legs.some((l) => l.shape)
    ? [{ walk: false, color: '#009EE3', shape: j.legs[0].shape, from: 'A', to: 'B' }] : []);
  await pc._openJourneyMap();
  await settleTicks();
  check('a replan from the journey map redraws the card’s journey box',
    replans === 1 && pc._plan.shown === fresh && /OLD7/.test(before) && /NEW9/.test(box()) && !/OLD7/.test(box()),
    JSON.stringify({ replans, before, after: box() }));
  pc._closeVehicleMap();

  delete pc._loadDests;
  let looked = 0;
  Lib.reachableDests = async () => { looked += 1; return { dests: [{ key: 'x', name: 'X' }], destRoutes: {} }; };
  pc._fillKey = async () => {};
  pc._config = Object.assign({}, pc._config, { stopId: 'way/[123456]', stopName: 'Some square', stopKind: '' });
  await pc._loadDests();
  check('an OSM way origin is a place: its destinations are not looked up',
    looked === 0 && pc._dests.length === 0, JSON.stringify({ looked, dests: pc._dests.length }));
  pc._config = Object.assign({}, pc._config, { stopId: 'BKK_F00001', stopName: 'A' });
  await pc._loadDests();
  check('a stop origin still looks its destinations up', looked === 1 && pc._dests.length === 1, String(looked));
  Object.assign(Lib, keep);
  pc.remove();
}

/* ---- Seventh review: planner and card library ---- */

/* A swap while the journey map's replan is in flight: the old pair's plan
   must not replace the new pair's journey, paint, or open a map. */
{
  const keep = {
    planJourney: Lib.planJourney,
    fillJourneyShapes: Lib.fillJourneyShapes,
    journeyMapSegments: Lib.journeyMapSegments,
  };
  const layer = () => ({ addTo() { return this; } });
  const L = {
    map: () => ({
      setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
    }),
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  pc._rows = [];
  const mk = (label) => ({ durationMin: 10, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label, color: '009EE3', minutes: 10, from: 'x', to: 'y' }] });
  pc._plan.adopt(mk('NOSHAPE7'));
  pc._paint();
  await settleTicks();
  Lib.fillJourneyShapes = async () => {};
  Lib.journeyMapSegments = () => [];
  let release = () => {};
  const calls = [];
  Lib.planJourney = (_ix, _k, o, d) => {
    calls.push(o.name + '->' + d.name);
    if (o.name === 'A') return new Promise((r) => { release = () => r(mk('OLD_A_TO_B')); });
    return Promise.resolve(mk('NEW_B_TO_A'));
  };
  const opening = pc._openJourneyMap();
  await settleTicks();
  pc._swapPlan();
  pc._considerJourney();
  await settleTicks();
  const box = () => (pc.shadowRoot.querySelector('.journey-plan') || {}).textContent || '';
  const mid = box();
  release();
  await opening;
  await settleTicks();
  const after = box();
  check('a swap during the journey map’s replan keeps the new pair’s plan: no old box, no old map',
    /NEW_B_TO_A/.test(mid) && /NEW_B_TO_A/.test(after) && !/OLD_A_TO_B/.test(after)
    && pc._plan.shown && pc._plan.shown.legs[0].label === 'NEW_B_TO_A' && !pc._mapOverlay && pc._openingMap === '',
    JSON.stringify({ calls, mid, after, label: pc._plan.shown && pc._plan.shown.legs[0].label, overlay: !!pc._mapOverlay }));
  pc._closeVehicleMap();
  Object.assign(Lib, keep);
  pc.remove();
}

/* Another itinerary opened while the journey map still loads: the map must
   not draw the one the card no longer shows, and the new one's Map click
   is not dropped. */
{
  const keep = { fillJourneyShapes: Lib.fillJourneyShapes, journeyMapSegments: Lib.journeyMapSegments };
  const layer = () => ({ addTo() { return this; }, on() { return this; }, bindTooltip() { return this; } });
  const L = {
    map: () => ({
      setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
    }),
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'en', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  const mk = (label, min) => ({
    durationMin: min, transfers: 0, walkMin: 0, waitMin: 0,
    legs: [{ walk: false, label, color: '009EE3', minutes: min, from: 'x', to: 'y', shape: [[47.5, 19.0], [47.52, 19.05]] }],
  });
  const j1 = mk('FIRST1', 41);
  const j3 = mk('THIRD3', 63);
  Lib.journeyMapSegments = (j) => (j ? [{ walk: false, color: '#009EE3', shape: j.legs[0].shape, from: 'x', to: 'y' }] : []);
  Lib.fillJourneyShapes = async () => {};
  await showItineraries(pc, { mode: 'depart', at: Date.now() + 3600000 }, [j1, mk('SECOND2', 52), j3]);
  const pick = (i) => pc._plan.openItinerary(i);
  const foot = () => (pc._mapOverlay ? pc._mapOverlay.querySelector('.ht-map-foot').textContent : '');
  pick(0);
  let held = deferred();
  Lib.fillJourneyShapes = (j) => (j === j1 ? held.p : Promise.resolve());
  const first = pc._openJourneyMap();
  await settleTicks();
  pick(2);
  held.resolve();
  await first;
  await settleTicks();
  const dropped = { overlay: !!pc._mapOverlay, foot: foot(), opening: pc._openingMap };
  pc._closeVehicleMap();
  pick(0);
  held = deferred();
  const again = pc._openJourneyMap();
  await settleTicks();
  pick(2);
  await pc._openJourneyMap();
  held.resolve();
  await again;
  await settleTicks();
  const reopened = foot();
  check('a journey map still loading when another itinerary opens draws neither the old one nor drops the new click',
    !dropped.overlay && dropped.opening === '' && /63/.test(reopened) && !/41/.test(reopened) && pc._openingMap === '',
    JSON.stringify({ dropped, reopened, opening: pc._openingMap }));
  pc._closeVehicleMap();
  /* The same, from the itineraries' own Map buttons: the first open kept
     its button, which opening the third itinerary repainted away. Closing
     the map puts the focus on the Map button the card shows now. */
  const pmap = () => pc.shadowRoot.querySelector('#pmap');
  pick(0);
  pc._paintJourney();
  const btnA = pmap();
  pc._focusTarget = () => ({ el: btnA, ref: null });
  held = deferred();
  const fromA = pc._openJourneyMap();
  await settleTicks();
  pick(2);
  pc._paintJourney();
  const btnB = pmap();
  let focused = '';
  btnB.focus = () => { focused = 'B'; };
  pc._focusTarget = () => ({ el: btnB, ref: null });
  await pc._openJourneyMap();
  held.resolve();
  await fromA;
  await settleTicks();
  const opened = /63/.test(foot());
  pc._closeVehicleMap();
  check('a journey map that replaced one still opening gives the focus back to the Map button shown now',
    opened && !!btnA && btnA !== btnB && !btnA.isConnected && focused === 'B',
    JSON.stringify({ opened, focused, detached: !!btnA && !btnA.isConnected }));
  check('a new planner starts with no itinerary opening',
    document.createElement('hungarian-transit-stop-card-plan')._openingJourney === null);
  Object.assign(Lib, keep);
  pc.remove();
}

/* A city feed's destination with a place takes only a station by that
   place: Szeged's station 4.8 km from "Kiskundorozsma vasútállomás" is no
   train to it. */
{
  const IX = indexes();
  const keep = { searchStops: Lib.searchStops, elviraBetween: Lib.elviraBetween };
  const day = Lib.volanDay(0);
  const m = day.mins;
  const idx = {
    c: [['1111111', '20000101', '20991231']],
    ops: [{ i: 0, id: 'hodmezovasarhely', name: 'Hódmezővásárhely — helyi' }, { i: 1, id: 'szeged', name: 'Szeged — SZKT' }],
    byNum: new Map(),
    byKey: new Map(),
    stops: [
      ['hodmezovasarhely:1', 'Kossuth tér', 46.418, 20.33, 0],
      ['hodmezovasarhely:2', 'Népkert vasútállomás', 46.40532, 20.31473, 0],
      ['szeged:9', 'Kiskundorozsma vasútállomás', 46.27058, 20.08917, 1],
    ].map(([id, name, lat, lon, op], i) => ({ i, op, id, name, key: Lib.norm(name), fold: Lib.fold(name), lat, lon })),
    t: [[0, '12', [0, 1], [m + 10, m + 20]]],
  };
  IX.city = async () => idx;
  const stations = [
    { id: 'BKK_005517939', name: 'Szeged', lat: 46.2405, lon: 20.1424 },
    { id: 'BKK_005517921', name: 'Szeged-Rókus', lat: 46.2655, lon: 20.1270 },
    { id: 'BKK_005517962', name: 'Kiskundorozsma', lat: 46.2707, lon: 20.0890 },
    { id: 'BKK_005517525', name: 'Hódmezővásárhely-Népkert', lat: 46.4054, lon: 20.3150 },
  ];
  /* FUTÁR-like: every word of the query is in the name. */
  const allWords = async (_k, q) => {
    const words = Lib.fold(q).split(' ').filter((w) => w.length >= 3 && w !== 'vasutallomas');
    return stations.filter((st) => words.every((w) => Lib.fold(st.name).includes(w)));
  };
  let asked = [];
  Lib.elviraBetween = async (_ix, _h, from, to) => {
    asked.push(to);
    return [{ label: 'S 100', dep: day.base + (m + 40) * 60, travel: 25, head: 'Szeged', destHit: true }];
  };
  const origin = { id: 'hodmezovasarhely:1', name: 'Kossuth tér' };
  const dest = { id: 'szeged:9', name: 'Kiskundorozsma vasútállomás', lat: 46.27058, lon: 20.08917 };
  const legsOf = (j) => j && j.legs.map((l) => (l.walk ? 'walk' : l.label) + '>' + l.to);
  /* Only the town's stations in the answers (the hub's own name finds
     nothing): no train, not Szeged's. */
  Lib.searchStops = async (_ix, k, q) => (await allWords(k, q)).filter((st) => /^Szeged/.test(st.name));
  const far = await Lib.cityRailJourney(IX, 'k', { states: {} }, origin, dest);
  /* The same place with its own station in the answer: that one. */
  asked = [];
  Lib.searchStops = async () => stations;
  const near = await Lib.cityRailJourney(IX, 'k', { states: {} }, origin, dest);
  check('a destination’s town station km off its place is not its train (Kiskundorozsma, not Szeged)',
    far === null, JSON.stringify(legsOf(far)));
  check('a station by the destination’s place still is',
    !!near && asked.length > 0 && asked.every((to) => to === '005517962'),
    JSON.stringify({ legs: legsOf(near), asked }));
  /* FUTÁR's search wants every word: "Szeged Kiskundorozsma vasútállomás"
     and "Szeged" never name Kiskundorozsma. The hub's own name does. */
  asked = [];
  const queries = [];
  Lib.searchStops = async (_ix, k, q) => { queries.push(q); return allWords(k, q); };
  const byOwnName = await Lib.cityRailJourney(IX, 'k', { states: {} }, origin, dest);
  check('a destination station named for its own place is found by that name (Kiskundorozsma vasútállomás)',
    !!byOwnName && asked.length > 0 && asked.every((to) => to === '005517962')
    && queries.indexOf('Kiskundorozsma vasútállomás') >= 0,
    JSON.stringify({ legs: legsOf(byOwnName), asked, queries }));
  Object.assign(Lib, keep);
}

/* A sensor train with another number is another train, whatever its time
   and route: 2620 does not take 2621's platform, position or trip. */
{
  const dep = Math.floor(Date.now() / 1000) + 600;
  const row = { trainNumber: '2620', label: 'S70', sched: dep, dep };
  const other = { trainNumber: '2621', attime: Lib.hm(dep), routeid: 'S70', platform: '3', lat: 47.5, lon: 19.1 };
  const own = Object.assign({}, other, { trainNumber: '2620', platform: '5' });
  const bare = Object.assign({}, other, { trainNumber: '', platform: '6' });
  check('a sensor train with another number does not match a numbered row',
    Lib.matchHassVehicle([other], row) === null, JSON.stringify(Lib.matchHassVehicle([other], row)));
  check('its own number, or none, by time and route still matches',
    Lib.matchHassVehicle([other, own], row) === own && Lib.matchHassVehicle([bare], row) === bare,
    JSON.stringify([Lib.matchHassVehicle([other, own], row), Lib.matchHassVehicle([bare], row)]));
}

/* A FUTÁR error is no answer: the station code is looked for again, not
   kept as "none" for ten minutes. */
{
  const keep = { fetch: Lib.fetch, isMavStop: Lib.isMavStop };
  const calls = [];
  let fail = true;
  Lib.fetch = async (_k, _path, params) => {
    calls.push(params && params.query);
    if (fail) throw new Error('BKK timeout');
    return { data: { references: { stops: { BKK_005517228: { id: 'BKK_005517228', name: 'Szeged', type: 'RAIL', vehicleType: 'RAIL' } } } } };
  };
  Lib.isMavStop = () => true;
  const c1 = await Lib.elviraResolveCode(IX, 'KEY', 'szeged:7123', 'Szegedx7');
  fail = false;
  calls.length = 0;
  const c2 = await Lib.elviraResolveCode(IX, 'KEY', 'szeged:7123', 'Szegedx7');
  check('an ELVIRA code search that failed is asked again once FUTÁR answers',
    c1 === null && c2 === '005517228' && calls.length > 0, JSON.stringify({ c1, c2, calls }));
  /* A real "no such station" is still kept. */
  Lib.fetch = async (_k, _path, params) => { calls.push(params && params.query); return { data: { references: { stops: {} } } }; };
  await Lib.elviraResolveCode(IX, 'KEY', 'szeged:7124', 'Nowherex7');
  calls.length = 0;
  await Lib.elviraResolveCode(IX, 'KEY', 'szeged:7124', 'Nowherex7');
  check('a station FUTÁR does not know is still kept as none', calls.length === 0, JSON.stringify(calls));
  Object.assign(Lib, keep);
}

/* Cards loading together share one search per name, whichever of the
   name's stop ids they hold, and the answer outlives the page: the next
   page load does not search again for a stop that is no station. */
{
  const keep = { fetch: Lib.fetch, isMavStop: Lib.isMavStop };
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  const calls = [];
  Lib.fetch = async (_k, _path, params) => {
    calls.push(params && params.query);
    await new Promise((r) => setTimeout(r, 5));
    const stops = params.query === 'Azvszeged'
      ? { BKK_005517299: { id: 'BKK_005517299', name: 'Azvszeged', type: 'RAIL' } } : {};
    return { data: { references: { stops } } };
  };
  Lib.isMavStop = (s) => /^BKK_0055/.test(String(s.id || ''));
  const together = await Promise.all([
    Lib.elviraResolveCode(IX, 'KEY', 'BKK_F00AZV1', 'Azvbusz tér'),
    Lib.elviraResolveCode(IX, 'KEY', 'BKK_CSF00AZV', 'Azvbusz tér'),
    Lib.elviraResolveCode(IX, 'KEY', 'szeged:azv1', 'Azvszeged'),
  ]);
  const firstCalls = calls.slice();
  /* A new page load: the page's memo is gone, the browser's copy is not. */
  Lib._elviraCodes.clear();
  calls.length = 0;
  const reloaded = await Promise.all([
    Lib.elviraResolveCode(IX, 'KEY', 'BKK_F00AZV1', 'Azvbusz tér'),
    Lib.elviraResolveCode(IX, 'KEY', 'szeged:azv1', 'Azvszeged'),
  ]);
  Lib._elviraCodes.clear();
  delete globalThis.localStorage;
  Object.assign(Lib, keep);
  check('ELVIRA code searches are shared between cards and kept across page loads',
    JSON.stringify(together) === '["","","005517299"]' && JSON.stringify(reloaded) === '["","005517299"]'
    && JSON.stringify(firstCalls) === '["Azvbusz tér","Azvszeged"]' && calls.length === 0,
    JSON.stringify({ together, reloaded, firstCalls, calls }));
}

/* A search in flight is shared only by cards with the same FUTÁR access:
   a card with its own revoked key, asking first, must not leave the card
   that goes through the integration without its station code. */
{
  const keep = { fetch: Lib.fetch, isMavStop: Lib.isMavStop, _hass: Lib._hass };
  const calls = [];
  Lib._hass = { states: {}, services: { hungarian_transport: { futar: {} } } };
  Lib.fetch = async (k, _path, params) => {
    calls.push(`${k || 'integration'}:${params && params.query}`);
    await new Promise((r) => setTimeout(r, 5));
    if (k === 'REVOKED') throw Object.assign(new Error('BKK 401'), { code: 'futar_auth' });
    return { data: { references: { stops: { BKK_005510009: { id: 'BKK_005510009', name: 'Budapest-Nyugati', type: 'RAIL' } } } } };
  };
  Lib.isMavStop = () => true;
  Lib._elviraCodes.clear();
  const both = await Promise.all([
    Lib.elviraResolveCode(IX, 'REVOKED', 'BKK_CSF01NYX', 'Nyugatix pályaudvar M'),
    Lib.elviraResolveCode(IX, '', 'BKK_CSF01NYX', 'Nyugatix pályaudvar M'),
  ]);
  Lib._elviraCodes.clear();
  Object.assign(Lib, keep);
  check('an ELVIRA code search in flight is not shared across FUTÁR credentials',
    both[0] === null && both[1] === '005510009' && calls.some((c) => c.startsWith('integration:')),
    JSON.stringify({ both, calls }));
}

/* A name whose alias query failed is no "no such station": it is not
   kept, and the next lookup asks again. */
{
  const keep = { fetch: Lib.fetch, isMavStop: Lib.isMavStop };
  const store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); },
    },
  });
  let limited = true;
  const calls = [];
  Lib.fetch = async (_k, _path, params) => {
    calls.push(params.query);
    /* The typed name finds only a bus stop; the station key names the station. */
    if (params.query === 'Azkhely vasútállomás') {
      return { data: { references: { stops: { BKK_F00AZK: { id: 'BKK_F00AZK', name: 'Azkhely vasútállomás', type: 'BUS' } } } } };
    }
    if (limited) throw Object.assign(new Error('rate limited'), { code: 'futar_rate_limited' });
    return { data: { references: { stops: { BKK_005599001: { id: 'BKK_005599001', name: 'Azkhely', type: 'RAIL' } } } } };
  };
  Lib.isMavStop = () => true;
  Lib._elviraCodes.clear();
  const first = await Lib.elviraResolveCode(IX, 'KEY', 'BKK_F00AZK', 'Azkhely vasútállomás');
  const firstCalls = calls.length;
  const kept = store.size;
  limited = false;
  const second = await Lib.elviraResolveCode(IX, 'KEY', 'BKK_F00AZK', 'Azkhely vasútállomás');
  Lib._elviraCodes.clear();
  delete globalThis.localStorage;
  Object.assign(Lib, keep);
  check('a failed alias query keeps no ELVIRA "no such station"',
    first === null && firstCalls === 2 && kept === 0 && second === '005599001' && calls.length === 4,
    JSON.stringify({ first, firstCalls, kept, second, calls }));
}

/* At the shortest poll (20 s) every poll gets a new board, not every
   second one the previous. */
{
  const keep = { fetch: Lib.fetch, now: Date.now };
  let fetches = 0;
  let now = keep.now();
  const base = now;
  Date.now = () => now;
  Lib.fetch = async () => { fetches += 1; now += 800; return { n: fetches }; };
  const seen = [];
  try {
    for (let i = 0; i < 6; i++) {
      now = base + i * 20000;
      const d = await Lib.departureBoard('', 'BKK_F7TTL', 60);
      seen.push(d.n);
    }
  } finally {
    Date.now = keep.now;
    Lib.fetch = keep.fetch;
  }
  check('a 20 s poll gets a new departure board every time', seen.join(',') === '1,2,3,4,5,6' && fetches === 6,
    seen.join(','));
}

/* A case-only alias is the same FUTÁR search again; and a failed alias
   request does not take back what the typed name found. */
{
  const keep = { fetch: Lib.fetch, isMavStop: Lib.isMavStop };
  check('aliases differ from the name by more than case',
    Lib.aliasQueries('Deák').length === 0 && Lib.aliasQueries('Szeged').length === 0
    && Lib.aliasQueries('Keleti pályaudvar').join('|') === 'Budapest-Keleti|keleti'
    && Lib.aliasQueries('Szeged vasútállomás').join('|') === 'szeged',
    JSON.stringify([Lib.aliasQueries('Deák'), Lib.aliasQueries('Szeged'), Lib.aliasQueries('Keleti pályaudvar'),
      Lib.aliasQueries('Szeged vasútállomás')]));
  const asked = [];
  Lib.fetch = async (_k, _path, params) => {
    asked.push(params.query);
    if (asked.length > 1) throw Object.assign(new Error('rate limited'), { code: 'futar_rate_limited' });
    return { data: { references: { stops: { BKK_005510017: { id: 'BKK_005510017', name: 'Budapest-Keleti', type: 'RAIL', vehicleType: 'RAIL' } } } } };
  };
  Lib.isMavStop = () => true;
  let hits = null;
  let err = '';
  try {
    hits = await Lib.searchStops(IX, 'k', 'Keleti pályaudvar', 'mav');
  } catch (e) {
    err = String(e && e.message);
  }
  check('a failed alias search keeps the typed name’s hits',
    asked.length === 2 && !!hits && hits.some((h) => h.id === 'BKK_005510017'),
    JSON.stringify({ asked, hits: hits && hits.map((h) => h.id), err }));
  asked.length = 0;
  Lib.fetch = async () => { asked.push(1); throw new Error('BKK timeout'); };
  err = '';
  try {
    await Lib.searchStops(IX, 'k', 'Keleti pályaudvar', 'mav');
  } catch (e) {
    err = String(e && e.message);
  }
  check('a failed search for the typed name itself is still an error', /timeout/.test(err) && asked.length === 1, err);
  Object.assign(Lib, keep);
}

/* An accented capital is part of the word: the TISZA train is not one
   heading for Tiszaújváros. */
check('a named train does not match a headsign it only begins (Tisza, Tiszaújváros)',
  !matchEmma({ label: 'Tisza' }, { trip: { tripShortName: '', tripHeadsign: 'Tiszaújváros' } })
  && matchEmma({ label: 'Tisza' }, { trip: { tripShortName: '', tripHeadsign: 'Tisza Budapest-Keleti' } })
  && matchEmma({ label: 'Hernád' }, { trip: { tripShortName: '', tripHeadsign: 'Hernád (Kassa)' } })
  && !matchEmma({ label: 'Balaton' }, { trip: { tripHeadsign: 'Balatonfüred' } }));

/* A sibling card's key whose lovelace/config read failed once is looked for
   again later, not never (the card stayed on "no API key"). */
{
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    let reads = 0;
    let down = true;
    const dashboard = { views: [{ cards: [{ type: 'custom:hungarian-transport-card', apiKey: 'sibling-key7' }] }] };
    const conn = {
      sendMessagePromise: async (msg) => {
        if (msg.type !== 'lovelace/config') return {};
        reads += 1;
        if (down) throw new Error('connection lost');
        return dashboard;
      },
    };
    const hass = { states: {}, language: 'en', connection: conn };
    const kc = document.createElement('hungarian-transport-card');
    kc._reloadSafe = () => {};
    document.body.appendChild(kc);
    kc.setConfig({ language: 'en' });
    kc.hass = hass;
    await settleTicks();
    const first = kc._apiKey();
    const readsFirst = reads;
    kc.hass = Object.assign({}, hass);
    await settleTicks();
    const readsSoon = reads;
    down = false;
    offset = 61 * 1000;
    kc.hass = Object.assign({}, hass);
    await settleTicks();
    check('a dashboard key read that failed is tried again later, not on every state change',
      first === '' && readsFirst > 0 && readsSoon === readsFirst && kc._apiKey() === 'sibling-key7',
      JSON.stringify({ first, readsFirst, readsSoon, reads, key: kc._apiKey() }));
    kc.remove();
  } finally {
    Date.now = realNow;
    Lib._hass = null;
  }
}

/* ---- Eighth review: cards, planner and card library ---- */

/* A FUTÁR IC whose only number is its trip id (BKK_8624_67, really IC 862)
   still takes the sensor's train 862: platform, seat marks and position
   before ELVIRA answers, or when it does not. */
{
  /* Off the hour the clocks go back, where a bare 02:10 is two times. */
  let dep = Math.floor(Date.now() / 1000) + 600;
  while (Lib.hm(dep) === Lib.hm(dep + 3600) || Lib.hm(dep) === Lib.hm(dep - 3600)) dep += 3600;
  const row = { tripId: 'BKK_8624_67', label: 'IC', sched: dep, dep, trainNumber: '' };
  const sameTrip = { tripId: 'BKK_8624_67', trainNumber: '862', attime: Lib.hm(dep), routeid: 'IC', platform: '7', booking: true };
  const byTime = { trainNumber: '862', attime: Lib.hm(dep), routeid: 'IC', platform: '8' };
  const otherTime = { trainNumber: '862', attime: Lib.hm(dep + 3600), routeid: 'IC', platform: '9' };
  const rows = [Object.assign({}, row)];
  Lib.enrichFromHass({ states: { 'sensor.eighth_ic': { attributes: { vehicles: [sameTrip] } } } }, rows);
  check('a sensor train with the trip id’s shorter number is the same train (BKK_8624_67 is IC 862)',
    Lib.matchHassVehicle([sameTrip], row) === sameTrip && Lib.matchHassVehicle([byTime], row) === byTime
    && rows[0].platform === '7' && rows[0].booking === true,
    JSON.stringify({ trip: Lib.matchHassVehicle([sameTrip], row), time: Lib.matchHassVehicle([byTime], row), row: rows[0] }));
  /* The shorter reading alone is no match: a 862 an hour off is not it. */
  const numbered = { trainNumber: '2620', label: 'S70', tripId: 'BKK_26201_9', sched: dep, dep };
  const sameTripOtherNum = { tripId: 'BKK_26201_9', trainNumber: '2621', attime: Lib.hm(dep), routeid: 'S70' };
  check('the shorter number needs the time; the same trip id is never another train',
    Lib.matchHassVehicle([otherTime], row) === null
    && Lib.matchHassVehicle([sameTripOtherNum], numbered) === sameTripOtherNum,
    JSON.stringify([Lib.matchHassVehicle([otherTime], row), Lib.matchHassVehicle([sameTripOtherNum], numbered)]));
  /* 2027-10-31: 02:10 CEST and, an hour later, 02:10 CET. A bare "02:10"
     is either, so the shorter number finds no train by it; a time with
     its offset still names one, and the full number needs no time. */
  const cest = Date.UTC(2027, 9, 31, 0, 10) / 1000;
  const cet = cest + 3600;
  const night = { tripId: 'BKK_8624_67', label: 'IC', sched: cet, dep: cet, trainNumber: '' };
  const bare = { trainNumber: '862', attime: '02:10', routeid: 'IC' };
  const beforeChange = { trainNumber: '862', attime: '2027-10-31T02:10:00+02:00', routeid: 'IC' };
  const afterChange = { trainNumber: '862', attime: '2027-10-31T02:10:00+01:00', routeid: 'IC' };
  const fullNumber = { trainNumber: '8624', attime: '02:10', routeid: 'IC' };
  const noNumber = { trainNumber: '', attime: '02:10', routeid: 'IC' };
  check('in the hour the clocks go back a bare time is no proof of the shorter number: 02:10 CEST is not 02:10 CET',
    Lib.hm(cest) === '02:10' && Lib.hm(cet) === '02:10'
    && Lib.matchHassVehicle([bare], night) === null
    && Lib.matchHassVehicle([beforeChange], night) === null
    && Lib.matchHassVehicle([afterChange], night) === afterChange
    && Lib.matchHassVehicle([fullNumber], night) === fullNumber
    && Lib.matchHassVehicle([noNumber], night) === noNumber,
    JSON.stringify([Lib.hm(cest), Lib.hm(cet), Lib.matchHassVehicle([bare], night), Lib.matchHassVehicle([beforeChange], night),
      Lib.matchHassVehicle([afterChange], night), Lib.matchHassVehicle([fullNumber], night), Lib.matchHassVehicle([noNumber], night)]));
}

/* A hub with a place takes a station by name only near it: a tram to
   Hódmezővásárhely's station is no 6-minute walk from Szeged's, 20 km off.
   Its own name finds its own station. */
{
  const IX = indexes();
  const keep = { searchStops: Lib.searchStops, elviraBetween: Lib.elviraBetween };
  const day = Lib.volanDay(0);
  const m = day.mins;
  const idx = {
    c: [['1111111', '20000101', '20991231']],
    ops: [{ i: 0, id: 'szeged', name: 'Szeged — SZKT' }],
    byNum: new Map(),
    byKey: new Map(),
    stops: [
      ['szeged:31', 'Hősök tere', 46.4214, 20.3297, 0],
      ['szeged:32', 'Hódmezővásárhely vasútállomás', 46.4170, 20.3360, 0],
    ].map(([id, name, lat, lon, op], i) => ({ i, op, id, name, key: Lib.norm(name), fold: Lib.fold(name), lat, lon })),
    t: [[0, '20', [0, 1], [m + 10, m + 16]]],
  };
  IX.city = async () => idx;
  const town = [
    { id: 'BKK_005517939', name: 'Szeged', lat: 46.2405, lon: 20.1424 },
    { id: 'BKK_005517921', name: 'Szeged-Rókus', lat: 46.2655, lon: 20.1270 },
  ];
  const own = { id: 'BKK_005517526', name: 'Hódmezővásárhely', lat: 46.4176, lon: 20.3368 };
  const search = (stations) => async (_ix, _k, q) => {
    const words = Lib.fold(q).split(' ').filter((w) => w.length >= 3 && w !== 'vasutallomas');
    return stations.filter((st) => words.every((w) => Lib.fold(st.name).includes(w)));
  };
  let asked = [];
  Lib.elviraBetween = async (_ix, _h, from, to) => {
    asked.push(from + '>' + to);
    return [{ label: 'IC', dep: day.base + (m + 40) * 60, travel: 150, head: 'Budapest-Nyugati', destHit: true }];
  };
  const origin = { id: 'szeged:31', name: 'Hősök tere' };
  const dest = { id: 'BKK_005510009', name: 'Budapest-Nyugati' };
  const legsOf = (j) => j && j.legs.map((l) => (l.walk ? 'walk' : l.label) + '>' + l.to);
  Lib.searchStops = search(town);
  const far = await Lib.cityRailJourney(IX, 'k', { states: {} }, origin, dest);
  const hub = { hubName: 'Hódmezővásárhely vasútállomás', hubFold: Lib.fold('Hódmezővásárhely vasútállomás'), hubLat: 46.4170, hubLon: 20.3360 };
  const farStation = await Lib.railStationAtHub(IX, 'k', 'Szeged', hub);
  check('a hub’s station by the town’s name is not one 20 km off (Hódmezővásárhely, not Szeged)',
    far === null && farStation === null,
    JSON.stringify({ legs: legsOf(far), station: farStation && farStation.name }));
  asked = [];
  Lib.searchStops = search(town.concat([own]));
  const near = await Lib.cityRailJourney(IX, 'k', { states: {} }, origin, dest);
  const walk = near && near.legs.find((l) => l.stationWalk);
  check('the hub’s own name finds the station by it',
    !!walk && walk.to === 'Hódmezővásárhely' && asked.length > 0 && asked.every((a) => a.startsWith('BKK_005517526>')),
    JSON.stringify({ legs: legsOf(near), asked }));
  Object.assign(Lib, keep);
}

/* A reload of the same pair (a key showing up, back on the view, a new time
   window) while the journey map's replan runs is not a new pair: the map
   still opens with the replanned journey. */
{
  const keep = {
    planJourney: Lib.planJourney,
    fillJourneyShapes: Lib.fillJourneyShapes,
    journeyMapSegments: Lib.journeyMapSegments,
  };
  const layer = () => ({ addTo() { return this; } });
  const L = {
    map: () => ({
      setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
    }),
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._reloadSafe = () => {};
  pc._loadDests = async () => {};
  pc._ensureLeaflet = async () => L;
  document.body.appendChild(pc);
  pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  await settleTicks();
  const mk = (label) => ({ durationMin: 10, transfers: 0, walkMin: 0, waitMin: 0, legs: [{ walk: false, label, color: '009EE3', minutes: 10, from: 'x', to: 'y' }] });
  pc._plan.adopt(mk('NOSHAPE8'));
  Lib.fillJourneyShapes = async () => {};
  Lib.journeyMapSegments = (j) => (j && j.legs[0].label === 'REPLANNED8'
    ? [{ walk: false, color: '#000', shape: [[47.5, 19], [47.6, 19.1]] }] : []);
  let release = () => {};
  Lib.planJourney = () => new Promise((r) => { release = () => r(mk('REPLANNED8')); });
  const notices = [];
  pc._showMapNotice = (msg) => notices.push(msg);
  const opening = pc._openJourneyMap();
  await settleTicks();
  /* What every planner _reload does first. */
  pc._plan.begin();
  release();
  await opening;
  await settleTicks();
  check('a same-pair reload during the journey map’s replan still opens the map with the replanned journey',
    !!pc._mapOverlay && pc._plan.shown && pc._plan.shown.legs[0].label === 'REPLANNED8' && !notices.length,
    JSON.stringify({ overlay: !!pc._mapOverlay, opening: pc._openingMap, notices, label: pc._plan.shown && pc._plan.shown.legs[0].label }));
  pc._closeVehicleMap();
  /* "Now": the card's own plan lands while the map's replan still waits
     (the journey plan sets it after its shapes). The Map click is not
     dropped: the map opens for the plan the card shows. */
  pc._plan.adopt(mk('NOSHAPE8'));
  const landed = Object.assign(mk('REPLANNED8'), { durationMin: 27 });
  Lib.planJourney = () => new Promise((r) => { release = () => r(mk('REPLANNED8')); });
  const following = pc._openJourneyMap();
  await settleTicks();
  pc._plan.adopt(landed);
  release();
  await following;
  await settleTicks();
  const footNow = pc._mapOverlay ? pc._mapOverlay.querySelector('.ht-map-foot').textContent : '';
  check('a "now" plan landing during the journey map’s replan opens the map for that plan, not nothing',
    !!pc._mapOverlay && pc._plan.shown === landed && /27/.test(footNow) && !notices.length && pc._openingMap === '',
    JSON.stringify({ overlay: !!pc._mapOverlay, foot: footNow, notices, label: pc._plan.shown && pc._plan.shown.legs[0].label }));
  pc._closeVehicleMap();
  Object.assign(Lib, keep);
  pc.remove();
}

/* The planner's timetable journey follows its rides' live delays while
   shown: on the countdown tick, once a poll interval (45 s by default),
   never in a background tab; a journey the live times broke plans "now"
   again, at most once in two minutes. */
{
  const keep = {
    departures: Lib.departures, planJourney: Lib.planJourney, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty,
    fillJourneyShapes: Lib.fillJourneyShapes, attachCoachGps: Lib.attachCoachGps, attachRealtime: Lib.attachRealtime,
    refreshLiveJourneys: Lib.refreshLiveJourneys,
  };
  const realNow = Date.now;
  let off = 0;
  Date.now = () => realNow() + off;
  const mkLive = (label) => {
    const ride = { walk: false, label, color: '009EE3', minutes: 20, from: 'A', to: 'B', startMs: Date.now() + 600e3, endMs: Date.now() + 1800e3 };
    Object.defineProperty(ride, 'live', { value: { tripId: label }, writable: true, configurable: true });
    return { durationMin: 20, transfers: 0, walkMin: 0, waitMin: 0, startMs: ride.startMs, endMs: ride.endMs, legs: [ride] };
  };
  let plans = 0;
  let refreshes = 0;
  let broken = false;
  const hidden = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  try {
    Lib.departures = async () => [];
    Lib.fillTransitousIfEmpty = async () => [];
    Lib.planJourney = async () => { plans += 1; return mkLive(`LIVEPLAN${plans}`); };
    Lib.fillJourneyShapes = async () => {};
    Lib.attachCoachGps = async (_h, rows) => rows || [];
    Lib.attachRealtime = async () => null;
    Lib.refreshLiveJourneys = async (_hass, journeys) => {
      refreshes += 1;
      if (broken) return { changed: [], broken: journeys.slice() };
      journeys.forEach((j) => { j.legs[0].delay = 120; });
      return { changed: journeys.slice(), broken: [] };
    };
    const pc = document.createElement('hungarian-transit-stop-card-plan');
    pc._loadDests = async () => {};
    pc.hass = { states: {}, language: 'en', services: {} };
    document.body.appendChild(pc);
    pc.setConfig({
      language: 'en', stopId: 'BKK_F00001', stopName: 'A', stopLat: 47.5, stopLon: 19.0,
      destKey: 'b', destName: 'B', destStopId: 'BKK_F00002', destLat: 47.6, destLon: 19.1,
    });
    await settleTicks(10);
    const tickAt = async (sec) => { off = sec * 1000; pc._tickPaint(); await settleTicks(10); };
    const seen = [];
    await tickAt(10);
    seen.push({ at: 10, refreshes, plans });
    await tickAt(50);
    seen.push({ at: 50, refreshes, plans });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await tickAt(100);
    seen.push({ at: 100, hidden: true, refreshes, plans });
    if (hidden) Object.defineProperty(document, 'visibilityState', hidden);
    else delete document.visibilityState;
    broken = true;
    await tickAt(100);
    seen.push({ at: 100, refreshes, plans });
    await tickAt(150);
    seen.push({ at: 150, refreshes, plans });
    await tickAt(230);
    seen.push({ at: 230, refreshes, plans });
    check('the planner retimes its journey every poll while shown, and plans again on a broken one at most every two minutes',
      plans >= 1
        && seen[0].refreshes === 0 && seen[0].plans === 1
        && seen[1].refreshes === 1 && seen[1].plans === 1
        && seen[2].refreshes === 1
        && seen[3].refreshes === 2 && seen[3].plans === 2
        && seen[4].refreshes === 3 && seen[4].plans === 2
        && seen[5].refreshes === 4 && seen[5].plans === 3,
      JSON.stringify(seen));
    pc.remove();
  } finally {
    Date.now = realNow;
    if (hidden) Object.defineProperty(document, 'visibilityState', hidden);
    Object.assign(Lib, keep);
  }
}

/* A "now" planner plans again (the 5-minute tick, a reconnect, Most once
   more): the itinerary on screen stays, with its box and inline map, until
   the new plan lands. In between the card never reads "No upcoming
   departures." or "Loading…" over a route that needs a transfer, and a
   journey map opening meanwhile draws the plan the card still shows, not a
   bare line from origin to destination under "null min". */
{
  const keep = {
    departures: Lib.departures, planJourney: Lib.planJourney, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty,
    fillJourneyShapes: Lib.fillJourneyShapes, attachCoachGps: Lib.attachCoachGps, attachRealtime: Lib.attachRealtime,
  };
  const layer = () => ({ addTo() { return this; }, on() { return this; }, bindTooltip() { return this; } });
  const L = {
    map: () => ({
      setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {},
    }),
    tileLayer: () => layer(),
    polyline: () => layer(),
    marker: () => layer(),
    divIcon: (o) => o,
    latLngBounds: (pts) => ({ pts }),
  };
  const mkJ = (label, min) => ({
    durationMin: min, transfers: 1, walkMin: 3, waitMin: 4,
    legs: [
      { walk: false, label, color: '009EE3', minutes: 20, from: 'A', to: 'X', depTs: Math.floor(Date.now() / 1000) + 600 },
      { walk: false, label: `${label}B`, color: 'AA0000', minutes: 30, from: 'X', to: 'B' },
    ],
  });
  let fill = { p: Promise.resolve([]) };
  let plan = { p: Promise.resolve(mkJ('PLANONE', 41)) };
  let plans = 0;
  Lib.departures = async () => [];
  Lib.fillTransitousIfEmpty = () => fill.p;
  Lib.planJourney = () => { plans += 1; return plan.p; };
  Lib.fillJourneyShapes = async () => {};
  Lib.attachCoachGps = async (_h, rows) => rows || [];
  Lib.attachRealtime = async () => null;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc._loadDests = async () => {};
  pc._ensureLeaflet = async () => L;
  pc.hass = { states: {}, language: 'en', services: {} };
  document.body.appendChild(pc);
  pc.setConfig({
    language: 'en', stopId: 'BKK_F00001', stopName: 'A', stopLat: 47.5, stopLon: 19.0,
    destKey: 'b', destName: 'B', destStopId: 'BKK_F00002', destLat: 47.6, destLon: 19.1,
  });
  await settleTicks(10);
  const boxOf = () => pc._journeyHost && pc._journeyHost.firstChild;
  const state = () => ({
    box: (pc._journeyHost ? pc._journeyHost.textContent : '').replace(/\s+/g, ' ').trim().slice(0, 48),
    body: pc._elBody ? pc._elBody.textContent.trim().slice(0, 40) : '',
  });
  const box0 = boxOf();
  const loaded = state();

  /* The tick, five minutes on: the run clears the plan after departures()
     and plans again only at its end. */
  fill = deferred();
  plan = deferred();
  {
    /* Six minutes on, by the card's clock. */
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    try { pc._tickPaint(); } finally { Date.now = realNow; }
  }
  await settleTicks();
  const inRun = Object.assign(state(), { same: boxOf() === box0 });
  fill.resolve([]);
  await settleTicks();
  const planning = Object.assign(state(), { same: boxOf() === box0, loading: pc._plan.loading, plans });
  plan.resolve(mkJ('PLANTWO', 43));
  await settleTicks();
  const landed = state();
  check('a "now" replan on the tick keeps the itinerary on screen until the new plan lands',
    /PLANONE/.test(loaded.box) && !loaded.body
      && inRun.same && /PLANONE/.test(inRun.box) && !inRun.body
      && planning.same && planning.loading && planning.plans === 2 && /PLANONE/.test(planning.box) && !planning.body
      && /PLANTWO/.test(landed.box) && !/PLANONE/.test(landed.box) && !landed.body,
    JSON.stringify({ loaded, inRun, planning, landed }));

  /* Map clicked while its shapes still load, then the card plans again for
     the same pair: the map opens on the plan the box shows. */
  const foot = () => (pc._mapOverlay ? pc._mapOverlay.querySelector('.ht-map-foot').textContent : '');
  const openDuring = async (replan) => {
    const shown = pc._plan.shown;
    const shapes = deferred();
    Lib.fillJourneyShapes = (j) => (j === shown ? shapes.p : Promise.resolve());
    fill = { p: Promise.resolve([]) };
    plan = deferred();
    const opening = pc._openJourneyMap();
    await settleTicks();
    replan();
    await settleTicks();
    shapes.resolve();
    await Promise.race([opening, settleTicks(20)]);
    await settleTicks();
    const seen = { overlay: !!pc._mapOverlay, foot: foot(), box: state().box };
    pc._closeVehicleMap();
    return seen;
  };
  const onReload = await openDuring(() => pc._reloadSafe());
  plan.resolve(mkJ('PLANTHREE', 45));
  await settleTicks();
  check('a journey map opening while "now" plans again draws the plan on screen, not a bare line under "null min"',
    onReload.overlay && /43 min/.test(onReload.foot) && !/null/.test(onReload.foot) && /PLANTWO/.test(onReload.box)
      && /PLANTHREE/.test(state().box),
    JSON.stringify({ onReload, after: state() }));
  const onMost = await openDuring(() => pc._setWhen('now'));
  plan.resolve(mkJ('PLANFOUR', 47));
  await settleTicks();
  check('Most pressed again while the journey map opens keeps the plan on screen and the map draws it',
    onMost.overlay && /45 min/.test(onMost.foot) && !/null/.test(onMost.foot) && /PLANTHREE/.test(onMost.box)
      && /PLANFOUR/.test(state().box),
    JSON.stringify({ onMost, after: state() }));
  /* The new plan finds no route while the map still waits: there is no plan
     to draw, so no map opens and its button does not take the focus later. */
  {
    const shown = pc._plan.shown;
    const shapes = deferred();
    Lib.fillJourneyShapes = (j) => (j === shown ? shapes.p : Promise.resolve());
    fill = { p: Promise.resolve([]) };
    plan = { p: Promise.resolve(null) };
    const opening = pc._openJourneyMap();
    await settleTicks();
    pc._reloadSafe();
    await settleTicks();
    shapes.resolve();
    await Promise.race([opening, settleTicks(20)]);
    await settleTicks();
    check('a "now" replan finding no route while the journey map opens opens no map of nothing',
      !pc._mapOverlay && !document.querySelector('.ht-map-overlay') && pc._openingMap === '' && pc._mapReturnFocus === null
        && pc._plan.shown === null,
      JSON.stringify({ overlay: !!pc._mapOverlay, foot: foot(), opening: pc._openingMap, journey: !!pc._plan.shown }));
    pc._closeVehicleMap();
  }
  Object.assign(Lib, keep);
  pc.remove();
}

/* "Now" mode: a failed journey plan over an empty board does not leave the
   planner (which does not poll) on "Loading…". */
{
  const keep = {
    departures: Lib.departures, planJourney: Lib.planJourney, fillTransitousIfEmpty: Lib.fillTransitousIfEmpty,
  };
  let calls = 0;
  Lib.departures = async () => [];
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  Lib.planJourney = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    throw new Error('plan failed');
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc.hass = { language: 'hu', states: {}, services: {}, callWS: async () => ({}), callService: async () => ({}) };
  pc.setConfig({ mode: 'volan', stopId: 'volan_1', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'volan_2' });
  await new Promise((r) => setTimeout(r, 150));
  const text = (pc.shadowRoot.textContent || '').replace(/\s+/g, ' ');
  check('a failed journey plan over an empty planner board does not stay on "Loading…"',
    calls > 0 && !pc._plan.loading && !text.includes('Betöltés'),
    JSON.stringify({ calls, loading: pc._plan.loading, text: text.slice(0, 160) }));
  Object.assign(Lib, keep);
  pc.remove();
}

/* Destinations loaded before the integration's FUTÁR service showed up
   (HA starting, an entry reload) load again once it does: the BKK ones. */
{
  const keep = {
    reachableDests: Lib.reachableDests, departures: Lib.departures, planJourney: Lib.planJourney,
    apiKeyFromDashboard: Lib.apiKeyFromDashboard,
  };
  const calls = [];
  Lib.reachableDests = async () => {
    calls.push(Lib.integrationHasKey(Lib._hass) ? 'futar' : 'none');
    return { dests: [], destRoutes: {} };
  };
  Lib.departures = async () => [];
  Lib.planJourney = async () => null;
  Lib.apiKeyFromDashboard = async () => '';
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  const base = { language: 'hu', states: {}, callWS: async () => ({}), callService: async () => ({}) };
  pc.setConfig({ stopId: 'BKK_F00001', stopName: 'A' });
  pc.hass = Object.assign({}, base, { services: {} });
  await new Promise((r) => setTimeout(r, 40));
  const futar = { hungarian_transport: { futar: {} } };
  pc.hass = Object.assign({}, base, { services: futar });
  await new Promise((r) => setTimeout(r, 40));
  pc.hass = Object.assign({}, base, { services: futar });
  await new Promise((r) => setTimeout(r, 40));
  check('planner destinations loaded before the FUTÁR service load again once, when it shows up',
    calls.length === 2 && calls[0] === 'none' && calls[1] === 'futar', JSON.stringify(calls));
  Object.assign(Lib, keep);
  pc.remove();
  Lib._hass = null;
}

/* ---- Card review fixes: late FUTÁR access, the editor's mode switch,
   the time pickers past midnight, the map after a failed poll, and the
   planner's search errors ---- */

/* The integration's futar service registering while the planner's first
   board run is in flight: that run decided without BKK, and the planner
   does not poll, so it runs once more when it ends. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    reachableDests: Lib.reachableDests,
  };
  const runs = [];
  const pending = [];
  Lib.nextBoard = (poll) => {
    runs.push(Lib.integrationHasKey(poll.ctx.hass()) ? 'futar' : 'none');
    return new Promise((r) => pending.push(() => {
      poll.show({ phase: 'settled', rows: [], banner: '', loading: false, filled: false, quiet: false });
      r();
    }));
  };
  Lib.apiKeyFromDashboard = async () => '';
  Lib.reachableDests = async () => ({ dests: [], destRoutes: {} });
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  pc._planner.now = async () => null;
  const base = { language: 'hu', states: {}, callWS: async () => ({}), callService: async () => ({}) };
  pc.hass = Object.assign({}, base, { services: { hungarian_transport: { elvira_between: {} } } });
  document.body.appendChild(pc);
  await settleTicks();
  const before = runs.slice();
  pc.hass = Object.assign({}, base, { services: { hungarian_transport: { elvira_between: {}, futar: {} } } });
  await settleTicks();
  pending.splice(0).forEach((f) => f());
  await settleTicks();
  pending.splice(0).forEach((f) => f());
  await settleTicks();
  check('FUTÁR showing up during the planner\'s board run runs the board once more, with BKK',
    before.join() === 'none' && runs.join() === 'none,futar' && !pc._reloadActive,
    JSON.stringify({ before, runs, active: pc._reloadActive }));
  pc.remove();
  Object.assign(Lib, keep);
  Lib._hass = null;
}

/* The plan for now does not wait for the board, whose slowest source (ELVIRA)
   can take seconds: one with a change shows at once, a direct one (most likely
   a row of the board to come) once the board is in, or after a second of a
   slow one. Home Assistant moving the card meanwhile (out and back in) does
   not hide it until then. None is asked twice. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard, reachableDests: Lib.reachableDests,
  };
  Lib.apiKeyFromDashboard = async () => '';
  Lib.reachableDests = async () => ({ dests: [], destRoutes: {} });
  const leg = (label) => ({ walk: false, minutes: 10, label, from: 'A', to: 'B', fromLat: 47.5, fromLon: 19, toLat: 47.6, toLon: 19.1 });
  const seen = {};
  for (const [name, labels] of [['change', ['7', '9']], ['direct', ['7']], ['slow', ['7']], ['moved', ['7']], ['movedShown', ['7', '9']]]) {
    let settle = null;
    let plans = 0;
    Lib.nextBoard = (poll) => new Promise((r) => {
      settle = () => {
        poll.show({ phase: 'settled', rows: [], banner: '', loading: false, filled: false, quiet: true });
        r();
      };
    });
    const pc = document.createElement('hungarian-transit-stop-card-plan');
    pc._planner.now = async () => {
      plans += 1;
      return { durationMin: 20, walkMin: 0, waitMin: 0, transfers: labels.length - 1, legs: labels.map(leg) };
    };
    pc._planner.shapes = async () => {};
    let maps = 0;
    pc._mountPlannerInlineMap = async () => { maps += 1; };
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    const box = () => !!pc.shadowRoot.querySelector('.journey-plan');
    const early = box();
    if (name === 'slow') await new Promise((res) => setTimeout(res, 1100));
    else if (name.startsWith('moved')) { maps = 0; pc.remove(); document.body.appendChild(pc); }
    else if (settle) settle();
    await settleTicks();
    seen[name] = { early, after: box(), plans };
    /* Out of the page the card drops its small map: back in, one new one. */
    if (name.startsWith('moved')) seen[name].maps = maps;
    if (settle) settle();
    await settleTicks();
    pc.remove();
  }
  Object.assign(Lib, keep);
  Lib._hass = null;
  check('the plan for now shows before the board is in, a direct one with it, a second later or when the card is moved, each asked once',
    JSON.stringify(seen) === JSON.stringify({
      change: { early: true, after: true, plans: 1 }, direct: { early: false, after: true, plans: 1 },
      slow: { early: false, after: true, plans: 1 }, moved: { early: false, after: true, plans: 1, maps: 1 },
      movedShown: { early: true, after: true, plans: 1, maps: 1 },
    }), JSON.stringify(seen));
}

/* The editor: a destination list still loading for BKK when MÁV is
   switched on (and the same stop picked again) is the old mode's. It must
   not block MÁV's own load, nor be offered: picking from it saved BKK
   route ids on a MÁV card. */
{
  const keep = {
    reachableDests: Lib.reachableDests, probeApiKey: Lib.probeApiKey,
    apiKeyFromDashboard: Lib.apiKeyFromDashboard,
  };
  const calls = [];
  Lib.reachableDests = (ix, key, cache, stop, mode) => new Promise((r) => calls.push({ mode, r }));
  Lib.probeApiKey = async () => ({ ok: true });
  Lib.apiKeyFromDashboard = async () => '';
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  let cfg = { type: 'custom:hungarian-transport-card', stopId: '', stopName: '', destKey: '', destName: '', routeIds: [] };
  ed.addEventListener('config-changed', (e) => { cfg = e.detail.config; ed.setConfig(cfg); });
  ed.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {}, elvira_between: {} } }, connection: {} };
  ed.setConfig(cfg);
  const stop = { id: 'BKK_F00001', name: 'Kelenföld vasútállomás' };
  ed._pickStop(stop, 'origin');
  await settleTicks();
  ed.querySelector('#mav').checked = true;
  ed._onModeToggle('mav');
  await settleTicks();
  ed._pickStop(stop, 'origin');
  await settleTicks();
  const modes = calls.map((c) => c.mode);
  calls[0].r({ dests: [{ key: 'deli', name: 'Déli (BKK)' }], destRoutes: { deli: ['BKK_0050'] } });
  await settleTicks();
  const afterOld = ed._dests.map((d) => d.name);
  if (calls[1]) calls[1].r({ dests: [{ key: 'szekesfehervar', name: 'Székesfehérvár' }], destRoutes: { szekesfehervar: ['BKK_MAV40'] } });
  await settleTicks();
  if (ed._dests[0]) ed._pickStop(ed._dests[0], 'dest');
  await settleTicks();
  check('a mode switch drops the destination list still loading for the old mode',
    modes.length === 2 && modes[1] === 'mav' && afterOld.length === 0
    && cfg.mav === true && JSON.stringify(cfg.routeIds) === '["BKK_MAV40"]',
    JSON.stringify({ modes, afterOld, mav: cfg.mav, routeIds: cfg.routeIds }));
  ed.remove();
  Object.assign(Lib, keep);
  Lib._hass = null;
}

/* The day picker's "ma" and "holnap" past Budapest midnight: the tick
   paints them for the new day, so "ma" and a time picked under it plan
   today, not yesterday. The planned time stays picked, now as a date. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 50); /* 23:50 in Budapest (CET) */
  Date.now = () => now;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    pc._planner.at = async () => [];
    pc._planner.now = async () => null;
    pc._setWhen('depart');
    await settleTicks();
    const day = pc.shadowRoot.getElementById('pday');
    const time = pc.shadowRoot.getElementById('ptime');
    const label = (ymd) => ([...day.options].find((o) => o.value === ymd) || {}).textContent;
    const before = label('20261115');
    now += 20 * 60000; /* 00:10 on the 16th */
    pc._tickPaint();
    const today = label('20261116');
    const kept = day.value;
    const old = label('20261115');
    /* The user picks the option that reads "ma". */
    day.value = ([...day.options].find((o) => o.textContent === i18nT('hu', 'plannerToday')) || {}).value;
    time.value = String(8 * 60);
    time.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 350));
    check('past Budapest midnight the tick paints "ma" for the new day and keeps the planned day picked',
      before === i18nT('hu', 'plannerToday') && today === i18nT('hu', 'plannerToday')
      && kept === '20261115' && !!old && old !== i18nT('hu', 'plannerToday'),
      JSON.stringify({ before, today, kept, old }));
    check('"ma" 08:00 picked after midnight plans today, not yesterday',
      new Date(pc._plan.when.at).toISOString() === '2026-11-16T07:00:00.000Z',
      new Date(pc._plan.when.at).toISOString());
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* ---- Card review-6 fixes: the planner's destination list after a failed
   load, and its pickers after a detach across midnight ---- */

/* A destination list load that fails (an index or FUTÁR blip) is tried
   again: not on every hass update, but once DEST_RETRY_MS has passed. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    reachableDests: Lib.reachableDests,
  };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  let calls = 0;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    Lib.reachableDests = async () => {
      calls += 1;
      if (calls === 1) throw new Error('index blip');
      return { dests: [{ key: 'b', name: 'B' }], destRoutes: {} };
    };
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A' });
    const hass = { states: {}, language: 'hu', services: {}, connection: {} };
    pc.hass = hass;
    document.body.appendChild(pc);
    await settleTicks();
    const failed = { calls, dests: pc._dests.length };
    for (const sec of [5, 15, 29]) {
      Date.now = () => t0 + sec * 1000;
      pc.hass = Object.assign({}, hass);
      await settleTicks();
    }
    const held = calls;
    Date.now = () => t0 + 31 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks();
    const retried = { calls, dests: pc._dests.map((d) => d.key) };
    Date.now = () => t0 + 120 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks();
    check('a failed destination list is loaded again 30 s later, not on every hass update before, and not again once loaded',
      failed.calls === 1 && failed.dests === 0 && held === 1
      && retried.calls === 2 && retried.dests.join() === 'b' && calls === 2,
      JSON.stringify({ failed, held, retried, calls }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* Detached before Budapest midnight and attached again after it (another
   view, a dashboard opened again), the planner says today's "ma" at once,
   not only on the first countdown tick. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 50); /* 23:50 in Budapest (CET) */
  Date.now = () => now;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    pc._planner.at = async () => [];
    pc._planner.now = async () => null;
    pc._setWhen('depart');
    await settleTicks();
    const day = pc.shadowRoot.getElementById('pday');
    const label = (ymd) => ([...day.options].find((o) => o.value === ymd) || {}).textContent;
    const before = label('20261115');
    pc.remove();
    now += 20 * 60000; /* 00:10 on the 16th */
    document.body.appendChild(pc);
    const today = label('20261116');
    const old = label('20261115');
    check('attached again past Budapest midnight, the planner paints "ma" for the new day at once',
      before === i18nT('hu', 'plannerToday') && today === i18nT('hu', 'plannerToday')
      && old !== i18nT('hu', 'plannerToday') && pc._whenPaintedFor === '20261116',
      JSON.stringify({ before, today, old, painted: pc._whenPaintedFor }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* ---- Card review-7 fixes: a destination list that lacks FUTÁR's part, a
   planner kept out of the page, a whitespace card key, and "now" past
   midnight ---- */

/* The GTFS index resolver of the destination list tests: every index is
   empty, and the lib's own index readers are stubbed per test. */
const R7_IX = Object.freeze({ volan: async () => null, city: async () => null, mav: async () => null });

/* In the modes that list the GTFS indexes' destinations too ("volan",
   "all"), a FUTÁR failure keeps those but marks the list partial; no FUTÁR
   access, or a refused key, is not a passing failure, and BKK's own mode
   still fails. */
{
  const keep = { fetch: Lib.fetch, volanReachableDests: Lib.volanReachableDests, cityOpId: Lib.cityOpId };
  const stop = { id: 'BKK_F00001', name: 'A' };
  const results = {};
  try {
    Lib.volanReachableDests = async () => ({ dests: [{ key: 'v', name: 'V' }], destRoutes: { v: ['VOLAN_1'] } });
    Lib.cityOpId = () => '';
    const run = async (err, mode) => {
      Lib.fetch = async () => { throw err; };
      try {
        const out = await Lib.reachableDests(R7_IX, 'k', {}, stop, mode, '');
        return { dests: out.dests.map((d) => d.key).join(), partial: !!out.partial };
      } catch (e) {
        return { threw: String(e.message) };
      }
    };
    const rateLimited = Object.assign(new Error('429'), { code: 'futar_rate_limited' });
    results.blipAll = await run(new Error('BKK timeout'), 'all');
    results.blipVolan = await run(rateLimited, 'volan');
    results.noKey = await run(Object.assign(new Error('no key'), { i18nKey: 'errNoApiKey' }), 'all');
    results.badKey = await run(Object.assign(new Error('401'), { code: 'futar_auth', i18nKey: 'errApiKeyBad' }), 'all');
    results.badKeyIntegration = await run(Object.assign(new Error('401'), { i18nKey: 'errApiKeyBad' }), 'volan');
    results.bkk = await run(new Error('BKK timeout'), 'bkk');
    Lib.fetch = async () => ({ data: { entry: { stopTimes: [] }, references: {} } });
    const ok = await Lib.reachableDests(R7_IX, 'k', {}, stop, 'all', '');
    results.ok = { dests: ok.dests.map((d) => d.key).join(), partial: !!ok.partial };
  } finally {
    Object.assign(Lib, keep);
  }
  check('a FUTÁR failure in the GTFS modes keeps the GTFS destinations and marks the list partial, unless there is no key or it was refused',
    results.blipAll.dests === 'v' && results.blipAll.partial
    && results.blipVolan.dests === 'v' && results.blipVolan.partial
    && results.noKey.dests === 'v' && !results.noKey.partial
    && results.badKey.dests === 'v' && !results.badKey.partial
    && !results.badKeyIntegration.partial
    && results.bkk.threw === 'BKK timeout'
    && results.ok.dests === 'v' && !results.ok.partial,
    JSON.stringify(results));
}

/* The planner (mode "all") on a FUTÁR blip: the GTFS destinations are
   offered at once, and the list loads again DEST_RETRY_MS later for the
   BKK ones, as a load that failed outright does. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard, fetch: Lib.fetch,
    volanReachableDests: Lib.volanReachableDests, cityOpId: Lib.cityOpId,
    tripRemainingNames: Lib.tripRemainingNames, remainingNames: Lib.remainingNames,
  };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  let arrivals = 0;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    Lib.volanReachableDests = async () => ({ dests: [{ key: 'v', name: 'V' }], destRoutes: {} });
    Lib.cityOpId = () => '';
    Lib.fetch = async (_key, path) => {
      if (!path.startsWith('arrivals')) throw new Error('unexpected ' + path);
      arrivals += 1;
      if (arrivals === 1) throw new Error('BKK timeout');
      return { data: { entry: { stopTimes: [{ tripId: 'T1' }] }, references: { trips: { T1: { routeId: 'R1' } }, routes: { R1: { id: 'R1', type: 3 } } } } };
    };
    Lib.tripRemainingNames = async () => [{ key: 'b', name: 'B', id: 'BKK_F00002' }];
    Lib.remainingNames = async () => [];
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', apiKey: 'k' });
    pc._ctx.indexes = () => R7_IX;
    const hass = { states: {}, language: 'hu', services: {}, connection: {} };
    document.body.appendChild(pc);
    pc.hass = hass;
    await settleTicks(12);
    const first = { arrivals, dests: pc._dests.map((d) => d.key).join(), hits: pc._planEl('pdhits').textContent };
    Date.now = () => t0 + 20 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks(12);
    const held = arrivals;
    Date.now = () => t0 + 31 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks(12);
    const retried = { arrivals, dests: pc._dests.map((d) => d.key).join() };
    Date.now = () => t0 + 120 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks(12);
    check('a planner destination list without its FUTÁR part shows the GTFS destinations and loads again 30 s later for the BKK ones',
      first.arrivals === 1 && first.dests === 'v' && first.hits.includes('V')
      && held === 1 && retried.arrivals === 2 && retried.dests === 'b,v' && arrivals === 2,
      JSON.stringify({ first, held, retried, arrivals }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor does the same with a partial list: it is offered, an edit or
   hass update within DEST_RETRY_MS does not load it again, one after does. */
{
  const keep = { reachableDests: Lib.reachableDests };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  let calls = 0;
  const ed = document.createElement('hungarian-transport-card-editor');
  try {
    Lib.reachableDests = async () => {
      calls += 1;
      if (calls === 1) return { dests: [{ key: 'v', name: 'V' }], destRoutes: {}, partial: true };
      return { dests: [{ key: 'b', name: 'B' }, { key: 'v', name: 'V' }], destRoutes: {} };
    };
    document.body.appendChild(ed);
    const hass = { states: {}, language: 'hu' };
    ed.hass = hass;
    ed._probeKey = () => {};
    ed._canLoadDests = () => true;
    const cfg = { language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr' };
    ed.setConfig(cfg);
    await settleTicks();
    const first = { calls, dests: ed._dests.map((d) => d.key).join() };
    Date.now = () => t0 + 10 * 1000;
    ed.setConfig(Object.assign({}, cfg, { name: 'M' }));
    ed.hass = Object.assign({}, hass);
    await settleTicks();
    const held = calls;
    Date.now = () => t0 + 31 * 1000;
    ed.hass = Object.assign({}, hass);
    await settleTicks();
    const retried = { calls, dests: ed._dests.map((d) => d.key).join() };
    Date.now = () => t0 + 120 * 1000;
    ed.setConfig(Object.assign({}, cfg, { name: 'Mu' }));
    ed.hass = Object.assign({}, hass);
    await settleTicks();
    check('an editor destination list without its FUTÁR part is offered and loaded again 30 s later, not before, and not again once whole',
      first.calls === 1 && first.dests === 'v' && held === 1
      && retried.calls === 2 && retried.dests === 'b,v' && calls === 2,
      JSON.stringify({ first, held, retried, calls }));
  } finally {
    Date.now = realNow;
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* Home Assistant hands hass to a planner it keeps out of the page (a
   visibility condition) and to one in a background tab: neither loads or
   retries its destination list. Attached and in front, it does. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    reachableDests: Lib.reachableDests,
  };
  const realNow = Date.now;
  const t0 = realNow();
  let now = t0;
  Date.now = () => now;
  let vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  let calls = 0;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    Lib.reachableDests = async () => { calls += 1; throw new Error('FUTÁR 429'); };
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A' });
    const hass = { states: {}, language: 'hu', services: {}, connection: {} };
    for (let s = 0; s <= 600; s += 5) {
      now = t0 + s * 1000;
      pc.hass = Object.assign({}, hass);
      await settleTicks();
    }
    const detached = calls;
    vis = 'hidden';
    document.body.appendChild(pc);
    pc.hass = Object.assign({}, hass);
    await settleTicks();
    const hidden = calls;
    vis = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await settleTicks();
    const front = calls;
    vis = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    for (let s = 5; s <= 120; s += 5) {
      now = t0 + (600 + s) * 1000;
      pc.hass = Object.assign({}, hass);
      await settleTicks();
    }
    const background = calls;
    vis = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await settleTicks();
    check('a planner out of the page or in a background tab neither loads nor retries its destination list, and does once in front',
      detached === 0 && hidden === 0 && front === 1 && background === 1 && calls === 2,
      JSON.stringify({ detached, hidden, front, background, calls }));
  } finally {
    Date.now = realNow;
    pc.remove();
    delete document.visibilityState;
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A destination load made stale while it waited for the dashboard key (the
   integration's service showed up meanwhile) leaves the list to the newer
   load: one reachableDests call, not two. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    reachableDests: Lib.reachableDests,
  };
  let calls = 0;
  let release = () => {};
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = () => new Promise((r) => { release = () => r(''); });
    Lib.reachableDests = async () => { calls += 1; return { dests: [{ key: 'b', name: 'B' }], destRoutes: {} }; };
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A' });
    document.body.appendChild(pc);
    pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    await settleTicks();
    pc.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    await settleTicks();
    release();
    await settleTicks(12);
    check('a destination load made stale while it reads the dashboard key does not ask for the list itself',
      calls === 1 && pc._dests.map((d) => d.key).join() === 'b',
      JSON.stringify({ calls, dests: pc._dests.map((d) => d.key) }));
  } finally {
    release();
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A whitespace-only card apiKey is no key (as cardApiKey reads it): the
   card still borrows a sibling's key, or goes through the integration, and
   so does its editor. */
{
  const keep = { apiKeyFromDashboard: Lib.apiKeyFromDashboard, nextBoard: Lib.nextBoard, probeApiKey: Lib.probeApiKey };
  const card = document.createElement('hungarian-transport-card');
  const viaCard = document.createElement('hungarian-transport-card');
  const ed = document.createElement('hungarian-transport-card-editor');
  try {
    Lib.apiKeyFromDashboard = async () => 'sibling-key';
    Lib.nextBoard = async () => {};
    Lib.probeApiKey = async () => ({ ok: true });
    card._reloadSafe = () => {};
    card.setConfig({ language: 'hu', apiKey: '   ', stopId: 'BKK_F00001', stopName: 'A' });
    card.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    await settleTicks();
    viaCard._reloadSafe = () => {};
    viaCard.setConfig({ language: 'hu', apiKey: ' ', stopId: 'BKK_F00001', stopName: 'A' });
    viaCard.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    ed._probeKey = () => {};
    ed.setConfig({ language: 'hu', apiKey: '  ', stopId: '', stopName: '' });
    ed.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    await settleTicks();
    check('a whitespace-only card apiKey still borrows a sibling key or uses the integration, in the card and its editor',
      card._borrowedKey === 'sibling-key' && card._apiKey() === 'sibling-key'
      && viaCard._viaIntegration === true && ed._borrowedKey === 'sibling-key',
      JSON.stringify({ borrowed: card._borrowedKey, via: viaCard._viaIntegration, ed: ed._borrowedKey }));
  } finally {
    card.remove();
    viaCard.remove();
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* "Now" past Budapest midnight: an itinerary painted at 23:59 as "holnap
   00:10" says 00:10 on the first countdown tick of the new day, not only
   with the next plan up to five minutes later. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 57); /* 23:57 in Budapest (CET) */
  Date.now = () => now;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc._planner.now = async () => null;
    pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    const startMs = Date.UTC(2026, 10, 15, 23, 10); /* 00:10 on the 16th */
    pc._plan.adopt({ startMs, endMs: startMs + 20 * 60000, transfers: 0, legs: [{ walk: true, minutes: 20 }] });
    now = Date.UTC(2026, 10, 15, 22, 59);
    pc._paintJourney();
    const time = () => {
      const el = pc.shadowRoot.querySelector('.itin-time');
      return el ? el.textContent : null;
    };
    const before = time();
    now = Date.UTC(2026, 10, 15, 23, 1); /* 00:01: the plan is four minutes old, not stale */
    pc._tickPaint();
    const after = time();
    check('in "now" mode the itinerary drops "holnap" on the first tick past Budapest midnight',
      before === `${i18nT('hu', 'plannerTomorrow')}00:10` && after === '00:10' && !pc._plan.stale,
      JSON.stringify({ before, after, stale: pc._plan.stale }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A failed poll keeps the rows it had, and with them their last GPS fix:
   the open map stops calling it live and the timetable places the
   vehicle until a poll brings a fresh one. */
{
  const made = [];
  const layer = () => ({ addTo() { return this; }, setLatLng(p) { this.pt = p; }, setIcon(i) { this.html = i.html; }, redraw() {} });
  const fakeMap = { setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} };
  const prevL = window.L;
  window.L = {
    map: () => fakeMap, tileLayer: () => layer(), divIcon: (o) => o,
    marker: (pt, o) => { const m = Object.assign(layer(), { pt, html: o.icon.html }); made.push(m); return m; },
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const keepBoard = Lib.nextBoard;
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c._reloadSafe = () => {};
  c.setConfig({ language: 'hu', mav: true, stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: 'szekesfehervar', destName: 'Székesfehérvár' });
  c._hasFutar = () => true;
  const nowS = Math.floor(Date.now() / 1000);
  c._loadRowMapShape = async () => ({ shape: [[47.47, 19.02], [47.30, 18.60], [47.19, 18.41]], board: [47.47, 19.02], alight: [47.19, 18.41] });
  c._rowTimedStops = async () => [
    { pt: [47.47, 19.02], arr: nowS - 600, dep: nowS - 600 },
    { pt: [47.30, 18.60], arr: nowS + 600, dep: nowS + 600 },
    { pt: [47.19, 18.41], arr: nowS + 1800, dep: nowS + 1800 },
  ];
  const liveRaw = { tripId: 'BKK_9051_7', label: 'IC', head: 'Szombathely', rawType: 'RAIL', dep: nowS - 600, sched: nowS - 600, trainNumber: '905', lat: 47.25, lon: 18.55 };
  const live = Lib.asRow(liveRaw, 'Székesfehérvár', 'hu');
  c._rawRows = [liveRaw];
  c._rows = [live];
  await c._openVehicleMap(live);
  const foot = () => (document.querySelector('.ht-map-overlay .ht-map-foot') || {}).textContent || '';
  const footBefore = foot();
  Lib.nextBoard = async (poll) => {
    const cur = poll.board();
    poll.show({ phase: 'failed', rows: cur.rows, banner: 'FUTÁR down', loading: false, filled: false, quiet: false });
  };
  try {
    await c._reload();
    await settleTicks();
    const dot = c._mapMarker;
    check('a failed poll stops showing the open map\'s last fix as live',
      footBefore.includes('Élő pozíció') && !foot().includes('Élő pozíció') && foot().includes('Becsült pozíció')
      && !!dot && dot.html.includes('ht-veh-dot-est') && !c._mapState.hasGps,
      JSON.stringify({ before: footBefore, after: foot(), html: dot && dot.html.slice(0, 60) }));
  } finally {
    Lib.nextBoard = keepBoard;
    c._closeVehicleMap();
    c.remove();
    window.L = prevL;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

/* The planner's board does not poll, but the vehicle on its open map moves
   with the row, once a poll interval, and the plan under it stays. */
{
  const layer = () => ({ addTo() { return this; }, setLatLng(p) { this.pt = p; }, setIcon(i) { this.html = i.html; }, redraw() {} });
  const fakeMap = { setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} };
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard, reachableDests: Lib.reachableDests };
  const prevL = window.L;
  window.L = {
    map: () => fakeMap, tileLayer: () => layer(), divIcon: (o) => o,
    marker: (pt, o) => Object.assign(layer(), { pt, html: o.icon.html }),
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    let boards = 0;
    let plans = 0;
    const dep = Math.floor(now / 1000) + 900;
    Lib.nextBoard = async (poll) => {
      boards += 1;
      const rows = [{ tripId: 'BKK_FM_1', label: '7', head: 'B', rawType: 'BUS', dep, sched: dep, lat: 47.5 + boards / 100, lon: 19.05 }];
      const all = { rows, banner: '', loading: false, filled: false, quiet: false };
      poll.show(Object.assign({ phase: 'settled' }, all, { quiet: true }));
      poll.show(Object.assign({ phase: 'done' }, all));
    };
    Lib.apiKeyFromDashboard = async () => '';
    Lib.reachableDests = async () => ({ dests: [], destRoutes: {} });
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc._planner.now = async () => { plans += 1; return null; };
    pc._loadRowMapShape = async () => ({ shape: [[47.4, 19.05], [47.7, 19.05]], board: [47.6, 19.05], alight: [47.7, 19.05] });
    pc.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    const at = () => pc._mapMarker && pc._mapMarker.pt[0].toFixed(2);
    const tick = async (sec) => { now += sec * 1000; pc._tickPaint(); await settleTicks(); return boards; };
    const first = { boards, plans };
    const closed = await tick(50);
    await pc._openVehicleMap(pc._rows[0]);
    await settleTicks();
    const opened = { boards, at: at() };
    const soon = await tick(15);
    const later = { boards: await tick(35), at: at(), plans };
    pc._closeVehicleMap();
    const after = await tick(60);
    check('the vehicle on the planner’s open map follows its row once a poll interval, with no new plan',
      first.boards === 1 && closed === 1 && opened.boards === 2 && opened.at === '47.52' && soon === 2
      && later.boards === 3 && later.at === '47.53' && later.plans === first.plans && after === 3,
      JSON.stringify({ first, closed, opened, soon, later, after }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
    window.L = prevL;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

/* The planner's search errors are its own: a search does not drop the
   board's banner, and a failed search's banner goes once a search
   succeeds or after a while, not only on the next pick. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    searchPlannerStops: Lib.searchPlannerStops, reachableDests: Lib.reachableDests,
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async (poll) => {
      poll.show({ phase: 'failed', rows: [], banner: Object.assign(new Error('x'), { code: 'futar_rate_limited' }), loading: false, filled: false, quiet: false });
    };
    Lib.apiKeyFromDashboard = async () => '';
    Lib.reachableDests = async () => ({ dests: [], destRoutes: {} });
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    pc._planner.now = async () => null;
    document.body.appendChild(pc);
    await settleTicks();
    const banner = () => {
      const el = pc._elErr;
      return el && el.style.display !== 'none' ? el.textContent : '';
    };
    const boardBanner = banner();
    Lib.searchPlannerStops = async () => [{ id: 'BKK_F00009', name: 'Deák Ferenc tér' }];
    await pc._searchOrigin('Deák');
    pc._paint();
    const afterSearch = banner();
    Lib.searchPlannerStops = async () => { throw new Error('search broke'); };
    await pc._searchOrigin('Deák');
    const failed = banner();
    Lib.searchPlannerStops = async () => [{ id: 'BKK_F00009', name: 'Deák Ferenc tér' }];
    await pc._searchOrigin('Deák');
    const recovered = banner();
    Lib.searchPlannerStops = async () => { throw new Error('search broke'); };
    await pc._searchOrigin('Deák');
    now += 31 * 1000;
    pc._tickPaint();
    const aged = banner();
    /* The same failure under the destination field: the origin's own
       destinations are still matched, and the count is read out. */
    Lib.reachableDests = async () => ({ dests: [{ key: 'blaha', name: 'Blaha Lujza tér' }, { key: 'zuglo', name: 'Zugló' }], destRoutes: {} });
    /* As a user gets there: the fields opened, the destination's name pressed. */
    pc.shadowRoot.querySelector('.head [data-act="edit"]').click();
    await settleTicks();
    pc._planEl('pdest').click();
    await pc._searchDest('blaha');
    const offered = [...pc._planEl('pdhits').querySelectorAll('.hit')].map((b) => b.textContent);
    const read = pc._planEl('psay').textContent;
    check('a failed destination search still matches the known destinations, and reads out how many',
      offered.length === 1 && offered[0].startsWith('Blaha') && read === '1 találat' && banner().length > boardBanner.length,
      JSON.stringify({ offered, read }));
    /* An origin search that ends with the focus already at the destination. */
    const search = Lib.searchPlannerStops;
    let land;
    Lib.searchPlannerStops = () => new Promise((res) => { land = res; });
    pc._planEl('pstop').click();
    const slow = pc._searchOrigin('Deák');
    await settleTicks();
    Lib.searchPlannerStops = search;
    pc._planEl('pdest').click();
    await pc._searchDest('blaha');
    land([{ id: 'BKK_F1', name: 'Deák 1' }, { id: 'BKK_F2', name: 'Deák 2' }]);
    await slow;
    const late = { hits: pc._planEl('phits').querySelectorAll('.hit').length, read: pc._planEl('psay').textContent };
    check('an origin search that ends late leaves the destination\'s count to be read',
      late.hits === 2 && late.read === '1 találat', JSON.stringify(late));
    check('a stop search keeps the board\'s error banner up',
      !!boardBanner && afterSearch === boardBanner, JSON.stringify({ boardBanner, afterSearch }));
    check('a failed search shows its error beside the board\'s, gone after a search that succeeds or half a minute',
      failed.includes(boardBanner) && failed.length > boardBanner.length
      && recovered === boardBanner && aged === boardBanner,
      JSON.stringify({ failed, recovered, aged }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor: an integration gone for a moment (an entry reload) and back
   probes its key again, not taken as refused with the key field left up. */
{
  const keep = { probeApiKey: Lib.probeApiKey, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  let probes = 0;
  Lib.probeApiKey = async () => { probes += 1; return { ok: true }; };
  Lib.apiKeyFromDashboard = async () => '';
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  const withSvc = { language: 'hu', states: {}, services: { hungarian_transport: { futar: {} } }, callWS: async () => ({}), callService: async () => ({}) };
  const noSvc = { language: 'hu', states: {}, services: {}, callWS: async () => ({}), callService: async () => ({}) };
  const cfg = { type: 'custom:hungarian-transport-card', mode: 'bkk', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B' };
  ed.hass = withSvc;
  ed.setConfig(cfg);
  await settleTicks();
  const first = { ok: ed._keyOk, probes };
  ed.hass = noSvc;
  ed.setConfig(Object.assign({}, cfg, { name: 'x' }));
  await settleTicks();
  const gone = ed._keyOk;
  ed.hass = withSvc;
  ed.setConfig(Object.assign({}, cfg, { name: 'xy' }));
  await settleTicks();
  const wrap = ed._el('apiKeyWrap');
  check('the editor probes the integration again when it comes back, and hides the key field',
    first.ok === true && first.probes === 1 && gone === false && ed._keyOk === true && probes === 2
    && !!wrap && wrap.style.display === 'none',
    JSON.stringify({ first, gone, ok: ed._keyOk, probes, display: wrap && wrap.style.display }));
  Object.assign(Lib, keep);
  ed.remove();
}

/* A data edit with a borrowed sibling key: setConfig reloads once; the next
   hass update finding the same key again does not reload a second time. */
{
  const dashboard = { views: [{ cards: [{ type: 'custom:hungarian-transport-card', apiKey: 'sibling-key8' }] }] };
  const conn = { sendMessagePromise: async (msg) => (msg.type === 'lovelace/config' ? dashboard : {}) };
  const hass = { states: {}, language: 'en', connection: conn, services: {} };
  const kc = document.createElement('hungarian-transport-card');
  let reloads = 0;
  kc._reload = async function () { reloads += 1; this._reloadActive = false; };
  document.body.appendChild(kc);
  kc.setConfig({ language: 'en', stopId: 'BKK_F1', stopName: 'A', destKey: 'b', destName: 'B' });
  kc.hass = hass;
  await settleTicks(10);
  const borrowed = kc._apiKey();
  reloads = 0;
  kc.setConfig({ language: 'en', stopId: 'BKK_F2', stopName: 'A2', destKey: 'b', destName: 'B' });
  await settleTicks(10);
  const afterEdit = reloads;
  kc.hass = Object.assign({}, hass);
  await settleTicks(10);
  check('a data edit with a borrowed key reloads once, not again on the next hass update',
    borrowed === 'sibling-key8' && afterEdit === 1 && reloads === 1,
    JSON.stringify({ borrowed, afterEdit, reloads }));
  kc.remove();
  Lib._hass = null;
}

/* The editor hands the planner a new pair (every stop pick is a setConfig):
   the old pair's itinerary must not stand under the new title while the new
   board is still loading, and a journey map still opening for the old pair
   must not plan or paint it. */
{
  const keep = { dep: Lib.departures, plan: Lib.planJourney, fill: Lib.fillTransitousIfEmpty, shapes: Lib.fillJourneyShapes };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  pc.hass = { states: {}, language: 'hu', connection: null, services: {} };
  let release = () => {};
  Lib.departures = () => new Promise((res) => { release = res; });
  Lib.planJourney = async () => null;
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  pc._loadDests = async () => {};
  pc.setConfig({ language: 'hu', stopId: 'BKK_A', stopName: 'Alpha', destKey: 'beta', destName: 'Beta', destStopId: 'BKK_B' });
  await settleTicks();
  const ride = { walk: false, minutes: 10, meters: 0, label: 'OLDLINE', headsign: 'Beta', from: 'Alpha', to: 'Beta', color: '', text: '' };
  /* With a change: a direct plan would wait for the board still loading. */
  const onward = Object.assign({}, ride, { label: 'OLDNEXT' });
  pc._plan.adopt({ durationMin: 20, transfers: 1, walkMin: 0, waitMin: 0, legs: [ride, onward] });
  pc._paint();
  const shownBefore = pc.shadowRoot.innerHTML.includes('OLDLINE');
  const pair0 = pc._plan.pairToken();
  pc.setConfig({ language: 'hu', stopId: 'BKK_C', stopName: 'Gamma', destKey: 'delta', destName: 'Delta', destStopId: 'BKK_D' });
  await settleTicks();
  check('a new pair from the editor drops the old itinerary at once',
    shownBefore && !pc.shadowRoot.innerHTML.includes('OLDLINE') && pc._plan.shown === null && !pc._plan.samePair(pair0),
    JSON.stringify({ shownBefore, journey: !!pc._plan.shown, samePair: pc._plan.samePair(pair0) }));
  const pair1 = pc._plan.pairToken();
  pc.setConfig({ language: 'hu', name: 'Only a title', stopId: 'BKK_C', stopName: 'Gamma', destKey: 'delta', destName: 'Delta', destStopId: 'BKK_D' });
  await settleTicks();
  check('a title edit keeps the plan state', pc._plan.samePair(pair1));
  release([]);
  await settleTicks();

  /* "Mikor" changed while the journey map was still loading its shapes: the
     plan it was drawing is gone, so no map opens (one for the new plan can). */
  pc._plan.adopt({ durationMin: 10, transfers: 0, walkMin: 0, waitMin: 0, legs: [ride] });
  const shapes = deferred();
  Lib.fillJourneyShapes = () => shapes.p;
  pc._ensureLeaflet = async () => { throw new Error('must not get this far'); };
  const opening = pc._openJourneyMap();
  pc._applyWhen({ mode: 'depart', at: Date.now() + 3600 * 1000 });
  shapes.resolve();
  await opening;
  await settleTicks();
  check('a "Mikor" change while the journey map opens leaves no map of a dropped plan',
    !document.querySelector('.ht-map-overlay') && pc._openingMap === '' && pc._plan.shown === null,
    JSON.stringify({ overlay: !!document.querySelector('.ht-map-overlay'), opening: pc._openingMap }));
  release([]);
  await settleTicks();
  pc.remove();
  Object.assign(Lib, { departures: keep.dep, planJourney: keep.plan, fillTransitousIfEmpty: keep.fill, fillJourneyShapes: keep.shapes });
}

/* The editor's destination pick: FUTÁR keys every town's bus station as
   "aut all"; saved as destKey, it matched the first bus station on any trip.
   The town stays in the key, the routes come from the list's own key. */
{
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._loadDests = async () => {};
  let last = null;
  ed.addEventListener('config-changed', (ev) => { last = ev.detail.config; });
  ed.setConfig({ language: 'hu', volan: true, stopId: 'BKK_NEP', stopName: 'Népliget' });
  ed._destRoutes = { 'aut all': ['BKK_1205'] };
  ed._pickStop({ id: 'BKK_GY', key: 'aut all', name: 'Győr, autóbusz-állomás' }, 'dest');
  check('the editor keeps the town in a bus-station destination key, with the list key’s routes',
    last && last.destKey === Lib.norm('Győr, autóbusz-állomás') && last.destKey !== 'aut all'
    && JSON.stringify(last.routeIds) === '["BKK_1205"]',
    JSON.stringify(last));
  check('that key no longer matches another town’s bus station',
    !Lib.nameEq('Tatabánya, autóbusz-állomás', last.destKey) && Lib.nameEq('Győr, autóbusz-állomás', last.destKey),
    last.destKey);
  ed.remove();
}

/* A failed destination load is not retried on every keystroke in the name field. */
{
  const keep = Lib.reachableDests;
  let calls = 0;
  Lib.reachableDests = async () => { calls += 1; throw new Error('FUTÁR down'); };
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  ed._canLoadDests = () => true;
  ed.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr' });
  await settleTicks();
  const first = calls;
  ed.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'M' });
  ed.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Győr', name: 'Mu' });
  await settleTicks();
  const afterTyping = calls;
  ed.setConfig({ language: 'hu', volan: true, stopId: 'volan_2', stopName: 'Pápa', name: 'Mu' });
  await settleTicks();
  check('a failed destination load is tried once per stop, not once per keystroke',
    first === 1 && afterTyping === 1 && calls === 2, JSON.stringify({ first, afterTyping, calls }));
  ed.remove();
  Lib.reachableDests = keep;
}

/* A MOTIS bus leg without a route colour is not painted in the rail blue. */
{
  const j = Lib.motisJourney({ startTime: '2026-10-19T06:00:00Z', legs: [
    { mode: 'BUS', routeShortName: '7', from: { name: 'A' }, to: { name: 'B' }, startTime: '2026-10-19T06:05:00Z', endTime: '2026-10-19T06:25:00Z', duration: 1200 },
    { mode: 'RAIL', routeShortName: '905', from: { name: 'B' }, to: { name: 'C' }, startTime: '2026-10-19T06:30:00Z', endTime: '2026-10-19T07:25:00Z', duration: 3300 },
  ] });
  check('a bus leg without a colour keeps none, a train leg gets the rail default',
    j && j.legs.length === 2 && j.legs[0].color === '' && j.legs[1].color.toLowerCase() === '4477aa',
    JSON.stringify(j && j.legs.map((l) => l.color)));
}

/* Transitous passes BKK's HTML alert descriptions on: the card gets their
   text (blocks apart, inline tags not splitting a word, entities read),
   and a "<" of a plain text stays. */
{
  const said = (headerText, descriptionText) => {
    const a = Lib.motisAlerts([{ headerText, descriptionText }])[0];
    return [Lib.alertText(a, 'hu'), Lib.alertText(a, 'hu', 'desc')];
  };
  const got = [
    said('M4 &amp; 7-es', '<p><strong>Buses</strong> <strong>7,</strong> run <em>M</em>4&#39;s line.</p><ul><li>one&nbsp;two</li><li>&#x151;r &ouml;t &lt;b&gt;</li></ul>line<br/>end'),
    said('5 < 6 & 7 > 6', 'a &foo; b'),
    said('a<scr<b>ipt>b</scr</b>ipt>', '<<i>b>c'),
  ];
  check('an alert written in HTML is shown as plain text',
    JSON.stringify(got) === JSON.stringify([['M4 & 7-es', "Buses 7, run M4's line. one two őr öt <b> line end"],
      ['5 < 6 & 7 > 6', 'a &foo; b'], ['ab', 'c']]), JSON.stringify(got));
  check('only the start of an oversized alert text is read',
    said(`${'<em> </em>'.repeat(2000)}late`, 'x')[0] === 'x');
  const blank = Lib.motisAlerts([
    { headerText: '', descriptionText: '<p>&nbsp;</p>' },
    { headerText: '<p></p>', descriptionText: '<b>text</b>' },
  ]);
  check('an alert of markup alone is none, a header of it gives way to the text',
    blank.length === 1 && Lib.alertText(blank[0], 'hu') === 'text', JSON.stringify(blank));
}

/* A ride's alerts are those in force while it runs, not at the moment the
   plan is made: one that starts during the ride counts, one over before it
   does not. One already over is dropped from an itinerary kept on screen. */
{
  const realNow = Date.now;
  const day = Date.parse('2026-12-31T00:00:00Z');
  const iso = (h) => new Date(day + h * 3600000).toISOString();
  const alert = (headerText, from, to) => ({ headerText, communicationPeriod: [{ start: iso(from), end: iso(to) }] });
  const alerts = [alert('today', 8, 12), alert('night', 22.5, 27.5), alert('during', 23.2, 24), alert('later', 25, 26)];
  const planned = (from, to) => Lib.motisJourney({ startTime: iso(from), legs: [
    { mode: 'SUBWAY', routeShortName: 'M4', from: { name: 'A', alerts: [alert('stop', 22.9, 23.1)] }, to: { name: 'B' },
      startTime: iso(from), endTime: iso(to), duration: (to - from) * 3600, alerts },
  ] });
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  const shown = (j) => Array.from(pc._legAlertsHtml(j.legs[0], 'hu').matchAll(/<span>([^<]*)/g), (m) => m[1]);
  const got = {};
  try {
    Date.now = () => day + 10 * 3600000;
    const ahead = planned(23, 23.5);
    const soon = planned(10.1, 10.5);
    got.leg = ahead.legs[0].alerts.map((a) => Object.values(a.header)[0]);
    got.ahead = shown(ahead);
    got.soon = shown(soon);
    got.board = Lib.motisAlerts(alerts).map((a) => Object.values(a.header)[0]);
    pc._alertEdge = 0;
    Date.now = () => day + 23.3 * 3600000;
    got.riding = shown(ahead);
    got.edge = (pc._alertEdge * 1000 - day) / 3600000;
  } finally {
    Date.now = realNow;
  }
  check('a ride planned for another time has the alerts in force while it runs',
    JSON.stringify(got) === JSON.stringify({ leg: ['night', 'during', 'stop'], ahead: ['night', 'during', 'stop'],
      soon: ['today'], board: ['today'], riding: ['night', 'during'], edge: 24 }), JSON.stringify(got));
}

/* The planner asks Transitous for the alerts of a plan in the card's
   language (without one they came in English), again when it changes. */
{
  const keep = { transitousFetch: Lib.transitousFetch, withGtfsCoords: Lib.withGtfsCoords,
    futarPlanTrip: Lib.futarPlanTrip, cityRailJourney: Lib.cityRailJourney };
  const asked = [];
  const leg = { mode: 'BUS', routeShortName: '7', from: { name: 'A' }, to: { name: 'B' },
    startTime: new Date(Date.now() + 600000).toISOString(), endTime: new Date(Date.now() + 1200000).toISOString(), duration: 600 };
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  Lib.futarPlanTrip = async () => null;
  Lib.cityRailJourney = async () => null;
  Lib.transitousFetch = async (_path, params) => {
    if (!params || !params.searchWindow || params.timetableView) return null;
    asked.push(`${params.time ? 'at' : 'now'} ${params.language}`);
    return { itineraries: [{ startTime: leg.startTime, endTime: leg.endTime, duration: 600, legs: [leg] }] };
  };
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(pc);
  const cfg = { language: 'auto', stopId: 'X_1', stopName: 'A', stopLat: 47.5, stopLon: 19, destStopId: 'X_2',
    destName: 'B', destKey: 'b', destLat: 47.6, destLon: 19.1 };
  const settled = async () => { for (let i = 0; i < 100 && (pc._plan.loading || pc._reloadActive); i++) await new Promise((r) => setTimeout(r, 10)); };
  try {
    pc.hass = { states: {}, language: 'hu', services: {} };
    pc.setConfig(cfg);
    await new Promise((r) => setTimeout(r, 30));
    await settled();
    pc.hass = { states: {}, language: 'en', services: {} };
    await settled();
    pc.hass = { states: { a: {} }, language: 'en', services: {} };
    pc.setConfig(Object.assign({}, cfg, { name: 'Title' }));
    await settled();
    pc.setConfig(Object.assign({}, cfg, { language: 'hu' }));
    await settled();
    await Lib.planJourneys(IX, '', { name: 'A', lat: 47.5, lon: 19 }, { name: 'B', lat: 47.6, lon: 19.1 }, null,
      { time: Date.now() + 300000, lang: 'en' });
  } finally {
    pc.remove();
    Object.assign(Lib, keep);
  }
  check('the planner’s alerts are asked for in the card’s language, once per language',
    asked.join(',') === 'now hu,now en,now hu,at en', asked.join(','));
}

/* A one-stop ride whose stops share a timetable minute has no duration: it
   stays in the itinerary (a dropped ride read as a bare walk), a walk of a
   few steps does not. Both planners. */
{
  const at = Date.parse('2026-10-19T06:00:00Z');
  const iso = (min) => new Date(at + min * 60000).toISOString();
  const [A, B, C, D] = ['A', 'B', 'C', 'D'].map((name) => ({ name }));
  const motis = Lib.motisJourney({ startTime: iso(0), endTime: iso(10), duration: 600, legs: [
    { mode: 'WALK', from: A, to: B, startTime: iso(0), endTime: iso(0), duration: 0, distance: 10 },
    { mode: 'BUS', routeShortName: '7', from: B, to: C, startTime: iso(2), endTime: iso(9), duration: 420 },
    { mode: 'BUS', routeShortName: '8', from: C, to: D, startTime: iso(10), endTime: iso(10), duration: 0 },
  ] });
  const futar = Lib.futarJourney({ startTime: at, endTime: at + 600000, duration: 600, legs: [
    { mode: 'WALK', from: A, to: B, startTime: at, endTime: at, duration: 0, distance: 10 },
    { mode: 'BUS', routeShortName: '8', from: C, to: D, startTime: at + 600000, endTime: at + 600000, duration: 0, distance: 300 },
  ] });
  const said = [motis, futar].map((j) => j && j.legs.map((l) => `${l.walk ? 'walk' : l.label} ${l.minutes} w${l.waitMin}`));
  check('a ride within one timetable minute stays in the itinerary, a walk of a few steps does not',
    JSON.stringify(said) === JSON.stringify([['7 7 w2', '8 1 w1'], ['8 1 w10']]), JSON.stringify(said));
}

/* The timetable position: between the last stop left and the next, along
   the shape; standing at a stop while dwelling; none before the first
   departure or from the last arrival on. */
{
  const shape = [[47.50, 19.00], [47.50, 19.10], [47.50, 19.20]];
  const timed = [
    { pt: [47.50, 19.00], arr: 1000, dep: 1000 },
    { pt: [47.50, 19.10], arr: 1600, dep: 1660 },
    { pt: [47.50, 19.20], arr: 2260, dep: 2260 },
  ];
  const mid = Lib.estimateShapePosition(shape, timed, 1300);
  const dwell = Lib.estimateShapePosition(shape, timed, 1630);
  const later = Lib.estimateShapePosition(shape, timed, 1960);
  check('the timetable position is half way along the first run at half its time',
    !!mid && Math.abs(mid.pt[1] - 19.05) < 0.002 && mid.from === 0 && mid.to === 1, JSON.stringify(mid));
  check('while dwelling the vehicle stands at the stop', !!dwell && dwell.pt[1] === 19.10, JSON.stringify(dwell));
  check('the second run is measured from its own departure',
    !!later && Math.abs(later.pt[1] - 19.15) < 0.002 && later.from === 1, JSON.stringify(later));
  const waiting = Lib.estimateShapePosition(shape, timed, 999);
  check('before the first departure the vehicle waits at its first stop; none from the last arrival on',
    !!waiting && waiting.waiting === true && waiting.pt[1] === 19.00 && Lib.estimateShapePosition(shape, timed, 2260) === null,
    JSON.stringify(waiting));
  /* A stop the shape does not pass (another line's geometry): the straight
     line between the stops, not a point on the far shape. */
  const off = Lib.estimateShapePosition([[46.0, 18.0], [46.0, 18.3]], timed, 1300);
  check('stops off the shape fall back to the line between them',
    !!off && Math.abs(off.pt[0] - 47.5) < 1e-9 && Math.abs(off.pt[1] - 19.05) < 1e-9, JSON.stringify(off));
  /* A shape drawn the other way round still gives a position. */
  const rev = Lib.estimateShapePosition(shape.slice().reverse(), timed, 1300);
  check('a reversed shape still gives the position between the stops', !!rev && Math.abs(rev.pt[1] - 19.05) < 0.002, JSON.stringify(rev));
  check('GTFS geometry carries the trip minutes and day base for the estimate',
    JSON.stringify(Lib.gtfsTimedStops({ stops: [[47.5, 19.0], null, [47.5, 19.2]], mins: [600, 605, 620], base: 1000 }))
      === JSON.stringify([{ pt: [47.5, 19.0], arr: 37000, dep: 37000 }, { pt: [47.5, 19.2], arr: 38200, dep: 38200 }]));
}

/* A row without a reported position gets the timetable's, as a dashed
   marker with the footer saying so; a poll moves it, and a reported
   position replaces it. */
{
  const made = [];
  const layer = () => ({ addTo() { return this; }, setLatLng(p) { this.pt = p; }, setIcon(i) { this.html = i.html; }, redraw() {} });
  const fakeMap = { setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} };
  const fakeL = {
    map: () => fakeMap, tileLayer: () => layer(), divIcon: (o) => o,
    marker: (pt, o) => { const m = Object.assign(layer(), { pt, html: o.icon.html }); made.push(m); return m; },
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const prevL = window.L;
  window.L = fakeL;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  /* The rows are set by hand below: no board load may replace them. */
  c._reloadSafe = () => {};
  c.setConfig({ language: 'hu', mav: true, stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: 'szekesfehervar', destName: 'Székesfehérvár' });
  const now = Math.floor(Date.now() / 1000);
  c._loadRowMapShape = async () => ({ shape: [[47.47, 19.02], [47.30, 18.60], [47.19, 18.41]], board: [47.47, 19.02], alight: [47.19, 18.41] });
  const asked = [];
  c._rowTimedStops = async (row) => {
    asked.push(row.tripId);
    return [
      { pt: [47.47, 19.02], arr: now - 600, dep: now - 600 },
      { pt: [47.30, 18.60], arr: now + 600, dep: now + 600 },
      { pt: [47.19, 18.41], arr: now + 1800, dep: now + 1800 },
    ];
  };
  const row = { label: 'IC', headsign: 'Szombathely', tripId: 'BKK_9051_1', trainNumber: '905', type: 'RAIL', icon: 'mdi:train', hasGps: false, lat: null, lon: null };
  c._rows = [Lib.asRow(Object.assign({ dep: now - 600, sched: now - 600, head: 'Szombathely', rawType: 'RAIL' }, row), 'Székesfehérvár', 'hu')];
  await c._openVehicleMap(row);
  const dot = made.find((m) => m.html.includes('ht-veh-dot'));
  const foot = document.querySelector('.ht-map-overlay .ht-map-foot');
  check('a train without GPS is drawn where the timetable puts it, with a dashed marker',
    asked.length === 1 && !!dot && dot.html.includes('ht-veh-dot-est') && !dot.html.includes('ht-veh-dot-live')
    && Math.abs(dot.pt[0] - 47.385) < 0.01 && Math.abs(dot.pt[1] - 18.81) < 0.02,
    JSON.stringify({ asked, pt: dot && dot.pt, html: dot && dot.html.slice(0, 60) }));
  check('the footer says the position is estimated from the timetable',
    !!foot && foot.textContent.includes('Becsült pozíció (menetrend)') && !foot.textContent.includes('Élő pozíció'),
    foot && foot.textContent);
  /* A poll: still no GPS, the marker stays (and follows the timetable). */
  c._syncOpenMap();
  check('a poll without GPS keeps the dashed marker', c._mapMarker === dot && dot.html.includes('ht-veh-dot-est'));
  /* GPS shows up: the live marker replaces the estimate for good. */
  c._rows = [Object.assign({}, c._rows[0], { hasGps: true, lat: 47.40, lon: 18.85 })];
  c._syncOpenMap();
  check('a reported position replaces the estimate',
    c._mapMarker === dot && dot.html.includes('ht-veh-dot-live') && dot.pt[0] === 47.40 && c._mapEstimate === null
    && foot.textContent.includes('Élő pozíció'),
    JSON.stringify({ html: dot.html.slice(0, 60), pt: dot.pt, est: c._mapEstimate }));
  c._closeVehicleMap();
  check('closing the map drops the estimate', c._mapEstimate === null && !c._mapMarker);
  /* A GTFS coach row: its index geometry carries the times, no FUTÁR call. */
  made.length = 0;
  const geo = { stops: [[47.47, 19.08], [47.00, 19.30]], from: 0, to: 1, mins: [Math.round((now - 300 - 60) / 60), Math.round((now + 900 - 60) / 60)], base: 60 };
  const coach = Lib.asRow({ tripId: 'gtfs:1205:20261026:600:1', label: '1205', head: 'Kecskemét', vehicle: 'coach', dep: now - 300, sched: now - 300, gtfs: geo }, 'Kecskemét', 'hu');
  c.setConfig({ language: 'hu', volan: true, stopId: 'volan_1', stopName: 'Népliget', destKey: 'kecskemet', destName: 'Kecskemét' });
  c._loadRowMapShape = async () => ({ shape: geo.stops, board: geo.stops[0], alight: geo.stops[1] });
  delete c._rowTimedStops;
  c._rows = [coach];
  await c._openVehicleMap(coach);
  const coachDot = made.find((m) => m.html.includes('ht-veh-dot'));
  check('a Volán coach without GPS is placed by its GTFS times',
    !!coachDot && coachDot.html.includes('ht-veh-dot-est') && coachDot.pt[0] < 47.47 && coachDot.pt[0] > 47.00,
    JSON.stringify(coachDot && coachDot.pt));
  c._closeVehicleMap();
  c.remove();
  window.L = prevL;
  globalThis.requestAnimationFrame = prevRaf;
}

/* The timetable position on the shapes that trip it up: an out-and-back
   line (the stop is passed twice), a hop clipped short of a stop, a stop
   beside the track, and FUTÁR's half-predicted times. */
{
  /* A→B→C and back on a lane 11 m north; the poles are on the outbound lane. */
  const back = 0.0001;
  const outAndBack = [[47.50, 19.00], [47.50, 19.10], [47.50, 19.20], [47.50 + back, 19.10], [47.50 + back, 19.00]];
  const T = 10000;
  const trip = [
    { pt: [47.50, 19.00], arr: T, dep: T }, { pt: [47.50, 19.10], arr: T + 100, dep: T + 100 },
    { pt: [47.50, 19.20], arr: T + 200, dep: T + 200 }, { pt: [47.50, 19.10], arr: T + 300, dep: T + 300 },
    { pt: [47.50, 19.00], arr: T + 400, dep: T + 400 },
  ];
  const outbound = Lib.estimateShapePosition(outAndBack, trip, T + 50);
  const returning = Lib.estimateShapePosition(outAndBack, trip, T + 350);
  check('on an out-and-back line the outbound run is drawn on the outbound lane',
    !!outbound && Math.abs(outbound.pt[1] - 19.05) < 0.002 && Math.abs(outbound.pt[0] - 47.50) < 0.00002, JSON.stringify(outbound));
  check('and the return run on the return lane, not across the whole line',
    !!returning && Math.abs(returning.pt[1] - 19.05) < 0.002 && Math.abs(returning.pt[0] - (47.50 + back)) < 0.00002, JSON.stringify(returning));
  /* The hop's shape starts at 19.10; the stop before it is 750 m west. */
  const clipped = [[47.50, 19.10], [47.50, 19.20]];
  const edge = Lib.estimateShapePosition(clipped, [{ pt: [47.50, 19.09], arr: T, dep: T }, { pt: [47.50, 19.101], arr: T + 100, dep: T + 100 }], T + 50);
  check('a stop outside the clipped hop is not clamped onto its end: the straight line between the stops',
    !!edge && Math.abs(edge.pt[1] - 19.0955) < 0.0002, JSON.stringify(edge));
  /* Stations sit 100 m beside the track: while dwelling the marker stays on the track. */
  const beside = [{ pt: [47.5009, 19.00], arr: T, dep: T }, { pt: [47.5009, 19.10], arr: T + 100, dep: T + 160 }, { pt: [47.5009, 19.20], arr: T + 260, dep: T + 260 }];
  const dwelling = Lib.estimateShapePosition([[47.50, 19.00], [47.50, 19.10], [47.50, 19.20]], beside, T + 130);
  check('a dwelling vehicle stands on the track beside its station, not on the station point',
    !!dwelling && Math.abs(dwelling.pt[0] - 47.50) < 0.00002 && Math.abs(dwelling.pt[1] - 19.10) < 0.0002, JSON.stringify(dwelling));
  /* FUTÁR: a predicted arrival with a scheduled departure before it. */
  const keepTD = Lib.tripDetails;
  Lib.tripDetails = async () => ({
    sts: [
      { stopId: 'S1', departureTime: T, arrivalTime: T },
      { stopId: 'S2', arrivalTime: T + 100, departureTime: T + 120, predictedArrivalTime: T + 300 },
      { stopId: 'S3', arrivalTime: T + 400, departureTime: T + 400 },
    ],
    stops: { S1: { lat: 47.5, lon: 19.0, name: 'A' }, S2: { lat: 47.5, lon: 19.1, name: 'B' }, S3: { lat: 47.5, lon: 19.2, name: 'C' } },
  });
  const timed = await Lib.tripTimedStops('k', {}, 'BKK_T', { id: 'S2', name: 'B' });
  check('a stop with only a predicted arrival takes it for its departure too, and the boarding stop is marked',
    timed.length === 3 && timed[1].arr === T + 300 && timed[1].dep === T + 300 && timed[1].origin === true && !timed[0].origin,
    JSON.stringify(timed));
  Lib.tripDetails = keepTD;
}

/* On the card: the trip details are cached for the session, so the row's
   departure of this poll shifts the times; a row that left the board keeps
   its marker moving; a train known only from Transitous and ELVIRA is placed
   between the boarding and alighting stops. */
{
  const made = [];
  const layer = () => ({ addTo() { return this; }, setLatLng(p) { this.pt = p; }, setIcon(i) { this.html = i.html; }, redraw() {} });
  const fakeMap = { setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} };
  const fakeL = {
    map: () => fakeMap, tileLayer: () => layer(), divIcon: (o) => o,
    marker: (pt, o) => { const m = Object.assign(layer(), { pt, html: o.icon.html }); made.push(m); return m; },
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const prevL = window.L;
  window.L = fakeL;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const now = Math.floor(Date.now() / 1000);
  const c = document.createElement('hungarian-transport-card');
  document.body.appendChild(c);
  c._reloadSafe = () => {};
  c.setConfig({ language: 'hu', mav: true, stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: 'szekesfehervar', destName: 'Székesfehérvár' });
  c._hasFutar = () => true;
  const shape = [[47.47, 19.02], [47.30, 18.60], [47.19, 18.41]];
  c._loadRowMapShape = async () => ({ shape, board: shape[0], alight: shape[2] });
  const keepTTS = Lib.tripTimedStops;
  Lib.tripTimedStops = async () => [
    { pt: shape[0], arr: now - 600, dep: now - 600, origin: true },
    { pt: shape[1], arr: now + 600, dep: now + 600 },
    { pt: shape[2], arr: now + 1800, dep: now + 1800 },
  ];
  /* Cached details say it left 10 min ago; the row says 5 min ago (5 min late). */
  const row = Lib.asRow({ tripId: 'BKK_9051_1', label: 'IC', head: 'Szombathely', rawType: 'RAIL', dep: now - 300, sched: now - 600, trainNumber: '905' }, 'Székesfehérvár', 'hu');
  const shifted = await c._rowTimedStops(row);
  check('a delay grown since the trip details were read shifts every stop by the row\u2019s departure',
    shifted.length === 3 && shifted[0].dep === now - 300 && shifted[1].arr === now + 900, JSON.stringify(shifted.map((s) => s.arr - now)));
  c._rows = [row];
  await c._openVehicleMap(row);
  const dot = made.find((m) => m.html.includes('ht-veh-dot'));
  check('the dashed marker sits a quarter of the way into the first run (5 of 20 minutes)',
    !!dot && dot.html.includes('ht-veh-dot-est') && dot.pt[0] < 47.47 && dot.pt[0] > 47.40, JSON.stringify(dot && dot.pt));
  /* The row leaves the board a minute after departure: the marker keeps running. */
  c._rows = [];
  c._syncOpenMap();
  await settleTicks();
  check('a row gone from the board keeps its dashed marker', c._mapMarker === dot && dot.html.includes('ht-veh-dot-est') && !!c._mapEstimate);
  c._closeVehicleMap();
  /* A train that has not left its first station yet: the marker waits there, and the footer says so. */
  made.length = 0;
  Lib.tripTimedStops = async () => [
    { pt: shape[0], arr: now + 600, dep: now + 600, origin: true },
    { pt: shape[1], arr: now + 1800, dep: now + 1800 },
    { pt: shape[2], arr: now + 3000, dep: now + 3000 },
  ];
  const later = Lib.asRow({ tripId: 'BKK_9051_1', label: 'IC', head: 'Szombathely', rawType: 'RAIL', dep: now + 600, sched: now + 600, trainNumber: '905' }, 'Székesfehérvár', 'hu');
  c._rows = [later];
  await c._openVehicleMap(later);
  const waitDot = made.find((m) => m.html.includes('ht-veh-dot'));
  const waitFoot = document.querySelector('.ht-map-overlay .ht-map-foot');
  check('a train not yet departed waits at its first station with a dashed marker and "Vár az indulásra"',
    !!waitDot && waitDot.html.includes('ht-veh-dot-est') && Math.abs(waitDot.pt[0] - shape[0][0]) < 0.0005
    && !!waitFoot && waitFoot.textContent.includes('Vár az indulásra (menetrend)'),
    JSON.stringify({ pt: waitDot && waitDot.pt, foot: waitFoot && waitFoot.textContent }));
  c._closeVehicleMap();
  Lib.tripTimedStops = keepTTS;
  /* ELVIRA-only: a Transitous host row with no stop list, but a departure and a travel time. */
  made.length = 0;
  const motis = Lib.asRow({ tripId: 'motis:abc', label: 'IC', head: 'Szombathely', rawType: 'RAIL', dep: now - 300, sched: now - 300, trainNumber: '905', travel: 20 }, 'Székesfehérvár', 'hu');
  c._rows = [motis];
  await c._openVehicleMap(motis);
  const motisDot = made.find((m) => m.html.includes('ht-veh-dot'));
  const foot = document.querySelector('.ht-map-overlay .ht-map-foot');
  check('a train known only from Transitous and ELVIRA is placed between its boarding and alighting stops',
    !!motisDot && motisDot.html.includes('ht-veh-dot-est') && motisDot.pt[0] < 47.47 && motisDot.pt[0] > 47.19
    && !!foot && foot.textContent.includes('Becsült pozíció (menetrend)'),
    JSON.stringify({ pt: motisDot && motisDot.pt, foot: foot && foot.textContent }));
  c._closeVehicleMap();
  c.remove();
  window.L = prevL;
  globalThis.requestAnimationFrame = prevRaf;
}

/* Review 6 (v1.9.22) regressions. Each check fails on v1.9.22 and passes after. */
{
  const IX = indexes();
  /* 1. Transitous types every MÁV IC, EC, gyors- and sebesvonat as
     LONG_DISTANCE. Real answers (2026-10-30, Kelenföld → Székesfehérvár plan
     and Kelenföld stoptimes), trimmed to the fields the cards read. */
  const realPlan = {"itineraries":[{"transfers":0,"startTime":"2026-10-30T05:57:00Z","endTime":"2026-10-30T06:59:00Z","duration":3720,"legs":[{"mode":"LONG_DISTANCE","startTime":"2026-10-30T06:07:00Z","endTime":"2026-10-30T06:45:00Z","duration":2280,"from":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:07:00Z","scheduledDeparture":"2026-10-30T06:07:00Z"},"to":{"name":"Székesfehérvár","stopId":"hu-mav_1:005503269_0","lat":47.183613,"lon":18.424722999999997,"arrival":"2026-10-30T06:45:00Z","scheduledArrival":"2026-10-30T06:45:00Z"},"headsign":"Zalaegerszeg","tripId":"20261030_07:00_hu-mav_1:36103629","routeId":"hu-mav_1:E36103629","routeShortName":"","displayName":"gyorsvonat 952","tripShortName":"gyorsvonat 952","routeColor":"fefefe","routeTextColor":"c82227","agencyName":"MÁV Személyszállítási Zrt."}]},{"transfers":0,"startTime":"2026-10-30T06:02:00Z","endTime":"2026-10-30T07:04:00Z","duration":3720,"legs":[{"mode":"LONG_DISTANCE","startTime":"2026-10-30T06:12:00Z","endTime":"2026-10-30T06:50:00Z","duration":2280,"from":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_4","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:12:00Z","scheduledDeparture":"2026-10-30T06:12:00Z"},"to":{"name":"Székesfehérvár","stopId":"hu-mav_1:005503269_1","lat":47.183613,"lon":18.424722999999997,"arrival":"2026-10-30T06:50:00Z","scheduledArrival":"2026-10-30T06:50:00Z"},"headsign":"Tapolca","tripId":"20261030_07:05_hu-mav_1:36103413","routeId":"hu-mav_1:E35883139","routeShortName":"","displayName":"SV 9702","tripShortName":"SV 9702","routeColor":"fefefe","routeTextColor":"29803c","agencyName":"MÁV Személyszállítási Zrt."}]},{"transfers":0,"startTime":"2026-10-30T06:07:00Z","endTime":"2026-10-30T07:23:00Z","duration":4560,"legs":[{"mode":"REGIONAL_RAIL","startTime":"2026-10-30T06:17:00Z","endTime":"2026-10-30T07:09:00Z","duration":3120,"from":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:17:00Z","scheduledDeparture":"2026-10-30T06:17:00Z"},"to":{"name":"Székesfehérvár","stopId":"hu-mav_1:005503269_0","lat":47.183613,"lon":18.424722999999997,"arrival":"2026-10-30T07:09:00Z","scheduledArrival":"2026-10-30T07:09:00Z"},"headsign":"Székesfehérvár","tripId":"20261030_07:10_hu-mav_1:36017943","routeId":"hu-mav_1:V2990_106","routeShortName":"","displayName":"SZ 4522","tripShortName":"SZ 4522","routeColor":"fecc00","routeTextColor":"000000","agencyName":"MÁV Személyszállítási Zrt."}]},{"transfers":1,"startTime":"2026-10-30T06:07:00Z","endTime":"2026-10-30T07:21:00Z","duration":4440,"legs":[{"mode":"REGIONAL_RAIL","startTime":"2026-10-30T06:17:00Z","endTime":"2026-10-30T07:09:00Z","duration":3120,"from":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:17:00Z","scheduledDeparture":"2026-10-30T06:17:00Z"},"to":{"name":"Székesfehérvár","stopId":"hu-mav_1:005503269_0","lat":47.183613,"lon":18.424722999999997,"arrival":"2026-10-30T07:09:00Z","scheduledArrival":"2026-10-30T07:09:00Z"},"headsign":"Székesfehérvár","tripId":"20261030_07:10_hu-mav_1:36017943","routeId":"hu-mav_1:V2990_106","routeShortName":"","displayName":"SZ 4522","tripShortName":"SZ 4522","routeColor":"fecc00","routeTextColor":"000000","agencyName":"MÁV Személyszállítási Zrt."},{"mode":"BUS","startTime":"2026-10-30T07:11:00Z","endTime":"2026-10-30T07:12:00Z","duration":60,"from":{"name":"Székesfehérvár, vasútállomás","stopId":"hu-volan-szekesfehervar_hkir:hkir_666084_11","lat":47.183662,"lon":18.42317,"departure":"2026-10-30T07:11:00Z","scheduledDeparture":"2026-10-30T07:11:00Z"},"to":{"name":"Székesfehérvár, Prohászka Ottokár templom","stopId":"hu-volan-szekesfehervar_hkir:hkir_666109_2","lat":47.183482999999995,"lon":18.419176,"arrival":"2026-10-30T07:12:00Z","scheduledArrival":"2026-10-30T07:12:00Z"},"headsign":"Székesfehérvár, Fecskeparti lakótelep","tripId":"20261030_08:10_hu-volan-szekesfehervar_hkir:hkir_H6134_613-1","routeId":"hu-volan-szekesfehervar_hkir:hkir_V-14827-H-3-34","routeShortName":"34","displayName":"34","tripShortName":"34/613","routeColor":"1a3236","routeTextColor":"ffffff","agencyName":"MÁV Személyszállítási Zrt. - Székesfehérvár"}]},{"transfers":0,"startTime":"2026-10-30T06:32:00Z","endTime":"2026-10-30T07:34:00Z","duration":3720,"legs":[{"mode":"LONG_DISTANCE","startTime":"2026-10-30T06:42:00Z","endTime":"2026-10-30T07:20:00Z","duration":2280,"from":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:42:00Z","scheduledDeparture":"2026-10-30T06:42:00Z"},"to":{"name":"Székesfehérvár","stopId":"hu-mav_1:005503269_0","lat":47.183613,"lon":18.424722999999997,"arrival":"2026-10-30T07:20:00Z","scheduledArrival":"2026-10-30T07:20:00Z"},"headsign":"Nagykanizsa","tripId":"20261030_07:35_hu-mav_1:36362217","routeId":"hu-mav_1:E36016624","routeShortName":"","displayName":"InterCity 842","tripShortName":"InterCity 842","routeColor":"fefefe","routeTextColor":"274f96","agencyName":"MÁV Személyszállítási Zrt."}]}]};
  const realStopTimes = {"stopTimes":[{"place":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T05:57:00Z","scheduledDeparture":"2026-10-30T05:57:00Z"},"mode":"REGIONAL_RAIL","headsign":"Budapest-Déli","tripTo":{"name":"Budapest-Déli"},"tripId":"20261030_05:06_hu-mav_1:36019795","routeShortName":"","displayName":"SZ 4929","tripShortName":"SZ 4929","agencyName":"MÁV Személyszállítási Zrt."},{"place":{"name":"Budapest Kelenföld bus station","stopId":"eu-flixbus_8206a0bb-73a2-4167-b8c4-435b50cbd567","lat":47.463596,"lon":19.022251,"departure":"2026-10-30T06:05:00Z","scheduledDeparture":"2026-10-30T06:05:00Z"},"mode":"COACH","headsign":"Berlin central bus station","tripTo":{"name":"Berlin central bus station"},"tripId":"20261030_05:45_eu-flixbus_260-11-0545102026-BUD#B-00","routeShortName":"FlixBus 260","displayName":"FlixBus 260","tripShortName":"","agencyName":"FlixBus-eu"},{"place":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_3","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:07:00Z","scheduledDeparture":"2026-10-30T06:07:00Z"},"mode":"LONG_DISTANCE","headsign":"Zalaegerszeg","tripTo":{"name":"Zalaegerszeg"},"tripId":"20261030_07:00_hu-mav_1:36103357","routeShortName":"","displayName":"InterCity 952","tripShortName":"InterCity 952","agencyName":"MÁV Személyszállítási Zrt."},{"place":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:07:00Z","scheduledDeparture":"2026-10-30T06:07:00Z"},"mode":"LONG_DISTANCE","headsign":"Zalaegerszeg","tripTo":{"name":"Zalaegerszeg"},"tripId":"20261030_07:00_hu-mav_1:36103629","routeShortName":"","displayName":"gyorsvonat 952","tripShortName":"gyorsvonat 952","agencyName":"MÁV Személyszállítási Zrt."},{"place":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_4","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:12:00Z","scheduledDeparture":"2026-10-30T06:12:00Z"},"mode":"LONG_DISTANCE","headsign":"Tapolca","tripTo":{"name":"Tapolca"},"tripId":"20261030_07:05_hu-mav_1:36103413","routeShortName":"","displayName":"SV 9702","tripShortName":"SV 9702","agencyName":"MÁV Személyszállítási Zrt."},{"place":{"name":"Budapest-Kelenföld","stopId":"hu-gysev_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:25:00Z","scheduledDeparture":"2026-10-30T06:25:00Z"},"mode":"LONG_DISTANCE","headsign":"Sopron","tripTo":{"name":"Sopron"},"tripId":"20261030_07:25_hu-gysev_1:36225827","routeShortName":"","displayName":"InterCity 982","tripShortName":"InterCity 982","agencyName":"GYSEV Zrt."},{"place":{"name":"Budapest-Kelenföld","stopId":"hu-mav_1:005501024_0","lat":47.464442999999996,"lon":19.02,"departure":"2026-10-30T06:42:00Z","scheduledDeparture":"2026-10-30T06:42:00Z"},"mode":"LONG_DISTANCE","headsign":"Nagykanizsa","tripTo":{"name":"Nagykanizsa"},"tripId":"20261030_07:35_hu-mav_1:36362217","routeShortName":"","displayName":"InterCity 842","tripShortName":"InterCity 842","agencyName":"MÁV Személyszállítási Zrt."}]};
  check('every MOTIS rail mode is a train',
    ['LONG_DISTANCE', 'HIGHSPEED_RAIL', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'RAIL'].every((m) => Lib.motisLegType(m) === 'RAIL')
    && Lib.motisLegType('COACH') === 'COACH' && Lib.motisLegType('BUS') === 'BUS',
    JSON.stringify(['LONG_DISTANCE', 'HIGHSPEED_RAIL', 'NIGHT_RAIL'].map((m) => Lib.motisLegType(m))));
  /* A D-boat, the Sikló and the Libegő are not buses: their Transitous rows
     keep their own icon and match the FUTÁR row of the same boat or car. */
  {
    const nonRoad = ['FERRY', 'FUNICULAR', 'AERIAL_LIFT', 'CABLE_CAR'].map((m) => Lib.motisLegType(m));
    const stRows = Lib.rowsFromMotisStopTimes({ stopTimes: [
      { place: { name: 'Petőfi tér', departure: '2026-10-30T06:00:00Z' }, mode: 'FERRY', displayName: 'D11', tripId: 't-d11' },
      { place: { name: 'Clark Ádám tér', departure: '2026-10-30T06:05:00Z' }, mode: 'FUNICULAR', displayName: 'Sikló', tripId: 't-sik' },
    ] });
    const futarFerry = { vehicle: 'bus', rawType: 'FERRY', label: 'D11' };
    check('MOTIS ferry, funicular and aerial lift legs are not buses',
      JSON.stringify(nonRoad) === JSON.stringify(['FERRY', 'FUNICULAR', 'AERIAL_LIFT', 'AERIAL_LIFT'])
      && stRows[0].rawType === 'FERRY' && stRows[0].vehicle === 'ferry'
      && stRows[1].rawType === 'FUNICULAR' && stRows[1].vehicle === 'funicular'
      && Lib.sameVehicleBucket(futarFerry, stRows[0]),
      JSON.stringify({ nonRoad, st: stRows.map((r) => [r.rawType, r.vehicle]) }));
  }
  const planNow = Math.round(Date.parse('2026-10-30T06:00:00Z') / 1000);
  const mavRows = Lib.rowsFromMotis(realPlan, { name: 'Székesfehérvár' }, 'mav', 600, { now: planNow });
  const byLabel = (rows, re) => rows.find((r) => re.test(r.label));
  const gyors = byLabel(mavRows, /^gyorsvonat 952$/);
  const sv = byLabel(mavRows, /^SV 9702$/);
  const ic = byLabel(mavRows, /^InterCity 842$/);
  check('a real Transitous plan keeps its MÁV IC, gyors- and sebesvonat on a MÁV board, as trains with numbers',
    !!gyors && !!sv && !!ic && !!byLabel(mavRows, /^SZ 4522$/)
    && [gyors, sv, ic].every((r) => r.rawType === 'RAIL' && r.vehicle === 'rail' && Lib.isTrainRow(r))
    && gyors.trainNumber === '952' && sv.trainNumber === '9702' && ic.trainNumber === '842',
    JSON.stringify(mavRows.map((r) => [r.label, r.rawType, r.vehicle, r.trainNumber])));
  const motisSt = Lib.rowsFromMotisStopTimes(realStopTimes);
  const ic982 = byLabel(motisSt, /^InterCity 982$/);
  const flix = byLabel(motisSt, /^FlixBus 260$/);
  check('real Transitous stoptimes type an IC as a numbered train and a FlixBus as a coach',
    !!ic982 && ic982.rawType === 'RAIL' && ic982.trainNumber === '982'
    && !!flix && flix.rawType === 'COACH' && !flix.trainNumber,
    JSON.stringify(motisSt.map((r) => [r.label, r.rawType, r.trainNumber])));
  const elvira982 = { tripId: 'elvira:982', label: 'IC', trainNumber: '982', rawType: 'RAIL', vehicle: 'rail', dep: ic982 && ic982.dep, sched: ic982 && ic982.dep, headsign: 'Sopron' };
  const picked982 = Lib.pickMotisVehicle(motisSt, elvira982, null);
  check('an ELVIRA IC row finds its LONG_DISTANCE Transitous run',
    !!picked982 && picked982.label === 'InterCity 982', picked982 && picked982.label);

  /* 2. The two-stop fallback (boarding stop at the row's departure) does not
     start where the trip does: before that departure there is no position.
     A real first stop waits only within 20 minutes of leaving. */
  const nowS = Math.floor(Date.now() / 1000);
  const boardPt = [47.4627, 19.0247];
  const alightPt = [47.1813, 18.4148];
  const synthetic = [{ pt: boardPt, arr: nowS + 1200, dep: nowS + 1200, fromBoard: true }, { pt: alightPt, arr: nowS + 4800, dep: nowS + 4800 }];
  const farAhead = [{ pt: boardPt, arr: nowS + 6 * 3600, dep: nowS + 6 * 3600 }, { pt: alightPt, arr: nowS + 7 * 3600, dep: nowS + 7 * 3600 }];
  const soon = [{ pt: boardPt, arr: nowS + 600, dep: nowS + 600 }, { pt: alightPt, arr: nowS + 3000, dep: nowS + 3000 }];
  const synthEst = Lib.estimateShapePosition([], synthetic, nowS);
  const farEst = Lib.estimateShapePosition([], farAhead, nowS);
  const soonEst = Lib.estimateShapePosition([], soon, nowS);
  check('no "waiting" marker at the rider’s own stop, nor 6 hours ahead; a first stop 10 min ahead still waits',
    synthEst === null && farEst === null && !!soonEst && soonEst.waiting === true,
    JSON.stringify({ synthEst, farEst, soonEst }));

  const made = [];
  const layer = () => ({ addTo() { return this; }, setLatLng(p) { this.pt = p; }, getLatLng() { return this.pt ? { lat: this.pt[0], lng: this.pt[1] } : null; }, setIcon(i) { this.html = i.html; }, redraw() {} });
  const fakeMap = { setView() { return this; }, invalidateSize() {}, fitBounds() {}, removeLayer() {}, remove() {}, on() {} };
  const prevL = window.L;
  window.L = {
    map: () => fakeMap, tileLayer: () => layer(), divIcon: (o) => o,
    marker: (pt, o) => { const m = Object.assign(layer(), { pt, html: o.icon.html }); made.push(m); return m; },
    polyline: () => layer(), latLngBounds: () => ({ extend() {} }),
  };
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const hc = document.createElement('hungarian-transport-card');
  document.body.appendChild(hc);
  hc._reloadSafe = () => {};
  hc.setConfig({ language: 'hu', mav: true, stopId: 'x', stopName: 'Székesfehérvár', destKey: 'kelenfold', destName: 'Budapest-Kelenföld' });
  const hShape = [[47.1815, 18.4134], [47.3, 18.7], [47.4646, 19.0193]];
  hc._loadRowMapShape = async () => ({ shape: hShape, board: hShape[0], alight: hShape[2] });
  const ahead = Lib.asRow({ tripId: 'motis:abc', label: 'IC 905', head: 'Budapest-Déli', rawType: 'RAIL', dep: nowS + 1800, sched: nowS + 1800, travel: 40 }, 'Budapest-Kelenföld', 'hu');
  hc._rows = [ahead];
  await hc._openVehicleMap(ahead);
  const aheadDot = made.find((m) => m.html && m.html.includes('ht-veh-dot'));
  const aheadFoot = document.querySelector('.ht-map-overlay .ht-map-foot');
  check('a train known only from Transitous, 30 min before it reaches the stop, has no marker and "Nincs élő GPS"',
    !aheadDot && !!aheadFoot && aheadFoot.textContent.includes('Nincs élő GPS') && !aheadFoot.textContent.includes('Vár az indulásra'),
    JSON.stringify({ pt: aheadDot && aheadDot.pt, foot: aheadFoot && aheadFoot.textContent }));
  hc._closeVehicleMap();

  /* 12. A vehicle that reported GPS and went silent: no frozen "live" marker. */
  made.length = 0;
  const keepTTS = Lib.tripTimedStops;
  Lib.tripTimedStops = async () => [
    { pt: hShape[0], arr: nowS - 600, dep: nowS - 600 },
    { pt: hShape[1], arr: nowS + 600, dep: nowS + 600 },
    { pt: hShape[2], arr: nowS + 1800, dep: nowS + 1800 },
  ];
  hc._hasFutar = () => true;
  const liveRaw = { tripId: 'BKK_9051_7', label: 'IC', head: 'Budapest-Déli', rawType: 'RAIL', dep: nowS - 600, sched: nowS - 600, trainNumber: '905', lat: 47.25, lon: 18.55 };
  const live = Lib.asRow(liveRaw, 'Budapest-Kelenföld', 'hu');
  hc._rows = [live];
  await hc._openVehicleMap(live);
  const liveFootBefore = document.querySelector('.ht-map-overlay .ht-map-foot').textContent;
  hc._rows = [Lib.asRow(Object.assign({}, liveRaw, { lat: null, lon: null }), 'Budapest-Kelenföld', 'hu')];
  hc._syncOpenMap();
  await settleTicks();
  const lostFoot = document.querySelector('.ht-map-overlay .ht-map-foot').textContent;
  const lostDot = hc._mapMarker;
  check('GPS gone: the footer stops saying live and the timetable moves the marker on',
    liveFootBefore.includes('Élő pozíció') && !lostFoot.includes('Élő pozíció') && lostFoot.includes('Becsült pozíció')
    && !!lostDot && lostDot.html.includes('ht-veh-dot-est') && Math.abs(lostDot.pt[0] - 47.25) > 0.001,
    JSON.stringify({ before: liveFootBefore, after: lostFoot, pt: lostDot && lostDot.pt }));
  hc._closeVehicleMap();
  /* 12b. The live vehicle's row leaves the board: the same, from the row as last listed. */
  hc._rows = [live];
  await hc._openVehicleMap(live);
  const goneFootBefore = document.querySelector('.ht-map-overlay .ht-map-foot').textContent;
  hc._rows = [];
  hc._syncOpenMap();
  await settleTicks();
  const goneFoot = document.querySelector('.ht-map-overlay .ht-map-foot').textContent;
  const goneDot = hc._mapMarker;
  check('a live row that left the board: the footer stops saying live and the timetable moves the marker on',
    goneFootBefore.includes('Élő pozíció') && !goneFoot.includes('Élő pozíció') && goneFoot.includes('Becsült pozíció')
    && !!goneDot && goneDot.html.includes('ht-veh-dot-est') && !hc._mapState.hasGps,
    JSON.stringify({ before: goneFootBefore, after: goneFoot, pt: goneDot && goneDot.pt }));
  hc._closeVehicleMap();

  /* 14. A displayed row (schedTs/depTs) still finds its sensor train's FUTÁR trip. */
  const keepCollect = Lib.collectHassVehicles;
  const depH = nowS + 300;
  Lib.collectHassVehicles = () => [{ tripId: 'BKK_9999_1', attime: Lib.hm(depH), routeid: 'IC', trainNumber: '' }];
  let askedTrip = '';
  Lib.tripTimedStops = async (key, cache, tripId) => { askedTrip = tripId; return []; };
  hc._hass = { states: {}, language: 'hu' };
  await hc._rowTimedStops(Lib.asRow({ tripId: 'elvira:123', label: 'IC', rawType: 'RAIL', dep: depH, sched: depH }, '', 'hu'));
  check('a displayed ELVIRA row matches its sensor vehicle by time', askedTrip === 'BKK_9999_1', askedTrip);
  Lib.collectHassVehicles = keepCollect;
  Lib.tripTimedStops = keepTTS;

  /* 14. One open-map sync a poll, after the rows have their GPS. */
  const keepDep = { departures: Lib.departures, fill: Lib.fillTransitousIfEmpty };
  let syncs = 0;
  Lib.departures = async () => [{ tripId: 'BKK_1_1', label: '1', rawType: 'BUS', dep: nowS + 300, sched: nowS + 300 }];
  Lib.fillTransitousIfEmpty = async (rows) => rows;
  hc._hass = null;
  hc._shouldPoll = () => false;
  hc._syncOpenMap = () => { syncs += 1; };
  await hc._reload();
  await settleTicks();
  check('a reload moves the open map once', syncs === 1, String(syncs));
  Object.assign(Lib, { departures: keepDep.departures, fillTransitousIfEmpty: keepDep.fill });
  hc.remove();
  window.L = prevL;
  globalThis.requestAnimationFrame = prevRaf;

  /* 3. Transitous renamed the Volán intercity feed: hu-volan-helykozi_hkir:hkir_N. */
  const newVolan = 'hu-volan-helykozi_hkir:hkir_665908';
  check('the renamed Transitous Volán feed is Volán; a Volán-run city feed is not',
    Lib.isVolanStop({ id: newVolan }) && Lib.stopIdFamily({ id: newVolan }) === 'volan' && Lib.stopIdRank(newVolan) === 7
    && Lib.isVolanStop({ id: 'hu-volanbusz_hkir_665908' })
    && !Lib.isVolanStop({ id: 'hu-volan-gyor_hkir:hkir_549378_1' })
    && Lib.transitousVolanIndexId(newVolan) === 'hkir_665908'
    && Lib.transitousVolanIndexId('hu-volan-helykozi_hkir:hkir_437809_1') === 'hkir_437809',
    JSON.stringify([Lib.stopIdFamily({ id: newVolan }), Lib.stopIdRank(newVolan)]));
  const fehStop = { i: 0, id: 'hkir_665908', name: 'Székesfehérvár, autóbusz-állomás', num: '665908', op: 0,
    key: Lib.norm('Székesfehérvár, autóbusz-állomás'), fold: Lib.fold('Székesfehérvár, autóbusz-állomás') };
  IX.volan = async () => ({ s: [], t: [], stops: [fehStop], ops: [{ i: 0, id: 'volan', name: 'Volán' }],
    byNum: new Map([['0:665908', fehStop]]), byKey: new Map([['0:' + fehStop.key, fehStop]]) });
  const added = new Map();
  await Lib.addTransitousVolanStops(IX, added, 'Székesfehérvár autóbusz-állomás', [
    { id: newVolan, name: 'Székesfehérvár, autóbusz-állomás', lat: 47.1905, lon: 18.4123 },
  ]);
  check('a Transitous Volán stop under the new feed name joins the Volán index stop',
    added.size === 1 && added.has('hkir_665908'), JSON.stringify(Array.from(added.keys())));
  const volanPick = Lib.pickTransitousHit([
    { id: 'hu-volan-gyor_hkir:hkir_549378_1', name: 'Győr, autóbusz-állomás', lat: 47.68, lon: 17.63 },
    { id: 'hu-volan-helykozi_hkir:hkir_549308', name: 'Győr, autóbusz-állomás', lat: 47.68, lon: 17.63 },
  ], { id: 'hkir_549308', name: 'Győr, autóbusz-állomás' }, 'bus');
  check('a Volán stop prefers the renamed Volán feed’s hit', volanPick && volanPick.id === 'hu-volan-helykozi_hkir:hkir_549308',
    volanPick && volanPick.id);

  /* 4. Every source failed: "try again", and a later reload asks again. */
  const keepFetch = Lib.transitousFetch;
  Lib.transitousFetch = async () => { throw new Error('HTTP 503'); };
  let planErr = null;
  try {
    await Lib.planJourneys(IX, '', { id: 'x', name: 'Budapest-Kelenföld', lat: 47.4627, lon: 19.0247 },
      { id: 'y', name: 'Székesfehérvár', lat: 47.1813, lon: 18.4148 }, null, { time: Date.now() + 3600e3 });
  } catch (err) {
    planErr = err;
  }
  Lib.transitousFetch = async () => ({ itineraries: [] });
  let emptyList = null;
  try {
    emptyList = await Lib.planJourneys(IX, '', { id: 'x', name: 'A', lat: 47.4627, lon: 19.0247 },
      { id: 'y', name: 'B', lat: 47.1813, lon: 18.4148 }, null, { time: Date.now() + 3600e3 });
  } catch { emptyList = 'threw'; }
  Lib.transitousFetch = keepFetch;
  check('a planner search with Transitous down rejects; an empty answer is no route',
    !!planErr && Array.isArray(emptyList) && emptyList.length === 0, JSON.stringify({ planErr: planErr && planErr.message, emptyList }));
  /* "Now" tells the two apart too. FUTÁR finding nothing while Transitous
     is down is no answer: it knows Budapest only, and a trip to a village
     read "no departures". Transitous is asked once more first, unless it
     turned the request down. */
  const nowPlan = async (motis, futar) => {
    const keepNow = { transitousFetch: Lib.transitousFetch, futarPlanTrip: Lib.futarPlanTrip };
    Lib.transitousFetch = motis;
    Lib.futarPlanTrip = futar;
    try {
      const j = await Lib.planJourney(IX, 'k', { id: 'x', name: 'A', lat: 47.4627, lon: 19.0247 },
        { id: 'y', name: 'B', lat: 47.1813, lon: 18.4148 }, null, {});
      return j && j.legs.some((leg) => !leg.walk) ? 'journey' : 'none';
    } catch { return 'failed'; } finally { Object.assign(Lib, keepNow); }
  };
  const isDown = async () => { throw new Error('down'); };
  const noPlan = async () => ({ itineraries: [] });
  const noFutarPlan = async () => ({ data: { entry: { plan: { itineraries: [] } } } });
  const nowPlans = [await nowPlan(isDown, isDown), await nowPlan(noPlan, isDown), await nowPlan(isDown, noFutarPlan)];
  const spells = [];
  const badSpell = (status) => {
    let n = 0;
    return async () => {
      n += 1;
      spells.push(status);
      if (n === 1) throw Object.assign(new Error('down'), { status });
      const startMs = Date.now() + 600e3;
      const iso = (min) => new Date(startMs + min * 60e3).toISOString();
      return { itineraries: [{ startTime: iso(0), endTime: iso(20), duration: 1200, transfers: 0,
        legs: [{ mode: 'BUS', startTime: iso(0), endTime: iso(20), duration: 1200, routeShortName: '7', from: { name: 'A' }, to: { name: 'B' } }] }] };
    };
  };
  const spellPlans = [await nowPlan(badSpell(503), noFutarPlan), await nowPlan(badSpell(429), noFutarPlan)];
  check('a plan for now asks Transitous once more after a failure, not after being turned down',
    spellPlans.join() === 'journey,failed' && spells.join() === '503,503,429', JSON.stringify({ spellPlans, spells }));
  check('a plan for now with Transitous down rejects, whatever FUTÁR says; its empty answer is no route',
    nowPlans.join() === 'failed,none,failed', JSON.stringify(nowPlans));
  {
    const keepNow = Lib.planJourney;
    Lib.planJourney = async () => { throw new Error('route search unavailable'); };
    const card = document.createElement('hungarian-transit-stop-card-plan');
    document.body.appendChild(card);
    card._reloadSafe = () => {};
    card.hass = { states: {}, language: 'hu', services: {} };
    card.setConfig({ language: 'hu', stopId: 'x', stopName: 'A', stopLat: 47.5, stopLon: 19.0, destKey: 'b', destName: 'B', destLat: 47.4, destLon: 19.1 });
    card._loading = false;
    card._considerJourney();
    await settleTicks();
    const cfgNow = { stopId: 'x', destKey: 'b' };
    const outage = card._emptyBodyMessage('hu', cfgNow);
    card._err = 'x';
    const ownError = card._emptyBodyMessage('hu', cfgNow);
    card._err = '';
    Lib.planJourney = async () => null;
    card._plan.begin();
    card._considerJourney();
    await settleTicks();
    const none = card._emptyBodyMessage('hu', cfgNow);
    Lib.planJourney = keepNow;
    card.remove();
    check('the planner’s "now" view says the search failed, not that nothing leaves',
      outage === i18nT('hu', 'plannerSearchFailed') && ownError === '' && none === i18nT('hu', 'cardNoDepartures'),
      JSON.stringify({ outage, ownError, none }));
  }
  /* A 404 is an unknown stop unless the older version answers the same. */
  {
    const keepApi = { fetch: globalThis.fetch, api: Lib._motisApi };
    const urls = [];
    let v6 = true;
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname;
      urls.push(path);
      const known = path.endsWith('/plan') && (v6 || path.indexOf('/v5/') > 0);
      return known ? new Response('{"itineraries":[]}', { status: 200 }) : new Response('', { status: 404 });
    };
    const ask = async (name) => {
      try { await Lib.transitousFetch(Lib.motisPath(name), {}); return 'ok'; } catch (err) { return String(err.status); }
    };
    const start = Lib._motisApi;
    const unknown = await ask('stoptimes');
    const kept = Lib._motisApi === start;
    const plan = await ask('plan');
    const planUrl = urls[urls.length - 1];
    /* The Transitous ids guessed for a FUTÁR stop are asked once each. */
    urls.length = 0;
    await Lib.transitousStopRef({ id: 'BKK_CSF01131', name: 'Keleti' });
    const guesses = urls.filter((u) => u.endsWith('/stoptimes'));
    v6 = false;
    const gone = await ask('plan');
    const moved = Lib._motisApi;
    globalThis.fetch = keepApi.fetch;
    Lib._motisApi = keepApi.api;
    check('an unknown Transitous stop does not switch the page to the older API; a missing version does',
      unknown === '404' && kept && plan === 'ok' && planUrl === '/api/v6/plan' && gone === 'ok' && moved === 'v5'
      && guesses.length === Lib.bkkTransitousStopIds('BKK_CSF01131').length && guesses.every((u) => u.indexOf('/v6/') > 0),
      JSON.stringify({ guesses, unknown, kept, plan, planUrl, gone, moved, urls }));
  }
  const keepPJ = Lib.planJourneys;
  let planCalls = 0;
  Lib.planJourneys = async () => { planCalls += 1; throw new Error('down'); };
  const fp = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(fp);
  fp._reloadSafe = () => {};
  fp.hass = { states: {}, language: 'hu', services: {} };
  fp.setConfig({ language: 'hu', stopId: 'x', stopName: 'A', stopLat: 47.5, stopLon: 19.0, destKey: 'b', destName: 'B', destLat: 47.4, destLon: 19.1 });
  fp._plan.setWhen({ mode: 'depart', at: Date.now() + 3600e3 });
  fp._considerJourney();
  await settleTicks();
  const failMsg = [...fp.shadowRoot.querySelectorAll('.j-msg')].map((e) => e.textContent).join('|');
  const reloadAfterFail = fp._shouldReloadOnConnect();
  fp._considerJourney();
  await settleTicks();
  check('a failed search says to try again and is asked again on the next reload',
    fp._plan.failed === true && failMsg.includes('Próbáld újra') && reloadAfterFail && planCalls === 2,
    JSON.stringify({ failMsg, reloadAfterFail, planCalls }));
  Lib.planJourneys = keepPJ;
  fp.remove();
  const keepTripShape = Lib.motisTripShape;
  let shapeAsks = 0;
  Lib.motisTripShape = async () => {
    shapeAsks += 1;
    if (shapeAsks === 1) throw new Error('HTTP 503');
    return [[47.5, 19.0], [47.45, 18.8], [47.4, 18.6]];
  };
  const jr = { legs: [{ walk: false, tripId: 'T1', fromLat: 47.5, fromLon: 19.0, toLat: 47.4, toLon: 18.6 }] };
  await Lib.fillJourneyShapes(jr);
  await Lib.fillJourneyShapes(jr);
  Lib.motisTripShape = keepTripShape;
  check('a failed shape fetch is tried again, not kept for the page',
    shapeAsks === 2 && Array.isArray(jr.legs[0].shape) && jr.legs[0].shape.length >= 2, String(shapeAsks));

  /* 5. The lone-train time fallback keeps the #78 guard. */
  const depP = 1793340000;
  const rowP = { tripId: 'BKK_87141', label: 'S', rawType: 'RAIL', vehicle: 'rail', type: 'RAIL', dep: depP, sched: depP, headsign: 'Budapest-Déli' };
  const siofok = { tripId: 'motis:x', motisTripId: 'x', label: 'SZ 8714', rawType: 'RAIL', vehicle: 'rail', trainNumber: '8714', dep: depP + 60, sched: depP + 60, head: 'Siófok', tripTo: 'Siófok', nextNames: ['Szabadbattyán', 'Lepsény', 'Siófok'], shape: [] };
  check('the Siófok train is not taken as the lone train due now',
    Lib.pickMotisVehicle([siofok], rowP, { name: 'Budapest-Kelenföld', key: 'kelenfold' }) === null);

  /* 6. No case ending glued to the clock. */
  const fromText = ['07:05', '07:45', '17:01'].map((c) => i18nT('hu', 'plannerRoutesFrom', 'ma ' + c));
  check('the planner’s departure line has no suffix after the time',
    fromText.every((s, i) => !/-t[oóöő]l/.test(s) && s.includes(['ma 07:05', 'ma 07:45', 'ma 17:01'][i])),
    JSON.stringify(fromText));

  /* 7. A new pick keeps a place next to 24 stops used more often. */
  const histNow = Date.now();
  const hist = Array.from({ length: 24 }, (_, i) => ({ id: 'S' + i, name: 'Stop ' + i, n: 2, t: histNow - 5 * 86400000 }));
  hist.push({ id: 'NEW', name: 'New stop', n: 1, t: histNow });
  const ranked = Lib._rankStopHistory(hist, histNow);
  check('a new stop pick stays in a full history', ranked.length === 24 && ranked.some((e) => e.id === 'NEW'),
    JSON.stringify(ranked.length));

  /* 8. The editor restores routeIds for a town-prefixed bus station key. */
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  ed.hass = { states: {}, language: 'hu' };
  ed._probeKey = () => {};
  const keepReach = Lib.reachableDests;
  Lib.reachableDests = async () => ({
    dests: [{ key: 'aut all', name: 'Győr, autóbusz-állomás' }],
    destRoutes: { 'aut all': ['volan_5'] },
  });
  const edEmits = [];
  ed.addEventListener('config-changed', (ev) => edEmits.push(ev.detail.config));
  ed.setConfig({ volan: true, stopId: 'volan_1', stopName: 'Pápa', destKey: 'győr, autóbusz-állomás', destName: 'Győr, autóbusz-állomás', name: 'P' });
  await settleTicks();
  Lib.reachableDests = keepReach;
  const restored = edEmits.find((c) => Array.isArray(c.routeIds) && c.routeIds.length);
  check('the editor fills routeIds for a town-prefixed bus station destination',
    !!restored && restored.routeIds[0] === 'volan_5', JSON.stringify(edEmits.map((c) => c.routeIds)));
  ed.remove();

  /* 9. An entry without an id does not blank one that has it. */
  const keepsStop = Lib.destHitsForQuery([{ name: 'Wien Hbf', id: 'STOP_99', lat: 48.18, lon: 16.37 }, { name: 'Wien Hbf' }], 'wien', []);
  const keepsAt = Lib.destHitsForQuery([{ name: 'Wien Hbf', id: 'at-xyz:1', lat: 48.18, lon: 16.37 }, { name: 'Wien Hbf' }], 'wien', []);
  check('a destination without an id keeps the other entry’s id',
    keepsStop.length === 1 && keepsStop[0].id === 'STOP_99' && keepsAt.length === 1 && keepsAt[0].id === 'at-xyz:1',
    JSON.stringify([keepsStop, keepsAt]));

  /* 10. On a closed loop the estimate runs on over the seam, as the slice does. */
  const loop = [];
  for (let i = 0; i <= 40; i++) { const a = 2 * Math.PI * i / 40; loop.push([47.5 + 0.009 * Math.sin(a), 19.0 + 0.0133 * Math.cos(a)]); }
  const onLoop = (deg) => { const a = deg * Math.PI / 180; return [47.5 + 0.009 * Math.sin(a), 19.0 + 0.0133 * Math.cos(a)]; };
  const loopEst = Lib.estimateShapePosition(loop, [{ pt: onLoop(300), arr: 1000, dep: 1000 }, { pt: onLoop(60), arr: 1600, dep: 1600 }], 1300);
  const ratio = loopEst ? Math.hypot((loopEst.pt[0] - 47.5) / 0.009, (loopEst.pt[1] - 19.0) / 0.0133) : 0;
  check('a loop line’s estimate stays on the loop across its seam', ratio > 0.97 && ratio < 1.03, ratio.toFixed(3));

  /* 11. The card-key path's 429 carries the rate-limit code: the board keeps its last copy. */
  const keepGlobalFetch = globalThis.fetch;
  let futarStatus = 200;
  globalThis.fetch = async () => ({
    status: futarStatus, ok: futarStatus === 200,
    json: async () => ({ status: 'OK', data: { entry: { stopTimes: [] }, references: {} } }),
  });
  let rateErr = null;
  futarStatus = 429;
  try { await Lib.fetch('k', 'arrivals.json', {}, true); } catch (err) { rateErr = err; }
  futarStatus = 200;
  const boardKey = 'k|BKK_F00429|60';
  const first = await Lib.departureBoard('k', 'BKK_F00429', 60);
  const entry = Lib._boards.get('key:' + boardKey);
  if (entry) entry.ts -= 120 * 1000;
  futarStatus = 429;
  let fallback = null;
  try { fallback = await Lib.departureBoard('k', 'BKK_F00429', 60); } catch { fallback = null; }
  globalThis.fetch = keepGlobalFetch;
  check('a card-key 429 is futar_rate_limited and the board falls back on its last copy',
    !!rateErr && rateErr.code === 'futar_rate_limited' && !!first && fallback === first,
    JSON.stringify({ code: rateErr && rateErr.code, fallback: !!fallback }));

  /* 13. A journey map open dropped as stale leaves no button to focus later. */
  const sp = document.createElement('hungarian-transit-stop-card-plan');
  document.body.appendChild(sp);
  sp._reloadSafe = () => {};
  sp.setConfig({ language: 'hu', stopId: 'BKK_A', stopName: 'Alpha', destName: 'Beta', routeIds: [] });
  sp._plan.adopt({ legs: [], durationMin: 10, transfers: 0, walkMin: 1, waitMin: 0 });
  const btn = { el: { focus() {} }, ref: null };
  sp._focusTarget = () => btn;
  const keepFill = Lib.fillJourneyShapes;
  const shapesP = deferred();
  Lib.fillJourneyShapes = () => shapesP.p;
  const opening = sp._openJourneyMap();
  /* A new stop pair while the open still waits. */
  sp._plan.reset();
  shapesP.resolve();
  await opening;
  Lib.fillJourneyShapes = keepFill;
  check('a stale journey map open drops its return focus', sp._mapReturnFocus === null && sp._openingMap === '',
    JSON.stringify({ focus: sp._mapReturnFocus === btn }));
  sp.remove();
}

/* Review 7: card and planner fixes. */
{
  const IX = indexes();
  /* 1. A Volán destination picked in the planner's editor keeps its rows on
     the "Most" board: the editor saves the gtfs: form the "all" filter
     needs, as the planner's own pick does. */
  const ped = document.createElement('hungarian-transit-stop-card-plan-editor');
  ped._probeKey = () => {};
  document.body.appendChild(ped);
  ped.hass = { states: {}, language: 'hu' };
  ped.setConfig({ language: 'hu', stopId: 'volan_1', stopName: 'Budapest, Népliget' });
  let saved = null;
  ped.addEventListener('config-changed', (ev) => { saved = ev.detail.config.routeIds; });
  ped._destRoutes = { 'gyor aut all': ['1053', '1054'] };
  ped._pickStop({ name: 'Győr, autóbusz-állomás', key: 'gyor aut all', id: 'volan_2' }, 'dest');
  ped.remove();
  const plan = document.createElement('hungarian-transit-stop-card-plan');
  plan._destRoutes = { 'gyor aut all': ['1053', '1054', 'BKK_9'] };
  const planIds = plan._idsForDest('gyor aut all');
  const keepVolan = Lib.volanDepartures;
  const at = Math.floor(Date.now() / 1000);
  Lib.volanDepartures = async () => [{ label: '1053', dep: at + 600, sched: 1 }, { label: '1054', dep: at + 900, sched: 2 }];
  IX.city = async () => { throw new Error('none'); };
  let rows = [];
  try {
    rows = await Lib.departures(IX, '', 'volan_2x', saved || [], { key: 'gyor aut all' }, { mode: 'all', deferGps: true, originName: 'x' });
  } finally {
    Lib.volanDepartures = keepVolan;
  }
  check('a Volán destination from the planner editor keeps its rows on the live board',
    JSON.stringify(saved) === '["1053","gtfs:1053","1054","gtfs:1054"]' && rows.length === 2
      && JSON.stringify(planIds) === '["1053","gtfs:1053","1054","gtfs:1054","BKK_9"]',
    JSON.stringify({ saved, rows: rows.length, planIds }));

  /* 3. One failed coach_positions call keeps the positions carried over
     from the last poll; an answer without the bus still clears them. */
  const keepHas = Lib.hasCompanionService;
  const keepSvc = Lib.hassService;
  Lib.hasCompanionService = () => true;
  Lib._coachPosCache = null;
  Lib.hassService = async () => { throw new Error('timeout'); };
  const carried = () => [{ tripId: 'gtfs:1053|x', label: '1053', vehicle: 'coach', dep: at + 300, lat: 47.5, lon: 19.0, gpsCarried: true, gpsAt: Math.floor(Date.now() / 1000) - 30 }];
  let afterFail = null;
  let afterEmpty = null;
  try {
    afterFail = (await Lib.attachCoachGps({ states: {} }, carried()))[0];
    Lib._coachPosCache = null;
    Lib.hassService = async () => ({ response: { vehicles: [] } });
    afterEmpty = (await Lib.attachCoachGps({ states: {} }, carried()))[0];
  } finally {
    Lib.hasCompanionService = keepHas;
    Lib.hassService = keepSvc;
    Lib._coachPosCache = null;
  }
  check('a failed coach_positions call keeps the carried bus positions; an empty answer clears them',
    afterFail.lat === 47.5 && afterFail.lon === 19.0 && afterFail.gpsCarried === true
      && afterEmpty.lat === null && afterEmpty.lon === null,
    JSON.stringify({ afterFail, afterEmpty }));

  /* 4. Most (or a reset) right after a day or time pick is not undone by
     the pick's debounce. */
  const pt = document.createElement('hungarian-transit-stop-card-plan');
  pt._reloadSafe = () => {};
  document.body.appendChild(pt);
  pt.hass = { states: {}, language: 'hu' };
  pt.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'Astoria', destKey: 'deak ter', destName: 'Deák tér' });
  pt._reloadSafe = () => {};
  const pickThen = async (after) => {
    pt._setWhen('depart');
    const time = pt.shadowRoot.querySelector('#ptime');
    time.selectedIndex = Math.min(time.options.length - 1, time.selectedIndex + 3);
    time.dispatchEvent(new Event('change'));
    after();
    await new Promise((r) => setTimeout(r, 450));
    return pt._plan.when.mode;
  };
  const afterNow = await pickThen(() => pt._setWhen('now'));
  const afterReset = await pickThen(() => pt._resetPlan());
  pt.remove();
  check('Most or a reset within the day/time debounce stays on the live board',
    afterNow === 'now' && afterReset === 'now', JSON.stringify({ afterNow, afterReset }));

  /* 5. A destination list that failed for a bad key loads once the key is
     fixed (HA hands the new config back through setConfig). */
  const keepProbe = Lib.probeApiKey;
  const keepDash = Lib.apiKeyFromDashboard;
  const keepReach = Lib.reachableDests;
  let destCalls = 0;
  Lib.probeApiKey = async () => ({ ok: true });
  Lib.apiKeyFromDashboard = async () => '';
  Lib.reachableDests = async (_ix, key) => {
    destCalls += 1;
    if (key === 'BADKEY') { const e = new Error('errApiKeyBad'); e.code = 'errApiKeyBad'; throw e; }
    return { dests: [{ key: 'deak ter', name: 'Deák tér' }], destRoutes: { 'deak ter': ['BKK_M1'] } };
  };
  const fe = document.createElement('hungarian-transport-card-editor');
  let afterBad = null;
  let afterGood = null;
  try {
    document.body.appendChild(fe);
    fe.addEventListener('config-changed', (ev) => { fe.setConfig(ev.detail.config); });
    fe.hass = { states: {}, language: 'hu' };
    fe.setConfig({ language: 'hu', apiKey: 'BADKEY', stopId: 'BKK_F00001', stopName: 'Astoria' });
    await settleTicks(10);
    fe.setConfig(Object.assign({}, fe._config, { name: 'typing' }));
    await settleTicks(10);
    afterBad = { calls: destCalls, dests: fe._dests.length };
    const inp = fe.querySelector('#apiKey');
    inp.value = 'GOODKEY';
    inp.dispatchEvent(new Event('input'));
    inp.dispatchEvent(new Event('change'));
    await settleTicks(10);
    afterGood = { calls: destCalls, dests: fe._dests.length };
  } finally {
    fe.remove();
    Object.assign(Lib, { probeApiKey: keepProbe, apiKeyFromDashboard: keepDash, reachableDests: keepReach });
  }
  check('a destination list that failed for a bad key loads after the key is fixed, not on every keystroke before',
    afterBad.calls === 1 && afterBad.dests === 0 && afterGood.calls === 2 && afterGood.dests === 1,
    JSON.stringify({ afterBad, afterGood }));

  /* 6. A look-ahead off the hour grid reads as hours and minutes. */
  const hz = [100, 200, 90, 180, 45].map((n) => [i18nT('hu', 'plannerHorizon', n), i18nT('en', 'plannerHorizon', n)]);
  check('a look-ahead reads as hours and minutes, never a fraction',
    JSON.stringify(hz) === JSON.stringify([['1 óra 40 perc', '1 h 40 min'], ['3 óra 20 perc', '3 h 20 min'],
      ['1 óra 30 perc', '1 h 30 min'], ['3 óra', '3 h'], ['45 perc', '45 min']]),
    JSON.stringify(hz));

  /* 8. A pair from older YAML (no destStopId) cannot be swapped: both swap
     buttons say so instead of doing nothing. */
  const ps = document.createElement('hungarian-transit-stop-card-plan');
  ps._reloadSafe = () => {};
  ps._loadDests = async () => {};
  document.body.appendChild(ps);
  ps.hass = { states: {}, language: 'hu' };
  ps.setConfig({ language: 'hu', stopId: 'BKK_F01111', stopName: 'Kelenföld vasútállomás', destKey: 'deli palyaudvar', destName: 'Déli pályaudvar' });
  const swapState = () => {
    const head = ps.shadowRoot.querySelector('.head [data-act="swap"]');
    const inner = ps.shadowRoot.querySelector('#pswap');
    return [head, inner].map((b) => (b ? `${b.disabled}/${b.getAttribute('aria-disabled')}` : 'none'));
  };
  const oldYaml = swapState();
  ps.setConfig({ language: 'hu', stopId: 'BKK_F01111', stopName: 'Kelenföld vasútállomás', destKey: 'deli palyaudvar', destName: 'Déli pályaudvar', destStopId: 'BKK_F02222' });
  const withId = swapState();
  ps.remove();
  check('the swap buttons are disabled for a pair without destStopId and enabled with one',
    JSON.stringify(oldYaml) === '["true/true","true/true"]' && JSON.stringify(withId) === '["false/false","false/false"]',
    JSON.stringify({ oldYaml, withId }));

  /* 10. A single numeric routeIds in YAML is a filter, not none. */
  const { normalizeCardConfig: ncc } = await import('./src/config.js');
  check('a numeric routeIds becomes a one-item list',
    JSON.stringify(ncc({ routeIds: 109 }).routeIds) === '["109"]' && JSON.stringify(ncc({ routeIds: NaN }).routeIds) === '[]',
    JSON.stringify(ncc({ routeIds: 109 }).routeIds));
}

/* Card/planner review, eleventh pass: one regression check per finding. */
{
  const IX = indexes();
  /* 1. A loop city line passes a same-named stop twice (both sides of a
     lasso): the bus coming in 5 minutes on the second visit is a ride,
     though its first visit left 5 minutes ago. */
  const nowMin = Lib.volanDay(0).mins;
  const mk = (i, name, lat, lon) => ({ i, name, fold: Lib.fold(name), key: Lib.norm(name), op: 0, lat, lon, id: 'x:' + i });
  const loopStops = [mk(0, 'Belvaros', 47.10, 17.90), mk(1, 'Korhaz', 47.11, 17.91), mk(2, 'Lakotelep', 47.12, 17.92),
    mk(3, 'Korhaz', 47.1101, 17.9101), mk(4, 'Belvaros', 47.1001, 17.9001)];
  const loopIdx = { stops: loopStops, ops: [{ id: 'x', i: 0, name: 'X' }], byNum: new Map(), byKey: new Map(),
    c: [['1111111', '20000101', '20991231']], a: [], r: [],
    t: [[0, '7', [0, 1, 2, 3, 4], [nowMin - 15, nowMin - 5, nowMin, nowMin + 5, nowMin + 12], 3]] };
  const loopRows = Lib.gtfsDepartures(loopIdx, 'x:3', { key: Lib.norm('Belvaros'), name: 'Belvaros' }, 'Korhaz', 0, '', '', 'bus', 'BUS', 60);
  const loopDep = loopRows[0] ? Math.round((loopRows[0].dep - Lib.volanDay(0).base) / 60) : null;
  check('a loop line lists the bus at the second visit of a same-named stop',
    loopRows.length === 1 && loopDep === nowMin + 5 && loopRows[0].travel === 7,
    JSON.stringify({ rows: loopRows.length, loopDep, nowMin, travel: loopRows[0] && loopRows[0].travel }));
  /* The same for a planned city ride: stop 1 is visited at -5 and +5, and
     stop 0 (the start) is before both. */
  const rideIdx = { stops: loopStops.slice(0, 4), c: [['1111111', '20000101', '20991231']], a: [], r: [],
    t: [[0, 'L', [0, 1, 2, 1, 3], [nowMin - 15, nowMin - 5, nowMin, nowMin + 5, nowMin + 12], 3],
      [0, 'B', [0, 1, 2, 1, 0], [nowMin - 15, nowMin - 5, nowMin, nowMin + 5, nowMin + 12], 3]] };
  const nowSec = Math.floor(Date.now() / 1000);
  const base = Lib.volanDay(0).base;
  const later = Lib.nextCityRide(rideIdx, 1, 3, 'L', nowSec);
  const back = Lib.nextCityRide(rideIdx, 1, 0, 'B', nowSec);
  check('a planned city ride boards a loop line at its later visit, and reaches a stop before the first one',
    !!later && later.o === 3 && later.d === 4 && later.dep === base + (nowMin + 5) * 60
      && !!back && back.o === 3 && back.d === 4 && back.arr === base + (nowMin + 12) * 60,
    JSON.stringify({ later: later && [later.o, later.d], back: back && [back.o, back.d] }));

  /* A trip row's element 7: at Korhaz (1) the bus arrives 6 minutes before
     it leaves, at Lakotelep (2) it only sets down, at Korhaz (3) it only
     takes on. */
  const calls = [0, 'N', [0, 1, 2, 3, 4], [nowMin + 5, nowMin + 20, nowMin + 25, nowMin + 30, nowMin + 40], 3, -1, 'T', [[1, 6], [2], [3]]];
  const callIdx = { ...loopIdx, stops: loopStops.map((s) => ({ ...s })), t: [calls] };
  callIdx.stops[3].name = 'Rendelo';
  callIdx.stops[3].fold = 'rendelo';
  callIdx.stops[3].key = Lib.norm('Rendelo');
  const toStop = (i) => ({ id: 'x:' + i, key: callIdx.stops[i].key, name: callIdx.stops[i].name });
  const board = (from, dest) => Lib.gtfsDepartures(callIdx, 'x:' + from, dest, callIdx.stops[from].name, 0, '', '', 'bus', 'BUS', 60);
  const wait = board(0, toStop(1));
  const onward = board(1, toStop(4));
  check('a ride ends when the bus reaches a stop it waits at, and leaves it after the wait',
    wait.length === 1 && wait[0].travel === 9 && onward.length === 1 && onward[0].sched === base + (nowMin + 20) * 60
      && onward[0].travel === 20,
    JSON.stringify({ wait: wait.map((r) => r.travel), onward: onward.map((r) => [(r.sched - base) / 60 - nowMin, r.travel]) }));
  check('no departure is listed from a stop the bus only sets down at, nor from its last one',
    board(2, null).length === 0 && board(2, toStop(4)).length === 0 && board(3, null).length === 1
      && Lib.gtfsDepartures({ ...callIdx, t: [[0, 'N', [0, 1], [nowMin + 5, nowMin + 20], 3]] }, 'x:1', null, 'Korhaz', 0, '', '', 'bus', 'BUS', 60).length === 0,
    JSON.stringify([board(2, null).length, board(2, toStop(4)).length, board(3, null).length]));
  const reachable = Lib.gtfsReachableDests(callIdx, { id: 'x:0', name: 'Belvaros' }, 0).dests.map((d) => d.name).sort();
  check('a stop the bus only takes on at is no destination',
    board(0, toStop(3)).length === 0 && JSON.stringify(reachable) === '["Belvaros","Korhaz","Lakotelep"]'
      && Lib.gtfsReachableDests(callIdx, { id: 'x:2', name: 'Lakotelep' }, 0).dests.length === 0,
    JSON.stringify(reachable));
  const rideTo = (o, d) => Lib.nextCityRide(callIdx, o, d, 'N', nowSec);
  const between = (o, d) => Lib.cityRidesBetween(callIdx, o, d, 'N', nowSec, nowSec + 3600).length;
  check('a planned city ride keeps to the calls that take on and set down, and to the arrival before a wait',
    !!rideTo(0, 1) && rideTo(0, 1).arr === base + (nowMin + 14) * 60 && rideTo(2, 4) === null && rideTo(0, 3) === null
      && between(0, 1) === 1 && between(2, 4) === 0 && between(0, 3) === 0,
    JSON.stringify([rideTo(0, 1) && (rideTo(0, 1).arr - base) / 60 - nowMin, rideTo(2, 4), rideTo(0, 3)]));
  const edges = Lib._cityHubGraph(callIdx, 0, Lib.volanDay(0).ymd).rideAt;
  const edge = (o, d) => (edges.get(o) || []).find((e) => e.to === d);
  check('the city ride graph has no edge from a set-down-only call or to a take-on-only one',
    !!edge(0, 1) && edge(0, 1).ride === 9 && !edge(2, 4) && !edge(0, 3) && !!edge(3, 4),
    JSON.stringify([...edges.values()].flat().map((e) => [e.from, e.to, e.ride])));
  const reaches = (o, ds) => Object.fromEntries([...Lib._cityArrivals(callIdx, {}, o, nowSec, ds.map((to) => ({ to, routes: ['N'] })))]
    .map(([d, at]) => [d, (at - base) / 60 - nowMin]));
  check('the city ride search boards and gets off only where the bus takes on and sets down, at the arrival before a wait',
    JSON.stringify([reaches(0, [1, 3]), reaches(2, [4]), reaches(3, [4])]) === '[{"1":14},{},{"4":40}]',
    JSON.stringify([reaches(0, [1, 3]), reaches(2, [4]), reaches(3, [4])]));
  check('a vehicle waiting at a stop stands there in the timetable position',
    JSON.stringify(Lib.gtfsTimedStops(Lib.gtfsTripGeo(callIdx, calls, 0, 1, 1000)).slice(0, 2).map((s) => s.dep - s.arr)) === '[0,360]');
  check('a realtime request names the trip by its first departure',
    Lib.rtGtfsDescriptor('x', callIdx, [0, 'N', [0, 1], [364, 390], 3, -1, 'T', [[0, 4]]], 0, 1, '20261102').start === 360);

  /* 2. A geocoder outage for a stop without coordinates is "try again"
     (rejects), not "no route for this time". */
  const keep2 = { transitousGeocode: Lib.transitousGeocode, withGtfsCoords: Lib.withGtfsCoords };
  Lib.transitousGeocode = async () => { throw new Error('geocode timeout'); };
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  let planned;
  let raw;
  let ref;
  try {
    planned = await Lib.planJourneys(IX, '', { id: 'x', name: 'Valahol megálló' }, { id: 'y', name: 'Máshol' }, null, { time: Date.now() + 3600e3 })
      .then((list) => 'resolved ' + JSON.stringify(list), (e) => 'rejected ' + e.message);
    raw = await Lib.transitousJourneysResult({ name: 'A' }, { name: 'B' }, {});
    ref = await Lib.transitousStopRef({ name: 'Valahol megálló' }, 'bus').then(() => 'resolved', () => 'rejected');
  } finally {
    Object.assign(Lib, keep2);
  }
  check('a geocode outage fails the plan (try again), not an empty answer',
    planned === 'rejected route search unavailable' && raw.failed === true && raw.answered === false && ref === 'rejected',
    JSON.stringify({ planned, raw, ref }));

  /* 3. A carried coach position whose fix is old is not shown as live
     while the lookup keeps failing; a fresh one still bridges it. */
  const now3 = Math.floor(Date.now() / 1000);
  const coachRow = (gpsAt) => ({ tripId: 'gtfs:123', label: '7xx', head: 'Szeged', vehicle: 'coach', dep: now3 + 300,
    lat: 47.1, lon: 19.5, gpsCarried: true, gpsAt });
  const stale = Lib.applyCoachGps([coachRow(now3 - 300)], null, now3)[0];
  const unstamped = Lib.applyCoachGps([coachRow(undefined)], null, now3)[0];
  const fresh = Lib.applyCoachGps([coachRow(now3 - 30)], null, now3)[0];
  const fixed = Lib.applyCoachGps([{ tripId: 'gtfs:123', label: '7xx', head: 'Szeged', vehicle: 'coach', dep: now3 + 300 }],
    [{ route: '7xx', head: 'Szeged', lat: 47.2, lon: 19.6 }], now3)[0];
  check('a coach position older than two minutes is dropped when the lookup fails, a fresh one stays, a fix is stamped',
    !Lib.asRow(stale, 'Szeged', 'hu').hasGps && !Lib.asRow(unstamped, 'Szeged', 'hu').hasGps
      && Lib.asRow(fresh, 'Szeged', 'hu').hasGps && fixed.lat === 47.2 && fixed.gpsAt === now3,
    JSON.stringify({ stale: [stale.lat, stale.gpsCarried], fresh: [fresh.lat], fixed: [fixed.lat, fixed.gpsAt] }));

  /* 4. A truncated polyline loses its cut pair instead of adding a point
     shifted along one axis. */
  const fullLine = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
  const fullPts = Lib.decodePolyline(fullLine);
  const cuts = [fullLine.length - 1, fullLine.length - 3, fullLine.length - 6].map((n) => Lib.decodePolyline(fullLine.slice(0, n)));
  check('a truncated polyline drops its incomplete last pair',
    fullPts.length === 3 && cuts.every((pts) => pts.length === 2
      && pts.every((pt, i) => pt[0] === fullPts[i][0] && pt[1] === fullPts[i][1])),
    JSON.stringify(cuts));

  /* 5. A timed plan (Depart/Arrive) from a city stop to its station falls
     back to the city feed when Transitous and FUTÁR have nothing, as
     "Most" does. */
  const keep5 = { transitousJourneysResult: Lib.transitousJourneysResult, withGtfsCoords: Lib.withGtfsCoords };
  const realNow5 = Date.now;
  const cityStops = ['Búza tér', 'Tiszai pályaudvar'].map((n, i) => ({
    i, id: 'miskolc:' + i, name: n, num: '', op: 0, key: Lib.norm(n), fold: Lib.fold(n), lat: 48.1 + i * 0.01, lon: 20.78,
  }));
  const cityTrips = [];
  for (let m = 0; m < 24 * 60; m += 10) cityTrips.push([0, 'Y', [0, 1], [m, m + 10], 3]);
  const city5 = {
    stops: cityStops, t: cityTrips, c: [['1111111', '20200101', '20991231']], a: [], r: [],
    ops: [{ i: 0, id: 'miskolc', name: 'Miskolc — helyi' }],
    byId: new Map(cityStops.map((st) => [st.id, st])), byNum: new Map(), byKey: new Map(),
  };
  const at5 = (h, min) => Date.UTC(2026, 9, 20, h - 2, min);
  let motisFailed = false;
  IX.city = async () => city5;
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  Lib.transitousJourneysResult = async () => ({ list: [], failed: motisFailed, answered: !motisFailed });
  Date.now = () => at5(8, 17);
  const ride5 = (list) => {
    const j = Array.isArray(list) ? list[0] : null;
    const leg = j && j.legs.find((l) => !l.walk);
    return leg ? [leg.label, leg.startMs, leg.endMs] : null;
  };
  let depart5;
  let arrive5;
  let downDepart5;
  try {
    const o5 = { id: 'miskolc:0', name: 'Búza tér' };
    const d5 = { id: '', name: 'Tiszai pályaudvar' };
    depart5 = ride5(await Lib.planJourneys(IX, '', o5, d5, null, { time: at5(14, 3) }));
    arrive5 = ride5(await Lib.planJourneys(IX, '', o5, d5, null, { time: at5(14, 0), arriveBy: true }));
    motisFailed = true;
    downDepart5 = await Lib.planJourneys(IX, '', o5, d5, null, { time: at5(14, 3) }).then(ride5, () => 'rejected');
  } finally {
    Date.now = realNow5;
    Object.assign(Lib, keep5);
  }
  check('a timed plan from a city stop to its station rides the city feed when Transitous and FUTÁR have nothing',
    !!depart5 && depart5[0] === 'Y' && depart5[1] === at5(14, 10) && depart5[2] === at5(14, 20)
      && !!arrive5 && arrive5[0] === 'Y' && arrive5[2] <= at5(14, 0) && arrive5[1] >= at5(11, 0)
      && Array.isArray(downDepart5) && downDepart5[1] === at5(14, 10),
    JSON.stringify({ depart5, arrive5, downDepart5 }));

  /* A line that runs on tomorrow's service day only (weekday buses, asked
     on Sunday) is the next ride: the city paths look a day ahead, as the
     ride's own time does. An extra line of today's stays the earlier one. */
  const weekday = Object.assign({}, city5, {
    t: [[0, 'M', [0, 1], [320, 330], 3], [0, 'M', [0, 1], [900, 910], 3], [1, 'S', [0, 1], [840, 855], 3]],
    c: [['1111100', '20200101', '20991231'], ['0000001', '20200101', '20991231']],
  });
  const sunday = {};
  IX.city = async () => weekday;
  try {
    for (const [name, at] of [['morning', Date.UTC(2026, 9, 18, 8)], ['afternoon', Date.UTC(2026, 9, 18, 13)], ['night', Date.UTC(2026, 9, 18, 20, 50)]]) {
      Date.now = () => at;
      const j = await Lib.cityRailJourney(IX, '', null, { id: 'miskolc:0', name: 'Búza tér' }, { id: '', name: 'Tiszai pályaudvar' });
      const leg = j && j.legs[0];
      sunday[name] = leg ? `${leg.label} ${new Date(leg.startMs).toISOString().slice(5, 16)}` : 'none';
    }
  } finally {
    Date.now = realNow5;
    IX.city = async () => city5;
  }
  check('a city ride that runs only tomorrow is found today',
    JSON.stringify(sunday) === JSON.stringify({ morning: 'S 10-18T12:00', afternoon: 'M 10-19T03:20', night: 'M 10-19T03:20' }),
    JSON.stringify(sunday));

  /* A city stop to a station elsewhere: Transitous has nothing and the
     trains could not be asked for. That is "try again", not "no route",
     now and for a chosen time; ELVIRA's empty answer is no route. */
  const keepRail = { transitousJourneysResult: Lib.transitousJourneysResult, transitousJourney: Lib.transitousJourney,
    withGtfsCoords: Lib.withGtfsCoords, railStationAtHub: Lib.railStationAtHub, searchStops: Lib.searchStops };
  const warnRail = console.warn;
  const railSaid = {};
  let railAsked = 0;
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  Lib.transitousJourneysResult = async () => ({ list: [], failed: false, answered: true });
  Lib.transitousJourney = async (_o, _d, _opts, asked) => { asked.answered = true; return null; };
  Lib.railStationAtHub = async () => ({ id: 'BKK_005510009', name: 'Miskolc-Tiszai' });
  console.warn = () => {};
  Date.now = () => at5(8, 17);
  try {
    const answers = {
      rejected: async () => { throw new Error('socket'); },
      down: async () => ({ response: { departures: [], error: 'elvira_unavailable' } }),
      none: async () => ({ response: { departures: [] } }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      const hass = { states: {}, services: { hungarian_transport: { elvira_between: {} } },
        callService: async () => { railAsked += 1; return answer(); } };
      const o = { id: 'miskolc:0', name: 'Búza tér' };
      const d = { id: 'BKK_005501024', name: 'Budapest-Keleti' };
      const said = (plan) => plan.then((j) => (j && j.length !== 0 ? 'found' : 'no route'), (err) => err.message);
      railSaid[name] = [
        await said(Lib.planJourney(IX, '', o, d, hass, {})),
        await said(Lib.planJourneys(IX, '', o, d, hass, { time: at5(9, 0) })),
        await said(Lib.planJourneys(IX, '', o, d, hass, { time: at5(12, 0), arriveBy: true })),
      ];
    }
    /* Nor is a failed search for the station itself "no station": the one
       at the city's hub, and the one by a stop of another town's. */
    Lib.railStationAtHub = keepRail.railStationAtHub;
    const far = { ...cityStops[1], i: 2, id: 'szeged:2', name: 'Vasútállomás', op: 1, key: Lib.norm('Vasútállomás'), fold: Lib.fold('Vasútállomás'), lat: 46.24, lon: 20.14 };
    const stops = [...cityStops, far];
    IX.city = async () => ({ ...city5, stops, byId: new Map(stops.map((st) => [st.id, st])),
      ops: [...city5.ops, { i: 1, id: 'szeged', name: 'Szeged — helyi' }] });
    const hassRail = { states: {}, services: { hungarian_transport: { elvira_between: {} } }, callService: answers.none };
    for (const [name, search] of [['stationDown', async () => { throw new Error('FUTÁR timeout'); }], ['noStation', async () => []]]) {
      Lib.searchStops = search;
      railSaid[name] = [];
      for (const d of [{ id: 'BKK_005501024', name: 'Budapest-Keleti' }, { id: far.id, name: far.name }]) {
        for (const plan of [(...of) => Lib.planJourney(...of, {}), (...of) => Lib.planJourneys(...of, { time: at5(9, 0) })]) {
          railSaid[name].push(await plan(IX, '', { id: 'miskolc:0', name: 'Búza tér' }, d, hassRail)
            .then((j) => (j && j.length !== 0 ? 'found' : 'no route'), (err) => err.message));
        }
      }
    }
  } finally {
    Date.now = realNow5;
    IX.city = async () => city5;
    console.warn = warnRail;
    Object.assign(Lib, keepRail);
  }
  const outageRail = Array(3).fill('route search unavailable');
  check('a city stop’s train that could not be looked up is a failed search, not "no route"',
    railAsked >= 9 && JSON.stringify([railSaid.rejected, railSaid.down, railSaid.none]) === JSON.stringify([outageRail, outageRail, Array(3).fill('no route')]),
    JSON.stringify({ railAsked, railSaid }));
  check('a failed search for the station of a city stop is a failed search too, a place without one is not',
    JSON.stringify([railSaid.stationDown, railSaid.noStation]) === JSON.stringify([Array(4).fill('route search unavailable'), Array(4).fill('no route')]),
    JSON.stringify(railSaid));

  /* An arrive-by search goes back in time until it has enough itineraries
     (Transitous): the ones that have left are not listed for a moment still
     ahead, and nothing else means no route. A past moment lists them. */
  const keepBy = { transitousJourneysResult: Lib.transitousJourneysResult, withGtfsCoords: Lib.withGtfsCoords,
    timedCityRailJourney: Lib.timedCityRailJourney, futarPlanTrip: Lib.futarPlanTrip, journeysFromPlan: Lib.journeysFromPlan };
  let leaving = [[7, 30, 9, 40], [8, 16, 9, 50], [8, 17, 9, 55], [6, 0, 8, 0], [8, 40, 10, 0]];
  const by = {};
  Lib.withGtfsCoords = async (_ix, stops) => stops;
  Lib.timedCityRailJourney = async () => null;
  Lib.transitousJourneysResult = async () => ({ failed: false, answered: true, list: leaving.map(([h, m, h2, m2]) => ({
    startMs: at5(h, m), endMs: at5(h2, m2), transfers: 0, legs: [{ walk: false, label: 'X' }] })) });
  Date.now = () => at5(8, 17) + 20000;
  try {
    const starts = async (o) => (await Lib.planJourneys(IX, '', {}, {}, null, o)).map((j) => Lib.hm(j.startMs / 1000));
    by.ahead = await starts({ time: at5(10, 0), arriveBy: true });
    by.past = await starts({ time: at5(8, 0), arriveBy: true });
    by.depart = await starts({ time: at5(6, 0) });
    leaving = leaving.slice(0, 2);
    by.none = await starts({ time: at5(10, 0), arriveBy: true });
    /* The next sources are asked for one to catch: the city ride and the
       train, before it FUTÁR (whose own that has left is none either). */
    const ride = (h, m, h2, m2) => ({ startMs: at5(h, m), endMs: at5(h2, m2), transfers: 0, legs: [{ walk: false, label: 'X' }] });
    Lib.timedCityRailJourney = async () => ride(8, 45, 9, 58);
    by.next = await starts({ time: at5(10, 0), arriveBy: true });
    Lib.futarPlanTrip = async () => ({});
    Lib.journeysFromPlan = () => [ride(8, 10, 9, 30)];
    by.futarLeft = await starts({ time: at5(10, 0), arriveBy: true });
    Lib.journeysFromPlan = () => [ride(8, 10, 9, 30), ride(8, 25, 9, 45)];
    by.futar = await starts({ time: at5(10, 0), arriveBy: true });
  } finally {
    Date.now = realNow5;
    Object.assign(Lib, keepBy);
  }
  check('arrive by a moment still ahead lists no itinerary that has left, and asks the next source for one to catch',
    JSON.stringify(by) === JSON.stringify({ ahead: ['08:40', '08:17'],
      past: ['08:40', '08:17', '08:16', '07:30', '06:00'], depart: ['06:00', '07:30', '08:16', '08:17', '08:40'], none: [],
      next: ['08:45'], futarLeft: ['08:45'], futar: ['08:25'] }),
    JSON.stringify(by));

  /* 6. More cards raise the FUTÁR gate's limit: the waiters it now has
     room for start at once. */
  const keep6 = { active: Lib._gateActive, cards: Lib._gateCards, bg: Lib._gateWaiters, fg: Lib._gateFgWaiters };
  Lib._gateWaiters = [];
  Lib._gateFgWaiters = [];
  Lib._gateActive = 0;
  Lib._gateCards = 1;
  for (let i = 0; i < 4; i++) await Lib._gate(true);
  let fgWoke = false;
  let bgWoke = false;
  const fgWait = Lib._gate(true).then(() => { fgWoke = true; });
  const bgWait = Lib._gate(false).then(() => { bgWoke = true; });
  await settleTicks(2);
  const queued = !fgWoke && !bgWoke;
  Lib._gateCards = 12;
  await settleTicks(2);
  const gateState = { queued, fgWoke, bgWoke, active: Lib._gateActive, limit: Lib._gateLimit() };
  Lib._gateWaiters.concat(Lib._gateFgWaiters).forEach((resolve) => resolve());
  await Promise.all([fgWait, bgWait]);
  Lib._gateWaiters = keep6.bg;
  Lib._gateFgWaiters = keep6.fg;
  Lib._gateActive = keep6.active;
  Lib._gateCards = keep6.cards;
  check('a grown FUTÁR gate limit wakes the queued calls',
    gateState.queued && gateState.fgWoke && gateState.bgWoke && gateState.active === 6,
    JSON.stringify(gateState));

  /* 7. The MÁV index held in memory is asked again after six hours: a wall
     tablet left open picks up the 06:00 index the same day. A refresh
     that fails keeps the one it had. */
  const keepLoad7 = Lib._loadMavIndex;
  const realNow7 = Date.now;
  const clearMav = () => {
    Lib._mavP.clear();
    Lib._mavEmptyAt.clear();
    if (Lib._mavLoadedAt) Lib._mavLoadedAt.clear();
  };
  clearMav();
  let feed7 = 'A';
  let loads7 = 0;
  Lib._loadMavIndex = async () => {
    loads7 += 1;
    if (feed7 === 'down') throw new Error('stalled');
    return { v: 2, feed: feed7, st: [], n: {}, l: {}, p: ['x'] };
  };
  const t7 = realNow7();
  const mavAt = async (h) => {
    Date.now = () => t7 + h * 3600e3;
    try {
      return (await Lib.indexResolver().mav()).feed;
    } finally {
      Date.now = realNow7;
    }
  };
  let seen7;
  try {
    const first7 = await mavAt(0);
    feed7 = 'B';
    const hourLater = await mavAt(1);
    const sevenLater = await mavAt(7);
    feed7 = 'down';
    const failedRefresh = await mavAt(14);
    seen7 = { first7, hourLater, sevenLater, failedRefresh, loads7 };
  } finally {
    Lib._loadMavIndex = keepLoad7;
    Date.now = realNow7;
    clearMav();
  }
  check('the in-memory MÁV index is refreshed after six hours, and a failed refresh keeps it',
    seen7.first7 === 'A' && seen7.hourLater === 'A' && seen7.sevenLater === 'B' && seen7.failedRefresh === 'B'
      && seen7.loads7 === 3,
    JSON.stringify(seen7));

  /* 8. nameMatcher is nameEq with the destination's keys worked out once. */
  const names8 = ['Kelenföld vasútállomás', 'Kelenföld', 'Budapest-Kelenföld', 'Győr, autóbusz-állomás',
    'Szeged, autóbusz-állomás', 'Szeged', 'Déli pályaudvar', 'Budapest-Déli', 'Deák Ferenc tér M', 'Deák Ferenc tér', '', null];
  let same8 = typeof Lib.nameMatcher === 'function';
  const diffs8 = [];
  if (same8) {
    names8.forEach((b) => {
      const isB = Lib.nameMatcher(b);
      names8.forEach((a) => {
        if (isB(a) !== Lib.nameEq(a, b)) diffs8.push([a, b]);
      });
    });
    same8 = diffs8.length === 0;
  }
  check('nameMatcher answers as nameEq for every pair', same8, JSON.stringify(diffs8));
}

/* ---- Review 5: cards. The time pickers and the title past midnight with
   a picker in focus, the editor's list after a mode change from the YAML,
   ELVIRA showing up on the planner, and access showing up while a planner
   is detached ---- */

/* A planner at 23:50 Budapest with "Indulás" picked, past midnight. */
const review5Planner = async (now) => {
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
  pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
  document.body.appendChild(pc);
  await settleTicks();
  pc._planner.now = async () => null;
  pc._planner.at = async () => [];
  pc._applyWhen({ mode: 'depart', at: now });
  await settleTicks();
  return pc;
};

/* A native select keeps the focus after a pick: the tick rolls the day
   picker past midnight all the same, so "ma" is never yesterday. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 50); /* 23:50 in Budapest (CET) */
  Date.now = () => now;
  Lib.nextBoard = async () => {};
  Lib.apiKeyFromDashboard = async () => '';
  let pc = null;
  try {
    pc = await review5Planner(now);
    const day = pc.shadowRoot.getElementById('pday');
    const label = (ymd) => ([...day.options].find((o) => o.value === ymd) || {}).textContent;
    day.focus();
    const focused = pc.shadowRoot.activeElement === day;
    now += 20 * 60000; /* 00:10 on the 16th */
    pc._tickPaint();
    check('past midnight the tick rolls the day picker even while it has the focus',
      focused && label('20261116') === i18nT('hu', 'plannerToday') && label('20261115') !== i18nT('hu', 'plannerToday')
      && day.value === '20261115',
      JSON.stringify({ focused, today: label('20261116'), yesterday: label('20261115'), value: day.value }));
  } finally {
    Date.now = realNow;
    if (pc) pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A pick made past midnight before the tick rolled the pickers: "ma" is
   read as the user read it, today, not as the day it was painted on. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 50);
  Date.now = () => now;
  Lib.nextBoard = async () => {};
  Lib.apiKeyFromDashboard = async () => '';
  let pc = null;
  try {
    pc = await review5Planner(now);
    const day = pc.shadowRoot.getElementById('pday');
    const time = pc.shadowRoot.getElementById('ptime');
    now += 20 * 60000; /* 00:10 on the 16th, no tick yet */
    day.value = ([...day.options].find((o) => o.textContent === i18nT('hu', 'plannerToday')) || {}).value;
    time.value = String(8 * 60);
    time.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 350));
    check('"ma" 08:00 picked past midnight before the tick plans today, not yesterday',
      new Date(pc._plan.when.at).toISOString() === '2026-11-16T07:00:00.000Z',
      new Date(pc._plan.when.at).toISOString());
  } finally {
    Date.now = realNow;
    if (pc) pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The title's line and the itinerary box name the day too: past midnight
   the tick paints them for the new day with the pickers. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const realNow = Date.now;
  let now = Date.UTC(2026, 10, 15, 22, 50);
  Date.now = () => now;
  Lib.nextBoard = async () => {};
  Lib.apiKeyFromDashboard = async () => '';
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc.hass = { states: {}, language: 'hu', services: {}, connection: {} };
    document.body.appendChild(pc);
    await settleTicks();
    const start = Date.UTC(2026, 10, 15, 23, 20); /* 00:20 on the 16th */
    const ride = { walk: false, label: '7', color: '009EE3', minutes: 30, from: 'A', to: 'B' };
    pc._planner.now = async () => null;
    pc._planner.at = async () => [{ durationMin: 30, transfers: 0, walkMin: 0, waitMin: 0, startMs: start, endMs: start + 1800000, legs: [ride] }];
    pc._applyWhen({ mode: 'depart', at: now });
    await settleTicks();
    const meta = () => pc.shadowRoot.querySelector('.rt-meta').textContent;
    const dayWord = () => ((pc.shadowRoot.querySelector('.pjourney .itin-head small')
      || pc.shadowRoot.querySelector('.pjourney small')) || {}).textContent;
    const before = { meta: meta(), day: dayWord() };
    now += 20 * 60000;
    pc._tickPaint();
    const after = { meta: meta(), day: dayWord() };
    check('past midnight the tick paints the title\'s "ma" and the itinerary\'s "holnap" for the new day',
      before.meta.includes(`${i18nT('hu', 'plannerToday')} 23:50`) && before.day === i18nT('hu', 'plannerTomorrow')
      && after.meta.includes('23:50') && !after.meta.includes(`${i18nT('hu', 'plannerToday')} 23:50`)
      && after.day === i18nT('hu', 'plannerToday'),
      JSON.stringify({ before, after }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor: MÁV switched on in the YAML (not with the toggle) drops the
   BKK list, so a failed MÁV load does not offer it and a pick from it does
   not save BKK route ids on a MÁV card. */
{
  const keep = { reachableDests: Lib.reachableDests, probeApiKey: Lib.probeApiKey, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  Lib.probeApiKey = async () => ({ ok: true });
  Lib.apiKeyFromDashboard = async () => '';
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  try {
    ed.hass = { states: {}, language: 'en', services: { hungarian_transport: { futar: {} } }, connection: {} };
    Lib.reachableDests = async () => ({ dests: [{ key: 'gyor', name: 'Győr', id: 'volan_9' }], destRoutes: { gyor: ['volan_R1', 'BKK_9'] } });
    const base = { type: 'custom:hungarian-transport-card', stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: '', destName: '', routeIds: [] };
    ed.setConfig(base);
    await settleTicks();
    const loaded = ed._dests.map((d) => d.name);
    Lib.reachableDests = async () => { throw new Error('FUTÁR 503'); };
    ed.setConfig(Object.assign({}, base, { mav: true }));
    await settleTicks();
    ed._paintDestHits('');
    const offered = [...ed.querySelectorAll('#destHits .hit')].map((b) => b.textContent);
    check('a mode switched in the YAML drops the old mode\'s destination list, and a failed load offers nothing',
      loaded.join() === 'Győr' && offered.length === 0 && ed._dests.length === 0,
      JSON.stringify({ loaded, offered, dests: ed._dests.length }));
    /* A list left behind for another mode or city is not painted. */
    ed._dests = [{ key: 'gyor', name: 'Győr' }];
    ed._loadedScope = 'bkk|';
    ed._paintDestHits('');
    check('the destination hits never paint a list loaded for another mode',
      !ed.querySelector('#destHits .hit'), ed.querySelector('#destHits').innerHTML);
  } finally {
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor: a destination load that failed for BKK does not hold back
   MÁV's own load on the same stop, switched on right after. */
{
  const keep = { reachableDests: Lib.reachableDests, probeApiKey: Lib.probeApiKey, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const modes = [];
  Lib.reachableDests = async (ix, key, cache, stop, mode) => {
    modes.push(mode);
    if (mode !== 'mav') throw new Error('FUTÁR 503');
    return { dests: [{ key: 'szekesfehervar', name: 'Székesfehérvár' }], destRoutes: { szekesfehervar: ['BKK_MAV40'] } };
  };
  Lib.probeApiKey = async () => ({ ok: true });
  Lib.apiKeyFromDashboard = async () => '';
  const ed = document.createElement('hungarian-transport-card-editor');
  document.body.appendChild(ed);
  try {
    ed.addEventListener('config-changed', (e) => ed.setConfig(e.detail.config));
    ed.hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {}, elvira_between: {} } }, connection: {} };
    ed.setConfig({ type: 'custom:hungarian-transport-card', stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: '', destName: '', routeIds: [] });
    await settleTicks();
    ed.querySelector('#mav').checked = true;
    ed._onModeToggle('mav');
    ed.setConfig(Object.assign({}, ed._config, { stopId: 'BKK_005501024', stopName: 'Kelenföld' }));
    await settleTicks();
    check('a failed BKK destination load does not block MÁV\'s load on the same stop',
      modes.join() === 'bkk,mav' && ed._dests.map((d) => d.name).join() === 'Székesfehérvár',
      JSON.stringify({ modes, dests: ed._dests.map((d) => d.name) }));
  } finally {
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* elvira_between showing up: the planner asks ELVIRA too and does not
   poll, so it reloads, like a MÁV card. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  Lib.nextBoard = async () => {};
  Lib.apiKeyFromDashboard = async () => '';
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    pc.setConfig({ language: 'hu', stopId: 'BKK_005501024', stopName: 'Kelenföld', destKey: 'szekesfehervar', destName: 'Székesfehérvár', destStopId: 'BKK_005503269' });
    pc._planner.now = async () => null;
    const base = { states: {}, language: 'hu', connection: {} };
    pc.hass = Object.assign({ services: {} }, base);
    document.body.appendChild(pc);
    await settleTicks();
    let reloads = 0;
    pc._reloadSafe = () => { reloads += 1; };
    pc.hass = Object.assign({ services: { hungarian_transport: { elvira_between: {} } } }, base);
    await settleTicks();
    check('the planner reloads when elvira_between shows up', reloads === 1, String(reloads));
  } finally {
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* Home Assistant hands hass to a card hidden by a visibility condition,
   which hui-card keeps detached: FUTÁR showing up meanwhile is remembered,
   and the planner reloads when it is shown again, its plan still fresh. */
{
  const keep = { nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard };
  const runs = [];
  Lib.nextBoard = async (poll) => { runs.push(Lib.integrationHasKey(poll.ctx.hass()) ? 'futar' : 'none'); };
  Lib.apiKeyFromDashboard = async () => '';
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A', destKey: 'b', destName: 'B', destStopId: 'BKK_F00002' });
    pc._planner.now = async () => null;
    const base = { states: {}, language: 'hu', connection: {}, callWS: async () => ({}) };
    pc.hass = Object.assign({ services: {} }, base);
    document.body.appendChild(pc);
    await settleTicks();
    /* Rows on screen: back on the view the plan is not stale. */
    pc._rows = [{ depTs: Math.floor(Date.now() / 1000) + 600, label: '1', headsign: 'B' }];
    const fresh = !pc._shouldReloadOnConnect();
    pc.remove();
    pc.hass = Object.assign({ services: { hungarian_transport: { futar: {} } } }, base);
    await settleTicks();
    const whileAway = runs.slice();
    document.body.appendChild(pc);
    await settleTicks();
    check('FUTÁR showing up while the planner is detached reloads it, with BKK, once it is back',
      fresh && whileAway.join() === 'none' && runs.join() === 'none,futar' && !pc._accessArrived,
      JSON.stringify({ fresh, whileAway, runs }));
  } finally {
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* GTFS-Realtime (realtime.js): which trips the card asks the integration
   about, what it copies onto the rows, and what it leaves alone. */
{
  const nowMin = Lib.volanDay(0).mins;
  const day = Lib.volanDay(0);
  const mk = (i, id, name, lat, lon) => ({ i, id, name, fold: Lib.fold(name), key: Lib.norm(name), op: 0, num: String(i), lat, lon });
  const volanIdx = {
    stops: [mk(0, 'hkir_1', 'Budapest, Népliget', 47.47, 19.1), mk(1, 'hkir_2', 'Tata, Kórház tér', 47.64, 18.31),
      mk(2, 'hkir_3', 'Tata, autóbusz-állomás', 47.65, 18.32)],
    ops: [], byNum: new Map(), byKey: new Map(),
    c: [['1111111', '20000101', '20991231']], a: [[]], r: [[]],
    t: [[0, '1000', [0, 1, 2], [nowMin + 5, nowMin + 50, nowMin + 55], 3, -1, 'hkir_1000_7-1'],
      [0, '1000', [0, 1, 2], [nowMin - 6, nowMin + 39, nowMin + 44], 3, -1, 'hkir_1000_5-1']],
  };
  Lib._rtKnown.clear();
  const rows = Lib.gtfsDepartures(volanIdx, 'hkir_1', { key: Lib.norm('Tata, autóbusz-állomás'), name: 'Tata, autóbusz-állomás' },
    'Budapest, Népliget', null, '#F9AB13', '#000000', 'coach', 'COACH', 120);
  const rt0 = rows[0] && rows[0].rt;
  check('a Volán row asks the volan feed about its index trip, with its stops up to the alighting one',
    rows.length === 1 && rt0 && rt0.feed === 'volan' && rt0.trip === 'hkir_1000_7-1' && rt0.route === '1000'
      && rt0.start === nowMin + 5 && rt0.date === day.ymd && JSON.stringify(rt0.stops) === '["hkir_1","hkir_2","hkir_3"]'
      && rt0.from === 0 && rt0.to === 2,
    JSON.stringify(rt0));

  const cityIdx = {
    stops: [{ ...mk(0, 'veszprem:SP1', 'Agroker', 47.1, 17.9), op: 1 }, { ...mk(1, 'veszprem:SP2', 'Almádi út', 47.11, 17.91), op: 1 }],
    ops: [{ i: 0, id: 'miskolc', name: 'Miskolc' }, { i: 1, id: 'veszprem', name: 'Veszprém' }],
    byNum: new Map(), byKey: new Map(),
    c: [['1111111', '20000101', '20991231']], a: [[]], r: [[]],
    t: [[0, '5', [0, 1], [nowMin + 3, nowMin + 9], 3, -1]],
  };
  const cityRows = Lib.gtfsDepartures(cityIdx, 'veszprem:SP1', { key: Lib.norm('Almádi út'), name: 'Almádi út' }, 'Agroker', 1,
    '', '', 'bus', 'BUS', 60);
  const crt = cityRows[0] && cityRows[0].rt;
  check('a city row asks its operator’s feed, without the operator prefix, and an index without trip ids sends route and start',
    crt && crt.feed === 'veszprem' && !('trip' in crt) && JSON.stringify(crt.stops) === '["SP1","SP2"]' && crt.start === nowMin + 3,
    JSON.stringify(crt));

  const calls = [];
  let answer = {};
  const hass = {
    states: {},
    services: { hungarian_transport: { realtime: {} } },
    connection: {
      sendMessagePromise: async (msg) => {
        calls.push(msg);
        return { context: {}, response: typeof answer === 'function' ? answer(msg) : answer };
      },
    },
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const gtfsRow = rows[0];
  const sched = gtfsRow.sched;
  answer = (msg) => ({
    feed: msg.service_data.feed,
    trips: { [gtfsRow.tripId]: { trip_id: 'hkir_1000_7-1', delay: 240, dest_delay: 300, approx: false,
      vehicle: { lat: 47.5, lon: 19.0, bearing: 90, timestamp: nowSec - 20 } } },
  });
  Lib._rtCache.clear();
  Lib._rtNoFeed.clear();
  Lib._rtFeeds.clear();
  const changed = await Lib.attachRealtime(hass, [gtfsRow], { mode: 'volan' });
  const sent = calls[0] && calls[0].service_data;
  check('the card calls hungarian_transport.realtime once with the row’s trip',
    calls.length === 1 && calls[0].service === 'realtime' && calls[0].return_response === true
      && sent.feed === 'volan' && sent.trips.length === 1 && sent.trips[0].trip_id === 'hkir_1000_7-1'
      && sent.trips[0].from === 0 && sent.trips[0].to === 2,
    JSON.stringify(sent));
  const shown = Lib.asRow(gtfsRow, 'Tata', 'hu');
  check('a reported delay moves the departure like a BKK live delay, and the vehicle is a live position',
    changed && gtfsRow.delay === 240 && gtfsRow.dep === sched + 240 && shown.delay === 240
      && shown.predicted_attime !== shown.attime && shown.hasGps && shown.lat === 47.5 && gtfsRow.rtPos === true
      && gtfsRow.travel === 51 && gtfsRow.source === 'gtfs' && shown.source === 'gtfs',
    JSON.stringify({ delay: gtfsRow.delay, travel: gtfsRow.travel, hasGps: shown.hasGps }));
  const foot = card._mapFootText(shown, true, shown.hasGps, false, 'hu', true, true);
  const estFoot = card._mapFootText(Lib.asRow({ ...rows[0], lat: null, lon: null }, '', 'hu'), true, false, true, 'hu', true, true);
  check('the map labels the feed’s vehicle as the live position, a row without one as the timetable estimate',
    foot.includes('\u00c9l\u0151 poz\u00edci\u00f3') && !foot.includes('Becs\u00fclt') && estFoot.includes('Becs\u00fclt'),
    JSON.stringify({ foot, estFoot }));

  /* The card answers the same rows twice in one poll (before and after
     ELVIRA/FUTÁR republish them): the ride time moves once. */
  await Lib.attachRealtime(hass, [gtfsRow], { mode: 'volan' });
  check('a row answered twice keeps one ride-time correction',
    gtfsRow.travel === 51 && gtfsRow.travelSched === 50 && gtfsRow.delay === 240,
    JSON.stringify({ travel: gtfsRow.travel, travelSched: gtfsRow.travelSched }));

  /* The feed's predicted time wins over its delay field for the departure;
     the ride time is counted from that same departure. */
  {
    const s0 = 1793605800;
    const row = { tripId: 'gtfs:rt-time', sched: s0, dep: s0, delay: 0, travel: 30 };
    Lib.applyRealtimeRow(row, { delay: 60, time: s0 + 120, dest_delay: 180, approx: false }, s0);
    check('the ride time follows the departure the row shows, not the delay field',
      row.dep === s0 + 120 && row.delay === 120 && row.travel === 31,
      JSON.stringify({ dep: row.dep - s0, delay: row.delay, travel: row.travel }));
  }

  /* The BKV depot trams' feed gives times and no delays: the arrival is the
     feed's too, not the departure's with the timetable's ride time. */
  {
    const s0 = 1793605800;
    const row = { tripId: 'gtfs:rt-times', sched: s0, dep: s0, delay: 0, travel: 30 };
    const said = (time, destTime) => Lib.applyRealtimeRow(row,
      { delay: null, time, dest_delay: null, dest_time: destTime, approx: false }, s0);
    said(s0 + 60, s0 + 1620);
    const early = row.travel;
    said(s0 + 60, s0 + 1620);
    const twice = row.travel;
    said(s0 + 60, s0 + 2040);
    check('the ride time follows the feed’s arrival time when it gives no delays',
      row.dep === s0 + 60 && early === 26 && twice === 26 && row.travel === 33 && row.travelSched === 30,
      JSON.stringify({ dep: row.dep - s0, early, twice, travel: row.travel, travelSched: row.travelSched }));
    /* Another run's arrival, or one before the departure, says nothing. */
    const kept = { tripId: 'gtfs:rt-times2', sched: s0, dep: s0, delay: 0, travel: 5 };
    [s0 + 86400, s0 + 30].forEach((destTime) => Lib.applyRealtimeRow(kept,
      { delay: null, time: s0 + 60, dest_delay: null, dest_time: destTime, approx: false }, s0));
    check('an arrival time the ride cannot have leaves the timetable’s ride time',
      kept.travel === 5 && kept.dep === s0 + 60, JSON.stringify(kept));
  }

  /* A station the coach reaches at one stand and leaves from another six
     minutes later: the integration answers for the boarding stand, the row
     keeps the later departure and the ride its length. The trip starts 20
     minutes ago, but never before the service day: right after midnight a
     start of -18 is no trip's. */
  {
    const t0 = Math.max(0, nowMin - 20);
    const two = {
      ...volanIdx,
      stops: [mk(0, 'hkir_1', 'Zirc, Rákóczi tér', 47.26, 17.87), mk(1, 'hkir_2', 'Veszprém, autóbusz-állomás', 47.1, 17.91),
        mk(2, 'hkir_3', 'Várpalota, Szabadság tér', 47.2, 18.14)],
      t: [[0, '1010', [0, 1, 2], [t0, t0 + 31, t0 + 56], 3, -1, 'T2', [[1, 6]]]],
    };
    const [row] = Lib.gtfsDepartures(two, 'hkir_2',
      { key: Lib.norm('Várpalota, Szabadság tér'), name: 'Várpalota, Szabadság tér' }, 'Veszprém, autóbusz-állomás', null,
      '', '', 'coach', 'COACH', 60);
    const at = row && row.sched;
    const { req: ask } = Lib.rtRequest(row, {}) || {};
    Lib.applyRealtimeRow(row, { delay: 0, time: at, dest_delay: 60, approx: false }, nowSec);
    check('a row leaving from a station’s second stand keeps that departure with live data',
      ask && at === day.base + (t0 + 31) * 60 && row.dep === at && row.delay === 0 && row.travel === 26
        && ask.start === t0 && ask.stops[ask.from] === 'hkir_2',
      JSON.stringify({ row, ask }));
  }

  /* A loop trip: the card tells the integration which stops of its slice the
     trip calls at more than once, so their order comes from the others. */
  {
    const idx = { stops: [{ id: 'paks:A' }, { id: 'paks:X' }, { id: 'paks:B' }, { id: 'paks:C' }] };
    const t = [0, '1', [0, 1, 2, 3, 1, 2], [480, 482, 484, 486, 488, 490], 3, -1, 'T9'];
    const d = Lib.rtGtfsDescriptor('paks', idx, t, 2, 3, '20261102');
    const ask = Lib.rtRequest({ tripId: 'gtfs:1:20261102:484:0', rt: d }, {});
    check('a loop trip’s repeated stops are sent as repeat',
      JSON.stringify(d.stops) === '["A","X","B","C"]' && JSON.stringify(d.repeat) === '[1,2]'
        && JSON.stringify(ask.req.repeat) === '[1,2]' && ask.req.from === 2 && ask.req.to === 3,
      JSON.stringify({ d, req: ask.req }));
    const plain = Lib.rtGtfsDescriptor('paks', idx, [0, '1', [0, 1, 2, 3], [480, 482, 484, 486], 3, -1, 'T8'], 1, 3, '20261102');
    check('a trip without repeated stops sends no repeat', plain.repeat === undefined, JSON.stringify(plain));
  }

  /* Miskolc's and Debrecen's feeds name stops by ids of their own: a trip whose line starts
     at the same minute from its other end that day is not asked by its start,
     which would take the other way's bus for it. */
  {
    const idx = {
      stops: ['miskolc:1', 'miskolc:2', 'miskolc:3', 'miskolc:4', 'pecs:1', 'pecs:2',
        'debrecen:SP1', 'debrecen:SP2', 'debrecen:SP3', 'debrecen:SP4'].map((id) => ({ id })),
      c: [['1111100', '20261101', '20261231'], ['0000011', '20261101', '20261231']], a: [[], []], r: [[], []],
      t: [
        [0, '14', [0, 1], [430, 450], 3, -1, 'M1'], [0, '14', [2, 3], [430, 450], 3, -1, 'M2'],
        [0, '14', [0, 1], [460, 480], 3, -1, 'M3'], [1, '14', [2, 3], [460, 480], 3, -1, 'M4'],
        [0, '7', [0, 1], [430, 450], 3, -1, 'M5'], [0, '7', [4, 5], [430, 450], 3, -1, 'P1'],
        [0, '8', [0, 1], [430, 450], 3, -1, 'M6'], [0, '8', [0, 1, 2], [430, 450, 455], 3, -1, 'M7'],
        [0, '36A', [6, 7], [493, 520], 3, -1, 'D1'], [0, '36A', [8, 9], [493, 520], 3, -1, 'D2'],
        [0, '36A', [6, 7], [523, 550], 3, -1, 'D3'],
      ],
    };
    const ask = (feed, n, ymd) => {
      const d = Lib.rtGtfsDescriptor(feed, idx, idx.t[n], 0, 1, ymd);
      return Lib.rtRequest({ tripId: 'gtfs:x', rt: d }, {}).req;
    };
    const start = (...args) => ask(...args).start;
    const got = {
      bothEnds: [start('miskolc', 0, '20261102'), start('miskolc', 1, '20261102')],
      otherDaysTrip: start('miskolc', 2, '20261102'),
      otherTown: start('miskolc', 4, '20261102'),
      sameWay: start('miskolc', 6, '20261102'),
      ownStopIds: start('veszprem', 0, '20261102'),
    };
    check('a Miskolc trip sharing its line and minute with the other end is not asked by its start, any other is',
      JSON.stringify(got) === JSON.stringify({ bothEnds: [undefined, undefined], otherDaysTrip: 460, otherTown: 430,
        sameWay: 430, ownStopIds: 430 }),
      JSON.stringify(got));
    const deb = [8, 9, 10].map((n) => ask('debrecen', n, '20261102'));
    check('nor is a Debrecen one, which is still asked by its trip id',
      JSON.stringify(deb.map((r) => [r.trip_id, r.start === undefined ? null : r.start])) === '[["D1",null],["D2",null],["D3",523]]',
      JSON.stringify(deb));
  }

  /* A stop the build renamed to an older id (keep_stop_ids) is sent to the
     integration by the feed's own id, which the realtime feed names. */
  {
    const idx = { stops: [{ id: 'paks:A' }, { id: 'paks:OLD', fid: 'paks:NEW' }, { id: 'paks:C' }] };
    const d = Lib.rtGtfsDescriptor('paks', idx, [0, '1', [0, 1, 2], [480, 482, 484], 3, -1, 'T7'], 0, 2, '20261102');
    check('a renamed stop is matched on the feed by its own id',
      JSON.stringify(d.stops) === '["A","NEW","C"]', JSON.stringify(d));
  }

  /* Debrecen's live feed has the timetable's trip ids and other stop ids: the
     request tells where in the trip its stops are. No other feed's does. */
  {
    const n = 30;
    const idx = { stops: Array.from({ length: n }, (_, i) => ({ id: `debrecen:SP${i}` })) };
    const t = [0, '1', idx.stops.map((_, i) => i), idx.stops.map((_, i) => 480 + i), 3, -1, 'T6'];
    const ask = (feed, trip) => Lib.rtRequest({ tripId: 'gtfs:1:20261102:505:0',
      rt: Lib.rtGtfsDescriptor(feed, idx, trip, 25, 28, '20261102') }, {}).req;
    const deb = ask('debrecen', t);
    check('a Debrecen request says where in the trip its stops are',
      deb.stops[0] === 'SP5' && deb.first === 5 && deb.calls === n && deb.from === 20 && deb.to === 23,
      JSON.stringify(deb));
    check('without a trip id it does not', ask('debrecen', t.slice(0, 6)).first === undefined
      && ask('debrecen', t.slice(0, 6)).calls === undefined);
    check('nor does another feed’s request', ask('paks', t).first === undefined && ask('paks', t).calls === undefined);
  }

  /* A far platform the index split off its station, called at right after
     the boarding stand: the request names it, or the integration would take
     its update for the station's last stand, the one the trip leaves from. */
  {
    const idx = { stops: [{ id: 'szfv:X' }, { id: 'szfv:B' }, { id: 'szfv:B_11' }, { id: 'szfv:C' }, { id: 'szfv:B1' }] };
    const d = (ps, oidx, didx) => {
      const r = Lib.rtGtfsDescriptor('szfv', idx, [0, '34', ps, ps.map((_, i) => 420 + i), 3, -1, 'T5'], oidx, didx, '20261228');
      return [r.stops.join(), r.from, r.to];
    };
    const got = [d([0, 1, 2, 3], 1, -1), d([0, 1, 2, 3], 1, 2), d([0, 1, 2, 3], 1, 3), d([0, 1, 4], 1, -1), d([0, 1, 3], 1, -1),
      d([0, 1], 1, -1)];
    check('a request without a destination names the far platform of its own station the trip calls at next',
      JSON.stringify(got) === JSON.stringify([['X,B,B_11', 1, undefined], ['X,B,B_11', 1, 2], ['X,B,B_11,C', 1, 3], ['X,B', 1, undefined],
        ['X,B', 1, undefined], ['X,B', 1, undefined]]),
      JSON.stringify(got));
  }

  /* The request keeps within the service schema: a field at its limit is
     sent, one past it is trimmed or left out, so the call is not refused. */
  {
    const at = Lib.rtRequest({ tripId: 'k'.repeat(96), rt: {
      feed: 'paks', trip: 't'.repeat(128), route: 'r'.repeat(32), start: 2880, stops: ['s'.repeat(64)],
    } }, {}).req;
    const past = Lib.rtRequest({ tripId: 'k'.repeat(97), rt: {
      feed: 'paks', trip: 't'.repeat(129), route: 'r'.repeat(33), start: 2881, stops: ['s'.repeat(65)],
    } }, {}).req;
    check('a request field at the schema limit is sent, one past it is trimmed or dropped',
      at.key.length === 96 && at.trip_id.length === 128 && at.route.length === 32 && at.start === 2880
        && at.stops.length === 1 && past.key.length === 96 && past.trip_id.length === 128
        && past.route.length === 32 && past.start === undefined && past.stops === undefined,
      JSON.stringify({ at: Object.keys(at), past: Object.keys(past) }));
  }

  /* A feed that gives only the predicted time moves the row too; a Transitous
     row that is live already keeps its time (no second delay). */
  {
    const s0 = 1793605800;
    const timeOnly = { tripId: 'gtfs:rt-only-time', sched: s0, dep: s0, delay: 0 };
    Lib.applyRealtimeRow(timeOnly, { delay: null, time: s0 + 180, approx: false }, s0);
    const far = { tripId: 'gtfs:rt-far-time', sched: s0, dep: s0, delay: 0 };
    Lib.applyRealtimeRow(far, { delay: null, time: s0 + 8 * 3600, approx: false }, s0);
    const live = { tripId: 'motis:1:1', sched: s0 + 600, dep: s0 + 600, delay: 0, motisLive: true };
    Lib.applyRealtimeRow(live, { delay: 600, time: null, approx: false }, s0);
    const plain = { tripId: 'motis:1:2', sched: s0, dep: s0, delay: 0, motisLive: false };
    Lib.applyRealtimeRow(plain, { delay: 600, time: null, approx: false }, s0);
    check('a time-only answer moves the row, a live Transitous row keeps its own time',
      timeOnly.dep === s0 + 180 && timeOnly.delay === 180 && far.dep === s0
        && live.dep === s0 + 600 && live.delay === 0 && plain.dep === s0 + 600,
      JSON.stringify({ timeOnly: timeOnly.dep - s0, far: far.dep - s0, live: live.dep - s0, plain: plain.dep - s0 }));
  }

  /* A trip the feed cancelled is struck through with a tag instead of its
     countdown; one that passes the stop by is tagged too; a later answer
     without either clears them, and the next poll's rows know them at once. */
  {
    const s0 = Math.floor(Date.now() / 1000) + 600;
    const gone = { tripId: 'gtfs:rt-canceled', label: '7', sched: s0, dep: s0, delay: 0 };
    const changed = Lib.applyRealtimeRow(gone, { delay: 120, canceled: true, skipped: true, approx: false }, s0 - 600);
    const pass = { tripId: 'gtfs:rt-skipped', label: '8', sched: s0, dep: s0, delay: 0,
      rt: { feed: 'volan', stops: ['A', 'B', 'C'], from: 0, to: 2 } };
    Lib.applyRealtimeRow(pass, { delay: null, canceled: false, skipped: true, approx: false }, s0 - 600);
    const goneHtml = card._rowHtml(Lib.asRow(gone, '', 'hu'), 'hu', 0);
    const passHtml = card._rowHtml(Lib.asRow(pass, '', 'en'), 'en', 1);
    const nextPoll = Lib.asRow({ tripId: 'gtfs:rt-canceled', label: '7', sched: s0, dep: s0 }, '', 'hu');
    /* The skipped stop is the card's: the same departure towards another
       destination is not marked, the same stops are. */
    const sameStops = Lib.asRow({ tripId: 'gtfs:rt-skipped', label: '8', sched: s0, dep: s0,
      rt: { feed: 'volan', stops: ['A', 'B', 'C'], from: 0, to: 2 } }, '', 'hu');
    const otherDest = Lib.asRow({ tripId: 'gtfs:rt-skipped', label: '8', sched: s0, dep: s0,
      rt: { feed: 'volan', stops: ['A', 'B'], from: 0, to: 1 } }, '', 'hu');
    check('a cancelled trip is struck through and tagged, a skipped stop tagged, both known on the next poll',
      changed && gone.rtCanceled === true && gone.rtSkipped === false
        && /<tr class="row-clickable canceled"/.test(goneHtml) && goneHtml.includes('T\u00f6r\u00f6lve')
        && !goneHtml.includes('class="cd"') && !goneHtml.includes('at late')
        && /<tr class="row-clickable skipped"/.test(passHtml) && passHtml.includes('Not stopping')
        && nextPoll.canceled === true && nextPoll.skipped === false
        && sameStops.skipped === true && otherDest.skipped === false,
      JSON.stringify({ goneHtml, passHtml, nextPoll: [nextPoll.canceled, nextPoll.skipped],
        sameStops: sameStops.skipped, otherDest: otherDest.skipped }));
    /* A train row has no stops of its own: its mark is the card's stops'. */
    const trainCtx = { stopId: 'BKK_005501024', destStopId: 'BKK_005506189' };
    const train = { tripId: 'elvira:IC824', label: 'IC', trainNumber: '824', sched: s0, dep: s0, delay: 0 };
    Lib.applyRealtimeRow(train, { delay: null, skipped: true, approx: false }, s0 - 600, trainCtx);
    const trainNext = Lib.asRow({ ...train, rtCanceled: undefined, rtSkipped: undefined }, '', 'hu', trainCtx);
    const trainOther = Lib.asRow({ ...train, rtCanceled: undefined, rtSkipped: undefined }, '', 'hu',
      { stopId: 'BKK_005501024', destStopId: 'BKK_005510009' });
    check('a train’s skipped stop is kept for the card’s stops only',
      trainNext.skipped === true && trainOther.skipped === false,
      JSON.stringify({ trainNext: trainNext.skipped, trainOther: trainOther.skipped }));
    Lib.applyRealtimeRow(gone, { delay: 0, canceled: false, skipped: false, approx: false }, s0 - 590);
    const back = card._rowHtml(Lib.asRow(gone, '', 'hu'), 'hu', 0);
    check('an answer without the cancellation clears it',
      gone.rtCanceled === false && !back.includes('canceled') && back.includes('class="cd"')
        && Lib.rtKnownFlags({ tripId: 'gtfs:rt-canceled' }) === null,
      back);
  }

  /* The same trips towards another stop are another answer (dest_delay). */
  calls.length = 0;
  Lib._rtCache.clear();
  const toNear = [{ key: 'k', trip_id: 'hkir_1000_7-1', stops: ['hkir_1', 'hkir_2', 'hkir_3'], from: 0, to: 1 }];
  const toFar = [{ ...toNear[0], to: 2 }];
  await Lib.realtimeFetch(hass, 'volan', toNear);
  await Lib.realtimeFetch(hass, 'volan', toFar);
  await Lib.realtimeFetch(hass, 'volan', toFar);
  check('cards asking the same trips for other destinations do not share an answer; the same request does',
    calls.length === 2, String(calls.length));

  /* The next poll's rows come from the timetable again: the known delay is on
     them at once, and a trip four minutes late stays after its timetable time. */
  const lateIdx = { ...volanIdx, t: [[0, '1000', [0, 1, 2], [nowMin - 2, nowMin + 43, nowMin + 48], 3, -1, 'hkir_1000_9-1']] };
  const lateKey = 'gtfs:1000:' + day.ymd + ':' + (nowMin - 2) + ':0:hkir_1000_9-1';
  const before = Lib.gtfsDepartures(lateIdx, 'hkir_1', { key: Lib.norm('Tata, autóbusz-állomás'), name: 'Tata' },
    'Budapest, Népliget', null, '', '', 'coach', 'COACH', 120);
  Lib._rtRemember(lateKey, 240);
  const after = Lib.gtfsDepartures(lateIdx, 'hkir_1', { key: Lib.norm('Tata, autóbusz-állomás'), name: 'Tata' },
    'Budapest, Népliget', null, '', '', 'coach', 'COACH', 120);
  check('a late trip stays on the board at the time the feed gave, and only while the feed confirms it',
    before.length === 0 && after.length === 1 && after[0].delay === 240 && after[0].rtDelay === true
      && Lib.rtKnownDelay(lateKey, Date.now() + 4 * 60000) === 0,
    JSON.stringify({ before: before.length, after: after.map((r) => r.delay) }));

  /* FUTÁR's own live row and an ELVIRA delay keep their data. */
  const futar = { tripId: 'BKK_1000_1', label: '1000', sched: nowSec + 600, dep: nowSec + 660, delay: 60, lat: 47.4, lon: 19.2,
    rt: { feed: 'volan', trip: 'x', stops: ['hkir_1'], from: 0 } };
  const elvira = { tripId: 'elvira:IC822', label: 'IC', vehicle: 'rail', rawType: 'RAIL', trainNumber: '822',
    sched: nowSec + 900, dep: nowSec + 1200, delay: 300 };
  answer = (msg) => ({ feed: msg.service_data.feed, trips: Object.fromEntries(msg.service_data.trips.map((t) => [t.key, {
    delay: 30, approx: false, vehicle: { lat: 46.5, lon: 18.4, timestamp: nowSec } }])) });
  calls.length = 0;
  Lib._rtCache.clear();
  await Lib.attachRealtime(hass, [futar, elvira], { mode: 'mav', stopId: 'BKK_005501024', destStopId: 'BKK_005506189' });
  const mavSent = calls.find((c) => c.service_data.feed === 'mav');
  check('a train row is asked by train number with its station codes',
    mavSent && mavSent.service_data.trips[0].train === '822'
      && JSON.stringify(mavSent.service_data.trips[0].stops) === '["005501024","005506189"]',
    JSON.stringify(mavSent && mavSent.service_data));
  /* The integration takes a train without a word for today's run or last
     night's: a row of another day says which run it is. */
  {
    const today = Lib.volanDay(0);
    const noon = today.base + 12 * 3600;
    const ctx = { mode: 'mav', stopId: 'BKK_005501024', destStopId: 'BKK_005506189' };
    const row = (tripId, at) => ({ tripId, label: 'IC', vehicle: 'rail', rawType: 'RAIL', trainNumber: '822', sched: at, dep: at });
    const ask = (tripId, at) => {
      const { date, sched: when, train } = Lib.rtRequest(row(tripId, at), ctx).req;
      return [train, date || '', when || 0];
    };
    const got = [ask('elvira:IC822', noon), ask('elvira:IC822', noon + 86400), ask('elvira:IC822', noon - 86400),
      ask('mavplusz:1:36322592:20261206', noon + 86400), ask('mavplusz:1:36322592:', noon + 86400)];
    check('a train row says its service date when it knows it, else its scheduled time',
      JSON.stringify(got) === JSON.stringify([['822', '', noon], ['822', '', noon + 86400], ['822', '', noon - 86400],
        ['822', '20261206', 0], ['822', '', noon + 86400]]),
      JSON.stringify(got));
    /* 00:51 today may be last night's run, and so may 07:56. */
    const small = [51, 476].map((m) => ask('elvira:IC822', tzEpochSec(today.ymd, m)));
    check('a train row leaving at night or in the morning says its scheduled time, today too',
      JSON.stringify(small) === JSON.stringify([['822', '', tzEpochSec(today.ymd, 51)],
        ['822', '', tzEpochSec(today.ymd, 476)]])
        && ask('mavplusz:1:36322592:20261206', tzEpochSec(today.ymd, 51))[2] === 0,
      JSON.stringify(small));

    /* An older integration, or a feed, answering with another day's run. */
    const alerts = [{ id: 'a', header: { hu: 'Vágányzár' }, description: {}, url: '', start: 0, end: 0 }];
    const other = row('elvira:IC822', noon + 86400);
    Lib.applyRealtimeRow(other, { delay: 120, time: noon + 120, approx: false, canceled: false, alerts,
      vehicle: { lat: 46.5, lon: 18.4, timestamp: nowSec } }, nowSec, ctx);
    const late = row('elvira:IC822', noon);
    Lib.applyRealtimeRow(late, { delay: 6 * 3600, time: noon + 6 * 3600, approx: false }, nowSec, ctx);
    check('an answer whose time is another day’s run gives the row its alerts only',
      other.dep === other.sched && !other.rtDelay && !other.rtPos && other.lat == null && other.alerts.length === 1
        && late.delay === 6 * 3600,
      JSON.stringify({ other, late: late.delay }));
    Lib._rtKnown.clear();
  }
  check('FUTÁR’s live delay and position and an ELVIRA delay are not replaced; a train without a position gets one',
    futar.delay === 60 && futar.lat === 47.4 && elvira.delay === 300 && elvira.lat === 46.5,
    JSON.stringify({ futar: [futar.delay, futar.lat], elvira: [elvira.delay, elvira.lat] }));

  /* Nothing in the feed for the trip: the row keeps the timetable (the map
     then draws the estimate); no service: no call at all. */
  Lib._rtKnown.clear();
  const plain = Lib.gtfsDepartures(volanIdx, 'hkir_1', { key: Lib.norm('Tata, autóbusz-állomás'), name: 'Tata' },
    'Budapest, Népliget', null, '', '', 'coach', 'COACH', 120)[0];
  answer = { feed: 'volan', trips: {} };
  Lib._rtCache.clear();
  const none = await Lib.attachRealtime(hass, [plain], { mode: 'volan' });
  calls.length = 0;
  const bare = await Lib.attachRealtime({ states: {}, services: { hungarian_transport: {} } }, [plain], { mode: 'volan' });
  check('without an answer for the trip the row keeps its timetable time and no position; without the service no call',
    !none && !bare && plain.delay === 0 && !Lib.asRow(plain, '', 'hu').hasGps && calls.length === 0);

  /* A board longer than a call takes (80 rows, or a walk to the stop): the
     trips past the first 40 are asked too, in a call of their own. */
  {
    const many = Array.from({ length: 53 }, (_, i) => ({ tripId: 'gtfs:long:' + i, label: '1', sched: nowSec + 60 * i,
      dep: nowSec + 60 * i, delay: 0, rt: { feed: 'volan', trip: 'long' + i, stops: ['hkir_1'], from: 0 } }));
    answer = (msg) => ({ feed: 'volan', trips: Object.fromEntries(msg.service_data.trips.map((t) => [t.key, { delay: 120, approx: false }])) });
    calls.length = 0;
    Lib._rtCache.clear();
    /* The first row twice: one trip is asked once. */
    await Lib.attachRealtime(hass, [...many, { ...many[0] }], { mode: 'volan' });
    const sizes = calls.map((c) => c.service_data.trips.length);
    check('a board of more trips than one call takes has them all asked, at most 40 a call',
      JSON.stringify(sizes) === '[40,13]' && many.every((r) => r.delay === 120 && r.rtAnswered),
      JSON.stringify({ sizes, late: many.filter((r) => r.delay === 120).length }));
    Lib._rtKnown.clear();
  }

  /* rt_no_feed: that operator is not asked again; a failing call backs off. */
  answer = { feed: 'veszprem', trips: {}, error: 'rt_no_feed' };
  calls.length = 0;
  Lib._rtCache.clear();
  await Lib.attachRealtime(hass, [cityRows[0]], { mode: 'helyi' });
  Lib._rtCache.clear();
  await Lib.attachRealtime(hass, [cityRows[0]], { mode: 'helyi' });
  check('an operator without a feed is asked once', calls.length === 1, String(calls.length));
  Lib._rtNoFeed.clear();
  const keepWarn = console.warn;
  let warned = 0;
  console.warn = () => { warned += 1; };
  const failing = { ...hass, connection: { sendMessagePromise: async () => { calls.push(1); throw new Error('down'); } } };
  calls.length = 0;
  Lib._rtCache.clear();
  const keepNow = Date.now;
  const t0 = keepNow();
  let callsAfterOne = 0;
  let callsInRound = 0;
  try {
    /* One poll that failed (a dropped websocket) pauses nothing; a second
       call in the same round is no second strike. */
    Date.now = () => t0;
    await Lib.attachRealtime(failing, [cityRows[0]], { mode: 'helyi' });
    Lib._rtCache.clear();
    await Lib.attachRealtime(failing, [cityRows[0]], { mode: 'helyi' });
    callsInRound = calls.length;
    Lib._rtCache.clear();
    Date.now = () => t0 + 30000;
    await Lib.attachRealtime(failing, [cityRows[0]], { mode: 'helyi' });
    callsAfterOne = calls.length;
    /* The third failed poll in a row pauses the calls. */
    for (const at of [60000, 90000, 120000]) {
      Lib._rtCache.clear();
      Date.now = () => t0 + at;
      await Lib.attachRealtime(failing, [cityRows[0]], { mode: 'helyi' });
    }
  } finally {
    Date.now = keepNow;
    console.warn = keepWarn;
    Lib._rtFeeds.clear();
  }
  check('a failing realtime call is warned about once and paused only after three failed polls in a row',
    callsInRound === 2 && callsAfterOne === 3 && calls.length === 4 && warned === 1,
    JSON.stringify({ callsInRound, callsAfterOne, calls: calls.length, warned }));
  Lib._rtKnown.clear();
  Lib._rtCache.clear();
}

/* GTFS-Realtime per feed (realtime.js): one feed answering does not end
   another's failure streak, so the feed that keeps rejecting is paused
   and warned about once, while the one that answers is still asked. */
{
  const keepCall = Lib.callServiceResponse;
  const keepWarn = console.warn;
  const keepNow = Date.now;
  const asked = { a: 0, b: 0 };
  let warned = 0;
  const hass = { services: { hungarian_transport: { realtime: {} } } };
  Lib._rtFeeds.clear();
  Lib._rtCache.clear();
  Lib._rtNoFeed.clear();
  Lib.callServiceResponse = async (_h, _d, _s, data) => {
    asked[data.feed] += 1;
    if (data.feed === 'b') throw new Error('feed b rejects');
    return { response: { trips: {} } };
  };
  console.warn = () => { warned += 1; };
  const t0 = keepNow();
  try {
    for (let i = 0; i < 10; i += 1) {
      Date.now = () => t0 + i * 30000;
      /* b fails first, then a answers: a's answer used to end b's streak. */
      await Promise.all([
        Lib.realtimeFetch(hass, 'b', [{ key: 'k' + i }]),
        Lib.realtimeFetch(hass, 'a', [{ key: 'k' + i }]),
      ]);
    }
  } finally {
    Date.now = keepNow;
    console.warn = keepWarn;
    Lib.callServiceResponse = keepCall;
    Lib._rtFeeds.clear();
    Lib._rtCache.clear();
  }
  check('a realtime feed that keeps rejecting is paused after three polls and warned about once, while another feed answers',
    asked.b === 3 && asked.a === 10 && warned === 1, JSON.stringify({ asked, warned }));
}

/* An integration updated on disk but not restarted yet refuses the whole
   call for a field its schema does not know (voluptuous' words, over the
   websocket): the rows of the call keep their live data. */
{
  const asked = [];
  let refuse = "extra keys not allowed @ data['trips'][1]['sched']. Got 1795045860";
  const hass = { services: { hungarian_transport: { realtime: {} } }, connection: { sendMessagePromise: async (msg) => {
    const { trips } = msg.service_data;
    asked.push(trips);
    if (refuse && (refuse === 'down' || trips.some((t) => 'sched' in t || 'first' in t || 'calls' in t))) throw { code: 'invalid_format', message: refuse };
    return { response: { feed: 'mav', trips: { b: { delay: 60 } } } };
  } } };
  let trips = [{ key: 'a', train: '822', date: '20261206' }, { key: 'b', train: '3311', sched: 1795045860 }];
  const keepWarn = console.warn;
  let warned = 0;
  console.warn = () => { warned += 1; };
  const fetchNow = () => {
    Lib._rtCache.clear();
    return Lib.realtimeFetch(hass, 'mav', trips);
  };
  Lib._rtFeeds.clear();
  try {
    const old = await fetchNow();
    check('an integration that does not know sched yet is asked without it, and that is no failure',
      asked.length === 2 && asked[0][1].sched === 1795045860
        && JSON.stringify(asked[1]) === JSON.stringify([trips[0], { key: 'b', train: '3311' }])
        && old && old.trips.b.delay === 60 && warned === 0 && Lib._rtFeed('mav').fails === 0,
      JSON.stringify({ asked, old, warned }));
    asked.length = 0;
    refuse = '';
    await fetchNow();
    const restarted = asked.length === 1 && asked[0][1].sched === 1795045860;
    asked.length = 0;
    refuse = 'down';
    const down = await fetchNow();
    check('once restarted it is asked with sched again, and a call failing otherwise is not repeated',
      restarted && down === null && asked.length === 1 && warned === 1, JSON.stringify({ restarted, asked, warned }));
    /* Debrecen's first and calls: voluptuous names one of them only. */
    asked.length = 0;
    trips = [{ key: 'b', trip_id: 'T6', stops: ['SP5'], from: 0, first: 5, calls: 30 }];
    for (const field of ['first', 'calls']) {
      Lib._rtFeeds.clear();
      refuse = `extra keys not allowed @ data['trips'][0]['${field}']. Got 5`;
      const deb = await fetchNow();
      check(`nor does one that does not know ${field} yet lose the feed`,
        asked.length === 2 && JSON.stringify(asked[1]) === JSON.stringify([{ key: 'b', trip_id: 'T6', stops: ['SP5'], from: 0 }])
          && deb && deb.trips.b.delay === 60 && warned === 1,
        JSON.stringify({ asked, deb, warned }));
      asked.length = 0;
    }
  } finally {
    console.warn = keepWarn;
    Lib._rtFeeds.clear();
    Lib._rtCache.clear();
  }
}

/* Transitous in an outage (transitous.js): an empty card's fill polls it
   no more than every minute and a half, geocodes included, and asks again
   once that has passed. */
{
  const keepFetch = Lib.transitousFetch;
  const keepNow = Date.now;
  const t0 = keepNow();
  let requests = 0;
  Lib._geocodeCache.clear();
  Lib._geocodeEmptyAt.clear();
  Lib._geocodeFailedAt.clear();
  Lib._transitousEmptyAt.clear();
  Lib._transitousFailed.clear();
  Lib.transitousFetch = async () => { requests += 1; throw new Error('Transitous timeout'); };
  const o = { id: 'x', name: 'Kossuth tér' };
  const d = { key: 'piac', name: 'Piac tér' };
  const results = [];
  let inPause = 0;
  try {
    for (let i = 0; i < 5; i += 1) {
      Date.now = () => t0 + i * 20000;
      results.push(await Lib.fillTransitousIfEmpty([], o, d, { mode: 'bkk' }));
    }
    inPause = requests;
    Date.now = () => t0 + 91 * 1000;
    results.push(await Lib.fillTransitousIfEmpty([], o, d, { mode: 'bkk' }));
    /* A second failure in a row waits twice as long. */
    Date.now = () => t0 + (91 + 120) * 1000;
    results.push(await Lib.fillTransitousIfEmpty([], o, d, { mode: 'bkk' }));
  } finally {
    Date.now = keepNow;
    Lib.transitousFetch = keepFetch;
    Lib._geocodeCache.clear();
    Lib._geocodeFailedAt.clear();
    Lib._transitousFailed.clear();
  }
  check('five polls of an empty card in a Transitous outage send its two geocodes once, and ask again after the pause',
    inPause === 2 && requests === 4 && results.every((r) => r === null), JSON.stringify({ inPause, requests, results }));
}


/* ---- Card review-8 fixes: destination lists for stops FUTÁR does not
   know, and a retry that does not end ---- */

/* FUTÁR only knows BKK's stops: in the GTFS modes a Volán, city or MÁV
   stop is not asked, and its list is not partial. A request the
   integration did not send is no blip either; a BKK stop's timeout still
   is. */
{
  const keep = { fetch: Lib.fetch, volanReachableDests: Lib.volanReachableDests, cityOpId: Lib.cityOpId };
  const asked = [];
  const results = {};
  try {
    Lib.volanReachableDests = async () => ({ dests: [{ key: 'v', name: 'V' }], destRoutes: {} });
    Lib.cityOpId = () => '';
    let err = Lib._integrationError('futar_unavailable', 'status NOT_FOUND');
    Lib.fetch = async (_key, _path, params) => { asked.push(params && params.stopId); throw err; };
    for (const id of ['volan_12345', 'szeged:4711', 'hu-mav_005510009']) {
      for (const mode of ['volan', 'all']) {
        const out = await Lib.reachableDests(R7_IX, '', {}, { id, name: 'X' }, mode, '');
        results[id + '/' + mode] = { dests: out.dests.map((d) => d.key).join(), partial: !!out.partial };
      }
    }
    err = Lib._integrationError('futar_bad_request', 'stopId too long');
    const bad = await Lib.reachableDests(R7_IX, '', {}, { id: 'BKK_F00001', name: 'A' }, 'all', '');
    results.badRequest = { dests: bad.dests.map((d) => d.key).join(), partial: !!bad.partial };
    err = new Error('BKK timeout');
    const blip = await Lib.reachableDests(R7_IX, '', {}, { id: 'BKK_F00001', name: 'A' }, 'volan', '');
    results.blip = { partial: !!blip.partial };
  } finally {
    Object.assign(Lib, keep);
  }
  const gtfs = Object.keys(results).filter((k) => k.includes('/'));
  check('a destination list for a stop FUTÁR does not know, or after a request the integration did not send, is whole; a BKK timeout is not',
    gtfs.length === 6 && gtfs.every((k) => results[k].dests === 'v' && !results[k].partial)
    && asked.join() === 'BKK_F00001,BKK_F00001'
    && results.badRequest.dests === 'v' && !results.badRequest.partial && results.blip.partial,
    JSON.stringify({ asked, results }));
}

/* A planner on a Volán stop, FUTÁR answering errors for any stop: its
   list is the GTFS one, and ten minutes of hass updates ask FUTÁR nothing. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard, fetch: Lib.fetch,
    volanReachableDests: Lib.volanReachableDests, cityOpId: Lib.cityOpId,
  };
  const realNow = Date.now;
  const t0 = realNow();
  let now = t0;
  Date.now = () => now;
  const asked = [];
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    Lib.cityOpId = () => '';
    Lib.volanReachableDests = async () => ({ dests: [{ key: 'szekesfehervar', name: 'Székesfehérvár' }], destRoutes: {} });
    Lib.fetch = async (_key, _path, params) => {
      asked.push(params && params.stopId);
      throw Lib._integrationError('futar_unavailable', 'status NOT_FOUND');
    };
    pc.setConfig({ language: 'hu', stopId: 'volan_12345', stopName: 'Bicske, autóbusz-állomás' });
    pc._ctx.indexes = () => R7_IX;
    document.body.appendChild(pc);
    const hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    pc.hass = hass;
    await settleTicks(12);
    const first = { dests: pc._dests.map((d) => d.key).join(), failedAt: pc._destsFailedAt };
    for (let s = 5; s <= 600; s += 5) {
      now = t0 + s * 1000;
      pc.hass = Object.assign({}, hass);
      await settleTicks();
    }
    check('a planner on a Volán stop offers its GTFS destinations and asks FUTÁR nothing over ten minutes of hass updates',
      first.dests === 'szekesfehervar' && !first.failedAt && asked.length === 0,
      JSON.stringify({ first, asked }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A planner on a BKK stop whose FUTÁR part keeps failing with a blip: the
   list loads again 30 s later, then after twice as long each time, and
   stops after DEST_RETRIES (6) retries; a new origin starts over. */
{
  const keep = {
    nextBoard: Lib.nextBoard, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    reachableDests: Lib.reachableDests,
  };
  const realNow = Date.now;
  const t0 = realNow();
  let now = t0;
  Date.now = () => now;
  const at = [];
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  try {
    Lib.nextBoard = async () => {};
    Lib.apiKeyFromDashboard = async () => '';
    Lib.reachableDests = async (_ix, _k, _c, stop) => {
      at.push([stop.id, Math.round((now - t0) / 1000)]);
      return { dests: [{ key: 'v', name: 'V' }], destRoutes: {}, partial: true };
    };
    pc.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A' });
    document.body.appendChild(pc);
    const hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    pc.hass = hass;
    await settleTicks();
    for (let s = 10; s <= 7200; s += 10) {
      now = t0 + s * 1000;
      pc.hass = Object.assign({}, hass);
      await settleTicks();
    }
    const offered = pc._dests.map((d) => d.key).join();
    const before = at.length;
    pc._pickOrigin({ id: 'BKK_F00002', name: 'B' });
    await settleTicks();
    now += 31 * 1000;
    pc.hass = Object.assign({}, hass);
    await settleTicks();
    const secs = at.filter(([id]) => id === 'BKK_F00001').map(([, s]) => s);
    const fresh = at.slice(before).map(([id]) => id);
    check('a planner list whose FUTÁR part keeps failing loads again after 30, 60, 120 … s and stops after six retries; a new origin starts over',
      secs.join() === '0,30,90,210,450,930,1890' && offered === 'v'
      && fresh.join() === 'BKK_F00002,BKK_F00002',
      JSON.stringify({ secs, offered, fresh }));
  } finally {
    Date.now = realNow;
    pc.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor on a Volán stop, FUTÁR answering errors for any stop: the
   GTFS list is whole, nothing reloads it, FUTÁR is not asked. */
{
  const keep = {
    fetch: Lib.fetch, apiKeyFromDashboard: Lib.apiKeyFromDashboard,
    volanReachableDests: Lib.volanReachableDests,
  };
  const realNow = Date.now;
  const t0 = realNow();
  let now = t0;
  Date.now = () => now;
  let asked = 0;
  const ed = document.createElement('hungarian-transport-card-editor');
  try {
    Lib.apiKeyFromDashboard = async () => '';
    Lib.volanReachableDests = async () => ({ dests: [{ key: 'szekesfehervar', name: 'Székesfehérvár' }, { key: 'tata', name: 'Tata' }], destRoutes: {} });
    Lib.fetch = async (_key, path) => {
      if (!String(path).startsWith('arrivals')) return { data: {} };
      asked += 1;
      throw Lib._integrationError('futar_unavailable', 'status NOT_FOUND');
    };
    document.body.appendChild(ed);
    const hass = { states: {}, language: 'hu', services: { hungarian_transport: { futar: {} } }, connection: {} };
    ed.hass = hass;
    ed.setConfig({ type: 'custom:hungarian-transport-card', volan: true, language: 'hu', stopId: 'volan_12345', stopName: 'Bicske' });
    await settleTicks(12);
    const first = { dests: ed._dests.map((d) => d.key).join(), partialAt: ed._loadedPartialAt };
    for (let s = 5; s <= 600; s += 5) {
      now = t0 + s * 1000;
      ed.hass = Object.assign({}, hass);
      await settleTicks();
    }
    check('an editor on a Volán stop offers its GTFS destinations as a whole list and asks FUTÁR nothing over ten minutes of hass updates',
      first.dests === 'szekesfehervar,tata' && !first.partialAt && asked === 0,
      JSON.stringify({ first, asked }));
  } finally {
    Date.now = realNow;
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* The editor's partial list for a BKK stop: a reload keeps the list on
   screen (no loading hint), the wait doubles each time, and it stops after
   DEST_RETRIES (6) retries. */
{
  const keep = { reachableDests: Lib.reachableDests };
  const realNow = Date.now;
  const t0 = realNow();
  let now = t0;
  Date.now = () => now;
  const at = [];
  let release = null;
  let hintSeen = 0;
  let listSeen = 0;
  const ed = document.createElement('hungarian-transport-card-editor');
  try {
    Lib.reachableDests = () => {
      at.push(Math.round((now - t0) / 1000));
      const out = { dests: [{ key: 'v', name: 'V' }, { key: 'w', name: 'W' }], destRoutes: {}, partial: true };
      if (at.length === 1) return Promise.resolve(out);
      return new Promise((r) => { release = () => r(out); });
    };
    document.body.appendChild(ed);
    const hass = { states: {}, language: 'hu' };
    ed.hass = hass;
    ed._probeKey = () => {};
    ed._canLoadDests = () => true;
    ed.setConfig({ language: 'hu', stopId: 'BKK_F00001', stopName: 'A' });
    await settleTicks();
    ed._el('dq').focus();
    const loadingText = i18nT('hu', 'destLoading');
    for (let s = 10; s <= 7200; s += 10) {
      now = t0 + s * 1000;
      ed.hass = Object.assign({}, hass);
      await settleTicks();
      if (release) {
        const box = ed._el('destHits').textContent;
        if (box.includes(loadingText)) hintSeen += 1;
        if (box.includes('V') && box.includes('W')) listSeen += 1;
        const r = release;
        release = null;
        r();
        await settleTicks();
      }
    }
    check('an editor partial list stays on screen while it loads again, after 30, 60, 120 … s, and stops after six retries',
      at.join() === '0,30,90,210,450,930,1890' && hintSeen === 0 && listSeen === 6,
      JSON.stringify({ at, hintSeen, listSeen }));
  } finally {
    Date.now = realNow;
    ed.remove();
    Object.assign(Lib, keep);
    Lib._hass = null;
  }
}

/* A keyboard user on the board: a poll that only moved the countdowns on
   leaves the table alone, one that changed a row gives the same control of
   the same departure the focus back, and nothing else ever takes it. */
{
  const realNow = Date.now;
  const t0 = Math.floor(realNow() / 1000);
  const c = document.createElement('hungarian-transport-card');
  c._reloadSafe = () => {};
  document.body.appendChild(c);
  try {
    c.setConfig({ language: 'hu', stopId: 'BKK_F1', stopName: 'A', destKey: 'b', destName: 'B' });
    const row = (n, more) => Object.assign({
      label: String(n), headsign: 'B', tripId: 'BKK_' + n, depTs: t0 + n * 300, schedTs: t0 + n * 300,
      attime: '10:0' + n, predicted_attime: '10:0' + n, wheelchair: true, bikesAllowed: true, delay: 0,
    }, more);
    const q = (sel) => c.shadowRoot.querySelector(sel);
    const on = () => {
      const el = c.shadowRoot.activeElement;
      return el ? `${el.closest('tr').querySelector('.badge').textContent}:${el.dataset.tip || el.className}` : 'none';
    };
    const poll = (rows) => { c._rows = rows; c._paint(); };
    poll([row(1), row(2), row(3)]);
    const table = q('table');
    q('tr[data-row-index="1"] .map-open').focus();
    /* The tick moved a countdown, then the poll brings the same rows. */
    Date.now = () => (t0 + 70) * 1000;
    c._tickPaint();
    poll([row(1), row(2), row(3)]);
    const same = q('table') === table && on();
    /* The countdown moves on with no tick between two polls. */
    Date.now = () => (t0 + 140) * 1000;
    poll([row(1), row(2), row(3)]);
    const cds = [...c.shadowRoot.querySelectorAll('.cd')].map((el) => el.textContent).join();
    check('a poll that only moves the countdowns on keeps the table and the focus',
      same === '2:map-open' && q('table') === table && on() === '2:map-open' && cds === '3 perc,8 perc,13 perc',
      JSON.stringify({ same, now: on(), cds, table: q('table') === table }));
    /* A delay, and the first departure leaves: the row has a new index. */
    poll([row(2, { delay: 120, predicted_attime: '10:04' }), row(3)]);
    const delayed = on();
    q('tr[data-row-index="1"] .picto[data-tip="Kerékpár szállítható"]').focus();
    poll([row(2), row(3, { platform: '5' })]);
    const picto = on();
    check('a poll that changes the rows gives the focus back to the same control of the same departure',
      delayed === '2:map-open' && picto === '3:Kerékpár szállítható', JSON.stringify({ delayed, picto }));
    poll([row(2)]);
    const gone = on();
    q('.map-open').blur();
    poll([row(2, { delay: 60 }), row(4)]);
    check('a repaint takes no focus: not when the departure is gone, nor when the focus was elsewhere',
      gone === 'none' && on() === 'none', JSON.stringify({ gone, now: on() }));
  } finally {
    Date.now = realNow;
    c.remove();
  }
}

/* A card of a fixed height is a scroll box: a pictogram's bubble lies over
   the card, not in it, under its icon and inside the card's width. */
{
  const at = Math.floor(Date.now() / 1000) + 600;
  const c = document.createElement('hungarian-transport-card');
  c._reloadSafe = () => {};
  document.body.appendChild(c);
  try {
    const cfg = { language: 'hu', stopId: 'BKK_F1', stopName: 'A', destKey: 'b', destName: 'B' };
    const box = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
    const paint = (more) => {
      c._rows = [Object.assign({ label: '9', headsign: 'B', tripId: 'BKK_9', depTs: at, attime: '10:00', wheelchair: true }, more)];
      c._paint();
      c.shadowRoot.querySelector('.picto').getBoundingClientRect = box(300, 170, 16, 16);
    };
    const tip = () => c.shadowRoot.querySelector('.tip');
    c.getBoundingClientRect = box(20, 10, 320, 184);
    c.setConfig(Object.assign({}, cfg, { grid_options: { rows: 3 } }));
    Object.defineProperty(tip() || {}, 'offsetWidth', { value: 200 });
    /* jsdom matches no :focus-visible in a shadow tree. */
    const body = c.shadowRoot.querySelector('.body');
    const find = body.querySelector.bind(body);
    body.querySelector = (sel) => (sel === '.picto:focus-visible'
      ? find('.picto') === c.shadowRoot.activeElement && find('.picto') : find(sel));
    paint();
    const idle = !tip() || tip().hidden;
    c.shadowRoot.querySelector('.picto').focus();
    const on = tip() && [tip().hidden, tip().textContent, tip().style.left, tip().style.top, tip().style.getPropertyValue('--at')].join();
    check('the tooltip of a card with a fixed row count lies over the card, not in its scroll box',
      idle && on === 'false,Akadálymentes, alacsonypadlós jármű,108px,183px,180px' && !c.shadowRoot.querySelector('ha-card').contains(tip()),
      JSON.stringify({ idle, on }));
    /* The icon scrolled out of the card, the focus gone, and no row count. */
    const hidden = () => !tip() || tip().hidden;
    c.shadowRoot.querySelector('.picto').getBoundingClientRect = box(300, 200, 16, 16);
    c.shadowRoot.querySelector('ha-card').dispatchEvent(new window.Event('scroll'));
    const seen = [hidden()];
    c.shadowRoot.querySelector('.picto').getBoundingClientRect = box(300, 170, 16, 16);
    c.shadowRoot.querySelector('ha-card').dispatchEvent(new window.Event('scroll'));
    seen.push(hidden());
    c.shadowRoot.querySelector('.picto').blur();
    seen.push(hidden());
    c.setConfig(cfg);
    c.shadowRoot.querySelector('.picto').focus();
    seen.push(hidden());
    const css = c.shadowRoot.querySelector('style').textContent;
    check('that tooltip goes with its pictogram, and a card of its own height keeps the one on the icon',
      seen.join() === 'true,false,true,true'
        && /:host\(\[fit-rows\]\) \.picto::after, :host\(\[fit-rows\]\) \.picto::before \{ display: none; \}/.test(css), seen.join());
  } finally {
    c.remove();
  }
}

/* A pick by keyboard does not drop the focus to the page: a chip that stays
   keeps it, a hit that goes with its list hands it on. */
{
  const keep = { reachableDests: Lib.reachableDests, searchStops: Lib.searchStops, searchPlannerStops: Lib.searchPlannerStops };
  const a = { id: 'BKK_F00001', name: 'Alsó tér', lat: 47.5, lon: 19 };
  const b = { id: 'BKK_F00002', key: 'felso ter', name: 'Felső tér' };
  Lib.searchStops = async () => [a];
  Lib.searchPlannerStops = async () => [a];
  Lib.reachableDests = async () => ({ dests: [b], destRoutes: { 'felso ter': ['BKK_1'] } });
  const ed = document.createElement('hungarian-transport-card-editor');
  const pc = document.createElement('hungarian-transit-stop-card-plan');
  document.body.append(ed, pc);
  try {
    const hass = { states: {}, language: 'hu', services: {} };
    ed.hass = hass;
    ed._probeKey = () => {};
    ed._canLoadDests = () => true;
    ed._hasFutar = () => true;
    ed.addEventListener('config-changed', (ev) => ed.setConfig(ev.detail.config));
    ed.setConfig({ language: 'hu', minutesAfter: 45, favorites: [a, { id: 'BKK_F00003', name: 'Kedvenc' }] });
    const at = () => {
      const el = ed.querySelector(':focus');
      return el ? el.id || el.textContent : 'none';
    };
    const press = (sel) => { const el = ed.querySelector(sel); el.focus(); el.click(); return at(); };
    check('a favourite picked in the editor goes on to the destination',
      press('#fav .chip:nth-child(2)') === 'dq' && ed._config.stopId === 'BKK_F00003' && !ed._el('fav').childElementCount, at());
    await settleTicks();
    const cleared = press('#qClear');
    check('the cross drops the origin and opens its field again',
      cleared === 'q' && ed._config.stopId === '' && ed._el('q').value === '' && ed._el('qClear').hidden
      && ed._el('fav').childElementCount === 2, JSON.stringify([cleared, ed._config]));
    await ed._search('alsó', 'origin');
    const key = (k, init) => {
      ed.querySelector(':focus').dispatchEvent(new window.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, init)));
      return !!ed.querySelector('#hits .hit:focus') || at();
    };
    check('arrows and Tab walk between a stop field and its hits, Escape leaves them',
      [key('ArrowDown'), key('ArrowUp'), key('Tab'), key('Tab', { shiftKey: true }), key('ArrowDown'), key('Escape')].join() === 'true,q,true,q,true,q'
      && !ed._el('hits').childElementCount, at());
    await ed._search('alsó', 'origin');
    const hits = [press('#hits .hit')];
    await settleTicks();
    hits.push(press('#destHits .hit'));
    check('a hit picked by keyboard hands the focus on',
      hits.join() === 'dq,dqClear' && ed._config.destName === 'Felső tér' && ed._el('dq').value === 'Felső tér', JSON.stringify(hits));
    check('the crosses name the stop they drop',
      ed._el('dqClear').getAttribute('aria-label').includes('Felső tér') && !ed._el('qClear').getAttribute('aria-label').includes('Felső tér'),
      ed._el('dqClear').getAttribute('aria-label'));
    const field = ed._el('dq');
    field.focus();
    field.click();
    const open = ed._el('destHits').childElementCount;
    field.value = 'valami';
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    check('Escape closes the list and puts the picked name back',
      open === 1 && !ed._el('destHits').childElementCount && field.value === 'Felső tér' && ed._config.destName === 'Felső tér', field.value);

    pc.hass = hass;
    pc._reloadSafe = () => {};
    pc._hasFutar = () => true;
    pc.setConfig({ language: 'hu' });
    await settleTicks();
    const inCard = () => {
      const el = pc.shadowRoot.activeElement;
      return el ? el.id || el.getAttribute('data-act') || el.textContent : 'none';
    };
    /* detail: 0 from the keyboard, 1 from a tap. */
    const pick = async (sel, detail) => {
      const el = pc.shadowRoot.querySelector(sel);
      el.focus();
      el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, composed: true, detail }));
      const now = inCard();
      await settleTicks();
      return now;
    };
    const run = async (detail) => {
      pc._resetPlan();
      await pc._searchOrigin('alsó');
      return [await pick('#phits .hit', detail), await pick('#pdhits .hit', detail)].join();
    };
    const byKey = await run(0);
    const byTap = await run(1);
    check('a planner pick by keyboard goes on at the next step, a tap opens no on-screen keyboard',
      byKey === 'pdq,edit' && byTap === 'none,none' && pc._config.destName === 'Felső tér', JSON.stringify({ byKey, byTap }));
    pc._resetPlan();
    pc._historyList = [a];
    pc._paintFav();
    const fav = pc.shadowRoot.querySelector('.suggest-stop');
    if (fav) fav.focus();
    pc._syncPickerLabels();
    check('a repaint of the pickers keeps the focus on a suggested stop',
      !!fav && pc.shadowRoot.activeElement === fav, String(!!fav));
  } finally {
    ed.remove();
    pc.remove();
    Object.assign(Lib, keep);
  }
}

process.exit(failed ? 1 : 0);
