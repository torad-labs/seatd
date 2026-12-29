import { expect, test } from "bun:test";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { ACP_CATALOG } from "../drivers/acp/rpc-catalog.policy.ts";
import { agyAdapter } from "../drivers/agy/agy-adapter.service.ts";
import { claudeStreamAdapter } from "../drivers/claude-stream-adapter.service.ts";
import type { DriverAction, DriverResult } from "../drivers/pipe-adapter.types.ts";
import { canJoin, driverAction, trackable } from "./pipe-driver-action.policy.ts";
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

function refusal(action: string, task = "t"): Parameters<DriverControls["stopRefused"]>[0] {
  const payload = { task, action, detail: "still running" };
  return { id: "f", generation: 1, revision: "2", parents: [], evidence: "protocol", name: "x", payload };
}

test("a stop settles only for its own request and task; a lost task can still refuse it", () => {
  const { settled, waiting } = controls();
  expect(waiting.track(ending("stop_task", "first", { task: "t" }))).toBe(true);
  expect(waiting.track(ending("stop_task", "a", { task: "t" }))).toBe(true);
  expect(waiting.track(ending("stop_task", "b", { task: "u" }))).toBe(true);
  expect(waiting.track(ending("stop_task", "c", { task: "v" }))).toBe(true);
  waiting.stopRefused(refusal("first"));
  expect(settled).toEqual([["first", "refused", "still running"]]);
  waiting.taskEnded("t", "stopped");
  waiting.taskEnded("u", "succeeded");
  waiting.taskEnded("v", "lost");
  waiting.taskEnded("t", "stopped");
  const known = [
    ["first", "refused", "still running"],
    ["a", "applied", undefined],
    ["b", "refused", "the task ended by itself: succeeded"],
  ];
  expect(settled).toEqual(known);
  waiting.stopRefused(refusal("c", "v"));
  expect(settled).toEqual([...known, ["c", "refused", "still running"]]);
});

test("an interrupt is applied only by its turn ending interrupted", () => {
  const { settled, waiting } = controls();
  waiting.track(ending("interrupt", "a", { turn: "t" }));
  waiting.track(ending("interrupt", "b", { turn: "u" }));
  waiting.turnEnded("t", "interrupted");
  waiting.turnEnded("u", "succeeded");
  expect(settled).toEqual([["a", "applied", undefined]]);
});

type Fact = Parameters<DriverControls["setupAnswered"]>[0];
function setupWord(action: string, status: "ready" | "failed", detail?: string): Fact {
  const payload = { action, status, ...(detail !== undefined && { detail }) };
  return { ...refusal(action), name: "setup", payload };
}

test("a setup is settled by the program's answer to it, once, and for its own request alone", () => {
  const { settled, waiting } = controls();
  expect(waiting.track(ending("initialize", "a", {}))).toBe(true);
  expect(waiting.track(ending("initialize", "b", {}))).toBe(true);
  expect(waiting.awaitsSetup).toBe(true);
  waiting.setupAnswered(setupWord("another", "ready"));
  expect(settled).toEqual([]);
  waiting.setupAnswered(setupWord("a", "ready"));
  waiting.setupAnswered(setupWord("a", "ready"));
  expect(waiting.awaitsSetup).toBe(true);
  waiting.setupAnswered(setupWord("b", "failed", "already initialized"));
  expect(settled).toEqual([
    ["a", "applied", undefined],
    ["b", "refused", "already initialized"],
  ]);
  expect(waiting.awaitsSetup).toBe(false);
});

test("a setup whose reply already holds the program's word is not waited for", () => {
  const asked: PipeAction = ending("initialize", "c", {});
  const reply = (facts: readonly Fact[]): DriverResult => ({ input: [], facts, outcome: "accepted" });
  expect(trackable(asked, reply([]))).toBe(true);
  expect(trackable(asked, reply([setupWord("c", "ready")]))).toBe(false);
  // Another request's word says nothing of this one.
  expect(trackable(asked, reply([setupWord("a", "ready")]))).toBe(true);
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
