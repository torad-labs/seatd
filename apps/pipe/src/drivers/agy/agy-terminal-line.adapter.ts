import type { Command } from "../../stream/operation.types.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { safePaste } from "./agy-terminal-text.policy.ts";

/*
 * What Desktop changes of a chat while it is open, and AGY changes with a one-line command of its own. AGY takes it at
 * once, during an answer too. Nothing is kept of a request.
 */

function requestFolder(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "addFolder" }>,
): "scope_mismatch" | "local" {
  const { id, path } = command;
  if (!(path.startsWith("/") && safePaste(path)) || path.includes("\n")) {
    return "scope_mismatch";
  }
  connection.keyboard.typeLine(`${connection.keyboard.ui.keys.folder} ${path}`);
  connection.folders.push(path);
  connection.observe({ kind: "ack", id, facts: { source: "native_command" } });
  return "local";
}

export { requestFolder };
