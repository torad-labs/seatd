import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CommandName } from "./command-spec.policy.ts";

/*
 * What goes in the request.json a stdin command reads: a minimal request the daemon accepts, shown on
 * the command's page and carried as `requestExample` in its help --json entry. Each one passes the
 * protocol's own parser for its verb, and a spawn's folder is absolute as the daemon requires;
 * help-requests.policy.test.ts holds that.
 */

/** The commands that read their request as one JSON object on standard input. */
type RequestCommand = "spawn" | "respawn" | "legacy";

const REQUEST_EXAMPLES: Readonly<Record<RequestCommand, JsonObject>> = {
  spawn: { seat: "demo", argv: ["bash"], workDir: "/tmp/work" },
  respawn: { seat: "demo", argv: ["bash", "-l"] },
  legacy: { args: ["list-sessions"] },
};

function isRequestCommand(command: CommandName): command is RequestCommand {
  return Object.hasOwn(REQUEST_EXAMPLES, command);
}

/** The minimal request the command reads from standard input, or undefined for a command that reads none. */
function requestExampleOf(command: CommandName): JsonObject | undefined {
  if (isRequestCommand(command)) {
    return REQUEST_EXAMPLES[command];
  }
  return undefined;
}

export { requestExampleOf };
