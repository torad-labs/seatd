import type { ActivityRecord, ActivityState } from "#kernel/activity-record.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { IsolationSummary } from "#kernel/isolation.ts";
import type { SeatKind } from "#kernel/seat-classification.ts";
import type { SeatName } from "#kernel/seat-name.ts";

export type ScreenHash = number;

export interface NoScreen {
  readonly kind: "noScreen";
  readonly seat: SeatName;
}

export interface StoredDeclaration {
  readonly seat: SeatName;
  readonly provider: string;
  readonly workDir: string;
  readonly model: string | undefined;
  readonly effort: string;
  readonly extraArgs: readonly string[];
  readonly harnessSessionId: string | undefined;
}

/**
 * A seat's declaration as status reads it: the stored row, a row that is stored but damaged and cannot
 * be read back, or none, for a seat that never had one.
 */
export type StatusDeclarationRead =
  | { readonly kind: "declared"; readonly declaration: StoredDeclaration }
  | { readonly kind: "damaged" }
  | { readonly kind: "none" };

/** What the seat runs, where, who asked for it and since when, as the seats service keeps it (`seat-launch.ts`). */
export interface StatusLaunchSnapshot {
  readonly isolation?: IsolationSummary | undefined;
  readonly argv: readonly string[] | undefined;
  readonly workDir: string;
  /** The requester's principal spelling; undefined when the daemon does not know it. */
  readonly requester: string | undefined;
  readonly startedAt: number | undefined;
}

export interface StatusProcessSnapshot {
  readonly pid: number | undefined;
  readonly hasExited: boolean;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
  /** The seat's episode id, when the seats service names one: with the pid, it tells one execution from the next. */
  readonly id?: string | undefined;
  /** The seat's work label, read with its process; status answers it beside the process section, not in it. */
  readonly work?: string | undefined;
  /** The seat's launch, read with its process and answered after `work`. */
  readonly launch?: StatusLaunchSnapshot | undefined;
  /** Optional classification (`"interactive"` default or `"worker"`). */
  readonly kind?: SeatKind | undefined;
  /** Whether the seat is marked ephemeral (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

export interface StatusScreenSnapshot {
  readonly hash: ScreenHash;
  /** Output the terminal produced never reached this screen; true until a whole replay rebuilds it. */
  readonly isIncomplete: boolean;
}

/**
 * The pressure on the seat's current run, as the seats service counted it since the run began in this daemon: whether
 * input would be refused now, the input its terminal refused, and how often the terminal holder dropped its output.
 */
export interface StatusPressureSnapshot {
  /** Why a keystroke written now would be refused; undefined when it would be taken. */
  readonly inputBlocked: InputRefusal | undefined;
  /** Caller input refused since the run began, by reason, each in the order it first happened. */
  readonly inputRefused: ReadonlyMap<InputRefusal, number>;
  /** How often the terminal holder reported dropping output this daemon never received. */
  readonly outputGaps: number;
}

export interface StatusEpisodeSnapshot {
  readonly label: string | undefined;
  readonly startedAt: number;
}

export interface StatusAssistantSnapshot {
  readonly text: string;
  readonly source: "transcript" | "screen" | "none";
}

export type StatusActivityState = ActivityState;

/** What a list row carries of a seat's one reading: the protocol-1 word, the assessed state, and its program's scope. */
export interface ListedActivity {
  /** What `activity` says: an assessment that is unknown is reported as working (`reportedStateOf`). */
  readonly reported: StatusActivityState;
  /** What the daemon assessed, `unknown` included; undefined when no reading was taken. */
  readonly assessed: StatusActivityState | undefined;
  /** Whether the seat's program ran in another scope than the seat's own; false when no reading was taken. */
  readonly hasChangedScope: boolean;
  /** Epoch milliseconds when this active seat last produced output; undefined when none or after exit. */
  readonly lastOutputAt?: number | undefined;
  /** Elapsed milliseconds since this active seat last produced output (or started); undefined after exit. */
  readonly silenceMs?: number | undefined;
}

/** Cheap observations of the owned process set, independent of transcript descriptor inspection. */
export interface StatusProcessActivityObservation {
  readonly sampledAt: number;
  readonly coverage: "scope" | "tree" | "unknown";
  readonly processCount: number;
  readonly cpuDeltaTicks: number | undefined;
  readonly hasRunnable: boolean;
  readonly hasIoWait: boolean;
  /** Any nonterminal wait or unobserved sibling thread can still be doing I/O behind a prompt. */
  readonly hasUnresolvedWaits: boolean;
  readonly terminalInputCount: number;
  readonly terminalInputOrigin?: "holder";
  readonly isComplete: boolean;
  readonly uncertainties: readonly string[];
}

export interface StatusActivityEvidence {
  readonly state: StatusActivityState;
  readonly reason: string;
  readonly coverage: "scope" | "tree" | "unknown";
  readonly sampledAt: number;
  readonly processCount: number;
  readonly cpuDeltaTicks: number | undefined;
  readonly terminalInputCount: number;
  readonly uncertainties: readonly string[];
}

/** Optional program knowledge supplied by the reloadable profile. */
export interface StatusPatterns {
  readonly working: readonly RegExp[];
  readonly idle: readonly RegExp[];
  readonly waiting: readonly RegExp[];
  readonly idleAfterMs: number;
}

export interface StatusActivityObservation {
  readonly observedAt: number;
  readonly openedAt: number | undefined;
  readonly startedAt?: number | undefined;
  readonly lastOutputAt: number | undefined;
  readonly frame: string | undefined;
  readonly patterns: StatusPatterns | undefined;
  readonly processes?: StatusProcessActivityObservation | undefined;
  readonly turn?: ActivityRecord | undefined;
  readonly program?: ActivityRecord | undefined;
}

export interface StatusActivity {
  readonly state: StatusActivityState;
  readonly source: "process" | "profile" | "output";
  readonly observedAt: number;
  readonly lastOutputAt: number | undefined;
  readonly silenceMs?: number | undefined;
  readonly silentSince?: number | undefined;
  readonly evidence: StatusActivityEvidence;
}

export interface StatusResult {
  readonly seat: SeatName;
  readonly process: StatusProcessSnapshot;
  readonly processSource: "process";
  readonly screen: StatusScreenSnapshot | undefined;
  readonly screenSource: "screen" | "none";
  readonly episode: StatusEpisodeSnapshot | undefined;
  readonly episodeSource: "episode" | "none";
  /** Absent when the seat has no row, or its row is damaged; the source says which. */
  readonly declaration: StoredDeclaration | undefined;
  readonly declarationSource: "declaration" | "damaged" | "none";
  readonly lastAssistant: StatusAssistantSnapshot;
  readonly activity?: StatusActivity | undefined;
  /** Epoch milliseconds when this active seat last produced output; undefined when absent or after exit. */
  readonly lastOutputAt?: number | undefined;
  /** Elapsed milliseconds since this active seat last produced output (or started); undefined after exit. */
  readonly silenceMs?: number | undefined;
  /** The work the seat is part of, as its caller labelled it; undefined when none did. */
  readonly work: string | undefined;
  /** What the seat runs and who started it; undefined for a seat with no generation of its own. */
  readonly launch?: StatusLaunchSnapshot | undefined;
  /** The pressure on the seat's run; undefined for a seat with no generation of its own. */
  readonly pressure?: StatusPressureSnapshot | undefined;
  /** Whether the seat's program runs in another scope than the seat's own. */
  readonly hasChangedScope: boolean;
  /** Optional classification (`"interactive"` default or `"worker"`). */
  readonly kind?: SeatKind | undefined;
  /** Whether the seat is marked ephemeral (`false` default). */
  readonly isEphemeral?: boolean | undefined;
  /** Bounded key/value metadata tags (`{}` default). */
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

export interface StatusFailure {
  readonly kind: "unknownSeat";
  readonly seat: SeatName;
}
