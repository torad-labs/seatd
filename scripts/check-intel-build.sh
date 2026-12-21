#!/usr/bin/env bash
# Validate and ad hoc sign the staged Intel Mach-Os, then smoke one built CLI.
set -euo pipefail

out=$1
archive=${2-}
arch_name=darwin-x86_64
host=$(uname -s)/$(uname -m)
say() { printf 'check-intel-build: %s\n' "$*" >&2; }

for binary in "$out/"*; do
  case "$binary" in *.plist) continue ;; esac
  if [ -L "$binary" ]; then
    if [ "$(readlink "$binary")" != seatd ]; then
      say "expected symlink $binary to target seatd, got $(readlink "$binary")"
      exit 1
    fi
    continue
  fi
  kind=$(file -b "$binary")
  case "$kind" in
    "Mach-O 64-bit executable x86_64"* | "Mach-O 64-bit dynamically linked shared library x86_64"*) ;;
    *) say "expected an x86_64 Mach-O at $binary; file reported: $kind"; exit 1 ;;
  esac
  codesign -f -s - "$binary"
  codesign -v "$binary"
done

smoke=
# Only tools whose --help exits without starting a service or contacting a daemon.
for name in seatd-pipe seatd-web seatd-workflows seatd seatd-send seat; do
  if [ -x "$out/$name" ]; then
    smoke=$name
    break
  fi
done
not_run=
if [ -z "$smoke" ]; then
  not_run="none of the built programs supports a standalone --help"
elif [ "$host" = Darwin/arm64 ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  not_run="Rosetta 2 is unavailable on this Mac"
fi
if [ -n "$not_run" ]; then
  if [ "$archive" = --archive ]; then
    say "refusing to archive $arch_name: Intel smoke did not run: $not_run"
    exit 69
  fi
  say "Intel smoke not run: $not_run"
  exit 0
fi

if [ "$host" = Darwin/arm64 ]; then
  arch -x86_64 "$out/$smoke" --help
else
  "$out/$smoke" --help
fi
say "Intel smoke passed: $smoke --help exited 0"
