#!/bin/sh
# A cloud (claude.ai/code) session clones this repository with Claude's own git
# identity, so its commits would be authored by Claude. Commits here are
# authored by bator: when the identity is missing or Anthropic's, set bator's
# for this clone only. A local clone with its own identity is left alone.
email=$(git config user.email 2>/dev/null)
case "$email" in
  "" | *@anthropic.com)
    git config user.name crusand
    git config user.email 524007+bator@users.noreply.github.com
    ;;
esac
exit 0
