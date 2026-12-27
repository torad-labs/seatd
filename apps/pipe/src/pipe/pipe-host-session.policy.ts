import { isHostSession } from "@seatd/protocol/host-session";
import { seatOf } from "@seatd/protocol/seatd-environment";
import type { Environment } from "@seatd/protocol/variable-names";

/** Where Claude Desktop names the Code session it starts a launcher for (docs/architecture.md section 2). */
const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";

/**
 * The Claude Desktop session that started this launcher, which seatd lists the seat with and reaches it by: Desktop's
 * id, exactly as it writes it, and nothing else of the environment. A launcher that already runs inside a seat was
 * started by a program there, not by Desktop, whose launches carry only the variables it chose; the id it inherited
 * names the session above it, which a verb that names that session must keep reaching.
 */
export function hostSessionOf(env: Environment): string | undefined {
  const id = env[HOST_SESSION_VARIABLE];
  if (id === undefined || !isHostSession(id) || seatOf(env) !== undefined) {
    return undefined;
  }
  return id;
}
