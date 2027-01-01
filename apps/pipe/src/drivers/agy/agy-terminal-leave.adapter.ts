import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { callFactsOf } from "../../acp/acp-permission-call.policy.ts";
import { folderPlacesOf, isInsideFolders } from "../../acp/acp-permission-rules.policy.ts";
import { realPlaceOf } from "../../adapters/host-files/real-place.adapter.ts";
import { isRead, reachOf } from "./agy-leave.policy.ts";
import { modeShown } from "./agy-modes.policy.ts";
import type { AgyHookRun } from "./agy-pipe.types.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/**
 * The answer to a call nobody has to be asked about, in the mode AGY shows on its own screen now: a read in the chat's
 * folders, an edit there while AGY takes edits, and a command in AGY's own automatic mode. Any other is the person's
 * to answer, unless the chat was opened to ask nothing.
 */
function unaskedAnswer(connection: TerminalOwner, run: AgyHookRun): JsonRecord | undefined {
  const { call, conversation } = run;
  const { cwd } = connection.routes;
  if (call === undefined || cwd === undefined) {
    return undefined;
  }
  const mode = modeShown(connection.keyboard.ui, connection.keyboard.view());
  const { name: tool, input } = call;
  const reach = reachOf({ tool, input }, { mode, conversation });
  if (reach === "anywhere") {
    return { decision: "auto_approve" };
  }
  const own = reach.own.map((folder) => `${Bun.env.HOME ?? ""}/${folder}`);
  if (reach.isSessionOpen) {
    own.push(...connection.folders);
  }
  const facts = callFactsOf(tool, { name: tool, rawInput: input });
  let kind: "read" | "edit" = "edit";
  if (isRead(tool)) {
    kind = "read";
    // What the person attached is kept here for AGY to read.
    own.push(connection.options.witness.dir);
  }
  const folders = folderPlacesOf(own, realPlaceOf);
  const isBare = kind === "read" && facts.paths.length === 0;
  if (isBare || isInsideFolders(facts, { cwd, folders, realPlaceOf }, kind)) {
    return { decision: "auto_approve" };
  }
  if (mode === "auto" && connection.options.standard.isUnasked === true) {
    return { decision: "auto_approve" };
  }
  if (mode === "auto" && tool === "run_command") {
    // AGY's automatic mode is AGY's own judgement of a command. Any other call it would ask about on its own screen.
    return { decision: "allow" };
  }
  return undefined;
}

export { unaskedAnswer };
