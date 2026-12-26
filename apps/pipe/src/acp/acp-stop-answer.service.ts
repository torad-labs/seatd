import { relist } from "./acp-carried-launches.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { type StopVerdict, stopDiagnosticOf, stopReplyOf } from "./acp-session-stop.policy.ts";
import { timerOf } from "./acp-timer.service.ts";

/* How, and by when, a `stop_task` is answered, and how one of a row of the open connection is noted in the log. */

/** When a Stop is answered at the latest: Desktop takes no answer in 20 s for an error (20.3155.1). */
const ANSWER_WITHIN_MS = 18_000;

/** One `stop_task`, as Desktop asked it. */
interface StopAsk {
  readonly requestId: string;
  readonly diagnosticId: string;
  /** The row Desktop named. */
  readonly rowId: string;
  /** The task behind the row, by the session's own name for it; none when the row is no task's. */
  readonly taskId?: string | undefined;
}

/** A `stop_task` of a row of the session that was live when it was asked. */
interface RowStop extends StopAsk {
  readonly live: LiveSession;
  readonly taskId: string;
}

function isRowStop(ask: StopAsk | RowStop): ask is RowStop {
  return "live" in ask;
}

function noteStop(
  state: AcpSessionState,
  ask: StopAsk | RowStop,
  said: Pick<Parameters<typeof stopDiagnosticOf>[0], "event" | "owner" | "outcome" | "reply">,
): void {
  let { live } = state;
  if (isRowStop(ask)) {
    ({ live } = ask);
  }
  const { diagnosticId: requestId, taskId } = ask;
  state.deps.log(stopDiagnosticOf({ ...said, requestId, generation: live?.connection.generation, taskId }));
}

/**
 * Answers Desktop. After anything but a task's end the rows still running are listed again, so the row Desktop took
 * for stopped when Stop was pressed or answered is shown running at once, not at the session's next change. The list is
 * of the session as it is now: the row's own connection may have been lost while the Stop was made.
 */
function answerStop(state: AcpSessionState, ask: StopAsk | RowStop, verdict: StopVerdict): void {
  const reply = stopReplyOf(ask.requestId, verdict, ask.taskId ?? ask.rowId);
  state.deps.writeLine(reply.frame);
  if (verdict.outcome !== "stopped" && isRowStop(ask) && !state.isClosed) {
    relist(state);
  }
  noteStop(state, ask, {
    event: "answered",
    owner: verdict.owner,
    outcome: verdict.outcome,
    reply: reply.kind,
  });
}

/**
 * What a Stop came to, however long it takes. `answerLate` runs once when Desktop would wait no longer, and the Stop
 * then `isAnswered`: what it came to is no longer Desktop's answer.
 */
async function madeInTime<Made>(
  state: AcpSessionState,
  making: Promise<Made>,
  answerLate: () => void,
): Promise<{ readonly made: Made; readonly isAnswered: boolean }> {
  let isAnswered = false;
  const cancel = timerOf(state.deps).after(ANSWER_WITHIN_MS, (): void => {
    isAnswered = true;
    answerLate();
  });
  try {
    const made = await making;
    return { made, isAnswered };
  } finally {
    cancel();
  }
}

export type { RowStop, StopAsk };
export { ANSWER_WITHIN_MS, answerStop, madeInTime, noteStop };
