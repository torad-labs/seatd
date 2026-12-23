import type { PipeHarnessMap } from "@seatd/pipe-plan";
import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { ActivityRecordRules } from "#kernel/activity-record.ts";
import type { InputBox } from "#kernel/input-box.ts";
import type { SinceRule } from "#kernel/record-rules.ts";
import type { Result } from "#kernel/result.ts";
import type { PipeInbox, PipeRecordRule } from "./pipe-inbox.types.ts";
import type { PipeTurn } from "./pipe-turn.policy.ts";
import type { ScreenStateRules } from "./screen-state.types.ts";

/**
 * One harness a seat runs, described once (16-provider-profiles.md). The built-in profiles and the
 * ones configuration adds are values of this shape, and every consumer reads only the part it needs,
 * through a port of its own that the composition root satisfies from the catalog.
 */
/** The records that start a tool use and those that end it, each naming the use's id. */
export interface ToolRecordRules {
  readonly started: readonly PipeRecordRule[];
  readonly ended: readonly PipeRecordRule[];
  /** How a record says which of the program's messages wrote it; absent for a program that does not say. */
  readonly inMessage?: readonly PipeRecordRule[] | undefined;
}

/**
 * `status.transcript.model`: which records move the start of the model's silence, first matching rule deciding, and
 * which start and end the program's tool uses, for who a silent turn waits on.
 */
export interface ModelRecordRules {
  readonly since: readonly SinceRule[];
  readonly tools: ToolRecordRules;
}

/** `status.transcript`: the turn's lifecycle records, and what the transcript says of the model's output. */
export type TranscriptStatusRules = ActivityRecordRules & { readonly model?: ModelRecordRules | undefined };

export interface TurnRecord {
  readonly match: Readonly<Record<string, string>>;
}

export interface TurnEndRecord extends TurnRecord {
  /** The turn was stopped, and what the program said last in it is no reply. */
  readonly isInterrupted: boolean;
}

/** `terminalTurn`: the records that begin and end a turn, each known by its fields. */
export interface TerminalTurnRules {
  readonly ended: readonly TurnEndRecord[];
  /** What is written before this record in a turn is the program's own, however it is marked. */
  readonly opened?: readonly TurnRecord[] | undefined;
}

/** `pipeAdapter`: a built-in adapter's name, or the definition of another kind. */
export type PipeAdapterSpec = string | Readonly<Record<string, unknown>>;

export interface HarnessProfile {
  /** The provider name a declaration stores and the wire carries. */
  readonly provider: string;
  /** Validated JSON and the explicit patch, retained for recursive runtime overrides. */
  readonly definition?: Readonly<Record<string, unknown>>;
  readonly overrides?: Readonly<Record<string, unknown>> | undefined;
  readonly warnings?: readonly string[];
  readonly screenState?: ScreenStateRules | undefined;
  readonly status?:
    | {
        readonly working: readonly RegExp[];
        readonly waiting: readonly RegExp[];
        readonly idle: readonly RegExp[];
        readonly idleAfterMs: number;
        readonly transcript?: TranscriptStatusRules | undefined;
        readonly record?: ActivityRecordRules | undefined;
      }
    | undefined;
  /** How the seat's executable is found. */
  readonly executable: ExecutableRule;
  /** Additional launch basenames sharing this UI; never command rewrites or provider names. */
  readonly executableAliases?: readonly string[] | undefined;
  /** How a fresh start pins a session, and how a resume or restart continues one. */
  readonly sessions: HarnessSessions;
  /** The text a started seat is woken with, without its carriage return; undefined: never woken. */
  readonly wakeText: string | undefined;
  /**
   * The protocol the program's native inbox speaks, which a pipe seat's messages go through; a terminal seat is
   * typed into whatever this says. Absence: a pipe seat takes no messages. A missing inbox never selects typing.
   */
  readonly messageChannel?: "claudePeer" | undefined;
  /** How often messages may be sent, and how many may be outstanding. */
  readonly messagePacing?:
    | {
        readonly minIntervalMs: number;
        readonly duplicateWindowMs: number;
        readonly maxOutstanding: number;
      }
    | undefined;
  /**
   * The line a pipe seat's program reads as a person's own turn, `{text}` where the words go (pipe-turn.policy.ts);
   * undefined: a pipe seat of this program takes no turn of its user's from seatd.
   */
  readonly pipeTurn?: PipeTurn | undefined;
  /**
   * The adapter that reads and drives this program's pipe (docs/pipe-adapters-v2.md): a built-in name or a definition,
   * which `seatd-pipe` checks when it opens it. A managed session asks for it with the adapter `profile`; undefined:
   * the program has none.
   */
  readonly pipeAdapter?: PipeAdapterSpec | undefined;
  /**
   * How the program's transcript ends a turn, for a managed session run in a terminal (docs/managed-pipes.md);
   * undefined: seatd never says a terminal turn of this program ended.
   */
  readonly terminalTurn?: TerminalTurnRules | undefined;
  /** Desktop result.usage counts a completed turn, not a cumulative session or the last model call. */
  readonly pipeUsage?: "turn" | undefined;
  /**
   * What a pipe seat's inbox writes into the program's input and reads from its transcript (pipe-inbox.policy.ts,
   * 34-seat-inbox.md section 14); undefined: a pipe seat of this program has no inbox.
   */
  readonly pipeInbox?: PipeInbox | undefined;
  /**
   * How a pipe seat's launcher swaps the program when Desktop switches to or from a model another program serves
   * (pipe-model-switch.policy.ts, 32-pipe-seats.md section 2.1); undefined: every line reaches the program it started.
   */
  readonly pipeModelSwitch?: PipeModelSwitch | undefined;
  /** Multiple model switches when more than one translator serves prefixes for this program. */
  readonly pipeModelSwitches?: readonly PipeModelSwitch[] | undefined;
  /**
   * Where Splice's map of which program each Desktop model runs on is, and how seatd starts each of those programs
   * (pipe-harness-map.policy.ts); undefined: the program's model switches are its `pipeModelSwitches` alone.
   */
  readonly pipeHarnessMap?: PipeHarnessMap | undefined;
  /** Arguments appended once to a pipe seat's launch when `bypassOnFirstLaunch` matches; absent uses Desktop's default. */
  readonly bypassArgs?: readonly string[] | undefined;
  /** The variable an optional declared loopback endpoint is passed in; undefined: no endpoint field. */
  readonly endpointEnvKey: string | undefined;
  /** How the input box is drawn, so submit reads only what is typed; undefined: the whole frame. */
  readonly inputBox: InputBox | undefined;
  /** The flags the program takes its model and effort by on its command line; undefined: it takes neither there. */
  readonly choiceFlags?: ChoiceFlags | undefined;
  /** The keys that stop the program's running turn, as typed; undefined: seatd cannot stop its turns. */
  readonly interruptKeys?: string | undefined;
  /** The dialogs that hold a paste, because Enter would answer them instead of submitting. */
  readonly heldPasteDialogs: readonly PaneDialog[];
  /** Where the transcripts live and in which known format; undefined: none the daemon reads. */
  readonly transcripts: TranscriptLayout | undefined;
  /** Where a live external process records the session it holds; undefined: it has no registry to inspect. */
  readonly sessionRegistry?: SessionRegistryLayout | undefined;
  /** How the harness's sessions are named (`sessions.name`, 33-session-names.md); undefined: seatd names none. */
  readonly sessionNaming?: SessionNaming | undefined;
  /** The directory a process launched as this harness works in; undefined when its launch does not say. */
  workDirOf(launch: LaunchedCommand): string | undefined;
}

/** The flags a program takes a declared seat's model and effort by (`--model`, `--effort`), each when it takes one. */
export interface ChoiceFlags {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

export type ExecutableRule =
  /** A bare program name found through the launch PATH; allowlisting is an explicit daemon policy. */
  | { readonly kind: "bareName"; readonly name: string }
  /** The daemon's `$SHELL` when it is an absolute path, else `fallback`. */
  | { readonly kind: "loginShell"; readonly fallback: string }
  /** A configured harness path override, else a program basename found through the launch PATH. */
  | { readonly kind: "localHarness"; readonly basename: string };

/** The argv a fresh start runs with, and the session the new process runs when that is known. */
export interface FreshStart {
  readonly extraArgs: readonly string[];
  readonly runningSessionId: string | undefined;
}

export interface HarnessSessions {
  /**
   * The argv a fresh start runs with, and the session it runs: a pin made with `newSessionId`, the one
   * the declared args name, or none known. `newSessionId` is asked only when a pin is made.
   */
  freshStart(extraArgs: readonly string[], newSessionId: () => string): FreshStart;
  /** The declared args a resume or restart keeps in front of its own argv. */
  argsKeptOnResume(extraArgs: readonly string[]): readonly string[];
  /** The session the declared args name; undefined when they name none. */
  declaredSession(extraArgs: readonly string[]): string | undefined;
  /**
   * The session a process launched with these arguments runs, read from the arguments alone with the
   * harness's own grammar, so a word that is another option's value never names one. Undefined when
   * they name none the process is sure to run, as a fork or a picker does. It is what binds a session
   * to a process before any rollout is found (16-provider-profiles.md section 4.1), so a seat's
   * declaration never stands in for it.
   */
  sessionOfLaunch(args: readonly string[]): string | undefined;
  /** The argv a resume appends, or the reason it is refused; undefined when the harness never resumes. */
  readonly resume: ((sessionId: string | undefined) => Result<readonly string[], string>) | undefined;
  /** Whether a restart of a live seat asks which session it runs before it stops it. */
  readonly isRunningSessionAsked: boolean;
}

/** A dialog that holds a paste: every pattern matches the frame's last lines while it shows. */
export type PaneDialog = readonly RegExp[];

/** What the seat service launched: the executable, the directory it started in, and its arguments. */
export interface LaunchedCommand {
  readonly executable: string;
  readonly workDir: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * A form a harness writes its process's start in, in its records: `start`, the host's own start (what Linux's
 * /proc/<pid>/stat writes), or `utc-ctime-seconds`, its second as C's ctime writes it in UTC (what macOS's
 * `LC_ALL=C TZ=UTC ps -o lstart=` prints). The host writes each one (ProcessFacts' `startAs`).
 */
export type RecordedStartForm = "start" | "utc-ctime-seconds";

export type TranscriptLayout =
  /** A live process records its session under its pid, and each session is a file under a folder named from the directory. */
  | {
      readonly format: "processRecords";
      readonly recordsDir: string;
      readonly projectsDir: string;
      readonly pidField?: string | undefined;
      readonly procStartField?: string | undefined;
      /** The forms the record writes its process's start in; absent, the host's start itself. */
      readonly procStartForms?: readonly RecordedStartForm[] | undefined;
    }
  /** Sessions are files in `YYYY/MM/DD` folders under the roots, each opening with a line naming its directory and start. */
  | { readonly format: "dayFolders"; readonly roots: readonly string[] }
  /** Each session is a JSONL file at `path`, with `${VAR:-default}`, `~/`, `{workDir}`, `{workDirSlug}` and `{session}` expanded. */
  | { readonly format: "sessionFiles"; readonly path: string };

/** The process records a harness writes while it holds a resumable session. */
export interface SessionRegistryLayout {
  /** Literal/glob folders (home-relative, ~/ or absolute), each containing `<pid>.json` records. */
  readonly roots: readonly string[];
  /** The JSON field whose string value names the session the process holds. */
  readonly sessionIdField: string;
  /** The optional JSON field whose number must equal the record file's PID. */
  readonly pidField: string | undefined;
  /** The optional JSON field whose string must name the live process's start, in one of `procStartForms`. */
  readonly procStartField: string | undefined;
  /** The forms the record writes its process's start in; absent, the host's start itself. */
  readonly procStartForms?: readonly RecordedStartForm[] | undefined;
}

/** Where a harness keeps its sessions' names: in each session's transcript, or in one file all its sessions share. */
export type SessionNameFile =
  | { readonly kind: "transcript" }
  /** A path template, `${VAR:-default}` and `~/` read from the seat's launch environment and home. */
  | { readonly kind: "shared"; readonly path: string };

/**
 * How a harness's sessions are named (33-session-names.md section 2): the arguments that give a new process its
 * session's name, the entries that hold a name, the one seatd writes to name a session, and which entries are the
 * harness's own titles rather than a person's. All of it is profile data, so a harness release that moves a name
 * needs no seatd release.
 */
export interface SessionNaming {
  /** Arguments a launch gains to name its session, `{name}` the seat's; undefined: named by writing an entry. */
  readonly launch: readonly string[] | undefined;
  /** The launch flags that already name the session, alone or as `--flag=value`, so seatd adds none. */
  readonly flags: readonly string[];
  readonly file: SessionNameFile;
  /** The literal top-level string fields an entry carries when it is a name, `{}` for every entry of the file. */
  readonly match: Readonly<Record<string, string>>;
  /** The field naming the session an entry belongs to. */
  readonly sessionField: string;
  /** The field holding the name. */
  readonly nameField: string;
  /** The entry seatd appends to name a session: `{name}`, `{session}` and `{now}` are put into its string values. */
  readonly entry: Readonly<Record<string, string>>;
  /** A session's first name entry is the harness's automatic title, never a person's (Codex's session index). */
  readonly isFirstEntryOwn: boolean;
}
