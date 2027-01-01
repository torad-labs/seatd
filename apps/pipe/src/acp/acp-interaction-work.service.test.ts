import { expect, test } from "bun:test";

import { createInteractionTrace, type InteractionTrace } from "./acp-interaction.service.ts";
import type { SessionFact, TurnOutput } from "./acp-interaction-work.types.ts";

/*
 * What the trace tells of a turn's work: every word as it comes, each call from its start to its one end, each task
 * from the list it first stands in to its one end, and what a turn used once it is known.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const WINDOW = 1000;

/** Each fact as a line a reader can compare. */
function lineOf(fact: SessionFact): string {
  switch (fact.kind) {
    case "said":
      return `${fact.status} "${fact.text}" ${fact.turn}`;
    case "tool":
      if (fact.status === "started") {
        return `call ${fact.call} ${fact.tool} ${fact.turn}`;
      }
      return `call ${fact.call} ${fact.outcome} ${fact.turn}`;
    case "task":
      if (fact.status === "started") {
        return `task ${fact.task} ${fact.work} ${fact.turn ?? "-"} g${fact.generation}`;
      }
      return `task ${fact.task} ${fact.outcome} g${fact.generation}`;
    case "used":
      return `used ${fact.turn} ${fact.error ?? "-"}`;
    default:
      return `${fact.kind} ${fact.status}`;
  }
}

function told(): { readonly trace: InteractionTrace; lines(): readonly string[] } {
  const seen: SessionFact[] = [];
  const trace = createInteractionTrace({
    source: "session",
    observe: (fact: SessionFact): void => {
      seen.push(fact);
    },
  });
  return { trace, lines: () => seen.map(lineOf) };
}

function used(error?: string): TurnOutput {
  const tokens = { input: 1, output: 1, cacheRead: 0, cacheWritten: 0 };
  return {
    kind: "used",
    model: "gem",
    window: WINDOW,
    tokens,
    billed: undefined,
    context: undefined,
    durationMs: 1,
    error,
  };
}

function command(task: string): {
  readonly task: string;
  readonly work: "local_bash";
  readonly title: string;
} {
  return { task, work: "local_bash", title: "sleep" };
}

test("a call without a result is lost with its turn, and what is said of it later changes nothing", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.openTurn(agy, null);
  trace.turnOutput(agy, { kind: "tool", call: "c-1", tool: "Bash", title: undefined, input: {} });
  trace.endTurn(agy, { opener: null, outcome: "succeeded", stopReason: "end_turn" });
  trace.turnOutput(agy, { kind: "tool-result", call: "c-1", text: "late", isError: false });
  trace.turnOutput(agy, { kind: "text", text: "after the turn" });
  expect(lines()).toEqual([
    "generation bound",
    "turn opened",
    "call c-1 Bash turn-1",
    "call c-1 lost turn-1",
    "turn ended",
  ]);
});

test("a task starts with the first list it is in and ends once, told or no longer listed", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-1"), command("t-2")] });
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-1"), command("t-2")] });
  trace.turnOutput(agy, { kind: "task-end", task: "t-1", outcome: "failed", summary: "exit 1" });
  trace.turnOutput(agy, { kind: "tasks", running: [command("t-2")] });
  trace.turnOutput(agy, { kind: "tasks", running: [] });
  trace.endTask({ task: "t-2", outcome: "completed", summary: "" });
  expect(lines()).toEqual([
    "generation bound",
    "task t-1 local_bash - g1",
    "task t-2 local_bash - g1",
    "task t-1 failed g1",
    "task t-2 unreported g1",
  ]);
});

test("a command outlives its connection and a subagent does not", () => {
  const { trace, lines } = told();
  const [first, second] = [{}, {}];
  trace.bind(first, undefined);
  const subagent = { task: "a-1", work: "local_agent", title: "look" } as const;
  trace.turnOutput(first, { kind: "tasks", running: [command("t-1"), subagent] });
  trace.retire(first);
  trace.bind(second, undefined);
  // The new connection is not told yet which commands still run.
  trace.turnOutput(second, { kind: "tasks", running: [] });
  trace.turnOutput(second, { kind: "tasks", running: [command("t-1")] });
  trace.endTask({ task: "t-1", outcome: "stopped", summary: "Stopped" });
  expect(lines().filter((line) => line.startsWith("task"))).toEqual([
    "task t-1 local_bash - g1",
    "task a-1 local_agent - g1",
    "task a-1 unreported g1",
    "task t-1 stopped g2",
  ]);
});

test("what a turn used is told once, also when its connection is gone, and never for a message given back", () => {
  const { trace, lines } = told();
  const agy = {};
  trace.bind(agy, undefined);
  trace.openTurn(agy, A);
  trace.endTurn(agy, { opener: A, outcome: "requeued", stopReason: undefined });
  trace.turnOutput(agy, used("of no turn"));
  trace.openTurn(agy, A);
  trace.retire(agy);
  trace.turnOutput(agy, used("agy exited"));
  trace.turnOutput(agy, used("again"));
  expect(lines().filter((line) => line.startsWith("used"))).toEqual(["used turn-2 agy exited"]);
});
