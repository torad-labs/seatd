import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isStoppable } from "./acp-stop-unsent.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Stop for the person's messages steered into a turn that `agy` refused. A steered message is shown to the person
 * inside the running turn (`submitSteer`), so when they stop the turn it does not run later as a turn of its own: each
 * one steered before the Stop that `agy` refused, back in the queue (`retireRefusedSteer`) before the Stop or after
 * it, is answered once as stopped in its place in the queue, in the order sent, and never given to `agy`, with the
 * marks a Stop leaves on a message `agy` has not been given (`acp-stop-unsent.service.ts`). A steered message `agy`
 * read is the turn's and ends with it. One `agy` took and had not read is not stopped: `agy` keeps it, and it runs
 * next (`acp-steer-read.service.ts`). A peer's or an inbox delivery's is not the person's, and is given again.
 */

type TurnStop = NonNullable<AcpSessionState["promptStop"]>;

/** Whether `entry` was steered into the stopped turn before its Stop, and is the person's. */
function isStoppedSteer(turn: TurnStop, entry: QueuedUserAction): boolean {
  const order = entry.steerOrder;
  return (
    turn.steersUntil !== undefined &&
    order !== undefined &&
    order > turn.steersFrom &&
    order <= turn.steersUntil &&
    isStoppable(entry)
  );
}

function markStopped(state: AcpSessionState, entry: QueuedUserAction): void {
  state.stoppedMessages ??= new Set();
  state.stoppedMessages.add(entry.uuid);
}

/** Desktop's Stop while a Desktop turn runs: the steers `agy` refused back into the queue are stopped with it. */
function stopRefusedSteers(state: AcpSessionState): void {
  const turn = state.promptStop;
  const { dispatching } = state;
  if (turn === undefined || dispatching?.phase !== "given" || dispatching.entry.uuid !== turn.uuid) {
    return;
  }
  // Every Stop covers what was steered up to it. None is steered after the first: the interrupt ends steering
  // (`interruptAcpTurn`), and a stopped turn is not given again.
  turn.steersUntil = state.steer.steerCount;
  for (const action of state.queuedActions) {
    if (action.kind === "user" && isStoppedSteer(turn, action)) {
      markStopped(state, action);
    }
  }
}

/** A steer `agy` refused, back in the queue: stopped at once when the turn it was steered into was stopped after. */
function stopRefusedSteer(state: AcpSessionState, entry: QueuedUserAction): void {
  const turn = state.promptStop;
  if (turn !== undefined && isStoppedSteer(turn, entry)) {
    markStopped(state, entry);
  }
}

export { stopRefusedSteer, stopRefusedSteers };
