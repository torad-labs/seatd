import type { TurnUsage } from "../../acp/acp.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * What passes between seatd and an `agy` driven over its own pipe (`agy-pipe.service.ts`).
 */

type AgyHookEvent = "PreToolUse" | "PreInvocation" | "PostInvocation" | "Stop";

interface AgyCall {
  readonly id: string;
  readonly name: string;
  readonly input: JsonRecord;
}

/** One run of the session's hook. `agy` does nothing further in that conversation until it is answered. */
interface AgyHookRun {
  readonly event: AgyHookEvent;
  readonly conversation: string;
  /** The conversation the person speaks to; a subagent's names its own. */
  readonly root: string;
  readonly call: AgyCall | undefined;
  readonly step: number | undefined;
  /** At a `Stop`: nothing the conversation started is still running. */
  readonly isIdle: boolean;
  answer(reply: JsonRecord): void;
}

interface AgySettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly mode?: string | undefined;
}

/** One `agy` process. A conversation outlives it: the next one is started on the same conversation. */
interface AgyProgram {
  /** False once the program reads no more. */
  say(text: string): boolean;
  interrupt(): void;
  close(): void;
  readonly exited: Promise<void>;
}

type AgyAnswer =
  | { readonly kind: "done"; readonly usage: TurnUsage | undefined }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "lost" };

type AgyDecision =
  | { readonly kind: "allow"; readonly input?: JsonRecord | undefined }
  | { readonly kind: "deny"; readonly reason: string };

type AgyEvent =
  | { readonly kind: "text" | "thinking"; readonly text: string }
  | { readonly kind: "call"; readonly call: AgyCall }
  | {
      readonly kind: "result";
      readonly id: string;
      readonly status: "completed" | "failed" | "cancelled";
      readonly text: string;
    }
  /** `agy` waits for leave to run the call. A subagent's names its conversation. */
  | {
      readonly kind: "ask";
      readonly call: AgyCall;
      readonly subagent: string | undefined;
      decide(decision: AgyDecision): void;
    };

/** What one line of the pipe says. */
type AgyLine =
  | { readonly kind: "ready"; readonly conversation: string }
  | { readonly kind: "text"; readonly step: number; readonly text: string }
  | { readonly kind: "ended"; readonly step: number }
  | { readonly kind: "result"; readonly error: string | undefined; readonly isInterrupted: boolean };

/** `working` until `agy` says the turn is over; `held` while it waits only on what runs in the background. */
type AgyPhase = "idle" | "working" | "held";

/** What the driver needs of the machine. */
interface AgyPipeDeps {
  start(options: {
    readonly conversation: string | undefined;
    readonly settings: AgySettings;
    onLine(line: string): void;
  }): AgyProgram;
  /** Reads what the transcript holds by now, each step given to `step` before this resolves. */
  readTranscript(): Promise<void>;
  /** Ends the commands the turn waits on, and none left in the background. */
  stopForeground(): void;
  tell(event: AgyEvent): void;
  /** The process ended and nothing here asked it to. */
  onLost(): void;
  log(line: string): void;
}

export type {
  AgyAnswer,
  AgyCall,
  AgyDecision,
  AgyEvent,
  AgyHookEvent,
  AgyHookRun,
  AgyLine,
  AgyPhase,
  AgyPipeDeps,
  AgyProgram,
  AgySettings,
};
