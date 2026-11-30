import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { desktopCommandReplyOf } from "./acp-desktop-commands.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Desktop commands an `agy` session answers as a native Claude Code session does: `rename_session` writes the title
 * line Claude Code writes, and `rewind_files` says that there is nothing to rewind, since `agy` keeps no file
 * checkpoints. Any other command goes to `desktopCommandReplyOf`. `reload_skills` reads the skills on disk again
 * and answers the typed commands `agy` itself does not offer; it is answered inline, never queued behind a turn,
 * so the immediate route calls it.
 */

async function renameSession(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  const title = stringField(request, "title")?.trim() ?? "";
  const { live } = state;
  if (title.length === 0 || live === undefined) {
    state.deps.writeLine(controlError(requestId, "rename_session: no title, or no session yet"));
    return;
  }
  const line = wireObject([
    ["type", "custom-title"],
    ["customTitle", title],
    ["sessionId", live.sessionId],
  ]);
  await live.transcript.appendLine(JSON.stringify(line));
  state.deps.writeLine(controlOk(requestId));
}

async function reloadSkills(state: AcpSessionState, requestId: string): Promise<void> {
  if (state.deps.discoverSkills !== undefined) {
    state.discovered = await state.deps.discoverSkills().catch((error: unknown) => {
      state.deps.log(`seatd-pipe: could not reload skills: ${describeError(error)}`);
      return state.discovered;
    });
  }
  const nativeNames = new Set(state.commands.map((command) => command.name));
  const skills = (state.discovered?.commands ?? [])
    .filter((command) => !nativeNames.has(command.name))
    .map((command) => ({
      name: command.name,
      description: command.description,
      argumentHint: command.hint,
    }));
  state.deps.writeLine(controlOk(requestId, { skills }));
}

/** Answers `request` when it is one of these queued commands, or as `desktopCommandReplyOf` says. */
async function handleDesktopCommand(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const subtype = stringField(request, "subtype");
  if (subtype === "rename_session") {
    await renameSession(state, requestId, request);
  } else if (subtype === "rewind_files") {
    state.deps.writeLine(
      controlOk(requestId, { canRewind: false, error: "agy keeps no checkpoints of the files it changed" }),
    );
  } else {
    state.deps.writeLine(desktopCommandReplyOf(requestId, subtype));
  }
}

export { handleDesktopCommand, reloadSkills };
