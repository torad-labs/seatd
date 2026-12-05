import { afterAll, expect, test } from "bun:test";
import { attributedPid } from "./_acp-launch-attribution.ts";
import {
  announcedCommand,
  commandCall,
  inScene,
  recorded,
  type SceneOptions,
  STEP,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * A launch is bound by the tag its call's command line carries, never by what the command says or by which shells are
 * running when a stop comes. Shells of alike commands, in any order, are each their own call's or nobody's.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const PLAIN: SceneOptions = { isScheduleDenied: false };
const COMMAND = "echo ready; exec sleep 63";

test("a shell running the command without its call's tag is never taken for that call, though the call waits", async () => {
  await inScene(PLAIN, async (scene) => {
    const line = await announcedCommand(scene.witness, commandCall("call-a", COMMAND));
    const untagged = scene.launch(COMMAND);
    await waitReady(untagged);
    expect(attributedPid(scene.witness, "call-a")).toBeUndefined();
    // The call's own shell then reads: it is the call's, and the one that went before it is not.
    const own = scene.launch(line);
    await waitReady(own);
    await recorded(scene.witness, "call-a");
    expect(attributedPid(scene.witness, "call-a")).toBe(own.pid);
    expect(own.pid).not.toBe(untagged.pid);
  });
});

test("alike calls are each bound to their own shell, whichever shell starts first and whenever the call is announced", async () => {
  await inScene(PLAIN, async (scene) => {
    const lineA = await announcedCommand(scene.witness, { ...commandCall("call-a", COMMAND), stepIdx: STEP });
    const lineB = await announcedCommand(scene.witness, {
      ...commandCall("call-b", COMMAND),
      stepIdx: STEP + 1,
    });
    expect(lineA).not.toBe(lineB);
    const second = scene.launch(lineB);
    const first = scene.launch(lineA);
    await Promise.all([waitReady(second), waitReady(first)]);
    // A third alike call, announced once both have read, is bound as they were.
    const lineC = await announcedCommand(scene.witness, {
      ...commandCall("call-c", COMMAND),
      stepIdx: STEP + 2,
    });
    const third = scene.launch(lineC);
    await waitReady(third);
    await Promise.all(["call-a", "call-b", "call-c"].map((callId) => recorded(scene.witness, callId)));
    expect(attributedPid(scene.witness, "call-a")).toBe(first.pid);
    expect(attributedPid(scene.witness, "call-b")).toBe(second.pid);
    expect(attributedPid(scene.witness, "call-c")).toBe(third.pid);
  });
});
