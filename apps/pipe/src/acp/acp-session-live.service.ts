import type { AcpMcpServer, AgyCommand, AgyConnection, ParsedMcpServers } from "./acp.types.ts";
import {
  ensureModelIds,
  mcpFolderNamesOf,
  registerMcpServers,
  sessionBriefTextOf,
} from "./acp-delivery.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { runSessionStart } from "./acp-hooks.service.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import { withLaunchMcpConfigs } from "./acp-mcp.policy.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { type LiveSession, type OpenedAcpResult, openLiveAcpSession } from "./acp-open.service.ts";
import { handoffAfterReopen } from "./acp-open-handoff.policy.ts";
import { adoptOrRollback, type OpenedSnapshot, takeEffortBack } from "./acp-session-adopt.service.ts";
import { resetAgyMcp, resolveAgyServers } from "./acp-session-bridge.service.ts";
import { loadClaudeMemory } from "./acp-session-context.service.ts";
import { waitForFinalization } from "./acp-session-detach.service.ts";
import { drainIncoming } from "./acp-session-incoming.service.ts";
import { type AcpSessionState, mcpViewOf } from "./acp-session-mcp.service.ts";
import { startSettingsOf } from "./acp-session-places.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import type { AttachedFile } from "./agy-connection.types.ts";

/*
 * The live `agy` connection of one Desktop session: opens or reopens it single-flight on demand (a failed open is
 * reported for that turn and retried on the next), hands adoption and post-open resync to
 * `acp-session-adopt.service.ts`, and offers Desktop the skills and commands on disk. A model or effort change waits
 * for an open in flight rather than changing what it opens (`acp-session-configuration.service.ts`).
 */

/** The skills and commands discovered on disk. */
function slashCommandsOf(state: AcpSessionState): readonly AgyCommand[] {
  return state.discovered?.commands ?? [];
}

async function loadDiscoveredSkills(state: AcpSessionState): Promise<void> {
  if (state.discovered !== undefined || state.deps.discoverSkills === undefined) {
    return;
  }
  try {
    state.discovered = await state.deps.discoverSkills();
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not discover skills: ${describeError(error)}`);
  }
}

/** The messages waiting in the queue, given and not shown yet, or on their way to `agy`. */
function messagesToGive(state: AcpSessionState): ReadonlySet<string> {
  const uuids = new Set(state.steer.unshown.map(({ uuid }) => uuid));
  for (const action of state.queuedActions) {
    if (action.kind === "user") {
      uuids.add(action.uuid);
    }
  }
  if (state.dispatching !== undefined) {
    uuids.add(state.dispatching.entry.uuid);
  }
  return uuids;
}

async function spawnLiveAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: OpenedSnapshot & { readonly servers: readonly AcpMcpServer[] },
): Promise<OpenedAcpResult> {
  let openedConnection: AgyConnection | undefined;
  try {
    return await openLiveAcpSession(state.deps, {
      sessionId: state.earlySessionId,
      hookEnv: state.hookEnv,
      mcpFolderServers: mcpFolderNamesOf(state, options.servers),
      serverNames: options.servers.map((server) => server.name),
      mcp: mcpViewOf(state),
      currentModel: options.openedModel,
      currentEffort: options.openedEffort,
      permissionMode: state.permissionMode,
      resumeSessionId: state.resumeSessionId,
      shouldSkipSystemInit: state.hasEmittedSystemInit,
      startSettings: () => startSettingsOf(state),
      cwd: () => state.cwd,
      brief: () => sessionBriefTextOf(state, options.effectiveMcp),
      sessionRecord: state.sessionRecord,
      commands: () => slashCommandsOf(state),
      skills: () => state.discovered?.skillNames ?? [],
      toGive: () => messagesToGive(state),
      onTurnOutput: (connection: AgyConnection, output: TurnOutput): void =>
        state.interaction.turnOutput(connection, output),
      onConnection: (connection: AgyConnection): void => {
        // Owned from the moment it is spawned, so an exit before it is live still ends its child.
        openedConnection = connection;
        state.openingConnections.add(connection);
        drainIncoming(state, wakeup, connection);
      },
    });
  } catch (error: unknown) {
    openedConnection?.close();
    throw error;
  } finally {
    if (openedConnection !== undefined) {
      state.openingConnections.delete(openedConnection);
    }
  }
}

/** Put the level back whether a failed open returns no agent or throws. */
async function openOrTakeEffortBack(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: Parameters<typeof spawnLiveAcp>[2],
): Promise<OpenedAcpResult> {
  try {
    const opened = await spawnLiveAcp(state, wakeup, options);
    if (opened.live === undefined) {
      takeEffortBack(state, options);
    }
    return opened;
  } catch (error: unknown) {
    takeEffortBack(state, options);
    throw error;
  }
}

async function openAndAdoptLiveSession(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  parsedMcp: ParsedMcpServers,
): Promise<LiveSession | undefined> {
  const mcpBeforeAwait = state.lastParsedMcp;
  await loadDiscoveredSkills(state);
  await loadClaudeMemory(state);
  await runSessionStart(state);
  await state.mcpRefreshChain;
  await state.pendingTranscriptFlush;
  if (state.isClosed) {
    return undefined;
  }
  let desktopMcp = parsedMcp;
  if (state.lastParsedMcp !== mcpBeforeAwait) {
    desktopMcp = state.lastParsedMcp;
  } else if (desktopMcp.allNames.length === 0 && state.lastParsedMcp.allNames.length > 0) {
    desktopMcp = state.lastParsedMcp;
  }
  const effectiveMcp = withLaunchMcpConfigs(desktopMcp, state.deps.launch.mcpConfigs, state.ownMcpServers);
  await ensureModelIds(state);
  const servers = await resolveAgyServers(state, effectiveMcp);
  registerMcpServers(state, servers);
  state.handedServers = servers;
  // Desktop's servers are the session's whether or not agy opens, so Connectors shows each, failed, if it does not.
  state.appliedMcp = appliedListOf(effectiveMcp, state.mcpShare);
  state.lastParsedMcp = effectiveMcp;
  const snapshot: OpenedSnapshot = {
    effectiveMcp,
    openedModel: state.currentModel,
    openedEffort: state.currentEffort,
  };
  // `agy` is asked for the level anew, and an open that it takes the level in leaves no refusal to report.
  state.effortRefusal = undefined;
  const opened = await openOrTakeEffortBack(state, wakeup, { ...snapshot, servers });
  if (state.isClosed) {
    opened.live?.connection.close();
    return undefined;
  }
  if (state.currentModel === snapshot.openedModel) {
    state.currentModel = opened.currentModel;
  }
  state.unusableReason = opened.unusableReason;
  state.live = opened.live;
  if (opened.live !== undefined) {
    // Bound before adoption, so what `agy` says while it is adopted is this connection's; a rollback retires it.
    state.interaction.bind(opened.live.connection, opened.live.connection.generation);
    tellSettings(state);
    await adoptOrRollback(state, wakeup, { opened: { ...opened, live: opened.live }, snapshot });
    const receiving = opened.live.connection;
    state.pendingHandoff = handoffAfterReopen(state.pendingHandoff, {
      save: (file: AttachedFile): string => receiving.saveAttached(file),
      pendingHandoff: opened.pendingHandoff,
      isResumed: !opened.live.isFreshAgySession,
    });
  }
  return state.live;
}

/** Returns the live session, opening `agy` when there is none. Single-flight across concurrent callers. */
async function ensureLiveSession(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  parsedMcp: ParsedMcpServers,
): Promise<LiveSession | undefined> {
  if (state.isClosed) {
    return undefined;
  }
  // A connection retained for its final transcript poll cannot serve another request.
  if (state.pendingDeadConnection !== undefined) {
    await waitForFinalization(state);
    return await ensureLiveSession(state, wakeup, parsedMcp);
  }
  if (state.live !== undefined) {
    return state.live;
  }
  if (state.liveOpening !== undefined) {
    return await state.liveOpening;
  }
  const opening = openAndAdoptLiveSession(state, wakeup, parsedMcp);
  state.liveOpening = opening;
  try {
    return await opening;
  } catch (error: unknown) {
    // An open that threw failed as one that returned none did: no agent was adopted, the session is past its
    // launch flags, and it says why.
    state.unusableReason = describeError(error);
    throw error;
  } finally {
    state.liveOpening = undefined;
    if (state.live === undefined) {
      try {
        resetAgyMcp(state);
      } catch (error: unknown) {
        // A cleanup that throws must not replace an in-flight adoption error.
        state.deps.log(`seatd-pipe: reset MCP after a failed open failed: ${describeError(error)}`);
      }
    }
  }
}

export { ensureLiveSession, loadDiscoveredSkills, slashCommandsOf };
