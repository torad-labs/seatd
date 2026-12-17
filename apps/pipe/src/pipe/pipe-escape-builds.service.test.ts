import { describe, expect, test } from "bun:test";
import { ARGS, edgeOf, SIGKILL_EXIT } from "./_pipe-escape-edge.ts";
import { CHILD_PID } from "./_pipe-escape-recording.ts";
import { createPipeEscape } from "./pipe-escape.service.ts";

/*
 * The launcher outside and the run inside may be of two builds, since an install replaces the build under a running
 * launcher. A ready file from a build before the start file beside it, its pid alone, is read by the life the pid
 * names when the launcher reads it, as that build's launcher took the pid then: the run's stops reach it.
 */

const TERM_TO_CHILD: { pid: number; signal: string } = { pid: CHILD_PID, signal: "SIGTERM" };

async function nextTurn(): Promise<"waiting"> {
  await Bun.sleep(0);
  return "waiting";
}

describe("a run inside of a build before the start file", () => {
  test("is named by the life its pid has when its ready file is read, and a killed runner's stop reaches it", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.childStarts();
    edge.childPublishesEarlierReady();
    edge.childClaims();
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    expect(edge.killed).toEqual([TERM_TO_CHILD]);
    edge.childEnds();
    expect(await running).toBe(SIGKILL_EXIT);
  });

  test("whose life the host will not say when its ready file is read is sent nothing, and the launch still ends", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.childStarts();
    edge.obscuredPids.add(CHILD_PID);
    edge.childPublishesEarlierReady();
    edge.childClaims();
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    expect(edge.killed).toEqual([]);
    edge.obscuredPids.delete(CHILD_PID);
    edge.childEnds();
    expect(await running).toBe(SIGKILL_EXIT);
  });
});
