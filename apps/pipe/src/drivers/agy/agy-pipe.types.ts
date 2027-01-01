import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * What passes between seatd and an `agy`'s hooks.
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

export type { AgyCall, AgyHookEvent, AgyHookRun };
