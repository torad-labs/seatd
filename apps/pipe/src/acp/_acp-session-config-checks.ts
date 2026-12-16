import { desktopOf, isOfferedDesktopModel } from "./_acp-model-config.ts";
import { START_FAILURE } from "./_acp-model-launch.ts";
import { resultOf, type Trace, typeOf, withdrawnOf } from "./_acp-model-trace.ts";
import {
  isRefusedWhenAsked,
  type PickerReply,
  pickerRepliesOf,
  type Refusal,
  startFailureCounter,
} from "./_acp-session-config-ledger.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The model picker's invariants, from the side of the person at Desktop's model and effort pickers, each bound to one
 * request or message:
 * - a model `agy`'s roster offers is taken whenever `agy` can be started: its `set_model` is answered success, from
 *   every state of the session (before `initialize`, during an open, a turn running, `agy` exited, an open that
 *   failed), unless `agy` failed to start, or exited while opening, between the request and its reply;
 * - once a model is taken, what Desktop is shown names it: the session's init and each turn's result name it, until
 *   Desktop asks for another;
 * - no answer claims what `agy` refused or does not hold: a `set_model` or effort change answered success is what
 *   the running `agy` holds when the reply is written, and `get_settings` names the model and effort it holds. A
 *   change answered while no `agy` holds settings (before `initialize`, when it is a launch flag, or while an open is
 *   in flight) is judged by `agy`'s answer the next time it is asked for that value: refused, the success claimed
 *   what `agy` refused (see the exceptions);
 * - a refused change's error carries `agy`'s own reason: the words of `agy`'s last refusal, between the request and
 *   its reply, of the option changed (or of any, when the open the change started failed on another), or why `agy`
 *   could not start, never a fixed sentence that hides it. An `agy` that exited while opening gave no reason;
 * - an effort `agy` refused never keeps a message from running: every message sent after such a refusal reaches
 *   `agy`, unless Desktop withdrew it or `agy` could not be started since it was sent.
 */

function shownModelsOf(line: JsonRecord): readonly string[] {
  if (typeOf(line) === "system" && stringField(line, "subtype") === "init") {
    return [stringField(line, "model") ?? ""];
  }
  if (resultOf(line) !== undefined) {
    return Object.keys(recordField(line, "modelUsage") ?? {});
  }
  return [];
}

function appliedOf(reply: PickerReply): {
  readonly model: string | undefined;
  readonly effort: string | undefined;
} {
  const applied = recordField(reply.body, "applied");
  return { model: stringField(applied, "model"), effort: stringField(applied, "effort") };
}

function takenViolations(replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter(
      (reply) =>
        reply.subtype === "set_model" &&
        isOfferedDesktopModel(reply.value) &&
        !reply.isSuccess &&
        !reply.hasStartFailed &&
        !reply.hasDiedOpening,
    )
    .map((reply) => ({
      invariant: "a model agy's roster offers is taken whenever agy can be started",
      subject: `a model agy offers, refused ${reply.stand}`,
      about: reply.id,
    }));
}

/** The trace span over which a taken model must be the one shown: up to Desktop's next model request or reply. */
function shownSpanOf(trace: Trace, replies: readonly PickerReply[], taken: PickerReply): number | undefined {
  const models = replies.filter((reply) => reply.subtype === "set_model" && reply !== taken);
  const sentBefore = trace
    .slice(0, taken.at)
    .filter(
      (event) => event.kind === "control" && stringField(event.request, "subtype") === "set_model",
    ).length;
  const answeredBefore = models.filter((other) => other.at < taken.at).length;
  // Another model change still pending when this one was answered: what follows may be either's.
  if (sentBefore - 1 > answeredBefore) {
    return undefined;
  }
  const nextRequest = trace.findIndex(
    (event, at) =>
      at > taken.at && event.kind === "control" && stringField(event.request, "subtype") === "set_model",
  );
  const ends = [trace.length, ...models.filter((other) => other.at > taken.at).map((other) => other.at)];
  if (nextRequest >= 0) {
    ends.push(nextRequest);
  }
  return Math.min(...ends);
}

/** Whether something Desktop was shown after model `taken` was answered, and before it asked again, names another. */
function isOtherShown(trace: Trace, replies: readonly PickerReply[], taken: PickerReply): boolean {
  const end = shownSpanOf(trace, replies, taken);
  if (end === undefined) {
    return false;
  }
  const shown = trace.slice(taken.at + 1, end).flatMap((event) => {
    if (event.kind !== "frame") {
      return [];
    }
    return shownModelsOf(event.line);
  });
  const settings = replies.filter(
    (reply) => reply.subtype === "get_settings" && reply.at > taken.at && reply.at < end,
  );
  shown.push(...settings.flatMap((reply) => appliedOf(reply).model ?? []));
  return shown.some((model) => model !== taken.value);
}

function shownViolations(trace: Trace, replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter(
      (reply) => reply.subtype === "set_model" && reply.isSuccess && isOtherShown(trace, replies, reply),
    )
    .map((taken) => ({
      invariant: "once a model is taken, what Desktop is shown names it",
      subject: "a frame naming another model than the one taken",
      about: taken.id,
    }));
}

const CLAIM = "no answer claims a model or an effort agy refused or does not hold";

type UnheldClaim =
  | "settings answered with no agy running"
  | "a change answered before initialize, which agy then refused"
  | "a change answered while no agy held settings, which agy then refused";

/** A change answered success with no `agy` holding settings: judged by what `agy` does when next asked. */
function unheldClaimOf(trace: Trace, reply: PickerReply): UnheldClaim | undefined {
  if (reply.subtype === "get_settings") {
    return "settings answered with no agy running";
  }
  if (!isRefusedWhenAsked(trace, reply)) {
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
  return undefined;
}

function claimViolations(trace: Trace, replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter((reply) => reply.isSuccess)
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
 * The refusal a change's error must carry: `agy`'s last refusal of the value asked for, else of any option at an open
 * (the open the change started failed on another option).
 */
function refusalFor(reply: PickerReply): Refusal | undefined {
  const isAsked = (refusal: Refusal): boolean =>
    reply.value === refusal.value || reply.value === desktopOf(refusal.value);
  return reply.refusals.findLast(isAsked) ?? reply.refusals.findLast((refusal) => refusal.isAtOpen);
}

/** What a refused change's error leaves out of `agy`'s reason, if anything. */
function hiddenReasonOf(reply: PickerReply): string | undefined {
  const refusal = refusalFor(reply);
  if (reply.hasDiedOpening) {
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
      const subject = hiddenReasonOf(reply);
      if (subject === undefined) {
        return [];
      }
      return [{ invariant: "a refused change's error carries agy's own reason", subject, about: reply.id }];
    });
}

/** Messages sent after `agy` refused an effort that never reached it, though `agy` could be started since. */
function blockedMessages(trace: Trace): readonly string[] {
  const after = new Map<string, number>();
  const reached = new Set<string>();
  const countStartFailures = startFailureCounter();
  let startFailures = 0;
  let hasEffortRefusal = false;
  for (const event of trace) {
    startFailures = countStartFailures(event);
    if (event.kind === "config") {
      hasEffortRefusal ||= event.option === "thought_level" && event.refusal !== undefined;
    } else if (event.kind === "user" && hasEffortRefusal) {
      after.set(event.uuid, startFailures);
    } else if (event.kind === "prompt") {
      reached.add(event.message ?? "");
    } else if (event.kind === "frame") {
      reached.add(withdrawnOf(event.line) ?? "");
    }
  }
  return [...after]
    .filter(([uuid, failures]) => !reached.has(uuid) && failures === startFailures)
    .map(([uuid]) => uuid);
}

/** The model picker's invariants over `trace`; the one about messages only once the run is over. */
function configViolations(trace: Trace, options: { readonly isEnd: boolean }): readonly Violation[] {
  const replies = pickerRepliesOf(trace);
  const found = [
    ...takenViolations(replies),
    ...shownViolations(trace, replies),
    ...claimViolations(trace, replies),
    ...reasonViolations(replies),
  ];
  if (options.isEnd) {
    for (const uuid of blockedMessages(trace)) {
      found.push({
        invariant: "an effort agy refused never keeps a message from running",
        subject: "a message that never reached agy after it refused an effort",
        about: uuid,
      });
    }
  }
  return found;
}

export { configViolations };
