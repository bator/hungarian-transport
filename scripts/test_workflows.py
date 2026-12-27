#!/usr/bin/env python3
"""What the workflows must cover, read from their text: every scripts test
runs in CI and in the release, the MÁV index check runs for a change to any
file its build imports, assembles the daily Pages site offline and keeps its
artifacts when it fails, PR-Agent is installed from a hashed package list and
its status comment names the commit that was reviewed, and the shell
and workflow linters run pinned and checksummed. No network."""
from __future__ import annotations

import ast
import importlib.util
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WF = ROOT / ".github" / "workflows"

failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failed
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f" — {detail}"))
    if not ok:
        failed += 1


def step(text: str, marker: str) -> str:
    """The step (from its "- " line to the next one at that indent) holding
    marker; "" when no line does."""
    lines = text.splitlines()
    at = next((i for i, ln in enumerate(lines) if marker in ln), None)
    if at is None:
        return ""
    start = next(i for i in range(at, -1, -1) if lines[i].lstrip().startswith("- "))
    indent = len(lines[start]) - len(lines[start].lstrip())
    end = next((i for i in range(start + 1, len(lines))
                if lines[i].strip() and len(lines[i]) - len(lines[i].lstrip()) <= indent), len(lines))
    return "\n".join(lines[start:end])


def local_imports(path: Path, seen: set[Path]) -> set[Path]:
    """The scripts/*.py modules path imports, and theirs."""
    if path in seen:
        return seen
    seen.add(path)
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else (
            [node.module] if isinstance(node, ast.ImportFrom) and node.module and not node.level else [])
        for name in names:
            dep = path.parent / f"{name.split('.')[0]}.py"
            if dep.is_file():
                local_imports(dep, seen)
    return seen


validate = (WF / "validate.yml").read_text(encoding="utf-8")
release = (WF / "release.yml").read_text(encoding="utf-8")
mav = (WF / "mav-index.yml").read_text(encoding="utf-8")

tests = sorted(p.relative_to(ROOT).as_posix() for p in (ROOT / "scripts").glob("test_*.py"))
missing = [t for t in tests if f"python3 {t}" not in validate]
check("validate.yml runs every scripts/test_*.py", not missing, repr(missing))
loop = step(release, "- name: GTFS script and helper tests")
missing = [t for t in tests if t not in loop]
check("release.yml's GTFS test step runs every scripts/test_*.py", not missing, repr(missing))

sparse = step(release, "path: .release-tools")
used = set(re.findall(r"\.release-tools/(scripts/[\w.-]+)", release))
checked_out = set(re.findall(r"^\s+(scripts/[\w.-]+)$", sparse, re.M))
check("release.yml checks out every .release-tools script it runs",
      bool(used) and used <= checked_out, repr(sorted(used - checked_out)))

paths_block = mav.split("paths:", 1)[1].split("\n\n", 1)[0] if "paths:" in mav else ""
listed = set(re.findall(r"^\s+- (\S+)$", paths_block, re.M))
needed = {p.relative_to(ROOT).as_posix() for p in local_imports(ROOT / "scripts" / "build_mav_index.py", set())}
needed |= {"scripts/release_mav_index.sh", "custom_components/hungarian_transport/mav_index.py",
           "custom_components/hungarian_transport/gtfs_feed.py", ".github/workflows/mav-index.yml"}
check("mav-index.yml runs for a change to every file the MÁV build imports",
      needed <= listed, repr(sorted(needed - listed)))

pages_step = step(mav, "- name: Pages site (not published)")
check("mav-index.yml assembles the daily workflow's whole site offline (no live site, nothing published)",
      "scripts/pages_timetables.py" in listed and "python3 scripts/pages_timetables.py assemble" in pages_step
      and "--live-dir" in pages_step and "--live-url" not in pages_step and '--mav-part "$RUNNER_TEMP/mav-part"' in pages_step,
      pages_step)

upload = step(mav, "actions/upload-artifact@")
check("the MÁV index artifact is kept when a step failed, the second build included",
      "!cancelled()" in upload and "mav-index.again.json.gz" in upload and "mav-index.json.gz" in upload,
      upload)

build_step = step(release, "- name: Build GTFS indexes")
baseline_step = step(release, "- name: Previous release indexes")
check("a code release builds every city feed afresh against the previous release's indexes,"
      " a failed feed carried from the previous release's city index",
      "HUNGARIAN_TRANSPORT_CARRY_INDEX=.baseline/city/city-index.json.gz" in baseline_step
      and "python3 scripts/build_city_index.py" in build_step
      and "unzip -o -j baseline/hungarian-transport-frontend.zip volan-index.json.gz city-index.json.gz -d ."
      in baseline_step, build_step)

# PR-Agent's status comment (.github/scripts/pr_agent_rounds.py, as the
# workflow runs it) against a stub GitHub API: commit A was reviewed, B is
# pushed while the review runs.
pr_agent = (WF / "pr-agent.yml").read_text(encoding="utf-8")
_spec = importlib.util.spec_from_file_location("pr_agent_rounds", ROOT / ".github" / "scripts" / "pr_agent_rounds.py")
rounds = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rounds)
A, B = "a" * 40, "b" * 40
# A clean first review: PR-Agent 0.51 adds no hidden state to it.
CLEAN = "<!-- pr-agent:review:full -->\n<strong>No major issues detected</strong>"
FOUND = ('<!-- pr-agent:review:full -->\n<!-- pr-agent-review-state:v1\n{"findings":[{"body":"**Bug**\\n\\ntext",'
         '"state":"ACTIVE"}],"last_run":{"complete":true,"head_sha":"' + A + '"}}\n-->')


def pr_agent_status(review: str | None, head_at_start: str | None, head_now: str) -> str | None:
    """The status comment --status posts after `--head` ran at
    head_at_start (None: that call failed); None when it posts none."""
    posted: list[str] = []
    heads = [head_at_start, head_now]

    def api(token: str, url: str, data: dict | None = None, method: str = "GET"):
        if data is not None:
            posted.append(data["body"])
            return {}
        if "/comments?" in url:
            return [{"user": {"login": rounds.BOT}, "body": review, "url": "x"}] if review and url.endswith("&page=1") else []
        head = heads.pop(0)
        if head is None:
            raise OSError("HTTP 502")
        return {"head": {"sha": head}}

    saved, rounds.api = dict(os.environ), api
    try:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "output"
            out.touch()
            os.environ.update(GITHUB_REPOSITORY="o/r", PR_NUMBER="1", GITHUB_TOKEN="x", GITHUB_OUTPUT=str(out))
            rounds.head()
            os.environ["HEAD_BEFORE"] = out.read_text().strip().removeprefix("sha=")
            rounds.status()
    finally:
        os.environ.clear()
        os.environ.update(saved)
    return posted[0] if posted else None


status = pr_agent_status(CLEAN, A, B) or ""
check("PR-Agent status after a clean first review: the commit reviewed, not the one pushed meanwhile",
      "reviewed `aaaaaaa` (round 1 of 3). No issues found" in status
      and "`bbbbbbb` was pushed since then: this review does not cover it." in status, status)
status = pr_agent_status(FOUND, B, B) or ""
check("PR-Agent status: the commit in PR-Agent's own state goes first",
      "reviewed `aaaaaaa`" in status and "`bbbbbbb` was pushed since then" in status, status)
status = pr_agent_status(CLEAN, A, A) or ""
check("PR-Agent status without a push meanwhile says nothing of another commit",
      "reviewed `aaaaaaa`" in status and "pushed since" not in status, status)
check("PR-Agent status: none when the reviewed commit is unknown, none before a review",
      pr_agent_status(CLEAN, None, B) is None and pr_agent_status(None, A, A) is None)
head_step = step(pr_agent, "- name: Head before the review")
check("pr-agent.yml reads the head right before the review and hands it to the status comment",
      "id: head" in head_step and "pr_agent_rounds.py --head" in head_step
      and pr_agent.index("- name: Head before the review") < pr_agent.index("- name: Run PR-Agent")
      and "HEAD_BEFORE: ${{ steps.head.outputs.sha || github.event.pull_request.head.sha }}"
      in step(pr_agent, "- name: Status comment"), head_step)

# What runs with the Anthropic key and a PR-write token: nothing resolved
# afresh on the day of the run.
agent_req = ROOT / ".github" / "scripts" / "pr_agent_requirements.txt"
agent_pins = [ln.strip() for ln in (agent_req.read_text(encoding="utf-8") if agent_req.is_file() else "")
              .replace("\\\n", " ").splitlines() if ln.strip() and not ln.startswith("#")]
loose = [p[:80] for p in agent_pins
         if not re.fullmatch(r"[a-z0-9._-]+==[^\s;]+(\s+;[^#]*?)?(\s+--hash=sha256:[0-9a-f]{64})+", p)]
check("PR-Agent's package list pins every package by version and sha256",
      any(p.startswith("pr-agent==") for p in agent_pins) and len(agent_pins) > 1 and not loose, repr(loose))
install = step(pr_agent, "- name: Install PR-Agent")
check("pr-agent.yml installs PR-Agent only from that list (hashes required, wheels only), checked out before it,"
      " with a pinned uv",
      re.search(r"uv pip install .*\\\n\s+--require-hashes --only-binary :all: -r \.github/scripts/pr_agent_requirements\.txt$",
                install, re.M) is not None
      and pr_agent.count("pip install") == 1
      and "sparse-checkout: .github/scripts" in pr_agent[:pr_agent.index("- name: Install PR-Agent")]
      and re.search(r'^\s+version: "\d+\.\d+\.\d+"\n\s+checksum: [0-9a-f]{64}$',
                    step(pr_agent, "astral-sh/setup-uv@"), re.M) is not None, install)

key_step = step(pr_agent, "- name: Anthropic key present")


def key_notice(key: str, fork_line_comment: str) -> tuple[str, str]:
    """What the key step prints, and its present output."""
    script = "\n".join(ln[10:] for ln in key_step.split("run: |\n", 1)[1].splitlines())
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "output"
        out.touch()
        proc = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, timeout=60, check=True, env={
            "PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(out), "ANTHROPIC_KEY": key, "FORK_LINE_COMMENT": fork_line_comment})
        return proc.stdout, out.read_text().strip()


fork_said, fork_present = key_notice("", "true")
none_said, none_present = key_notice("", "false")
check("PR-Agent asked in a line comment of a fork's pull request (no secrets there) points to a normal comment,"
      " and blames a missing secret only when that is the reason",
      "normal comment" in fork_said and "No ANTHROPIC_KEY" not in fork_said and fork_present == "present=false"
      and "No ANTHROPIC_KEY repository secret" in none_said and none_present == "present=false"
      and key_notice("k", "false") == ("", "present=true")
      and "FORK_LINE_COMMENT: ${{ github.event_name == 'pull_request_review_comment' &&"
      " github.event.pull_request.head.repo.full_name != github.repository }}" in key_step, fork_said + none_said)

integration = validate.split("\n  integration:\n", 1)[1].split("\n  integration-oldest:\n", 1)[0] \
    if "\n  integration:\n" in validate else ""
shuffled = step(integration, "- name: pytest in a random order")
random_req = (ROOT / "requirements_test_random.txt").read_text(encoding="utf-8") \
    if (ROOT / "requirements_test_random.txt").is_file() else ""
random_pins = [ln for ln in random_req.replace("\\\n", " ").splitlines() if ln.strip() and not ln.startswith("#")]
check("the integration tests run a second time in a shuffled order (pytest-randomly pinned by version and"
      " sha256, installed only for that step with --require-hashes, after the ordered run; the seed in the log),"
      " on the current Home Assistant only",
      re.search(r"^\s+pip install --require-hashes --no-deps -r requirements_test_random\.txt$", shuffled, re.M)
      is not None and "pip install pytest-randomly" not in validate
      and len(random_pins) == 1
      and re.fullmatch(r"pytest-randomly==\d+\.\d+\.\d+(\s+--hash=sha256:[0-9a-f]{64})+\s*", random_pins[0]) is not None
      and "--randomly-seed=\"$SEED\"" in shuffled and "-p randomly" in shuffled and "echo \"pytest-randomly seed:" in shuffled
      and "SEED: ${{ github.run_id }}" in shuffled
      and integration.index("- name: pytest\n") < integration.index("- name: pytest in a random order")
      and "randomly" not in (ROOT / "requirements_test.txt").read_text(encoding="utf-8")
      and "randomly" not in validate.split("\n  integration-oldest:\n", 1)[1], shuffled)

lint = step(validate, "- name: Install ShellCheck")
pins = re.findall(r"(SHELLCHECK|ACTIONLINT)_SHA256: ([0-9a-f]{64})$", lint, re.M)
urls = re.findall(r"(SHELLCHECK|ACTIONLINT)_URL: (https://github\.com/\S+/releases/download/v[\d.]+/\S+)$", lint, re.M)
check("ShellCheck and actionlint come from pinned release URLs with recorded sha256 sums",
      sorted(k for k, _ in pins) == ["ACTIONLINT", "SHELLCHECK"] and sorted(k for k, _ in urls) == ["ACTIONLINT", "SHELLCHECK"]
      and lint.count("sha256sum --check --strict") == 2, lint)
check("validate.yml runs ShellCheck on the shell scripts and actionlint on the workflows",
      "xargs -0 --no-run-if-empty shellcheck" in step(validate, "- name: ShellCheck")
      and re.search(r"^\s+actionlint$", step(validate, "- name: actionlint"), re.M) is not None)

if failed:
    print(f"{failed} failed")
    sys.exit(1)
print("workflow tests passed")
