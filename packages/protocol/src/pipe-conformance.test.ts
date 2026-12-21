import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "./pipe-conformance.ts";
import type { AdapterFact, Fields, InterfaceName } from "./pipe-interfaces.types.ts";
import { isAdapterCatalog, isCatalogFact } from "./pipe-interfaces-catalog.ts";

function fact(id: string, name: string, payload: Fields, parents: string[] = []): AdapterFact {
  return { id, name, payload, generation: 1, revision: "1", parents, evidence: "protocol" };
}
function verdict(claim: InterfaceName, trace: AdapterFact[]): string {
  const result = verifyInterfaceConformance(trace, [claim]);
  if (result.ok) {
    return "passed";
  }
  if (JSON.stringify(result.counterexample) !== JSON.stringify(trace.slice(0, result.index + 1))) {
    throw new Error("invalid counterexample");
  }
  return result.reason;
}

test("domain catalogs check payloads and evidence, leaving third-party semantics to their publisher", () => {
  const catalog = {
    adapter: "trainer",
    revision: "1",
    interfaces: ["torad/experiment@1"],
    facts: { epoch: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } },
    actions: {},
    evidenceKinds: ["protocol"],
  };
  if (!isAdapterCatalog(catalog)) {
    throw new Error("rejected catalog");
  }
  const epoch = fact("e", "epoch", { n: 1 });
  expect(isCatalogFact(epoch, catalog)).toBe(true);
  expect(isCatalogFact({ ...epoch, evidence: "read" }, catalog)).toBe(false);
  expect(isCatalogFact({ ...epoch, payload: { n: "1" } }, catalog)).toBe(false);
  expect(isAdapterCatalog({ ...catalog, interfaces: ["torad/experiment@0"] })).toBe(false);
  expect(isAdapterCatalog({ ...catalog, actions: { go: { type: "bogus" } } })).toBe(false);
  expect(verifyInterfaceConformance([epoch], catalog.interfaces)).toEqual({
    ok: true,
    unchecked: catalog.interfaces,
  });
});

const root = fact("root", "processStarted", { process: "p", parent: null });
const child = fact("child", "processStarted", { process: "c", parent: "p" }, ["root"]);
const exit = fact("exit", "processExited", { process: "p", code: 0 }, ["root"]);
const output = fact("eof", "outputClosed", { process: "p", isComplete: true }, ["root"]);
const close = fact("close", "launcherClosed", { isComplete: true });
test("process exit can precede final output and does not close the launcher", () => {
  const trace = [
    root,
    child,
    exit,
    output,
    fact("c1", "outputClosed", { process: "c", isComplete: true }, ["child"]),
    fact("c2", "processExited", { process: "c", code: 1 }, ["child"]),
    close,
  ];
  expect(verdict("process@1", trace)).toBe("passed");
  expect(verdict("process@1", [root, exit, output])).toContain("launcher closure");
  expect(verdict("process@1", [root, exit, close])).toContain("before exit and output");
  expect(verdict("process@1", [child])).toContain("causal parent");
  expect(verdict("process@1", [root, exit, output, { ...close, payload: { isComplete: false } }])).toContain(
    "completeness",
  );
});

const open = fact("o", "turnOpened", { turn: "t", opener: null });
const end = fact(
  "e",
  "turnEnded",
  { turn: "t", opener: null, contributors: [], unconfirmed: [], status: "succeeded", reply: "hello" },
  ["o"],
);
const stop = fact("s", "interruptAcknowledged", { turn: "t" }, ["o"]);
const stopped: AdapterFact = {
  ...end,
  payload: { ...end.payload, status: "interrupted", reply: null },
  parents: ["o", "s"],
};
test("a self-started turn ends once and an acknowledgement requires a causal stop", () => {
  expect(verdict("conversation@1", [open, end])).toBe("passed");
  expect(verdict("conversation@1", [open, stop, stopped])).toBe("passed");
  expect(verdict("conversation@1", [open, stop])).toContain("causal stop");
  expect(verdict("conversation@1", [open, stop, end])).toContain("causal stop");
  expect(verdict("conversation@1", [open, stop, { ...stopped, parents: ["o"] }])).toContain("causal stop");
  expect(verdict("conversation@1", [open, end, { ...end, id: "again" }])).toContain("already ended");
  expect(verdict("conversation@1", [open, { ...end, payload: { ...end.payload, reply: null } }])).toContain(
    "payload",
  );
});
const accepted = fact("a", "input", { input: "i", status: "accepted" });
const dispatch = fact("d", "input", { input: "i", status: "dispatched", turn: "t" }, ["a", "o"]);
test("entry and absorption use their own dispatch and the seal contains exactly the contributors", () => {
  const mixed = [
    accepted,
    { ...open, payload: { turn: "t", opener: "i" }, parents: ["a"] },
    dispatch,
    fact("enter", "input", { input: "i", status: "entered", turn: "t" }, ["o", "d"]),
    fact("b", "input", { input: "j", status: "accepted" }),
    fact("send", "input", { input: "j", status: "dispatched", turn: "t" }, ["o", "b"]),
    fact("join", "input", { input: "j", status: "absorbed", turn: "t" }, ["o", "send"]),
  ];
  const sealed = { ...end, payload: { ...end.payload, opener: "i", contributors: ["j"] } };
  expect(verdict("conversation@1", [...mixed, sealed])).toBe("passed");
  expect(
    verdict("conversation@1", [...mixed, { ...sealed, payload: { ...sealed.payload, contributors: [] } }]),
  ).toContain("unsealed");
  expect(verdict("conversation@1", [...mixed.slice(0, -1), sealed])).toContain("unsealed");
  const uncertain = fact("u", "input", { input: "j", status: "uncertain", turn: "t" }, ["o", "send"]);
  expect(
    verdict("conversation@1", [
      ...mixed.slice(0, -1),
      uncertain,
      { ...sealed, payload: { ...sealed.payload, contributors: [], unconfirmed: ["j"] } },
    ]),
  ).toBe("passed");
});

const request = { prompt: "p", native: "7", kind: "permission", call: "tool" };
const ask = fact("ask", "promptOpened", { ...request, owner: "me", delegate: "peer", capability: "grant" });
const answer = fact(
  "answer",
  "promptSettled",
  { ...request, actor: "peer", capability: "grant", outcome: "allowed" },
  ["ask"],
);
test("answers bind to the live prompt, delegated actor, path, native request and call", () => {
  expect(verdict("prompt@1", [ask, answer])).toBe("passed");
  expect(verdict("prompt@1", [ask, answer, { ...answer, id: "late" }])).toContain("closed");
  expect(verdict("prompt@1", [ask, { ...answer, payload: { ...answer.payload, actor: "other" } }])).toContain(
    "unauthorized",
  );
  expect(
    verdict("prompt@1", [ask, { ...answer, payload: { ...answer.payload, outcome: "answered" } }]),
  ).toContain("wrong question");
  expect(verdict("prompt@1", [ask, { ...answer, payload: { ...answer.payload, call: "new" } }])).toContain(
    "different request",
  );
  const next = { ...ask, id: "next", generation: 2, payload: { ...ask.payload, prompt: "new" } };
  expect(verdict("prompt@1", [ask, answer, next, { ...answer, id: "old", generation: 2 }])).toContain(
    "stale generation",
  );
});
const start = fact("start", "taskStarted", { task: "agent", owner: "me", parent: "turn", kind: "subagent" });
const finish = fact("finish", "taskEnded", { task: "agent", status: "succeeded" }, ["start"]);
test("transcript tasks are display only", () => {
  expect(verdict("task@1", [{ ...start, evidence: "transcript" }, finish])).toBe("passed");
  expect(verdict("task@1", [{ ...start, payload: { ...start.payload, stop: "cap" } }, finish])).toBe(
    "passed",
  );
  expect(
    verdict("task@1", [
      { ...start, evidence: "transcript", payload: { ...start.payload, stop: "cap" } },
      finish,
    ]),
  ).toContain("display");
  expect(verdict("task@1", [start])).toContain("unfinished");
});
test("context size never accumulates as spend", () => {
  const context = {
    quantity: 1024,
    unit: "tokens",
    mode: "snapshot",
    scope: "model",
    measurement: "context",
    provenance: "window",
  };
  expect(verdict("usage@1", [fact("u", "usage", context)])).toBe("passed");
  expect(verdict("usage@1", [fact("u", "usage", { ...context, mode: "cumulative" })])).toContain("snapshot");
  expect(verdict("usage@1", [fact("u", "usage", { ...context, provenance: "" })])).toContain("payload");
});
test("transport, settlement and handover differ across stopped input and surviving tasks", () => {
  const transport = fact("t", "drain", { barrier: "transport" });
  const settlement = fact("settle", "drain", { barrier: "settlement" });
  const handover = fact("h", "drain", { barrier: "handover" });
  const carry = [
    accepted,
    open,
    dispatch,
    fact("r", "input", { input: "i", status: "requeued", turn: "t" }, ["o", "d"]),
    end,
    transport,
  ];
  expect(
    verdict("drain@1", [
      ...carry,
      fact("w", "input", { input: "i", status: "withdrawn" }, ["r"]),
      start,
      settlement,
      finish,
      handover,
    ]),
  ).toBe("passed");
  expect(verdict("drain@1", [fact("q", "queue", { action: "a", status: "queued" }), transport])).toContain(
    "queue",
  );
  expect(verdict("drain@1", [...carry, settlement])).toContain("deferred input");
  expect(verdict("drain@1", [start, settlement, handover])).toContain("surviving");
  expect(verdict("drain@1", [root, child, exit, handover])).toContain("surviving");
});
test("steps and test counts are whole, loss can be fractional", () => {
  expect(
    verdict("progress@1", [
      fact("step", "progress", { metric: "step", value: 1 }),
      fact("loss", "progress", { metric: "loss", value: 0.5 }),
    ]),
  ).toBe("passed");
  expect(verdict("progress@1", [fact("count", "progress", { metric: "pass", value: 0.5 })])).toContain(
    "progress",
  );
});

test("a lost task is not evidence that handover is safe", () => {
  const lost = { ...finish, payload: { task: "agent", status: "lost" } };
  expect(verdict("drain@1", [start, lost, fact("h", "drain", { barrier: "handover" })])).toContain(
    "surviving",
  );
});
test("usage counters are monotone within their measured scope and context provenance cannot be billed", () => {
  const spend = {
    quantity: 1,
    unit: "USD",
    mode: "cumulative",
    scope: "session",
    measurement: "spend",
    provenance: "result.total_cost_usd",
  };
  const first = fact("u", "usage", spend);
  expect(verdict("usage@1", [first, fact("v", "usage", { ...spend, quantity: 0 })])).toContain("decreasing");
  expect(
    verdict("usage@1", [fact("w", "usage", { ...spend, provenance: "seatd_context_tokens" })]),
  ).toContain("snapshot");
});
test("withdrawn and dropped messages cannot be dispatched and old generations cannot come back", () => {
  for (const status of ["withdrawn", "dropped"]) {
    const terminal = fact("x", "input", { input: "i", status }, ["a"]);
    expect(verdict("conversation@1", [accepted, terminal])).toBe("passed");
    expect(
      verdict("conversation@1", [
        accepted,
        terminal,
        fact("d", "input", { input: "i", status: "dispatched" }, ["x"]),
      ]),
    ).toContain("transition");
  }
  expect(verdict("conversation@1", [open, end, { ...accepted, generation: 2 }, dispatch])).toContain(
    "retired",
  );
  expect(verdict("conversation@1", [open, { ...end, revision: "2" }])).toContain("revision");
});

test("an inferred task end cannot clear a controllable task for handover", () => {
  const controlled: AdapterFact = {
    ...start,
    evidence: "process",
    payload: { ...start.payload, stop: "cap" },
  };
  const inferred: AdapterFact = { ...finish, evidence: "inferred", id: "hint" };
  const handover = fact("h", "drain", { barrier: "handover" });
  const observed: AdapterFact = { ...start, evidence: "transcript" };
  expect(verdict("drain@1", [root, observed, inferred, exit, output, close, handover])).toContain(
    "surviving",
  );
  expect(verdict("drain@1", [root, observed, inferred, finish, exit, output, close, handover])).toBe(
    "passed",
  );
  expect(verdict("drain@1", [controlled, inferred, handover])).toContain("surviving");
  expect(verdict("drain@1", [controlled, inferred, finish, handover])).toBe("passed");
  expect(verdict("drain@1", [observed, inferred, handover])).toContain("surviving");
  expect(verdict("drain@1", [observed, inferred, finish, handover])).toBe("passed");
});

test("queue events alone never exercise a drain barrier", () => {
  const queue = [
    fact("q", "queue", { action: "a", status: "queued" }),
    fact("r", "queue", { action: "a", status: "removed" }),
  ];
  expect(verdict("drain@1", queue)).toContain("no evidence for drain@1");
  for (const barrier of ["transport", "settlement", "handover"]) {
    expect(verdict("drain@1", [...queue, fact("b", "drain", { barrier })])).toBe("passed");
  }
});

test("context provenance requires a snapshot even if presented as token consumption", () => {
  const reading = {
    quantity: 1024,
    scope: "model",
    measurement: "context",
    unit: "tokens",
    mode: "snapshot",
    provenance: "seatd_context_tokens",
  };
  expect(verdict("usage@1", [fact("u", "usage", reading)])).toBe("passed");
  for (const mode of ["incremental", "cumulative"]) {
    const tokens = { ...reading, measurement: "tokens", mode };
    expect(verdict("usage@1", [fact("u", "usage", tokens)])).toContain("snapshot");
  }
  expect(verdict("usage@1", [fact("u", "usage", { ...reading, unit: "USD" })])).toContain("snapshot");
});
