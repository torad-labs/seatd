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

test("a task binding survives damage and permission repairs and expires with its witness", async () => {
  const dir = witnessDir();
  const logs: string[] = [];
  const bindings = launchBindingsOf({ dir }, (line: string): void => {
    logs.push(line);
  });
  const task = announce(dir, "call-a", STEP);
  const record = recordOf(dir, task);
  const whole = await Bun.file(record).text();
  const token = tokenUnder(bindings, "call-a");
  const launch = { token, callId: "call-a", task };
  expect(bindings.callOf(task)).toBe("call-a");
  expect(tokenUnder(bindings, task)).toBe(token);
  expect(bindings.bindingOf?.(task)).toEqual(launch);
  expect(bindings.bindingOf?.("call-a")).toEqual(launch);
  expect(bindings.callOf("conv-1/task-99")).toBeUndefined();
  expect(bindings.callOf("not a name")).toBeUndefined();
  expect(bindings.bindingOf?.("call-never")).toBeUndefined();
  expect(logs).toEqual([]);

  const damage = {
    permissions: whole,
    truncated: whole.slice(0, -1),
    malformed: "not-a-launch call-a\n",
    empty: "",
  };
  for (const [label, bytes] of Object.entries(damage)) {
    if (label === "permissions") {
      run("chmod", OPEN_TO_OTHERS, record);
    } else {
      await Bun.write(record, bytes);
    }
    expect(bindings.callOf(task), label).toBe("unreadable");
    expect(bindings.tokenOf?.(task), label).toBe("unreadable");
    expect(bindings.bindingOf?.(task), label).toBe("unreadable");
    expect(bindings.callOf("call-a"), label).toBe("call-a");
    expect(bindings.bindingOf?.("call-a"), label).toEqual(launch);
    expect(
      logs.filter((line) => line.includes("a launch binding could not be read")),
      label,
    ).toHaveLength(1);
    if (label === "permissions") {
      run("chmod", "600", record);
    } else {
      await Bun.write(record, whole);
    }
    expect(bindings.callOf(task), label).toBe("call-a");
    expect(bindings.bindingOf?.(task), label).toEqual(launch);
  }
  for (const witness of made.splice(0)) {
    witness.close();
  }
  expect(bindings.callOf(task)).toBeUndefined();
});

test("reusing a call id preserves both step bindings; a rival at one step makes only that step ambiguous", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const first = announce(dir, "call-again", STEP);
  const second = announce(dir, "call-again", LATER_STEP);
  expect(bindings.callOf(first)).toBe("call-again");
  expect(bindings.callOf(second)).toBe("call-again");
  announce(dir, "call-b", STEP);
  expect(bindings.callOf(first)).toBe("ambiguous");
  expect(bindings.callOf(second)).toBe("call-again");
});

test("losing the call record or its entire index is unreadable, even across shell arrival, and repair restores the same launch", () => {
  const dir = witnessDir();
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const task = announce(dir, "call-a", STEP);
  const token = tokenUnder(bindings, "call-a");
  const launch = { callId: "call-a", token, task };

  const own = recordOf(dir, "call-a");
  run("mv", own, `${own}.away`);
  expect(bindings.bindingOf?.("call-a")).toBeUndefined();
  expect(bindings.callBindingOf?.("call-a")).toBe("unreadable");
  expect(bindings.callBindingOf?.("call-z")).toBeUndefined();
  run("mv", `${own}.away`, own);
  expect(bindings.callBindingOf?.("call-a")).toEqual(launch);

  run("mv", `${dir}/names`, `${dir}/names-away`);
  expect(bindings.callBindingOf?.("call-a")).toBe("unreadable");
  expect(recordLaunchArrivalSync(dir, token, "arrived")).toEqual({ kind: "written" });
  expect(bindings.callBindingOf?.("call-a")).toBe("unreadable");
  run("mv", `${dir}/names-away`, `${dir}/names`);
  expect(bindings.callBindingOf?.("call-a")).toEqual(launch);
});

/** The token of the one launch recorded under `name`. */
function tokenUnder(bindings: LaunchBindings, name: string): string {
  const token = bindings.tokenOf?.(name);
  if (token === undefined || token === "ambiguous" || token === "unreadable") {
    throw new Error(`no one launch is recorded under ${name}`);
  }
  return token;
}
