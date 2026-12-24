import { expect, test } from "bun:test";
import {
  afterLine,
  type ModelLine,
  type ModelOutputState,
  type ModelReport,
  quietDueAt,
  reportDue,
  turnClosed,
  turnOpened,
} from "./pipe-model-output.policy.ts";

/*
 * The policy's table: a turn's lines, each written at a time and named as the open turn's owner names it, and what the
 * launcher tells the daemon after each, with a grace of 5 s. A step is a line the program wrote, the turn opening or
 * closing, or a look at the clock with nothing written (the launcher's timer firing). Silence is a fact about output:
 * a tool at work is reported as the tool, never as a silent model, and the program's own lines, a retried request to
 * the model among them, never end it.
 */

const GRACE_MS = 5000;
const OPENED_AT = 1000;
const WROTE_AT = 3000;

const output = (under?: string): ModelLine => ({ kind: "output", under, started: [] });
const toolUse = (id: string, under?: string): ModelLine => ({ kind: "output", under, started: [id] });
const toolResult = (id: string, under?: string): ModelLine => ({ kind: "toolResult", under, ended: [id] });
/** Claude Code's `system` `api_retry` line, its API error's message, a `result` or a control request. */
const programOwn: ModelLine = { kind: "other" };
/** A replayed or duplicate line, a user echo marked a replay, or a finished turn's result taken back. */
const history: ModelLine = { kind: "history" };

type Step =
  | { readonly at: number; readonly open: true }
  | { readonly at: number; readonly close: true }
  | { readonly at: number; readonly line: ModelLine }
  | { readonly at: number; readonly look: true };

interface Row {
  readonly name: string;
  readonly steps: readonly Step[];
  /** What was reported, in order, as `at:state[:waitingOn:openTools:sinceAt]`. */
  readonly reports: readonly string[];
}

function shown(at: number, report: ModelReport): string {
  if (report.state === "flowing") {
    return `${at}:flowing`;
  }
  return `${at}:quiet:${report.waitingOn}:${report.openTools}:${report.since}`;
}

function stateAfter(state: ModelOutputState, step: Step): ModelOutputState {
  if ("open" in step) {
    return turnOpened(step.at);
  }
  if ("close" in step) {
    return turnClosed();
  }
  if ("line" in step) {
    return afterLine(state, step.line, step.at);
  }
  return state;
}

const ROWS: readonly Row[] = [
  {
    name: "a turn that keeps writing, including a tool that ends inside the grace, costs no report",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("t1") },
      { at: 3000, line: toolResult("t1") },
      { at: 4000, line: output() },
      { at: 8000, line: output() },
      { at: 9000, line: programOwn },
      { at: 9000, close: true },
    ],
    reports: [],
  },
  {
    name: "a turn that never answers goes quiet once at the grace and stays closed despite late output",
    steps: [
      { at: 0, open: true },
      { at: 4999, look: true },
      { at: 5000, look: true },
      { at: 60_000, look: true },
      { at: 61_000, close: true },
      { at: 62_000, line: output("background-agent") },
      { at: 62_000, line: toolUse("late") },
      { at: 70_000, look: true },
    ],
    reports: ["5000:quiet:model:0:0", "61000:flowing"],
  },
  {
    name: "program retries cannot end the model's silence; its first real output clears it once",
    steps: [
      { at: 0, open: true },
      { at: 2000, line: output() },
      { at: 7000, look: true },
      { at: 8000, line: programOwn },
      { at: 9000, line: programOwn },
      { at: 600_000, look: true },
      { at: 601_000, line: output() },
      { at: 601_500, line: output() },
    ],
    reports: ["7000:quiet:model:0:2000", "601000:flowing"],
  },
  {
    name: "a live tool result, not a replay, moves a pending quiet from tool to model immediately",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("t1") },
      { at: 6000, look: true },
      { at: 7000, line: history },
      { at: 60_000, look: true },
      { at: 600_000, line: toolResult("t1") },
      { at: 605_000, look: true },
    ],
    reports: ["6000:quiet:tool:1:1000", "600000:quiet:model:0:600000"],
  },
  {
    name: "a subagent writing under its tool is the model at work, and its silence is the model's",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("agent") },
      { at: 2000, line: output("agent") },
      { at: 3000, line: toolUse("inner", "agent") },
      { at: 4000, line: toolResult("inner", "agent") },
      { at: 9000, look: true },
    ],
    reports: ["9000:quiet:model:1:3000"],
  },
  {
    name: "program lines, unmatched tool results and an earlier turn's subagent cannot delay the first quiet",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: programOwn },
      { at: 2000, line: toolResult("never-opened") },
      { at: 2000, line: output("earlier-agent") },
      { at: 3000, line: toolUse("inner", "earlier-agent") },
      { at: 5000, look: true },
    ],
    reports: ["5000:quiet:model:0:0"],
  },
  {
    name: "a subagent's own tool results neither end the silence nor close the program's tools",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("agent") },
      { at: 6000, look: true },
      { at: 7000, line: toolResult("agent-inner", "agent") },
    ],
    reports: ["6000:quiet:tool:1:1000", "7000:quiet:model:1:1000"],
  },
  {
    name: "a tool at work beside a subagent keeps the silence the tool's",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("bash") },
      { at: 1000, line: toolUse("agent") },
      { at: 2000, line: output("agent") },
      { at: 8000, look: true },
    ],
    reports: ["8000:quiet:tool:2:2000"],
  },
  {
    name: "a new turn after a quiet one moves the silence's start at once",
    steps: [
      { at: 0, open: true },
      { at: 5000, look: true },
      { at: 6000, open: true },
      { at: 11_000, look: true },
    ],
    reports: ["5000:quiet:model:0:0", "6000:quiet:model:0:6000"],
  },
];

test("the silence clock reports each change of owner or activity exactly once", () => {
  for (const { name, steps, reports } of ROWS) {
    let state = turnClosed();
    let sent: ModelReport | undefined;
    const actual: string[] = [];
    for (const step of steps) {
      state = stateAfter(state, step);
      const tick = { state, now: step.at, graceMs: GRACE_MS };
      const due = reportDue(sent, tick);
      if (due !== undefined) {
        sent = due;
        actual.push(shown(step.at, due));
      }
      // A repeat at the same timestamp cannot send a duplicate, even when the owner just changed.
      expect(reportDue(sent, tick), `${name} at ${step.at}`).toBeUndefined();
    }
    expect(actual, name).toEqual([...reports]);
  }
});

test("the launcher's one timer is due at the grace after the silence began, and never between turns", () => {
  const open = turnOpened(OPENED_AT);
  expect(quietDueAt(open, GRACE_MS)).toBe(OPENED_AT + GRACE_MS);
  expect(quietDueAt(afterLine(open, output(), WROTE_AT), GRACE_MS)).toBe(WROTE_AT + GRACE_MS);
  expect(quietDueAt(turnClosed(), GRACE_MS)).toBeUndefined();
});
