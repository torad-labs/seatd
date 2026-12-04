import { expect, test } from "bun:test";
import {
  announcedIn,
  CONVERSATION,
  commandCall,
  doubtedIn,
  inScene,
  isRunning,
  launchCall,
  launchesIn,
  moveGateIn,
  OTHER_CONVERSATION,
  recorded,
  runHook,
  runHookOn,
  type SceneOptions,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { stopCommandUnder } from "./acp-command-stop.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import type { CommandStop } from "./acp-session-deps.types.ts";

/*
 * The launch witness with its real parts: the hook this program runs as, the shell shim on PATH and real processes.
 * A stop of one `run_command` call signals the process that call launched, and never a neighbour running the very
 * same command, a shell that replaced itself with `exec`, or anything else.
 */

const PLAIN: SceneOptions = { isScheduleDenied: false, host: process };
const DENYING: SceneOptions = { isScheduleDenied: true, host: process };

async function stop(
  witness: LaunchWitness,
  taskId: string,
  command: string | undefined,
): Promise<CommandStop> {
  const stopped = await stopCommandUnder(
    { rootPid: process.pid, witnessDir: witness.dir },
    { taskId, command },
  );
  return stopped.outcome;
}

test("of two calls running the very same command, a stop ends the one it names and leaves the other", async () => {
  await inScene(PLAIN, async (scene) => {
    const first = await launchCall(scene, { callId: "call_1", command: "sleep 600" });
    const second = await launchCall(scene, { callId: "call_2", command: "sleep 600" });

    expect(await stop(scene.witness, "call_2", "sleep 600")).toBe("stopped");
    await second.exited;
    expect(isRunning(first)).toBe(true);

    expect(await stop(scene.witness, "call_1", "sleep 600")).toBe("stopped");
    await first.exited;
  });
});

test("a command agy left running is stopped by the task agy made of its call", async () => {
  await inScene(PLAIN, async (scene) => {
    const twin = await launchCall(scene, {
      callId: "call_twin",
      command: "sleep 600",
      conversationId: "conv-9",
    });
    const child = await launchCall(scene, { callId: "call_bg", command: "sleep 600" });
    expect(await stop(scene.witness, `${CONVERSATION}/task-${STEP}`, "sleep 600")).toBe("stopped");
    await child.exited;
    expect(isRunning(twin)).toBe(true);
  });
});

test("a stop says every name its launch is known by: the call and the task agy makes of it", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call_names", command: "sleep 600" });
    const place = { rootPid: process.pid, witnessDir: scene.witness.dir };
    expect(await stopCommandUnder(place, { taskId: "call_names", command: undefined })).toEqual({
      outcome: "stopped",
      knownAs: ["call_names", `${CONVERSATION}-task-${STEP}`],
    });
    await child.exited;
  });
});

test("two calls of one conversation announced alike before either launches are never mistaken for each other", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // The `:` after the sleep keeps each shell running its command line on every bash: bash 5 would otherwise become
    // the `sleep` itself, and bash 3.2 (macOS) would not.
    const cmd = "printf r; sleep 600; :";
    await runHook(witness, commandCall("call_a", cmd));
    await runHook(witness, commandCall("call_b", cmd));
    const first = launch(cmd);
    const second = launch(cmd);
    // Both shims have left the shim and exec'd the real shell once both commands print ready.
    await Promise.all([waitReady(first), waitReady(second)]);
    expect(await announcedIn(witness)).toEqual([]);
    expect(await doubtedIn(witness)).toEqual([`${CONVERSATION}.call_a`, `${CONVERSATION}.call_b`]);

    expect(await launchesIn(witness)).toEqual([]);
    // With no record, a stop falls back to the command line, which both shells show, so neither stop signals anything.
    expect(await stop(witness, "call_a", cmd)).toBe("ambiguous");
    expect(await stop(witness, "call_b", cmd)).toBe("ambiguous");
    expect(isRunning(first)).toBe(true);
    expect(isRunning(second)).toBe(true);

    // Once both calls have ended, nothing of them is left in doubt, and the next call alike is recorded as its own.
    witness.forget("call_a");
    witness.forget("call_b");
    expect(await doubtedIn(witness)).toEqual([]);
    const third = await launchCall({ witness, launch }, { callId: "call_c", command: cmd });
    expect(await stop(witness, "call_c", cmd)).toBe("stopped");
    await third.exited;
  });
});

test("a shim held right after its first step, among two calls alike, leaves the other shim nothing to take", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const cmd = "printf r; sleep 600; :";
    await runHook(witness, commandCall("call_a", cmd));
    await runHook(witness, commandCall("call_b", cmd));
    const gate = await moveGateIn(witness);
    const first = launch(cmd, gate.launchOptions);
    // The first shim has taken one of the two announcements away and is held before the other.
    await gate.held();
    const second = launch(cmd, gate.launchOptions);
    await waitReady(second);
    await gate.open();
    await waitReady(first);

    expect(await launchesIn(witness)).toEqual([]);
    expect(await stop(witness, "call_a", cmd)).toBe("ambiguous");
    expect(await stop(witness, "call_b", cmd)).toBe("ambiguous");
    expect(isRunning(first)).toBe(true);
    expect(isRunning(second)).toBe(true);
  });
});

test("a call alike announced while two are in doubt is taken by no launch, not even the one still to come", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    const cmd = "printf r; sleep 600; :";
    await runHook(witness, commandCall("call_a", cmd));
    await runHook(witness, commandCall("call_b", cmd));
    const first = launch(cmd);
    await waitReady(first);
    // call_c is announced before the second of call_a and call_b launches, and that launch cannot take it.
    await runHook(witness, commandCall("call_c", cmd));
    const second = launch(cmd);
    await waitReady(second);
    const third = launch(cmd);
    await waitReady(third);

    expect(await launchesIn(witness)).toEqual([]);
    expect(await announcedIn(witness)).toEqual([]);
    expect(await doubtedIn(witness)).toEqual([
      `${CONVERSATION}.call_a`,
      `${CONVERSATION}.call_b`,
      `${CONVERSATION}.call_c`,
    ]);
    expect(await stop(witness, "call_c", cmd)).toBe("ambiguous");
    expect([first, second, third].every(isRunning)).toBe(true);
  });
});

test("a command no launch was recorded for is answered as not identified while it runs, never as ended", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // No hook announced it, and `exec` leaves no shell showing its command line.
    const cmd = "printf r; exec sleep 600";
    const child = launch(cmd);
    await waitReady(child);
    expect(await stop(witness, "call_unseen", cmd)).toBe("unidentified");
    expect(isRunning(child)).toBe(true);
  });
});

test("the command's output is its own: the shim says nothing, even of an announcement it cannot read", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    await runHook(witness, commandCall("call_torn", "printf done"));
    // Root reads it anyway, takes it, and still says nothing.
    await Bun.$`chmod 000 ${witness.dir}/calls/${CONVERSATION}.call_torn`;
    const child = launch("printf done");
    expect(await new Response(child.stdout).text()).toBe("done");
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
  });
});

test("a call that ended without launching anything leaves the next call alike its own witness", async () => {
  await inScene(PLAIN, async (scene) => {
    // The hook ran, and then the call was refused or cancelled: no shell ever took what it announced.
    await runHook(scene.witness, commandCall("call_refused", "sleep 600"));
    scene.witness.forget("call_refused");
    expect(await announcedIn(scene.witness)).toEqual([]);

    const next = await launchCall(scene, { callId: "call_next", command: "sleep 600" });
    expect(await stop(scene.witness, "call_next", "sleep 600")).toBe("stopped");
    await next.exited;
  });
});

test("a shell that replaced itself with exec is still the call's process", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call_exec", command: "exec sleep 600" });
    expect(await stop(scene.witness, "call_exec", "exec sleep 600")).toBe("stopped");
    await child.exited;
  });
});

test("a multi-line command with quotes is recorded for its own call", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = "printf '%s\\n' \"it's\"\nsleep 600\n";
    const child = await launchCall(scene, { callId: "call_lines", command });
    expect(await stop(scene.witness, "call_lines", command)).toBe("stopped");
    await child.exited;
  });
});

test("the same command in two conversations at once is each its own call's", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    // Both hooks run before either launch, as a subagent's call beside its parent's can.
    await runHook(witness, commandCall("call_parent", "sleep 600"));
    await runHook(witness, commandCall("call_child", "sleep 600", OTHER_CONVERSATION));
    const child = launch("sleep 600", { conversationId: OTHER_CONVERSATION });
    const parent = launch("sleep 600");
    await recorded(witness, "call_parent");
    await recorded(witness, "call_child");

    expect(await stop(witness, "call_child", undefined)).toBe("stopped");
    await child.exited;
    expect(isRunning(parent)).toBe(true);
  });
});

test("a call that has ended is not running, and its neighbour with the same command is left alone", async () => {
  await inScene(PLAIN, async (scene) => {
    const ended = await launchCall(scene, { callId: "call_done", command: "sleep 600" });
    const neighbour = await launchCall(scene, { callId: "call_live", command: "sleep 600" });
    process.kill(-ended.pid, "SIGKILL");
    await ended.exited;

    expect(await stop(scene.witness, "call_done", "sleep 600")).toBe("none");
    expect(isRunning(neighbour)).toBe(true);
  });
});

test("what the command starts never meets the shim, and a shell nobody announced records nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = 'printf %s "$PATH"; bash -c true';
    const child = await launchCall(scene, { callId: "call_path", command });
    expect(await new Response(child.stdout).text()).toBe(Bun.env.PATH ?? "");

    await scene.launch("true").exited;
    expect(await launchesIn(scene.witness)).toEqual(["call_path", `${CONVERSATION}-task-${STEP}`]);
  });
});

test("a command the hook announced is recorded only by the shell running that command", async () => {
  await inScene(PLAIN, async ({ witness, launch }) => {
    await runHook(witness, commandCall("call_real", "sleep 600"));
    await launch("true").exited;
    const real = launch("sleep 600");
    await recorded(witness, "call_real");
    expect(await stop(witness, "call_real", undefined)).toBe("stopped");
    await real.exited;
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

test("a call the hook cannot read is allowed as it is", async () => {
  await inScene(DENYING, async ({ witness }) => {
    expect(await runHookOn(witness, "not json")).toEqual({ decision: "allow" });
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
