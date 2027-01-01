import { directMcpCardOf, mcpToolCardOf } from "../../acp/acp-mcp-cards.policy.ts";
import type { AgyCall } from "./agy-pipe.types.ts";

/*
 * An MCP server's tool has one name in Desktop, `mcp__<server>__<tool>`, and two in AGY: `mcp_<server>_<tool>`, and
 * `call_mcp_tool` with the server and the tool among its arguments. Desktop knows its own tools by its own name alone.
 */

const ANY_TOOL = "call_mcp_tool";

/** AGY's call as Desktop names it. A call of no registered server's tool stays as AGY made it. */
function desktopCall(call: AgyCall, registered: readonly string[]): AgyCall {
  const { id, name, input } = call;
  let card = directMcpCardOf({ name }, input, registered);
  if (name === ANY_TOOL) {
    card = mcpToolCardOf(input, "");
  }
  if (card === undefined) {
    return call;
  }
  return { id, name: card.name, input: card.input };
}

export { desktopCall };
