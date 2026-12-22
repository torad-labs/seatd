import {
  answeredIdOf,
  echoedOf,
  isOwnRead,
  resultOf,
  type Trace,
  type TraceEvent,
} from "./_acp-model-trace.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation is the known one, each read from a run's trace for the one request or
 * message the violation is about. The same violation about anything else, or in any other state, still fails.
 */

interface PromptGiven {
  readonly launch: number;
  readonly prompt: number;
  readonly message: string | undefined;
  readonly joined?: readonly string[] | undefined;
}

/** The messages a prompt gave: its own, then those joined after it (`takeHeldBehind`). */
function carriedBy(prompt: PromptGiven): readonly (string | undefined)[] {
  return [prompt.message, ...(prompt.joined ?? [])];
}

/** What a run's trace says of `agy`'s prompts: each given, how each ended, which were read, and which `agy`s exited. */
interface PromptFacts {
  readonly prompts: readonly PromptGiven[];
  readonly endings: ReadonlyMap<number, string>;
  /** Prompts `agy` turned away at the door, saying it never took them. */
  readonly atDoor: ReadonlySet<number>;
  /** Each prompt read, with the launch whose `agy` read it: one kept unread is read by a later `agy`. */
  readonly read: ReadonlyMap<number, number>;
  readonly exited: ReadonlySet<number>;
}

function promptFactsOf(trace: Trace): PromptFacts {
  const exited = new Set<number>();
  const read = new Map<number, number>();
  const endings = new Map<number, string>();
  const atDoor = new Set<number>();
  const prompts: PromptGiven[] = [];
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "read") {
      read.set(event.prompt, event.launch);
    } else if (event.kind === "prompt_end") {
      endings.set(event.prompt, event.ending);
      if (event.isAtDoor === true) {
        atDoor.add(event.prompt);
      }
    } else if (event.kind === "prompt") {
      prompts.push(event);
    }
  }
  return { prompts, endings, atDoor, read, exited };
}

type PromptEvent = Extract<TraceEvent, { readonly kind: "prompt" }>;

/**
 * Message `uuid` was given again after another in one prompt, to an `agy` whose transcript then showed a read cut short
 * that fits a copy an `agy` lost before it kept of a prompt carrying a message of that one too (`withUnnamedRead`).
 */
function isCreditedWithLostCopy(trace: Trace, uuid: string | undefined): boolean {
  const prompts = trace.filter((event): event is PromptEvent => event.kind === "prompt");
  const { exited } = promptFactsOf(trace);
  const isCopyRead = (given: PromptEvent, event: TraceEvent): boolean =>
    event.kind === "read" &&
    event.isCut &&
    event.launch === given.launch &&
    prompts.some(
      (kept) =>
        kept.prompt === event.prompt &&
        kept.launch < given.launch &&
        exited.has(kept.launch) &&
        carriedBy(kept).some((message) => carriedBy(given).includes(message)),
    );
  return prompts.some(
    (given) =>
      uuid !== undefined &&
      (given.joined ?? []).includes(uuid) &&
      trace.some((event) => isCopyRead(given, event)),
  );
}

/**
 * The prompts that gave message `uuid` which `agy` answered `cancelled`, unread by that end, with no `session/cancel`
 * the translator sent that launch while the prompt ran (no Stop, no withdrawal, no Send now). A read of such a prompt
 * after that end may be `agy` reading the copy it kept, its own history, and does not say whether it acted on it.
 */
function cancelledByAgyUnread(
  trace: Trace,
  facts: PromptFacts,
  uuid: string | undefined,
): readonly PromptGiven[] {
  const spanOf = (own: PromptGiven): readonly TraceEvent[] => {
    const given = trace.findIndex((event) => event.kind === "prompt" && event.prompt === own.prompt);
    const ended = trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === own.prompt);
    return trace.slice(given, ended);
  };
  const isCancelledByTranslator = (own: PromptGiven): boolean =>
    spanOf(own).some((event) => event.kind === "cancel" && event.launch === own.launch);
  const isReadBeforeEnd = (own: PromptGiven): boolean =>
    spanOf(own).some((event) => event.kind === "read" && event.prompt === own.prompt);
  return facts.prompts.filter(
    (own) =>
      own.message === uuid &&
      facts.endings.get(own.prompt) === "cancelled" &&
      !isReadBeforeEnd(own) &&
      !isCancelledByTranslator(own),
  );
}

/**
 * `agy` let go of message `uuid` by cancelling its prompt on its own (`cancelledByAgyUnread`), and then finished a
 * later prompt on the same launch, as when a question it withdrew had held that later one back.
 */
function isLetGoByOwnCancel(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  return cancelledByAgyUnread(trace, facts, uuid).some((own) =>
    facts.prompts.some(
      (later) =>
        later.launch === own.launch &&
        later.prompt > own.prompt &&
        facts.endings.get(later.prompt) === "done",
    ),
  );
}

/** Whether `event` is a result closing a turn: one naming the message that opened it. */
function isTurnResult(event: TraceEvent): boolean {
  return event.kind === "frame" && (resultOf(event.line)?.uuid ?? null) !== null;
}

/**
 * The result of the turn `own` was given in, and where it is in the trace, when it names that turn's opener: the
 * message of the first prompt since the turn before it ended.
 */
function turnResultOf(
  trace: Trace,
  own: PromptGiven,
): { readonly at: number; readonly isError: boolean } | undefined {
  const givenAt = trace.findIndex((event) => event.kind === "prompt" && event.prompt === own.prompt);
  const before = trace.slice(0, givenAt).findLastIndex(isTurnResult);
  const opener = trace.slice(before + 1).find((event) => event.kind === "prompt");
  const at = trace.findIndex((event, index) => index > givenAt && isTurnResult(event));
  const closing = trace[at];
  if (closing?.kind !== "frame") {
    return undefined;
  }
  const result = resultOf(closing.line);
  if (result === undefined || result.uuid !== opener?.message) {
    return undefined;
  }
  return { at, isError: result.isError };
}

/**
 * `agy` let go of message `uuid` by cancelling its prompt on its own (`cancelledByAgyUnread`), its transcript then
 * showed the same `agy` reading that prompt, Desktop was shown the message at that read, inside the turn it was given
 * in, and that turn ended with an error result, so it does not claim to have done the message.
 */
function isReadAfterOwnCancelThenFailed(trace: Trace, uuid: string | undefined): boolean {
  return cancelledByAgyUnread(trace, promptFactsOf(trace), uuid).some((own) => {
    const readAt = trace.findIndex(
      (event) => event.kind === "read" && event.prompt === own.prompt && event.launch === own.launch,
    );
    const turn = turnResultOf(trace, own);
    if (readAt === -1 || turn === undefined || !turn.isError) {
      return false;
    }
    return trace
      .slice(readAt, turn.at)
      .some((event) => event.kind === "frame" && echoedOf(event.line) === uuid);
  });
}

/**
 * Message `uuid` was given to the same `agy` twice, and that `agy` let go of the later prompt unread by its end, still
 * there, with no read of a prompt of its own seen from the turn end that gave it back (the last prompt end before the
 * later prompt was given) to the later one's end: the translator gives a message to one `agy` again only on new
 * evidence, counting reads from the turn end that gave it back (`givenBack`), so a read before that end, which the give
 * back already answered, is none. A prompt `agy` turned away at the door (`isAtDoor`) it never held: it is neither
 * give, so it neither spends the message nor is the later one spent (`givenBack`, `isGivenBackHere`). One that `agy`
 * let go of by exiting goes to the `agy` started in its place, which was not given it.
 */
function isGivenBackSpent(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  const launchOf = new Map(facts.prompts.map((given) => [given.prompt, given.launch]));
  const textOf = new Map(facts.prompts.map((given) => [given.prompt, carriedBy(given)]));
  const endAt = (prompt: number): number => {
    const at = trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === prompt);
    if (at === -1) {
      return trace.length;
    }
    return at;
  };
  const isReadInTime = (prompt: number): boolean =>
    trace.slice(0, endAt(prompt)).some((event) => event.kind === "read" && event.prompt === prompt);
  const isOwnReadIn = (launch: number, from: number, to: number): boolean =>
    trace
      .slice(from, to)
      .some(
        (event) =>
          event.kind === "read" &&
          event.launch === launch &&
          isOwnRead(event, launchOf, (prompt) => textOf.get(prompt) ?? []),
      );
  const givenBackAt = (prompt: number): number => {
    const given = trace.findIndex((event) => event.kind === "prompt" && event.prompt === prompt);
    return trace.slice(0, given).findLastIndex((event) => event.kind === "prompt_end");
  };
  const mine = facts.prompts.filter(
    (given) => carriedBy(given).includes(uuid) && !facts.atDoor.has(given.prompt),
  );
  return mine.some(
    (later) =>
      !isReadInTime(later.prompt) &&
      facts.endings.get(later.prompt) !== "ended" &&
      !isOwnReadIn(later.launch, givenBackAt(later.prompt), endAt(later.prompt)) &&
      mine.some((earlier) => earlier.launch === later.launch && earlier.prompt < later.prompt),
  );
}

/** A prompt carrying message `uuid` failed after `agy` took it: its request failed, and `agy` read it. */
function isSteerHeldPastFailure(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  return facts.prompts.some(
    (given) =>
      given.message === uuid && facts.endings.get(given.prompt) === "refused" && facts.read.has(given.prompt),
  );
}

/**
 * Desktop's Send now on message `uuid` was answered `applied` before `agy` was first given it: the message was waiting,
 * and goes ahead of the messages still waiting, as one sent at priority "now" does.
 */
function isSentNowAhead(trace: Trace, uuid: string | undefined): boolean {
  const firstGiven = trace.findIndex((event) => event.kind === "prompt" && event.message === uuid);
  const before = trace.slice(0, Math.max(0, firstGiven));
  const asked = new Set<string>();
  for (const event of before) {
    const isSendNow =
      event.kind === "control" &&
      event.request.subtype === "update_queued_message" &&
      event.request.message_uuid === uuid;
    if (isSendNow) {
      asked.add(event.id);
    }
  }
  return before.some(
    (event) =>
      event.kind === "frame" &&
      asked.has(answeredIdOf(event.line) ?? "") &&
      stringField(recordField(recordField(event.line, "response"), "response"), "outcome") === "applied",
  );
}

export type { PromptFacts, PromptGiven };
export {
  carriedBy,
  isCreditedWithLostCopy,
  isGivenBackSpent,
  isLetGoByOwnCancel,
  isReadAfterOwnCancelThenFailed,
  isSentNowAhead,
  isSteerHeldPastFailure,
  promptFactsOf,
};
