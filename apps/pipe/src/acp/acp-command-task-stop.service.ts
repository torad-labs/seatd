import { type CommandStopped, finishCommandStop, type OtherWay } from "./acp-command-stop-ask.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type { CommandStopResult, StopSignal } from "./acp-session-deps.types.ts";
import { interruptAgyTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { STOP_SETTLE_MS } from "./acp-session-stop.policy.ts";
import { answerStop, madeInTime, noteStop, type RowStop } from "./acp-stop-answer.service.ts";
import { endingTask, endsOnceMade } from "./acp-stop-by-agy.service.ts";
import type { TaskLifecycle } from "./acp-task-lifecycle.types.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";
import type { StopTarget } from "./acp-turn-stop.service.ts";

/*
 * A command (`CommandStop`, `acp-session-deps.types.ts`), stopped through the witness of the connection that ran it:
 * - `stopped`, every process of the command seen to have ended: the task ends as stopped, and the request succeeds.
 * - `pending`, signalled and not seen to end while the stop waited: the request fails, saying so, and the task stays
 *   listed as running. What `agy` reports of it from then on, by its word on the call or its notice of the task, and
 *   before or after the watch sees the group gone, ends it once (`confirmedEnd`). A failure reads stopped, the signal's
 *   doing: it waits for the watch to confirm the whole group is gone. A cancellation reads stopped at once. A success
 *   reads completed at once: the command finished on its own before the signal took effect. A row the watch has
 *   already ended as stopped keeps that end, whatever `agy` reports after.
 * - signalled by an earlier stop and still running, or `uncertain`, when the stop records cannot tell whether it was
 *   signalled: nothing is sent, and the person is asked what is to happen to it (`acp-command-stop-ask.service.ts`).
 *   The request succeeds once they chose, or when Desktop would wait no longer; what they choose later is done then.
 *   Until a signal is known to have been sent the task is not marked as stopped by anyone: its end is what `agy`
 *   reports of it.
 * - `none`, verified to have ended by itself: the request fails saying so, and its row ends with what `agy` says it
 *   did. The one exception is a command whose turn was interrupted from under it: nobody is left to report its end, so
 *   the group verified gone retires its row there, told that it no longer runs and no terminal status.
 * - anything else: nothing was signalled, since no process could be verified as the command's own. The person is asked
 *   whether `agy` is to end it, or, for one the turn still runs, whether the turn is stopped.
 *
 * Either row of one invocation (its call's, and the task `agy` left of it) names the same launch and ends both.
 */

/** The invocation and exact launch seen at the press, even if the call gives way to a task during the wait. */
interface CommandStop extends RowStop {
  readonly record: TaskLifecycle | undefined;
  readonly token: string | undefined;
}

type CommandTarget = Extract<StopTarget, { readonly kind: "command" }>;

function applyCommandStop(
  state: AcpSessionState,
  stop: CommandStop,
  how: "delivered" | "stopped" | "unreported",
): void {
  const { record, token } = stop;
  if (state.isClosed || state.live !== stop.live || record === undefined || token === undefined) {
    return;
  }
  const { drawer } = stop.live;
  const taskId = drawer.trackedCommandOf(record, token);
  if (taskId === undefined) {
    return;
  }
  if (how === "delivered") {
    drawer.noteStopPending(taskId);
  } else if (how === "stopped") {
    drawer.endStoppedTask(taskId);
  } else {
    drawer.endUnconfirmedTask(taskId);
  }
}

/**
 * The late end of a command that outlived its stop's wait. After a stop that signalled it, `agy` is left a moment to
 * report it first: a failure already reported can now be shown, since the group is gone. After a stop that
 * may or may not have signalled it, its exit is an end nobody reported: the row
 * is told that it no longer runs and leaves the list (`acp-task-unconfirmed.service.ts`), and is never called stopped.
 */
async function endOnceSeen(
  state: AcpSessionState,
  stop: CommandStop,
  late: { readonly ended: Promise<boolean>; readonly how: "stopped" | "unreported" },
): Promise<void> {
  const hasEnded = await late.ended;
  let outcome = "connection_closed";
  if (hasEnded) {
    outcome = "seen_ended";
  }
  noteStop(state, stop, { event: "settled", owner: "command", outcome });
  if (!hasEnded) {
    return;
  }
  if (late.how === "stopped") {
    await sleepOnTimer(timerOf(state.deps), state.deps.stopSettleMs ?? STOP_SETTLE_MS);
  }
  applyCommandStop(state, stop, late.how);
}

/** Who can end a command seatd-pipe may not signal: the turn a call holds it in, or `agy`, which left it running. */
function otherWayOf(state: AcpSessionState, stop: RowStop, target: CommandTarget): OtherWay {
  const { live, taskId } = stop;
  if (target.isBackgrounded) {
    const make = (): void => live.connection.act(endingTask(target));
    return {
      label: "Have Gemini end it",
      description: "Gemini is told that you stopped it and ends it with its own tools",
      outcome: "asked",
      make: (): Promise<boolean> => endsOnceMade(state, live, { taskId, make }),
    };
  }
  return {
    label: "Stop the turn",
    description: "Gemini stops what it is doing now, this command with it",
    outcome: "interrupted",
    make: (): Promise<boolean> =>
      endsOnceMade(state, live, { taskId, make: (): void => interruptAgyTurn(state) }),
  };
}

/**
 * Stops through the witness of the connection that ran the command, which no other connection's calls reach. The
 * launch is the one the row's invocation was bound to; one that cannot be told from another is not signalled.
 */
async function sendCommandStop(
  state: AcpSessionState,
  stop: CommandStop,
  again?: StopSignal,
): Promise<CommandStopResult> {
  const { launches } = stop.live.connection;
  const { token, taskId } = stop;
  if (launches === undefined || stop.record === undefined || token === undefined) {
    return { outcome: "unidentified" };
  }
  if (token === "ambiguous" || token === "conflict") {
    return { outcome: "ambiguous" };
  }
  return await launches.stopCommand({
    taskId,
    token,
    again,
    noteDelivered: (): void => applyCommandStop(state, stop, "delivered"),
  });
}

/** Stops the command as far as it can be, and asks the person what is to happen to one that still runs then. */
async function sendAndDecide(
  state: AcpSessionState,
  command: CommandStop,
  target: CommandTarget,
): Promise<CommandStopped> {
  const { live, rowId, taskId } = command;
  const sent = await sendCommandStop(state, command);
  if (state.live !== live) {
    return { result: sent, outcome: sent.outcome, isChosen: false };
  }
  return await finishCommandStop(state, sent, {
    key: command.token ?? rowId,
    description: target.description,
    otherWay: otherWayOf(state, command, target),
    rowEnds: live.drawer.taskEnds(taskId),
    stop: (again: StopSignal): Promise<CommandStopResult> => sendCommandStop(state, command, again),
    relist: (): void => live.drawer.relistBackgroundTasks(),
  });
}

/** Has the command stopped or its end decided, and answers Desktop in time however long the person takes to choose. */
async function stopCommandTask(state: AcpSessionState, stop: RowStop, target: CommandTarget): Promise<void> {
  const { live, rowId, taskId } = stop;
  const command = { ...stop, record: live.drawer.lifecycleOfRow(rowId), token: target.launch };
  const { made, isAnswered } = await madeInTime(state, sendAndDecide(state, command, target), (): void =>
    answerStop(state, stop, { owner: "command", outcome: "waiting" }),
  );
  const { result, outcome, isChosen } = made;
  if (outcome === "stopped") {
    applyCommandStop(state, command, "stopped");
  } else if (outcome === "none") {
    // A group verified gone is the end of a command no one is left to report the end of.
    applyCommandStop(state, command, "unreported");
  }
  if (isAnswered) {
    noteStop(state, stop, { event: "settled", owner: "command", outcome });
  } else {
    answerStop(state, stop, { owner: "command", outcome, isRetired: isRetired(command), isChosen });
  }
  if (!("ended" in result) || outcome === "stopped" || outcome === "none") {
    return;
  }
  // Only a signal known to have been sent makes the exit that follows a stop.
  let how: "stopped" | "unreported" = "unreported";
  if (result.outcome === "pending") {
    how = "stopped";
  }
  // Not an immediate reply still under way: the request is answered, and a command may outlive the session.
  void endOnceSeen(state, command, { ended: result.ended, how }).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: stop_task ${taskId}: its late end was not drawn (${describeError(error)})`);
  });
}

function isRetired({ live, record, token }: CommandStop): boolean {
  return (
    record !== undefined && token !== undefined && live.drawer.trackedCommandOf(record, token) === undefined
  );
}

export { stopCommandTask };
