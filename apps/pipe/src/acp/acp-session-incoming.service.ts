import type { AcpConnection, JsonRecord, JsonValue } from "./acp.types.ts";
import { handleElicitationRequest } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { refuseLetGo, refuseUnknown } from "./acp-let-go-request.service.ts";
import { handlePermissionRequest, ownsUpdate } from "./acp-permission-request.service.ts";
import { detachDeadAcpSession, withdrawAgentRequest } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { handleNotification, isTurnUpdate } from "./acp-session-notices.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { holdAsk } from "./acp-waiting-asks.service.ts";

/*
 * Drains incoming JSON-RPC notifications and requests from an `agy acp` connection: routes `session/update`
 * notifications to the roster, context tracker, turn drawer, wakeup coordinator and steering state, answers
 * `session/request_permission` and `elicitation/create`, and refuses any unknown request method with -32601.
 */

/** `agy` withdrawing a request of its own that it no longer waits on (ACP's request cancellation). */
const WITHDRAWAL = "$/cancel_request";

/** A notification from `agy`: withdrawing a request of its own, or one the session's notices handle. */
function handleAgentNotice(
  state: AcpSessionState,
  wakeup: WakeupCoordinator,
  notice: {
    readonly connection: AcpConnection;
    readonly method: string;
    readonly params: JsonRecord | undefined;
  },
): void {
  const { connection, method, params } = notice;
  if (method === WITHDRAWAL && connection === state.live?.connection && params?.requestId !== undefined) {
    withdrawAgentRequest(state, params.requestId);
  } else if (params !== undefined && ownsUpdate(state, connection, params)) {
    handleNotification(state, wakeup, method, params);
  }
}

function askQuestions(
  state: AcpSessionState,
  connection: AcpConnection,
  request: { readonly id: JsonValue; readonly params: JsonRecord },
): void {
  state.wakeup?.onAgentAsk();
  const ask = (): void => handleElicitationRequest(state, connection, request);
  const refuse = (): void => {
    connection.respond(request.id, { action: "cancel" });
  };
  if (!holdAsk(state, { requestId: request.id, ask, refuse })) {
    ask();
  }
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
    refuseLetGo(connection, message);
    return;
  }
  const method = stringField(message, "method");
  const params = recordField(message, "params");
  if (method === undefined) {
    return;
  }
  if (message.id === undefined) {
    handleAgentNotice(state, wakeup, { connection, method, params });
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
    askQuestions(state, connection, { id: message.id, params });
    return;
  }
  refuseUnknown(connection, message.id, method);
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
