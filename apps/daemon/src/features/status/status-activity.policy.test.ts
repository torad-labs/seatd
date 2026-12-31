import { describe, expect, test } from "bun:test";
import type {
  StatusActivityObservation,
  StatusPatterns,
  StatusProcessActivityObservation,
} from "./status.types.ts";
import { activityOf } from "./status-activity.policy.ts";

const observation: StatusActivityObservation = {
  openedAt: 1000,
  lastOutputAt: 2000,
  observedAt: 3000,
  frame: "",
  patterns: undefined,
};
const patterns: StatusPatterns = {
  waiting: [/response required/u],
  working: [/processing/u],
  idle: [/ready/u],
  idleAfterMs: 2000,
};
const quietProcesses: StatusProcessActivityObservation = {
  sampledAt: 3000,
  coverage: "scope",
  processCount: 1,
  cpuDeltaTicks: 0,
  hasRunnable: false,
  hasIoWait: false,
  hasUnresolvedWaits: false,
  terminalInputCount: 0,
  isComplete: true,
  uncertainties: [],
};

describe("observable seat activity", () => {
  test("without process evidence, only the output window establishes work and silence never means idle", () => {
    const initial = { ...observation, lastOutputAt: undefined, observedAt: 1000 };
    expect(activityOf(false, initial)).toMatchObject({ state: "unknown", lastOutputAt: undefined });
    expect(activityOf(false, { ...initial, observedAt: 3000 })).toMatchObject({
      state: "unknown",
      lastOutputAt: undefined,
      silenceMs: 2000,
    });
    expect(activityOf(false, observation)).toMatchObject({
      state: "working",
      source: "output",
      lastOutputAt: 2000,
      silenceMs: 1000,
    });
    const quiet = { ...observation, observedAt: 4000 };
    expect(activityOf(false, quiet)).toMatchObject({ state: "unknown", source: "process" });
    const slow = { ...quiet, patterns: { ...patterns, idleAfterMs: 10_000 } };
    expect(activityOf(false, { ...slow, observedAt: 11_999 })).toMatchObject({
      state: "working",
      source: "output",
    });
    expect(activityOf(false, { ...slow, observedAt: 12_000 })).toMatchObject({
      state: "unknown",
      source: "process",
    });
  });

  test("a prompt requires a kernel input read before a profile can establish idle", () => {
    const profiled = { ...observation, lastOutputAt: undefined, processes: quietProcesses, patterns };
    expect(activityOf(false, { ...profiled, frame: "response required" })).toMatchObject({
      state: "unknown",
      source: "process",
    });
    expect(activityOf(false, { ...profiled, frame: "processing", observedAt: 10_000 })).toMatchObject({
      state: "working",
      source: "profile",
    });
    expect(activityOf(false, { ...profiled, frame: "ready" })).toMatchObject({
      state: "unknown",
      source: "process",
    });
    expect(
      activityOf(false, {
        ...profiled,
        frame: "ready",
        processes: { ...quietProcesses, terminalInputCount: 1 },
      }),
    ).toMatchObject({
      state: "idle",
      source: "profile",
    });
  });
});

describe("semantic lifecycle evidence", () => {
  test("only completed turns within the process lifetime count, even across a later controller replay", () => {
    const evidence = {
      ...observation,
      startedAt: 1000,
      openedAt: 2500,
      processes: { ...quietProcesses, cpuDeltaTicks: 4 },
    };
    const beforeReplay = 2000;
    const completedAt = (at: number): ReturnType<typeof activityOf> =>
      activityOf(false, { ...evidence, turn: { state: "idle", at } });
    expect(completedAt(evidence.startedAt - 1)).toMatchObject({ state: "working", source: "process" });
    expect(completedAt(evidence.startedAt)).toMatchObject({ state: "idle", source: "profile" });
    expect(completedAt(beforeReplay)).toMatchObject({ state: "idle", source: "profile" });
    expect(completedAt(evidence.observedAt)).toMatchObject({ state: "idle", source: "profile" });
    expect(completedAt(evidence.observedAt + 1)).toMatchObject({ state: "working", source: "process" });
  });
});

describe("live process state", () => {
  test("a current program record reports idle despite CPU and refines dialogs to waiting", () => {
    const active = { ...observation, patterns, processes: { ...quietProcesses, cpuDeltaTicks: 4 } };
    expect(activityOf(false, { ...active, program: { state: "idle", at: 2000 } })).toMatchObject({
      state: "idle",
      source: "profile",
    });
    expect(
      activityOf(false, { ...active, frame: "response required", program: { state: "working", at: 2000 } }),
    ).toMatchObject({ state: "waiting", source: "profile" });
    const dead = activityOf(true, {
      ...active,
      frame: "response required",
      program: { state: "idle", at: 2000 },
    });
    expect(dead).toMatchObject({
      state: "dead",
      source: "process",
      observedAt: 3000,
      lastOutputAt: 2000,
    });
    expect(dead.silenceMs).toBeUndefined();
  });

  test("a question's words are only text while the working line or the empty prompt shows, or above the bottom rows", () => {
    const active = { ...observation, patterns, processes: { ...quietProcesses, cpuDeltaTicks: 4 } };
    const working = { state: "working", at: 2000 } as const;
    for (const frame of [
      "response required\nprocessing",
      "processing\nresponse required",
      "response required\nready",
    ]) {
      expect(activityOf(false, { ...active, frame, program: working }).state).toBe("working");
    }
    const above = ["response required", ...Array.from({ length: 8 }, () => "output")].join("\n");
    expect(activityOf(false, { ...active, frame: above, program: working }).state).toBe("working");
    expect(
      activityOf(false, { ...active, frame: `${above}\nresponse required\n\n`, program: working }).state,
    ).toBe("waiting");
  });
});

describe("incomplete transcript lifecycle endings", () => {
  test("a stale working record never overrides a confirmed quiet terminal read or dialog", () => {
    const quiet = {
      ...observation,
      lastOutputAt: undefined,
      patterns,
      turn: { state: "working", at: 2000 } as const,
      processes: { ...quietProcesses, terminalInputCount: 1 },
    };
    expect(activityOf(false, { ...quiet, frame: "ready" })).toMatchObject({
      state: "idle",
      source: "profile",
    });
    expect(activityOf(false, { ...quiet, frame: "response required" })).toMatchObject({
      state: "waiting",
      source: "process",
    });
  });
});

describe("process evidence takes priority over screen hints", () => {
  test("quiet CPU, runnable tasks and I/O work override a retained idle or waiting prompt", () => {
    for (const work of [{ cpuDeltaTicks: 1 }, { hasRunnable: true }, { hasIoWait: true }]) {
      expect(
        activityOf(false, {
          ...observation,
          observedAt: 10_000,
          patterns,
          frame: "ready\nresponse required",
          processes: { ...quietProcesses, ...work },
        }),
      ).toMatchObject({ state: "working", source: "process" });
    }
  });

  test("sleeping leaves intent unknown; complete scoped input quiescence establishes idle", () => {
    const quiet = { ...observation, lastOutputAt: undefined, processes: quietProcesses };
    expect(activityOf(false, quiet)).toMatchObject({ state: "unknown" });
    expect(
      activityOf(false, { ...quiet, processes: { ...quietProcesses, terminalInputCount: 1 } }),
    ).toMatchObject({ state: "idle", source: "process", evidence: { terminalInputCount: 1 } });
  });

  test("incomplete or first samples keep uncertainty even when a stale prompt says idle", () => {
    for (const change of [
      { isComplete: false, terminalInputCount: 1 },
      { cpuDeltaTicks: undefined, terminalInputCount: 1 },
      { coverage: "tree" as const },
      { hasUnresolvedWaits: true, terminalInputCount: 1 },
    ]) {
      expect(
        activityOf(false, {
          ...observation,
          observedAt: 10_000,
          patterns,
          frame: "ready",
          processes: { ...quietProcesses, ...change },
        }),
      ).toMatchObject({ state: "unknown", source: "process" });
    }
  });
});
