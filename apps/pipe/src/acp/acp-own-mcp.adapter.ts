import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { ownMcpServersOf } from "./acp-mcp-status.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * Reads the agent's own MCP config (`~/.gemini/config/mcp_config.json` for `agy`, which loads it itself) for the
 * names and transports of its servers. Nothing else of the file is kept, and nothing of it is logged: an entry's
 * url can hold an API key.
 */

async function readOwnMcpServers(
  agy: Pick<AgyState, "readMcpConfig">,
  overridePath: string | undefined,
  log: (line: string) => void,
): Promise<readonly OwnMcpServer[] | undefined> {
  const text = await agy.readMcpConfig(overridePath);
  if (text === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return ownMcpServersOf(parsed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      log("seatd-pipe: could not parse agy MCP config: invalid JSON");
      return undefined;
    }
    throw error;
  }
}

export { readOwnMcpServers };
