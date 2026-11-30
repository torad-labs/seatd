import type { PipeControlOutcome, PipeLocalSetModelCommand } from "@seatd/protocol/pipe-control-wire";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { Insertion, Relay } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { type PipeTimer, within } from "./pipe-timer.service.ts";

/*
 * `pipeSetModel`, a model switch made in `seatd-pipe` alone: waits for any open turn to end, routes a synthetic
 * `set_model` `control_request` through the stdin relay's control-line handler as if Desktop had sent it, and absorbs
 * the `control_response` before Desktop ever sees it. Once the request may have reached the program, its answer stays
 * absorbed however late it comes: the program answers it, or the launcher does when the program is replaced first,
 * and Desktop, which never asked, sees neither. The wait for an open turn takes at most half the budget, so a request
 * that is sent always has the other half for its answer. The whole switch ends by its deadline: a request not yet
 * written by then never is, and one that was sent but not answered is reported as one that may still take effect.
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
  readonly timer: PipeTimer;
  /** Cancels the timers of the waits in progress, for a stop. */
  readonly activeTimers: Set<() => void>;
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

function failed(
  id: string,
  reason: string,
  errorKind: "transport" | "uncertain" | "refused",
): PipeControlOutcome {
  return { id, ok: false, reason, errorKind };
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
  const giveUp = new AbortController();
  const idle = await unlessStopped(
    state,
    within(state.timer, openTurn.waitUntilIdle({ signal: giveUp.signal }), {
      milliseconds: idleWaitMs,
      cancels: state.activeTimers,
    }),
  );
  giveUp.abort();
  if (idle === undefined) {
    return failed(command.id, "the seat's launcher stopped before set_model was sent", "transport");
  }
  if (idle.kind === "timeout" || !idle.value) {
    return failed(
      command.id,
      `the open turn did not end within ${idleWaitMs} ms, so set_model was not sent and the model is unchanged`,
      "refused",
    );
  }
  return undefined;
}

/** Whether the wait for a write gave up, and whether the relay had begun writing it by then. */
interface WriteProgress {
  isGivenUp: boolean;
  isWriting: boolean;
}

/**
 * Puts set_model in, and waits for it to be written no longer than the deadline. Once the wait gives up, the relay
 * drops the line instead of writing it, unless its write had already begun.
 */
async function writeSetModel(
  state: LocalSwitchState,
  input: { readonly line: string; readonly relay: Pick<Relay, "insertControl">; readonly deadline: number },
): Promise<Insertion | "timeout" | "timeout-writing" | "stopped" | "stopped-writing"> {
  const progress: WriteProgress = { isGivenUp: false, isWriting: false };
  const inserted = input.relay.insertControl(input.line, (): boolean => {
    if (progress.isGivenUp || state.isStopped) {
      return false;
    }
    progress.isWriting = true;
    return true;
  });
  const written = await unlessStopped(
    state,
    within(state.timer, inserted, {
      milliseconds: input.deadline - state.timer.now(),
      cancels: state.activeTimers,
    }),
  );
  if (written?.kind === "value") {
    return written.value;
  }
  progress.isGivenUp = true;
  if (written === undefined && progress.isWriting) {
    return "stopped-writing";
  }
  if (written === undefined) {
    return "stopped";
  }
  if (progress.isWriting) {
    return "timeout-writing";
  }
  return "timeout";
}

/** Why a set_model that was not cleanly written went no further; undefined once it was. */
function unwrittenOutcome(
  state: LocalSwitchState,
  id: string,
  written: Awaited<ReturnType<typeof writeSetModel>>,
): PipeControlOutcome | undefined {
  const may = "; the switch may still take effect";
  switch (written) {
    case "written":
      return undefined;
    case "timeout":
      return failed(
        id,
        `set_model could not be written to the program within ${state.pipeTimeoutMs} ms, so it was not sent and the model is unchanged`,
        "transport",
      );
    case "timeout-writing":
      return failed(
        id,
        `set_model was still being written when ${state.pipeTimeoutMs} ms ran out${may}`,
        "uncertain",
      );
    case "stopped":
      return failed(id, "the seat's launcher stopped before set_model was sent", "transport");
    case "stopped-writing":
      return failed(id, `the seat's launcher stopped while set_model was being written${may}`, "uncertain");
    case "uncertain":
      // It may have reached a program, and a swap it set off answers it if that fails: the absorb stays.
      return failed(id, `writing set_model to the program failed part way${may}`, "uncertain");
    default:
      return failed(id, "seat input closed before set_model could be sent", "transport");
  }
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
  const request = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", requestId]]),
    request: { subtype: "set_model", model: command.model },
  });
  const written = await writeSetModel(state, { line: request, relay, deadline });
  const unwritten = unwrittenOutcome(state, command.id, written);
  if (unwritten !== undefined) {
    if (unwritten.ok === false && unwritten.errorKind === "transport") {
      cancelAbsorb();
    }
    return unwritten;
  }
  const answered = await unlessStopped(
    state,
    within(state.timer, response.promise, {
      milliseconds: deadline - state.timer.now(),
      cancels: state.activeTimers,
    }),
  );
  if (answered === undefined) {
    const reason =
      "the seat's launcher stopped before the program answered set_model; the switch may still take effect";
    return failed(command.id, reason, "uncertain");
  }
  if (answered.kind === "timeout") {
    const reason = `set_model was sent but the program did not answer within ${state.pipeTimeoutMs} ms; the switch may still take effect`;
    return failed(command.id, reason, "uncertain");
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
  const deadline = state.timer.now() + state.pipeTimeoutMs;
  const unsent = await waitForIdleTurn(state, command);
  if (unsent !== undefined) {
    return unsent;
  }
  return await sendSetModel(state, { command, relay, stdout, deadline });
}

export type { LocalSwitchPorts };
export { PIPE_FALLBACK_NOTE, PIPE_SET_MODEL_TIMEOUT_MS, runPipeSetModel };
