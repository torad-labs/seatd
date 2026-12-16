import type { Trace } from "./_acp-model-trace.ts";
import { isRefusedWhenAsked, type PickerReply, pickerRepliesOf } from "./_acp-session-config-ledger.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conditions under which a known violation of the model picker's invariants is the known one, each read from a
 * run's trace for the one request the violation is about. The same violation about any other request still fails.
 */

function repliesTo(trace: Trace, id: string | undefined): readonly PickerReply[] {
  return pickerRepliesOf(trace).filter((reply) => reply.id === id);
}

/** Request `id` was answered before Desktop's first `initialize`, as a launch flag. */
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

/**
 * Request `id` is a change that joined an open in flight and was answered success though `agy` refused it, or a
 * settings read after one that names the refused value.
 */
function isJoinedOpenClaim(trace: Trace, id: string | undefined): boolean {
  const joined = joinedOpenChanges(trace);
  if (joined.some((reply) => reply.id === id)) {
    return true;
  }
  return repliesTo(trace, id).some((read) => {
    const applied = recordField(read.body, "applied");
    const claimed = [stringField(applied, "model"), stringField(applied, "effort")];
    return (
      read.subtype === "get_settings" &&
      joined.some((change) => change.at < read.at && claimed.includes(change.value))
    );
  });
}

export { isJoinedOpenClaim, isLaunchFlagAnswer, isRefusedAtOpenFor };
