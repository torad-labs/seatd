import { expect, test } from "bun:test";
import { capsFor } from "./capabilities.policy.ts";
import { cap } from "./capabilities.types.ts";
import type { CheckObjective } from "./program.types.ts";

const baseEndpoint = {
  template: {
    id: "worker",
    cwd: "/tmp/work",
    workspace: "shared" as const,
    argv: ["worker"],
    adapter: "test",
  },
  catalog: { adapter: "test", revision: "1" },
  actions: ["check"],
  cleanupMs: 5000,
};

function objectiveWith(caps: NonNullable<CheckObjective["caps"]>, action = "check"): CheckObjective {
  return { action, timeoutMs: 30_000, caps };
}

test("pipe-agent allows typed agent-turn actions and rejects raw launcher controls", () => {
  const agent = cap.endpoint("agent", {
    kind: "pipe-agent",
    mode: "exclusive",
    endpoint: { ...baseEndpoint, actions: ["prompt", "steer", "cancelTurn"] },
  });
  const pinned = capsFor(objectiveWith([agent], "agent.prompt"), new Set(["agent.prompt", "steer"]));
  expect(pinned).toHaveLength(1);

  const domainAgent = cap.agent("specialist", {
    provider: "claude",
    cwd: "/tmp/work",
    actions: {
      diagnose: {
        prompt: "Diagnose failure",
        input: { log: "string" },
        outcomes: { diagnosed: { cause: "string" }, diagnoseFailed: {} },
      },
    },
  });
  const pinnedDomain = capsFor(
    objectiveWith([domainAgent.declaration], "specialist.diagnose"),
    new Set(["specialist.diagnose"]),
  );
  expect(pinnedDomain).toHaveLength(1);

  for (const forbidden of [
    "interrupt",
    "switchModel",
    "set_model",
    "reply_mcp",
    "launcherTakeover",
    "input",
    "unloweredCustomAction",
  ]) {
    const bad = cap.endpoint("agent", {
      kind: "pipe-agent",
      mode: "exclusive",
      endpoint: { ...baseEndpoint, actions: [forbidden] },
    });
    expect(() => capsFor(objectiveWith([bad], forbidden), new Set([forbidden]))).toThrow();
  }
});

test("multi-capability actions resolve qualified capId.action and reject ambiguous unqualified names", () => {
  const first = cap.endpoint("alpha", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: { ...baseEndpoint, actions: ["run", "uniqueAlpha"] },
  });
  const second = cap.endpoint("beta", {
    kind: "terminal",
    mode: "exclusive",
    endpoint: { ...baseEndpoint, actions: ["run", "readScreen"] },
  });
  const pool = cap.service("builds", {
    mode: "shared-service",
    revision: "v1",
    capacity: 2,
    queue: 1,
    actions: ["compile"],
  });
  const stream = cap.stream("events", {
    source: "process-events",
    events: ["started", "exited"],
  });

  const pinned = capsFor(
    objectiveWith([first, second, pool, stream], "alpha.run"),
    new Set(["alpha.run", "beta.run", "uniqueAlpha", "readScreen", "builds.compile"]),
  );
  expect(pinned?.map((entry) => entry.id)).toEqual(["alpha", "beta", "builds", "events"]);

  // Ambiguous unqualified "run" is rejected when both alpha and beta declare it.
  expect(() => capsFor(objectiveWith([first, second], "run"), new Set(["run"]))).toThrow(
    "Reserved or missing capability action",
  );
});

test("isolate confinement profile pins cleanly on endpoint capabilities", () => {
  const builder = cap.endpoint("builder", {
    kind: "pipe-tool",
    mode: "partitioned",
    endpoint: {
      ...baseEndpoint,
      actions: ["build"],
      confinement: {
        provider: "isolate",
        profile: "k3-strict",
        hasBrokerFd: true,
        deniedPaths: ["/tmp/work/confirm"],
        readOnlyPaths: ["/tmp/work"],
      },
    },
  });
  const pinned = capsFor(objectiveWith([builder], "build"), new Set(["build"]));
  expect(pinned?.[0]?.kind === "pipe-tool" && pinned[0].endpoint.confinement).toEqual({
    provider: "isolate",
    profile: "k3-strict",
    hasBrokerFd: true,
    deniedPaths: ["/tmp/work/confirm"],
    readOnlyPaths: ["/tmp/work"],
  });
});
