import { cap, type EndpointCapability, type ServiceCapability, scope } from "@seatd/workflow/capabilities";
import { cluster } from "@seatd/workflow/cluster";
import { on, program, reduce } from "@seatd/workflow/program";
import type { CheckObjective, ClusterSpec, Source } from "@seatd/workflow/reactions";
import { PEER } from "./_cluster-capabilities.ts";

const CLEANUP_MS = 5000;
const CLUSTER_BUDGET_ACTIONS = 16;
const CLUSTER_LIMIT_MS = 45_000;
const STEP_LIMIT = 6;

interface Gate1Fixture {
  readonly terminal: EndpointCapability;
  readonly builds: ServiceCapability;
  readonly composedSpec: ClusterSpec;
  readonly stepSource: Source;
  readonly stepObjective: CheckObjective;
  readonly keyedSource: Source;
  readonly keyedObjective: CheckObjective;
}

function buildCapabilities(
  cwd: string,
  checkerLedger: string,
  agentLedger: string,
): {
  readonly terminal: EndpointCapability;
  readonly agent: EndpointCapability;
  readonly checker: EndpointCapability;
  readonly builds: ServiceCapability;
} {
  const terminal = cap.endpoint("server", {
    kind: "terminal",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "server",
        cwd,
        workspace: "shared",
        argv: ["/bin/sh", "-c", "printf 'SERVER_READY\\n'; while true; do sleep 1; done"],
        adapter: "terminal",
      },
      catalog: { adapter: "terminal", revision: "1" },
      actions: ["readScreen", "kill"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const agent = cap.endpoint("agent", {
    kind: "pipe-agent",
    mode: "exclusive",
    dependsOn: ["server"],
    endpoint: {
      template: {
        id: "agent",
        cwd,
        workspace: "shared",
        argv: [process.execPath, PEER, "agent-proc", agentLedger],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "agent-adapter"] }),
      },
      catalog: { adapter: "agent-turn:gate1-agent", revision: "1" },
      actions: ["prompt"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const checker = cap.endpoint("checker", {
    kind: "pipe-tool",
    mode: "exclusive",
    dependsOn: ["agent"],
    endpoint: {
      template: {
        id: "checker",
        cwd,
        workspace: "shared",
        argv: [process.execPath, PEER, "checker-proc", checkerLedger],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "checker-adapter"] }),
      },
      catalog: { adapter: "gate1-checker", revision: "1" },
      actions: ["verify", "closeChecker"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const builds = cap.service("builds", {
    mode: "shared-service",
    revision: "pool-v1",
    capacity: 2,
    queue: 1,
    actions: ["compile"],
  });
  return { terminal, agent, checker, builds };
}

const STEP_EFFECTS = {
  "server.readScreen": { input: {}, outcomes: { "server.ready": {} } },
  "agent.prompt": { input: { brief: "string" as const }, outcomes: { "agent.done": {} } },
  "checker.verify": { input: {}, outcomes: { "checker.verified": {} } },
  "builds.compile": { input: {}, outcomes: { "build.compiled": {} } },
};

const KEYED_EFFECTS = {
  "server.readScreen": { input: {}, outcomes: { "server.ready": {} } },
};

function buildStepProgram(
  caps: NonNullable<CheckObjective["caps"]>,
  spec: ClusterSpec,
): { readonly source: Source; readonly objective: CheckObjective } {
  const objective: CheckObjective = {
    action: "server.readScreen",
    timeoutMs: CLUSTER_LIMIT_MS,
    caps,
    clusters: [spec],
    contract: { scope: "gate1", proof: "build.compiled", limit: STEP_LIMIT, effects: STEP_EFFECTS },
  };
  const source = program({
    name: "gate1-steps",
    caps,
    clusters: [spec],
    initial: { brief: "" },
    reducers: [reduce({ id: "init", when: "program.started" }, { brief: "subject" })],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request, onExit }) =>
        request(
          "server.readScreen",
          {},
          {
            onExit: [
              onExit("checker.closeChecker", { cap: "checker" }),
              onExit("server.kill", { cap: "server" }),
            ],
          },
        ),
      ),
      on({ id: "s1", when: "server.ready" }, ({ request }) => request("agent.prompt", { brief: "brief" })),
      on({ id: "s2", when: "agent.done" }, ({ request }) => request("checker.verify", {})),
      on({ id: "s3", when: "checker.verified" }, ({ request }) => request("builds.compile", {})),
      on({ id: "s4", when: "build.compiled" }, ({ stop }) => stop("success")),
    ],
  });
  return { source, objective };
}

function buildKeyedProgram(
  caps: NonNullable<CheckObjective["caps"]>,
  spec: ClusterSpec,
): { readonly source: Source; readonly objective: CheckObjective } {
  const scopes = [scope.keyed("rev", { keyField: "rev", policy: "replace-by-key", events: ["rev.changed"] })];
  const objective: CheckObjective = {
    action: "server.readScreen",
    timeoutMs: CLUSTER_LIMIT_MS,
    caps,
    clusters: [spec],
    scopes,
    contract: {
      scope: "gate1",
      proof: "server.ready",
      limit: STEP_LIMIT,
      effects: KEYED_EFFECTS,
      emits: { "rev.changed": { rev: "string" } },
    },
  };
  const source = program({
    name: "gate1-keyed",
    caps,
    clusters: [spec],
    scopes,
    initial: { rev: "rev-1" },
    reducers: [reduce({ id: "onRev", when: "rev.changed" }, { rev: "rev" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("server.readScreen", {})),
      on({ id: "onRevChanged", when: "rev.changed" }, ({ request }) => request("server.readScreen", {})),
      on({ id: "done", when: "server.ready" }, ({ stop }) => stop("success")),
    ],
  });
  return { source, objective };
}

function buildGate1Fixture(cwd: string, checkerLedger: string, agentLedger: string): Gate1Fixture {
  const { terminal, agent, checker, builds } = buildCapabilities(cwd, checkerLedger, agentLedger);
  const composed = cluster("gate1", {
    caps: [terminal, agent, checker, builds],
    budget: { maxActions: CLUSTER_BUDGET_ACTIONS, timeoutMs: CLUSTER_LIMIT_MS },
  });
  const step = buildStepProgram(composed.caps, composed.spec);
  const keyed = buildKeyedProgram(composed.caps, composed.spec);
  return {
    terminal,
    builds,
    composedSpec: composed.spec,
    stepSource: step.source,
    stepObjective: step.objective,
    keyedSource: keyed.source,
    keyedObjective: keyed.objective,
  };
}

export { buildGate1Fixture };
