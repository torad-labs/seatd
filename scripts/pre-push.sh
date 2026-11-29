#!/usr/bin/env bash
# Pre-push: the whole check of each commit being pushed, run off this machine. Each commit's tracked files are checked
# out in a scratch worktree of their own, so nothing uncommitted in this checkout, a seat's edits included, is checked
# or touched, and the runner SEATD_REMOTE_CHECK names takes that tree to another machine and runs
# scripts/remote-check.sh there: the check in a Linux machine booted with its own systemd, under Docker. A machine that
# runs Docker can boot systemd; a host whose cgroups are read-only or that has no user manager cannot, and a third of
# the suite cannot run there.
#
# SEATD_REMOTE_CHECK is a command prefix: it is run as `$SEATD_REMOTE_CHECK scripts/remote-check.sh` from the scratch
# worktree's root, and must run that command on another machine with this tree, exiting as it did, or 75 when no
# machine took it. SEATD_REMOTE_CHECK=local runs scripts/remote-check.sh on this machine, under its own Docker. With
# it unset the push stops and says so: the check never runs here unless asked.
# Install: ln -sf ../../scripts/pre-push.sh .git/hooks/pre-push
# A tool that lands its own checked work can push without hooks (--no-verify); this runs on every other push.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
zero=0000000000000000000000000000000000000000
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/seatd-check
mkdir -p -m 0700 "$state_dir"
scratch=$state_dir/push-worktree
say() { printf 'pre-push: %s\n' "$*" >&2; }

runner=${SEATD_REMOTE_CHECK:-}
run_check() {
  if [ "$runner" = "local" ]; then
    scripts/remote-check.sh
  else
    local -a words
    read -r -a words <<< "$runner"
    "${words[@]}" scripts/remote-check.sh
  fi
}

# A check that passed is recorded by what it checked: the commit's tree and the two files that make the machine. A
# tree checked once is not checked again for a day, so pushing what already passed costs nothing.
records=$state_dir/passed-remote
mkdir -p -m 0700 "$records"
record_of() {
  printf '%s\n' "$1" "$(sha256sum < "$root/scripts/remote-check.sh")" \
    "$(sha256sum < "$root/scripts/check-machine/Dockerfile")" | sha256sum | cut -c1-32
}

# Only work pushed to a branch is checked, and a deleted branch pushes no commit: a push of a tree to another ref, which
# lands nothing, is let through before the lock.
pushed=$(awk -v zero="$zero" '$2 != zero && $3 ~ /^refs\/heads\// { print $2 }')
[ -n "$pushed" ] || exit 0
if [ -z "$runner" ]; then
  say "SEATD_REMOTE_CHECK names no runner, so the check did not run and the push stops."
  say "Set it to a command that runs scripts/remote-check.sh on another machine with this tree, or to 'local' to run it here under Docker."
  exit 1
fi

# One push checks at a time: the scratch worktree is one.
exec 9> "$state_dir/push-check.lock"
flock 9

remove_scratch() {
  git -C "$root" worktree remove --force "$scratch" 2> /dev/null || rm -rf -- "$scratch"
  git -C "$root" worktree prune
}
trap remove_scratch EXIT

checked=" "
for local_oid in $pushed; do
  # A commit pushed to two branches is checked once.
  if [[ "$checked" == *" $local_oid "* ]]; then
    continue
  fi
  tree=$(git -C "$root" rev-parse "$local_oid^{tree}")
  record=$records/$(record_of "$tree")
  if [ -f "$record" ] && [ -n "$(find "$record" -mmin -1440 2> /dev/null)" ]; then
    say "tree ${tree:0:12} passed this check at $(date -r "$record" '+%H:%M %Z'), so it is not run again"
    checked="$checked$local_oid "
    continue
  fi
  remove_scratch
  git -C "$root" worktree add --quiet --detach "$scratch" "$local_oid"
  status=0
  (cd "$scratch" && run_check) < /dev/null || status=$?
  remove_scratch
  if [ "$status" -eq 75 ]; then
    say "no machine took the check of ${local_oid:0:12} ($runner answered 75), so it did not run and the push stops."
    say "It never runs on this machine unless SEATD_REMOTE_CHECK=local."
    exit 1
  fi
  if [ "$status" -ne 0 ]; then
    exit "$status"
  fi
  date '+%Y-%m-%d %H:%M %Z' > "$record"
  checked="$checked$local_oid "
done
