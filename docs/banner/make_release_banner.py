"""Build the banner of one release and put it at the top of its notes.

It is the README banner's map (make_banner.py: real stops and lines, fetched
now), with the version as a line badge and the headline as its destination.

Usage: python3 docs/banner/make_release_banner.py 1.11.6 "Departures without internet"
Needs docs/releases/<version>.md. Writes docs/releases/banners/<version>.webp
and the image line in the notes; run again, it replaces both. A -rev release
takes no notes file (release.yml), so it has no banner either.

One image, dark on every page: Home Assistant shows the notes in its update
dialog too, and older versions print a <picture> element there as text. The
address names the tag, so a published release keeps its own image; until the
tag exists, a preview of the notes shows the alt text.
"""
import base64
import html
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import make_banner as base

RELEASES = base.HERE.parent / "releases"
RAW = "https://raw.githubusercontent.com/bator/hungarian-transport"
W, H = 1600, 400
MAX_HEADLINE = 44  # two lines at this size


def page(m, version, headline):
    c = base.THEMES["dark"]
    pre = "-" in version
    badge = (f"color:{c['bkk']};box-shadow:inset 0 0 0 4px {c['bkk']}" if pre
             else f"color:{c['bg']};background:{c['bkk']}")
    kind = "<span class=kind>Pre-release</span>" if pre else ""
    scale = H / base.H
    # An <img>, decoded before the paint: Chrome's screenshot of the same map
    # as an inline <svg> now and then misses some of its tiles.
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}">'
           f'<g transform="translate({W * (1 - scale):.1f} 0) scale({scale:.4f})">{"".join(m.svg(c))}</g></svg>')
    src = "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode()
    return f"""<!doctype html><meta charset="utf-8"><style>
html,body{{margin:0;background:transparent}}
.b{{position:relative;width:{W}px;height:{H}px;border-radius:28px;overflow:hidden;background:{c['bg']};
  font-family:Inter,'Noto Sans',sans-serif}}
img{{position:absolute;inset:0}}
.t{{position:absolute;left:72px;top:0;width:860px;height:100%;display:flex;flex-direction:column;
  justify-content:center;gap:30px}}
.l{{display:flex;align-items:center;gap:22px;font-size:32px;font-weight:600;color:{c['sub']};white-space:nowrap}}
.v{{padding:9px 20px;border-radius:14px;font-size:44px;line-height:1.1;font-weight:800;letter-spacing:-.5px;{badge}}}
.kind{{color:{c['bkk']}}}
h1{{margin:0;font-size:76px;line-height:1.08;font-weight:800;letter-spacing:-2px;color:{c['title']};text-wrap:balance}}
</style><div class=b>
<img decoding="sync" src="{src}">
<div class=t><div class=l><span class=v>{version}</span>{base.TITLE}{kind}</div>
<h1>{html.escape(headline)}</h1></div></div>"""


def with_banner(notes, version, headline):
    """The notes with the image line first, or right after a '# ' title.

    release.yml takes a pre-release's title from its first line and wants the
    version named in the first line of any notes; the alt text names it."""
    image = f"![{base.TITLE} {version}: {headline}]({RAW}/v{version}/docs/releases/banners/{version}.webp)"
    lines = notes.split("\n")
    at = 0
    if lines[0].startswith("# "):
        at = next((i for i in range(1, len(lines)) if lines[i].strip()), len(lines))
    if at < len(lines) and f"/docs/releases/banners/{version}.webp)" in lines[at]:
        lines[at] = image
    else:
        lines[at:at] = [image, ""]
    return "\n".join(lines)


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    version, headline = sys.argv[1].removeprefix("v"), " ".join(sys.argv[2].split())
    if not re.fullmatch(r"\d+\.\d+\.\d+(-rc\.\d+)?", version):
        raise SystemExit(f"{version} is not X.Y.Z or X.Y.Z-rc.N")
    if not headline or len(headline) > MAX_HEADLINE or re.search(r"[\[\]]", headline):
        raise SystemExit(f"The headline must be 1 to {MAX_HEADLINE} characters, without square brackets")
    notes = RELEASES / f"{version}.md"
    if not notes.is_file():
        raise SystemExit(f"{notes} does not exist; write the notes first")
    chrome = shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        raise SystemExit("google-chrome or chromium is needed to render the image")

    volan, city, mav = (base.load_index(f"{n}-index.json.gz") for n in ("volan", "city", "mav"))
    m = base.Map(volan, city, mav, base.bkk_stops())
    out = RELEASES / "banners" / f"{version}.webp"
    out.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "banner.html"
        src.write_text(page(m, version, headline), encoding="utf-8")
        subprocess.run([chrome, "--headless=new", "--no-sandbox", "--hide-scrollbars",
                        f"--user-data-dir={tmp}/profile", "--timeout=1500",
                        "--default-background-color=00000000", f"--window-size={W},{H}",
                        f"--screenshot={out}", src.as_uri()], check=True, capture_output=True)
    notes.write_text(with_banner(notes.read_text(encoding="utf-8"), version, headline), encoding="utf-8")
    print(f"{out}\n{notes}", file=sys.stderr)


if __name__ == "__main__":
    main()
