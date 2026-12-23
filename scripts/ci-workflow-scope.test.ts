import { expect, test } from "bun:test";
import {
  type ChangedEntry,
  classifyWorkflowEntries,
  isNonPackagedPath,
  isUnconsumedProse,
  parseRawDiffZ,
} from "./ci-workflow-scope.ts";

const textEntry = (path: string, oldMode = "100644", newMode = "100644"): ChangedEntry => ({
  path,
  oldMode,
  newMode,
});

test("unconsumed prose skips both the 13-part CI matrix and macOS packaged builds", () => {
  const entries = [
    textEntry("docs/pipes-and-workflows.md", "000000", "100644"),
    textEntry("CONTRIBUTING.md"),
    textEntry("CLAUDE.md"),
    textEntry(".github/PULL_REQUEST_TEMPLATE.md"),
    textEntry("wiki/Home.md"),
  ];
  expect(classifyWorkflowEntries(entries)).toEqual({
    ci: "prose",
    packaged: "skip",
    reason: "5 unconsumed prose file(s) changed",
  });
});

test("markdown files consumed by tests, version checks, or release archives keep their required checks", () => {
  expect(isUnconsumedProse("README.md")).toBe(false);
  expect(isUnconsumedProse("SECURITY.md")).toBe(false);
  expect(isUnconsumedProse("THIRD_PARTY_NOTICES.md")).toBe(false);
  expect(isUnconsumedProse("docs/harness-profiles.md")).toBe(false);
  expect(isUnconsumedProse("AGENTS.md")).toBe(false);

  // README, SECURITY, and harness-profiles still run CI tests, while skipping macOS archive builds.
  expect(classifyWorkflowEntries([textEntry("README.md")])).toMatchObject({
    ci: "full",
    packaged: "skip",
  });
  expect(classifyWorkflowEntries([textEntry("SECURITY.md")])).toMatchObject({
    ci: "full",
    packaged: "skip",
  });
  expect(classifyWorkflowEntries([textEntry("docs/harness-profiles.md")])).toMatchObject({
    ci: "full",
    packaged: "skip",
  });

  // THIRD_PARTY_NOTICES.md is packed into both archives by pack-release.sh, so packaged check must run.
  expect(classifyWorkflowEntries([textEntry("THIRD_PARTY_NOTICES.md")])).toMatchObject({
    ci: "full",
    packaged: "run",
  });
});

test("test-only, Linux-systemd-only, and lint-config PRs run CI but skip macOS archive builds", () => {
  const entries = [
    textEntry("apps/pipe/src/acp/acp-ownership-rivals-claim.service.integration.test.ts", "000000", "100644"),
    textEntry("apps/feature-daemon/e2e/turn-inbox-restart.e2e.test.ts"),
    textEntry("packaging/systemd/seatd.service"),
    textEntry("scripts/test-timings.json"),
    textEntry("scripts/review-scope.ts"),
    textEntry(".github/workflows/ci.yml"),
  ];
  expect(classifyWorkflowEntries(entries)).toMatchObject({
    ci: "full",
    packaged: "skip",
  });
});

test("Desktop Stop product check files, _helpers, harness map, skipped-tests, launchd plists, and build scripts run packaged checks", () => {
  expect(isNonPackagedPath("apps/pipe/src/acp/acp-stop-product-rows.integration.test.ts")).toBe(false);
  expect(isNonPackagedPath("apps/pipe/src/acp/_acp-ownership-rivals-sweep.ts")).toBe(false);
  expect(isNonPackagedPath("fixtures/splice-harness-map/desktop-harnesses.v1.json")).toBe(false);
  expect(isNonPackagedPath("scripts/skipped-tests.ts")).toBe(false);
  expect(isNonPackagedPath("apps/pipe/src/main.ts")).toBe(false);
  expect(isNonPackagedPath("apps/workflows/src/main.ts")).toBe(false);
  expect(isNonPackagedPath("packages/workflow/src/plan.ts")).toBe(false);
  expect(isNonPackagedPath("packaging/launchd/ai.torad.seatd-workflows.plist")).toBe(false);
  expect(isNonPackagedPath("packages/screen-engine/native/src/lib.rs")).toBe(false);
  expect(isNonPackagedPath("packaging/launchd/ai.torad.seatd.plist")).toBe(false);
  expect(isNonPackagedPath("scripts/build-pinned.sh")).toBe(false);
  expect(isNonPackagedPath("scripts/seatd-multicall.ts")).toBe(false);
  expect(isNonPackagedPath(".github/workflows/macos-packaged.yml")).toBe(false);
  expect(isNonPackagedPath("bun.lock")).toBe(false);

  expect(
    classifyWorkflowEntries([
      textEntry("docs/architecture.md"),
      textEntry("apps/pipe/src/acp/acp-stop-product-rows.integration.test.ts"),
    ]),
  ).toMatchObject({ ci: "full", packaged: "run" });
});

test("symlinks, submodules, executable prose, and empty diffs never skip checks", () => {
  expect(classifyWorkflowEntries([])).toMatchObject({ ci: "full", packaged: "run" });
  expect(classifyWorkflowEntries([textEntry("docs/link.md", "000000", "120000")])).toMatchObject({
    ci: "full",
    packaged: "run",
  });
  expect(classifyWorkflowEntries([textEntry("docs/exec.md", "100644", "100755")])).toMatchObject({
    ci: "full",
  });
});

test("parseRawDiffZ decodes NUL-delimited raw entries and rejects truncated records", () => {
  const valid =
    ":100644 100644 0123456 89abcde M\0docs/architecture.md\0" +
    ":000000 100644 0000000 fedcba9 A\0docs/new.md\0";
  expect(parseRawDiffZ(valid)).toEqual([
    { path: "docs/architecture.md", oldMode: "100644", newMode: "100644" },
    { path: "docs/new.md", oldMode: "000000", newMode: "100644" },
  ]);
  expect(parseRawDiffZ("")).toEqual([]);
  expect(parseRawDiffZ(":100644 100644 0123 4567 M\0docs/no-trailing-nul")).toBeUndefined();
  expect(parseRawDiffZ("not-a-header\0docs/architecture.md\0")).toBeUndefined();
});
