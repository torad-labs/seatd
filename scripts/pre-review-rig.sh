#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/rig-candidate.sh"

echo "pre-review: $head against $base"
# A queue estimate, not a timeout. Let even a first run use Rig's short lane.
run_candidate pre-review --expected-minutes 2 2>&1 | tee "$scratch/review"
if ! grep -Fxq "pre-review passed" "$scratch/review"; then
  echo "Missing pre-review verdict on $head" >&2
  exit 1
fi
require_candidate
echo "Ready for independent review: pre-review passed on $head (base $base)"
