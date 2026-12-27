#!/usr/bin/env python3
"""The release workflow's "Resolve tag" step, run as written in release.yml
against a stub gh (releases from a fixture, filtered by the step's own --jq
through jq) and a git that refuses every call (the step needs none). No
network."""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parent.parent / ".github" / "workflows" / "release.yml"

failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


def resolve_script() -> str:
    """The run: block of the step named "Resolve tag", dedented."""
    lines = WORKFLOW.read_text(encoding="utf-8").splitlines()
    start = next(i for i, ln in enumerate(lines) if ln.strip() == "- name: Resolve tag" and "id: ver" in lines[i + 1])
    run = next(i for i in range(start, len(lines)) if lines[i].strip() == "run: |")
    indent = len(lines[run]) - len(lines[run].lstrip()) + 2
    body = []
    for ln in lines[run + 1:]:
        if ln.strip() and len(ln) - len(ln.lstrip()) < indent:
            break
        body.append(ln[indent:])
    return "\n".join(body) + "\n"


GH_STUB = """#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
if os.environ.get("STUB_FAIL") == "1":
    print("HTTP 502: Bad Gateway", file=sys.stderr)
    sys.exit(1)
if args[:2] == ["release", "list"]:
    jq = args[args.index("--jq") + 1]
    fields = args[args.index("--json") + 1].split(",")
    rows = [{k: r[k] for k in fields} for r in json.loads(os.environ["STUB_RELEASES"])]
    sys.exit(subprocess.run(["jq", "-r", jq], input=json.dumps(rows), text=True).returncode)
if args[:1] == ["api"] and "/git/ref/tags/" in args[1]:
    tag = args[1].rsplit("/", 1)[1]
    if tag in os.environ.get("STUB_BARE_TAGS", "").split():
        print("refs/tags/" + tag)
        sys.exit(0)
    print("gh: Not Found (HTTP 404)", file=sys.stderr)
    sys.exit(1)
print("unexpected gh " + " ".join(args), file=sys.stderr)
sys.exit(2)
"""

GIT_STUB = """#!/bin/sh
echo "unexpected git $*" >&2
exit 2
"""


def rel(tag: str, created: str, published: str | None = None) -> dict:
    return {
        "tagName": tag,
        "isPrerelease": "-rev." in tag or "-rc." in tag,
        "createdAt": created,
        "publishedAt": published or created,
    }


def run(releases: list[dict], event: str = "workflow_dispatch", bump: str = "rev", ref_type: str = "branch",
        ref_name: str = "main", fail: bool = False, bare: str = "", notes: str = "all",
        extra_notes: dict[str, str] | None = None) -> tuple[int, dict, str]:
    """Run the step; releases are in gh's own order (createdAt, newest first).
    notes: the docs/releases/<version>.md files in the checkout: "all" writes
    one for every version a stable dispatch could resolve to, its first
    line naming that version as the real ones do, "" none, "renamed" each
    with the first line of the version one patch below (a file renamed to
    the number the run resolved)."""
    with tempfile.TemporaryDirectory() as tmp:
        tmpdir = Path(tmp)
        if notes in ("all", "renamed"):
            (tmpdir / "docs" / "releases").mkdir(parents=True)
            for major in range(1, 3):
                for minor in range(0, 12):
                    for patch in range(0, 30):
                        named = f"{major}.{minor}.{patch if notes == 'all' else patch - 1}"
                        (tmpdir / "docs" / "releases" / f"{major}.{minor}.{patch}.md").write_text(
                            f"Hungarian transport {named}. Includes fresh Volán and city GTFS indexes.\n\nnotes\n")
        for version, first in (extra_notes or {}).items():
            (tmpdir / "docs" / "releases").mkdir(parents=True, exist_ok=True)
            (tmpdir / "docs" / "releases" / f"{version}.md").write_text(f"{first}\n\nnotes\n")
        bindir = tmpdir / "bin"
        bindir.mkdir()
        for name, body in (("gh", GH_STUB), ("git", GIT_STUB)):
            p = bindir / name
            p.write_text(body)
            p.chmod(p.stat().st_mode | stat.S_IXUSR)
        script = tmpdir / "resolve.sh"
        script.write_text(resolve_script())
        out = tmpdir / "output"
        out.touch()
        env = {
            "PATH": f"{bindir}{os.pathsep}{os.environ['PATH']}",
            "GITHUB_OUTPUT": str(out),
            "GITHUB_EVENT_NAME": event,
            "GITHUB_REF_TYPE": ref_type,
            "GITHUB_REF_NAME": ref_name,
            "GITHUB_SHA": "f" * 40,
            "GITHUB_REPOSITORY": "bator/hungarian-transport",
            "BUMP": bump,
            "STUB_RELEASES": json.dumps(releases),
            "STUB_FAIL": "1" if fail else "0",
            "STUB_BARE_TAGS": bare,
        }
        proc = subprocess.run(["bash", str(script)], env=env, cwd=tmpdir, capture_output=True, text=True, timeout=60)
        outputs = dict(ln.split("=", 1) for ln in out.read_text().splitlines() if "=" in ln)
        return proc.returncode, outputs, proc.stdout + proc.stderr


if not shutil.which("jq"):
    print("FAIL jq is required to run the release resolve tests")
    sys.exit(1)

# v1.9.15 is a (past) weekly timetable release tagged on v1.9.14's commit:
# same createdAt, and gh may list the older one first on the tie.
T = "2026-10-21T07:33:17Z"
tie = [rel("v1.9.14", T, "2026-10-21T07:40:10Z"), rel("v1.9.15", T, "2026-10-26T02:41:00Z"),
       rel("v1.9.13", "2026-10-20T05:39:11Z")]
code, o, log = run(tie)
check("rev dispatch: tie on createdAt numbers from the higher stable",
      code == 0 and o.get("tag") == "v1.9.17-rev.1" and o.get("baseline") == "v1.9.15"
      and o.get("ref") == "f" * 40 and o.get("target") == "f" * 40, f"{code} {o} {log}")
code, o, log = run(tie, bump="patch")
check("patch dispatch: tie on createdAt picks the higher stable", code == 0 and o.get("tag") == "v1.9.16"
      and o.get("baseline") == "v1.9.15", f"{code} {o} {log}")
code, o, log = run(tie, event="push", ref_type="tag", ref_name="v1.9.16")
check("tag push: baseline is the last published release", code == 0 and o.get("tag") == "v1.9.16"
      and o.get("baseline") == "v1.9.15", f"{code} {o} {log}")
check("the resolve step emits only tag, create, ref, baseline and target (no timetable-release outputs)",
      set(o) == {"tag", "create", "ref", "baseline", "target"}, repr(o))

# An older version tagged (and published) after the newest one.
late = [rel("v1.8.9", "2026-10-21T09:00:00Z"), rel("v1.9.14", T), rel("v1.9.13", "2026-10-20T05:39:11Z")]
code, o, log = run(late)
check("rev dispatch: an older tag created later does not win, the next patch stays free",
      code == 0 and o.get("tag") == "v1.9.16-rev.1", f"{code} {o} {log}")
code, o, log = run(late, bump="patch")
check("patch dispatch: an older tag created later does not win", code == 0 and o.get("tag") == "v1.9.15", f"{code} {o} {log}")

# A -rev series open two patches above the stable; 1.10.0 vs 1.9.x sorts by version.
revs = [rel("v1.9.16-rev.3", "2026-10-22T10:00:00Z"), rel("v1.9.16-rev.2", "2026-10-22T09:00:00Z"),
        rel("v1.9.14", T), rel("v1.9.9", "2026-10-19T07:05:11Z")]
code, o, log = run(revs)
check("rev dispatch continues the open series", code == 0 and o.get("tag") == "v1.9.16-rev.4"
      and o.get("baseline") == "v1.9.16-rev.3", f"{code} {o} {log}")
code, o, log = run(revs, bump="patch")
check("patch dispatch takes the open series' number", code == 0 and o.get("tag") == "v1.9.16", f"{code} {o} {log}")
code, o, log = run(revs, bump="minor")
check("minor dispatch starts the next minor", code == 0 and o.get("tag") == "v1.10.0", f"{code} {o} {log}")
code, o, log = run(revs, bump="major")
check("major dispatch starts the next major", code == 0 and o.get("tag") == "v2.0.0", f"{code} {o} {log}")
# A series on the next patch (left by a refresh that had no room below it)
# is not continued: rev numbering is unchanged, two patches up.
code, o, log = run([rel("v1.9.15-rev.2", "2026-10-22T10:00:00Z"), rel("v1.9.14", T)])
check("rev dispatch: a series on the next patch stays behind, the new one starts two up", code == 0
      and o.get("tag") == "v1.9.16-rev.1", f"{code} {o} {log}")

# A stable dispatch without docs/releases/<version>.md on the commit stops in
# the resolve job (an open -rev series may have moved the number the notes
# were written for); a rev dispatch needs none.
code, o, log = run(revs, bump="patch", notes="")
check("patch dispatch without release notes for the resolved version fails early",
      code != 0 and "No release notes" in log and "1.9.16.md" in log and not o.get("tag"), f"{code} {o} {log}")
code, o, log = run(revs, bump="rev", notes="")
check("rev dispatch needs no release notes", code == 0 and o.get("tag") == "v1.9.16-rev.4", f"{code} {o} {log}")
# Notes renamed to the resolved number still name the version they were
# written for in their first line: published, they would name another
# release (the pack step checks the same, scripts/test_release_workflow.py).
code, o, log = run(revs, bump="patch", notes="renamed")
check("patch dispatch whose release notes name another version in their first line fails early",
      code != 0 and "Release notes of another version" in log and "1.9.16.md does not name 1.9.16" in log
      and not o.get("tag"), f"{code} {o} {log}")
code, o, log = run(revs, bump="rev", notes="renamed")
check("rev dispatch reads no release notes, renamed or not", code == 0 and o.get("tag") == "v1.9.16-rev.4",
      f"{code} {o} {log}")
minor = [rel("v1.9.20", "2026-10-22T10:00:00Z"), rel("v1.10.0", T)]
code, o, log = run(minor, bump="patch")
check("1.10.0 ranks above 1.9.20", code == 0 and o.get("tag") == "v1.10.1", f"{code} {o} {log}")

# Fail closed.
code, o, log = run(tie, fail=True)
check("GitHub API failure stops the run", code != 0 and "tag" not in o and "Could not list" in log, f"{code} {o} {log}")
code, o, log = run(tie, bare="v1.9.17-rev.1")
check("a bare tag on the resolved version stops the run", code != 0 and "tag" not in o
      and "v1.9.17-rev.1 already exists" in log, f"{code} {o} {log}")
for bad in ("v1.10", "v1.9.16-beta.1", "v1.9.16-rev.", "1.9.16", "v1.9.16\nv2.0.0"):
    code, o, log = run(tie, event="push", ref_type="tag", ref_name=bad)
    check(f"a pushed tag {bad!r} that is not vX.Y.Z(-rev.N) stops the run before any output",
          code != 0 and o == {} and "is not vX.Y.Z, vX.Y.Z-rev.N or vX.Y.Z-rc.N" in log, f"{code} {o} {log}")
code, o, log = run(tie, event="push", ref_type="tag", ref_name="v1.9.17-rev.2")
check("a pushed -rev.N tag passes the tag check", code == 0 and o.get("tag") == "v1.9.17-rev.2", f"{code} {o} {log}")
code, o, log = run(tie, event="push", ref_type="tag", ref_name="v1.10.0-rc.1")
check("a pushed -rc.N tag passes the tag check", code == 0 and o.get("tag") == "v1.10.0-rc.1", f"{code} {o} {log}")

# rc: a pre-release of the next minor, with its own notes; an open rc series continues.
rc_notes = {"1.10.0-rc.1": "# v1.10.0-rc.1 (Test Pre-release)", "1.10.0-rc.3": "# v1.10.0-rc.3 (Test Pre-release)"}
code, o, log = run(tie, bump="rc", extra_notes=rc_notes)
check("rc dispatch: the next minor's first release candidate", code == 0 and o.get("tag") == "v1.10.0-rc.1",
      f"{code} {o} {log}")
code, o, log = run([rel("v1.10.0-rc.2", "2026-10-22T10:00:00Z")] + tie, bump="rc", extra_notes=rc_notes)
check("rc dispatch continues the open rc series", code == 0 and o.get("tag") == "v1.10.0-rc.3", f"{code} {o} {log}")
# An rc published last (after the tie's v1.9.15, published 2026-10-26).
last_rc = [rel("v1.10.0-rc.2", "2026-10-27T10:00:00Z")] + tie
code, o, log = run(last_rc, bump="rc", extra_notes=rc_notes)
check("rc dispatch: its baseline is the last release, the rc before it", code == 0
      and o.get("baseline") == "v1.10.0-rc.2", f"{code} {o} {log}")
code, o, log = run(last_rc, bump="minor")
check("minor dispatch after an rc: the baseline is the last release that is no rc", code == 0
      and o.get("tag") == "v1.10.0" and o.get("baseline") == "v1.9.15", f"{code} {o} {log}")
# The same rule on the other ways to a stable: its tag pushed, and an -rev
# published between the rc and the stable (which takes that -rev's indexes).
code, o, log = run(last_rc, event="push", ref_type="tag", ref_name="v1.10.0")
check("stable tag pushed after an rc: the baseline is the last release that is no rc", code == 0
      and o.get("tag") == "v1.10.0" and o.get("baseline") == "v1.9.15", f"{code} {o} {log}")
code, o, log = run(last_rc, event="push", ref_type="tag", ref_name="v1.10.0-rc.3")
check("rc tag pushed after an rc: its baseline is the rc before it", code == 0
      and o.get("baseline") == "v1.10.0-rc.2", f"{code} {o} {log}")
code, o, log = run(last_rc, bump="rev")
check("rev dispatch after an rc: the baseline is the last release that is no rc", code == 0
      and o.get("tag") == "v1.9.17-rev.1" and o.get("baseline") == "v1.9.15", f"{code} {o} {log}")
code, o, log = run([rel("v1.9.17-rev.1", "2026-10-28T10:00:00Z")] + last_rc, bump="minor")
check("minor dispatch after an rc and an -rev: the baseline is the -rev", code == 0
      and o.get("tag") == "v1.10.0" and o.get("baseline") == "v1.9.17-rev.1", f"{code} {o} {log}")
code, o, log = run([rel("v1.10.0-rc.1", T)], event="push", ref_type="tag", ref_name="v1.10.0")
check("stable tag pushed with only an rc published: no baseline", code == 0 and o.get("tag") == "v1.10.0"
      and o.get("baseline") == "", f"{code} {o} {log}")
code, o, log = run(tie, bump="rc")
check("rc dispatch without notes for its version fails early", code != 0 and "No release notes" in log
      and not o.get("tag"), f"{code} {o} {log}")

code, o, log = run([rel("v1.9.16-rev.1", T)])
check("no stable release: nothing to release", code == 0 and o.get("tag") == "" and o.get("create") == "false",
      f"{code} {o} {log}")

if failed:
    sys.exit(1)
print("release resolve tests passed")
