import type { Trace } from "./_acp-model-trace.ts";
import { isRefusedWhenAsked, type PickerReply, pickerRepliesOf } from "./_acp-session-config-ledger.ts";
import { lineAbout, shownModelsOf } from "./_acp-session-config-shown.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation of the model picker's invariants is the known one, each read from a
 * run's trace for the one request the violation is about. The same violation about any other request still fails.
 */

function repliesTo(trace: Trace, id: string | undefined): readonly PickerReply[] {
  return pickerRepliesOf(trace).filter((reply) => reply.id === id);
}

/**
 * Request `id` was sent and answered before Desktop's first `initialize` and before any `agy` was started, as a launch
 * flag. One answered later, while an open was in flight or after one failed, is not.
 */
function isLaunchFlagAnswer(trace: Trace, id: string | undefined): boolean {
  return repliesTo(trace, id).some((reply) => reply.isLaunchFlag && reply.isSuccess);
}

/**
 * Request `id` was answered with an error after `agy` refused `option` at an open the request started: the last
 * refusal between the request and its reply was the open's own request for that option.
 */
function isRefusedAtOpenFor(option: string): (trace: Trace, id: string | undefined) => boolean {
  return (trace: Trace, id: string | undefined): boolean =>
    repliesTo(trace, id).some((reply) => {
      const last = reply.refusals.at(-1);
      return !reply.isSuccess && last?.option === option && last.isAtOpen;
    });
}

/** Changes answered success, sent while an open was in flight, that `agy` refused when that open's resync asked. */
function joinedOpenChanges(trace: Trace): readonly PickerReply[] {
  return pickerRepliesOf(trace).filter(
    (reply) =>
      reply.subtype !== "get_settings" &&
      reply.isSuccess &&
      reply.stand === "open in flight" &&
      isRefusedWhenAsked(trace, reply),
  );
}

/** The option a change sets, as `agy` is asked for it. */
function optionOf(change: PickerReply): "model" | "thought_level" {
  if (change.subtype === "set_model") {
    return "model";
  }
  return "thought_level";
}

/**
 * Whether settings read `read` names the value joined change `change` set, before `agy` next took a value for that
 * option: from then on the session should name what `agy` took, and a stale claim is not this one.
 */
function isReadOfJoined(trace: Trace, read: PickerReply, change: PickerReply): boolean {
  const option = optionOf(change);
  const applied = recordField(read.body, "applied");
  let claimed = stringField(applied, "effort");
  if (option === "model") {
    claimed = stringField(applied, "model");
  }
  const isTakenBetween = trace
    .slice(change.at, read.at)
    .some((event) => event.kind === "config" && event.option === option && event.refusal === undefined);
  return change.at < read.at && claimed === change.value && !isTakenBetween;
}

/**
 * The line `about` names the model of a change that joined an open in flight and was answered success though `agy`
 * refused it, and `agy` took no model between that answer and the line.
 */
function isJoinedOpenShown(trace: Trace, about: string | undefined): boolean {
  const shown = lineAbout(trace, about);
  if (shown === undefined) {
    return false;
  }
  const named = shownModelsOf(shown.line);
  return joinedOpenChanges(trace).some(
    (change) =>
      change.subtype === "set_model" &&
      change.at < shown.at &&
      named.includes(change.value ?? "") &&
      !trace
        .slice(change.at, shown.at)
        .some((event) => event.kind === "config" && event.option === "model" && event.refusal === undefined),
  );
}

/**
 * Request `id` is a change that joined an open in flight and was answered success though `agy` refused it, or a
 * settings read after one that names the refused value, before `agy` next took a value for that option.
 */
function isJoinedOpenClaim(trace: Trace, id: string | undefined): boolean {
  const joined = joinedOpenChanges(trace);
  if (joined.some((reply) => reply.id === id)) {
    return true;
  }
  return repliesTo(trace, id).some(
    (read) => read.subtype === "get_settings" && joined.some((change) => isReadOfJoined(trace, read, change)),
  );
}

export { isJoinedOpenClaim, isJoinedOpenShown, isLaunchFlagAnswer, isRefusedAtOpenFor };
