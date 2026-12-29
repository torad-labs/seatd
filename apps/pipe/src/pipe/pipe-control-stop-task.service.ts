import type { PipeControlOutcome, PipeStopTaskCommand } from "@seatd/protocol/pipe-control-wire";
import { parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import type { Insertion, Relay } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { type PipeTimer, within } from "./pipe-timer.service.ts";

/*
 * `stopTask`: asks the program to stop one background task with Desktop's own `stop_task` request, which every program
 * the launcher runs takes. It goes through the stdin relay's control-line handler as if Desktop had sent it, at once,
 * since the task it stops need not wait for a turn, and its `control_response` is absorbed before Desktop ever sees it.
 * Once the request may have reached the program, its answer stays absorbed however late it comes: the program answers
 * it, or the launcher does when the program stops first. The launcher's answer counts as none, since the task may have
 * been stopped. The whole stop ends by its deadline: a request not yet written by then never is, and one that was sent
 * but not answered is reported as one that may still take effect.
 */

/** The whole stop, inside the daemon's window for its result. */
const STOP_TASK_TIMEOUT_MS = 30_000;
/** How a stop that went unanswered says it may yet happen. */
const MAY_STOP = "; the task may still stop";

interface StopTaskPorts {
  readonly relay?: Pick<Relay, "insertControl" | "isOpen"> | undefined;
  readonly stdout?: Pick<StdoutRelay, "absorbResponse"> | undefined;
}

interface StopTaskState {
  readonly options: StopTaskPorts;
  uuid(): string;
  readonly stopTaskTimeoutMs: number;
  readonly timer: PipeTimer;
  /** Cancels the timers of the waits in progress, for a stop. */
  readonly activeTimers: Set<() => void>;
  /** Wakes each wait in progress when the runner stops, so none outlives the seat. */
  readonly stopWaiters: Set<() => void>;
  readonly isStopped: boolean;
}

/** `work`, or undefined as soon as the runner stops. */
async function unlessStopped<Value>(state: StopTaskState, work: Promise<Value>): Promise<Value | undefined> {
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

/** What the program's `control_response` in `line` says of the stop. */
function outcomeOfResponse(id: string, line: string): PipeControlOutcome {
  const response = recordField(parseJsonRecordLine(line), "response");
  if (response?.subtype === "success") {
    return { id, ok: true, via: "pipe" };
  }
  const error = response?.error;
  let reason = "child refused stop_task";
  if (typeof error === "string" && error.trim().length > 0) {
    reason = error.trim();
  }
  return failed(id, reason, "refused");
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
  state: StopTaskState,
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
  state: StopTaskState,
  id: string,
  written: Awaited<ReturnType<typeof writeRequest>>,
): PipeControlOutcome | undefined {
  switch (written) {
    case "written":
      return undefined;
    case "timeout":
      return failed(
        id,
        `stop_task could not be written to the program within ${state.stopTaskTimeoutMs} ms, so it was not sent and the task goes on`,
        "transport",
      );
    case "timeout-writing":
      return failed(
        id,
        `stop_task was still being written when ${state.stopTaskTimeoutMs} ms ran out${MAY_STOP}`,
        "uncertain",
      );
    case "stopped":
      return failed(id, "the seat's launcher stopped before stop_task was sent", "transport");
    case "stopped-writing":
      return failed(
        id,
        `the seat's launcher stopped while stop_task was being written${MAY_STOP}`,
        "uncertain",
      );
    case "uncertain":
      // It may have reached a program, and what closes that program's requests answers it: the absorb stays.
      return failed(id, `writing stop_task to the program failed part way${MAY_STOP}`, "uncertain");
    default:
      return failed(id, "seat input closed before stop_task could be sent", "transport");
  }
}

/** What came of a request that was written, once it is answered, the runner stops or the deadline comes. */
async function answerOutcome(
  state: StopTaskState,
  id: string,
  wait: {
    readonly answer: Promise<{ readonly line: string; readonly isUnanswered: boolean }>;
    readonly deadline: number;
  },
): Promise<PipeControlOutcome> {
  const answered = await unlessStopped(
    state,
    within(state.timer, wait.answer, {
      milliseconds: wait.deadline - state.timer.now(),
      cancels: state.activeTimers,
    }),
  );
  if (answered === undefined) {
    const reason = `the seat's launcher stopped before the program answered stop_task${MAY_STOP}`;
    return failed(id, reason, "uncertain");
  }
  if (answered.kind === "timeout") {
    const reason = `stop_task was sent but the program did not answer within ${state.stopTaskTimeoutMs} ms${MAY_STOP}`;
    return failed(id, reason, "uncertain");
  }
  if (answered.value.isUnanswered) {
    return failed(id, `the program stopped before it answered stop_task${MAY_STOP}`, "uncertain");
  }
  return outcomeOfResponse(id, answered.value.line);
}

async function runStopTask(
  state: StopTaskState,
  { id, task }: PipeStopTaskCommand,
): Promise<PipeControlOutcome> {
  const { relay, stdout } = state.options;
  if (state.isStopped || relay === undefined || stdout === undefined || !relay.isOpen()) {
    return failed(id, "seat pipe relay is closed", "transport");
  }
  const deadline = state.timer.now() + state.stopTaskTimeoutMs;
  const requestId = `seatd-pipe-stop-task-${state.uuid()}`;
  const answer = Promise.withResolvers<{ readonly line: string; readonly isUnanswered: boolean }>();
  const cancelAbsorb = stdout.absorbResponse(requestId, (line: string, isUnanswered: boolean): void =>
    answer.resolve({ line, isUnanswered }),
  );
  const request = JSON.stringify({
    type: "control_request",
    ...Object.fromEntries([["request_id", requestId]]),
    request: { subtype: "stop_task", ...Object.fromEntries([["task_id", task]]) },
  });
  const written = await writeRequest(state, { line: request, relay, deadline });
  const unwritten = unwrittenOutcome(state, id, written);
  if (unwritten === undefined) {
    return await answerOutcome(state, id, { answer: answer.promise, deadline });
  }
  if (unwritten.ok === false && unwritten.errorKind === "transport") {
    cancelAbsorb();
  }
  return unwritten;
}

export type { StopTaskPorts };
export { runStopTask, STOP_TASK_TIMEOUT_MS };
