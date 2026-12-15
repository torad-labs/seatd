import { afterAll, expect, test } from "bun:test";
import { CONVERSATION, inScene, isRunning, launchCall, STEP } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";

afterAll(endOwned);

test("stopCommand by call id stops the witnessed process group for real", async () => {
  await inScene({ isScheduleDenied: false }, async (scene) => {
    const child = await launchCall(scene, {
      callId: "call-stop-witness-1",
      command: "sleep 600",
    });
    expect(isRunning(child)).toBe(true);
    const launches = witnessLaunchesOf({ rootPid: process.pid, witnessDir: scene.witness.dir });
    const result = await launches.stopCommand({
      taskId: "call-stop-witness-1",
      command: "sleep 600",
    });
    expect(result.outcome).toBe("stopped");
    expect(result.knownAs).toContain("call-stop-witness-1");
    await child.exited;
    expect(isRunning(child)).toBe(false);
  });
});

test("stopCommand by the native alias stops the command agy made of the call", async () => {
  await inScene({ isScheduleDenied: false }, async (scene) => {
    const child = await launchCall(scene, {
      callId: "call-stop-witness-2",
      command: "sleep 600",
    });
    const launches = witnessLaunchesOf({ rootPid: process.pid, witnessDir: scene.witness.dir });
    const result = await launches.stopCommand({
      taskId: `${CONVERSATION}/task-${STEP}`,
      command: "sleep 600",
    });
    expect(result.outcome).toBe("stopped");
    await child.exited;
    expect(isRunning(child)).toBe(false);
  });
});

test("two live calls claiming one native alias are refused, both keep running", async () => {
  await inScene({ isScheduleDenied: false }, async (scene) => {
    const first = await launchCall(scene, { callId: "call-stop-witness-3", command: "sleep 600" });
    const second = await launchCall(scene, { callId: "call-stop-witness-4", command: "sleep 600" });
    const launches = witnessLaunchesOf({ rootPid: process.pid, witnessDir: scene.witness.dir });
    const result = await launches.stopCommand({
      taskId: `${CONVERSATION}/task-${STEP}`,
      command: "sleep 600",
    });
    expect(result.outcome).toBe("ambiguous");
    expect(isRunning(first)).toBe(true);
    expect(isRunning(second)).toBe(true);
  });
});
