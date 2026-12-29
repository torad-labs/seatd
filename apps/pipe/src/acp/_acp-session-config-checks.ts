import { START_FAILURE } from "./_acp-model-answers.ts";
import { desktopOf, effortsOf, isOfferedDesktopModel } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { type PickerReply, pickerRepliesOf, type Refusal } from "./_acp-session-config-ledger.ts";
import { heldShownViolations, isReplaced, takenShownViolations } from "./_acp-session-config-shown.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { CLOSED_BEFORE_ANSWER, CLOSED_UNANSWERED } from "./acp-control.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The model picker's invariants, from the side of the person at Desktop's model and effort pickers, each bound to one
 * request or message:
 * - a model `agy`'s roster offers is taken whenever `agy` can be started: its `set_model` is answered success, from
 *   every state of the session (before `initialize`, during an open, a turn running, `agy` exited, an open that
 *   failed), unless `agy` failed to start or exited while opening, or the session closed before it answered, between
 *   the request and its reply. Work in the background is no reason: it goes on, and the model is taken;
 * - what Desktop is shown names the model: the one the running `agy` holds, and once Desktop's choice is taken, that
 *   one until Desktop asks for another (`_acp-session-config-shown.ts`);
 * - no answer claims what `agy` refused or does not hold: a `set_model` or effort change answered success is what
 *   the running `agy` holds when the reply is written, or what a later change asked for before that reply replaced
 *   (changes made as a turn ends are all told after it), and `get_settings` names the model and effort it holds, and
 *   Ultracode off and unavailable, since `agy` has none; with no `agy` running, what the next one starts with. A
 *   change answered while no `agy` holds settings (before `initialize`, when it is a launch flag, or while an open is
 *   in flight) is judged by `agy`'s answer the next time it is asked for that value: refused, the success claimed
 *   what `agy` refused (see the exceptions);
 * - a refused change's error carries the reason: that the running `agy` does not list the model or the effort, which it
 *   is then not asked for, or `agy`'s own: the words of `agy`'s last refusal, between the request and
 *   its reply, of the option changed (or of any, when the open the change started failed on another), or why `agy`
 *   could not start, never a fixed sentence that hides it. An `agy` that exited while opening, or one whose session
 *   closed before its answer reached the translator, gave no reason: the error then says the session closed, in the
 *   words of the change's own handler, or of the close's answer to every request still owed one when each refusal
 *   `agy` gave meanwhile answered another change (a change waiting behind another when the session closed was never
 *   asked of `agy`).
 * A message an effort refusal keeps from running is the flow invariants' case (`_acp-session-flow-checks.ts`).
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

function takenViolations(replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter(
      (reply) =>
        reply.subtype === "set_model" &&
        isOfferedDesktopModel(reply.value) &&
        !reply.isSuccess &&
        !reply.hasStartFailed &&
        !reply.hasDiedOpening &&
        !reply.hasClosedBeforeAnswer,
    )
    .map((reply) => ({
      invariant: "a model agy's roster offers is taken whenever agy can be started",
      subject: `a model agy offers, refused ${reply.stand}`,
      about: reply.id,
    }));
}

const CLAIM = "no answer claims a model or an effort agy refused or does not hold";

type UnheldClaim =
  | "a change answered before initialize, which agy then refused"
  | "a change answered while no agy held settings, which agy then refused";

/** `agy` refused the value a change asked for the next time it was asked for it, from the request on. */
function isRefusedWhenAsked(trace: Trace, reply: PickerReply): boolean {
  let option = "effort";
  if (reply.subtype === "set_model") {
    option = "model";
  }
  const asked = trace.find(
    (event, at) =>
      at > reply.sentAt &&
      event.kind === "config" &&
      event.option === option &&
      (reply.value === event.value || reply.value === desktopOf(event.value)),
  );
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

function claimViolations(trace: Trace, replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter((reply) => reply.isSuccess && !isReplaced(replies, reply))
    .flatMap((reply) => {
      const subject = claimOf(trace, reply);
      if (subject === undefined) {
        return [];
      }
      return [{ invariant: CLAIM, subject, about: reply.id }];
    });
}

/** Whether a refusal came at an open (the open's own request for the option) or from a running `agy`. */
function refusalStage(refusal: Refusal): "at open" | "while running" {
  if (refusal.isAtOpen) {
    return "at open";
  }
  return "while running";
}

/**
 * Whether `refusal` failed an open itself (so any change waiting on that open may carry it): a refused initial effort
 * leaves the open standing (`agy-pipe-runner.service.ts`), so it accounts only for a change asking for that value.
 */
function failsOpen(refusal: Refusal): boolean {
  return refusal.isAtOpen && refusal.option !== "effort";
}

function reasonsFor(reply: PickerReply): readonly Refusal[] {
  const asked = reply.refusals.filter(
    (refusal: Refusal): boolean => reply.value === refusal.value || reply.value === desktopOf(refusal.value),
  );
  if (asked.length > 0) {
    return asked;
  }
  return reply.refusals.filter(failsOpen);
}

/** The refusal a change's error must carry: the last of those that may be its reason. */
function refusalFor(reply: PickerReply): Refusal | undefined {
  return reasonsFor(reply).at(-1);
}

/** Every refusal or failed start while `reply`'s change waited that may have been its own reason. */
function reasonsWhileWaiting(reply: PickerReply): readonly (Refusal | number)[] {
  const refusals = reply.refusals.filter(
    (refusal: Refusal): boolean =>
      failsOpen(refusal) || reply.value === refusal.value || reply.value === desktopOf(refusal.value),
  );
  return [...refusals, ...reply.startFailures];
}

/**
 * Whether `other`'s reply carries `reason` to Desktop: the refusal's words, or why `agy` could not start. A read
 * carries none. `get_settings` asks `agy` to change nothing and is answered from what the session knows, the reason a
 * failed open left among it, so a read that repeats those words accounts for no change's refusal: the change whose
 * reason it repeated is still owed one of its own.
 */
function carries(other: PickerReply, reason: Refusal | number): boolean {
  if (other.subtype === "get_settings") {
    return false;
  }
  if (typeof reason === "number") {
    return other.startFailures.includes(reason) && other.error.includes(START_FAILURE);
  }
  return other.refusals.includes(reason) && other.error.includes(reason.words);
}

/**
 * Whether each of `reasons` is carried by a reply of its own among `others`, no reply carrying two: one reply's words
 * account for one reason, however many changes waited when `agy` gave it. Matched by augmenting paths.
 */
function isEachCarriedOnce(reasons: readonly (Refusal | number)[], others: readonly PickerReply[]): boolean {
  const carrierOf = new Map<PickerReply, number>();
  const place = (at: number, seen: Set<PickerReply>): boolean => {
    const reason = reasons[at];
    const free = others.filter(
      (other: PickerReply): boolean => reason !== undefined && !seen.has(other) && carries(other, reason),
    );
    return free.some((other: PickerReply): boolean => {
      seen.add(other);
      const taken = carrierOf.get(other);
      if (taken !== undefined && !place(taken, seen)) {
        return false;
      }
      carrierOf.set(other, at);
      return true;
    });
  };
  return reasons.every((_reason: Refusal | number, at: number): boolean => place(at, new Set()));
}

function overlapsAny(group: ReadonlySet<PickerReply>, other: PickerReply): boolean {
  return [...group].some(
    (member: PickerReply): boolean => other.sentAt < member.at && member.sentAt < other.at,
  );
}

/** Connected wave of overlapping changes under `reply`'s id (excluding reads); a reuse after drain starts a new wave. */
function overlappingGroupOf(reply: PickerReply, replies: readonly PickerReply[]): readonly PickerReply[] {
  const candidates = replies.filter(
    (other: PickerReply): boolean => other.id === reply.id && other.subtype !== "get_settings",
  );
  const group = new Set<PickerReply>([reply]);
  let hasAdded = true;
  while (hasAdded) {
    hasAdded = false;
    for (const other of candidates) {
      if (!group.has(other) && overlapsAny(group, other)) {
        group.add(other);
        hasAdded = true;
      }
    }
  }
  return [...group];
}

/** Whether the session's close cut `reply`'s change off before `agy` gave a reason for it. */
function isClosedBeforeReason(reply: PickerReply, replies: readonly PickerReply[]): boolean {
  if (!reply.hasClosedBeforeAnswer) {
    return false;
  }
  if (reply.error === CLOSED_BEFORE_ANSWER) {
    return true;
  }
  const others = replies.filter(
    (other: PickerReply): boolean => other !== reply && other.subtype !== "get_settings",
  );
  const reasons = new Set(overlappingGroupOf(reply, replies).flatMap(reasonsWhileWaiting));
  return reply.error === CLOSED_UNANSWERED && isEachCarriedOnce([...reasons], others);
}

/** Whether the running `agy` does not list what the change asks for, and the error says so. */
function isNamedUnlisted(reply: PickerReply): boolean {
  const { holding, value = "", error } = reply;
  if (holding === undefined) {
    return false;
  }
  if (reply.subtype === "set_model") {
    return !isOfferedDesktopModel(value) && error.includes("does not offer the model");
  }
  const efforts = effortsOf(holding.model);
  return !efforts.includes(value) && error.includes(`"${value}"`) && error.includes(efforts.join(", "));
}

/** What a refused change's error leaves out of the reason, if anything. */
function hiddenReasonOf(reply: PickerReply, replies: readonly PickerReply[]): string | undefined {
  const refusal = refusalFor(reply);
  if (reply.hasDiedOpening || isNamedUnlisted(reply) || isClosedBeforeReason(reply, replies)) {
    return undefined;
  }
  if (reply.hasStartFailed) {
    const isNamed =
      reply.error.includes(START_FAILURE) || (refusal !== undefined && reply.error.includes(refusal.words));
    if (isNamed) {
      return undefined;
    }
    return "an error leaving out why agy could not start";
  }
  if (refusal === undefined) {
    return "an error naming no reason of agy's";
  }
  if (!reply.error.includes(refusal.words)) {
    return `an error leaving out agy's refusal of ${refusal.option} ${refusalStage(refusal)}`;
  }
  return undefined;
}

function reasonViolations(replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter((reply) => reply.subtype !== "get_settings" && !reply.isSuccess)
    .flatMap((reply) => {
      const subject = hiddenReasonOf(reply, replies);
      if (subject === undefined) {
        return [];
      }
      return [{ invariant: "a refused change's error carries agy's own reason", subject, about: reply.id }];
    });
}

/** The model picker's invariants over `trace`. */
function configViolations(trace: Trace): readonly Violation[] {
  const replies = pickerRepliesOf(trace);
  return [
    ...takenViolations(replies),
    ...heldShownViolations(trace),
    ...takenShownViolations(trace, replies),
    ...claimViolations(trace, replies),
    ...reasonViolations(replies),
  ];
}

export { configViolations };
