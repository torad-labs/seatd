import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type {
  PipeControlAnswerPermissionAction,
  PipeControlAnswerQuestionAction,
  PipeControlArguments,
} from "@seatd/protocol/verb-pipe-control";
import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { samePipeTarget } from "#kernel/pipe-target.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatService, SeatSummary } from "./seat.service.ts";
import { controlSpecOf } from "./seat-pipe-control-spec.policy.ts";
import type { PipeControlCommandDraft } from "./seat-pipe-input.types.ts";
import {
  failedSwitch,
  type SwitchAction,
  type SwitchAttempt,
  switched,
} from "./seat-pipe-set-model-reply.service.ts";

/*
 * A command belongs to one live seat. A Desktop refusal or lost reply never authorizes a second switch. An answer to
 * a request to use a tool goes to the launcher as it came, naming its request, tool call and fingerprint: the daemon
 * picks no request for it, and an answer to a question is never sent in its place.
 */

type PipeControlContext = VerbContext<PipeControlVerbPorts>;

interface PipeControlVerbPorts {
  readonly seats: Pick<SeatService, "list" | "isAlive" | "pipes">;
}

interface PipeControlVerbs {
  readonly pipeControl: VerbHandler<PipeControlArguments, VerbReply>;
}

/** The two commands that can make a switch, Desktop's and the program's own, and what a launcher with neither lacks. */
function commandsOf(action: SwitchAction): {
  readonly desktop: PipeControlCommandDraft;
  readonly pipe: PipeControlCommandDraft;
  readonly ability: string;
} {
  if (action.kind === "setModel") {
    const { model } = action;
    return {
      desktop: { kind: "desktopSetModel", hostSession: "self", model },
      pipe: { kind: "pipeSetModel", model },
      ability: "model switching",
    };
  }
  const { effort } = action;
  return {
    desktop: { kind: "desktopSetEffort", hostSession: "self", effort },
    pipe: { kind: "pipeSetEffort", effort },
    ability: "effort control",
  };
}

/**
 * A model or an effort goes to Desktop when the launcher offers Desktop's own session settings, so Desktop keeps it;
 * otherwise to the program alone, which takes effect now and is reverted by whatever Desktop next pushes.
 */
async function runSwitch(
  context: PipeControlContext,
  target: SeatSummary,
  options: { readonly action: SwitchAction; readonly shouldReportUncertain: true | undefined },
): Promise<VerbReply> {
  const { inputs } = context.features.seats.pipes;
  const { seat } = target;
  const attempt: SwitchAttempt = { seat, ...options };
  const { desktop, pipe, ability } = commandsOf(options.action);
  const canTake = (draft: PipeControlCommandDraft): boolean =>
    inputs.hasCapability(seat, controlSpecOf(draft.kind).capability);
  const isDesktops = target.hostSession !== undefined && canTake(desktop);
  if (!(isDesktops || canTake(pipe))) {
    return failedSwitch(attempt, {
      reason: `pipe seat ${seat} launcher does not advertise ${ability}`,
      settled: "unsupported",
    });
  }
  let command = pipe;
  let via: "desktop" | "pipe" = "pipe";
  if (isDesktops) {
    command = desktop;
    via = "desktop";
  }
  const outcome = await inputs.offerControl(seat, command, { connectionLost: context.connectionLost });
  if (!outcome.ok) {
    return failedSwitch(attempt, outcome);
  }
  return switched(attempt, { via, note: outcome.note });
}

type AnswerAction = PipeControlAnswerQuestionAction | PipeControlAnswerPermissionAction;

/** The launcher's command for an answer, and the capability a launcher that takes it says it has. */
function answerCommandOf(action: AnswerAction): {
  readonly draft: PipeControlCommandDraft;
  readonly capability: "answer-question" | "answer-permission";
} {
  if (action.kind === "answerPermission") {
    return { draft: action, capability: "answer-permission" };
  }
  return {
    capability: "answer-question",
    draft: {
      kind: "answerQuestion",
      ...(action.toolUseId !== undefined && { toolUseId: action.toolUseId }),
      ...(action.answers !== undefined && { answers: action.answers }),
      ...(action.annotations !== undefined && { annotations: action.annotations }),
      ...(action.deny === true && { deny: true }),
      ...(action.message !== undefined && { message: action.message }),
    },
  };
}

async function runAnswer(
  context: PipeControlContext,
  target: SeatSummary,
  options: { readonly action: AnswerAction; readonly shouldReportUncertain: true | undefined },
): Promise<VerbReply> {
  const { action, shouldReportUncertain } = options;
  const { kind } = action;
  const { inputs } = context.features.seats.pipes;
  const { draft, capability } = answerCommandOf(action);
  if (!inputs.hasCapability(target.seat, capability)) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind,
        status: "unsupported",
        reason: `pipe seat ${target.seat} launcher does not advertise ${capability}`,
      }),
    };
  }
  const outcome = await inputs.offerControl(target.seat, draft, { connectionLost: context.connectionLost });
  if (outcome.ok && outcome.requestId !== undefined && outcome.behavior !== undefined) {
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat: target.seat,
        kind,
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
        kind,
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
    failure: { code: "BACKEND_DENIED", reason: `launcher returned incomplete ${kind} outcome` },
  };
}

/** Resolve capability only after the original launcher returns. A reply never follows a different question. */
async function waitForOwner(
  context: PipeControlContext,
  target: SeatSummary,
  args: PipeControlArguments,
): Promise<VerbReply> {
  const { seat } = target;
  const { inputs } = context.features.seats.pipes;
  const owner = inputs.sessionOf(seat);
  const before = inputs.targetSnapshot(seat);
  if (args.action.kind === "answerQuestion" && args.action.toolUseId === undefined) {
    // Do not await a poll here. Even a microtask could put a different poll in its place.
    if (inputs.isReady(seat)) {
      return serveControl(context, target, args);
    }
    return {
      kind: "reply",
      result: pipeControlResultOf({
        seat,
        kind: "answerQuestion",
        status: "not-pending",
        reason: `The question may have changed while the launcher reconnected. Answer the current question in Desktop or use seatd answer ${seat} --tool-use <id> with your answer.`,
      }),
    };
  }
  const ready = await inputs.untilAsking(seat, context.connectionLost);
  if (inputs.quiesced.aborted) {
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: REFUSAL_REASON.quiesced } };
  }
  const after = inputs.targetSnapshot(seat);
  if (
    !ready ||
    owner !== inputs.sessionOf(seat) ||
    before.generation !== after.generation ||
    (before.target !== undefined && !samePipeTarget(before.target, after.target))
  ) {
    return {
      kind: "refused",
      failure: {
        code: "BACKEND_DENIED",
        reason: `the wait for pipe seat ${seat}'s original launcher ended, so nothing was sent to it. Check the current session with seatd list.`,
      },
    };
  }
  return serveControl(context, target, args);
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
  return await waitForOwner(context, target, args);
}

function serveControl(
  context: PipeControlContext,
  target: SeatSummary,
  args: PipeControlArguments,
): Promise<VerbReply> {
  const { action, shouldReportUncertain } = args;
  if (action.kind === "answerQuestion" || action.kind === "answerPermission") {
    return runAnswer(context, target, { action, shouldReportUncertain });
  }
  return runSwitch(context, target, { action, shouldReportUncertain });
}

function pipeControlVerbs(features: PipeControlVerbPorts): PipeControlVerbs {
  return { pipeControl: handlerOf(features, { run: runPipeControl }) };
}

export type { PipeControlVerbPorts, PipeControlVerbs };
export { pipeControlVerbs };
