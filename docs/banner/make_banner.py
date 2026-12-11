"""Build the README banners (English and Hungarian, dark and light).

Every mark on the map is real data:
  - orange dots: every Volán coach stop (volan-index `g`), which traces the country;
  - blue lines: every MÁV rail shape (mav-index `p`, Google-encoded polylines);
  - green dots: every city-network stop (city-index `g`);
  - yellow ring: Budapest, for BKK (FUTÁR is live-only, so it has no index).

The indexes come from the published GitHub Pages site, the BKK line count from
routes.txt of the BKK public GTFS (read with HTTP Range requests, so the 70 MB
zip is not downloaded).

Usage: python3 docs/banner/make_banner.py
Writes docs/banner/banner-{en,hu}-{dark,light}.png (needs google-chrome).
"""
import csv
import gzip
import io
import json
import math
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAGES = "https://bator.github.io/hungarian-transport/"
BKK_GTFS = "https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip"
UA = {"User-Agent": "hungarian-transport-banner/1.0 (+https://github.com/bator/hungarian-transport)"}

W, H = 1600, 480
LAT0 = 47.2
KX = math.cos(math.radians(LAT0))


def fetch(url, headers=None, method=None):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})}, method=method)
    return urllib.request.urlopen(req, timeout=120)


def load_index(name):
    return json.loads(gzip.decompress(fetch(PAGES + name).read()))


def bkk_routes():
    """Count the routes in the BKK GTFS by reading only routes.txt."""
    def rng(a, b):
        return fetch(BKK_GTFS, {"Range": f"bytes={a}-{b}"}).read()

    size = int(fetch(BKK_GTFS, method="HEAD").headers["Content-Length"])
    tail = rng(max(0, size - 65536), size - 1)
    eocd = tail.rfind(b"PK\x05\x06")
    cd_size, cd_off = struct.unpack("<II", tail[eocd + 12:eocd + 20])
    cd = rng(cd_off, cd_off + cd_size - 1)
    i, entry = 0, None
    while i < len(cd):
        fields = struct.unpack("<IHHHHHHIIIHHHHHII", cd[i:i + 46])
        method, csize, nlen, xlen, clen, lho = fields[4], fields[8], fields[10], fields[11], fields[12], fields[16]
        if cd[i + 46:i + 46 + nlen] == b"routes.txt":
            entry = (method, csize, lho)
        i += 46 + nlen + xlen + clen
    if entry is None:
        raise SystemExit("routes.txt not found in the BKK GTFS")
    method, csize, lho = entry
    nlen, xlen = struct.unpack("<HH", rng(lho, lho + 29)[26:30])
    start = lho + 30 + nlen + xlen
    data = rng(start, start + csize - 1)
    raw = zlib.decompress(data, -15) if method == 8 else data
    return len(list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig")))))


def pairs(g):
    return [(g[i] / 1e5, g[i + 1] / 1e5) for i in range(0, len(g), 2)]


def decode(poly):
    pts, idx, lat, lon = [], 0, 0, 0
    while idx < len(poly):
        for which in (0, 1):
            shift = res = 0
            while True:
                b = ord(poly[idx]) - 63
                idx += 1
                res |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            d = ~(res >> 1) if res & 1 else res >> 1
            if which == 0:
                lat += d
            else:
                lon += d
        pts.append((lat / 1e5, lon / 1e5))
    return pts


THEMES = {
    "dark": dict(bg="#0E1116", title="#F2F4F7", sub="#A7B0BE", muted="#8A94A3",
                 volan="#F9AB13", volan_op=0.40, volan_w=2.2, rail="#4D9BEF", rail_op=0.75, rail_w=1.6,
                 city="#2FD3A3", city_op=0.85, bkk="#FFD800", bkk_edge=""),
    "light": dict(bg="#F6F8FA", title="#0E1116", sub="#3D4653", muted="#5B6573",
                  volan="#F08A00", volan_op=0.85, volan_w=2.5, rail="#0050E0", rail_op=1.0, rail_w=2.0,
                  city="#00B074", city_op=1.0, bkk="#E6B800", bkk_edge="#3D2E00"),
}

TEXT = {
    "en": dict(sub1="Departures, live vehicles and trip planning",
               sub2="for Home Assistant, in Hungarian and English.",
               kpi=("BKK lines", "MÁV stations", "Volán stops", "city & town networks"),
               sep=","),
    "hu": dict(sub1="Indulások, élő járművek és útvonaltervezés",
               sub2="Home Assistantban, magyarul és angolul.",
               kpi=("BKK-járat", "MÁV-állomás", "Volán-megálló", "városi és helyi hálózat"),
               sep=" "),
}
TITLE = "Hungarian transport"  # the product name; never translated


def fmt(n, sep):
    return f"{n:,}".replace(",", sep)


class Map:
    def __init__(self, volan, city, mav):
        self.vstops = [p for p in pairs(volan["g"]) if 45.6 < p[0] < 48.7 and 16.0 < p[1] < 23.0]
        self.cstops = pairs(city["g"])
        self.rails = [decode(p) for p in mav["p"]]
        lats = [p[0] for p in self.vstops]
        lons = [p[1] for p in self.vstops]
        self.la1, self.lo0 = max(lats), min(lons)
        top, bottom, right = 40, H - 40, W - 48
        self.scale = (bottom - top) / (max(lats) - min(lats))
        self.left = right - (max(lons) - self.lo0) * KX * self.scale
        self.top = top

    def xy(self, lat, lon):
        return (self.left + (lon - self.lo0) * KX * self.scale, self.top + (self.la1 - lat) * self.scale)

    def dots(self, pts, grid):
        out, seen = [], set()
        for lat, lon in pts:
            x, y = self.xy(lat, lon)
            k = (round(x * grid), round(y * grid))
            if k not in seen:
                seen.add(k)
                out.append(f"M{x:.1f},{y:.1f}h0")
        return "".join(out)

    def line(self, pts):
        out, last = [], None
        for lat, lon in pts:
            x, y = self.xy(lat, lon)
            if last and abs(x - last[0]) < 0.6 and abs(y - last[1]) < 0.6:
                continue
            out.append(f"{x:.1f},{y:.1f}")
            last = (x, y)
        return "M" + "L".join(out) if len(out) > 1 else ""

    def svg(self, c):
        bx, by = self.xy(47.4979, 19.0402)
        rails = "".join(self.line(r) for r in self.rails if len(r) > 1)
        parts = [
            f'<path d="{self.dots(self.vstops, 1.2)}" stroke="{c["volan"]}" stroke-opacity="{c["volan_op"]}" '
            f'stroke-width="{c["volan_w"]}" stroke-linecap="round" fill="none"/>',
            f'<path d="{rails}" stroke="{c["rail"]}" stroke-opacity="{c["rail_op"]}" stroke-width="{c["rail_w"]}" '
            f'fill="none" stroke-linejoin="round" stroke-linecap="round"/>',
            f'<path d="{self.dots(self.cstops, 2)}" stroke="{c["city"]}" stroke-opacity="{c["city_op"]}" '
            f'stroke-width="3" stroke-linecap="round" fill="none"/>',
            f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="14" fill="{c["bg"]}" fill-opacity="0.85"/>',
        ]
        if c["bkk_edge"]:
            parts.append(f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="13" fill="none" '
                         f'stroke="{c["bkk_edge"]}" stroke-width="1.5"/>')
        parts.append(f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="11" fill="none" stroke="{c["bkk"]}" stroke-width="3"/>'
                     f'<circle cx="{bx:.1f}" cy="{by:.1f}" r="4.5" fill="{c["bkk"]}"/>')
        return parts


def banner(m, theme, lang, counts):
    c, tx = THEMES[theme], TEXT[lang]
    font = "Inter, 'Noto Sans', sans-serif"
    left = 72
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">',
             f'<rect width="{W}" height="{H}" rx="28" fill="{c["bg"]}"/>', *m.svg(c),
             f'<text x="{left}" y="150" font-family="{font}" font-size="68" font-weight="800" '
             f'letter-spacing="-1.5" fill="{c["title"]}">{TITLE}</text>',
             f'<text x="{left}" y="200" font-family="{font}" font-size="25" font-weight="500" '
             f'fill="{c["sub"]}">{tx["sub1"]}</text>',
             f'<text x="{left}" y="234" font-family="{font}" font-size="25" font-weight="500" '
             f'fill="{c["sub"]}">{tx["sub2"]}</text>']
    # Number first; the bar's colour is the map layer the number counts.
    kpis = zip(counts, tx["kpi"], (c["bkk"], c["rail"], c["volan"], c["city"]))
    x = left
    for n, label, col in kpis:
        big = fmt(n, tx["sep"])
        parts += [f'<rect x="{x}" y="292" width="6" height="64" rx="3" fill="{col}"/>',
                  f'<text x="{x + 20}" y="324" font-family="{font}" font-size="32" font-weight="800" '
                  f'fill="{c["title"]}" style="font-variant-numeric:tabular-nums">{big}</text>',
                  f'<text x="{x + 20}" y="351" font-family="{font}" font-size="17" font-weight="500" '
                  f'fill="{c["muted"]}">{label}</text>']
        x += max(len(big) * 21, len(label) * 9.4) + 52
    parts.append("</svg>")
    return "\n".join(parts)


def main():
    chrome = shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        raise SystemExit("google-chrome or chromium is needed to render the PNGs")
    volan, city, mav = (load_index(f"{n}-index.json.gz") for n in ("volan", "city", "mav"))
    towns = sum(1 for o in city["o"] if o[0].startswith("volan-"))
    counts = (bkk_routes(), len(mav["st"]), len(volan["s"]), len(city["o"]))
    print(f"BKK lines {counts[0]}, MÁV stations {counts[1]}, Volán stops {counts[2]}, "
          f"networks {counts[3]} ({counts[3] - towns} city, {towns} town)", file=sys.stderr)
    m = Map(volan, city, mav)
    with tempfile.TemporaryDirectory() as tmp:
        for lang in TEXT:
            for theme in THEMES:
                html = Path(tmp) / f"{lang}-{theme}.html"
                html.write_text('<!doctype html><meta charset="utf-8">'
                                '<style>html,body{margin:0;background:transparent}</style>'
                                + banner(m, theme, lang, counts), encoding="utf-8")
                out = HERE / f"banner-{lang}-{theme}.png"
                subprocess.run([chrome, "--headless=new", "--no-sandbox", "--hide-scrollbars",
                                f"--user-data-dir={tmp}/profile", "--virtual-time-budget=3000",
                                "--default-background-color=00000000", f"--window-size={W},{H}",
                                f"--screenshot={out}", html.as_uri()],
                               check=True, capture_output=True)
                print(out, file=sys.stderr)


if __name__ == "__main__":
    main()
