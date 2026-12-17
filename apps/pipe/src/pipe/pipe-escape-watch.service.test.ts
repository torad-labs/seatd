import { describe, expect, test } from "bun:test";
import {
  ARGS,
  CHILD_FAILURE_EXIT,
  type Edge,
  edgeOf,
  envOf,
  HANDOFF_DIR,
  SIGKILL_EXIT,
  SIGTERM_EXIT,
  UNCLAIMED_EXIT,
} from "./_pipe-escape-edge.ts";
import { CHILD_PID } from "./_pipe-escape-recording.ts";
import { ESCAPE_MARKER } from "./pipe-escape.policy.ts";
import { createPipeEscape } from "./pipe-escape.service.ts";
import { handoffFileOf } from "./pipe-escape-handoff.policy.ts";
import { KILL_GIVE_UP_TICKS, TERM_ESCALATE_TICKS } from "./pipe-escape-watch.service.ts";

const PROGRAM_EXIT_255 = 255;
const SIGINT_EXIT = 130;
const TERM_TO_CHILD: { pid: number; signal: string } = { pid: CHILD_PID, signal: "SIGTERM" };

async function nextTurn(): Promise<"waiting"> {
  await Bun.sleep(0);
  return "waiting";
}

interface LateRun {
  readonly exit: number | undefined;
  readonly restored: number;
  readonly readyWrites: number;
  readonly markerClears: number;
  readonly spawned: number;
}
const REFUSED_LATE_RUN: LateRun = {
  exit: UNCLAIMED_EXIT,
  restored: 0,
  readyWrites: 0,
  markerClears: 0,
  spawned: 1,
};

/** The service's process starting after the launcher answered, against the same folder. */
async function lateRunOf(parent: Edge): Promise<LateRun> {
  const late = edgeOf({
    recording: parent,
    pid: CHILD_PID,
    env: envOf([[ESCAPE_MARKER, HANDOFF_DIR]]),
  });
  const exit = await createPipeEscape(late.deps).run(ARGS);
  return {
    exit,
    restored: late.restored.length,
    readyWrites: late.readyWrites.length,
    markerClears: late.markerClears.length,
    spawned: late.spawned.length,
  };
}

async function wakeTicks(edge: Edge, count: number): Promise<void> {
  for (let tick = 0; tick < count; tick += 1) {
    edge.gate.wakeTicks();
    await Promise.resolve();
  }
}

function startChild(edge: Edge): void {
  edge.childStarts();
  edge.childPublishesReady();
  edge.childClaims();
}

describe("a stop before the launcher knows the run's pid", () => {
  test("ends by TERM even while the detached runner never returns; no late child can run", async () => {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.send("SIGTERM");
    expect(await Promise.race([running, nextTurn()])).toBe(SIGTERM_EXIT);
    expect(edge.files.size).toBe(0);
    expect(edge.killed).toEqual([]);
    expect(edge.lines).toEqual([]);
    expect(await lateRunOf(edge)).toEqual(REFUSED_LATE_RUN);
  });

  test("INT wins over a later TERM if the launcher can still claim", async () => {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.send("SIGINT");
    edge.send("SIGTERM");
    expect(await Promise.race([running, nextTurn()])).toBe(SIGINT_EXIT);
    expect(edge.killed).toEqual([]);
    expect(edge.files.size).toBe(0);
  });

  test("a published pid cannot take the launch away from a stop that claims first", async () => {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.childStarts();
    edge.childPublishesReady();
    edge.send("SIGTERM");
    expect(edge.childClaims()).toBe(false);
    expect(await Promise.race([running, nextTurn()])).toBe(SIGTERM_EXIT);
    expect(edge.killed).toEqual([]);
  });

  test("INT then TERM both reach the claimant before the launcher has seen readiness", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: SIGTERM_EXIT });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.send("SIGINT");
    edge.send("SIGTERM");
    await nextTurn();
    expect(edge.killed).toEqual([{ pid: CHILD_PID, signal: "SIGINT" }, TERM_TO_CHILD]);
    edge.childEnds();
    edge.gate.releaseSpawn();
    expect(await running).toBe(SIGTERM_EXIT);
  });
});

describe("an unowned hand-off", () => {
  test("TERM still ends the launch when the hand-off file has disappeared without a claimant", async () => {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.files.delete(handoffFileOf(HANDOFF_DIR));
    edge.send("SIGTERM");
    expect(await Promise.race([running, nextTurn()])).toBe(SIGTERM_EXIT);
    expect(edge.killed).toEqual([]);
  });
});

describe("the runner ends without a claimed launch", () => {
  test("a killed runner leaves one run in place, and a late child launches nothing", async () => {
    const edge = edgeOf({
      isSpawnHeld: true,
      exitCode: SIGKILL_EXIT,
      spawnSignal: "SIGKILL",
    });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.gate.releaseSpawn();
    expect(await running).toBeUndefined();
    expect(edge.lines).toHaveLength(1);
    expect(await lateRunOf(edge)).toEqual(REFUSED_LATE_RUN);
  });

  test("the guard handles stops when the watch lets a run start in place", async () => {
    const edge = edgeOf({ isReadyAtSpawn: false, exitCode: CHILD_FAILURE_EXIT });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBeUndefined();
    expect(edge.signalEvents).toEqual(["guard", "release"]);
    edge.send("SIGTERM");
    expect(edge.killed).toEqual([]);
  });

  test("a ready file alone does not prevent a run in place", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: CHILD_FAILURE_EXIT });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.childStarts();
    edge.childPublishesReady();
    edge.childEnds();
    edge.gate.releaseSpawn();
    expect(await running).toBeUndefined();
    expect(edge.killed).toEqual([]);
    expect(edge.files.size).toBe(0);
    expect(await lateRunOf(edge)).toEqual(REFUSED_LATE_RUN);
  });

  test("a missing hand-off and no ready pid fails instead of hanging or falling back", async () => {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    edge.files.delete(handoffFileOf(HANDOFF_DIR));
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe(UNCLAIMED_EXIT);
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
  });

  test("an unlink error with no claimant fails instead of hanging or falling back", async () => {
    const edge = edgeOf({ hasClaimError: true, isReadyAtSpawn: false });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    expect(await Promise.race([running, nextTurn()])).toBe(UNCLAIMED_EXIT);
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
  });
});

describe("the runner ends after the run inside won the claim", () => {
  test("a killed runner has its run terminated and waited for, and answers with the runner's signal", async () => {
    const edge = edgeOf({
      isSpawnHeld: true,
      exitCode: SIGKILL_EXIT,
      spawnSignal: "SIGKILL",
    });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    expect(edge.killed).toEqual([TERM_TO_CHILD]);
    edge.childEnds();
    expect(await running).toBe(SIGKILL_EXIT);
    expect(edge.removedDirs).toEqual([HANDOFF_DIR]);
  });

  test("the launcher waits without sending a second TERM if a stop already went to the run", async () => {
    const edge = edgeOf({
      isSpawnHeld: true,
      exitCode: SIGKILL_EXIT,
      spawnSignal: "SIGKILL",
    });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    await nextTurn();
    edge.send("SIGTERM");
    expect(edge.killed).toEqual([TERM_TO_CHILD]);
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    expect(edge.killed).toEqual([TERM_TO_CHILD]);
    edge.childEnds();
    expect(await running).toBe(SIGKILL_EXIT);
  });

  test("an ordinary runner error still terminates a claimed run that is alive", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: CHILD_FAILURE_EXIT });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    expect(edge.killed).toEqual([TERM_TO_CHILD]);
    edge.childEnds();
    expect(await running).toBe(CHILD_FAILURE_EXIT);
  });
});

describe("a claimed run's normal exit", () => {
  test("a program exit of 255 remains 255, including after a stop", async () => {
    const edge = edgeOf({ exitCode: PROGRAM_EXIT_255 });
    expect(await createPipeEscape(edge.deps).run(ARGS)).toBe(PROGRAM_EXIT_255);
    const stopped = edgeOf({ isSpawnHeld: true, exitCode: PROGRAM_EXIT_255 });
    const running = createPipeEscape(stopped.deps).run(ARGS);
    await stopped.gate.whenSpawned;
    startChild(stopped);
    await nextTurn();
    stopped.send("SIGTERM");
    expect(stopped.killed).toEqual([TERM_TO_CHILD]);
    stopped.childEnds();
    stopped.gate.releaseSpawn();
    expect(await running).toBe(PROGRAM_EXIT_255);
  });

  test("escalates SIGTERM to SIGKILL and settles when an escaped child ignores SIGTERM", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.gate.releaseSpawn();
    await nextTurn();
    expect(edge.killed).toEqual([TERM_TO_CHILD]);

    await wakeTicks(edge, TERM_ESCALATE_TICKS);
    expect(edge.killed).toEqual([TERM_TO_CHILD, { pid: CHILD_PID, signal: "SIGKILL" }]);
    edge.childEnds();
    expect(await running).toBe(SIGKILL_EXIT);
  });

  test("gives up cleanly after SIGKILL grace ticks if a wedged process still appears alive", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: CHILD_FAILURE_EXIT });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.gate.releaseSpawn();
    await nextTurn();

    await wakeTicks(edge, TERM_ESCALATE_TICKS + KILL_GIVE_UP_TICKS);
    expect(await running).toBe(CHILD_FAILURE_EXIT);
    expect(edge.lines.some((line) => line.includes("SIGKILL"))).toBe(true);
  });
});

describe("a claimed run the host cannot answer for", () => {
  test("is sent no signal, is waited for to the same bound, and the launch then ends", async () => {
    const edge = edgeOf({ isSpawnHeld: true, exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    edge.obscuredPids.add(CHILD_PID);
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()])).toBe("waiting");
    await wakeTicks(edge, TERM_ESCALATE_TICKS + KILL_GIVE_UP_TICKS);
    expect(await running).toBe(SIGKILL_EXIT);
    expect(edge.killed).toEqual([]);
  });
});
