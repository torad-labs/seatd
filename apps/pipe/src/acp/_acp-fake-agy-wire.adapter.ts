import type { Json, JsonObject } from "./_acp-fake-agy-json.ts";

/*
 * What the stand-in `agy` keeps of one run (`_acp-fake-agy.adapter.ts`) and how it reaches the outside: a JSON-RPC
 * line to the session on its stdout, a word on its stderr, and a shell for the one thing Bun has no call for,
 * appending to a file.
 */

/** What the world asks of the program, one a request. */
type FakeAgyCue =
  | { readonly cue: "state" }
  | { readonly cue: "emit"; readonly update: JsonObject; readonly sessionId?: string }
  | { readonly cue: "hook"; readonly call: JsonObject }
  | {
      readonly cue: "launch";
      readonly callId: string;
      readonly isUnmarked?: boolean;
      readonly shell?: string;
    }
  | { readonly cue: "transcript"; readonly record: JsonObject; readonly sessionId?: string }
  | { readonly cue: "endPrompt"; readonly stopReason: string }
  | { readonly cue: "ask"; readonly method: string; readonly params: JsonObject }
  | { readonly cue: "mcp"; readonly server: string; readonly method: string; readonly params: JsonObject }
  | {
      readonly cue: "subagent";
      readonly callId: string;
      readonly conversationId: string;
      readonly confirmsOnCancel: number;
    }
  | { readonly cue: "confirm"; readonly conversationId: string }
  | { readonly cue: "exit"; readonly code: number };

interface HeldPrompt {
  readonly id: Json;
  readonly sessionId: string;
  readonly text: string;
  readonly isNotice: boolean;
  isOpen: boolean;
}

interface StartedJob {
  readonly callId: string;
  readonly pid: number;
  readonly commandLine: string;
  exit: { readonly code: number | null; readonly signal: string | null } | undefined;
}

interface McpServer {
  readonly url: string;
  readonly headers: Record<string, string>;
  sessionId: string | undefined;
  tools: Json;
}

/** A subagent `agy` runs in a conversation of its own, with what the test scripted it to do when it is cancelled. */
interface Subagent {
  /** The call that spawned it, whose end is the subagent's end. */
  readonly callId: string;
  readonly conversationId: string;
  /** How many times it tells its end the moment it is cancelled: none, when it tells nothing until it is cued. */
  readonly confirmsOnCancel: number;
  cancels: number;
  confirmations: number;
}

/** The command line an announced call runs: the hook's overwrite when it gave one. */
interface AnnouncedCall {
  readonly original: string;
  readonly bound: string;
  readonly conversationId: string;
}

interface World {
  readonly control: string;
  /** Where `agy` keeps each conversation's folder, given by the test's world. */
  readonly brain: string;
  readonly addDirs: readonly string[];
  readonly requests: JsonObject[];
  readonly prompts: HeldPrompt[];
  readonly jobs: StartedJob[];
  readonly announced: Map<string, AnnouncedCall>;
  readonly mcp: Map<string, McpServer>;
  readonly asked: Map<string, (answer: JsonObject) => void>;
  /** The subagents it runs, by the conversation each runs in. */
  readonly subagents: Map<string, Subagent>;
  sessionId: string | undefined;
  nextAsk: number;
  nextMcpId: number;
}

/** One JSON-RPC line to the session. */
function send(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

/** A word for whoever reads the translator's stderr when a test fails. */
function complain(what: string): void {
  process.stderr.write(`fake agy: ${what}\n`);
}

function shell(script: string, args: readonly string[]): void {
  const ran = Bun.spawnSync(["/bin/sh", "-c", script, "fake-agy", ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if (ran.exitCode !== 0) {
    throw new Error(`fake agy: ${script}: ${ran.stderr.toString().trim()}`);
  }
}

/** Ends the program as a crash would, once the cue that asked for it has been answered. */
function exitSoon(code: number): void {
  setTimeout(() => process.exit(code), 0);
}

export type { AnnouncedCall, FakeAgyCue, HeldPrompt, McpServer, StartedJob, Subagent, World };
export { complain, exitSoon, send, shell };
