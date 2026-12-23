import { expect, test } from "bun:test";
import { createInteractionTrace, type InteractionTrace } from "./acp-interaction.service.ts";
import type {
  InteractionFact,
  PromptAsked,
  PromptSettledFact,
  TurnEndedFact,
  TurnOutcome,
} from "./acp-interaction.types.ts";
import { isInteractionFact } from "./acp-interaction-kinds.policy.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/*
 * The trace's own rules, told what the bridge did and saw: facts in one order, each turn's identity its own, a turn
 * sealed at its end, and nothing an old connection or a repeated end says reaching a turn it is not of.
 */

const SOURCE = "desktop-session";
const A = "5eed0000-0000-4000-8000-0000000000a1";
const B = "5eed0000-0000-4000-8000-0000000000b2";
const S = "5eed0000-0000-4000-8000-0000000000c3";

const SETTLED_OR_DROPPED = /withdrawn|dropped/u;

function traced(): { readonly trace: InteractionTrace; readonly facts: InteractionFact[] } {
  const facts: InteractionFact[] = [];
  const trace = createInteractionTrace({
    source: SOURCE,
    observe: (fact: SessionFact): void => {
      if (isInteractionFact(fact)) {
        facts.push(fact);
      }
    },
  });
  return { trace, facts };
}

function permission(prompt: string, native: string): PromptAsked {
  return { prompt, native, ask: "permission", call: `call-${prompt}`, tool: "Bash", title: "ls", input: {} };
}

function endedTurns(facts: readonly InteractionFact[]): readonly TurnEndedFact[] {
  return facts.filter((fact): fact is TurnEndedFact => fact.kind === "turn" && fact.status === "ended");
}

/** Each fact as a line a reader can compare: what it is, of which input or turn, and where. */
function shapes(facts: readonly InteractionFact[]): readonly string[] {
  return facts.map((fact) => {
    if (fact.kind === "generation") {
      return `generation ${fact.status} g${fact.generation}`;
    }
    if (fact.kind === "input") {
      return `input ${fact.input.slice(-2)} ${fact.status} ${fact.turn ?? "-"} g${fact.generation ?? "-"}`;
    }
    if (fact.kind === "turn") {
      return `turn ${fact.turn} ${fact.status} by ${fact.opener?.slice(-2) ?? "self"} g${fact.generation}`;
    }
    return `prompt ${fact.prompt} ${fact.status} ${fact.turn ?? "-"} g${fact.generation}`;
  });
}

test("facts come in one order, an admission before the first connection has none, and a turn is not its input", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.admit(A, { origin: "inbox", isAnonymous: false });
  trace.bind(agy, "conn.1");
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.confirm(agy, { input: A, evidence: "read" });
  trace.turnOutput(agy, { kind: "text", text: "Hello" });
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });

  expect(shapes(facts)).toEqual([
    "input a1 admitted - g-",
    "generation bound g1",
    "input a1 dispatched - g1",
    "turn turn-1 opened by a1 g1",
    "input a1 entered turn-1 g1",
    "turn turn-1 ended by a1 g1",
  ]);
  const seqs = facts.map((fact) => fact.seq);
  expect(seqs).toEqual([...new Set(seqs)].toSorted((one, other) => one - other));
  expect(facts.every((fact) => fact.source === SOURCE)).toBe(true);
  const [ended] = endedTurns(facts);
  expect(ended?.turn).not.toBe(A);
  expect(ended?.openerEvidence).toBe("read");
  expect(ended?.outcome).toBe("succeeded");
  expect(ended?.reply).toEqual({ text: "Hello", evidence: "protocol" });
});

test("an admission while a turn runs changes nothing of it, and a second admission of its opener says nothing", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  const before = facts.length;
  trace.admit(B, { origin: "desktop", isAnonymous: false });
  trace.admit(A, { origin: "desktop", isAnonymous: false });
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });

  expect(shapes(facts.slice(before))).toEqual([
    "input b2 admitted - g-",
    "input a1 uncertain turn-1 g1",
    "turn turn-1 ended by a1 g1",
  ]);
  const [ended] = endedTurns(facts);
  expect(ended?.contributors).toEqual([]);
  expect(ended?.unconfirmed).toEqual([]);
});

test("a steer agy read joins the turn once, adds no turn or result of its own, and nothing after the end reaches it", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.dispatch(agy, [S]);
  trace.confirm(agy, { input: S, evidence: "read" });
  trace.confirm(agy, { input: S, evidence: "read" });
  trace.confirm(agy, { input: A, evidence: "protocol" });
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  const atEnd = facts.length;
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  trace.confirm(agy, { input: S, evidence: "read" });
  trace.turnOutput(agy, { kind: "text", text: "late" });

  expect(facts.length).toBe(atEnd);
  expect(endedTurns(facts)).toHaveLength(1);
  expect(endedTurns(facts)[0]?.contributors).toEqual([{ input: S, evidence: "read" }]);
  expect(facts.filter((fact) => fact.kind === "turn" && fact.status === "opened")).toHaveLength(1);
});

test("a turn agy began itself, an opener nothing confirmed and a steer nothing confirmed are each told apart", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.openTurn(agy, null);
  trace.turnOutput(agy, { kind: "text", text: "Background job finished." });
  trace.endTurn(agy, { opener: null, outcome: "succeeded", stopReason: "end_turn" });
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.dispatch(agy, [S]);
  trace.endTurn(agy, { opener: A, outcome: "interrupted", stopReason: "cancelled" });

  const [own, person] = endedTurns(facts);
  expect(own?.opener).toBeNull();
  expect(own?.reply?.text).toBe("Background job finished.");
  expect(person?.opener).toBe(A);
  expect(person?.openerEvidence).toBeUndefined();
  expect(person?.unconfirmed).toEqual([S]);
  expect(person?.contributors).toEqual([]);
  expect(shapes(facts).filter((line) => line.includes("uncertain"))).toEqual([
    "input a1 uncertain turn-2 g1",
    "input c3 uncertain turn-2 g1",
  ]);
});

test("work that failed, was stopped, was lost or replaced, or whose reply the transcript contradicts has no answer", () => {
  const outcomes: readonly TurnOutcome[] = [
    "failed",
    "interrupted",
    "incomplete",
    "lost",
    "replaced",
    "requeued",
  ];
  for (const outcome of outcomes) {
    const { trace, facts } = traced();
    const agy = {};
    trace.bind(agy, undefined);
    trace.dispatch(agy, [A]);
    trace.openTurn(agy, A);
    trace.confirm(agy, { input: A, evidence: "read" });
    trace.turnOutput(agy, { kind: "text", text: "Here is the answer: 42" });
    trace.endTurn(agy, { opener: A, outcome, stopReason: undefined });
    expect(endedTurns(facts)[0]?.reply).toBeUndefined();
  }
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.turnOutput(agy, { kind: "text", text: "Here is the ans" });
  trace.replyStep(agy, "Here is the answer: 42");
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  expect(endedTurns(facts)[0]?.outcome).toBe("incomplete");
  expect(endedTurns(facts)[0]?.reply).toBeUndefined();
});

test("text before a tool call and a thrown-away attempt are not the reply; the transcript's matching step is its evidence", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.turnOutput(agy, { kind: "text", text: "Let me look." });
  trace.turnOutput(agy, { kind: "call" });
  trace.turnOutput(agy, { kind: "text", text: "Blocked attempt" });
  trace.restartReply(agy, "");
  trace.turnOutput(agy, { kind: "text", text: " Done:\n" });
  trace.turnOutput(agy, { kind: "text", text: "✓ naïve  " });
  trace.replyStep(agy, " Done:\n✓ naïve  ");
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });

  expect(endedTurns(facts)[0]?.reply).toEqual({ text: " Done:\n✓ naïve  ", evidence: "transcript" });
});

test("a replaced connection's late update, end or prompt answer reaches nothing on the next, even with ids reused", () => {
  const { trace, facts } = traced();
  const first = {};
  const second = {};
  trace.bind(first, "conn.1");
  trace.dispatch(first, [A]);
  trace.openTurn(first, A);
  trace.openPrompt(first, permission("q-1", "0"));
  trace.bind(second, "conn.2");
  trace.dispatch(second, [B]);
  trace.openTurn(second, B);
  trace.openPrompt(second, permission("q-2", "0"));
  const replaced = facts.length;
  trace.turnOutput(first, { kind: "text", text: "stale" });
  trace.endTurn(first, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  trace.endTurn(second, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  trace.settlePrompt("q-1", "allowed");
  trace.confirm(second, { input: A, evidence: "read" });
  expect(facts.length).toBe(replaced);

  trace.turnOutput(second, { kind: "text", text: "fresh" });
  trace.settlePrompt("q-2", "allowed");
  trace.settlePrompt("q-2", "denied");
  trace.endTurn(second, { opener: B, outcome: "succeeded", stopReason: "end_turn" });

  expect(shapes(facts)).toEqual([
    "generation bound g1",
    "input a1 dispatched - g1",
    "turn turn-1 opened by a1 g1",
    "prompt q-1 opened turn-1 g1",
    "prompt q-1 settled turn-1 g1",
    "input a1 uncertain turn-1 g1",
    "turn turn-1 ended by a1 g1",
    "generation retired g1",
    "generation bound g2",
    "input b2 dispatched - g2",
    "turn turn-2 opened by b2 g2",
    "prompt q-2 opened turn-2 g2",
    "prompt q-2 settled turn-2 g2",
    "input b2 uncertain turn-2 g2",
    "turn turn-2 ended by b2 g2",
  ]);
  const [lost, fresh] = endedTurns(facts);
  expect(lost?.outcome).toBe("replaced");
  expect(fresh?.reply?.text).toBe("fresh");
  const settled = facts.filter(
    (fact): fact is PromptSettledFact => fact.kind === "prompt" && fact.status === "settled",
  );
  expect(settled.map((fact) => fact.outcome)).toEqual(["lost", "allowed"]);
});

test("an input let go of unread leaves its turn without an answer and may open a later turn of its own", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.dispatch(agy, [S]);
  trace.requeue(S, "let go unread");
  trace.endTurn(agy, { opener: A, outcome: "requeued", stopReason: "cancelled" });
  trace.dispatch(agy, [A, S]);
  trace.openTurn(agy, A);
  trace.confirm(agy, { input: A, evidence: "read" });
  trace.confirm(agy, { input: S, evidence: "read" });
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });

  const [first, second] = endedTurns(facts);
  expect(first?.outcome).toBe("requeued");
  expect(first?.unconfirmed).toEqual([]);
  expect(second?.turn).not.toBe(first?.turn);
  expect(second?.openerEvidence).toBe("read");
  expect(second?.contributors).toEqual([{ input: S, evidence: "read" }]);
});

test("a withdrawn or dropped input leaves the turn it was given into, and is said once", () => {
  const { trace, facts } = traced();
  const agy = {};
  trace.bind(agy, undefined);
  trace.admit(B, { origin: "inbox", isAnonymous: false });
  trace.settleInput(B, { status: "withdrawn", reason: "cleared_on_cancel" });
  trace.settleInput(B, { status: "dropped", reason: "again" });
  trace.dispatch(agy, [A]);
  trace.openTurn(agy, A);
  trace.dispatch(agy, [S]);
  trace.settleInput(S, { status: "dropped", reason: "inbox_rejected" });
  trace.endTurn(agy, { opener: A, outcome: "succeeded", stopReason: "end_turn" });

  expect(shapes(facts).filter((line) => SETTLED_OR_DROPPED.test(line))).toEqual([
    "input b2 withdrawn - g-",
    "input c3 dropped turn-1 g1",
  ]);
  expect(endedTurns(facts)[0]?.unconfirmed).toEqual([]);
});
