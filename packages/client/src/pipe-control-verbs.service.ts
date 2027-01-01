import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_EFFORT_CAPABILITY,
  PIPE_CONTROL_PERMISSION_CAPABILITY,
  type PipeControlAction,
  type PipeControlAnswerQuestionResult,
  type PipeControlResult,
  type PipeControlSetEffortResult,
  type PipeControlSetModelResult,
  pipeControlArgumentsOf,
} from "@seatd/protocol/verb-pipe-control";
import { type ClientFailure, protocolFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type {
  AnswerPermissionRequest,
  AnswerQuestionRequest,
  PipeControlClientVerbs,
} from "./pipe-control-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** The capability a daemon added an action with, after `pipe-control` itself. */
const ADDED_WITH: Partial<Record<PipeControlAction["kind"], string>> = {
  setEffort: PIPE_CONTROL_EFFORT_CAPABILITY,
  answerPermission: PIPE_CONTROL_PERMISSION_CAPABILITY,
};

function sendPipeControl(
  connection: SeatdConnection,
  seat: string,
  action: PipeControlAction,
): Promise<Result<PipeControlResult, ClientFailure>> {
  if (!connection.hello.capabilities.includes(PIPE_CONTROL_CAPABILITY)) {
    return Promise.resolve(err(unadvertisedFailure(PIPE_CONTROL_CAPABILITY)));
  }
  const added = ADDED_WITH[action.kind];
  if (added !== undefined && !connection.hello.capabilities.includes(added)) {
    return Promise.resolve(err(unadvertisedFailure(added)));
  }
  return connection.sendVerb(
    "pipeControl",
    pipeControlArgumentsOf({ seat, action, shouldReportUncertain: true }),
  );
}

export function pipeControlVerbsOf(connection: SeatdConnection): PipeControlClientVerbs {
  return {
    pipeControl: (
      seat: string,
      action: PipeControlAction,
    ): Promise<Result<PipeControlResult, ClientFailure>> => sendPipeControl(connection, seat, action),
    setModel: async (
      seat: string,
      model: string,
    ): Promise<Result<PipeControlSetModelResult, ClientFailure>> => {
      const outcome = await sendPipeControl(connection, seat, { kind: "setModel", model });
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind !== "setModel") {
        return err(protocolFailure(`pipeControl replied with ${outcome.value.kind} for setModel`));
      }
      return ok(outcome.value);
    },
    setEffort: async (
      seat: string,
      effort: string,
    ): Promise<Result<PipeControlSetEffortResult, ClientFailure>> => {
      const outcome = await sendPipeControl(connection, seat, { kind: "setEffort", effort });
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind !== "setEffort") {
        return err(protocolFailure(`pipeControl replied with ${outcome.value.kind} for setEffort`));
      }
      return ok(outcome.value);
    },
    answerQuestion: async (
      seat: string,
      request: AnswerQuestionRequest,
    ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>> => {
      const outcome = await sendPipeControl(connection, seat, { kind: "answerQuestion", ...request });
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind !== "answerQuestion") {
        return err(protocolFailure(`pipeControl replied with ${outcome.value.kind} for answerQuestion`));
      }
      return ok(outcome.value);
    },
    answerPermission: async (
      seat: string,
      request: AnswerPermissionRequest,
    ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>> => {
      const outcome = await sendPipeControl(connection, seat, { kind: "answerPermission", ...request });
      if (!outcome.ok) {
        return outcome;
      }
      if (outcome.value.kind !== "answerPermission") {
        return err(protocolFailure(`pipeControl replied with ${outcome.value.kind} for answerPermission`));
      }
      return ok(outcome.value);
    },
  };
}
