import { isJsonRecord } from "#kernel/json-shape.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * `pipeTurn` (docs/architecture.md): the line a pipe seat's program reads as a person's own turn, as profile data, so
 * a change in what the program reads needs only its profile. It is a JSON object with one string value that is
 * exactly `{text}`, where the person's words go. Claude Code under `--input-format stream-json` reads
 * `{"type":"user","message":{"role":"user","content":"{text}"},"parent_tool_use_id":null}`, the line Claude Desktop
 * writes for each message.
 */

const TEXT_SLOT = "{text}";

/** The template, as JSON. */
type PipeTurn = Readonly<Record<string, unknown>>;

function isObject(raw: unknown): raw is Record<string, unknown> {
  return isJsonRecord(raw);
}

function slotsIn(raw: unknown): number {
  if (raw === TEXT_SLOT) {
    return 1;
  }
  if (Array.isArray(raw)) {
    return raw.reduce((count: number, member: unknown) => count + slotsIn(member), 0);
  }
  if (isObject(raw)) {
    return Object.values(raw).reduce((count: number, member: unknown) => count + slotsIn(member), 0);
  }
  return 0;
}

function readPipeTurn(raw: unknown): Result<PipeTurn, string> {
  if (!isObject(raw)) {
    return err("pipeTurn must be a JSON object");
  }
  if (slotsIn(raw) !== 1) {
    return err(`pipeTurn must hold exactly one string value '${TEXT_SLOT}', where the person's words go`);
  }
  return ok(raw);
}

function filled(raw: unknown, text: string): unknown {
  if (raw === TEXT_SLOT) {
    return text;
  }
  if (Array.isArray(raw)) {
    return raw.map((member: unknown) => filled(member, text));
  }
  if (isObject(raw)) {
    return Object.fromEntries(Object.entries(raw).map(([key, member]) => [key, filled(member, text)]));
  }
  return raw;
}

/** The one line the program reads for `text`, without its newline: JSON escapes every newline the words hold. */
function pipeTurnLine(turn: PipeTurn, text: string, extraFields?: Readonly<Record<string, unknown>>): string {
  const payload = filled(turn, text);
  if (extraFields !== undefined && isObject(payload)) {
    return JSON.stringify({ ...payload, ...extraFields });
  }
  return JSON.stringify(payload);
}

export type { PipeTurn };
export { pipeTurnLine, readPipeTurn };
