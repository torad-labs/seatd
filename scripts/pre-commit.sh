#!/bin/sh
# Pre-commit: Biome and ast-grep on the staged files, through the project's runner, `bun --bun x --no-install`, the
# path every run of a tool takes here. It is fast feedback, not a gate: the whole check, `bun run check`, is the merge
# bar, and CI runs its checks on every pull request. So a checkout without the tools, as every new worktree is,
# commits with a line naming what went unchecked. Refusing would stop work in every checkout not set up, and
# installing to avoid that is what made the hook expensive, so it installs nothing.
# Install: ln -sf ../../scripts/pre-commit.sh .git/hooks/pre-commit
# It runs under any POSIX shell with bun beside it, and needs mktemp and xargs -0, which GNU, BSD and macOS all
# carry. /bin/sh is dash on this machine, so the tests run the hook as a POSIX shell, with GNU's tools.
cd "$(git rev-parse --show-toplevel)" || exit 1

# git's names stay NUL-separated from git to each tool, through files and xargs -0, so they arrive as they
# are, unquoted and unsplit, whatever they hold: spaces, quotes or letters outside ASCII, which git otherwise
# prints quoted. A file rather than a pipe, so a git that fails stops
# the commit instead of leaving the list empty. The files go under /tmp, whatever TMPDIR says.
work=$(mktemp -d /tmp/seatd-pre-commit.XXXXXX) || exit 1
trap 'rm -rf "$work"' EXIT
staged="$work/staged"
stale="$work/stale"
checked="$work/checked"
said="$work/said"
# A shell a signal ends runs no EXIT trap, so each signal that stops the hook exits through it instead.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Every staged name but a deletion's: an addition, a copy, a change of content, a rename, or a change of type,
# as a symbolic link that became a file.
if ! git diff --cached --name-only -z --diff-filter=ACMRT -- apps packages scripts > "$staged"; then
  echo "pre-commit: git could not list the staged files, so nothing was checked." >&2
  exit 1
fi
[ -s "$staged" ] || exit 0

# Without both tools nothing below has work to do: the refusals for a stale copy and for a missing bun guard only what
# the tools would read and run.
missing=
[ -e node_modules/.bin/biome ] || missing=Biome
[ -e node_modules/.bin/ast-grep ] || missing="${missing:+$missing and }ast-grep"
if [ -n "$missing" ]; then
  echo "pre-commit: not installed in this checkout: $missing, so neither tool checked the staged files." >&2
  echo "pre-commit: run bun install to have them checked at commit time; bun run check checks them before a merge." >&2
  exit 0
fi

# The tools read each file as it is on disk. A staged file whose copy on disk changed since it was staged
# is not what this commit holds, so the hook names it instead of checking the other copy. A commit by
# path, as seats commit, stages the copy on disk first, so it never meets this. The tools read only a file's
# text, so a change of mode alone, which git diff also lists, is no change here. git diff refreshes the index it
# reads and writes it back, so it runs on a copy of the index this commit uses: in the shared checkout, writing the
# real one would move it under seats that stage, and fail a commit that takes its lock at that moment. A repository
# whose index git has not written yet has nothing staged, so the hook never reaches here without one. cp -p keeps
# the index's mtime: git trusts an entry's stat only when the index was written after the entry's second, so a copy
# that looked newer would hide a change made in the second the file was staged. A submodule's own files, and where a
# staged link points on disk, are no part of what the tools read, so a submodule changed inside or a link that is a
# link in both places is no stale copy.
if ! cp -p "$(git rev-parse --git-path index)" "$work/index"; then
  echo "pre-commit: git's index could not be copied, so nothing was checked." >&2
  exit 1
fi
# An entry marked assume-unchanged or skip-worktree tells git diff to take the copy on disk as staged, whatever it
# holds. The marks are cleared on the copy alone, so the diff reads each staged file's copy on disk. One run clears one
# mark, since git update-index applies only the first of the two to each path it is given.
for mark in --no-assume-unchanged --no-skip-worktree; do
  if ! GIT_INDEX_FILE="$work/index" xargs -0 git update-index "$mark" -- < "$staged"; then
    echo "pre-commit: git could not clear the marks that hide a change on disk, so nothing was checked." >&2
    exit 1
  fi
done
if ! GIT_INDEX_FILE="$work/index" xargs -0 git -c core.fileMode=false --literal-pathspecs \
  diff --ignore-submodules=all --name-only -z -- < "$staged" > "$work/differ"; then
  echo "pre-commit: git could not compare the staged files with the copies on disk, so nothing was checked." >&2
  exit 1
fi
if ! GIT_INDEX_FILE="$work/index" xargs -0 sh -c 'for name; do
  if [ -L "$name" ]; then
    entry=$(git --literal-pathspecs ls-files --stage -- "$name") || exit 1
    case $entry in 120000*) continue ;; esac
  fi
  printf "%s\0" "$name" || exit 1
done' sh < "$work/differ" > "$stale"; then
  echo "pre-commit: git could not say which staged names are links, so nothing was checked." >&2
  exit 1
fi
if [ -s "$stale" ]; then
  # printf takes each name as an argument, never as its format, so a name prints whole, a line feed or a
  # backslash in it included, where echo would split it or read its escapes.
  xargs -0 printf 'pre-commit: %s changed on disk after it was staged, and the tools check the copy on disk.\n' < "$stale" >&2
  echo "pre-commit: stage those files again, or commit them by path, which commits the copy on disk." >&2
  exit 1
fi

# What a commit holds for a symbolic link is the path it points to, not source, and either tool given a link reads
# what it points to, a whole folder for a link to one. A submodule's entry is a commit, and on disk it is a folder
# whose files the commit does not hold. So the tools get each staged name that is a regular file on disk, as the
# check's scope does, and a file a link points to in the tree is checked when it is staged itself. Each copy on disk
# is what was staged, its type included, so a name that is a link on disk is a link in the commit.
if ! xargs -0 sh -c 'for name; do
  if [ -f "$name" ] && [ ! -L "$name" ]; then printf "%s\0" "$name" || exit 1; fi
done' sh < "$staged" > "$checked"; then
  echo "pre-commit: the staged files could not be told from the staged links and folders, so nothing was checked." >&2
  exit 1
fi
[ -s "$checked" ] || exit 0

# Both tools run through bun, so a commit from a client whose PATH holds none, as an IDE's or a service's may, is
# refused with the reason rather than with xargs's bare error.
if ! command -v bun > /dev/null; then
  echo "pre-commit: bun is not on PATH, and Biome and ast-grep run through it. Put bun on PATH, then commit again." >&2
  exit 1
fi

# The tools run with --no-install, so bun never fetches a version the lock file does not pin.
# Each tool reads a file only in a language it knows, and passes over Markdown or JSON. ast-grep judges each
# file by the rules whose language and `files:` patterns take it. The patterns name .ts files, as every
# tsconfig.json's `include` does, since the project's sources are .ts. xargs exits non-zero when any run of a
# tool failed. Both tools run whatever the first says, so one commit reports what each finds. ast-grep's package
# warns at every run that its postinstall, which needs Node, did not run. That warning says nothing about the files,
# so the lines scripts/postinstall-noise.txt holds, which the check drops too, are dropped, and every other line the
# tools print reaches the commit, as text even when it holds bytes that are not UTF-8, as a staged name may, where
# grep would say only that a binary file matched. A line is dropped only when it is one of that file's lines whole,
# so a line that only holds their words, as an error naming the postinstall, reaches the commit. Its blank lines are
# left out of the patterns, and a file that is missing, or holds only blank lines, gives no pattern, so every line is
# kept, rather than left to how a grep reads a pattern file with none.
status=0
xargs -0 bun --bun x --no-install biome check --colors=off --no-errors-on-unmatched --files-ignore-unknown=true \
  < "$checked" || status=1
xargs -0 bun --bun x --no-install ast-grep scan < "$checked" 2> "$said" || status=1
if grep -v -x '[[:space:]]*' scripts/postinstall-noise.txt > "$work/noise" 2> /dev/null; then
  grep -a -v -x -F -f "$work/noise" "$said" >&2
else
  cat "$said" >&2
fi
exit "$status"
