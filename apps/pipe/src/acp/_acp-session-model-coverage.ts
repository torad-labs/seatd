import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import {
  answeredIdOf,
  cancelledCardOf,
  cardIdOf,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * The situations the generated model must reach to be worth its runs, each read from a run's trace: the interleavings
 * where an ordering bug would live. The coverage test counts, over a fixed seed, how many runs reach each one.
 */

const SITUATIONS = [
  "two question cards open at once",
  "an agy request while a Desktop control request is unanswered",
  "a message sent while a turn runs",
  "a message steered into a running turn",
  "a steered message agy refused, given to it again",
  "an opening message agy refused",
  "a turn agy stopped after Desktop's interrupt",
  "a message Desktop was told could not run, agy failing to start",
  "a message Desktop withdrew",
  "a drain that may interrupt",
  "a drain that may not interrupt",
  "a drain answered as interruptible",
  "a drain answered as drained",
  "Desktop's input closing while a turn runs",
  "a turn agy began itself",
  "agy exiting, and a message given to the next agy",
  "a Desktop request id used twice",
  "an agy request id used twice",
] as const;
type Situation = (typeof SITUATIONS)[number];

interface Walk {
  readonly reached: Set<Situation>;
  readonly cards: Set<string>;
  readonly unanswered: Map<string, number>;
  readonly controlIds: Set<string>;
  readonly askIds: Set<string>;
  readonly launchesOf: Map<string, number[]>;
  readonly exited: Set<number>;
  /** Steered messages whose prompt `agy` refused. */
  readonly refusedSteers: Set<string>;
  readonly promptOf: Map<number, string>;
  readonly steeredPrompts: Set<number>;
  isInterrupted: boolean;
  hasStartFailed: boolean;
  openTurn: string | undefined;
}

function onControl(walk: Walk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  if (walk.controlIds.has(event.id)) {
    walk.reached.add("a Desktop request id used twice");
  }
  walk.controlIds.add(event.id);
  walk.unanswered.set(event.id, (walk.unanswered.get(event.id) ?? 0) + 1);
  if (event.request.subtype === "interrupt") {
    walk.isInterrupted = true;
  }
  if (event.request.subtype === TRANSLATOR_DRAIN && event.request.canInterrupt === true) {
    walk.reached.add("a drain that may interrupt");
  } else if (event.request.subtype === TRANSLATOR_DRAIN) {
    walk.reached.add("a drain that may not interrupt");
  }
}

function onFrame(walk: Walk, line: JsonRecord): void {
  const card = cardIdOf(line);
  if (card !== undefined) {
    walk.cards.add(card);
  }
  if (walk.cards.size > 1) {
    walk.reached.add("two question cards open at once");
  }
  walk.cards.delete(cancelledCardOf(line) ?? "");
  const answered = answeredIdOf(line);
  if (answered !== undefined) {
    walk.unanswered.set(answered, (walk.unanswered.get(answered) ?? 0) - 1);
  }
  const body = recordField(recordField(line, "response"), "response");
  if (body?.interruptible === true) {
    walk.reached.add("a drain answered as interruptible");
  } else if (body?.drained === true) {
    walk.reached.add("a drain answered as drained");
  }
  if (withdrawnOf(line) !== undefined) {
    walk.reached.add("a message Desktop withdrew");
  }
  const result = resultOf(line);
  if (result?.uuid === null) {
    walk.reached.add("a turn agy began itself");
  } else if (result !== undefined && result.uuid === walk.openTurn) {
    walk.openTurn = undefined;
  } else if (result?.isError === true && walk.hasStartFailed && !walk.launchesOf.has(result.uuid)) {
    walk.reached.add("a message Desktop was told could not run, agy failing to start");
  }
}

function onPrompt(walk: Walk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const message = event.message ?? "";
  const launches = walk.launchesOf.get(message) ?? [];
  if (launches.some((launch) => launch < event.launch && walk.exited.has(launch))) {
    walk.reached.add("agy exiting, and a message given to the next agy");
  }
  if (walk.refusedSteers.has(message)) {
    walk.reached.add("a steered message agy refused, given to it again");
  }
  walk.launchesOf.set(message, [...launches, event.launch]);
  walk.promptOf.set(event.prompt, message);
  if (walk.openTurn === undefined) {
    walk.openTurn = message;
  } else if (walk.openTurn !== message) {
    walk.reached.add("a message steered into a running turn");
    walk.steeredPrompts.add(event.prompt);
  }
}

function onPromptEnd(walk: Walk, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  const isSteered = walk.steeredPrompts.has(event.prompt);
  if (event.ending === "refused" && isSteered) {
    walk.refusedSteers.add(walk.promptOf.get(event.prompt) ?? "");
  } else if (event.ending === "refused") {
    walk.reached.add("an opening message agy refused");
  } else if (event.ending === "cancelled" && walk.isInterrupted) {
    walk.reached.add("a turn agy stopped after Desktop's interrupt");
  }
}

function askKeyOf(launch: number, id: number): string {
  return [launch, id].join(":");
}

function onAsk(walk: Walk, event: Extract<TraceEvent, { readonly kind: "ask" }>): void {
  const key = askKeyOf(event.launch, event.id);
  if (walk.askIds.has(key)) {
    walk.reached.add("an agy request id used twice");
  }
  walk.askIds.add(key);
  if ([...walk.unanswered.values()].some((count) => count > 0)) {
    walk.reached.add("an agy request while a Desktop control request is unanswered");
  }
}

function onEvent(walk: Walk, event: TraceEvent): void {
  if (event.kind === "control") {
    onControl(walk, event);
  } else if (event.kind === "card_answer") {
    walk.cards.delete(event.id);
  } else if (event.kind === "frame") {
    onFrame(walk, event.line);
  } else if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "prompt_end") {
    onPromptEnd(walk, event);
  } else if (event.kind === "exited") {
    walk.exited.add(event.launch);
  } else if (event.kind === "start_failed") {
    walk.hasStartFailed = true;
  } else if (event.kind === "ask") {
    onAsk(walk, event);
  } else if (event.kind === "user" && walk.openTurn !== undefined) {
    walk.reached.add("a message sent while a turn runs");
  } else if (event.kind === "input_closed" && walk.openTurn !== undefined) {
    walk.reached.add("Desktop's input closing while a turn runs");
  }
}

/** The situations one run reached. */
function situationsOf(trace: Trace): ReadonlySet<Situation> {
  const walk: Walk = {
    reached: new Set(),
    cards: new Set(),
    unanswered: new Map(),
    controlIds: new Set(),
    askIds: new Set(),
    launchesOf: new Map(),
    exited: new Set(),
    refusedSteers: new Set(),
    promptOf: new Map(),
    steeredPrompts: new Set(),
    isInterrupted: false,
    hasStartFailed: false,
    openTurn: undefined,
  };
  for (const event of trace) {
    onEvent(walk, event);
  }
  return walk.reached;
}

export type { Situation };
export { SITUATIONS, situationsOf };
