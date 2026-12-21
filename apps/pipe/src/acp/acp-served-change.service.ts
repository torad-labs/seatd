import { isSettingsChange } from "./acp-request-decisions.policy.ts";
import { reorderQueue, takeFromQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState, QueuedAction, QueuedControlAction } from "./acp-session-mcp.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/*
 * A change of model or effort (`isSettingsChange`) keeps its place in the queue while it is served, until
 * `agy` was sent it or it was answered another way, so that place holds the messages sent after it: a change waits
 * behind the one before it (`configureSession`), and taking it out of the queue as it is served would let a message
 * sent after it reach `agy` first. Sending it and freeing the messages behind it are one step.
 */

/** What the log says when a change starts being served from its place in the queue, followed by its request id. */
const SERVED_LOG = "seatd-pipe: serving from its place in the queue the change ";

/** A change of model or effort, served from its place in the queue; not the same one sent again under its id. */
function isHeldWhileServed(action: QueuedControlAction): boolean {
  return action.isRepeat !== true && isSettingsChange(action.request);
}

/**
 * Serves `action` by `serve`: a change of model or effort kept in its place in the queue, holding the messages after
 * it until `agy` is sent it (`releaseServedChange`) or `serve` ends; any other request taken out of the queue first.
 */
function serveQueuedControl(
  state: AcpSessionState,
  action: QueuedControlAction,
  serve: () => Promise<void>,
): Promise<void> {
  if (!isHeldWhileServed(action)) {
    takeFromQueue(state, action);
    return serve();
  }
  // Marked before `serve` runs, so a change sent to `agy` at once is still found and released.
  action.serving = Promise.withResolvers<void>();
  state.deps.log(`${SERVED_LOG}${action.requestId}`);
  return serve().finally((): void => {
    release(state, action);
  });
}

function release(state: AcpSessionState, action: QueuedAction | undefined): void {
  if (action === undefined || !takeFromQueue(state, action)) {
    return;
  }
  if (action.kind === "control") {
    action.serving?.resolve();
  }
  // Not a step's end: a steer `agy` refused in this turn still waits for one (`steerAtStepEnd`).
  steerQueuedUser(state, { isFreshOnly: true });
  state.kickActions();
}

/**
 * Takes the change under `requestId` that is being served out of the queue, once `agy` was sent it or it was answered
 * another way, and lets the messages it held go: into the running turn, or to the action runner.
 */
function releaseServedChange(state: AcpSessionState, requestId: string): void {
  const served = state.queuedActions.find(
    (action) => action.kind === "control" && action.serving !== undefined && action.requestId === requestId,
  );
  release(state, served);
}

/**
 * Settles when the first change served from its place in the queue leaves it, if one is there: input closing waits
 * for it, since what waits behind it runs after.
 */
function servedChangeOf(state: AcpSessionState): Promise<void> | undefined {
  for (const action of state.queuedActions) {
    if (action.kind === "control" && action.serving !== undefined) {
      return action.serving.promise;
    }
  }
  return undefined;
}

/**
 * Moves the changes on their way to `agy` that wait in the queue from `at` up to `sentAt` to `at`, in their order, and
 * returns the place right behind them: a message sent now that goes to `at` still reaches `agy` only after the changes
 * it was written after, and what was queued before those changes waits for them too, as they go to `agy` at once.
 */
function carryServedChanges(state: AcpSessionState, at: number, sentAt: number): number {
  const carried = state.queuedActions
    .slice(at, sentAt)
    .filter((action) => action.kind === "control" && action.serving !== undefined);
  if (carried.length === 0) {
    return at;
  }
  const moving = new Set(carried);
  const rest = state.queuedActions.filter((action) => !moving.has(action));
  reorderQueue(state, [...rest.slice(0, at), ...carried, ...rest.slice(at)]);
  return at + carried.length;
}

export {
  carryServedChanges,
  isHeldWhileServed,
  releaseServedChange,
  SERVED_LOG,
  servedChangeOf,
  serveQueuedControl,
};
