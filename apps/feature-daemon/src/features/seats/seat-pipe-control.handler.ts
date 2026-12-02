import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import type {
  PipeControlAnswerQuestionAction,
  PipeControlArguments,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatService, SeatSummary } from "./seat.service.ts";
import { failedSwitch, type SetModelAttempt, switched } from "./seat-pipe-set-model-reply.service.ts";

/*
 * `pipeControl` daemon handler: routes `setModel` preferentially through a sibling Desktop pipe seat's
 * `ccd_session_mgmt.set_session_model` MCP channel (falling over across siblings that could not be reached or did not
 * answer, never retrying an explicit Desktop refusal) and falls back to the target seat's `pipeSetModel` only when no
 * sibling switched it; the whole switch is answered within one budget under the client's wait. A Desktop call that
 * went unanswered may still land, and the answer says so in a field. Routes `answerQuestion` directly to the target
 * pipe seat.
 */

type PipeControlContext = VerbContext<PipeControlVerbPorts>;

interface PipeControlVerbPorts {
  readonly seats: Pick<SeatService, "list" | "isAlive" | "pipes">;
}

interface PipeControlVerbs {
  readonly pipeControl: VerbHandler<PipeControlArguments, VerbReply>;
}

/** Room left for the reply to travel, and for a caller's clock that started before the daemon's. */
const REPLY_MARGIN_MS = 60_000;
/**
 * The whole switch is answered within this, under the client's wait for a reply (`AUTHENTICATED_IDLE_TIMEOUT_MS`,
 * its `REPLY_TIMEOUT_MS`), so a caller never gives up on an attempt that is still going.
 */
const SET_MODEL_BUDGET_MS: number = AUTHENTICATED_IDLE_TIMEOUT_MS - REPLY_MARGIN_MS;

/** Each attempt changes a live session, so none starts once the caller who asked for it is gone. */
function isCallerGone(context: PipeControlContext): boolean {
  return context.connectionLost?.aborted === true;
}

/** Whether another attempt of `kind` still ends in time, `reserveMs` left over for what must come after it. */
function fitsBefore(
  context: PipeControlContext,
  attempt: SetModelAttempt,
  need: { readonly kind: "desktopSetModel" | "pipeSetModel"; readonly reserveMs: number },
): boolean {
  const { inputs } = context.features.seats.pipes;
  return inputs.monotonicMs() + inputs.controlWorstCaseMs(need.kind) + need.reserveMs <= attempt.deadline;
}

async function tryDesktopSiblings(
  context: PipeControlContext,
  attempt: SetModelAttempt,
  route: {
    readonly hostSession: string;
    readonly siblings: readonly SeatSummary[];
    readonly reserveMs: number;
  },
): Promise<VerbReply | undefined> {
  const [candidate, ...rest] = route.siblings;
  if (candidate === undefined) {
    return undefined;
  }
  if (isCallerGone(context)) {
    return failedSwitch(attempt, { reason: "the caller disconnected before the model was switched" });
  }
  if (!fitsBefore(context, attempt, { kind: "desktopSetModel", reserveMs: route.reserveMs })) {
    return undefined;
  }
  const outcome = await context.features.seats.pipes.inputs.offerControl(candidate.seat, {
    kind: "desktopSetModel",
    hostSession: route.hostSession,
    model: attempt.model,
  });
  if (outcome.ok) {
    return switched(attempt, { via: "desktop", note: outcome.note });
  }
  if (outcome.errorKind === "uncertain") {
    attempt.unanswered.push(candidate.seat);
  } else if (outcome.errorKind !== "transport") {
    return failedSwitch(attempt, { reason: outcome.reason });
  }
  return tryDesktopSiblings(context, attempt, { ...route, siblings: rest });
}

function siblingsOf(context: PipeControlContext, target: SeatSummary): readonly SeatSummary[] {
  const { inputs } = context.features.seats.pipes;
  return context.features.seats
    .list()
    .filter(
      (candidate) =>
        !candidate.hasExited &&
        candidate.isPipe &&
        candidate.seat !== target.seat &&
        candidate.hostSession !== undefined &&
        candidate.hostSession !== target.hostSession &&
        inputs.hasCapability(candidate.seat, "desktop-set-model"),
    );
}

async function runSetModel(
  context: PipeControlContext,
  target: SeatSummary,
  options: { readonly model: string; readonly shouldReportUncertain: true | undefined },
): Promise<VerbReply> {
  const { inputs } = context.features.seats.pipes;
  const attempt: SetModelAttempt = {
    seat: target.seat,
    model: options.model,
    deadline: inputs.monotonicMs() + SET_MODEL_BUDGET_MS,
    shouldReportUncertain: options.shouldReportUncertain,
    unanswered: [],
  };
  if (target.hostSession !== undefined) {
    let reserveMs = 0;
    if (inputs.hasCapability(target.seat, "pipe-set-model")) {
      reserveMs = inputs.controlWorstCaseMs("pipeSetModel");
    }
    const viaDesktop = await tryDesktopSiblings(context, attempt, {
      hostSession: target.hostSession,
      siblings: siblingsOf(context, target),
      reserveMs,
    });
    if (viaDesktop !== undefined) {
      return viaDesktop;
    }
  }
  if (!inputs.hasCapability(target.seat, "pipe-set-model")) {
    const reason = `pipe seat ${target.seat} launcher does not advertise pipe-set-model and no sibling Desktop pipe seat with desktop-set-model is available`;
    return failedSwitch(attempt, { reason, settled: "unsupported" });
  }
  if (isCallerGone(context)) {
    return failedSwitch(attempt, { reason: "the caller disconnected before the model was switched" });
  }
  const outcome = await inputs.offerControl(target.seat, { kind: "pipeSetModel", model: options.model });
  if (outcome.ok) {
    return switched(attempt, { via: "pipe", note: outcome.note });
  }
  return failedSwitch(attempt, outcome);
}

async function runAnswerQuestion(
  context: PipeControlContext,
  target: SeatSummary,
  options: {
    readonly action: PipeControlAnswerQuestionAction;
    readonly shouldReportUncertain: true | undefined;
  },
): Promise<VerbReply> {
  const { action, shouldReportUncertain } = options;
  const { inputs } = context.features.seats.pipes;
  if (!inputs.hasCapability(target.seat, "answer-question")) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "answerQuestion",
        status: "unsupported",
        reason: `pipe seat ${target.seat} launcher does not advertise answer-question`,
      }),
    };
  }
  const outcome = await inputs.offerControl(target.seat, {
    kind: "answerQuestion",
    ...(action.toolUseId !== undefined && { toolUseId: action.toolUseId }),
    ...(action.answers !== undefined && { answers: action.answers }),
    ...(action.annotations !== undefined && { annotations: action.annotations }),
    ...(action.deny === true && { deny: true }),
    ...(action.message !== undefined && { message: action.message }),
  });
  if (outcome.ok && outcome.requestId !== undefined && outcome.behavior !== undefined) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "answerQuestion",
        status: "answered",
        requestId: outcome.requestId,
        toolUseId: outcome.toolUseId ?? "",
        behavior: outcome.behavior,
      }),
    };
  }
  if (
    !outcome.ok &&
    (outcome.errorKind === "not-pending" || (shouldReportUncertain && outcome.errorKind === "uncertain"))
  ) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "answerQuestion",
        status: outcome.errorKind,
        reason: outcome.reason,
      }),
    };
  }
  if (!outcome.ok) {
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: outcome.reason } };
  }
  return {
    kind: "refused",
    failure: { code: "BACKEND_DENIED", reason: "launcher returned incomplete answerQuestion outcome" },
  };
}

function runPipeControl(context: PipeControlContext, args: PipeControlArguments): Promise<VerbReply> {
  const parsedSeat = parseSeatName(args.seat);
  if (!parsedSeat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const seat = parsedSeat.value;
  const target = context.features.seats.list().find((row) => row.seat === seat);
  if (target === undefined || target.hasExited || !context.features.seats.isAlive(seat)) {
    return Promise.resolve({
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: `seat ${seat} is not running` },
    });
  }
  if (!target.isPipe) {
    return Promise.resolve({
      kind: "reply",
      result: pipeControlResultOf({
        seat,
        kind: args.action.kind,
        status: "unsupported",
        reason: `seat ${seat} is not a pipe seat`,
      }),
    });
  }
  if (args.action.kind === "setModel") {
    return runSetModel(context, target, {
      model: args.action.model,
      shouldReportUncertain: args.shouldReportUncertain,
    });
  }
  return runAnswerQuestion(context, target, {
    action: args.action,
    shouldReportUncertain: args.shouldReportUncertain,
  });
}

function pipeControlVerbs(features: PipeControlVerbPorts): PipeControlVerbs {
  return { pipeControl: handlerOf(features, { run: runPipeControl }) };
}

export type { PipeControlVerbPorts, PipeControlVerbs };
export { pipeControlVerbs };
