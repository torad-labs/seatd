import type { JsonRecord } from "./acp-json.types.ts";
import type { ConnectionLaunches } from "./acp-session-deps.types.ts";
import type { LaunchBindings } from "./acp-task-lifecycle.types.ts";

/*
 * What the session gives `agy` and takes from it: one conversation, and whichever process of `agy`'s runs it. How the
 * two speak is the adapter's (`drivers/agy/agy-connection.service.ts`).
 */

/** What `agy` takes only as it starts: a change of any holds in the process the next message starts. */
interface AgySettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** The folder it works in; the translator's own when none is given. */
  readonly cwd?: string | undefined;
  /** The other folders the session may work in. */
  readonly folders?: readonly string[] | undefined;
  /** The servers turned off: `agy` keeps its connection to one it was given until it ends. */
  readonly serversOff?: readonly string[] | undefined;
}

interface AgyOpening extends AgySettings {
  /** The conversation to go on with; a new one when there is none, or `agy` does not know it. */
  readonly conversation: string | undefined;
}

/** A file the person attached, as Desktop sends it. */
interface AttachedFile {
  readonly mediaType: string;
  readonly base64: string;
}

type AgyOpened =
  | {
      readonly kind: "opened";
      readonly conversation: string;
      readonly isResumed: boolean;
      /** The model `agy` runs, by its own name for it. */
      readonly model: string | undefined;
    }
  /** `reason` in `agy`'s own words; none when it ended without giving one. */
  | { readonly kind: "failed"; readonly reason: string | undefined };

interface AgyContext {
  readonly text: string;
  /** A prompt hook's note belongs to that message, and leaves with it on withdrawal. */
  readonly isForMessage?: boolean;
  /** Called as `agy` takes it in: before its next model call, which can be a later message's. */
  readonly onTold?: (() => void) | undefined;
}

interface AgyPrompt {
  /** Desktop's message identifier, kept until the hook or the pipe takes this input. */
  readonly uuid?: string;
  /** The person's message, its text blocks joined with nothing between them. */
  readonly blocks: readonly JsonRecord[];
  /** What `agy` is told with it that the person did not say. */
  readonly context: readonly AgyContext[];
  /** `agy` is to plan and change nothing. */
  readonly isPlan: boolean;
}

/**
 * `ended` when `agy` ended first; `canRetry` when `agy` says that what it gave up may work later. `isUngiven` when the
 * turn ended before `agy` was given the message: nothing of it is in the conversation.
 */
type AgentAnswer = { readonly isUngiven?: boolean } & (
  | { readonly kind: "result"; readonly result: JsonRecord }
  | { readonly kind: "refused"; readonly message: string; readonly canRetry?: boolean }
  | { readonly kind: "ended" }
);

/** What `agy` says, in the order it says it. A call is a record as the turn's drawer reads one. */
type AgyNews =
  | { readonly kind: "update"; readonly update: JsonRecord }
  /** The model does not take the effort asked for; it runs at its usual one. */
  | { readonly kind: "effort_refused"; readonly effort: string; readonly message: string }
  /** `agy` waits for leave to run the call (`allow`, `refuse`). A subagent's call is drawn in no turn. */
  | {
      readonly kind: "ask";
      readonly id: string;
      readonly call: JsonRecord;
      /** The subagent whose call it is; none for the session's own. */
      readonly subagent: string | undefined;
    }
  /** `agy` waits for the person's answer to the questions of the call (`reply`, `refuse`). */
  | { readonly kind: "question"; readonly id: string; readonly call: JsonRecord }
  /** `agy` waits for no answer to that `ask` or `question` any more. */
  | { readonly kind: "withdrawn"; readonly id: string }
  /** Every call the subagent made is over: it goes on to its next step, or ended. */
  | { readonly kind: "calls_over"; readonly subagent: string };

/** Where a subagent runs: `agy` ends one from outside only with its process, and all else that runs. */
interface SubagentPlace {
  /** What else that process runs in the background, by the names `agy` gave it. */
  readonly beside: readonly string[];
  /** Whether that process is in a turn. */
  readonly isInTurn: boolean;
  /** The process no longer has the conversation: nothing said to `agy` reaches it. */
  readonly isParked: boolean;
}

/** The actual owner and work a setting change would interrupt. Never infer idleness from a task list. */
interface AgyWork {
  readonly owner: string | undefined;
  readonly turn: object | undefined;
  readonly tasks: readonly string[];
  readonly calls: readonly string[];
  readonly steers: readonly object[];
}

interface AgyConnection {
  open(opening: AgyOpening): Promise<AgyOpened>;
  /** The folder of the files the person attached. */
  readonly attached: string;
  /** Puts a file there for `agy` to read; answers with its path. */
  saveAttached(file: AttachedFile): string;
  /** Settled with the end of the turn the message goes in: a new one, or the one `agy` is in. */
  prompt(prompt: AgyPrompt): Promise<AgentAnswer>;
  /** Removes only a message still waiting for the next hook. Already given inputs stay with the owner. */
  recallSteer?(uuid: string): boolean;
  /** Ends the turn `agy` is in, and nothing it left running in the background. */
  stop(): void;
  /**
   * Whether `agy` runs a subagent in that conversation, which then ends: at once with its process when that runs
   * nothing else, and otherwise at its next step.
   */
  stopSubagent(conversation: string): boolean;
  /** Where the subagent of that conversation runs; nothing when `agy` runs none there. */
  placeOfSubagent(conversation: string): SubagentPlace | undefined;
  /**
   * Ends the process that runs the subagent, with all it runs. The conversation goes on in the next one. `ended` is
   * told each background command, by the name `agy` gave it, once it is seen to have ended.
   */
  endSubagentProcess(conversation: string, ended: (task: string) => void): void;
  /**
   * Has `agy` act on what the person did in Desktop, told to it as no words of theirs: in the turn it is in, or in one
   * of its own when it is in none.
   */
  act(text: string): void;
  /** Publish settings only at the boundary where a new owner can take them up. */
  atIdle?(apply: () => void): void;
  workAtRisk?(): AgyWork;
  endForChange?(ended: (task: string) => void): void;
  reopenNative?(now: () => number): Promise<number>;
  configure(settings: AgySettings): void;
  /** The session's instructions as they are now; `agy` is given what of them it does not hold. */
  instruct(brief: string | undefined): void;
  allow(ask: string): void;
  refuse(ask: string, reason: string): void;
  reply(question: string, text: string): void;
  /** Marks a transcript reply step already drawn on its user turn so a later driver read does not repeat it. */
  markStepDrawn?(stepIndex: number): void;
  /** Catches up with what `agy` wrote to its transcript and waits until `incoming()` has delivered it. */
  reconcileTranscript?(): Promise<void>;
  /** Ends once `agy` is lost or the connection is closed. */
  incoming(): AsyncIterable<AgyNews>;
  /** Why the newest process of `agy` ended, as far as is known: the signal that killed it, or else what it wrote. */
  lastWords(): string;
  /** Stops the commands this connection's `agy` ran, through its own launch witness and no other's. */
  readonly launches?: ConnectionLaunches | undefined;
  /**
   * Which `agy` connection this is: its translator's own random name and which of that translator's connections it
   * is, counted from 1 (`generationOf`, `acp-carried-records.policy.ts`). It is a value, written with the records
   * of the connection's commands, so it names the same connection to a later translator. A task's row belongs to
   * one connection, so it tells two rows of one task id apart in the diagnostics.
   */
  readonly generation?: string | undefined;
  /** What this connection's own launch witness recorded of each command its `agy` launched. */
  readonly bindings?: LaunchBindings | undefined;
  /**
   * Ends the agent's process at once, through the handle this connection holds on the process it started: that one
   * process, never a group, and nothing found by a pid. For a translator whose launcher is gone.
   */
  kill?(): void;
  close(): void;
}

export type {
  AgentAnswer,
  AgyConnection,
  AgyContext,
  AgyNews,
  AgyOpened,
  AgyOpening,
  AgyPrompt,
  AgySettings,
  AgyWork,
  AttachedFile,
  SubagentPlace,
};
