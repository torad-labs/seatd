import type { AcpConnection, JsonRecord, JsonValue } from "./acp.types.ts";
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
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import { noteContextSize } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { permissionInputKey, placeKeyOfCard } from "./acp-start-session-approval.service.ts";
import { observeTurnUpdate } from "./acp-turn-steer.service.ts";

/*
 * Drains incoming JSON-RPC notifications and requests from an `agy acp` connection: routes `session/update`
 * notifications to the roster, context tracker, turn drawer, wakeup coordinator and steering state, answers
 * `session/request_permission` and `elicitation/create`, and refuses any unknown request method with -32601.
 */

const JSON_RPC_METHOD_NOT_FOUND = -32_601;

function handlePermissionRequest(
  state: AcpSessionState,
  connection: AcpConnection,
  request: { readonly id: JsonValue; readonly params: JsonRecord },
): void {
  const { live } = state;
  if (live === undefined || !ownsUpdate(state, connection, request.params)) {
    connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const options = arrayField(request.params, "options");
  const call = recordField(request.params, "toolCall");
  const unprompted = unpromptedAnswerOf(state.permissionMode);
  if (call === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  const card = live.drawer.cardForCall(call, "acp");
  // A shell permission mode cannot approve a place on Desktop's behalf.
  let rules: AcpSessionState["launchRules"];
  if (card.name === START_SESSION) {
    rules = state.launchRules;
  }
  if (rules?.isDenied === true) {
    connection.respond(request.id, permissionOutcomeOf(pickPermissionOption(options, "reject")));
    return;
  }
  const placeKey = placeKeyOfCard(card, rules?.shouldAsk);
  if (unprompted !== undefined && !(unprompted === "allow" && placeKey !== undefined)) {
    live.connection.respond(request.id, permissionOutcomeOf(pickPermissionOption(options, unprompted)));
    return;
  }
  const toolUseId = stringField(call, "toolCallId");
  if (toolUseId === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, card);
  const questionId = state.deps.uuid();
  state.pendingPermissions.set(questionId, {
    kind: "permission",
    agyRequestId: request.id,
    options,
    inputKey: placeKey ?? permissionInputKey(card.input),
    toolUseId,
    placeKey,
  });
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, "requires_action"),
  );
  // In bypass ACP would allow this call, but the place still needs Desktop's decision.
  let origin: "desktop" | "acp" = "acp";
  if (unprompted === "allow" && placeKey !== undefined) {
    origin = "desktop";
  }
  const metadata = canUseToolMcpMetadataOf(card.mcpServerName, state, origin);
  state.deps.writeLine(
    canUseToolRequest(questionId, { toolUseId, card, ...metadata, isRuleAsk: rules?.shouldAsk }),
  );
}

function isDrawnTurnUpdate(update: JsonRecord): boolean {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "tool_call" || kind === "tool_call_update") {
    return true;
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    return (stringField(recordField(update, "content"), "text")?.length ?? 0) > 0;
  }
  return false;
}

function handleSessionUpdate(state: AcpSessionState, wakeup: WakeupCoordinator, update: JsonRecord): void {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "available_commands_update") {
    // Only an announced list is a roster; one that is not a list leaves the roster (and its gate) as it was.
    if (Array.isArray(update.availableCommands)) {
      state.commands = commandsOfUpdate(update);
      state.isRosterSettled = true;
      state.rosterSettled.resolve();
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
    if (isDrawnTurnUpdate(update)) {
      state.hasTurnDrawnOutput = true;
    }
    wakeup.onTurnAcpUpdate(update);
    state.live.drawer.onUpdate(update, "acp");
    observeTurnUpdate(state, update);
    observeTurnText(state, update);
    return;
  }
  wakeup.onUnsolicitedAcpUpdate(update);
}

function ownsUpdate(state: AcpSessionState, connection: AcpConnection, params: JsonRecord): boolean {
  const { live } = state;
  return (
    live === undefined ||
    (live.connection === connection &&
      (params.sessionId === undefined || params.sessionId === live.acpSessionId))
  );
}

function handleIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  incoming: { readonly connection: AcpConnection; readonly message: JsonRecord },
): void {
  const { connection, message } = incoming;
  const isCurrentConnection =
    connection === state.live?.connection || state.openingConnections.has(connection);
  if (!isCurrentConnection) {
    return;
  }
  const method = stringField(message, "method");
  const params = recordField(message, "params");
  if (method === "session/update" && params !== undefined) {
    const update = recordField(params, "update");
    if (update !== undefined && ownsUpdate(state, connection, params)) {
      handleSessionUpdate(state, wakeup, update);
    }
    return;
  }
  if (method === "session/request_permission" && message.id !== undefined && params !== undefined) {
    handlePermissionRequest(state, connection, { id: message.id, params });
    return;
  }
  if (method === "elicitation/create" && message.id !== undefined && params !== undefined) {
    if (state.isTurnRunning) {
      state.hasTurnDrawnOutput = true;
    }
    handleElicitationRequest(state, connection, { id: message.id, params });
    return;
  }
  if (method !== undefined && message.id !== undefined && message.id !== null) {
    state.deps.log(`seatd-pipe: unsupported ACP request method: ${method}`);
    connection.refuse(message.id, {
      code: JSON_RPC_METHOD_NOT_FOUND,
      message: `Unsupported ACP request method: ${method}`,
    });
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

export { drainIncomingAcp };
