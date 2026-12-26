import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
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
import {
  effortSet,
  failedSwitch,
  type SetEffortAttempt,
  type SetModelAttempt,
  switched,
} from "./seat-pipe-set-model-reply.service.ts";

/* A command belongs to one live seat. A Desktop refusal or lost reply never authorizes a second switch. */

type PipeControlContext = VerbContext<PipeControlVerbPorts>;

interface PipeControlVerbPorts {
  readonly seats: Pick<SeatService, "list" | "isAlive" | "pipes">;
}

interface PipeControlVerbs {
  readonly pipeControl: VerbHandler<PipeControlArguments, VerbReply>;
}

async function runSetModel(
  context: PipeControlContext,
  target: SeatSummary,
  options: { readonly model: string; readonly shouldReportUncertain: true | undefined },
): Promise<VerbReply> {
  const { inputs } = context.features.seats.pipes;
  const attempt: SetModelAttempt = { seat: target.seat, ...options };
  if (context.connectionLost?.aborted === true) {
    return failedSwitch(attempt, { reason: "the caller disconnected before the model was switched" });
  }
  if (target.hostSession !== undefined && inputs.hasCapability(target.seat, "desktop-set-model")) {
    const outcome = await inputs.offerControl(target.seat, {
      kind: "desktopSetModel",
      hostSession: "self",
      model: options.model,
    });
    if (!outcome.ok) {
      return failedSwitch(attempt, outcome);
    }
    return switched(attempt, { via: "desktop", note: outcome.note });
  }
  if (!inputs.hasCapability(target.seat, "pipe-set-model")) {
    return failedSwitch(attempt, {
      reason: `pipe seat ${target.seat} launcher does not advertise model switching`,
      settled: "unsupported",
    });
  }
  const outcome = await inputs.offerControl(target.seat, { kind: "pipeSetModel", model: options.model });
  if (!outcome.ok) {
    return failedSwitch(attempt, outcome);
  }
  return switched(attempt, { via: "pipe", note: outcome.note });
}

/**
 * The effort goes to Desktop when the launcher offers Desktop's own session settings, so Desktop keeps it; otherwise
 * to the program alone, which takes effect now and is reverted by whatever Desktop next pushes.
 */
async function runSetEffort(
  context: PipeControlContext,
  target: SeatSummary,
  options: { readonly effort: string; readonly shouldReportUncertain: true | undefined },
): Promise<VerbReply> {
  const { inputs } = context.features.seats.pipes;
  const attempt: SetEffortAttempt = { seat: target.seat, ...options };
  if (context.connectionLost?.aborted === true) {
    return failedSwitch(attempt, { reason: "the caller disconnected before the effort was set" });
  }
  if (target.hostSession !== undefined && inputs.hasCapability(target.seat, "desktop-set-effort")) {
    const outcome = await inputs.offerControl(target.seat, {
      kind: "desktopSetEffort",
      hostSession: "self",
      effort: options.effort,
    });
    if (!outcome.ok) {
      return failedSwitch(attempt, outcome);
    }
    return effortSet(attempt, { via: "desktop", note: outcome.note });
  }
  if (!inputs.hasCapability(target.seat, "pipe-set-effort")) {
    return failedSwitch(attempt, {
      reason: `pipe seat ${target.seat} launcher does not advertise effort control`,
      settled: "unsupported",
    });
  }
  const outcome = await inputs.offerControl(target.seat, {
    kind: "pipeSetEffort",
    effort: options.effort,
  });
  if (!outcome.ok) {
    return failedSwitch(attempt, outcome);
  }
  return effortSet(attempt, { via: "pipe", note: outcome.note });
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

async function runPipeControl(context: PipeControlContext, args: PipeControlArguments): Promise<VerbReply> {
  const parsedSeat = parseSeatName(args.seat);
  if (!parsedSeat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const seat = parsedSeat.value;
  const target = context.features.seats.list().find((row) => row.seat === seat);
  if (target === undefined || target.hasExited || !context.features.seats.isAlive(seat)) {
    return {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: `seat ${seat} is not running` },
    };
  }
  if (!target.isPipe) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat,
        kind: args.action.kind,
        status: "unsupported",
        reason: `seat ${seat} is not a pipe seat`,
      }),
    };
  }
  // What the launcher can do is known only once it asks, as one that is starting or reconnecting soon does.
  const { inputs } = context.features.seats.pipes;
  if (!(await inputs.untilAsking(seat))) {
    if (inputs.quiesced.aborted) {
      return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: REFUSAL_REASON.quiesced } };
    }
    return {
      kind: "refused",
      failure: {
        code: "BACKEND_DENIED",
        reason: `the launcher of pipe seat ${seat} did not ask for input, so nothing was sent to it; try again once the session answers`,
      },
    };
  }
  if (args.action.kind === "setModel") {
    return runSetModel(context, target, {
      model: args.action.model,
      shouldReportUncertain: args.shouldReportUncertain,
    });
  }
  if (args.action.kind === "setEffort") {
    return runSetEffort(context, target, {
      effort: args.action.effort,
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
