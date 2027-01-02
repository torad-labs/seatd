import { messageOf } from "@seatd/protocol/thrown-error";
import type { DiscoveredSkills, JsonRecord, TranscriptStore } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { appendUserSessionTitle } from "./acp-session-title.service.ts";

/*
 * Desktop commands an `agy` session answers as a native Claude Code session does: `rename_session` writes the title
 * line Claude Code writes, `rewind_files` says that there is nothing to rewind, since `agy` keeps no file
 * checkpoints, and `reload_skills` reads the skills on disk again and answers the typed commands `agy` itself does
 * not offer. Which route each takes is in `acp-request-decisions.policy.ts`.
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

interface SessionTranscript {
  readonly sessionId: string;
  readonly transcript: TranscriptStore;
}

/** The session's transcript, with an agent open or none. */
function sessionTranscriptOf(state: {
  readonly live: SessionTranscript | undefined;
  readonly resumeSessionId: string | undefined;
  readonly earlySessionId: string;
  readonly deps: { openTranscript(sessionId: string): TranscriptStore };
}): SessionTranscript {
  const { live } = state;
  const sessionId = live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  return { sessionId, transcript: live?.transcript ?? state.deps.openTranscript(sessionId) };
}

async function renameSession(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  const title = stringField(request, "title")?.trim() ?? "";
  if (title.length === 0) {
    state.deps.writeLine(controlError(requestId, "rename_session: title must be a non-empty string"));
    return;
  }
  const { sessionId, transcript } = sessionTranscriptOf(state);
  const userTitle = { name: title, since: state.deps.now() };
  try {
    await appendUserSessionTitle(transcript, { sessionId, title: userTitle });
    await state.sessionRecord.rename(userTitle);
  } catch (error: unknown) {
    const message = messageOf(error);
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

/** Reads the skills on disk again; `agy` is told of a change with its next message. */
async function rediscoverSkills(state: AcpSessionState): Promise<void> {
  if (state.deps.discoverSkills === undefined) {
    return;
  }
  const previousSignature = skillsSignatureOf(state.discovered);
  const reloaded = await state.deps.discoverSkills();
  state.discovered = reloaded;
  if (state.live !== undefined && skillsSignatureOf(reloaded) !== previousSignature) {
    state.pendingSkillsRefresh = skillsRefreshNoteOf(reloaded);
  }
}

async function reloadSkills(state: AcpSessionState, requestId: string): Promise<void> {
  try {
    await rediscoverSkills(state);
  } catch (error: unknown) {
    const message = messageOf(error);
    state.deps.log(`seatd-pipe: could not reload skills: ${message}`);
    if (!state.isClosed) {
      state.deps.writeLine(controlError(requestId, `reload_skills: ${message}`));
    }
    return;
  }
  if (state.isClosed) {
    return;
  }
  const skills = (state.discovered?.commands ?? []).map((command) => ({
    name: command.name,
    description: command.description,
    argumentHint: command.hint,
  }));
  state.deps.writeLine(controlOk(requestId, { skills }));
}

function answerRewindFiles(state: AcpSessionState, requestId: string): void {
  state.deps.writeLine(
    controlOk(requestId, { canRewind: false, error: "agy keeps no checkpoints of the files it changed" }),
  );
}

export { answerRewindFiles, rediscoverSkills, reloadSkills, renameSession, sessionTranscriptOf };
