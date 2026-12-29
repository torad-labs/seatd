import { expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ParseResult } from "@seatd/protocol/protocol-result";
import { TASK_KEYS } from "@seatd/protocol/task-signals";
import type { ExitedSeatFacts } from "#features/seats/seat.service.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ExtensionVerb, ExtensionWaits } from "#server/verb-extension.port.ts";
import { createTaskSignals } from "./task-signals.service.ts";

const episode = "487d29fc-3979-4022-926b-ba35cc9ca1c4";
const host = { kind: "host" } as const;
const waits: ExtensionWaits = {
  ended: () => new Promise(() => undefined),
  seat: (seat: SeatName) =>
    Promise.resolve({
      kind: "met",
      view: { seat, state: "running", pid: 1, episodeLabel: undefined, exit: undefined },
    }),
  screen: () => Promise.reject(new Error("no screen view")),
};

interface Scene {
  readonly seat: SeatName;
  readonly sink: ReturnType<typeof createTaskSignals>["sink"];
  readonly task: string;
  readonly cursor: string;
  change(args: JsonObject): ParseResult<JsonObject>;
  events(after?: string): Promise<ParseResult<JsonObject>>;
  exit(facts: Pick<ExitedSeatFacts, "exit" | "endReason">): void;
}

async function controls(
  verb: ExtensionVerb,
  seat: SeatName,
  options: JsonObject,
): Promise<Pick<Scene, "task" | "cursor" | "change" | "events">> {
  function change(args: JsonObject): ParseResult<JsonObject> {
    const call = verb.parse({ ...args, seat });
    if (!(call.ok && "run" in call.value)) {
      throw new Error("invalid fixture mutation");
    }
    return call.value.run(host);
  }
  const enabling = verb.parse({
    seat,
    action: "enable",
    [TASK_KEYS.episode]: episode,
    role: "worker",
    ...options,
  });
  if (!(enabling.ok && "wait" in enabling.value)) {
    throw new Error("invalid fixture enable");
  }
  const opening = await enabling.value.wait(host, waits);
  if (
    !opening.ok ||
    typeof opening.value.task_id !== "string" ||
    typeof opening.value.event_id !== "string"
  ) {
    throw new Error("missing opening event");
  }
  const { task_id: task, event_id: cursor } = opening.value;
  return {
    task,
    cursor,
    change,
    events(after?: string): Promise<ParseResult<JsonObject>> {
      const call = verb.parse({
        seat,
        action: "events",
        [TASK_KEYS.task]: task,
        ...(after !== undefined && { after }),
      });
      if (!(call.ok && "wait" in call.value)) {
        throw new Error("invalid fixture read");
      }
      return call.value.wait(host, waits);
    },
  };
}

async function scene(options: JsonObject = {}): Promise<Scene> {
  const name = parseSeatName("private-worker");
  if (!name.ok) {
    throw new Error("invalid fixture seat");
  }
  const seat = name.value;
  const start = 100;
  const clock = createManualClock(start);
  let serial = 0;
  const digits = 12;
  const ids = {
    uuid(): string {
      serial += 1;
      return `00000000-0000-4000-8000-${String(serial).padStart(digits, "0")}`;
    },
  };
  const { extension, sink } = createTaskSignals(clock, ids, { stallThresholdMs: 10 });
  let facts: ExitedSeatFacts | undefined;
  let notify: (() => void) | undefined;
  const verb = extension({
    seats: {
      seatOf: (key: SeatName): SeatName => key,
      liveRun: () => parseSeatId("seat_1"),
      isAlive: () => facts === undefined,
      exitedFacts: () => facts,
    },
    seatChanges: {
      watch: (_key: SeatName, updated: () => void): (() => void) => {
        notify = updated;
        return () => {
          notify = undefined;
        };
      },
    },
  }).verbs.get("taskSignals");
  if (verb === undefined) {
    throw new Error("missing task signals verb");
  }
  return {
    ...(await controls(verb, seat, options)),
    seat,
    sink,
    exit(ending: Pick<ExitedSeatFacts, "exit" | "endReason">): void {
      facts = { ...ending, seat, isSeatId: true, endedAt: clock.now() };
      notify?.();
      clock.runDeferred();
    },
  };
}

test("default v1 omits waits, stalls, budget crossings and abnormal exit details", async () => {
  const { sink, seat, events, cursor, exit } = await scene();
  sink.onActivityReading(seat, { state: "waiting", at: 101 });
  sink.onActivityReading(seat, { state: "idle", at: 102 });
  sink.onActivityReading(seat, { state: "idle", at: 112 });
  sink.onPromptCounts(seat, { approvals: 1, questions: 1 });
  sink.onFleetOutcome(seat, { kind: "budget_exceeded", tokens: 5, budgetTokens: 5, budgetKey: "task:1:5" });
  expect(await events()).toMatchObject({ value: { events: [{ kind: "seat_live" }] } });
  const waiting = events(cursor);
  exit({ endReason: "signaled", exit: { code: undefined, signal: "SIGTERM" } });
  expect(await waiting).toMatchObject({ value: { events: [{ kind: "seat_exited" }] } });
});

test("activity and each kind of pipe prompt re-arm independently and ignore stale readings", async () => {
  const { sink, seat, events } = await scene({ extended: true });
  sink.onActivityReading(seat, { state: "waiting", at: 99 });
  sink.onActivityReading(seat, { state: "waiting", at: 101 });
  sink.onActivityReading(seat, { state: "working", at: 100 });
  sink.onActivityReading(seat, { state: "unknown", at: 102 });
  sink.onActivityReading(seat, { state: "waiting", at: 102 });
  sink.onActivityReading(seat, { state: "idle", at: 103 });
  sink.onActivityReading(seat, { state: "waiting", at: 104 });
  for (const [approvals, questions] of [
    [1, 1],
    [2, 1],
    [0, 1],
    [1, 0],
    [1, 1],
  ] as const) {
    sink.onPromptCounts(seat, { approvals, questions });
  }
  const kinds = ["waiting", "waiting", "approval", "question", "approval", "question"];
  expect(await events()).toMatchObject({
    value: {
      events: [
        { kind: "seat_live" },
        ...kinds.map((kind) => ({ kind: "permission_wait", [TASK_KEYS.waitKind]: kind })),
      ],
    },
  });
});

test("quiet time starts at the first idle sample, crosses once, and resets only on work", async () => {
  const { sink, seat, events } = await scene({ extended: true });
  const beforeWork = [{ at: 80 }, { at: 100 }, { at: 109 }, { at: 110 }, { at: 112 }];
  for (const { at } of beforeWork) {
    sink.onActivityReading(seat, { state: "idle", at });
  }
  sink.onActivityReading(seat, { state: "working", at: 115 });
  const afterWork = [{ at: 114 }, { at: 117 }, { at: 129 }];
  for (const { at } of afterWork) {
    sink.onActivityReading(seat, { state: "idle", at });
  }
  expect(await events()).toMatchObject({
    value: {
      events: [
        { kind: "seat_live" },
        { kind: "stall_detected", [TASK_KEYS.idleMs]: 10 },
        { kind: "stall_detected", [TASK_KEYS.idleMs]: 12 },
      ],
    },
  });
});

test("a budget crossing and repeated refusals share a cap, not its successor", async () => {
  const { sink, seat, events } = await scene({ extended: true });
  const first = 5;
  const raised = 8;
  const caps = [first, first, raised, first, raised];
  for (const budgetTokens of caps) {
    sink.onFleetOutcome(seat, {
      kind: "budget_exceeded",
      tokens: budgetTokens + 1,
      budgetTokens,
      budgetKey: `private-task:1:${budgetTokens}`,
    });
  }
  const window = await events();
  expect(window).toMatchObject({
    value: {
      events: [
        { kind: "seat_live" },
        { kind: "budget_exceeded", tokens: 6, [TASK_KEYS.budgetTokens]: 5 },
        { kind: "budget_exceeded", tokens: 9, [TASK_KEYS.budgetTokens]: 8 },
      ],
    },
  });
  expect(JSON.stringify(window)).not.toContain("private");
});

test("manual and fleet completion share one latch per attempt, and disable forgets the task", async () => {
  const { sink, seat, events, task, change } = await scene({ extended: true });
  const report = { action: "report", [TASK_KEYS.task]: task, kind: "completion" };
  sink.onFleetOutcome(seat, { kind: "intervention" });
  sink.onFleetOutcome(seat, { kind: "completion" });
  sink.onFleetOutcome(seat, { kind: "completion" });
  expect(change(report).ok).toBe(false);
  sink.onFleetOutcome(seat, { kind: "verifier", result: "fail" });
  sink.onFleetOutcome(seat, { kind: "retry", attempt: 2 });
  expect(change(report).ok).toBe(true);
  expect(change(report).ok).toBe(false);
  sink.onFleetOutcome(seat, { kind: "completion" });
  expect(await events()).toMatchObject({
    value: {
      events: [
        { kind: "seat_live" },
        { kind: "intervention", provenance: "reported" },
        { kind: "completion" },
        { kind: "verifier", result: "fail" },
        { kind: "retry", provenance: "observed", attempt: 2 },
        { kind: "completion" },
      ],
    },
  });
  expect(change({ action: "disable" }).ok).toBe(true);
  sink.onFleetOutcome(seat, { kind: "completion" });
  expect((await events()).ok).toBe(false);
});

test("each waiting reader gets the entire terminal batch before the window disappears", async () => {
  const failed = 42;
  const endings = [
    ["natural", 0, undefined, undefined],
    ["killed", undefined, "SIGKILL", undefined],
    ["daemonShutdown", undefined, "SIGTERM", undefined],
    ["spawnFailed", failed, undefined, { termination: "nonzero", [TASK_KEYS.exitCode]: 42 }],
    ["signaled", undefined, "SIGTERM", { termination: "signaled", [TASK_KEYS.exitSignal]: "SIGTERM" }],
    ["signaled", undefined, "private text", { termination: "signaled" }],
    ["faultTruncated", undefined, undefined, { termination: "fault" }],
  ] as const;
  for (const [endReason, code, signal, status] of endings) {
    const { events, cursor, exit } = await scene({ extended: true });
    const first = events(cursor);
    const second = events(cursor);
    exit({ endReason, exit: { code, signal } });
    const expected: JsonObject[] = [];
    if (status !== undefined) {
      expected.push({ kind: "exit_status", provenance: "observed", ...status });
    }
    expected.push({ kind: "seat_exited", provenance: "observed" });
    const [batch, other] = await Promise.all([first, second]);
    expect(batch).toMatchObject({ ok: true, value: { events: expected } });
    expect(other).toEqual(batch);
    expect(JSON.stringify(batch)).not.toContain("private");
    expect((await events()).ok).toBe(false);
  }
});
