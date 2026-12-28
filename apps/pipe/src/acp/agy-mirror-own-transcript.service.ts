import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import type { AgyMirrorDeps } from "./agy-mirror.types.ts";

/*
 * Whether a transcript the `--sync-agy` mirror is about to write under a Desktop session's id is that session's own
 * (`agy-mirror.service.ts`): the mirror writes a Desktop session's rows nowhere else.
 */

/** How much of a Desktop session's transcript is read first to find the row its cursor names. */
const CURSOR_TAIL_BYTES = 65_536;

function holdsRow(jsonl: string, uuid: string): boolean {
  for (const line of jsonl.split("\n")) {
    if (line.includes(uuid) && stringField(parseJsonRecordLine(line), "uuid") === uuid) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the transcript `cwd` holds under a Desktop session's id has the row that session's hand-over cursor names,
 * which is how the mirror takes it for the session's own. False with no transcript there, with no cursor, and with
 * a copy an earlier mirror began once the session's bridge has written the cursor since. True for such a copy while
 * the cursor is still the one that mirror wrote, a row of the copy: until the session is next opened, when its
 * bridge writes the cursor again, the mirror goes on appending to the copy. The row is looked for at the tail first,
 * where it stands unless another model wrote much after it, and then in the whole transcript.
 */
async function holdsOwnTranscript(deps: AgyMirrorDeps, cwd: string, sessionId: string): Promise<boolean> {
  const place = (await deps.readSessionMap(sessionId))?.lastSyncedUuid;
  if (place === undefined || place === null) {
    return false;
  }
  const tail = await deps.readClaudeTranscript(cwd, sessionId, { tailBytes: CURSOR_TAIL_BYTES });
  if (tail === undefined) {
    return false;
  }
  if (holdsRow(tail, place)) {
    return true;
  }
  return holdsRow((await deps.readClaudeTranscript(cwd, sessionId)) ?? "", place);
}

export { holdsOwnTranscript };
