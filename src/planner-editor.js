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

  /* The ticket and the table show itineraries here, not departures. */
  _designHint(design) {
    return { [DESIGN_TICKET]: 'designTicketPlan', [DESIGN_TABLE]: 'designTablePlan' }[design] || super._designHint(design);
  }

  /* The planner's table draws the open itinerary's map too. */
  _designHasMap(design) { return design !== DESIGN_TIMES; }

  /* Nor are its stops the editor's to look up. */
  async _adoptNamedStops() {}

  /* Origin, destination and look-ahead are picked on the planner card itself
     (its fields and its "3 h" select), so the editor does not offer them. A
     YAML stopId/destName/minutesAfter still sets the pair and look-ahead the
     card opens with. The walk is the departure card's: an itinerary has its
     own. And a picked pair is the planner's title, with no room for badges.
     What is left is the looks: open from the start. */
  _build() {
    super._build();
    ['modeSwitches', 'cityWrap', 'pair', 'hits', 'destHits', 'fav', 'whenRow', 'badgesWrap'].forEach((id) => {
      this._el(id).classList.add('off');
    });
    this._el('looks').open = true;
  }
}
