"""Constants for Hungarian transport."""

DOMAIN = "hungarian_transport"
SERVICE_ELVIRA_BETWEEN = "elvira_between"
SERVICE_FUTAR = "futar"
SERVICE_REALTIME = "realtime"
SERVICE_PLANNER_BOARD = "planner_board"
SERVICE_PLANNER_TRIP = "planner_trip"
SERVICE_GET_DEPARTURES = "get_departures"
SERVICE_REBUILD_MAV = "rebuild_mav_index"
SERVICE_BUBI_STATIONS = "bubi_stations"
SERVICE_BUBI_ADD_STATION = "bubi_add_station"
CONF_API_KEY = "api_key"
CONF_DAILY_MAV = "daily_mav_index"
DEFAULT_DAILY_MAV = True
# Update notifications (timetable_notify.py) and the daily check's time.
CONF_NOTIFY_UPDATES = "notify_updates"
DEFAULT_NOTIFY_UPDATES = False
CONF_NOTIFY_SERVICE = "notify_service"
CONF_DAILY_TIME = "daily_time"
DEFAULT_DAILY_TIME = "06:00:00"
# The daily MÁV index installs call the notification service too (otherwise
# only the persistent notification): MÁV publishes almost every day.
CONF_NOTIFY_DAILY = "notify_daily_installs"
DEFAULT_NOTIFY_DAILY = False
# The weekly Volán and city indexes from GitHub Pages (weekly_timetables.py).
CONF_PAGES_TIMETABLES = "pages_timetables"
DEFAULT_PAGES_TIMETABLES = True
# MÁV's journey planner, mavplusz.hu (mavplusz.py, mavplusz_board.py): the
# realtime hub's first source for the feeds marked "mavplusz", the first
# source of the Volán, city and MÁV cards' departure boards (planner_board.py)
# and the BKK boards' fallback while FUTÁR fails. Off: no request goes to it
# at all.
CONF_MAVPLUSZ = "mavplusz"
DEFAULT_MAVPLUSZ = True
# The Volán and city index schema this version's cards read: src/tags.js
# INDEX_SCHEMA and scripts/gtfs_compact.py INDEX_SCHEMA (kept equal by a test).
INDEX_SCHEMA = 29
