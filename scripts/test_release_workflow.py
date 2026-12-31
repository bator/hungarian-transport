#!/usr/bin/env python3
"""Steps of release.yml's build job, run as written there (the run: blocks,
extracted and executed with bash) in a scratch workspace: "MÁV index
(pfaedle)" with a stub release_mav_index.sh, and "Stamp release and pack
assets". No network."""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKFLOW = HERE.parent / ".github" / "workflows" / "release.yml"

failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


def step_script(name: str) -> str:
    """The run: block of the step with this name, dedented."""
    lines = WORKFLOW.read_text(encoding="utf-8").splitlines()
    start = next(i for i, ln in enumerate(lines) if ln.strip() == f"- name: {name}")
    run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
    indent = len(lines[run]) - len(lines[run].lstrip()) + 2
    body = []
    for ln in lines[run + 1:]:
        if ln.strip() and len(ln) - len(ln.lstrip()) < indent:
            break
        body.append(ln[indent:])
    return "\n".join(body) + "\n"


def build_job_env() -> dict[str, str]:
    """The build job's env: entries that are plain strings (no expressions)."""
    lines = WORKFLOW.read_text(encoding="utf-8").splitlines()
    start = next(i for i, ln in enumerate(lines) if ln == "  build:")
    env_at = next(i for i in range(start, len(lines)) if lines[i] == "    env:")
    env = {}
    for ln in lines[env_at + 1:]:
        if ln.strip() and not ln.startswith("      "):
            break
        key, _, value = ln.strip().partition(": ")
        if value.startswith('"') and value.endswith('"'):
            env[key] = value[1:-1]
    return env


JOB_ENV = build_job_env()
MAV_STEP = step_script("MÁV index (pfaedle)")
PACK_STEP = step_script("Stamp release and pack assets")

# The release's own script, stubbed: writes mav-index.json.gz as a
# successful build does, or fails.
MAV_SCRIPT_STUB = """#!/usr/bin/env bash
set -euo pipefail
if [ "${STUB_MAV:-}" = ok ]; then
  python3 -c 'import gzip, json, os
body = {"v": 7, "feed": "new"}
n = int(os.environ.get("STUB_MAV_TRAINS") or 0)
if n:
    body["n"] = {str(i): [] for i in range(n)}
open("mav-index.json.gz", "wb").write(gzip.compress(json.dumps(body).encode(), mtime=0))'
  exit 0
fi
echo "stub: MÁV download failed" >&2
exit 1
"""


def write_gz(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(gzip.compress(json.dumps(obj).encode(), mtime=0))


def workspace(root: Path, *, baseline_mav: dict | None, schema: int = 7) -> Path:
    ws = root
    (ws / "dist").mkdir(parents=True)
    (ws / ".baseline").mkdir()
    tools = ws / ".release-tools" / "scripts"
    tools.mkdir(parents=True)
    (tools / "release_mav_index.sh").write_text(MAV_SCRIPT_STUB)
    # The real guard: standard library only, as in .release-tools.
    (tools / "mav_shrink_guard.py").write_text((HERE / "mav_shrink_guard.py").read_text(encoding="utf-8"))
    pkg = ws / "custom_components" / "hungarian_transport"
    pkg.mkdir(parents=True)
    (pkg / "mav_index.py").write_text(f"SCHEMA = {schema}\n")
    for name in ("volan-index.json.gz", "city-index.json.gz"):
        write_gz(ws / name, {"v": 1, "name": name})
        write_gz(ws / ".baseline" / name, {"v": 1, "name": name})
    if baseline_mav is not None:
        write_gz(ws / ".baseline" / "mav-index.json.gz", baseline_mav)
    return ws


def bash(script: str, cwd: Path, **env: str) -> tuple[subprocess.CompletedProcess, dict]:
    out = cwd / f"github_output_{len(list(cwd.glob('github_output_*')))}"
    out.write_text("")
    e = {k: v for k, v in os.environ.items() if not k.startswith(("MAV_", "GITHUB_"))}
    e.pop("PYTHONDONTWRITEBYTECODE", None)
    e.update(JOB_ENV)
    e.update({"GITHUB_OUTPUT": str(out), "RUNNER_TEMP": str(cwd / "runner-temp")})
    e.update(env)
    path = cwd / "step.sh"
    path.write_text(script)
    done = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", str(path)],
                          cwd=cwd, env=e, capture_output=True, text=True, timeout=60)
    outputs = dict(line.split("=", 1) for line in out.read_text().splitlines() if "=" in line)
    return done, outputs


def dist_mav(ws: Path) -> dict | None:
    p = ws / "dist" / "mav-index.json.gz"
    return json.loads(gzip.decompress(p.read_bytes())) if p.exists() else None


OLD = {"v": 7, "feed": "old"}

with tempfile.TemporaryDirectory() as tmp_name:
    tmp = Path(tmp_name)

    # Without the secrets: the previous release's index ships again.
    ws = workspace(tmp / "a", baseline_mav=OLD)
    write_gz(ws / "dist" / "mav-index.json.gz", {"v": 7, "feed": "stale"})
    done, out = bash(MAV_STEP, ws, MAV_SECRETS="false")
    check("no secrets: the previous release's MÁV index ships again",
          done.returncode == 0 and dist_mav(ws) == OLD and "built" not in out,
          repr((done.returncode, dist_mav(ws), done.stdout, done.stderr)))

    ws = workspace(tmp / "b", baseline_mav={"v": 6, "feed": "old"})
    write_gz(ws / "dist" / "mav-index.json.gz", {"v": 7, "feed": "stale"})
    done, _ = bash(MAV_STEP, ws, MAV_SECRETS="false")
    check("no secrets, previous index in a schema this code cannot read: none ships",
          done.returncode == 0 and dist_mav(ws) is None, repr((dist_mav(ws), done.stdout, done.stderr)))
    check("the build job writes no bytecode: the schema check leaves no __pycache__ in the package",
          not (ws / "custom_components" / "hungarian_transport" / "__pycache__").exists())

    ws = workspace(tmp / "c", baseline_mav=None)
    done, _ = bash(MAV_STEP, ws, MAV_SECRETS="false")
    check("no secrets, no previous index: none ships", done.returncode == 0 and dist_mav(ws) is None,
          repr((done.stdout, done.stderr)))

    # With the secrets: a failed build keeps the previous index (as before);
    # a successful one ships and lets the OSM cache be saved.
    ws = workspace(tmp / "d", baseline_mav=OLD)
    done, out = bash(MAV_STEP, ws, MAV_SECRETS="true", STUB_MAV="fail")
    check("secrets, failed build: the previous index ships, with a warning, no cache save",
          done.returncode == 0 and dist_mav(ws) == OLD and "MÁV index not rebuilt" in done.stdout
          and "built" not in out, repr((done.returncode, out, done.stdout, done.stderr)))

    ws = workspace(tmp / "e", baseline_mav=OLD)
    done, out = bash(MAV_STEP, ws, MAV_SECRETS="true", STUB_MAV="ok")
    check("secrets, successful build: the new index ships and built=true",
          done.returncode == 0 and dist_mav(ws) == {"v": 7, "feed": "new"} and out.get("built") == "true",
          repr((done.returncode, out, done.stdout, done.stderr)))

    # A build with under half the previous release's trains and lines (a
    # truncated feed that passed the build's checks) does not ship: the
    # previous index does, as on a failed build. MAV_ALLOW_SHRINK takes it.
    trains = {str(i): [] for i in range(100)}
    big = {"v": 7, "feed": "old", "n": trains}
    for label, n, env, want_new in (
        ("49 of 100 trains: the previous index ships, with a warning", 49, {}, False),
        ("50 of 100 trains: the new index ships", 50, {}, True),
        ("49 of 100 trains with MAV_ALLOW_SHRINK=1: the new index ships", 49, {"MAV_ALLOW_SHRINK": "1"}, True),
    ):
        ws = workspace(tmp / f"shrink-{n}-{len(env)}", baseline_mav=big)
        done, out = bash(MAV_STEP, ws, MAV_SECRETS="true", STUB_MAV="ok", STUB_MAV_TRAINS=str(n), **env)
        got = dist_mav(ws) or {}
        if want_new:
            ok = got.get("feed") == "new" and len(got.get("n") or {}) == n and out.get("built") == "true"
        else:
            ok = (got == big and "built" not in out and "under half the trains" in done.stdout
                  and not (ws / "mav-index.json.gz").exists())
        check(f"secrets, {label}", done.returncode == 0 and ok,
              repr((done.returncode, out, done.stdout, done.stderr)))
    ws = workspace(tmp / "shrink-old-schema", baseline_mav={"v": 6, "feed": "old", "n": trains})
    done, out = bash(MAV_STEP, ws, MAV_SECRETS="true", STUB_MAV="ok", STUB_MAV_TRAINS="10")
    check("secrets, a smaller build than a previous index this code cannot read: the new index ships",
          done.returncode == 0 and (dist_mav(ws) or {}).get("feed") == "new" and out.get("built") == "true",
          repr((done.returncode, out, done.stdout, done.stderr)))

    ws = workspace(tmp / "f", baseline_mav=None)
    done, out = bash(MAV_STEP, ws, MAV_SECRETS="true", STUB_MAV="ok")
    check("secrets, no previous index: the new index ships",
          done.returncode == 0 and (dist_mav(ws) or {}).get("feed") == "new" and out.get("built") == "true",
          repr((done.returncode, out, done.stdout, done.stderr)))

    # The pack step: no bytecode in the integration zip, every frontend file
    # (shapes folders, Leaflet, the MÁV index) in the frontend zip.
    ws = tmp / "pack"
    pkg = ws / "custom_components" / "hungarian_transport"
    (pkg / "__pycache__").mkdir(parents=True)
    (pkg / "__pycache__" / "mav_index.cpython-312.pyc").write_bytes(b"\0")
    (pkg / "stray.pyc").write_bytes(b"\0")
    (pkg / "mav_index.py").write_text("SCHEMA = 7\n")
    (pkg / "manifest.json").write_text(json.dumps({"domain": "hungarian_transport", "version": "0.0.0"}))
    dist = ws / "dist"
    (dist / "leaflet").mkdir(parents=True)
    (dist / "leaflet" / "leaflet.js").write_text("// leaflet")
    (dist / "volan-shapes-abc").mkdir()
    (dist / "volan-shapes-abc" / "00.json.gz").write_bytes(b"x")
    (dist / "hungarian-transport.js").write_text('var CARD_VERSION = "0.0.0";\n')
    (dist / "hungarian-transport-loader.js").write_text("// loader\n")
    for name in ("volan-index.json.gz", "city-index.json.gz", "mav-index.json.gz"):
        write_gz(dist / name, {"v": 1})
    write_gz(ws / "bkk-index.json.gz", {"v": 1})
    subprocess.run(["git", "init", "-q", str(ws)], check=True)
    subprocess.run(["git", "-C", str(ws), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                    "commit", "-q", "--allow-empty", "-m", "t"], check=True)
    done, _ = bash(PACK_STEP, ws, TAG="v1.2.3", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME="workflow_dispatch",
                   GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
    check("the pack step runs", done.returncode == 0, repr((done.stdout[-500:], done.stderr[-800:])))
    if done.returncode == 0:
        with zipfile.ZipFile(ws / "hungarian-transport.zip") as z:
            names = z.namelist()
        check("the integration zip has no __pycache__ or .pyc",
              not [n for n in names if "__pycache__" in n or n.endswith(".pyc")]
              and "mav_index.py" in names and "www/mav-index.json.gz" in names, repr(names))
        check("the integration zip has BKK's timetable", "www/bkk-index.json.gz" in names, repr(names))
        with zipfile.ZipFile(ws / "hungarian-transport-frontend.zip") as z:
            front = set(z.namelist())
        want = {"hungarian-transport.js", "volan-index.json.gz", "city-index.json.gz", "mav-index.json.gz",
                "leaflet/leaflet.js", "volan-shapes-abc/00.json.gz"}
        check("the frontend zip has the bundle, the indexes, Leaflet and the shapes", want <= front, repr(front))
        check("the frontend zip has no BKK timetable: only the integration reads it",
              "bkk-index.json.gz" not in front, repr(front))
        sums = (ws / "SHA256SUMS").read_text()
        check("SHA256SUMS covers both zips",
              hashlib.sha256((ws / "hungarian-transport.zip").read_bytes()).hexdigest() in sums
              and "hungarian-transport-frontend.zip" in sums, sums)
        check("without docs/releases/<version>.md the packed release notes file is empty",
              (ws / "release-notes.md").exists() and (ws / "release-notes.md").stat().st_size == 0)
        # The notes written for the version ride along to the publish job; a
        # -rev prerelease never takes them.
        (ws / "docs" / "releases").mkdir(parents=True)
        (ws / "docs" / "releases" / "1.2.3.md").write_text("Hungarian transport 1.2.3.\n\n## Fixes\n\n- one\n")
        done, _ = bash(PACK_STEP, ws, TAG="v1.2.3", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME="workflow_dispatch",
                       GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
        check("docs/releases/<version>.md is packed as the release notes",
              done.returncode == 0 and (ws / "release-notes.md").read_text() == (ws / "docs" / "releases" / "1.2.3.md").read_text(),
              repr(done.stderr[-400:]))
        done, _ = bash(PACK_STEP, ws, TAG="v1.2.3-rev.1", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME="workflow_dispatch",
                       GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
        check("a -rev prerelease takes no notes file",
              done.returncode == 0 and (ws / "release-notes.md").stat().st_size == 0, repr(done.stderr[-400:]))
        # A tag push (a stable cut by pushing its tag) takes its notes too.
        done, _ = bash(PACK_STEP, ws, TAG="v1.2.3", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME="push",
                       GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
        check("a pushed stable tag packs its release notes",
              done.returncode == 0 and (ws / "release-notes.md").read_text() == (ws / "docs" / "releases" / "1.2.3.md").read_text(),
              repr(done.stderr[-400:]))
        # Notes renamed to this version from another keep that one's number
        # in their first line: the pack step refuses them (the resolve job
        # does the same for a dispatch, test_release_resolve.py), also for a
        # tag push, which has no resolve check. A version is named as a
        # whole: 1.2.3 is not in 1.2.30, 11.2.3 or 1.2.3-rev.1.
        for first, ok in (("Hungarian transport 1.2.3. Includes fresh indexes.", True),
                          ("Hungarian transport v1.2.3", True), ("1.2.3: fixes", True),
                          ("Hungarian transport 1.2.2.", False), ("Hungarian transport 1.2.30.", False),
                          ("Hungarian transport 11.2.3.", False), ("Hungarian transport 1.2.3-rev.1.", False),
                          ("Hungarian transport 1.2.3.1.", False), ("Hungarian transport 1x2x3.", False),
                          ("", False)):
            (ws / "docs" / "releases" / "1.2.3.md").write_text(f"{first}\n\n## Fixes\n\n- one\n")
            (ws / "release-notes.md").unlink(missing_ok=True)
            for event in ("workflow_dispatch", "push"):
                done, _ = bash(PACK_STEP, ws, TAG="v1.2.3", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME=event,
                               GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
                notes_ = (ws / "release-notes.md").read_text() if (ws / "release-notes.md").exists() else None
                check(f"release notes whose first line is {first!r} ({event}): "
                      + ("packed" if ok else "refused, nothing packed"),
                      (done.returncode == 0 and notes_ is not None and notes_.startswith(first)) if ok else
                      (done.returncode == 1 and "::error title=Release notes of another version::" in done.stdout
                       and not notes_), repr((done.returncode, done.stdout[-300:], notes_)))

    # The integration zip carries every file of the integration as the
    # repository has it (translations, brand, icons, services, the realtime
    # feed list, every module) and the frontend it serves from www/: the
    # card, its loader and the vendored Leaflet, from the repository's dist/.
    root = HERE.parent
    real = tmp / "pack-real"
    tracked = subprocess.run(["git", "-C", str(root), "ls-files", "custom_components/hungarian_transport", "dist"],
                             capture_output=True, text=True, check=True).stdout.split()
    for rel_ in tracked:
        (real / rel_).parent.mkdir(parents=True, exist_ok=True)
        (real / rel_).write_bytes((root / rel_).read_bytes())
    write_gz(real / "dist" / "mav-index.json.gz", {"v": 1})
    subprocess.run(["git", "init", "-q", str(real)], check=True)
    subprocess.run(["git", "-C", str(real), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                    "commit", "-q", "--allow-empty", "-m", "t"], check=True)
    done, _ = bash(PACK_STEP, real, TAG="v1.2.3", GITHUB_SHA="0" * 40, GITHUB_EVENT_NAME="workflow_dispatch",
                   GITHUB_SERVER_URL="https://github.com", GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="1")
    names = set()
    if done.returncode == 0:
        with zipfile.ZipFile(real / "hungarian-transport.zip") as z:
            names = set(z.namelist())
    pkg_files = {r.removeprefix("custom_components/hungarian_transport/") for r in tracked
                 if r.startswith("custom_components/hungarian_transport/")}
    www = {"www/" + r.removeprefix("dist/") for r in tracked if r.startswith("dist/")}
    runtime = {"translations/en.json", "translations/hu.json", "brand/icon.png", "manifest.json",
               "www/hungarian-transport-loader.js", "www/hungarian-transport.js", "www/leaflet/leaflet.js",
               "www/leaflet/leaflet.css", "www/leaflet/LICENSE", "www/mav-index.json.gz"}
    check("the integration zip packed from the repository's own files carries every file of the integration"
          " (translations, brand, icons, services, every module) and the card, its loader, Leaflet and the"
          " indexes in www/",
          done.returncode == 0 and runtime <= names and pkg_files <= names and www <= names
          and runtime <= pkg_files | www | {"www/mav-index.json.gz"},
          repr((done.returncode, done.stderr[-400:], sorted(runtime - names), sorted(pkg_files - names),
                sorted(www - names))))

# The documented check pins the release workflow and the ref the run started
# from: without --signer-workflow any workflow of the repository passes (the
# daily Pages one signs with the same repository), and the refs are the ones
# the workflow runs from: main for the manual runs, which make the releases
# (a manual run from another branch is refused), the tag on a push. The example uses main: a refs/tags/ one passed no release there is
# (v1.9.3 has no attestation; v1.9.10 to v1.10.20 started on main).
_wf_text = WORKFLOW.read_text(encoding="utf-8")
for _where, _text in {"release.yml": _wf_text,
                      "docs/timetables.md": (HERE.parent / "docs" / "timetables.md").read_text(encoding="utf-8")}.items():
    _cmds = [c.replace("#", "") for c in re.findall(r"gh attestation verify hungarian-transport\.zip(?:[^\n]*\\\n)*[^\n]*", _text)]
    check(f"{_where}: the documented release check pins the release workflow and a source ref",
          bool(_cmds) and all(re.search(r"--signer-workflow \S+/\.github/workflows/release\.yml(\s|$)", c)
                              and re.search(r"--source-ref refs/(heads/main|tags/\S+)(\s|$)", c) for c in _cmds),
          repr(_cmds))
    check(f"{_where}: the documented release check uses refs/heads/main, where the releases start",
          bool(_cmds) and all(re.search(r"--source-ref refs/heads/main(\s|$)", c) for c in _cmds), repr(_cmds))
    _at = _text.find("gh attestation verify hungarian-transport.zip")
    check(f"{_where}: next to the check, refs/tags/<tag> is named for a release cut by pushing its tag",
          "refs/tags/<tag>" in _text[_at:_at + 900], _text[_at:_at + 900])
# A code release always publishes: no step decides that the indexes did not
# change (that was the weekly timetable release's), and nothing in the
# workflow runs on a schedule. A city feed that fails keeps the previous
# release's timetable (checked with the previous-release step below).
_publish = _wf_text[_wf_text.index("\n  publish:\n"):]
_publish_if = re.search(r"^    if: (.*)$", _publish, re.M)
check("every resolved release is published: the publish job waits on no change check",
      _publish_if is not None and _publish_if.group(1) == "needs.resolve.outputs.create == 'true'"
      and "Did a timetable change" not in _wf_text and "outputs.changed" not in _wf_text,
      repr(_publish_if.group(0) if _publish_if else None))
check("release.yml has no schedule trigger and no timetable refresh path",
      "schedule:" not in _wf_text and "refresh" not in _wf_text.replace("REFRESH_TOKEN", "")
      and "\n  beta:\n" not in _wf_text)
# A stable release starts the daily Pages workflow, which rebuilds the Volán
# and city indexes with the new release's builders and against its indexes
# (timetables.json's release_feed and release_version): only after the
# release is published, not for a -rev prerelease, only for the highest
# stable release (not a backport tag of an older line), from a job that may
# start workflows and list releases and nothing else, and a failure to list
# the releases or to start it is a warning (the cron catches up).
_pages = _wf_text[_wf_text.index("\n  pages:\n"):] if "\n  pages:\n" in _wf_text else ""
check("after a stable release the Pages timetables are rebuilt at once: mav-index-daily.yml on main with"
      " timetables=true, by a job of its own that may only start workflows and read the releases",
      "    needs: [resolve, publish]" in _pages
      and "    if: needs.resolve.outputs.create == 'true' && !contains(needs.resolve.outputs.tag, '-rev.') && !contains(needs.resolve.outputs.tag, '-rc.')" in _pages
      and re.search(r"^    permissions:\n      actions: write\n      contents: read\n    steps:", _pages, re.M) is not None
      and 'gh workflow run mav-index-daily.yml --ref main -f timetables=true -f release="$TAG"' in _pages
      and "::warning title=Pages timetables not started::" in _pages
      and "actions/checkout" not in _pages and "secrets." not in _pages
      and re.findall(r"^  ([\w-]+):$", _wf_text.split("\njobs:\n", 1)[1], re.M)[-1] == "pages",
      _pages[:800])
with tempfile.TemporaryDirectory() as _tmp:
    _ws = Path(_tmp)
    (_ws / "bin").mkdir()
    # gh api: the stable tags (STUB_TAGS, as the --jq filter leaves them),
    # or an API failure; gh workflow run: its arguments written down.
    (_ws / "bin" / "gh").write_text(
        '#!/usr/bin/env bash\n'
        'if [ "$1" = api ]; then\n'
        '  [ "${STUB_API:-}" != fail ] || { echo "HTTP 502" >&2; exit 1; }\n'
        '  printf "%s\\n" $STUB_TAGS; exit 0\n'
        'fi\n'
        'echo "$*" > "$PWD/gh-args.txt"\n'
        '[ "${STUB_GH:-}" != fail ] || { echo "HTTP 403" >&2; exit 1; }\n')
    (_ws / "bin" / "gh").chmod(0o755)
    try:
        _start = step_script("Start mav-index-daily.yml")
    except StopIteration:
        _start = "exit 1\n"
    # The tag goes with the dispatch (input release): that run lists the
    # releases again, and may not see it yet either.
    _run_args = ["workflow", "run", "mav-index-daily.yml", "--ref", "main", "-f", "timetables=true", "-f"]
    for _case, _tag, _tags, _env, _want, _started in (
        ("the highest stable", "v1.2.3", "v1.1.9 v1.2.3 v1.2.2", {},
         "mav-index-daily.yml started on main (timetables=true) for v1.2.3", True),
        ("the highest by version, not by text (v1.10.0 above v1.9.5)", "v1.10.0", "v1.9.5 v1.10.0", {},
         "started on main", True),
        ("a backport tag below the highest stable", "v1.1.10", "v1.1.10 v1.2.3 v1.1.9", {},
         "v1.1.10 is not the highest stable release (v1.2.3)", False),
        # The listing, made right after the publish job created the
        # release, may not show it yet: TAG counts as a candidate itself.
        ("the new highest stable, not listed yet", "v1.2.4", "v1.1.9 v1.2.3", {},
         "mav-index-daily.yml started on main (timetables=true) for v1.2.4", True),
        ("a backport tag below the highest stable, not listed yet", "v1.1.10", "v1.2.3 v1.1.9", {},
         "v1.1.10 is not the highest stable release (v1.2.3)", False),
        ("no stable release listed at all yet", "v1.0.0", "", {},
         "started on main", True),
        ("the highest stable, gh workflow run fails", "v1.2.3", "v1.2.3", {"STUB_GH": "fail"},
         "::warning title=Pages timetables not started::Could not start", True),
        ("the releases cannot be listed", "v1.2.3", "v1.2.3", {"STUB_API": "fail"},
         "::warning title=Pages timetables not started::Could not list the releases", False),
    ):
        (_ws / "gh-args.txt").unlink(missing_ok=True)
        _done, _ = bash(_start, _ws, PATH=f"{_ws / 'bin'}:{os.environ['PATH']}", TAG=_tag, STUB_TAGS=_tags,
                        GH_TOKEN="x", GH_REPO="o/r", **_env)
        _ran = (_ws / "gh-args.txt").read_text().split() if (_ws / "gh-args.txt").exists() else None
        check(f"the Pages start step, {_case}: exit 0, " + ("started" if _started else "not started")
              + (f", naming {_tag}" if _started else ""),
              _done.returncode == 0 and _want in _done.stdout
              and _ran == ([*_run_args, f"release={_tag}"] if _started else None),
              repr((_done.returncode, _done.stdout, _done.stderr, _ran)))

# The release-to-Pages handoff across both workflows, against one listing
# that lags (it does not show the release the publish job has just made):
# release.yml's pages job dispatches mav-index-daily.yml with the tag, and
# that run's "Latest stable release" step, its input release set from the
# dispatch's -f, picks the new tag once GitHub confirms by its tag that it
# is a stable release. Without the input it would pick the previous one,
# and the forced rebuild would build against it.
_DAILY = HERE.parent / ".github" / "workflows" / "mav-index-daily.yml"


def daily_step(name: str) -> str:
    """The run: block of mav-index-daily.yml's step with this name."""
    lines = _DAILY.read_text(encoding="utf-8").splitlines()
    start = next(i for i, ln in enumerate(lines) if ln.strip() == f"- name: {name}")
    run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
    indent = len(lines[run]) - len(lines[run].lstrip()) + 2
    body = []
    for ln in lines[run + 1:]:
        if ln.strip() and len(ln) - len(ln.lstrip()) < indent:
            break
        body.append(ln[indent:])
    return "\n".join(body) + "\n"


_daily_text = _DAILY.read_text(encoding="utf-8")
_inputs = _daily_text[_daily_text.index("  workflow_dispatch:\n"):_daily_text.index("\npermissions:")]
check("mav-index-daily.yml takes the dispatch input release (a string, empty by default) and hands it to the"
      " Latest stable release step only",
      "      release:\n" in _inputs and "        type: string\n" in _inputs.split("      release:\n", 1)[1]
      and '        default: ""' in _inputs.split("      release:\n", 1)[1]
      and _daily_text.count("inputs.release") == 1
      and "RELEASE: ${{ inputs.release || '' }}" in _daily_text, _inputs)
with tempfile.TemporaryDirectory() as _tmp:
    _ws = Path(_tmp)
    (_ws / "bin").mkdir()
    # One GitHub for both jobs: the listing lags behind STUB_NEW (it shows
    # only STUB_LISTED), while asking for a release by its tag finds it
    # (STUB_BY_TAG: tag=draft,prerelease); gh workflow run writes its args.
    (_ws / "bin" / "gh").write_text(
        '#!/usr/bin/env bash\n'
        'echo "$*" >> "$PWD/gh-log.txt"\n'
        'if [ "$1" = api ]; then\n'
        '  case "$2" in\n'
        '    *"/releases/tags/"*)\n'
        '      t="${2##*/}"\n'
        '      for e in $STUB_BY_TAG; do\n'
        '        if [ "${e%%=*}" = "$t" ]; then\n'
        '          f="${e#*=}"\n'
        '          [ "$f" = "false,false" ] && echo true || echo false; exit 0\n'
        '        fi\n'
        '      done\n'
        '      echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;\n'
        '    *) printf "%s\\n" $STUB_LISTED; exit 0 ;;\n'
        '  esac\n'
        'fi\n'
        'echo "$*" > "$PWD/gh-run.txt"\n')
    (_ws / "bin" / "gh").chmod(0o755)
    _start, _stable = step_script("Start mav-index-daily.yml"), daily_step("Latest stable release")
    _gh_path = f"{_ws / 'bin'}:{os.environ['PATH']}"
    for _case, _listed, _by_tag, _want_tag, _want_text in (
        ("the new release not listed yet, confirmed by its tag", "v1.10.23 v1.10.22", "v1.10.24=false,false",
         "v1.10.24", ""),
        ("the new release listed by then", "v1.10.24 v1.10.23", "v1.10.24=false,false", "v1.10.24", ""),
        ("the tag not found by GitHub either: the listing decides", "v1.10.23 v1.10.22", "",
         "v1.10.23", "::warning title=Release input ignored::v1.10.24 is not a published stable release"),
        ("the tag a prerelease by GitHub's answer: the listing decides", "v1.10.23", "v1.10.24=false,true",
         "v1.10.23", "::warning title=Release input ignored::"),
        ("the tag a draft by GitHub's answer: the listing decides", "v1.10.23", "v1.10.24=true,false",
         "v1.10.23", "::warning title=Release input ignored::"),
    ):
        for _f in ("gh-run.txt", "gh-log.txt"):
            (_ws / _f).unlink(missing_ok=True)
        _done, _ = bash(_start, _ws, PATH=_gh_path, TAG="v1.10.24", STUB_LISTED=_listed, STUB_BY_TAG=_by_tag,
                        GH_TOKEN="x", GH_REPO="o/r")
        _ran = (_ws / "gh-run.txt").read_text().split() if (_ws / "gh-run.txt").exists() else []
        _inputs_ = dict(a.split("=", 1) for a in _ran[_ran.index("-f") + 1::2]) if "-f" in _ran else {}
        _done2, _out2 = bash(_stable, _ws, PATH=_gh_path, STUB_LISTED=_listed, STUB_BY_TAG=_by_tag, GH_TOKEN="x",
                             GITHUB_REPOSITORY="o/r", RELEASE=_inputs_.get("release", ""))
        check(f"release to Pages under a lagging listing, {_case}: the dispatch names v1.10.24, the daily run"
              f" builds against {_want_tag}",
              _done.returncode == 0 and _inputs_ == {"timetables": "true", "release": "v1.10.24"}
              and _done2.returncode == 0 and _out2.get("tag") == _want_tag and _want_text in _done2.stdout,
              repr((_done.stdout, _ran, _done2.returncode, _done2.stdout, _done2.stderr, _out2)))
    # Without the input (a cron, an owner's dispatch) the listing alone
    # decides, and GitHub is not asked about any tag; a value that is not
    # vX.Y.Z is never put into an API path.
    for _case, _rel, _want_tag, _want_text in (
        ("no input", "", "v1.10.23", ""),
        ("an input that is not vX.Y.Z", "v1.10.24/../../x", "v1.10.23",
         "::warning title=Release input ignored::The input release is not vX.Y.Z"),
        ("a prerelease-looking input", "v1.10.24-rev.1", "v1.10.23", "::warning title=Release input ignored::"),
    ):
        (_ws / "gh-log.txt").unlink(missing_ok=True)
        _done2, _out2 = bash(_stable, _ws, PATH=_gh_path, STUB_LISTED="v1.10.23", STUB_BY_TAG="v1.10.24=false,false",
                             GH_TOKEN="x", GITHUB_REPOSITORY="o/r", RELEASE=_rel)
        _log = (_ws / "gh-log.txt").read_text()
        check(f"the daily Latest stable release step with {_case}: the listing decides, no tag asked for",
              _done2.returncode == 0 and _out2.get("tag") == _want_tag and _want_text in _done2.stdout
              and "/releases/tags/" not in _log, repr((_done2.stdout, _done2.stderr, _out2, _log)))
check("the release runs from a v* tag push or from main",
      re.search(r"^  push:\n    tags:\n      - \"v\*\"$", _wf_text, re.M) is not None
      and '[ "${GITHUB_EVENT_NAME}" = "workflow_dispatch" ] && [ "${GITHUB_REF}" != "refs/heads/main" ]' in _wf_text)

# The city index to bridge a feed whose new timetable starts after today
# from (build_city_index.py BRIDGE_ENV): the previous release's, with its
# shapes folder, or bridge_from's. A release without a shapes folder
# (unzip exits 11) must not stop the run; a bridge_from without one must.
GH_STUB = """#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$STUB_GH_LOG"
dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = --dir ]; then dir="$2"; shift; fi
  shift
done
mkdir -p "$dir"
cp "$STUB_ZIP" "$dir/hungarian-transport-frontend.zip"
"""
BKK_STEP = step_script("BKK timetable")
# The builder, stubbed, and the previous release's integration zip.
BKK_BUILDER = """import gzip, json, os, sys
if os.environ["STUB_BKK"] != "ok":
    sys.exit("stub: BKK download failed")
gzip.open("bkk-index.json.gz", "wt").write(json.dumps({"v": 29, "feed": "new"}))
"""
BKK_GH = """#!/usr/bin/env bash
set -euo pipefail
[ -f previous.zip ] || exit 1
mkdir -p .bkk
cp previous.zip .bkk/hungarian-transport.zip
"""
PREV_STEP = step_script("Previous release indexes")
BRIDGE_STEP = step_script("City index to bridge from")
_wf_bridge = WORKFLOW.read_text(encoding="utf-8")
check("bridge_from is a dispatch input, empty by default, read only through the environment",
      "      bridge_from:\n" in _wf_bridge and _wf_bridge.count("inputs.bridge_from") == 2
      and "BRIDGE_FROM: ${{ github.event.inputs.bridge_from }}" in _wf_bridge
      and "if: github.event.inputs.bridge_from != ''" in _wf_bridge)


def frontend_zip(path: Path, *, shapes: bool) -> Path:
    with zipfile.ZipFile(path, "w") as z:
        for name in ("volan-index.json.gz", "city-index.json.gz", "hungarian-transport.js"):
            z.writestr(name, gzip.compress(b"{}", mtime=0))
        if shapes:
            z.writestr("city-shapes-0123456789/0.json.gz", gzip.compress(b"[]", mtime=0))
    return path


with tempfile.TemporaryDirectory() as tmp_name:
    tmp = Path(tmp_name)
    stub_bin = tmp / "bin"
    stub_bin.mkdir()
    (stub_bin / "gh").write_text(GH_STUB)
    (stub_bin / "gh").chmod(0o755)

    def run_step(script: str, name: str, *, shapes: bool, **env: str) -> tuple[subprocess.CompletedProcess, str, str]:
        ws = tmp / name
        ws.mkdir()
        genv, log = ws / "github_env", ws / "gh.log"
        genv.write_text("")
        log.write_text("")
        done, _out = bash(script, ws, PATH=f"{stub_bin}:{os.environ['PATH']}", GITHUB_ENV=str(genv),
                          GITHUB_REPOSITORY="o/r", STUB_GH_LOG=str(log),
                          STUB_ZIP=str(frontend_zip(tmp / f"{name}.zip", shapes=shapes)), **env)
        return done, genv.read_text(), log.read_text()

    done, genv, _log = run_step(PREV_STEP, "prev-shapes", shapes=True, BASELINE="v1.10.25")
    check("the previous release's city index with its shapes is the one to bridge from and to carry a failed feed from",
          done.returncode == 0 and genv == "HUNGARIAN_TRANSPORT_BRIDGE_INDEX=.baseline/city/city-index.json.gz\n"
          "HUNGARIAN_TRANSPORT_CARRY_INDEX=.baseline/city/city-index.json.gz\n"
          and (tmp / "prev-shapes" / ".baseline" / "city" / "city-shapes-0123456789" / "0.json.gz").is_file(),
          repr((done.returncode, done.stderr[-400:], genv)))
    done, genv, _log = run_step(PREV_STEP, "prev-no-shapes", shapes=False, BASELINE="v1.10.25")
    check("a previous release without a city shapes folder does not stop the run, bridges and carries nothing",
          done.returncode == 0 and genv == "" and (tmp / "prev-no-shapes" / "city-index.json.gz").is_file(),
          repr((done.returncode, done.stderr[-400:], genv)))
    done, genv, log = run_step(BRIDGE_STEP, "bridge-ok", shapes=True, BRIDGE_FROM="v1.10.24")
    check("bridge_from: that release's city index with its shapes is the one to bridge from",
          done.returncode == 0 and genv == "HUNGARIAN_TRANSPORT_BRIDGE_INDEX=.bridge/city-index.json.gz\n"
          and "release download v1.10.24 --repo o/r" in log
          and (tmp / "bridge-ok" / ".bridge" / "city-shapes-0123456789" / "0.json.gz").is_file()
          and not (tmp / "bridge-ok" / "bridge").exists(),
          repr((done.returncode, done.stderr[-400:], genv, log)))
    done, genv, _log = run_step(BRIDGE_STEP, "bridge-no-shapes", shapes=False, BRIDGE_FROM="v1.10.24")
    check("bridge_from without a city shapes folder stops the run",
          done.returncode == 1 and genv == "" and "No city index to bridge from" in done.stdout,
          repr((done.returncode, done.stdout[-400:], genv)))
    done, genv, log = run_step(BRIDGE_STEP, "bridge-bad", shapes=True, BRIDGE_FROM="v1.10.24; touch pwned")
    check("a bridge_from that is not a release tag stops the run before any download",
          done.returncode == 1 and genv == "" and log == "" and not (tmp / "bridge-bad" / "pwned").exists(),
          repr((done.returncode, done.stdout[-400:], log)))

if failed:
    print(f"{failed} failed")
    sys.exit(1)
with tempfile.TemporaryDirectory() as tmp_name:
    tmp = Path(tmp_name)

    def bkk_step(name: str, *, built: bool, previous: dict | None, baseline: str = "v1.2.2"):
        """The BKK step's exit code, the index it left and its output;
        previous: the last release's index, {} for a release without one."""
        ws = tmp / name
        (ws / "scripts").mkdir(parents=True)
        (ws / "bin").mkdir()
        (ws / "bin" / "gh").write_text(BKK_GH)
        (ws / "bin" / "gh").chmod(0o755)
        (ws / "scripts" / "build_bkk_index.py").write_text(BKK_BUILDER)
        (ws / "scripts" / "gtfs_compact.py").write_text("INDEX_SCHEMA = 29\n")
        if previous is not None:
            with zipfile.ZipFile(ws / "previous.zip", "w") as z:
                z.writestr("manifest.json", "{}")
                if previous:
                    z.writestr("www/bkk-index.json.gz", gzip.compress(json.dumps(previous).encode(), mtime=0))
        done, _out = bash(BKK_STEP, ws, PATH=f"{ws / 'bin'}:{os.environ['PATH']}", GITHUB_REPOSITORY="o/r",
                          BASELINE=baseline, STUB_BKK="ok" if built else "")
        out = ws / "bkk-index.json.gz"
        index = json.loads(gzip.decompress(out.read_bytes())) if out.exists() else None
        return done.returncode, index, done.stdout

    last = {"v": 29, "feed": "last"}
    got = bkk_step("built", built=True, previous=last)
    check("a release ships BKK's timetable of its day", got[:2] == (0, {"v": 29, "feed": "new"}), repr(got))
    got = bkk_step("failed", built=False, previous=last)
    check("BKK's download failed: the previous release's timetable ships again, with a warning",
          got[:2] == (0, last) and "::warning title=BKK timetable not rebuilt::" in got[2], repr(got))
    for name, previous, baseline in (("schema", {"v": 28, "feed": "last"}, "v1.2.2"), ("no-index", {}, "v1.2.2"),
                                     ("no-asset", None, "v1.2.2"), ("no-release", None, "")):
        got = bkk_step(name, built=False, previous=previous, baseline=baseline)
        check(f"BKK's download failed and nothing to keep ({name}): the release goes out without it",
              got[:2] == (0, None) and "::warning title=No BKK timetable::" in got[2], repr(got))

print("release workflow tests passed")
