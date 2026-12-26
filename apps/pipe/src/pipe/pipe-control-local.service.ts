import type {
  PipeControlOutcome,
  PipeLocalSetEffortCommand,
  PipeLocalSetModelCommand,
  PipeStopTaskCommand,
} from "@seatd/protocol/pipe-control-wire";
import {
  type LocalWrite,
  setEffortWrite,
  setModelWrite,
  stopTaskWrite,
} from "./pipe-control-writes.policy.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { Insertion, Relay } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { type PipeTimer, within } from "./pipe-timer.service.ts";

/*
 * `pipeSetModel` and `pipeSetEffort`, a model switch or a thinking-effort change made in `seatd-pipe` alone: waits
 * for any open turn to end, routes a synthetic `set_model` or `apply_flag_settings` `control_request` through the
 * stdin relay's control-line handler as if Desktop had sent it, and absorbs
 * the `control_response` before Desktop ever sees it. Once the request may have reached the program, its answer stays
 * absorbed however late it comes: the program answers it, or the launcher does when the program stops first. Desktop,
 * which never asked, sees neither. The launcher's answer is a refusal of a setting, which went with the program, and no
 * answer at all to a request that may have been carried out. The wait for an open turn takes at most half the budget,
 * so a request that is sent always has the other half for its answer. The whole switch ends by its deadline: a request not yet
 * written by then never is, and one that was sent but not answered is reported as one that may still take effect.
 *
 * `stopTask` goes the same way as Desktop's own `stop_task`, at once, since the task it stops need not wait for a turn.
 */

/** The whole pipe-local switch, inside the daemon's window for its result. */
const PIPE_SET_MODEL_TIMEOUT_MS = 30_000;
interface LocalSwitchPorts {
  readonly relay?: Pick<Relay, "insertControl" | "isOpen" | "hasFirstLine"> | undefined;
  readonly stdout?: Pick<StdoutRelay, "absorbResponse"> | undefined;
  readonly openTurn?: Pick<OpenTurnWatch, "isTurnOpen" | "waitUntilIdle" | "hasQueuedMessages"> | undefined;
  /** What a model change held in the launcher waits for, in words; undefined while none is held. */
  heldChange?(): string | undefined;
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

function parseControlResponseOutcome(write: LocalWrite, rawLine: string): PipeControlOutcome {
  const { id, label } = write;
  try {
    const parsed: unknown = JSON.parse(rawLine);
    if (!isRecord(parsed)) {
      return failed(id, `invalid ${label} control_response JSON`, "refused");
    }
    const { response } = parsed;
    if (!isRecord(response)) {
      return failed(id, `missing response in ${label} control_response`, "refused");
    }
    const { subtype, error } = response;
    if (subtype === "success") {
      return { id, ok: true, via: "pipe", ...(write.note !== undefined && { note: write.note }) };
    }
    let reason = `child refused ${label}`;
    if (typeof error === "string" && error.trim().length > 0) {
      reason = error.trim();
    }
    return failed(id, reason, "refused");
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return failed(id, `unparseable ${label} control_response`, "refused");
    }
    throw error;
  }
}

/** Undefined once no turn is open; otherwise why the switch went no further. */
async function waitForIdleTurn(
  state: LocalSwitchState,
  write: LocalWrite,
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
    return failed(write.id, `the seat's launcher stopped before ${write.label} was sent`, "transport");
  }
  if (idle.kind === "timeout" || !idle.value) {
    return failed(
      write.id,
      `the open turn did not end within ${idleWaitMs} ms, so ${write.label} was not sent and ${write.unchanged}`,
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
 * Puts the request in, and waits for it to be written no longer than the deadline. Once the wait gives up, the relay
 * drops the line instead of writing it, unless its write had already begun.
 */
async function writeRequest(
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

/** Why a request that was not cleanly written went no further; undefined once it was. */
function unwrittenOutcome(
  state: LocalSwitchState,
  write: LocalWrite,
  written: Awaited<ReturnType<typeof writeRequest>>,
): PipeControlOutcome | undefined {
  const { id, label } = write;
  const { may } = write;
  switch (written) {
    case "written":
      return undefined;
    case "timeout":
      return failed(
        id,
        `${label} could not be written to the program within ${state.pipeTimeoutMs} ms, so it was not sent and ${write.unchanged}`,
        "transport",
      );
    case "timeout-writing":
      return failed(
        id,
        `${label} was still being written when ${state.pipeTimeoutMs} ms ran out${may}`,
        "uncertain",
      );
    case "stopped":
      return failed(id, `the seat's launcher stopped before ${label} was sent`, "transport");
    case "stopped-writing":
      return failed(id, `the seat's launcher stopped while ${label} was being written${may}`, "uncertain");
    case "uncertain":
      // It may have reached a program, and a swap it set off answers it if that fails: the absorb stays.
      return failed(id, `writing ${label} to the program failed part way${may}`, "uncertain");
    default:
      return failed(id, `seat input closed before ${label} could be sent`, "transport");
  }
}

async function sendRequest(
  state: LocalSwitchState,
  input: {
    readonly write: LocalWrite;
    readonly relay: Pick<Relay, "insertControl">;
    readonly stdout: Pick<StdoutRelay, "absorbResponse">;
    readonly deadline: number;
  },
): Promise<PipeControlOutcome> {
  const { write, relay, stdout, deadline } = input;
  const requestId = `seatd-pipe-${write.label.replaceAll("_", "-")}-${state.uuid()}`;
  const response = Promise.withResolvers<{ readonly line: string; readonly isUnanswered: boolean }>();
  const cancelAbsorb = stdout.absorbResponse(requestId, (line: string, isUnanswered: boolean): void =>
    response.resolve({ line, isUnanswered }),
  );
  const request = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", requestId]]),
    request: write.request,
  });
  const written = await writeRequest(state, { line: request, relay, deadline });
  const unwritten = unwrittenOutcome(state, write, written);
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
    const reason = `the seat's launcher stopped before the program answered ${write.label}${write.may}`;
    return failed(write.id, reason, "uncertain");
  }
  if (answered.kind === "timeout") {
    const waitsFor = state.options.heldChange?.();
    let reason = `${write.label} was sent but the program did not answer within ${state.pipeTimeoutMs} ms${write.may}`;
    if (write.isModelChange === true && waitsFor !== undefined) {
      reason = `${write.label} is held in the session's launcher: ${waitsFor}${write.may}`;
    }
    return failed(write.id, reason, "uncertain");
  }
  if (answered.value.isUnanswered && write.canOutliveProgram) {
    return failed(write.id, `the program stopped before it answered ${write.label}${write.may}`, "uncertain");
  }
  return parseControlResponseOutcome(write, answered.value.line);
}

async function runLocalWrite(
  state: LocalSwitchState,
  write: LocalWrite,
  options: { readonly isMidTurn: boolean },
): Promise<PipeControlOutcome> {
  const { relay, stdout } = state.options;
  if (state.isStopped || relay === undefined || stdout === undefined || !relay.isOpen()) {
    return failed(write.id, "seat pipe relay is closed", "transport");
  }
  const deadline = state.timer.now() + state.pipeTimeoutMs;
  if (!options.isMidTurn) {
    const unsent = await waitForIdleTurn(state, write);
    if (unsent !== undefined) {
      return unsent;
    }
  }
  return await sendRequest(state, { write, relay, stdout, deadline });
}

function runPipeSetModel(
  state: LocalSwitchState,
  command: PipeLocalSetModelCommand,
): Promise<PipeControlOutcome> {
  return runLocalWrite(state, setModelWrite(command), { isMidTurn: false });
}

function runPipeSetEffort(
  state: LocalSwitchState,
  command: PipeLocalSetEffortCommand,
): Promise<PipeControlOutcome> {
  return runLocalWrite(state, setEffortWrite(command), { isMidTurn: false });
}

function runPipeStopTask(state: LocalSwitchState, command: PipeStopTaskCommand): Promise<PipeControlOutcome> {
  return runLocalWrite(state, stopTaskWrite(command), { isMidTurn: true });
}

export type { LocalSwitchPorts };
export { PIPE_SET_MODEL_TIMEOUT_MS, runPipeSetEffort, runPipeSetModel, runPipeStopTask };
