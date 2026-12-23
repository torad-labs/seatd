#!/usr/bin/env bash
# Run against a real, explicitly supplied runner revision, never its worktree.
set -euo pipefail
# Never let an inherited Git environment redirect scratch writes to another checkout.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo 'Usage: bash verify.sh CAMPAIGN_CHECKOUT [REVISION]' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd -P)
seatd=$(cd "$here/../.." && pwd -P)
revision=$(git -C "$1" rev-parse --verify --end-of-options "${2:-HEAD}^{tree}")
fixture=$(mktemp -d "${TMPDIR:-/tmp}/campaign-integration.XXXXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
git -C "$1" archive "$revision" torad-campaign | tar -xf - -C "$fixture"
git -C "$fixture" init -q --template=
git -C "$fixture" add -f -- torad-campaign
migrate() { bun "$here/migrate.ts" "$1" "$fixture"; }
refuse() {
  if migrate "$1" >/dev/null 2>&1; then
    echo "Unexpected migration success: $1" >&2
    exit 1
  fi
}
unchanged() {
  git -C "$fixture" diff --exit-code --quiet
  test -z "$(git -C "$fixture" ls-files --others -- torad-campaign/src torad-campaign/tests)"
}

migrate check
unchanged
runner=$fixture/torad-campaign
cp "$runner/src/main.ts" "$fixture/original"
echo '// External edit' >> "$runner/src/main.ts"
refuse apply
test ! -e "$runner/src/workflow/client.ts"
cp "$fixture/original" "$runner/src/main.ts"
unchanged

migrate apply
refuse apply
cp "$runner/src/workflow/plan.ts" "$fixture/plan"
echo '// External edit' >> "$runner/src/workflow/plan.ts"
refuse rollback
cp "$fixture/plan" "$runner/src/workflow/plan.ts"

(
  cd "$runner"
  # Only this isolated test driver acts as host of its new private daemon.
  unset SEATD_SEAT_TOKEN TORAD_SEAT_TOKEN SEATD_ATTACH_TOKEN TORAD_ATTACH_TOKEN
  unset SEATD_ROOT TORAD_FLEET_ROOT SEATD_SEAT TORAD_SEAT
  export CAMPAIGN_TEST_SEATD_SOURCE="$seatd"
  bun test --timeout 30000 ./tests/workflow/
  bun test --timeout 30000 ./tests/loop/watchdog.test.ts -t 'workflow observation'
  bun run build
  bun tests/system/binary.ts
)
migrate rollback
unchanged
migrate check
echo 'Campaign migration, isolated workflow proofs and clean source rollback passed.'
