import { isJsonObjectValue } from "./field-readers.ts";
import { only, seatReference } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { parseSeatPlacement } from "./seat-placement.ts";

/* The fields of a managed launch (`managed-pipes.ts`): its template, the group it is placed in, and whether it comes back. */

const MAX_NAME = 512;
function word(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_NAME && !value.includes("\u0000")
  );
}
function validCwd(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\u0000");
}
function template(value: JsonValue | undefined): boolean {
  return (
    isJsonObjectValue(value) &&
    only(value, ["id", "cwd", "workspace", "argv", "adapter"]) &&
    word(value.id) &&
    word(value.adapter) &&
    validCwd(value.cwd) &&
    (value.workspace === "isolated" || value.workspace === "shared") &&
    Array.isArray(value.argv) &&
    value.argv[0] !== "" &&
    value.argv.length > 0 &&
    value.argv.every((arg: unknown) => typeof arg === "string" && !arg.includes("\u0000"))
  );
}
/** Whether a launch holds what it needs and nothing else, whatever its key is. */
function launchFields(row: JsonObject): boolean {
  return (
    only(row, ["op", "launchKey", "session", "seat", "group", "restore", "template"]) &&
    word(row.session) &&
    seatReference(row.seat) &&
    (row.group === undefined || typeof row.group === "string") &&
    (row.restore === undefined || row.restore === true) &&
    template(row.template)
  );
}
/** A launch with its group read as every launch's is, so a null one is no group in what is frozen and compared. */
function launchPlaced(row: JsonObject): ParseResult<JsonObject> {
  const placement = parseSeatPlacement(row);
  if (!placement.ok) {
    return placement;
  }
  const { group: _sent, ...rest } = row;
  const { group } = placement.value;
  return ok({ ...rest, ...(group !== undefined && { group }) });
}

export { launchFields, launchPlaced, word };
