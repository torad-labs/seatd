import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * Claude Desktop's id for one of its Code sessions (docs/architecture.md section 2): `local_` and a lowercase uuid, the
 * name of Desktop's record of the session and the id its own session tools take. Desktop sets it in every process it
 * starts for the session as `CLAUDE_CODE_HOST_SESSION_ID`; a pipe seat's launcher names it to the daemon as
 * `pipeSpawn`'s `hostSession`, and a verb may name it in place of the seat that session started.
 */

const HOST_SESSION = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Whether `value` is Claude Desktop's id for a Code session, exactly as Desktop writes it. */
function isHostSession(value: string): boolean {
  return HOST_SESSION.test(value);
}

/** The optional `hostSession` argument: absent or null for none, and refused in any shape but Desktop's own. */
function parseHostSession(args: JsonObject): ParseResult<string | undefined> {
  const raw = args.hostSession;
  if (raw === undefined || raw === null) {
    return ok(undefined);
  }
  if (!(typeof raw === "string" && isHostSession(raw))) {
    return malformed(
      "pipeSpawn hostSession must be a Claude Desktop session id: local_ and a lowercase uuid",
    );
  }
  return ok(raw);
}

export { isHostSession, parseHostSession };
