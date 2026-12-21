import { afterAll, expect, test } from "bun:test";
import {
  announceLaunchSync,
  recordLaunchArrivalSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { run } from "./_acp-carried-scene.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { createLaunchWitness, type LaunchWitness } from "./acp-launch-witness.adapter.ts";
import type { LaunchBindings } from "./acp-task-lifecycle.types.ts";

/*
 * What the turn drawer is told of a connection's launch witness: the call each task name was announced with, read
 * from the witness's own folder. A wrong answer ties a task to a call it is not of. Each answer is what was recorded,
 * that nothing was, or that it could not be read: a record that is not read is never answered as none, since the
 * launch it names is then somebody's that nothing here can tell.
 */

/** Readable beyond its owner: such a record is another's as far as anything shows, and is not read. */
const OPEN_TO_OTHERS = "644";

/** The record a witness's folder keeps of the launches announced under a name. */
function recordOf(dir: string, name: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(name).digest("hex");
  if (name.includes("/")) {
    return `${dir}/names/task.${digest}`;
  }
  return `${dir}/names/call.${digest}`;
}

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

test("a call id whose own record is not there while a task's record names its launch reads as not read, never as none", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  announce(dir, "call-a", STEP);
  // The id's own record is moved away; the task's record of the same launch stays.
  const own = recordOf(dir, "call-a");
  run("mv", own, `${own}.away`);
  expect(bindings.bindingOf?.("call-a")).toBeUndefined();
  expect(bindings.callBindingOf?.("call-a")).toBe("unreadable");
  // An id nothing was ever announced for is still none, and one whose record is back reads as it says.
  expect(bindings.callBindingOf?.("call-z")).toBeUndefined();
  run("mv", `${own}.away`, own);
  expect(bindings.callBindingOf?.("call-a")).toMatchObject({ callId: "call-a", task: "conv-1/task-4" });
});

test("a call id whose launches' records are moved away whole, once a launch's shell has arrived, reads as not read, never as none", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const names = { conversationId: "conv-1", callId: "call-a", command: "sleep 300" } as const;
  const token = announceLaunchSync(dir, { ...names, names: ["call-a", `conv-1/task-${STEP}`] });
  // Before its shell arrives, a launch's bindings may still be on their way: that alone says nothing is lost.
  run("mv", `${dir}/names`, `${dir}/names-away`);
  expect(bindings.callBindingOf?.("call-a")).toBeUndefined();
  expect(recordLaunchArrivalSync(dir, token, "arrived")).toEqual({ kind: "written" });
  expect(bindings.callBindingOf?.("call-a")).toBe("unreadable");
  run("mv", `${dir}/names-away`, `${dir}/names`);
  expect(bindings.callBindingOf?.("call-a")).toMatchObject({ callId: "call-a", token });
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

/** The token of the one launch recorded under `name`. */
function tokenUnder(bindings: LaunchBindings, name: string): string {
  const token = bindings.tokenOf?.(name);
  if (token === undefined || token === "ambiguous" || token === "unreadable") {
    throw new Error(`no one launch is recorded under ${name}`);
  }
  return token;
}

test("a name answers its one launch with the call it was recorded for, by whichever of its names it is asked", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const task = announce(dir, "call-a", STEP);
  const token = tokenUnder(bindings, "call-a");
  // Read under either name, the launch says the call it was recorded for and the task it was announced as.
  expect(bindings.bindingOf?.(task)).toEqual({ token, callId: "call-a", task });
  expect(bindings.bindingOf?.("call-a")).toEqual({ token, callId: "call-a", task });
  expect(bindings.bindingOf?.("call-never")).toBeUndefined();
});

test.each([
  { cut: "its last line has no end", kept: (whole: string): string => whole.slice(0, -1) },
  { cut: "it names no launch", kept: (): string => "not-a-launch call-a\n" },
  { cut: "it is empty", kept: (): string => "" },
])(
  "a record cut short ($cut) answers unreadable for its call, its token and its launch, never that nothing was recorded",
  async ({ kept }) => {
    const dir = witnessDir();
    const bindings = launchBindingsOf({ dir }, (): void => undefined);
    const task = announce(dir, "call-a", STEP);
    await Bun.write(recordOf(dir, task), kept(await Bun.file(recordOf(dir, task)).text()));

    expect(bindings.callOf(task)).toBe("unreadable");
    expect(bindings.tokenOf?.(task)).toBe("unreadable");
    expect(bindings.bindingOf?.(task)).toBe("unreadable");
    // The record under the call's own id is whole, and is read as it was.
    expect(bindings.callOf("call-a")).toBe("call-a");
  },
);

test("a record that is not read answers unreadable, which is said once in the log, and reads again once it may be", () => {
  const dir = witnessDir();
  const logs: string[] = [];
  const bindings = launchBindingsOf({ dir }, (line: string): void => {
    logs.push(line);
  });
  const task = announce(dir, "call-a", STEP);
  const token = tokenUnder(bindings, task);

  run("chmod", OPEN_TO_OTHERS, recordOf(dir, task));
  expect(bindings.callOf(task)).toBe("unreadable");
  expect(bindings.tokenOf?.(task)).toBe("unreadable");
  expect(bindings.bindingOf?.(task)).toBe("unreadable");
  expect(logs.filter((line) => line.includes("a launch binding could not be read"))).toHaveLength(1);

  run("chmod", "600", recordOf(dir, task));
  expect(bindings.bindingOf?.(task)).toEqual({ token, callId: "call-a", task });
});
