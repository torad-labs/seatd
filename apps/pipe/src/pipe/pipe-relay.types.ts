import type { DrainTrigger } from "./pipe-stream-drain.service.ts";

/*
 * Public types for `seatd-pipe`'s byte-level stdin/stdout relays (`pipe-relay.service.ts`,
 * `pipe-stdout-relay.service.ts`): sinks, insertion outcomes, swap results, control hooks, and stdout relay API.
 */

interface AttachOptions {
  readonly drain?: DrainTrigger | undefined;
}

interface SessionIdSaid {
  readonly id: string;
  readonly priorIds: ReadonlySet<string>;
}

type OnAbsorbed = (line: string, isUnanswered: boolean) => void;

interface StdoutRelay {
  attach(source: AsyncIterable<Uint8Array>, options?: AttachOptions): Promise<void>;
  insertLine(line: string): void;
  /** Puts in the launcher's own answer to a request whose program stopped without answering it. */
  insertUnanswered(line: string): void;
  /**
   * Keeps the answer to `requestId` from Desktop and hands it to `onAbsorbed`, with whether it is only the launcher
   * closing a request the program never answered.
   */
  absorbResponse(requestId: string, onAbsorbed?: OnAbsorbed): () => void;
  flush(): Promise<void>;
  sessionId(): string | undefined;
  takeSessionIdSaid(): SessionIdSaid | undefined;
  takeModeSaid(): string | undefined;
  /** What the running program goes on running beside its turns, by id, as the person is told it. */
  runningWork(): ReadonlyMap<string, string>;
  /** The program whose stream is read has been replaced: what it says of its mode and its work counts no more. */
  endProgramSaid(): void;
}

type SwitchStdoutRelay = Pick<
  StdoutRelay,
  "sessionId" | "takeSessionIdSaid" | "takeModeSaid" | "endProgramSaid" | "absorbResponse" | "insertLine"
>;

/** Where the program's input goes: its standard input's write end. A write rejects once the program closed it. */
interface RelaySink {
  write(bytes: Uint8Array): void | Promise<void>;
  end(): void | Promise<void>;
}

/** A line put in that cannot go to the program now, handed back with nothing of it written, and why. */
interface HandedBack {
  readonly handedBack: string;
}

/**
 * What became of a line put in: written whole, unwritten (closed first), uncertain (its write failed), replaced (meant
 * for a program no longer running), or handed back.
 */
type Insertion = "written" | "unwritten" | "uncertain" | "replaced" | HandedBack;

/** The program a swap ends on: its input, and whether it is the one the seat ran before, started again. */
interface SwappedProgram {
  readonly sink: RelaySink;
  readonly isRolledBack?: boolean;
  /** Settles once the program it replaced has answered every change that is replayed: the replay waits for it. */
  readonly replayable?: Promise<void> | undefined;
  /** The caller's requests the program it replaced stopped before answering, which this one is asked again. */
  readonly askedAgain?: Promise<readonly string[]> | undefined;
}

type SwapResult = RelaySink | SwappedProgram | undefined;

/**
 * A held line goes on, is taken, waits, or swaps the program. A line that waits is kept from the program until `later`
 * settles and is then decided again, while the lines after it go on. A swap's line goes on to the replacement unless
 * `shouldSendLine` is false, and is decided again once what `untilAnswered` gives settles, as when the replacement can
 * still refuse it. A failed swap closes the relay, every waiting line said unwritten, before `onFailed` is told, so
 * seatd hears which lines were not written before the launcher stops asking. A line that answers held lines goes on
 * once each held line `answersHeld` says it answered, asked in the order they came, is taken out of the hold, never to
 * be written.
 */
type ControlDecision =
  | "pass"
  | "consume"
  | { readonly later: Promise<unknown>; readonly inquiry?: Uint8Array }
  | { answersHeld(held: string): boolean }
  | {
      prepare?(): Promise<void>;
      swap(): Promise<SwapResult>;
      onFailed?(): void;
      untilAnswered?(): Promise<unknown> | undefined;
      readonly shouldSendLine?: boolean;
    };

interface RelayOptions {
  readonly controlPrefixes: readonly string[];
  onControlLine(line: string): ControlDecision | Promise<() => ControlDecision>;
  onHeldUnwritten?(line: string, isTerminal: boolean): void;
  /**
   * A write to the program's input failed. Called before the relay closes; true when the failure was taken over (a
   * model switch going back to the program it replaced), so the relay stays open and the line is not retried. False
   * or absent closes the relay, every waiting line said unwritten, as any failed write does.
   */
  onWriteFailed?(error: unknown): boolean;
  onError?(line: string): void;
  isInitLine?(line: string): boolean;
  /** The replay keys of a stateful post-init control request, replayed across swaps; none for any other line. */
  replayStateKeysOf?(line: string): readonly string[];
  /** A stateful control line was kept for replay under `stateKey`, once for each key it holds, as it was taken. */
  onRemembered?(stateKey: string, line: string): void;
  afterAcceptance?(): ((line: string, answer: { accept(): void }) => void) | undefined;
  /** Rewrites a replayed control line (e.g. with a synthetic request_id) for a replacement; none to leave it out. */
  prepareReplayLine?(line: string): string | undefined;
  /** Lines that open with this, from the caller or put in, are user messages: each is told as it goes to the program. */
  readonly userPrefix?: string;
  /** A user message goes to the program: its text, or as much of it as the relay read before it went on, when known. */
  onUserLine?(text?: string): Uint8Array | undefined;
  /** When given, the caller's user messages are held whole and decided as control lines are, such as a typed clear. */
  decideUserLine?(line: string): ControlDecision;
  /**
   * Why user messages cannot go to the program now, such as a clear typed before them and not yet run; undefined when
   * they may. The caller's are then held whole, however long, to be decided in order once the wait is over. One seatd
   * puts in is handed back unwritten with this reason rather than kept, since seatd hands the launcher nothing else
   * until it hears what became of it; it is never decided as the caller's are, so never a clear, whatever its words.
   */
  whyUserLinesWait?(): string | undefined;
}

type Admitter = (write: () => Promise<Insertion>) => Promise<Insertion>;

interface Relay {
  /** Stops admission and settles held lines before the program's terminal stdout drain. */
  stop(): void;
  pump(source: AsyncIterable<Uint8Array>): Promise<void>;
  insert(line: string, isCurrent?: () => boolean): Promise<Insertion>;
  /** Managed actions own their readiness but still wait for a clean line boundary. */
  insertManaged(line: string, isCurrent?: () => boolean): Promise<Insertion>;
  /**
   * Routes a synthetic control line through `completeControlLine` (serialized at a line boundary). Like `insert`, a
   * line whose `isCurrent` says false when its turn to be written comes is dropped, `replaced`.
   */
  insertControl(line: string, isCurrent?: () => boolean): Promise<Insertion>;
  isOpen(): boolean;
  hasPendingInput(): boolean;
  /** Only a line ready for the physical writer can claim a daemon receipt. */
  insertDaemon(line: string, options: { isCurrent(): boolean; admit: Admitter }): Promise<Insertion>;
  /** Whether the caller's first whole line has gone to the program; until then every caller line passes untouched. */
  hasFirstLine(): boolean;
  /** Resolves true once the caller's first whole line has gone to the program, or false if closed/aborted first. */
  waitForFirstLine(options?: { readonly signal?: AbortSignal | undefined }): Promise<boolean>;
}

export type {
  Admitter,
  AttachOptions,
  ControlDecision,
  Insertion,
  OnAbsorbed,
  Relay,
  RelayOptions,
  RelaySink,
  SessionIdSaid,
  StdoutRelay,
  SwapResult,
  SwitchStdoutRelay,
};
