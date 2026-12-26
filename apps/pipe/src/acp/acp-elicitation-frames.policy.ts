import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/* The `elicitation` request a session makes of Claude Desktop: a connector's own question to the person. */

/** A connector's question to the person, as Claude Code hands it to Desktop. */
interface Elicitation {
  readonly serverName: string;
  readonly message: string;
  readonly mode: string;
  readonly url: string | undefined;
  readonly elicitationId: string | undefined;
  readonly requestedSchema: JsonValue | undefined;
  /** The fields whose answer is a secret, for whoever keeps a record of the session. */
  readonly secretFields?: readonly string[] | undefined;
  /** The subagent whose connector asks, which may go on after the turn. */
  readonly agentId?: string | undefined;
  /** Asked while no turn runs, so the turns that come meanwhile leave it open. */
  readonly isBetweenTurns?: true | undefined;
}

function elicitationRequest(requestId: string, elicitation: Elicitation): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    [
      "request",
      wireObject([
        ["subtype", "elicitation"],
        ["mcp_server_name", elicitation.serverName],
        ["message", elicitation.message],
        ["mode", elicitation.mode],
        ["url", elicitation.url],
        ["elicitation_id", elicitation.elicitationId],
        ["requested_schema", elicitation.requestedSchema],
        ["secret_fields", elicitation.secretFields],
        ["agent_id", elicitation.agentId],
        ["is_between_turns", elicitation.isBetweenTurns],
      ]),
    ],
  ]);
}

export type { Elicitation };
export { elicitationRequest };
