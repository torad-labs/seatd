import { expect, test } from "bun:test";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import {
  buildLateCleanupParentPlan,
  readPeerEvents,
  waitForPeerEvent,
  waitForSettledRun,
} from "./_late-cleanup-restart.ts";
import { isolated, LIMIT_MS } from "./_program-session.ts";

const CLEANUP_2S_MS = 2000;
const SHORT_CLEANUP_MS = 400;
const SIGTERM_OVERRUN_MS = 1400;
const SHORT_CHILD_TIMEOUT_MS = 3000;
const WORK_BEFORE_DEADLINE_MS = 1900;
const EXPECTED_ANSWER = 42;

test(
  "a child tool that finishes while the daemon is down keeps its finished result at a 2s cleanup allowance",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: CLEANUP_2S_MS,
      sigtermHoldMs: 0,
    });

    const interrupted = Promise.allSettled([
      daemon.host.programs.run({
        id: "parent-2s",
        plan: JSON.parse(JSON.stringify(plan)),
        subject: "restart-2s",
      }),
    ]);

    await waitForPeerEvent(home, "start", { name: "work" });
    await daemon.kill();
    await interrupted;

    await Bun.write(`${home}/release`, "go");
    await waitForPeerEvent(home, "end", { name: "work" });

    const reopened = await session.restart();
    const settled = await waitForSettledRun(reopened, "parent-2s");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject({
      childTrail: "child-ok",
      childAnswer: EXPECTED_ANSWER,
      failReason: "",
    });
    expect(replay(settled.history)).toEqual(settled.cut);

    const workCalls = (await readPeerEvents(home)).filter(
      (entry) => entry.ev === "start" && entry.name === "work",
    );
    expect(workCalls).toHaveLength(1);

    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const [childLink] = new Links(store).list("parent-2s");
    expect(childLink?.state).toBe("returned");
    expect(childLink?.result).toMatchObject({
      status: "success",
      value: { trail: "child-ok", answer: EXPECTED_ANSWER },
    });
  },
  LIMIT_MS,
);

test(
  "a recorded finished result survives a post-restart tool shutdown that overruns cleanupMs",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: SHORT_CLEANUP_MS,
      sigtermHoldMs: SIGTERM_OVERRUN_MS,
    });

    const interrupted = Promise.allSettled([
      daemon.host.programs.run({
        id: "parent-overrun",
        plan: JSON.parse(JSON.stringify(plan)),
        subject: "restart-overrun",
      }),
    ]);

    await waitForPeerEvent(home, "start", { name: "work" });
    await daemon.kill();
    await interrupted;

    await Bun.write(`${home}/release`, "go");
    await waitForPeerEvent(home, "end", { name: "work" });

    const reopened = await session.restart();
    const settled = await waitForSettledRun(reopened, "parent-overrun");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject({
      childTrail: "child-ok",
      childAnswer: EXPECTED_ANSWER,
      failReason: "",
    });
    expect(replay(settled.history)).toEqual(settled.cut);

    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const [childLink] = new Links(store).list("parent-overrun");
    expect(childLink?.state).toBe("returned");
    expect(childLink?.result).toMatchObject({
      status: "success",
      value: { trail: "child-ok", answer: EXPECTED_ANSWER },
    });
  },
  LIMIT_MS,
);

test(
  "a recorded finished result survives late cleanup and child timeout overrun without a daemon restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home, root } = daemon.place;
    const plan = await buildLateCleanupParentPlan({
      home,
      cleanupMs: SHORT_CLEANUP_MS,
      sigtermHoldMs: SIGTERM_OVERRUN_MS,
      workHoldMs: WORK_BEFORE_DEADLINE_MS,
      childTimeoutMs: SHORT_CHILD_TIMEOUT_MS,
    });

    await daemon.host.programs.run({
      id: "parent-live-overrun",
      plan: JSON.parse(JSON.stringify(plan)),
      subject: "live-overrun",
    });

    const settled = await waitForSettledRun(daemon, "parent-live-overrun");
    expect(settled.cut.disposition).toBe("success");
    expect(settled.cut.values).toMatchObject({
      childTrail: "child-ok",
      childAnswer: EXPECTED_ANSWER,
      failReason: "",
    });
    expect(replay(settled.history)).toEqual(settled.cut);

    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const [childLink] = new Links(store).list("parent-live-overrun");
    expect(childLink?.state).toBe("returned");
    expect(childLink?.result).toMatchObject({
      status: "success",
      value: { trail: "child-ok", answer: EXPECTED_ANSWER },
    });
  },
  LIMIT_MS,
);
