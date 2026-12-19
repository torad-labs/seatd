import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";
import {
  answeredIdOf,
  cancelledCardOf,
  cardIdOf,
  isAgentWorkFrame,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import { CONFIG_SITUATIONS, configSituationsOf } from "./_acp-session-config-coverage.ts";
import { READ_SITUATIONS, readSituationsOf } from "./_acp-session-read-coverage.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The situations the generated model must reach to be worth its runs, each read from a run's trace: the interleavings
 * where an ordering bug would live. The coverage test counts, over a fixed seed, how many runs reach each one. Each
 * is counted only in the state the invariant it feeds is about. The model picker's are in
 * `_acp-session-config-coverage.ts`, and a steered message's read's in `_acp-session-read-coverage.ts`.
 */

const SITUATIONS = [
  "two question cards open at once",
  "an agy request while a Desktop control request is unanswered",
  "a message sent while a turn runs",
  "a message steered into a running turn",
  "an earlier prompt answered cancelled when a steer is taken",
  "an opening prompt refused after a steer was taken",
  "a steered message agy refused, given to it again",
  "an opening message agy refused",
  "a turn agy stopped after Desktop's interrupt",
  "agy lost holding a turn whose work Desktop was shown",
  "a message Desktop was told could not run, agy failing to start",
  "a message Desktop withdrew",
  "a drain that may interrupt",
  "a drain that may not interrupt",
  "a drain answered as interruptible",
  "a drain answered as drained",
  "a Send now that moved a waiting message",
  "a Send now with nothing left to move",
  "a Send now on a message waiting unsteered while a turn runs",
  "Desktop's input closing while a turn runs",
  "a turn agy began itself",
  "agy exiting, and a message given to the next agy",
  "a Desktop request id used twice",
  "an agy request id used twice",
  ...CONFIG_SITUATIONS,
  ...READ_SITUATIONS,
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
  /** Prompts `agy` holds. */
  readonly openPrompts: number[];
  /** Prompts `agy` held when Desktop interrupted. */
  readonly interruptedPrompts: Set<number>;
  /** How many times `agy` had failed to start when each message was sent. */
  readonly failuresAtSend: Map<string, number>;
  startFailures: number;
  hasTurnShownWork: boolean;
  hasSteerInOpenTurn: boolean;
  lastUpdateKind: string | undefined;
  openTurn: string | undefined;
  /** Messages sent "later" while a turn ran, which wait for its end, until `agy` is given them. */
  readonly unsteered: Set<string>;
}

function onControl(walk: Walk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  if (walk.controlIds.has(event.id)) {
    walk.reached.add("a Desktop request id used twice");
  }
  walk.controlIds.add(event.id);
  walk.unanswered.set(event.id, (walk.unanswered.get(event.id) ?? 0) + 1);
  if (event.request.subtype === "interrupt") {
    for (const prompt of walk.openPrompts) {
      walk.interruptedPrompts.add(prompt);
    }
  }
  const isSendNow = event.request.subtype === "update_queued_message";
  if (
    isSendNow &&
    walk.openTurn !== undefined &&
    walk.unsteered.has(stringField(event.request, "message_uuid") ?? "")
  ) {
    walk.reached.add("a Send now on a message waiting unsteered while a turn runs");
  }
  if (event.request.subtype === TRANSLATOR_DRAIN && event.request.canInterrupt === true) {
    walk.reached.add("a drain that may interrupt");
  } else if (event.request.subtype === TRANSLATOR_DRAIN) {
    walk.reached.add("a drain that may not interrupt");
  }
}

/** What an answer to Desktop says: a drain's answer, or Send now's outcome. */
function onAnswerBody(walk: Walk, body: JsonRecord | undefined): void {
  if (body?.interruptible === true) {
    walk.reached.add("a drain answered as interruptible");
  } else if (body?.drained === true) {
    walk.reached.add("a drain answered as drained");
  } else if (body?.outcome === "applied") {
    walk.reached.add("a Send now that moved a waiting message");
  } else if (body?.outcome === "too_late") {
    walk.reached.add("a Send now with nothing left to move");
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
  onAnswerBody(walk, recordField(recordField(line, "response"), "response"));
  if (withdrawnOf(line) !== undefined) {
    walk.reached.add("a message Desktop withdrew");
  }
  const result = resultOf(line);
  if (result?.uuid === null) {
    walk.reached.add("a turn agy began itself");
  } else if (result !== undefined && result.uuid === walk.openTurn) {
    walk.openTurn = undefined;
    walk.hasSteerInOpenTurn = false;
  } else if (result?.isError === true && isUnstarted(walk, result.uuid)) {
    walk.reached.add("a message Desktop was told could not run, agy failing to start");
  }
  if (walk.openTurn !== undefined && isAgentWorkFrame(line, walk.lastUpdateKind)) {
    walk.hasTurnShownWork = true;
  }
  walk.lastUpdateKind = undefined;
}

/** Message `uuid` never reached `agy`, which failed to start since it was sent. */
function isUnstarted(walk: Walk, uuid: string): boolean {
  return (
    !walk.launchesOf.has(uuid) && walk.startFailures > (walk.failuresAtSend.get(uuid) ?? walk.startFailures)
  );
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
  walk.unsteered.delete(message);
  walk.promptOf.set(event.prompt, message);
  walk.openPrompts.push(event.prompt);
  if (walk.openTurn === undefined) {
    walk.openTurn = message;
    walk.hasTurnShownWork = false;
    walk.hasSteerInOpenTurn = false;
  } else if (walk.openTurn !== message) {
    walk.reached.add("a message steered into a running turn");
    walk.hasSteerInOpenTurn = true;
    walk.steeredPrompts.add(event.prompt);
  }
}

function onPromptEnd(walk: Walk, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  const isSteered = walk.steeredPrompts.has(event.prompt);
  const at = walk.openPrompts.indexOf(event.prompt);
  if (at >= 0) {
    walk.openPrompts.splice(at, 1);
  }
  if (event.ending === "refused" && isSteered) {
    walk.refusedSteers.add(walk.promptOf.get(event.prompt) ?? "");
  } else if (event.ending === "refused") {
    walk.reached.add("an opening message agy refused");
    if (walk.hasSteerInOpenTurn) {
      walk.reached.add("an opening prompt refused after a steer was taken");
    }
  } else if (event.ending === "cancelled" && walk.interruptedPrompts.has(event.prompt)) {
    walk.reached.add("a turn agy stopped after Desktop's interrupt");
  } else if (event.ending === "cancelled" && walk.hasSteerInOpenTurn && walk.openPrompts.length > 0) {
    walk.reached.add("an earlier prompt answered cancelled when a steer is taken");
  } else if (event.ending === "ended" && walk.openTurn !== undefined && walk.hasTurnShownWork) {
    walk.reached.add("agy lost holding a turn whose work Desktop was shown");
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

function onUser(walk: Walk, event: Extract<TraceEvent, { readonly kind: "user" }>): void {
  walk.failuresAtSend.set(event.uuid, walk.startFailures);
  if (walk.openTurn !== undefined) {
    walk.reached.add("a message sent while a turn runs");
  }
  if (walk.openTurn !== undefined && event.priority === "later") {
    walk.unsteered.add(event.uuid);
  }
}

function onEvent(walk: Walk, event: TraceEvent): void {
  if (event.kind === "update") {
    walk.lastUpdateKind = event.update;
  } else if (event.kind !== "frame") {
    walk.lastUpdateKind = undefined;
  }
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
    walk.startFailures += 1;
  } else if (event.kind === "ask") {
    onAsk(walk, event);
  } else if (event.kind === "user") {
    onUser(walk, event);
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
    openPrompts: [],
    interruptedPrompts: new Set(),
    failuresAtSend: new Map(),
    startFailures: 0,
    hasTurnShownWork: false,
    hasSteerInOpenTurn: false,
    lastUpdateKind: undefined,
    openTurn: undefined,
    unsteered: new Set(),
  };
  for (const event of trace) {
    onEvent(walk, event);
  }
  for (const situation of [...configSituationsOf(trace), ...readSituationsOf(trace)]) {
    walk.reached.add(situation);
  }
  return walk.reached;
}

export type { Situation };
export { SITUATIONS, situationsOf };
