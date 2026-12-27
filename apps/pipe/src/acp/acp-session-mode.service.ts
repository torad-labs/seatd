import type { JsonRecord } from "./acp.types.ts";
import { hasBlockingCard } from "./acp-card-close.service.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { admitToQueue } from "./acp-scheduler.service.ts";
import { dropPendingPermissions } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";

/** Sets the mode. `agy` is told nothing: seatd decides each of its calls by the mode it is asked in. */
function setPermissionMode(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  const mode = stringField(request, "mode");
  if (mode === undefined || mode.length === 0) {
    throw new Error("set_permission_mode: mode must be a string");
  }
  state.permissionMode = mode;
  tellSettings(state);
  state.desktopGrants.drop();
  if (mode === "dontAsk" && hasBlockingCard(state)) {
    dropPendingPermissions(state, "mode-change");
    if (!hasBlockingCard(state) && state.live !== undefined && !state.isClosed) {
      tellSessionState(state);
      state.wakeup?.onTurnReadyToEnd();
    }
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

/**
 * A mode change Desktop sends again under the id of one not answered yet is the same request: it is answered as that
 * one is, once it is, and neither asks `agy` again nor holds a message the first one's answer frees. True when
 * `requestId` was such a repeat.
 */
function answerRepeat(state: AcpSessionState, requestId: string, request: JsonRecord): boolean {
  const first = state.unansweredModes?.get(requestId);
  if (first === undefined || first.mode !== stringField(request, "mode")) {
    return false;
  }
  const answered = first.answered.then((): void => {
    if (!state.isClosed) {
      state.deps.writeLine(controlOk(requestId));
    }
  });
  trackImmediate(state, answered, { requestId });
  return true;
}

/** Notes `requestId`'s mode change as unanswered until `answered` settles, either way. */
function noteUnanswered(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
  answered: Promise<void>,
): void {
  const unanswered: NonNullable<AcpSessionState["unansweredModes"]> = state.unansweredModes ?? new Map();
  state.unansweredModes = unanswered;
  unanswered.set(requestId, { mode: stringField(request, "mode") ?? "", answered });
  const forget = (): void => {
    if (unanswered.get(requestId)?.answered === answered) {
      unanswered.delete(requestId);
    }
  };
  void answered.then(forget, forget);
}

/** Keep control replies responsive, but never change mode ahead of an earlier, unsent prompt. */
function scheduleMode(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  if (answerRepeat(state, requestId, request)) {
    return;
  }
  const previous = state.pendingMode;
  const apply = (): void => setPermissionMode(state, requestId, request);
  const ordered = (): Promise<void> => (previous ?? Promise.resolve()).then(apply, apply);
  let pending: Promise<void>;
  if (
    (state.dispatching !== undefined && !state.isTurnRunning) ||
    state.queuedActions.some((action) => action.kind === "user" || action.beginMode !== undefined)
  ) {
    const ready = Promise.withResolvers<void>();
    admitToQueue(state, { kind: "control", requestId, request, beginMode: ready.resolve });
    pending = ready.promise.then(ordered);
    state.kickActions();
  } else {
    pending = ordered();
  }
  state.pendingMode = pending;
  noteUnanswered(state, requestId, request, pending);
  // A mode that cannot be set holds subsequent prompts until Desktop sets one that can.
  const done = pending.then(() => {
    if (state.pendingMode === pending) {
      state.pendingMode = undefined;
    }
  });
  trackImmediate(state, done, { requestId });
}

export { scheduleMode };
