import { expect, test } from "bun:test";
import {
  type DrawerScene,
  drawerScene,
  endOverAcp,
  endsOf,
  listed,
  nameOverAcp,
  spawn,
} from "./_acp-subagent-drawer-scene.ts";
import { type SubagentStop, stopReplyOf } from "./acp-session-stop.policy.ts";

/*
 * A stop made of a subagent through the drawer that shows its row (`drawer.cancelSubagent`): the cancel is written to
 * `agy` and ACP is waited on to confirm the subagent's end, both within one deadline, and the stop is answered once.
 * `agy`'s pipe is the fake at the edge: a write the test settles, or leaves unsettled as a pipe `agy` has stopped
 * reading leaves it. Success is said of a confirmed end alone.
 */

const CALL = "sub-1";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
/** A stop given this long is answered by what happens, never by its deadline. */
const UNTIL_SETTLED_MS = 60_000;
/** A deadline a test waits out. */
const SOON_MS = 30;
/** One deadline for the write and the confirmation: the write takes most of it, and the rest is all that is left. */
const SHARED_MS = 600;
const SLOW_WRITE_MS = 400;
/** Under the write and a whole deadline after it (1000 ms), which is what a deadline started anew would take. */
const SHARED_BOUND_MS = 900;

interface Made {
  readonly scene: DrawerScene;
  readonly row: string;
  /** `agy`'s pipe: the write of the cancel, settled by the test. */
  readonly pipe: PromiseWithResolvers<boolean>;
}

/** A subagent running in a conversation `agy` named over ACP, and the pipe its cancel will be written to. */
function running(): Made {
  const scene = drawerScene();
  const row = spawn(scene, CALL);
  nameOverAcp(scene, { callId: CALL, conversationId: CONVERSATION });
  return { scene, row, pipe: Promise.withResolvers<boolean>() };
}

/** The subagent's conversation writes a report to its parent, as `agy` marks it. */
function report(scene: DrawerScene, status: "completed" | "failed"): boolean {
  return scene.drawer.completeExternalTask(CONVERSATION, { status, summary: "A report" });
}

/** Whether Desktop is answered with success, which ends the row there, for a stop that came to `outcome`. */
function isSuccess(outcome: SubagentStop): boolean {
  return stopReplyOf("stop-1", { owner: "subagent", outcome }, CALL).kind === "ok";
}

test("a cancel that reached agy and an end ACP then confirmed is a stop: the row ends once, as stopped", async () => {
  const { scene, pipe } = running();
  const made = scene.drawer.cancelSubagent(CALL, {
    send: () => pipe.promise,
    withinMs: UNTIL_SETTLED_MS,
  });
  pipe.resolve(true);
  // A turn of the loop: the write's end has been taken, as it is before anything `agy` then says can be read.
  await Bun.sleep(0);
  // The cancel is in agy's hands and nothing is said yet: only its end can be.
  expect(endsOf(scene, CALL)).toEqual([]);

  endOverAcp(scene, CALL, "cancelled");
  expect(await made).toEqual({ outcome: "stopped" });
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
  expect(isSuccess("stopped")).toBe(true);
});

test("a cancel agy read and did not confirm in time is pending: the row stays, no report ends it, and it ends once when ACP says so", async () => {
  const { scene, row, pipe } = running();
  pipe.resolve(true);
  const made = await scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: SOON_MS });
  expect(made.outcome).toBe("pending");
  expect(isSuccess("pending")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  // After the stop a report may be a request for guidance: it ends nothing, marked failed or not.
  expect(report(scene, "completed")).toBe(false);
  expect(report(scene, "failed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);

  endOverAcp(scene, CALL, "failed");
  expect(await made.lateEnd).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
});

test("a cancel agy never takes is answered at the deadline as undelivered, never as a success: the row stays, and ends only when ACP says so", async () => {
  const { scene, row, pipe } = running();
  const startedAt = Date.now();
  const made = await scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: SOON_MS });
  expect(made.outcome).toBe("undelivered");
  expect(Date.now() - startedAt).toBeLessThan(UNTIL_SETTLED_MS);
  // Success is said of `stopped` alone (`isSuccess`); what Desktop is told of this one is the session's to test.
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  // The cancel may still reach agy, so the row is held to a stop not seen to take effect.
  expect(report(scene, "completed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);

  // agy reads at last, and confirms: the row ends then, as that stop, and the stop that was answered stays answered.
  pipe.resolve(true);
  endOverAcp(scene, CALL, "cancelled");
  expect(await made.lateEnd).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
});

test("a write that fails after its stop was answered as undelivered is told to the log, and raises nothing", async () => {
  const { scene, pipe } = running();
  const made = await scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: SOON_MS });
  expect(made.outcome).toBe("undelivered");

  pipe.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  await Bun.sleep(SOON_MS);
  expect(scene.logs).toEqual([
    "seatd-pipe: a subagent cancel not delivered in time failed later (write EPIPE)",
  ]);
  expect(endsOf(scene, CALL)).toEqual([]);
});

test("the drawer closing ends the wait at once, before the cancel is taken and after: neither is a success", async () => {
  const unwritten = running();
  const stalled = unwritten.scene.drawer.cancelSubagent(CALL, {
    send: () => unwritten.pipe.promise,
    withinMs: UNTIL_SETTLED_MS,
  });
  unwritten.scene.drawer.close();
  const undelivered = await stalled;
  expect(undelivered.outcome).toBe("undelivered");
  expect(await undelivered.lateEnd).toBe(false);

  const written = running();
  written.pipe.resolve(true);
  const waiting = written.scene.drawer.cancelSubagent(CALL, {
    send: () => written.pipe.promise,
    withinMs: UNTIL_SETTLED_MS,
  });
  await Bun.sleep(SOON_MS);
  written.scene.drawer.close();
  const pending = await waiting;
  expect(pending.outcome).toBe("pending");
  expect(await pending.lateEnd).toBe(false);
  expect(endsOf(written.scene, CALL)).toEqual([]);

  // A stop asked of a drawer that has closed waits for nothing.
  const late = await written.scene.drawer.cancelSubagent(CALL, {
    send: () => Promise.withResolvers<boolean>().promise,
    withinMs: UNTIL_SETTLED_MS,
  });
  expect(late.outcome).toBe("undelivered");
});

test.each([
  ["refused", (): Promise<boolean> => Promise.resolve(false)],
  ["had no way to be written", (): undefined => undefined],
] as const)(
  "a cancel that was %s is unsent: no stop was made, so the subagent's report is still its end",
  async (_name, send) => {
    const { scene } = running();
    const made = await scene.drawer.cancelSubagent(CALL, { send, withinMs: UNTIL_SETTLED_MS });
    expect(made).toEqual({ outcome: "unsent" });
    expect(isSuccess("unsent")).toBe(false);

    expect(report(scene, "failed")).toBe(true);
    expect(endsOf(scene, CALL)).toEqual(["failed"]);
  },
);

test("a write that fails with an error fails the stop with it, and no stop is left on the row", async () => {
  const { scene, pipe } = running();
  const made = scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: UNTIL_SETTLED_MS });
  const failure = Object.assign(new Error("cancellation delivery failed"), { code: "EPIPE" });
  pipe.reject(failure);
  let raised: unknown;
  try {
    await made;
  } catch (error: unknown) {
    raised = error;
  }
  expect(raised).toBe(failure);

  expect(report(scene, "completed")).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["completed"]);
});

test("a report read while the cancel is still being written ends nothing, marked completed or failed: the row stays listed, and once agy has the cancel only ACP confirms the stop", async () => {
  const { scene, row, pipe } = running();
  const made = scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: UNTIL_SETTLED_MS });
  // Nothing is known to have reached agy, and nothing says it will not: the report may be a request for guidance.
  expect(report(scene, "completed")).toBe(false);
  expect(report(scene, "failed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  pipe.resolve(true);
  await Bun.sleep(0);
  expect(report(scene, "completed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);

  endOverAcp(scene, CALL, "cancelled");
  expect(await made).toEqual({ outcome: "stopped" });
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
});

test("a report read before the deadline of a cancel agy never takes ends nothing, then or after: the row ends once, when ACP says so", async () => {
  const { scene, row, pipe } = running();
  const made = scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: SOON_MS });
  expect(report(scene, "completed")).toBe(false);
  const answered = await made;
  expect(answered.outcome).toBe("undelivered");
  expect(report(scene, "completed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  endOverAcp(scene, CALL, "cancelled");
  expect(await answered.lateEnd).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
});

test("a subagent ACP ends while its cancel is being written is gone: the stop does not wait for the write, and the end is the one ACP told", async () => {
  const { scene, pipe } = running();
  const made = scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: UNTIL_SETTLED_MS });
  endOverAcp(scene, CALL, "failed");
  expect(await made).toEqual({ outcome: "gone" });
  expect(isSuccess("gone")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual(["failed"]);

  // One with no row at all was never there to stop.
  expect(
    await scene.drawer.cancelSubagent("no-such-task", { send: () => pipe.promise, withinMs: SOON_MS }),
  ).toEqual({ outcome: "gone" });
});

test("one deadline bounds the write and the confirmation together: a slow write leaves the confirmation only what is left", async () => {
  const { scene, pipe } = running();
  const startedAt = Date.now();
  const made = scene.drawer.cancelSubagent(CALL, { send: () => pipe.promise, withinMs: SHARED_MS });
  await Bun.sleep(SLOW_WRITE_MS);
  pipe.resolve(true);
  expect((await made).outcome).toBe("pending");
  expect(Date.now() - startedAt).toBeLessThan(SHARED_BOUND_MS);
});
