import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { OperationIntent } from "./operation-intents.types.ts";
import type { ToolLookup } from "./tool-lookup.types.ts";

type Limitation =
  | "host_only"
  | "internal_only"
  | "scope_mismatch"
  | "no_transport"
  | "unverified"
  | "launch_only"
  | "separate_interface";
interface RegisteredReview {
  readonly callback: string;
  readonly matcher: string;
}
type ReviewFailure =
  | "review_blocked"
  | "review_cancelled"
  | "review_timeout"
  | "review_error"
  | "review_disconnected"
  | "review_missing"
  | "review_invalid"
  | "review_async";
type PromptReview = "approved" | "withdrawn" | ReviewFailure;
type CallbackIssue =
  | ReviewFailure
  | "additionalContext"
  | "updatedInput"
  | "updatedPermissions"
  | "partial_answer"
  | "malformed_question";
/** The identity is a reply address. It never implies delivery or a turn state. */
type Command = { readonly id: string } & (
  | {
      readonly kind: "open";
      readonly lookup?: ToolLookup;
      readonly review?: RegisteredReview;
      readonly desktop?: {
        instructions: string;
        reviews: RegisteredReview[];
        prompts: string[];
        omitted: string[];
      };
      readonly tools?: { readonly names: readonly string[]; readonly manifests: JsonRecord };
      readonly folders?: readonly string[];
      readonly model?: string;
      readonly effort?: string;
    }
  | { readonly kind: "selectModel"; readonly model?: string }
  | { readonly kind: "replaceTools"; readonly names: readonly string[] }
  | { readonly kind: "close"; readonly reason: string }
  | { readonly kind: "boundary"; readonly intent: OperationIntent; readonly fields: JsonRecord }
  | { readonly kind: "version" | "hooks" }
  | { readonly kind: "settings" | "usage" | "context" | "status" }
  | {
      readonly kind: "submit" | "steer";
      readonly origin?: "peer" | "auto-continuation";
      readonly parts: readonly string[];
    }
  | {
      readonly kind: "decision";
      readonly verdict: "allow" | "deny" | "answer";
      readonly call?: string;
      readonly answer?: JsonRecord;
      readonly updatedPermissions?: readonly JsonRecord[];
    }
  | { readonly kind: "cancel"; readonly error?: "timeout" | "callback" }
  | {
      readonly kind: "defer";
      readonly origin?: "peer";
      readonly priority: "next" | "later";
      readonly parts: readonly string[];
      readonly isInput: true;
    }
  | { readonly kind: "waiting"; readonly isWaiting: boolean; readonly previews: readonly JsonRecord[] }
  | {
      readonly kind: "queueUpdate";
      readonly target: string;
      readonly priority: string;
      readonly before?: string | null;
    }
  | { readonly kind: "promoteByInterrupt"; readonly target: string }
  | { readonly kind: "withdraw"; readonly target: string; readonly task?: string }
  | { readonly kind: "hostReply"; readonly result: JsonRecord }
  | { readonly kind: "unknown"; readonly name: string }
  | { readonly kind: "stopTask"; readonly target: string; readonly isByPerson?: boolean }
  | { readonly kind: "taskOutput"; readonly target: string }
  | {
      readonly kind: "interrupt";
      readonly target?: string;
      readonly shouldCancelQueued?: boolean;
      readonly shouldCancelLoopWakeups?: boolean;
    }
  | {
      readonly kind: "unmapped";
      readonly isInput?: boolean;
      readonly name: string;
      readonly fields?: JsonRecord;
    }
  | { readonly kind: "invalid"; readonly isInput?: boolean; readonly isReply?: boolean }
);

type Observation = { readonly id: string } & (
  | {
      readonly kind: "ready";
      readonly servers?: JsonRecord[];
      readonly models?: readonly JsonRecord[];
      readonly hasQueuePromotion?: boolean;
      readonly omitted?: readonly string[];
      readonly conversation?: string;
      readonly model: string | undefined;
      readonly cwd?: string;
      readonly tools?: readonly string[];
      readonly permission?: string;
    }
  | {
      readonly kind: "settings" | "usage" | "context" | "status" | "ack" | "version" | "hooks" | "taskOutput";
      readonly facts: JsonRecord;
    }
  | {
      readonly kind: "progress";
      readonly step: number;
      readonly state: string;
      readonly text: string;
      readonly detail: JsonRecord;
    }
  | {
      readonly kind: "terminal";
      readonly isIdle?: boolean;
      readonly elapsedMs?: number;
      readonly status: "success" | "failed" | "interrupted" | "stopped";
      readonly result: JsonRecord;
    }
  | {
      readonly kind: "ask";
      readonly call: string;
      readonly name: string;
      readonly input: JsonRecord;
      readonly child?: string;
    }
  | {
      readonly kind: "review";
      readonly callback: string;
      readonly name: string;
      readonly call: string;
      readonly input: JsonRecord;
      readonly cwd: string;
      readonly child?: string;
    }
  | {
      readonly kind: "toolProgress";
      readonly step: number;
      readonly name: string;
      readonly state: string;
      readonly elapsed?: number;
    }
  | {
      readonly kind: "childMessage";
      readonly child: string;
      readonly parent: string;
      readonly step: number;
      readonly contentBlock:
        | { kind: "text"; text: string; model: string }
        | { kind: "tool"; name: string; input: JsonRecord; call: string }
        | { kind: "result"; call: string; text: string; isError: boolean };
    }
  | {
      readonly kind: "childProgress";
      readonly step: number;
      readonly child: string;
      readonly description: string;
      readonly state: string;
    }
  | {
      readonly kind: "taskStarted" | "taskEnded";
      readonly task: string;
      readonly call: string;
      readonly category: "command" | "agent";
      readonly description: string;
      readonly outcome?: "completed" | "failed" | "stopped";
    }
  | {
      readonly kind: "promptReview";
      readonly inputId?: string;
      readonly callback: string;
      readonly prompt: string;
      readonly cwd: string;
    }
  | { readonly kind: "toolRpc"; readonly server: string; readonly message: JsonRecord }
  | {
      readonly kind: "toolRegistration";
      readonly isBundled: boolean;
      readonly early: number;
      readonly lookup: ToolLookup;
      readonly servers: number;
      readonly manifests: number;
      readonly eager: number;
    }
  | {
      readonly kind: "toolsListed";
      readonly eager?: number;
      readonly hasCursor?: boolean;
      readonly lookup?: ToolLookup;
      readonly server: string;
      readonly count: number;
      readonly characters: number;
    }
  | { readonly kind: "hostRequest"; readonly name: string; readonly fields: JsonRecord }
  | { readonly kind: "withdrawn" }
  | {
      readonly kind: "withdrawal";
      readonly target: string;
      readonly disposition: "before_dispatch" | "native_recalled" | "handoff_started" | "already_read";
    }
  | {
      readonly kind: "opportunity" | "stopHook";
      readonly isIdle?: boolean;
      readonly step?: number;
      readonly scope: string;
      readonly termination?: "custom_hook" | "cancelled" | "natural" | "failed" | "other" | "absent";
    }
  | {
      readonly kind: "unavailable";
      readonly isInput?: boolean;
      readonly reason:
        | Limitation
        | ReviewFailure
        | "handoff_closed"
        | "isolated"
        | "unsupported"
        | "invalid"
        | "busy"
        | "io_error"
        | "uncertain"
        | "unavailable"
        | "expired";
    }
  | { readonly kind: "transport"; readonly status: "unwritten" | "partial" | "unknown" | "flushed" }
  | { readonly kind: "callbackIssue"; readonly reason: CallbackIssue }
  | { readonly kind: "unresolvedInput"; readonly stage?: "reply" }
  | { readonly kind: "pendingInput"; readonly count: number }
  | { readonly kind: "inputReceipt"; readonly members: readonly string[]; readonly step: number }
  | {
      readonly kind: "terminalGesture";
      readonly target: string;
      readonly count: number;
      readonly action: "recall" | "promote";
    }
  | { readonly kind: "pendingRows"; readonly previous: number; readonly members: readonly string[] }
  | { readonly kind: "nativePromotion"; readonly target: string; readonly count: number }
  | { readonly kind: "nativeIdentity"; readonly conversation: string }
  | { readonly kind: "ownerRead"; readonly step: number }
  | { readonly kind: "pickup"; readonly ordinal?: number; readonly count?: number; readonly step: number }
  | { readonly kind: "terminationSent" }
  | { readonly kind: "lost" }
);
type Dispatch =
  | Limitation
  | "io_error"
  | "isolated"
  | "transferring"
  | "written"
  | "answered"
  | "requested"
  | "local"
  | "unsupported"
  | "uncertain"
  | "invalid"
  | "unavailable"
  | "busy"
  | "expired";
type Observe = (event: Observation) => void;
interface OperationAdapter {
  bind(observe: Observe): void;
  dispatch(command: Command): Dispatch;
  /** Only postpone a command that needs an occupied byte writer. No turn-completion wait. */
  writable?(command: Command): Promise<void> | undefined;
  close(): void;
  readonly ended: Promise<void>;
}
interface OperationTranslator {
  read(line: string): Command;
  tell(event: Observation): void;
}

export type {
  CallbackIssue,
  Command,
  Dispatch,
  Limitation,
  Observation,
  Observe,
  OperationAdapter,
  OperationTranslator,
  PromptReview,
  RegisteredReview,
  ReviewFailure,
};
