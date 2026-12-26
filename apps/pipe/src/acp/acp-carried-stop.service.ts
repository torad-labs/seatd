import { carriedLabelOf } from "./acp-carried-launches.policy.ts";
import { descriptionOf, endRow, relist, viewOf } from "./acp-carried-launches.service.ts";
import { type CommandStopped, finishCommandStop, type OtherWay } from "./acp-command-stop-ask.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type {
  CarriedLaunches,
  CarriedRow,
  CommandStopResult,
  RowPlace,
  StopSignal,
} from "./acp-session-deps.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import {
  STOP_SETTLE_MS,
  type StopVerdict,
  stopDiagnosticOf,
  stopReplyOf,
} from "./acp-session-stop.policy.ts";
import { endingCommand, tellAgyToEnd } from "./acp-stop-by-agy.service.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";

/*
 * Desktop's `stop_task` of a row whose command outlived the `agy` connection it was started on
 * (`acp-carried-launches.service.ts`). The row is found by its id alone, in the folders this translator holds; its
 * command is stopped through the folder it was launched from, by the launch that folder recorded for the row. Desktop
 * is answered success only for an exit that was seen after a known signal. A pending Stop leaves the row listed. What
 * the Stop did not end the person is asked about, as for a row of the open connection
 * (`acp-command-stop-ask.service.ts`).
 */

/** A `stop_task` of a carried row, and the connection the row's command was started on when the row was found. */
interface CarriedAsk {
  readonly requestId: string;
  readonly diagnosticId: string;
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
      requestId: asked.diagnosticId,
      // The connection the row is of. The one open now, if any, never ran the row's command.
      generation: asked.generation,
      taskId: rowId,
      owner: verdict.owner,
      outcome: verdict.outcome,
      reply: reply.kind,
    }),
  );
}

/** The late end of a carried command that outlived its Stop's wait, unless another observer ended the row first. */
async function endOnceSeen(
  state: AcpSessionState,
  port: CarriedLaunches,
  pending: {
    readonly requestId: string;
    readonly row: CarriedRow;
    readonly ended: Promise<boolean>;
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
    endRow(state, port, row);
  }
}

/** What a Stop answers for a row this translator may not act on, by where the row was found; none when nowhere. */
const UNHELD: Readonly<Record<Exclude<RowPlace, "unversioned">, StopVerdict | undefined>> = {
  absent: undefined,
  elsewhere: { owner: "none", outcome: "held_elsewhere" },
  unread: { owner: "none", outcome: "unread" },
};

/** What a chosen signal comes to when the row was let go meanwhile: nothing was sent, by this translator. */
const LET_GO: CommandStopResult = { outcome: "none" };

/**
 * A `stop_task` of a row no open drawer has. True when the row is a carried command's, or one another session of
 * seatd-pipe holds, and Desktop was answered here; false when the row is nobody's, which the caller answers.
 *
 * The stop is made through the folder the command was launched from, by the launch that folder recorded for the row:
 * verified as one life of one pid and signalled as that process's group, or left with no signal for the person to say
 * who ends it.
 *
 * The rows an earlier translator left are waited for first (`settled`), as they are before any is shown: until every
 * folder was looked at, the folders held are a part of what there is, and a row found in them is not yet known to be
 * the one row of its id. The wait is on the take-over's own end and on no clock.
 */
async function stopCarriedRow(state: AcpSessionState, asked: CarriedAsk): Promise<boolean> {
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
  try {
    const result = await port.stop(row.rowId);
    if (result === undefined) {
      // The row was let go while its command was looked at: nothing was signalled, and it is answered as found now.
      return await answerUnheld(state, port, asked);
    }
    const made = await finishCommandStop(state, result, {
      key: row.rowId,
      description: descriptionOf(row),
      otherWay: otherWayOf(state, descriptionOf(row)),
      stop: async (again: StopSignal): Promise<CommandStopResult> =>
        (await port.stop(row.rowId, again)) ?? LET_GO,
      relist: (): void => relist(state, port),
    });
    if (made.result === LET_GO) {
      return await answerUnheld(state, port, asked);
    }
    answerStop(state, port, { ...asked, row, made });
    return true;
  } finally {
    view.isStopping = false;
  }
}

/** Only `agy` can be asked to end a command that outlived its connection and that seatd-pipe may not signal. */
function otherWayOf(state: AcpSessionState, description: string): OtherWay {
  return {
    label: "Have Gemini end it",
    description: "Gemini is told that you stopped it and looks for its processes to end",
    outcome: "asked",
    make: (): Promise<boolean> => {
      tellAgyToEnd(state, endingCommand(description));
      return Promise.resolve(false);
    },
  };
}

/** A Stop of a row whose record is no record of this build's: nothing of its command is known, so the person is asked. */
async function stopUnversionedRow(
  state: AcpSessionState,
  port: CarriedLaunches,
  rowId: string,
): Promise<StopVerdict> {
  const description = carriedLabelOf(rowId);
  const { outcome } = await finishCommandStop(
    state,
    { outcome: "unversioned" },
    {
      key: rowId,
      description,
      otherWay: otherWayOf(state, description),
      stop: (): Promise<CommandStopResult> => Promise.resolve(LET_GO),
      relist: (): void => relist(state, port),
    },
  );
  return { owner: "command", outcome };
}

/**
 * Answers a Stop of a row this translator does not hold, by where the row is recorded. False when it is nobody's,
 * which is said only when every place it could be was read.
 */
async function answerUnheld(
  state: AcpSessionState,
  port: CarriedLaunches,
  asked: CarriedAsk,
): Promise<boolean> {
  const place = await port.whereIs(asked.rowId);
  let verdict: StopVerdict | undefined;
  if (place === "unversioned") {
    verdict = await stopUnversionedRow(state, port, asked.rowId);
  } else {
    verdict = UNHELD[place];
  }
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
  stopped: CarriedAsk & { readonly row: CarriedRow; readonly made: CommandStopped },
): void {
  const { row, made } = stopped;
  const { result, outcome } = made;
  const view = viewOf(state, row.rowId);
  // Delivery belongs to the row. A retry that finds it gone proves exit, not that the first signal was unsent.
  if (result.outcome === "stopped" || result.outcome === "pending") {
    view.isSignalled = true;
  }
  if (outcome === "stopped" || outcome === "none") {
    view.isSeenGone = true;
  }
  if (view.isSeenGone) {
    const ended = endRow(state, port, row);
    if (!ended && outcome === "stopped") {
      // An unverified record keeps the row listed even after success. Other replies already relist it in answer.
      relist(state, port);
    }
  } else if ("ended" in result) {
    const { diagnosticId: requestId } = stopped;
    endOnceSeen(state, port, { requestId, row, ended: result.ended }).catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: a carried command's late end was not drawn (${describeError(error)})`);
    });
  }
  answer(state, port, { ...stopped, generation: row.generation, verdict: { owner: "command", outcome } });
}

export { stopCarriedRow };
