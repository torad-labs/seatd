import type { JsonRecord, JsonValue, ToolCard } from "../acp/acp.types.ts";
import { permissionInputKey } from "../acp/acp-card-decision.policy.ts";
import { canUseToolRequest } from "../acp/acp-control-frames.policy.ts";
import { stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState } from "./codex.types.ts";
import { JSON_RPC_INTERNAL_ERROR } from "./codex-events.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { requestDecisionOf } from "./codex-server-requests.policy.ts";

/*
 * A request `codex app-server` makes of the session, put to Desktop as a card or refused, as its method's row says
 * (`codex-server-requests.policy.ts`).
 */

function askDesktop(
  state: CodexLineState,
  line: LiveLine,
  asked: { readonly id: JsonValue; cardOf(params: JsonRecord): ToolCard },
): void {
  const { id } = asked;
  if (state.isDesktopInputClosed) {
    line.live.connection.respond(id, { decision: "decline" });
    return;
  }
  const decision = unpromptedDecisionOf(state.permissionMode);
  if (decision !== undefined) {
    line.live.connection.respond(id, { decision });
    return;
  }
  const questionId = state.deps.uuid();
  const toolUseId = stringField(line.params, "itemId") ?? questionId;
  const card = asked.cardOf(line.params);
  state.pendingApprovals.set(questionId, {
    rpcId: id,
    connection: line.live.connection,
    toolUseId,
    inputKey: permissionInputKey(card.input),
  });
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

function handleCodexRequest(state: CodexLineState, line: LiveLine, id: JsonValue): void {
  const decision = requestDecisionOf(line.method);
  if (decision.kind === "ask") {
    askDesktop(state, line, { id, cardOf: decision.cardOf });
    return;
  }
  line.live.connection.refuse(id, {
    code: JSON_RPC_INTERNAL_ERROR,
    message: `${line.method}: ${decision.why}`,
  });
}

export { handleCodexRequest };
