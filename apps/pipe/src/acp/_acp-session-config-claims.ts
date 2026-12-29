import { desktopOf } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import type { PickerReply } from "./_acp-session-config-ledger.ts";
import { isReplaced } from "./_acp-session-config-shown.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * No answer to the model picker claims what `agy` refused or does not hold: the rule is stated with the picker's
 * others (`_acp-session-config-checks.ts`).
 */

function appliedOf(reply: PickerReply): {
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly isUltracodeOff: boolean;
} {
  const applied = recordField(reply.body, "applied");
  return {
    model: stringField(applied, "model"),
    effort: stringField(applied, "effort"),
    // agy has no Ultracode: settings say it is not in effect and cannot be turned on.
    isUltracodeOff: applied?.ultracode === false && applied.ultracodeAvailable === false,
  };
}

const CLAIM = "no answer claims a model or an effort agy refused or does not hold";

type UnheldClaim =
  | "a change answered before initialize, which agy then refused"
  | "a change answered while no agy held settings, which agy then refused";

/**
 * `agy` refused the value a change asked for: the last time it was asked for it before the change was answered, or the
 * next time after. An open under way as the change was sent can ask for the same value first, for a choice before it.
 */
function isRefusedWhenAsked(trace: Trace, reply: PickerReply): boolean {
  let option = "effort";
  if (reply.subtype === "set_model") {
    option = "model";
  }
  const isAskedFor = (event: Trace[number]): boolean =>
    event.kind === "config" &&
    event.option === option &&
    (reply.value === event.value || reply.value === desktopOf(event.value));
  const asked =
    trace.slice(reply.sentAt + 1, reply.at).findLast(isAskedFor) ?? trace.slice(reply.at).find(isAskedFor);
  return asked?.kind === "config" && asked.refusal !== undefined;
}

/** A change answered success with no `agy` holding settings: judged by what `agy` does when next asked. */
function unheldClaimOf(trace: Trace, reply: PickerReply): UnheldClaim | undefined {
  // A read names what the session starts agy with, held to the change taken last by `takenShownViolations`.
  if (reply.subtype === "get_settings" || !isRefusedWhenAsked(trace, reply)) {
    return undefined;
  }
  if (reply.isLaunchFlag) {
    return "a change answered before initialize, which agy then refused";
  }
  return "a change answered while no agy held settings, which agy then refused";
}

function claimOf(trace: Trace, reply: PickerReply): string | undefined {
  const { holding } = reply;
  if (holding === undefined) {
    return unheldClaimOf(trace, reply);
  }
  if (reply.subtype === "set_model" && desktopOf(holding.model) !== reply.value) {
    return "a model answered as taken that agy does not hold";
  }
  if (reply.subtype === "effort" && holding.effort !== reply.value) {
    return "an effort answered as taken that agy does not hold";
  }
  const applied = appliedOf(reply);
  if (reply.subtype === "get_settings" && applied.model !== desktopOf(holding.model)) {
    return "settings naming a model agy does not hold";
  }
  if (reply.subtype === "get_settings" && applied.effort !== undefined && applied.effort !== holding.effort) {
    return "settings naming an effort agy does not hold";
  }
  if (reply.subtype === "get_settings" && !applied.isUltracodeOff) {
    return "settings claiming an Ultracode agy cannot run";
  }
  return undefined;
}

/** What `reply`, a success, claims that `agy` refused or does not hold, if anything. */
function falseClaimOf(trace: Trace, replies: readonly PickerReply[], reply: PickerReply): string | undefined {
  if (isReplaced(replies, reply)) {
    return undefined;
  }
  return claimOf(trace, reply);
}

/**
 * Whether success `reply` may be the answer to the earlier copy of its request that `refused` was counted for. Two
 * copies under one id are answered alike but for the outcome, and the later one can be refused at once while the
 * first still waits for its turn's end: the answers then come in the other order than the copies.
 */
function mayAnswerCopyOf(refused: PickerReply, reply: PickerReply): boolean {
  return (
    !refused.isSuccess &&
    refused.id === reply.id &&
    refused.subtype === reply.subtype &&
    refused.value === reply.value &&
    refused.sentAt < reply.sentAt &&
    reply.sentAt < refused.at
  );
}

/** Successes that claim what `agy` does not hold, whichever copy each answers; a refusal trades places with one. */
function claimViolations(trace: Trace, replies: readonly PickerReply[]): readonly Violation[] {
  const traded = new Set<PickerReply>();
  return replies
    .filter((reply) => reply.isSuccess)
    .flatMap((reply) => {
      const subject = falseClaimOf(trace, replies, reply);
      if (subject === undefined) {
        return [];
      }
      const earlier = replies.find(
        (refused) =>
          !traded.has(refused) &&
          mayAnswerCopyOf(refused, reply) &&
          falseClaimOf(trace, replies, { ...reply, sentAt: refused.sentAt }) === undefined,
      );
      if (earlier !== undefined) {
        traded.add(earlier);
        return [];
      }
      return [{ invariant: CLAIM, subject, about: reply.id }];
    });
}

export { claimViolations };
