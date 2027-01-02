import type { JsonRecord } from "../acp/acp-json.types.ts";
/** The identity is a reply address. It never implies delivery or a turn state. */
import type { BoundaryCommand, ReturnedMessage } from "./operation-intents.types.ts";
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
type PromptReview = "approved" | ReviewFailure;
type CallbackIssue =
  | ReviewFailure
  | "additionalContext"
  | "updatedInput"
  | "updatedPermissions"
  | "partial_answer"
  | "malformed_question";
/** A picture or a document sent with a message, as the bytes of a file of one kind. */
interface SentFile {
  readonly extension: string;
  readonly base64: string;
}
/** What a window of the front end asks of the program it shows. */
type SurfaceAct = "attach" | "detach" | "render" | "panes";
/** What a chat runs on. */
interface SessionFacts {
  readonly servers?: JsonRecord[];
  readonly models?: readonly JsonRecord[];
  readonly hasQueuePromotion?: boolean;
  readonly omitted?: readonly string[];
  readonly model: string | undefined;
  readonly cwd?: string;
  readonly tools?: readonly string[];
  readonly permission?: string;
}
/** Something a chat shows of AGY's work: what it said, a call, or a call's result. */
type WorkBlock =
  | { kind: "text"; text: string; model: string }
  | { kind: "tool"; name: string; input: JsonRecord; call: string }
  | { kind: "result"; call: string; text: string; isError: boolean };
type Command = { readonly id: string } & (
  | {
      readonly kind: "open";
      readonly lookup?: ToolLookup;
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
  /** With no model, the one the agent is on, at another effort. */
  | { readonly kind: "selectModel"; readonly model?: string; readonly effort?: string }
  | { readonly kind: "selectMode"; readonly mode: string }
  | { readonly kind: "addFolder"; readonly path: string }
  | { readonly kind: "surface"; readonly act: SurfaceAct; readonly window?: string }
  | { readonly kind: "replaceTools"; readonly names: readonly string[] }
  | { readonly kind: "close"; readonly reason: string }
  | BoundaryCommand
  | { readonly kind: "version" | "hooks" }
  | { readonly kind: "settings" | "usage" | "context" | "status" }
  | {
      readonly kind: "submit" | "steer";
      readonly origin?: "peer" | "auto-continuation";
      readonly parts: readonly string[];
      readonly files?: readonly SentFile[];
    }
  | {
      readonly kind: "decision";
      readonly verdict: "allow" | "deny" | "answer";
      readonly call?: string;
      readonly answer?: JsonRecord;
      readonly updatedPermissions?: readonly JsonRecord[];
      /** What was said with a no, for the model. */
      readonly message?: string;
      /** A no that also stops the turn. */
      readonly isInterrupt?: boolean;
    }
  | { readonly kind: "cancel"; readonly error?: "timeout" | "callback" }
  | {
      readonly kind: "defer";
      readonly origin?: "peer";
      readonly priority: "next" | "later";
      readonly parts: readonly string[];
      readonly files?: readonly SentFile[];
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
      /** What was asked with the stop and is not carried, by name. */
      readonly omitted?: readonly string[];
      /** The messages it met on their way to the owner, which goes on without them. */
      readonly returned?: readonly ReturnedMessage[];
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
  | ({ readonly kind: "ready"; readonly conversation?: string } & SessionFacts)
  | {
      readonly kind: "settings" | "usage" | "context" | "status" | "ack" | "version" | "hooks" | "taskOutput";
      readonly facts: JsonRecord;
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
      readonly kind: "childMessage";
      readonly child: string;
      readonly parent: string;
      readonly step: number;
      readonly contentBlock: WorkBlock;
    }
  | { readonly kind: "message"; readonly step: number; readonly contentBlock: WorkBlock }
  /** The next words of the answer being written to the message `id`, and that answer's end. */
  | { readonly kind: "partial"; readonly step: number; readonly text: string; readonly isFirst: boolean }
  | { readonly kind: "partialEnd"; readonly step: number }
  | { readonly kind: "surface"; readonly act: SurfaceAct }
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
      readonly callback: string;
      readonly prompt: string;
      readonly cwd: string;
    }
  | { readonly kind: "toolRpc"; readonly server: string; readonly message: JsonRecord }
  | {
      readonly kind: "toolRegistration";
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
  | { readonly kind: "withdrawn" }
  /** A message asked back that the program keeps, and will read. */
  | { readonly kind: "withdrawal"; readonly target: string }
  /** The mode the program shows, by the front end's name for it. */
  | { readonly kind: "mode"; readonly mode: string }
  | {
      readonly kind: "stopHook";
      readonly isIdle: boolean;
      readonly scope: string;
      readonly termination: string;
    }
  | {
      readonly kind: "unavailable";
      readonly isInput?: boolean;
      readonly reason:
        | Limitation
        | ReviewFailure
        | "handoff_closed"
        | "unsupported"
        | "invalid"
        | "busy"
        | "io_error"
        | "uncertain"
        | "unavailable"
        | "expired";
    }
  | { readonly kind: "callbackIssue"; readonly reason: CallbackIssue }
  | { readonly kind: "inputReceipt"; readonly members: readonly string[]; readonly step: number }
  | ({ readonly kind: "nativeIdentity"; readonly conversation: string } & SessionFacts)
  /** The owner began a turn. One with no id it began by itself, and the turn's end has none either. */
  | { readonly kind: "ownerRead"; readonly step: number }
  /** The owner read this message as part of an answer that is another message's, so it has no end of its own. */
  | { readonly kind: "joined"; readonly step: number }
  /** A queued message is its sender's again. */
  | { readonly kind: "handedBack"; readonly text?: string }
  /** What the program put back for the person to go on writing. */
  | { readonly kind: "draft"; readonly text: string }
  | { readonly kind: "pickup"; readonly ordinal?: number; readonly count?: number; readonly step: number }
  | { readonly kind: "terminationSent" }
  | { readonly kind: "lost" }
);

type Dispatch =
  | Limitation
  | "io_error"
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
  SentFile,
  SessionFacts,
  SurfaceAct,
  WorkBlock,
};
