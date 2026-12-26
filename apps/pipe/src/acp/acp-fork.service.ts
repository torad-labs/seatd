import type { ClaudeLaunchArgs, TranscriptStore } from "./acp.types.ts";
import { transcriptCopyOf } from "./acp-transcript-rewind.policy.ts";

/*
 * A launch that forks a session (`--resume` with `--fork-session`), as Desktop starts one for a fork, and for a rewind,
 * which names the last message it keeps (`--resume-session-at`). The session it begins has a copy of the other's
 * transcript under its own id, and goes on with that as any session does whose agent has no conversation for it yet:
 * the agent is told it as text. The session forked from, its transcript and its agent's conversation stay as they were.
 */

interface ForkEdges {
  openTranscript(sessionId: string): TranscriptStore;
  uuid(): string;
}

/** The launch as the session it begins is run: one that forks resumes the copy just made; any other is as it was. */
async function forkedLaunchOf(launch: ClaudeLaunchArgs, edges: ForkEdges): Promise<ClaudeLaunchArgs> {
  const { fork } = launch;
  if (fork === undefined) {
    return launch;
  }
  const sessionId = launch.sessionId ?? edges.uuid();
  const text = (await edges.openTranscript(fork.from).readExisting()) ?? "";
  const copy = transcriptCopyOf(text, { sessionId, through: fork.through });
  if (copy === undefined) {
    throw new Error(
      `session ${fork.from} has no message ${fork.through ?? ""} to go back to; nothing was changed`,
    );
  }
  await edges.openTranscript(sessionId).appendLine(copy, { isRequired: true });
  return { ...launch, sessionId, resume: sessionId };
}

export { forkedLaunchOf };
