import { expect, test } from "bun:test";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { isolated, LIMIT_MS, waitSettledEndpoint, waitUntil } from "./_program-session.ts";
import { buildParentFixture, readLoopStatus, waitWaitingWithSentChild } from "./_restore-delay-loop-wake.ts";

const FAST_SETTLE_MS = 20_000;

const CASES: readonly {
  readonly label: string;
  readonly mode?: "service";
  readonly shouldReplayFirstWake: boolean;
}[] = [
  { label: "finite parent", shouldReplayFirstWake: false },
  { label: "service parent with repeated wake replay", mode: "service", shouldReplayFirstWake: true },
];

for (const { label, mode, shouldReplayFirstWake } of CASES) {
  test(
    `${label} clears wake_pending and delivers the second loop wake after SIGKILL during a 1h delay`,
    async () => {
      await using resources = new AsyncDisposableStack();
      const session = await isolated(resources);
      const { daemon } = session;
      const { home, root } = daemon.place;
      const plan = await buildParentFixture(home, {
        ...(mode !== undefined && { mode }),
        gateMode: "second",
      });
      const interrupted = Promise.allSettled([
        daemon.host.programs.run({ id: "parent", plan: JSON.parse(JSON.stringify(plan)), subject: "run" }),
      ]);
      await waitWaitingWithSentChild(daemon, {
        parentId: "parent",
        childId: "c2",
        expectedLastChild: "c1",
      });
      expect(readLoopStatus(root, "c1")).toEqual({ state: "settled", isWakePending: false });
      expect(readLoopStatus(root, "c2")).toEqual({ state: "running", isWakePending: true });
      await daemon.kill();
      await interrupted;
      if (shouldReplayFirstWake) {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        store.db.run("UPDATE spawned_loops SET wake_pending = 1 WHERE child = ?", ["c1"]);
      }
      const reopened = await session.restart("kill");
      if (shouldReplayFirstWake) {
        await waitUntil("replayed c1 wake cleared without dropping c2 timer", () => {
          if (readLoopStatus(root, "c1")?.isWakePending === false) {
            return true;
          }
        });
      }
      await Bun.write(`${home}/release-child`, "go");
      const settled = await waitSettledEndpoint(reopened, "parent", FAST_SETTLE_MS);
      expect(settled.cut.disposition).toBe("success");
      expect(settled.cut.values).toEqual({ lastChild: "c2" });
      expect(replay(settled.history)).toEqual(settled.cut);
      expect(readLoopStatus(root, "c1")).toEqual({ state: "settled", isWakePending: false });
      expect(readLoopStatus(root, "c2")).toEqual({ state: "settled", isWakePending: false });
    },
    LIMIT_MS,
  );
}

test(
  "cancel on a restored waiting parent with an exclusive lease and 1h delay settles immediately",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home } = daemon.place;
    const plan = await buildParentFixture(home, { gateMode: "first" });
    const interrupted = Promise.allSettled([
      daemon.host.programs.run({
        id: "parent-cancel",
        plan: JSON.parse(JSON.stringify(plan)),
        subject: "run",
      }),
    ]);
    await waitWaitingWithSentChild(daemon, { parentId: "parent-cancel", childId: "c1" });
    const reopened = await session.restart("kill");
    await interrupted;
    await reopened.host.programs.cancel({ id: "parent-cancel" });
    const settled = await waitSettledEndpoint(reopened, "parent-cancel", FAST_SETTLE_MS);
    expect(settled.cut.disposition).toBe("invalidated");
    expect(settled.endpoint.isRetired).toBe(true);
  },
  LIMIT_MS,
);
