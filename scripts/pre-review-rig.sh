#!/usr/bin/env bash
# Rig snapshots have no Git history. Send just the two trees, with no ignored files,
# credentials or other commits. Use the same Git-based scope on the worker as locally.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
head=$(git rev-parse --verify HEAD)
status=$(git status --porcelain --untracked-files=normal)
if [[ -n "$status" ]]; then
  echo "pre-review: commit the candidate first; this checkout has uncommitted changes" >&2
  exit 1
fi

base=$(git merge-base "$head" refs/remotes/origin/main 2>/dev/null ||
  git merge-base "$head" refs/heads/main 2>/dev/null || echo "$head")
before=$(git rev-parse "$base^{tree}")
after=$(git rev-parse "$head^{tree}")
echo "pre-review: $head against $base"
stage=$(mktemp -d)
trap 'rm -f "$stage/trees.pack"; rmdir "$stage"' EXIT
git rev-list --objects --no-object-names "$before" "$after" | git pack-objects --threads=1 --stdout > "$stage/trees.pack"

# Reconstruct the exact tracked trees as two local commits, so even a stacked branch
# compares to the original fork point. Equal trees trigger the normal broad fallback.
(
  cd "$stage"
  # In an agent seat the default returns at submission, before Rig has read
  # trees.pack. Keep it alive through the gate and return the worker's verdict.
  rig run --foreground --kind portable --no-install -- bash -euc '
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
    bun run pre-review
  ' pre-review "$before" "$after"
)
