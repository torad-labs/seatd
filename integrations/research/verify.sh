#!/usr/bin/env bash
# Verify against a real, trusted local project history. Never patch the supplied checkout.
set -euo pipefail
if [[ $# -lt 2 || $# -gt 4 ]]; then
  echo "usage: bash verify.sh RESEARCH_CHECKOUT SEATD_BUILD_DIR [BASE_REF [LEGACY_REF]]" >&2
  exit 2
fi
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX
here=$(cd -P -- "$(dirname -- "$0")" && pwd)
source=$(cd -P -- "$1" && pwd)
build=$(cd -P -- "$2" && pwd)
base=$(git -C "$source" rev-parse --verify --end-of-options "${3:-HEAD}^{commit}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
target="$scratch/test checkout"
git init -q "$target"
git -C "$target" fetch --quiet --no-tags "$source" "$base"
git -C "$target" -c core.hooksPath=/dev/null checkout -q --detach FETCH_HEAD
echo "Testing base $base in an isolated checkout"
legacy=()
if [[ $# == 4 ]]; then
  ref=$(git -C "$source" rev-parse --verify --end-of-options "$4^{commit}")
  echo "Comparing against $ref"
  mkdir "$scratch/legacy"
  git -C "$source" archive "$ref" -- scripts/research_{loop,runtime,validator,door_proxy,signals,seatd}.py \
    tests/fixtures/loop_workflow.py tests/fixtures/loop_cases | tar -xf - -C "$scratch/legacy"
  legacy=("$scratch/legacy")
fi
install_client() { bash "$here/install.sh" "$target" "$@"; }
must_refuse() {
  if install_client "$@" >"$scratch/refusal" 2>&1; then
    echo "Expected refusal: $*" >&2
    exit 1
  fi
}
install_client
git -C "$target" diff --quiet HEAD
# A single collision must prevent even the first binding change.
mkdir -p "$target/.seatd/workflows"
plan="$target/.seatd/workflows/research.ts"
printf '%s\n' existing > "$plan"
must_refuse --apply
git -C "$target" diff --quiet HEAD
[[ $(cat "$plan") == existing ]]
mv "$plan" "$scratch/collision"
echo keep > "$target/unrelated-file"
git -C "$target" add -- unrelated-file
index=$(git -C "$target" write-tree)
install_client --apply
must_refuse --apply
install_client --check-remove
git -C "$target" diff --check
mkdir "$scratch/home"
(
  cd "$target"
  isolated() {
    env -i PATH="$PATH" HOME="$scratch/home" XDG_STATE_HOME="$scratch/state" \
      SEATD_ROOT="$scratch/no-daemon" PYTHONDONTWRITEBYTECODE=1 "$@"
  }
  isolated python3 -B -m unittest discover -s tests -p test_research_workflow.py
  # Several existing MCP cases exercise multiple gated calls in sequence.
  isolated bun test --timeout 30000 tests/research_workflow.test.ts tests/research_mcp.test.ts
  isolated bun tests/research_workflow_cutover.ts "$build" "${legacy[0]:-}"
  isolated bun tests/research_workflow_cutover.ts "$build" --failed-final
)
cp "$plan" "$scratch/verified-plan"
echo '// work after installation' >> "$plan"
must_refuse --remove
grep -q 'work after installation' "$plan"
mv "$scratch/verified-plan" "$plan"
install_client --remove
git -C "$target" diff --quiet
[[ $(git -C "$target" write-tree) == "$index" && $(cat "$target/unrelated-file") == keep ]]
[[ -z $(git -C "$target" ls-files --others --exclude-standard) ]]
echo "Installer and removal verified; unrelated changes and index preserved."
