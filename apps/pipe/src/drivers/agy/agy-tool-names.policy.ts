import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import { stringField } from "../../acp/acp-json.policy.ts";
import { directMcpCardOf, mcpToolCardOf } from "../../acp/acp-mcp-cards.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { AgyCall } from "./agy-pipe.types.ts";

/*
 * An MCP server's tool has one name in Desktop, `mcp__<server>__<tool>`, and two in AGY: `mcp_<server>_<tool>`, and
 * `call_mcp_tool` with the server and the tool among its arguments. Desktop knows its own tools by its own name alone.
 */

const ANY_TOOL = "call_mcp_tool";
const MCP = "mcp__";
/** `mcp` and a server: a rule for every tool of that server. */
const WHOLE_SERVER_PARTS = 2;

/** AGY's call as Desktop names it. A call of no registered server's tool stays as AGY made it. */
function desktopCall(call: AgyCall, registered: readonly string[]): AgyCall {
  const { id, name, input } = call;
  let card = directMcpCardOf({ name }, input, registered);
  let servers = registered.map(agyCatalogNameOf).filter((server) => name.startsWith(`mcp_${server}_`));
  if (name === ANY_TOOL) {
    card = mcpToolCardOf(input, "");
    servers = [agyCatalogNameOf(stringField(input, "ServerName") ?? "")];
  }
  if (card === undefined) {
    return call;
  }
  return { id, name: card.name, input: card.input, servers };
}

function isNamed(tool: string, rules: readonly string[]): boolean {
  return rules.some(
    (rule) =>
      rule === tool || (rule.split("__").length === WHOLE_SERVER_PARTS && tool.startsWith(`${rule}__`)),
  );
}

/** Whether the launch says that the MCP tool needs nobody's leave. */
function isAllowed(tool: string, rules: ClaudeLaunchArgs["toolRules"]): boolean {
  return (
    rules !== undefined &&
    tool.startsWith(MCP) &&
    isNamed(tool, rules.allowed) &&
    !isNamed(tool, rules.refused)
  );
}

export { desktopCall, isAllowed };
