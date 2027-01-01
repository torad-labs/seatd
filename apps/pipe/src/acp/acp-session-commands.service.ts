import type { TranscriptStore } from "./acp.types.ts";

/*
 * Desktop commands an `agy` session answers as a native Claude Code session does: `rename_session` writes the title
 * line Claude Code writes, `rewind_files` says that there is nothing to rewind, since `agy` keeps no file
 * checkpoints, and `reload_skills` reads the skills on disk again and answers the typed commands `agy` itself does
 * not offer. Which route each takes is in `acp-request-decisions.policy.ts`.
 */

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

export { sessionTranscriptOf };
