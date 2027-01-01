import { contrastRatio, rgbOf } from './lib/contrast.js';

/* Operator looks for the cards, measured on each operator's own passenger
   site (CSS custom properties, header, buttons, footer, logo) on
   2026-12-03. A theme tints the card's
   title band and colours the card's accents (buttons, focus rings, the open
   itinerary, the badge fallback); the card background, text and status
   colours stay Home Assistant's. --primary-color is left alone: an accent
   fill gets --ht-accent with a label in black or white, whichever reads
   better, and accent text and rings a mix of the accent with the HA text
   colour that reads at 4.5:1 on Home Assistant's light and dark cards.

   brand: tint and rule of the title band; stripe: rule colour when it
   differs from brand; accent: buttons, rings and accent text. */
export const THEMES = {
  bkk: { name: 'BKK', brand: '#4C0E5F', accent: '#005FA8' },
  mav: { name: 'MÁV', brand: '#0057BE', stripe: '#FFD400', accent: '#0057BE' },
  /* volanbusz.hu now redirects to mavcsoport.hu; the Volán look lives on in
     MÁV's town-network pages (helyimenetrend.mavcsoport.hu): coach yellow
     (buttons too, with a dark label). */
  volan: { name: 'Volán', brand: '#F6AC00', accent: '#F6AC00' },
  mvk: { name: 'MVK Miskolc', brand: '#22365A', stripe: '#76B72A', accent: '#548E26' },
  szkt: { name: 'SZKT Szeged', brand: '#062048', stripe: '#006EB6', accent: '#1F5B93' },
  tuke: { name: 'Tüke Busz Pécs', brand: '#2A785B', stripe: '#7EB526', accent: '#2A785B' },
  vbusz: { name: 'V-Busz Veszprém', brand: '#781D7D', accent: '#9D3293' },
  blaguss: { name: 'Blaguss Szombathely', brand: '#B31414', accent: '#087DC2' },
  bahart: { name: 'Bahart', brand: '#20395B', stripe: '#1BA0C6', accent: '#20395B' },
  kisvasut: { name: 'Kecskeméti Kisvasút', brand: '#002060', stripe: '#D5AA00', accent: '#9F0000' },
  thury: { name: 'Thury-Busz Várpalota', brand: '#971A1A', accent: '#971A1A' },
  homm: { name: 'HOMM Budaörs', brand: '#03935A', accent: '#03935A' },
  paksbusz: { name: 'Paksbusz', brand: '#647A27', stripe: '#9BC31C', accent: '#647A27' },
  tbusz: { name: 'T-Busz Tatabánya', brand: '#1887B0', accent: '#B91D48' },
  dkv: { name: 'DKV Debrecen', brand: '#7CB74E', accent: '#7CB74E' },
  kaposbusz: { name: 'Kaposbusz Kaposvár', brand: '#6E0A11', accent: '#A10000' },
  /* Székesfehérvár's town network has no site of its own: the colour is
     the city's own journey planner (szekesfehervar.realcity.io). */
  fehervar: { name: 'Székesfehérvár', brand: '#1D326B', accent: '#1D326B' },
  bkv: { name: 'BKV', brand: '#00316F', accent: '#0C8280' },
  dunakomp: { name: 'Dunakomp', brand: '#092F57', stripe: '#00BAB4', accent: '#092F57' },
};

/* `ha` keeps the Home Assistant theme, `operator` picks the theme of the
   card's own data source. Both come first in the editor. */
export const THEME_DEFAULT = 'ha';
export const THEME_OPERATOR = 'operator';
export const THEME_IDS = [THEME_DEFAULT, THEME_OPERATOR].concat(Object.keys(THEMES));

/* City feed key (city index `o`) → theme. Volánbusz's town networks are
   `volan-<town>`; feeds with no reachable site of their own get none. */
const CITY_THEMES = {
  miskolc: 'mvk', szeged: 'szkt', pecs: 'tuke', veszprem: 'vbusz',
  szombathely: 'blaguss', bahart: 'bahart', 'kecskemet-kisvasut': 'kisvasut',
  varpalota: 'thury', budaors: 'homm', paks: 'paksbusz',
  tatabanya: 'tbusz', debrecen: 'dkv', kaposvar: 'kaposbusz',
  'budapest-siklo': 'bkv', 'budapest-libego': 'bkv', 'dunakeszi-komp': 'dunakomp',
  'budapest-villamos-kiallas': 'bkv', 'balaton-komp': 'bahart',
  /* Székesfehérvár's buses are not the Volán coach yellow but the city's
     blue, also for the menetbrand feed key it replaced (retired-cities.js). */
  'volan-szekesfehervar': 'fehervar', szekesfehervar: 'fehervar',
};

export function operatorTheme(mode, city) {
  if (mode === 'bkk') return 'bkk';
  if (mode === 'mav') return 'mav';
  if (mode === 'volan') return 'volan';
  if (mode !== 'helyi') return '';
  const key = String(city || '');
  if (Object.prototype.hasOwnProperty.call(CITY_THEMES, key)) return CITY_THEMES[key];
  return key.startsWith('volan-') ? 'volan' : '';
}

/* YAML may spell an id in any case (`BKK`); only the table's own keys
   count, not Object.prototype's (`constructor`, `__proto__`). */
export function themeKey(id) {
  return String(id == null ? '' : id).trim().toLowerCase();
}

function knownTheme(key) {
  return Object.prototype.hasOwnProperty.call(THEMES, key);
}

/* color-mix(in srgb, a pct%, b), rounded to 8 bits. */
function mixRgb(a, b, pct) {
  const x = rgbOf(a);
  const y = rgbOf(b);
  return x.map((v, i) => Math.round((v * pct + y[i] * (100 - pct)) / 100));
}

/* The title band's share of the brand colour, and the guard for rules that
   need color-mix() (older iOS / Companion WebViews lack it). */
export const THEME_TINT_PCT = 15;
export const MIX_SUPPORTS = '@supports (color: color-mix(in srgb, red 50%, blue))';

/* Home Assistant's default card background and text colours. */
const HA_LIGHT = { bg: '#ffffff', text: '#212121' };
const HA_DARK = { bg: '#1c1c1c', text: '#e1e1e1' };
const TEXT_TARGET = 4.6; // 4.5:1 plus a little for other renderers' rounding
const RING_TARGET = 3;

/* Black or white, whichever reads better on the accent fill. */
function accentInk(accent) {
  return contrastRatio(accent, '#ffffff') >= contrastRatio(accent, '#000000') ? '#FFFFFF' : '#000000';
}

/* The largest share of the accent (in 5 % steps) that, mixed with the HA
   text colour, still reads as text on the card and as a ring on the title
   band in both default modes: a light mode keeps a darkened accent, a dark
   mode gets a lightened one. */
function accentTextPct(theme) {
  for (let pct = 100; pct > 0; pct -= 5) {
    const ok = [HA_LIGHT, HA_DARK].every((m) => {
      const c = mixRgb(theme.accent, m.text, pct);
      const band = mixRgb(theme.brand, m.bg, THEME_TINT_PCT);
      return contrastRatio(c, m.bg) >= TEXT_TARGET && contrastRatio(c, band) >= RING_TARGET;
    });
    if (ok) return pct;
  }
  return 0;
}

/* The theme to paint, or null for Home Assistant's own look. An unknown id
   (a typo in YAML, a theme dropped later) falls back to Home Assistant's. */
export function resolveTheme(id, mode, city) {
  const want = themeKey(id);
  const key = want === THEME_OPERATOR ? operatorTheme(mode, city) : want;
  if (!knownTheme(key)) return null;
  const theme = Object.assign({ id: key }, THEMES[key]);
  theme.ink = accentInk(theme.accent);
  theme.textPct = accentTextPct(theme);
  return theme;
}

/* Custom properties the theme sets on the card's host. */
export const THEME_VAR_KEYS = ['--ht-accent', '--ht-accent-ink', '--ht-accent-text', '--ht-brand', '--ht-brand-stripe'];

/* Custom properties set on the card's host, inherited by the shadow tree.
   --ht-accent-text resolves var(--primary-text-color) on the host, so it
   follows a light or dark HA theme. */
export function themeVars(theme) {
  if (!theme) return '';
  return `--ht-accent:${theme.accent};--ht-accent-ink:${theme.ink};`
    + `--ht-accent-text:color-mix(in srgb, ${theme.accent} ${theme.textPct}%, var(--primary-text-color, ${HA_LIGHT.text}));`
    + `--ht-brand:${theme.brand};--ht-brand-stripe:${theme.stripe || theme.brand};`;
}

/* Status and accent colours as the cards paint them. Home Assistant's own
   are too pale for small text and for white on them, so each is mixed with
   the text colour (or black, under white) as far as it takes to read on the
   default light and dark cards: text at 4.5:1, also on a tint of itself and
   on a striped row, icons at 3:1. An old WebView without color-mix() gets
   the plain ones. `sel` is the root of the tree that uses them: the card,
   and a window over the page, which does not inherit from the card.

   --ht-late, --ht-early: text; --ht-alarm: a fill under white text;
   --ht-warn: an icon; --ht-ac: accent text, focus rings, outlines;
   --ht-fill, --ht-fill-ink: a filled button and its label. */
export const inkVars = (sel) => `
  ${sel} {
    --ht-late: var(--error-color, #db4437);
    --ht-early: var(--success-color, #43a047);
    --ht-alarm: var(--error-color, #db4437);
    --ht-warn: var(--warning-color, #ffa600);
    --ht-fill: var(--primary-color, #009ac7);
    --ht-fill-ink: var(--text-primary-color, #fff);
    --ht-ac: var(--primary-color, #009ac7);
  }
  ${MIX_SUPPORTS} {
    ${sel} {
      --ht-late: color-mix(in srgb, var(--error-color, #db4437) 65%, var(--primary-text-color, #141414));
      --ht-early: color-mix(in srgb, var(--success-color, #43a047) 70%, var(--primary-text-color, #141414));
      --ht-alarm: color-mix(in srgb, var(--error-color, #db4437) 85%, #000);
      --ht-warn: color-mix(in srgb, var(--warning-color, #ffa600) 65%, var(--primary-text-color, #141414));
      --ht-fill: color-mix(in srgb, var(--primary-color, #009ac7) 80%, #000);
      --ht-ac: color-mix(in srgb, var(--primary-color, #009ac7) 65%, var(--primary-text-color, #141414));
    }
  }
  /* Away from the label's colour, which a theme may make dark. */
  @supports (color: rgb(from red calc(255 - r) g b)) {
    ${sel} {
      --ht-fill: color-mix(in srgb, var(--primary-color, #009ac7) 80%,
        rgb(from var(--text-primary-color, #fff) calc(255 - r) calc(255 - g) calc(255 - b)));
    }
  }
`;

/* The title sits on a tint of the brand colour over the card's own
   background, so the band moves with the HA theme (a light tint on light
   cards, a dark one on dark cards) and the title keeps the theme's text
   colour. The brand colour itself is the rule under it. --ht-band-* is the
   card's .wrap padding, so the band reaches the corners.

   A theme replaces the accents of inkVars() with its own. A WebView
   without color-mix() gets plain colours first: a neutral band and accent
   text in the HA text colour. */
export const THEME_CSS = `${inkVars('ha-card')}
  ha-card.themed {
    --ht-fill: var(--ht-accent);
    --ht-fill-ink: var(--ht-accent-ink);
    --ht-ac: var(--primary-text-color);
  }
  ha-card.themed .head {
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.12));
    color: var(--primary-text-color);
    margin: calc(-1 * var(--ht-band-top, 10px)) calc(-1 * var(--ht-band-side, 12px)) 9px;
    padding: 9px var(--ht-band-side, 12px) 8px;
    border-bottom: 2px solid var(--ht-brand-stripe);
    border-radius: var(--ha-card-border-radius, 12px) var(--ha-card-border-radius, 12px) 0 0;
  }
  ${MIX_SUPPORTS} {
    ha-card.themed { --ht-ac: var(--ht-accent-text); }
    ha-card.themed .head {
      background: color-mix(in srgb, var(--ht-brand) ${THEME_TINT_PCT}%, var(--card-background-color, #fff));
    }
  }
`;
