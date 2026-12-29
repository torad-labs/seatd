import type { FactHead, InteractionFact } from "./acp-interaction.types.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import type { AppResult } from "./acp-mcp-app.types.ts";
import type { TrackedTaskKind } from "./acp-task.types.ts";

/*
 * The work of a session beside who said what to whom (`acp-interaction.types.ts`): what `agy` says as it says it, the
 * tools it calls, the tasks it leaves running and what a turn used. The drawer tells it (`TurnOutput`) at the places
 * it decides, and the same trace numbers it in the same order.
 */

/**
 * A piece of what `agy` wrote in its open turn, as it came. `end`, with no text, when the message those pieces are of
 * is whole though no call or turn's end says so, as an attempt thrown away is: what `agy` writes next is another.
 */
interface SaidFact extends FactHead {
  readonly kind: "said";
  readonly status: "text" | "thinking" | "end";
  readonly turn: string;
  readonly text: string;
}

interface ToolStartedFact extends FactHead {
  readonly kind: "tool";
  readonly status: "started";
  /**
   * The invocation's own id, on every connection of the session: `agy` may use its id for a call again, and this one
   * is never used twice.
   */
  readonly call: string;
  readonly turn: string;
  readonly tool: string;
  readonly title: string | undefined;
  readonly input: JsonRecord;
}

interface ToolEndedFact extends FactHead {
  readonly kind: "tool";
  readonly status: "ended";
  readonly call: string;
  readonly turn: string;
  /** `lost` when its turn ended first, or its connection did. */
  readonly outcome: "ok" | "error" | "lost";
  readonly output: string | undefined;
  /** Identity of the saved user row, also used for its live tool result. */
  readonly resultUuid?: string | undefined;
  /** What Desktop draws the call's MCP app from, when it opened one. */
  readonly app?: AppResult | undefined;
  /** The transcript no longer holds this call. Its loss needs no synthetic reply. */
  readonly isCompacted?: true;
}

/** A result the drawer saw without an open call. Show it, but do not invent a tool lifetime. */
interface ToolReportFact extends FactHead {
  readonly kind: "toolReport";
  readonly resultUuid?: string | undefined;
  readonly status: "shown";
  readonly call: string;
  readonly text: string;
  readonly isError: boolean;
}

/** Work that has its own row and lifetime, including a command the agent is still waiting for. */
interface TaskStartedFact extends FactHead {
  readonly isForeground?: true;
  readonly kind: "task";
  readonly status: "started";
  readonly task: string;
  readonly work: TrackedTaskKind;
  readonly title: string;
  /** The turn open when it was let go; none between turns. */
  readonly turn: string | undefined;
}

interface TaskEndedFact extends FactHead {
  readonly kind: "task";
  readonly status: "ended";
  readonly task: string;
  /** `unreported` when it no longer runs and nothing said how it ended. */
  readonly outcome: TaskOutcomeTold;
  readonly summary: string | undefined;
}

type TaskOutcomeTold = "completed" | "failed" | "stopped" | "unreported";

/**
 * What a turn that has ended used, and what went wrong in it. It follows the turn's end, as it is read after it, and
 * comes before the next message is given to `agy` on that connection and before its next turn. A turn whose message
 * is given again, and one its connection was let go of in, may have none.
 */
interface TurnUsedFact extends FactHead {
  readonly kind: "used";
  readonly status: "turn";
  readonly turn: string;
  readonly model: string;
  /** How much context the model has. */
  readonly window: number;
  readonly tokens: TokenCounts;
  /** All the tokens the turn was billed, when `agy` said. The counts by kind may be of its last step alone. */
  readonly billed: number | undefined;
  readonly context: number | undefined;
  readonly durationMs: number;
  readonly error: string | undefined;
}

interface SettingsHeld {
  readonly model?: string | undefined;
  /** Null when the session holds none any more. */
  readonly effort?: string | null | undefined;
  readonly mode?: string | undefined;
}

/** What the session was started with or told to use. */
interface SettingsFact extends FactHead {
  readonly kind: "settings";
  readonly status: "session";
  readonly settings: SettingsHeld;
}

/** `over` when the wait for a compaction ended and none was seen. */
interface CompactionFact extends FactHead {
  readonly kind: "compaction";
  readonly status: "started" | "finished" | "over";
  readonly tokensBefore: number | undefined;
}

/** What a session says of itself rather than of its answer. */
type NoteFact = SettingsFact | CompactionFact;
type Noted = Told<SettingsFact> | Told<CompactionFact>;
type Told<Fact> = Omit<Fact, keyof FactHead>;

interface TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWritten: number;
}

type WorkFact =
  | SaidFact
  | ToolStartedFact
  | ToolEndedFact
  | ToolReportFact
  | TaskStartedFact
  | TaskEndedFact
  | TurnUsedFact
  | NoteFact;

type SessionFact = InteractionFact | WorkFact;

/** Where the trace's facts go: the edge that keeps or shows them. The trace itself writes nowhere. */
type InteractionObserver = (fact: SessionFact) => void;

interface RunningTask {
  readonly isForeground?: true;
  readonly task: string;
  readonly work: TrackedTaskKind;
  readonly title: string;
}

interface TaskEnding {
  readonly task: string;
  readonly outcome: TaskOutcomeTold;
  readonly summary: string;
}

/** What the drawer drew of a turn, and of the work beside it. */
type TurnOutput =
  | { readonly kind: "text" | "thinking"; readonly text: string }
  /** The open message was closed before a call or the turn's end closed it. */
  | { readonly kind: "message-end" }
  | { readonly kind: "tool-compacted"; readonly call: string }
  /** A tool call begins: the turn's text before it was progress and not its reply. */
  | { readonly kind: "call" }
  | {
      readonly kind: "tool";
      readonly call: string;
      readonly tool: string;
      readonly title: string | undefined;
      readonly input: JsonRecord;
    }
  | {
      readonly kind: "tool-result";
      readonly resultUuid?: string | undefined;
      readonly app?: AppResult | undefined;
      readonly isUnpaired?: boolean;
      readonly call: string;
      readonly text: string;
      readonly isError: boolean;
    }
  /** Every task running now. */
  | { readonly kind: "tasks"; readonly running: readonly RunningTask[] }
  | ({ readonly kind: "task-end" } & TaskEnding)
  | Noted
  | ({ readonly kind: "used" } & Omit<TurnUsedFact, keyof FactHead | "kind" | "status" | "turn">);

export type {
  InteractionObserver,
  Noted,
  NoteFact,
  RunningTask,
  SaidFact,
  SessionFact,
  SettingsHeld,
  TaskEndedFact,
  TaskEnding,
  TaskOutcomeTold,
  TaskStartedFact,
  TokenCounts,
  ToolEndedFact,
  ToolStartedFact,
  TurnOutput,
  TurnUsedFact,
  WorkFact,
};
