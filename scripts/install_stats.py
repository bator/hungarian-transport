#!/usr/bin/env python3
"""Daily install statistics for the stats branch (install-stats.yml).

HACS has no install counter, so this records the proxies there are, one row
a day in installs.csv, and draws installs.svg from them:

- downloads: the download_count of hungarian-transport.zip summed over every
  release (HACS downloads that zip on each install and each update, so it
  counts both), split into stable and pre-release, and the latest stable
  release's own count (how many have it so far).
- analytics: Home Assistant's analytics count of installations reporting the
  hungarian_transport custom integration (opt-in, so it undercounts; it is
  the only number that is installations rather than downloads).
- stars: the repository's stargazers.

GitHub's traffic API (clones and views) keeps only 14 days, so each run also
merges its per-day numbers into traffic.csv, which keeps them past that. It
needs a token with push access (the STATS_TOKEN secret): GITHUB_TOKEN cannot
read traffic, and without it traffic.csv is left as it is.

Stdlib only. Usage:
  install_stats.py --repo OWNER/NAME --dir DATA_DIR [--domain hungarian_transport]
Tokens: GITHUB_TOKEN (releases, stars), STATS_TOKEN (traffic, optional).
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

ASSET = "hungarian-transport.zip"
ANALYTICS_URL = "https://analytics.home-assistant.io/custom_integrations.json"
INSTALL_FIELDS = ["date", "downloads_total", "downloads_stable", "downloads_prerelease",
                  "latest_tag", "downloads_latest", "analytics_installs", "stars"]
TRAFFIC_FIELDS = ["date", "clones", "clones_unique", "views", "views_unique"]


def get_json(url: str, token: str = "") -> object:
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "install-stats"}
    if token and url.startswith("https://api.github.com/"):
        headers["Authorization"] = f"Bearer {token}"
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as r:
        return json.load(r)


def releases(repo: str, token: str) -> list[dict]:
    out: list[dict] = []
    for page in range(1, 50):
        batch = get_json(f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}", token)
        if not isinstance(batch, list) or not batch:
            break
        out.extend(batch)
    return out


def version_key(tag: str) -> tuple[int, ...]:
    try:
        return tuple(int(p) for p in tag.lstrip("v").split("."))
    except ValueError:
        return (-1,)


def download_counts(rels: list[dict]) -> dict:
    total = stable = pre = 0
    latest, latest_n = "", 0
    for r in rels:
        if r.get("draft"):
            continue
        n = sum(a.get("download_count", 0) for a in r.get("assets", []) if a.get("name") == ASSET)
        total += n
        if r.get("prerelease"):
            pre += n
            continue
        stable += n
        tag = r.get("tag_name", "")
        if version_key(tag) > version_key(latest or "v-1"):
            latest, latest_n = tag, n
    return {"downloads_total": total, "downloads_stable": stable, "downloads_prerelease": pre,
            "latest_tag": latest, "downloads_latest": latest_n}


def analytics_installs(domain: str) -> str:
    """The analytics total for domain, "" when it cannot be read."""
    try:
        data = get_json(ANALYTICS_URL)
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print(f"::warning title=HA analytics not read::{type(e).__name__}: {e}")
        return ""
    entry = data.get(domain) if isinstance(data, dict) else None
    if isinstance(entry, dict) and isinstance(entry.get("total"), int):
        return str(entry["total"])
    if isinstance(entry, int):
        return str(entry)
    # Not listed: no reporting installation (or below the site's threshold).
    return "0"


def read_csv(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def write_csv(path: Path, fields: list[str], rows: list[dict]) -> None:
    rows = sorted(rows, key=lambda r: r["date"])
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)


def merge_traffic(repo: str, token: str, rows: list[dict]) -> list[dict]:
    by_date = {r["date"]: r for r in rows}
    try:
        clones = get_json(f"https://api.github.com/repos/{repo}/traffic/clones", token)
        views = get_json(f"https://api.github.com/repos/{repo}/traffic/views", token)
    except urllib.error.HTTPError as e:
        print(f"::warning title=Traffic not read::HTTP {e.code}; STATS_TOKEN needs push access to the repository.")
        return rows
    for kind, data in (("clones", clones), ("views", views)):
        for day in data.get(kind, []):
            date = day["timestamp"][:10]
            row = by_date.setdefault(date, {"date": date})
            row[kind] = str(day.get("count", 0))
            row[f"{kind}_unique"] = str(day.get("uniques", 0))
    # The newest day is still counting; the next run overwrites it.
    return list(by_date.values())


# --- chart ---------------------------------------------------------------

W, H = 760, 520
PAD_L, PAD_R = 56, 24
COLORS = {"downloads_total": "#2563eb", "downloads_stable": "#16a34a",
          "analytics_installs": "#ea580c", "clones_unique": "#7c3aed"}


def _num(v: str | None) -> float | None:
    try:
        return float(v) if v not in (None, "") else None
    except ValueError:
        return None


def _nice_max(v: float) -> float:
    if v <= 0:
        return 1
    mag = 10 ** (len(str(int(v))) - 1)
    for step in (1, 2, 2.5, 5, 10):
        if v <= step * mag:
            return step * mag
    return 10 * mag


def _esc(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _panel(out: list[str], top: int, height: int, title: str, dates: list[dt.date],
           series: list[tuple[str, str, list[float | None]]], bars: bool = False) -> None:
    left, right = PAD_L, W - PAD_R
    bottom = top + height
    vals = [v for _, _, s in series for v in s if v is not None]
    ymax = _nice_max(max(vals) if vals else 1)
    d0, d1 = dates[0], dates[-1]
    span = max((d1 - d0).days, 1)

    def x(d: dt.date) -> float:
        if len(dates) == 1:
            return (left + right) / 2
        inset = 12 if bars else 0
        return left + inset + (right - left - 2 * inset) * (d - d0).days / span

    def y(v: float) -> float:
        return bottom - (bottom - top) * v / ymax

    out.append(f'<text x="{left}" y="{top - 14}" class="t">{_esc(title)}</text>')
    for i in range(5):
        v = ymax * i / 4
        yy = y(v)
        out.append(f'<line x1="{left}" x2="{right}" y1="{yy:.1f}" y2="{yy:.1f}" class="g"/>')
        out.append(f'<text x="{left - 8}" y="{yy + 4:.1f}" class="a" text-anchor="end">{v:g}</text>')
    for d in sorted({dates[0], dates[-1], *dates[:: max(len(dates) // 6, 1)]}):
        out.append(f'<text x="{x(d):.1f}" y="{bottom + 18}" class="a" text-anchor="middle">{d:%m-%d}</text>')
    lx = left
    for name, label, s in series:
        color = COLORS[name]
        pts = [(x(d), y(v)) for d, v in zip(dates, s) if v is not None]
        if bars:
            bw = max(min((right - left) / max(span, 1) * 0.7, 18), 2)
            for (px, py) in pts:
                out.append(f'<rect x="{px - bw / 2:.1f}" y="{py:.1f}" width="{bw:.1f}" '
                           f'height="{bottom - py:.1f}" fill="{color}" rx="1"/>')
        elif pts:
            path = " ".join(f"{'M' if i == 0 else 'L'}{px:.1f},{py:.1f}" for i, (px, py) in enumerate(pts))
            out.append(f'<path d="{path}" fill="none" stroke="{color}" stroke-width="2"/>')
            px, py = pts[-1]
            last = next(v for v in reversed(s) if v is not None)
            out.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="3" fill="{color}"/>')
            out.append(f'<text x="{px - 6:.1f}" y="{py - 8:.1f}" class="v" fill="{color}" '
                       f'text-anchor="end">{last:g}</text>')
        out.append(f'<rect x="{lx}" y="{bottom + 28}" width="10" height="10" fill="{color}" rx="2"/>')
        out.append(f'<text x="{lx + 14}" y="{bottom + 37}" class="a">{_esc(label)}</text>')
        lx += 14 + 7 * len(label) + 24


def render_svg(installs: list[dict], traffic: list[dict]) -> str:
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
           'font-family="system-ui,-apple-system,Segoe UI,sans-serif">',
           '<style>.t{font-size:14px;font-weight:600;fill:#111827}.a{font-size:11px;fill:#6b7280}'
           '.v{font-size:11px;font-weight:600}.g{stroke:#e5e7eb;stroke-width:1}'
           '@media (prefers-color-scheme:dark){.t{fill:#f3f4f6}.a{fill:#9ca3af}.g{stroke:#374151}}</style>']
    if installs:
        dates = [dt.date.fromisoformat(r["date"]) for r in installs]
        _panel(out, 40, 170, "Hungarian Transport: downloads and installs", dates, [
            ("downloads_total", "zip downloads (all releases)", [_num(r.get("downloads_total")) for r in installs]),
            ("downloads_stable", "stable only", [_num(r.get("downloads_stable")) for r in installs]),
            ("analytics_installs", "HA analytics installs", [_num(r.get("analytics_installs")) for r in installs]),
        ])
    rows = [r for r in traffic if r.get("clones_unique")]
    if rows:
        dates = [dt.date.fromisoformat(r["date"]) for r in rows]
        _panel(out, 300, 150, "Unique cloners per day (GitHub traffic)", dates, [
            ("clones_unique", "unique cloners", [_num(r.get("clones_unique")) for r in rows]),
        ], bars=True)
    stamp = installs[-1]["date"] if installs else ""
    out.append(f'<text x="{W - PAD_R}" y="{H - 8}" class="a" text-anchor="end">updated {stamp}</text>')
    out.append("</svg>")
    return "\n".join(out) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--dir", required=True, type=Path)
    ap.add_argument("--domain", default="hungarian_transport")
    args = ap.parse_args()
    token = os.environ.get("GITHUB_TOKEN", "")
    stats_token = os.environ.get("STATS_TOKEN", "")
    args.dir.mkdir(parents=True, exist_ok=True)

    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    repo_info = get_json(f"https://api.github.com/repos/{args.repo}", token)
    row = {"date": today, **download_counts(releases(args.repo, token)),
           "analytics_installs": analytics_installs(args.domain),
           "stars": str(repo_info.get("stargazers_count", ""))}
    installs = [r for r in read_csv(args.dir / "installs.csv") if r["date"] != today] + [row]
    write_csv(args.dir / "installs.csv", INSTALL_FIELDS, installs)

    traffic = read_csv(args.dir / "traffic.csv")
    if stats_token:
        traffic = merge_traffic(args.repo, stats_token, traffic)
        write_csv(args.dir / "traffic.csv", TRAFFIC_FIELDS, traffic)
    else:
        print("::notice title=Traffic skipped::No STATS_TOKEN secret; traffic.csv is not updated.")
    traffic.sort(key=lambda r: r["date"])

    (args.dir / "installs.svg").write_text(render_svg(sorted(installs, key=lambda r: r["date"]), traffic),
                                           encoding="utf-8")
    print(json.dumps(row))
    return 0


if __name__ == "__main__":
    sys.exit(main())
