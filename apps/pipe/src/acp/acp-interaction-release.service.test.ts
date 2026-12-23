import { expect, test } from "bun:test";
import { createInteractionTrace, type InteractionTrace } from "./acp-interaction.service.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/*
 * A connection that is gone while an input's turn is open on it (`release`): nothing it still says counts, and the turn
 * ends once, as the bridge says it did, or as lost when the bridge never says.
 */

const A = "a";
const B = "b";
const OLD = {};
const NEW = {};

function traced(): {
  readonly trace: InteractionTrace;
  readonly facts: readonly SessionFact[];
  lines(): readonly string[];
} {
  const facts: SessionFact[] = [];
  const trace = createInteractionTrace({
    source: "session",
    observe: (fact: SessionFact): void => {
      facts.push(fact);
    },
  });
  trace.bind(OLD, "old");
  return {
    trace,
    facts,
    lines: () =>
      facts.map((fact) => {
        const words: readonly unknown[] = [
          fact.kind,
          fact.status,
          "input" in fact && typeof fact.input === "string" && fact.input,
          "outcome" in fact && fact.outcome,
          `g${fact.generation ?? "-"}`,
        ];
        return words.filter((word) => typeof word === "string").join(" ");
      }),
  };
}

function given(trace: InteractionTrace, input: string, connection: object): void {
  trace.dispatch(connection, [input]);
  trace.openTurn(connection, input);
}

function released(): ReturnType<typeof traced> {
  const scene = traced();
  scene.trace.admit(A, { origin: "desktop", isAnonymous: false });
  given(scene.trace, A, OLD);
  scene.trace.release(OLD);
  return scene;
}

const OPEN = ["generation bound g1", "input admitted a g-", "input dispatched a g1", "turn opened g1"];

test("an unpaired tool result is display only and a retired connection cannot display it again", () => {
  const { trace, facts } = traced();
  const report = { kind: "tool-result", call: "c", text: "ok", isError: false, isUnpaired: true } as const;
  trace.turnOutput(OLD, report);
  trace.release(OLD);
  trace.bind(NEW, "new");
  trace.openTurn(NEW, null);
  trace.turnOutput(NEW, { kind: "tool", call: "c", tool: "Bash", title: undefined, input: {} });
  trace.turnOutput(OLD, report);
  trace.turnOutput(NEW, { ...report, isUnpaired: false });
  expect(facts.filter((fact) => fact.kind === "toolReport" || fact.kind === "tool")).toMatchObject([
    { kind: "toolReport", status: "shown", call: "c", generation: 1 },
    { kind: "tool", status: "started", call: "c_g2", generation: 2 },
    { kind: "tool", status: "ended", call: "c_g2", generation: 2, outcome: "ok" },
  ]);
});

test("the turn stays open until the bridge says how it ended, and the connection is retired with it", () => {
  const { trace, lines } = released();
  expect(lines()).toEqual(OPEN);
  trace.endTurn(OLD, { opener: A, outcome: "requeued", stopReason: undefined });
  const back = [...OPEN, "input requeued a g1", "turn ended requeued g1", "generation retired g1"];
  expect(lines()).toEqual(back);
  // Said again, by whoever sees the loss next, it is news of nothing.
  trace.endTurn(OLD, { opener: A, outcome: "lost", stopReason: undefined });
  trace.release(OLD);
  trace.retire(OLD);
  expect(lines()).toEqual(back);
  trace.bind(NEW, "new");
  given(trace, A, NEW);
  trace.endTurn(OLD, { opener: A, outcome: "lost", stopReason: undefined });
  expect(lines().slice(back.length)).toEqual([
    "generation bound g2",
    "input dispatched a g2",
    "turn opened g2",
  ]);
});

test("nothing the lost connection still says reaches the open turn, nor a message of another turn", () => {
  const { trace, lines } = released();
  trace.admit(B, { origin: "desktop", isAnonymous: false });
  const before = lines();
  trace.turnOutput(OLD, { kind: "text", text: "late" });
  trace.turnOutput(OLD, { kind: "tool", call: "c1", tool: "Bash", title: undefined, input: {} });
  trace.openPrompt(OLD, {
    prompt: "p1",
    native: "1",
    ask: "permission",
    call: "c1",
    tool: "Bash",
    title: undefined,
    input: {},
  });
  trace.dispatch(OLD, [B]);
  trace.openTurn(OLD, B);
  trace.endTurn(OLD, { opener: B, outcome: "succeeded", stopReason: undefined });
  expect(lines()).toEqual(before);
});

test("what shows that agy read the message still counts, as the bridge may see it after the loss", () => {
  const { trace, lines } = released();
  trace.confirm(OLD, { input: A, evidence: "read" });
  trace.endTurn(OLD, { opener: A, outcome: "succeeded", stopReason: "end_turn" });
  expect(lines().slice(OPEN.length)).toEqual([
    "input entered a g1",
    "turn ended succeeded g1",
    "generation retired g1",
  ]);
});

test("an exact read after the result retires the retry only on the connection that still owns it", () => {
  function stopped(): ReturnType<typeof traced> {
    const scene = traced();
    given(scene.trace, A, OLD);
    scene.trace.dispatch(OLD, [B]);
    scene.trace.requeue(B, "let go unread");
    scene.trace.endTurn(OLD, { opener: A, outcome: "interrupted", stopReason: "cancelled" });
    return scene;
  }
  const same = stopped();
  const before = same.lines();
  same.trace.confirm(OLD, { input: B, evidence: "protocol" });
  expect(same.lines()).toEqual(before);
  same.trace.confirm(OLD, { input: B, evidence: "read" });
  same.trace.confirm(OLD, { input: B, evidence: "read" });
  expect(same.lines()).toEqual([...before, "input withdrawn b g1"]);

  const next = stopped();
  next.trace.bind(NEW, "new");
  const replaced = next.lines();
  next.trace.confirm(OLD, { input: B, evidence: "read" });
  next.trace.confirm(NEW, { input: B, evidence: "read" });
  expect(next.lines()).toEqual(replaced);
  given(next.trace, B, NEW);
  next.trace.confirm(OLD, { input: B, evidence: "read" });
  expect(next.lines().at(-1)).toBe("turn opened g2");
  next.trace.confirm(NEW, { input: B, evidence: "read" });
  expect(next.lines().at(-1)).toBe("input entered b g2");
});

test("a turn the bridge never says the end of is lost, once another connection opens or the session ends", () => {
  const lost = ["input uncertain a g1", "turn ended lost g1", "generation retired g1"];
  const reopened = released();
  reopened.trace.bind(NEW, "new");
  expect(reopened.lines().slice(OPEN.length)).toEqual([...lost, "generation bound g2"]);
  const closed = released();
  closed.trace.retire(OLD);
  expect(closed.lines().slice(OPEN.length)).toEqual(lost);
});

test("a message agy read into the lost turn, given back with it, is no part of what that turn ran", () => {
  const joinedOf = (isGivenBack: boolean): unknown => {
    const { trace, facts } = traced();
    given(trace, A, OLD);
    trace.dispatch(OLD, [B]);
    trace.confirm(OLD, { input: B, evidence: "read" });
    trace.release(OLD);
    if (isGivenBack) {
      trace.requeue(B, "to be given again");
    }
    trace.endTurn(OLD, { opener: A, outcome: "requeued", stopReason: undefined });
    const end = facts.find((fact) => fact.kind === "turn" && fact.status === "ended");
    return end !== undefined && "contributors" in end && end.contributors;
  };
  expect(joinedOf(true)).toEqual([]);
  expect(joinedOf(false)).toEqual([{ input: B, evidence: "read" }]);
});

test("a turn agy began itself has nobody to give back to, and is lost with its connection", () => {
  const { trace, lines } = traced();
  trace.openTurn(OLD, null);
  trace.release(OLD);
  expect(lines()).toEqual([
    "generation bound g1",
    "turn opened g1",
    "turn ended lost g1",
    "generation retired g1",
  ]);
});
