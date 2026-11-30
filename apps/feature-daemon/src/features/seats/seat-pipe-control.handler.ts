import type {
  PipeControlAnswerQuestionAction,
  PipeControlArguments,
  PipeControlSetModelAction,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatService, SeatSummary } from "./seat.service.ts";

/*
 * `pipeControl` daemon handler: routes `setModel` preferentially through a sibling Desktop pipe seat's
 * `ccd_session_mgmt.set_session_model` MCP channel (falling over across siblings on transport failures only,
 * never retrying an explicit Desktop refusal) and falls back to the target seat's `pipeSetModel` only when no
 * reachable sibling exists; routes `answerQuestion` directly to the target pipe seat.
 */

type PipeControlContext = VerbContext<PipeControlVerbPorts>;

interface PipeControlVerbPorts {
  readonly seats: Pick<SeatService, "list" | "isAlive" | "pipes">;
}

interface PipeControlVerbs {
  readonly pipeControl: VerbHandler<PipeControlArguments, VerbReply>;
}

/** Each attempt changes a live session, so none starts once the caller who asked for it is gone. */
function callerGone(context: PipeControlContext): VerbReply | undefined {
  if (context.connectionLost?.aborted !== true) {
    return undefined;
  }
  return {
    kind: "refused",
    failure: { code: "BACKEND_DENIED", reason: "the caller disconnected before the model was switched" },
  };
}

async function tryDesktopSiblings(
  context: PipeControlContext,
  request: {
    readonly targetSeat: SeatName;
    readonly targetHostSession: string;
    readonly model: string;
    readonly siblings: readonly SeatSummary[];
    readonly index: number;
  },
): Promise<VerbReply | undefined> {
  const candidate = request.siblings[request.index];
  if (candidate === undefined) {
    return undefined;
  }
  const gone = callerGone(context);
  if (gone !== undefined) {
    return gone;
  }
  const outcome = await context.features.seats.pipes.inputs.offerControl(candidate.seat, {
    kind: "desktopSetModel",
    hostSession: request.targetHostSession,
    model: request.model,
  });
  if (outcome.ok) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: request.targetSeat,
        kind: "setModel",
        model: request.model,
        via: "desktop",
        isPersistedInDesktop: true,
        ...(outcome.note !== undefined && { note: outcome.note }),
      }),
    };
  }
  if (outcome.errorKind !== "transport") {
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: outcome.reason } };
  }
  return tryDesktopSiblings(context, { ...request, index: request.index + 1 });
}

async function runSetModel(
  context: PipeControlContext,
  target: SeatSummary,
  action: PipeControlSetModelAction,
): Promise<VerbReply> {
  const { inputs } = context.features.seats.pipes;
  if (target.hostSession !== undefined) {
    const siblings = context.features.seats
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
    const viaDesktop = await tryDesktopSiblings(context, {
      targetSeat: target.seat,
      targetHostSession: target.hostSession,
      model: action.model,
      siblings,
      index: 0,
    });
    if (viaDesktop !== undefined) {
      return viaDesktop;
    }
  }
  if (!inputs.hasCapability(target.seat, "pipe-set-model")) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "setModel",
        status: "unsupported",
        reason: `pipe seat ${target.seat} launcher does not advertise pipe-set-model and no sibling Desktop pipe seat with desktop-set-model is available`,
      }),
    };
  }
  const gone = callerGone(context);
  if (gone !== undefined) {
    return gone;
  }
  const outcome = await inputs.offerControl(target.seat, { kind: "pipeSetModel", model: action.model });
  if (outcome.ok) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "setModel",
        model: action.model,
        via: "pipe",
        isPersistedInDesktop: false,
        ...(outcome.note !== undefined && { note: outcome.note }),
      }),
    };
  }
  return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: outcome.reason } };
}

async function runAnswerQuestion(
  context: PipeControlContext,
  target: SeatSummary,
  action: PipeControlAnswerQuestionAction,
): Promise<VerbReply> {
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
  if (!outcome.ok && outcome.errorKind === "not-pending") {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind: "answerQuestion",
        status: "not-pending",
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
    return runSetModel(context, target, args.action);
  }
  return runAnswerQuestion(context, target, args.action);
}

function pipeControlVerbs(features: PipeControlVerbPorts): PipeControlVerbs {
  return { pipeControl: handlerOf(features, { run: runPipeControl }) };
}

export type { PipeControlVerbPorts, PipeControlVerbs };
export { pipeControlVerbs };
