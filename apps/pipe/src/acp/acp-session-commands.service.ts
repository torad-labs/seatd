import type { DiscoveredSkills, JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { desktopCommandReplyOf } from "./acp-desktop-commands.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { appendUserSessionTitle } from "./acp-session-title.service.ts";

/*
 * Desktop commands an `agy` session answers as a native Claude Code session does: `rename_session` writes the title
 * line Claude Code writes, and `rewind_files` says that there is nothing to rewind, since `agy` keeps no file
 * checkpoints. Any other command goes to `desktopCommandReplyOf`. `reload_skills` reads the skills on disk again
 * and answers the typed commands `agy` itself does not offer; it is answered inline, never queued behind a turn,
 * so the immediate route calls it.
 */

function skillsSignatureOf(discovered: DiscoveredSkills | undefined): string {
  if (discovered === undefined) {
    return "";
  }
  const names = [...discovered.skillNames].sort();
  return JSON.stringify({ names, index: discovered.index ?? "" });
}

function skillsRefreshNoteOf(discovered: DiscoveredSkills): string {
  if (discovered.index !== undefined && discovered.index.trim().length > 0) {
    return `<skills_refreshed>\nLocal skills were reloaded on disk. Current skill index:\n${discovered.index}\n</skills_refreshed>`;
  }
  const names = [...discovered.skillNames].sort();
  if (names.length === 0) {
    return "<skills_refreshed>\nLocal skills were reloaded on disk. No local skills are currently installed.\n</skills_refreshed>";
  }
  return `<skills_refreshed>\nLocal skills were reloaded on disk. Available local skills: ${names.join(", ")}.\n</skills_refreshed>`;
}

async function renameSession(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  const title = stringField(request, "title")?.trim() ?? "";
  if (title.length === 0) {
    state.deps.writeLine(controlError(requestId, "rename_session: title must be a non-empty string"));
    return;
  }
  const { live } = state;
  const sessionId = live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  const transcript = live?.transcript ?? state.deps.openTranscript(sessionId);
  const userTitle = { name: title, since: state.deps.now() };
  try {
    await appendUserSessionTitle(transcript, { sessionId, title: userTitle });
    await state.sessionRecord.rename?.(userTitle);
  } catch (error: unknown) {
    const message = describeError(error);
    state.deps.log(`seatd-pipe: rename_session failed: ${message}`);
    if (!state.isClosed) {
      state.deps.writeLine(controlError(requestId, `rename_session: ${message}`));
    }
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

async function reloadSkills(state: AcpSessionState, requestId: string): Promise<void> {
  if (state.deps.discoverSkills !== undefined) {
    const previousSignature = skillsSignatureOf(state.discovered);
    let reloaded: DiscoveredSkills;
    try {
      reloaded = await state.deps.discoverSkills();
    } catch (error: unknown) {
      const message = describeError(error);
      state.deps.log(`seatd-pipe: could not reload skills: ${message}`);
      if (!state.isClosed) {
        state.deps.writeLine(controlError(requestId, `reload_skills: ${message}`));
      }
      return;
    }
    state.discovered = reloaded;
    if (state.live !== undefined && skillsSignatureOf(reloaded) !== previousSignature) {
      state.pendingSkillsRefresh = skillsRefreshNoteOf(reloaded);
    }
  }
  if (state.isClosed) {
    return;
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
