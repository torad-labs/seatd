import type { JsonValue } from "../acp/acp.types.ts";
import type { CodexLineState } from "./codex.types.ts";
import { askPerson } from "./codex-asks.service.ts";
import type { RequestLine } from "./codex-live-line.service.ts";
import { JSON_RPC_INTERNAL_ERROR } from "./codex-protocol.policy.ts";
import { requestDecisionOf } from "./codex-server-requests.policy.ts";

/*
 * A request `codex app-server` makes of the session, put to the person or refused, as its method's row says
 * (`codex-server-requests.policy.ts`).
 */

function handleCodexRequest(state: CodexLineState, line: RequestLine, id: JsonValue): void {
  const decision = requestDecisionOf(line.method);
  if (decision.kind === "ask") {
    askPerson(state, line, id, decision.askOf(line.params));
    return;
  }
  line.connection.refuse(id, {
    code: JSON_RPC_INTERNAL_ERROR,
    message: `${line.method}: ${decision.why}`,
  });
}

export { handleCodexRequest };
