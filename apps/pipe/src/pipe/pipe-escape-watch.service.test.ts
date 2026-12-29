import { expect, test } from "bun:test";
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

test("a stop before any claim ends immediately on its first signal, even with a ready pid or missing ticket", async () => {
  for (const [label, signals, exit] of [
    ["detached runner", ["SIGTERM"], SIGTERM_EXIT],
    ["repeated stop", ["SIGINT", "SIGTERM"], SIGINT_EXIT],
    ["published", ["SIGTERM"], SIGTERM_EXIT],
    ["missing", ["SIGTERM"], SIGTERM_EXIT],
  ] as const) {
    const edge = edgeOf({ isSpawnHeld: true });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    if (label === "published") {
      edge.childStarts();
      edge.childPublishesReady();
    }
    if (label === "missing") {
      edge.files.delete(handoffFileOf(HANDOFF_DIR));
    }
    for (const signal of signals) {
      edge.send(signal);
    }
    expect(edge.childClaims(), label).toBe(false);
    expect(await Promise.race([running, nextTurn()]), label).toBe(exit);
    expect(edge.files.size, label).toBe(0);
    expect(edge.killed, label).toEqual([]);
    expect(edge.lines, label).toEqual([]);
    expect(await lateRunOf(edge), label).toEqual(REFUSED_LATE_RUN);
  }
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

test("a failed runner allows exactly one fallback only while the launcher can claim the ticket", async () => {
  const unsettled = "could not settle the launch's hand-off";
  // A program about to run in place first gets its own signals back.
  const handedBack = ["guard", "release"];
  for (const [label, options, exit, line, events] of [
    [
      "killed",
      { isSpawnHeld: true, exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" },
      undefined,
      `(exit ${SIGKILL_EXIT}); the program runs in place`,
      handedBack,
    ],
    [
      "ready only",
      { isSpawnHeld: true, exitCode: CHILD_FAILURE_EXIT },
      undefined,
      `(exit ${CHILD_FAILURE_EXIT}); the program runs in place`,
      handedBack,
    ],
    ["missing ticket", { isSpawnHeld: true }, UNCLAIMED_EXIT, unsettled, []],
    ["unlink failed", { hasClaimError: true, isReadyAtSpawn: false }, UNCLAIMED_EXIT, unsettled, []],
  ] as const) {
    const edge = edgeOf(options);
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    if (label === "ready only") {
      edge.childStarts();
      edge.childPublishesReady();
      edge.childEnds();
    }
    if (label === "missing ticket") {
      edge.files.delete(handoffFileOf(HANDOFF_DIR));
    }
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()]), label).toBe(exit);
    expect(edge.lines, label).toEqual([expect.stringContaining(line)]);
    expect(edge.signalEvents, label).toEqual([...events]);
    expect(edge.spawned, label).toHaveLength(1);
    edge.send("SIGTERM");
    expect(edge.killed, label).toEqual([]);
    expect(edge.files.size, label).toBe(0);
    expect(edge.removedDirs, label).toEqual([HANDOFF_DIR]);
    expect(await lateRunOf(edge), label).toEqual(REFUSED_LATE_RUN);
  }
});

test("a failed runner waits for its live claimant after exactly one TERM, regardless of who sent it", async () => {
  for (const [label, options, prior] of [
    ["runner killed", { exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" }, []],
    ["already stopped", { exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" }, [TERM_TO_CHILD]],
    ["runner error", { exitCode: CHILD_FAILURE_EXIT }, []],
  ] as const) {
    const edge = edgeOf({ isSpawnHeld: true, ...options });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    if (prior.length > 0) {
      await nextTurn();
      edge.send("SIGTERM");
    }
    expect(edge.killed, label).toEqual([...prior]);
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()]), label).toBe("waiting");
    expect(edge.killed, label).toEqual([TERM_TO_CHILD]);
    edge.childEnds();
    expect(await running, label).toBe(options.exitCode);
    expect(edge.removedDirs, label).toEqual([HANDOFF_DIR]);
    expect(edge.killed, label).toEqual([TERM_TO_CHILD]);
  }
});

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

const WEDGED = `seatd-pipe: escaped process ${CHILD_PID} did not exit after SIGKILL; continuing`;
const OBSCURED = `seatd-pipe: escaped process ${CHILD_PID} may still run: the host cannot tell, so SIGKILL was not sent; continuing`;

test("only a visible claimant is signalled at the grace boundaries, and neither kind can hang the launch", async () => {
  const killed = [TERM_TO_CHILD, { pid: CHILD_PID, signal: "SIGKILL" }];
  const signalled = { exitCode: SIGKILL_EXIT, spawnSignal: "SIGKILL" };
  for (const [state, options, initial, final, said] of [
    ["obeys KILL", signalled, [TERM_TO_CHILD], killed, []],
    ["wedged", { exitCode: CHILD_FAILURE_EXIT }, [TERM_TO_CHILD], killed, [WEDGED]],
    ["obscured", signalled, [], [], [OBSCURED]],
  ] as const) {
    const edge = edgeOf({ isSpawnHeld: true, ...options });
    const running = createPipeEscape(edge.deps).run(ARGS);
    await edge.gate.whenSpawned;
    startChild(edge);
    if (state === "obscured") {
      edge.obscuredPids.add(CHILD_PID);
    }
    edge.gate.releaseSpawn();
    expect(await Promise.race([running, nextTurn()]), state).toBe("waiting");
    await wakeTicks(edge, TERM_ESCALATE_TICKS - 1);
    expect(edge.killed, state).toEqual([...initial]);
    await wakeTicks(edge, 1);
    expect(edge.killed, state).toEqual([...final]);
    if (state === "obeys KILL") {
      edge.childEnds();
    } else {
      await wakeTicks(edge, KILL_GIVE_UP_TICKS - 1);
    }
    const beforeDeadline = await Promise.race([running, nextTurn()]);
    expect(edge.lines, state).toEqual([]);
    await wakeTicks(edge, 1);
    expect(beforeDeadline === "waiting", state).toBe(state !== "obeys KILL");
    expect(await running, state).toBe(options.exitCode);
    expect(edge.killed, state).toEqual([...final]);
    expect(edge.lines, state).toEqual([...said]);
  }
});
