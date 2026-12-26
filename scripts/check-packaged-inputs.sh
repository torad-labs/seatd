#!/usr/bin/env bash
# Verify the pair before extracting anything. Expected hashes come from the build job,
# never from a manifest in the downloaded artifact.
set -euo pipefail
commit=$1
check() {
  local archive=$1 expected=$2 actual
  actual=$(shasum -a 256 "$archive" | cut -d' ' -f1)
  if [[ "$actual" != "$expected" ]]; then
    echo "Wrong Intel archive for $commit: $archive (expected $expected, got $actual)" >&2
    exit 1
  fi
}
cd dist/rig-archive
check "seatd-pipe-${commit:0:7}-darwin-x86_64.tar.gz" "$2"
check "seatd-${commit:0:7}-darwin-x86_64.tar.gz" "$3"
