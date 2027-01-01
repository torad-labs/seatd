import type { Result } from "@seatd/protocol/protocol-result";
import type {
  PipeControlAction,
  PipeControlAnswerPermissionAction,
  PipeControlAnswerQuestionAction,
  PipeControlAnswerQuestionResult,
  PipeControlResult,
  PipeControlSetEffortResult,
  PipeControlSetModelResult,
} from "@seatd/protocol/verb-pipe-control";
import type { ClientFailure } from "./client-failure.ts";

type AnswerQuestionRequest = Omit<PipeControlAnswerQuestionAction, "kind">;
type AnswerPermissionRequest = Omit<PipeControlAnswerPermissionAction, "kind">;

/**
 * `pipeControl` and its ergonomic helpers (`setModel`, `setEffort`, `answerQuestion`, `answerPermission`), behind
 * `pipe-control`.
 */
export interface PipeControlClientVerbs {
  pipeControl(seat: string, action: PipeControlAction): Promise<Result<PipeControlResult, ClientFailure>>;
  setModel(seat: string, model: string): Promise<Result<PipeControlSetModelResult, ClientFailure>>;
  /** Behind `pipe-control-effort` as well: a daemon with `pipe-control` alone does not take it. */
  setEffort(seat: string, effort: string): Promise<Result<PipeControlSetEffortResult, ClientFailure>>;
  answerQuestion(
    seat: string,
    request: AnswerQuestionRequest,
  ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>>;
  /** Behind `pipe-control-permission` as well: a daemon with `pipe-control` alone does not take it. */
  answerPermission(
    seat: string,
    request: AnswerPermissionRequest,
  ): Promise<Result<PipeControlAnswerQuestionResult, ClientFailure>>;
}

export type { AnswerPermissionRequest, AnswerQuestionRequest };
