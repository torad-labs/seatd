import { afterAll, expect, test } from "bun:test";
import { announceLaunchSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What the turn drawer is told of a connection's launch witness: the call each task name was announced with, read
 * from the witness's own folder. A wrong answer ties a task to a call it is not of.
 */

/** The steps of the conversation the launches were made at: each names its launch's task. */
const STEP = 4;
const LATER_STEP = 9;

const made: LaunchWitness[] = [];
afterAll((): void => {
  for (const witness of made) {
    witness.close();
  }
});

/** A witness's folder of its own, as a connection is given one. */
function witnessDir(): string {
  const witness = createLaunchWitness({ env: Bun.env, isScheduleDenied: false, log: (): void => undefined });
  if (witness === undefined) {
    throw new Error("no launch witness could be made");
  }
  made.push(witness);
  return witness.dir;
}

function announce(dir: string, callId: string, step: number): string {
  const task = `conv-1/task-${step}`;
  announceLaunchSync(dir, { conversationId: "conv-1", callId, names: [callId, task], command: "sleep 300" });
  return task;
}

test("a task name answers the call its launch was announced with, and a name never announced answers nothing", () => {
  const dir = witnessDir();
  const logs: string[] = [];
  const bindings = launchBindingsOf({ dir }, (line: string): void => {
    logs.push(line);
  });
  const task = announce(dir, "call-a", STEP);
  expect(bindings.callOf(task)).toBe("call-a");
  expect(bindings.callOf("conv-1/task-99")).toBeUndefined();
  expect(bindings.callOf("not a name")).toBeUndefined();
  expect(logs).toEqual([]);
});

test("a call id announced again still answers for each of its tasks, by that task's own binding", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const first = announce(dir, "call-again", STEP);
  const second = announce(dir, "call-again", LATER_STEP);
  expect(bindings.callOf(first)).toBe("call-again");
  expect(bindings.callOf(second)).toBe("call-again");
});

test("a task name two launches claimed is ambiguous", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const task = announce(dir, "call-a", STEP);
  announce(dir, "call-b", STEP);
  expect(bindings.callOf(task)).toBe("ambiguous");
});

test("a witness folder that is gone answers nothing", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const task = announce(dir, "call-a", STEP);
  expect(bindings.callOf(task)).toBe("call-a");
  for (const witness of made.splice(0)) {
    witness.close();
  }
  expect(bindings.callOf(task)).toBeUndefined();
});
