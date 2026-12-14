import type { JsonRecord } from "./acp.types.ts";
import { controlOk } from "./acp-control-frames.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import { detachDeadAcpSession, dropPendingPermissions } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";

async function reviveAfterEndedMode(state: AcpSessionState, requestId: string, mode: string): Promise<void> {
  state.permissionMode = mode;
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    throw new Error(state.unusableReason ?? "agy is unavailable");
  }
  state.deps.writeLine(controlOk(requestId));
}

/** Sets the mode, and the `agy` mode that goes with it (`agyModeOf`); a mode `agy` refuses is not set. */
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
      await reviveAfterEndedMode(state, requestId, mode);
      return;
    }
    if (answer.kind !== "result") {
      throw new Error(`set_permission_mode: agy did not take mode ${agyMode}`);
    }
  }
  state.permissionMode = mode;
  state.approvedSessionPlaces.clear();
  if (mode === "dontAsk" && state.pendingPermissions.size > 0) {
    dropPendingPermissions(state, true);
    if (state.pendingPermissions.size === 0 && live !== undefined && !state.isClosed) {
      state.deps.writeLine(
        sessionStateChangedFrame({ sessionId: live.sessionId, uuid: state.deps.uuid }, "running"),
      );
      state.wakeup?.onTurnReadyToEnd();
    }
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

/** Keep control replies responsive, but never change mode ahead of an earlier, unsent prompt. */
function scheduleMode(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  const previous = state.pendingMode;
  const apply = (): Promise<void> => handleSetPermissionMode(state, requestId, request);
  const ordered = (): Promise<void> => previous?.then(apply, apply) ?? apply();
  let pending: Promise<void>;
  if (
    (state.isDispatchingUser === true && !state.isTurnRunning) ||
    state.queuedActions.some((action) => action.kind === "user" || action.beginMode !== undefined)
  ) {
    const ready = Promise.withResolvers<void>();
    state.queuedActions.push({ kind: "control", requestId, request, beginMode: ready.resolve });
    pending = ready.promise.then(ordered);
    state.kickActions();
  } else {
    pending = ordered();
  }
  state.pendingMode = pending;
  // A refused restriction holds subsequent prompts until Desktop sets a mode agy accepts.
  const done = pending.then(() => {
    if (state.pendingMode === pending) {
      state.pendingMode = undefined;
    }
  });
  trackImmediate(state, done, { requestId });
}

export { scheduleMode };
