import { cap, scope } from "@seatd/program/capabilities";
import { type CheckObjective, on, type ProgramPlan, program, reduce, spec } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { StreamPollBatch } from "./stream-observer.adapter.ts";

const TIMEOUT_MS = 10_000;
const PLAN_LIMIT = 6;
const PID_POLL_MS = 15;
const MAX_PID_POLLS = 100;

const tool = cap.program("tool", {
  cmd: ["client"],
  io: "jsonl",
  actions: { finish: { input: {}, outcomes: { "tool.done": {} } } },
});
const effects = { "tool.finish": { input: {}, outcomes: { "tool.done": {} } } };

function buildTimerUnitPlan(timer: ReturnType<typeof cap.stream>): ProgramPlan {
  const scopes = [
    scope.keyed("ticks", { keyField: "tick", policy: "replace-by-key", events: ["poll.tick"] }),
  ];
  const objective: CheckObjective = {
    action: "tool.finish",
    timeoutMs: TIMEOUT_MS,
    caps: [tool.declaration, timer],
    scopes,
    contract: spec({
      scope: "timer-unit",
      limit: PLAN_LIMIT,
      proof: "tool.done",
      effects,
      emits: { "poll.tick": { tick: "number", at: "number" } },
      awakeables: { "idle.wait": {} },
    }),
  };
  return compileProgram(
    program({
      name: "timer-unit",
      caps: [tool, timer],
      scopes,
      initial: { lastTick: 0 },
      reducers: [reduce({ id: "r-tick", when: "poll.tick" }, { lastTick: "tick" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ awakeable, request }) =>
          awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: request("tool.finish", {}) }),
        ),
        on({ id: "on-idle", when: "idle.wait" }, ({ request }) => request("tool.finish", {})),
        on({ id: "on-done", when: "tool.done" }, ({ stop }) => stop("success")),
        on({ id: "on-tick", when: "poll.tick" }, ({ stop }) => stop("exhausted")),
      ],
    }),
    objective,
  );
}

function isPidAlive(pid: number): boolean {
  return Bun.spawnSync(["kill", "-0", String(pid)], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

async function waitForPidFile(pidPath: string): Promise<number> {
  for (let attempt = 0; attempt < MAX_PID_POLLS; attempt += 1) {
    const file = Bun.file(pidPath);
    if (await file.exists()) {
      const parsed = Number.parseInt((await file.text()).trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    await Bun.sleep(PID_POLL_MS);
  }
  throw new Error(`Timed out waiting for pid file ${pidPath}`);
}

/** The group is killed at once, but its orphans are reaped by init a moment later. */
async function waitForExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < MAX_PID_POLLS && isPidAlive(pid); attempt += 1) {
    await Bun.sleep(PID_POLL_MS);
  }
}

function mismatchedTimerObservations(): readonly StreamPollBatch["observations"][number][] {
  const undeclared = {
    kind: "event" as const,
    capId: "heartbeat",
    source: "timer",
    cursor: 2,
    eventKind: "idle.wait",
    payload: {},
  };
  return [undeclared, { ...undeclared, source: "channels", eventKind: "poll.tick", payload: { tick: 2 } }];
}

export { buildTimerUnitPlan, isPidAlive, mismatchedTimerObservations, waitForExit, waitForPidFile };
