import { afterAll, expect, test } from "bun:test";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  inScene,
  isRunning,
  runHook,
  runHookOn,
  type SceneOptions,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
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

async function stop(witnessDir: string, taskId: string, command: string | undefined): Promise<CommandStop> {
  const launches = witnessLaunchesOf({ rootPid: process.pid, witnessDir });
  const stopped = await launches.stopCommand({ taskId, command });
  return stopped.outcome;
}

test("a native task name and a literal call ID with a dash resolve independently", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    const nativeTask = `${CONVERSATION}/task-${STEP}`;
    const literalCall = `${CONVERSATION}-task-${STEP}`;
    await runHook(witness, commandCall("call_native", "printf first"));
    await runHook(witness, { ...commandCall(literalCall, "printf second"), stepIdx: STEP + 1 });
    expect(recordedLaunchOf(witness.dir, nativeTask)?.names).toContain("call_native");
    expect(recordedLaunchOf(witness.dir, literalCall)?.names).not.toContain(nativeTask);
    expect(recordedLaunchOf(witness.dir, literalCall)?.names).toContain(literalCall);
  });
});

test("a shared task name cannot identify either call or mark its neighbour stopped", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    const nativeTask = `${CONVERSATION}/task-${STEP}`;
    await runHook(witness, commandCall("call_first", "printf first"));
    await runHook(witness, commandCall("call_second", "printf second"));
    expect(recordedLaunchOf(witness.dir, nativeTask)?.identity.kind).toBe("ambiguous");
    expect(recordedLaunchOf(witness.dir, "call_first")?.names).toEqual(["call_first"]);
    expect(recordedLaunchOf(witness.dir, "call_second")?.names).toEqual(["call_second"]);
  });
});

test("an unmarked shell cannot take an announced call, even when the command is identical", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const command = "printf unmarked";
    await runHook(witness, commandCall("call_pending", command));
    // An older hook or an ACP implementation that ignores overwrite can only run unmarked input.
    const child = launch(command);
    expect(await new Response(child.stdout).text()).toBe("unmarked");
    expect(await child.exited).toBe(0);
    expect(recordedLaunchOf(witness.dir, "call_pending")?.identity.kind).toBe("unidentified");
  });
});

test("two identical commands arriving in reverse order each report their own call's PID", async () => {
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
  });
});

test("a command executed twice under the same binding is ambiguous without affecting a later call", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const command = "printf ready";
    const a = await announcedCommand(witness, commandCall("call_twice", command));
    await launch(a).exited;
    await launch(a).exited;
    const b = await announcedCommand(witness, { ...commandCall("call_next", command), stepIdx: STEP + 1 });
    const next = launch(b);
    await next.exited;
    expect(recordedLaunchOf(witness.dir, "call_twice")?.identity.kind).toBe("ambiguous");
    expect(recordedLaunchOf(witness.dir, "call_next")?.identity).toMatchObject({
      kind: "one",
      pid: next.pid,
    });
  });
});

test("a command no launch was recorded for is answered as not identified while it runs, never as ended", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // No hook announced it, and `exec` leaves no shell showing its command line.
    const cmd = "exec sh -c 'printf r; exec sleep 600'";
    const child = launch(cmd);
    await waitReady(child);
    expect(await stop(witness.dir, "call_unseen", cmd)).toBe("unidentified");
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

test("the witness's folder goes when the scene closes it", async () => {
  const hookFiles: string[] = [];
  await inScene(PLAIN, async ({ witness }) => {
    hookFiles.push(`${witness.dir}/.agents/hooks.json`);
    expect(await Bun.file(hookFiles[0] ?? "").exists()).toBe(true);
  });
  expect(hookFiles).toHaveLength(1);
  expect(await Bun.file(hookFiles[0] ?? "").exists()).toBe(false);
});
