import type { TurnUsage } from "../../acp/acp.types.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyContext, AgySettings } from "../../acp/agy-connection.types.ts";

/*
 * What passes between seatd and an `agy` driven over its own pipe (`agy-pipe.service.ts`).
 */

type AgyHookEvent = "PreToolUse" | "PreInvocation" | "Stop";

interface AgyCall {
  readonly id: string;
  readonly name: string;
  readonly input: JsonRecord;
  /** The MCP servers whose tool AGY's name for it can mean: more than one when their names begin alike. */
  readonly servers?: readonly string[];
}

/** One run of the session's hook. `agy` does nothing further in that conversation until it is answered. */
interface AgyHookRun {
  readonly event: AgyHookEvent;
  readonly conversation: string;
  /** The conversation the person speaks to; a subagent's names its own. */
  readonly root: string;
  /** The process that ran it (`AgyProgram.id`); a hook of an older build names none. */
  readonly process: string | undefined;
  readonly call: AgyCall | undefined;
  readonly step: number | undefined;
  /** At a `Stop`: nothing the conversation started is still running. */
  readonly isIdle: boolean;
  readonly termination?: "custom_hook" | "cancelled" | "natural" | "failed" | "other" | "absent";
  /** Settled once `agy` waits for this run no more, answered or not. */
  readonly gone: Promise<void>;
  answer(reply: JsonRecord): void;
}

interface AgyMessage {
  readonly isNow?: boolean | undefined;
  readonly uuid?: string;
  readonly text: string;
  /** What `agy` is told with it that the person did not say. */
  readonly context?: readonly AgyContext[] | undefined;
  /** `agy` is to plan and change nothing. */
  readonly isPlan?: boolean | undefined;
}

/** One `agy` process. A conversation outlives it: the next one is started on the same conversation. */
interface AgyProgram {
  readonly id: string;
  /** False once the program reads no more. */
  say(text: string): boolean;
  interrupt(): void;
  close(): void;
  /** Ends it as it stands: it writes nothing more, and ends nothing it runs. */
  kill(): void;
  readonly exited: Promise<void>;
  /** Whether it has ended, which `exited` tells only once all it wrote is read. */
  isOver(): boolean;
}

type AgyAnswer =
  | { readonly kind: "done"; readonly usage: TurnUsage }
  | { readonly kind: "stopped" }
  /** `agy` gave the turn up, in its own words; `canRetry` when it says that the same may work later. */
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean }
  | { readonly kind: "lost" };

/** The end of the turn a message went in; `isUngiven` when the turn ended before `agy` was given it. */
type AgyMessageAnswer = AgyAnswer & { readonly isUngiven?: boolean };

/** `answer` is the person's answer to a question `agy` asked: the call is over with it. */
type AgyDecision = { readonly kind: "allow" } | { readonly kind: "deny" | "answer"; readonly text: string };

type AgyEvent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "call"; readonly call: AgyCall }
  | {
      readonly kind: "result";
      readonly id: string;
      readonly status: "completed" | "failed" | "cancelled";
      readonly text: string;
    }
  /** `agy` waits for leave to run the call. A subagent's names its conversation. */
  | { readonly kind: "ask"; readonly call: AgyCall; readonly subagent: string | undefined }
  /** `agy` waits for no leave to run the call any more, and nobody gave it. */
  | { readonly kind: "withdrawn"; readonly id: string }
  /** Every call the subagent made is over: it goes on to its next step, or ended. */
  | { readonly kind: "calls_over"; readonly subagent: string }
  /** What the newest model call held, which is how full the conversation is. */
  | { readonly kind: "usage"; readonly usage: TurnUsage };

/** What one line of the pipe says. */
type AgyLine =
  | { readonly kind: "ready"; readonly conversation: string; readonly model: string | undefined }
  | { readonly kind: "text"; readonly step: number; readonly text: string }
  /** The step is over; none is named when the line was cut before it said which. */
  | { readonly kind: "ended"; readonly step: number | undefined }
  | { readonly kind: "result"; readonly error: string | undefined; readonly isInterrupted: boolean }
  /** What `agy` says of the error it ends with. */
  | { readonly kind: "gave_up"; readonly canRetry: boolean; readonly message: string }
  /** A line that is no JSON record, cut to a bound; `isAwaited` when it was to say that `agy` is ready or done. */
  | { readonly kind: "broken"; readonly text: string; readonly isAwaited: boolean };

/** What the driver needs of the machine. */
interface AgyPipeDeps {
  start(options: {
    readonly conversation: string | undefined;
    readonly settings: AgySettings;
    onLine(line: string): void;
  }): AgyProgram;
  /** Has the next `agy` read the password store again; false when none had given up on it. */
  retryPasswordStore(): Promise<boolean>;
  /** Reads what the transcript holds by now, each step given to `step` before this resolves. */
  readTranscript(): Promise<void>;
  /** Ends the commands of the calls the turn waits on, and none left in the background. */
  stopCommands(calls: readonly string[]): void;
  /** `true` once the command of the call was seen to end; `false` when that cannot be seen. */
  commandEnds(call: string): Promise<boolean>;
  tell(event: AgyEvent): void;
  /** The model does not take the effort asked for, in `agy`'s own words; it runs at its usual one. */
  onEffortRefused(refusal: { readonly effort: string; readonly message: string }): void;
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
  AgyMessage,
  AgyMessageAnswer,
  AgyPipeDeps,
  AgyProgram,
};
