import type { AnsweredQuestionSummary } from "../../acp/acp-elicitation.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type {
  CallbackIssue,
  Command,
  Observe,
  PromptReview,
  RegisteredReview,
} from "../../stream/operation.types.ts";
import type { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

type Answer = Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>;
interface ReplyAddress {
  readonly run: AgyHookRun;
  readonly hasReview: boolean;
  readonly next: number;
  readonly call: string;
  readonly card: number;
  readonly summaries: readonly AnsweredQuestionSummary[];
}
// Only replies to an interrupt already written to the owner: to a hook of the root named, or, with no root, as
// AGY's own key at its terminal.
interface StopReply {
  readonly root: string;
  readonly step: number | undefined;
  readonly omitted: readonly string[];
}
interface HookRoutes {
  readonly replies: Map<string, ReplyAddress>;
  readonly children: Map<string, AgyHookRun>;
  checks: RegisteredReview[];
  instructions: string;
  readonly awaiting: Map<string, (value: PromptReview) => void>;
  cwd: string | undefined;
  readonly observe: Observe;
  opportunity: AgyHookRun | undefined;
  readonly stopReplies: Map<string, StopReply>;
  readonly tasks: DirectTasks;
  uuid(): string;
  readonly unasked: ((run: AgyHookRun) => JsonRecord | undefined) | undefined;
  incomplete(...callback: [id: string, run: AgyHookRun, reason: CallbackIssue]): void;
}

export type { Answer, HookRoutes, ReplyAddress, StopReply };
