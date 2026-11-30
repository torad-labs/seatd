import type { Result } from "@seatd/protocol/protocol-result";
import type {
  PipeControlAction,
  PipeControlAnswerQuestionAction,
  PipeControlAnswerQuestionResult,
  PipeControlResult,
  PipeControlSetModelResult,
} from "@seatd/protocol/verb-pipe-control";
import type { ClientFailure } from "./client-failure.ts";

type AnswerQuestionRequest = Omit<PipeControlAnswerQuestionAction, "kind">;

/** `pipeControl` and its ergonomic helpers (`setModel`, `answerQuestion`), behind `pipe-control`. */
export interface PipeControlClientVerbs {
  pipeControl(seat: string, action: PipeControlAction): Promise<Result<PipeControlResult, ClientFailure>>;
  setModel(seat: string, model: string): Promise<Result<PipeControlSetModelResult, ClientFailure>>;
  answerQuestion(
    seat: string,
    request: AnswerQuestionRequest,
  ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>>;
}

export type { AnswerQuestionRequest };
