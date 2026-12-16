import type { AcpConnection, AcpMcpServer, AgyCommand, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import {
  ensureModelIds,
  mcpFolderNamesOf,
  registerMcpServers,
  sessionBriefTextOf,
} from "./acp-delivery.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { runSessionStart } from "./acp-hooks.service.ts";
import { sessionCardServerNamesOf, withLaunchMcpConfigs } from "./acp-mcp.policy.ts";
import { refreshMcpOnResume } from "./acp-mcp-resume.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { type LiveSession, type OpenedAcpResult, openLiveAcpSession } from "./acp-open.service.ts";
import { showOwnedSchedules } from "./acp-owned-schedule-mcp.service.ts";
import { agyModeOf } from "./acp-permission-mode.policy.ts";
import { resetAcpMcp, resolveAcpServers } from "./acp-session-bridge.service.ts";
import { loadClaudeMemory } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { drainIncomingAcp, handleIncomingAcp } from "./acp-session-incoming.service.ts";
import { type AcpSessionState, mcpViewOf } from "./acp-session-mcp.service.ts";
import { takeOpeningCommands } from "./acp-session-notices.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { mergeSlashCommands } from "./acp-skills.policy.ts";

/*
 * The live `agy acp` connection of one Desktop session: opens or reopens it single-flight on demand (a failed open
 * is reported for that turn and retried on the next), re-syncs config mutated concurrently during open, and offers
 * Desktop agy's commands plus the skills on disk.
 */

interface OpenedSnapshot {
  readonly effectiveMcp: ParsedMcpServers;
  readonly openedModel: string;
  readonly openedEffort: string | undefined;
  readonly openedPermissionMode: string;
}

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

async function resyncModeAndModel(
  state: AcpSessionState,
  live: LiveSession,
  opened: OpenedSnapshot,
): Promise<boolean> {
  if (state.permissionMode !== opened.openedPermissionMode) {
    const agyMode = agyModeOf(state.permissionMode);
    if (agyMode !== undefined) {
      const answer = await live.connection.request("session/set_mode", {
        sessionId: live.acpSessionId,
        modeId: agyMode,
      });
      if (answer.kind !== "result") {
        detachDeadAcpSession(state, live.connection);
        state.unusableReason = `agy did not take permission mode ${agyMode}`;
        return false;
      }
    }
  }
  if (state.currentModel !== opened.openedModel && state.currentModel.startsWith(state.deps.prefix)) {
    const upstream = upstreamModelOf(state.currentModel, live.roster, state.deps.prefix);
    const answer = await live.connection.request("session/set_config_option", {
      sessionId: live.acpSessionId,
      configId: "model",
      value: upstream,
    });
    if (answer.kind === "ended") {
      detachDeadAcpSession(state, live.connection);
      return false;
    }
    if (answer.kind === "result") {
      live.drawer.setModel(state.currentModel);
    }
  }
  return true;
}

async function resyncEffortAndMcp(
  state: AcpSessionState,
  live: LiveSession,
  opened: OpenedSnapshot,
): Promise<boolean> {
  if (state.currentEffort !== opened.openedEffort && state.currentEffort !== undefined) {
    const answer = await live.connection.request("session/set_config_option", {
      sessionId: live.acpSessionId,
      configId: "thought_level",
      value: state.currentEffort,
    });
    if (answer.kind === "ended") {
      detachDeadAcpSession(state, live.connection);
      return false;
    }
  }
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
    const next = state.mcpRefreshChain.then(step, step);
    state.mcpRefreshChain = next;
    await next;
  }
  return !state.isClosed && state.live === live;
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
  if (!(await resyncModeAndModel(state, live, options))) {
    return;
  }
  if (!(await resyncEffortAndMcp(state, live, options))) {
    return;
  }
  showOwnedSchedules(state, live.drawer);
  wakeup.attachLive(live);
  await wakeup.afterUserTurn();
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
      hasNoEffort: options.openedEffort === undefined,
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
  const opened = await spawnLiveAcp(state, wakeup, { ...snapshot, servers, acpServers, opening });
  if (state.isClosed) {
    opened.live?.connection.close();
    return undefined;
  }
  if (state.currentModel === snapshot.openedModel) {
    state.currentModel = opened.currentModel;
  }
  // `agy` kept its own effort: the session stops holding, and telling Desktop, the level it did not take.
  state.effortRefusal = undefined;
  if (opened.effortRefusal !== undefined && state.currentEffort === snapshot.openedEffort) {
    state.currentEffort = undefined;
    state.effortRefusal = opened.effortRefusal;
  }
  state.pendingHandoff = opened.pendingHandoff;
  state.unusableReason = opened.unusableReason;
  state.live = opened.live;
  if (opened.live !== undefined) {
    for (const message of opening.splice(0)) {
      handleIncomingAcp(state, wakeup, { connection: opened.live.connection, message });
    }
    await adoptOpenedSession(state, wakeup, { live: opened.live, ...snapshot });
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
  } finally {
    state.liveOpening = undefined;
    if (state.live === undefined) {
      resetAcpMcp(state);
    }
  }
}

export { ensureLiveSession, slashCommandsOf };
