import { afterAll, expect, test } from "bun:test";
import { hostProcesses, hostStartForm } from "../composition/platform.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  isRunning,
  launchCall,
  runHook,
  runHookOn,
  type SceneOptions,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { recordedLaunchOf } from "./acp-launch-witness.adapter.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

/*
 * The launch witness with its real parts: the hook this program runs as, the shell shim on PATH and real processes.
 * A launch record attributes a shell to a call, and bounds which process group a stop may signal.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const PLAIN: SceneOptions = { isScheduleDenied: false };
const DENYING: SceneOptions = { isScheduleDenied: true };
/** The program the hook's shell runs, in the place where the shell takes its answer. */
const HOOK_PROGRAM = /^said=\$\('(?<exe>[^']+)'/u;
const PROC_EXE_PATH = /^\/proc\/\d+\/exe$/u;

async function stop(witnessDir: string, taskId: string): Promise<CommandStop> {
  const stopped = await stopNamed(stopsUnder({ witnessDir, facts: hostProcesses }), taskId);
  return stopped.outcome;
}

test("colliding task names never take either call or a literal dash spelling with them", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    const nativeTask = `${CONVERSATION}/task-${STEP}`;
    const literalCall = `${CONVERSATION}-task-${STEP}`;
    await runHook(witness, commandCall("call_first", "printf first"));
    await runHook(witness, { ...commandCall(literalCall, "printf second"), stepIdx: STEP + 1 });
    expect(recordedLaunchOf(witness.dir, nativeTask)?.names).toContain("call_first");
    const literal = recordedLaunchOf(witness.dir, literalCall)?.names;
    expect(literal).not.toContain(nativeTask);
    expect(literal).toContain(literalCall);

    await runHook(witness, commandCall("call_second", "printf second"));
    expect(recordedLaunchOf(witness.dir, nativeTask)?.identity.kind).toBe("ambiguous");
    expect(recordedLaunchOf(witness.dir, "call_first")?.names).toEqual(["call_first"]);
    expect(recordedLaunchOf(witness.dir, "call_second")?.names).toEqual(["call_second"]);
    expect(recordedLaunchOf(witness.dir, literalCall)?.names).toEqual(literal);
  });
});

test("an unmarked shell cannot take an announced call, even when the command is identical", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const command = "printf unmarked";
    await runHook(witness, commandCall("call_pending", command));
    // An older hook or an agent that ignores overwrite can only run unmarked input.
    const child = launch(command);
    expect(await new Response(child.stdout).text()).toBe("unmarked");
    expect(await child.exited).toBe(0);
    expect(recordedLaunchOf(witness.dir, "call_pending")?.identity.kind).toBe("unidentified");
  });
});

test("identical commands bind by marker in reverse order and a duplicate spoils only its own binding", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const command = "printf ready";
    const a = await announcedCommand(witness, commandCall("call_a", command));
    const b = await announcedCommand(witness, { ...commandCall("call_b", command), stepIdx: STEP + 1 });
    const second = launch(b);
    await second.exited;
    const first = launch(a);
    await first.exited;
    expect(recordedLaunchOf(witness.dir, "call_a")?.identity).toMatchObject({ kind: "one", pid: first.pid });
    expect(recordedLaunchOf(witness.dir, "call_b")?.identity).toMatchObject({ kind: "one", pid: second.pid });
    await launch(a).exited;
    expect(recordedLaunchOf(witness.dir, "call_a")?.identity.kind).toBe("ambiguous");
    expect(recordedLaunchOf(witness.dir, "call_b")?.identity).toMatchObject({ kind: "one", pid: second.pid });
    const later = await announcedCommand(witness, {
      ...commandCall("call_next", command),
      stepIdx: STEP + 2,
    });
    const next = launch(later);
    await next.exited;
    expect(recordedLaunchOf(witness.dir, "call_a")?.identity.kind).toBe("ambiguous");
    expect(recordedLaunchOf(witness.dir, "call_next")?.identity).toMatchObject({
      kind: "one",
      pid: next.pid,
    });
  });
});

test("the shim records its shell's start as the host itself reads it, so one life of a pid is told from another", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call_start", command: "printf r; exec sleep 600" });
    await waitReady(child);
    const identity = recordedLaunchOf(scene.witness.dir, "call_start")?.identity;
    const facts = hostProcesses();
    const read = facts?.identity(child.pid);
    if (identity?.kind !== "one" || facts === undefined || read?.kind !== "known") {
      throw new Error("the launch was not recorded, or the host could not read its shell");
    }
    expect(identity.pid).toBe(child.pid);
    // The host's own form and the very start it reads: a stop compares them as text and computes nothing.
    const own: string | undefined = hostStartForm();
    expect(own).toBeDefined();
    expect(identity.form === own).toBe(true);
    expect(identity.start).toBe(read.value.start);
  });
});

test("a command no launch was recorded for is answered as not identified while it runs, never as ended", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // No hook announced it, and `exec` leaves no shell showing its command line.
    const cmd = "exec sh -c 'printf r; exec sleep 600'";
    const child = launch(cmd);
    await waitReady(child);
    expect(await stop(witness.dir, "call_unseen")).toBe("unidentified");
    expect(isRunning(child)).toBe(true);
  });
});

test("the hook refuses agy's native schedule only for a session that runs schedules itself", async () => {
  const schedule = { conversationId: CONVERSATION, toolCall: { id: "call_s", name: "schedule", args: {} } };
  await inScene(DENYING, async ({ witness }) => {
    expect(await runHook(witness, schedule)).toEqual({
      decision: "deny",
      reason: expect.stringContaining("seatd_owned_schedules"),
    });
  });
  await inScene(PLAIN, async ({ witness }) => {
    expect(await runHook(witness, schedule)).toEqual({ decision: "allow" });
  });
});

test("unreadable hook input cannot start an unrecorded command", async () => {
  await inScene(DENYING, async ({ witness }) => {
    expect((await runHookOn(witness, "not json")).decision).toBe("deny");
    expect((await runHook(witness, commandCall("", "printf ready"))).decision).toBe("deny");
  });
});

test("a command with an id no launch can be recorded under runs with its session's leave, each time, and is never signalled by guess", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    const call = commandCall("call/7 (retry)", "printf ready");
    expect(await runHook(witness, call)).toEqual({ decision: "allow" });
    expect(await runHook(witness, call)).toEqual({ decision: "allow" });
    const elsewhere = commandCall("call_7", "printf ready", "conversation/7");
    expect(await runHook(witness, elsewhere)).toEqual({ decision: "allow" });
    const denied = { decision: "deny", reason: "Not this one." };
    expect(await runHookOn(witness, JSON.stringify(call), denied)).toEqual(denied);
    expect(await stop(witness.dir, "call/7 (retry)")).toBe("unidentified");
  });
});

test("a call its session neither allows nor denies is refused, and so is one it denies, in the session's words", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    const call = JSON.stringify(commandCall("call_u", "printf ready"));
    expect((await runHookOn(witness, call, {})).decision).toBe("deny");
    const denied = { decision: "deny", reason: "Not this one." };
    expect(await runHookOn(witness, call, denied)).toEqual(denied);
  });
});

test("the disposable hook points outside the witness folder to an executable that survives it", async () => {
  let path = "";
  let program = "";
  await inScene(PLAIN, async ({ witness }) => {
    path = `${witness.dir}/.agents/hooks.json`;
    expect(await Bun.file(path).exists()).toBe(true);
    const hooks = await Bun.file(path).json();
    const command: unknown = hooks["seatd-pipe"]?.PreToolUse?.[0]?.hooks?.[0]?.command;
    if (typeof command !== "string") {
      throw new Error("missing hook command in hooks.json");
    }
    program = HOOK_PROGRAM.exec(command)?.groups?.exe ?? "";
    expect(program).not.toBe("");
    expect(program.startsWith(`${witness.dir}/`)).toBe(false);
    expect(program).not.toMatch(PROC_EXE_PATH);
    expect(await Bun.file(`${witness.dir}/.agents/self`).exists()).toBe(false);
  });
  expect(await Bun.file(path).exists()).toBe(false);
  expect(await Bun.file(program).exists()).toBe(true);
});
