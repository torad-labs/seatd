import { answeredIdOf, isOwnRead, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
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

/** Whether `agy` on `launch` read a prompt carrying `message`, given to it or kept from the `agy` before it. */
function isReadOn(facts: PromptFacts, launch: number, message: string | undefined): boolean {
  return facts.prompts.some(
    (given) => carriedBy(given).includes(message) && facts.read.get(given.prompt) === launch,
  );
}

/**
 * Message `uuid` opened a turn on an `agy` that read it, answered its prompt as a message was steered in after it, and
 * exited before the turn drew anything; and it was then given to a later `agy` again (#87).
 */
function isOpenerResentAfterRead(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  const mine = facts.prompts.filter((given) => given.message === uuid);
  return mine.some(
    (opener) =>
      facts.exited.has(opener.launch) &&
      isReadOn(facts, opener.launch, uuid) &&
      facts.endings.get(opener.prompt) === "done" &&
      facts.prompts.some((steered) => steered.launch === opener.launch && steered.prompt > opener.prompt) &&
      mine.some((resent) => resent.launch > opener.launch),
  );
}

/**
 * Prompt number `prompt` was given before `agy`'s transcript showed any read, or first gave its message to an `agy`
 * whose transcript had shown no read of its own (`isAgyWatched`), so none of its reads could be seen.
 */
function isGivenUnwatched(trace: Trace, prompt: number): boolean {
  let isAnyRead = false;
  const watched = new Set<number>();
  const given = new Set<string | undefined>();
  const launchOf = new Map<number, number>();
  const textOf = new Map<number, readonly (string | undefined)[]>();
  for (const event of trace) {
    if (event.kind === "read") {
      isAnyRead = true;
      if (isOwnRead(event, launchOf, (other) => textOf.get(other) ?? [])) {
        watched.add(event.launch);
      }
    } else if (event.kind === "prompt" && event.prompt === prompt) {
      return !(isAnyRead && (watched.has(event.launch) || given.has(event.message)));
    } else if (event.kind === "prompt") {
      given.add(event.message);
      launchOf.set(event.prompt, event.launch);
      textOf.set(event.prompt, carriedBy(event));
    }
  }
  return false;
}

/**
 * Message `uuid` was steered into a turn, or given after the turn's own message in one prompt, on an `agy` that read
 * it, or before any read of its own could be seen, and exited holding its prompt, and only the turn's opening message
 * went to the next `agy` (#87).
 */
function isReadSteerLostToRelaunch(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  const isOpenerResent = (steered: PromptGiven): boolean =>
    facts.prompts.some(
      (opener) =>
        opener.launch === steered.launch &&
        opener.prompt <= steered.prompt &&
        opener.message !== uuid &&
        facts.prompts.some((resent) => resent.message === opener.message && resent.launch > steered.launch),
    );
  return facts.prompts.some(
    (steered) =>
      carriedBy(steered).includes(uuid) &&
      facts.exited.has(steered.launch) &&
      facts.endings.get(steered.prompt) === "ended" &&
      (isReadOn(facts, steered.launch, uuid) || isGivenUnwatched(trace, steered.prompt)) &&
      !facts.prompts.some((later) => carriedBy(later).includes(uuid) && later.prompt > steered.prompt) &&
      isOpenerResent(steered),
  );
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
 * `agy` answered `cancelled` the prompt that gave message `uuid`, unread by that end, with no `session/cancel` the
 * translator sent that launch while the prompt ran (no Stop, no withdrawal, no Send now), and then finished a later
 * prompt on the same launch, as when a question it withdrew had held that later one back. A read of the prompt after
 * that end is `agy` reading the copy it kept, its own history, and says nothing of whether it acted on the message.
 */
function isLetGoByOwnCancel(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  const spanOf = (own: PromptGiven): readonly TraceEvent[] => {
    const given = trace.findIndex((event) => event.kind === "prompt" && event.prompt === own.prompt);
    const ended = trace.findIndex((event) => event.kind === "prompt_end" && event.prompt === own.prompt);
    return trace.slice(given, ended);
  };
  const isCancelledByTranslator = (own: PromptGiven): boolean =>
    spanOf(own).some((event) => event.kind === "cancel" && event.launch === own.launch);
  const isReadBeforeEnd = (own: PromptGiven): boolean =>
    spanOf(own).some((event) => event.kind === "read" && event.prompt === own.prompt);
  return facts.prompts.some(
    (own) =>
      own.message === uuid &&
      facts.endings.get(own.prompt) === "cancelled" &&
      !isReadBeforeEnd(own) &&
      !isCancelledByTranslator(own) &&
      facts.prompts.some(
        (later) =>
          later.launch === own.launch &&
          later.prompt > own.prompt &&
          facts.endings.get(later.prompt) === "done",
      ),
  );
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

/** The result naming message `uuid` is a success that gives `agy`'s `cancelled` as its stop reason. */
function isCancelledAsSuccess(trace: Trace, uuid: string | undefined): boolean {
  return trace.some(
    (event) =>
      event.kind === "frame" &&
      resultOf(event.line)?.uuid === uuid &&
      event.line.is_error === false &&
      stringField(event.line, "stop_reason") === "cancelled",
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

export {
  isCancelledAsSuccess,
  isCreditedWithLostCopy,
  isGivenBackSpent,
  isLetGoByOwnCancel,
  isOpenerResentAfterRead,
  isReadSteerLostToRelaunch,
  isSentNowAhead,
  isSteerHeldPastFailure,
};
