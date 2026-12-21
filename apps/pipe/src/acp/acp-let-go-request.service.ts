import type { AcpConnection, JsonRecord, JsonValue } from "./acp.types.ts";
import { permissionOutcomeOf } from "./acp-control.policy.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * Refuses the requests no one in the session will answer: an unknown method, and any request from an `agy` the session
 * has let go.
 */

const JSON_RPC_METHOD_NOT_FOUND = -32_601;

/**
 * A request from an `agy` the session has let go, a lost one or the one a closing session is ending, is still answered
 * on its own connection, as nobody will: a card is cancelled, a question declined, anything else refused. Its
 * notifications are dropped.
 */
function refuseLetGo(connection: AcpConnection, message: JsonRecord): void {
  const { id } = message;
  const method = stringField(message, "method");
  // A response of `agy`'s own (no method) is no request, and is answered by nothing.
  if (id === undefined || method === undefined) {
    return;
  }
  if (method === "session/request_permission") {
    connection.respond(id, permissionOutcomeOf(undefined));
  } else if (method === "elicitation/create") {
    connection.respond(id, { action: "cancel" });
  } else {
    refuseUnknown(connection, id, method);
  }
}

/** Refuses a request whose method the session does not answer, with JSON-RPC's method-not-found error. */
function refuseUnknown(connection: AcpConnection, id: JsonValue, method: string): void {
  connection.refuse(id, {
    code: JSON_RPC_METHOD_NOT_FOUND,
    message: `Unsupported ACP request method: ${method}`,
  });
}

export { refuseLetGo, refuseUnknown };
