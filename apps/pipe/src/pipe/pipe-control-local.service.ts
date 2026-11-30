import type { PipeControlOutcome, PipeLocalSetModelCommand } from "@seatd/protocol/pipe-control-wire";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { Relay } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { raceWithTimeout } from "./pipe-stream-drain.service.ts";

/*
 * `pipeSetModel`, a model switch made in `seatd-pipe` alone: waits for any open turn to end, routes a synthetic
 * `set_model` `control_request` through the stdin relay's control-line handler as if Desktop had sent it, and absorbs
 * the `control_response` before Desktop ever sees it. Once the request may have reached the program, its answer stays
 * absorbed however late it comes: the program answers it, or the launcher does when the program is replaced first,
 * and Desktop, which never asked, sees neither. The wait for an open turn takes at most half the budget, so a request
 * that is sent always has the other half for its answer.
 */

/** The whole pipe-local switch, inside the daemon's window for its result. */
const PIPE_SET_MODEL_TIMEOUT_MS = 30_000;
const PIPE_FALLBACK_NOTE =
  "Switched in seatd-pipe only (no sibling Desktop session was available to call Desktop's set_session_model); Desktop's chip and a Desktop process restart will revert to Desktop's stored model.";

interface LocalSwitchPorts {
  readonly relay?: Pick<Relay, "insertControl" | "isOpen" | "hasFirstLine"> | undefined;
  readonly stdout?: Pick<StdoutRelay, "absorbResponse"> | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "isTurnOpen" | "waitUntilIdle"> | undefined;
}

interface LocalSwitchState {
  readonly options: LocalSwitchPorts;
  uuid(): string;
  readonly pipeTimeoutMs: number;
  readonly activeTimers: Set<ReturnType<typeof setTimeout>>;
  /** Wakes each wait in progress when the runner stops, so none outlives the seat. */
  readonly stopWaiters: Set<() => void>;
  readonly isStopped: boolean;
}

/** `work`, or undefined as soon as the runner stops. */
async function unlessStopped<Value>(
  state: LocalSwitchState,
  work: Promise<Value>,
): Promise<Value | undefined> {
  if (state.isStopped) {
    return undefined;
  }
  const stopped = Promise.withResolvers<undefined>();
  const wake = (): void => stopped.resolve(undefined);
  state.stopWaiters.add(wake);
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    state.stopWaiters.delete(wake);
  }
}

function failed(id: string, reason: string, errorKind: "transport" | "refused"): PipeControlOutcome {
  return { id, ok: false, reason, errorKind };
}

function stoppedOutcome(id: string): PipeControlOutcome {
  return failed(id, "the seat's launcher stopped before the model was switched", "transport");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseControlResponseOutcome(id: string, rawLine: string): PipeControlOutcome {
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (!isRecord(parsed)) {
      return failed(id, "invalid set_model control_response JSON", "refused");
    }
    const { response } = parsed;
    if (!isRecord(response)) {
      return failed(id, "missing response in set_model control_response", "refused");
    }
    const { subtype, error } = response;
    if (subtype === "success") {
      return { id, ok: true, via: "pipe", note: PIPE_FALLBACK_NOTE };
    }
    let reason = "child refused set_model";
    if (typeof error === "string" && error.trim().length > 0) {
      reason = error.trim();
    }
    return failed(id, reason, "refused");
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return failed(id, "unparseable set_model control_response", "refused");
    }
    throw error;
  }
}

/** Undefined once no turn is open; otherwise why the switch went no further. */
async function waitForIdleTurn(
  state: LocalSwitchState,
  command: PipeLocalSetModelCommand,
): Promise<PipeControlOutcome | undefined> {
  const { openTurn } = state.options;
  if (openTurn?.isTurnOpen() !== true) {
    return undefined;
  }
  const idleWaitMs = Math.floor(state.pipeTimeoutMs / 2);
  const becameIdle = await unlessStopped(state, openTurn.waitUntilIdle({ timeoutMs: idleWaitMs }));
  if (state.isStopped) {
    return stoppedOutcome(command.id);
  }
  if (becameIdle !== true) {
    return failed(
      command.id,
      `the open turn did not end within ${idleWaitMs} ms, so set_model was not sent and the model is unchanged`,
      "refused",
    );
  }
  return undefined;
}

async function sendSetModel(
  state: LocalSwitchState,
  input: {
    readonly command: PipeLocalSetModelCommand;
    readonly relay: Pick<Relay, "insertControl">;
    readonly stdout: Pick<StdoutRelay, "absorbResponse">;
    readonly deadline: number;
  },
): Promise<PipeControlOutcome> {
  const { command, relay, stdout, deadline } = input;
  const requestId = `seatd-pipe-set-model-${state.uuid()}`;
  const response = Promise.withResolvers<string>();
  const cancelAbsorb = stdout.absorbResponse(requestId, (line: string): void => response.resolve(line));
  const insertion = await relay.insertControl(
    JSON.stringify({
      type: "control_request",
      ...Object.fromEntries([["request_id", requestId]]),
      request: { subtype: "set_model", model: command.model },
    }),
  );
  if (insertion === "unwritten") {
    cancelAbsorb();
    return failed(command.id, "seat input closed before set_model could be sent", "transport");
  }
  if (insertion !== "written") {
    const reason = `writing set_model to the program failed (${insertion}); the seat's input is closed`;
    return failed(command.id, reason, "transport");
  }
  const answered = await raceWithTimeout(
    unlessStopped(state, response.promise),
    Math.max(0, deadline - Date.now()),
    state.activeTimers,
  );
  if (answered.kind === "timeout") {
    const reason = `set_model was sent but the program did not answer within ${state.pipeTimeoutMs} ms; the switch may still take effect`;
    return failed(command.id, reason, "transport");
  }
  if (answered.value === undefined) {
    return stoppedOutcome(command.id);
  }
  return parseControlResponseOutcome(command.id, answered.value);
}

async function runPipeSetModel(
  state: LocalSwitchState,
  command: PipeLocalSetModelCommand,
): Promise<PipeControlOutcome> {
  const { relay, stdout } = state.options;
  if (state.isStopped || relay === undefined || stdout === undefined || !relay.isOpen()) {
    return failed(command.id, "seat pipe relay is closed", "transport");
  }
  const deadline = Date.now() + state.pipeTimeoutMs;
  const unsent = await waitForIdleTurn(state, command);
  if (unsent !== undefined) {
    return unsent;
  }
  return await sendSetModel(state, { command, relay, stdout, deadline });
}

export type { LocalSwitchPorts };
export { PIPE_FALLBACK_NOTE, PIPE_SET_MODEL_TIMEOUT_MS, runPipeSetModel };
