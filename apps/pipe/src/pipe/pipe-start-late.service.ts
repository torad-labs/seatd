import { modelOfArgs, modelOfControlLine } from "./pipe-model-switch.policy.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import { effortOfControlLine } from "./pipe-start-call.policy.ts";
import { type DesktopForward, setOnDesktop } from "./pipe-start-follow.service.ts";
import { expiryOf, intentOf, isRecordFor, type StartIntent } from "./pipe-start-intent.policy.ts";
import { launchWith } from "./pipe-start-launch.policy.ts";
import { effortOfArgs, isSameModel, pickerFormOf } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What a session's launcher does with a model or effort another session asked for it once its program had started
 * (`pipe-start-launch.service.ts` takes what is there before that). Changing either at once would stop the first
 * turn, so the launcher takes what is addressed to its session, holds it until that turn is over, and then has Claude
 * Desktop set it, as a person's pick does. A model or effort the user picked meanwhile stays.
 */

interface LateStart {
  /** Desktop's control `line` goes to the program: a model or effort in it is the user's pick. */
  onControlLine(line: string): void;
  onTurn(isOpen: boolean): void;
  stop(): void;
}

interface LateStartOptions {
  /** The Desktop session this launcher runs, and the arguments its program was launched with. */
  readonly hostSession: string;
  readonly args: readonly string[];
  readonly store: StartRecordStore;
  readonly forward: DesktopForward;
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

function createLateStart(options: LateStartOptions): LateStart {
  const { hostSession, args, store, forward, onError } = options;
  const picked = new Set<"model" | "effort">();
  /** What the launcher itself had Desktop set: Desktop then sends the program its own form of it, which is no pick. */
  const put: { model?: string; effort?: string } = {};
  let turn: "none yet" | "open" | "over" = "none yet";
  let held: StartIntent | undefined;
  const putInPlace = async (intent: StartIntent): Promise<void> => {
    const { setModel, setEffort, insteadOf } = launchWith(intent, args).claim;
    const say = (failure: string | undefined): void => {
      if (failure !== undefined) {
        onError(`seatd-pipe: what session ${intent.asker} asked for this session was not set: ${failure}`);
      }
    };
    if (setModel !== undefined && !isSameModel(setModel, insteadOf) && !picked.has("model")) {
      put.model = pickerFormOf(setModel);
      const failure = await setOnDesktop(forward, hostSession, { model: put.model });
      if (failure !== undefined) {
        say(failure);
        return;
      }
    }
    // An effort is asked for the model asked: on one the user picked, or one Desktop refused to leave, theirs stays.
    if (setEffort !== undefined && picked.size === 0) {
      put.effort = setEffort;
      say(await setOnDesktop(forward, hostSession, { effort: setEffort }));
    }
  };
  const putWhenIdle = (): void => {
    if (held === undefined || turn !== "over") {
      return;
    }
    const intent = held;
    held = undefined;
    void putInPlace(intent).catch((error: unknown) => {
      onError(`seatd-pipe: what session ${intent.asker} asked was not set: ${describeError(error)}`);
    });
  };
  const look = (): void => {
    held = takeAddressed(options) ?? held;
    putWhenIdle();
  };
  let unwatch: (() => void) | undefined;
  try {
    unwatch = store.watch(look);
    look();
  } catch (error: unknown) {
    onError(`seatd-pipe: the start records could not be used: ${describeError(error)}`);
  }
  return {
    onControlLine: (line: string): void => {
      const model = modelOfControlLine(line);
      const effort = effortOfControlLine(line);
      if (model !== undefined && !isSameModel(model, modelOfArgs(args)) && !isSameModel(model, put.model)) {
        picked.add("model");
      }
      if (effort !== undefined && effort !== effortOfArgs(args) && effort !== put.effort) {
        picked.add("effort");
      }
    },
    onTurn: (isOpen: boolean): void => {
      if (isOpen) {
        turn = "open";
      } else if (turn === "open") {
        turn = "over";
        putWhenIdle();
      }
    },
    stop: (): void => unwatch?.(),
  };
}

export type { LateStart };
export { createLateStart };
