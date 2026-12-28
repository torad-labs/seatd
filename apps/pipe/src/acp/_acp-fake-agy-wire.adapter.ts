import { signalOwnGroup } from "@seatd/host/_own-group";
import { isObject, type Json, type JsonObject, snakeCased } from "./_acp-fake-agy-json.ts";

/*
 * What the stand-in `agy` keeps of one run (`_acp-fake-agy.adapter.ts`) and how it reaches the outside: a line of its
 * pipe on stdout, a word on stderr, and a shell for the one thing Bun has no call for, appending to a file.
 */

/** What it ends with when it gives a turn up. */
const GAVE_UP = 3;

/** How the stand-in behaves without being cued. */
interface FakeAgyPlan {
  /** The id of a conversation it begins; one of its own when left out. */
  readonly conversation?: string;
  /** What it answers every message with, its turn over. With none a turn stays open until the test ends it. */
  readonly reply?: string;
  /** Why it fails every message, reading none. */
  readonly failure?: string;
  /** It reads none of the messages it is given, and says nothing of them. */
  readonly isStuck?: boolean;
  /** Why it opens no conversation. */
  readonly refusal?: string;
  /** The person has no account, which it finds out from a password store that answers. */
  readonly isSignedOut?: boolean;
  /** It starts and never says that it is ready. */
  readonly isMute?: boolean;
  /** It ignores SIGTERM and goes on after its input ended: only a kill ends it. */
  readonly isDeaf?: boolean;
}

/** What the test asks of the program, one a request. */
type FakeAgyCue =
  | { readonly cue: "state" }
  /** The model writes a piece of a reply that goes on: `agy` tells it on the pipe, and records it only once it is whole. */
  | { readonly cue: "write"; readonly text: string }
  /** The model says something, which ends the reply it was writing. */
  | { readonly cue: "say"; readonly text: string; readonly shouldHoldFull?: boolean }
  /** Flushes any reply step held back from `transcript_full.jsonl`. */
  | { readonly cue: "flushFull" }
  /** The model is done: the turn ends, or goes on as the `Stop` hook answers. */
  | { readonly cue: "endTurn" }
  /** The model makes a call; the answer of the hooks run before it. */
  | {
      readonly cue: "call";
      readonly callId: string;
      readonly name: string;
      readonly args: JsonObject;
      readonly step?: number | undefined;
    }
  /** The command of a call it was let make is started. */
  | {
      readonly cue: "launch";
      readonly callId: string;
      readonly isUnmarked?: boolean;
      readonly shell?: string;
    }
  /**
   * What the call at `step` came to. `RUNNING` leaves it in the background. A command that ended is `DONE` with its
   * `exitCode`, whatever the code, as `agy` records it; `ERROR` is a step `agy` itself could not run.
   */
  | {
      readonly cue: "result";
      readonly step: number;
      readonly status: "DONE" | "RUNNING" | "ERROR";
      readonly text: string;
      readonly exitCode?: number;
    }
  /** A message to the conversation from a task or a subagent. How a command left running ended, `agy` says itself. */
  | { readonly cue: "word"; readonly sender: string; readonly text: string }
  | {
      readonly cue: "mcp";
      readonly server: string;
      readonly method: string;
      readonly params: JsonObject;
      readonly id?: string;
    }
  /** The call at `step` started a subagent. One that is `busy` goes on by itself; any other takes a step when cued. */
  | {
      readonly cue: "subagent";
      readonly step: number;
      readonly conversation: string;
      readonly prompt: string;
      readonly isBusy: boolean;
    }
  /** The subagent takes its next step, or says once more that it ended. */
  | { readonly cue: "subagentStep"; readonly conversation: string }
  /** `agy`'s own tool killed the subagent: it takes no step again, and runs no hook of its end. */
  | { readonly cue: "subagentKilled"; readonly conversation: string }
  /** Its backend drops the call it makes, so that it gives the turn up; `isKeptRunning` when `stream-json` stays open. */
  | {
      readonly cue: "giveUp";
      readonly message: string;
      readonly canRetry: boolean;
      readonly isKeptRunning?: boolean;
    }
  | { readonly cue: "exit"; readonly code: number };

/** One message `agy` read: a person's, with what it was told beside it before the model saw it. */
interface HeardMessage {
  readonly text: string;
  readonly told: readonly string[];
  isOpen: boolean;
}

interface StartedJob {
  readonly callId: string;
  readonly step: number;
  readonly pid: number;
  readonly commandLine: string;
  /** Its call was answered while it ran, so that its end is told in a message. */
  isLeft: boolean;
  exit: { readonly code: number | null; readonly signal: string | null } | undefined;
}

interface McpServer {
  readonly url: string;
  readonly headers: Record<string, string>;
  sessionId: string | undefined;
  tools: Json;
}

/** A subagent it runs, in a conversation of its own. */
interface Subagent {
  readonly conversation: string;
  /** How often a hook told it to go no further. */
  timesStopped: number;
  /** How often it said that it ended. */
  timesEnded: number;
}

/** The command line an announced call runs: the hook's overwrite when it gave one. */
interface AnnouncedCall {
  readonly step: number;
  readonly original: string;
  readonly bound: string;
}

/** A line of the pipe about a step, kept back while an earlier step runs. */
interface StepLine {
  readonly step: number;
  readonly line: JsonObject;
}

interface World {
  readonly control: string;
  readonly cwd: string;
  /** Where `agy` keeps each conversation's folder: in the test's own HOME. */
  readonly brain: string;
  readonly args: readonly string[];
  readonly addDirs: readonly string[];
  readonly plan: FakeAgyPlan;
  readonly conversation: string;
  /** The next step of each conversation. */
  readonly steps: Map<string, number>;
  readonly messages: HeardMessage[];
  /** Calls of the conversation with no end yet. */
  readonly running: Set<number>;
  /** Those of them the model waits for: they came to nothing yet, not even to work in the background. */
  readonly awaited: Set<number>;
  untold: readonly StepLine[];
  readonly heldFull: JsonObject[];
  /** The reply the model is writing: its step, and what it wrote so far. */
  reply: { readonly step: number; readonly text: string } | undefined;
  readonly jobs: StartedJob[];
  readonly announced: Map<string, AnnouncedCall>;
  readonly mcp: Map<string, McpServer>;
  readonly subagents: Map<string, Subagent>;
  /** Its model calls and ends of turns, one after the other. */
  turn: Promise<void>;
  /** The model is in a turn: a word that comes is read before its next call. */
  isWorking: boolean;
  /** The turn is over but for what runs in the background, and the next word wakes the model. */
  isAsleep: boolean;
  nextMcpId: number;
}

/** A record in `agy`'s own spelling. */
function written(record: JsonObject): string {
  return JSON.stringify(record, (_key: string, value: unknown): unknown => {
    if (isObject(value)) {
      return snakeCased(value);
    }
    return value;
  });
}

/** One line of the pipe. */
function print(line: JsonObject): void {
  process.stdout.write(`${written(line)}\n`);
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

/** Appends `line` to each file. */
function appendLine(line: JsonObject, paths: readonly string[]): void {
  shell('line=$1; shift; for path; do printf \'%s\\n\' "$line" >> "$path" || exit 1; done', [
    JSON.stringify(line),
    ...paths,
  ]);
}

/** What it did, for a test that asks once the program has gone. */
function note(world: Pick<World, "control">, event: JsonObject): void {
  appendLine({ pid: process.pid, ...event }, [`${world.control}/log.jsonl`]);
}

/**
 * Whether something of the group still runs. A group of the dead alone is refused by macOS, and is no more by Linux.
 */
function isGroupThere(leader: number): boolean {
  try {
    return process.kill(-leader, 0);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")) {
      return false;
    }
    throw error;
  }
}

function killGroup(leader: number): void {
  signalOwnGroup(process, leader, "SIGKILL");
}

/** Ends the program as a crash would, once the cue that asked for it has been answered. */
function exitSoon(code: number): void {
  setTimeout(() => process.exit(code), 0);
}

/** Gives the turn up in its own words; ends unless `isKeptRunning` keeps `stream-json` open (agy 1.6.4). */
function giveUp(
  message: string,
  options: { readonly canRetry: boolean; readonly isKeptRunning?: boolean },
): void {
  process.stderr.write(`AGY_ERROR: ${written({ shortError: message, retryable: options.canRetry })}\n`);
  print({ event: "result", result: { status: "ERROR", error: message, finishedReason: "error" } });
  if (options.isKeptRunning !== true) {
    exitSoon(GAVE_UP);
  }
}

export type {
  AnnouncedCall,
  FakeAgyCue,
  FakeAgyPlan,
  HeardMessage,
  McpServer,
  StartedJob,
  StepLine,
  Subagent,
  World,
};
export { appendLine, complain, exitSoon, giveUp, isGroupThere, killGroup, note, print, shell };
