import { afterAll, expect, test } from "bun:test";
import { attributedPid } from "./_acp-launch-attribution.ts";
import {
  announced,
  backgrounded,
  commandEnd,
  commandRun,
  endedInForeground,
  inSessionScene,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import { launchesIn, recorded, STEP, waitReady } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * What a call's launch stays bound to, driven through the session as `agy` answers its calls, with the real hook,
 * shims and folders. The hook gives each call its own tagged command line, and a shell that runs that line is the
 * call's, whenever it reads: after the call ended in the foreground, after `agy` answered it as a task, after that
 * task ended, beside alike calls. Nothing the session hears of a call takes its launch back.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

test("a late shell stays bound by both names regardless of the call's foreground or background end", async () => {
  for (const when of ["foreground ended", "background running", "background ended"]) {
    await inSessionScene(async (world) => {
      const line = await announced(world, "call-a", STEP);
      if (when === "foreground ended") {
        await endedInForeground(world, "call-a");
      } else {
        await backgrounded(world, "call-a", STEP);
      }
      if (when === "background ended") {
        world.endTask(STEP);
        await waitUntil(() =>
          world.emitted.some(
            (entry) => entry.subtype === "task_notification" && entry.tool_use_id === taskOf(STEP),
          ),
        );
      }
      const shell = world.scene.launch(line);
      await waitReady(shell);
      const { witness } = world.scene;
      await recorded(witness, "call-a");
      expect(launchesIn(witness, "call-a", taskOf(STEP)), when).toEqual(["call-a", taskOf(STEP)]);
      expect(attributedPid(witness, "call-a"), when).toBe(shell.pid);
      expect(attributedPid(witness, taskOf(STEP)), when).toBe(shell.pid);
    });
  }
});

test("alike calls keep each its own shell, whatever order they read in and whatever ends before or after", async () => {
  await inSessionScene(async (world) => {
    const { scene } = world;
    const lineA = await announced(world, "call-a", STEP);
    const lineC = await announced(world, "call-c", STEP + 1);
    await backgrounded(world, "call-a", STEP);
    // C's shell reads before A's, though A was announced first and A's task is already reported.
    const shellC = scene.launch(lineC);
    const shellA = scene.launch(lineA);
    await Promise.all([waitReady(shellC), waitReady(shellA)]);
    await Promise.all([recorded(scene.witness, "call-a"), recorded(scene.witness, "call-c")]);
    world.agy.emit(commandRun("call-c"));
    world.agy.emit(commandEnd("call-c", "done"));
    world.endTask(STEP);
    // A call announced after all that, alike, is bound just as the first two were.
    const lineD = await announced(world, "call-d", STEP + 2);
    const shellD = scene.launch(lineD);
    await waitReady(shellD);
    await recorded(scene.witness, "call-d");
    expect(attributedPid(scene.witness, "call-a")).toBe(shellA.pid);
    expect(attributedPid(scene.witness, taskOf(STEP))).toBe(shellA.pid);
    expect(attributedPid(scene.witness, "call-c")).toBe(shellC.pid);
    expect(attributedPid(scene.witness, "call-d")).toBe(shellD.pid);
  });
});
