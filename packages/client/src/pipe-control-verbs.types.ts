import type { Result } from "@seatd/protocol/protocol-result";
import type {
  PipeControlAction,
  PipeControlAnswerQuestionAction,
  PipeControlAnswerQuestionResult,
  PipeControlResult,
  PipeControlSetEffortResult,
  PipeControlSetModelResult,
} from "@seatd/protocol/verb-pipe-control";
import type { ClientFailure } from "./client-failure.ts";

type AnswerQuestionRequest = Omit<PipeControlAnswerQuestionAction, "kind">;

/** `pipeControl` and its ergonomic helpers (`setModel`, `setEffort`, `answerQuestion`), behind `pipe-control`. */
export interface PipeControlClientVerbs {
  pipeControl(seat: string, action: PipeControlAction): Promise<Result<PipeControlResult, ClientFailure>>;
  setModel(seat: string, model: string): Promise<Result<PipeControlSetModelResult, ClientFailure>>;
  /** Behind `pipe-control-effort` as well: a daemon with `pipe-control` alone does not take it. */
  setEffort(seat: string, effort: string): Promise<Result<PipeControlSetEffortResult, ClientFailure>>;
  answerQuestion(
    seat: string,
    request: AnswerQuestionRequest,
  ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>>;
}

export type { AnswerQuestionRequest };
