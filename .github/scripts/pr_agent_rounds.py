"""Should PR-Agent run another automatic review on this pull request?

Rule (Bator, 2026-12-20): at most 3 automatic reviews per pull request, and
stop as soon as a review finds nothing. Commands asked for in a comment
(`/review`, `/improve`, ...) are not limited.

Reads PR-Agent's persistent review comment: its hidden
`pr-agent-review-state:v1` JSON lists the open (ACTIVE) findings, and the
number of rounds is the first review plus each "Persistent review ... updated"
comment. Reviews asked for with a `/review` comment update the same comment,
so they count as rounds too, and a clean manual review also ends the automatic
ones. If the comments cannot be read, the review runs (fails open).
Writes `run=true|false` to $GITHUB_OUTPUT.

With `--status` it instead writes a short status comment on the pull request
after the review, updated in place (Bator, 2026-12-21: "no feedback, I can't
tell what was fixed"): which commit was reviewed, which round, which findings
are open and which were fixed, and whether another automatic round follows.

With `--head`, run right before the review, it writes the pull request's head
commit as `sha=` to $GITHUB_OUTPUT. The workflow hands it to `--status` as
HEAD_BEFORE: a clean first review leaves no hidden state, so nothing else says
which commit was reviewed once another push has landed.
"""

import json
import os
import re
import sys
import urllib.request

MAX_ROUNDS = 3
BOT = "github-actions[bot]"
MARK = "<!-- pr-agent-status -->"


def api(token: str, url: str, data: dict | None = None, method: str = "GET"):
    req = urllib.request.Request(
        url if url.startswith("https://") else f"https://api.github.com/{url}",
        data=None if data is None else json.dumps(data).encode(),
        method=method,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def comments(repo: str, pr: int, token: str):
    page = 1
    while True:
        batch = api(token, f"repos/{repo}/issues/{pr}/comments?per_page=100&page={page}")
        if not batch:
            return
        yield from batch
        page += 1


def review_state(bodies: list[str]) -> tuple[str | None, int, list[dict] | None]:
    """The review comment, the number of rounds and the findings (None when
    the hidden state cannot be read)."""
    review = next((b for b in bodies if "<!-- pr-agent:review:full -->" in b), None)
    if review is None:
        return None, 0, None
    rounds = 1 + sum(1 for b in bodies if b.startswith("**[Persistent review]") and "updated to latest commit" in b)
    m = re.search(r"pr-agent-review-state:v1\s*(\{.*\})\s*-->", review, re.S)
    if m:
        try:
            return review, rounds, list(json.loads(m.group(1)).get("findings", []))
        except (ValueError, AttributeError):
            pass
    return review, rounds, None


def is_minor(finding: dict) -> bool:
    """A finding the reviewer marked "(minor)" at the start of its text."""
    parts = (finding.get("body") or "").split("\n\n", 1)
    return len(parts) == 2 and parts[1].lstrip().lower().startswith("(minor)")


def decide(bodies: list[str]) -> tuple[bool, str]:
    review, rounds, findings = review_state(bodies)
    if review is None:
        return True, "no review yet"
    # Only minor findings left: no need for another automatic round.
    active = None if findings is None else sum(1 for f in findings if f.get("state") == "ACTIVE" and not is_minor(f))
    if active is None:
        active = 0 if "No major issues detected" in review else 1
    if active == 0:
        return False, f"the last review found nothing (after round {rounds})"
    if rounds >= MAX_ROUNDS:
        return False, f"reached {MAX_ROUNDS} automatic rounds ({active} open findings)"
    return True, f"{active} open findings after round {rounds}"


def title(finding: dict) -> str:
    m = re.match(r"\s*\*\*(.+?)\*\*", finding.get("body") or "")
    return m.group(1).strip() if m else "Finding"


def status_text(bodies: list[str], repo: str, sha: str, head: str) -> str | None:
    """The status comment, None without a review: sha is the reviewed commit,
    head the pull request's head now."""
    review, rounds, findings = review_state(bodies)
    if review is None:
        return None
    # Unreadable hidden state: as in decide(), only "No major issues detected"
    # counts as clean, so the status never promises less than the gate does.
    unknown = findings is None and "No major issues detected" not in review
    findings = findings or []
    active = [f for f in findings if f.get("state") == "ACTIVE"]
    fixed = [f for f in findings if f.get("state") == "RESOLVED"]
    blocking = [f for f in active if not is_minor(f)]
    if findings:
        summary = f"{len(fixed)} fixed, {len(active)} open"
        if active and not blocking:
            summary += " (all minor)"
    else:
        summary = "the review state could not be read" if unknown else "no issues found"
    if unknown:
        todo = "see the review above."
    elif blocking:
        todo = "fix the open findings and push."
    elif active:
        todo = "the minor ones are optional."
    else:
        todo = "nothing to do."
    lines = [MARK, f"**PR-Agent status:** reviewed `{sha[:7]}` (round {min(rounds, MAX_ROUNDS)} of {MAX_ROUNDS}). {summary.capitalize()}: {todo}", ""]
    for f in active + fixed:
        label = ("💬 minor" if is_minor(f) else "⚠️ open") if f.get("state") == "ACTIVE" else "✅ fixed"
        where = f.get("path") or ""
        if where and f.get("line_start"):
            where = f"[`{where}:{f['line_start']}`](https://github.com/{repo}/blob/{f.get('last_seen_head_sha') or sha}/{where}#L{f['line_start']})"
        elif where:
            where = f"`{where}`"
        lines.append(f"- {label}: {title(f)}" + (f" ({where})" if where else ""))
    if findings:
        lines.append("")
    if head != sha:
        lines += [f"`{head[:7]}` was pushed since then: this review does not cover it.", ""]
    if not blocking and not unknown:
        lines.append("Automatic reviews stop here. Comment `/review` to run one again.")
    elif rounds >= MAX_ROUNDS:
        lines.append(f"That was the last of {MAX_ROUNDS} automatic reviews. Comment `/review` to run one again.")
    else:
        lines.append(f"The next push gets review round {rounds + 1} of {MAX_ROUNDS}.")
    return "\n".join(lines)


def reviewed_sha(bodies: list[str]) -> str | None:
    review = next((b for b in bodies if "<!-- pr-agent:review:full -->" in b), "")
    m = re.search(r'"last_run"\s*:\s*\{[^{}]*"head_sha"\s*:\s*"([0-9a-f]{40})"', review)
    return m.group(1) if m else None


def head_sha(repo: str, pr: int, token: str) -> str:
    return api(token, f"repos/{repo}/pulls/{pr}")["head"]["sha"]


def head() -> None:
    try:
        sha = head_sha(os.environ["GITHUB_REPOSITORY"], int(os.environ["PR_NUMBER"]), os.environ["GITHUB_TOKEN"])
    except Exception as err:  # noqa: BLE001 - only the status comment needs it, the review runs
        print(f"::warning::PR-Agent: the head commit could not be read ({err.__class__.__name__})")
        return
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"sha={sha}\n")


def status() -> None:
    try:
        repo = os.environ["GITHUB_REPOSITORY"]
        pr = int(os.environ["PR_NUMBER"])
        token = os.environ["GITHUB_TOKEN"]
        own = [c for c in comments(repo, pr, token) if c["user"]["login"] == BOT]
        bodies = [c.get("body") or "" for c in own]
        # The reviewed commit comes from PR-Agent's hidden state, or is the
        # head read before the review: if a push landed during the review,
        # the PR head is a commit nobody reviewed.
        sha = reviewed_sha(bodies) or os.environ.get("HEAD_BEFORE")
        if not sha:
            print("::warning::PR-Agent status: the reviewed commit is unknown, no status comment")
            return
        text = status_text(bodies, repo, sha, head_sha(repo, pr, token))
        if text is None:
            print("::notice::PR-Agent status: no review yet")
            return
        old = next((c for c in own if MARK in (c.get("body") or "")), None)
        if old is None:
            api(token, f"repos/{repo}/issues/{pr}/comments", {"body": text}, "POST")
        elif old.get("body") != text:
            api(token, old["url"], {"body": text}, "PATCH")
    except Exception as err:  # noqa: BLE001 - the status comment never fails the job
        print(f"::warning::PR-Agent status comment failed ({err.__class__.__name__})")


def main() -> None:
    try:
        repo = os.environ["GITHUB_REPOSITORY"]
        pr = int(os.environ["PR_NUMBER"])
        bodies = [c.get("body") or "" for c in comments(repo, pr, os.environ["GITHUB_TOKEN"]) if c["user"]["login"] == BOT]
        run, why = decide(bodies)
    except Exception as err:  # noqa: BLE001 - any failure: review rather than skip
        run, why = True, f"round check failed ({err.__class__.__name__}), reviewing anyway"
    print(f"::notice::PR-Agent automatic review {'runs' if run else 'skipped'}: {why}")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"run={'true' if run else 'false'}\n")


if __name__ == "__main__":
    if "--status" in sys.argv[1:]:
        status()
    elif "--head" in sys.argv[1:]:
        head()
    else:
        main()
