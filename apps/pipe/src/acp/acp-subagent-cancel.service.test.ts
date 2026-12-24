import { expect, test } from "bun:test";
import {
  type DrawerScene,
  drawerScene,
  endByDriver,
  endsOf,
  listed,
  nameByDriver,
  spawn,
} from "./_acp-subagent-drawer-scene.ts";
import { type SubagentStop, stopReplyOf } from "./acp-session-stop.policy.ts";

/*
 * A stop made of a subagent through the drawer that shows its row (`drawer.cancelSubagent`): `agy` is told to end it,
 * is waited on to confirm the subagent's end up to a deadline, and the stop is answered once. Success is said of a
 * confirmed end alone.
 */

const CALL = "sub-1";
const CONVERSATION = "33333333-3333-4333-8333-333333333333";
/** A stop given this long is answered by what happens, never by its deadline. */
const UNTIL_SETTLED_MS = 60_000;
/** A deadline a test waits out. */
const SOON_MS = 30;

const takesIt = (): boolean => true;

/** A subagent running in a conversation `agy` named. */
function running(): { readonly scene: DrawerScene; readonly row: string } {
  const scene = drawerScene();
  const row = spawn(scene, CALL);
  nameByDriver(scene, { callId: CALL, conversationId: CONVERSATION });
  return { scene, row };
}

/** The subagent's conversation writes a report to its parent, as `agy` marks it. */
function report(scene: DrawerScene, status: "completed" | "failed"): boolean {
  return scene.drawer.completeExternalTask(CONVERSATION, { status, summary: "A report" });
}

/** Whether Desktop is answered with success, which ends the row there, for a stop that came to `outcome`. */
function isSuccess(outcome: SubagentStop): boolean {
  return stopReplyOf("stop-1", { owner: "subagent", outcome }, CALL).kind === "ok";
}

test("an end agy confirms after it was told is a stop: no report ends the row before it, and it ends once, as stopped", async () => {
  const { scene, row } = running();
  const made = scene.drawer.cancelSubagent(CALL, { tell: takesIt, withinMs: UNTIL_SETTLED_MS });
  // The report may be a request for guidance: only agy's own word is the end.
  expect(report(scene, "completed")).toBe(false);
  expect(report(scene, "failed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  endByDriver(scene, CALL, "cancelled");
  expect(await made).toEqual({ outcome: "stopped" });
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
  expect(isSuccess("stopped")).toBe(true);
});

test("a stop agy did not confirm in time is pending: the row stays, no report ends it, and it ends once when agy says so", async () => {
  const { scene, row } = running();
  const made = await scene.drawer.cancelSubagent(CALL, { tell: takesIt, withinMs: SOON_MS });
  expect(made.outcome).toBe("pending");
  expect(isSuccess("pending")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);
  expect(listed(scene)).toEqual([row]);

  expect(report(scene, "completed")).toBe(false);
  expect(report(scene, "failed")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);

  endByDriver(scene, CALL, "failed");
  expect(await made.lateEnd).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["stopped"]);
});

test("the drawer closing ends the wait at once, and it is no success", async () => {
  const { scene } = running();
  const waiting = scene.drawer.cancelSubagent(CALL, { tell: takesIt, withinMs: UNTIL_SETTLED_MS });
  scene.drawer.close();
  const pending = await waiting;
  expect(pending.outcome).toBe("pending");
  expect(await pending.lateEnd).toBe(false);
  expect(endsOf(scene, CALL)).toEqual([]);

  // A stop asked of a drawer that has closed waits for nothing.
  const late = await scene.drawer.cancelSubagent(CALL, { tell: takesIt, withinMs: UNTIL_SETTLED_MS });
  expect(late.outcome).toBe("pending");
});

test("a subagent agy does not run is told nothing: no stop was made, so the subagent's report is still its end", async () => {
  const { scene } = running();
  const made = await scene.drawer.cancelSubagent(CALL, { tell: () => false, withinMs: UNTIL_SETTLED_MS });
  expect(made).toEqual({ outcome: "unsent" });
  expect(isSuccess("unsent")).toBe(false);

  expect(report(scene, "failed")).toBe(true);
  expect(endsOf(scene, CALL)).toEqual(["failed"]);
});

test("a subagent that had already ended is gone, and agy is told nothing", async () => {
  const { scene } = running();
  endByDriver(scene, CALL, "failed");
  let told = 0;
  const tell = (): boolean => {
    told += 1;
    return true;
  };
  expect(await scene.drawer.cancelSubagent(CALL, { tell, withinMs: UNTIL_SETTLED_MS })).toEqual({
    outcome: "gone",
  });
  expect(told).toBe(0);
  expect(isSuccess("gone")).toBe(false);
  expect(endsOf(scene, CALL)).toEqual(["failed"]);
});
