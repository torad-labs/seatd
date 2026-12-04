import type { PipeModelSwitch, PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import type { InitialProgram } from "./pipe-model-switch.policy.ts";
import type { AttachChildOptions, OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { ChildExit, ModelSwitchDeps, PipeChild, Registration } from "./pipe-run.types.ts";
import type { SwitchStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * The state of a pipe seat whose program can be replaced (32-pipe-seats.md section 2.1), shared by the model switch
 * (`pipe-model-switch.service.ts`), its swap (`pipe-model-switch-swap.service.ts`) and a typed clear on a translator
 * (`pipe-model-switch-clear.service.ts`).
 */

interface ChildStartedOptions extends AttachChildOptions {
  readonly isNative: boolean;
}

/** What a swap tells Desktop before the program it ends on speaks: one set if the replacement took over, one if not. */
interface OpeningLines {
  readonly replaced: readonly string[];
  readonly rolledBack: readonly string[];
}

interface SwitchState {
  readonly deps: ModelSwitchDeps;
  readonly plan: PipeSpawnResult;
  readonly registration: Registration;
  readonly onChildStarted?: ((child: PipeChild, options?: ChildStartedOptions) => void) | undefined;
  readonly onInterceptControl?: ((line: string) => boolean) | undefined;
  readonly openTurn?:
    | Pick<OpenTurnWatch, "onControlLine" | "onUserLine" | "endUnstarted" | "isTurnOpen" | "waitUntilIdle">
    | undefined;
  readonly stdoutRelay?: SwitchStdoutRelay | undefined;
  readonly wrapper: readonly string[];
  readonly env: Record<string, string>;
  readonly initial: InitialProgram;
  readonly switches: readonly PipeModelSwitch[];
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
  activeModel: string | undefined;
  childId: string;
  cancelScope: string | undefined;
  sessionId: string | undefined;
  permissionMode: string | undefined;
  readonly firstLaunchSuffix: readonly string[];
  isNoSessionSaid: boolean;
  failedExit: ChildExit | undefined;
  /** A typed clear not yet run; every user message after it waits until it is done. */
  clearWaiting?: { readonly uuid: string; readonly done: PromiseWithResolvers<void> } | undefined;
  /** Lines Desktop is given once the replacement answers the replayed `initialize`, after its own `system:init`. */
  afterInitialize?: readonly string[] | undefined;
}

export type { ChildStartedOptions, OpeningLines, SwitchState };
