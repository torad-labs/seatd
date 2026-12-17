import type { JsonRecord, ToolCard } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";

/*
 * What the session does with each request `codex app-server` makes of it, by method. The methods are codex-cli
 * 0.170.0's `ServerRequest` (`codex app-server generate-ts`, stable, not experimental). The table names every method
 * (`namingEvery`), and a method outside it has its own row: a request this session does not know is refused, never
 * answered as done. Only the two approvals are asked of the person; the reasons for refusing the rest rest on the
 * methods' generated types, not on seeing Codex send them.
 */

const SERVER_REQUESTS = [
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
  "item/permissions/requestApproval",
  "item/tool/call",
  "account/chatgptAuthTokens/refresh",
  "attestation/generate",
  "applyPatchApproval",
  "execCommandApproval",
] as const;
type CodexServerRequest = (typeof SERVER_REQUESTS)[number];

/** A request Codex makes: asked of the person on Desktop with a card, or refused with why. */
type RequestDecision =
  | { readonly kind: "ask"; cardOf(params: JsonRecord): ToolCard }
  | { readonly kind: "refuse"; readonly why: string };

function commandApprovalCardOf(params: JsonRecord): ToolCard {
  const command = stringField(params, "command") ?? stringField(params, "reason") ?? "command";
  return { name: "Bash", input: wireObject([["command", command]]), title: command, trackedTask: undefined };
}

function fileChangeApprovalCardOf(params: JsonRecord): ToolCard {
  const reason = stringField(params, "reason") ?? "Apply file changes";
  return { name: "Edit", input: wireObject([["file_path", reason]]), title: reason, trackedTask: undefined };
}

const refuse = (why: string): RequestDecision => ({ kind: "refuse", why });
const V1_APPROVAL = refuse(
  "an approval request of Codex's first protocol, which this session does not speak",
);

const REQUESTS = readerOf<CodexServerRequest, RequestDecision>(
  namingEvery<CodexServerRequest, RequestDecision>()([
    ["item/commandExecution/requestApproval", { kind: "ask", cardOf: commandApprovalCardOf }],
    ["item/fileChange/requestApproval", { kind: "ask", cardOf: fileChangeApprovalCardOf }],
    ["item/tool/requestUserInput", refuse("asking the person a question is not bridged to Desktop")],
    [
      "mcpServer/elicitation/request",
      refuse("an MCP server's question to the person is not bridged to Desktop"),
    ],
    ["item/permissions/requestApproval", refuse("a permission profile request is not bridged to Desktop")],
    ["item/tool/call", refuse("this session gives Codex no tools of its own to call")],
    ["account/chatgptAuthTokens/refresh", refuse("this session holds no account tokens for Codex")],
    ["attestation/generate", refuse("this session makes no attestations")],
    ["applyPatchApproval", V1_APPROVAL],
    ["execCommandApproval", V1_APPROVAL],
  ]),
);

const SERVER_REQUEST_NAMES: ReadonlySet<string> = new Set(SERVER_REQUESTS);

function isCodexServerRequest(method: string): method is CodexServerRequest {
  return SERVER_REQUEST_NAMES.has(method);
}

/** What the session does with Codex's request `method`; one it does not know is refused. */
function requestDecisionOf(method: string): RequestDecision {
  if (isCodexServerRequest(method)) {
    return REQUESTS(method);
  }
  return refuse(`a request this session does not know (${method})`);
}

export type { RequestDecision };
export { requestDecisionOf };
