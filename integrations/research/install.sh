#!/usr/bin/env bash
# Make a single reversible working-tree change. No index, commit, daemon or install prefix.
set -euo pipefail
here=$(cd -P -- "$(dirname -- "$0")" && pwd)
if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "usage: bash install.sh TARGET_CHECKOUT [--check|--apply|--check-remove|--remove]" >&2
  exit 2
fi
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
target=$(cd -P -- "$1" && pwd)
top=$(git -C "$target" rev-parse --show-toplevel)
if [[ $top != "$target" || ! -f "$target/scripts/research_validator.py" ]]; then
  echo "Expected a research checkout root." >&2
  exit 1
fi
mode=${2:---check}
args=(--whitespace=error)
case "$mode" in
  --check|--apply)
    if [[ -e "$target/scripts/research_loop.py" || -e "$target/loop/workflow.py" ]]; then
      echo "Use the engine-free target branch. Do not overwrite the legacy owner." >&2
      exit 1
    fi ;;
  --check-remove|--remove) args+=(-R) ;;
  *) echo "Unknown mode. No changes made." >&2; exit 2 ;;
esac

# Enumerate the payload: build output, local config and extra files in this
# folder must never travel with the integration. git apply is all-or-nothing
# on conflicts, including existing files and symlinks in the destination.
change=$(mktemp)
trap 'rm -f -- "$change"' EXIT
bun "$here/../source-patch.ts" "$here/bindings.edits" "$target" "$mode" > "$change"
for file in \
  .seatd/workflows/{README.md,observe.ts,research.ts,research-checks.ts,research-policy.ts} \
  .splice/mods/research/tools/{loop,loop_workflow}.{json,md} \
  scripts/{research_workflow,research_workflow_facts,research_workflow_observation}.py \
  tests/{observe_legacy.py,research_workflow.test.ts,research_workflow_cutover.ts,test_research_workflow.py,workflow_peer.py}
do
  [[ -f "$here/project/$file" && ! -L "$here/project/$file" ]] || {
    echo "Missing or invalid integration payload: $file" >&2
    exit 1
  }
  # A difference from /dev/null is the expected exit status.
  git -C "$here/project" diff --no-index --no-textconv --no-ext-diff --no-color \
    --src-prefix=a/ --dst-prefix=b/ -- /dev/null "$file" >> "$change" || [[ $? == 1 ]]
done
git -C "$target" apply --check "${args[@]}" "$change"
case "$mode" in
  --apply|--remove)
    git -C "$target" apply "${args[@]}" "$change"
    echo "Updated research working tree only ($mode). Inspect git status in the target." ;;
  *) echo "Compatible ($mode). No changes made." ;;
esac
