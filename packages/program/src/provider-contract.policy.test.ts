import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import { cap } from "./bindings.ts";
import type {
  CheckObjective,
  Endpoint,
  EvidencePort,
  Extension,
  ExtensionPort,
  ServiceCapability,
  Source,
} from "./program-data.types.ts";
import { verifyLink, verifyReactions } from "./reactions.policy.ts";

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
function links(...ports: ExtensionPort[]): Extension {
  return { maxDepth: 3, maxChildren: 4, maxActions: 8, maxProposals: 4, ports };
}
function wait(id: string): EvidencePort {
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
  const one = compile("program", program("reader", 1));
  expect(() => compile("program", parent(one.objective, 1))).toThrow(
    "WAIT_CYCLE: scan → audit → service:pool → scan",
  );
  const two = compile("program", program("reader", 2));
  const root = compile("program", parent(two.objective, 2));
  expect(verifyLink(root, "audit", two)).toEqual(two);
  const nested = { ...root.objective, timeoutMs: 200 };
  const tree = { ...root.objective, extension: links(link("nested", nested)) };
  expect(() => compile("waits", tree)).toThrow("scan → nested → audit → service:pool → scan");
});

test("an independent client can release an OR join; a second alias of the saturated pool cannot", () => {
  const child = compile("program", program("reader", 1)).objective;
  const root = parent(child, 1);
  const waits = [{ ...wait("audit"), anyOf: ["other"] }, wait("other")];
  const sibling = { ...child, caps: [{ ...client("backup", 1), serviceId: "independent" }] };
  const alternatives = {
    ...root,
    requires: waits,
    extension: links(link("audit", child), link("other", sibling)),
  };
  expect(compile("program", alternatives).objective.requires).toEqual(waits);
  expect(() =>
    compile("program", { ...alternatives, extension: links(link("audit", child), link("other", child)) }),
  ).toThrow("WAIT_CYCLE");
});

test("a pinned provider alias cannot silently switch its adapter or revision mid-group", () => {
  const original = compile("program", program("reader", 2));
  const replaced = compile("program", program("reader", 2, "replacement"));
  expect(() => verifyReactions(replaced, original.objective)).toThrow("capabilities");
  expect(() => compile("program", parent(replaced.objective, 2))).toThrow(
    "provider revision, adapter or capacity changed",
  );
  const revised = { ...original.objective, caps: [{ ...client("reader", 2), revision: "2" }] };
  expect(() => compile("program", parent(revised, 2))).toThrow("provider revision");
});

test("attachment grants pin successor, duration, depth and the cumulative allowance before use", () => {
  const child = compile("program", program("reader", 2));
  const source = parent(child.objective, 2);
  const port = { ...link("audit", child.objective), successor: "reviewer" };
  const admitted = compile("program", { ...source, extension: links(port) });
  const changed = compile("program", { ...source, extension: links({ ...port, successor: "alternate" }) });
  expect(() => verifyReactions(changed, admitted.objective)).toThrow("objective changed");
  for (const mode of ["attended", "service"] as const) {
    expect(() => compile("program", parent({ ...child.objective, mode }, 2))).toThrow("UNBOUNDED_PARK");
  }
  expect(() => compile("program", { ...source, timeoutMs: 105 })).toThrow("deadline");
  const renewal = compile("program", { ...program("reader", 2), timeoutMs: 101 });
  expect(() => verifyLink(admitted, "audit", renewal)).toThrow("objective changed");
  const tooMany = {
    ...source,
    requires: [wait("audit"), wait("next")],
    extension: { ...links(port, link("next", child.objective)), maxActions: 1 },
  };
  expect(() => compile("program", tooMany)).toThrow("budget");
});

test("an independent sibling cannot be replaced by an unpinned producer or a different generation", () => {
  const capacity = 3;
  const child = compile("program", program("reader", capacity));
  const source = {
    ...parent(child.objective, capacity),
    requires: [wait("audit"), wait("verify")],
    extension: links(link("audit", child.objective), link("verify", child.objective)),
  };
  const admitted = compile("program", source);
  const late = { ...wait("verify"), generation: 2 };
  expect(() => compile("program", { ...source, requires: [wait("audit"), late] })).toThrow(
    "mismatched attachment producer",
  );
  const wrong = { ...wait("verify"), producer: "audit" };
  expect(() => compile("program", { ...source, requires: [wait("audit"), wrong] })).toThrow(
    "mismatched attachment producer",
  );
  expect(verifyLink(admitted, "verify", child)).toEqual(child);
});

const childTimeoutMs = 100;
const parentTimeoutMs = 500;
const reserveMs = 10;

function gpuStepProgram(
  name: string,
  serviceCap: ServiceCapability,
  childObjective?: CheckObjective,
): Source {
  const action = `${serviceCap.id}.step`;
  let limit = 1;
  let timeoutMs = childTimeoutMs;
  if (childObjective !== undefined) {
    limit = 2;
    timeoutMs = parentTimeoutMs;
  }
  return {
    name,
    caps: [serviceCap],
    initial: {},
    limit,
    timeoutMs,
    ...(childObjective !== undefined && {
      requires: [wait("audit")],
      extension: links({ id: "audit", child: childObjective, actions: ["childGpu.step"], reserveMs }),
    }),
    effects: { [action]: { cap: serviceCap.id, input: {}, outcomes: { stepped: {} } } },
    reducers: [],
    rules: [
      { id: "open", when: "program.started", intent: { kind: "request", action, reads: {} } },
      { id: "done", when: "stepped", intent: { kind: "stop", disposition: "success" } },
    ],
  };
}

test("per-request cap.service leases do not false-positive WAIT_CYCLE across parent-child waits on capacity 1", () => {
  const gpu = cap.service("gpu", {
    access: "shared",
    revision: "v1",
    capacity: 1,
    queue: 2,
    cmd: ["gpu-worker"],
    cwd: "/workers",
    io: "jsonl",
    actions: { step: { input: {}, outcomes: { stepped: {} } } },
  });
  expect(gpu.declaration.kind === "service" && gpu.declaration.lease).toBe("request");
  const childClient = gpu.client("childGpu", { use: ["step"], namespace: "child" });
  const parentClient = gpu.client("parentGpu", { use: ["step"], namespace: "parent" });
  if (childClient.declaration.kind !== "service" || parentClient.declaration.kind !== "service") {
    throw new Error("Expected service client declarations");
  }

  const childPlan = compile("program", gpuStepProgram("child", childClient.declaration));
  const parentPlan = compile(
    "program",
    gpuStepProgram("parent", parentClient.declaration, childPlan.objective),
  );
  expect(verifyLink(parentPlan, "audit", childPlan)).toEqual(childPlan);

  const runHeldParent: ServiceCapability = { ...parentClient.declaration, lease: "run" };
  expect(() =>
    compile("program", gpuStepProgram("parent-run-held", runHeldParent, childPlan.objective)),
  ).toThrow("WAIT_CYCLE: parentGpu.step → audit → service:gpu → parentGpu.step");
});
