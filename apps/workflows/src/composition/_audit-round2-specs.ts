import type { JsonObject } from "@seatd/protocol/json-value.types";
import { cap, scope } from "@seatd/workflow/capabilities";
import { type CheckObjective, on, program, reduce, spec } from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import { PEER } from "../../e2e/_cluster-capabilities.ts";

const TIMEOUT_MS = 60_000;
const SHORT_AWAKEABLE_MS = 80;
const CLEANUP_MS = 5000;

const ISOLATE_SCRIPT = [
  "import { readSync, writeSync } from 'node:fs';",
  "const fd = Number(process.env.SEATD_BROKER_FD);",
  "writeSync(fd, JSON.stringify({ op: 'claim' }) + '\\n');",
  "const buf = Buffer.alloc(4096); readSync(fd, buf, 0, buf.length, null);",
  "writeSync(fd, JSON.stringify({ op: 'complete', kind: 'json', content: JSON.stringify({ outcome: 'build.ok', fields: {} }) }) + '\\n');",
  "readSync(fd, buf, 0, buf.length, null);",
].join("\n");

interface CompiledPair {
  readonly plan: JsonObject;
  readonly objective: JsonObject;
}

function buildStreamSpec(cwd: string): CompiledPair {
  const stream = cap.stream("events", { source: "daemon-events", events: ["spawned", "exited"] });
  const term = cap.endpoint("term", {
    kind: "terminal",
    mode: "partitioned",
    endpoint: {
      template: {
        id: "term",
        cwd,
        workspace: "shared",
        argv: ["/bin/sh", "-c", "exit 0"],
        adapter: "terminal",
      },
      catalog: { adapter: "terminal", revision: "1" },
      actions: ["waitExit"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const objective: CheckObjective = {
    action: "term.waitExit",
    timeoutMs: TIMEOUT_MS,
    requires: [{ id: "ev1", producer: "events", generation: 1, after: [] }],
    caps: [stream, term],
    contract: spec({
      scope: "b3-live",
      limit: 2,
      proof: "terminal.ok",
      effects: { "term.waitExit": { input: {}, outcomes: { "terminal.ok": {} } } },
    }),
  };
  const source = program({
    name: "b3-live-stream",
    caps: [stream, term],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("term.waitExit", {})),
      on({ id: "s1", when: "terminal.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

function buildIsolateOnExpireSpec(cwd: string, scriptPath: string): CompiledPair {
  const endpoint = {
    template: {
      id: "builder",
      cwd,
      workspace: "isolated" as const,
      argv: [process.execPath, scriptPath],
      adapter: "isolate",
    },
    catalog: { adapter: "isolate", revision: "1" },
    actions: ["build"],
    cleanupMs: CLEANUP_MS,
    confinement: { provider: "isolate" as const, profile: "test", hasBrokerFd: true },
  };
  const objective: CheckObjective = {
    action: "build",
    timeoutMs: TIMEOUT_MS,
    endpoint,
    contract: spec({
      scope: "b5-single",
      limit: 2,
      proof: "build.ok",
      effects: {
        build: {
          input: {},
          outcomes: {
            "build.ok": { artifactId: "string", digest: "string", kind: "string", content: "string" },
          },
        },
      },
      awakeables: { "job.done": {} },
    }),
  };
  const source = program({
    name: "b5-single-req",
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ awakeable, request }) =>
        awakeable("job.done", { deadlineMs: SHORT_AWAKEABLE_MS, onExpire: request("build", {}) }),
      ),
      on({ id: "s1", when: "job.done" }, ({ stop }) => stop("failure")),
      on({ id: "s2", when: "build.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

function buildIsolateKeyedSpec(cwd: string, scriptPath: string): CompiledPair {
  const scopes = [scope.keyed("rev", { keyField: "rev", policy: "replace-by-key", events: ["rev.push"] })];
  const endpoint = {
    template: {
      id: "builder",
      cwd,
      workspace: "isolated" as const,
      argv: [process.execPath, scriptPath],
      adapter: "isolate",
    },
    catalog: { adapter: "isolate", revision: "1" },
    actions: ["build"],
    cleanupMs: CLEANUP_MS,
    confinement: { provider: "isolate" as const, profile: "test", hasBrokerFd: true },
  };
  const objective: CheckObjective = {
    action: "build",
    timeoutMs: TIMEOUT_MS,
    endpoint,
    scopes,
    contract: spec({
      scope: "b11",
      limit: 4,
      proof: "build.ok",
      effects: {
        build: {
          input: {},
          outcomes: {
            "build.ok": { artifactId: "string", digest: "string", kind: "string", content: "string" },
          },
        },
      },
      emits: { "rev.push": { rev: "string" } },
      awakeables: { "wait.go": {} },
    }),
  };
  const source = program({
    name: "b11-single-iso",
    scopes,
    initial: { rev: "r0" },
    reducers: [reduce({ id: "r-rev", when: "rev.push" }, { rev: "rev" })],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("wait.go", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "s1w", when: "wait.go" }, ({ stop }) => stop("failure")),
      on({ id: "s1", when: "rev.push" }, ({ request }) => request("build", {})),
      on({ id: "s2", when: "build.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

function buildFailingOnExitSpec(cwd: string): CompiledPair {
  const term = cap.endpoint("term", {
    kind: "terminal",
    mode: "partitioned",
    endpoint: {
      template: {
        id: "term",
        cwd,
        workspace: "shared",
        argv: ["/bin/sh", "-c", "sleep 0.3; exit 7"],
        adapter: "terminal",
      },
      catalog: { adapter: "terminal", revision: "1" },
      actions: ["readScreen", "waitExit"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const objective: CheckObjective = {
    action: "term.readScreen",
    timeoutMs: TIMEOUT_MS,
    caps: [term],
    contract: spec({
      scope: "b6-fail",
      limit: 2,
      proof: "terminal.ok",
      effects: {
        "term.readScreen": { input: {}, outcomes: { "terminal.ok": {} } },
      },
    }),
  };
  const source = program({
    name: "b6-fail-onexit",
    caps: [term],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request, onExit }) =>
        request("term.readScreen", {}, { onExit: [onExit("term.waitExit", { cap: "term" })] }),
      ),
      on({ id: "s1", when: "terminal.ok" }, ({ stop }) => stop("success")),
    ],
  });
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

function buildSharedServiceSpec(cwd: string, ledger: string): CompiledPair {
  const service = cap.service("builds", {
    mode: "shared-service",
    revision: "pool-v1",
    capacity: 2,
    queue: 1,
    actions: ["compile"],
    endpoint: {
      template: {
        id: "builds",
        cwd,
        workspace: "shared",
        argv: [process.execPath, PEER, "builds-proc", ledger],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER, "builds-adapter"] }),
      },
      catalog: { adapter: "gate1-builds", revision: "1" },
      actions: ["compile"],
      cleanupMs: CLEANUP_MS,
    },
  });
  const objective: CheckObjective = {
    action: "builds.compile",
    timeoutMs: TIMEOUT_MS,
    caps: [service],
    contract: spec({
      scope: "b1-race",
      limit: 2,
      proof: "build.compiled",
      effects: { "builds.compile": { input: {}, outcomes: { "build.compiled": {} } } },
    }),
  };
  const source = program({
    name: "b1-race-prog",
    caps: [service],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "s0", when: "program.started" }, ({ request }) => request("builds.compile", {})),
      on({ id: "s1", when: "build.compiled" }, ({ stop }) => stop("success")),
    ],
  });
  return {
    plan: JSON.parse(JSON.stringify(compileProgram(source, objective))),
    objective: JSON.parse(JSON.stringify(objective)),
  };
}

export {
  buildFailingOnExitSpec,
  buildIsolateKeyedSpec,
  buildIsolateOnExpireSpec,
  buildSharedServiceSpec,
  buildStreamSpec,
  ISOLATE_SCRIPT,
};
