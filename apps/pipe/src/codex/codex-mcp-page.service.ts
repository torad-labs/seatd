import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { arrayField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { codexServerNameOf } from "./codex-mcp-servers.policy.ts";

/*
 * Desktop's `mcp_read_resource`: the page a connector's tool draws (an MCP app). Codex reads it from the server
 * itself, whether that is one of Desktop's, which it reaches over the session's bridge, or one it connects to alone.
 * A Codex session does not say that it offers pages, so Desktop asks only for one drawn earlier in the same process,
 * by a model the session was switched from.
 */

const PAGE_SCHEME = "ui://";

async function pageAnswerOf(state: CodexState, { requestId, request }: CodexAsked): Promise<JsonRecord> {
  const server = stringField(request, "serverName");
  const uri = stringField(request, "uri");
  if (server === undefined || uri === undefined) {
    return controlError(requestId, "Missing MCP app server or URI");
  }
  if (!uri.startsWith(PAGE_SCHEME)) {
    return controlError(requestId, `mcp_read_resource: only a connector's own page (${PAGE_SCHEME}) is read`);
  }
  const { live } = state;
  if (live === undefined) {
    return controlError(requestId, "mcp_read_resource: Codex is not running; your next message starts it");
  }
  const read = await live.connection.request("mcpServer/resource/read", {
    threadId: live.threadId,
    server: codexServerNameOf(state, server),
    uri,
  });
  if (read.kind === "result") {
    return controlOk(requestId, { contents: arrayField(read.result, "contents") });
  }
  if (read.kind === "refused") {
    return controlError(requestId, `mcp_read_resource: ${read.message}`);
  }
  return controlError(requestId, "mcp_read_resource: Codex ended before it read the page");
}

function writeCodexMcpPage(state: CodexState, asked: CodexAsked): void {
  void pageAnswerOf(state, asked).then(
    (answer) => state.deps.writeLine(answer),
    (error: unknown) => state.deps.writeLine(controlError(asked.requestId, describeError(error))),
  );
}

export { writeCodexMcpPage };
