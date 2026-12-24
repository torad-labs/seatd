#!/usr/bin/env bash
# The normal sweep has twenty seeds but runs at most eight simultaneously per worker.
# Submit three independently schedulable batches of the SAME tree, each at most one
# wave on an eight-worker host. Rig chooses the machines and queues excess work.
set -euo pipefail
source "$(dirname "$0")/rig-candidate.sh"

echo "Session model sweep: $head (20 seeds of 50000)"
pids=()
for count in 7 7 6; do
  run_candidate "$count" 2>&1 | tee "$scratch/batch-${#pids[@]}" &
  pids+=("$!")
done

failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
if [[ $failed != 0 ]]; then
  echo "Session model sweep failed on $head; see the failed batch above" >&2
  exit 1
fi

# A clean transport exit alone isn't evidence. Count distinct passing properties
# across workers, not submissions, summary lines or repeated output.
awk '
  /^seed -?[0-9]+: 50000 orderings hold every invariant / && !seen[$2]++ { passed++ }
  END {
    print passed+0 " of 20 distinct seeds verified"
    if (passed != 20) exit 1
  }
' "$scratch"/batch-*
require_candidate
echo "Session model sweep passed on $head"
