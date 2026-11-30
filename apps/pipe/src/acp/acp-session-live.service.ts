import type {
  AcpConnection,
  AgyCommand,
  JsonRecord,
  JsonValue,
  ParsedMcpServers,
  SessionRecordStore,
} from "./acp.types.ts";
import {
  commandsOfUpdate,
  permissionOutcomeOf,
  pickPermissionOption,
  usageOfSessionUpdate,
} from "./acp-control.policy.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { handleElicitationRequest } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { observeToolUpdate, observeTurnText } from "./acp-hook-tools.service.ts";
import { runSessionStart } from "./acp-hooks.service.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { sessionCardServerNamesOf, withLaunchMcpConfigs } from "./acp-mcp.policy.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { type LiveSession, openLiveAcpSession } from "./acp-open.service.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import { loadClaudeMemory, noteContextSize } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-immediate.service.ts";
import {
  type AcpSessionState,
  resolveAcpServers,
  stableSystemPromptAppendOf,
} from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { mergeSlashCommands } from "./acp-skills.policy.ts";
import { observeTurnUpdate } from "./acp-turn-steer.service.ts";

/*
 * The live `agy acp` connection of one Desktop session: opens or reopens it on demand (a failed open is reported for
 * that turn and retried on the next), drains its notifications into the turn drawer, wakeup coordinator and steering
 * state, asks Desktop about its permission requests, and offers Desktop agy's commands plus the skills on disk.
 */

/** agy's own commands first, then the skills and commands discovered on disk. */
function slashCommandsOf(state: AcpSessionState): readonly AgyCommand[] {
  return mergeSlashCommands(state.commands, state.discovered?.commands ?? []);
}

async function loadDiscoveredSkills(state: AcpSessionState): Promise<void> {
  if (state.discovered !== undefined || state.deps.discoverSkills === undefined) {
    return;
  }
  state.discovered = await state.deps.discoverSkills().catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not discover skills: ${describeError(error)}`);
    return { commands: [], skillNames: [] };
  });
}

function handlePermissionRequest(
  state: AcpSessionState,
  connection: AcpConnection,
  request: { readonly id: JsonValue; readonly params: JsonRecord },
): void {
  const { live } = state;
  if (live === undefined || live.connection !== connection) {
    connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const options = arrayField(request.params, "options");
  const call = recordField(request.params, "toolCall");
  const unprompted = unpromptedAnswerOf(state.permissionMode);
  if (unprompted !== undefined || call === undefined) {
    let picked: string | undefined;
    if (unprompted !== undefined) {
      picked = pickPermissionOption(options, unprompted);
    }
    live.connection.respond(request.id, permissionOutcomeOf(picked));
    return;
  }
  const toolUseId = stringField(call, "toolCallId");
  if (toolUseId === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const card = live.drawer.cardForPermission(call);
  const questionId = state.deps.uuid();
  state.pendingPermissions.set(questionId, { kind: "permission", agyRequestId: request.id, options });
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, "requires_action"),
  );
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

function handleSessionUpdate(state: AcpSessionState, wakeup: WakeupCoordinator, update: JsonRecord): void {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "available_commands_update") {
    // Only an announced list is a roster; one that is not a list leaves the roster (and its gate) as it was.
    if (Array.isArray(update.availableCommands)) {
      state.commands = commandsOfUpdate(update);
      state.isRosterSettled = true;
    }
    return;
  }
  if (kind === "usage_update") {
    const parsed = usageOfSessionUpdate(update);
    if (parsed.usage !== undefined) {
      // The context size after agy's latest model call; a turn's spend comes from its prompt result.
      noteContextSize(state, parsed.usage);
    }
    if (parsed.contextWindow !== undefined) {
      state.contextWindowOverride = parsed.contextWindow;
    }
    return;
  }
  if (state.live === undefined) {
    return;
  }
  observeToolUpdate(state, update);
  if (state.isTurnRunning) {
    wakeup.onTurnAcpUpdate(update);
    state.live.drawer.onUpdate(update);
    observeTurnUpdate(state, update);
    observeTurnText(state, update);
    return;
  }
  wakeup.onUnsolicitedAcpUpdate(update);
}

function handleIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  incoming: { readonly connection: AcpConnection; readonly message: JsonRecord },
): void {
  const { connection, message } = incoming;
  const method = stringField(message, "method");
  const params = recordField(message, "params");
  if (method === "session/update" && params !== undefined) {
    const update = recordField(params, "update");
    if (update !== undefined) {
      handleSessionUpdate(state, wakeup, update);
    }
    return;
  }
  if (method === "session/request_permission" && message.id !== undefined && params !== undefined) {
    handlePermissionRequest(state, connection, { id: message.id, params });
    return;
  }
  if (method === "elicitation/create" && message.id !== undefined && params !== undefined) {
    handleElicitationRequest(state, connection, { id: message.id, params });
  }
}

function drainIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  connection: AcpConnection,
): void {
  const iterator = connection.incoming()[Symbol.asyncIterator]();
  const step = (): void => {
    void iterator.next().then(
      (next) => {
        if (next.done) {
          detachDeadAcpSession(state, connection);
          return;
        }
        handleIncomingAcp(state, wakeup, { connection, message: next.value });
        step();
      },
      (error: unknown) => {
        state.deps.log(`seatd-pipe: incoming ACP stream failed: ${describeError(error)}`);
        detachDeadAcpSession(state, connection);
      },
    );
  };
  step();
}

async function adoptOpenedSession(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  options: {
    readonly live: LiveSession;
    readonly effectiveMcp: ParsedMcpServers;
    readonly append: string | undefined;
  },
): Promise<void> {
  const { live } = options;
  if (live.hasNativeSystemPromptAppend) {
    state.pendingBridgeGuidance = undefined;
  } else if (live.isFreshAgySession) {
    // A brand-new agy session (first open, or a crash whose resume fell back to session/new) has never seen the
    // bridge's guidance, so the next prompt carries it again, as this open's MCP servers give it.
    state.pendingBridgeGuidance = options.append;
  }
  state.resumeSessionId = live.sessionId;
  state.hasEmittedSystemInit = true;
  live.drawer.setMcpServerNames(sessionCardServerNamesOf(options.effectiveMcp, state.ownMcpServers));
  wakeup.attachLive(live);
  await wakeup.afterUserTurn();
}

/** Returns the live session, opening `agy` when there is none. A failed open is retried on the next call. */
async function ensureLiveSession(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  parsedMcp: ParsedMcpServers,
): Promise<LiveSession | undefined> {
  if (state.live !== undefined) {
    return state.live;
  }
  await loadDiscoveredSkills(state);
  await loadClaudeMemory(state);
  await runSessionStart(state);
  await state.mcpRefreshChain;
  let desktopMcp = parsedMcp;
  if (desktopMcp.allNames.length === 0 && state.lastParsedMcp.allNames.length > 0) {
    desktopMcp = state.lastParsedMcp;
  }
  const effectiveMcp = withLaunchMcpConfigs(desktopMcp, state.deps.launch.mcpConfigs, state.ownMcpServers);
  const acpServers = await resolveAcpServers(state, effectiveMcp);
  const append = stableSystemPromptAppendOf(state, effectiveMcp);
  // Desktop's servers are the session's whether or not agy opens, so Connectors shows each, failed, if it does not.
  state.appliedMcp = appliedListOf(effectiveMcp, state.deps.mcpShare);
  state.lastParsedMcp = effectiveMcp;
  const opened = await openLiveAcpSession(state.deps, {
    sessionId: state.earlySessionId,
    hookEnv: state.hookEnv,
    acpServers,
    appliedMcp: state.appliedMcp,
    ownMcpServers: state.ownMcpServers,
    toolsListedAt: (serverName: string) => state.relayedListings.get(serverName)?.at,
    currentModel: state.currentModel,
    permissionMode: state.permissionMode,
    resumeSessionId: state.resumeSessionId,
    shouldSkipSystemInit: state.hasEmittedSystemInit,
    systemPromptAppend: append,
    skillIndex: state.discovered?.index,
    sessionRecord: state.sessionRecord,
    commands: () => slashCommandsOf(state),
    skills: () => state.discovered?.skillNames ?? [],
    onConnection: (connection: AcpConnection): void => {
      // Owned from the moment it is spawned, so an exit before it is live still ends its child.
      state.openingConnections.add(connection);
      drainIncomingAcp(state, wakeup, connection);
    },
  });
  if (opened.live !== undefined) {
    state.openingConnections.delete(opened.live.connection);
  }
  state.currentModel = opened.currentModel;
  state.pendingHandoff = opened.pendingHandoff;
  state.unusableReason = opened.unusableReason;
  state.live = opened.live;
  if (opened.live !== undefined) {
    await adoptOpenedSession(state, wakeup, { live: opened.live, effectiveMcp, append });
  }
  return state.live;
}

/** A stopped session drains the record writes it already accepted, then withdraws the record for good. */
function sessionRecordLifetime(store: SessionRecordStore): SessionRecordStore {
  let pending = Promise.resolve();
  let isRemoved = false;
  return {
    ...store,
    write: (input: Parameters<SessionRecordStore["write"]>[0]): Promise<void> => {
      if (isRemoved) {
        return Promise.resolve();
      }
      const write = (): Promise<void> => store.write(input);
      pending = pending.then(write, write);
      return pending;
    },
    remove: (): Promise<void> => {
      isRemoved = true;
      const remove = (): Promise<void> => store.remove();
      return pending.then(remove, remove);
    },
    removeSync: (): void => {
      isRemoved = true;
      store.removeSync?.();
    },
  };
}

export { ensureLiveSession, sessionRecordLifetime, slashCommandsOf };
