import type { JsonRecord } from "../acp/acp.types.ts";
import { namingEvery, readerOf } from "../acp/acp-every-name.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import { accessAskOf, elicitationAskOf, stepApprovalOf } from "./codex-asks.policy.ts";
import type { CodexAsk } from "./codex-asks.types.ts";
import { questionAskOf } from "./codex-questions.policy.ts";

/*
 * What the session does with each request `codex app-server` makes of it, by method. The methods are codex-cli
 * 0.170.0's `ServerRequest` (`codex app-server generate-ts`, stable, not experimental). The table names every method
 * (`namingEvery`), and a method outside it has its own row: a request this session does not know is refused, never
 * answered as done. Every request the person can answer is asked of them; only what this session has no part in is
 * refused, with why. The rows rest on the methods' generated types, not on seeing Codex send each.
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

/** A request Codex makes: asked of the person on Desktop (`codex-asks.policy.ts`, `codex-questions.policy.ts`), or refused with why. */
type RequestDecision =
  | { readonly kind: "ask"; askOf(params: JsonRecord): CodexAsk }
  | { readonly kind: "refuse"; readonly why: string };

function commandApprovalOf(params: JsonRecord): CodexAsk {
  const command = stringField(params, "command") ?? stringField(params, "reason") ?? "command";
  return stepApprovalOf({
    name: "Bash",
    input: wireObject([["command", command]]),
    title: command,
    trackedTask: undefined,
  });
}

function fileChangeApprovalOf(params: JsonRecord): CodexAsk {
  const reason = stringField(params, "reason") ?? "Apply file changes";
  return stepApprovalOf({
    name: "Edit",
    input: wireObject([["file_path", reason]]),
    title: reason,
    trackedTask: undefined,
  });
}

const ask = (askOf: (params: JsonRecord) => CodexAsk): RequestDecision => ({ kind: "ask", askOf });
const refuse = (why: string): RequestDecision => ({ kind: "refuse", why });
const V1_APPROVAL = refuse(
  "an approval request of Codex's first protocol, which this session does not speak",
);

const REQUESTS = readerOf<CodexServerRequest, RequestDecision>(
  namingEvery<CodexServerRequest, RequestDecision>()([
    ["item/commandExecution/requestApproval", ask(commandApprovalOf)],
    ["item/fileChange/requestApproval", ask(fileChangeApprovalOf)],
    ["item/tool/requestUserInput", ask(questionAskOf)],
    ["mcpServer/elicitation/request", ask(elicitationAskOf)],
    ["item/permissions/requestApproval", ask(accessAskOf)],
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
