import type { JsonRecord } from "../acp/acp-json.types.ts";

/** The identity is a reply address. It never implies delivery or a turn state. */
import type { OperationIntent } from "./operation-intents.types.ts";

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
type Command = { readonly id: string } & (
  | {
      readonly kind: "open";
      readonly review?: RegisteredReview;
      readonly folders?: readonly string[];
      readonly model?: string;
      readonly effort?: string;
    }
  | { readonly kind: "close"; readonly reason: string }
  | { readonly kind: "boundary"; readonly intent: OperationIntent; readonly fields: JsonRecord }
  | { readonly kind: "version" | "hooks" }
  | { readonly kind: "settings" | "usage" | "context" | "status" }
  | { readonly kind: "submit" | "steer"; readonly parts: readonly string[] }
  | {
      readonly kind: "decision";
      readonly verdict: "allow" | "deny" | "answer";
      readonly call?: string;
      readonly answer?: JsonRecord;
    }
  | { readonly kind: "cancel" }
  | {
      readonly kind: "defer";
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
  | { readonly kind: "interrupt"; readonly target?: string }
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
      readonly conversation: string;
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
      readonly elapsedMs?: number;
      readonly status: "success" | "failed" | "interrupted";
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
  | { readonly kind: "hostRequest"; readonly name: string; readonly fields: JsonRecord }
  | { readonly kind: "withdrawn" }
  | {
      readonly kind: "opportunity" | "stopHook";
      readonly scope: string;
      readonly termination?: "custom_hook" | "cancelled" | "natural" | "other" | "absent";
    }
  | {
      readonly kind: "unavailable";
      readonly isInput?: boolean;
      readonly reason:
        | Limitation
        | "isolated"
        | "unsupported"
        | "invalid"
        | "busy"
        | "uncertain"
        | "unavailable"
        | "expired";
    }
  | { readonly kind: "pickup"; readonly step: number }
  | { readonly kind: "transferred" | "terminationSent" }
  | { readonly kind: "lost" }
);

type Dispatch =
  | Limitation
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
  close(): void;
  readonly ended: Promise<void>;
}
interface OperationTranslator {
  read(line: string): Command;
  tell(event: Observation): void;
}

export type {
  Command,
  Dispatch,
  Limitation,
  Observation,
  Observe,
  OperationAdapter,
  OperationTranslator,
  RegisteredReview,
};
