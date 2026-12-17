import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { answeredIdOf, resultOf, type Trace } from "./_acp-model-trace.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Orderings where Send now's answer once disagreed with what it did, each with what the person must see: Send now's
 * answer, whether the turn it was pressed in ended stopped, and the order `agy` was given the messages in. Their test
 * (`acp-send-now-orderings.service.test.ts`) runs them as they are; the Send now table's test runs them against a
 * table with one row wrong.
 */

const FLAGS: LaunchFlags = { model: OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL, effort: undefined };
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const USER: ModelOp = { kind: "user" };
const SEND_NOW_LATEST: ModelOp = { kind: "send_now", pick: 0 };
const LATER: ModelOp = { kind: "user", priority: "later" };

interface Seen {
  /** The messages in the order Desktop sent them. */
  readonly sent: readonly string[];
  /** Send now's outcomes, in the order answered. */
  readonly outcomes: readonly string[];
  /** Each message `agy` was given, in order, once per time given. */
  readonly given: readonly string[];
  /** The messages whose result said they were stopped. */
  readonly stopped: ReadonlySet<string>;
}

interface SendNowOrdering {
  readonly name: string;
  readonly ops: readonly ModelOp[];
  /** What the person saw, in the shape `expected` gives it. */
  seen(trace: Trace): unknown;
  readonly expected: unknown;
}

interface Walk {
  readonly sent: string[];
  readonly asked: Set<string>;
  readonly outcomes: string[];
  readonly given: string[];
  readonly stopped: Set<string>;
}

/** What a line the translator wrote says: Send now's outcome, or a result that says it was stopped. */
function noteFrame(walk: Walk, line: JsonRecord): void {
  if (walk.asked.has(answeredIdOf(line) ?? "")) {
    walk.outcomes.push(stringField(recordField(recordField(line, "response"), "response"), "outcome") ?? "");
  }
  const result = resultOf(line);
  if (result?.isStopped === true) {
    walk.stopped.add(result.uuid ?? "");
  }
}

function seenIn(trace: Trace): Seen {
  const walk: Walk = { sent: [], asked: new Set(), outcomes: [], given: [], stopped: new Set() };
  for (const event of trace) {
    if (event.kind === "user") {
      walk.sent.push(event.uuid);
    } else if (
      event.kind === "control" &&
      stringField(event.request, "subtype") === "update_queued_message"
    ) {
      walk.asked.add(event.id);
    } else if (event.kind === "prompt" && event.message !== undefined) {
      walk.given.push(event.message);
    } else if (event.kind === "frame") {
      noteFrame(walk, event.line);
    }
  }
  return walk;
}

/** Send now's answers, the messages given in order, and how many stops reached `agy`. */
function answersOrderAndStops(trace: Trace): unknown {
  return { ...answersAndOrder(trace), stops: trace.filter((event) => event.kind === "cancel").length };
}

/** Send now's answers, and the messages given in order, as indexes into those sent. */
function answersAndOrder(trace: Trace): {
  readonly outcomes: readonly string[];
  readonly given: readonly number[];
} {
  const { sent, outcomes, given } = seenIn(trace);
  return { outcomes, given: given.map((message) => sent.indexOf(message)) };
}

/**
 * Send now's answers, the messages given in order, and whether the last message sent reached `agy` only after `agy`
 * was given the last change of effort.
 */
function answersOrderAndEffort(trace: Trace): unknown {
  const { sent } = seenIn(trace);
  const last = sent.at(-1);
  const given = trace.findIndex((event) => event.kind === "prompt" && event.message === last);
  const changed = trace.findLastIndex((event) => event.kind === "config" && event.option === "thought_level");
  return { ...answersAndOrder(trace), isAfterEffort: changed >= 0 && given > changed };
}

const SEND_NOW_ORDERINGS: readonly SendNowOrdering[] = [
  {
    name: "Send now while agy is opened again to be given a lost turn's prompt is applied and stops that turn",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "exit", isPromptFirst: true },
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    seen: (trace: Trace): unknown => {
      const { sent, outcomes, stopped } = seenIn(trace);
      return { outcomes, isFirstStopped: stopped.has(sent[0] ?? "") };
    },
    expected: { outcomes: ["applied"], isFirstStopped: true },
  },
  {
    name: "Send now on a message behind a mode change and a message sent before it is too late and moves nothing",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "mode", mode: "plan" },
      USER,
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
      END_TURN,
    ],
    seen: answersAndOrder,
    expected: { outcomes: ["too_late"], given: [0, 1, 2] },
  },
  {
    name: "Send now on a message behind a mode change and a message sent before it, as agy opens, is too late",
    ops: [
      SLOW_OPEN,
      USER,
      USER,
      { kind: "mode", mode: "default" },
      USER,
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
      END_TURN,
    ],
    seen: answersAndOrder,
    expected: { outcomes: ["too_late"], given: [0, 1, 2] },
  },
  {
    name: "Send now after a Stop while agy opens is applied: the message the Stop reached is ahead of nothing",
    ops: [SLOW_OPEN, USER, USER, { kind: "interrupt" }, USER, SEND_NOW_LATEST, DELIVER, END_TURN],
    seen: answersAndOrder,
    expected: { outcomes: ["applied"], given: [2] },
  },
  {
    name: "Send now on a message waiting only for a mode change, with no turn running, is applied and stops nothing",
    ops: [
      USER,
      END_TURN,
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      USER,
      SEND_NOW_LATEST,
      DELIVER,
      END_TURN,
    ],
    seen: answersAndOrder,
    expected: { outcomes: ["applied"], given: [0, 1] },
  },
  {
    name: "Send now while the message before it is on its way to an opening agy is applied, and that one yields to it",
    ops: [SLOW_OPEN, USER, LATER, SEND_NOW_LATEST, DELIVER, END_TURN, END_TURN],
    seen: answersAndOrder,
    expected: { outcomes: ["applied"], given: [1, 0] },
  },
  {
    name: "Send now while the message before it waits on an MCP change is applied, and stops its turn as it starts",
    ops: [
      USER,
      END_TURN,
      SLOW_OPEN,
      { kind: "control", subtype: "mcp_set_servers" },
      USER,
      LATER,
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    seen: answersOrderAndStops,
    expected: { outcomes: ["applied"], given: [0, 1, 2], stops: 1 },
  },
  {
    name: "Send now behind a mode change, as the message sent before it opens agy, is applied and stops that turn",
    ops: [
      SLOW_OPEN,
      USER,
      { kind: "mode", mode: "default" },
      USER,
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    seen: answersOrderAndStops,
    expected: { outcomes: ["applied"], given: [0, 1], stops: 1 },
  },
  {
    name: "Send now on a message sent after two effort changes, behind one sent for later, is applied and runs after them",
    ops: [
      USER,
      SLOW_OPEN,
      LATER,
      { kind: "effort", level: "medium" },
      { kind: "effort", level: "high" },
      USER,
      SEND_NOW_LATEST,
      DELIVER,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
      END_TURN,
    ],
    seen: answersOrderAndEffort,
    expected: { outcomes: ["applied"], given: [0, 2, 1], isAfterEffort: true },
  },
];

export type { SendNowOrdering };
export { FLAGS as SEND_NOW_ORDERING_FLAGS, SEND_NOW_ORDERINGS };
