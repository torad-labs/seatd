import type { AcpConnection, AcpMcpServer, AgyCommand, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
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
import type { EffortRefusal } from "./acp-open.types.ts";
import { adoptOrRollback, type OpenedSnapshot } from "./acp-session-adopt.service.ts";
import { resetAcpMcp, resolveAcpServers } from "./acp-session-bridge.service.ts";
import { loadClaudeMemory } from "./acp-session-context.service.ts";
import { waitForFinalization } from "./acp-session-detach.service.ts";
import { drainIncomingAcp } from "./acp-session-incoming.service.ts";
import { type AcpSessionState, mcpViewOf } from "./acp-session-mcp.service.ts";
import { takeOpeningCommands } from "./acp-session-notices.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { mergeSlashCommands } from "./acp-skills.policy.ts";

/*
 * The live `agy acp` connection of one Desktop session: opens or reopens it single-flight on demand (a failed open
 * is reported for that turn and retried on the next), hands adoption and post-open resync to
 * `acp-session-adopt.service.ts`, and offers Desktop agy's commands plus the skills on disk. A model or effort change
 * waits for an open in flight rather than changing what it opens (`acp-session-configuration.service.ts`).
 */

/** agy's own commands first, then the skills and commands discovered on disk. */
function slashCommandsOf(state: AcpSessionState): readonly AgyCommand[] {
  return mergeSlashCommands(state.commands, state.discovered?.commands ?? []);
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

async function spawnLiveAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: OpenedSnapshot & {
    readonly opening: JsonRecord[];
    /** Every server the session hands the agent. */
    readonly servers: readonly AcpMcpServer[];
    /** Those of them that go over ACP. */
    readonly acpServers: readonly AcpMcpServer[];
  },
): Promise<OpenedAcpResult> {
  let openedConnection: AcpConnection | undefined;
  try {
    return await openLiveAcpSession(state.deps, {
      sessionId: state.earlySessionId,
      hookEnv: state.hookEnv,
      acpServers: options.acpServers,
      mcpFolderServers: mcpFolderNamesOf(state, options.servers),
      serverNames: options.servers.map((server) => server.name),
      mcp: mcpViewOf(state),
      currentModel: options.openedModel,
      currentEffort: options.openedEffort,
      // Recorded the moment `agy` answers, so a close during the rest of the open does not lose its words.
      onEffortRefused: (refusal: EffortRefusal): void => {
        state.effortRefusal = refusal;
        if (state.currentEffort === refusal.effort) {
          state.currentEffort = undefined;
        }
      },
      permissionMode: options.openedPermissionMode,
      resumeSessionId: state.resumeSessionId,
      shouldSkipSystemInit: state.hasEmittedSystemInit,
      brief: () => sessionBriefTextOf(state, options.effectiveMcp),
      sessionRecord: state.sessionRecord,
      commands: (sessionId: string) => {
        takeOpeningCommands(state, wakeup, options.opening, sessionId);
        return slashCommandsOf(state);
      },
      skills: () => state.discovered?.skillNames ?? [],
      onTurnOutput: (connection: AcpConnection, output: TurnOutput): void =>
        state.interaction.turnOutput(connection, output),
      onConnection: (connection: AcpConnection): void => {
        // Owned from the moment it is spawned, so an exit before it is live still ends its child.
        openedConnection = connection;
        state.openingConnections.add(connection);
        drainIncomingAcp(state, wakeup, connection, options.opening);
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

/**
 * An open that adopted no `agy` leaves the session as it found it, so the level it was holding is asked for again at
 * the next open: a refusal recorded during an open that then failed is no reason to stop asking, which is the rule
 * `rollbackFailedAdoption` keeps for an open that failed after adopting. A closed session keeps the refusal, which
 * is the answer its own change is given.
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

/** Put the level back whether a failed open returns no agent or throws. */
async function openOrTakeEffortBack(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: Parameters<typeof spawnLiveAcp>[2],
): Promise<OpenedAcpResult> {
  try {
    const opened = await spawnLiveAcp(state, wakeup, options);
    // A failed open omits the refusal from its result. Restore from the callback before clearing it.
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
  const servers = await resolveAcpServers(state, effectiveMcp);
  const acpServers = registerMcpServers(state, servers);
  state.handedServers = servers;
  // Desktop's servers are the session's whether or not agy opens, so Connectors shows each, failed, if it does not.
  state.appliedMcp = appliedListOf(effectiveMcp, state.deps.mcpShare);
  state.lastParsedMcp = effectiveMcp;
  const snapshot: OpenedSnapshot = {
    effectiveMcp,
    openedModel: state.currentModel,
    openedEffort: state.currentEffort,
    openedPermissionMode: state.permissionMode,
  };
  const opening: JsonRecord[] = [];
  const opened = await openOrTakeEffortBack(state, wakeup, { ...snapshot, servers, acpServers, opening });
  if (state.isClosed) {
    opened.live?.connection.close();
    return undefined;
  }
  if (state.currentModel === snapshot.openedModel) {
    state.currentModel = opened.currentModel;
  }
  // `agy` kept its own effort: the session stopped holding the level, and telling Desktop about it, the moment
  // `agy` refused it (`onEffortRefused`). An `agy` that took it leaves no refusal to report.
  if (opened.effortRefusal === undefined) {
    state.effortRefusal = undefined;
  }
  if (opened.pendingHandoff !== undefined) {
    state.pendingHandoff = opened.pendingHandoff;
  }
  state.unusableReason = opened.unusableReason;
  state.live = opened.live;
  if (opened.live !== undefined) {
    // Bound before adoption, so what `agy` says while it is adopted is this connection's; a rollback retires it.
    state.interaction.bind(opened.live.connection, opened.live.connection.generation);
    tellSettings(state);
    await adoptOrRollback(state, wakeup, {
      opened: { ...opened, live: opened.live },
      snapshot,
      opening,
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
        resetAcpMcp(state);
      } catch (error: unknown) {
        // A cleanup that throws must not replace an in-flight adoption error.
        state.deps.log(`seatd-pipe: reset MCP after a failed open failed: ${describeError(error)}`);
      }
    }
  }
}

export { ensureLiveSession, slashCommandsOf };
