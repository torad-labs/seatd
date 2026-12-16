import { resultOf, type Trace } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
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

/**
 * Message `uuid` opened a turn whose prompt `agy` refused at the door, a refusal the translator read only after it had
 * steered another message into the turn, and the turn ended as a success (#89). The prompt judged is the message's
 * last, the one that opened the turn its result ends; an earlier one may have been refused and given again.
 */
function isOpenerRefusedAfterSteer(trace: Trace, uuid: string | undefined): boolean {
  const given = trace.findLastIndex((event) => event.kind === "prompt" && event.message === uuid);
  const opener = trace[given];
  if (opener?.kind !== "prompt") {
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

/** The errors Desktop's permission-mode changes were answered with, each where its answer sits in the trace. */
function modeErrorsOf(trace: Trace): readonly { readonly at: number; readonly error: string }[] {
  const modeIds = new Set<string>();
  const errors: { readonly at: number; readonly error: string }[] = [];
  for (const [at, event] of trace.entries()) {
    if (event.kind === "control" && stringField(event.request, "subtype") === "set_permission_mode") {
      modeIds.add(event.id);
    }
    if (event.kind === "frame") {
      const answered = answeredErrorOf(event.line);
      if (answered !== undefined && modeIds.has(answered.id)) {
        errors.push({ at, error: answered.error });
      }
    }
  }
  return errors;
}

/** Whether launch `launch` was still running at `at`: nothing closed it and it had not exited. */
function isRunningAt(trace: Trace, launch: number, at: number): boolean {
  return !trace
    .slice(0, at)
    .some((event) => (event.kind === "closed" || event.kind === "exited") && event.launch === launch);
}

/**
 * Message `uuid` was failed with the error a permission-mode change was answered with, though an `agy` took its model
 * after that answer and still ran when the message's result was written: the mode change's failed revive, not `agy`,
 * failed the message. An open that took its model and then failed closed its launch, so it does not count.
 */
function isFailedAfterModeRevive(trace: Trace, uuid: string | undefined): boolean {
  const result = messageResultOf(trace, uuid);
  const closing = trace[result?.at ?? -1];
  if (result?.isError !== true || closing?.kind !== "frame") {
    return false;
  }
  const said = stringField(closing.line, "result") ?? "";
  return modeErrorsOf(trace).some(
    (mode) =>
      mode.at < result.at &&
      said.includes(mode.error) &&
      trace
        .slice(mode.at, result.at)
        .some(
          (event) =>
            event.kind === "config" &&
            event.option === "model" &&
            event.refusal === undefined &&
            isRunningAt(trace, event.launch, result.at),
        ),
  );
}

/** The request a `control_response` frame answered with an error, and that error. */
function answeredErrorOf(line: JsonRecord): { readonly id: string; readonly error: string } | undefined {
  const response = recordField(line, "response");
  const id = stringField(response, "request_id");
  const error = stringField(response, "error");
  if (stringField(response, "subtype") !== "error" || id === undefined || error === undefined) {
    return undefined;
  }
  return { id, error };
}

export {
  isCancelledAsSuccess,
  isFailedAfterModeRevive,
  isOpenerRefusedAfterSteer,
  isOpenerResentOverSteer,
  isSteerLostToRelaunch,
};
