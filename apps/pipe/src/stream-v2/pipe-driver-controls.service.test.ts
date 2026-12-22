import { expect, test } from "bun:test";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { ACP_CATALOG } from "../adapters-v2/acp/rpc-catalog.policy.ts";
import { agyAdapter } from "../adapters-v2/agy/agy-adapter.service.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import type { DriverAction } from "../adapters-v2/pipe-adapter.types.ts";
import { canJoin, driverAction } from "./pipe-driver-action.policy.ts";
import { DriverControls } from "./pipe-driver-controls.service.ts";

/* A request to end a turn or a task is settled by the end of what it names, never by the program saying yes. */

function ending(kind: string, id: string, payload: PipeAction["payload"]): PipeAction {
  return { sender: "owner", source: "pipe", class: "control", kind, id, payload };
}

function controls(): { readonly settled: unknown[]; readonly waiting: DriverControls } {
  const settled: unknown[] = [];
  const waiting = new DriverControls(({ id }, { outcome, detail }) => {
    settled.push([id, outcome, detail]);
  });
  return { settled, waiting };
}

function refusal(action: string): Parameters<DriverControls["stopRefused"]>[0] {
  const payload = { task: "t", action, detail: "still running" };
  return { id: "f", generation: 1, revision: "2", parents: [], evidence: "protocol", name: "x", payload };
}

test("a stop is applied when its task stops, and refused when the task had ended by itself", () => {
  const { settled, waiting } = controls();
  expect(waiting.track(ending("stop_task", "a", { task: "t" }))).toBe(true);
  expect(waiting.track(ending("stop_task", "b", { task: "u" }))).toBe(true);
  expect(waiting.track(ending("stop_task", "c", { task: "v" }))).toBe(true);
  waiting.taskEnded("t", "stopped");
  waiting.taskEnded("u", "succeeded");
  waiting.taskEnded("v", "lost");
  waiting.taskEnded("t", "stopped");
  expect(settled).toEqual([
    ["a", "applied", undefined],
    ["b", "refused", "the task ended by itself: succeeded"],
  ]);
});

test("the program's refusal settles that stop alone", () => {
  const { settled, waiting } = controls();
  waiting.track(ending("stop_task", "a", { task: "t" }));
  waiting.track(ending("stop_task", "b", { task: "t" }));
  waiting.stopRefused(refusal("a"));
  waiting.taskEnded("t", "stopped");
  expect(settled).toEqual([
    ["a", "refused", "still running"],
    ["b", "applied", undefined],
  ]);
});

test("an interrupt is applied only by its turn ending interrupted", () => {
  const { settled, waiting } = controls();
  waiting.track(ending("interrupt", "a", { turn: "t" }));
  waiting.track(ending("interrupt", "b", { turn: "u" }));
  waiting.turnEnded("t", "interrupted");
  waiting.turnEnded("u", "succeeded");
  expect(settled).toEqual([["a", "applied", undefined]]);
});

test("a stop reaches the adapter only when its target is the task it names", () => {
  const stop = ending("stop_task", "a", { task: "t" });
  const aimed = (kind: "task" | "turn", id: string): unknown =>
    driverAction({ ...stop, targetEntity: { kind, id } }, 1, "owner")?.name;
  expect([aimed("task", "t"), aimed("task", "u"), aimed("turn", "t")]).toEqual([
    "stop_task",
    undefined,
    undefined,
  ]);
});

test("only an adapter that can add to a running turn is given an input for one", () => {
  const given = (payload: { readonly text: string; readonly turn?: string }): DriverAction => ({
    generation: 1,
    id: "a",
    actor: "owner",
    name: "input",
    payload,
  });
  const steer = given({ text: "more", turn: "t" });
  expect(canJoin(steer, claudeStreamAdapter("owner").catalog)).toBe(true);
  expect(canJoin(steer, agyAdapter("owner").catalog)).toBe(false);
  expect(canJoin(steer, claudeStreamAdapter("owner", "codex").catalog)).toBe(false);
  expect(canJoin(steer, ACP_CATALOG)).toBe(false);
  expect(canJoin(given({ text: "next" }), ACP_CATALOG)).toBe(true);
});

test("a stop whose task was lost is still settled by the program's refusal", () => {
  const { settled, waiting } = controls();
  waiting.track(ending("stop_task", "a", { task: "t" }));
  waiting.taskEnded("t", "lost");
  expect(settled).toEqual([]);
  waiting.stopRefused(refusal("a"));
  expect(settled).toEqual([["a", "refused", "still running"]]);
});
