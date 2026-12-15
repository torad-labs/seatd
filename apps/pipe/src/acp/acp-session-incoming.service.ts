import type { AcpConnection, JsonRecord, JsonValue } from "./acp.types.ts";
import { permissionOutcomeOf, pickPermissionOption } from "./acp-control.policy.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { handleElicitationRequest } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import { unpromptedAnswerOf } from "./acp-permission-mode.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { handleNotification, isTurnUpdate } from "./acp-session-notices.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { permissionInputKey, placeKeyOfCard } from "./acp-start-session-approval.service.ts";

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
  const callId = stringField(call, "toolCallId");
  if (callId === undefined) {
    live.connection.respond(request.id, permissionOutcomeOf(undefined));
    return;
  }
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  // `agy` names the call by its own id, which it may use again for another call. Desktop is asked about the card it
  // was shown, by the id that card was drawn with; `agy` is answered by its request's id, whatever the card's is.
  const toolUseId = live.drawer.presentToolCard(callId, card);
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
  if (method === undefined) {
    return;
  }
  if (message.id === undefined) {
    if (params !== undefined && ownsUpdate(state, connection, params)) {
      handleNotification(state, wakeup, method, params);
    }
    return;
  }
  if (params === undefined) {
    refuseUnknown(connection, message.id, method);
    return;
  }
  if (method === "session/request_permission") {
    handlePermissionRequest(state, connection, { id: message.id, params });
    return;
  }
  if (method === "elicitation/create") {
    if (!ownsUpdate(state, connection, params)) {
      connection.respond(message.id, { action: "cancel" });
      return;
    }
    if (state.isTurnRunning) {
      state.hasTurnDrawnOutput = true;
    }
    handleElicitationRequest(state, connection, { id: message.id, params });
    return;
  }
  refuseUnknown(connection, message.id, method);
}

function refuseUnknown(connection: AcpConnection, id: JsonValue, method: string): void {
  connection.refuse(id, {
    code: JSON_RPC_METHOD_NOT_FOUND,
    message: `Unsupported ACP request method: ${method}`,
  });
}

function drainIncomingAcp(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  connection: AcpConnection,
  opening: JsonRecord[],
): void {
  const iterator = connection.incoming()[Symbol.asyncIterator]();
  const step = (): void => {
    void iterator.next().then(
      (next) => {
        if (next.done) {
          detachDeadAcpSession(state, connection);
          return;
        }
        const message = next.value;
        const params = recordField(message, "params");
        const update = recordField(params, "update");
        // session/load streams historical turn data. Never replay it as a new turn. Hold only session
        // notifications until the handshake identifies their owner; requests must still be answered now.
        if (
          state.openingConnections.has(connection) &&
          message.id === undefined &&
          !isTurnUpdate(stringField(update, "sessionUpdate"))
        ) {
          opening.push(message);
        } else {
          handleIncomingAcp(state, wakeup, { connection, message });
        }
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

export { drainIncomingAcp, handleIncomingAcp };
