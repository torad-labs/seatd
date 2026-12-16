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
  test("recent output is working and silence becomes unknown instead of idle", () => {
    expect(activityOf(false, observation)).toMatchObject({
      state: "working",
      source: "output",
      lastOutputAt: 2000,
    });
    expect(activityOf(false, { ...observation, observedAt: 4000 })).toMatchObject({
      state: "unknown",
      source: "process",
    });
  });

  test("no output and no process observation provides no evidence of work or idleness", () => {
    const initial = { ...observation, lastOutputAt: undefined, observedAt: 1000 };
    expect(activityOf(false, initial)).toMatchObject({ state: "unknown", lastOutputAt: undefined });
    expect(activityOf(false, { ...initial, observedAt: 3000 })).toMatchObject({
      state: "unknown",
      lastOutputAt: undefined,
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

  test("process exit takes priority over a retained prompt or recent terminal output", () => {
    expect(activityOf(true, { ...observation, patterns, frame: "response required" })).toMatchObject({
      state: "dead",
      source: "process",
      observedAt: 3000,
      lastOutputAt: 2000,
    });
  });
});

describe("semantic lifecycle evidence", () => {
  test("controller replay does not make the current process's completed turn stale", () => {
    expect(
      activityOf(false, {
        ...observation,
        openedAt: 2500,
        startedAt: 1000,
        turn: { state: "idle", at: 2000 },
        processes: { ...quietProcesses, cpuDeltaTicks: 4 },
      }),
    ).toMatchObject({ state: "idle", source: "profile" });
  });

  test("old-process and future turn records never establish idleness", () => {
    for (const at of [(observation.openedAt ?? 0) - 1, observation.observedAt + 1]) {
      expect(
        activityOf(false, {
          ...observation,
          startedAt: 1000,
          turn: { state: "idle", at },
          processes: { ...quietProcesses, cpuDeltaTicks: 4 },
        }),
      ).toMatchObject({ state: "working", source: "process" });
    }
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
    expect(activityOf(true, { ...active, program: { state: "idle", at: 2000 } })).toMatchObject({
      state: "dead",
      source: "process",
    });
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
    for (const frame of ["ready", "response required"]) {
      const status = activityOf(false, {
        ...observation,
        lastOutputAt: undefined,
        patterns,
        frame,
        turn: { state: "working", at: 2000 },
        processes: { ...quietProcesses, terminalInputCount: 1 },
      });
      let expected: "idle" | "waiting" = "idle";
      if (frame === "response required") {
        expected = "waiting";
      }
      expect(status.state).toBe(expected);
    }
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
      { isComplete: false },
      { cpuDeltaTicks: undefined },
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

  test("the profile can tune the quiet window for a slow producer", () => {
    expect(
      activityOf(false, {
        ...observation,
        patterns: { ...patterns, idleAfterMs: 10_000 },
        observedAt: 11_000,
      }),
    ).toMatchObject({ state: "working", source: "output" });
  });
});
