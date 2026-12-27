import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type {
  CheckObjective,
  Endpoint,
  EvidencePort,
  Extension,
  ExtensionPort,
  Source,
} from "./program-data.types.ts";
import { checkWorkspaceWaits } from "./reactions.policy.ts";

function endpoint(cwd: string): Endpoint {
  return {
    template: { cwd, id: "scan", workspace: "shared", argv: ["scan"], adapter: "scan" },
    catalog: { adapter: "scan", revision: "1" },
    actions: ["scan"],
    cleanupMs: 1,
  };
}
function single(cwd: string): CheckObjective {
  return { timeoutMs: 100, action: "scan", endpoint: endpoint(cwd) };
}
function owned(cwd: string): CheckObjective {
  return {
    timeoutMs: 100,
    action: "scan",
    caps: [{ mode: "exclusive", kind: "pipe-tool", id: "owned", endpoint: endpoint(cwd) }],
  };
}
function port(id: string, child: CheckObjective): ExtensionPort {
  return { id, child, actions: ["scan"], reserveMs: 1 };
}
function extension(...ports: ExtensionPort[]): Extension {
  return { maxChildren: 8, maxDepth: 4, maxActions: 16, maxProposals: 8, ports };
}
function wait(id: string): EvidencePort {
  return { id, producer: id, generation: 1, after: [] };
}
function parent(child: CheckObjective): Source {
  return {
    name: "review",
    timeoutMs: 500,
    initial: {},
    reducers: [],
    caps: owned("/project/build").caps ?? [],
    extension: extension(port("repair", child)),
    effects: {
      scan: { input: {}, outcomes: { found: {} } },
      repair: { input: {}, outcomes: { applied: {}, denied: {} } },
    },
    rules: [
      { id: "read", when: "program.started", intent: { kind: "request", action: "scan", reads: {} } },
      { id: "fix", when: "found", attaches: ["repair"], intent: { kind: "attach", port: "repair" } },
      { id: "accept", when: "applied", intent: { kind: "stop", disposition: "success" } },
      { id: "reject", when: "denied", intent: { kind: "stop", disposition: "failure" } },
    ],
  };
}

test("mid-run joins detect single and multi-capability workspace overlap in either direction", () => {
  for (const child of [
    single("/project//./build/tmp/.."),
    owned("/project"),
    single("/project/build/output"),
    owned("/project/build/"),
  ]) {
    expect(() => compile("program", parent(child))).toThrow(
      "WAIT_CYCLE: scan → repair → workspace:/project/build → scan",
    );
  }
  const plan = compile("program", parent(single("/project/builder")));
  expect(plan.objective.extension?.ports[0]?.id).toBe("repair");
  const alias = compile("program", parent(single("/shortcut"))).objective;
  expect(() =>
    checkWorkspaceWaits(alias, (path) => {
      if (path === "/shortcut") {
        return "/project/build/logs";
      }
      return path;
    }),
  ).toThrow("WAIT_CYCLE");
});

test("a nested alternative must actually progress without the held checkout", () => {
  const nested = {
    ...owned("/scratch"),
    requires: [{ ...wait("busy"), anyOf: ["spare"] }, wait("spare")],
    extension: extension(port("busy", owned("/project/build")), port("spare", single("/other"))),
  };
  const root = { ...owned("/project"), extension: extension(port("branch", nested)) };
  expect(() => compile("waits", root)).not.toThrow();
  const cyclic = {
    ...nested,
    requires: [
      { ...wait("busy"), anyOf: ["spare"] },
      { ...wait("spare"), after: ["busy"] },
    ],
  };
  expect(() => compile("waits", { ...root, extension: extension(port("branch", cyclic)) })).toThrow(
    "scan → branch → busy → workspace:/project → scan",
  );
});

test("the smallest closed resource witness wins over a longer descendant wait", () => {
  const nested = { ...owned("/other"), extension: extension(port("inner", owned("/project/build/deep"))) };
  const root = {
    ...owned("/project"),
    extension: extension(port("long", nested), port("short", single("/project/build"))),
  };
  expect(() => compile("waits", root)).toThrow("WAIT_CYCLE: scan → short → workspace:/project → scan");
  const prestart = {
    ...single("/project"),
    requires: [wait("borrow")],
    extension: extension(port("borrow", single("/project"))),
  };
  expect(() => compile("waits", prestart)).not.toThrow();
});

test("either direct delivery or an independent alternate satisfies a join but a required predecessor is never optional", () => {
  const root = owned("/work");
  const busy = port("busy", owned("/work"));
  const spare = port("spare", owned("/other"));
  const grants = extension(busy, spare);
  const direct = {
    ...root,
    extension: grants,
    requires: [wait("busy"), { ...wait("spare"), anyOf: ["busy"] }],
  };
  expect(() => compile("waits", direct)).not.toThrow();
  const hard = { ...direct, requires: [wait("busy"), { ...wait("spare"), after: ["busy"] }] };
  expect(() => compile("waits", hard)).toThrow("WAIT_CYCLE");
  const both = { ...direct, extension: extension(busy, port("spare", owned("/work"))) };
  expect(() => compile("waits", both)).toThrow("WAIT_CYCLE");
});

test("mutual alternatives accept either independent producer without weakening hard waits", () => {
  const requires = [
    { ...wait("lint"), anyOf: ["review"] },
    { ...wait("review"), anyOf: ["lint"] },
  ];
  const root = { ...owned("/work"), requires };
  const lint = port("lint", owned("/work"));
  const review = port("review", owned("/other"));
  expect(() => checkWorkspaceWaits({ ...root, extension: extension(lint, review) })).not.toThrow();
  expect(() =>
    checkWorkspaceWaits({ ...root, extension: extension(lint, port("review", owned("/work"))) }),
  ).toThrow("WAIT_CYCLE");
  const source: Source = {
    name: "reports",
    initial: {},
    reducers: [],
    requires,
    effects: { scan: { input: {}, outcomes: { finished: {} } } },
    rules: [
      { id: "scan", when: "program.started", intent: { kind: "request", action: "scan", reads: {} } },
      { id: "complete", when: "finished", intent: { kind: "stop", disposition: "success" } },
    ],
  };
  const plan = compile("program", source);
  expect(plan.objective.requires).toEqual(requires);
  expect(() =>
    compile("program", {
      ...source,
      requires: [
        { ...wait("lint"), after: ["review"] },
        { ...wait("review"), after: ["lint"] },
      ],
    }),
  ).toThrow("WAIT_CYCLE");
});
