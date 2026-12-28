import type { AgyUnpinOutcome } from "../adapters/agy-state/agy-pinned-servers.sqlite.ts";
import type {
  AgyCatalogServer,
  AgyTranscriptHead,
  ContextBaselineStore,
  MemoryFileText,
  TaskPrinted,
} from "./acp-context.types.ts";
import type { SettingsHooks } from "./acp-hook-edge.types.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";
import type { PeerEdges } from "./acp-peer.types.ts";
import type { ActiveTaskSummary, TrackedTaskKind } from "./acp-task.types.ts";
import type { RowStop } from "./acp-task-lifecycle.types.ts";

/*
 * The edges of a `seatd-pipe --agy` session beyond `acp.types.ts`'s `AcpSessionDeps`, which extends this: what the
 * session holds `agy`'s tool budget to, the cancellation edge for a command `agy`
 * runs, and what `get_context_usage` reads of `agy`'s context.
 */

/**
 * What stopping a command did. Only `stopped` and `pending` signalled anything, and only `stopped` saw an exit:
 * - `stopped`: its process group was signalled, and every process of that group was then seen to have ended;
 * - `pending`: its group was signalled and was not seen to end while the stop waited, so it may still run;
 * - `uncertain`: the stop records cannot tell whether its signal was sent before, so nothing is sent until the
 *   person says what to do; it was not seen to end while the stop waited, and is watched. Its end, when seen, is nobody's stop to claim;
 * - `none`: its launch was witnessed and its group verified to hold no running process;
 * - `ambiguous`: more than one launch claims the task;
 * - `unidentified`: no launch of it was witnessed, which says nothing of whether it runs;
 * - `unverified`: its launch was witnessed, and the host would not say which processes are that launch's now;
 * - `unversioned`: its launch was recorded by another build, in a form this one does not read as a process.
 */
type CommandStop =
  | "stopped"
  | "pending"
  | "uncertain"
  | "none"
  | "ambiguous"
  | "unidentified"
  | "unverified"
  | "unversioned";

/** `SIGTERM` asks a command to end; `SIGKILL` ends it as it stands, with whatever it had not saved. */
type StopSignal = "SIGTERM" | "SIGKILL";

/**
 * The command a `stop_task` names: the launch its invocation was bound to, by that launch's own token. The task is
 * named for the log alone, and is never looked up.
 */
interface CommandStopTarget {
  readonly taskId: string;
  /** The token the connection's hook gave the invocation; none for an invocation no launch was bound to. */
  readonly token: string | undefined;
  /**
   * What the person chose to send a command that an earlier stop signalled, or may have
   * (`acp-command-stop-ask.service.ts`); nothing for a press of Stop.
   */
  readonly again?: StopSignal | undefined;
  /** Stop alone: called before waiting for exit, only on delivery or joining a known delivery. */
  noteDelivered?(): void;
}

/**
 * What a command stop did. A launch that was signalled, or may have been, and is not yet seen to end carries `ended`,
 * which settles `true` once its whole group is seen to have ended and `false` when its connection closes first, with
 * nothing seen.
 */
type CommandStopResult =
  | { readonly outcome: "stopped" }
  | {
      readonly outcome: "pending";
      readonly ended: Promise<boolean>;
      /** The signal was an earlier stop's: this one sent nothing. */
      readonly isEarlier: boolean;
    }
  | { readonly outcome: "uncertain"; readonly ended: Promise<boolean> }
  | { readonly outcome: Exclude<CommandStop, "stopped" | "pending" | "uncertain"> };

/**
 * What one `agy` connection's own launch witness (`acp-launch-witness.adapter.ts`) does for the commands that
 * connection ran, and only for them: no other connection's calls are seen or stopped through it.
 */
interface ConnectionLaunches {
  /**
   * Stops only through a handle bound to this invocation. Without one, it must not signal or report exit. A launch
   * already signalled is signalled again only as the person chose (`again`): a press of Stop alone waits on the exit.
   */
  stopCommand(target: CommandStopTarget): Promise<CommandStopResult>;
  /**
   * Watches the witnessed launch and signals nothing: `true` once its whole group is seen gone, `false` when the
   * connection closes first. Nothing when the launch is not verified as this connection's, or it has no witness.
   */
  watchCommand?(target: CommandStopTarget): Promise<boolean> | undefined;
}

/** A row Desktop is still shown for a command of an earlier connection (`acp-carried-launches.policy.ts`). */
interface CarriedRow {
  readonly rowId: string;
  /**
   * The name the session knows the row's tool use by: its call's id, or for a task's row the task's own name, which
   * Desktop is never told (`ofCall`).
   */
  readonly toolUseId: string;
  readonly taskType: TrackedTaskKind;
  readonly isBackgrounded: boolean;
  /** The connection the command was started on. */
  readonly generation: string;
  /** The name `agy` gave the command's task; none while it had named none. */
  readonly task?: string | undefined;
  /**
   * The drawn call a task's row was left of, which Desktop is told the row under; none for a call's own row and for
   * a row recorded before this was kept.
   */
  readonly ofCall?: string | undefined;
  /** What the row said, when this translator drew it itself; none for a row another translator left. */
  readonly description: string | undefined;
  /** What a Stop of its invocation did on the connection that recorded it (`RowStop`); none when none did. */
  readonly stop?: RowStop | undefined;
}

/** What became of a carried command, read now (`CarriedClass`, `acp-carried-launches.policy.ts`). */
type CarriedState =
  | { readonly kind: "restored" }
  | { readonly kind: "gone" }
  | { readonly kind: "unresolved"; readonly words: string };

/**
 * The commands that outlived the connection they were started on, in the runtime folders this translator holds
 * (`acp-connection-witnesses.adapter.ts`): its own earlier connections', and those it took over from a translator of
 * the same session. Each is reached by its row alone, through the folder it was recorded in, and by no name.
 */
/**
 * Where a row no folder of this translator's holds was found: `absent` when every place it could be recorded was
 * read and none records it; `elsewhere` when a folder another translator may hold records it, where nothing of it
 * can be verified; `unversioned` when a record under its id is no record of this build's; `unread` when a place it
 * could be recorded could not be read, which is no evidence that it is not there.
 */
type RowPlace = "absent" | "elsewhere" | "unversioned" | "unread";

/** What one reading of the folders held found of a carried row. */
interface CarriedFound {
  readonly rowId: string;
  /** What the host said of the row's command; nothing for a row this translator no longer holds. */
  readonly state: CarriedState | undefined;
  /** Watches the row's command as `CarriedLaunches.watch` does, by what that same reading found of its folder. */
  watch(): Promise<boolean> | undefined;
}

interface CarriedLaunches {
  /**
   * Settles once the folders an earlier translator of the session left were all looked at, and the session's taken
   * over: until then a row of theirs may not be held yet. It never fails.
   */
  settled(): Promise<void>;
  /**
   * The rows held, each id once, as this translator retains them: nothing is read for it, so a row whose record
   * cannot be read just now is among them all the same.
   */
  rows(): readonly CarriedRow[];
  /** The row held under `rowId`, as it is known now; nothing when none is held. */
  rowOf(rowId: string): CarriedRow | undefined;
  /** What the host says of the row's command now. Nothing is signalled. */
  stateOf(rowId: string): Promise<CarriedState | undefined>;
  /**
   * What the host says of each row's command, a bounded batch of rows at a time, with the event loop turning before
   * each batch: whoever shows many rows is served a control, or the launcher's death, between two batches.
   */
  statesOf(rowIds: readonly string[]): AsyncIterable<readonly CarriedFound[]>;
  /** Stops the row's command through its own folder's witness, as `ConnectionLaunches.stopCommand` does. */
  stop(rowId: string, again?: StopSignal): Promise<CommandStopResult | undefined>;
  /** `true` once the row's command is seen gone, `false` when the translator ends first; nothing when unverified. */
  watch(rowId: string): Promise<boolean> | undefined;
  /** Desktop is shown the row: it is listed among the running rows until it is forgotten. */
  list(row: ActiveTaskSummary): void;
  listed(): readonly ActiveTaskSummary[];
  /**
   * The row is to be told its end. True when it is forgotten: its record is removed and it is listed no longer.
   * False when the evidence does not let it be removed (it was lost with its connection, more than one folder claims
   * it, or its record or its folder is not known): it then stays listed and recorded, and is told no end.
   */
  forget(rowId: string): boolean;
  /** Where a row this translator does not hold is recorded, read now, a bounded batch of folders at a time. */
  whereIs(rowId: string): Promise<RowPlace>;
  /**
   * Whether a row still held for an earlier connection is known by the name: the id Desktop knows it by, or a
   * name `agy` gave its invocation. What `agy` says of such a name may be of that earlier command.
   */
  isCarriedName(name: string): boolean;
  /**
   * Whether any row that outlived its connection while this translator ran is, or was, known by the name: by any name
   * it had while it was shown, and after it was forgotten too. What that command left in `agy`'s transcript can be
   * read at any time, so the name is an earlier connection's for as long as the translator runs.
   */
  wasCarriedName(name: string): boolean;
}

interface OwnedScheduleClock {
  now(): number;
  armAt(at: number, wake: () => void): () => void;
}

/** The folders on disk a session can be moved to or given, and Claude's own files of the session, which move with it. */
interface WorkFolders {
  /** The real folder `path` names, `~` the home folder and a relative one from `from`; none when it names no folder. */
  find(path: string, from: string): Promise<string | undefined>;
  /** Whether the person trusts the folder, as Claude Code keeps it. */
  isTrusted(folder: string): Promise<boolean>;
  /**
   * From here on Claude's files of the session are those of `folder`, its transcript moved there. Throws, moving
   * nothing, when that cannot be done.
   */
  moveSession(sessionId: string, folder: string): void;
}

interface AcpSessionEdges extends PeerEdges {
  readonly workFolders: WorkFolders;
  readonly ownedScheduleClock?: OwnedScheduleClock | undefined;
  /** The commands that outlived their connection; none where launches are not witnessed. */
  readonly carriedLaunches?: CarriedLaunches | undefined;
  /**
   * Whether the launcher that started this translator is gone (`acp-parent-watch.adapter.ts`). The session is then
   * closed with nobody to wait for: `agy` is ended at once and its connection closed before the transcript is flushed.
   */
  isLauncherGone?(): boolean;
  /** The Claude Code settings hooks the session runs (`acp-hooks.service.ts`); none runs none. */
  readonly hooks?: SettingsHooks | undefined;
  /** What Desktop is told of the session's hooks (`acp-hooks-listing.policy.ts`). */
  readonly hooksListing: JsonRecord;
  /**
   * The servers the person keeps from the agent or routes through the bridge, read once at start (`--agy-mcp-share`).
   */
  readonly mcpShare?: McpShare | undefined;
  /** The context size at which the agent compacts on its own (`--agy-compact-at`); none when it is not known to. */
  readonly compactAt?: number | undefined;
  /** Each conversation's measured baseline, so a resumed bridge has it. */
  readonly contextBaselines?: ContextBaselineStore | undefined;
  /** The head of the conversation's own transcript. */
  readAgyTranscriptHead?(agySessionId: string): Promise<AgyTranscriptHead | undefined>;
  /**
   * Takes a dead launcher's bridge servers out of an `agy` conversation's own metadata, before it is resumed
   * (`agy-pinned-servers.sqlite.ts`); whether it now holds none, or why it was left as it was.
   */
  unpinAgyConversation?(agySessionId: string): Promise<AgyUnpinOutcome>;
  /** The catalog folders `agy` wrote for these servers. */
  readAgyCatalog?(
    serverNames: readonly string[],
    options?: { readonly isDescribed: boolean },
  ): Promise<readonly AgyCatalogServer[]>;
  /** The rule files `agy` loads itself for this session's folder. */
  readAgyRuleFiles?(): Promise<readonly MemoryFileText[]>;
  /** The end of what `agy` logged of a task, by its own name for it. */
  readAgyTaskLog?(task: string): Promise<TaskPrinted | undefined>;
  /** The servers in `agy`'s own MCP config (`--agy-own-mcp-config`), read once at start, names and transports only. */
  readonly ownMcpServers?: readonly OwnMcpServer[] | undefined;
  /** Re-reads `agy`'s own MCP config when Desktop refreshes or reconnects servers, names and transports only. */
  readOwnMcpServers?(): Promise<readonly OwnMcpServer[] | undefined>;
  /** Claude's memory files for this session's folder that `agy` does not load itself. */
  readClaudeMemory?(): Promise<readonly MemoryFileText[]>;
  /**
   * Grace window (ms) after a no-tool-call reply step with no tracked drawer tasks before treating an unanswered
   * prompt as held open by hidden background work (e.g. `send_message` to an existing subagent or timer).
   */
  readonly replySettleMs?: number | undefined;
  /**
   * How long (ms) a message whose request `agy` answered without saying what became of it waits for `agy`'s
   * transcript to show its read, which `agy` can write after the answer (`acp-inbox-cancel.service.ts`).
   */
  readonly readSettleMs?: number | undefined;
  /** Maximum wait (ms) for a cancelling background prompt before detaching a hung `agy` process. */
  readonly cancelTimeoutMs?: number | undefined;
  /**
   * How long (ms) a command stop that saw its command gone only after it had answered leaves `agy` to report that
   * command's own outcome, before the task ends as stopped (`acp-session-stop.service.ts`).
   */
  readonly stopSettleMs?: number | undefined;
  /**
   * How long (ms) a subagent stop waits for the subagent to end at its next step, before `agy`'s model is told to end
   * it (`acp-subagent-end.service.ts`), and a stop only `agy` can make for its task to end.
   */
  readonly stopConfirmMs?: number | undefined;
  /** How long (ms) `agy`'s model may take to end a stopped subagent before its process is ended, or the person asked. */
  readonly subagentKillMs?: number | undefined;
}

export type {
  AcpSessionEdges,
  CarriedFound,
  CarriedLaunches,
  CarriedRow,
  CarriedState,
  CommandStop,
  CommandStopResult,
  CommandStopTarget,
  ConnectionLaunches,
  OwnedScheduleClock,
  RowPlace,
  StopSignal,
  WorkFolders,
};
