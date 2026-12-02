import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  PIPE_CONTROL_CAPABILITY,
  type PipeControlAction,
  type PipeControlAnswerQuestionResult,
  type PipeControlResult,
  type PipeControlSetModelResult,
  pipeControlArgumentsOf,
} from "@seatd/protocol/verb-pipe-control";
import { type ClientFailure, protocolFailure } from "./client-failure.ts";
import { unadvertisedFailure } from "./launch-capabilities.service.ts";
import type { AnswerQuestionRequest, PipeControlClientVerbs } from "./pipe-control-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

function sendPipeControl(
  connection: SeatdConnection,
  seat: string,
  action: PipeControlAction,
): Promise<Result<PipeControlResult, ClientFailure>> {
  if (!connection.hello.capabilities.includes(PIPE_CONTROL_CAPABILITY)) {
    return Promise.resolve(err(unadvertisedFailure(PIPE_CONTROL_CAPABILITY)));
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
  };
}
