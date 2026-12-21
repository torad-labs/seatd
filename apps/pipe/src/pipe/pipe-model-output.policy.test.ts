import { expect, test } from "bun:test";
import {
  afterLine,
  type ModelOutputState,
  type ModelReport,
  modelLineOf,
  quietDueAt,
  reportDue,
  turnClosed,
  turnOpened,
} from "./pipe-model-output.policy.ts";

/*
 * The policy's table: a turn's lines, each written at a time, and what the launcher tells the daemon after each, with
 * a grace of 5 s. A step is a line the program wrote, the turn opening or closing, or a look at the clock with
 * nothing written (the launcher's timer firing). Silence is a fact about output: a tool at work is reported as the
 * tool, never as a silent model.
 */

const GRACE_MS = 5000;
const OPENED_AT = 1000;
const WROTE_AT = 3000;

const delta = (parent: string | null = null): string =>
  `{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"\\"type\\":\\"user\\""}},"parent_tool_use_id":${JSON.stringify(parent)}}`;
const toolUse = (id: string, parent: string | null = null): string =>
  `{"type":"assistant","message":{"content":[{"type":"text","text":"running it"},{"type":"tool_use","id":${JSON.stringify(id)},"name":"X"}]},"parent_tool_use_id":${JSON.stringify(parent)}}`;
const toolResult = (id: string, parent: string | null = null): string =>
  `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":${JSON.stringify(id)},"content":"done"}]},"parent_tool_use_id":${JSON.stringify(parent)}}`;
const result = '{"type":"result","subtype":"success","is_error":false}';
const control = '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool"}}';

type Step =
  | { readonly at: number; readonly open: true }
  | { readonly at: number; readonly close: true }
  | { readonly at: number; readonly line: string }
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
    return afterLine(state, modelLineOf(step.line), step.at);
  }
  return state;
}

function play(steps: readonly Step[]): string[] {
  let state = turnClosed();
  let sent: ModelReport | undefined;
  const reports: string[] = [];
  for (const step of steps) {
    state = stateAfter(state, step);
    const due = reportDue(sent, { state, now: step.at, graceMs: GRACE_MS });
    if (due !== undefined) {
      sent = due;
      reports.push(shown(step.at, due));
    }
  }
  return reports;
}

const ROWS: readonly Row[] = [
  {
    name: "a turn that keeps writing costs no report",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: delta() },
      { at: 4000, line: delta() },
      { at: 8000, line: delta() },
      { at: 9000, line: result },
      { at: 9000, close: true },
    ],
    reports: [],
  },
  {
    name: "a model that never answers the turn is quiet from the turn's opening",
    steps: [
      { at: 0, open: true },
      { at: 4999, look: true },
      { at: 5000, look: true },
      { at: 60_000, look: true },
    ],
    reports: ["5000:quiet:model:0:0"],
  },
  {
    name: "output after a quiet clears it, once",
    steps: [
      { at: 0, open: true },
      { at: 2000, line: delta() },
      { at: 7000, look: true },
      { at: 9000, line: delta() },
      { at: 9500, line: delta() },
    ],
    reports: ["7000:quiet:model:0:2000", "9000:flowing"],
  },
  {
    name: "a tool at work is reported as the tool, and its end moves the silence to the model at once",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("t1") },
      { at: 6000, look: true },
      { at: 600_000, line: toolResult("t1") },
      { at: 605_000, look: true },
    ],
    reports: ["6000:quiet:tool:1:1000", "600000:quiet:model:0:600000"],
  },
  {
    name: "a short tool's end inside the grace reports nothing",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("t1") },
      { at: 3000, line: toolResult("t1") },
      { at: 4000, line: delta() },
    ],
    reports: [],
  },
  {
    name: "a subagent writing under its tool is the model at work, and its silence is the model's",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: toolUse("agent") },
      { at: 2000, line: delta("agent") },
      { at: 3000, line: toolUse("inner", "agent") },
      { at: 4000, line: toolResult("inner", "agent") },
      { at: 9000, look: true },
    ],
    reports: ["9000:quiet:model:1:3000"],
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
      { at: 2000, line: delta("agent") },
      { at: 8000, look: true },
    ],
    reports: ["8000:quiet:tool:2:2000"],
  },
  {
    name: "a result, a control request and a tool result nobody opened are not output",
    steps: [
      { at: 0, open: true },
      { at: 1000, line: control },
      { at: 2000, line: toolResult("never-opened") },
      { at: 3000, line: "not json" },
      { at: 5000, look: true },
    ],
    reports: ["5000:quiet:model:0:0"],
  },
  {
    name: "the turn's close clears a pending quiet, and lines after it open nothing",
    steps: [
      { at: 0, open: true },
      { at: 5000, look: true },
      { at: 6000, close: true },
      { at: 7000, line: delta("background-agent") },
      { at: 7000, line: toolUse("late") },
      { at: 60_000, look: true },
    ],
    reports: ["5000:quiet:model:0:0", "6000:flowing"],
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

test.each(ROWS.map((row) => [row.name, row] as const))("a pipe seat's model output: %s", (_name, row) => {
  expect(play(row.steps)).toEqual([...row.reports]);
});

test("the launcher's one timer is due at the grace after the silence began, and never between turns", () => {
  const open = turnOpened(OPENED_AT);
  expect(quietDueAt(open, GRACE_MS)).toBe(OPENED_AT + GRACE_MS);
  expect(quietDueAt(afterLine(open, modelLineOf(delta()), WROTE_AT), GRACE_MS)).toBe(WROTE_AT + GRACE_MS);
  expect(quietDueAt(turnClosed(), GRACE_MS)).toBeUndefined();
});

test("a stream event is read without parsing it whole, its subagent named by its own field", () => {
  expect(modelLineOf(delta())).toEqual({ isOutput: true, under: undefined, started: [], ended: [] });
  expect(modelLineOf(delta("agent"))).toEqual({ isOutput: true, under: "agent", started: [], ended: [] });
  expect(modelLineOf(`${delta().slice(0, 60)}`)).toEqual({
    isOutput: true,
    under: undefined,
    started: [],
    ended: [],
  });
});
