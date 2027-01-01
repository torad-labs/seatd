import type { Command } from "../../stream/operation.types.ts";
import { pressesTo } from "./agy-modes.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { safePaste } from "./agy-terminal-text.policy.ts";

/*
 * What Desktop changes of a chat while it is open, and AGY changes with a key or a one-line command of its own. AGY
 * takes each at once, during an answer too. Nothing is kept of a request: AGY's screen shows what AGY is in.
 */

/** AGY goes through its modes with one key, so it is pressed as often as the wanted mode is away. */
function requestMode(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "selectMode" }>,
): "unavailable" | "launch_only" | "local" {
  const { id, mode } = command;
  const { ui } = connection.keyboard;
  const view = connection.keyboard.view();
  if (view === undefined) {
    return "unavailable";
  }
  const presses = pressesTo(mode, ui, view);
  if (presses === undefined) {
    return "launch_only";
  }
  if (presses > 0) {
    connection.put(ui.keys.mode.repeat(presses));
  }
  connection.observe({ kind: "ack", id, facts: { mode, source: "native_key" } });
  return "local";
}

function requestFolder(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "addFolder" }>,
): "scope_mismatch" | "local" {
  const { id, path } = command;
  const [, ...rest] = path;
  const isOneLine = !(path.includes("\n") || path.includes("\r")) && safePaste(rest.join(""));
  if (!(path.startsWith("/") && isOneLine)) {
    return "scope_mismatch";
  }
  connection.keyboard.typeLine(`${connection.keyboard.ui.keys.folder} ${path}`);
  connection.folders.push(path);
  connection.observe({ kind: "ack", id, facts: { source: "native_command" } });
  return "local";
}

export { requestFolder, requestMode };
