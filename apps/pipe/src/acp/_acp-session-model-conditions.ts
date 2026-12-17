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

/**
 * The turns `agy` exited in before answering a message steered into them, whose opening message was sent to a later
 * `agy` while the steered one never was: each as its steered and its opening message.
 */
function steersLostToRelaunch(
  trace: Trace,
): readonly { readonly steered: string | undefined; readonly opener: string | undefined }[] {
  const exited = new Set<number>();
  const endings = new Map<number, string>();
  const prompts: PromptGiven[] = [];
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "prompt_end") {
      endings.set(event.prompt, event.ending);
    } else if (event.kind === "prompt") {
      prompts.push(event);
    }
  }
  const isGivenLater = (given: PromptGiven): boolean =>
    prompts.some((later) => later.message === given.message && later.prompt > given.prompt);
  const lost = prompts.filter(
    (given) => exited.has(given.launch) && endings.get(given.prompt) === "ended" && !isGivenLater(given),
  );
  return lost.flatMap((steered) =>
    prompts
      .filter(
        (opener) =>
          opener.launch === steered.launch &&
          opener.prompt < steered.prompt &&
          prompts.some((resent) => resent.message === opener.message && resent.launch > steered.launch),
      )
      .map((opener) => ({ steered: steered.message, opener: opener.message })),
  );
}

/** Message `uuid` was steered into a turn `agy` exited in, and only the turn's opening message went to the next `agy`. */
function isSteerLostToRelaunch(trace: Trace, uuid: string | undefined): boolean {
  return steersLostToRelaunch(trace).some((lost) => lost.steered === uuid);
}

/** Message `uuid` opened a turn `agy` exited in, and went to the next `agy` while a message steered into it did not. */
function isOpenerResentOverSteer(trace: Trace, uuid: string | undefined): boolean {
  return steersLostToRelaunch(trace).some((lost) => lost.opener === uuid);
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
  isOpenerResentOverSteer,
  isSentNowAhead,
  isSteerLostToRelaunch,
};
