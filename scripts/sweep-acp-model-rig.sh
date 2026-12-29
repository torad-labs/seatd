#!/usr/bin/env bash
# The normal sweep has twenty seeds but runs at most eight simultaneously per worker.
# Submit three independently schedulable batches of the SAME tree, each at most one
# wave on an eight-worker host. Rig chooses the machines and queues excess work.
set -euo pipefail

# Ship immutable trees, not the checkout (or its history).
cd "$(git rev-parse --show-toplevel)"
head=$(git rev-parse --verify HEAD)

require_candidate() {
  local current status
  current=$(git rev-parse --verify HEAD)
  status=$(git status --porcelain --untracked-files=normal)
  if [[ "$current" != "$head" || -n "$status" ]]; then
    echo "Expected clean candidate $head; HEAD moved or this checkout has uncommitted changes" >&2
    exit 1
  fi
}

require_candidate
base=$(git merge-base "$head" refs/remotes/origin/main 2>/dev/null ||
  git merge-base "$head" refs/heads/main 2>/dev/null || echo "$head")
before=$(git rev-parse "$base^{tree}")
after=$(git rev-parse "$head^{tree}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
stage=$scratch/upload
# A parent (even /tmp) may contain a stray .git. Bound Rig's source walk to this pack.
# Rig selects Bun from the source root before unpacking the candidate.
git show "$head:.tool-versions" > "$scratch/.tool-versions"
git rev-list --objects --no-object-names "$before" "$after" |
  git pack-objects --threads=1 --stdout > "$scratch/trees.pack"
(
  while IFS= read -r variable; do unset "$variable"; done < <(git rev-parse --local-env-vars)
  git init -q --template= "$stage"
  mv "$scratch/trees.pack" "$scratch/.tool-versions" "$stage/"
  git -C "$stage" add -f -- trees.pack .tool-versions
)

# In an agent seat the default returns at submission, before Rig has read trees.pack.
# --foreground keeps it alive and returns the worker's exit status, not an admission receipt.
run_candidate() (
  local seeds=$1
  cd "$stage"
  local worker
  worker=$(cat <<'WORKER'
    git init -q -b topic candidate
    cd candidate
    git unpack-objects -q < ../trees.pack
    snapshot() {
      git -c user.name=seatd -c user.email=seatd@localhost commit-tree "$@"
    }
    base=$(snapshot "$1" -m base)
    git update-ref refs/heads/main "$base"
    git checkout -q --detach "$(snapshot "$2" -p "$base" -m candidate)"
    test "$(git rev-parse HEAD^{tree})" = "$2"
    test "$(git rev-parse main^{tree})" = "$1"
    pin=$(sh scripts/bun-pin.sh .)
    version=$(bun --version)
    echo "Bun $version (pinned $pin)"
    test "$version" = "$pin"
    bun install --frozen-lockfile --ignore-scripts
    ACP_SWEEP_SEEDS="$3" ACP_SWEEP_RUNS=50000 bun run sweep:acp-model
WORKER
  )
  rig run --foreground --kind portable --no-install -- bash -euc "$worker" candidate "$before" "$after" "$seeds"
)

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
