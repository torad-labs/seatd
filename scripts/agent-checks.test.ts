import { describe, expect, test } from "bun:test";
import { type Checkout, refusalOf } from "./agent-checks.ts";

const SEATD = "/work/seatd";
const SPACED = "/work/my seatd; (copy)";
const FOLDERS = new Set([SEATD, `${SEATD}/apps/pipe`, SPACED]);
const checkout = (lines = 400): Checkout => ({
  isOurs: (folder: string): boolean => FOLDERS.has(folder),
  changedLines: (): number => lines,
});
const refused = (command: string, { isSubagent = false, lines = 400 } = {}): string | undefined =>
  refusalOf({ command, cwd: SEATD, isSubagent }, checkout(lines));

describe("an agent is kept to the one check", () => {
  test.each([
    "bun test",
    "bun test apps/pipe/src/a.test.ts",
    "cd apps/pipe && for i in 1 2 3; do bun test a.test.ts; done",
    `cd "${SEATD}" && bun test a.test.ts`,
    `cd '${SEATD}' && bun test a.test.ts`,
    `cd "${SPACED}" && bun test a.test.ts`,
    'cd "apps/pipe" && bun test a.test.ts',
    `cd "${SEATD}"/apps/pipe && bun test a.test.ts`,
    `cd /work/other && cd "${SEATD}" && bun test`,
    `bash -c 'cd "${SEATD}" && bun test a.test.ts'`,
    "seatd-pipe --group checks --kind worker --ephemeral -- bash -c 'bun test a.test.ts'",
    "rig run -- bun run check",
    "bun run test",
    "bun run sweep:acp-model:rig",
    "bash scripts/sweep-acp-model-rig.sh",
    "bun --bun x --no-install tsc --noEmit -p tsconfig.json",
    "node_modules/.bin/biome ci .",
    "FOO=1 timeout 60 bun test a.test.ts",
  ])("%s is sent to check:changed", (command) => {
    expect(refused(command)).toContain("bun run check:changed");
  });

  test.each([
    "bun run check:changed",
    "bun run check:changed apps/pipe/src/a.ts",
    "bun run build",
    'git commit -m "fix: bun test hung; bun run check too"',
    "grep -rn 'bun test' docs",
    "cat > notes.md <<'E'\nbun test\nE",
    "bun --bun x --no-install biome check --write a.ts",
    "ast-grep run -p 'foo($A)' apps",
    "cd /work/other && bun test",
    'cd "/work/other" && bun test',
    "cd '/work/other' && bun test",
    `cd "${SEATD}" && git commit -m "bun test hung; bun run check too"`,
    `cd "${SEATD}" && grep -rn 'bun test' docs`,
    'cd "/work/other" && echo "cd /work/seatd" && bun test',
    `cd "${SEATD}" && bun run check:changed`,
    "CHECKS_ASKED_FOR=1 bun test a.test.ts",
  ])("%s runs", (command) => {
    expect(refused(command)).toBeUndefined();
  });

  test("a subagent runs no check, the changed files' included", () => {
    expect(refused("bun run check:changed", { isSubagent: true })).toContain("runs no check");
    expect(refused("bun test a.test.ts", { isSubagent: true })).toContain("runs no check");
    expect(refused("git commit -am done", { isSubagent: true })).toBeUndefined();
  });
});

test("a few lines get no pull request of their own, unless the person asked for it", () => {
  expect(refused("git push && gh pr create --fill", { lines: 2 })).toContain("This change is 2 lines");
  expect(refused(`cd "${SEATD}" && gh pr create --fill`, { lines: 2 })).toContain("This change is 2 lines");
  expect(refused("CHECKS_ASKED_FOR=1 gh pr create --fill", { lines: 2 })).toBeUndefined();
  expect(refused("gh pr create --fill", { lines: 400 })).toBeUndefined();
});
