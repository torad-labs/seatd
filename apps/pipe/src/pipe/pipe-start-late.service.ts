import { switchForModel } from "@seatd/pipe-plan/model-switch";
import { modelSwitchesOf } from "@seatd/protocol/verb-pipe-seat-results";
import type { DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { modelOfArgs, modelOfControlLine } from "./pipe-model-switch.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { PipeRunDeps, Registration } from "./pipe-run.types.ts";
import { effortOfControlLine } from "./pipe-start-call.policy.ts";
import { type DesktopForward, setOnDesktop } from "./pipe-start-follow.service.ts";
import { expiryOf, intentOf, isRecordFor, type StartIntent } from "./pipe-start-intent.policy.ts";
import { isFirstLaunch, launchWith } from "./pipe-start-launch.policy.ts";
import { effortOfArgs, isSameModel, pickerFormOf } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * What a session's launcher does with a model or effort another session asked for it once its program had started
 * (`pipe-start-launch.service.ts` takes what is there before that). Changing either at once would stop the first
 * turn, so the launcher takes what is addressed to its session, holds it until that turn is over, and then has Claude
 * Desktop set it, as a person's pick does. A model or effort the user picked meanwhile stays. A model another program
 * serves also waits for the background commands and subagents the program still runs, which would end with it: nobody
 * at this session chose that, so nobody is asked.
 */

interface LateStart {
  /** Desktop's control `line` goes to the program: a model or effort in it is the user's pick. */
  onControlLine(line: string): void;
  onTurn(isOpen: boolean): void;
  /** What the program runs beside its turns has changed. */
  onWorkChanged(): void;
  /** Whether `line` sets the model this launcher asked for, which no person picked. */
  isUnpicked(line: string): boolean;
  stop(): void;
}

interface LateStartOptions {
  /** The Desktop session this launcher runs, and the arguments its program was launched with. */
  readonly hostSession: string;
  readonly args: readonly string[];
  readonly store: StartRecordStore;
  readonly forward: DesktopForward;
  /** Whether the program runs work beside its turns that a change to `model` would end. */
  endsWork(model: string): boolean;
  onError(line: string): void;
  now(): number;
}

/** Takes what is addressed to this session and may be put in place without asking the user. */
function takeAddressed(options: LateStartOptions): StartIntent | undefined {
  const { store, hostSession } = options;
  for (const name of store.names().filter((each) => isRecordFor(each, "addressed", hostSession))) {
    const text = store.read(name) ?? "";
    const intent = intentOf(text);
    if (intent?.canApply === true && (expiryOf(text) ?? 0) > options.now() && store.remove(name)) {
      return intent;
    }
  }
  return undefined;
}

interface LateState {
  readonly options: LateStartOptions;
  readonly picked: Set<"model" | "effort">;
  /**
   * What the launcher itself had Desktop set, and the line Desktop then sends the program its own form of the model
   * in, which is no pick.
   */
  readonly put: { model?: string | undefined; effort?: string; line?: string };
  turn: "none yet" | "open" | "over";
  held: StartIntent | undefined;
}

async function putInPlace(state: LateState, intent: StartIntent): Promise<void> {
  const { options, picked, put } = state;
  const { forward, hostSession } = options;
  const { setModel, setEffort, insteadOf } = launchWith(intent, options.args).claim;
  const isSet = (failure: string | undefined): boolean => {
    if (failure !== undefined) {
      options.onError(
        `seatd-pipe: what session ${intent.asker} asked for this session was not set: ${failure}`,
      );
    }
    return failure === undefined;
  };
  if (setModel !== undefined && !isSameModel(setModel, insteadOf) && !picked.has("model")) {
    put.model = pickerFormOf(setModel);
    if (!isSet(await setOnDesktop(forward, hostSession, { model: put.model }))) {
      put.model = undefined;
      return;
    }
  }
  // An effort is asked for the model asked: on one the user picked, or one Desktop refused to leave, theirs stays.
  if (setEffort !== undefined && picked.size === 0) {
    put.effort = setEffort;
    isSet(await setOnDesktop(forward, hostSession, { effort: setEffort }));
  }
}

function putWhenIdle(state: LateState): void {
  const { options, held } = state;
  if (held === undefined || state.turn !== "over") {
    return;
  }
  const { setModel } = launchWith(held, options.args).claim;
  if (setModel !== undefined && options.endsWork(setModel)) {
    return;
  }
  state.held = undefined;
  void putInPlace(state, held).catch((error: unknown) => {
    options.onError(`seatd-pipe: what session ${held.asker} asked was not set: ${describeError(error)}`);
  });
}

/** Desktop's control `line` goes to the program: a model or effort in it is a pick, unless it is what runs or was put. */
function noteControlLine({ options, picked, put }: LateState, line: string): void {
  const model = modelOfControlLine(line);
  const effort = effortOfControlLine(line);
  if (model !== undefined && put.model !== undefined && isSameModel(model, put.model)) {
    put.line ??= line;
  } else if (model !== undefined && !isSameModel(model, modelOfArgs(options.args))) {
    picked.add("model");
  }
  if (effort !== undefined && effort !== effortOfArgs(options.args) && effort !== put.effort) {
    picked.add("effort");
  }
}

function createLateStart(options: LateStartOptions): LateStart {
  const { store, onError } = options;
  const state: LateState = { options, picked: new Set(), put: {}, turn: "none yet", held: undefined };
  const look = (): void => {
    state.held = takeAddressed(options) ?? state.held;
    putWhenIdle(state);
  };
  let unwatch: (() => void) | undefined;
  try {
    unwatch = store.watch(look);
    look();
  } catch (error: unknown) {
    onError(`seatd-pipe: the start records could not be used: ${describeError(error)}`);
  }
  return {
    onControlLine: (line: string): void => noteControlLine(state, line),
    onTurn: (isOpen: boolean): void => {
      if (isOpen) {
        state.turn = "open";
      } else if (state.turn === "open") {
        state.turn = "over";
        putWhenIdle(state);
      }
    },
    onWorkChanged: (): void => putWhenIdle(state),
    isUnpicked: (line: string): boolean => state.put.line === line,
    stop: (): void => unwatch?.(),
  };
}

/** What puts in place a model or effort asked of this session too late for its launch; none once it had a turn. */
function lateStartOf(
  deps: Pick<PipeRunDeps, "err" | "startRecords" | "now">,
  launch: {
    readonly registration: Registration;
    readonly hostSession: string;
    readonly args: readonly string[];
    readonly calls: DesktopCalls;
    readonly stdout: StdoutRelay;
  },
): LateStart | undefined {
  const { registration, hostSession, args, calls, stdout } = launch;
  if (deps.startRecords === undefined || !isFirstLaunch(args)) {
    return undefined;
  }
  return createLateStart({
    hostSession,
    args,
    store: deps.startRecords,
    forward: calls.forward,
    endsWork: (model: string): boolean => {
      const switches = modelSwitchesOf(registration.plan);
      const runs = switchForModel(switches, modelOfArgs(args));
      return stdout.runningWork().size > 0 && switchForModel(switches, model) !== runs;
    },
    onError: deps.err,
    now: deps.now ?? Date.now,
  });
}

export type { LateStart };
export { createLateStart, lateStartOf };
