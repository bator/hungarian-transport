"""Build the banner of one release and put it, with a footer, in its notes.

It is the README banner's map (make_banner.py: real stops and lines, fetched
now), with the version as a line badge and the headline as its destination.

The footer is one image for every release (release-footer.webp, the networks
as the stops of a line) and a row of links under it.

Usage: python3 docs/banner/make_release_banner.py 1.11.6 "Departures without internet"
       python3 docs/banner/make_release_banner.py --footer
Needs docs/releases/<version>.md. Writes docs/releases/banners/<version>.webp,
the image line at the top of the notes and the footer at their end; run
again, it replaces all three. --footer only redraws release-footer.webp. A
-rev release takes no notes file (release.yml), so it has neither.

Dark on every page, without a light variant: Home Assistant shows the notes in its update
dialog too, and older versions print a <picture> element there as text. The
addresses name the tag, so a published release keeps its own images; until the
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
REPO = "https://github.com/bator/hungarian-transport"
FOOTER = base.HERE / "release-footer.webp"
LINKS = (("Manual", f"{REPO}/blob/main/docs/manual/README.md"),
         ("Kézikönyv magyarul", f"{REPO}/blob/main/docs/manual/README.hu.md"),
         ("Report an issue", f"{REPO}/issues"),
         ("All releases", f"{REPO}/releases"))
W, H, FOOTER_H = 1600, 400, 132
FONT = "Inter, 'Noto Sans', sans-serif"
MAX_HEADLINE = 44  # two lines at this size


def banner_svg(m, version, headline):
    c = base.THEMES["dark"]
    pre = "-" in version
    badge = (f"color:{c['bkk']};box-shadow:inset 0 0 0 4px {c['bkk']}" if pre
             else f"color:{c['bg']};background:{c['bkk']}")
    kind = '<span class="kind">Pre-release</span>' if pre else ""
    scale = H / base.H
    # The text is HTML, for the badge that fits its version and the line breaks.
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}"><style>
.t{{width:860px;height:{H}px;display:flex;flex-direction:column;justify-content:center;gap:30px;font-family:{FONT}}}
.l{{display:flex;align-items:center;gap:22px;font-size:32px;font-weight:600;color:{c['sub']};white-space:nowrap}}
.v{{padding:9px 20px;border-radius:14px;font-size:44px;line-height:1.1;font-weight:800;letter-spacing:-.5px;{badge}}}
.kind{{color:{c['bkk']}}}
h1{{margin:0;font-size:76px;line-height:1.08;font-weight:800;letter-spacing:-2px;color:{c['title']};text-wrap:balance}}
</style><rect width="{W}" height="{H}" rx="28" fill="{c['bg']}"/>
<g transform="translate({W * (1 - scale):.1f} 0) scale({scale:.4f})">{"".join(m.svg(c))}</g>
<foreignObject x="72" width="860" height="{H}"><div xmlns="http://www.w3.org/1999/xhtml" class="t">
<div class="l"><span class="v">{version}</span>{base.TITLE}{kind}</div><h1>{html.escape(headline)}</h1></div>
</foreignObject></svg>"""


def footer_svg():
    c = base.THEMES["dark"]
    stops = ((640, "BKK", c["bkk"]), (850, "MÁV", c["rail"]), (1060, "Volán", c["volan"]),
             (1270, "City & town networks", c["city"]))
    ends = [x for x, _, _ in stops[1:]] + [W]
    line = "".join(f'<path d="M{x} 50H{end}" stroke="{col}" stroke-width="8"/>'
                   for (x, _, col), end in zip(stops, ends))
    marks = "".join(f'<circle cx="{x}" cy="50" r="12" fill="{c["bg"]}" stroke="{col}" stroke-width="7"/>'
                    f'<text x="{x - 15}" y="102" font-size="26" font-weight="600" fill="{c["sub"]}">'
                    f'{html.escape(label)}</text>' for x, label, col in stops)
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{FOOTER_H}" font-family="{FONT}"><clipPath id="r"><rect width="{W}" height="{FOOTER_H}" rx="28"/></clipPath>
<g clip-path="url(#r)"><rect width="{W}" height="{FOOTER_H}" fill="{c['bg']}"/>{line}{marks}
<text x="72" y="62" font-size="34" font-weight="800" letter-spacing="-.7" fill="{c['title']}">{base.TITLE}</text>
<text x="72" y="102" font-size="26" font-weight="500" fill="{c['sub']}">for Home Assistant</text></g></svg>"""


def render(svg, out):
    """Draw the SVG on a canvas in Chrome and save it as WebP.

    Not --screenshot: for an image this low, it now and then leaves the lower
    part of the picture empty."""
    chrome = shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        raise SystemExit("google-chrome or chromium is needed to render the image")
    data = base64.b64encode(svg.encode()).decode()
    markup = f"""<!doctype html><img src="data:image/svg+xml;base64,{data}" onload="
const c = document.createElement('canvas'); c.width = this.naturalWidth; c.height = this.naturalHeight;
c.getContext('2d').drawImage(this, 0, 0); document.body.textContent = c.toDataURL('image/webp', 0.92)">"""
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "page.html"
        src.write_text(markup, encoding="utf-8")
        done = subprocess.run([chrome, "--headless=new", "--no-sandbox", f"--user-data-dir={tmp}/profile",
                               "--dump-dom", src.as_uri()], capture_output=True, text=True, timeout=60)
    if done.returncode:
        raise SystemExit(f"Chrome failed ({done.returncode}): {done.stderr[-2000:]}")
    image = re.search(r"data:image/webp;base64,([A-Za-z0-9+/=]+)", done.stdout)
    if not image:
        raise SystemExit("Chrome drew no image")
    out.write_bytes(base64.b64decode(image.group(1)))
    print(out, file=sys.stderr)


def with_images(notes, version, headline):
    """The notes with the banner on top and the footer at their end.

    Those of an earlier run go first, wherever they are now and whichever
    version they name (notes get renamed); nothing else in the notes is touched.
    The banner goes after a '# ' title: release.yml takes a pre-release's title
    from the first line, and wants the first line of any notes to name the
    version, which the alt text does."""
    links = " · ".join(f"[{text}]({url})" for text, url in LINKS)
    ours = rf"!\[[^\]\n]*\]\({re.escape(RAW)}/v[^/\n]+/docs/"
    notes = re.sub(rf"^{ours}releases/banners/[^)\n]*\)\n+", "", notes, flags=re.M)
    notes = re.sub(rf"^{ours}banner/{re.escape(FOOTER.name)}\)(?:\n+|\Z)(?:{re.escape(links)}(?:\n+|\Z))?", "", notes, flags=re.M)
    title, body = "", notes.strip("\n")
    if body.startswith("# "):
        title, _, body = body.partition("\n")
    images = f"{RAW}/v{version}/docs"
    parts = (title, f"![{base.TITLE} {version}: {headline}]({images}/releases/banners/{version}.webp)", body.strip("\n"),
             f"![{base.TITLE} for Home Assistant]({images}/banner/{FOOTER.name})", links)
    return "\n\n".join(p for p in parts if p) + "\n"


def main():
    if sys.argv[1:] == ["--footer"]:
        render(footer_svg(), FOOTER)
        return
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    version, headline = sys.argv[1].removeprefix("v"), " ".join(sys.argv[2].split())
    if not re.fullmatch(r"\d+\.\d+\.\d+(-rc\.\d+)?", version):
        raise SystemExit(f"{version} is not X.Y.Z or X.Y.Z-rc.N")
    if not headline or len(headline) > MAX_HEADLINE or re.search(r"[\[\]\\]", headline):
        raise SystemExit(f"The headline must be 1 to {MAX_HEADLINE} characters, without square brackets or backslashes")
    notes = RELEASES / f"{version}.md"
    if not notes.is_file():
        raise SystemExit(f"{notes} does not exist; write the notes first")

    volan, city, mav = (base.load_index(f"{n}-index.json.gz") for n in ("volan", "city", "mav"))
    m = base.Map(volan, city, mav, base.bkk_stops())
    out = RELEASES / "banners" / f"{version}.webp"
    out.parent.mkdir(exist_ok=True)
    render(banner_svg(m, version, headline), out)
    notes.write_text(with_images(notes.read_text(encoding="utf-8"), version, headline), encoding="utf-8")
    print(notes, file=sys.stderr)


if __name__ == "__main__":
    main()
