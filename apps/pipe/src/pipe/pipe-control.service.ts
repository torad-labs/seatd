import type {
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
  PipeDesktopSetEffortCommand,
  PipeDesktopSetModelCommand,
} from "@seatd/protocol/pipe-control-wire";
import { runStopTask, STOP_TASK_TIMEOUT_MS, type StopTaskPorts } from "./pipe-control-stop-task.service.ts";
import {
  type DesktopCall,
  type DesktopMcpChannel,
  desktopUnavailable,
  runDesktopCall,
} from "./pipe-desktop-control.service.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { QuestionTracker } from "./pipe-questions.service.ts";
import type { Relay } from "./pipe-relay.types.ts";
import { pickerFormOf } from "./pipe-start-model.policy.ts";
import { type PipeTimer, SYSTEM_TIMER } from "./pipe-timer.service.ts";

/*
 * Executes daemon-delivered `pipeInput` control commands in `seatd-pipe`:
 * - `desktopSetModel` and `desktopSetEffort`: call Claude Desktop's `ccd_session_mgmt` tools over this seat's
 *   upstream MCP channel (`pipe-desktop-control.service.ts`), so Desktop keeps the change; this works whether the
 *   seat runs native Claude, `--agy` Gemini, or Codex.
 * - `stopTask`: asks the program to stop one background task, as Desktop's own Stop on it does
 *   (`pipe-control-stop-task.service.ts`).
 * - `answerQuestion` and `answerPermission`: delegate to `QuestionTracker`.
 */

const DESKTOP_SET_MODEL_TIMEOUT_MS = 15_000;

interface PipeControlRunner {
  capabilities(): readonly PipeControlCapability[];
  execute(command: PipeControlCommand): Promise<PipeControlOutcome>;
  stop(): void;
}

interface PipeControlOptions extends StopTaskPorts {
  readonly relay?: Pick<Relay, "insertControl" | "isOpen" | "hasFirstLine" | "waitForFirstLine"> | undefined;
  readonly desktopMcp?: DesktopMcpChannel | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "hasQueuedMessages"> | undefined;
  /** What a model change held in the launcher waits for, in words; undefined while none is held. */
  heldChange?(): string | undefined;
  readonly questions?: Pick<QuestionTracker, "answer" | "answerPermission"> | undefined;
  readonly desktopTimeoutMs?: number | undefined;
  readonly stopTaskTimeoutMs?: number | undefined;
  readonly timer?: PipeTimer | undefined;
  uuid?(): string;
}

interface RunnerState {
  readonly options: PipeControlOptions;
  uuid(): string;
  readonly desktopTimeoutMs: number;
  readonly stopTaskTimeoutMs: number;
  readonly timer: PipeTimer;
  readonly activeTimers: Set<() => void>;
  readonly stopWaiters: Set<() => void>;
  isStopped: boolean;
}

function desktopSetModelCall(command: PipeDesktopSetModelCommand): DesktopCall | undefined {
  const pickerModel = pickerFormOf(command.model);
  if (pickerModel.length === 0) {
    return undefined;
  }
  return {
    id: command.id,
    tool: "set_session_model",
    subject: "model",
    does: "switch the model",
    unchanged: "the model was not switched",
    may: "the switch may still take effect",
    hostSession: command.hostSession,
    arguments: { model: pickerModel },
  };
}

/** A name that leaves no model: the channel's own trouble is still reported before the name's, as it was. */
function refuseUnnamedModel(state: RunnerState, command: PipeDesktopSetModelCommand): PipeControlOutcome {
  if (state.isStopped || state.options.desktopMcp === undefined) {
    return desktopUnavailable(command.id);
  }
  return {
    id: command.id,
    ok: false,
    reason: `"${command.model}" names no model once its context-window suffix is removed`,
    errorKind: "refused",
  };
}

function desktopSetEffortCall(command: PipeDesktopSetEffortCommand): DesktopCall {
  return {
    id: command.id,
    tool: "set_session_effort",
    subject: "effort",
    does: "set the effort",
    unchanged: "the effort was not set",
    may: "the change may still take effect",
    hostSession: command.hostSession,
    arguments: { effort: command.effort },
  };
}

function executeCommand(state: RunnerState, command: PipeControlCommand): Promise<PipeControlOutcome> {
  const { questions } = state.options;

  if (command.kind === "desktopSetModel") {
    const call = desktopSetModelCall(command);
    if (call === undefined) {
      return Promise.resolve(refuseUnnamedModel(state, command));
    }
    return runDesktopCall(state, call);
  }
  if (command.kind === "desktopSetEffort") {
    return runDesktopCall(state, desktopSetEffortCall(command));
  }
  if (command.kind === "pipeSetModel" || command.kind === "pipeSetEffort") {
    return Promise.resolve({
      id: command.id,
      ok: false,
      reason: "this launcher changes the model and the effort through Desktop only",
      errorKind: "refused",
    });
  }
  if (command.kind === "stopTask") {
    return runStopTask(state, command);
  }
  if (questions === undefined) {
    return Promise.resolve({
      id: command.id,
      ok: false,
      reason: "this seat does not follow what its program asks, so it answers none of it",
      errorKind: "refused",
    });
  }
  if (command.kind === "answerPermission") {
    return questions.answerPermission(command);
  }
  return questions.answer(command);
}

function createPipeControl(options: PipeControlOptions): PipeControlRunner {
  const state: RunnerState = {
    options,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    desktopTimeoutMs: options.desktopTimeoutMs ?? DESKTOP_SET_MODEL_TIMEOUT_MS,
    stopTaskTimeoutMs: options.stopTaskTimeoutMs ?? STOP_TASK_TIMEOUT_MS,
    timer: options.timer ?? SYSTEM_TIMER,
    activeTimers: new Set(),
    stopWaiters: new Set(),
    isStopped: false,
  };
  return {
    capabilities: (): readonly PipeControlCapability[] => {
      const caps: PipeControlCapability[] = [];
      // Desktop's answers arrive on stdin once Desktop's first line reaches the program untouched; advertise
      // upfront when a relay exists so callers right after takeover do not hit `unsupported`, and wait for that
      // first line inside `runDesktopCall` before forwarding.
      if (options.desktopMcp !== undefined && options.relay !== undefined) {
        caps.push("desktop-set-model", "desktop-set-effort");
      }
      if (options.relay !== undefined && options.stdout !== undefined) {
        caps.push("stop-task");
      }
      if (options.questions !== undefined && options.relay !== undefined && options.stdout !== undefined) {
        caps.push("answer-question", "answer-permission");
      }
      return caps;
    },
    execute: (command: PipeControlCommand): Promise<PipeControlOutcome> => executeCommand(state, command),
    stop: (): void => {
      state.isStopped = true;
      for (const cancel of [...state.activeTimers]) {
        cancel();
      }
      state.activeTimers.clear();
      for (const wake of [...state.stopWaiters]) {
        wake();
      }
    },
  };
}

export type { PipeControlOptions, PipeControlRunner };
export { createPipeControl, DESKTOP_SET_MODEL_TIMEOUT_MS };
