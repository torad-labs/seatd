import { isFields } from "@seatd/pipe-plan/profile-fields";
import { err, ok, type Result } from "#kernel/result.ts";
import { filled, slotCount, TEXT_SLOT } from "./pipe-line-slots.policy.ts";

/*
 * `pipeTurn` (docs/architecture.md): the line a pipe seat's program reads as a person's own turn, as profile data, so
 * a change in what the program reads needs only its profile. It is a JSON object with one string value that is
 * exactly `{text}`, where the person's words go. Claude Code under `--input-format stream-json` reads
 * `{"type":"user","message":{"role":"user","content":"{text}"},"parent_tool_use_id":null}`, the line Claude Desktop
 * writes for each message.
 */

type PipeTurn = Readonly<Record<string, unknown>>;

function readPipeTurn(raw: unknown): Result<PipeTurn, string> {
  if (!isFields(raw)) {
    return err("pipeTurn must be a JSON object");
  }
  if (slotCount(raw, TEXT_SLOT) !== 1) {
    return err(`pipeTurn must hold exactly one string value '${TEXT_SLOT}', where the person's words go`);
  }
  return ok(raw);
}

/** The one line the program reads for `text`, without its newline: JSON escapes every newline the words hold. */
function pipeTurnLine(turn: PipeTurn, text: string, extraFields?: Readonly<Record<string, unknown>>): string {
  const payload = filled(turn, { text });
  if (extraFields !== undefined && isFields(payload)) {
    return JSON.stringify({ ...payload, ...extraFields });
  }
  return JSON.stringify(payload);
}

export type { PipeTurn };
export { pipeTurnLine, readPipeTurn };
