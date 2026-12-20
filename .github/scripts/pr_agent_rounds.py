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
"""

import json
import os
import re
import urllib.request

MAX_ROUNDS = 3
BOT = "github-actions[bot]"


def comments(repo: str, pr: int, token: str):
    page = 1
    while True:
        req = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/issues/{pr}/comments?per_page=100&page={page}",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            batch = json.load(resp)
        if not batch:
            return
        yield from batch
        page += 1


def decide(bodies: list[str]) -> tuple[bool, str]:
    review = next((b for b in bodies if "<!-- pr-agent:review:full -->" in b), None)
    if review is None:
        return True, "no review yet"
    rounds = 1 + sum(1 for b in bodies if b.startswith("**[Persistent review]") and "updated to latest commit" in b)
    m = re.search(r"pr-agent-review-state:v1\s*(\{.*\})\s*-->", review, re.S)
    active = None
    if m:
        try:
            state = json.loads(m.group(1))
            active = sum(1 for f in state.get("findings", []) if f.get("state") == "ACTIVE")
        except ValueError:
            pass
    if active is None:
        active = 0 if "No major issues detected" in review else 1
    if active == 0:
        return False, f"the last review found nothing (after round {rounds})"
    if rounds >= MAX_ROUNDS:
        return False, f"reached {MAX_ROUNDS} automatic rounds ({active} open findings)"
    return True, f"{active} open findings after round {rounds}"


def main() -> None:
    try:
        repo = os.environ["GITHUB_REPOSITORY"]
        pr = int(os.environ["PR_NUMBER"])
        bodies = [c.get("body") or "" for c in comments(repo, pr, os.environ["GITHUB_TOKEN"]) if c["user"]["login"] == BOT]
        run, why = decide(bodies)
    except Exception as err:  # noqa: BLE001 - any failure: review rather than skip
        run, why = True, f"round check failed ({err.__class__.__name__}: {err}), reviewing anyway"
    print(f"::notice::PR-Agent automatic review {'runs' if run else 'skipped'}: {why}")
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write(f"run={'true' if run else 'false'}\n")


if __name__ == "__main__":
    main()
