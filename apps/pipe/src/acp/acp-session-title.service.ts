import type { TranscriptStore, UserSessionTitle } from "./acp.types.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

function lastUserSessionTitle(transcript: string | undefined, now: number): UserSessionTitle | undefined {
  if (transcript === undefined) {
    return undefined;
  }
  const lines = transcript.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.includes('"custom-title"')) {
      const entry = parseJsonRecordLine(line);
      const name = stringField(entry, "customTitle")?.trim() ?? "";
      if (entry?.type === "custom-title" && name.length > 0) {
        const writtenAt = Date.parse(stringField(entry, "timestamp") ?? "");
        if (Number.isFinite(writtenAt)) {
          return { name, since: writtenAt };
        }
        return { name, since: now };
      }
    }
  }
  return undefined;
}

function appendUserSessionTitle(
  transcript: TranscriptStore,
  options: { readonly sessionId: string; readonly title: UserSessionTitle },
): Promise<void> {
  const { sessionId, title } = options;
  return transcript.appendLine(
    JSON.stringify({
      type: "custom-title",
      customTitle: title.name,
      sessionId,
      timestamp: new Date(title.since).toISOString(),
    }),
    { isRequired: true },
  );
}

/** Writes a title no person gave, as Claude Code writes one of its own: a person's title stands before it. */
function appendGeneratedTitle(
  transcript: TranscriptStore,
  { sessionId, title }: { readonly sessionId: string; readonly title: string },
): Promise<void> {
  return transcript.appendLine(JSON.stringify({ type: "ai-title", aiTitle: title, sessionId }), {
    isRequired: true,
  });
}

export { appendGeneratedTitle, appendUserSessionTitle, lastUserSessionTitle };
