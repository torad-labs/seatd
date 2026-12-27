import type { PipeModelSwitch, PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { Boundary } from "../translator-drain.policy.ts";
import type { AcceptedSettings } from "./pipe-accepted-settings.service.ts";
import type { ModeWatch } from "./pipe-mode-watch.service.ts";
import type { InitialProgram } from "./pipe-model-switch.policy.ts";
import type { AttachChildOptions, OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { ReplacedBy } from "./pipe-open-turn-words.policy.ts";
import type { FolderBinding } from "./pipe-permission-replay.policy.ts";
import type { SwapResult } from "./pipe-relay.types.ts";
import type { ChildExit, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import type { SwitchStdoutRelay } from "./pipe-stdout-relay.service.ts";
import type { ChangeQuestion, RunningNames } from "./pipe-switch-consent.policy.ts";

/*
 * The state of a pipe seat whose program can be replaced (docs/architecture.md section 2.1), shared by the model switch
 * (`pipe-model-switch.service.ts`), its swap (`pipe-model-switch-swap.service.ts`) and a typed clear on a translator
 * (`pipe-model-switch-clear.service.ts`).
 */

/** A program to start in the seat's place. */
interface ChildStart {
  readonly argv: readonly string[];
  readonly label: string;
  readonly targetSwitch: PipeModelSwitch | undefined;
  /** The conversation the program is begun in place of, at a clear: an `agy` translator is told of it. */
  readonly succeeds?: string | undefined;
}

interface ChildStartedOptions extends AttachChildOptions {
  readonly isNative: boolean;
}

/** What a swap tells Desktop before the program it ends on speaks: one set if the replacement took over, one if not. */
interface OpeningLines {
  readonly replaced: readonly string[];
  /**
   * What the replacement, once it took over, owes Desktop when it answers the replayed `initialize`; written before
   * whatever comes next instead, if it is stopped before it answers.
   */
  readonly owed: readonly string[];
  readonly rolledBack: readonly string[];
}

/** What a pipe seat's program can be asked to do with Desktop through the open-turn watch. */
type SwitchOpenTurn = Pick<
  OpenTurnWatch,
  | "confirmDrained"
  | "onControlLine"
  | "isAsked"
  | "onAccepted"
  | "onUserLine"
  | "onHeldUnwritten"
  | "rejectControl"
  | "endUnstarted"
  | "isTurnOpen"
  | "hasTurnStarted"
  | "hasQueuedMessages"
  | "onceRead"
  | "waitUntilIdle"
  | "waitUntilStill"
  | "askedAgain"
  | "payOwed"
  | "untilOutputRead"
  | "untilAnswersRead"
>;

/** What a switch's replacement made of the line it was started for; ending before it answered is refusing it. */
type SwitchFate = "unanswered" | "accepted" | "refused";

/** How the seat waits for a switch's replacement to answer: the model it was started for, and the way back. */
interface AnswerWait {
  readonly model: string;
  /** Starts the program the replacement replaced again. */
  goBack(): Promise<SwapResult>;
}

/** A model switch whose replacement runs in the seat but has not answered the line it was started for. */
interface UnansweredSwitch extends AnswerWait {
  readonly line: string;
  readonly requestId: string;
  fate: SwitchFate;
  /** Settles once `fate` is known. */
  readonly answered: Promise<void>;
  /** The replacement's answer, or its end: the first one decides. */
  settle(fate: Exclude<SwitchFate, "unanswered">): void;
  /** Ends the session, once the replacement has ended, should the line be dropped before the seat goes back. */
  endIfDropped?: (() => void) | undefined;
}

/** What the running program runs beside its turns, which a replacement would end, and how the person is asked of it. */
interface SwitchWork {
  running(): RunningNames;
  onChanged(listener: () => void): void;
  /** Shows the question, tells the labels picked, and answers what withdraws it. */
  ask(question: ChangeQuestion, onAnswer: (picked: readonly string[]) => void): () => void;
  /** Whether nobody at this session picked the model `line` sets. */
  isUnpicked(line: string): boolean;
}

/** A change that waits for the running program's work, or whose person agreed to end it. */
interface SwitchConsent {
  line: string;
  readonly questionOf: ((running: RunningNames) => ChangeQuestion) | undefined;
  /** The work the last question named, by its ids. */
  named: ReadonlySet<string>;
  /** `unanswered` once a Stop took the question away. */
  answer: "now" | "wait" | "unanswered" | undefined;
  /** Takes the open question back; absent while none is open. */
  withdraw: (() => void) | undefined;
  /** Let go once the change is to be decided again; absent while it is under way. */
  held: PromiseWithResolvers<void> | undefined;
}

interface SwitchState {
  readonly deps: ModelSwitchDeps;
  readonly plan: PipeSpawnResult;
  readonly registration: Registration;
  onTerminal?(): void;
  readonly onChildStarted?: ((child: PipeChild, options?: ChildStartedOptions) => void) | undefined;
  readonly onInterceptControl?: ((line: string) => boolean) | undefined;
  readonly openTurn?: SwitchOpenTurn | undefined;
  readonly stdoutRelay?: SwitchStdoutRelay | undefined;
  readonly wrapper: readonly string[];
  readonly env: Record<string, string>;
  readonly initial: InitialProgram;
  switches: readonly PipeModelSwitch[];
  refreshSwitches?(): Promise<readonly PipeModelSwitch[] | undefined>;
  /** The route Splice's map gives `model` now, asked when seatd cannot say which it has. */
  mapRouteOf?(model: string): Promise<PipeModelSwitch | undefined>;
  /** The model selection seatd could not be asked for: it is decided on the routes held then, however often. */
  routesMissedBy?: string | undefined;
  readonly isStdoutRelayed: boolean;
  readonly isStartedOnTranslator: boolean;
  readonly finished: PromiseWithResolvers<ChildExit>;
  readonly swapsAllowed: PromiseWithResolvers<void>;
  current: PipeChild;
  spawningChild: PipeChild | undefined;
  isSwitching: boolean;
  pendingSignal: string | undefined;
  isAbortedBySignal: boolean;
  activeSwitch: PipeModelSwitch | undefined;
  /** The model and effort the seat's programs accepted, which the start gate reads too. */
  readonly settings: AcceptedSettings;
  childId: string;
  cancelScope: string | undefined;
  sessionId: string | undefined;
  /** The seat's one permission-mode watch (`pipe-mode-watch.service.ts`), which the start gate reads too. */
  readonly modes: ModeWatch;
  /** The folders of the permissions write kept for replay, bound when it was taken (`pipe-permission-replay`). */
  folderBinding?: FolderBinding | undefined;
  /** Each folder Desktop added to the session, and its real place when a program took it. */
  readonly addedPlaces: Map<string, string | undefined>;
  readonly firstLaunchSuffix: readonly string[];
  isNoSessionSaid: boolean;
  failedExit: ChildExit | undefined;
  /** Both kinds of replacement hold their position; a translated program supplies the child's drain receipt. */
  waitingSwap?:
    | {
        readonly line: string;
        readonly reason: string;
        readonly done: PromiseWithResolvers<void>;
        readonly drain?: { boundary: Boundary; cancel(): void };
      }
    | undefined;
  readonly work?: SwitchWork | undefined;
  consent?: SwitchConsent | undefined;
  /** Model selections a later one took the place of, answered already and still to leave the relay's hold. */
  readonly passedOver: Set<string>;
  unanswered?: UnansweredSwitch | undefined;
}

interface SwapRequest {
  readonly model: string;
  readonly nextSwitch: PipeModelSwitch | undefined;
  readonly line: string;
  /** Why the program is replaced: a model change, or a clear that begins a new conversation on the same model. */
  readonly cause: Exclude<ReplacedBy, "restart">;
  /** A new conversation the replacement begins, resuming none; the rollback, if any, resumes the one left. */
  readonly freshSessionId?: string | undefined;
  readonly openingLines?: OpeningLines | undefined;
  watch(child: PipeChild): void;
  /** The replacement became the program the seat runs: the swap happened, whatever fails after. */
  onTakenOver?(): void;
}

/** The program the seat ran before a swap, and how it ended when stopped. */
interface PreviousProgram {
  readonly previousSwitch: PipeModelSwitch | undefined;
  readonly oldExit: ChildExit;
}

export type {
  AnswerWait,
  ChildStart,
  ChildStartedOptions,
  OpeningLines,
  PreviousProgram,
  SwapRequest,
  SwitchConsent,
  SwitchOpenTurn,
  SwitchState,
  SwitchWork,
  UnansweredSwitch,
};
