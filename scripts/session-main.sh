#!/bin/sh
# Run by Claude Code when a session starts (.claude/settings.json). A folder that has main checked out is brought to the
# newest main, and one that cannot be is named to the session. A folder left on an old main with old edits in it was once
# passed over by every session for weeks (December 2026). What it prints, the session reads.
cd "$CLAUDE_PROJECT_DIR" || exit 1
[ "$(git branch --show-current)" = main ] || exit 0
if ! said=$(git pull --quiet --ff-only origin main 2>&1); then
  echo "This folder is on main and could not be brought up to date: $said"
fi
changed=$(git status --porcelain | wc -l)
if [ "$changed" -gt 0 ]; then
  echo "This folder is on main and holds $changed uncommitted change(s). Tell the person first, and don't work around them:"
  echo "find out whose they are, commit them to a branch if they are still wanted, and leave main clean."
fi
