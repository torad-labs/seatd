import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "./pipe-conformance.ts";
import type { AdapterFact, Fields } from "./pipe-interfaces.types.ts";

import { encodePipeStreamV2Frame, parsePipeStreamV2Line } from "./pipe-stream-v2.ts";
import { adapterFactFromFrame, factBodyFromAdapterFact } from "./pipe-stream-v2-facts.ts";

type EventOf = (id: string, name: string, payload: Fields, ...parents: string[]) => AdapterFact;
function generationOf(generation: number): EventOf {
  return (id: string, name: string, payload: Fields, ...parents: string[]): AdapterFact => ({
    generation,
    id,
    name,
    payload,
    parents,
    revision: "1",
    evidence: "protocol",
  });
}
const first = generationOf(1);
const second = generationOf(2);
const opened = first("open", "turnOpened", { turn: "old", opener: null });
const accepted = first("accept", "input", { input: "steer", status: "accepted" });
const sent = first("sent", "input", { input: "steer", turn: "old", status: "dispatched" }, "accept", "open");
const requeued = first("r", "input", { input: "steer", turn: "old", status: "requeued" }, "sent", "open");
const seal = { contributors: [], unconfirmed: [] };
function ended(status: string): AdapterFact {
  return first("end", "turnEnded", { turn: "old", opener: null, status, reply: null, ...seal }, "open");
}
const previous: AdapterFact[] = [opened, accepted, sent, requeued, ended("interrupted")];
const retry = second("retry", "input", { input: "steer", status: "dispatched" }, "r");
const next = second("next", "turnOpened", { turn: "new", opener: "steer" }, "retry");
const entry = { input: "steer", turn: "new", status: "entered" };
const entered = second("entered", "input", entry, "retry", "next");
const completed = second(
  "done",
  "turnEnded",
  { turn: "new", opener: "steer", status: "succeeded", reply: "done", ...seal },
  "next",
);

test("unentered steers retain their causal parent through replacement and enter the next turn once", () => {
  for (const status of ["interrupted", "lost", "replaced"]) {
    const trace = [opened, accepted, sent, requeued, ended(status), retry, next, entered, completed];
    expect(verifyInterfaceConformance(trace, ["conversation@1"])).toMatchObject({ ok: true });
  }
});

test("a new turn may name the carried input directly", () => {
  const direct = { ...next, parents: ["r"] };
  expect(
    verifyInterfaceConformance([...previous, direct, retry, entered, completed], ["conversation@1"]),
  ).toMatchObject({ ok: true });
});

test("only the exact requeue parent may cross generations and turn identity never resets", () => {
  for (const parents of [["sent"], ["r", "sent"]]) {
    const trace = [...previous, { ...retry, parents }, next, entered, completed];
    expect(verifyInterfaceConformance(trace, ["conversation@1"])).toMatchObject({
      ok: false,
      index: previous.length,
      reason: "Error: stale generation parent",
    });
  }
  const reused = { ...next, payload: { ...next.payload, turn: "old" } };
  expect(verifyInterfaceConformance([...previous, retry, reused], ["conversation@1"])).toMatchObject({
    ok: false,
    reason: "Error: turn reused",
  });
});

test("a replacement cannot carry an open turn or unretired input", () => {
  for (const before of [[opened], [accepted], [accepted, { ...retry, generation: 1, parents: ["accept"] }]]) {
    const transport = second("transport", "drain", { barrier: "transport" });
    expect(verifyInterfaceConformance([...before, transport], ["drain@1"])).toMatchObject({
      ok: false,
      index: before.length,
    });
  }
});

test("deferred input survives transport drain but blocks settlement and end of trace", () => {
  const transport = second("transport", "drain", { barrier: "transport" });
  const settlement = second("settle", "drain", { barrier: "settlement" });
  const withdrawn = second("withdraw", "input", { input: "steer", status: "withdrawn" }, "r");
  const trace = [...previous, transport];
  expect(verifyInterfaceConformance(trace, ["drain@1"])).toMatchObject({ ok: false, index: trace.length });
  expect(verifyInterfaceConformance([...trace, settlement], ["drain@1"])).toMatchObject({
    ok: false,
    reason: "Error: unsettled interaction or deferred input",
  });
  expect(verifyInterfaceConformance([...trace, withdrawn, settlement], ["drain@1"]).ok).toBe(true);
});

test("a journal round trip preserves adapter identity, read evidence, parents and string revision", () => {
  const fact = {
    id: "entered",
    name: "input",
    evidence: "read",
    generation: 1,
    revision: "acp.17",
    parents: ["sent"],
    payload: { input: "line", status: "entered", turn: "turn" },
  } as const;
  const encoded = encodePipeStreamV2Frame({
    v: 2,
    source: "source",
    child: 1,
    seq: 1,
    at: 0,
    ...factBodyFromAdapterFact(fact),
  });
  if (!encoded.ok) {
    throw new Error(encoded.error.reason);
  }
  const parsed = parsePipeStreamV2Line(encoded.value.subarray(0, -1));
  if (!parsed.ok || parsed.value.kind !== "fact") {
    throw new Error("missing journal fact");
  }
  expect(adapterFactFromFrame(parsed.value)).toEqual(fact);
});
