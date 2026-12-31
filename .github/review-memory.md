# Review memory

Decisions from earlier reviews, for PR-Agent (`repo_context_files` in `.pr_agent.toml`).
It applies to the whole repository, not only to `.github/`. It is read from the default branch, so a
new entry counts from the merge on.

An entry covers only the case it describes, and only while the reason it gives still holds in the
code. If a pull request changes that reason, report the problem and name the entry. Never use an
entry to stay silent about a different bug in the same place.

## How to report

- Follow the code path before reporting. If your own analysis ends in "this is fine", "harmless" or
  "works as intended", it is not a finding.
- Say which input or state leads to which wrong result. "Verify that ..." and "ensure that ..." are
  not findings.
- A suggested fix must differ from the current code and use only functions that exist.
- Do not raise a point again in other words when its thread was answered with a reason, unless the
  code changed since.

## Decided, do not report

- **PR-Agent on fork pull requests** (`.github/workflows/pr-agent.yml`): a collaborator's `/` command
  runs there on purpose. The pull request's code is never checked out, only the diff goes to the model.
- **`BkkLib.rowsAlerts`** (`src/lib/alerts.js`) merges the alerts of every given row by id, without a
  limit. It is not the shortened list that the banner draws.
