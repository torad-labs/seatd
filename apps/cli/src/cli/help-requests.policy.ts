import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CommandName } from "./command-spec.policy.ts";

/*
 * What goes in the request.json a stdin command reads: a minimal request the daemon accepts, shown on
 * the command's page and carried as `requestExample` in its help --json entry. Each one passes the
 * protocol's own parser for its verb, and a spawn's folder is absolute as the daemon requires;
 * help-requests.policy.test.ts holds that.
 */

/** The minimal request of each command that reads one JSON object on standard input. */
const REQUEST_EXAMPLES: Readonly<Partial<Record<CommandName, JsonObject>>> = {
  spawn: { seat: "demo", argv: ["bash"], workDir: "/tmp/work" },
  respawn: { seat: "demo", argv: ["bash", "-l"] },
  legacy: { args: ["list-sessions"] },
  managed: { op: "inspect", launchKey: "claude:ID" },
};

export { REQUEST_EXAMPLES };
