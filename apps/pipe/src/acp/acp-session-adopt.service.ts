import type { AcpSessionMapping, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { showCarriedRows } from "./acp-carried-launches.service.ts";
import { unusableReasonOf } from "./acp-control.policy.ts";
import { sessionBriefTextOf } from "./acp-delivery.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionCardServerNamesOf } from "./acp-mcp.policy.ts";
import { enqueueMcpMutation } from "./acp-mcp-refresh.service.ts";
import { refreshMcpOnResume } from "./acp-mcp-resume.service.ts";
import type { LiveSession, OpenedAcpResult } from "./acp-open.service.ts";
import { showOwnedSchedules } from "./acp-owned-schedule-mcp.service.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import {
  abandonOpenedAcpSession,
  closeRefusingAcpSession,
  detachDeadAcpSession,
} from "./acp-session-detach.service.ts";
import { handleIncomingAcp } from "./acp-session-incoming.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";

/*
 * Post-open adoption of a newly spawned `agy` connection: replays queued opening frames, re-syncs any permission
 * mode or MCP server changes made while `agy` opened, attaches wakeup/carried state, and rolls back cleanly if any
 * step throws so a failed open never leaves an agent adopted.
 */

interface OpenedSnapshot {
  readonly effectiveMcp: ParsedMcpServers;
  readonly openedModel: string;
  readonly openedEffort: string | undefined;
  readonly openedPermissionMode: string;
}

/** Puts the opened `agy` in a permission mode Desktop chose while it opened; false when `agy` did not take it. */
async function resyncMode(
  state: AcpSessionState,
  live: LiveSession,
  opened: OpenedSnapshot,
): Promise<boolean> {
  if (state.permissionMode === opened.openedPermissionMode) {
    return true;
  }
  const agyMode = agyModeOf(state.permissionMode);
  if (agyMode === undefined) {
    return true;
  }
  const answer = await live.connection.request("session/set_mode", {
    sessionId: live.acpSessionId,
    modeId: agyMode,
  });
  if (answer.kind !== "result") {
    let reason = unusableReasonOf(answer, live.connection.lastWords());
    if (answer.kind === "refused") {
      reason = `agy did not take permission mode ${agyMode}: ${answer.message}`;
      closeRefusingAcpSession(state, live.connection);
    } else {
      detachDeadAcpSession(state, live.connection);
    }
    state.unusableReason = reason;
    return false;
  }
  return true;
}

/** Hands the opened `agy` the MCP servers Desktop changed while it opened; false when it is no longer the live one. */
async function resyncMcp(
  state: AcpSessionState,
  live: LiveSession,
  opened: OpenedSnapshot,
): Promise<boolean> {
  if (state.lastParsedMcp !== opened.effectiveMcp) {
    const step = async (): Promise<void> => {
      if (state.isClosed || state.live !== live) {
        return;
      }
      const outcome = await refreshMcpOnResume(state, live, state.lastParsedMcp);
      if (outcome === "ended") {
        detachDeadAcpSession(state, live.connection);
        return;
      }
      if (outcome === "result") {
        live.drawer.setMcpServerNames(sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
      }
    };
    await enqueueMcpMutation(state, step);
  }
  return !state.isClosed && state.live === live;
}

/** The pinned-servers flag for the published entry: the open's first, else the staged cursor's, else absent. */
function pinnedServersRecord(
  opening: OpenedAcpResult["sessionMapEntry"],
  staged: AcpSessionMapping,
): { hasPinnedServers?: boolean } {
  const pinned = opening?.hasPinnedServers ?? staged.hasPinnedServers;
  if (pinned === undefined) {
    return {};
  }
  return { hasPinnedServers: pinned };
}

/** The complete mapping to publish: the staged cursor when adoption wrote one, else the open's entry. */
function publishedCursorEntry(
  opening: OpenedAcpResult["sessionMapEntry"],
  staged: AcpSessionMapping | undefined,
): AcpSessionMapping | undefined {
  if (staged === undefined) {
    return opening;
  }
  return {
    agySessionId: opening?.agySessionId ?? staged.agySessionId,
    lastSyncedUuid: staged.lastSyncedUuid,
    ...pinnedServersRecord(opening, staged),
  };
}

/**
 * Publishes the delivery cursor once adoption succeeded: the newest staged cursor (a completed self-turn or the
 * rollback's own teardown), else the open's entry; the pinned flags and `agy`'s id come from the open. Only when
 * this exact generation still holds `live`.
 */
async function publishSessionMapEntry(
  state: AcpSessionState,
  live: LiveSession,
  opening: OpenedAcpResult["sessionMapEntry"],
  staged: AcpSessionMapping | undefined,
): Promise<void> {
  if (state.live !== live || state.isClosed) {
    return;
  }
  const entry = publishedCursorEntry(opening, staged);
  if (entry === undefined) {
    return;
  }
  try {
    await state.deps.sessionMap?.write(live.sessionId, entry);
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not advance the session map: ${describeError(error)}`);
  }
}

async function adoptOpenedSession(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: OpenedSnapshot & { readonly live: LiveSession },
): Promise<void> {
  const { live } = options;
  if (live.hasNativeSystemPromptAppend) {
    state.pendingBridgeGuidance = undefined;
  } else if (live.isFreshAgySession) {
    // A brand-new session (first open, or a crash whose resume fell back to session/new) of an agent that takes no
    // appended system prompt has never seen the brief, so the next prompt carries it, as this open's servers give it.
    state.pendingBridgeGuidance = sessionBriefTextOf(state, options.effectiveMcp);
  }
  if (live.isFreshAgySession && live.noticeChars !== undefined) {
    // The notice that connected the MCP folder's servers is what opened this conversation.
    state.context.firstPrompt = { agySessionId: live.acpSessionId, chars: live.noticeChars };
  }
  state.resumeSessionId = live.sessionId;
  state.hasEmittedSystemInit = true;
  live.drawer.setMcpServerNames(sessionCardServerNamesOf(options.effectiveMcp, state.ownMcpServers));
  if (!(await resyncMode(state, live, options))) {
    return;
  }
  if (!(await resyncMcp(state, live, options))) {
    return;
  }
  showOwnedSchedules(state, live.drawer);
  await showCarriedRows(state);
  if (state.isClosed || state.live !== live) {
    return;
  }
  wakeup.attachLive(live);
  await wakeup.afterUserTurn();
}

/** Closes an `agy` adopted by an open that then threw and restores the session fields that open mutated. */
function rollbackFailedAdoption(
  state: AcpSessionState,
  opened: OpenedAcpResult & { readonly live: LiveSession },
  snapshot: OpenedSnapshot,
): void {
  abandonOpenedAcpSession(state, opened.live);
  if (state.currentModel === opened.currentModel) {
    state.currentModel = snapshot.openedModel;
  }
  if (opened.effortRefusal !== undefined && state.currentEffort === undefined) {
    state.currentEffort = snapshot.openedEffort;
  }
  state.effortRefusal = undefined;
}

/** Adopts an opened `agy` into session state, rolling it back cleanly if any adoption step throws. */
async function adoptOrRollback(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: {
    readonly opened: OpenedAcpResult & { readonly live: LiveSession };
    readonly snapshot: OpenedSnapshot;
    readonly opening: JsonRecord[];
  },
): Promise<void> {
  const { live } = options.opened;
  state.sessionMapStage = { live, latest: undefined };
  try {
    for (const message of options.opening.splice(0)) {
      handleIncomingAcp(state, wakeup, { connection: live.connection, message });
    }
    await adoptOpenedSession(state, wakeup, { live, ...options.snapshot });
  } catch (error: unknown) {
    rollbackFailedAdoption(state, options.opened, options.snapshot);
    // The stage is discarded only after the teardown, which may itself have staged a cursor.
    state.sessionMapStage = undefined;
    throw error;
  }
  // Adoption succeeded: release the stage synchronously, then enqueue the newest staged cursor (or the open's).
  const stage = state.sessionMapStage;
  state.sessionMapStage = undefined;
  await publishSessionMapEntry(state, live, options.opened.sessionMapEntry, stage?.latest);
}

export type { OpenedSnapshot };
export { adoptOrRollback };
