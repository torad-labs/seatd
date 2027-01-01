import type { AnsweredQuestionSummary } from "../../acp/acp-elicitation.types.ts";
import type {
  CallbackIssue,
  Command,
  Observe,
  PromptReview,
  RegisteredReview,
} from "../../stream/operation.types.ts";
import type { ReturnedMessage } from "../../stream/operation-intents.types.ts";
import type { DirectTasks } from "./agy-direct-tasks.service.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";

type Answer = Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>;
/** What AGY is told of a call: to judge it itself, or what Desktop's own reviews of it came to. */
type CallVerdict = "allow" | "auto_approve" | "force_ask";
interface ReplyAddress {
  readonly run: AgyHookRun;
  readonly hasReview: boolean;
  readonly next: number;
  readonly verdict: CallVerdict;
  readonly call: string;
  readonly card: number;
  readonly summaries: readonly AnsweredQuestionSummary[];
}
/** A Stop typed as AGY's own key. AGY's screen answers it, and its answer names the messages it took back on the way. */
interface StopReply {
  readonly omitted: readonly string[];
  readonly returned: readonly ReturnedMessage[];
}
interface HookRoutes {
  readonly replies: Map<string, ReplyAddress>;
  checks: RegisteredReview[];
  readonly awaiting: Map<string, (value: PromptReview) => void>;
  cwd: string | undefined;
  readonly observe: Observe;
  readonly stopReplies: Map<string, StopReply>;
  readonly tasks: DirectTasks;
  uuid(): string;
  incomplete(...callback: [id: string, run: AgyHookRun, reason: CallbackIssue, said?: string]): void;
}

export type { Answer, CallVerdict, HookRoutes, ReplyAddress, StopReply };
