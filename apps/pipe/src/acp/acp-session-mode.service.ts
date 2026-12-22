import type { JsonRecord } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import { admitToQueue } from "./acp-scheduler.service.ts";
import { detachDeadAcpSession, dropPendingPermissions } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";

/**
 * Sets the mode, and the `agy` mode that goes with it (`agyModeOf`); a mode `agy` refuses is not set. An `agy` that
 * ends under the change leaves the session as one that ended before it: the mode is the session's, and the next open,
 * which the next message or change makes in its turn, puts `agy` in it. No `agy` is started here, outside that turn.
 */
async function handleSetPermissionMode(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const mode = stringField(request, "mode");
  if (mode === undefined || mode.length === 0) {
    throw new Error("set_permission_mode: mode must be a string");
  }
  const agyMode = agyModeOf(mode);
  const { live } = state;
  if (live !== undefined && agyMode !== undefined) {
    const answer = await live.connection.request("session/set_mode", {
      sessionId: live.acpSessionId,
      modeId: agyMode,
    });
    if (answer.kind === "ended") {
      detachDeadAcpSession(state, live.connection);
    } else if (answer.kind !== "result") {
      throw new Error(`set_permission_mode: agy did not take mode ${agyMode}`);
    }
  }
  state.permissionMode = mode;
  tellSettings(state);
  state.approvedSessionPlaces.drop();
  if (mode === "dontAsk" && state.pendingPermissions.size > 0) {
    dropPendingPermissions(state, true);
    if (state.pendingPermissions.size === 0 && live !== undefined && !state.isClosed) {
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
  const apply = (): Promise<void> => handleSetPermissionMode(state, requestId, request);
  const ordered = (): Promise<void> => previous?.then(apply, apply) ?? apply();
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
  // A refused restriction holds subsequent prompts until Desktop sets a mode agy accepts.
  const done = pending.then(() => {
    if (state.pendingMode === pending) {
      state.pendingMode = undefined;
    }
  });
  trackImmediate(state, done, { requestId });
}

export { scheduleMode };
