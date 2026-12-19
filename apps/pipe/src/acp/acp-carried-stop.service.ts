import { endRow, relist, viewOf } from "./acp-carried-launches.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type { CarriedLaunches, CarriedRow, CommandStopResult, RowPlace } from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import {
  STOP_SETTLE_MS,
  type StopVerdict,
  stopDiagnosticOf,
  stopReplyOf,
} from "./acp-session-stop.policy.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";

/*
 * Desktop's `stop_task` of a row whose command outlived the `agy` connection it was started on
 * (`acp-carried-launches.service.ts`). The row is found by its id alone, in the folders this translator holds; its
 * command is stopped through the folder it was launched from, by the launch that folder recorded for the row. Desktop
 * is answered success only for an exit that was seen, and every other answer says why, with nothing signalled.
 */

/** A `stop_task` of a carried row, and the connection the row's command was started on when the row was found. */
interface CarriedAsk {
  readonly requestId: string;
  readonly rowId: string;
  /** The generation of the row's own connection, not of the one open now; none for a row this translator lacks. */
  readonly generation?: string | undefined;
}

function answer(
  state: AcpSessionState,
  port: CarriedLaunches,
  asked: CarriedAsk & { readonly verdict: StopVerdict },
): void {
  const { requestId, rowId, verdict } = asked;
  const reply = stopReplyOf(requestId, verdict, rowId);
  state.deps.writeLine(reply.frame);
  if (reply.kind !== "ok") {
    relist(state, port);
  }
  state.deps.log(
    stopDiagnosticOf({
      event: "answered",
      requestId,
      // The connection the row is of. The one open now, if any, never ran the row's command.
      generation: asked.generation,
      taskId: rowId,
      owner: verdict.owner,
      outcome: verdict.outcome,
      reply: reply.kind,
    }),
  );
}

/**
 * The late end of a carried command that outlived its stop's wait: its row ends once it is seen gone. It ends as
 * stopped when this stop's signal is known to have been sent, and with no terminal status when nothing says a signal
 * was: an exit nobody is known to have caused is not called a stop.
 */
async function endOnceSeen(
  state: AcpSessionState,
  port: CarriedLaunches,
  pending: {
    readonly requestId: string;
    readonly row: CarriedRow;
    readonly ended: Promise<boolean>;
    readonly how: "stopped" | "gone";
  },
): Promise<void> {
  const { row } = pending;
  const hasEnded = await pending.ended;
  let outcome = "connection_closed";
  if (hasEnded) {
    outcome = "seen_ended";
  }
  state.deps.log(
    stopDiagnosticOf({
      event: "settled",
      requestId: pending.requestId,
      generation: row.generation,
      taskId: row.rowId,
      owner: "command",
      outcome,
    }),
  );
  if (hasEnded) {
    await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
    endRow(state, port, { row, how: pending.how });
  }
}

/** What a Stop answers for a row this translator does not hold, by where the row was found; none when nowhere. */
const UNHELD: Readonly<Record<RowPlace, StopVerdict | undefined>> = {
  absent: undefined,
  elsewhere: { owner: "none", outcome: "held_elsewhere" },
  unversioned: { owner: "command", outcome: "unversioned" },
  unread: { owner: "none", outcome: "unread" },
};

/**
 * A `stop_task` of a row no open drawer has. True when the row is a carried command's, or one another session of
 * seatd-pipe holds, and Desktop was answered here; false when the row is nobody's, which the caller answers.
 *
 * The stop is made through the folder the command was launched from, by the launch that folder recorded for the row:
 * verified as one life of one pid and signalled as that process's group, or refused, saying why, with no signal.
 *
 * The rows an earlier translator left are waited for first (`settled`), as they are before any is shown: until every
 * folder was looked at, the folders held are a part of what there is, and a row found in them is not yet known to be
 * the one row of its id. The wait is on the take-over's own end and on no clock.
 */
async function stopCarriedRow(
  state: AcpSessionState,
  asked: { readonly requestId: string; readonly rowId: string },
): Promise<boolean> {
  const port = state.deps.carriedLaunches;
  if (port === undefined) {
    return false;
  }
  await port.settled();
  // The row is looked up by its own record, never in a listing: a row one listing left out is still this one's.
  const row = port.rowOf(asked.rowId);
  if (row === undefined) {
    return await answerUnheld(state, port, asked);
  }
  const view = viewOf(state, row.rowId);
  view.isStopping = true;
  let result: Awaited<ReturnType<CarriedLaunches["stop"]>>;
  try {
    result = await port.stop(row.rowId);
  } finally {
    view.isStopping = false;
  }
  if (result === undefined) {
    // The row was let go while its command was looked at: nothing was signalled, and it is answered as found now.
    return await answerUnheld(state, port, asked);
  }
  answerStop(state, port, { ...asked, row, result });
  return true;
}

/**
 * Answers a Stop of a row this translator does not hold, by where the row is recorded. False when it is nobody's,
 * which is said only when every place it could be was read.
 */
async function answerUnheld(
  state: AcpSessionState,
  port: CarriedLaunches,
  asked: { readonly requestId: string; readonly rowId: string },
): Promise<boolean> {
  const verdict = UNHELD[await port.whereIs(asked.rowId)];
  if (verdict === undefined || state.isClosed) {
    return false;
  }
  answer(state, port, { ...asked, verdict });
  return true;
}

/** Tells Desktop what a Stop of a carried row did: the row's end when its command's was seen, and the answer. */
function answerStop(
  state: AcpSessionState,
  port: CarriedLaunches,
  made: {
    readonly requestId: string;
    readonly rowId: string;
    readonly row: CarriedRow;
    readonly result: CommandStopResult;
  },
): void {
  const { row, result } = made;
  const view = viewOf(state, row.rowId);
  const verdict: StopVerdict = { owner: "command", outcome: result.outcome };
  if (result.outcome === "stopped" || result.outcome === "none") {
    // The Stop saw the command gone, possibly before the row's own watch did: its answer is the row's end, and what
    // the watch sees of the same end later adds nothing (`watchRow`).
    view.isSeenGone = true;
  }
  if (result.outcome === "stopped") {
    if (!endRow(state, port, { row, how: "stopped" })) {
      // Its command was stopped and seen gone, and its record does not let the row be ended: Desktop is answered
      // what was done, and is listed the row again, which is still held.
      relist(state, port);
    }
  } else if (result.outcome === "pending" || result.outcome === "uncertain") {
    // Only a signal known to have been sent makes the exit that follows a stop.
    let how: "stopped" | "gone" = "gone";
    if (result.outcome === "pending") {
      view.isSignalled = true;
      how = "stopped";
    }
    const { requestId } = made;
    endOnceSeen(state, port, { requestId, row, ended: result.ended, how }).catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: a carried command's late end was not drawn (${describeError(error)})`);
    });
  } else if (result.outcome === "none" || view.isSeenGone) {
    // Verified gone with nobody left to report how it ended: the row says so, and is told no terminal status.
    endRow(state, port, { row, how: "gone" });
  }
  answer(state, port, { requestId: made.requestId, rowId: made.rowId, generation: row.generation, verdict });
}

export { stopCarriedRow };
