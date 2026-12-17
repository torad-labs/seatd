import { answeredIdOf, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import type { JsonValue } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * A person's message that can join the running turn is given to `agy` before that turn ends, stated from the person's
 * side: nothing that is only waiting for the turn to end holds it. A message can join when, as it arrives:
 * - a Desktop turn is open and the prompt `agy` was last given in it is still running, on an `agy` that has not
 *   exited or been closed;
 * - Desktop has not stopped that turn (a Stop is the turn's end), and `agy` is not waiting on a question it asked;
 * - every message Desktop sent before it has reached `agy`, so it goes in the order sent: a steer `agy` refused at the
 *   door has not, and waits to be given again, as the translator holds it until `agy` can take it;
 * - no change the person made before writing it is still unanswered: of model, effort, permission mode or MCP servers,
 *   which a message written after it is written for;
 * - it was not sent "later", which waits for the turn's end.
 * Any other request Desktop sent, answered or not, holds nothing. The model settles after each operation, so a message
 * that can join reaches `agy` before the next one; the rule asks only that it does before the turn's result.
 */

const INVARIANT: Invariant =
  "a person's message that can join the running turn is given to agy before that turn ends";
/** Requests of `agy`'s that wait on the person: while one is unanswered, `agy` takes no new prompt. */
const QUESTIONS: ReadonlySet<string> = new Set(["session/request_permission", "elicitation/create"]);
/** Changes a message written after them is written for. */
const CHANGES: ReadonlySet<string> = new Set([
  "set_model",
  "apply_flag_settings",
  "set_permission_mode",
  "mcp_set_servers",
  "mcp_reconnect",
]);

interface OpenTurn {
  readonly opener: string;
  lastPrompt: number;
  launch: number;
  isStopped: boolean;
}

interface JoinWalk {
  open: OpenTurn | undefined;
  readonly sent: string[];
  readonly given: Set<string>;
  /** The message each prompt carried, and the opener of the turn it was given in. */
  readonly carried: Map<number, { readonly message: string; readonly opener: string }>;
  readonly ended: Set<number>;
  readonly gone: Set<number>;
  /** Questions `agy` asked and the translator has not answered, by launch and id. */
  readonly questions: string[];
  /** Changes Desktop asked for that are not answered yet, by request id. */
  readonly changes: Set<string>;
  /** Messages that could join the turn as they arrived: each with its turn's opener and where it arrived. */
  readonly joinable: { readonly uuid: string; readonly opener: string; readonly at: number }[];
}

function canJoin(walk: JoinWalk, open: OpenTurn): boolean {
  const isTurnHeld =
    open.isStopped ||
    walk.ended.has(open.lastPrompt) ||
    walk.gone.has(open.launch) ||
    walk.questions.some((key) => key.startsWith(`${open.launch}:`));
  return !isTurnHeld && walk.changes.size === 0 && walk.sent.every((earlier) => walk.given.has(earlier));
}

function onPrompt(walk: JoinWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  if (event.message === undefined) {
    return;
  }
  walk.given.add(event.message);
  if (walk.open === undefined) {
    walk.open = { opener: event.message, lastPrompt: event.prompt, launch: event.launch, isStopped: false };
  } else {
    walk.open.lastPrompt = event.prompt;
    walk.open.launch = event.launch;
  }
  walk.carried.set(event.prompt, { message: event.message, opener: walk.open.opener });
}

/**
 * A steer `agy` refused at the door waits again, unless it was given again since: the messages sent after it wait
 * behind it.
 */
function onRefusedSteer(walk: JoinWalk, event: Extract<TraceEvent, { readonly kind: "prompt_end" }>): void {
  const carried = walk.carried.get(event.prompt);
  if (event.ending !== "refused" || carried === undefined || carried.message === carried.opener) {
    return;
  }
  const isGivenSince = [...walk.carried].some(
    ([prompt, later]) => prompt > event.prompt && later.message === carried.message,
  );
  if (!isGivenSince) {
    walk.given.delete(carried.message);
  }
}

function onControl(walk: JoinWalk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  const subtype = stringField(event.request, "subtype") ?? "";
  if (subtype === "interrupt" && walk.open !== undefined) {
    walk.open.isStopped = true;
  }
  if (CHANGES.has(subtype)) {
    walk.changes.add(event.id);
  }
}

function onFrame(walk: JoinWalk, event: Extract<TraceEvent, { readonly kind: "frame" }>): void {
  walk.changes.delete(answeredIdOf(event.line) ?? "");
  if (walk.open !== undefined && resultOf(event.line)?.uuid === walk.open.opener) {
    walk.open = undefined;
  }
}

function questionKeyOf(launch: number, id: JsonValue): string {
  return `${launch}:${JSON.stringify(id)}`;
}

function onReply(walk: JoinWalk, event: Extract<TraceEvent, { readonly kind: "reply" }>): void {
  const at = walk.questions.indexOf(questionKeyOf(event.launch, event.id));
  if (at >= 0) {
    walk.questions.splice(at, 1);
  }
}

function onEvent(walk: JoinWalk, event: TraceEvent, at: number): void {
  if (event.kind === "user") {
    if (event.priority === undefined && walk.open !== undefined && canJoin(walk, walk.open)) {
      walk.joinable.push({ uuid: event.uuid, opener: walk.open.opener, at });
    }
    walk.sent.push(event.uuid);
  } else if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "prompt_end") {
    walk.ended.add(event.prompt);
    onRefusedSteer(walk, event);
  } else if (event.kind === "exited" || event.kind === "closed") {
    walk.gone.add(event.launch);
  } else if (event.kind === "ask" && QUESTIONS.has(event.method)) {
    walk.questions.push(questionKeyOf(event.launch, event.id));
  } else if (event.kind === "reply") {
    onReply(walk, event);
  } else if (event.kind === "control") {
    onControl(walk, event);
  } else if (event.kind === "frame") {
    onFrame(walk, event);
  }
}

/** Whether the message that arrived at `at` was given to `agy` only after the result of the turn it could join. */
function isHeldOut(trace: Trace, joinable: JoinWalk["joinable"][number]): boolean {
  const after = trace.slice(joinable.at + 1);
  const ended = after.findIndex(
    (event) => event.kind === "frame" && resultOf(event.line)?.uuid === joinable.opener,
  );
  const given = after.findIndex((event) => event.kind === "prompt" && event.message === joinable.uuid);
  return ended >= 0 && (given < 0 || given > ended);
}

/** Each message that could join a turn whose result came before `agy` was given it. */
function joinViolations(trace: Trace): readonly Violation[] {
  const walk: JoinWalk = {
    open: undefined,
    sent: [],
    given: new Set(),
    carried: new Map(),
    ended: new Set(),
    gone: new Set(),
    questions: [],
    changes: new Set(),
    joinable: [],
  };
  for (const [at, event] of trace.entries()) {
    onEvent(walk, event, at);
  }
  return walk.joinable
    .filter((joinable) => isHeldOut(trace, joinable))
    .map(({ uuid }) => ({
      invariant: INVARIANT,
      subject: "a message held out of the turn it could join",
      about: uuid,
    }));
}

export { joinViolations };
