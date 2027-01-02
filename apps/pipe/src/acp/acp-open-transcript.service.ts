import type { AcpSessionDeps, AcpSessionMapping, TranscriptStore } from "./acp.types.ts";

/*
 * The Claude transcript an opening `agy` session continues, read once for the whole open. Its first read mends what
 * an earlier bridge left damaged in it (`acp-transcript-repair.adapter.ts`).
 */

interface ExistingTranscript {
  readonly transcript: TranscriptStore;
  readonly text: string | undefined;
}

async function readTranscriptOf(deps: AcpSessionDeps, sessionId: string): Promise<ExistingTranscript> {
  const transcript = deps.openTranscript(sessionId);
  return { transcript, text: await transcript.readExisting() };
}

/**
 * The transcript a resumed session continues, and where the session map says `agy` stands in it. The transcript is
 * read first: its first read mends what an earlier bridge left, which can move `agy`'s place in the map past a
 * compaction of `agy`'s own, so the map read before it would hand `agy` its own summary as another model's turns.
 */
async function resumedOf(
  deps: AcpSessionDeps,
  resumeId: string | undefined,
): Promise<{
  readonly mapped: AcpSessionMapping | undefined;
  readonly existing: ExistingTranscript | undefined;
}> {
  if (resumeId === undefined) {
    return { mapped: undefined, existing: undefined };
  }
  const existing = await readTranscriptOf(deps, resumeId);
  return { mapped: await deps.sessionMap?.read(resumeId), existing };
}

export type { ExistingTranscript };
export { readTranscriptOf, resumedOf };
