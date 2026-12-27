import { expect, test } from "bun:test";
import type {
  CheckObjective,
  Endpoint,
  ExtensionPort,
  ServiceCapability,
  Source,
} from "./program-data.types.ts";
import { compileProgram, verifyLink, verifyReactions } from "./reactions.policy.ts";
import { checkWorkspaceWaits } from "./wait.policy.ts";

function client(id: string, capacity: number, adapter = "line"): ServiceCapability {
  const endpoint: Endpoint = {
    template: { id: "pool", argv: ["worker"], adapter, workspace: "shared", cwd: "/workers" },
    catalog: { adapter, revision: "1" },
    actions: ["scan"],
    cleanupMs: 10,
  };
  return {
    kind: "service",
    mode: "shared-service",
    id,
    serviceId: "pool",
    namespace: id,
    snapshot: "stable",
    revision: "1",
    capacity,
    queue: 8,
    actions: ["scan"],
    endpoint,
  };
}
function program(id: string, capacity: number, adapter = "line"): Source {
  return {
    name: id,
    caps: [client(id, capacity, adapter)],
    initial: {},
    limit: 1,
    timeoutMs: 100,
    effects: { scan: { input: {}, outcomes: { checked: {} } } },
    reducers: [],
    rules: [
      { id: "open", when: "program.started", intent: { kind: "request", action: "scan", reads: {} } },
      { id: "done", when: "checked", intent: { kind: "stop", disposition: "success" } },
    ],
  };
}
function link(id: string, child: CheckObjective): ExtensionPort {
  return { id, child, actions: ["scan"], reserveMs: 10 };
}
function links(...ports: ExtensionPort[]) {
  return { maxDepth: 3, maxChildren: 4, maxActions: 8, maxProposals: 4, ports };
}
function wait(id: string) {
  return { id, producer: id, generation: 1, after: [] };
}
function parent(child: CheckObjective, capacity: number): Source {
  return {
    ...program("owner", capacity),
    timeoutMs: 500,
    requires: [wait("audit")],
    extension: links(link("audit", child)),
  };
}

test("shared clients occupy provider tickets, not aliases, queue spaces, or the whole machine", () => {
  const one = compileProgram(program("reader", 1));
  expect(() => compileProgram(parent(one.objective, 1))).toThrow(
    "WAIT_CYCLE: scan → audit → service:pool → scan",
  );
  const two = compileProgram(program("reader", 2));
  const root = compileProgram(parent(two.objective, 2));
  expect(verifyLink(root, "audit", two)).toEqual(two);
  expect(verifyLink(root, "audit", two)).toEqual(two);
  const nested = { ...root.objective, timeoutMs: 200 };
  const tree = { ...root.objective, extension: links(link("nested", nested)) };
  expect(() => checkWorkspaceWaits(tree)).toThrow("scan → nested → audit → service:pool → scan");
});

test("an independent client can release an OR join; a second alias of the saturated pool cannot", () => {
  const child = compileProgram(program("reader", 1)).objective;
  const root = parent(child, 1);
  const waits = [{ ...wait("audit"), anyOf: ["other"] }, wait("other")];
  const sibling = { ...child, caps: [{ ...client("backup", 1), serviceId: "independent" }] };
  const alternatives = {
    ...root,
    requires: waits,
    extension: links(link("audit", child), link("other", sibling)),
  };
  expect(compileProgram(alternatives).objective.requires).toEqual(waits);
  expect(() =>
    compileProgram({ ...alternatives, extension: links(link("audit", child), link("other", child)) }),
  ).toThrow("WAIT_CYCLE");
});

test("a pinned provider alias cannot silently switch its adapter or revision mid-group", () => {
  const original = compileProgram(program("reader", 2));
  const replaced = compileProgram(program("reader", 2, "replacement"));
  expect(() => verifyReactions(replaced, original.objective)).toThrow("capabilities");
  expect(() => compileProgram(parent(replaced.objective, 2))).toThrow(
    "provider revision, adapter or capacity changed",
  );
  const revised = { ...original.objective, caps: [{ ...client("reader", 2), revision: "2" }] };
  expect(() => compileProgram(parent(revised, 2))).toThrow("provider revision");
});

test("attachment grants pin successor, duration, depth and the cumulative allowance before use", () => {
  const child = compileProgram(program("reader", 2));
  const source = parent(child.objective, 2);
  const port = { ...link("audit", child.objective), successor: "reviewer" };
  const admitted = compileProgram({ ...source, extension: links(port) });
  const changed = compileProgram({ ...source, extension: links({ ...port, successor: "alternate" }) });
  expect(() => verifyReactions(changed, admitted.objective)).toThrow("objective changed");
  for (const mode of ["attended", "service"] as const) {
    expect(() => compileProgram(parent({ ...child.objective, mode }, 2))).toThrow("UNBOUNDED_PARK");
  }
  expect(() => compileProgram({ ...source, timeoutMs: 105 })).toThrow("deadline");
  const renewal = compileProgram({ ...program("reader", 2), timeoutMs: 101 });
  expect(() => verifyLink(admitted, "audit", renewal)).toThrow("objective changed");
  const tooMany = {
    ...source,
    requires: [wait("audit"), wait("next")],
    extension: { ...links(port, link("next", child.objective)), maxActions: 1 },
  };
  expect(() => compileProgram(tooMany)).toThrow("budget");
});

test("an independent sibling cannot be replaced by an unpinned producer or a different generation", () => {
  const child = compileProgram(program("reader", 3));
  const source = {
    ...parent(child.objective, 3),
    requires: [wait("audit"), wait("verify")],
    extension: links(link("audit", child.objective), link("verify", child.objective)),
  };
  const admitted = compileProgram(source);
  const late = { ...wait("verify"), generation: 2 };
  expect(() => compileProgram({ ...source, requires: [wait("audit"), late] })).toThrow(
    "mismatched attachment producer",
  );
  const wrong = { ...wait("verify"), producer: "audit" };
  expect(() => compileProgram({ ...source, requires: [wait("audit"), wrong] })).toThrow(
    "mismatched attachment producer",
  );
  expect(verifyLink(admitted, "verify", child)).toEqual(child);
});
