import type { AcpSessionMapping, ParsedMcpServers } from "./acp.types.ts";
import { showCarriedRows } from "./acp-carried-launches.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionCardServerNamesOf } from "./acp-mcp.policy.ts";
import { enqueueMcpMutation } from "./acp-mcp-refresh.service.ts";
import { refreshMcpServers } from "./acp-mcp-register.service.ts";
import type { LiveSession, OpenedAcpResult } from "./acp-open.service.ts";
import { showOwnedSchedules } from "./acp-owned-schedule-mcp.service.ts";
import { pendingHistoryOf } from "./acp-pinned-servers.policy.ts";
import { abandonOpenedAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState, SessionMapStage } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";

/*
 * Post-open adoption of a newly spawned `agy` connection: gives it any change of MCP servers made while it opened,
 * attaches wakeup/carried state, and rolls back cleanly if any step throws so a failed open never leaves an agent
 * adopted.
 */

interface OpenedSnapshot {
  readonly effectiveMcp: ParsedMcpServers;
  readonly openedModel: string;
  readonly openedEffort: string | undefined;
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
      await refreshMcpServers(state, live, state.lastParsedMcp);
      live.drawer.setMcpServerNames(sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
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
    ...pendingHistoryOf(staged.pendingHistoryAfter),
    ...pinnedServersRecord(opening, staged),
  };
}

/**
 * Publishes the delivery cursor once adoption succeeded: the newest staged cursor (a self-turn that ended while the
 * adoption waited, its rows written), else the open's entry; the pinned flags and `agy`'s id come from the open.
 * Only when this exact generation still holds `live`. From then on its cursors go to the durable map, one whose
 * rows are written only later included (`acp-session-cursor.service.ts`).
 */
async function publishSessionMapEntry(
  state: AcpSessionState,
  stage: SessionMapStage,
  opening: OpenedAcpResult["sessionMapEntry"],
): Promise<void> {
  const { live } = stage;
  if (state.live !== live || state.isClosed) {
    return;
  }
  stage.isPublished = true;
  const entry = publishedCursorEntry(opening, stage.latest);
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
  state.resumeSessionId = live.sessionId;
  state.hasEmittedSystemInit = true;
  live.drawer.setMcpServerNames(sessionCardServerNamesOf(options.effectiveMcp, state.ownMcpServers));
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

/**
 * An open that adopted no `agy` leaves the session as it found it, so the level it was holding is asked for again at
 * the next open: a refusal recorded during an open that then failed is no reason to stop asking. A closed session
 * keeps the refusal, which is the answer its own change is given.
 */
function takeEffortBack(state: AcpSessionState, snapshot: Pick<OpenedSnapshot, "openedEffort">): void {
  if (state.isClosed || state.currentEffort !== undefined) {
    return;
  }
  if (state.effortRefusal?.effort === snapshot.openedEffort) {
    state.currentEffort = snapshot.openedEffort;
    state.effortRefusal = undefined;
  }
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
  takeEffortBack(state, snapshot);
}

/** Adopts an opened `agy` into session state, rolling it back cleanly if any adoption step throws. */
async function adoptOrRollback(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: {
    readonly opened: OpenedAcpResult & { readonly live: LiveSession };
    readonly snapshot: OpenedSnapshot;
  },
): Promise<void> {
  const { live } = options.opened;
  const stage: SessionMapStage = { live, latest: undefined, isPublished: false };
  state.sessionMapStage = stage;
  try {
    await adoptOpenedSession(state, wakeup, { live, ...options.snapshot });
  } catch (error: unknown) {
    rollbackFailedAdoption(state, options.opened, options.snapshot);
    // Discarded with whatever it held, the teardown's own closing turn's cursor included: staged, or still waiting
    // for its rows to be written, it is never published.
    state.sessionMapStage = undefined;
    throw error;
  }
  // Adoption succeeded: release the stage synchronously, then publish the newest staged cursor (or the open's).
  state.sessionMapStage = undefined;
  await publishSessionMapEntry(state, stage, options.opened.sessionMapEntry);
}

export type { OpenedSnapshot };
export { adoptOrRollback, takeEffortBack };
