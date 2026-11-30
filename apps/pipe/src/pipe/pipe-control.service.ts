import type {
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
  PipeDesktopSetModelCommand,
  PipeLocalSetModelCommand,
} from "@seatd/protocol/pipe-control-wire";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { QuestionTracker } from "./pipe-questions.service.ts";
import type { Relay } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { raceWithTimeout } from "./pipe-stream-drain.service.ts";

/*
 * Executes daemon-delivered `pipeInput` control commands in `seatd-pipe`:
 * - `desktopSetModel`: calls Claude Desktop's `ccd_session_mgmt.set_session_model` over this seat's
 *   upstream MCP channel (works whether this seat runs native Claude, `--acp` Gemini, or Codex).
 * - `pipeSetModel`: waits for any in-flight turn to become idle, routes a synthetic `set_model`
 *   `control_request` through the stdin relay's control-line handler, absorbs the `control_response`
 *   before Desktop ever sees it, and returns the outcome.
 * - `answerQuestion`: delegates to `QuestionTracker`.
 */

const DESKTOP_SET_MODEL_TIMEOUT_MS = 15_000;
const PIPE_SET_MODEL_TIMEOUT_MS = 30_000;
const PIPE_FALLBACK_NOTE =
  "Switched in seatd-pipe only (no sibling Desktop session was available to call Desktop's set_session_model); Desktop's chip and a Desktop process restart will revert to Desktop's stored model.";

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

interface PipeControlOptions {
  readonly desktopMcp?: DesktopMcpChannel | undefined;
  readonly relay?: Pick<Relay, "insertControl" | "isOpen"> | undefined;
  readonly stdout?: Pick<StdoutRelay, "absorbResponse"> | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "isTurnOpen" | "waitUntilIdle"> | undefined;
  readonly questions?: Pick<QuestionTracker, "answer"> | undefined;
  readonly desktopTimeoutMs?: number | undefined;
  readonly pipeTimeoutMs?: number | undefined;
  uuid?(): string;
}

interface RunnerState {
  readonly options: PipeControlOptions;
  uuid(): string;
  readonly desktopTimeoutMs: number;
  readonly pipeTimeoutMs: number;
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  isStopped: boolean;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseControlResponseOutcome(id: string, rawLine: string): PipeControlOutcome {
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (!isRecord(parsed)) {
      return { id, ok: false, reason: "invalid set_model control_response JSON", errorKind: "refused" };
    }
    const { response } = parsed;
    if (!isRecord(response)) {
      return {
        id,
        ok: false,
        reason: "missing response in set_model control_response",
        errorKind: "refused",
      };
    }
    const { subtype, error } = response;
    if (subtype === "success") {
      return { id, ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE };
    }
    let reason = "child refused set_model";
    if (typeof error === "string" && error.trim().length > 0) {
      reason = error.trim();
    }
    return { id, ok: false, reason, errorKind: "refused" };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return { id, ok: false, reason: "unparseable set_model control_response", errorKind: "refused" };
    }
    throw error;
  }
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
          model: bridge.pickerModelIdOf(command.model),
        },
      },
    },
    { timeoutMs: state.desktopTimeoutMs },
  );
  if (reply === undefined) {
    return {
      id: command.id,
      ok: false,
      reason: "Desktop did not answer ccd_session_mgmt.set_session_model",
      errorKind: "transport",
    };
  }
  if (bridge.isMcpReplyError(reply)) {
    const text = bridge.mcpReplyTextOf(reply).trim();
    let reason = "Desktop refused set_session_model";
    if (text.length > 0) {
      reason = text;
    }
    return { id: command.id, ok: false, reason, errorKind: "refused" };
  }
  const note = bridge.mcpReplyTextOf(reply).trim();
  return { id: command.id, ok: true, via: "desktop", ...(note.length > 0 && { note }) };
}

async function runPipeSetModel(
  state: RunnerState,
  command: PipeLocalSetModelCommand,
): Promise<PipeControlOutcome> {
  const { relay, stdout, openTurn } = state.options;
  if (state.isStopped || relay === undefined || stdout === undefined || !relay.isOpen()) {
    return { id: command.id, ok: false, reason: "seat pipe relay is closed", errorKind: "transport" };
  }
  const startedAt = Date.now();
  if (openTurn?.isTurnOpen() === true) {
    const becameIdle = await openTurn.waitUntilIdle({ timeoutMs: state.pipeTimeoutMs });
    if (!becameIdle || state.isStopped) {
      return {
        id: command.id,
        ok: false,
        reason: "timed out waiting for in-flight turn to end before switching model",
        errorKind: "refused",
      };
    }
  }
  const requestId = `seatd-pipe-set-model-${state.uuid()}`;
  const response = Promise.withResolvers<string>();
  const cancelAbsorb = stdout.absorbResponse(requestId, (line: string): void => response.resolve(line));
  try {
    const requestLine = JSON.stringify({
      type: "control_request",
      ...Object.fromEntries([["request_id", requestId]]),
      request: { subtype: "set_model", model: command.model },
    });
    const insertion = await relay.insertControl(requestLine);
    if (insertion === "unwritten") {
      return {
        id: command.id,
        ok: false,
        reason: "seat input closed before set_model could be sent",
        errorKind: "transport",
      };
    }
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const remainingMs = Math.max(1, state.pipeTimeoutMs - elapsedMs);
    const outcome = await raceWithTimeout(response.promise, remainingMs, state.activeTimers);
    if (outcome.kind === "timeout") {
      return {
        id: command.id,
        ok: false,
        reason: `timed out waiting for set_model response after ${state.pipeTimeoutMs}ms`,
        errorKind: "refused",
      };
    }
    return parseControlResponseOutcome(command.id, outcome.value);
  } finally {
    cancelAbsorb();
  }
}

function createPipeControl(options: PipeControlOptions): PipeControlRunner {
  const state: RunnerState = {
    options,
    uuid: options.uuid ?? ((): string => crypto.randomUUID()),
    desktopTimeoutMs: options.desktopTimeoutMs ?? DESKTOP_SET_MODEL_TIMEOUT_MS,
    pipeTimeoutMs: options.pipeTimeoutMs ?? PIPE_SET_MODEL_TIMEOUT_MS,
    activeTimers: new Set(),
    isStopped: false,
  };
  return {
    capabilities: (): readonly PipeControlCapability[] => {
      const caps: PipeControlCapability[] = [];
      if (options.desktopMcp !== undefined) {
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
      for (const timer of state.activeTimers) {
        clearTimeout(timer);
      }
      state.activeTimers.clear();
    },
  };
}

export type { DesktopMcpChannel, PipeControlOptions, PipeControlRunner };
export { createPipeControl, DESKTOP_SET_MODEL_TIMEOUT_MS, PIPE_FALLBACK_NOTE, PIPE_SET_MODEL_TIMEOUT_MS };
