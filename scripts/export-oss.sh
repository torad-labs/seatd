#!/usr/bin/env bash
# Writes the public copy of the git tree it runs in into a new or empty folder, then checks what it wrote. It
# pushes, tags and publishes nothing.
#
#   scripts/export-oss.sh [--markers FILE] <folder>
#
# scripts/export-oss/export-oss.ts does the work and says how: the copy is made from git's objects alone, and each
# finding is printed as `HIT\t<class>\t<path>`, sorted, then one summary line. The markers file,
# .docs/oss-export-markers.txt unless --markers names another, is private and never exported.
#
# Exit: 0 when the copy is clean; 1 when it has hits, and the folder is kept to be looked at; 2 on a usage or tool
# error, and nothing it wrote is kept.
set -euo pipefail

command -v bun > /dev/null || {
  printf 'export-oss: bun is not on PATH; the export runs on it\n' >&2
  exit 2
}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
exec bun --no-env-file run "$here/export-oss/export-oss.ts" "$@"
