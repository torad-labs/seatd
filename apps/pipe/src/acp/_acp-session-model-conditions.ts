import { answeredIdOf, resultOf, type Trace } from "./_acp-model-trace.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation is the known one, each read from a run's trace for the one request or
 * message the violation is about. The same violation about anything else, or in any other state, still fails.
 */

interface PromptGiven {
  readonly launch: number;
  readonly prompt: number;
  readonly message: string | undefined;
}

/** What a run's trace says of `agy`'s prompts: each given, how each ended, which were read, and which `agy`s exited. */
interface PromptFacts {
  readonly prompts: readonly PromptGiven[];
  readonly endings: ReadonlyMap<number, string>;
  /** Each prompt read, with the launch whose `agy` read it: one kept unread is read by a later `agy`. */
  readonly read: ReadonlyMap<number, number>;
  readonly exited: ReadonlySet<number>;
}

function promptFactsOf(trace: Trace): PromptFacts {
  const exited = new Set<number>();
  const read = new Map<number, number>();
  const endings = new Map<number, string>();
  const prompts: PromptGiven[] = [];
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "read") {
      read.set(event.prompt, event.launch);
    } else if (event.kind === "prompt_end") {
      endings.set(event.prompt, event.ending);
    } else if (event.kind === "prompt") {
      prompts.push(event);
    }
  }
  return { prompts, endings, read, exited };
}

/** Whether `agy` on `launch` read a prompt carrying `message`, given to it or kept from the `agy` before it. */
function isReadOn(facts: PromptFacts, launch: number, message: string | undefined): boolean {
  return facts.prompts.some((given) => given.message === message && facts.read.get(given.prompt) === launch);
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

/** Prompt number `prompt` was given before `agy`'s transcript showed any read, so none of its reads could be seen. */
function isGivenUnwatched(trace: Trace, prompt: number): boolean {
  for (const event of trace) {
    if (event.kind === "read") {
      return false;
    }
    if (event.kind === "prompt" && event.prompt === prompt) {
      return true;
    }
  }
  return false;
}

/**
 * Message `uuid` was steered into a turn on an `agy` that read it, or before any read of `agy`'s could be seen, and
 * exited holding its prompt, and only the turn's opening message went to the next `agy` (#87).
 */
function isReadSteerLostToRelaunch(trace: Trace, uuid: string | undefined): boolean {
  const facts = promptFactsOf(trace);
  const isOpenerResent = (steered: PromptGiven): boolean =>
    facts.prompts.some(
      (opener) =>
        opener.launch === steered.launch &&
        opener.prompt < steered.prompt &&
        facts.prompts.some((resent) => resent.message === opener.message && resent.launch > steered.launch),
    );
  return facts.prompts.some(
    (steered) =>
      steered.message === uuid &&
      facts.exited.has(steered.launch) &&
      facts.endings.get(steered.prompt) === "ended" &&
      (isReadOn(facts, steered.launch, uuid) || isGivenUnwatched(trace, steered.prompt)) &&
      !facts.prompts.some((later) => later.message === uuid && later.prompt > steered.prompt) &&
      isOpenerResent(steered),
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

/** Where the last result naming message `uuid` sits, and whether it is an error; none when no result names it. */
function messageResultOf(
  trace: Trace,
  uuid: string | undefined,
): { readonly at: number; readonly isError: boolean } | undefined {
  const at = trace.findLastIndex((event) => event.kind === "frame" && resultOf(event.line)?.uuid === uuid);
  const closing = trace[at];
  if (closing?.kind !== "frame") {
    return undefined;
  }
  return { at, isError: resultOf(closing.line)?.isError === true };
}

/** What `agy` asks that opens a card for the person: a question it waits on, unlike a file read. */
const CARD_METHODS: ReadonlySet<string> = new Set(["session/request_permission", "elicitation/create"]);

/**
 * When prompt `given` went to launch `launch`, that `agy` had asked a question the translator had not read: neither
 * answered it nor showed Desktop anything it asked since. No card was open, so nothing held the message back.
 */
function isQuestionUnreadWhenGiven(trace: Trace, given: number, launch: number): boolean {
  return trace.slice(0, given).some((asked, at) => {
    if (asked.kind !== "ask" || asked.launch !== launch || !CARD_METHODS.has(asked.method)) {
      return false;
    }
    return !trace
      .slice(at + 1, given)
      .some(
        (event) =>
          (event.kind === "reply" && event.launch === launch && event.id === asked.id) ||
          (event.kind === "frame" && stringField(event.line, "type") === "control_request"),
      );
  });
}

/**
 * Message `uuid` opened a turn whose prompt `agy` refused at the door because it had asked a question the translator
 * had not read yet, a refusal the translator read only after it had steered another message into the turn, and the
 * turn ended as a success (#89). The prompt judged is the message's last, the one that opened the turn its result
 * ends; an earlier one may have been refused and given again. With the question read, a card is open and no message
 * starts a turn, so the refusal does not happen.
 */
function isOpenerRefusedOverUnreadQuestion(trace: Trace, uuid: string | undefined): boolean {
  const given = trace.findLastIndex((event) => event.kind === "prompt" && event.message === uuid);
  const opener = trace[given];
  if (opener?.kind !== "prompt" || !isQuestionUnreadWhenGiven(trace, given, opener.launch)) {
    return false;
  }
  const refusedAt = trace.findIndex(
    (event) => event.kind === "prompt_end" && event.prompt === opener.prompt && event.ending === "refused",
  );
  const isSteeredBefore = trace
    .slice(given + 1, refusedAt)
    .some((event) => event.kind === "prompt" && event.launch === opener.launch && event.message !== uuid);
  return refusedAt > given && isSteeredBefore && messageResultOf(trace, uuid)?.isError === false;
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
  isOpenerRefusedOverUnreadQuestion,
  isOpenerResentAfterRead,
  isReadSteerLostToRelaunch,
  isSentNowAhead,
  isSteerHeldPastFailure,
};
