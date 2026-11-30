import type {
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
  PipeDesktopSetModelCommand,
} from "@seatd/protocol/pipe-control-wire";
import {
  type LocalSwitchPorts,
  PIPE_SET_MODEL_TIMEOUT_MS,
  runPipeSetModel,
} from "./pipe-control-local.service.ts";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";
import type { QuestionTracker } from "./pipe-questions.service.ts";
import { type PipeTimer, SYSTEM_TIMER } from "./pipe-timer.service.ts";

/*
 * Executes daemon-delivered `pipeInput` control commands in `seatd-pipe`:
 * - `desktopSetModel`: calls Claude Desktop's `ccd_session_mgmt.set_session_model` over this seat's
 *   upstream MCP channel (works whether this seat runs native Claude, `--acp` Gemini, or Codex).
 * - `pipeSetModel`: switches in `seatd-pipe` alone (`pipe-control-local.service.ts`).
 * - `answerQuestion`: delegates to `QuestionTracker`.
 */

const DESKTOP_SET_MODEL_TIMEOUT_MS = 15_000;

interface PipeControlRunner {
  capabilities(): readonly PipeControlCapability[];
  execute(command: PipeControlCommand): Promise<PipeControlOutcome>;
  stop(): void;
}

interface DesktopMcpChannel {
  readonly bridge: Pick<
    DesktopStartSession,
    | "isJsonRecord"
    | "recordField"
    | "stringField"
    | "wireObject"
    | "pickerModelIdOf"
    | "isMcpReplyError"
    | "mcpReplyTextOf"
  >;
  forwardMcp(
    serverName: string,
    message: DesktopRecord,
    options?: { readonly timeoutMs?: number },
  ): Promise<DesktopRecord | undefined>;
}

interface PipeControlOptions extends LocalSwitchPorts {
  readonly desktopMcp?: DesktopMcpChannel | undefined;
  readonly questions?: Pick<QuestionTracker, "answer"> | undefined;
  readonly desktopTimeoutMs?: number | undefined;
  readonly pipeTimeoutMs?: number | undefined;
  readonly timer?: PipeTimer | undefined;
  uuid?(): string;
}

interface RunnerState {
  readonly options: PipeControlOptions;
  uuid(): string;
  readonly desktopTimeoutMs: number;
  readonly pipeTimeoutMs: number;
  readonly timer: PipeTimer;
  readonly activeTimers: Set<() => void>;
  readonly stopWaiters: Set<() => void>;
  isStopped: boolean;
}

async function runDesktopSetModel(
  state: RunnerState,
  command: PipeDesktopSetModelCommand,
): Promise<PipeControlOutcome> {
  const channel = state.options.desktopMcp;
  if (state.isStopped || channel === undefined) {
    return {
      id: command.id,
      ok: false,
      reason: "Desktop MCP channel is unavailable",
      errorKind: "transport",
    };
  }
  const { bridge } = channel;
  const pickerModel = bridge.pickerModelIdOf(command.model);
  if (pickerModel.length === 0) {
    return {
      id: command.id,
      ok: false,
      reason: `"${command.model}" names no model once its context-window suffix is removed`,
      errorKind: "refused",
    };
  }
  const reply = await channel.forwardMcp(
    "ccd_session_mgmt",
    {
      jsonrpc: "2.0",
      id: `seatd-set-model-${state.uuid()}`,
      method: "tools/call",
      params: {
        name: "set_session_model",
        arguments: {
          ...bridge.wireObject([["session_id", command.hostSession]]),
          model: pickerModel,
        },
      },
    },
    { timeoutMs: state.desktopTimeoutMs },
  );
  if (reply === undefined) {
    // The call went to Desktop; only its answer is missing, so Desktop may still make the switch.
    return {
      id: command.id,
      ok: false,
      reason: `Desktop did not answer ccd_session_mgmt.set_session_model within ${state.desktopTimeoutMs} ms; it may still switch the model`,
      errorKind: "uncertain",
    };
  }
  if (bridge.isMcpReplyError(reply)) {
    // A tool error says why in its text; a JSON-RPC error says why in `error.message`.
    const said = [
      bridge.mcpReplyTextOf(reply),
      bridge.stringField(bridge.recordField(reply, "error"), "message") ?? "",
    ]
      .map((text) => text.trim())
      .find((text) => text.length > 0);
    return {
      id: command.id,
      ok: false,
      reason: said ?? "Desktop refused set_session_model",
      errorKind: "refused",
    };
  }
  const note = bridge.mcpReplyTextOf(reply).trim();
  return { id: command.id, ok: true, via: "desktop", ...(note.length > 0 && { note }) };
}

function createPipeControl(options: PipeControlOptions): PipeControlRunner {
  const state: RunnerState = {
    options,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    desktopTimeoutMs: options.desktopTimeoutMs ?? DESKTOP_SET_MODEL_TIMEOUT_MS,
    pipeTimeoutMs: options.pipeTimeoutMs ?? PIPE_SET_MODEL_TIMEOUT_MS,
    timer: options.timer ?? SYSTEM_TIMER,
    activeTimers: new Set(),
    stopWaiters: new Set(),
    isStopped: false,
  };
  return {
    capabilities: (): readonly PipeControlCapability[] => {
      const caps: PipeControlCapability[] = [];
      // Desktop's answers to this seat's calls come back on its input, which reaches the launcher's interceptors
      // only through the relay and only once Desktop's first line has gone to the program untouched.
      if (options.desktopMcp !== undefined && options.relay?.hasFirstLine() === true) {
        caps.push("desktop-set-model");
      }
      if (options.relay !== undefined && options.stdout !== undefined) {
        caps.push("pipe-set-model");
      }
      if (options.questions !== undefined && options.relay !== undefined && options.stdout !== undefined) {
        caps.push("answer-question");
      }
      return caps;
    },
    execute: (command: PipeControlCommand): Promise<PipeControlOutcome> => {
      if (command.kind === "desktopSetModel") {
        return runDesktopSetModel(state, command);
      }
      if (command.kind === "pipeSetModel") {
        return runPipeSetModel(state, command);
      }
      if (options.questions === undefined) {
        return Promise.resolve({
          id: command.id,
          ok: false,
          reason: "AskUserQuestion tracking is unavailable on this seat",
          errorKind: "refused",
        });
      }
      return options.questions.answer(command);
    },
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

export type { DesktopMcpChannel, PipeControlOptions, PipeControlRunner };
export { createPipeControl };
