import { resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { type PromptFacts, type PromptGiven, promptFactsOf } from "./_acp-session-model-conditions.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * Conditions for turn summaries the translator writes after an `agy` answers or lets go of prompts in an order the
 * checker records as separate turns (`_acp-session-model-conditions.ts` holds the others).
 */

function spanOf(trace: Trace, own: PromptGiven): readonly TraceEvent[] {
  const given = trace.findIndex((event) => event.kind === "prompt" && event.prompt === own.prompt);
  const ended = trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === own.prompt);
  return trace.slice(given, ended);
}

function isCancelledByTranslator(trace: Trace, own: PromptGiven): boolean {
  return spanOf(trace, own).some((event) => event.kind === "cancel" && event.launch === own.launch);
}

function isReadBeforeEnd(trace: Trace, own: PromptGiven): boolean {
  return spanOf(trace, own).some((event) => event.kind === "read" && event.prompt === own.prompt);
}

function promptAtOf(trace: Trace, prompt: number): number {
  return trace.findIndex((event) => event.kind === "prompt" && event.prompt === prompt);
}

function hasResultBetween(trace: Trace, from: number, to: number): boolean {
  return trace.slice(from, to).some((event) => event.kind === "frame" && resultOf(event.line) !== undefined);
}

/** Whether the turn from `own` through `cancelled` goes on to a `done` prompt with no result in between. */
function hasDoneInSameTurn(
  trace: Trace,
  facts: PromptFacts,
  own: PromptGiven,
  cancelled: PromptGiven,
): boolean {
  const start = promptAtOf(trace, own.prompt);
  return facts.prompts.some(
    (later) =>
      later.launch === cancelled.launch &&
      later.prompt > cancelled.prompt &&
      facts.endings.get(later.prompt) === "done" &&
      !hasResultBetween(trace, start, endAtOf(trace, later.prompt)),
  );
}

/**
 * Message `uuid` was steered in a prompt `agy` answered `done` as a newer steer came (the `steer_done` variant), with
 * no read of it seen; a later prompt to the same `agy` then ended cancelled on its own (no translator
 * `session/cancel`), and `agy` finished another prompt after that. Main gives the message once, showing it at that
 * finish, as it does for a message whose own prompt `agy` cancelled by itself (`isLetGoByOwnCancel`): whether `agy`
 * acted on it is not known, and giving it again could run it twice.
 */
function isLetGoBySteerDoneThenOwnCancel(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  return facts.prompts.some(
    (own) =>
      own.message === uuid &&
      facts.endings.get(own.prompt) === "done" &&
      !isReadBeforeEnd(trace, own) &&
      !isCancelledByTranslator(trace, own) &&
      facts.prompts.some(
        (cancelled) =>
          cancelled.launch === own.launch &&
          cancelled.prompt > own.prompt &&
          facts.endings.get(cancelled.prompt) === "cancelled" &&
          !isReadBeforeEnd(trace, cancelled) &&
          !isCancelledByTranslator(trace, cancelled) &&
          hasDoneInSameTurn(trace, facts, own, cancelled),
      ),
  );
}

function successResultOf(line: JsonRecord): string | undefined {
  const result = resultOf(line);
  if (result === undefined || result.uuid === null || result.isError) {
    return undefined;
  }
  return result.uuid;
}

function hasSuccessResultFor(trace: Trace, message: string): boolean {
  return trace.some((event) => event.kind === "frame" && successResultOf(event.line) === message);
}

function endAtOf(trace: Trace, prompt: number): number {
  return trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === prompt);
}

interface LateOwn {
  readonly trace: Trace;
  readonly facts: PromptFacts;
  readonly own: PromptGiven;
  readonly opener: string;
  readonly at: number;
}

/** With steer_done the opener ends as the next steer arrives. That steer can be the one cancelled. */
function isCancelledBeforeRetry(input: LateOwn, retry: PromptGiven): boolean {
  const { trace, facts, own } = input;
  if (facts.read.has(own.prompt) || isCancelledByTranslator(trace, own)) {
    return false;
  }
  const ending = facts.endings.get(own.prompt);
  if (ending === "cancelled") {
    return endAtOf(trace, own.prompt) < input.at;
  }
  // A steer can itself have been re-given and superseded. Only the first prompt of this turn
  // can name the result, never a later one that also ended done before the cancellation.
  const previous = facts.prompts.findLast((p) => p.launch === own.launch && p.prompt < own.prompt);
  if (
    previous !== undefined &&
    !hasResultBetween(trace, promptAtOf(trace, previous.prompt), promptAtOf(trace, own.prompt))
  ) {
    return false;
  }
  const before = promptAtOf(trace, retry.prompt);
  return (
    ending === "done" &&
    facts.prompts.some(
      (given) =>
        given.launch === own.launch &&
        given.prompt > own.prompt &&
        given.prompt < retry.prompt &&
        facts.endings.get(given.prompt) === "cancelled" &&
        !facts.read.has(given.prompt) &&
        !isCancelledByTranslator(trace, given) &&
        endAtOf(trace, own.prompt) < endAtOf(trace, given.prompt) &&
        endAtOf(trace, given.prompt) < before,
    )
  );
}

/** Whether an `agy`, this one or one before it, let go of the opener unread before `own` gave it again. */
function wasGivenBack(facts: PromptFacts, own: PromptGiven, opener: string): boolean {
  return facts.prompts.some(
    (prior) =>
      prior.prompt < own.prompt &&
      prior.message === opener &&
      (facts.endings.get(prior.prompt) === "ended" || facts.endings.get(prior.prompt) === "cancelled") &&
      !facts.read.has(prior.prompt),
  );
}

interface LateSteer {
  readonly message: string;
  readonly done: PromptGiven;
}

function lateSteerOf(facts: PromptFacts, own: PromptGiven): LateSteer | undefined {
  const steered = facts.prompts.find(
    (given) =>
      given.launch === own.launch &&
      given.prompt > own.prompt &&
      given.message !== undefined &&
      given.message !== own.message &&
      facts.endings.get(given.prompt) === "refused",
  );
  if (steered === undefined || steered.message === undefined) {
    return undefined;
  }
  const { message } = steered;
  const done = facts.prompts.find(
    (given) =>
      given.launch === own.launch &&
      given.prompt > steered.prompt &&
      given.message === message &&
      facts.endings.get(given.prompt) === "done",
  );
  if (done === undefined) {
    return undefined;
  }
  return { message, done };
}

interface LateSteerGroup {
  readonly opener: string;
  readonly lateMessage: string;
  readonly donePrompt: number;
  readonly joined: readonly string[];
}

function resultCountIn(trace: Trace, messages: ReadonlySet<string>): number {
  return trace.filter((event) => {
    if (event.kind !== "frame") {
      return false;
    }
    const uuid = resultOf(event.line)?.uuid;
    return uuid !== undefined && uuid !== null && messages.has(uuid);
  }).length;
}

function lateSteerGroupOf(input: LateOwn, opener: string): LateSteerGroup | undefined {
  const { trace, facts, own } = input;
  if (own.message !== opener || !wasGivenBack(facts, own, opener)) {
    return undefined;
  }
  const late = lateSteerOf(facts, own);
  if (
    late === undefined ||
    endAtOf(trace, late.done.prompt) >= input.at ||
    !isCancelledBeforeRetry(input, late.done)
  ) {
    return undefined;
  }
  if (hasResultBetween(trace, promptAtOf(trace, own.prompt), input.at)) {
    return undefined;
  }
  const joined = own.joined ?? [];
  const messages = new Set([opener, late.message, ...joined]);
  if (resultCountIn(trace, messages) !== 1 || hasSuccessResultFor(trace, late.message)) {
    return undefined;
  }
  return { opener, lateMessage: late.message, donePrompt: late.done.prompt, joined };
}

/**
 * After `agy`, this one or one before it, let go of `opener`, that prompt given again or a steer after it was cancelled.
 * A later card close steered a refused steer back into the same turn before it settled: the
 * steer's prompt finished `done`, and the turn ended with `opener`'s success result. The model checker closed the
 * opener's turn when its prompt was cancelled, so it sees the re-given steer's turn as another message's result and its
 * own prompt as a turn that never ended; a message joined with the opener's prompt is seen let go. The translator let
 * the steer join while the turn unwound, and finishing it read everything `agy` held (`watchFinish`, `settleSteersAtTurnEnd`).
 */
/** The validated late-steer group whose success result is the line at `at`, if that frame is one. */
function lateSteerGroupAt(trace: Trace, at: number): LateSteerGroup | undefined {
  const event = trace[at];
  if (event?.kind !== "frame") {
    return undefined;
  }
  const opener = successResultOf(event.line);
  if (opener === undefined) {
    return undefined;
  }
  const facts = promptFactsOf(trace);
  for (const own of facts.prompts) {
    const group = lateSteerGroupOf({ trace, facts, own, opener, at }, opener);
    if (group !== undefined) {
      return group;
    }
  }
  return undefined;
}

function isLateSteerFinishOf(
  trace: Trace,
  at: number,
  open: { readonly opener: string; readonly prompts: readonly { readonly prompt: number }[] } | undefined,
): boolean {
  const group = lateSteerGroupAt(trace, at);
  return (
    open !== undefined &&
    group !== undefined &&
    group.lateMessage === open.opener &&
    open.prompts.every(({ prompt }) => prompt === group.donePrompt)
  );
}

function lateSteerGroupMatches(
  trace: Trace,
  uuid: string | undefined,
  isRole: (group: LateSteerGroup, uuid: string) => boolean,
): boolean {
  if (uuid === undefined) {
    return false;
  }
  return trace.some((event, at) => {
    if (event.kind !== "frame") {
      return false;
    }
    const group = lateSteerGroupAt(trace, at);
    return group !== undefined && isRole(group, uuid);
  });
}

function isLateSteerJoinedUnread(trace: Trace, uuid: string | undefined): boolean {
  return lateSteerGroupMatches(trace, uuid, (group, id) => group.joined.includes(id));
}

export type { LateSteerGroup };
export { isLateSteerFinishOf, isLateSteerJoinedUnread, isLetGoBySteerDoneThenOwnCancel, lateSteerGroupAt };
