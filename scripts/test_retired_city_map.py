#!/usr/bin/env python3
"""Where the stops of a retired city feed go: scripts/retired_city_map.py.
How stop names are compared, both kinds of index file, which new stop an old
one is paired with (its namesake before a nearer stop, the distance limits,
none at all), and the module it writes, read back. That every stop the
shipped src/retired-cities.js names exists is in test-board.mjs. No network."""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import re
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import retired_city_map as rc  # noqa: E402

failed = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


PREFIX = "Székesfehérvár, "
check("names are compared without case, accents, punctuation, slash spacing and the town prefix",
      rc.fold("Székesfehérvár, Berényi út / Tompa M. utca", PREFIX) == rc.fold("BERÉNYI ÚT/Tompa M utca")
      == "berenyi ut/tompa m utca", rc.fold("Székesfehérvár, Berényi út / Tompa M. utca", PREFIX))
check("the town's name inside a stop's own name stays",
      rc.fold("Székesfehérvár vasútállomás", PREFIX) == "szekesfehervar vasutallomas")
check("0.001 degree of latitude is about 111 m, of longitude less so far north",
      110 < rc.metres((47.0, 18.0), (47.001, 18.0)) < 112 and 75 < rc.metres((47.0, 18.0), (47.0, 18.001)) < 77)

LAT, LON = 4719000, 1841000  # 1e-5 degrees; 100 of latitude are 111 m
STOPS = [
    # id, name, operator (0 old, 1 new, 2 another city), metres north
    ("old:A", "Fő tér", 0, 0),
    ("new:near", PREFIX + "Piac", 1, 30),
    ("new:named", PREFIX + "Fő tér", 1, 140),
    ("old:B", "Tóvárosi lakónegyed", 0, 5000),
    ("new:typo", PREFIX + "Tóvárosi lakóngyed", 1, 5060),
    ("other:B", "Tóvárosi lakónegyed", 2, 5000),
    ("old:C", "Vásártér", 0, 9000),
    ("new:far", PREFIX + "Vásártér", 1, 9170),
    ("old:D", "Fő tér", 0, 200),
]
IDX = {
    "o": [["old", "Old"], ["new", "New"], ["other", "Other"]],
    "s": [[sid, name, "", op] for sid, name, op, _m in STOPS],
    "g": [v for *_x, m in STOPS for v in (LAT + round(m / 1.11195), LON)],
}
with contextlib.redirect_stderr(io.StringIO()) as said:
    pairs = rc.pair(IDX, "old", "new", PREFIX)
to = {k: STOPS[j][0] for k, j in pairs.items()}
check("a stop goes to its namesake, even past a nearer stop of another name", to.get("A") == "new:named", to)
check("a name spelled otherwise goes to the nearest stop, never to another city's", to.get("B") == "new:typo", to)
check("two old stops may share a new one", to.get("D") == "new:named", to)
check("a stop with nothing near stays out, with a warning",
      "C" not in to and "old:C" in said.getvalue() and said.getvalue().count("warn") == 1, (to, said.getvalue()))
try:
    rc.pair(IDX, "old", "gone", PREFIX)
    refused = False
except SystemExit:
    refused = True
check("an index without both feeds is refused", refused)

text = rc.render(IDX, {"old": ("new", pairs)})
body = text[text.index("= {") + 2:].rstrip().rstrip(";")
table = json.loads(re.sub(r",(\s*[}\]])", r"\1", re.sub(r"\b(into|to|from):", r'"\1":', body)))
check("the module lists each new stop once, without the feed's prefix, and points the old ones at it",
      table == {"old": {"into": "new",
                        "to": [["named", PREFIX + "Fő tér", round(47.19 + 0.00126, 5), 18.41],
                               ["typo", PREFIX + "Tóvárosi lakóngyed", round(47.19 + 0.04551, 5), 18.41]],
                        "from": {"A": 0, "B": 1, "D": 0}}}, table)
shipped = rc.OUT.read_text(encoding="utf-8")
check("the shipped table has the header this script writes",
      shipped.startswith(text[:text.index("  \"old\"")]), shipped[:200])

with tempfile.TemporaryDirectory() as tmp:
    packed = gzip.compress(json.dumps(IDX).encode())
    plain = Path(tmp) / "city-index.json.gz"
    plain.write_bytes(packed)
    release = Path(tmp) / "hungarian-transport.zip"
    with zipfile.ZipFile(release, "w") as zf:
        zf.writestr("www/city-index.json.gz", packed)
    check("the index is read from its own file and from a release's zip",
          rc.load_index(plain) == IDX and rc.load_index(release) == IDX)

if failed:
    print(f"{failed} failed")
    sys.exit(1)
print("Retired city table tests passed")
