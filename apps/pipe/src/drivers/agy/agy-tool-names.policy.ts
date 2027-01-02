import { directMcpCardOf, mcpToolCardOf } from "../../acp/acp-mcp-cards.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { AgyCall } from "./agy-pipe.types.ts";

/*
 * An MCP server's tool has one name in Desktop, `mcp__<server>__<tool>`, and two in AGY: `mcp_<server>_<tool>`, and
 * `call_mcp_tool` with the server and the tool among its arguments. Desktop knows its own tools by its own name alone.
 */

const ANY_TOOL = "call_mcp_tool";

function cardOf({ name, input }: AgyCall, registered: readonly string[]): ReturnType<typeof mcpToolCardOf> {
  if (name === ANY_TOOL) {
    return mcpToolCardOf(input, "");
  }
  return directMcpCardOf({ name }, input, registered);
}

/** AGY's call as Desktop names it. A call of no registered server's tool stays as AGY made it. */
function desktopCall(call: AgyCall, registered: readonly string[]): AgyCall {
  const card = cardOf(call, registered);
  if (card === undefined) {
    return call;
  }
  return { id: call.id, name: card.name, input: card.input };
}

/** Which of `servers` AGY calls a tool of. AGY has each by the name its catalog gives it. */
function calledServer(call: AgyCall, servers: readonly string[]): string | undefined {
  const called = cardOf(call, servers)?.mcpServerName;
  return servers.find((name) => name === called || agyCatalogNameOf(name) === called);
}

export { calledServer, desktopCall };
