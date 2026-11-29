#!/usr/bin/env bash
# The turn inbox against a real Claude Code (ti-real-claude). It is not part of `bun run check`, and it runs only on a
# machine its operator has named for it, on that machine's own Claude Code login, which nobody copies anywhere:
#
#   TURN_INBOX_ALLOWED_HOSTS="<host> ..." TURN_INBOX_GUEST_CLEARED=1 TURN_INBOX_TRUSTED_DIR=<folder> \
#     scripts/turn-inbox-real-claude.sh
#
# TURN_INBOX_ALLOWED_HOSTS lists the host names (`uname -n`, with or without its domain) the test may run on; its
# default is empty, so with nothing configured every machine is refused. TURN_INBOX_REFUSED_HOSTS lists hosts it never
# runs on, such as a shared server whose other sessions a real Claude Code and a candidate daemon would crowd; a host
# in both lists is refused. A runner that starts it on another machine has to carry these variables there.
#
# On macOS, where Local Network Privacy denies a non-Apple program under a holder the `.lan` addresses, the door is
# reached by an address passed as a launch argument, never through Claude Code's own settings or sign-in:
# TURN_INBOX_CLAUDE_SETTINGS=<the --settings value whose env names the door's base URL> is also required there.
#
# TURN_INBOX_TRUSTED_DIR names a folder Claude Code already trusts on that machine. TURN_INBOX_GUEST_CLEARED=1 says
# whoever else uses the machine's Claude login and memory has cleared it for this run. The script refuses (64)
# anywhere else. The test starts a candidate daemon from this tree in /tmp/seatd-turn-inbox, seats named
# turn-inbox-*, and stops every seat and the daemon after. It never touches /tmp/seatd-e2e, ~/seatd-test or any other
# seat, and never installs, restarts or stops seatd.service (or its launchd jobs).
#
# Exit codes: 0 every scenario ran and passed; 1 a scenario failed; 2 the scenarios did not all run and pass (a skip is
# never a pass); 64 refused before anything ran, with the reason on stderr (wrong machine, no clearance, no trusted
# folder, no Claude Code); 75 the place could not be made ready (no screen engine and no way to build it).
set -euo pipefail

say() { printf 'turn-inbox-real-claude: %s\n' "$*" >&2; }
refuse() { say "refused: $*"; exit 64; }

SCENARIOS=6

# Judges a Bun run from its output file and its exit status: 0 only when every scenario ran and passed. Bun leaves out
# the line for a count of zero, so a missing fail or skip line means none, never an error.
verdict() {
  local log=$1 status=$2 passed failed skipped
  passed=$(grep -E '^ *[0-9]+ pass' "$log" | tail -1 | awk '{print $1}' || true)
  failed=$(grep -E '^ *[0-9]+ fail' "$log" | tail -1 | awk '{print $1}' || true)
  skipped=$(grep -E '^ *[0-9]+ skip' "$log" | tail -1 | awk '{print $1}' || true)
  if [ "$status" -ne 0 ] || [ "${failed:-0}" != "0" ]; then
    say "failed: bun exited $status with ${failed:-0} failing"
    return 1
  fi
  if [ "${passed:-0}" != "$SCENARIOS" ] || [ "${skipped:-0}" != "0" ]; then
    say "not every scenario ran: ${passed:-0} passed, ${skipped:-0} skipped, of $SCENARIOS"
    return 2
  fi
  say "all $SCENARIOS scenarios passed"
}

# The judging alone, for its fixture test: TURN_INBOX_JUDGE=<log file> TURN_INBOX_JUDGE_STATUS=<bun's exit status>.
if [ -n "${TURN_INBOX_JUDGE:-}" ]; then
  code=0
  verdict "$TURN_INBOX_JUDGE" "${TURN_INBOX_JUDGE_STATUS:-0}" || code=$?
  exit "$code"
fi

tree=$(pwd -P)
# The seats run under the tree's pinned Bun (below), so a tree that names none is refused before anything else.
pin=$(sh "$(dirname "$0")/bun-pin.sh" "$tree") || refuse "the seats run under the pinned Bun, and this tree names none"

# The places its operator named. A refused host is refused even when it is also allowed, and nothing configured
# refuses everywhere.
system=$(uname -s)
host=$(uname -n)
named_in() {
	local list=$1 entry
	for entry in $list; do
		[ "$entry" = "$host" ] || [ "$entry" = "${host%%.*}" ] && return 0
	done
	return 1
}
! named_in "${TURN_INBOX_REFUSED_HOSTS:-}" || refuse "the host $host is in TURN_INBOX_REFUSED_HOSTS"
[ -n "${TURN_INBOX_ALLOWED_HOSTS:-}" ] || refuse "TURN_INBOX_ALLOWED_HOSTS names no host this may run on"
named_in "$TURN_INBOX_ALLOWED_HOSTS" || refuse "the host $host is not in TURN_INBOX_ALLOWED_HOSTS"
case "$system" in
Linux) ;;
Darwin)
	[ -n "${TURN_INBOX_CLAUDE_SETTINGS:-}" ] ||
		refuse "TURN_INBOX_CLAUDE_SETTINGS is missing: on macOS the door reaches Claude Code as a launch argument (--settings), never through its settings or sign-in"
	;;
*) refuse "this is $system; it runs on Linux or macOS" ;;
esac
[ "${TURN_INBOX_GUEST_CLEARED:-}" = "1" ] || refuse "TURN_INBOX_GUEST_CLEARED=1 is missing: nobody has cleared this machine for the run"
[ -n "${TURN_INBOX_TRUSTED_DIR:-}" ] || refuse "TURN_INBOX_TRUSTED_DIR names no folder Claude Code already trusts"
[ -d "$TURN_INBOX_TRUSTED_DIR" ] || refuse "TURN_INBOX_TRUSTED_DIR=$TURN_INBOX_TRUSTED_DIR is not a folder here"
command -v claude > /dev/null || refuse "no claude on this machine's PATH"
[ -f "$tree/apps/feature-daemon/e2e/turn-inbox-claude.e2e.test.ts" ] || refuse "run it from seatd's root"

# The pinned Bun runs the seats (13: 1.4.3's refused exit watch hung a terminal child's reaping; the pin is 1.4.5).
# A machine whose bun is older is re-run under the pin through mise when it has it; the guard variable stops the loop.
if [ "${TURN_INBOX_BUN_PINNED:-}" != "1" ] && command -v bun > /dev/null && [ "$(bun --version)" != "$pin" ]; then
	if command -v mise > /dev/null; then
		say "bun $(bun --version) is not the pin $pin; re-running under mise's"
		TURN_INBOX_BUN_PINNED=1 exec mise exec "bun@$pin" -- bash "$0" "$@"
	fi
	refuse "bun $(bun --version) is not the pin $pin and there is no mise to fetch it"
fi

case "$system" in Darwin) libext=dylib ;; *) libext=so ;; esac
lib="$tree/packages/screen-engine/native/target/release/libseatd_screen.$libext"
if [ ! -f "$lib" ]; then
  say "building the screen engine (bun run build-native)"
  bun run build-native || { say "the screen engine did not build"; exit 75; }
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
set +e
TURN_INBOX_REAL_CLAUDE=1 bun test ./apps/feature-daemon/e2e/turn-inbox-claude.e2e.test.ts 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
set -e
code=0
verdict "$log" "$status" || code=$?
exit "$code"
