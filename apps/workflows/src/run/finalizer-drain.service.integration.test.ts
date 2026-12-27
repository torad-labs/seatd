import { expect, test } from "bun:test";
import { publish, replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { beginCleanup, finishCleanup, handleDrainFinalizer } from "./finalizer.policy.ts";
import { isFinalizerSuccessOutcome } from "./finalizer-drain.service.ts";
import type { Cut } from "./reactions.types.ts";

// An endpoint can exit cleanly while reporting that its workspace is still occupied.
function releaseWorkspace(path: string): string {
  const release = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { rmdirSync } from "node:fs";
    try {
      rmdirSync(await Bun.stdin.text());
      process.stdout.write("Vacant");
    } catch (error) {
      if (error.code !== "ENOTEMPTY") throw error;
      process.stdout.write("still.dirty.ok");
    }`,
    ],
    { stdin: new TextEncoder().encode(path) },
  );
  if (release.exitCode !== 0) {
    throw new Error(release.stderr.toString());
  }
  return release.stdout.toString();
}

test("a declared success is exact even when a negative outcome sounds successful", () => {
  using empty = replayDirectory();
  using occupied = replayDirectory();
  publish(`${occupied.path}/lease`, "busy");
  const released = releaseWorkspace(empty.path);
  const blocked = releaseWorkspace(occupied.path);
  expect(released).toBe("Vacant");
  expect(blocked).toBe("still.dirty.ok");
  expect(isFinalizerSuccessOutcome(released, "Vacant")).toBe(true);
  expect(isFinalizerSuccessOutcome(blocked, "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("check.passed", "Vacant")).toBe(false);
  expect(isFinalizerSuccessOutcome("cleanup.done")).toBe(true);
});

const requested: Cut = {
  phase: "closed",
  disposition: "graduated",
  event: "verified",
  cause: 1,
  deadline: 1,
  remaining: 0,
  state: {},
  finalizers: [
    { id: "workspace", action: "release", seq: 1, epoch: 1, status: "armed" },
    { id: "client", action: "close", seq: 2, epoch: 1, status: "armed" },
  ],
};

test("graduation waits for the whole LIFO stack and retirement, not the last application result", () => {
  const pending = beginCleanup(requested);
  expect(pending.disposition).toBe("settling");
  expect(() => handleDrainFinalizer(pending, "workspace")).toThrow("LIFO");
  const partial = handleDrainFinalizer(pending, "client");
  expect(() => finishCleanup(partial, "proven")).toThrow("Missing finalizer evidence");
  using workspace = replayDirectory();
  const outcome = releaseWorkspace(workspace.path);
  if (!isFinalizerSuccessOutcome(outcome, "Vacant")) {
    throw new Error(outcome);
  }
  const drained = handleDrainFinalizer(partial, "workspace");
  expect(drained.disposition).toBe("settling");
  expect(finishCleanup(drained, "proven").disposition).toBe("graduated");
});

test("a failed cleanup retains the missing operation and fences a late drain", () => {
  const partial = handleDrainFinalizer(beginCleanup(requested), "client");
  using workspace = replayDirectory();
  publish(`${workspace.path}/lease`, "busy");
  const outcome = releaseWorkspace(workspace.path);
  if (isFinalizerSuccessOutcome(outcome, "Vacant")) {
    throw new Error("Occupied workspace was released");
  }
  const failed = finishCleanup(partial, "failed");
  expect(failed.disposition).toBe("failure");
  expect(failed.finalizers?.[0]).toMatchObject({ id: "workspace", status: "draining" });
  expect(() => handleDrainFinalizer(failed, "workspace")).toThrow();
  expect(() => finishCleanup(failed, "proven")).toThrow();
});
