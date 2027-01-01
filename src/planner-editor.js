import { BKKHopCardEditor } from './editor.js';
import { THEME_IDS, THEME_OPERATOR } from './themes.js';
import { DESIGN_COUPONS, DESIGN_TABLE, DESIGN_TICKET, DESIGN_TIMES } from './ticket.js';

export class BKKPlannerCardEditor extends BKKHopCardEditor {
  _mode() { return 'all'; }

  /* The planner's pair changes in the card itself: an "A → B" name baked
     in here would be wrong after the first pick there. Its title is its own. */
  _autoName() { return false; }

  /* The planner spans every operator, so `operator` would keep Home
     Assistant's look there: it is not offered (a YAML `operator` shows as
     the HA theme). */
  _themeIds() {
    return THEME_IDS.filter((id) => id !== THEME_OPERATOR);
  }

  _designIds() { return [DESIGN_TICKET, DESIGN_COUPONS, DESIGN_TIMES, DESIGN_TABLE]; }

  _designHint() { return 'designHintPlanner'; }

  /* The planner's table draws the open itinerary's map too. */
  _designHasMap(design) { return design !== DESIGN_TIMES; }

  /* Nor are its stops the editor's to look up. */
  async _adoptNamedStops() {}

  setConfig(config) {
    super.setConfig(config);
    this._hideModeControls();
  }

  _hideModeControls() {
    const row = this._el('modeSwitches');
    if (row) row.style.display = 'none';
    const city = this._el('cityWrap');
    if (city) city.style.display = 'none';
    /* A picked pair is the planner's title: it has no room for line badges. */
    const hb = this._el('headerBadges');
    const hbRow = hb && hb.closest('label');
    if (hbRow) hbRow.style.display = 'none';
    /* Origin, destination and look-ahead are picked on the planner card
       itself (its fields and its "3 h" select), so the editor does not
       offer them. A YAML stopId/destName/minutesAfter still sets the pair
       and look-ahead the card opens with. The walk is the departure card's:
       an itinerary has its own. */
    ['modeSwitches', 'q', 'dq', 'minutesAfterChips', 'walkMinutesChips'].forEach((id) => {
      const el = this._el(id);
      const field = el && el.closest('.f');
      if (field) field.style.display = 'none';
    });
  }

  _syncMode() {
    super._syncMode();
    this._hideModeControls();
  }
}
